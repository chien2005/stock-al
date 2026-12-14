/**
 * V11 OMS — Mandatory Risk Gate & Latching Circuit Breaker (Section 4.3, S01, S09, S10, O14)
 * Rejects NaN/Infinity, missing balance, wrong-side stop, fractional qty, chart aliases,
 * stale/cached/fallback data, unsafe TLS, LIVE mode, daily loss cap, consecutive loss streak,
 * and per-trade risk exceeding budget. Never modifies or clamps SL to fit budget.
 */

const entradeConfig = require('../entradeConfig');
const { OMS_STATES } = require('./positionStore');

const FRESH_DATA_STATES = new Set(['FRESH', 'FRESH_VERIFIED', 'FRESH_ESTIMATED']);

class RiskGate {
  constructor(options = {}) {
    this.rules = { ...entradeConfig.riskRules, ...(options.rules || {}) };
    this.clock = options.clock || { now: () => Date.now() };
    this.journal = options.journal || null;

    this.circuitBreakerLatched = false;
    this.circuitBreakerReason = null;
    this.circuitBreakerTrippedAt = null;
    this.recentOrderTimestamps = [];
  }

  tripCircuitBreaker(reason, meta = {}) {
    this.circuitBreakerLatched = true;
    this.circuitBreakerReason = reason || 'CIRCUIT_BREAKER_TRIPPED';
    this.circuitBreakerTrippedAt = this.clock.now();
    this.journal?.logEvent('RISK_HALT', {
      reason: this.circuitBreakerReason,
      trippedAt: this.circuitBreakerTrippedAt,
      ...meta,
    }, this.circuitBreakerTrippedAt);
  }

  /**
   * Latching circuit breaker requires explicit operator approval to clear (Section 4.3).
   */
  manualApproveResume(operatorNote) {
    if (!operatorNote || typeof operatorNote !== 'string' || !operatorNote.trim()) {
      return { cleared: false, reasonCode: 'OPERATOR_NOTE_REQUIRED' };
    }
    this.circuitBreakerLatched = false;
    this.circuitBreakerReason = null;
    this.circuitBreakerTrippedAt = null;
    this.journal?.logEvent('RISK_RESUME_APPROVED', { operatorNote: operatorNote.trim() }, this.clock.now());
    return { cleared: true };
  }

  recordOrderSubmission(ts = this.clock.now()) {
    this.recentOrderTimestamps.push(ts);
    const cutoff = ts - 60 * 1000;
    this.recentOrderTimestamps = this.recentOrderTimestamps.filter(t => t >= cutoff);
  }

  /**
   * Evaluates an entry order intent against all P0 invariants.
   * @param {object} intent - { contractId, side, quantity, entryPrice, worstExecutableEntry, hardStop, orderType }
   * @param {object} context - { executionMode, env, omsState, equityVnd, availableCashVnd, dailyRealizedNetVnd, consecutiveLosses, dataQuality, unsafeTls, isSessionTradable }
   */
  evaluateEntry(intent = {}, context = {}) {
    const reasons = [];
    const now = this.clock.now();

    // 1. Execution mode & LIVE prohibition (O14)
    const execMode = String(context.executionMode || entradeConfig.getExecutionMode()).toUpperCase();
    const targetEnv = String(context.env || 'DEMO').toUpperCase();
    if (execMode === 'LIVE' || execMode === 'FORBIDDEN_LIVE' || targetEnv === 'LIVE') {
      return this._reject('LIVE_MODE_FORBIDDEN', ['LIVE_EXECUTION_DISABLED'], intent);
    }
    if (execMode !== 'DEMO' && execMode !== 'SHADOW') {
      return this._reject('EXECUTION_MODE_OFF', [`EXECUTION_MODE_${execMode}`], intent);
    }

    // 2. TLS safety (O14)
    if (context.unsafeTls === true || String(process.env.ENTRADE_TLS_INSECURE || '').toLowerCase() === 'true') {
      this.tripCircuitBreaker('UNSAFE_TLS_DETECTED');
      return this._reject('UNSAFE_TLS_FORBIDDEN', ['UNSAFE_TLS'], intent);
    }

    // 3. Latching circuit breaker
    if (this.circuitBreakerLatched) {
      return this._reject('CIRCUIT_BREAKER_LATCHED', [this.circuitBreakerReason || 'CIRCUIT_BREAKER_LATCHED'], intent);
    }

    // 4. OMS must be strictly FLAT (no open exposure, no pending/unknown order)
    if (context.omsState && context.omsState !== OMS_STATES.FLAT) {
      return this._reject('OMS_NOT_FLAT', [`OMS_STATE_${context.omsState}`], intent);
    }

    // 5. Verified contract symbol (A13, D09)
    if (!entradeConfig.isBrokerVerifiedContractSymbol(intent.contractId)) {
      return this._reject('INVALID_CONTRACT_SYMBOL', [`UNVERIFIED_SYMBOL_${intent.contractId || 'EMPTY'}`], intent);
    }

    // 6. Session tradability check
    if (context.isSessionTradable === false) {
      return this._reject('SESSION_NOT_TRADABLE', ['OUTSIDE_CONTINUOUS_SESSION_OR_NEAR_CUTOFF'], intent);
    }

    // 7. Data quality check (A06, D01, D02)
    const dq = context.dataQuality;
    if (dq) {
      const dqState = typeof dq === 'string' ? dq : dq.state;
      const flags = dq.flags || {};
      if (
        !FRESH_DATA_STATES.has(dqState) ||
        flags.cached === true ||
        flags.fallback === true ||
        dq.isTradable === false
      ) {
        return this._reject('DATA_QUALITY_VETO', [`DQ_${dqState || 'UNKNOWN'}`, ...(dq.reasons || [])], intent);
      }
    } else if (context.requireDataQuality !== false) {
      return this._reject('MISSING_DATA_QUALITY', ['NO_DQ_ENVELOPE'], intent);
    }

    // 8. Side, quantity & numeric sanity (S09)
    const side = typeof intent.side === 'string' ? intent.side.toUpperCase() : '';
    if (!['LONG', 'SHORT'].includes(side)) {
      return this._reject('INVALID_SIDE', ['SIDE_MUST_BE_LONG_OR_SHORT'], intent);
    }

    const qty = intent.quantity;
    if (!Number.isInteger(qty) || qty <= 0) {
      return this._reject('INVALID_QUANTITY', ['FRACTIONAL_OR_NON_POSITIVE_QTY'], intent);
    }
    if (qty > this.rules.maxContracts) {
      return this._reject('EXPOSURE_CAP_EXCEEDED', [`QTY_${qty}_EXCEEDS_MAX_${this.rules.maxContracts}`], intent);
    }

    const worstEntry = Number.isFinite(intent.worstExecutableEntry)
      ? intent.worstExecutableEntry
      : intent.entryPrice;
    const hardStop = intent.hardStop;

    if (!Number.isFinite(worstEntry) || worstEntry <= 0 || !Number.isFinite(hardStop) || hardStop <= 0) {
      return this._reject('INVALID_PRICE_OR_STOP', ['NON_FINITE_ENTRY_OR_STOP'], intent);
    }

    // 9. Stop side check
    const isWrongSideStop = side === 'LONG' ? hardStop >= worstEntry : hardStop <= worstEntry;
    if (isWrongSideStop) {
      return this._reject('WRONG_SIDE_STOP', [`${side}_ENTRY_${worstEntry}_HARDSTOP_${hardStop}`], intent);
    }

    // 10. Balance & margin verification
    const equityVnd = context.equityVnd;
    const availableCashVnd = Number.isFinite(context.availableCashVnd) ? context.availableCashVnd : equityVnd;
    if (!Number.isFinite(equityVnd) || equityVnd <= 0 || !Number.isFinite(availableCashVnd) || availableCashVnd <= 0) {
      return this._reject('MISSING_OR_INVALID_BALANCE', ['BROKER_BALANCE_UNVERIFIED'], intent);
    }

    const requiredMarginVnd = Math.round(
      this.rules.marginPerContract * qty * (this.rules.marginBufferMultiplier || 1.1)
    );
    if (availableCashVnd < requiredMarginVnd) {
      return this._reject('INSUFFICIENT_MARGIN_BUFFER', [`AVAIL_${availableCashVnd}_REQ_${requiredMarginVnd}`], intent);
    }

    // 11. Consecutive loss streak guard (Section 4.3)
    const consecutiveLosses = Number(context.consecutiveLosses || 0);
    if (Number.isFinite(this.rules.maxConsecutiveLosses) && consecutiveLosses >= this.rules.maxConsecutiveLosses) {
      return this._reject('LOSS_STREAK_LIMIT_HIT', [`CONSECUTIVE_LOSSES_${consecutiveLosses}`], intent);
    }

    // 12. Risk per trade & Daily loss budget (Section 4.3, S01, S10)
    const multiplier = this.rules.contractMultiplier || 100000;
    const slippagePts = Number.isFinite(intent.expectedAdverseSlippagePts)
      ? intent.expectedAdverseSlippagePts
      : (this.rules.expectedAdverseSlippagePts ?? 0.3);
    const feePts = Number.isFinite(intent.feePts)
      ? intent.feePts
      : (this.rules.taxFeePerContract ?? 0.6);

    const stopDistancePts = Math.abs(worstEntry - hardStop);
    const riskPoints = Number((stopDistancePts + slippagePts + feePts).toFixed(2));
    const riskVnd = Math.round(riskPoints * qty * multiplier);

    const pctTradeBudget = Math.round(equityVnd * (this.rules.maxRiskPerTradePct || 0.01));
    const absTradeBudget = Number.isFinite(this.rules.maxRiskPerTradeVnd) ? this.rules.maxRiskPerTradeVnd : Infinity;
    const maxTradeRiskVnd = Math.min(pctTradeBudget, absTradeBudget);

    if (riskVnd > maxTradeRiskVnd) {
      reasons.push(`TRADE_RISK_${riskVnd}_EXCEEDS_BUDGET_${maxTradeRiskVnd}`);
      return this._reject('NO_TRADE_RISK_BUDGET_EXCEEDED', reasons, intent, {
        riskPoints,
        riskVnd,
        maxTradeRiskVnd,
      });
    }

    const hasPctDailyLimit = Number.isFinite(this.rules.maxDailyLossPct) && this.rules.maxDailyLossPct > 0;
    const hasAbsDailyLimit = Number.isFinite(this.rules.maxDailyLossVnd) && this.rules.maxDailyLossVnd > 0;
    const pctDailyLossLimit = hasPctDailyLimit ? Math.round(equityVnd * this.rules.maxDailyLossPct) : Infinity;
    const absDailyLossLimit = hasAbsDailyLimit ? this.rules.maxDailyLossVnd : Infinity;
    const dailyLossLimitVnd = Math.min(pctDailyLossLimit, absDailyLossLimit);

    const dailyRealizedNetVnd = Number(context.dailyRealizedNetVnd || 0);
    const realizedLossSoFarVnd = dailyRealizedNetVnd < 0 ? Math.abs(dailyRealizedNetVnd) : 0;

    if (
      Number.isFinite(dailyLossLimitVnd) &&
      (realizedLossSoFarVnd >= dailyLossLimitVnd || (realizedLossSoFarVnd + riskVnd > dailyLossLimitVnd))
    ) {
      reasons.push(`DAILY_LOSS_${realizedLossSoFarVnd}_PLUS_RISK_${riskVnd}_EXCEEDS_${dailyLossLimitVnd}`);
      return this._reject('DAILY_LOSS_BUDGET_EXHAUSTED', reasons, intent, {
        realizedLossSoFarVnd,
        riskVnd,
        dailyLossLimitVnd,
      });
    }

    // 12b. Anti-churn cooldown discipline (không giới hạn số lệnh, nhưng tránh quay lệnh vô kỷ luật ngay sau khi đóng)
    const cooldownMs = Number.isFinite(this.rules.minReentryCooldownMs) ? this.rules.minReentryCooldownMs : 0;
    if (
      context.enforceReentryCooldown === true &&
      cooldownMs > 0 &&
      Number.isFinite(context.lastFullCloseTs) &&
      (now - context.lastFullCloseTs) < cooldownMs
    ) {
      const waitSec = Math.ceil((cooldownMs - (now - context.lastFullCloseTs)) / 1000);
      return this._reject('REENTRY_COOLDOWN_ACTIVE', [`WAIT_${waitSec}S_ANTI_CHURN`], intent, {
        waitSec,
        cooldownMs,
      });
    }

    // 13. Order rate limit
    const cutoff = now - 60 * 1000;
    this.recentOrderTimestamps = this.recentOrderTimestamps.filter(t => t >= cutoff);
    if (this.recentOrderTimestamps.length >= (this.rules.maxOrdersPerMinute || 6)) {
      return this._reject('ORDER_RATE_LIMIT_EXCEEDED', ['TOO_MANY_ORDERS_PER_MINUTE'], intent);
    }

    return {
      approved: true,
      reasonCode: 'RISK_APPROVED',
      reasons: [],
      riskPoints,
      stopDistancePts: Number(stopDistancePts.toFixed(2)),
      riskVnd,
      maxTradeRiskVnd,
      dailyLossLimitVnd,
      requiredMarginVnd,
    };
  }

  _reject(reasonCode, reasons, intent, extra = {}) {
    const decision = {
      approved: false,
      reasonCode,
      reasons,
      ...extra,
    };
    this.journal?.logEvent('RISK_GATE_REJECT', {
      reasonCode,
      reasons,
      contractId: intent?.contractId || null,
      side: intent?.side || null,
      quantity: intent?.quantity ?? null,
      ...extra,
    }, this.clock.now());
    return decision;
  }
}

module.exports = {
  RiskGate,
  FRESH_DATA_STATES,
};
