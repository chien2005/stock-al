/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🧭 VN30F V13 (Phase 4) — Multi-Dimensional Regime & Transition      ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Mutually exclusive primary regimes (R01–R10, R16) whose            ║
 * ║    probabilities sum cleanly to 1.000                                 ║
 * ║  • Separate overlapping context flags (R11–R15: compression,          ║
 * ║    expansion, liquidity vacuum, news shock, expiry/rollover)          ║
 * ║  • Hysteresis prevents tick-by-tick flip-flopping; fast safety        ║
 * ║    override for news shock / unknown chop (TC07–TC09, TC15, TC42)     ║
 * ║  • Regime changes NEVER disable independent hard risk limits          ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const PRIMARY_REGIMES = Object.freeze({
  R01_BIG_TREND_LONG: 'R01_BIG_TREND_LONG',
  R02_BIG_TREND_SHORT: 'R02_BIG_TREND_SHORT',
  R03_SLOW_TREND_LONG: 'R03_SLOW_TREND_LONG',
  R04_SLOW_TREND_SHORT: 'R04_SLOW_TREND_SHORT',
  R05_HEALTHY_SIDEWAY: 'R05_HEALTHY_SIDEWAY',
  R06_TWO_WAY_SWEEP: 'R06_TWO_WAY_SWEEP',
  R07_BULL_TRAP: 'R07_BULL_TRAP',
  R08_BEAR_TRAP: 'R08_BEAR_TRAP',
  R09_ACCUMULATION_CANDIDATE: 'R09_ACCUMULATION_CANDIDATE',
  R10_DISTRIBUTION_CANDIDATE: 'R10_DISTRIBUTION_CANDIDATE',
  R16_UNKNOWN_DANGER_CHOP: 'R16_UNKNOWN_DANGER_CHOP',
});

const ELIGIBLE_HYPOTHESIS = Object.freeze({
  [PRIMARY_REGIMES.R01_BIG_TREND_LONG]: 'TREND_CONTINUATION',
  [PRIMARY_REGIMES.R02_BIG_TREND_SHORT]: 'TREND_CONTINUATION',
  [PRIMARY_REGIMES.R03_SLOW_TREND_LONG]: 'PULLBACK',
  [PRIMARY_REGIMES.R04_SLOW_TREND_SHORT]: 'PULLBACK',
  [PRIMARY_REGIMES.R05_HEALTHY_SIDEWAY]: 'RANGE_TRADES',
  [PRIMARY_REGIMES.R06_TWO_WAY_SWEEP]: 'SWEEP_RECLAIM_OR_WAIT',
  [PRIMARY_REGIMES.R07_BULL_TRAP]: 'FAILED_BREAKOUT',
  [PRIMARY_REGIMES.R08_BEAR_TRAP]: 'FAILED_BREAKDOWN',
  [PRIMARY_REGIMES.R09_ACCUMULATION_CANDIDATE]: 'OBSERVE_ABSORPTION',
  [PRIMARY_REGIMES.R10_DISTRIBUTION_CANDIDATE]: 'OBSERVE_ABSORPTION',
  [PRIMARY_REGIMES.R16_UNKNOWN_DANGER_CHOP]: 'ABSTAIN',
});

const MODEL_VERSION = 'v13.4-regime-causal';

function normalizeProbabilities(rawWeights) {
  const keys = Object.keys(rawWeights);
  let sum = 0;
  for (const k of keys) {
    sum += Math.max(0, rawWeights[k] || 0);
  }
  const probs = {};
  if (sum <= 0) {
    for (const k of keys) probs[k] = 0;
    probs[PRIMARY_REGIMES.R16_UNKNOWN_DANGER_CHOP] = 1.0;
    return probs;
  }
  let running = 0;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (i === keys.length - 1) {
      probs[k] = Number(Math.max(0, 1 - running).toFixed(4));
    } else {
      const p = Number((Math.max(0, rawWeights[k] || 0) / sum).toFixed(4));
      probs[k] = p;
      running += p;
    }
  }
  return probs;
}

class RegimeTransitionEngine {
  constructor(options = {}) {
    this.hysteresisCount = options.hysteresisCount ?? 2;
    this.minCertaintyThreshold = options.minCertaintyThreshold ?? 0.36;
    this.activeRegime = PRIMARY_REGIMES.R16_UNKNOWN_DANGER_CHOP;
    this._pendingRegime = null;
    this._pendingCount = 0;
    this.transitions = [];
  }

  reset() {
    this.activeRegime = PRIMARY_REGIMES.R16_UNKNOWN_DANGER_CHOP;
    this._pendingRegime = null;
    this._pendingCount = 0;
    this.transitions = [];
  }

  /**
   * Evaluates mutually exclusive primary regime probabilities + overlapping context flags causally.
   */
  evaluate({
    microFeatures = null,
    radar = null,
    newsShock = false,
    dataConfidence = 100,
    asOfMs = Date.now(),
  } = {}) {
    const mf = microFeatures || {};
    const w60 = mf.windows?.['60s'] || {};
    const w300 = mf.windows?.['300s'] || w60;
    const eff = mf.d12_sessionVolatility?.efficiencyRatio60s;
    const realizedVol = mf.d12_sessionVolatility?.realizedVol60s;
    const relVol = mf.d12_sessionVolatility?.relativeVolRatio;
    const broad = Boolean(mf.d09_breadthPillars?.broadAgreement);
    const conc = Boolean(mf.d09_breadthPillars?.concentrationFlag);
    const vac = Boolean(mf.d06_liquidityVacuum?.detected);
    const absCand = mf.d07_absorption?.candidate || 'NONE';
    const isExpiry = Boolean(mf.d11_oiExpiry?.isExpiryWeek || mf.d11_oiExpiry?.contractRolledOver);

    const priceDelta60 = Number.isFinite(w60.priceDelta) ? w60.priceDelta : null;
    const priceDelta300 = Number.isFinite(w300.priceDelta) ? w300.priceDelta : priceDelta60;

    // Overlapping context flags (R11–R15) — independent booleans!
    const contextFlags = {
      R11_VOLATILITY_COMPRESSION: Boolean(Number.isFinite(realizedVol) && realizedVol <= 0.25),
      R12_VOLATILITY_EXPANSION: Boolean(Number.isFinite(realizedVol) && realizedVol >= 1.2),
      R13_LIQUIDITY_VACUUM: vac,
      R14_NEWS_SHOCK: Boolean(newsShock),
      R15_EXPIRY_ROLLOVER: isExpiry,
    };

    // Unseen / invalid / news shock immediate defense (TC15, TC42)
    const missingCoreData = dataConfidence < 50 || (priceDelta60 === null && !radar?.valid);
    if (newsShock || missingCoreData) {
      const weights = {};
      for (const r of Object.values(PRIMARY_REGIMES)) weights[r] = 0;
      weights[PRIMARY_REGIMES.R16_UNKNOWN_DANGER_CHOP] = 100;
      const probabilities = normalizeProbabilities(weights);
      const transitioned = this._commitRegime(PRIMARY_REGIMES.R16_UNKNOWN_DANGER_CHOP, asOfMs, true, newsShock ? 'NEWS_SHOCK_DEFENSE' : 'INSUFFICIENT_OR_UNSEEN_DATA');
      return {
        asOfMs,
        modelVersion: MODEL_VERSION,
        activeRegime: this.activeRegime,
        candidateRegime: PRIMARY_REGIMES.R16_UNKNOWN_DANGER_CHOP,
        eligibleHypothesis: newsShock ? 'DEFENSE' : ELIGIBLE_HYPOTHESIS[this.activeRegime],
        probabilities,
        contextFlags,
        confidence: probabilities[this.activeRegime],
        transitionDetected: transitioned.changed,
        previousRegime: transitioned.previousRegime,
        fastOverride: true,
        hardRiskLimitsIntact: true,
      };
    }

    // Causal heuristic evidence scores for mutually exclusive primary regimes
    const weights = {
      [PRIMARY_REGIMES.R01_BIG_TREND_LONG]: 2,
      [PRIMARY_REGIMES.R02_BIG_TREND_SHORT]: 2,
      [PRIMARY_REGIMES.R03_SLOW_TREND_LONG]: 3,
      [PRIMARY_REGIMES.R04_SLOW_TREND_SHORT]: 3,
      [PRIMARY_REGIMES.R05_HEALTHY_SIDEWAY]: 5,
      [PRIMARY_REGIMES.R06_TWO_WAY_SWEEP]: 2,
      [PRIMARY_REGIMES.R07_BULL_TRAP]: 2,
      [PRIMARY_REGIMES.R08_BEAR_TRAP]: 2,
      [PRIMARY_REGIMES.R09_ACCUMULATION_CANDIDATE]: 2,
      [PRIMARY_REGIMES.R10_DISTRIBUTION_CANDIDATE]: 2,
      [PRIMARY_REGIMES.R16_UNKNOWN_DANGER_CHOP]: 4,
    };

    const move = priceDelta300 ?? priceDelta60 ?? 0;
    const strongEff = Number.isFinite(eff) && eff >= 0.55;
    const modEff = Number.isFinite(eff) && eff >= 0.35 && eff < 0.55;
    const lowEff = Number.isFinite(eff) && eff < 0.25;
    const highVol = Number.isFinite(relVol) && relVol >= 1.3;

    // Trend detection (TC07, TC08, TC09)
    if (move >= 3.5 && strongEff && (broad || highVol) && !radar?.twoWaySweepDetected) {
      weights[PRIMARY_REGIMES.R01_BIG_TREND_LONG] += 55 + (broad ? 15 : 0);
    } else if (move <= -3.5 && strongEff && (broad || highVol) && !radar?.twoWaySweepDetected) {
      weights[PRIMARY_REGIMES.R02_BIG_TREND_SHORT] += 55 + (broad ? 15 : 0);
    } else if (move >= 1.5 && (modEff || strongEff)) {
      weights[PRIMARY_REGIMES.R03_SLOW_TREND_LONG] += 35;
    } else if (move <= -1.5 && (modEff || strongEff)) {
      weights[PRIMARY_REGIMES.R04_SLOW_TREND_SHORT] += 35;
    }

    // Uptrend/Downtrend losing progress (TC09): previously in trend, now efficiency collapsed or absorption opposing
    const wasLongTrend = [PRIMARY_REGIMES.R01_BIG_TREND_LONG, PRIMARY_REGIMES.R03_SLOW_TREND_LONG].includes(this.activeRegime);
    const wasShortTrend = [PRIMARY_REGIMES.R02_BIG_TREND_SHORT, PRIMARY_REGIMES.R04_SLOW_TREND_SHORT].includes(this.activeRegime);
    if (wasLongTrend && (lowEff || Math.abs(move) < 0.8 || absCand === 'BUY_ABSORPTION_CANDIDATE')) {
      weights[PRIMARY_REGIMES.R10_DISTRIBUTION_CANDIDATE] += 32;
      weights[PRIMARY_REGIMES.R05_HEALTHY_SIDEWAY] += 18;
    }
    if (wasShortTrend && (lowEff || Math.abs(move) < 0.8 || absCand === 'SELL_ABSORPTION_CANDIDATE')) {
      weights[PRIMARY_REGIMES.R09_ACCUMULATION_CANDIDATE] += 32;
      weights[PRIMARY_REGIMES.R05_HEALTHY_SIDEWAY] += 18;
    }

    // Two-way sweep & traps from Radar
    if (radar?.repeatedWhipsaw) {
      weights[PRIMARY_REGIMES.R16_UNKNOWN_DANGER_CHOP] += 45;
      weights[PRIMARY_REGIMES.R06_TWO_WAY_SWEEP] += 30;
    } else if (radar?.twoWaySweepDetected) {
      weights[PRIMARY_REGIMES.R06_TWO_WAY_SWEEP] += 55;
    } else if (radar?.upperState === 'RECLAIM') {
      weights[PRIMARY_REGIMES.R07_BULL_TRAP] += 48;
    } else if (radar?.lowerState === 'RECLAIM') {
      weights[PRIMARY_REGIMES.R08_BEAR_TRAP] += 48;
    }

    // Absorption / Sideway
    if (absCand === 'SELL_ABSORPTION_CANDIDATE' && Math.abs(move) <= 1.2) {
      weights[PRIMARY_REGIMES.R09_ACCUMULATION_CANDIDATE] += 28;
    } else if (absCand === 'BUY_ABSORPTION_CANDIDATE' && Math.abs(move) <= 1.2) {
      weights[PRIMARY_REGIMES.R10_DISTRIBUTION_CANDIDATE] += 28;
    }
    if (Math.abs(move) < 1.5 && !lowEff && !radar?.twoWaySweepDetected) {
      weights[PRIMARY_REGIMES.R05_HEALTHY_SIDEWAY] += 30;
    }
    if (lowEff && conc) {
      weights[PRIMARY_REGIMES.R16_UNKNOWN_DANGER_CHOP] += 25;
    }

    const probabilities = normalizeProbabilities(weights);

    // Select top candidate; if top probability < minCertaintyThreshold -> abstain as R16_UNKNOWN_DANGER_CHOP (TC15!)
    let topRegime = PRIMARY_REGIMES.R16_UNKNOWN_DANGER_CHOP;
    let topProb = 0;
    for (const [r, p] of Object.entries(probabilities)) {
      if (p > topProb) {
        topProb = p;
        topRegime = r;
      }
    }
    const candidateRegime = topProb >= this.minCertaintyThreshold
      ? topRegime
      : PRIMARY_REGIMES.R16_UNKNOWN_DANGER_CHOP;

    const forceImmediate = candidateRegime === PRIMARY_REGIMES.R16_UNKNOWN_DANGER_CHOP && (radar?.repeatedWhipsaw || vac);
    const transitioned = this._commitRegime(candidateRegime, asOfMs, forceImmediate, 'CAUSAL_EVIDENCE');

    return {
      asOfMs,
      modelVersion: MODEL_VERSION,
      activeRegime: this.activeRegime,
      candidateRegime,
      eligibleHypothesis: ELIGIBLE_HYPOTHESIS[this.activeRegime],
      probabilities,
      contextFlags,
      confidence: Number(topProb.toFixed(4)),
      transitionDetected: transitioned.changed,
      previousRegime: transitioned.previousRegime,
      fastOverride: forceImmediate,
      hardRiskLimitsIntact: true,
    };
  }

  _commitRegime(candidateRegime, asOfMs, forceImmediate, reason) {
    const prev = this.activeRegime;
    if (candidateRegime === this.activeRegime) {
      this._pendingRegime = null;
      this._pendingCount = 0;
      return { changed: false, previousRegime: prev };
    }

    if (forceImmediate) {
      this.activeRegime = candidateRegime;
      this._pendingRegime = null;
      this._pendingCount = 0;
      this.transitions.push({ from: prev, to: candidateRegime, asOfMs, reason });
      return { changed: true, previousRegime: prev };
    }

    if (this._pendingRegime === candidateRegime) {
      this._pendingCount += 1;
    } else {
      this._pendingRegime = candidateRegime;
      this._pendingCount = 1;
    }

    if (this._pendingCount >= this.hysteresisCount) {
      this.activeRegime = candidateRegime;
      this._pendingRegime = null;
      this._pendingCount = 0;
      this.transitions.push({ from: prev, to: candidateRegime, asOfMs, reason });
      return { changed: true, previousRegime: prev };
    }

    return { changed: false, previousRegime: prev };
  }
}

module.exports = {
  RegimeTransitionEngine,
  PRIMARY_REGIMES,
  ELIGIBLE_HYPOTHESIS,
  normalizeProbabilities,
  MODEL_VERSION,
};
