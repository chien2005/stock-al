/**
 * PROJECT 99 — V14.1 / V15 (FR-02): Stateful Sweep-First Decision State Machine & Entry Contract Builder
 * Valid States:
 *   FLAT | WATCH_LONG | WATCH_SHORT | SWEEP_DETECTED | RECLAIM_CONFIRMED |
 *   READY_LONG | READY_SHORT | IN_POSITION | REDUCE_OR_EXIT | COOLDOWN | DATA_HALT
 *
 * Key Upgrades (V15 FR-02 / ARCH-02):
 * - Cross-bar stateful `watchedSetup` memory with TTL (default 20 minutes) & hard invalidation:
 *     FLAT -> WATCH_LONG/WATCH_SHORT -> SWEEP_DETECTED -> READY_LONG/READY_SHORT -> IN_POSITION -> COOLDOWN -> DATA_HALT.
 * - In Sideway / Range regimes, refuses blind first-touch entries; requires observing a liquidity sweep
 *   (1.5-10pt beyond edge) + exhaustion/absorption + bar-close reclaim back inside the edge.
 * - Resets to FLAT on TTL expiration (`WATCH_EXPIRED`) or directional acceptance break (`WATCH_INVALIDATED_ACCEPTANCE`).
 * - Preserves all V14 safety invariants (V14-001..V14-020, frozen thresholds, zero single-trade mutation).
 */

const entradeConfig = require('../../entrade/entradeConfig');
const { BEHAVIOR_STATES } = require('./behaviorTrapRadar');
const { computeAdaptiveStopAndSize } = require('./adaptiveStopEngine');

const V14_STATES = Object.freeze({
  FLAT: 'FLAT',
  WATCH_LONG: 'WATCH_LONG',
  WATCH_SHORT: 'WATCH_SHORT',
  SWEEP_DETECTED: 'SWEEP_DETECTED',
  RECLAIM_CONFIRMED: 'RECLAIM_CONFIRMED',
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
  watchTtlMs: 20 * 60 * 1000,         // 20 minutes cross-bar memory TTL (FR-02: 15-30m)
  sweepMinDepthPts: 1.2,              // minimum liquidity sweep depth beyond edge
  sweepMaxDepthPts: 10.5,             // deeper than 10.5pt is structural breakdown, not sweep
  acceptanceInvalidationBars: 3,      // 3 consecutive closes deep outside watched zone -> invalidate
});

const RANGE_LIKE_REGIMES = new Set([
  'RANGE_LOW_LIQUIDITY',
  'RANGE_NORMAL',
  'VOLATILE_TWO_SIDED',
  'WIDE_RANGE_TWO_SIDED',
]);

class DecisionStateMachine {
  constructor(options = {}) {
    // Frozen immutable thresholds for runtime stability (never mutated after a single trade — V14-018)
    this.thresholds = Object.freeze({ ...DEFAULT_THRESHOLDS, ...(options.thresholds || {}) });
    this.sweepFirstEnabled = options.sweepFirstEnabled !== false;
    this.scaleInEnabled = options.scaleInEnabled ?? null;
    this.maxAllowedStopPoints = options.maxAllowedStopPoints ?? null;
    this.state = V14_STATES.FLAT;
    this.prevState = V14_STATES.FLAT;
    this.cooldownRemainingBars = 0;
    this.lastTradeOutcome = null;
    this.watchedSetup = null;
  }

  getWatchedSetup() {
    return this.watchedSetup ? { ...this.watchedSetup } : null;
  }

  clearWatchedSetup() {
    this.watchedSetup = null;
  }

  /**
   * Records a completed trade outcome for cooldown ONLY — strictly NEVER mutates thresholds/parameters (V14-018).
   */
  onTradeCompleted(outcome = {}) {
    this.lastTradeOutcome = { ...outcome };
    this.clearWatchedSetup();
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

  _startWatchSetup({ side, zonePrice, ts, regimeInfo }) {
    const z = Number(zonePrice);
    if (!Number.isFinite(z)) return null;
    const isLong = side === 'LONG';
    const isWide = regimeInfo?.regime === 'WIDE_RANGE_TWO_SIDED';
    const ttlMs = isWide ? Math.max(this.thresholds.watchTtlMs, 35 * 60 * 1000) : this.thresholds.watchTtlMs;
    this.watchedSetup = {
      side,
      zonePrice: Number(z.toFixed(1)),
      zoneLow: Number((isLong ? z - 1.0 : z - 0.5).toFixed(1)),
      zoneHigh: Number((isLong ? z + 0.5 : z + 1.0).toFixed(1)),
      regimeAtCreation: regimeInfo?.regime || null,
      createdAtTs: ts,
      expiresAtTs: ts + ttlMs,
      stage: 'WATCHING',
      sweepDetectedAt: null,
      sweepExtremePrice: null,
      sweepDepthPts: 0,
      barsOutsideCount: 0,
      impulseBreakCandidate: null,
    };
    return this.watchedSetup;
  }

  /**
   * Advances cross-bar `watchedSetup` memory:
   * - Checks TTL expiration -> WATCH_EXPIRED (reset to FLAT)
   * - Checks directional acceptance / 3-bar structural breakdown -> WATCH_INVALIDATED_ACCEPTANCE (reset to FLAT)
   * - Supports V-Shape 10pt stop-hunt recovery: a single Marubozu beyond the edge only invalidates
   *   if the NEXT bar confirms continuation; if price snaps back with supply/demand/RSI/MACD evidence,
   *   it confirms SWEEP_RECLAIM cleanly!
   */
  _evaluateWatchedSetup({ ts, currentPrice, bars, behaviorRadar, regimeInfo, supplyDemandMomentum = null }) {
    if (!this.watchedSetup) return { status: 'NONE' };
    const ws = this.watchedSetup;
    const isLong = ws.side === 'LONG';
    const states = behaviorRadar?.states || [];
    const latestBar = Array.isArray(bars) && bars.length > 0 ? bars[bars.length - 1] : null;
    const barHigh = latestBar ? Number(latestBar.high ?? latestBar.close) : currentPrice;
    const barLow = latestBar ? Number(latestBar.low ?? latestBar.close) : currentPrice;
    const barClose = latestBar ? Number(latestBar.close) : currentPrice;
    const effectiveSweepMaxDepth = (regimeInfo?.regime === 'VOLATILE_TWO_SIDED' || regimeInfo?.regime === 'WIDE_RANGE_TWO_SIDED')
      ? Math.max(this.thresholds.sweepMaxDepthPts, 12.0)
      : this.thresholds.sweepMaxDepthPts;

    // 1. TTL Expiration check (TC-08)
    if (Number.isFinite(ts) && ts > ws.expiresAtTs) {
      this.clearWatchedSetup();
      return { status: 'EXPIRED', reasonCode: 'WATCH_EXPIRED' };
    }

    // 2. Opposing Directional Acceptance invalidation (TC-08)
    const opposingAcceptance = isLong
      ? states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_DOWN)
      : states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_UP);

    // Check 3 consecutive closed bars deeply outside watched zone
    const tailN = Array.isArray(bars) ? bars.slice(-this.thresholds.acceptanceInvalidationBars) : [];
    const deepBreakMargin = Math.max(2.5, (regimeInfo?.atr || 2.0) * 1.2);
    const threeBarsDeepOutside = tailN.length >= this.thresholds.acceptanceInvalidationBars && tailN.every(b => (
      isLong ? Number(b.close) < ws.zonePrice - deepBreakMargin : Number(b.close) > ws.zonePrice + deepBreakMargin
    ));

    if (opposingAcceptance || threeBarsDeepOutside) {
      this.clearWatchedSetup();
      return { status: 'INVALIDATED', reasonCode: 'WATCH_INVALIDATED_ACCEPTANCE' };
    }

    // 2b. Data-driven 2-step impulse breakdown check (allows V-shape stop-hunt recovery when follow-through fails!)
    if (ws.impulseBreakCandidate) {
      const followThrough = isLong
        ? (barClose < ws.impulseBreakCandidate.barClose - 0.3)
        : (barClose > ws.impulseBreakCandidate.barClose + 0.3);
      if (followThrough) {
        this.clearWatchedSetup();
        return { status: 'INVALIDATED', reasonCode: 'WATCH_INVALIDATED_IMPULSE_BREAK' };
      }
      // No follow-through: clear pending break flag if price starts snapping back
      if ((isLong && barClose >= ws.zonePrice - 1.5) || (!isLong && barClose <= ws.zonePrice + 1.5)) {
        ws.impulseBreakCandidate = null;
      }
    }

    if (latestBar) {
      const openPx = Number(latestBar.open ?? barClose);
      const barRange = Math.max(0.1, barHigh - barLow);
      const body = Math.abs(barClose - openPx);
      const isBearMarubozu = (openPx - barClose) >= 3.8 && (body / barRange) >= 0.65 && barClose < ws.zonePrice - 2.0;
      const isBullMarubozu = (barClose - openPx) >= 3.8 && (body / barRange) >= 0.65 && barClose > ws.zonePrice + 2.0;
      if ((isLong && isBearMarubozu) || (!isLong && isBullMarubozu)) {
        // Record impulse break candidate; wait 1 bar to separate genuine breakdown from V-shape 10pt stop-hunt!
        ws.impulseBreakCandidate = { barClose, ts };
      }
    }

    // Track bars closing outside the edge
    const closedOutside = isLong ? barClose < ws.zonePrice - 0.5 : barClose > ws.zonePrice + 0.5;
    if (closedOutside) {
      ws.barsOutsideCount += 1;
      if (ws.barsOutsideCount >= this.thresholds.acceptanceInvalidationBars && (
        isLong ? barClose < ws.zonePrice - 2.0 : barClose > ws.zonePrice + 2.0
      )) {
        this.clearWatchedSetup();
        return { status: 'INVALIDATED', reasonCode: 'WATCH_INVALIDATED_ACCEPTANCE' };
      }
    } else {
      ws.barsOutsideCount = 0;
    }

    // 3. Sweep detection (beyond watched zone by >= sweepMinDepthPts)
    const sweepDepthThisBar = isLong
      ? Math.max(0, ws.zonePrice - barLow)
      : Math.max(0, barHigh - ws.zonePrice);

    if (sweepDepthThisBar >= this.thresholds.sweepMinDepthPts) {
      if (sweepDepthThisBar > effectiveSweepMaxDepth) {
        // Way too deep -> structural breakdown, not a controlled liquidity sweep
        this.clearWatchedSetup();
        return { status: 'INVALIDATED', reasonCode: 'WATCH_INVALIDATED_DEEP_BREAKDOWN' };
      }
      ws.sweepDetectedAt = ws.sweepDetectedAt ?? ts;
      ws.sweepExtremePrice = isLong
        ? (ws.sweepExtremePrice !== null ? Math.min(ws.sweepExtremePrice, barLow) : barLow)
        : (ws.sweepExtremePrice !== null ? Math.max(ws.sweepExtremePrice, barHigh) : barHigh);
      ws.sweepDepthPts = Number(Math.abs(ws.zonePrice - ws.sweepExtremePrice).toFixed(1));
      if (ws.stage === 'WATCHING') {
        ws.stage = 'SWEEP_DETECTED';
      }
    }

    // 4. Reclaim check (only AFTER sweep has been seen!)
    if (ws.stage === 'SWEEP_DETECTED') {
      const reclaimed = isLong
        ? barClose >= ws.zonePrice
        : barClose <= ws.zonePrice;
      const domScore = Number(supplyDemandMomentum?.dominanceScore || 0);
      const domFlipped = isLong ? domScore >= 0.15 : domScore <= -0.15;
      const divAligned = (isLong && supplyDemandMomentum?.divergence?.type === 'BULLISH') ||
        (!isLong && supplyDemandMomentum?.divergence?.type === 'BEARISH');
      const hasExhaustionOrReclaimSignal = isLong
        ? (
          states.includes(BEHAVIOR_STATES.SELLER_EXHAUSTION) ||
          states.includes(BEHAVIOR_STATES.POSSIBLE_SELL_ABSORPTION) ||
          states.includes(BEHAVIOR_STATES.FAILED_BREAKDOWN) ||
          domFlipped ||
          divAligned ||
          barClose > (latestBar?.open ?? barClose)
        )
        : (
          states.includes(BEHAVIOR_STATES.BUYER_EXHAUSTION) ||
          states.includes(BEHAVIOR_STATES.POSSIBLE_BUY_ABSORPTION) ||
          states.includes(BEHAVIOR_STATES.FAILED_BREAKOUT) ||
          domFlipped ||
          divAligned ||
          barClose < (latestBar?.open ?? barClose)
        );

      if (reclaimed && hasExhaustionOrReclaimSignal) {
        ws.stage = 'RECLAIM_CONFIRMED';
        return {
          status: 'RECLAIM_CONFIRMED',
          setup: { ...ws },
        };
      }

      // Still inside sweep without reclaim -> HOLD in SWEEP_DETECTED (do NOT catch falling knife!)
      return {
        status: 'SWEEP_DETECTED',
        setup: { ...ws },
      };
    }

    return { status: 'WATCHING', setup: { ...ws } };
  }

  /**
   * Runs ONE deterministic decision cycle combining Modules A, B, C + Stateful Sweep-First + Independent Safety Checks.
   */
  step({
    ts = Date.now(),
    contract = null,
    currentPrice = null,
    bars = [],
    liquidityMap = null,
    behaviorRadar = null,
    regimeInfo = null,
    supplyDemandMomentum = null,
    entryEngine = null,
    orderbook = null,
    dataQuality = {},
    higherTfBias = null,
    riskContext = {},
    brokerState = {},
    activePosition = null,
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

    // ── 2. ACTIVE POSITION THESIS MANAGEMENT (V14-015 / TC-04) ──
    if (activePosition) {
      this.clearWatchedSetup();
      this._setState(V14_STATES.IN_POSITION);
      const posCheck = this._evaluateOpenPosition({
        activePosition,
        currentPrice,
        liquidityMap,
        behaviorRadar,
        regimeInfo,
        supplyDemandMomentum,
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
      this.clearWatchedSetup();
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

    // ── 2B. ADVANCE CROSS-BAR STATEFUL WATCHED SETUP (FR-02 / TC-07 / TC-08) ──
    let confirmedSweepSetup = null;
    if (this.sweepFirstEnabled && this.watchedSetup) {
      const watchEval = this._evaluateWatchedSetup({ ts, currentPrice, bars, behaviorRadar, regimeInfo, supplyDemandMomentum });
      if (watchEval.status === 'EXPIRED' || watchEval.status === 'INVALIDATED') {
        this._setState(V14_STATES.FLAT);
        reasonCodes.push(watchEval.reasonCode);
        return this._pack({ action: 'NO_TRADE', side: null, reasonCodes });
      }
      if (watchEval.status === 'SWEEP_DETECTED') {
        this._setState(V14_STATES.SWEEP_DETECTED);
        reasonCodes.push('SWEEP_DETECTED_WAIT_RECLAIM');
        return this._pack({
          action: 'WAIT',
          side: watchEval.setup.side,
          reasonCodes,
          expectedWaitZone: [watchEval.setup.zoneLow, watchEval.setup.zoneHigh],
        });
      }
      if (watchEval.status === 'RECLAIM_CONFIRMED') {
        confirmedSweepSetup = watchEval.setup;
        reasonCodes.push('STATEFUL_SWEEP_RECLAIM_CONFIRMED');
      }
    }

    // ── 3. EVALUATE BOTH SIDES VIA ENTRY LOCATION ENGINE ──
    const evalLong = entryEngine.evaluateEntryLocation({
      side: 'LONG',
      bars,
      currentPrice,
      regimeInfo,
      liquidityMap,
      behaviorRadar,
      supplyDemandMomentum,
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
      supplyDemandMomentum,
      orderbook,
      dataQuality,
      higherTfBias,
    });

    // If stateful sweep-reclaim just confirmed, prioritize that side!
    let primary;
    if (confirmedSweepSetup) {
      primary = confirmedSweepSetup.side === 'LONG' ? evalLong : evalShort;
    } else {
      primary = evalLong.score >= evalShort.score ? evalLong : evalShort;
    }
    const primarySide = primary.side;
    const isLong = primarySide === 'LONG';
    reasonCodes.push(...primary.reason_codes);

    // Special Case A discipline (V14-001): Bearish higher-TF trend + seller exhaustion / short trap warning -> WATCH_SHORT
    const states = behaviorRadar?.states || [];
    const hasFailedBreakdown = states.includes(BEHAVIOR_STATES.FAILED_BREAKDOWN);
    const hasFailedBreakout = states.includes(BEHAVIOR_STATES.FAILED_BREAKOUT);
    const bearishContext = higherTfBias === 'DOWN' || regimeInfo?.regime === 'TREND_DOWN';
    const bullishContext = higherTfBias === 'UP' || regimeInfo?.regime === 'TREND_UP';

    if (
      !confirmedSweepSetup &&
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
      !confirmedSweepSetup &&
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
    if (!confirmedSweepSetup && primary.is_late_entry) {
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

    if (regimeInfo?.range_too_narrow || (!confirmedSweepSetup && primary.is_mid_range)) {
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

    // ── 3B. STATEFUL SWEEP-FIRST GATE IN RANGE/SIDEWAY REGIMES (FR-02 / TC-07) ──
    // On first touch of support/resistance without a completed sweep-reclaim, enter WATCH_* memory instead of blind entry!
    const isRangeLike = RANGE_LIKE_REGIMES.has(regimeInfo?.regime);
    const hasInlineSweepReclaim = isLong ? hasFailedBreakdown : hasFailedBreakout;
    const hasAlignedAcceptance = isLong
      ? states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_UP)
      : states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_DOWN);

    if (
      this.sweepFirstEnabled &&
      isRangeLike &&
      !confirmedSweepSetup &&
      !hasInlineSweepReclaim &&
      !hasAlignedAcceptance
    ) {
      const edgePrice = isLong
        ? (Number.isFinite(regimeInfo?.range_low) ? regimeInfo.range_low : currentPrice)
        : (Number.isFinite(regimeInfo?.range_high) ? regimeInfo.range_high : currentPrice);
      const nearEdge = Math.abs(currentPrice - edgePrice) <= Math.max(1.5, (regimeInfo?.atr || 2.0) * 0.8);
      if (nearEdge && (primary.score >= this.thresholds.watchScoreMin || primary.entry_type === 'RETEST')) {
        if (!this.watchedSetup || this.watchedSetup.side !== primarySide) {
          this._startWatchSetup({ side: primarySide, zonePrice: edgePrice, ts, regimeInfo });
        }
        this._setState(isLong ? V14_STATES.WATCH_LONG : V14_STATES.WATCH_SHORT);
        reasonCodes.push('SWEEP_FIRST_WAIT_FOR_LIQUIDITY_SWEEP');
        return this._pack({
          action: 'WAIT',
          side: primarySide,
          entryLocation: primary,
          reasonCodes,
          expectedWaitZone: [this.watchedSetup.zoneLow, this.watchedSetup.zoneHigh],
        });
      }
    }

    // Score below READY threshold -> WATCH or FLAT (in normal/volatile ranges, confirmed stateful sweep-reclaim uses 54 floor; low-liq stays strict)
    const effectiveReadyMin = (confirmedSweepSetup && regimeInfo?.regime !== 'RANGE_LOW_LIQUIDITY')
      ? Math.min(this.thresholds.readyScoreMin, 54)
      : this.thresholds.readyScoreMin;

    if (primary.score < effectiveReadyMin) {
      if (primary.score >= this.thresholds.watchScoreMin || higherTfBias === (isLong ? 'UP' : 'DOWN')) {
        this._setState(isLong ? V14_STATES.WATCH_LONG : V14_STATES.WATCH_SHORT);
        reasonCodes.push(`ENTRY_SCORE_${primary.score}_BELOW_READY_${effectiveReadyMin}`);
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

    // ── 4. ADAPTIVE STOP & ENTRY CONTRACT VERIFICATION (V14-012 / FR-03 / TC-09) ──
    const structuralInvalidation = confirmedSweepSetup?.sweepExtremePrice ?? primary.invalidation_zone;
    const stopPlan = computeAdaptiveStopAndSize({
      entry: currentPrice,
      side: primarySide,
      regimeInfo,
      liquidityMap,
      invalidationPrice: structuralInvalidation,
      equityVnd: riskContext.equityVnd,
      maxRiskPerTradePct: riskContext.maxRiskPerTradePct,
      maxRiskPerTradeVnd: riskContext.maxRiskPerTradeVnd,
      desiredContracts: riskContext.desiredContracts,
      maxContracts: riskContext.maxContracts,
      maxAllowedStopPoints: riskContext.maxAllowedStopPoints ?? this.maxAllowedStopPoints,
      scaleInEnabled: riskContext.scaleInEnabled ?? this.scaleInEnabled,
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
    const effectiveEntryType = confirmedSweepSetup ? 'SWEEP_RECLAIM' : primary.entry_type;
    const entryContract = {
      side: primarySide,
      entry_type: effectiveEntryType,
      entry_zone: [
        Number((currentPrice - 0.3).toFixed(1)),
        Number((currentPrice + 0.3).toFixed(1)),
      ],
      trigger: `${effectiveEntryType}_${primarySide}_AT_${Number(currentPrice).toFixed(1)}`,
      invalidation_price_or_zone: stopPlan.invalidation_price,
      stop_price: stopPlan.stop_price,
      target_zones: stopPlan.target_zones,
      estimated_slippage_points: stopPlan.estimated_slippage_points,
      sl_slippage_points: stopPlan.sl_slippage_points,
      risk_points: stopPlan.risk_points,
      reward_to_risk_after_cost: stopPlan.reward_to_risk_after_cost,
      position_size: stopPlan.position_size,
      scale_in_enabled: stopPlan.scale_in_enabled,
      tranches: stopPlan.tranches,
      sweep_context: confirmedSweepSetup
        ? {
            zonePrice: confirmedSweepSetup.zonePrice,
            sweepExtremePrice: confirmedSweepSetup.sweepExtremePrice,
            sweepDepthPts: confirmedSweepSetup.sweepDepthPts,
          }
        : null,
      evidence: [...(behaviorRadar?.evidence || []).slice(0, 3), ...primary.reason_codes.slice(0, 3)],
      cancel_conditions: [
        `INVALIDATION_BREACHED_${stopPlan.invalidation_price}`,
        'DATA_FEED_STALE_OR_BROKER_UNKNOWN',
        'OPPOSING_ABSORPTION_OR_TRAP_RECLAIM',
      ],
    };

    this.clearWatchedSetup();
    this._setState(isLong ? V14_STATES.READY_LONG : V14_STATES.READY_SHORT);
    reasonCodes.push(`READY_${primarySide}_${effectiveEntryType}`);

    return this._pack({
      action: 'ENTER',
      side: primarySide,
      entryLocation: primary,
      stopPlan,
      entryContract,
      reasonCodes,
    });
  }

  _evaluateOpenPosition({ activePosition, currentPrice, liquidityMap, behaviorRadar, regimeInfo, supplyDemandMomentum = null }) {
    const isLong = String(activePosition.side).toUpperCase() === 'LONG';
    const states = behaviorRadar?.states || [];
    const reasonCodes = [];

    const domScore = Number(supplyDemandMomentum?.dominanceScore || 0);
    const domAligned = isLong ? domScore : -domScore;
    const oppSide = isLong ? 'SHORT' : 'LONG';
    const oppEvidenceScore = Number(supplyDemandMomentum?.counterTrendEvidence?.[oppSide]?.score || 0);
    const oppDivergence = (isLong && supplyDemandMomentum?.divergence?.type === 'BEARISH') ||
      (!isLong && supplyDemandMomentum?.divergence?.type === 'BULLISH');

    // 1. Check Liquidity Target hit + flow reversal (V14-015 / TC-04)
    const targetPx = Number(activePosition.targetPrice);
    const targetHit = Number.isFinite(targetPx) && (
      isLong ? currentPrice >= targetPx - 0.3 : currentPrice <= targetPx + 0.3
    );
    const opposingFlowReversal = isLong
      ? (states.includes(BEHAVIOR_STATES.POSSIBLE_BUY_ABSORPTION) || states.includes(BEHAVIOR_STATES.BUYER_EXHAUSTION) || states.includes(BEHAVIOR_STATES.FAILED_BREAKOUT))
      : (states.includes(BEHAVIOR_STATES.POSSIBLE_SELL_ABSORPTION) || states.includes(BEHAVIOR_STATES.SELLER_EXHAUSTION) || states.includes(BEHAVIOR_STATES.FAILED_BREAKDOWN));

    if (targetHit && (opposingFlowReversal || oppEvidenceScore >= 68)) {
      reasonCodes.push('LIQUIDITY_TARGET_REACHED_WITH_FLOW_REVERSAL');
      return {
        shouldReduceOrExit: true,
        action: activePosition.size > 1 ? 'REDUCE' : 'EXIT',
        reasonCodes,
      };
    }

    // 2. Check thesis invalidation reclaim
    const inv = Number(activePosition.thesisInvalidation ?? activePosition.stopPrice);
    if (Number.isFinite(inv) && (isLong ? currentPrice <= inv : currentPrice >= inv)) {
      reasonCodes.push('THESIS_INVALIDATION_BREACHED');
      return {
        shouldReduceOrExit: true,
        action: 'EXIT',
        reasonCodes,
      };
    }

    // 2b. Strong multi-source counter-evidence (RSI/MACD divergence + flow & orderbook flip) -> proactive reduce
    if (oppEvidenceScore >= 72 && domAligned <= -0.25) {
      reasonCodes.push(`SUPPLY_DEMAND_MOMENTUM_REVERSAL_${oppEvidenceScore}`);
      return {
        shouldReduceOrExit: true,
        action: activePosition.size > 1 ? 'REDUCE' : 'EXIT',
        reasonCodes,
      };
    }

    // 3. Regime flipped to two-sided sweep while trade is flat/fading (skip shakeout if dominant flow & momentum are STILL strongly aligned!)
    if ((regimeInfo?.regime === 'VOLATILE_TWO_SIDED' || regimeInfo?.regime === 'WIDE_RANGE_TWO_SIDED') && opposingFlowReversal) {
      if (domAligned >= 0.32 && !oppDivergence) {
        return { shouldReduceOrExit: false, action: 'WAIT', reasonCodes: ['HOLD_DOMINANT_FLOW_INTACT'] };
      }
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
      watchedSetup: this.getWatchedSetup(),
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
