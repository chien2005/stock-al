/**
 * V11 OMS — Confirmed Fill Ledger & Realized PnL Accounting (Section 4.2, A11, O13)
 * Only confirmed broker fills produce realized PnL:
 *   realizedVnd = sum(signed(fillExit - fillEntry) * matchedQty * multiplier) - actualFees - taxes
 */

const entradeConfig = require('../entradeConfig');

class FillLedger {
  constructor(options = {}) {
    this.multiplier = Number(options.multiplier) || entradeConfig.riskRules.contractMultiplier || 100000;
    this.defaultFeePtsPerContract = Number.isFinite(options.defaultFeePtsPerContract)
      ? options.defaultFeePtsPerContract
      : entradeConfig.riskRules.taxFeePerContract;
    this.clock = options.clock || { now: () => Date.now() };
    this.journal = options.journal || null;

    this.processedFillIds = new Set();
    this.entryLots = []; // FIFO open lots: [{ fillId, contractId, side, remainingQty, fillPrice, fillTs, feeVnd, ... }]
    this.fills = [];
    this.closedTrades = [];
    this.consecutiveLosses = 0;
    this.dailyRealizedGrossVnd = 0;
    this.dailyRealizedFeeVnd = 0;
    this.dailyRealizedNetVnd = 0;
    this.peakNetVnd = 0;
    this.maxDrawdownVnd = 0;
    this.lastFullCloseTs = null;
  }

  hasFill(fillId) {
    return Boolean(fillId && this.processedFillIds.has(String(fillId)));
  }

  /**
   * Records a confirmed entry fill (idempotent on fillId).
   */
  recordEntryFill({
    fillId,
    orderId = null,
    orderIntentId = null,
    positionId = null,
    setupId = null,
    contractId,
    side,
    matchedQty,
    fillPrice,
    fillTs = null,
    signalPrice = null,
    decisionQuote = null,
    orderSubmitTs = null,
    actualFeeVnd = null,
    actualTaxVnd = null,
  }) {
    const id = String(fillId || `ENTRY_${orderId || 'NOORD'}_${fillTs || this.clock.now()}`);
    if (this.processedFillIds.has(id)) {
      return { duplicate: true, fillId: id };
    }

    const normalizedSide = String(side || '').toUpperCase();
    if (!['LONG', 'SHORT'].includes(normalizedSide)) {
      throw new Error(`LEDGER_INVALID_SIDE: ${side}`);
    }
    if (!Number.isInteger(matchedQty) || matchedQty <= 0) {
      throw new Error(`LEDGER_INVALID_QTY: ${matchedQty}`);
    }
    if (!Number.isFinite(fillPrice) || fillPrice <= 0) {
      throw new Error(`LEDGER_INVALID_PRICE: ${fillPrice}`);
    }

    const ts = Number.isFinite(fillTs) ? fillTs : this.clock.now();
    const hasActualFee = Number.isFinite(actualFeeVnd) || Number.isFinite(actualTaxVnd);
    const entryFeeVnd = hasActualFee
      ? Math.round((Number(actualFeeVnd) || 0) + (Number(actualTaxVnd) || 0))
      : 0; // Provisional round-trip fee applied on close if per-leg broker fee absent

    const entryDrift = Number.isFinite(signalPrice)
      ? Number((normalizedSide === 'LONG' ? fillPrice - signalPrice : signalPrice - fillPrice).toFixed(2))
      : 0;

    const record = {
      fillId: id,
      leg: 'ENTRY',
      orderId,
      orderIntentId,
      positionId,
      setupId,
      contractId,
      side: normalizedSide,
      matchedQty,
      fillPrice,
      fillTs: ts,
      signalPrice,
      decisionQuote,
      orderSubmitTs,
      entryDrift,
      feeVnd: entryFeeVnd,
      hasActualFee,
    };

    this.processedFillIds.add(id);
    this.fills.push(record);
    this.entryLots.push({
      ...record,
      remainingQty: matchedQty,
      remainingEntryFeeVnd: entryFeeVnd,
    });

    this.journal?.logEvent('FILL', record, ts);
    return { duplicate: false, fill: record };
  }

  /**
   * Records a confirmed exit fill against open FIFO entry lots for the same contract & opposite side.
   */
  recordExitFill({
    fillId,
    orderId = null,
    orderIntentId = null,
    positionId = null,
    contractId,
    closeSide,
    matchedQty,
    fillPrice,
    fillTs = null,
    exitTriggerPrice = null,
    orderSubmitTs = null,
    actualFeeVnd = null,
    actualTaxVnd = null,
    reason = '',
    mfe = null,
    mae = null,
  }) {
    const id = String(fillId || `EXIT_${orderId || 'NOORD'}_${fillTs || this.clock.now()}`);
    if (this.processedFillIds.has(id)) {
      return { duplicate: true, fillId: id };
    }

    const normalizedCloseSide = String(closeSide || '').toUpperCase();
    if (!['LONG', 'SHORT'].includes(normalizedCloseSide)) {
      throw new Error(`LEDGER_INVALID_CLOSE_SIDE: ${closeSide}`);
    }
    if (!Number.isInteger(matchedQty) || matchedQty <= 0) {
      throw new Error(`LEDGER_INVALID_EXIT_QTY: ${matchedQty}`);
    }
    if (!Number.isFinite(fillPrice) || fillPrice <= 0) {
      throw new Error(`LEDGER_INVALID_EXIT_PRICE: ${fillPrice}`);
    }

    const expectedOpenSide = normalizedCloseSide === 'SHORT' ? 'LONG' : 'SHORT';
    const matchingLots = this.entryLots.filter(
      lot => lot.remainingQty > 0 && lot.contractId === contractId && lot.side === expectedOpenSide
    );
    const totalOpenQty = matchingLots.reduce((acc, l) => acc + l.remainingQty, 0);
    if (matchedQty > totalOpenQty) {
      const err = new Error(`CLOSE_EXCEEDS_EXPOSURE: Exit qty ${matchedQty} > open qty ${totalOpenQty} for ${contractId}`);
      err.code = 'CLOSE_EXCEEDS_EXPOSURE';
      throw err;
    }

    const ts = Number.isFinite(fillTs) ? fillTs : this.clock.now();
    const hasActualExitFee = Number.isFinite(actualFeeVnd) || Number.isFinite(actualTaxVnd);
    const totalExitFeeInput = hasActualExitFee
      ? Math.round((Number(actualFeeVnd) || 0) + (Number(actualTaxVnd) || 0))
      : null;

    let qtyToMatch = matchedQty;
    let grossVnd = 0;
    let totalFeeVnd = 0;
    let weightedEntrySum = 0;
    let feeProvisional = false;
    let firstEntryTs = ts;

    for (const lot of matchingLots) {
      if (qtyToMatch <= 0) break;
      const take = Math.min(lot.remainingQty, qtyToMatch);
      const signedPoints = expectedOpenSide === 'LONG'
        ? (fillPrice - lot.fillPrice)
        : (lot.fillPrice - fillPrice);
      grossVnd += Math.round(signedPoints * take * this.multiplier);
      weightedEntrySum += lot.fillPrice * take;
      firstEntryTs = Math.min(firstEntryTs, lot.fillTs);

      // Allocate entry fee proportionally
      const entryFeeShare = lot.remainingQty > 0
        ? Math.round((lot.remainingEntryFeeVnd * take) / lot.remainingQty)
        : 0;
      lot.remainingEntryFeeVnd -= entryFeeShare;
      lot.remainingQty -= take;
      qtyToMatch -= take;

      if (hasActualExitFee || lot.hasActualFee) {
        const exitFeeShare = totalExitFeeInput !== null
          ? Math.round((totalExitFeeInput * take) / matchedQty)
          : 0;
        totalFeeVnd += entryFeeShare + exitFeeShare;
      } else {
        feeProvisional = true;
        totalFeeVnd += Math.round(this.defaultFeePtsPerContract * take * this.multiplier);
      }
    }

    // Remove exhausted lots
    this.entryLots = this.entryLots.filter(l => l.remainingQty > 0);

    const avgEntryPrice = Number((weightedEntrySum / matchedQty).toFixed(2));
    const grossPointsPerContract = Number(
      (expectedOpenSide === 'LONG' ? fillPrice - avgEntryPrice : avgEntryPrice - fillPrice).toFixed(2)
    );
    const netVnd = grossVnd - totalFeeVnd;
    const totalGrossPoints = Number((grossVnd / this.multiplier).toFixed(2));
    const totalFeePoints = Number((totalFeeVnd / this.multiplier).toFixed(2));
    const netPoints = Number((netVnd / this.multiplier).toFixed(2));
    const residualQty = this.getOpenQuantity(contractId);

    const exitFillRecord = {
      fillId: id,
      leg: 'EXIT',
      orderId,
      orderIntentId,
      positionId,
      contractId,
      side: normalizedCloseSide,
      positionSide: expectedOpenSide,
      matchedQty,
      fillPrice,
      fillTs: ts,
      exitTriggerPrice,
      orderSubmitTs,
      feeVnd: totalFeeVnd,
      feeProvisional,
      residualQty,
    };

    const tradeRecord = {
      tradeId: `TRD_${this.closedTrades.length + 1}_${ts}`,
      fillId: id,
      positionId,
      symbol: contractId,
      contractId,
      side: expectedOpenSide,
      quantity: matchedQty,
      entry: avgEntryPrice,
      exit: fillPrice,
      exitTriggerPrice,
      grossPoints: totalGrossPoints,
      grossPointsPerContract,
      feePoints: totalFeePoints,
      netPoints,
      grossMoney: grossVnd,
      feeMoney: totalFeeVnd,
      netMoney: netVnd,
      feeProvisional,
      openTs: firstEntryTs,
      closeTs: ts,
      closeTime: new Date(ts),
      mfe,
      mae,
      residualQty,
      reason,
    };

    this.processedFillIds.add(id);
    this.fills.push(exitFillRecord);
    this.closedTrades.push(tradeRecord);

    this.dailyRealizedGrossVnd += grossVnd;
    this.dailyRealizedFeeVnd += totalFeeVnd;
    this.dailyRealizedNetVnd += netVnd;
    if (this.dailyRealizedNetVnd > this.peakNetVnd) {
      this.peakNetVnd = this.dailyRealizedNetVnd;
    }
    const currentDrawdown = this.peakNetVnd - this.dailyRealizedNetVnd;
    if (currentDrawdown > this.maxDrawdownVnd) {
      this.maxDrawdownVnd = currentDrawdown;
    }

    // Update consecutiveLosses strictly ONCE per completed position (residualQty === 0) using aggregate net PnL across all legs of that position:
    // - Prevents a single trade with partial 50% SL + final SL from double-counting as 2 consecutive losses!
    // - Prevents a net-winning trade (e.g. TP1 +4.5pt partial win + residual -0.3R stop, total net > 0) from counting as a loss!
    if (residualQty === 0) {
      const positionTrades = positionId
        ? this.closedTrades.filter(t => t.positionId === positionId)
        : this.closedTrades.filter(t => t.contractId === contractId && t.openTs === firstEntryTs);
      const aggregatePositionNetVnd = positionTrades.length > 0
        ? positionTrades.reduce((sum, t) => sum + Number(t.netMoney || 0), 0)
        : netVnd;
      if (aggregatePositionNetVnd <= 0) {
        this.consecutiveLosses += 1;
      } else {
        this.consecutiveLosses = 0;
      }
      this.lastFullCloseTs = ts;
      this.journal?.logEvent('POSITION_CLOSED', { ...tradeRecord, aggregatePositionNetVnd }, ts);
    }

    this.journal?.logEvent('FILL', exitFillRecord, ts);

    return { duplicate: false, fill: exitFillRecord, trade: tradeRecord, residualQty };
  }

  /**
   * Seeds open lot during boot reconciliation when broker holds exposure not yet in local memory.
   */
  seedOpenExposureFromReconcile({ contractId, side, confirmedQty, avgEntryPrice, fillTs = null, dealId = null }) {
    const id = String(dealId || `RECON_SEED_${contractId}_${side}_${confirmedQty}`);
    const existingOpen = this.getOpenQuantity(contractId);
    if (existingOpen === confirmedQty || this.processedFillIds.has(id)) {
      return false;
    }
    this.entryLots = this.entryLots.filter(l => l.contractId !== contractId);
    this.processedFillIds.add(id);
    this.entryLots.push({
      fillId: id,
      leg: 'ENTRY_RECONCILED',
      contractId,
      side: String(side).toUpperCase(),
      matchedQty: confirmedQty,
      remainingQty: confirmedQty,
      fillPrice: avgEntryPrice,
      fillTs: Number.isFinite(fillTs) ? fillTs : this.clock.now(),
      feeVnd: 0,
      remainingEntryFeeVnd: 0,
      hasActualFee: false,
    });
    return true;
  }

  /**
   * Updates open lot entry price when Entrade/VSDC resets overnight position cost price to new open/settlement price.
   */
  reanchorOpenLotPrice(contractId, newAvgEntryPrice) {
    if (!Number.isFinite(newAvgEntryPrice) || newAvgEntryPrice <= 0) return false;
    let updated = false;
    for (const lot of this.entryLots) {
      if (lot.remainingQty > 0 && (!contractId || lot.contractId === contractId)) {
        lot.fillPrice = Number(newAvgEntryPrice.toFixed(1));
        updated = true;
      }
    }
    return updated;
  }

  getOpenQuantity(contractId = null) {
    return this.entryLots
      .filter(l => l.remainingQty > 0 && (!contractId || l.contractId === contractId))
      .reduce((acc, l) => acc + l.remainingQty, 0);
  }

  resetDailyMetrics() {
    if (this.getOpenQuantity() > 0) {
      const err = new Error('CANNOT_RESET_LEDGER_WITH_OPEN_EXPOSURE');
      err.code = 'OPEN_EXPOSURE_EXISTS';
      throw err;
    }
    this.closedTrades = [];
    this.consecutiveLosses = 0;
    this.dailyRealizedGrossVnd = 0;
    this.dailyRealizedFeeVnd = 0;
    this.dailyRealizedNetVnd = 0;
    this.peakNetVnd = 0;
    this.maxDrawdownVnd = 0;
    this.lastFullCloseTs = null;
  }

  /**
   * Morning rollover when carrying an overnight position:
   * resets previous day's closed PnL/trade counters while keeping open FIFO entryLots intact.
   */
  resetDailyStatsPreserveOpenLots() {
    this.closedTrades = [];
    this.consecutiveLosses = 0;
    this.dailyRealizedGrossVnd = 0;
    this.dailyRealizedFeeVnd = 0;
    this.dailyRealizedNetVnd = 0;
    this.peakNetVnd = 0;
    this.maxDrawdownVnd = 0;
    this.lastFullCloseTs = null;
  }

  getSummary() {
    const totalTrades = this.closedTrades.length;
    const winTrades = this.closedTrades.filter(t => t.netMoney > 0).length;
    const lossTrades = totalTrades - winTrades;
    return {
      totalTrades,
      winTrades,
      lossTrades,
      winRate: totalTrades > 0 ? Number(((winTrades / totalTrades) * 100).toFixed(1)) : 0,
      consecutiveLosses: this.consecutiveLosses,
      dailyRealizedGrossVnd: this.dailyRealizedGrossVnd,
      dailyRealizedFeeVnd: this.dailyRealizedFeeVnd,
      dailyRealizedNetVnd: this.dailyRealizedNetVnd,
      dailyNetPoints: Number((this.dailyRealizedNetVnd / this.multiplier).toFixed(2)),
      maxDrawdownVnd: this.maxDrawdownVnd,
      openQty: this.getOpenQuantity(),
    };
  }
}

module.exports = {
  FillLedger,
};
