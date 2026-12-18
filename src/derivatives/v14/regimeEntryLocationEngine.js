/**
 * PROJECT 99 — V14 Phase 2 & 4: Module C — Behavioral Regime & Entry Location Engine
 * Answers ONE question:
 *   "Is the market trending, ranging (low-liquidity/normal), two-sided, or transitioning — and is THIS entry location worth taking?"
 *
 * Key Invariants:
 * - Evaluates regime over a rolling window (never a single low-volume candle).
 * - Computes `impulse_extension` from range/equilibrium & volatility (NEVER fooled by a lagging EMA9!).
 * - Applies configurable SOFT penalties for late impulse chase, mid-range location, opposing liquidity pool, and stale data.
 * - Keeps configurable weights so ablation and sensitivity tests can inspect each component transparently.
 */

const { BEHAVIOR_STATES } = require('./behaviorTrapRadar');

const V14_REGIMES = Object.freeze({
  TREND_UP: 'TREND_UP',
  TREND_DOWN: 'TREND_DOWN',
  RANGE_LOW_LIQUIDITY: 'RANGE_LOW_LIQUIDITY',
  RANGE_NORMAL: 'RANGE_NORMAL',
  VOLATILE_TWO_SIDED: 'VOLATILE_TWO_SIDED',
  WIDE_RANGE_TWO_SIDED: 'WIDE_RANGE_TWO_SIDED',
  TRANSITION: 'TRANSITION',
  UNKNOWN_DATA_QUALITY: 'UNKNOWN_DATA_QUALITY',
});

const DEFAULT_WEIGHTS = Object.freeze({
  location_quality: 0.28,
  liquidity_path: 0.24,
  behavior_alignment: 0.22,
  regime_fit: 0.14,
  execution_quality: 0.12,
});

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function round1(n) {
  return Number(Number(n).toFixed(1));
}

function round2(n) {
  return Number(Number(n).toFixed(2));
}

function computeAtr(bars, period = 10) {
  if (!Array.isArray(bars) || bars.length < 2) return 2.0;
  const slice = bars.slice(-(period + 1));
  let sum = 0;
  let cnt = 0;
  for (let i = 1; i < slice.length; i++) {
    const cur = slice[i];
    const prevC = slice[i - 1].close;
    const hi = cur.high ?? cur.close;
    const lo = cur.low ?? cur.close;
    const tr = Math.max(hi - lo, Math.abs(hi - prevC), Math.abs(lo - prevC));
    if (Number.isFinite(tr) && tr > 0) {
      sum += tr;
      cnt += 1;
    }
  }
  return cnt > 0 ? Number((sum / cnt).toFixed(2)) : 2.0;
}

class RegimeEntryLocationEngine {
  constructor(options = {}) {
    this.weights = { ...DEFAULT_WEIGHTS, ...(options.weights || {}) };
    this.cfg = {
      regimeWindowBars: 15,
      lowLiqVolRatioThreshold: 0.72,
      minRangeWidthForTradePts: 3.2,
      lateImpulseAtrThreshold: 2.0,
      lateImpulsePtsThreshold: 4.5,
      midRangeLo: 0.35,
      midRangeHi: 0.65,
      feeAndSlippageFloorPts: 0.9,
      ...(options.config || {}),
    };
  }

  /**
   * Behavioral regime classification over a rolling window (never a single bar).
   */
  classifyRegime({
    bars = [],
    baselineVolPerBar = null,
    behaviorRadar = null,
    dataQuality = {},
    orderbook = null,
  } = {}) {
    if (dataQuality.healthy === false || !Array.isArray(bars) || bars.length < 4) {
      return {
        regime: V14_REGIMES.UNKNOWN_DATA_QUALITY,
        confidence: 0,
        range_high: null,
        range_low: null,
        range_mid: null,
        range_width_pts: null,
        edge_confidence: 0,
        atr: 2.0,
        noise_band: null,
        evidence: ['INSUFFICIENT_OR_UNHEALTHY_DATA'],
      };
    }

    const win = bars.slice(-this.cfg.regimeWindowBars);
    const atr = computeAtr(win, 10);
    const highs = win.map(b => b.high ?? b.close);
    const lows = win.map(b => b.low ?? b.close);
    const closes = win.map(b => b.close);

    // Core range excludes single extreme tail outlier if >= 10 bars to locate real chop box
    const sortedHighs = [...highs].sort((a, b) => a - b);
    const sortedLows = [...lows].sort((a, b) => a - b);
    const fullHigh = Math.max(...highs);
    const fullLow = Math.min(...lows);
    const coreHigh = win.length >= 10 ? sortedHighs[sortedHighs.length - 2] : fullHigh;
    const coreLow = win.length >= 10 ? sortedLows[1] : fullLow;

    const rangeHigh = round1(coreHigh);
    const rangeLow = round1(coreLow);
    const rangeMid = round1((rangeHigh + rangeLow) / 2);
    const rangeWidth = round1(Math.max(0.1, rangeHigh - rangeLow));

    // Overlap ratio across consecutive bars: high overlap => sideway/chop
    let overlapCount = 0;
    for (let i = 1; i < win.length; i++) {
      const prev = win[i - 1];
      const cur = win[i];
      const ov = Math.min(prev.high ?? prev.close, cur.high ?? cur.close) - Math.max(prev.low ?? prev.close, cur.low ?? cur.close);
      if (ov > 0) overlapCount += 1;
    }
    const overlapRatio = win.length > 1 ? overlapCount / (win.length - 1) : 0.5;

    // Net directional efficiency = |end - start| / totalRange
    const netMove = closes[closes.length - 1] - closes[0];
    const fullWidth = Math.max(0.5, fullHigh - fullLow);
    const efficiency = Math.abs(netMove) / fullWidth;

    // Window-level volume ratio vs session baseline (never 1-bar noise!)
    const winAvgVol = win.reduce((s, b) => s + Math.max(0, Number(b.volume || 0)), 0) / win.length;
    const volVsBaseline = Number.isFinite(baselineVolPerBar) && baselineVolPerBar > 0
      ? (winAvgVol / baselineVolPerBar)
      : 1.0;

    // Count boundary touches within 0.6đ
    const upperTouches = highs.filter(h => Math.abs(h - rangeHigh) <= 0.6).length;
    const lowerTouches = lows.filter(l => Math.abs(l - rangeLow) <= 0.6).length;
    const edgeConfidence = round2(clamp(((upperTouches + lowerTouches) / 6), 0.3, 0.92));

    const states = behaviorRadar?.states || [];
    const hasTwoSided = states.includes(BEHAVIOR_STATES.TWO_SIDED_SWEEP) || (behaviorRadar?.two_sided_sweep_risk ?? 0) >= 0.65;
    const hasAcceptanceUp = states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_UP);
    const hasAcceptanceDown = states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_DOWN);

    // Recent impulse bar check (e.g. Marubozu breaking out of narrow range -> TRANSITION until accepted)
    const latest = win[win.length - 1];
    const recent3Move = Math.abs(latest.close - win[Math.max(0, win.length - 4)].close);
    const justBrokeCore = latest.close > rangeHigh + 0.3 || latest.close < rangeLow - 0.3;

    // V15.1 Macro Session Box (30..120 closed bars): detects 14-32pt wide two-sided ranges
    // so a 10pt leg inside a 20pt range is NOT misclassified as an unbounded Trend!
    let macroBox = null;
    if (bars.length >= 30) {
      const macroWin = bars.slice(-120);
      const mHigh = Math.max(...macroWin.map(b => b.high ?? b.close));
      const mLow = Math.min(...macroWin.map(b => b.low ?? b.close));
      const mWidth = round1(Math.max(0.1, mHigh - mLow));
      const mNet = macroWin[macroWin.length - 1].close - macroWin[0].close;
      let mTotalPath = 0;
      for (let i = 1; i < macroWin.length; i++) {
        mTotalPath += Math.abs(macroWin[i].close - macroWin[i - 1].close);
      }
      // Kaufman Path Efficiency: phase-invariant! Distinguishes 20pt oscillating wide ranges from 1-way trends
      const mEff = mTotalPath > 0 ? (Math.abs(mNet) / mTotalPath) : 0;
      const mMid = (mHigh + mLow) / 2;
      let upperZoneVisits = 0;
      let lowerZoneVisits = 0;
      let lastZone = null;
      let zoneAlternations = 0;
      for (const b of macroWin) {
        const hi = b.high ?? b.close;
        const lo = b.low ?? b.close;
        const inUpper = hi >= mLow + mWidth * 0.72;
        const inLower = lo <= mLow + mWidth * 0.28;
        if (inUpper && !inLower) {
          upperZoneVisits += 1;
          if (lastZone === 'LOWER') zoneAlternations += 1;
          lastZone = 'UPPER';
        } else if (inLower && !inUpper) {
          lowerZoneVisits += 1;
          if (lastZone === 'UPPER') zoneAlternations += 1;
          lastZone = 'LOWER';
        }
      }
      const insideMacroBox = latest.close <= mHigh - 0.3 && latest.close >= mLow + 0.3;
      const isWideRange = mWidth >= 14.0 && mWidth <= 32.0 && mEff < 0.45 && zoneAlternations >= 2 && insideMacroBox;
      macroBox = {
        high: round1(mHigh),
        low: round1(mLow),
        mid: round1(mMid),
        width_pts: mWidth,
        efficiency: round2(mEff),
        alternations: zoneAlternations,
        pos_in_macro: round2((latest.close - mLow) / Math.max(0.1, mWidth)),
        is_wide_range: isWideRange,
      };
    }

    const evidence = [
      `OVERLAP_${Math.round(overlapRatio * 100)}%`,
      `EFFICIENCY_${Math.round(efficiency * 100)}%`,
      `RANGE_${rangeLow}..${rangeHigh}(${rangeWidth}pt)`,
      `VOL_VS_BASE_${volVsBaseline.toFixed(2)}x`,
    ];
    if (macroBox) {
      evidence.push(`MACRO_BOX_${macroBox.low}..${macroBox.high}(${macroBox.width_pts}pt,alt=${macroBox.alternations})`);
    }

    let regime = V14_REGIMES.RANGE_NORMAL;
    let confidence = 0.65;
    let effectiveRangeHigh = rangeHigh;
    let effectiveRangeLow = rangeLow;
    let effectiveRangeMid = rangeMid;
    let effectiveRangeWidth = rangeWidth;

    if (macroBox?.is_wide_range) {
      regime = V14_REGIMES.WIDE_RANGE_TWO_SIDED;
      confidence = 0.80;
      effectiveRangeHigh = macroBox.high;
      effectiveRangeLow = macroBox.low;
      effectiveRangeMid = macroBox.mid;
      effectiveRangeWidth = macroBox.width_pts;
      evidence.push('WIDE_RANGE_TWO_SIDED_MACRO_BOX');
    } else if (hasTwoSided || (overlapRatio >= 0.72 && rangeWidth >= 4.5 && efficiency < 0.32)) {
      regime = V14_REGIMES.VOLATILE_TWO_SIDED;
      confidence = 0.78;
      evidence.push('TWO_SIDED_SWEEP_OR_CHOP');
    } else if (hasAcceptanceUp || (efficiency >= 0.58 && netMove >= 4.5 && overlapRatio < 0.62)) {
      regime = V14_REGIMES.TREND_UP;
      confidence = hasAcceptanceUp ? 0.82 : 0.74;
      evidence.push('DIRECTIONAL_UP_EFFICIENCY');
    } else if (hasAcceptanceDown || (efficiency >= 0.58 && netMove <= -4.5 && overlapRatio < 0.62)) {
      regime = V14_REGIMES.TREND_DOWN;
      confidence = hasAcceptanceDown ? 0.82 : 0.74;
      evidence.push('DIRECTIONAL_DOWN_EFFICIENCY');
    } else if (justBrokeCore && recent3Move >= Math.max(3.0, atr * 1.4)) {
      regime = V14_REGIMES.TRANSITION;
      confidence = 0.66;
      evidence.push('POST_IMPULSE_TRANSITION');
    } else if (volVsBaseline <= this.cfg.lowLiqVolRatioThreshold && rangeWidth <= 6.5 && overlapRatio >= 0.60) {
      regime = V14_REGIMES.RANGE_LOW_LIQUIDITY;
      confidence = 0.76;
      evidence.push('LOW_LIQUIDITY_SIDEWAY_BOX');
    } else {
      regime = V14_REGIMES.RANGE_NORMAL;
      confidence = 0.65;
    }

    // Recent noise band (last 6 bars high-low chop zone where tight SL gets swept)
    const last6 = win.slice(-6);
    const noiseBand = {
      low: round1(Math.min(...last6.map(b => b.low ?? b.close))),
      high: round1(Math.max(...last6.map(b => b.high ?? b.close))),
      sweepRisk: hasTwoSided || (upperTouches >= 2 && lowerTouches >= 2) || Boolean(macroBox?.is_wide_range),
    };

    const spreadPts = orderbook?.fresh !== false && Number.isFinite(orderbook?.spreadPts) ? orderbook.spreadPts : 0.2;
    const rangeTooNarrow = (regime === V14_REGIMES.RANGE_LOW_LIQUIDITY || regime === V14_REGIMES.RANGE_NORMAL) &&
      effectiveRangeWidth < Math.max(this.cfg.minRangeWidthForTradePts, spreadPts * 5 + 2.0);

    return {
      regime,
      confidence: round2(confidence),
      range_high: effectiveRangeHigh,
      range_low: effectiveRangeLow,
      range_mid: effectiveRangeMid,
      range_width_pts: effectiveRangeWidth,
      edge_confidence: edgeConfidence,
      range_too_narrow: rangeTooNarrow,
      atr,
      vol_vs_baseline: round2(volVsBaseline),
      overlap_ratio: round2(overlapRatio),
      efficiency: round2(efficiency),
      noise_band: noiseBand,
      macro_box: macroBox,
      evidence,
    };
  }

  /**
   * Evaluates entry location quality for a proposed side ('LONG' | 'SHORT').
   * Prevents chasing Marubozu/impulse extremes (Case B S1750) and mid-range chop (1749–1753).
   */
  evaluateEntryLocation({
    side,
    bars = [],
    currentPrice,
    regimeInfo,
    liquidityMap,
    behaviorRadar,
    supplyDemandMomentum = null,
    orderbook = null,
    dataQuality = {},
    higherTfBias = null, // 'UP' | 'DOWN' | 'NEUTRAL'
  } = {}) {
    const dir = String(side || '').toUpperCase();
    const isLong = dir === 'LONG';
    const price = Number(currentPrice);
    const atr = regimeInfo?.atr || computeAtr(bars, 10);
    const rangeHigh = regimeInfo?.range_high;
    const rangeLow = regimeInfo?.range_low;
    const rangeMid = regimeInfo?.range_mid;
    const rangeWidth = regimeInfo?.range_width_pts || 4.0;
    const regime = regimeInfo?.regime || V14_REGIMES.UNKNOWN_DATA_QUALITY;

    // 1. Impulse Extension (measured from pre-impulse equilibrium/origin over last 12 bars — NEVER fooled by lagging EMA9!)
    const recent12 = (bars || []).slice(-12);
    const originHigh = recent12.length ? Math.max(...recent12.map(b => b.high ?? b.close)) : price;
    const originLow = recent12.length ? Math.min(...recent12.map(b => b.low ?? b.close)) : price;
    const impulseDistPts = isLong ? Math.max(0, price - originLow) : Math.max(0, originHigh - price);
    const impulseExtensionAtr = atr > 0 ? round2(impulseDistPts / atr) : 0;

    // Detect if a large Marubozu / impulse bar just occurred in the last 1-3 bars in `dir`
    const recent3 = recent12.slice(-3);
    const hadRecentImpulseBar = recent3.some(b => {
      const body = Math.abs(b.close - (b.open ?? b.close));
      const sameDir = isLong ? (b.close > (b.open ?? b.close)) : (b.close < (b.open ?? b.close));
      return sameDir && body >= Math.max(2.5, atr * 1.15);
    });

    const states = behaviorRadar?.states || [];
    const alignedSweepReclaimEarly = isLong
      ? states.includes(BEHAVIOR_STATES.FAILED_BREAKDOWN)
      : states.includes(BEHAVIOR_STATES.FAILED_BREAKOUT);

    // Position inside current range (0 = at range_low, 0.5 = mid, 1 = at range_high)
    const posInRange = (Number.isFinite(rangeHigh) && Number.isFinite(rangeLow) && rangeHigh > rangeLow)
      ? round2((price - rangeLow) / (rangeHigh - rangeLow))
      : 0.5;
    const isSweepEdgeReclaim = alignedSweepReclaimEarly && ((isLong && posInRange <= 0.52) || (!isLong && posInRange >= 0.48));
    const isMidRange = !isSweepEdgeReclaim && posInRange >= this.cfg.midRangeLo && posInRange <= this.cfg.midRangeHi;
    const isRangeLike = [
      V14_REGIMES.RANGE_LOW_LIQUIDITY,
      V14_REGIMES.RANGE_NORMAL,
      V14_REGIMES.VOLATILE_TWO_SIDED,
      V14_REGIMES.WIDE_RANGE_TWO_SIDED,
    ].includes(regime);

    // Distance to next meaningful liquidity target (>=2.2pt so minor 1-bar noise nodes don't falsely block real pools)
    const targetSideKey = isLong ? 'ABOVE_PRICE' : 'BELOW_PRICE';
    const meaningfulTarget = (liquidityMap?.zones || [])
      .filter(z => z.side === targetSideKey && z.distance_points >= 2.2)
      .sort((a, b) => a.distance_points - b.distance_points)[0] || null;
    const targetZone = meaningfulTarget || (isLong ? liquidityMap?.nearestAbove : liquidityMap?.nearestBelow);
    const opposingZone = isLong ? liquidityMap?.nearestBelow : liquidityMap?.nearestAbove;
    const distToNextLiquidity = targetZone ? targetZone.distance_points : null;
    const distToOpposingPool = opposingZone ? opposingZone.distance_points : null;

    // Suggested Retest & Invalidation zones (for WAIT / WATCH logs)
    const retestZone = isLong
      ? [round1(Math.max(originLow, (rangeLow ?? originLow) - 0.5)), round1((rangeLow ?? originLow) + 1.2)]
      : [round1((rangeHigh ?? originHigh) - 1.2), round1(Math.min(originHigh, (rangeHigh ?? originHigh) + 0.5))];
    const invalidationZone = isLong
      ? round1(originLow - Math.max(0.8, atr * 0.4))
      : round1(originHigh + Math.max(0.8, atr * 0.4));

    // ── 5 COMPONENT SCORES (0..100 each) ──
    const penalties = {};
    const reasonCodes = [];

    // (a) location_quality
    const latestBar = recent12.length ? recent12[recent12.length - 1] : null;
    const latestOpen = latestBar ? (latestBar.open ?? latestBar.close) : price;
    const latestHigh = latestBar ? (latestBar.high ?? latestBar.close) : price;
    const latestLow = latestBar ? (latestBar.low ?? latestBar.close) : price;
    const latestRange = Math.max(0.1, latestHigh - latestLow);
    const strongBullishExpansion = latestBar && (latestBar.close > latestOpen) &&
      ((latestBar.close - latestOpen) / latestRange >= 0.55) &&
      ((latestHigh - latestBar.close) <= Math.max(0.4, latestRange * 0.25));
    const strongBearishExpansion = latestBar && (latestBar.close < latestOpen) &&
      ((latestOpen - latestBar.close) / latestRange >= 0.55) &&
      ((latestBar.close - latestLow) <= Math.max(0.4, latestRange * 0.25));

    let locationQuality = 55;
    if (isRangeLike) {
      if (isLong && (posInRange <= 0.32 || isSweepEdgeReclaim)) {
        if (strongBearishExpansion && !states.includes(BEHAVIOR_STATES.FAILED_BREAKDOWN)) {
          locationQuality = 30;
          penalties.counter_expansion_penalty = 24;
          reasonCodes.push('CATCHING_FALLING_KNIFE_WITHOUT_RECLAIM');
        } else {
          locationQuality = 86;
          reasonCodes.push('NEAR_RANGE_LOWER_EDGE');
        }
      } else if (!isLong && (posInRange >= 0.68 || isSweepEdgeReclaim)) {
        if (strongBullishExpansion && !states.includes(BEHAVIOR_STATES.FAILED_BREAKOUT)) {
          locationQuality = 30;
          penalties.counter_expansion_penalty = 24;
          reasonCodes.push('FADING_BULLISH_EXPANSION_WITHOUT_REJECTION');
        } else {
          locationQuality = 86;
          reasonCodes.push('NEAR_RANGE_UPPER_EDGE');
        }
      } else if (isMidRange) {
        locationQuality = 22;
        penalties.mid_range_penalty = 24;
        reasonCodes.push('NO_TRADE_MID_RANGE');
      } else if ((isLong && posInRange > 0.75) || (!isLong && posInRange < 0.25)) {
        locationQuality = 18;
        penalties.wrong_edge_penalty = 25;
        reasonCodes.push('ENTERING_INTO_OPPOSING_RANGE_EDGE');
      }
    } else {
      // Trend / Transition: reward fresh pullback/retest near structure, penalize extended impulse or catching falling knives
      if (isLong && strongBearishExpansion && !states.includes(BEHAVIOR_STATES.FAILED_BREAKDOWN)) {
        locationQuality = 22;
        penalties.counter_expansion_penalty = 28;
        reasonCodes.push('CATCHING_FALLING_KNIFE_WITHOUT_RECLAIM');
      } else if (!isLong && strongBullishExpansion && !states.includes(BEHAVIOR_STATES.FAILED_BREAKOUT)) {
        locationQuality = 22;
        penalties.counter_expansion_penalty = 28;
        reasonCodes.push('FADING_BULLISH_EXPANSION_WITHOUT_REJECTION');
      } else if (impulseDistPts <= 3.0) {
        locationQuality = 82;
        reasonCodes.push('NEAR_STRUCTURE_ORIGIN');
      } else if (impulseDistPts <= 4.5) {
        locationQuality = 62;
      } else {
        locationQuality = 24;
      }
    }

    // (b) liquidity_path
    let liquidityPath = 55;
    if (distToNextLiquidity !== null) {
      if (distToNextLiquidity >= 4.5) {
        liquidityPath = 85;
        reasonCodes.push(`CLEAR_LIQUIDITY_ROOM_${distToNextLiquidity}PT`);
      } else if (distToNextLiquidity >= 3.0) {
        liquidityPath = 66;
      } else {
        liquidityPath = 25;
        penalties.opposing_pool_penalty = 18;
        reasonCodes.push(`LIMITED_ROOM_TO_LIQUIDITY_${distToNextLiquidity}PT`);
      }
    }

    // (c) behavior_alignment
    let behaviorAlignment = 52;
    const relevantTrapRisk = isLong ? (behaviorRadar?.long_trap_risk ?? 0) : (behaviorRadar?.short_trap_risk ?? 0);
    const oppositeTrapRisk = isLong ? (behaviorRadar?.short_trap_risk ?? 0) : (behaviorRadar?.long_trap_risk ?? 0);
    const alignedAcceptance = isLong
      ? states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_UP)
      : states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_DOWN);
    const opposingAcceptance = isLong
      ? states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_DOWN)
      : states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_UP);
    const alignedSweepReclaim = isLong
      ? states.includes(BEHAVIOR_STATES.FAILED_BREAKDOWN)
      : states.includes(BEHAVIOR_STATES.FAILED_BREAKOUT);
    const alignedAbsorption = isLong
      ? states.includes(BEHAVIOR_STATES.POSSIBLE_SELL_ABSORPTION)
      : states.includes(BEHAVIOR_STATES.POSSIBLE_BUY_ABSORPTION);

    if (alignedAcceptance) {
      behaviorAlignment = 84;
      reasonCodes.push('DIRECTIONAL_ACCEPTANCE_ALIGNED');
    } else if (opposingAcceptance) {
      // V14-011: Do NOT blindly fade confirmed directional acceptance!
      behaviorAlignment = 15;
      penalties.counter_acceptance_penalty = 28;
      reasonCodes.push('COUNTER_DIRECTIONAL_ACCEPTANCE_DO_NOT_FADE');
    } else if (alignedSweepReclaim || alignedAbsorption) {
      behaviorAlignment = 80;
      reasonCodes.push(alignedSweepReclaim ? 'SWEEP_RECLAIM_ALIGNED' : 'ABSORPTION_ALIGNED');
    } else if (oppositeTrapRisk >= 0.55) {
      behaviorAlignment = 72;
    }

    if (relevantTrapRisk >= 0.45) {
      const trapPen = Math.round(relevantTrapRisk * 30);
      behaviorAlignment = Math.max(10, behaviorAlignment - trapPen);
      penalties.trap_risk_penalty = trapPen;
      reasonCodes.push(isLong ? 'LONG_TRAP_RISK_ELEVATED' : 'SHORT_TRAP_RISK_ELEVATED');
    }
    if (states.includes(BEHAVIOR_STATES.LIQUIDITY_VACUUM)) {
      behaviorAlignment = Math.max(15, behaviorAlignment - 18);
      penalties.liquidity_vacuum_penalty = 15;
      reasonCodes.push('LIQUIDITY_VACUUM_CAUTION');
    }

    // (d) regime_fit
    let regimeFit = 60;
    const trendAligned = (isLong && regime === V14_REGIMES.TREND_UP) || (!isLong && regime === V14_REGIMES.TREND_DOWN);
    const trendCounter = (isLong && regime === V14_REGIMES.TREND_DOWN) || (!isLong && regime === V14_REGIMES.TREND_UP);
    if (trendAligned) {
      regimeFit = 88;
      reasonCodes.push('REGIME_TREND_ALIGNED');
    } else if (regime === V14_REGIMES.RANGE_LOW_LIQUIDITY || regime === V14_REGIMES.RANGE_NORMAL) {
      regimeFit = (alignedSweepReclaim || !isMidRange) ? 72 : 30;
    } else if (regime === V14_REGIMES.VOLATILE_TWO_SIDED) {
      regimeFit = alignedSweepReclaim ? 60 : 25;
      if (!alignedSweepReclaim) {
        penalties.two_sided_chop_penalty = 16;
        reasonCodes.push('TWO_SIDED_SWEEP_ENVIRONMENT');
      }
    } else if (regime === V14_REGIMES.TRANSITION) {
      regimeFit = alignedAcceptance ? 76 : 40;
    } else if (trendCounter) {
      // Don't blindly fade acceptance! (V14-011)
      regimeFit = alignedSweepReclaim ? 58 : 22;
      if (!alignedSweepReclaim) reasonCodes.push('COUNTER_ACTIVE_TREND_NO_REVERSAL');
    }

    // Higher timeframe context is ONLY a soft modifier (never a standalone entry trigger!)
    if (higherTfBias === (isLong ? 'UP' : 'DOWN')) {
      regimeFit = Math.min(95, regimeFit + 6);
    }

    // (c2) V15.1 Supply/Demand, Resting Book, Active Flow & RSI/MACD Fusion (Data-driven, non-mechanical!)
    const sdm = supplyDemandMomentum || null;
    let isTrendFlagContinuation = false;
    if (sdm) {
      const domScore = Number(sdm.dominanceScore || 0);
      const domAligned = isLong ? domScore : -domScore; // +1 = fully aligned, -1 = strongly opposing
      const counterEv = sdm.counterTrendEvidence?.[dir] || { score: 0, reasons: [] };
      const flagInfo = sdm.continuationFlag?.[dir] || { score: 0, qualified: false, reasons: [] };

      if (domAligned >= 0.25) {
        behaviorAlignment = Math.min(96, behaviorAlignment + Math.round(domAligned * 18));
        reasonCodes.push(isLong ? `BUYERS_DOMINANT_${domScore}` : `SELLERS_DOMINANT_${domScore}`);
      } else if (domAligned <= -0.25) {
        const headwindPen = Math.round(Math.abs(domAligned) * 26);
        behaviorAlignment = Math.max(10, behaviorAlignment - headwindPen);
        penalties.supply_demand_headwind_penalty = headwindPen;
        reasonCodes.push(isLong ? 'SELLERS_DOMINANT_HEADWIND' : 'BUYERS_DOMINANT_HEADWIND');
      }

      // RSI/MACD Divergence modifier
      if ((isLong && sdm.divergence?.type === 'BULLISH') || (!isLong && sdm.divergence?.type === 'BEARISH')) {
        behaviorAlignment = Math.min(96, behaviorAlignment + 12);
        reasonCodes.push(isLong ? 'BULLISH_RSI_MACD_DIVERGENCE' : 'BEARISH_RSI_MACD_DIVERGENCE');
      } else if ((isLong && sdm.divergence?.type === 'BEARISH') || (!isLong && sdm.divergence?.type === 'BULLISH')) {
        penalties.momentum_divergence_penalty = 14;
        reasonCodes.push(isLong ? 'OPPOSING_BEARISH_DIVERGENCE' : 'OPPOSING_BULLISH_DIVERGENCE');
      }

      // Counter-trend trade requires genuine multi-source reversal evidence (RSI/MACD divergence + flow/book shift),
      // NOT a single-bar 1M wick against a roaring Big Long/Big Short!
      const isCounterStrongContext = trendCounter ||
        (higherTfBias === 'UP' && !isLong) ||
        (higherTfBias === 'DOWN' && isLong);
      if (isCounterStrongContext) {
        if (counterEv.score >= 65) {
          behaviorAlignment = Math.min(92, behaviorAlignment + 14);
          regimeFit = Math.max(regimeFit, 66);
          reasonCodes.push(`COUNTER_TREND_EVIDENCE_CONFIRMED_${counterEv.score}`);
        } else {
          const lackPen = Math.round((65 - counterEv.score) * 0.55);
          penalties.counter_trend_insufficient_evidence = lackPen;
          reasonCodes.push(`COUNTER_TREND_EVIDENCE_WEAK_${counterEv.score}`);
        }
      }

      // Continuation Flag in active Trend: allows disciplined entry on tight consolidation with dominant flow & MACD/RSI
      if ((trendAligned || alignedAcceptance) && flagInfo.qualified) {
        isTrendFlagContinuation = true;
        locationQuality = Math.max(locationQuality, 76);
        behaviorAlignment = Math.max(behaviorAlignment, 82);
        reasonCodes.push('TREND_FLAG_CONTINUATION_CONFIRMED');
      }
    }

    // Wide Range (14-32pt) macro edge awareness: don't buy into macro ceiling or sell into macro floor without breakout acceptance + dominance
    if (regime === V14_REGIMES.WIDE_RANGE_TWO_SIDED && regimeInfo?.macro_box) {
      const mPos = regimeInfo.macro_box.pos_in_macro;
      if (isLong && mPos >= 0.78 && !alignedAcceptance) {
        penalties.wide_range_ceiling_penalty = 24;
        reasonCodes.push('WIDE_RANGE_NEAR_UPPER_CEILING_NO_LONG');
      } else if (!isLong && mPos <= 0.22 && !alignedAcceptance) {
        penalties.wide_range_floor_penalty = 24;
        reasonCodes.push('WIDE_RANGE_NEAR_LOWER_FLOOR_NO_SHORT');
      }
    }

    // (e) execution_quality
    let executionQuality = 78;
    const spreadPts = orderbook?.fresh !== false && Number.isFinite(orderbook?.spreadPts) ? orderbook.spreadPts : 0.2;
    if (spreadPts >= 0.6) {
      executionQuality -= 30;
      reasonCodes.push('WIDE_SPREAD_EXECUTION_COST');
    } else if (spreadPts >= 0.4) {
      executionQuality -= 15;
    }
    if (dataQuality.depthStale || dataQuality.hasOrderBook === false) {
      executionQuality -= 14;
      penalties.low_data_confidence_penalty = 8;
    }
    if (regimeInfo?.range_too_narrow) {
      executionQuality = Math.min(executionQuality, 25);
      penalties.narrow_range_cost_penalty = 20;
      reasonCodes.push('NO_TRADE_RANGE_TOO_NARROW');
    }

    // ── LATE ENTRY / POST-MARUBOZU CHASE PENALTY (solves Case B S1750!) ──
    // Exempt verified Trend Continuation Flag (tight consolidation + dominant flow/RSI/MACD) and sweep-reclaim!
    const isLateImpulseChase = !alignedSweepReclaim && !isTrendFlagContinuation && (
      (impulseDistPts >= this.cfg.lateImpulsePtsThreshold && impulseExtensionAtr >= this.cfg.lateImpulseAtrThreshold) ||
      (hadRecentImpulseBar && impulseDistPts >= 4.0)
    );
    if (isLateImpulseChase) {
      const latePen = Math.min(35, Math.round(14 + (impulseDistPts - 3.5) * 4));
      penalties.late_entry_penalty = latePen;
      reasonCodes.push(`LATE_ENTRY_AFTER_IMPULSE_${impulseDistPts.toFixed(1)}PT`);
    }

    // Weighted raw score minus explicit soft penalties
    const weightedBase =
      locationQuality * this.weights.location_quality +
      liquidityPath * this.weights.liquidity_path +
      behaviorAlignment * this.weights.behavior_alignment +
      regimeFit * this.weights.regime_fit +
      executionQuality * this.weights.execution_quality;

    const totalPenalty = Object.values(penalties).reduce((s, p) => s + p, 0);
    const finalScore = Math.round(clamp(weightedBase - totalPenalty * 0.55, 0, 100));

    // Determine recommended entry_type
    let entryType = 'OTHER';
    if (alignedSweepReclaim) entryType = 'SWEEP_RECLAIM';
    else if (isTrendFlagContinuation) entryType = 'TREND_FLAG_CONTINUATION';
    else if (alignedAcceptance) entryType = 'ACCEPTANCE_BREAKOUT';
    else if (isRangeLike && !isMidRange) entryType = 'RETEST';
    else if (impulseDistPts <= 3.5) entryType = 'PULLBACK';

    return {
      side: dir,
      score: finalScore,
      entry_type: entryType,
      is_late_entry: isLateImpulseChase,
      is_mid_range: isRangeLike && isMidRange,
      pos_in_range: posInRange,
      impulse_extension_pts: round1(impulseDistPts),
      impulse_extension_atr: impulseExtensionAtr,
      distance_to_next_liquidity: distToNextLiquidity,
      distance_to_opposing_pool: distToOpposingPool,
      retest_zone: retestZone,
      invalidation_zone: invalidationZone,
      components: {
        location_quality: Math.round(locationQuality),
        liquidity_path: Math.round(liquidityPath),
        behavior_alignment: Math.round(behaviorAlignment),
        regime_fit: Math.round(regimeFit),
        execution_quality: Math.round(executionQuality),
      },
      penalties,
      reason_codes: Array.from(new Set(reasonCodes)),
    };
  }
}

module.exports = {
  RegimeEntryLocationEngine,
  V14_REGIMES,
  DEFAULT_WEIGHTS,
  computeAtr,
};
