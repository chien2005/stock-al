/**
 * V11 OMS — Broker Reconciler (Section 4.2, A10, O01, O03, O04, O08, O09, O11)
 * Synchronizes local PositionStore & FillLedger against broker truth:
 * - On boot/morning: restores open exposure before resetting metrics, never assumes flat.
 * - On manual trade or conflicting side/qty mismatch: transitions to HALTED, zero auto-orders.
 * - On order status check: confirms ACK -> FILL, partial fills, or reject/cancel.
 */

const entradeConfig = require('../entradeConfig');
const { OMS_STATES } = require('./positionStore');

class BrokerReconciler {
  constructor({
    adapter,
    positionStore,
    fillLedger,
    riskGate = null,
    journal = null,
    clock = null,
    emergencyDefaultStopPts = entradeConfig.riskRules.maxInitialSL || 5.8,
    verifyPollAttempts = 4,
    verifyPollIntervalMs = 350,
  }) {
    this.adapter = adapter;
    this.positionStore = positionStore;
    this.fillLedger = fillLedger;
    this.riskGate = riskGate;
    this.journal = journal;
    this.clock = clock || { now: () => Date.now() };
    this.emergencyDefaultStopPts = emergencyDefaultStopPts;
    this.verifyPollAttempts = Math.max(1, Number(verifyPollAttempts) || 3);
    this.verifyPollIntervalMs = Math.max(0, Number(verifyPollIntervalMs) || 0);
  }

  /**
   * Full account & exposure reconciliation (boot / morning / timeout recovery / periodic check).
   * @param {object} options - { isStartup: boolean }
   */
  async reconcileAll(options = {}) {
    const now = this.clock.now();
    const priorPosition = this.positionStore.position ? { ...this.positionStore.position } : null;
    const priorPending = this.positionStore.pendingIntent ? { ...this.positionStore.pendingIntent } : null;
    const priorState = this.positionStore.state;

    if (priorState !== OMS_STATES.HALTED) {
      this.positionStore.setReconciling(options.reason || 'BROKER_RECONCILE');
    } else if (!options.allowRecoveryFromHalt) {
      return { ok: false, state: OMS_STATES.HALTED, reasonCode: 'ALREADY_HALTED' };
    } else {
      this.positionStore.recoverFromHalt('OPERATOR_RECONCILE_RECOVERY');
    }

    const [dealsRes, ordersRes, balanceRes] = await Promise.all([
      this.adapter.fetchDeals(),
      this.adapter.fetchOrders(),
      this.adapter.fetchBalance(),
    ]);

    if (!dealsRes.success || !ordersRes.success || !balanceRes?.success) {
      const reasonCode = 'BROKER_RECONCILE_UNAVAILABLE';
      this.positionStore.halt(reasonCode, {
        dealsOk: Boolean(dealsRes?.success),
        ordersOk: Boolean(ordersRes?.success),
        balanceOk: Boolean(balanceRes?.success),
      });
      this.riskGate?.tripCircuitBreaker(reasonCode);
      return { ok: false, state: OMS_STATES.HALTED, reasonCode };
    }

    const openDeals = (dealsRes.deals || []).filter(d => d.status === 'OPEN' && d.openQty > 0);

    // Multiple open contracts simultaneously is unsupported in V11 single-contract DEMO -> HALT
    if (openDeals.length > 1) {
      const reasonCode = 'MULTIPLE_OPEN_CONTRACTS_MISMATCH';
      this.positionStore.halt(reasonCode, { openDealCount: openDeals.length });
      this.riskGate?.tripCircuitBreaker(reasonCode);
      return { ok: false, state: OMS_STATES.HALTED, reasonCode, openDeals };
    }

    // Case 1: Broker confirms ZERO open exposure
    if (openDeals.length === 0) {
      // Check if there is still an active working entry order on the book
      const workingOrders = (ordersRes.orders || []).filter(o => o.status === 'PENDING' && o.remainingQty > 0);
      if (workingOrders.length > 0 && priorPending && priorState === OMS_STATES.ENTRY_PENDING) {
        // Working order still pending at broker — keep reconciling/warning, do NOT claim OPEN
        this.journal?.logEvent('RECONCILE', {
          outcome: 'WORKING_ORDER_UNFILLED',
          workingOrderCount: workingOrders.length,
        }, now);
        return {
          ok: true,
          state: this.positionStore.state,
          reasonCode: 'WORKING_ORDER_STILL_PENDING',
          balance: balanceRes,
          workingOrders,
        };
      }

      // If EXIT_PENDING and broker confirms 0 open deals -> exit order filled asynchronously!
      if (priorState === OMS_STATES.EXIT_PENDING && priorPosition) {
        const closeSide = priorPosition.side === 'LONG' ? 'SHORT' : 'LONG';
        const filledCloseOrders = (ordersRes.orders || []).filter(
          o => o.symbol === priorPosition.contractId && o.side === closeSide && o.matchedQty > 0 && o.matchedPrice > 0
        );
        const matchedClose = filledCloseOrders.length > 0 ? filledCloseOrders[filledCloseOrders.length - 1] : null;
        const fillPrice = matchedClose?.matchedPrice || priorPending?.triggerPrice || priorPosition.lastPrice || priorPosition.avgEntryPrice;
        const openLedgerQty = this.fillLedger.getOpenQuantity(priorPosition.contractId);
        let trade = null;
        if (openLedgerQty > 0 && Number.isFinite(fillPrice) && fillPrice > 0) {
          const ledgerRes = this.fillLedger.recordExitFill({
            fillId: `RECON_EXIT_${matchedClose?.orderId || priorPending?.orderIntentId || now}_${openLedgerQty}`,
            orderId: matchedClose?.orderId || null,
            orderIntentId: priorPending?.orderIntentId || null,
            positionId: priorPosition.positionId,
            contractId: priorPosition.contractId,
            closeSide,
            matchedQty: openLedgerQty,
            fillPrice,
            fillTs: matchedClose?.fillTs || now,
            exitTriggerPrice: priorPending?.triggerPrice || fillPrice,
            actualFeeVnd: matchedClose?.actualFeeVnd ?? null,
            actualTaxVnd: matchedClose?.actualTaxVnd ?? null,
            reason: priorPending?.reason || 'RECONCILED_PENDING_EXIT_FILLED',
            mfe: priorPosition.mfe,
            mae: priorPosition.mae,
          });
          trade = ledgerRes?.trade || null;
        }
        this.positionStore.confirmFlat('RECONCILED_PENDING_EXIT_FILLED', {
          positionId: priorPosition.positionId,
          fillPrice,
        });
        this.journal?.logEvent('RECONCILE', {
          outcome: 'RECONCILED_EXIT_CONFIRMED_FLAT',
          fillPrice,
          equity: balanceRes.totalCash,
        }, now);
        return {
          ok: true,
          state: OMS_STATES.FLAT,
          reasonCode: 'RECONCILED_EXIT_CONFIRMED_FLAT',
          reconciledCloseTrade: trade,
          balance: balanceRes,
        };
      }

      // If local state believed we had an OPEN position and no exit was requested -> manual close mismatch!
      if (!options.isStartup && priorState === OMS_STATES.OPEN && priorPosition) {
        const reasonCode = 'MANUAL_CLOSE_OR_EXTERNAL_FLAT_MISMATCH';
        this.positionStore.halt(reasonCode, {
          expectedContract: priorPosition.contractId,
          expectedQty: priorPosition.confirmedQty,
        });
        this.riskGate?.tripCircuitBreaker(reasonCode);
        return { ok: false, state: OMS_STATES.HALTED, reasonCode };
      }

      this.positionStore.confirmFlat('BROKER_CONFIRMED_ZERO_EXPOSURE');
      this.journal?.logEvent('RECONCILE', { outcome: 'CONFIRMED_FLAT', equity: balanceRes.totalCash }, now);
      return {
        ok: true,
        state: OMS_STATES.FLAT,
        reasonCode: 'CONFIRMED_FLAT',
        balance: balanceRes,
      };
    }

    // Case 2: Broker confirms an OPEN deal
    const deal = openDeals[0];
    if (!entradeConfig.isBrokerVerifiedContractSymbol(deal.symbol) || !deal.side || !deal.avgEntryPrice) {
      const reasonCode = 'INVALID_BROKER_DEAL_PAYLOAD';
      this.positionStore.halt(reasonCode, { deal });
      this.riskGate?.tripCircuitBreaker(reasonCode);
      return { ok: false, state: OMS_STATES.HALTED, reasonCode };
    }

    // Check for manual/unexpected trade mismatch when not on startup or timeout recovery (O11)
    if (!options.isStartup && !priorPending) {
      if (!priorPosition) {
        const reasonCode = 'UNEXPECTED_MANUAL_BROKER_EXPOSURE';
        this.positionStore.halt(reasonCode, { brokerSymbol: deal.symbol, brokerSide: deal.side, brokerQty: deal.openQty });
        this.riskGate?.tripCircuitBreaker(reasonCode);
        return { ok: false, state: OMS_STATES.HALTED, reasonCode };
      }
      if (
        priorPosition.contractId !== deal.symbol ||
        priorPosition.side !== deal.side ||
        priorPosition.confirmedQty !== deal.openQty
      ) {
        const reasonCode = 'BROKER_POSITION_MISMATCH';
        this.positionStore.halt(reasonCode, {
          local: { contractId: priorPosition.contractId, side: priorPosition.side, qty: priorPosition.confirmedQty },
          broker: { contractId: deal.symbol, side: deal.side, qty: deal.openQty },
        });
        this.riskGate?.tripCircuitBreaker(reasonCode);
        return { ok: false, state: OMS_STATES.HALTED, reasonCode };
      }
    }

    // Restore / confirm open position (O09: restart / 08:59 overnight check / ENTRY_PENDING fill confirmation!)
    // Thòng sẵn 2 phương án qua đêm:
    //   PA-A: Sàn giữ nguyên giá vốn gốc (vd 1774.6, chênh <= 0.5đ) -> giữ nguyên SL/TP cũ nếu hợp lệ.
    //   PA-B: Sàn reset giá vốn về giá đóng cửa/mở cửa mới (vd 1768.8, chênh > 0.5đ) -> tự neo lại SL/TP1/TP2 quanh giá vốn mới!
    const matchesPriorPos = Boolean(
      priorPosition && priorPosition.contractId === deal.symbol && priorPosition.side === deal.side
    );
    const sameCostBasis = Boolean(
      matchesPriorPos &&
      Number.isFinite(priorPosition.avgEntryPrice) &&
      Math.abs(deal.avgEntryPrice - priorPosition.avgEntryPrice) <= 0.5
    );
    const matchesPendingEntry = Boolean(
      priorPending &&
      priorPending.action === 'ENTRY' &&
      priorPending.contractId === deal.symbol &&
      priorPending.side === deal.side
    );

    const isLongDeal = deal.side === 'LONG';
    const defaultStop = Number((isLongDeal
      ? deal.avgEntryPrice - this.emergencyDefaultStopPts
      : deal.avgEntryPrice + this.emergencyDefaultStopPts).toFixed(1));
    const rules = this.riskGate?.rules || entradeConfig.riskRules;
    const tp1Pts = rules.tp1Points ?? 4.5;
    const tp2Pts = rules.tp2Points ?? 6.5;
    const defaultTp1 = Number((isLongDeal ? deal.avgEntryPrice + tp1Pts : deal.avgEntryPrice - tp1Pts).toFixed(1));
    const defaultTp2 = Number((isLongDeal ? deal.avgEntryPrice + tp2Pts : deal.avgEntryPrice - tp2Pts).toFixed(1));

    const isValidStopForEntry = (stopVal) => Number.isFinite(stopVal) && stopVal > 0 && (
      isLongDeal ? stopVal < deal.avgEntryPrice : stopVal > deal.avgEntryPrice
    );
    const isValidLockedOrInitialStop = (stopVal, locked) => Number.isFinite(stopVal) && stopVal > 0 && (
      locked ? true : isValidStopForEntry(stopVal)
    );

    const candidatePriorStop = sameCostBasis && isValidLockedOrInitialStop(priorPosition.hardStop, priorPosition.tp1Hit || priorPosition.isLocked)
      ? priorPosition.hardStop
      : null;
    const candidatePendingStop = matchesPendingEntry && isValidStopForEntry(priorPending.hardStop)
      ? priorPending.hardStop
      : null;
    const restoredStop = candidatePriorStop ?? candidatePendingStop ?? defaultStop;

    const restoredSoftStop = sameCostBasis && Number.isFinite(priorPosition.softStop) && isValidLockedOrInitialStop(priorPosition.softStop, priorPosition.tp1Hit || priorPosition.isLocked)
      ? priorPosition.softStop
      : (matchesPendingEntry && isValidStopForEntry(priorPending.softStop) ? priorPending.softStop : restoredStop);

    const restoredTp1 = sameCostBasis && Number.isFinite(priorPosition.tp1) && (isLongDeal ? priorPosition.tp1 > deal.avgEntryPrice : priorPosition.tp1 < deal.avgEntryPrice)
      ? priorPosition.tp1
      : defaultTp1;
    const restoredTp2 = sameCostBasis && Number.isFinite(priorPosition.tp2) && (isLongDeal ? priorPosition.tp2 > restoredTp1 : priorPosition.tp2 < restoredTp1)
      ? priorPosition.tp2
      : defaultTp2;
    const rawCandidateTp3 = sameCostBasis
      ? priorPosition.tp3
      : (matchesPendingEntry ? priorPending.tp3 : null);
    const restoredTp3 = Number.isFinite(rawCandidateTp3) && (isLongDeal ? rawCandidateTp3 > restoredTp2 : rawCandidateTp3 < restoredTp2)
      ? rawCandidateTp3
      : null;

    const restoredTpTarget = `TP1 ${restoredTp1.toFixed(1)} (+${tp1Pts}đ, 60%) | TP2 ${restoredTp2.toFixed(1)} (+${tp2Pts}đ, 20%) | TP3 ${Number.isFinite(restoredTp3) ? restoredTp3.toFixed(1) : 'Đảo chiều'} (20%)`;
    const restoredInitialQty = sameCostBasis && Number.isInteger(priorPosition.initialQty)
      ? Math.max(priorPosition.initialQty, deal.openQty)
      : Math.max(deal.initialQty || deal.openQty, deal.openQty);
    const overnightCostReset = Boolean(matchesPriorPos && !sameCostBasis);

    // ── CRITICAL FIX (EXIT_PENDING Partial-Close Recovery):
    // Nếu trước đó đang ở EXIT_PENDING (ví dụ vừa gửi lệnh hạ 3/5 HĐ tại 50% SL hoặc TP1/TP2 nhưng /orders trả PENDING)
    // và nay /deals xác nhận số HĐ trên sàn đã giảm (5 -> 2 HĐ), phải ghi nhận đủ partial close, bảo toàn cờ halfSlCutDone/tp1Hit/tp2Hit
    // và chuyển trạng thái ngay về OPEN (2 HĐ) để ExitArbiter tiếp tục bảo vệ Hard SL!
    let reconciledPartialClose = null;
    let nextTp1Hit = sameCostBasis ? Boolean(priorPosition.tp1Hit) : false;
    let nextTp2Hit = sameCostBasis ? Boolean(priorPosition.tp2Hit) : false;
    let nextTp1ClosedQty = sameCostBasis ? (priorPosition.tp1ClosedQty || 0) : 0;
    let nextTp2ClosedQty = sameCostBasis ? (priorPosition.tp2ClosedQty || 0) : 0;
    let nextHalfSlCutDone = sameCostBasis ? Boolean(priorPosition.halfSlCutDone) : false;
    let nextHalfSlCutQty = sameCostBasis ? (priorPosition.halfSlCutQty || 0) : 0;
    let finalHardStop = restoredStop;
    let finalSoftStop = restoredSoftStop;

    const wasPendingExit = (priorState === OMS_STATES.EXIT_PENDING || priorState === OMS_STATES.RECONCILING) &&
      priorPending?.action === 'EXIT' &&
      matchesPriorPos &&
      Number.isInteger(priorPosition.confirmedQty);

    if (wasPendingExit && deal.openQty < priorPosition.confirmedQty) {
      const closedQty = priorPosition.confirmedQty - deal.openQty;
      const closeSide = priorPosition.side === 'LONG' ? 'SHORT' : 'LONG';
      const filledCloseOrders = (ordersRes.orders || []).filter(
        o => o.symbol === priorPosition.contractId && o.side === closeSide && o.matchedQty > 0 && o.matchedPrice > 0
      );
      const matchedClose = filledCloseOrders.length > 0 ? filledCloseOrders[filledCloseOrders.length - 1] : null;
      const dealClosedPx = Number(deal?.raw?.averageClosedPrice || 0);
      const fillPrice = matchedClose?.matchedPrice || (dealClosedPx > 0 ? dealClosedPx : null) || priorPending?.triggerPrice || priorPosition.lastPrice || deal.avgEntryPrice;

      let partialTrade = null;
      const openLedgerQty = this.fillLedger.getOpenQuantity(priorPosition.contractId);
      if (openLedgerQty >= closedQty && Number.isFinite(fillPrice) && fillPrice > 0) {
        const ledgerRes = this.fillLedger.recordExitFill({
          fillId: `RECON_PARTIAL_${matchedClose?.orderId || priorPending?.orderIntentId || now}_${closedQty}`,
          orderId: matchedClose?.orderId || null,
          orderIntentId: priorPending?.orderIntentId || null,
          positionId: priorPosition.positionId,
          contractId: priorPosition.contractId,
          closeSide,
          matchedQty: closedQty,
          fillPrice,
          fillTs: matchedClose?.fillTs || now,
          exitTriggerPrice: priorPending?.triggerPrice || fillPrice,
          actualFeeVnd: matchedClose?.actualFeeVnd ?? null,
          actualTaxVnd: matchedClose?.actualTaxVnd ?? null,
          reason: priorPending?.reason || 'RECONCILED_PARTIAL_EXIT_FILLED',
          mfe: priorPosition.mfe,
          mae: priorPosition.mae,
        });
        partialTrade = ledgerRes?.trade || null;
      }

      const milestone = String(priorPending?.tpMilestone || '').toUpperCase();
      const pendingCode = String(priorPending?.reasonCode || '').toUpperCase();
      if (milestone === 'HALF_SL' || pendingCode.includes('HALF_SL')) {
        nextHalfSlCutDone = true;
        nextHalfSlCutQty += closedQty;
      } else if (milestone === 'TP1' || pendingCode.includes('TP1')) {
        nextTp1Hit = true;
        nextTp1ClosedQty += closedQty;
        if (Number.isFinite(priorPending?.newHardStop)) finalHardStop = priorPending.newHardStop;
        if (Number.isFinite(priorPending?.newSoftStop)) finalSoftStop = priorPending.newSoftStop;
      } else if (milestone === 'TP2' || pendingCode.includes('TP2')) {
        nextTp1Hit = true;
        nextTp2Hit = true;
        nextTp2ClosedQty += closedQty;
        if (Number.isFinite(priorPending?.newHardStop)) finalHardStop = priorPending.newHardStop;
        if (Number.isFinite(priorPending?.newSoftStop)) finalSoftStop = priorPending.newSoftStop;
      }

      reconciledPartialClose = {
        closedQty,
        residualQty: deal.openQty,
        fillPrice,
        trade: partialTrade,
        tpMilestone: priorPending?.tpMilestone || (pendingCode.includes('HALF_SL') ? 'HALF_SL' : null),
        reasonCode: priorPending?.reasonCode || 'RECONCILED_PARTIAL_EXIT_FILLED',
      };
    } else if (wasPendingExit && deal.openQty === priorPosition.confirmedQty) {
      // Lệnh đóng pending đã treo > 15s mà số HĐ trên sàn vẫn chưa giảm -> hủy lệnh làm việc cũ (nếu còn) để trả về OPEN cho SL bắn lệnh mới!
      const pendingAgeMs = now - (priorPending?.orderSubmitTs || 0);
      const closeSide = priorPosition.side === 'LONG' ? 'SHORT' : 'LONG';
      const staleWorkingCloses = (ordersRes.orders || []).filter(
        o => o.status === 'PENDING' && o.remainingQty > 0 && o.symbol === priorPosition.contractId && o.side === closeSide
      );
      if (staleWorkingCloses.length > 0 && pendingAgeMs >= 15000 && typeof this.adapter.cancelOrder === 'function') {
        for (const wo of staleWorkingCloses) {
          if (wo.orderId) {
            await this.adapter.cancelOrder(wo.orderId).catch(() => {});
          }
        }
      }
    }

    this.fillLedger.seedOpenExposureFromReconcile({
      contractId: deal.symbol,
      side: deal.side,
      confirmedQty: deal.openQty,
      avgEntryPrice: deal.avgEntryPrice,
      fillTs: sameCostBasis ? priorPosition.firstFillTs : now,
      dealId: deal.dealId,
    });
    if (overnightCostReset) {
      this.fillLedger.reanchorOpenLotPrice(deal.symbol, deal.avgEntryPrice);
    }

    this.positionStore.confirmOpenPosition({
      positionId: sameCostBasis ? priorPosition.positionId : null,
      contractId: deal.symbol,
      side: deal.side,
      confirmedQty: deal.openQty,
      initialQty: restoredInitialQty,
      avgEntryPrice: deal.avgEntryPrice,
      hardStop: finalHardStop,
      softStop: finalSoftStop,
      tp1: restoredTp1,
      tp2: restoredTp2,
      tp3: restoredTp3,
      tpTarget: restoredTpTarget,
      tp1Hit: nextTp1Hit,
      tp2Hit: nextTp2Hit,
      tp1ClosedQty: nextTp1ClosedQty,
      tp2ClosedQty: nextTp2ClosedQty,
      halfSlCutDone: nextHalfSlCutDone,
      halfSlCutQty: nextHalfSlCutQty,
      isOvernightRestored: Boolean(options.isStartup),
      postOpenPriceSynced: !Boolean(options.isStartup),
      brokerDealVerified: true,
      fillTs: sameCostBasis ? priorPosition.firstFillTs : now,
      signalPrice: matchesPendingEntry ? priorPending.signalPrice : deal.avgEntryPrice,
      reason: sameCostBasis
        ? priorPosition.reason
        : (matchesPendingEntry ? priorPending.reason : (options.isStartup ? 'OVERNIGHT_POSITION_RESTORED' : 'RESTORED_FROM_BROKER_RECONCILE')),
    });

    this.journal?.logEvent('RECONCILE', {
      outcome: reconciledPartialClose
        ? 'RECONCILED_PENDING_PARTIAL_EXIT_FILLED'
        : (matchesPendingEntry ? 'RECONCILED_PENDING_ENTRY_FILLED' : 'RESTORED_OPEN_EXPOSURE'),
      contractId: deal.symbol,
      side: deal.side,
      confirmedQty: deal.openQty,
      initialQty: restoredInitialQty,
      avgEntryPrice: deal.avgEntryPrice,
      hardStop: finalHardStop,
      reconciledClosedQty: reconciledPartialClose?.closedQty || 0,
      isOvernightRestored: Boolean(options.isStartup),
    }, now);

    return {
      ok: true,
      state: OMS_STATES.OPEN,
      reasonCode: reconciledPartialClose
        ? 'RECONCILED_PENDING_PARTIAL_EXIT_FILLED'
        : (matchesPendingEntry ? 'RECONCILED_PENDING_ENTRY_FILLED' : 'RESTORED_OPEN_EXPOSURE'),
      reconciledPendingEntry: matchesPendingEntry,
      reconciledPartialClose,
      balance: balanceRes,
      deal,
    };
  }

  /**
   * Mandatory post-order broker truth verification (GET /derivative/deals + /derivative/orders).
   * Polls briefly until broker deals reflect expected post-order exposure so we NEVER falsely mark
   * an entry/TP/SL/close task complete before the broker account state confirms it!
   */
  async verifyPostOrderBrokerState({
    leg, // 'ENTRY' | 'EXIT'
    contractId,
    positionSide,
    priorOpenQty = 0,
    expectedQty = 0, // expected openQty after order completes (e.g. 5 after entry, 2 after TP1, 0 after full close)
    maxAttempts = null,
  }) {
    const normalizedSide = String(positionSide || '').toUpperCase();
    const attempts = Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : this.verifyPollAttempts;
    let lastDealsRes = null;
    let lastBrokerQty = null;
    let lastDeal = null;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (attempt > 1 && this.verifyPollIntervalMs > 0) {
        await new Promise(resolve => setTimeout(resolve, this.verifyPollIntervalMs));
      }

      const dealsRes = await this.adapter.fetchDeals();
      lastDealsRes = dealsRes;
      if (!dealsRes || !dealsRes.success) {
        continue;
      }

      const matchingDeal = (dealsRes.deals || []).find(
        d => d.status === 'OPEN' && d.symbol === contractId && d.side === normalizedSide && d.openQty > 0
      ) || null;
      const brokerOpenQty = matchingDeal ? matchingDeal.openQty : 0;
      lastBrokerQty = brokerOpenQty;
      lastDeal = matchingDeal;

      if (leg === 'ENTRY') {
        if (brokerOpenQty > priorOpenQty) {
          return {
            verified: true,
            brokerResponded: true,
            brokerOpenQty,
            deal: matchingDeal,
            avgEntryPrice: matchingDeal?.avgEntryPrice || null,
            reasonCode: brokerOpenQty === expectedQty ? 'BROKER_ENTRY_EXACT_MATCH' : 'BROKER_ENTRY_QTY_SYNCED',
          };
        }
      } else if (leg === 'EXIT') {
        if (expectedQty === 0 && brokerOpenQty === 0) {
          return {
            verified: true,
            brokerResponded: true,
            brokerOpenQty: 0,
            deal: null,
            reasonCode: 'BROKER_CONFIRMED_FLAT',
          };
        }
        if (expectedQty > 0 && brokerOpenQty > 0 && brokerOpenQty <= expectedQty) {
          return {
            verified: true,
            brokerResponded: true,
            brokerOpenQty,
            deal: matchingDeal,
            reasonCode: brokerOpenQty === expectedQty ? 'BROKER_PARTIAL_EXACT_MATCH' : 'BROKER_PARTIAL_QTY_SYNCED',
          };
        }
        if (expectedQty > 0 && brokerOpenQty === 0) {
          return {
            verified: true,
            brokerResponded: true,
            brokerOpenQty: 0,
            deal: null,
            reasonCode: 'BROKER_CONFIRMED_FULL_CLOSE_ON_PARTIAL',
          };
        }
      }
    }

    if (!lastDealsRes || !lastDealsRes.success) {
      return {
        verified: false,
        brokerResponded: false,
        brokerOpenQty: null,
        deal: null,
        reasonCode: lastDealsRes?.code || 'BROKER_STATE_VERIFY_UNAVAILABLE',
      };
    }

    return {
      verified: false,
      brokerResponded: true,
      brokerOpenQty: lastBrokerQty,
      deal: lastDeal,
      reasonCode: leg === 'ENTRY' ? 'BROKER_ENTRY_NOT_VISIBLE_IN_DEALS' : 'BROKER_EXIT_RESIDUAL_STILL_OPEN',
    };
  }

  /**
   * Resolves a specific submitted order by querying broker orders & deals (ACK -> FILL / PARTIAL / REJECT).
   * Polls briefly when broker returns PENDING (Entrade Papertrade MTL matching takes ~150-600ms).
   * Supports deals-based fill verification for BOTH entry and exit (Papertrade removes matched orders from active orders list).
   */
  async VerifyOrderOutcome({
    orderId = null,
    contractId,
    side,
    expectedQty,
    immediateSnapshot = null,
    isEntry = false,
    isExit = false,
    priorOpenQty = null,
    positionSide = null,
    fallbackPrice = null,
  }) {
    // 1. If immediate ACK snapshot already contains full verified fill
    if (
      immediateSnapshot &&
      immediateSnapshot.status === 'FILLED' &&
      immediateSnapshot.matchedQty === expectedQty &&
      immediateSnapshot.matchedPrice > 0
    ) {
      return {
        resolution: 'FILLED',
        orderId: immediateSnapshot.orderId || orderId,
        matchedQty: immediateSnapshot.matchedQty,
        remainingQty: 0,
        fillPrice: immediateSnapshot.matchedPrice,
        fillTs: immediateSnapshot.fillTs || this.clock.now(),
        actualFeeVnd: immediateSnapshot.actualFeeVnd,
        actualTaxVnd: immediateSnapshot.actualTaxVnd,
      };
    }

    let lastPendingResult = null;
    for (let attempt = 1; attempt <= this.verifyPollAttempts; attempt++) {
      if (attempt > 1 && this.verifyPollIntervalMs > 0) {
        await new Promise(resolve => setTimeout(resolve, this.verifyPollIntervalMs));
      }

      const ordersRes = await this.adapter.fetchOrders();
      if (!ordersRes.success) {
        return {
          resolution: 'UNKNOWN',
          reasonCode: ordersRes.code || 'ORDERS_QUERY_FAILED',
        };
      }

      const candidates = (ordersRes.orders || []).filter(o => {
        if (orderId && o.orderId) return String(o.orderId) === String(orderId);
        return o.symbol === contractId && o.side === side;
      });

      if (candidates.length === 0) {
        if (
          immediateSnapshot &&
          immediateSnapshot.status === 'PARTIAL' &&
          immediateSnapshot.matchedQty > 0 &&
          immediateSnapshot.matchedPrice > 0
        ) {
          return {
            resolution: 'PARTIAL',
            orderId: immediateSnapshot.orderId || orderId,
            matchedQty: immediateSnapshot.matchedQty,
            remainingQty: immediateSnapshot.remainingQty,
            fillPrice: immediateSnapshot.matchedPrice,
            fillTs: immediateSnapshot.fillTs || this.clock.now(),
            actualFeeVnd: immediateSnapshot.actualFeeVnd,
            actualTaxVnd: immediateSnapshot.actualTaxVnd,
          };
        }

        // On Entrade Papertrade, a freshly matched MTL entry may immediately appear in deals while absent from active orders
        if (isEntry && typeof this.adapter.fetchDeals === 'function') {
          const dealsRes = await this.adapter.fetchDeals();
          if (dealsRes?.success) {
            const matchedDeal = (dealsRes.deals || []).find(
              d => d.status === 'OPEN' && d.symbol === contractId && d.side === side && d.openQty > 0 && d.avgEntryPrice > 0
            );
            if (matchedDeal) {
              const filledQty = Math.min(expectedQty, matchedDeal.openQty);
              const isFull = filledQty >= expectedQty;
              return {
                resolution: isFull ? 'FILLED' : 'PARTIAL',
                orderId: immediateSnapshot?.orderId || orderId || matchedDeal.dealId,
                matchedQty: filledQty,
                remainingQty: Math.max(0, expectedQty - filledQty),
                fillPrice: matchedDeal.avgEntryPrice,
                fillTs: matchedDeal.createdTs || this.clock.now(),
                actualFeeVnd: null,
                actualTaxVnd: null,
              };
            }
          }
        }

        // On Entrade Papertrade, a freshly matched MTL exit may disappear from active orders and immediately reduce/close the deal
        if (isExit && Number.isInteger(priorOpenQty) && priorOpenQty > 0 && typeof this.adapter.fetchDeals === 'function') {
          const dealsRes = await this.adapter.fetchDeals();
          if (dealsRes?.success) {
            const targetPosSide = positionSide || (side === 'LONG' ? 'SHORT' : 'LONG');
            const matchingDeal = (dealsRes.deals || []).find(
              d => d.status === 'OPEN' && d.symbol === contractId && d.side === targetPosSide
            );
            const currentBrokerQty = matchingDeal ? matchingDeal.openQty : 0;
            const deltaClosed = priorOpenQty - currentBrokerQty;
            if (deltaClosed > 0) {
              const closedQty = Math.min(expectedQty, deltaClosed);
              const isFull = closedQty >= expectedQty;
              const dealClosedPx = Number(matchingDeal?.raw?.averageClosedPrice || 0);
              const resolvedPx = dealClosedPx > 0
                ? dealClosedPx
                : (Number.isFinite(fallbackPrice) && fallbackPrice > 0 ? fallbackPrice : null);
              if (resolvedPx > 0) {
                return {
                  resolution: isFull ? 'FILLED' : 'PARTIAL',
                  orderId: immediateSnapshot?.orderId || orderId || matchingDeal?.dealId || null,
                  matchedQty: closedQty,
                  remainingQty: Math.max(0, expectedQty - closedQty),
                  fillPrice: resolvedPx,
                  fillTs: this.clock.now(),
                  actualFeeVnd: null,
                  actualTaxVnd: null,
                };
              }
            }
          }
        }

        if (immediateSnapshot && immediateSnapshot.orderId) {
          lastPendingResult = {
            resolution: 'PENDING',
            orderId: immediateSnapshot.orderId,
            matchedQty: 0,
            remainingQty: expectedQty,
          };
          continue;
        }
        return {
          resolution: 'UNKNOWN',
          reasonCode: 'ORDER_NOT_FOUND_ON_BROKER',
        };
      }

      const matchedOrder = candidates[candidates.length - 1];
      if (matchedOrder.status === 'FILLED') {
        const resolvedFillPrice = matchedOrder.matchedPrice > 0
          ? matchedOrder.matchedPrice
          : (Number.isFinite(fallbackPrice) && fallbackPrice > 0 ? fallbackPrice : 0);
        if (resolvedFillPrice > 0) {
          return {
            resolution: 'FILLED',
            orderId: matchedOrder.orderId,
            matchedQty: matchedOrder.matchedQty > 0 ? matchedOrder.matchedQty : expectedQty,
            remainingQty: 0,
            fillPrice: resolvedFillPrice,
            fillTs: matchedOrder.fillTs || this.clock.now(),
            actualFeeVnd: matchedOrder.actualFeeVnd,
            actualTaxVnd: matchedOrder.actualTaxVnd,
          };
        }
      }

      if (matchedOrder.status === 'PARTIAL' && matchedOrder.matchedQty > 0) {
        const resolvedFillPrice = matchedOrder.matchedPrice > 0
          ? matchedOrder.matchedPrice
          : (Number.isFinite(fallbackPrice) && fallbackPrice > 0 ? fallbackPrice : 0);
        if (resolvedFillPrice > 0) {
          return {
            resolution: 'PARTIAL',
            orderId: matchedOrder.orderId,
            matchedQty: matchedOrder.matchedQty,
            remainingQty: matchedOrder.remainingQty,
            fillPrice: resolvedFillPrice,
            fillTs: matchedOrder.fillTs || this.clock.now(),
            actualFeeVnd: matchedOrder.actualFeeVnd,
            actualTaxVnd: matchedOrder.actualTaxVnd,
          };
        }
      }

      if (matchedOrder.status === 'REJECTED' || matchedOrder.status === 'CANCELLED') {
        return {
          resolution: 'REJECTED_OR_CANCELLED',
          orderId: matchedOrder.orderId,
          matchedQty: 0,
          remainingQty: 0,
          rawStatus: matchedOrder.rawStatus,
        };
      }

      // CRITICAL FIX (Entrade Papertrade lag): ngay cả khi /orders vẫn đang báo status PENDING (hoặc chưa điền matchedPrice),
      // kiểm tra luôn /deals xem số HĐ mở trên sàn đã giảm (EXIT) hay đã tăng (ENTRY) chưa để KHÔNG BAO GIỜ treo EXIT_PENDING oan!
      if (isExit && Number.isInteger(priorOpenQty) && priorOpenQty > 0 && typeof this.adapter.fetchDeals === 'function') {
        const dealsRes = await this.adapter.fetchDeals();
        if (dealsRes?.success) {
          const targetPosSide = positionSide || (side === 'LONG' ? 'SHORT' : 'LONG');
          const matchingDeal = (dealsRes.deals || []).find(
            d => d.status === 'OPEN' && d.symbol === contractId && d.side === targetPosSide
          );
          const currentBrokerQty = matchingDeal ? matchingDeal.openQty : 0;
          const deltaClosed = priorOpenQty - currentBrokerQty;
          if (deltaClosed > 0) {
            const closedQty = Math.min(expectedQty, deltaClosed);
            const isFull = closedQty >= expectedQty;
            const dealClosedPx = Number(matchingDeal?.raw?.averageClosedPrice || 0);
            const resolvedPx = (matchedOrder.matchedPrice > 0 ? matchedOrder.matchedPrice : null) ||
              (dealClosedPx > 0 ? dealClosedPx : null) ||
              (Number.isFinite(fallbackPrice) && fallbackPrice > 0 ? fallbackPrice : null);
            if (resolvedPx > 0) {
              return {
                resolution: isFull ? 'FILLED' : 'PARTIAL',
                orderId: matchedOrder.orderId || immediateSnapshot?.orderId || orderId,
                matchedQty: closedQty,
                remainingQty: Math.max(0, expectedQty - closedQty),
                fillPrice: resolvedPx,
                fillTs: this.clock.now(),
                actualFeeVnd: matchedOrder.actualFeeVnd ?? null,
                actualTaxVnd: matchedOrder.actualTaxVnd ?? null,
              };
            }
          }
        }
      }

      lastPendingResult = {
        resolution: 'PENDING',
        orderId: matchedOrder.orderId,
        matchedQty: 0,
        remainingQty: matchedOrder.remainingQty || expectedQty,
      };
    }

    return lastPendingResult || {
      resolution: 'PENDING',
      orderId: immediateSnapshot?.orderId || orderId,
      matchedQty: 0,
      remainingQty: expectedQty,
    };
  }
}

module.exports = {
  BrokerReconciler,
};
