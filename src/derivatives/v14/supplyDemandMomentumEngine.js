/**
 * PROJECT 99 — V15.1: Module D — Evidence-Based Supply/Demand & Momentum Fusion Engine
 * Replaces rigid/mechanical rules with continuous multi-source market evidence:
 *   1. Resting Supply/Demand (VPS Orderbook top-3 + total bid/ask depth + replenishment)
 *   2. Active Aggressor Flow (SSI matched buy/sell imbalance + delta + flow rate trend)
 *   3. Technical Momentum & Divergence (strictly causal RSI-14, MACD 12/26/9, histogram slope, RSI/MACD divergence)
 *   4. Price-Volume Thrust (volume-weighted Close Location Value — always available even in OHLCV-only fallback)
 *
 * Key Epistemic Invariants:
 * - 100% strictly causal (only inspects closed bars & current snapshot up to decisionTs; zero look-ahead).
 * - Automatically redistributes weights when SSI or VPS feeds are missing/stale and flags `dataCoverage` honestly.
 * - Produces continuous dominance (-1..+1), counter-trend evidence (0..100), and trend-flag quality (0..100)
 *   so the engine adapts dynamically to Low-Liq, Big Long/Short, 10pt Two-Way Sweeps, and 15-25pt Wide Ranges.
 */

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function round2(n) {
  return Number(Number(n).toFixed(2));
}

function computeEmaSeries(values, period) {
  if (!Array.isArray(values) || values.length === 0) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

/**
 * Computes strictly causal Wilder RSI(14) series over closed bar closes.
 */
function computeRsiSeries(closes, period = 14) {
  const n = closes.length;
  if (n < 2) return closes.map(() => 50);
  const effectivePeriod = Math.min(period, Math.max(2, n - 1));
  const out = new Array(n).fill(50);

  const toRsi = (g, l) => {
    if (l === 0 && g === 0) return 50;
    if (l === 0) return 100;
    const rs = g / l;
    return 100 - (100 / (1 + rs));
  };

  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= effectivePeriod; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) avgGain += diff;
    else avgLoss += Math.abs(diff);
    // Warmup causal RSI so early-session peaks have real momentum readings instead of flat 50
    out[i] = round2(toRsi(avgGain / i, avgLoss / i));
  }
  avgGain /= effectivePeriod;
  avgLoss /= effectivePeriod;

  out[effectivePeriod] = round2(toRsi(avgGain, avgLoss));
  for (let i = effectivePeriod + 1; i < n; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = ((avgGain * (effectivePeriod - 1)) + gain) / effectivePeriod;
    avgLoss = ((avgLoss * (effectivePeriod - 1)) + loss) / effectivePeriod;
    out[i] = round2(toRsi(avgGain, avgLoss));
  }
  return out;
}

/**
 * Computes strictly causal MACD(12, 26, 9) series over closed bar closes.
 */
function computeMacdSeries(closes, fast = 12, slow = 26, signalPeriod = 9) {
  if (!Array.isArray(closes) || closes.length < 2) {
    return { macd: 0, signal: 0, histogram: 0, prevHistogram: 0, histSlope: 0, cross: 'NONE', series: [] };
  }
  const emaFast = computeEmaSeries(closes, fast);
  const emaSlow = computeEmaSeries(closes, slow);
  const macdLine = closes.map((_, i) => emaFast[i] - emaSlow[i]);
  const signalLine = computeEmaSeries(macdLine, signalPeriod);
  const histLine = macdLine.map((m, i) => m - signalLine[i]);

  const last = closes.length - 1;
  const prev = Math.max(0, last - 1);
  const prev2 = Math.max(0, last - 2);
  const curMacd = round2(macdLine[last]);
  const curSig = round2(signalLine[last]);
  const curHist = round2(histLine[last]);
  const prevHist = round2(histLine[prev]);
  const prev2Hist = round2(histLine[prev2]);

  const histSlope = round2((curHist - prev2Hist) / 2);
  let cross = 'NONE';
  if (macdLine[prev] <= signalLine[prev] && macdLine[last] > signalLine[last]) {
    cross = 'BULL_CROSS';
  } else if (macdLine[prev] >= signalLine[prev] && macdLine[last] < signalLine[last]) {
    cross = 'BEAR_CROSS';
  }

  return {
    macd: curMacd,
    signal: curSig,
    histogram: curHist,
    prevHistogram: prevHist,
    histSlope,
    cross,
    histSeries: histLine,
  };
}

/**
 * Strictly causal divergence detector comparing two completed rolling halves
 * (prior half vs recent half) without looking into future bars.
 */
function detectCausalDivergence(bars, rsiSeries, histSeries) {
  const n = bars.length;
  if (n < 12) {
    return { type: 'NONE', strength: 0, reasons: [] };
  }
  const winLen = Math.min(24, n);
  const start = n - winLen;
  const mid = start + Math.floor(winLen / 2);

  let priorMaxHigh = -Infinity;
  let priorMaxIdx = start;
  let priorMinLow = Infinity;
  let priorMinIdx = start;
  for (let i = start; i < mid; i++) {
    const h = Number(bars[i].high ?? bars[i].close);
    const l = Number(bars[i].low ?? bars[i].close);
    if (h > priorMaxHigh) { priorMaxHigh = h; priorMaxIdx = i; }
    if (l < priorMinLow) { priorMinLow = l; priorMinIdx = i; }
  }

  let recentMaxHigh = -Infinity;
  let recentMaxIdx = mid;
  let recentMinLow = Infinity;
  let recentMinIdx = mid;
  for (let i = mid; i < n; i++) {
    const h = Number(bars[i].high ?? bars[i].close);
    const l = Number(bars[i].low ?? bars[i].close);
    if (h > recentMaxHigh) { recentMaxHigh = h; recentMaxIdx = i; }
    if (l < recentMinLow) { recentMinLow = l; recentMinIdx = i; }
  }

  const reasons = [];
  let bearStrength = 0;
  let bullStrength = 0;

  // Bearish divergence: requires a real pullback trough (>= 1.5pt) between the two highs so a straight 1-way rally never triggers false divergence
  const nearRecentHigh = (recentMaxHigh - Number(bars[n - 1].close)) <= 3.5;
  let troughBetweenHighs = Infinity;
  for (let i = priorMaxIdx + 1; i < recentMaxIdx; i++) {
    const l = Number(bars[i].low ?? bars[i].close);
    if (l < troughBetweenHighs) troughBetweenHighs = l;
  }
  const hasRealPullbackBetweenHighs = Number.isFinite(troughBetweenHighs) && (priorMaxHigh - troughBetweenHighs) >= 1.5;

  if (recentMaxHigh >= priorMaxHigh + 0.3 && nearRecentHigh && hasRealPullbackBetweenHighs) {
    const rsiDrop = rsiSeries[priorMaxIdx] - rsiSeries[recentMaxIdx];
    const histDrop = histSeries[priorMaxIdx] - histSeries[recentMaxIdx];
    if (rsiDrop >= 3.5 && rsiSeries[priorMaxIdx] >= 58) {
      bearStrength += clamp(rsiDrop / 15, 0.35, 0.7);
      reasons.push(`RSI_BEARISH_DIVERGENCE(${rsiSeries[priorMaxIdx].toFixed(0)}->${rsiSeries[recentMaxIdx].toFixed(0)})`);
    }
    if (histDrop >= 0.08 && histSeries[priorMaxIdx] > 0 && rsiDrop >= 0) {
      bearStrength += 0.35;
      reasons.push('MACD_HIST_BEARISH_DIVERGENCE');
    }
  }

  // Bullish divergence: requires a real bounce peak (>= 1.5pt) between the two lows so a straight 1-way selloff never triggers false divergence
  const nearRecentLow = (Number(bars[n - 1].close) - recentMinLow) <= 3.5;
  let peakBetweenLows = -Infinity;
  for (let i = priorMinIdx + 1; i < recentMinIdx; i++) {
    const h = Number(bars[i].high ?? bars[i].close);
    if (h > peakBetweenLows) peakBetweenLows = h;
  }
  const hasRealBounceBetweenLows = Number.isFinite(peakBetweenLows) && (peakBetweenLows - priorMinLow) >= 1.5;

  if (recentMinLow <= priorMinLow - 0.3 && nearRecentLow && hasRealBounceBetweenLows) {
    const rsiRise = rsiSeries[recentMinIdx] - rsiSeries[priorMinIdx];
    const histRise = histSeries[recentMinIdx] - histSeries[priorMinIdx];
    if (rsiRise >= 3.5 && rsiSeries[priorMinIdx] <= 42) {
      bullStrength += clamp(rsiRise / 15, 0.35, 0.7);
      reasons.push(`RSI_BULLISH_DIVERGENCE(${rsiSeries[priorMinIdx].toFixed(0)}->${rsiSeries[recentMinIdx].toFixed(0)})`);
    }
    if (histRise >= 0.08 && histSeries[priorMinIdx] < 0 && rsiRise >= 0) {
      bullStrength += 0.35;
      reasons.push('MACD_HIST_BULLISH_DIVERGENCE');
    }
  }

  bearStrength = round2(clamp(bearStrength, 0, 1));
  bullStrength = round2(clamp(bullStrength, 0, 1));

  if (bearStrength > bullStrength && bearStrength >= 0.35) {
    return { type: 'BEARISH', strength: bearStrength, reasons };
  }
  if (bullStrength > bearStrength && bullStrength >= 0.35) {
    return { type: 'BULLISH', strength: bullStrength, reasons };
  }
  return { type: 'NONE', strength: 0, reasons: [] };
}

class SupplyDemandMomentumEngine {
  constructor(options = {}) {
    this.cfg = {
      rsiPeriod: 14,
      macdFast: 12,
      macdSlow: 26,
      macdSignal: 9,
      clvBars: 5,
      ...(options.config || {}),
    };
  }

  /**
   * Analyzes resting orderbook, active aggressor flow, RSI, MACD, divergence,
   * and volume-weighted thrust into a unified, non-mechanical evidence profile.
   */
  analyze({
    bars = [],
    flow = null,
    orderbook = null,
    behaviorRadar = null,
    dataQuality = {},
  } = {}) {
    const validBars = Array.isArray(bars) ? bars.filter(b => Number.isFinite(Number(b?.close))) : [];
    if (validBars.length < 3) {
      return this._emptyResult();
    }

    const closes = validBars.map(b => Number(b.close));
    const rsiSeries = computeRsiSeries(closes, this.cfg.rsiPeriod);
    const rsi = rsiSeries[rsiSeries.length - 1];
    const rsiPrev = rsiSeries[Math.max(0, rsiSeries.length - 2)];
    const macdInfo = computeMacdSeries(closes, this.cfg.macdFast, this.cfg.macdSlow, this.cfg.macdSignal);
    const divergence = detectCausalDivergence(validBars, rsiSeries, macdInfo.histSeries);

    // 1. Technical Momentum Score (-1 .. +1)
    const rsiNorm = clamp((rsi - 50) / 30, -1, 1);
    const macdNorm = clamp((macdInfo.histogram * 2.5) + (macdInfo.histSlope * 4.0), -1, 1);
    const macdTrendSign = macdInfo.macd > macdInfo.signal ? 0.25 : (macdInfo.macd < macdInfo.signal ? -0.25 : 0);
    const momentumScore = round2(clamp(rsiNorm * 0.45 + macdNorm * 0.40 + macdTrendSign, -1, 1));

    // 2. Price-Volume Thrust / CLV Score (-1 .. +1, always available from closed bars)
    const tailClv = validBars.slice(-this.cfg.clvBars);
    let clvNum = 0;
    let clvDen = 0;
    for (const b of tailClv) {
      const hi = Number(b.high ?? b.close);
      const lo = Number(b.low ?? b.close);
      const c = Number(b.close);
      const v = Math.max(1, Number(b.volume || 1));
      const rng = Math.max(0.1, hi - lo);
      const clv = ((c - lo) - (hi - c)) / rng; // -1..+1
      clvNum += clv * v;
      clvDen += v;
    }
    const priceVolumeScore = round2(clvDen > 0 ? clamp(clvNum / clvDen, -1, 1) : 0);

    // 3. SSI Active Aggressor Dominance (-1 .. +1, only when aggressorKnown === true)
    const aggressorAvailable = Boolean(
      flow &&
      flow.aggressorKnown !== false &&
      dataQuality.hasAggressor !== false &&
      (Number.isFinite(flow.aggressiveBuyVol) || Number.isFinite(flow.aggressiveSellVol)) &&
      ((Number(flow.aggressiveBuyVol || 0) + Number(flow.aggressiveSellVol || 0)) > 0)
    );
    let aggressorImbalance = 0;
    let aggressorDelta = 0;
    let aggressorDominant = 'UNKNOWN';
    if (aggressorAvailable) {
      const buyVol = Math.max(0, Number(flow.aggressiveBuyVol || 0));
      const sellVol = Math.max(0, Number(flow.aggressiveSellVol || 0));
      const tot = buyVol + sellVol;
      aggressorDelta = Number.isFinite(flow.delta) ? Number(flow.delta) : (buyVol - sellVol);
      aggressorImbalance = round2(clamp((buyVol - sellVol) / tot, -1, 1));
      if (flow.buyRateTrend === 'RISING' && aggressorImbalance > 0) aggressorImbalance = round2(clamp(aggressorImbalance + 0.12, -1, 1));
      if (flow.sellRateTrend === 'RISING' && aggressorImbalance < 0) aggressorImbalance = round2(clamp(aggressorImbalance - 0.12, -1, 1));
      if (flow.sellRateTrend === 'DECLINING' && aggressorImbalance < 0) aggressorImbalance = round2(aggressorImbalance * 0.65);
      if (flow.buyRateTrend === 'DECLINING' && aggressorImbalance > 0) aggressorImbalance = round2(aggressorImbalance * 0.65);
      aggressorDominant = aggressorImbalance >= 0.15 ? 'BUYERS' : (aggressorImbalance <= -0.15 ? 'SELLERS' : 'BALANCED');
    }

    // 4. VPS Resting Orderbook Imbalance (-1 .. +1, only when fresh & non-stale)
    const orderbookAvailable = Boolean(
      orderbook &&
      orderbook.fresh !== false &&
      dataQuality.hasOrderBook !== false &&
      dataQuality.depthStale !== true &&
      (Number(orderbook.totalBidDepth || 0) + Number(orderbook.totalAskDepth || 0)) > 0
    );
    let bookImbalance = 0;
    const bidReplenished = orderbookAvailable && Boolean(orderbook.bidReplenished);
    const askReplenished = orderbookAvailable && Boolean(orderbook.askReplenished);
    if (orderbookAvailable) {
      const bidD = Math.max(0, Number(orderbook.totalBidDepth || 0));
      const askD = Math.max(0, Number(orderbook.totalAskDepth || 0));
      const totD = bidD + askD;
      bookImbalance = round2(clamp((bidD - askD) / totD, -1, 1));
      if (bidReplenished) bookImbalance = round2(clamp(bookImbalance + 0.22, -1, 1));
      if (askReplenished) bookImbalance = round2(clamp(bookImbalance - 0.22, -1, 1));
      // Degrade resting book signal when spread is abnormally wide (thin book spoofing/vacuum risk)
      if (Number.isFinite(orderbook.spreadPts) && orderbook.spreadPts >= 0.6) {
        bookImbalance = round2(bookImbalance * 0.4);
      }
    }

    // 5. Adaptive Weight Redistribution across live available sources (NEVER invents missing feeds!)
    const activeSources = [
      { key: 'momentum', val: momentumScore, baseWeight: 0.25 },
      { key: 'priceVolume', val: priceVolumeScore, baseWeight: 0.15 },
    ];
    if (aggressorAvailable) {
      activeSources.push({ key: 'aggressor', val: aggressorImbalance, baseWeight: 0.38 });
    }
    if (orderbookAvailable) {
      activeSources.push({ key: 'orderbook', val: bookImbalance, baseWeight: 0.22 });
    }
    const weightSum = activeSources.reduce((s, x) => s + x.baseWeight, 0);
    const dominanceScore = round2(
      activeSources.reduce((s, x) => s + x.val * (x.baseWeight / weightSum), 0)
    );

    const dominantSide = dominanceScore >= 0.18
      ? 'BUYERS'
      : (dominanceScore <= -0.18 ? 'SELLERS' : 'BALANCED');

    // Classify continuous momentum state (doesn't flip to weakening on a single 0.3pt pause bar)
    let momentumState = 'NEUTRAL';
    if (macdInfo.macd >= macdInfo.signal && rsi >= 54) {
      momentumState = (macdInfo.histogram > 0 && macdInfo.histSlope >= -0.15 && divergence.type !== 'BEARISH')
        ? 'STRONG_BULL'
        : 'WEAKENING_BULL';
    } else if (macdInfo.macd <= macdInfo.signal && rsi <= 46) {
      momentumState = (macdInfo.histogram < 0 && macdInfo.histSlope <= 0.15 && divergence.type !== 'BULLISH')
        ? 'STRONG_BEAR'
        : 'WEAKENING_BEAR';
    }

    // 6. Counter-Trend Evidence Score (0..100 for LONG and SHORT) — evidence-driven, NEVER mechanical!
    const behaviorStates = Array.isArray(behaviorRadar?.states) ? behaviorRadar.states : [];
    const computeCounterTrendEvidence = (targetSide) => {
      const wantLong = targetSide === 'LONG';
      let pts = 0;
      const reasons = [];

      // (a) RSI/MACD Divergence (0..28)
      if ((wantLong && divergence.type === 'BULLISH') || (!wantLong && divergence.type === 'BEARISH')) {
        pts += Math.round(16 + divergence.strength * 14);
        reasons.push(...divergence.reasons);
      }

      // (b) MACD cross / histogram turning in target direction (0..22)
      if ((wantLong && macdInfo.cross === 'BULL_CROSS') || (!wantLong && macdInfo.cross === 'BEAR_CROSS')) {
        pts += 22;
        reasons.push(`MACD_${macdInfo.cross}`);
      } else if ((wantLong && macdInfo.histSlope > 0.04) || (!wantLong && macdInfo.histSlope < -0.04)) {
        pts += 12;
        reasons.push(wantLong ? 'MACD_HIST_TURNING_UP' : 'MACD_HIST_TURNING_DOWN');
      }

      // (c) Active Aggressor flow flipped to target side (0..24)
      if (aggressorAvailable) {
        if ((wantLong && aggressorImbalance >= 0.22) || (!wantLong && aggressorImbalance <= -0.22)) {
          pts += 24;
          reasons.push(wantLong ? 'AGGRESSOR_BUYERS_TOOK_OVER' : 'AGGRESSOR_SELLERS_TOOK_OVER');
        } else if ((wantLong && aggressorImbalance >= 0.08) || (!wantLong && aggressorImbalance <= -0.08)) {
          pts += 12;
        }
      }

      // (d) Resting Orderbook wall/replenishment supporting target side (0..18)
      if (orderbookAvailable) {
        if ((wantLong && (bidReplenished || bookImbalance >= 0.25)) || (!wantLong && (askReplenished || bookImbalance <= -0.25))) {
          pts += 18;
          reasons.push(wantLong ? 'ORDERBOOK_BID_ABSORPTION_WALL' : 'ORDERBOOK_ASK_SUPPLY_WALL');
        }
      }

      // (e) Structural trap / exhaustion / sweep reclaim from BehaviorRadar (0..25)
      if (wantLong) {
        if (behaviorStates.includes('FAILED_BREAKDOWN')) { pts += 20; reasons.push('FAILED_BREAKDOWN'); }
        if (behaviorStates.includes('POSSIBLE_SELL_ABSORPTION') || behaviorStates.includes('SELLER_EXHAUSTION')) {
          pts += 12;
          reasons.push('SELL_PRESSURE_FADING');
        }
      } else {
        if (behaviorStates.includes('FAILED_BREAKOUT')) { pts += 20; reasons.push('FAILED_BREAKOUT'); }
        if (behaviorStates.includes('POSSIBLE_BUY_ABSORPTION') || behaviorStates.includes('BUYER_EXHAUSTION')) {
          pts += 12;
          reasons.push('BUY_PRESSURE_FADING');
        }
      }

      // Penalty if momentum & active flow are STILL roaring against targetSide (don't step in front of freight train!)
      if ((wantLong && dominanceScore <= -0.35) || (!wantLong && dominanceScore >= 0.35)) {
        pts -= 25;
        reasons.push(wantLong ? 'SELLERS_STILL_DOMINANT' : 'BUYERS_STILL_DOMINANT');
      }
      if ((wantLong && momentumState === 'STRONG_BEAR') || (!wantLong && momentumState === 'STRONG_BULL')) {
        pts -= 18;
      }

      return {
        score: Math.round(clamp(pts, 0, 100)),
        reasons: Array.from(new Set(reasons)),
      };
    };

    // 7. Trend Continuation Flag Quality (0..100) — catches Big Long/Short tight consolidations without chasing Marubozus!
    const computeContinuationFlag = (targetSide) => {
      const wantLong = targetSide === 'LONG';
      if (validBars.length < 8) return { score: 0, qualified: false, reasons: [] };

      const last4 = validBars.slice(-4);
      const prior4 = validBars.slice(-8, -4);
      const last4High = Math.max(...last4.map(b => Number(b.high ?? b.close)));
      const last4Low = Math.min(...last4.map(b => Number(b.low ?? b.close)));
      const flagWidth = last4High - last4Low;
      const priorMove = wantLong
        ? (Math.max(...prior4.map(b => Number(b.high ?? b.close))) - Math.min(...prior4.map(b => Number(b.low ?? b.close))))
        : (Math.max(...prior4.map(b => Number(b.high ?? b.close))) - Math.min(...prior4.map(b => Number(b.low ?? b.close))));
      const latest = last4[last4.length - 1];
      const latestBody = Math.abs(Number(latest.close) - Number(latest.open ?? latest.close));
      const latestAligned = wantLong
        ? Number(latest.close) > Number(latest.open ?? latest.close)
        : Number(latest.close) < Number(latest.open ?? latest.close);

      // Pause/compression check: prior 3 bars before latest had moderate/tight bodies (not a 6pt climax blowoff right now)
      const pauseBars = last4.slice(0, 3);
      const avgPauseBody = pauseBars.reduce((s, b) => s + Math.abs(Number(b.close) - Number(b.open ?? b.close)), 0) / pauseBars.length;
      const isTightFlag = flagWidth <= Math.max(4.5, priorMove * 0.65) && avgPauseBody <= 1.8 && latestBody <= 3.6;

      let score = 0;
      const reasons = [];
      if (isTightFlag && latestAligned) {
        score += 32;
        reasons.push('TIGHT_CONTINUATION_FLAG_PAUSE');
      }
      if ((wantLong && momentumState === 'STRONG_BULL') || (!wantLong && momentumState === 'STRONG_BEAR')) {
        score += 28;
        reasons.push(wantLong ? 'MACD_RSI_STRONG_BULL' : 'MACD_RSI_STRONG_BEAR');
      } else if (
        (wantLong && macdInfo.macd > macdInfo.signal && rsi >= 54 && divergence.type !== 'BEARISH') ||
        (!wantLong && macdInfo.macd < macdInfo.signal && rsi <= 46 && divergence.type !== 'BULLISH')
      ) {
        score += 22;
        reasons.push(wantLong ? 'MACD_RSI_BULL_FLAG_INTACT' : 'MACD_RSI_BEAR_FLAG_INTACT');
      }
      if ((wantLong && dominanceScore >= 0.28) || (!wantLong && dominanceScore <= -0.28)) {
        score += 24;
        reasons.push(wantLong ? 'BUYERS_DOMINANT_CONTINUATION' : 'SELLERS_DOMINANT_CONTINUATION');
      }
      if ((wantLong && rsi >= 52 && rsi <= 76) || (!wantLong && rsi <= 48 && rsi >= 24)) {
        score += 12;
      }
      // Opposing divergence kills continuation flag quality
      if ((wantLong && divergence.type === 'BEARISH') || (!wantLong && divergence.type === 'BULLISH')) {
        score -= 35;
        reasons.push('OPPOSING_DIVERGENCE_CANCELS_FLAG');
      }

      const finalScore = Math.round(clamp(score, 0, 100));
      return {
        score: finalScore,
        qualified: isTightFlag && latestAligned && finalScore >= 68,
        reasons: Array.from(new Set(reasons)),
      };
    };

    const counterLong = computeCounterTrendEvidence('LONG');
    const counterShort = computeCounterTrendEvidence('SHORT');
    const flagLong = computeContinuationFlag('LONG');
    const flagShort = computeContinuationFlag('SHORT');

    const dataCoverage = (aggressorAvailable && orderbookAvailable)
      ? 'FULL_L2_AGGRESSOR_OHLCV'
      : (aggressorAvailable ? 'AGGRESSOR_OHLCV' : (orderbookAvailable ? 'L2_OHLCV' : 'OHLCV_MOMENTUM_ONLY'));

    return {
      dominantSide,
      dominanceScore,
      momentumState,
      rsi,
      rsiSlope: round2(rsi - rsiPrev),
      macd: {
        macd: macdInfo.macd,
        signal: macdInfo.signal,
        histogram: macdInfo.histogram,
        prevHistogram: macdInfo.prevHistogram,
        histSlope: macdInfo.histSlope,
        cross: macdInfo.cross,
      },
      divergence,
      orderbookSummary: {
        available: orderbookAvailable,
        imbalance: bookImbalance,
        bidReplenished,
        askReplenished,
      },
      aggressorSummary: {
        available: aggressorAvailable,
        imbalance: aggressorImbalance,
        delta: aggressorDelta,
        dominantFlow: aggressorDominant,
      },
      priceVolumeScore,
      counterTrendEvidence: {
        LONG: counterLong,
        SHORT: counterShort,
      },
      continuationFlag: {
        LONG: flagLong,
        SHORT: flagShort,
      },
      dataCoverage,
    };
  }

  _emptyResult() {
    return {
      dominantSide: 'BALANCED',
      dominanceScore: 0,
      momentumState: 'NEUTRAL',
      rsi: 50,
      rsiSlope: 0,
      macd: { macd: 0, signal: 0, histogram: 0, prevHistogram: 0, histSlope: 0, cross: 'NONE' },
      divergence: { type: 'NONE', strength: 0, reasons: [] },
      orderbookSummary: { available: false, imbalance: 0, bidReplenished: false, askReplenished: false },
      aggressorSummary: { available: false, imbalance: 0, delta: 0, dominantFlow: 'UNKNOWN' },
      priceVolumeScore: 0,
      counterTrendEvidence: {
        LONG: { score: 0, reasons: [] },
        SHORT: { score: 0, reasons: [] },
      },
      continuationFlag: {
        LONG: { score: 0, qualified: false, reasons: [] },
        SHORT: { score: 0, qualified: false, reasons: [] },
      },
      dataCoverage: 'INSUFFICIENT_BARS',
    };
  }
}

module.exports = {
  SupplyDemandMomentumEngine,
  computeRsiSeries,
  computeMacdSeries,
  detectCausalDivergence,
};
