/**
 * AI STOCK HUNTER V3.0 - Portfolio Ledger & T+2 Settlement Service
 * Nâng cấp V3.0:
 * - Lưu `buyTimestamp` trên từng lot (phục vụ fix P0-02 không cắt lỗ oan theo low buổi sáng trước giờ mua)
 * - Kiểm tra bội số lô 100 cp khi ghi nhận mua & làm tròn bước giá tick cho default SL
 * - Tự động reset `weeklyStartNavVnd` khi bước sang tuần ISO mới (`weeklyStartWeekKey`)
 * - Bổ sung `syncMarkPrices()`, `resetKillSwitch()`, `markPartialTp1Taken()`, `getPerformanceStats()`
 * - Atomic write (`.tmp` -> rename) chống hỏng file JSON khi crash
 */

const fs = require('fs');
const path = require('path');
const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { getInstrumentMeta } = require('../config/universeSeed');
const { calculateSettlementDate, isLotSettledAt, toVnComponents, getIsoWeekKey } = require('../core/calendar');
const { roundToTick } = require('../core/tickRules');
const { calculateNetPnL } = require('../engines/riskEngine');

const DATA_DIR = path.join(__dirname, '..', '..', '..', 'data');
const LEDGER_FILE = path.join(DATA_DIR, 'sh_ledger.json');

function createInitialLedger(initialNavVnd = STOCK_HUNTER_CONFIG.risk.initialNavVnd) {
  const now = new Date();
  const todayStr = toVnComponents(now).dateStr;
  return {
    schemaVersion: '3.0',
    updatedAt: now.toISOString(),
    ledgerStale: false,
    availableCashVnd: initialNavVnd,
    pendingReceivableVnd: 0,
    payableVnd: 0,
    navPeakVnd: initialNavVnd,
    dailyStartNavVnd: initialNavVnd,
    dailyStartDate: todayStr,
    weeklyStartNavVnd: initialNavVnd,
    weeklyStartWeekKey: getIsoWeekKey(todayStr),
    killSwitchActive: false,
    killSwitchAudit: [],
    fills: [],
    positionLots: [],
    closedTrades: [],
    pendingSettlementCash: [],
  };
}

class LedgerService {
  constructor(filePath = LEDGER_FILE, initialNavVnd = STOCK_HUNTER_CONFIG.risk.initialNavVnd) {
    this.filePath = filePath;
    this.initialNavVnd = initialNavVnd;
    this.state = this.load();
  }

  load() {
    try {
      if (this.filePath && fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          return { ...createInitialLedger(this.initialNavVnd), ...parsed };
        }
      }
    } catch (e) { /* fallback */ }
    return createInitialLedger(this.initialNavVnd);
  }

  save() {
    if (!this.filePath) return;
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      this.state.updatedAt = new Date().toISOString();
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (e) {
      console.error('⚠️ LedgerService.save error:', e.message);
    }
  }

  getSnapshot() {
    return JSON.parse(JSON.stringify(this.state));
  }

  /**
   * Đồng bộ trạng thái T+2 hàng về & tiền bán về tại thời điểm asOf
   */
  reconcileAt(asOf = new Date()) {
    const vn = toVnComponents(asOf);
    let changed = false;

    for (const lot of this.state.positionLots) {
      if (lot.qty <= 0) continue;
      const settled = isLotSettledAt(lot, asOf);
      const nextAvail = settled ? Math.max(0, lot.qty - (lot.reservedSellQty || 0)) : 0;
      if (lot.availableQty !== nextAvail) {
        lot.availableQty = nextAvail;
        changed = true;
      }
    }

    const remainingPending = [];
    for (const item of this.state.pendingSettlementCash || []) {
      if (vn.dateStr > item.settleDate || (vn.dateStr === item.settleDate && vn.hhmm >= 1300)) {
        this.state.availableCashVnd += item.amountVnd;
        this.state.pendingReceivableVnd = Math.max(0, (this.state.pendingReceivableVnd || 0) - item.amountVnd);
        changed = true;
      } else {
        remainingPending.push(item);
      }
    }
    this.state.pendingSettlementCash = remainingPending;

    if (changed) this.save();
    return this.getSnapshot();
  }

  /**
   * V3.0 (Fix P1-05): Đồng bộ giá thị trường & highWatermark trước khi gọi updateLotStop
   */
  syncMarkPrices(quotesBySymbol = new Map()) {
    let changed = false;
    for (const lot of this.state.positionLots) {
      if (lot.qty <= 0) continue;
      const q = quotesBySymbol instanceof Map ? quotesBySymbol.get(lot.symbol) : quotesBySymbol[lot.symbol];
      if (q && q.quality === 'VALID' && Number.isFinite(q.priceVnd) && q.priceVnd > 0) {
        if (lot.lastPriceVnd !== q.priceVnd) {
          lot.lastPriceVnd = q.priceVnd;
          changed = true;
        }
        const nextHigh = Math.max(lot.highWatermarkVnd || 0, q.priceVnd);
        if (lot.highWatermarkVnd !== nextHigh) {
          lot.highWatermarkVnd = nextHigh;
          changed = true;
        }
      }
    }
    if (changed) this.save();
    return changed;
  }

  /**
   * Ghi nhận khớp lệnh MUA (bắt buộc bội số 100 cp, làm tròn tick SL, lưu buyTimestamp)
   */
  recordBuyFill({
    fillId,
    symbol,
    qty,
    priceVnd,
    stopVnd,
    tpRef1 = null,
    strategyId = 'MANUAL',
    invalidationLevel = null,
    buyTimestamp = new Date(),
    feeRate = STOCK_HUNTER_CONFIG.risk.buyFeeRate,
    requireBrokerConfirm = false,
  }) {
    const sym = String(symbol).toUpperCase().trim();
    const id = fillId || `BUY_${sym}_${Date.now()}`;
    if (this.state.fills.some(f => f.fillId === id)) {
      return { ok: false, reason: 'DUPLICATE_FILL_ID', fillId: id };
    }
    if (!Number.isInteger(qty) || qty <= 0 || !Number.isFinite(priceVnd) || priceVnd <= 0) {
      return { ok: false, reason: 'INVALID_QTY_OR_PRICE' };
    }
    if (qty % STOCK_HUNTER_CONFIG.risk.lotSize !== 0) {
      return { ok: false, reason: 'INVALID_LOT_SIZE_MUST_BE_MULTIPLE_OF_100' };
    }

    const gross = qty * priceVnd;
    const fee = Math.round(gross * feeRate);
    const totalCash = gross + fee;
    if (totalCash > this.state.availableCashVnd) {
      return { ok: false, reason: 'INSUFFICIENT_AVAILABLE_CASH', required: totalCash, available: this.state.availableCashVnd };
    }

    const meta = getInstrumentMeta(sym);
    const buyTsIso = new Date(buyTimestamp).toISOString();
    const buyDate = toVnComponents(buyTimestamp).dateStr;
    const settleDate = calculateSettlementDate(buyDate);
    const rawDefaultStop = priceVnd * (1 - STOCK_HUNTER_CONFIG.risk.maxInitialStopPct);
    const initialStop = stopVnd && stopVnd < priceVnd
      ? roundToTick(stopVnd, meta.exchange, 'floor')
      : roundToTick(rawDefaultStop, meta.exchange, 'floor');

    this.state.availableCashVnd -= totalCash;
    const lot = {
      lotId: `LOT_${id}`,
      fillId: id,
      symbol: sym,
      exchange: meta.exchange,
      riskCluster: meta.riskCluster,
      strategyId,
      qty,
      originalQty: qty,
      availableQty: 0,
      reservedSellQty: 0,
      entryPriceVnd: priceVnd,
      lastPriceVnd: priceVnd,
      highWatermarkVnd: priceVnd,
      buyFeeVnd: fee,
      initialStopVnd: initialStop,
      stopVnd: initialStop,
      invalidationLevel: invalidationLevel || initialStop,
      tpRef1,
      partialTp1Taken: false,
      buyDate,
      buyTimestamp: buyTsIso,
      settleDate,
      requireBrokerConfirm,
      brokerConfirmedAvailable: null,
      status: 'FILLED_LOCKED',
    };

    this.state.fills.push({
      fillId: id,
      side: 'BUY',
      symbol: sym,
      qty,
      priceVnd,
      feeVnd: fee,
      date: buyDate,
      timestamp: buyTsIso,
    });
    this.state.positionLots.push(lot);
    this.reconcileAt(buyTimestamp);
    this.save();
    return { ok: true, lot };
  }

  /**
   * Ghi nhận khớp lệnh BÁN theo FIFO trên các lô đã available
   */
  recordSellFill({
    fillId,
    symbol,
    qty,
    priceVnd,
    sellTimestamp = new Date(),
    reason = 'MANUAL_SELL',
    buyFeeRate = STOCK_HUNTER_CONFIG.risk.buyFeeRate,
    sellFeeRate = STOCK_HUNTER_CONFIG.risk.sellFeeRate,
    sellTaxRate = STOCK_HUNTER_CONFIG.risk.sellTaxRate,
  }) {
    const sym = String(symbol).toUpperCase().trim();
    const id = fillId || `SELL_${sym}_${Date.now()}`;
    if (this.state.fills.some(f => f.fillId === id)) {
      return { ok: false, reason: 'DUPLICATE_FILL_ID', fillId: id };
    }

    if (!Number.isInteger(qty) || qty <= 0 || !Number.isFinite(priceVnd) || priceVnd <= 0) {
      return { ok: false, reason: 'INVALID_QTY_OR_PRICE' };
    }

    this.reconcileAt(sellTimestamp);
    const eligibleLots = this.state.positionLots.filter(l => l.symbol === sym && l.qty > 0 && l.availableQty > 0);
    const totalAvailable = eligibleLots.reduce((s, l) => s + l.availableQty, 0);

    if (qty > totalAvailable) {
      return {
        ok: false,
        reason: 'INSUFFICIENT_AVAILABLE_TPLUS2_QTY',
        requested: qty,
        available: totalAvailable,
      };
    }

    let remaining = qty;
    const sellDate = toVnComponents(sellTimestamp).dateStr;
    const settleDate = calculateSettlementDate(sellDate);
    let totalProceedsNet = 0;
    let totalNetPnl = 0;

    for (const lot of eligibleLots) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, lot.availableQty);
      const pnl = calculateNetPnL({
        buyPriceVnd: lot.entryPriceVnd,
        sellPriceVnd: priceVnd,
        qty: take,
        buyFeeRate,
        sellFeeRate,
        sellTaxRate,
      });

      lot.qty -= take;
      lot.availableQty -= take;
      if (lot.qty > 0 && reason === 'PARTIAL_TP1') {
        lot.partialTp1Taken = true;
      }
      if (lot.qty === 0) lot.status = 'CLOSED';
      remaining -= take;

      totalProceedsNet += pnl.sellNetCash;
      totalNetPnl += pnl.netPnlVnd;

      this.state.closedTrades.push({
        lotId: lot.lotId,
        symbol: sym,
        strategyId: lot.strategyId,
        qty: take,
        buyDate: lot.buyDate,
        sellDate,
        entryPriceVnd: lot.entryPriceVnd,
        exitPriceVnd: priceVnd,
        netPnlVnd: pnl.netPnlVnd,
        netPnlPct: pnl.netPnlPct,
        reason,
      });
    }

    this.state.positionLots = this.state.positionLots.filter(l => l.qty > 0);

    this.state.pendingReceivableVnd = (this.state.pendingReceivableVnd || 0) + totalProceedsNet;
    this.state.pendingSettlementCash.push({
      fillId: id,
      symbol: sym,
      amountVnd: totalProceedsNet,
      sellDate,
      settleDate,
    });

    this.state.fills.push({
      fillId: id,
      side: 'SELL',
      symbol: sym,
      qty,
      priceVnd,
      netProceedsVnd: totalProceedsNet,
      netPnlVnd: totalNetPnl,
      date: sellDate,
      timestamp: new Date(sellTimestamp).toISOString(),
    });

    this.save();
    return { ok: true, qtySold: qty, totalProceedsNet, totalNetPnl, settleDate };
  }

  /**
   * Cập nhật Stop Loss — KỶ LUẬT THÉP: KHÔNG BAO GIỜ HẠ STOP THẤP HƠN MỨC CŨ
   */
  updateLotStop(lotId, proposedStopVnd) {
    const lot = this.state.positionLots.find(l => l.lotId === lotId);
    if (!lot) return { ok: false, reason: 'LOT_NOT_FOUND' };
    const roundedStop = roundToTick(proposedStopVnd, lot.exchange || 'HOSE', 'floor');
    if (!Number.isFinite(roundedStop) || roundedStop <= lot.stopVnd) {
      return { ok: false, reason: 'NEVER_LOWER_STOP_POLICY', currentStop: lot.stopVnd, proposed: roundedStop };
    }
    if (roundedStop >= (lot.lastPriceVnd || lot.entryPriceVnd)) {
      return { ok: false, reason: 'PROPOSED_STOP_ABOVE_CURRENT_PRICE' };
    }
    lot.stopVnd = roundedStop;
    this.save();
    return { ok: true, newStopVnd: roundedStop };
  }

  updateSymbolStop(symbol, proposedStopVnd) {
    const sym = String(symbol).toUpperCase().trim();
    const lots = this.state.positionLots.filter(l => l.symbol === sym && l.qty > 0);
    if (lots.length === 0) return { ok: false, reason: 'NO_OPEN_LOTS' };
    const results = lots.map(l => this.updateLotStop(l.lotId, proposedStopVnd));
    const okAny = results.some(r => r.ok);
    if (!okAny) return results[0];
    return { ok: true, newStopVnd: results.find(r => r.ok).newStopVnd, updatedLots: results.filter(r => r.ok).length };
  }

  confirmBrokerAvailable(symbol, availableFlag = true) {
    const sym = String(symbol).toUpperCase().trim();
    for (const lot of this.state.positionLots) {
      if (lot.symbol === sym) lot.brokerConfirmedAvailable = availableFlag;
    }
    this.reconcileAt(new Date());
    this.save();
  }

  markSymbolStopBreached(symbol, breachedPriceVnd, asOf = new Date()) {
    const sym = String(symbol).toUpperCase().trim();
    let changed = false;
    for (const lot of this.state.positionLots) {
      if (lot.symbol === sym && lot.qty > 0 && !lot.stopBreached) {
        lot.stopBreached = true;
        lot.stopBreachedAt = new Date(asOf).toISOString();
        lot.stopBreachedPriceVnd = breachedPriceVnd;
        changed = true;
      }
    }
    if (changed) this.save();
    return changed;
  }

  markPartialTp1Taken(symbol) {
    const sym = String(symbol).toUpperCase().trim();
    let changed = false;
    for (const lot of this.state.positionLots) {
      if (lot.symbol === sym && lot.qty > 0 && !lot.partialTp1Taken) {
        lot.partialTp1Taken = true;
        changed = true;
      }
    }
    if (changed) this.save();
    return changed;
  }

  /**
   * V3.0 (Fix P0-06): Cập nhật NAV đỉnh, reset NAV đầu ngày & đầu tuần ISO, cập nhật Kill Switch
   */
  updateNavTracking(navVnd, asOf = new Date()) {
    if (!Number.isFinite(navVnd) || navVnd <= 0) return;
    const todayStr = toVnComponents(asOf).dateStr;
    const weekKey = getIsoWeekKey(todayStr);
    let changed = false;

    if (this.state.dailyStartDate !== todayStr) {
      this.state.dailyStartDate = todayStr;
      this.state.dailyStartNavVnd = navVnd;
      changed = true;
    }
    if (this.state.weeklyStartWeekKey !== weekKey) {
      this.state.weeklyStartWeekKey = weekKey;
      this.state.weeklyStartNavVnd = navVnd;
      changed = true;
    }
    if (!this.state.navPeakVnd || navVnd > this.state.navPeakVnd) {
      this.state.navPeakVnd = navVnd;
      changed = true;
    }
    const dd = this.state.navPeakVnd > 0 ? (this.state.navPeakVnd - navVnd) / this.state.navPeakVnd : 0;
    if (dd >= STOCK_HUNTER_CONFIG.risk.drawdownKill && !this.state.killSwitchActive) {
      this.state.killSwitchActive = true;
      changed = true;
    }
    if (changed) this.save();
  }

  resetKillSwitch(reason = 'MANUAL_ADMIN_REVIEW', asOf = new Date()) {
    this.state.killSwitchActive = false;
    this.state.killSwitchAudit = this.state.killSwitchAudit || [];
    this.state.killSwitchAudit.push({
      action: 'RESET',
      reason,
      at: new Date(asOf).toISOString(),
      navPeakBeforeReset: this.state.navPeakVnd,
    });
    // Đặt lại đỉnh tham chiếu về tiền mặt + vị thế ước tính để không bị tái kích hoạt ngay lập tức
    const currentApproxNav = this.state.availableCashVnd +
      (this.state.pendingReceivableVnd || 0) +
      this.state.positionLots.reduce((s, l) => s + l.qty * (l.lastPriceVnd || l.entryPriceVnd), 0);
    if (currentApproxNav > 0) {
      this.state.navPeakVnd = Math.round(currentApproxNav);
    }
    this.save();
    return { ok: true, newNavPeakVnd: this.state.navPeakVnd };
  }

  getPerformanceStats() {
    const trades = this.state.closedTrades || [];
    const totalTrades = trades.length;
    if (totalTrades === 0) {
      return {
        totalTrades: 0,
        winCount: 0,
        lossCount: 0,
        winratePct: 0,
        totalNetPnlVnd: 0,
        avgWinPct: 0,
        avgLossPct: 0,
        profitFactor: null,
      };
    }

    const wins = trades.filter(t => t.netPnlVnd > 0);
    const losses = trades.filter(t => t.netPnlVnd <= 0);
    const grossProfit = wins.reduce((s, t) => s + t.netPnlVnd, 0);
    const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnlVnd, 0));
    const totalNetPnlVnd = trades.reduce((s, t) => s + t.netPnlVnd, 0);
    const avgWinPct = wins.length > 0 ? parseFloat((wins.reduce((s, t) => s + t.netPnlPct, 0) / wins.length).toFixed(2)) : 0;
    const avgLossPct = losses.length > 0 ? parseFloat((losses.reduce((s, t) => s + t.netPnlPct, 0) / losses.length).toFixed(2)) : 0;
    const profitFactor = grossLoss > 0 ? parseFloat((grossProfit / grossLoss).toFixed(2)) : (grossProfit > 0 ? 99 : 0);

    return {
      totalTrades,
      winCount: wins.length,
      lossCount: losses.length,
      winratePct: parseFloat(((wins.length / totalTrades) * 100).toFixed(1)),
      totalNetPnlVnd: Math.round(totalNetPnlVnd),
      avgWinPct,
      avgLossPct,
      profitFactor,
    };
  }
}

module.exports = { LedgerService, createInitialLedger };
