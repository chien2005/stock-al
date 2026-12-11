/**
 * ╔═══════════════════════════════════════════════════════════════════╗
 * ║  🌐 VN30F V11.2 — Multi-Axis Market Environment Engine (15.3)     ║
 * ╠═══════════════════════════════════════════════════════════════════╣
 * ║  8 independent causal axes with UNKNOWN preservation (no fake 0): ║
 * ║  1. liquidityLevel         2. liquidityTrajectory (incremental!)  ║
 * ║  3. direction (parent/active/micro separate horizons)             ║
 * ║  4. trendQuality           5. volatility (fast SHOCK override)    ║
 * ║  6. liquidityBehavior      7. marketParticipation                 ║
 * ║  8. sessionPhase                                                  ║
 * ╚═══════════════════════════════════════════════════════════════════╝
 */

const { SessionClock, SESSION_PHASES } = require('../core/sessionClock');

const LIQUIDITY_LEVELS = Object.freeze({ LOW: 'LOW', NORMAL: 'NORMAL', HIGH: 'HIGH', UNKNOWN: 'UNKNOWN' });
const LIQUIDITY_TRAJECTORIES = Object.freeze({
  RISING_STEADY: 'RISING_STEADY',
  FALLING: 'FALLING',
  FLAT: 'FLAT',
  BURSTY: 'BURSTY',
  UNKNOWN: 'UNKNOWN',
});
const DIRECTIONS = Object.freeze({ UP: 'UP', DOWN: 'DOWN', NEUTRAL: 'NEUTRAL', TRANSITION: 'TRANSITION', UNKNOWN: 'UNKNOWN' });
const TREND_QUALITIES = Object.freeze({
  PERSISTENT: 'PERSISTENT',
  WEAK: 'WEAK',
  EXHAUSTING: 'EXHAUSTING',
  CHOPPY: 'CHOPPY',
  UNKNOWN: 'UNKNOWN',
});
const VOLATILITY_STATES = Object.freeze({
  COMPRESSED: 'COMPRESSED',
  NORMAL: 'NORMAL',
  EXPANDING: 'EXPANDING',
  SHOCK: 'SHOCK',
  UNKNOWN: 'UNKNOWN',
});
const PARTICIPATION_STATES = Object.freeze({
  BROAD: 'BROAD',
  NARROW: 'NARROW',
  PILLAR_LED: 'PILLAR_LED',
  DIVERGENT: 'DIVERGENT',
  UNKNOWN: 'UNKNOWN',
});

function computeEfficiency(closes) {
  if (!Array.isArray(closes) || closes.length < 3) return null;
  let pathLen = 0;
  for (let i = 1; i < closes.length; i++) {
    pathLen += Math.abs(closes[i] - closes[i - 1]);
  }
  if (pathLen <= 0) return 0;
  return Number((Math.abs(closes[closes.length - 1] - closes[0]) / pathLen).toFixed(3));
}

function classifyDirectionFromCloses(closes, minNetMove = 1.5, minEfficiency = 0.35) {
  if (!Array.isArray(closes) || closes.length < 3) return DIRECTIONS.UNKNOWN;
  const net = closes[closes.length - 1] - closes[0];
  const eff = computeEfficiency(closes);
  if (Math.abs(net) < minNetMove) {
    return eff !== null && eff < 0.25 ? DIRECTIONS.NEUTRAL : DIRECTIONS.TRANSITION;
  }
  if (eff !== null && eff < minEfficiency) return DIRECTIONS.TRANSITION;
  return net > 0 ? DIRECTIONS.UP : DIRECTIONS.DOWN;
}

class MarketEnvironmentEngine {
  constructor(options = {}) {
    this.clock = options.clock || new SessionClock();
    this.hysteresisMinEvents = options.hysteresisMinEvents || 2;
    this.cooldownMs = options.cooldownMs || 60000;
    this.lastCompositeState = null;
    this.lastTransitionTs = 0;
    this._pendingCandidate = null;
    this._pendingCount = 0;
  }

  /**
   * Computes 8-axis causal MarketEnvironmentSnapshot as-of `observedAt`.
   * Never uses future bars, end-of-day volume, or cumulative volume as trajectory proof (L01–L08).
   */
  evaluate({
    observedAt = null,
    contractId = null,
    bars1m = [],
    bars5m = [],
    bars15m = [],
    incrementalRelativeVolumes = null, // array of recent slot-normalized relative volumes (e.g. [0.7, 0.85, 1.05, 1.25])
    currentBarRange = null,
    baselineBarRange = null,
    spreadTicks = null,
    breadth = null,        // { advancing, declining, stale, asOf }
    pillarAnalysis = null, // { bullishCount, bearishCount, concentrationFlag, stale }
    basisInfo = null,      // { valid, status, basis }
    behaviorHint = null,   // e.g. 'TWO_SIDED_SWEEP' | 'ACCEPTED_BREAK' | 'ABSORPTION_CANDIDATE' | ...
    dataQuality = null,    // { state, isTradable }
  } = {}) {
    const ts = Number.isFinite(observedAt) ? observedAt : this.clock.now();
    const sessionPhase = this.clock.getPhase ? this.clock.getPhase(ts) : SESSION_PHASES.MORNING;
    const evidenceRefs = [];

    // 1. Liquidity Level & 2. Liquidity Trajectory (STRICTLY incremental relative volume, NOT cumVolume! — L03)
    let liquidityLevel = LIQUIDITY_LEVELS.UNKNOWN;
    let liquidityTrajectory = LIQUIDITY_TRAJECTORIES.UNKNOWN;
    let latestRvol = null;
    let rvolSlope = null;

    if (Array.isArray(incrementalRelativeVolumes) && incrementalRelativeVolumes.length > 0) {
      const validRvols = incrementalRelativeVolumes.filter(v => Number.isFinite(v) && v >= 0);
      if (validRvols.length > 0) {
        latestRvol = validRvols[validRvols.length - 1];
        if (latestRvol < 0.7) liquidityLevel = LIQUIDITY_LEVELS.LOW;
        else if (latestRvol > 1.35) liquidityLevel = LIQUIDITY_LEVELS.HIGH;
        else liquidityLevel = LIQUIDITY_LEVELS.NORMAL;
        evidenceRefs.push(`RVOL_${latestRvol.toFixed(2)}`);

        if (validRvols.length >= 3) {
          const recent = validRvols.slice(-4);
          const diffs = [];
          for (let i = 1; i < recent.length; i++) diffs.push(recent[i] - recent[i - 1]);
          rvolSlope = Number((diffs.reduce((a, b) => a + b, 0) / diffs.length).toFixed(3));
          const maxJump = Math.max(...diffs.map(Math.abs));
          const allRising = diffs.every(d => d >= 0.03);
          const allFalling = diffs.every(d => d <= -0.03);

          if (maxJump >= 0.9 && !allRising) {
            liquidityTrajectory = LIQUIDITY_TRAJECTORIES.BURSTY;
          } else if (allRising || rvolSlope >= 0.08) {
            liquidityTrajectory = LIQUIDITY_TRAJECTORIES.RISING_STEADY;
          } else if (allFalling || rvolSlope <= -0.08) {
            liquidityTrajectory = LIQUIDITY_TRAJECTORIES.FALLING;
          } else {
            liquidityTrajectory = LIQUIDITY_TRAJECTORIES.FLAT;
          }
          evidenceRefs.push(`RVOL_TRAJ_${liquidityTrajectory}`);
        }
      }
    }

    // 3. Multi-horizon Direction (parent 15M/5M, active 5M, micro 1M kept strictly separate! — L06)
    const closes15m = Array.isArray(bars15m) ? bars15m.slice(-8).map(b => b.close).filter(Number.isFinite) : [];
    const closes5m = Array.isArray(bars5m) ? bars5m.slice(-10).map(b => b.close).filter(Number.isFinite) : [];
    const closes1m = Array.isArray(bars1m) ? bars1m.slice(-10).map(b => b.close).filter(Number.isFinite) : [];

    const parentDir = closes15m.length >= 3
      ? classifyDirectionFromCloses(closes15m, 3.0, 0.35)
      : (closes5m.length >= 5 ? classifyDirectionFromCloses(closes5m, 3.0, 0.35) : DIRECTIONS.UNKNOWN);
    const activeDir = closes5m.length >= 3
      ? classifyDirectionFromCloses(closes5m.slice(-6), 2.0, 0.35)
      : DIRECTIONS.UNKNOWN;
    const microDir = closes1m.length >= 3
      ? classifyDirectionFromCloses(closes1m.slice(-6), 1.0, 0.35)
      : DIRECTIONS.UNKNOWN;

    const direction = {
      parent: parentDir,
      active: activeDir,
      micro: microDir,
      aligned: parentDir !== DIRECTIONS.UNKNOWN && activeDir === parentDir,
      counterMicroPullback: (
        (parentDir === DIRECTIONS.DOWN && microDir === DIRECTIONS.UP) ||
        (parentDir === DIRECTIONS.UP && microDir === DIRECTIONS.DOWN)
      ),
    };

    // 4. Volatility (Fast SHOCK override bypasses hysteresis & cooldown immediately! — L08)
    let volatility = VOLATILITY_STATES.UNKNOWN;
    let rangeRatio = null;
    const last1m = Array.isArray(bars1m) && bars1m.length > 0 ? bars1m[bars1m.length - 1] : null;
    const effRange = Number.isFinite(currentBarRange)
      ? currentBarRange
      : (last1m && Number.isFinite(last1m.high) && Number.isFinite(last1m.low) ? Math.abs(last1m.high - last1m.low) : null);

    let effBaseline = Number.isFinite(baselineBarRange) && baselineBarRange > 0 ? baselineBarRange : null;
    if (effBaseline === null && Array.isArray(bars1m) && bars1m.length >= 6) {
      const histRanges = bars1m.slice(-16, -1).map(b => Math.abs((b.high ?? b.close) - (b.low ?? b.close))).filter(Number.isFinite);
      if (histRanges.length >= 5) {
        effBaseline = histRanges.reduce((a, b) => a + b, 0) / histRanges.length;
      }
    }

    if (effRange !== null && effBaseline !== null && effBaseline > 0) {
      rangeRatio = Number((effRange / effBaseline).toFixed(2));
      if (rangeRatio >= 3.0 || (Number.isFinite(spreadTicks) && spreadTicks >= 10)) {
        volatility = VOLATILITY_STATES.SHOCK;
        evidenceRefs.push(`SHOCK_RANGE_RATIO_${rangeRatio}`);
      } else if (rangeRatio >= 1.6) {
        volatility = VOLATILITY_STATES.EXPANDING;
      } else if (rangeRatio <= 0.6) {
        volatility = VOLATILITY_STATES.COMPRESSED;
      } else {
        volatility = VOLATILITY_STATES.NORMAL;
      }
    } else if (Number.isFinite(spreadTicks) && spreadTicks >= 10) {
      volatility = VOLATILITY_STATES.SHOCK;
      evidenceRefs.push(`SHOCK_SPREAD_${spreadTicks}`);
    }

    // 5. Trend Quality
    let trendQuality = TREND_QUALITIES.UNKNOWN;
    const eff5m = computeEfficiency(closes5m.slice(-8));
    const eff1m = computeEfficiency(closes1m.slice(-8));
    const refEff = eff5m !== null ? eff5m : eff1m;

    if (refEff !== null) {
      if (behaviorHint === 'TWO_SIDED_SWEEP' || refEff < 0.25) {
        trendQuality = TREND_QUALITIES.CHOPPY;
      } else if (behaviorHint === 'ABSORPTION_CANDIDATE' || (liquidityTrajectory === LIQUIDITY_TRAJECTORIES.BURSTY && refEff < 0.4)) {
        trendQuality = TREND_QUALITIES.EXHAUSTING;
      } else if (refEff >= 0.55 && (activeDir === DIRECTIONS.UP || activeDir === DIRECTIONS.DOWN)) {
        trendQuality = TREND_QUALITIES.PERSISTENT;
      } else {
        trendQuality = TREND_QUALITIES.WEAK;
      }
      evidenceRefs.push(`EFF_${refEff}`);
    }

    // 6. Market Participation (strict UNKNOWN when breadth/spot stale or missing — L07)
    let marketParticipation = PARTICIPATION_STATES.UNKNOWN;
    const breadthValid = Boolean(breadth && !breadth.stale && Number.isFinite(breadth.advancing) && Number.isFinite(breadth.declining));
    const basisValid = Boolean(!basisInfo || basisInfo.valid !== false);
    const pillarsValid = Boolean(pillarAnalysis && !pillarAnalysis.stale);

    if (breadthValid) {
      const total = breadth.advancing + breadth.declining;
      const ratio = total > 0 ? Math.max(breadth.advancing, breadth.declining) / total : 0.5;
      if (pillarsValid && pillarAnalysis.concentrationFlag) {
        marketParticipation = PARTICIPATION_STATES.PILLAR_LED;
      } else if (ratio >= 0.68 && basisValid) {
        marketParticipation = PARTICIPATION_STATES.BROAD;
      } else if (basisInfo && basisInfo.valid && Math.abs(basisInfo.basis) > 8) {
        marketParticipation = PARTICIPATION_STATES.DIVERGENT;
      } else {
        marketParticipation = PARTICIPATION_STATES.NARROW;
      }
    } else if (pillarsValid && pillarAnalysis.concentrationFlag) {
      marketParticipation = PARTICIPATION_STATES.PILLAR_LED;
    }

    // 7. Liquidity Behavior
    const liquidityBehavior = behaviorHint || 'NONE';

    // Composite label with hysteresis & instant SHOCK override (L08)
    let rawComposite = 'UNKNOWN';
    if (volatility === VOLATILITY_STATES.SHOCK) {
      rawComposite = 'SHOCK';
    } else if (dataQuality && dataQuality.isTradable === false) {
      rawComposite = 'UNKNOWN';
    } else if (liquidityBehavior === 'TWO_SIDED_SWEEP' || trendQuality === TREND_QUALITIES.CHOPPY) {
      rawComposite = liquidityLevel === LIQUIDITY_LEVELS.LOW ? 'LOW_LIQ_CHOP' : 'RANGE';
    } else if (trendQuality === TREND_QUALITIES.PERSISTENT && (activeDir === DIRECTIONS.UP || activeDir === DIRECTIONS.DOWN)) {
      if (liquidityLevel === LIQUIDITY_LEVELS.LOW) {
        rawComposite = activeDir === DIRECTIONS.UP ? 'THIN_LIQ_TREND_UP' : 'THIN_LIQ_TREND_DOWN';
      } else {
        rawComposite = activeDir === DIRECTIONS.UP ? 'TREND_UP' : 'TREND_DOWN';
      }
    } else if (trendQuality === TREND_QUALITIES.EXHAUSTING || activeDir === DIRECTIONS.TRANSITION) {
      rawComposite = 'TRANSITION';
    } else if (activeDir === DIRECTIONS.NEUTRAL) {
      rawComposite = 'RANGE';
    }

    let compositeRegime = this.lastCompositeState || rawComposite;
    let shockOverrideApplied = false;

    if (rawComposite === 'SHOCK') {
      // L08: Fast SHOCK safety override immediately bypasses hysteresis and cooldown!
      compositeRegime = 'SHOCK';
      this.lastCompositeState = 'SHOCK';
      this.lastTransitionTs = ts;
      this._pendingCandidate = null;
      this._pendingCount = 0;
      shockOverrideApplied = true;
    } else if (!this.lastCompositeState) {
      compositeRegime = rawComposite;
      this.lastCompositeState = rawComposite;
      this.lastTransitionTs = ts;
    } else if (rawComposite !== this.lastCompositeState) {
      if (this._pendingCandidate === rawComposite) {
        this._pendingCount += 1;
      } else {
        this._pendingCandidate = rawComposite;
        this._pendingCount = 1;
      }
      const cooldownPassed = (ts - this.lastTransitionTs) >= this.cooldownMs;
      if (this._pendingCount >= this.hysteresisMinEvents && cooldownPassed) {
        compositeRegime = rawComposite;
        this.lastCompositeState = rawComposite;
        this.lastTransitionTs = ts;
        this._pendingCandidate = null;
        this._pendingCount = 0;
      }
    } else {
      this._pendingCandidate = null;
      this._pendingCount = 0;
    }

    return {
      schemaVersion: 'v11.2',
      contractId,
      observedAt: ts,
      validityTtlMs: 60000,
      compositeRegime,
      rawComposite,
      shockOverrideApplied,
      liquidityLevel,
      liquidityTrajectory,
      latestRvol,
      rvolSlope,
      direction,
      trendQuality,
      volatility,
      rangeRatio,
      liquidityBehavior,
      marketParticipation,
      sessionPhase,
      calibrationRef: null, // Uncalibrated heuristic until M6 OOS calibration
      evidenceRefs,
    };
  }
}

module.exports = {
  MarketEnvironmentEngine,
  LIQUIDITY_LEVELS,
  LIQUIDITY_TRAJECTORIES,
  DIRECTIONS,
  TREND_QUALITIES,
  VOLATILITY_STATES,
  PARTICIPATION_STATES,
  computeEfficiency,
};
