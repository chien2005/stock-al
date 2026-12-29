/**
 * V11 OMS — Single-Writer Order Coordinator (Section 4.2, A02–A04, A09–A11, O01–O15, S03)
 * - Serializes all commands per account+contract with an async mutex acquired BEFORE await.
 * - Deterministic orderIntentId persisted before broker submission (idempotent outbox).
 * - ACK != FILL: never books OPEN or FLAT until broker confirms fill.
 * - Handles partial fills, post-fill drift protection, close rejection (retains exposure + halts entry),
 *   timeout -> RECONCILING without duplicate POST, and verified EOD flatten.
 */

const crypto = require('crypto');
const entradeConfig = require('../entradeConfig');
const { OMS_STATES } = require('./positionStore');

function computeOrderIntentId({ strategyVersion = 'v11.1-p0', accountId, contractId, setupId, action, attempt = 1 }) {
  const raw = `${strategyVersion}|${accountId}|${contractId}|${setupId || 'NO_SETUP'}|${action}|${attempt}`;
  return `INT_${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 20)}`;
}

class AsyncMutex {
  constructor() {
    this._locked = false;
    this._waiters = [];
  }

  isLocked() {
    return this._locked;
  }

  acquire() {
    if (!this._locked) {
      this._locked = true;
      return Promise.resolve(() => this._release());
    }
    return new Promise(resolve => {
      this._waiters.push(resolve);
    });
  }

  _release() {
    if (this._waiters.length > 0) {
      const next = this._waiters.shift();
      next(() => this._release());
    } else {
      this._locked = false;
    }
  }
}

function roundToTick(price, tickSize = 0.1) {
  if (!Number.isFinite(price)) return null;
  const factor = Math.round(1 / tickSize);
  return Math.round(price * factor) / factor;
}

/**
 * Computes an aggressive marketable LO auto-price near reference price
 * to match immediately while protecting against wild slippage spikes.
 */
function computeMarketableLoPrice({ side, referencePrice, slippagePts = 0.3, tickSize = 0.1 }) {
  if (!Number.isFinite(referencePrice) || referencePrice <= 0) return null;
  const isBuy = String(side || '').toUpperCase() === 'LONG';
  const raw = isBuy ? (referencePrice + slippagePts) : (referencePrice - slippagePts);
  return roundToTick(Math.max(tickSize, raw), tickSize);
}

class OrderCoordinator {
  constructor({
    adapter,
    positionStore,
    fillLedger,
    riskGate,
    reconciler,
    journal = null,
    clock = null,
    executionMode = null,
    notifyAsync = null,
  }) {
    this.adapter = adapter;
    this.positionStore = positionStore;
    this.fillLedger = fillLedger;
    this.riskGate = riskGate;
    this.reconciler = reconciler;
    this.journal = journal;
    this.clock = clock || { now: () => Date.now() };
    this.executionMode = executionMode || entradeConfig.getExecutionMode();
    this.notifyAsync = typeof notifyAsync === 'function' ? notifyAsync : null;

    this._mutex = new AsyncMutex();
    this._submittedIntents = new Map(); // orderIntentId -> status record
    this._activeCloseEpoch = null;
    this._lastStopSyncAt = 0;
  }

  /**
   * Synchronizes a hard STOP conditional order on Entrade DEMO server (papertrade-smart-order/orders).
   * - Backward-compatible: silently skips if adapter/client does not support placeServerStopOrder.
   * - Non-fatal: if smart-order requires Trading-Token or returns 401/403, records note without tripping circuit breaker.
   */
  async syncServerHardStop({ force = false } = {}) {
    if (entradeConfig.riskRules.enableBrokerServerHardStop === false) {
      return { synced: false, skipped: true, reasonCode: 'SERVER_STOP_DISABLED' };
    }
    if (typeof this.adapter?.placeServerStopOrder !== 'function') {
      return { synced: false, skipped: true, reasonCode: 'SERVER_STOP_NOT_SUPPORTED' };
    }
    const pos = this.positionStore.position;
    if (this.positionStore.state !== OMS_STATES.OPEN || !pos || pos.confirmedQty <= 0) {
      return { synced: false, skipped: true, reasonCode: 'NO_OPEN_POSITION' };
    }
    const now = this.clock.now();
    if (!force && (now - this._lastStopSyncAt) < 8000 && pos.brokerStopOrderId && pos.brokerStopQty === pos.confirmedQty && Number.isFinite(pos.brokerStopTriggerPrice) && Math.abs(pos.brokerStopTriggerPrice - pos.hardStop) < 0.1) {
      return { synced: true, reused: true, smartOrderId: pos.brokerStopOrderId };
    }
    const sameActiveStop = Boolean(
      pos.brokerStopOrderId &&
      pos.brokerStopQty === pos.confirmedQty &&
      Number.isFinite(pos.brokerStopTriggerPrice) &&
      Math.abs(pos.brokerStopTriggerPrice - pos.hardStop) < 0.1
    );
    if (!force && sameActiveStop) {
      return { synced: true, reused: true, smartOrderId: pos.brokerStopOrderId };
    }

    // Cancel stale STOP before placing updated STOP (qty after TP1/TP2 or tightened trailing SL)
    if (pos.brokerStopOrderId && typeof this.adapter.cancelServerStopOrder === 'function') {
      await this.adapter.cancelServerStopOrder(pos.brokerStopOrderId).catch(() => null);
      this.positionStore.setBrokerStopMeta({
        brokerStopOrderId: null,
        brokerStopTriggerPrice: null,
        brokerStopQty: 0,
        brokerHardStopArmed: false,
      });
    }

    const closeSide = pos.side === 'LONG' ? 'SHORT' : 'LONG';
    const slipPts = entradeConfig.riskRules.slAutoLoSlippagePts ?? 2.0;
    const targetPrice = computeMarketableLoPrice({
      side: closeSide,
      referencePrice: pos.hardStop,
      slippagePts: slipPts,
      tickSize: entradeConfig.riskRules.tickSize || 0.1,
    });
    const res = await this.adapter.placeServerStopOrder({
      contractId: pos.contractId,
      closeSide,
      quantity: pos.confirmedQty,
      triggerPrice: pos.hardStop,
      targetPrice,
    });
    this._lastStopSyncAt = now;

    if (res?.supported === false) {
      return { synced: false, skipped: true, reasonCode: res.reasonCode || 'SERVER_STOP_NOT_SUPPORTED' };
    }
    if (res?.success) {
      this.positionStore.setBrokerStopMeta({
        brokerStopOrderId: res.smartOrderId || 'ARMED',
        brokerStopTriggerPrice: pos.hardStop,
        brokerStopQty: pos.confirmedQty,
        brokerHardStopArmed: true,
        brokerHardStopNote: `STOP ${closeSide === 'LONG' ? 'NB' : 'NS'} ${pos.confirmedQty} HĐ ${closeSide === 'LONG' ? '>=' : '<='} ${pos.hardStop.toFixed(1)} (target ${targetPrice.toFixed(1)})`,
      });
      this.journal?.logEvent('SERVER_HARD_STOP_ARMED', {
        positionId: pos.positionId,
        smartOrderId: res.smartOrderId || null,
        contractId: pos.contractId,
        closeSide,
        quantity: pos.confirmedQty,
        triggerPrice: pos.hardStop,
        targetPrice,
      }, now);
      return { synced: true, armed: true, smartOrderId: res.smartOrderId || null, triggerPrice: pos.hardStop, targetPrice };
    }

    const note = res?.requiresTradingToken
      ? 'Yêu cầu Trading-Token (OTP) cho Smart Order — đang dùng SL Fast-Guard 1.2s'
      : `Chưa gài được STOP sàn (${res?.error || res?.code || 'unknown'}) — đang dùng SL Fast-Guard 1.2s`;
    this.positionStore.setBrokerStopMeta({
      brokerStopOrderId: null,
      brokerStopTriggerPrice: null,
      brokerStopQty: 0,
      brokerHardStopArmed: false,
      brokerHardStopNote: note,
    });
    this.journal?.logEvent('SERVER_HARD_STOP_SKIPPED', {
      positionId: pos.positionId,
      reason: res?.error || res?.code || 'SMART_ORDER_FAILED',
      requiresTradingToken: Boolean(res?.requiresTradingToken),
    }, now);
    return { synced: false, armed: false, requiresTradingToken: Boolean(res?.requiresTradingToken), note };
  }

  async cleanupAllServerStopOrders(contractId = null) {
    if (typeof this.adapter?.fetchServerStopOrders !== 'function' || typeof this.adapter?.cancelServerStopOrder !== 'function') {
      return { cleaned: 0, supported: false };
    }
    const listRes = await this.adapter.fetchServerStopOrders(contractId).catch(() => null);
    if (!listRes?.success || !Array.isArray(listRes.data)) {
      return { cleaned: 0, supported: Boolean(listRes?.supported) };
    }
    let cleaned = 0;
    for (const ord of listRes.data) {
      if (String(ord.status || '').toLowerCase() === 'pendingtrigger' && ord.id) {
        const c = await this.adapter.cancelServerStopOrder(ord.id).catch(() => null);
        if (c?.success) cleaned += 1;
      }
    }
    return { cleaned, supported: true };
  }

  setExecutionMode(mode) {
    this.executionMode = mode;
  }

  _emitAsyncAlert(event) {
    if (!this.notifyAsync) return;
    // Never await Telegram/notification on hot execution path (Section 4.2, O15)
    Promise.resolve()
      .then(() => this.notifyAsync(event))
      .catch(err => console.warn('[OrderCoordinator] Async notification error (non-blocking):', err.message));
  }

  /**
   * Startup / Morning Reconciliation before resetting daily metrics (O09, A10).
   */
  async bootReconcile({ resetDailyIfFlat = false, resetDailyPreserveOpen = false, allowRecoveryFromHalt = false } = {}) {
    const release = await this._mutex.acquire();
    try {
      const res = await this.reconciler.reconcileAll({
        isStartup: true,
        allowRecoveryFromHalt,
        reason: 'BOOT_RECONCILE',
      });
      if (res.ok && res.state === OMS_STATES.FLAT && resetDailyIfFlat) {
        this.fillLedger.resetDailyMetrics();
      } else if (res.ok && res.state === OMS_STATES.OPEN && resetDailyPreserveOpen) {
        this.fillLedger.resetDailyStatsPreserveOpenLots();
      }
      return res;
    } finally {
      release();
    }
  }

  /**
   * Self-healing background sync when OMS is stuck in ENTRY_PENDING, EXIT_PENDING, or RECONCILING.
   */
  async reconcilePendingIfNeeded() {
    const pendingStates = [OMS_STATES.ENTRY_PENDING, OMS_STATES.EXIT_PENDING, OMS_STATES.RECONCILING];
    if (!pendingStates.includes(this.positionStore.state)) {
      return { skipped: true, state: this.positionStore.state };
    }
    if (this._mutex.isLocked()) {
      return { skipped: true, reasonCode: 'MUTEX_BUSY', state: this.positionStore.state };
    }
    const release = await this._mutex.acquire();
    try {
      if (!pendingStates.includes(this.positionStore.state)) {
        return { skipped: true, state: this.positionStore.state };
      }
      return await this.reconciler.reconcileAll({
        isStartup: false,
        reason: 'PENDING_ORDER_SYNC',
      });
    } finally {
      release();
    }
  }

  /**
   * Submits an entry intent through RiskGate & OMS single-writer queue.
   * Rejects duplicate/concurrent opens immediately (O05) and forbids reverse while open/exit-pending (O10).
   */
  async submitEntry(plan = {}, context = {}) {
    const now = this.clock.now();

    // Fast non-blocking concurrent open rejection before awaiting mutex if another entry is already running (O05)
    if (plan.isReverse && this.positionStore.state !== OMS_STATES.FLAT) {
      this.journal?.logEvent('ENTRY_REJECTED', {
        reasonCode: 'REVERSE_FORBIDDEN_WHILE_NOT_FLAT',
        state: this.positionStore.state,
      }, now);
      return { accepted: false, state: this.positionStore.state, reasonCode: 'REVERSE_FORBIDDEN_WHILE_NOT_FLAT' };
    }

    if (this._mutex.isLocked() && [OMS_STATES.FLAT, OMS_STATES.ENTRY_PENDING].includes(this.positionStore.state)) {
      this.journal?.logEvent('ENTRY_REJECTED', {
        reasonCode: 'CONCURRENT_ENTRY_IN_FLIGHT',
        setupId: plan.setupId || null,
      }, now);
      return { accepted: false, state: this.positionStore.state, reasonCode: 'CONCURRENT_ENTRY_IN_FLIGHT' };
    }

    const release = await this._mutex.acquire();
    try {
      const submitTs = this.clock.now();
      if (this.positionStore.state !== OMS_STATES.FLAT) {
        this.journal?.logEvent('ENTRY_REJECTED', {
          reasonCode: 'OMS_NOT_FLAT',
          state: this.positionStore.state,
        }, submitTs);
        return { accepted: false, state: this.positionStore.state, reasonCode: 'OMS_NOT_FLAT' };
      }

      const side = String(plan.side || '').toUpperCase();
      const contractId = String(plan.contractId || plan.symbol || '').trim().toUpperCase();
      const quantity = plan.quantity ?? 1;
      const setupId = plan.setupId || `SETUP_${contractId}_${side}_${plan.signalTs || submitTs}`;
      const strategyVersion = plan.strategyVersion || entradeConfig.strategyRules.version;
      const attempt = plan.attempt || 1;

      const orderIntentId = plan.orderIntentId || computeOrderIntentId({
        strategyVersion,
        accountId: this.positionStore.accountId,
        contractId,
        setupId,
        action: `OPEN_${side}`,
        attempt,
      });

      // Outbox idempotency check
      if (this._submittedIntents.has(orderIntentId)) {
        this.journal?.logEvent('DUPLICATE_INTENT_BLOCKED', { orderIntentId }, submitTs);
        return {
          accepted: false,
          duplicate: true,
          orderIntentId,
          state: this.positionStore.state,
          reasonCode: 'DUPLICATE_ORDER_INTENT',
        };
      }

      // Fetch verified balance if not supplied in context
      let equityVnd = context.equityVnd;
      let availableCashVnd = context.availableCashVnd;
      if (!Number.isFinite(equityVnd)) {
        const bal = await this.adapter.fetchBalance();
        if (bal?.success) {
          equityVnd = bal.totalCash;
          availableCashVnd = bal.availableCash;
        }
      }

      const ledgerSummary = this.fillLedger.getSummary();
      const intent = {
        orderIntentId,
        action: 'ENTRY',
        contractId,
        chartCode: plan.chartCode || 'VN30F1M',
        side,
        quantity,
        orderType: plan.orderType || 'MTL',
        limitPrice: plan.limitPrice ?? null,
        entryPrice: Number(plan.entryPrice),
        signalPrice: Number.isFinite(plan.signalPrice) ? plan.signalPrice : Number(plan.entryPrice),
        worstExecutableEntry: Number.isFinite(plan.worstExecutableEntry)
          ? plan.worstExecutableEntry
          : Number(plan.decisionQuote?.ask && side === 'LONG'
            ? plan.decisionQuote.ask
            : (plan.decisionQuote?.bid && side === 'SHORT' ? plan.decisionQuote.bid : plan.entryPrice)),
        hardStop: Number(plan.hardStop ?? plan.slPrice),
        softStop: Number.isFinite(plan.softStop) ? Number(plan.softStop) : Number(plan.hardStop ?? plan.slPrice),
        maxEntryBand: plan.entryBand || null,
        tp1: plan.tp1 ?? null,
        tp2: plan.tp2 ?? null,
        tp3: plan.tp3 ?? null,
        tpTarget: plan.tpTarget || null,
        decisionQuote: plan.decisionQuote || null,
        setupId,
        strategyVersion,
        configHash: plan.configHash || entradeConfig.configHash,
        harvestRules: plan.harvestRules || null,
        reason: plan.reason || '',
        orderSubmitTs: submitTs,
      };

      const riskEval = this.riskGate.evaluateEntry(intent, {
        executionMode: context.executionMode || this.executionMode,
        env: this.adapter.client?.env || 'DEMO',
        omsState: this.positionStore.state,
        equityVnd,
        availableCashVnd,
        dailyRealizedNetVnd: ledgerSummary.dailyRealizedNetVnd,
        consecutiveLosses: ledgerSummary.consecutiveLosses,
        dataQuality: context.dataQuality,
        requireDataQuality: context.requireDataQuality ?? true,
        unsafeTls: Boolean(this.adapter.client?.insecureTlsRequested || this.adapter.client?._useInsecureTls),
        isSessionTradable: context.isSessionTradable ?? true,
        lastFullCloseTs: this.fillLedger.lastFullCloseTs,
        enforceReentryCooldown: Boolean(context.enforceReentryCooldown),
      });

      if (!riskEval.approved) {
        return {
          accepted: false,
          orderIntentId,
          state: this.positionStore.state,
          reasonCode: riskEval.reasonCode,
          reasons: riskEval.reasons,
          riskEval,
        };
      }

      // Persist intent to outbox BEFORE submitting POST (Section 4.2, A09)
      this._submittedIntents.set(orderIntentId, { status: 'SUBMITTING', intent, ts: submitTs });
      this.journal?.logEvent('INTENT', intent, submitTs);
      this.positionStore.beginEntryPending(intent);
      this.riskGate.recordOrderSubmission(submitTs);

      this._emitAsyncAlert({ type: 'ORDER_SUBMITTED', intent, riskEval });

      let submitRes = await this.adapter.submitOrder(intent);

      // Auto-Price Marketable Fallback for entry: hỗ trợ MTL / MOK / MAK -> nếu sàn từ chối lệnh thị trường (non-TLS, non-fatal),
      // tự chuyển qua MTL (nếu lệnh gốc là MOK/MAK) rồi sang LO giá chủ động (+0.6đ) để khớp dứt khoát quanh vùng vào!
      const allowAutoFallback = entradeConfig.riskRules.enableAutoPriceLoFallback !== false;
      const nonRetryableRejectCodes = new Set([
        'TLS_CERT_VERIFICATION_FAILED',
        'UNSAFE_TLS_FORBIDDEN',
        'LIVE_MODE_FORBIDDEN',
        'INVALID_CONTRACT_SYMBOL',
        'INVALID_ORDER_PARAMS',
        'MISSING_CREDENTIALS',
      ]);
      const isMarketEntryType = ['MTL', 'MOK', 'MAK'].includes(String(intent.orderType || '').toUpperCase());
      const isSessionPausedEntry = /SESSION_PAUSED|EXCHANGE SESSION PAUSED|OUT_OF_SESSION/i.test(`${submitRes.code || ''} ${submitRes.error || ''}`);
      if (
        allowAutoFallback &&
        submitRes.outcome === 'REJECTED' &&
        !submitRes.isTlsError &&
        !isSessionPausedEntry &&
        !nonRetryableRejectCodes.has(submitRes.code) &&
        isMarketEntryType &&
        /MTL|MOK|MAK|ORDER_TYPE|MATCH|PRICE|LIMIT|FILL/i.test(`${submitRes.code || ''} ${submitRes.error || ''}`)
      ) {
        if (String(intent.orderType || '').toUpperCase() !== 'MTL') {
          this.journal?.logEvent('AUTO_ORDER_TYPE_FALLBACK', {
            leg: 'ENTRY',
            orderIntentId,
            fromType: intent.orderType,
            toType: 'MTL',
            priorError: submitRes.error,
          }, this.clock.now());
          submitRes = await this.adapter.submitOrder({
            ...intent,
            orderType: 'MTL',
            limitPrice: null,
          });
        }
        if (submitRes.outcome === 'REJECTED' && !submitRes.isTlsError) {
          const refPx = Number.isFinite(intent.worstExecutableEntry) ? intent.worstExecutableEntry : intent.entryPrice;
          const autoLoPrice = computeMarketableLoPrice({
            side,
            referencePrice: refPx,
            slippagePts: entradeConfig.riskRules.entryAutoLoSlippagePts ?? 0.6,
            tickSize: entradeConfig.riskRules.tickSize || 0.1,
          });
          if (Number.isFinite(autoLoPrice)) {
            this.journal?.logEvent('AUTO_PRICE_LO_FALLBACK', {
              leg: 'ENTRY',
              orderIntentId,
              priorError: submitRes.error,
              autoLoPrice,
            }, this.clock.now());
            submitRes = await this.adapter.submitOrder({
              ...intent,
              orderType: 'LO',
              limitPrice: autoLoPrice,
            });
          }
        }
      }

      // Case A: Timeout / Ambiguous network outcome -> RECONCILING, NO duplicate POST (O04)
      if (submitRes.outcome === 'UNKNOWN') {
        this._submittedIntents.set(orderIntentId, { status: 'UNKNOWN', intent, error: submitRes.error });
        this.positionStore.setReconciling('ENTRY_POST_TIMEOUT_UNKNOWN', { orderIntentId });
        this._emitAsyncAlert({ type: 'UNKNOWN_EXPOSURE', intent, error: submitRes.error });
        return {
          accepted: false,
          unknownOutcome: true,
          orderIntentId,
          state: OMS_STATES.RECONCILING,
          reasonCode: submitRes.code || 'POST_OUTCOME_UNKNOWN',
        };
      }

      // Case B: Broker rejected opening -> FLAT confirmed, NO paper fallback (O02)
      if (submitRes.outcome === 'REJECTED') {
        this._submittedIntents.set(orderIntentId, { status: 'REJECTED', intent, error: submitRes.error });
        this.journal?.logEvent('REJECT', { orderIntentId, code: submitRes.code, error: submitRes.error }, this.clock.now());
        if (submitRes.isTlsError) {
          this.riskGate.tripCircuitBreaker('TLS_CERT_VERIFICATION_FAILED');
          this.positionStore.halt('TLS_CERT_VERIFICATION_FAILED');
          return {
            accepted: false,
            orderIntentId,
            state: OMS_STATES.HALTED,
            reasonCode: submitRes.code || 'TLS_CERT_VERIFICATION_FAILED',
          };
        }
        this.positionStore.confirmEntryRejected(submitRes.code || 'BROKER_REJECTED', { orderIntentId });
        return {
          accepted: false,
          orderIntentId,
          state: OMS_STATES.FLAT,
          reasonCode: submitRes.code || 'BROKER_REJECTED',
          error: submitRes.error,
        };
      }

      // Case C: HTTP ACK received — verify actual fill via broker orders/deals (ACK != FILL, O01!)
      this.journal?.logEvent('ACK', { orderIntentId, orderId: submitRes.orderId }, this.clock.now());
      const outcome = await this.reconciler.VerifyOrderOutcome({
        orderId: submitRes.orderId,
        contractId,
        side,
        expectedQty: quantity,
        immediateSnapshot: submitRes.orderSnapshot,
        isEntry: true,
      });

      if (outcome.resolution === 'PENDING') {
        // Order accepted by broker, NOT YET FILLED -> remains ENTRY_PENDING, NO booked position! (O01)
        this._submittedIntents.set(orderIntentId, { status: 'ACK_PENDING_FILL', orderId: outcome.orderId, intent });
        return {
          accepted: true,
          filled: false,
          orderIntentId,
          orderId: outcome.orderId,
          state: OMS_STATES.ENTRY_PENDING,
          reasonCode: 'ACK_WITHOUT_FILL',
        };
      }

      if (outcome.resolution === 'REJECTED_OR_CANCELLED') {
        this._submittedIntents.set(orderIntentId, { status: 'CANCELLED_ZERO_FILL', orderId: outcome.orderId, intent });
        this.journal?.logEvent('CANCEL', { orderIntentId, orderId: outcome.orderId }, this.clock.now());
        this.positionStore.confirmEntryRejected('ORDER_CANCELLED_ZERO_FILL', { orderIntentId });
        return {
          accepted: false,
          filled: false,
          orderIntentId,
          state: OMS_STATES.FLAT,
          reasonCode: 'ORDER_CANCELLED_ZERO_FILL',
        };
      }

      if (outcome.resolution === 'UNKNOWN') {
        this._submittedIntents.set(orderIntentId, { status: 'UNKNOWN_AFTER_ACK', orderId: submitRes.orderId, intent });
        this.positionStore.setReconciling(outcome.reasonCode || 'FILL_VERIFICATION_UNKNOWN', { orderIntentId });
        this._emitAsyncAlert({ type: 'UNKNOWN_EXPOSURE', intent });
        return {
          accepted: true,
          filled: false,
          unknownOutcome: true,
          orderIntentId,
          state: OMS_STATES.RECONCILING,
          reasonCode: outcome.reasonCode || 'FILL_VERIFICATION_UNKNOWN',
        };
      }

      // Case D: FILLED or PARTIAL fill confirmed! (O03, O13)
      let filledQty = outcome.matchedQty;
      let fillPrice = outcome.fillPrice;
      const fillTs = outcome.fillTs || this.clock.now();

      if (outcome.resolution === 'PARTIAL' && outcome.remainingQty > 0) {
        // Attempt to cancel remaining working qty; protect filled exposure immediately (O03)
        await this.adapter.cancelOrder(outcome.orderId);
      }

      // Mandatory post-order broker state check (GET /derivative/deals): xác nhận chính xác số HĐ thực tế đang mở trên sàn!
      let brokerDealVerified = false;
      if (typeof this.reconciler.verifyPostOrderBrokerState === 'function') {
        const postCheck = await this.reconciler.verifyPostOrderBrokerState({
          leg: 'ENTRY',
          contractId,
          positionSide: side,
          priorOpenQty: 0,
          expectedQty: filledQty,
          maxAttempts: submitRes.orderSnapshot?.status === 'FILLED' ? 1 : null,
        });
        this.journal?.logEvent('POST_ORDER_BROKER_VERIFY', {
          leg: 'ENTRY',
          orderIntentId,
          verified: postCheck.verified,
          brokerOpenQty: postCheck.brokerOpenQty,
          expectedQty: filledQty,
          reasonCode: postCheck.reasonCode,
        }, this.clock.now());
        if (postCheck.verified && postCheck.brokerOpenQty > 0) {
          brokerDealVerified = true;
          filledQty = postCheck.brokerOpenQty;
          if (Number.isFinite(postCheck.avgEntryPrice) && postCheck.avgEntryPrice > 0) {
            fillPrice = postCheck.avgEntryPrice;
          }
        }
      }

      this.fillLedger.recordEntryFill({
        fillId: `FILL_ENT_${outcome.orderId || orderIntentId}_${filledQty}`,
        orderId: outcome.orderId,
        orderIntentId,
        setupId,
        contractId,
        side,
        matchedQty: filledQty,
        fillPrice,
        fillTs,
        signalPrice: intent.signalPrice,
        decisionQuote: intent.decisionQuote,
        orderSubmitTs: submitTs,
        actualFeeVnd: outcome.actualFeeVnd,
        actualTaxVnd: outcome.actualTaxVnd,
      });

      // Re-anchor TP1/TP2 to ACTUAL confirmed fillPrice so ProfitLockGuard and Telegram stay 100% aligned after slippage
      const isLongEntry = side === 'LONG';
      const baseRules = this.riskGate?.rules || entradeConfig.riskRules;
      const rules = intent.harvestRules ? { ...baseRules, ...intent.harvestRules } : baseRules;
      const tp1Pts = rules.tp1Points ?? 4.5;
      const tp2Pts = rules.tp2Points ?? 6.5;
      const tp1PctLabel = Math.round((rules.tp1ScaleOutRatio ?? 0.4) * 100);
      const tp2PctLabel = Math.round((rules.tp2ScaleOutRatio ?? 0.2) * 100);
      const runnerPctLabel = Math.max(0, 100 - tp1PctLabel - tp2PctLabel);
      const fillAlignedTp1 = roundToTick(isLongEntry ? fillPrice + tp1Pts : fillPrice - tp1Pts, rules.tickSize || 0.1);
      const fillAlignedTp2 = roundToTick(isLongEntry ? fillPrice + tp2Pts : fillPrice - tp2Pts, rules.tickSize || 0.1);
      const fillAlignedTp3 = Number.isFinite(intent.tp3) && (isLongEntry ? intent.tp3 > fillAlignedTp2 : intent.tp3 < fillAlignedTp2)
        ? intent.tp3
        : null;
      const fillAlignedTpTarget = tp2PctLabel > 0
        ? `TP1 ${fillAlignedTp1.toFixed(1)} (+${tp1Pts}đ, ${tp1PctLabel}%) | TP2 ${fillAlignedTp2.toFixed(1)} (+${tp2Pts}đ, ${tp2PctLabel}%) | TP3 ${Number.isFinite(fillAlignedTp3) ? fillAlignedTp3.toFixed(1) : 'Đảo chiều'} (${runnerPctLabel || 20}%)`
        : `TP1 ${fillAlignedTp1.toFixed(1)} (+${tp1Pts}đ, chốt ${tp1PctLabel}%) | TP2 ${fillAlignedTp2.toFixed(1)} (+${tp2Pts}đ, khóa lãi +4đ) | TP3 ${Number.isFinite(fillAlignedTp3) ? fillAlignedTp3.toFixed(1) : 'Đại sóng'} (Runner ${runnerPctLabel || 20}%)`;

      this.positionStore.confirmOpenPosition({
        contractId,
        chartCode: intent.chartCode,
        side,
        confirmedQty: filledQty,
        initialQty: filledQty,
        avgEntryPrice: fillPrice,
        hardStop: intent.hardStop,
        softStop: intent.softStop,
        tp1: fillAlignedTp1,
        tp2: fillAlignedTp2,
        tp3: fillAlignedTp3,
        tpTarget: fillAlignedTpTarget,
        brokerDealVerified,
        fillTs,
        signalPrice: intent.signalPrice,
        decisionQuote: intent.decisionQuote,
        orderSubmitTs: submitTs,
        brokerOrderId: outcome.orderId,
        setupId,
        strategyVersion,
        configHash: intent.configHash,
        harvestRules: intent.harvestRules || null,
        reason: intent.reason,
      });

      this._submittedIntents.set(orderIntentId, {
        status: outcome.resolution,
        orderId: outcome.orderId,
        filledQty,
        fillPrice,
      });

      this._emitAsyncAlert({
        type: 'FILL_CONFIRMED',
        leg: 'ENTRY',
        position: this.positionStore.getProjection().position,
        partial: outcome.resolution === 'PARTIAL',
      });

      // Post-fill drift safety check (Section 4.2, S03):
      // If actual fill drifted past hardStop or blew past allowed max entry band / risk budget -> emergency close, NEVER widen SL!
      const postFillViolation = this._checkPostFillDriftViolation(intent, fillPrice, filledQty, riskEval.maxTradeRiskVnd);
      if (postFillViolation) {
        this.journal?.logEvent('POST_FILL_DRIFT_VIOLATION', {
          orderIntentId,
          fillPrice,
          hardStop: intent.hardStop,
          reasonCode: postFillViolation,
        }, fillTs);
        // Release mutex first via internal close helper so protective close executes immediately
        const emergencyCloseRes = await this._executeCloseLocked({
          triggerPrice: fillPrice,
          reasonCode: postFillViolation,
          reason: `Post-fill drift safety close (${postFillViolation})`,
          sourceRule: 'POST_FILL_DRIFT_GUARD',
        });
        return {
          accepted: true,
          filled: true,
          postFillClosed: true,
          postFillReasonCode: postFillViolation,
          emergencyCloseRes,
          orderIntentId,
          state: this.positionStore.state,
        };
      }

      // Arm server-side hard STOP on Entrade DEMO (non-fatal if unsupported or missing Trading-Token)
      await this.syncServerHardStop({ force: true }).catch(() => null);

      return {
        accepted: true,
        filled: true,
        partial: outcome.resolution === 'PARTIAL',
        orderIntentId,
        orderId: outcome.orderId,
        filledQty,
        fillPrice,
        fillTs,
        position: this.positionStore.getProjection().position,
        state: this.positionStore.state,
        reasonCode: outcome.resolution === 'PARTIAL' ? 'PARTIAL_FILL_PROTECTED' : 'ENTRY_FILLED',
      };
    } finally {
      release();
    }
  }

  _checkPostFillDriftViolation(intent, fillPrice, filledQty, maxTradeRiskVnd) {
    const isLong = intent.side === 'LONG';
    // 1. Fill price already on wrong side of hardStop!
    if ((isLong && fillPrice <= intent.hardStop) || (!isLong && fillPrice >= intent.hardStop)) {
      return 'POST_FILL_PAST_HARD_STOP';
    }
    // 2. Entry band specified and fill drifted beyond band
    if (Array.isArray(intent.maxEntryBand) && intent.maxEntryBand.length === 2) {
      const [lo, hi] = intent.maxEntryBand;
      if ((isLong && fillPrice > hi) || (!isLong && fillPrice < lo)) {
        return 'POST_FILL_OUTSIDE_ENTRY_BAND';
      }
    }
    // 3. Actual entry-to-hardStop risk exceeds trade budget (never widen stop!)
    if (Number.isFinite(maxTradeRiskVnd)) {
      const mult = entradeConfig.riskRules.contractMultiplier || 100000;
      const feePts = entradeConfig.riskRules.taxFeePerContract || 0.6;
      const actualRiskVnd = Math.round((Math.abs(fillPrice - intent.hardStop) + feePts) * filledQty * mult);
      if (actualRiskVnd > maxTradeRiskVnd) {
        return 'POST_FILL_EXCEEDS_RISK_BUDGET';
      }
    }
    return null;
  }

  /**
   * Submits a close intent for confirmed open exposure.
   * Coalesces concurrent close requests (tick stop + 1M + EOD) into ONE close order while journaling all reasons (O06).
   */
  async submitClose({
    triggerPrice = null,
    quantity = null,
    orderType = 'MTL',
    limitPrice = null,
    reasonCode = 'EXIT_ARBITER_CLOSE',
    reason = '',
    sourceRule = 'EXIT_ARBITER',
    tpMilestone = null,
    newHardStop = null,
    newSoftStop = null,
  } = {}) {
    const arrivalTs = this.clock.now();
    const currentPos = this.positionStore.position;

    // If a close is already in flight for the current position epoch, journal this concurrent reason & coalesce (O06)!
    if (
      this._mutex.isLocked() &&
      currentPos &&
      (this._activeCloseEpoch === currentPos.epoch || this.positionStore.state === OMS_STATES.EXIT_PENDING)
    ) {
      this.journal?.logEvent('CLOSE_REASON_COALESCED', {
        positionId: currentPos.positionId,
        epoch: currentPos.epoch,
        reasonCode,
        reason,
        sourceRule,
        triggerPrice,
      }, arrivalTs);
      const releaseAfter = await this._mutex.acquire();
      releaseAfter();
      return {
        coalesced: true,
        state: this.positionStore.state,
        reasonCode: 'CLOSE_COALESCED_INTO_INFLIGHT_EXIT',
      };
    }

    const release = await this._mutex.acquire();
    try {
      // Re-check after acquiring lock: if previous concurrent close just finished closing the position, coalesce!
      if (this.positionStore.state === OMS_STATES.FLAT || !this.positionStore.position) {
        this.journal?.logEvent('CLOSE_REASON_COALESCED', {
          reasonCode,
          reason,
          sourceRule,
          triggerPrice,
          note: 'ALREADY_CLOSED_BY_PRIOR_INTENT',
        }, this.clock.now());
        return {
          coalesced: true,
          state: this.positionStore.state,
          reasonCode: 'POSITION_ALREADY_CLOSED',
        };
      }

      return await this._executeCloseLocked({
        triggerPrice,
        quantity,
        orderType,
        limitPrice,
        reasonCode,
        reason,
        sourceRule,
        tpMilestone,
        newHardStop,
        newSoftStop,
      });
    } finally {
      this._activeCloseEpoch = null;
      release();
    }
  }

  async _executeCloseLocked({
    triggerPrice = null,
    quantity = null,
    orderType = 'MTL',
    limitPrice = null,
    reasonCode = 'EXIT_ARBITER_CLOSE',
    reason = '',
    sourceRule = 'EXIT_ARBITER',
    tpMilestone = null,
    newHardStop = null,
    newSoftStop = null,
  }) {
    const submitTs = this.clock.now();
    if (this.positionStore.state !== OMS_STATES.OPEN || !this.positionStore.position) {
      return {
        accepted: false,
        state: this.positionStore.state,
        reasonCode: `CANNOT_CLOSE_IN_STATE_${this.positionStore.state}`,
      };
    }

    const pos = { ...this.positionStore.position };
    this._activeCloseEpoch = pos.epoch;

    const closeQtyRaw = quantity !== null && quantity !== undefined ? quantity : pos.confirmedQty;
    if (!Number.isInteger(closeQtyRaw) || closeQtyRaw <= 0 || closeQtyRaw > pos.confirmedQty) {
      return {
        accepted: false,
        state: this.positionStore.state,
        reasonCode: 'INVALID_CLOSE_QUANTITY',
      };
    }
    let closeQty = closeQtyRaw;

    const closeSide = pos.side === 'LONG' ? 'SHORT' : 'LONG';

    // ── RACE-CONDITION DOUBLE-FILL GUARD (User Rule #2) ──
    // Before sending ANY manual/ExitArbiter close order, cancel the server-side STOP conditional order first!
    // If cancel fails (because STOP already Triggered on the broker server!), verify deals === 0 and NEVER send a duplicate close!
    if (pos.brokerStopOrderId && typeof this.adapter?.cancelServerStopOrder === 'function') {
      const priorStopId = pos.brokerStopOrderId;
      const cancelStopRes = await this.adapter.cancelServerStopOrder(priorStopId).catch(err => ({ supported: true, success: false, error: err.message }));
      this.positionStore.setBrokerStopMeta({
        brokerStopOrderId: null,
        brokerStopTriggerPrice: null,
        brokerStopQty: 0,
        brokerHardStopArmed: false,
      });

      if (cancelStopRes?.supported && !cancelStopRes?.success) {
        if (typeof this.reconciler.verifyPostOrderBrokerState === 'function') {
          const checkStop = await this.reconciler.verifyPostOrderBrokerState({
            leg: 'EXIT',
            contractId: pos.contractId,
            positionSide: pos.side,
            priorOpenQty: pos.confirmedQty,
            expectedQty: 0,
            maxAttempts: 1,
          });
          if (checkStop.brokerResponded && checkStop.brokerOpenQty === 0) {
            const stopFillPx = Number(triggerPrice || pos.hardStop || pos.lastPrice || pos.avgEntryPrice);
            const orderIntentIdStop = computeOrderIntentId({
              strategyVersion: pos.strategyVersion || 'v11.1-p0',
              accountId: this.positionStore.accountId,
              contractId: pos.contractId,
              setupId: pos.positionId,
              action: `SERVER_STOP_FILLED_${priorStopId}`,
              attempt: 1,
            });
            const ledgerStopRes = this.fillLedger.recordExitFill({
              fillId: `FILL_SSTOP_${priorStopId}_${pos.confirmedQty}`,
              orderId: String(priorStopId),
              orderIntentId: orderIntentIdStop,
              positionId: pos.positionId,
              contractId: pos.contractId,
              closeSide,
              matchedQty: pos.confirmedQty,
              fillPrice: stopFillPx,
              fillTs: this.clock.now(),
              exitTriggerPrice: pos.hardStop,
              orderSubmitTs: submitTs,
              reason: `SL cứng sàn Entrade (${priorStopId}) đã kích hoạt khớp`,
              mfe: pos.mfe,
              mae: pos.mae,
            });
            this.positionStore.beginExitPending({
              orderIntentId: orderIntentIdStop,
              action: 'EXIT',
              positionId: pos.positionId,
              contractId: pos.contractId,
              side: closeSide,
              quantity: pos.confirmedQty,
              reasonCode: 'SERVER_HARD_STOP_TRIGGERED',
            });
            this.positionStore.confirmFullClose('SERVER_HARD_STOP_TRIGGERED', {
              orderIntentId: orderIntentIdStop,
              orderId: String(priorStopId),
              fillPrice: stopFillPx,
              closedQty: pos.confirmedQty,
              brokerVerified: true,
            });
            const summaryStop = this.fillLedger.getSummary();
            this._emitAsyncAlert({ type: 'CLOSE_CONFIRMED', trade: ledgerStopRes.trade, summary: summaryStop });
            return {
              accepted: true,
              closed: true,
              closedByServerStop: true,
              partial: false,
              brokerVerified: true,
              closedQty: pos.confirmedQty,
              residualQty: 0,
              fillPrice: stopFillPx,
              trade: ledgerStopRes.trade,
              state: OMS_STATES.FLAT,
              reasonCode: 'SERVER_HARD_STOP_TRIGGERED',
            };
          }
          if (checkStop.brokerResponded && checkStop.brokerOpenQty > 0 && checkStop.brokerOpenQty < pos.confirmedQty) {
            closeQty = Math.min(closeQty, checkStop.brokerOpenQty);
          }
        }
      }
    }

    const attempt = (pos.closeAttempts || 0) + 1;
    if (this.positionStore.position) {
      this.positionStore.position.closeAttempts = attempt;
    }

    const orderIntentId = computeOrderIntentId({
      strategyVersion: pos.strategyVersion || 'v11.1-p0',
      accountId: this.positionStore.accountId,
      contractId: pos.contractId,
      setupId: pos.positionId,
      action: `CLOSE_${closeSide}_QTY_${closeQty}`,
      attempt,
    });

    const closeIntent = {
      orderIntentId,
      action: 'EXIT',
      positionId: pos.positionId,
      epoch: pos.epoch,
      contractId: pos.contractId,
      side: closeSide,
      quantity: closeQty,
      orderType,
      limitPrice,
      entryPrice: triggerPrice || pos.lastPrice || pos.avgEntryPrice,
      triggerPrice,
      reasonCode,
      reason,
      sourceRule,
      tpMilestone,
      newHardStop,
      newSoftStop,
      orderSubmitTs: submitTs,
    };

    this._submittedIntents.set(orderIntentId, { status: 'SUBMITTING', intent: closeIntent, ts: submitTs });
    this.journal?.logEvent('INTENT', closeIntent, submitTs);
    this.positionStore.beginExitPending(closeIntent);

    let submitRes = await this.adapter.submitOrder(closeIntent);

    // Auto-Price Marketable Fallback for exit (SL/TP/50% SL/EOD):
    // Hỗ trợ đầy đủ MTL / MOK / MAK -> nếu bị từ chối (non-TLS, non-paused), tự fallback qua MTL (nếu gốc là MOK/MAK) rồi sang LO chủ động
    // với đệm giá rộng (TP/50% SL: 0.6đ | SL/EOD khẩn cấp: 1.5đ) để đảm bảo thoát dứt khoát quanh vùng đề ra!
    const allowCloseAutoFallback = entradeConfig.riskRules.enableAutoPriceLoFallback !== false;
    const isHardStopOrUrgent = /STOP|FLASH|EOD|DRIFT|SHOCK/i.test(String(reasonCode || '')) && !/HALF_SL/i.test(String(reasonCode || ''));
    const closeRefPrice = Number.isFinite(triggerPrice) && triggerPrice > 0
      ? triggerPrice
      : (pos.lastPrice || pos.avgEntryPrice);
    const nonRetryableCloseError = /TLS|LIVE_MODE|MISSING_CREDENTIAL|SESSION_PAUSED|EXCHANGE SESSION PAUSED/i.test(
      `${submitRes.code || ''} ${submitRes.error || ''}`
    );
    const isMarketExitType = ['MTL', 'MOK', 'MAK'].includes(String(closeIntent.orderType || '').toUpperCase());
    if (
      allowCloseAutoFallback &&
      submitRes.outcome === 'REJECTED' &&
      !submitRes.isTlsError &&
      !nonRetryableCloseError &&
      isMarketExitType &&
      Number.isFinite(closeRefPrice)
    ) {
      if (String(closeIntent.orderType || '').toUpperCase() !== 'MTL') {
        this.journal?.logEvent('AUTO_ORDER_TYPE_FALLBACK', {
          leg: 'EXIT',
          orderIntentId,
          reasonCode,
          fromType: closeIntent.orderType,
          toType: 'MTL',
          priorError: submitRes.error,
        }, this.clock.now());
        submitRes = await this.adapter.submitOrder({
          ...closeIntent,
          orderType: 'MTL',
          limitPrice: null,
        });
      }
      if (submitRes.outcome === 'REJECTED' && !submitRes.isTlsError) {
        const slipPts = isHardStopOrUrgent
          ? (entradeConfig.riskRules.slAutoLoSlippagePts ?? 1.5)
          : (entradeConfig.riskRules.tpAutoLoSlippagePts ?? 0.6);
        const autoLoPrice = computeMarketableLoPrice({
          side: closeSide,
          referencePrice: closeRefPrice,
          slippagePts: slipPts,
          tickSize: entradeConfig.riskRules.tickSize || 0.1,
        });
        if (Number.isFinite(autoLoPrice)) {
          this.journal?.logEvent('AUTO_PRICE_LO_FALLBACK', {
            leg: 'EXIT',
            orderIntentId,
            reasonCode,
            priorError: submitRes.error,
            autoLoPrice,
            slipPts,
          }, this.clock.now());
          submitRes = await this.adapter.submitOrder({
            ...closeIntent,
            orderType: 'LO',
            limitPrice: autoLoPrice,
          });
        }
      }
    }

    // Timeout / Unknown on close -> RECONCILING, never claim flat (O04)
    if (submitRes.outcome === 'UNKNOWN') {
      this._submittedIntents.set(orderIntentId, { status: 'UNKNOWN', intent: closeIntent });
      this.positionStore.setReconciling('EXIT_POST_TIMEOUT_UNKNOWN', { orderIntentId });
      this.riskGate.tripCircuitBreaker('EXIT_OUTCOME_UNKNOWN');
      this._emitAsyncAlert({ type: 'UNKNOWN_EXPOSURE', intent: closeIntent, error: submitRes.error });
      return {
        accepted: false,
        closed: false,
        unknownOutcome: true,
        orderIntentId,
        state: OMS_STATES.RECONCILING,
        reasonCode: submitRes.code || 'EXIT_POST_OUTCOME_UNKNOWN',
      };
    }

    // Close rejected -> retain OPEN exposure, book ZERO PnL, latch circuit breaker to halt new entries! (A03, O07)
    if (submitRes.outcome === 'REJECTED') {
      this._submittedIntents.set(orderIntentId, { status: 'REJECTED', intent: closeIntent, error: submitRes.error });
      this.journal?.logEvent('REJECT', {
        orderIntentId,
        leg: 'EXIT',
        code: submitRes.code,
        error: submitRes.error,
      }, this.clock.now());
      this.positionStore.retainOpenAfterExitAttempt({
        closedQty: 0,
        reason: submitRes.code || 'CLOSE_REJECTED',
      });
      this.riskGate.tripCircuitBreaker('CLOSE_ORDER_REJECTED', {
        positionId: pos.positionId,
        error: submitRes.error,
      });
      this._emitAsyncAlert({ type: 'RISK_BREACH', reason: 'CLOSE_ORDER_REJECTED', error: submitRes.error });
      return {
        accepted: false,
        closed: false,
        orderIntentId,
        residualQty: this.positionStore.position.confirmedQty,
        state: OMS_STATES.OPEN,
        reasonCode: submitRes.code || 'CLOSE_REJECTED',
        error: submitRes.error,
      };
    }

    // ACK received -> verify close fill!
    this.journal?.logEvent('ACK', { orderIntentId, orderId: submitRes.orderId, leg: 'EXIT' }, this.clock.now());
    const outcome = await this.reconciler.VerifyOrderOutcome({
      orderId: submitRes.orderId,
      contractId: pos.contractId,
      side: closeSide,
      expectedQty: closeQty,
      immediateSnapshot: submitRes.orderSnapshot,
      isExit: true,
      priorOpenQty: pos.confirmedQty,
      positionSide: pos.side,
      fallbackPrice: closeRefPrice,
    });

    if (outcome.resolution === 'PENDING') {
      // Close order accepted, still working on book -> keep EXIT_PENDING, do NOT book PnL or declare FLAT
      return {
        accepted: true,
        closed: false,
        orderIntentId,
        orderId: outcome.orderId,
        state: OMS_STATES.EXIT_PENDING,
        reasonCode: 'CLOSE_ACK_WITHOUT_FILL',
      };
    }

    if (outcome.resolution === 'REJECTED_OR_CANCELLED') {
      this.positionStore.retainOpenAfterExitAttempt({
        closedQty: 0,
        reason: 'CLOSE_CANCELLED_ZERO_FILL',
      });
      this.riskGate.tripCircuitBreaker('CLOSE_CANCELLED_ZERO_FILL');
      return {
        accepted: false,
        closed: false,
        orderIntentId,
        residualQty: this.positionStore.position.confirmedQty,
        state: OMS_STATES.OPEN,
        reasonCode: 'CLOSE_CANCELLED_ZERO_FILL',
      };
    }

    if (outcome.resolution === 'UNKNOWN') {
      this.positionStore.setReconciling('EXIT_FILL_VERIFICATION_UNKNOWN', { orderIntentId });
      this.riskGate.tripCircuitBreaker('EXIT_FILL_VERIFICATION_UNKNOWN');
      this._emitAsyncAlert({ type: 'UNKNOWN_EXPOSURE', intent: closeIntent });
      return {
        accepted: true,
        closed: false,
        unknownOutcome: true,
        orderIntentId,
        state: OMS_STATES.RECONCILING,
        reasonCode: 'EXIT_FILL_VERIFICATION_UNKNOWN',
      };
    }

    // Confirmed full or partial exit fill! (O08, O13)
    let closedQty = outcome.matchedQty;
    const fillPrice = outcome.fillPrice;
    const fillTs = outcome.fillTs || this.clock.now();

    if (outcome.resolution === 'PARTIAL' && outcome.remainingQty > 0 && outcome.orderId) {
      await this.adapter.cancelOrder(outcome.orderId);
    }

    // Mandatory post-exit broker state verification (GET /derivative/deals):
    // Bắn API kiểm tra lại tài khoản xem thực sự đã đóng hết hay còn bao nhiêu HĐ trước khi xác nhận hoàn thành nhiệm vụ!
    const expectedRemainingAfterClose = Math.max(0, pos.confirmedQty - closedQty);
    let brokerVerifiedExit = false;
    if (typeof this.reconciler.verifyPostOrderBrokerState === 'function') {
      const postExitCheck = await this.reconciler.verifyPostOrderBrokerState({
        leg: 'EXIT',
        contractId: pos.contractId,
        positionSide: pos.side,
        priorOpenQty: pos.confirmedQty,
        expectedQty: expectedRemainingAfterClose,
      });
      this.journal?.logEvent('POST_ORDER_BROKER_VERIFY', {
        leg: 'EXIT',
        orderIntentId,
        reasonCode,
        verified: postExitCheck.verified,
        brokerOpenQty: postExitCheck.brokerOpenQty,
        expectedRemainingQty: expectedRemainingAfterClose,
        verifyCode: postExitCheck.reasonCode,
      }, this.clock.now());

      if (!postExitCheck.brokerResponded) {
        // Không gọi được API kiểm tra số dư vị thế trên sàn -> KHÔNG xác nhận hoàn thành, chuyển RECONCILING để đối soát lại!
        this.positionStore.setReconciling('EXIT_POST_VERIFY_API_FAILED', { orderIntentId });
        return {
          accepted: true,
          closed: false,
          partial: false,
          unknownOutcome: true,
          orderIntentId,
          state: OMS_STATES.RECONCILING,
          reasonCode: 'EXIT_POST_VERIFY_API_FAILED',
        };
      }

      if (expectedRemainingAfterClose === 0 && postExitCheck.brokerOpenQty > 0) {
        // Muốn đóng hết (SL/TP3/EOD) nhưng kiểm tra sàn VẪN CÒN VỊ THẾ -> KHÔNG báo FLAT!
        const actualClosedByBroker = Math.max(0, pos.confirmedQty - postExitCheck.brokerOpenQty);
        if (actualClosedByBroker === 0) {
          this.positionStore.retainOpenAfterExitAttempt({
            closedQty: 0,
            reason: 'BROKER_STILL_HOLDS_EXPOSURE_AFTER_EXIT',
          });
          return {
            accepted: false,
            closed: false,
            partial: false,
            orderIntentId,
            residualQty: postExitCheck.brokerOpenQty,
            state: OMS_STATES.OPEN,
            reasonCode: 'BROKER_STILL_HOLDS_EXPOSURE_AFTER_EXIT',
          };
        }
        // Đóng được 1 phần trên sàn -> ghi nhận đúng phần đã đóng, giữ nguyên phần còn lại OPEN!
        closedQty = actualClosedByBroker;
        brokerVerifiedExit = true;
      } else if (expectedRemainingAfterClose > 0 && postExitCheck.brokerOpenQty >= pos.confirmedQty) {
        // Muốn chốt 1 phần (TP1/TP2) nhưng kiểm tra sàn số HĐ không giảm -> KHÔNG đánh dấu hoàn thành TP!
        this.positionStore.retainOpenAfterExitAttempt({
          closedQty: 0,
          reason: 'BROKER_QTY_UNCHANGED_AFTER_PARTIAL_TP',
        });
        return {
          accepted: false,
          closed: false,
          partial: false,
          orderIntentId,
          residualQty: postExitCheck.brokerOpenQty,
          state: OMS_STATES.OPEN,
          reasonCode: 'BROKER_QTY_UNCHANGED_AFTER_PARTIAL_TP',
        };
      } else if (expectedRemainingAfterClose > 0 && postExitCheck.brokerOpenQty === 0 && pos.brokerDealVerified === true) {
        // Trên sàn thật đã đóng sạch về 0 HĐ -> đồng bộ đóng hết về FLAT!
        closedQty = pos.confirmedQty;
        brokerVerifiedExit = true;
      } else if (expectedRemainingAfterClose > 0 && postExitCheck.brokerOpenQty > 0) {
        // Sàn xác nhận số HĐ còn lại khớp thực tế (ví dụ 5 -> 2 sau TP1, hoặc 2 -> 1 sau TP2)
        closedQty = Math.max(1, Math.min(pos.confirmedQty, pos.confirmedQty - postExitCheck.brokerOpenQty));
        brokerVerifiedExit = true;
      } else if (expectedRemainingAfterClose === 0 && postExitCheck.brokerOpenQty === 0) {
        brokerVerifiedExit = true;
      }
    }

    const ledgerRes = this.fillLedger.recordExitFill({
      fillId: `FILL_EXT_${outcome.orderId || orderIntentId}_${closedQty}`,
      orderId: outcome.orderId,
      orderIntentId,
      positionId: pos.positionId,
      contractId: pos.contractId,
      closeSide,
      matchedQty: closedQty,
      fillPrice,
      fillTs,
      exitTriggerPrice: triggerPrice,
      orderSubmitTs: submitTs,
      actualFeeVnd: outcome.actualFeeVnd,
      actualTaxVnd: outcome.actualTaxVnd,
      reason: reason || reasonCode,
      mfe: pos.mfe,
      mae: pos.mae,
    });

    const totalRemainingInPosition = pos.confirmedQty - closedQty;
    if (totalRemainingInPosition > 0) {
      // Partial close fill -> retain residual exposure OPEN, NO false flat! (O08)
      this.positionStore.retainOpenAfterExitAttempt({
        closedQty,
        reason: 'PARTIAL_CLOSE_RESIDUAL_RETAINED',
      });
      // Re-arm server hard STOP immediately when caller isn't updating SL right after TP1/TP2 milestone
      if (!Number.isFinite(newHardStop)) {
        await this.syncServerHardStop({ force: true }).catch(() => null);
      }
      this._emitAsyncAlert({
        type: 'CLOSE_PARTIAL',
        trade: ledgerRes.trade,
        residualQty: totalRemainingInPosition,
      });
      return {
        accepted: true,
        closed: false,
        partial: true,
        brokerVerified: brokerVerifiedExit,
        closedQty,
        residualQty: totalRemainingInPosition,
        fillPrice,
        fillTs,
        trade: ledgerRes.trade,
        state: OMS_STATES.OPEN,
        reasonCode: 'PARTIAL_CLOSE_RESIDUAL_RETAINED',
      };
    }

    // Full close confirmed!
    this.positionStore.confirmFullClose(reasonCode, {
      orderIntentId,
      orderId: outcome.orderId,
      fillPrice,
      closedQty,
      brokerVerified: brokerVerifiedExit,
    });

    // If consecutive losses reached limit, latch pause in RiskGate (Section 4.3)
    const summary = this.fillLedger.getSummary();
    if (
      Number.isFinite(this.riskGate.rules.maxConsecutiveLosses) &&
      summary.consecutiveLosses >= this.riskGate.rules.maxConsecutiveLosses
    ) {
      this.riskGate.tripCircuitBreaker('CONSECUTIVE_LOSS_STREAK_PAUSE', {
        consecutiveLosses: summary.consecutiveLosses,
      });
    }

    this._emitAsyncAlert({
      type: 'CLOSE_CONFIRMED',
      trade: ledgerRes.trade,
      summary,
    });

    return {
      accepted: true,
      closed: true,
      partial: false,
      brokerVerified: brokerVerifiedExit,
      closedQty,
      residualQty: 0,
      fillPrice,
      fillTs,
      trade: ledgerRes.trade,
      state: OMS_STATES.FLAT,
      reasonCode: 'FULL_CLOSE_CONFIRMED',
    };
  }

  /**
   * End-of-Day verified flatten (Section 4.2, A10, O12).
   * Never reports "flat 100%" unless broker deals confirm zero open exposure!
   */
  async flattenEndOfDay({ referencePrice = null, maxAttempts = 2 } = {}) {
    // CRITICAL FIX: Nếu trước 14:28 OMS bị treo EXIT_PENDING / RECONCILING, phải tự giải cứu đối soát sàn TRƯỚC khi đóng EOD!
    if ([OMS_STATES.ENTRY_PENDING, OMS_STATES.EXIT_PENDING, OMS_STATES.RECONCILING].includes(this.positionStore.state)) {
      await this.reconcilePendingIfNeeded();
    }

    let closeResult = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.positionStore.state === OMS_STATES.OPEN && this.positionStore.position) {
        closeResult = await this.submitClose({
          triggerPrice: referencePrice || this.positionStore.position.lastPrice || this.positionStore.position.avgEntryPrice,
          reasonCode: 'EOD_MANDATORY_FLATTEN',
          reason: `Đóng bắt buộc cuối phiên (lần ${attempt}/${maxAttempts})`,
          sourceRule: 'SESSION_EOD_CUTOFF',
        });
        if (closeResult.closed) break;
        if ([OMS_STATES.EXIT_PENDING, OMS_STATES.RECONCILING].includes(this.positionStore.state)) {
          await this.reconcilePendingIfNeeded();
        }
      } else {
        break;
      }
    }

    // Final broker verification: only broker deals == 0 proves flat!
    const release = await this._mutex.acquire();
    try {
      const dealsRes = await this.adapter.fetchDeals();
      const openDeals = dealsRes.success
        ? (dealsRes.deals || []).filter(d => d.status === 'OPEN' && d.openQty > 0)
        : null;

      const verifiedFlat = Boolean(
        dealsRes.success &&
        openDeals.length === 0 &&
        this.positionStore.state === OMS_STATES.FLAT
      );

      if (!verifiedFlat) {
        const escalationCode = !dealsRes.success
          ? 'EOD_BROKER_UNVERIFIED_ESCALATION'
          : 'EOD_RESIDUAL_EXPOSURE_ESCALATION';
        this.riskGate.tripCircuitBreaker(escalationCode, {
          omsState: this.positionStore.state,
          openDealCount: openDeals ? openDeals.length : 'UNKNOWN',
        });
        this.journal?.logEvent('SESSION_END', {
          verifiedFlat: false,
          escalationCode,
          omsState: this.positionStore.state,
          residualQty: this.positionStore.position?.confirmedQty || (openDeals?.[0]?.openQty ?? null),
        }, this.clock.now());

        this._emitAsyncAlert({
          type: 'EOD_FLATTEN_ESCALATION',
          verifiedFlat: false,
          escalationCode,
        });

        return {
          verifiedFlat: false,
          escalationCode,
          omsState: this.positionStore.state,
          residualQty: this.positionStore.position?.confirmedQty || (openDeals?.[0]?.openQty ?? null),
          closeResult,
          summary: this.fillLedger.getSummary(),
        };
      }

      this.journal?.logEvent('SESSION_END', {
        verifiedFlat: true,
        summary: this.fillLedger.getSummary(),
      }, this.clock.now());

      return {
        verifiedFlat: true,
        escalationCode: null,
        omsState: OMS_STATES.FLAT,
        residualQty: 0,
        closeResult,
        summary: this.fillLedger.getSummary(),
      };
    } finally {
      release();
    }
  }
}

module.exports = {
  OrderCoordinator,
  AsyncMutex,
  computeOrderIntentId,
  computeMarketableLoPrice,
  roundToTick,
};
