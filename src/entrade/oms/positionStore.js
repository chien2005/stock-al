/**
 * V11 OMS — Single-Owner Position & Lifecycle State Store (Section 4.2)
 * Legal transitions strictly enforced; monotonic stops & post-fill MFE/MAE.
 */

const fs = require('fs');
const path = require('path');

const OMS_STATES = Object.freeze({
  RECONCILING: 'RECONCILING',
  FLAT: 'FLAT',
  ENTRY_PENDING: 'ENTRY_PENDING',
  OPEN: 'OPEN',
  EXIT_PENDING: 'EXIT_PENDING',
  HALTED: 'HALTED',
});

const LEGAL_TRANSITIONS = Object.freeze({
  [OMS_STATES.RECONCILING]: new Set([OMS_STATES.RECONCILING, OMS_STATES.FLAT, OMS_STATES.OPEN, OMS_STATES.HALTED]),
  [OMS_STATES.FLAT]: new Set([OMS_STATES.ENTRY_PENDING, OMS_STATES.RECONCILING, OMS_STATES.HALTED, OMS_STATES.FLAT]),
  [OMS_STATES.ENTRY_PENDING]: new Set([OMS_STATES.OPEN, OMS_STATES.FLAT, OMS_STATES.RECONCILING, OMS_STATES.HALTED]),
  [OMS_STATES.OPEN]: new Set([OMS_STATES.EXIT_PENDING, OMS_STATES.RECONCILING, OMS_STATES.HALTED, OMS_STATES.OPEN]),
  [OMS_STATES.EXIT_PENDING]: new Set([OMS_STATES.OPEN, OMS_STATES.FLAT, OMS_STATES.RECONCILING, OMS_STATES.HALTED]),
  [OMS_STATES.HALTED]: new Set([OMS_STATES.RECONCILING, OMS_STATES.HALTED]),
});

class PositionStore {
  constructor(options = {}) {
    this.accountId = options.accountId || 'ENTRADE_DEMO';
    this.clock = options.clock || { now: () => Date.now() };
    this.journal = options.journal || null;
    this.stateFilePath = options.stateFilePath || null;

    this.state = options.initialState || OMS_STATES.RECONCILING;
    this.haltReason = null;
    this.epoch = 0;
    this.pendingIntent = null;
    this.position = null;
    this.lastUpdatedTs = this.clock.now();

    if (this.stateFilePath && options.autoRestore !== false) {
      this._loadFromDisk();
    }
  }

  canTransition(nextState) {
    const allowed = LEGAL_TRANSITIONS[this.state];
    return Boolean(allowed && allowed.has(nextState));
  }

  _transition(nextState, reason = '', meta = {}) {
    if (!this.canTransition(nextState)) {
      const err = new Error(`ILLEGAL_OMS_TRANSITION: Cannot transition from ${this.state} to ${nextState} (${reason})`);
      err.code = 'ILLEGAL_OMS_TRANSITION';
      throw err;
    }
    const prevState = this.state;
    this.state = nextState;
    this.lastUpdatedTs = this.clock.now();
    if (nextState === OMS_STATES.HALTED) {
      this.haltReason = reason || 'UNSPECIFIED_HALT';
    } else if (prevState === OMS_STATES.HALTED && nextState === OMS_STATES.RECONCILING) {
      this.haltReason = null;
    }

    this.journal?.logEvent('OMS_STATE_TRANSITION', {
      accountId: this.accountId,
      from: prevState,
      to: nextState,
      reason,
      epoch: this.epoch,
      ...meta,
    }, this.lastUpdatedTs);

    this._persistToDisk();
    return this.state;
  }

  setReconciling(reason = 'RECONCILE_START', meta = {}) {
    return this._transition(OMS_STATES.RECONCILING, reason, meta);
  }

  halt(reason, meta = {}) {
    return this._transition(OMS_STATES.HALTED, reason, meta);
  }

  recoverFromHalt(operatorNote = 'EXPLICIT_RECOVERY') {
    if (this.state !== OMS_STATES.HALTED) {
      return this.state;
    }
    return this._transition(OMS_STATES.RECONCILING, operatorNote);
  }

  confirmFlat(reason = 'CONFIRMED_ZERO_EXPOSURE', meta = {}) {
    this.position = null;
    this.pendingIntent = null;
    return this._transition(OMS_STATES.FLAT, reason, meta);
  }

  beginEntryPending(intent) {
    if (this.state !== OMS_STATES.FLAT) {
      const err = new Error(`CANNOT_OPEN_NOT_FLAT: Current state is ${this.state}`);
      err.code = 'OMS_NOT_FLAT';
      throw err;
    }
    this.pendingIntent = { ...intent };
    return this._transition(OMS_STATES.ENTRY_PENDING, 'ENTRY_SUBMITTING', {
      orderIntentId: intent.orderIntentId,
      contractId: intent.contractId,
      side: intent.side,
      qty: intent.quantity,
    });
  }

  confirmEntryRejected(reason = 'ENTRY_REJECTED', meta = {}) {
    if (this.state !== OMS_STATES.ENTRY_PENDING) {
      const err = new Error(`ILLEGAL_REJECT_STATE: Expected ENTRY_PENDING, got ${this.state}`);
      err.code = 'ILLEGAL_OMS_TRANSITION';
      throw err;
    }
    this.pendingIntent = null;
    this.position = null;
    return this._transition(OMS_STATES.FLAT, reason, meta);
  }

  /**
   * Opens or restores confirmed broker exposure. Only legal from ENTRY_PENDING or RECONCILING (or adding fill while OPEN).
   */
  confirmOpenPosition({
    positionId = null,
    contractId,
    chartCode = 'VN30F1M',
    side,
    confirmedQty,
    initialQty = null,
    avgEntryPrice,
    hardStop,
    softStop = null,
    tp1 = null,
    tp2 = null,
    tp3 = null,
    tpTarget = null,
    tp1Hit = false,
    tp2Hit = false,
    tp1ClosedQty = 0,
    tp2ClosedQty = 0,
    halfSlCutDone = false,
    halfSlCutQty = 0,
    holdingOvernightBigTrend = false,
    isOvernightRestored = false,
    postOpenPriceSynced = null,
    brokerDealVerified = false,
    fillTs = null,
    signalPrice = null,
    decisionQuote = null,
    orderSubmitTs = null,
    brokerOrderId = null,
    setupId = null,
    strategyVersion = 'v11.1-p0',
    configHash = null,
    exitPolicy = 'STRUCTURE',
    harvestRules = null,
    reason = '',
  }) {
    if (![OMS_STATES.ENTRY_PENDING, OMS_STATES.RECONCILING, OMS_STATES.OPEN].includes(this.state)) {
      const err = new Error(`ILLEGAL_OPEN_CONFIRM: Cannot confirm OPEN from ${this.state}`);
      err.code = 'ILLEGAL_OMS_TRANSITION';
      throw err;
    }
    const normalizedSide = String(side || '').toUpperCase();
    if (!['LONG', 'SHORT'].includes(normalizedSide)) {
      throw new Error(`INVALID_POSITION_SIDE: ${side}`);
    }
    if (!Number.isInteger(confirmedQty) || confirmedQty <= 0) {
      throw new Error(`INVALID_CONFIRMED_QTY: ${confirmedQty}`);
    }
    if (!Number.isFinite(avgEntryPrice) || avgEntryPrice <= 0) {
      throw new Error(`INVALID_ENTRY_PRICE: ${avgEntryPrice}`);
    }
    if (!Number.isFinite(hardStop) || hardStop <= 0) {
      throw new Error(`INVALID_HARD_STOP: ${hardStop}`);
    }

    const now = this.clock.now();
    const effectiveFillTs = Number.isFinite(fillTs) ? fillTs : now;
    const isNewEpoch = !this.position || this.state !== OMS_STATES.OPEN;
    if (isNewEpoch) {
      this.epoch += 1;
    }

    const effectiveInitialQty = Number.isInteger(initialQty) && initialQty >= confirmedQty
      ? initialQty
      : confirmedQty;
    const isLongSide = normalizedSide === 'LONG';
    const isStopAlreadyLocked = isLongSide ? hardStop >= avgEntryPrice : hardStop <= avgEntryPrice;

    this.position = {
      positionId: positionId || `POS_${this.epoch}_${effectiveFillTs}`,
      epoch: this.epoch,
      accountId: this.accountId,
      contractId,
      symbol: contractId,
      chartCode,
      side: normalizedSide,
      initialQty: effectiveInitialQty,
      confirmedQty,
      quantity: confirmedQty,
      avgEntryPrice,
      entryPrice: avgEntryPrice,
      lastPrice: avgEntryPrice,
      hardStop,
      softStop: Number.isFinite(softStop) ? softStop : hardStop,
      initialSL: Number.isFinite(softStop) ? softStop : hardStop,
      currentSL: hardStop,
      stopVersion: 1,
      stopEffectiveFromTs: effectiveFillTs,
      isLocked: isStopAlreadyLocked,
      tp1,
      tp2,
      tp3,
      tpTarget,
      tp1Hit: Boolean(tp1Hit),
      tp2Hit: Boolean(tp2Hit),
      tp1ClosedQty: Number.isInteger(tp1ClosedQty) ? tp1ClosedQty : 0,
      tp2ClosedQty: Number.isInteger(tp2ClosedQty) ? tp2ClosedQty : 0,
      halfSlCutDone: Boolean(halfSlCutDone),
      halfSlCutQty: Number.isInteger(halfSlCutQty) ? halfSlCutQty : 0,
      holdingOvernightBigTrend: Boolean(holdingOvernightBigTrend),
      isOvernightRestored: Boolean(isOvernightRestored),
      postOpenPriceSynced: postOpenPriceSynced !== null ? Boolean(postOpenPriceSynced) : !Boolean(isOvernightRestored),
      brokerDealVerified: Boolean(brokerDealVerified),
      brokerStopOrderId: null,
      brokerStopTriggerPrice: null,
      brokerStopQty: 0,
      brokerHardStopArmed: false,
      brokerHardStopNote: null,
      firstFillTs: this.position?.firstFillTs || effectiveFillTs,
      fillTs: effectiveFillTs,
      signalPrice: Number.isFinite(signalPrice) ? signalPrice : avgEntryPrice,
      decisionQuote: decisionQuote || null,
      orderSubmitTs: orderSubmitTs || effectiveFillTs,
      brokerOrderId,
      setupId,
      strategyVersion,
      configHash,
      exitPolicy,
      harvestRules: harvestRules || this.position?.harvestRules || null,
      reason,
      mfe: 0,
      mae: 0,
      maxProfitReached: 0,
      mfeTs: null,
      maeTs: null,
    };

    this.pendingIntent = null;
    return this._transition(OMS_STATES.OPEN, 'CONFIRMED_BROKER_EXPOSURE', {
      positionId: this.position.positionId,
      contractId,
      side: normalizedSide,
      confirmedQty,
      avgEntryPrice,
      hardStop,
      fillTs: effectiveFillTs,
    });
  }

  beginExitPending(intent) {
    if (this.state !== OMS_STATES.OPEN || !this.position) {
      const err = new Error(`CANNOT_EXIT_NOT_OPEN: Current state is ${this.state}`);
      err.code = 'OMS_NOT_OPEN';
      throw err;
    }
    this.pendingIntent = { ...intent };
    return this._transition(OMS_STATES.EXIT_PENDING, intent.reasonCode || 'EXIT_SUBMITTING', {
      orderIntentId: intent.orderIntentId,
      positionId: this.position.positionId,
      closeQty: intent.quantity,
    });
  }

  /**
   * When close is rejected or only partially filled, exposure remains OPEN!
   */
  retainOpenAfterExitAttempt({ closedQty = 0, reason = 'EXIT_REJECTED_OR_PARTIAL', meta = {} } = {}) {
    if (this.state !== OMS_STATES.EXIT_PENDING || !this.position) {
      const err = new Error(`ILLEGAL_EXIT_RETAIN: Expected EXIT_PENDING, got ${this.state}`);
      err.code = 'ILLEGAL_OMS_TRANSITION';
      throw err;
    }
    if (!Number.isInteger(closedQty) || closedQty < 0 || closedQty >= this.position.confirmedQty) {
      throw new Error(`INVALID_PARTIAL_CLOSED_QTY: ${closedQty} vs confirmed ${this.position.confirmedQty}`);
    }
    if (closedQty > 0) {
      this.position.confirmedQty -= closedQty;
      this.position.quantity = this.position.confirmedQty;
    }
    this.pendingIntent = null;
    return this._transition(OMS_STATES.OPEN, reason, {
      residualQty: this.position.confirmedQty,
      closedQty,
      ...meta,
    });
  }

  confirmFullClose(reason = 'CONFIRMED_FULL_CLOSE', meta = {}) {
    if (this.state !== OMS_STATES.EXIT_PENDING) {
      const err = new Error(`ILLEGAL_FULL_CLOSE: Expected EXIT_PENDING, got ${this.state}`);
      err.code = 'ILLEGAL_OMS_TRANSITION';
      throw err;
    }
    this.position = null;
    this.pendingIntent = null;
    return this._transition(OMS_STATES.FLAT, reason, meta);
  }

  /**
   * Monotonic favorable stop update (Section 7.1, S08).
   * Rejects any attempt to widen stop (LONG lowering stop, SHORT raising stop).
   */
  updateStop({ newHardStop = null, newSoftStop = null, reason = '', observedAt = null } = {}) {
    if (!this.position || ![OMS_STATES.OPEN, OMS_STATES.EXIT_PENDING].includes(this.state)) {
      return { updated: false, reasonCode: 'NO_OPEN_POSITION' };
    }
    const ts = Number.isFinite(observedAt) ? observedAt : this.clock.now();
    if (ts < this.position.firstFillTs) {
      return { updated: false, reasonCode: 'PREFILL_TIMESTAMP_IGNORED' };
    }

    const isLong = this.position.side === 'LONG';
    let changed = false;

    if (newHardStop !== null && newHardStop !== undefined) {
      if (!Number.isFinite(newHardStop) || newHardStop <= 0) {
        return { updated: false, reasonCode: 'INVALID_STOP_VALUE' };
      }
      const isWidening = isLong
        ? newHardStop < this.position.hardStop
        : newHardStop > this.position.hardStop;
      if (isWidening) {
        this.journal?.logEvent('STOP_WIDENING_REJECTED', {
          positionId: this.position.positionId,
          side: this.position.side,
          currentHardStop: this.position.hardStop,
          attemptedHardStop: newHardStop,
          reason,
        }, ts);
        return { updated: false, reasonCode: 'STOP_WIDENING_FORBIDDEN' };
      }
      const isFavorable = isLong
        ? newHardStop > this.position.hardStop
        : newHardStop < this.position.hardStop;
      if (isFavorable) {
        const oldHardStop = this.position.hardStop;
        this.position.hardStop = Number(newHardStop.toFixed(1));
        this.position.currentSL = this.position.hardStop;
        // Soft stop must never trail behind tightened hard stop
        if (isLong && this.position.softStop < this.position.hardStop) {
          this.position.softStop = this.position.hardStop;
        } else if (!isLong && this.position.softStop > this.position.hardStop) {
          this.position.softStop = this.position.hardStop;
        }
        this.position.isLocked = isLong
          ? this.position.hardStop >= this.position.avgEntryPrice
          : this.position.hardStop <= this.position.avgEntryPrice;
        this.position.stopVersion += 1;
        this.position.stopEffectiveFromTs = ts;
        changed = true;

        this.journal?.logEvent('STOP_COMMIT', {
          positionId: this.position.positionId,
          stopVersion: this.position.stopVersion,
          oldHardStop,
          newHardStop: this.position.hardStop,
          effectiveFromTs: ts,
          reason,
        }, ts);
      }
    }

    if (newSoftStop !== null && newSoftStop !== undefined && Number.isFinite(newSoftStop)) {
      const isWideningSoft = isLong
        ? newSoftStop < this.position.softStop
        : newSoftStop > this.position.softStop;
      if (isWideningSoft) {
        return { updated: false, reasonCode: 'STOP_WIDENING_FORBIDDEN' };
      }
      const isFavorableSoft = isLong
        ? newSoftStop > this.position.softStop
        : newSoftStop < this.position.softStop;
      if (isFavorableSoft) {
        this.position.softStop = Number(newSoftStop.toFixed(1));
        if (!changed) {
          this.position.stopVersion += 1;
          this.position.stopEffectiveFromTs = ts;
          changed = true;
        }
      }
    }

    if (changed) {
      this._persistToDisk();
    }
    return {
      updated: changed,
      reasonCode: changed ? 'STOP_COMMITTED' : 'NO_CHANGE',
      stopVersion: this.position.stopVersion,
      hardStop: this.position.hardStop,
      softStop: this.position.softStop,
    };
  }

  /**
   * Re-anchors an overnight restored position when Entrade/VSDC resets cost price to settlement/open price at 09:00.
   * Ensures SL, TP1, TP2, TP3 stay strictly on the valid side of the broker's active cost price.
   */
  reanchorOvernightPosition({
    newAvgEntryPrice,
    newHardStop,
    newSoftStop = null,
    newTp1 = null,
    newTp2 = null,
    newTp3 = null,
    newTpTarget = null,
    observedAt = null,
  } = {}) {
    if (!this.position || ![OMS_STATES.OPEN, OMS_STATES.RECONCILING].includes(this.state)) {
      return { updated: false, reasonCode: 'NO_OPEN_POSITION' };
    }
    if (!Number.isFinite(newAvgEntryPrice) || newAvgEntryPrice <= 0 || !Number.isFinite(newHardStop) || newHardStop <= 0) {
      return { updated: false, reasonCode: 'INVALID_REANCHOR_PARAMS' };
    }
    const ts = Number.isFinite(observedAt) ? observedAt : this.clock.now();
    const oldEntry = this.position.avgEntryPrice;
    const isLong = this.position.side === 'LONG';

    this.position.avgEntryPrice = Number(newAvgEntryPrice.toFixed(1));
    this.position.entryPrice = this.position.avgEntryPrice;
    this.position.hardStop = Number(newHardStop.toFixed(1));
    this.position.softStop = Number((Number.isFinite(newSoftStop) ? newSoftStop : newHardStop).toFixed(1));
    this.position.initialSL = this.position.softStop;
    this.position.currentSL = this.position.hardStop;
    this.position.isLocked = isLong
      ? this.position.hardStop >= this.position.avgEntryPrice
      : this.position.hardStop <= this.position.avgEntryPrice;
    this.position.tp1 = Number.isFinite(newTp1) ? Number(newTp1.toFixed(1)) : this.position.tp1;
    this.position.tp2 = Number.isFinite(newTp2) ? Number(newTp2.toFixed(1)) : this.position.tp2;
    this.position.tp3 = Number.isFinite(newTp3) ? Number(newTp3.toFixed(1)) : null;
    if (newTpTarget) this.position.tpTarget = newTpTarget;
    this.position.tp1Hit = false;
    this.position.tp2Hit = false;
    this.position.halfSlCutDone = false;
    this.position.holdingOvernightBigTrend = false;
    this.position.mfe = 0;
    this.position.mae = 0;
    this.position.maxProfitReached = 0;
    this.position.stopVersion += 1;
    this.position.stopEffectiveFromTs = ts;
    this.position.postOpenPriceSynced = true;

    this.journal?.logEvent('OVERNIGHT_PRICE_REANCHORED', {
      positionId: this.position.positionId,
      side: this.position.side,
      oldAvgEntryPrice: oldEntry,
      newAvgEntryPrice: this.position.avgEntryPrice,
      hardStop: this.position.hardStop,
      tp1: this.position.tp1,
      tp2: this.position.tp2,
    }, ts);
    this._persistToDisk();
    return {
      updated: true,
      oldAvgEntryPrice: oldEntry,
      newAvgEntryPrice: this.position.avgEntryPrice,
      hardStop: this.position.hardStop,
      tp1: this.position.tp1,
      tp2: this.position.tp2,
    };
  }

  markPostOpenPriceSynced() {
    if (!this.position) return false;
    this.position.postOpenPriceSynced = true;
    this._persistToDisk();
    return true;
  }

  setBrokerStopMeta({
    brokerStopOrderId = null,
    brokerStopTriggerPrice = null,
    brokerStopQty = 0,
    brokerHardStopArmed = false,
    brokerHardStopNote = null,
  } = {}) {
    if (!this.position) return false;
    this.position.brokerStopOrderId = brokerStopOrderId || null;
    this.position.brokerStopTriggerPrice = Number.isFinite(Number(brokerStopTriggerPrice)) ? Number(brokerStopTriggerPrice) : null;
    this.position.brokerStopQty = Number.isInteger(brokerStopQty) ? brokerStopQty : 0;
    this.position.brokerHardStopArmed = Boolean(brokerHardStopArmed);
    this.position.brokerHardStopNote = brokerHardStopNote || null;
    this._persistToDisk();
    return true;
  }

  /**
   * Marks TP1 / TP2 partial take-profit milestone on open position and persists to disk.
   */
  markTpMilestone({ milestone, closedQty = 0, observedAt = null } = {}) {
    if (!this.position || ![OMS_STATES.OPEN, OMS_STATES.EXIT_PENDING].includes(this.state)) {
      return { updated: false, reasonCode: 'NO_OPEN_POSITION' };
    }
    const ts = Number.isFinite(observedAt) ? observedAt : this.clock.now();
    const key = String(milestone || '').toUpperCase();
    if (key === 'TP1') {
      this.position.tp1Hit = true;
      if (Number.isInteger(closedQty) && closedQty > 0) {
        this.position.tp1ClosedQty = (this.position.tp1ClosedQty || 0) + closedQty;
      }
    } else if (key === 'TP2') {
      this.position.tp1Hit = true;
      this.position.tp2Hit = true;
      if (Number.isInteger(closedQty) && closedQty > 0) {
        this.position.tp2ClosedQty = (this.position.tp2ClosedQty || 0) + closedQty;
      }
    } else if (key === 'HALF_SL') {
      this.position.halfSlCutDone = true;
      if (Number.isInteger(closedQty) && closedQty > 0) {
        this.position.halfSlCutQty = (this.position.halfSlCutQty || 0) + closedQty;
      }
    } else {
      return { updated: false, reasonCode: 'UNKNOWN_TP_MILESTONE' };
    }

    this.journal?.logEvent('TP_MILESTONE', {
      positionId: this.position.positionId,
      milestone: key,
      closedQty,
      remainingQty: this.position.confirmedQty,
      hardStop: this.position.hardStop,
    }, ts);
    this._persistToDisk();
    return {
      updated: true,
      milestone: key,
      remainingQty: this.position.confirmedQty,
    };
  }

  /**
   * Đồng bộ khối lượng vị thế đang mở khi con người chốt bớt/thêm tay hoặc sàn call margin giảm HĐ (1,2,3,4 HĐ).
   * Giữ nguyên epoch & mức SL/TP hiện tại để bot tiếp tục quản trị mượt mà số HĐ còn lại!
   */
  syncExternalQuantityChange({ newConfirmedQty, newAvgEntryPrice = null, reason = 'EXTERNAL_QTY_SYNC', observedAt = null } = {}) {
    if (!this.position || this.state !== OMS_STATES.OPEN) {
      return { updated: false, reasonCode: 'NO_OPEN_POSITION' };
    }
    if (!Number.isInteger(newConfirmedQty) || newConfirmedQty <= 0) {
      return { updated: false, reasonCode: 'INVALID_NEW_QTY' };
    }
    const ts = Number.isFinite(observedAt) ? observedAt : this.clock.now();
    const prevQty = this.position.confirmedQty;
    this.position.confirmedQty = newConfirmedQty;
    this.position.quantity = newConfirmedQty;
    if (newConfirmedQty > (this.position.initialQty || 0)) {
      this.position.initialQty = newConfirmedQty;
    }
    if (Number.isFinite(newAvgEntryPrice) && newAvgEntryPrice > 0) {
      this.position.avgEntryPrice = Number(newAvgEntryPrice.toFixed(1));
      this.position.entryPrice = this.position.avgEntryPrice;
    }
    this.position.brokerDealVerified = true;
    this.lastUpdatedTs = ts;

    this.journal?.logEvent('EXTERNAL_QTY_SYNC', {
      positionId: this.position.positionId,
      contractId: this.position.contractId,
      side: this.position.side,
      prevQty,
      newConfirmedQty,
      avgEntryPrice: this.position.avgEntryPrice,
      reason,
    }, ts);
    this._persistToDisk();
    return {
      updated: true,
      prevQty,
      newConfirmedQty,
    };
  }

  markOvernightBigTrendHold({ reason = 'BIG_TREND_OVERNIGHT_HOLD', observedAt = null } = {}) {
    if (!this.position || this.state !== OMS_STATES.OPEN) return false;
    const ts = Number.isFinite(observedAt) ? observedAt : this.clock.now();
    this.position.holdingOvernightBigTrend = true;
    this.position.isOvernightRestored = true;
    this.position.postOpenPriceSynced = false;
    this.journal?.logEvent('BIG_TREND_OVERNIGHT_HOLD', {
      positionId: this.position.positionId,
      contractId: this.position.contractId,
      side: this.position.side,
      confirmedQty: this.position.confirmedQty,
      hardStop: this.position.hardStop,
      reason,
    }, ts);
    this._persistToDisk();
    return true;
  }

  /**
   * Updates MFE / MAE strictly using executable quotes after firstFillTs (Section 7.1, A08, S06).
   */
  recordMarketQuote({ price, bid = null, ask = null, eventTs = null, contractId = null } = {}) {
    if (!this.position || ![OMS_STATES.OPEN, OMS_STATES.EXIT_PENDING].includes(this.state)) {
      return { accepted: false, reasonCode: 'NO_OPEN_POSITION' };
    }
    if (contractId && this.position.contractId && contractId !== this.position.contractId) {
      return { accepted: false, reasonCode: 'CONTRACT_MISMATCH_IGNORED' };
    }
    const ts = Number.isFinite(eventTs) ? eventTs : this.clock.now();
    if (ts < this.position.firstFillTs) {
      return { accepted: false, reasonCode: 'PREFILL_QUOTE_IGNORED' };
    }

    const isLong = this.position.side === 'LONG';
    const execPrice = isLong
      ? (Number.isFinite(bid) && bid > 0 ? bid : price)
      : (Number.isFinite(ask) && ask > 0 ? ask : price);

    if (!Number.isFinite(execPrice) || execPrice <= 0) {
      return { accepted: false, reasonCode: 'INVALID_QUOTE_PRICE' };
    }

    this.position.lastPrice = execPrice;
    const excursion = Number(
      (isLong ? execPrice - this.position.avgEntryPrice : this.position.avgEntryPrice - execPrice).toFixed(2)
    );

    if (excursion > this.position.mfe) {
      this.position.mfe = excursion;
      this.position.maxProfitReached = excursion;
      this.position.mfeTs = ts;
    }
    if (excursion < this.position.mae) {
      this.position.mae = excursion;
      this.position.maeTs = ts;
    }

    return {
      accepted: true,
      execPrice,
      excursion,
      mfe: this.position.mfe,
      mae: this.position.mae,
    };
  }

  /**
   * Immutable read-only projection for volumeScalper / UI / reporting.
   */
  getProjection() {
    return Object.freeze({
      state: this.state,
      haltReason: this.haltReason,
      epoch: this.epoch,
      hasOpenExposure: Boolean(this.position && this.position.confirmedQty > 0),
      isBusy: [OMS_STATES.ENTRY_PENDING, OMS_STATES.EXIT_PENDING, OMS_STATES.RECONCILING].includes(this.state),
      position: this.position ? Object.freeze({ ...this.position }) : null,
      pendingIntent: this.pendingIntent ? Object.freeze({ ...this.pendingIntent }) : null,
      lastUpdatedTs: this.lastUpdatedTs,
    });
  }

  _persistToDisk() {
    if (!this.stateFilePath) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFilePath), { recursive: true });
      const data = {
        schemaVersion: 'v11.1',
        accountId: this.accountId,
        state: this.state,
        haltReason: this.haltReason,
        epoch: this.epoch,
        position: this.position,
        pendingIntent: this.pendingIntent,
        lastUpdatedTs: this.lastUpdatedTs,
      };
      fs.writeFileSync(this.stateFilePath, JSON.stringify(data, null, 2), 'utf8');
    } catch (err) {
      console.error('[PositionStore] Failed to persist state:', err.message);
    }
  }

  _loadFromDisk() {
    if (!this.stateFilePath || !fs.existsSync(this.stateFilePath)) return false;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8'));
      if (raw && raw.accountId === this.accountId) {
        this.epoch = Number.isInteger(raw.epoch) ? raw.epoch : 0;
        this.position = raw.position || null;
        this.pendingIntent = raw.pendingIntent || null;
        this.haltReason = raw.haltReason || null;
        // On boot, always enter RECONCILING until broker confirms exposure (Section 4.2, O09)
        this.state = OMS_STATES.RECONCILING;
        return true;
      }
    } catch (err) {
      console.error('[PositionStore] Failed to load state from disk:', err.message);
      this.state = OMS_STATES.HALTED;
      this.haltReason = 'CORRUPT_PERSISTED_STATE';
    }
    return false;
  }
}

module.exports = {
  PositionStore,
  OMS_STATES,
  LEGAL_TRANSITIONS,
};
