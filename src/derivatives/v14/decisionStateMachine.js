/**
 * PROJECT 99 — V14 Phase 4: Decision State Machine & Entry Contract Builder
 * Valid States:
 *   FLAT | WATCH_LONG | WATCH_SHORT | READY_LONG | READY_SHORT |
 *   IN_POSITION | REDUCE_OR_EXIT | COOLDOWN | DATA_HALT
 *
 * Invariants:
 * - Only TRUE safety/operational faults act as Hard Veto (DATA_HALT / contract invalid / rollover / broker unknown / daily loss / kill switch).
 * - Never enters without a complete Entry Contract (`entry_type`, `invalidation`, `stop_price`, `target_zones`, `rr_after_cost`, `size`, `cancel_conditions`).
 * - Never mutates strategy parameters after a single win/loss (V14-018).
 * - Blocks unverified contracts or expiry/rollover violations (V14-019).
 * - Enters DATA_HALT immediately on unknown broker/OMS state (V14-020).
 */

const entradeConfig = require('../../entrade/entradeConfig');
const { BEHAVIOR_STATES } = require('./behaviorTrapRadar');
const { computeAdaptiveStopAndSize } = require('./adaptiveStopEngine');

const V14_STATES = Object.freeze({
  FLAT: 'FLAT',
  WATCH_LONG: 'WATCH_LONG',
  WATCH_SHORT: 'WATCH_SHORT',
  READY_LONG: 'READY_LONG',
  READY_SHORT: 'READY_SHORT',
  IN_POSITION: 'IN_POSITION',
  REDUCE_OR_EXIT: 'REDUCE_OR_EXIT',
  COOLDOWN: 'COOLDOWN',
  DATA_HALT: 'DATA_HALT',
});

const DEFAULT_THRESHOLDS = Object.freeze({
  readyScoreMin: 60,
  watchScoreMin: 38,
  minRrAfterCost: 1.05,
  cooldownBarsAfterStop: 3,
});

class DecisionStateMachine {
  constructor(options = {}) {
    // Frozen immutable thresholds for runtime stability (never mutated after a single trade — V14-018)
    this.thresholds = Object.freeze({ ...DEFAULT_THRESHOLDS, ...(options.thresholds || {}) });
    this.state = V14_STATES.FLAT;
    this.prevState = V14_STATES.FLAT;
    this.cooldownRemainingBars = 0;
    this.lastTradeOutcome = null;
  }

  /**
   * Records a completed trade outcome for cooldown ONLY — strictly NEVER mutates thresholds/parameters (V14-018).
   */
  onTradeCompleted(outcome = {}) {
    this.lastTradeOutcome = { ...outcome };
    if (outcome.stoppedOut) {
      this.cooldownRemainingBars = this.thresholds.cooldownBarsAfterStop;
      this._setState(V14_STATES.COOLDOWN);
    } else {
      this._setState(V14_STATES.FLAT);
    }
    return {
      state: this.state,
      parametersMutated: false,
      thresholds: this.thresholds,
    };
  }

  _setState(next) {
    this.prevState = this.state;
    this.state = next;
  }

  /**
   * Runs ONE deterministic decision cycle combining Modules A, B, C + Independent Safety Checks.
   */
  step({
    ts = Date.now(),
    contract = null,
    currentPrice = null,
    bars = [],
    liquidityMap = null,
    behaviorRadar = null,
    regimeInfo = null,
    entryEngine = null,
    orderbook = null,
    dataQuality = {},
    higherTfBias = null,
    riskContext = {},      // { killSwitch, dailyLossHit, maxPositionHit, marketClosed, equityVnd, maxRiskPerTradeVnd, maxRiskPerTradePct, desiredContracts, expiryBlocked }
    brokerState = {},      // { unknownOrderState, omsState, adapterError }
    activePosition = null, // { side, entryPrice, stopPrice, targetPrice, size, thesisInvalidation }
  } = {}) {
    const reasonCodes = [];

    // ── 1. HARD SAFETY VETOES (ONLY real operational/safety gates!) ──
    if (
      brokerState.unknownOrderState === true ||
      brokerState.adapterError === true ||
      ['UNKNOWN', 'HALTED', 'EXIT_PENDING', 'RECONCILING'].includes(String(brokerState.omsState || '').toUpperCase())
    ) {
      this._setState(V14_STATES.DATA_HALT);
      reasonCodes.push('BROKER_OR_OMS_STATE_UNKNOWN_RECONCILE_REQUIRED');
      return this._pack({ action: 'NO_TRADE', reasonCodes, halted: true });
    }

    if (dataQuality.healthy === false || dataQuality.feedStale === true || dataQuality.timestampConflict === true) {
      this._setState(V14_STATES.DATA_HALT);
      reasonCodes.push(dataQuality.feedStale ? 'DATA_FEED_STALE' : 'DATA_QUALITY_UNHEALTHY');
      return this._pack({ action: 'NO_TRADE', reasonCodes, halted: true });
    }

    if (riskContext.killSwitch === true) {
      this._setState(V14_STATES.DATA_HALT);
      reasonCodes.push('KILL_SWITCH_ACTIVE');
      return this._pack({ action: 'NO_TRADE', reasonCodes, halted: true });
    }

    if (riskContext.marketClosed === true) {
      this._setState(V14_STATES.FLAT);
      reasonCodes.push('MARKET_CLOSED');
      return this._pack({ action: 'NO_TRADE', reasonCodes });
    }

    // Contract & Rollover Validation (V14-019)
    if (!entradeConfig.isBrokerVerifiedContractSymbol(contract)) {
      this._setState(V14_STATES.DATA_HALT);
      reasonCodes.push('INVALID_OR_UNVERIFIED_CONTRACT_SYMBOL');
      return this._pack({ action: 'NO_TRADE', reasonCodes, halted: true });
    }
    if (riskContext.expiryBlocked === true) {
      this._setState(V14_STATES.FLAT);
      reasonCodes.push('CONTRACT_EXPIRY_ROLLOVER_BLOCKED');
      return this._pack({ action: 'NO_TRADE', reasonCodes });
    }

    // ── 2. ACTIVE POSITION THESIS MANAGEMENT (V14-015) ──
    if (activePosition) {
      this._setState(V14_STATES.IN_POSITION);
      const posCheck = this._evaluateOpenPosition({
        activePosition,
        currentPrice,
        liquidityMap,
        behaviorRadar,
        regimeInfo,
      });
      if (posCheck.shouldReduceOrExit) {
        this._setState(V14_STATES.REDUCE_OR_EXIT);
        return this._pack({
          action: posCheck.action,
          side: activePosition.side,
          reasonCodes: posCheck.reasonCodes,
          positionAction: posCheck,
        });
      }
      return this._pack({
        action: 'WAIT',
        side: activePosition.side,
        reasonCodes: ['THESIS_INTACT_HOLD'],
        positionAction: posCheck,
      });
    }

    // Risk limits block new entries (not exits)
    if (riskContext.dailyLossHit === true || riskContext.maxPositionHit === true) {
      this._setState(V14_STATES.FLAT);
      reasonCodes.push(riskContext.dailyLossHit ? 'DAILY_MAX_LOSS_REACHED' : 'MAX_POSITION_REACHED');
      return this._pack({ action: 'NO_TRADE', reasonCodes });
    }

    // Cooldown after whipsaw / stop-out
    if (this.cooldownRemainingBars > 0) {
      this.cooldownRemainingBars -= 1;
      this._setState(this.cooldownRemainingBars > 0 ? V14_STATES.COOLDOWN : V14_STATES.FLAT);
      reasonCodes.push('POST_STOP_COOLDOWN_WAIT_NEW_STRUCTURE');
      return this._pack({ action: 'WAIT', reasonCodes });
    }

    // ── 3. EVALUATE BOTH SIDES VIA ENTRY LOCATION ENGINE ──
    const evalLong = entryEngine.evaluateEntryLocation({
      side: 'LONG',
      bars,
      currentPrice,
      regimeInfo,
      liquidityMap,
      behaviorRadar,
      orderbook,
      dataQuality,
      higherTfBias,
    });
    const evalShort = entryEngine.evaluateEntryLocation({
      side: 'SHORT',
      bars,
      currentPrice,
      regimeInfo,
      liquidityMap,
      behaviorRadar,
      orderbook,
      dataQuality,
      higherTfBias,
    });

    const primary = evalLong.score >= evalShort.score ? evalLong : evalShort;
    const primarySide = primary.side;
    const isLong = primarySide === 'LONG';
    reasonCodes.push(...primary.reason_codes);

    // Special Case A discipline (V14-001): Bearish higher-TF trend + seller exhaustion / short trap warning -> WATCH_SHORT, NEVER immediate short or blind counter-trend long!
    const states = behaviorRadar?.states || [];
    const hasFailedBreakdown = states.includes(BEHAVIOR_STATES.FAILED_BREAKDOWN);
    const hasFailedBreakout = states.includes(BEHAVIOR_STATES.FAILED_BREAKOUT);
    const bearishContext = higherTfBias === 'DOWN' || regimeInfo?.regime === 'TREND_DOWN';
    const bullishContext = higherTfBias === 'UP' || regimeInfo?.regime === 'TREND_UP';

    if (
      (!isLong || (bearishContext && !hasFailedBreakdown)) &&
      (states.includes(BEHAVIOR_STATES.SELLER_EXHAUSTION) || states.includes(BEHAVIOR_STATES.POSSIBLE_SELL_ABSORPTION)) &&
      (behaviorRadar?.short_trap_risk ?? 0) >= 0.32
    ) {
      this._setState(V14_STATES.WATCH_SHORT);
      reasonCodes.push('BEARISH_CONTEXT_BUT_SHORT_TRAP_OR_EXHAUSTION_WAIT_RETEST');
      return this._pack({
        action: 'WAIT',
        side: 'SHORT',
        entryLocation: evalShort,
        reasonCodes,
        expectedWaitZone: evalShort.retest_zone,
      });
    }
    if (
      (isLong || (bullishContext && !hasFailedBreakout)) &&
      (states.includes(BEHAVIOR_STATES.BUYER_EXHAUSTION) || states.includes(BEHAVIOR_STATES.POSSIBLE_BUY_ABSORPTION)) &&
      (behaviorRadar?.long_trap_risk ?? 0) >= 0.32
    ) {
      this._setState(V14_STATES.WATCH_LONG);
      reasonCodes.push('BULLISH_CONTEXT_BUT_LONG_TRAP_OR_EXHAUSTION_WAIT_PULLBACK');
      return this._pack({
        action: 'WAIT',
        side: 'LONG',
        entryLocation: evalLong,
        reasonCodes,
        expectedWaitZone: evalLong.retest_zone,
      });
    }

    // Late impulse chase or mid-range chop -> WAIT / WATCH with expected retest zone (V14-005, V14-008)
    if (primary.is_late_entry) {
      this._setState(isLong ? V14_STATES.WATCH_LONG : V14_STATES.WATCH_SHORT);
      reasonCodes.push('LATE_IMPULSE_WAIT_PULLBACK_RETEST');
      return this._pack({
        action: 'WAIT',
        side: primarySide,
        entryLocation: primary,
        reasonCodes,
        expectedWaitZone: primary.retest_zone,
      });
    }

    if (primary.is_mid_range || regimeInfo?.range_too_narrow) {
      this._setState(V14_STATES.FLAT);
      reasonCodes.push(regimeInfo?.range_too_narrow ? 'NO_TRADE_RANGE_TOO_NARROW' : 'NO_TRADE_MID_RANGE');
      return this._pack({
        action: 'WAIT',
        side: primarySide,
        entryLocation: primary,
        reasonCodes,
        expectedWaitZone: primary.retest_zone,
      });
    }

    // Score below READY threshold -> WATCH or FLAT
    if (primary.score < this.thresholds.readyScoreMin) {
      if (primary.score >= this.thresholds.watchScoreMin || higherTfBias === (isLong ? 'UP' : 'DOWN')) {
        this._setState(isLong ? V14_STATES.WATCH_LONG : V14_STATES.WATCH_SHORT);
        reasonCodes.push(`ENTRY_SCORE_${primary.score}_BELOW_READY_${this.thresholds.readyScoreMin}`);
        return this._pack({
          action: 'WAIT',
          side: primarySide,
          entryLocation: primary,
          reasonCodes,
          expectedWaitZone: primary.retest_zone,
        });
      }
      this._setState(V14_STATES.FLAT);
      reasonCodes.push('NO_EDGE_FLAT');
      return this._pack({
        action: 'NO_TRADE',
        side: null,
        entryLocation: primary,
        reasonCodes,
      });
    }

    // ── 4. ADAPTIVE STOP & ENTRY CONTRACT VERIFICATION (V14-012) ──
    const stopPlan = computeAdaptiveStopAndSize({
      entry: currentPrice,
      side: primarySide,
      regimeInfo,
      liquidityMap,
      invalidationPrice: primary.invalidation_zone,
      equityVnd: riskContext.equityVnd,
      maxRiskPerTradePct: riskContext.maxRiskPerTradePct,
      maxRiskPerTradeVnd: riskContext.maxRiskPerTradeVnd,
      desiredContracts: riskContext.desiredContracts,
      maxContracts: riskContext.maxContracts,
    });

    if (!stopPlan.valid || stopPlan.position_size < 1) {
      this._setState(isLong ? V14_STATES.WATCH_LONG : V14_STATES.WATCH_SHORT);
      reasonCodes.push(stopPlan.reasonCode || 'NO_TRADE_RISK_GEOMETRY');
      return this._pack({
        action: 'NO_TRADE',
        side: primarySide,
        entryLocation: primary,
        stopPlan,
        reasonCodes,
        expectedWaitZone: primary.retest_zone,
      });
    }

    if (stopPlan.reward_to_risk_after_cost < this.thresholds.minRrAfterCost) {
      this._setState(isLong ? V14_STATES.WATCH_LONG : V14_STATES.WATCH_SHORT);
      reasonCodes.push(`LOW_RR_AFTER_COST_${stopPlan.reward_to_risk_after_cost}`);
      return this._pack({
        action: 'WAIT',
        side: primarySide,
        entryLocation: primary,
        stopPlan,
        reasonCodes,
        expectedWaitZone: primary.retest_zone,
      });
    }

    // Complete Entry Contract ready!
    const entryContract = {
      side: primarySide,
      entry_type: primary.entry_type,
      entry_zone: [
        Number((currentPrice - 0.3).toFixed(1)),
        Number((currentPrice + 0.3).toFixed(1)),
      ],
      trigger: `${primary.entry_type}_${primarySide}_AT_${Number(currentPrice).toFixed(1)}`,
      invalidation_price_or_zone: stopPlan.invalidation_price,
      stop_price: stopPlan.stop_price,
      target_zones: stopPlan.target_zones,
      estimated_slippage_points: stopPlan.estimated_slippage_points,
      risk_points: stopPlan.risk_points,
      reward_to_risk_after_cost: stopPlan.reward_to_risk_after_cost,
      position_size: stopPlan.position_size,
      evidence: [...(behaviorRadar?.evidence || []).slice(0, 3), ...primary.reason_codes.slice(0, 3)],
      cancel_conditions: [
        `INVALIDATION_BREACHED_${stopPlan.invalidation_price}`,
        'DATA_FEED_STALE_OR_BROKER_UNKNOWN',
        'OPPOSING_ABSORPTION_OR_TRAP_RECLAIM',
      ],
    };

    this._setState(isLong ? V14_STATES.READY_LONG : V14_STATES.READY_SHORT);
    reasonCodes.push(`READY_${primarySide}_${primary.entry_type}`);

    return this._pack({
      action: 'ENTER',
      side: primarySide,
      entryLocation: primary,
      stopPlan,
      entryContract,
      reasonCodes,
    });
  }

  _evaluateOpenPosition({ activePosition, currentPrice, liquidityMap, behaviorRadar, regimeInfo }) {
    const isLong = String(activePosition.side).toUpperCase() === 'LONG';
    const states = behaviorRadar?.states || [];
    const reasonCodes = [];

    // 1. Check Liquidity Target hit + flow reversal (V14-015)
    const targetPx = Number(activePosition.targetPrice);
    const targetHit = Number.isFinite(targetPx) && (
      isLong ? currentPrice >= targetPx - 0.3 : currentPrice <= targetPx + 0.3
    );
    const opposingFlowReversal = isLong
      ? (states.includes(BEHAVIOR_STATES.POSSIBLE_BUY_ABSORPTION) || states.includes(BEHAVIOR_STATES.BUYER_EXHAUSTION) || states.includes(BEHAVIOR_STATES.FAILED_BREAKOUT))
      : (states.includes(BEHAVIOR_STATES.POSSIBLE_SELL_ABSORPTION) || states.includes(BEHAVIOR_STATES.SELLER_EXHAUSTION) || states.includes(BEHAVIOR_STATES.FAILED_BREAKDOWN));

    if (targetHit && opposingFlowReversal) {
      reasonCodes.push('LIQUIDITY_TARGET_REACHED_WITH_FLOW_REVERSAL');
      return {
        shouldReduceOrExit: true,
        action: activePosition.size > 1 ? 'REDUCE' : 'EXIT',
        reasonCodes,
      };
    }

    // 2. Check thesis invalidation reclaim (don't hold blindly just because higher-TF trend still aligns)
    const inv = Number(activePosition.thesisInvalidation ?? activePosition.stopPrice);
    if (Number.isFinite(inv) && (isLong ? currentPrice <= inv : currentPrice >= inv)) {
      reasonCodes.push('THESIS_INVALIDATION_BREACHED');
      return {
        shouldReduceOrExit: true,
        action: 'EXIT',
        reasonCodes,
      };
    }

    // 3. Regime flipped to two-sided sweep while trade is flat/fading
    if (regimeInfo?.regime === 'VOLATILE_TWO_SIDED' && opposingFlowReversal) {
      reasonCodes.push('REGIME_SHIFTED_TWO_SIDED_REDUCE_RISK');
      return {
        shouldReduceOrExit: true,
        action: 'REDUCE',
        reasonCodes,
      };
    }

    return { shouldReduceOrExit: false, action: 'WAIT', reasonCodes: ['HOLD_THESIS_VALID'] };
  }

  _pack(payload) {
    return {
      state: this.state,
      prevState: this.prevState,
      halted: Boolean(payload.halted),
      action: payload.action,
      side: payload.side || null,
      reasonCodes: Array.from(new Set(payload.reasonCodes || [])),
      expectedWaitZone: payload.expectedWaitZone || null,
      entryLocation: payload.entryLocation || null,
      stopPlan: payload.stopPlan || null,
      entryContract: payload.entryContract || null,
      positionAction: payload.positionAction || null,
    };
  }
}

module.exports = {
  DecisionStateMachine,
  V14_STATES,
  DEFAULT_THRESHOLDS,
};
