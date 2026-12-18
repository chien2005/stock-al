/**
 * PROJECT 99 — V14 Phase 3: Module B — Behavior & Trap Radar
 * Answers ONE question:
 *   "Is buying/selling pressure strengthening, exhausting, being absorbed, moving through a liquidity vacuum, or forming a trap?"
 *
 * Strict Epistemic Invariants:
 * - Clearly separates SELL_ABSORPTION vs SELLER_EXHAUSTION vs LIQUIDITY_VACUUM (V14-002, V14-003, V14-004).
 * - If orderbook depth is stale or unavailable (V14-013), disables depth-dependent conclusions and lowers confidence.
 * - Produces SOFT trap risk warnings (`short_trap_risk`, `long_trap_risk`, `two_sided_sweep_risk`), NEVER a blind Hard Veto.
 * - Never triggers immediate reversal on a single wick.
 */

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function round2(n) {
  return Number(Number(n).toFixed(2));
}

function computePercentile(values, pct) {
  const nums = (values || []).filter(v => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const idx = (clamp(pct, 0, 100) / 100) * (nums.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return nums[lo];
  return nums[lo] + (nums[hi] - nums[lo]) * (idx - lo);
}

const BEHAVIOR_STATES = Object.freeze({
  SELL_ABSORPTION: 'SELL_ABSORPTION',
  POSSIBLE_SELL_ABSORPTION: 'POSSIBLE_SELL_ABSORPTION',
  BUY_ABSORPTION: 'BUY_ABSORPTION',
  POSSIBLE_BUY_ABSORPTION: 'POSSIBLE_BUY_ABSORPTION',
  SELLER_EXHAUSTION: 'SELLER_EXHAUSTION',
  BUYER_EXHAUSTION: 'BUYER_EXHAUSTION',
  LIQUIDITY_VACUUM: 'LIQUIDITY_VACUUM',
  TWO_SIDED_SWEEP: 'TWO_SIDED_SWEEP',
  FAILED_BREAKDOWN: 'FAILED_BREAKDOWN',
  FAILED_BREAKOUT: 'FAILED_BREAKOUT',
  DIRECTIONAL_ACCEPTANCE_UP: 'DIRECTIONAL_ACCEPTANCE_UP',
  DIRECTIONAL_ACCEPTANCE_DOWN: 'DIRECTIONAL_ACCEPTANCE_DOWN',
});

class BehaviorTrapRadar {
  constructor(options = {}) {
    this.cfg = {
      lookbackBars: 12,
      percentileWindowBars: 30,
      absorptionVolPercentile: 80,     // FR-06: rolling P80 volume over last 30 bars
      thinBookDepthPercentile: 20,     // FR-06: rolling P20 orderbook depth over last 30 samples
      minSellVolForAbsorption: 900,    // fallback when rolling history < 10 bars
      minBuyVolForAbsorption: 900,
      thinBookDepthThreshold: 120,     // fallback when depth history < 8 samples
      vacuumMoveMinPts: 2.2,
      vacuumLowVolRatio: 0.70,
      sweepReclaimTolerancePts: 0.2,
      acceptanceMinBars: 2,
      ...(options.config || {}),
    };
    this._depthHistory = [];
  }

  /**
   * Evaluates market behavior strictly on closed causal data up to `asOfMs`.
   */
  analyze({
    bars = [],
    flow = null,          // { aggressiveBuyVol, aggressiveSellVol, delta, prevSellVol, prevBuyVol, buyRateTrend, sellRateTrend, aggressorKnown }
    orderbook = null,     // { totalBidDepth, totalAskDepth, spreadPts, bidReplenished, askReplenished, fresh }
    range = null,         // { range_high, range_low }
    liquidityMap = null,
    dataQuality = {},     // { hasOrderBook, depthStale, hasAggressor, healthy }
  } = {}) {
    const recent = (bars || []).slice(-this.cfg.lookbackBars);
    const states = [];
    const evidence = [];
    const invalidation = [];

    if (recent.length < 3) {
      return {
        states: [],
        evidence: ['INSUFFICIENT_BARS_FOR_BEHAVIOR_RADAR'],
        short_trap_risk: 0,
        long_trap_risk: 0,
        two_sided_sweep_risk: 0,
        short_trap_stage: 'NONE',
        long_trap_stage: 'NONE',
        confidence: 0.15,
        depthUsed: false,
        invalidation: ['WAIT_FOR_MORE_BARS'],
      };
    }

    const latest = recent[recent.length - 1];
    const prev = recent[recent.length - 2];
    const prev2 = recent[recent.length - 3];

    const depthAvailable = Boolean(
      orderbook &&
      orderbook.fresh !== false &&
      dataQuality.hasOrderBook !== false &&
      dataQuality.depthStale !== true
    );
    const aggressorKnown = Boolean(
      (flow?.aggressorKnown !== false) &&
      (dataQuality.hasAggressor !== false) &&
      (Number.isFinite(flow?.aggressiveBuyVol) || Number.isFinite(flow?.aggressiveSellVol))
    );

    // Base confidence starts lower if depth is stale/missing or OHLCV-only (V14-013)
    let confidence = depthAvailable && aggressorKnown ? 0.80 : (aggressorKnown ? 0.62 : 0.45);
    if (dataQuality.depthStale) {
      confidence = Math.min(confidence, 0.48);
      evidence.push('DEPTH_STALE_CONFIDENCE_DEGRADED');
    }

    const avgVol = recent.reduce((s, b) => s + Math.max(0, Number(b.volume || 0)), 0) / recent.length;
    const volRatio = avgVol > 0 ? (Number(latest.volume || 0) / avgVol) : 1.0;
    const lastRange = Math.max(0.1, (latest.high ?? latest.close) - (latest.low ?? latest.close));
    const netBody = Math.abs(latest.close - (latest.open ?? latest.close));

    // FR-06: Percentile-Normalized dynamic thresholds (replaces rigid 900/120 constants)
    const rolling30Bars = (bars || []).slice(-this.cfg.percentileWindowBars);
    const rollingVols = rolling30Bars.map(b => Number(b.volume || 0)).filter(v => v > 0);
    const volP80 = rollingVols.length >= 10
      ? computePercentile(rollingVols, this.cfg.absorptionVolPercentile)
      : null;
    const dynamicSellAbsorptionMin = volP80 !== null
      ? Math.max(150, Math.round(volP80 * 0.75))
      : Math.max(this.cfg.minSellVolForAbsorption, avgVol * 0.55);
    const dynamicBuyAbsorptionMin = volP80 !== null
      ? Math.max(150, Math.round(volP80 * 0.75))
      : Math.max(this.cfg.minBuyVolForAbsorption, avgVol * 0.55);

    const aggSell = Number(flow?.aggressiveSellVol ?? 0);
    const aggBuy = Number(flow?.aggressiveBuyVol ?? 0);
    const prevSell = Number(flow?.prevSellVol ?? 0);
    const prevBuy = Number(flow?.prevBuyVol ?? 0);
    const delta = Number.isFinite(flow?.delta) ? Number(flow.delta) : (aggBuy - aggSell);

    // ── 1. LIQUIDITY VACUUM (V14-004): Thin book + small volume -> large price jump!
    // Must check BEFORE absorption so vacuum is NEVER mistaken for smart money accumulation/distribution!
    const totalDepth = depthAvailable
      ? (Number(orderbook.totalBidDepth || 0) + Number(orderbook.totalAskDepth || 0))
      : null;
    if (totalDepth !== null && totalDepth > 0) {
      this._depthHistory.push(totalDepth);
      if (this._depthHistory.length > this.cfg.percentileWindowBars) {
        this._depthHistory.shift();
      }
    }
    const depthP20 = this._depthHistory.length >= 8
      ? computePercentile(this._depthHistory, this.cfg.thinBookDepthPercentile)
      : null;
    const dynamicThinBookThreshold = depthP20 !== null
      ? Math.max(30, Math.round(Math.min(this.cfg.thinBookDepthThreshold * 1.5, depthP20)))
      : this.cfg.thinBookDepthThreshold;

    const spreadPts = depthAvailable && Number.isFinite(orderbook.spreadPts) ? Number(orderbook.spreadPts) : null;
    const isThinBook = depthAvailable && (
      (totalDepth !== null && totalDepth > 0 && totalDepth <= dynamicThinBookThreshold) ||
      (spreadPts !== null && spreadPts >= 0.6)
    );
    const largeMoveLowVol = (netBody >= this.cfg.vacuumMoveMinPts || lastRange >= this.cfg.vacuumMoveMinPts + 0.5) &&
      volRatio <= this.cfg.vacuumLowVolRatio;

    const isLiquidityVacuum = (isThinBook && (netBody >= 1.5 || lastRange >= 2.0)) ||
      (largeMoveLowVol && (!depthAvailable || totalDepth <= dynamicThinBookThreshold * 1.5));

    if (isLiquidityVacuum) {
      states.push(BEHAVIOR_STATES.LIQUIDITY_VACUUM);
      evidence.push(
        isThinBook
          ? `THIN_ORDERBOOK_VACUUM(depth=${totalDepth},move=${netBody.toFixed(1)}pt,volRatio=${volRatio.toFixed(2)})`
          : `LOW_VOL_DISPLACEMENT_VACUUM(move=${netBody.toFixed(1)}pt,volRatio=${volRatio.toFixed(2)})`
      );
      confidence = Math.min(confidence, 0.42);
      invalidation.push('DEPTH_NORMALIZES_AND_VOLUME_CONFIRMS');
    }

    // ── 2. SELL ABSORPTION vs SELLER EXHAUSTION (V14-002 vs V14-003)
    const last3Lows = recent.slice(-3).map(b => b.low ?? b.close);
    const priorLows = recent.slice(0, -1).map(b => b.low ?? b.close);
    const minPriorLow = priorLows.length ? Math.min(...priorLows) : latest.low;
    const lowsHolding = (latest.low ?? latest.close) >= minPriorLow - 0.3 && (latest.close >= (prev.low ?? prev.close) - 0.1);
    const smallDownImpact = (prev.close - latest.close) <= 0.6;
    const slightTickUp = latest.close > prev.close;

    const heavySelling = aggressorKnown && aggSell >= Math.max(dynamicSellAbsorptionMin, avgVol * 0.55) && delta < 0;
    const bidReplenished = depthAvailable && Boolean(orderbook.bidReplenished);

    const sellRateDeclining = (aggressorKnown && prevSell > 0 && aggSell <= prevSell * 0.68) ||
      flow?.sellRateTrend === 'DECLINING' ||
      (!aggressorKnown && prev.close < prev.open && latest.volume < prev.volume * 0.72 && lowsHolding);
    const modestBuying = !aggressorKnown || aggBuy <= Math.max(avgVol * 0.5, prevSell * 0.75);

    if (!isLiquidityVacuum && heavySelling && lowsHolding && smallDownImpact) {
      if (depthAvailable && bidReplenished) {
        // Explicit cautious wording: even with depth replenishment, mark POSSIBLE_SELL_ABSORPTION (and flag SELL_ABSORPTION evidence)
        states.push(BEHAVIOR_STATES.POSSIBLE_SELL_ABSORPTION);
        evidence.push(`HEAVY_SELL_LOW_IMPACT(sell=${aggSell},delta=${delta},bidReplenished=true)`);
        invalidation.push(`BREAK_BELOW_ABSORPTION_LOW_${(minPriorLow - 0.5).toFixed(1)}`);
      } else if (!depthAvailable) {
        // Without depth, degrade confidence & only possible label if wick/low-impact supports
        if ((latest.lowerWick ?? Math.max(0, Math.min(latest.open, latest.close) - latest.low)) >= 0.6) {
          states.push(BEHAVIOR_STATES.POSSIBLE_SELL_ABSORPTION);
          evidence.push(`OHLCV_FLOW_LOW_IMPACT_NO_DEPTH(sell=${aggSell})`);
          confidence = Math.min(confidence, 0.52);
          invalidation.push(`BREAK_BELOW_${(minPriorLow - 0.5).toFixed(1)}`);
        }
      }
    } else if (!isLiquidityVacuum && sellRateDeclining && lowsHolding && (slightTickUp || smallDownImpact) && modestBuying) {
      // Strictly distinguished from absorption: sellers stopped pushing! (V14-003)
      states.push(BEHAVIOR_STATES.SELLER_EXHAUSTION);
      evidence.push(`SELL_FLOW_DECLINING_NO_NEW_LOW(sell=${aggSell},prevSell=${prevSell},buy=${aggBuy})`);
      invalidation.push(`SELL_FLOW_RESUMES_BELOW_${(Math.min(...last3Lows) - 0.5).toFixed(1)}`);
    }

    // ── 3. BUY ABSORPTION vs BUYER EXHAUSTION
    const last3Highs = recent.slice(-3).map(b => b.high ?? b.close);
    const priorHighs = recent.slice(0, -1).map(b => b.high ?? b.close);
    const maxPriorHigh = priorHighs.length ? Math.max(...priorHighs) : latest.high;
    const highsCapped = (latest.high ?? latest.close) <= maxPriorHigh + 0.3 && (latest.close <= (prev.high ?? prev.close) + 0.1);
    const smallUpImpact = (latest.close - prev.close) <= 0.6;
    const slightTickDown = latest.close < prev.close;

    const heavyBuying = aggressorKnown && aggBuy >= Math.max(dynamicBuyAbsorptionMin, avgVol * 0.55) && delta > 0;
    const askReplenished = depthAvailable && Boolean(orderbook.askReplenished);
    const buyRateDeclining = (aggressorKnown && prevBuy > 0 && aggBuy <= prevBuy * 0.68) ||
      flow?.buyRateTrend === 'DECLINING' ||
      (!aggressorKnown && prev.close > prev.open && latest.volume < prev.volume * 0.72 && highsCapped);
    const modestSelling = !aggressorKnown || aggSell <= Math.max(avgVol * 0.5, prevBuy * 0.75);

    if (!isLiquidityVacuum && heavyBuying && highsCapped && smallUpImpact) {
      if (depthAvailable && askReplenished) {
        states.push(BEHAVIOR_STATES.POSSIBLE_BUY_ABSORPTION);
        evidence.push(`HEAVY_BUY_LOW_IMPACT(buy=${aggBuy},delta=${delta},askReplenished=true)`);
        invalidation.push(`BREAK_ABOVE_ABSORPTION_HIGH_${(maxPriorHigh + 0.5).toFixed(1)}`);
      } else if (!depthAvailable) {
        if ((latest.upperWick ?? Math.max(0, latest.high - Math.max(latest.open, latest.close))) >= 0.6) {
          states.push(BEHAVIOR_STATES.POSSIBLE_BUY_ABSORPTION);
          evidence.push(`OHLCV_FLOW_CAP_NO_DEPTH(buy=${aggBuy})`);
          confidence = Math.min(confidence, 0.52);
          invalidation.push(`BREAK_ABOVE_${(maxPriorHigh + 0.5).toFixed(1)}`);
        }
      }
    } else if (!isLiquidityVacuum && buyRateDeclining && highsCapped && (slightTickDown || smallUpImpact) && modestSelling) {
      states.push(BEHAVIOR_STATES.BUYER_EXHAUSTION);
      evidence.push(`BUY_FLOW_DECLINING_NO_NEW_HIGH(buy=${aggBuy},prevBuy=${prevBuy},sell=${aggSell})`);
      invalidation.push(`BUY_FLOW_RESUMES_ABOVE_${(Math.max(...last3Highs) + 0.5).toFixed(1)}`);
    }

    // ── 4. FAILED BREAKDOWN / FAILED BREAKOUT / TWO-SIDED SWEEP / DIRECTIONAL ACCEPTANCE
    const priorWindow = recent.length >= 6 ? recent.slice(0, -3) : recent.slice(0, -2);
    const priorHighOnly = priorWindow.length >= 3 ? Math.max(...priorWindow.map(b => b.high ?? b.close)) : maxPriorHigh;
    const priorLowOnly = priorWindow.length >= 3 ? Math.min(...priorWindow.map(b => b.low ?? b.close)) : minPriorLow;
    const refHigh = Number.isFinite(range?.range_high)
      ? Math.min(range.range_high, priorHighOnly)
      : priorHighOnly;
    const refLow = Number.isFinite(range?.range_low)
      ? Math.max(range.range_low, priorLowOnly)
      : priorLowOnly;

    const tol = this.cfg.sweepReclaimTolerancePts;
    const recent3 = recent.slice(-3);

    const latestUpperWick = latest.upperWick ?? Math.max(0, (latest.high ?? latest.close) - Math.max(latest.open ?? latest.close, latest.close));
    const latestLowerWick = latest.lowerWick ?? Math.max(0, Math.min(latest.open ?? latest.close, latest.close) - (latest.low ?? latest.close));
    const hasLowerRejection = latest.close > refLow + 0.1 || latestLowerWick >= 0.6 || latest.close >= (latest.open ?? latest.close);
    const hasUpperRejection = latest.close < refHigh - 0.1 || latestUpperWick >= 0.6 || latest.close <= (latest.open ?? latest.close);

    // Do NOT misclassify a light low-volume pullback with positive delta as a FAILED_BREAKOUT (or vice versa)
    const isLightBullPullback = aggressorKnown && delta > 0 && volRatio < 0.90;
    const isLightBearPullback = aggressorKnown && delta < 0 && volRatio < 0.90;

    const piercedBelowThenReclaimed = recent3.some(b => (b.low ?? b.close) < refLow - tol) &&
      latest.close >= refLow &&
      hasLowerRejection &&
      !isLightBearPullback;
    const piercedAboveThenReclaimed = recent3.some(b => (b.high ?? b.close) > refHigh + tol) &&
      latest.close <= refHigh &&
      hasUpperRejection &&
      !isLightBullPullback;

    // Two-sided sweep over the rolling window (V14-014)
    const anyLowerSweepReclaim = recent.some((b, idx) =>
      idx >= 2 && (b.low ?? b.close) < refLow - tol && recent.slice(idx).some(x => x.close >= refLow)
    );
    const anyUpperSweepReclaim = recent.some((b, idx) =>
      idx >= 2 && (b.high ?? b.close) > refHigh + tol && recent.slice(idx).some(x => x.close <= refHigh)
    );

    if (piercedBelowThenReclaimed) {
      states.push(BEHAVIOR_STATES.FAILED_BREAKDOWN);
      evidence.push(`SWEEP_BELOW_${refLow.toFixed(1)}_RECLAIMED_AT_${latest.close.toFixed(1)}`);
      invalidation.push(`ACCEPTANCE_BELOW_${(refLow - 0.8).toFixed(1)}`);
    }
    if (piercedAboveThenReclaimed) {
      states.push(BEHAVIOR_STATES.FAILED_BREAKOUT);
      evidence.push(`SWEEP_ABOVE_${refHigh.toFixed(1)}_RECLAIMED_AT_${latest.close.toFixed(1)}`);
      invalidation.push(`ACCEPTANCE_ABOVE_${(refHigh + 0.8).toFixed(1)}`);
    }
    if (anyLowerSweepReclaim && anyUpperSweepReclaim) {
      states.push(BEHAVIOR_STATES.TWO_SIDED_SWEEP);
      evidence.push(`BOTH_EDGES_SWEPT_AND_RECLAIMED(${refLow.toFixed(1)}..${refHigh.toFixed(1)})`);
    }

    // Directional Acceptance (V14-011): >= 2 consecutive closed bars holding strictly outside range
    const lastN = recent.slice(-this.cfg.acceptanceMinBars);
    const acceptedUp = lastN.length >= this.cfg.acceptanceMinBars &&
      lastN.every(b => b.close > refHigh + tol) &&
      (!aggressorKnown || delta >= 0);
    const acceptedDown = lastN.length >= this.cfg.acceptanceMinBars &&
      lastN.every(b => b.close < refLow - tol) &&
      (!aggressorKnown || delta <= 0);

    if (acceptedUp && !piercedAboveThenReclaimed) {
      states.push(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_UP);
      evidence.push(`ACCEPTED_${lastN.length}_BARS_ABOVE_${refHigh.toFixed(1)}`);
    }
    if (acceptedDown && !piercedBelowThenReclaimed) {
      states.push(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_DOWN);
      evidence.push(`ACCEPTED_${lastN.length}_BARS_BELOW_${refLow.toFixed(1)}`);
    }

    // ── 5. SOFT TRAP RISK SCORES (0..1) + STAGES (NEVER HARD VETO!)
    let shortTrapRisk = 0.05;
    if (states.includes(BEHAVIOR_STATES.FAILED_BREAKDOWN)) shortTrapRisk += 0.45;
    if (states.includes(BEHAVIOR_STATES.POSSIBLE_SELL_ABSORPTION)) {
      shortTrapRisk += bidReplenished ? 0.45 : 0.30;
    }
    if (states.includes(BEHAVIOR_STATES.SELLER_EXHAUSTION)) shortTrapRisk += 0.28;
    if (liquidityMap?.nearestAbove && liquidityMap.nearestAbove.distance_points <= 4.0) {
      shortTrapRisk += 0.14;
      evidence.push(`OVERHEAD_LIQUIDITY_POOL_NEAR_${liquidityMap.nearestAbove.lower_price}`);
    }
    if (states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_DOWN)) {
      shortTrapRisk = Math.max(0.05, shortTrapRisk - 0.35);
    }

    let longTrapRisk = 0.05;
    if (states.includes(BEHAVIOR_STATES.FAILED_BREAKOUT)) longTrapRisk += 0.45;
    if (states.includes(BEHAVIOR_STATES.POSSIBLE_BUY_ABSORPTION)) {
      longTrapRisk += askReplenished ? 0.45 : 0.30;
    }
    if (states.includes(BEHAVIOR_STATES.BUYER_EXHAUSTION)) longTrapRisk += 0.28;
    if (liquidityMap?.nearestBelow && liquidityMap.nearestBelow.distance_points <= 4.0) {
      longTrapRisk += 0.14;
      evidence.push(`UNDERNEATH_LIQUIDITY_POOL_NEAR_${liquidityMap.nearestBelow.upper_price}`);
    }
    if (states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_UP)) {
      longTrapRisk = Math.max(0.05, longTrapRisk - 0.35);
    }

    let twoSidedRisk = 0.05;
    if (states.includes(BEHAVIOR_STATES.TWO_SIDED_SWEEP)) twoSidedRisk += 0.65;
    if (states.includes(BEHAVIOR_STATES.FAILED_BREAKDOWN) || states.includes(BEHAVIOR_STATES.FAILED_BREAKOUT)) {
      twoSidedRisk += 0.20;
    }
    if (states.includes(BEHAVIOR_STATES.LIQUIDITY_VACUUM)) twoSidedRisk += 0.15;

    shortTrapRisk = round2(clamp(shortTrapRisk, 0, 0.98));
    longTrapRisk = round2(clamp(longTrapRisk, 0, 0.98));
    twoSidedRisk = round2(clamp(twoSidedRisk, 0, 0.98));

    const shortTrapStage = states.includes(BEHAVIOR_STATES.FAILED_BREAKDOWN) && shortTrapRisk >= 0.60
      ? 'DEVELOPING_SETUP'
      : (shortTrapRisk >= 0.35 ? 'WARNING' : 'NONE');
    const longTrapStage = states.includes(BEHAVIOR_STATES.FAILED_BREAKOUT) && longTrapRisk >= 0.60
      ? 'DEVELOPING_SETUP'
      : (longTrapRisk >= 0.35 ? 'WARNING' : 'NONE');

    return {
      states: Array.from(new Set(states)),
      evidence: Array.from(new Set(evidence)),
      short_trap_risk: shortTrapRisk,
      long_trap_risk: longTrapRisk,
      two_sided_sweep_risk: twoSidedRisk,
      short_trap_stage: shortTrapStage,
      long_trap_stage: longTrapStage,
      confidence: round2(clamp(confidence, 0.15, 0.92)),
      depthUsed: depthAvailable,
      aggressorUsed: aggressorKnown,
      dynamicThresholds: {
        absorptionVolThreshold: dynamicSellAbsorptionMin,
        thinBookDepthThreshold: dynamicThinBookThreshold,
        volP80: volP80 !== null ? Math.round(volP80) : null,
        depthP20: depthP20 !== null ? Math.round(depthP20) : null,
      },
      invalidation: Array.from(new Set(invalidation)),
    };
  }
}

module.exports = {
  BehaviorTrapRadar,
  BEHAVIOR_STATES,
  computePercentile,
};
