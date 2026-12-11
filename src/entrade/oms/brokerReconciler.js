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
  constructor({ adapter, positionStore, fillLedger, riskGate = null, journal = null, clock = null, emergencyDefaultStopPts = 5.8 }) {
    this.adapter = adapter;
    this.positionStore = positionStore;
    this.fillLedger = fillLedger;
    this.riskGate = riskGate;
    this.journal = journal;
    this.clock = clock || { now: () => Date.now() };
    this.emergencyDefaultStopPts = emergencyDefaultStopPts;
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

    // Restore / confirm open position (O09: restart with open broker exposure!)
    const restoredStop = priorPosition && priorPosition.contractId === deal.symbol && priorPosition.side === deal.side
      ? priorPosition.hardStop
      : Number((deal.side === 'LONG'
        ? deal.avgEntryPrice - this.emergencyDefaultStopPts
        : deal.avgEntryPrice + this.emergencyDefaultStopPts).toFixed(1));

    this.fillLedger.seedOpenExposureFromReconcile({
      contractId: deal.symbol,
      side: deal.side,
      confirmedQty: deal.openQty,
      avgEntryPrice: deal.avgEntryPrice,
      fillTs: priorPosition?.firstFillTs || now,
      dealId: deal.dealId,
    });

    this.positionStore.confirmOpenPosition({
      positionId: priorPosition?.positionId || null,
      contractId: deal.symbol,
      side: deal.side,
      confirmedQty: deal.openQty,
      avgEntryPrice: deal.avgEntryPrice,
      hardStop: restoredStop,
      softStop: priorPosition?.softStop || restoredStop,
      tp1: priorPosition?.tp1 || null,
      tp2: priorPosition?.tp2 || null,
      tpTarget: priorPosition?.tpTarget || null,
      fillTs: priorPosition?.firstFillTs || now,
      reason: priorPosition?.reason || 'RESTORED_FROM_BROKER_RECONCILE',
    });

    this.journal?.logEvent('RECONCILE', {
      outcome: 'RESTORED_OPEN_EXPOSURE',
      contractId: deal.symbol,
      side: deal.side,
      confirmedQty: deal.openQty,
      avgEntryPrice: deal.avgEntryPrice,
      hardStop: restoredStop,
    }, now);

    return {
      ok: true,
      state: OMS_STATES.OPEN,
      reasonCode: 'RESTORED_OPEN_EXPOSURE',
      balance: balanceRes,
      deal,
    };
  }

  /**
   * Resolves a specific submitted order by querying broker orders & deals (ACK -> FILL / PARTIAL / REJECT).
   */
  async VerifyOrderOutcome({ orderId = null, contractId, side, expectedQty, immediateSnapshot = null }) {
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

    // 2. Otherwise query broker orders list (ACK != FILL, O01!)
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
      if (immediateSnapshot && immediateSnapshot.orderId) {
        // Order was ACKed by HTTP, not yet visible in getOrders() -> still PENDING
        return {
          resolution: 'PENDING',
          orderId: immediateSnapshot.orderId,
          matchedQty: 0,
          remainingQty: expectedQty,
        };
      }
      return {
        resolution: 'UNKNOWN',
        reasonCode: 'ORDER_NOT_FOUND_ON_BROKER',
      };
    }

    const matchedOrder = candidates[candidates.length - 1];
    if (matchedOrder.status === 'FILLED' && matchedOrder.matchedPrice > 0) {
      return {
        resolution: 'FILLED',
        orderId: matchedOrder.orderId,
        matchedQty: matchedOrder.matchedQty,
        remainingQty: 0,
        fillPrice: matchedOrder.matchedPrice,
        fillTs: matchedOrder.fillTs || this.clock.now(),
        actualFeeVnd: matchedOrder.actualFeeVnd,
        actualTaxVnd: matchedOrder.actualTaxVnd,
      };
    }

    if (matchedOrder.status === 'PARTIAL' && matchedOrder.matchedQty > 0 && matchedOrder.matchedPrice > 0) {
      return {
        resolution: 'PARTIAL',
        orderId: matchedOrder.orderId,
        matchedQty: matchedOrder.matchedQty,
        remainingQty: matchedOrder.remainingQty,
        fillPrice: matchedOrder.matchedPrice,
        fillTs: matchedOrder.fillTs || this.clock.now(),
        actualFeeVnd: matchedOrder.actualFeeVnd,
        actualTaxVnd: matchedOrder.actualTaxVnd,
      };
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

    return {
      resolution: 'PENDING',
      orderId: matchedOrder.orderId,
      matchedQty: 0,
      remainingQty: matchedOrder.remainingQty || expectedQty,
    };
  }
}

module.exports = {
  BrokerReconciler,
};
