/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🎯 VN30F V13 (Phase 4) — First-Passage Price Path & Calibration     ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Forecasts which barrier is reached first (upper/lower/neither),    ║
 * ║    strictly separated by horizon (never merges horizons)              ║
 * ║  • Immutable forecast snapshots stored in append-only ledger (TC32)   ║
 * ║  • Explicitly marks uncalibrated baseline as HEURISTIC_UNCALIBRATED   ║
 * ║  • Out-of-sample evaluator computes multi-class Brier Score, LogLoss, ║
 * ║    First-Hit Accuracy, Base Rate, Abstention & Ambiguous Tie rate     ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const { evaluateFirstPassageBarriers } = require('../backtest/v13ReplayEngine');

const MODEL_VERSION = 'v13.4-path-baseline';
const DEFAULT_HORIZONS_SEC = Object.freeze([30, 180, 900]);

function clampProb(p) {
  return Math.max(0.01, Math.min(0.98, p));
}

function normalizeThreeWay(u, l, n) {
  const sum = Math.max(1e-6, u + l + n);
  const pU = Number((u / sum).toFixed(4));
  const pL = Number((l / sum).toFixed(4));
  const pN = Number(Math.max(0, 1 - pU - pL).toFixed(4));
  return { upper: pU, lower: pL, neither: pN };
}

class PricePathEngine {
  constructor(options = {}) {
    this.modelVersion = options.modelVersion || MODEL_VERSION;
    this.calibrated = Boolean(options.calibrated);
    this.minDataConfidence = options.minDataConfidence ?? 60;
    this.maxLedgerSize = options.maxLedgerSize ?? 3000;
    this.forecastLedger = [];
    this._seq = 0;
  }

  /**
   * Produces an immutable first-passage forecast for a single explicit horizon.
   */
  forecastBarrierPath({
    instrumentId = 'UNKNOWN',
    price,
    upperBarrier,
    lowerBarrier,
    horizonSec = 900,
    microFeatures = null,
    radar = null,
    regime = null,
    dataConfidence = 100,
    asOfMs = Date.now(),
  } = {}) {
    this._seq += 1;
    const forecastId = `FP_${asOfMs}_${horizonSec}s_${this._seq}`;

    const validInputs = Number.isFinite(price) && price > 0 &&
      Number.isFinite(upperBarrier) && Number.isFinite(lowerBarrier) &&
      upperBarrier > price && lowerBarrier < price &&
      Number.isFinite(horizonSec) && horizonSec > 0;

    if (!validInputs || dataConfidence < this.minDataConfidence) {
      return this._record(Object.freeze({
        forecastId,
        instrumentId,
        asOfMs,
        price: Number.isFinite(price) ? price : null,
        horizonSec,
        upperBarrier: Number.isFinite(upperBarrier) ? upperBarrier : null,
        lowerBarrier: Number.isFinite(lowerBarrier) ? lowerBarrier : null,
        firstHit: null,
        abstain: true,
        reasonCode: !validInputs ? 'INVALID_BARRIER_GEOMETRY' : 'LOW_DATA_CONFIDENCE_ABSTAIN',
        uncertainty: 1.0,
        dataConfidence,
        calibrated: this.calibrated,
        modelStatus: this.calibrated ? 'CALIBRATED' : 'HEURISTIC_UNCALIBRATED',
        modelVersion: this.modelVersion,
      }));
    }

    const distUp = upperBarrier - price;
    const distDown = price - lowerBarrier;
    const mf = microFeatures || {};
    const vol60 = Math.max(0.4, mf.d12_sessionVolatility?.realizedVol60s ?? 1.0);
    const horizonScale = Math.sqrt(horizonSec / 60);
    const expectedDispersion = Math.max(1.5, vol60 * horizonScale * 1.4);

    // Distance-based baseline first-passage weights (closer barrier has higher baseline reachability)
    let wUp = Math.exp(-distUp / (expectedDispersion * 1.35));
    let wDown = Math.exp(-distDown / (expectedDispersion * 1.35));

    // Directional microstructure + regime tilt (bounded, never extreme 0 or 1!)
    const ofi60 = mf.d04_ofi?.ofi60s ?? 0;
    const cvd60 = mf.d05_cvd?.cvd60s ?? 0;
    const advRatio = mf.d09_breadthPillars?.advancingRatio ?? 0.5;

    let tilt = 0;
    if (ofi60 > 80) tilt += 0.12;
    else if (ofi60 < -80) tilt -= 0.12;
    if (cvd60 > 150) tilt += 0.14;
    else if (cvd60 < -150) tilt -= 0.14;
    if (advRatio >= 0.65) tilt += 0.15;
    else if (advRatio <= 0.35) tilt -= 0.15;

    if (regime?.activeRegime === 'R01_BIG_TREND_LONG') tilt += 0.18;
    else if (regime?.activeRegime === 'R02_BIG_TREND_SHORT') tilt -= 0.18;
    else if (radar?.upperState === 'RECLAIM') tilt -= 0.16;
    else if (radar?.lowerState === 'RECLAIM') tilt += 0.16;

    wUp = Math.max(0.05, wUp * (1 + Math.max(-0.45, Math.min(0.45, tilt))));
    wDown = Math.max(0.05, wDown * (1 - Math.max(-0.45, Math.min(0.45, tilt))));
    const maxReach = Math.min(0.92, Math.max(wUp, wDown));
    const wNeither = Math.max(0.08, (1 - maxReach) * 0.6);

    const firstHit = normalizeThreeWay(wUp, wDown, wNeither);
    const maxP = Math.max(firstHit.upper, firstHit.lower, firstHit.neither);
    const uncertainty = Number((1 - maxP).toFixed(3));
    const abstain = Boolean(
      regime?.activeRegime === 'R16_UNKNOWN_DANGER_CHOP' ||
      regime?.contextFlags?.R14_NEWS_SHOCK
    );

    const snapshot = Object.freeze({
      forecastId,
      instrumentId,
      asOfMs,
      price: Number(price.toFixed(1)),
      horizonSec,
      upperBarrier: Number(upperBarrier.toFixed(1)),
      lowerBarrier: Number(lowerBarrier.toFixed(1)),
      firstHit: Object.freeze(firstHit),
      expectedMfePts: Number((expectedDispersion * 0.85).toFixed(2)),
      expectedMaePts: Number((expectedDispersion * 0.65).toFixed(2)),
      uncertainty,
      abstain,
      reasonCode: abstain ? 'REGIME_ABSTAIN' : 'OK',
      dataConfidence,
      calibrated: this.calibrated,
      modelStatus: this.calibrated ? 'CALIBRATED' : 'HEURISTIC_UNCALIBRATED',
      modelVersion: this.modelVersion,
      action: abstain ? 'WAIT' : (firstHit.upper > firstHit.lower + 0.12 ? 'BIAS_UP' : (firstHit.lower > firstHit.upper + 0.12 ? 'BIAS_DOWN' : 'WAIT')),
    });

    return this._record(snapshot);
  }

  _record(snapshot) {
    this.forecastLedger.push(snapshot);
    if (this.forecastLedger.length > this.maxLedgerSize) {
      this.forecastLedger.shift();
    }
    return snapshot;
  }

  getLedger() {
    return this.forecastLedger.slice();
  }
}

/**
 * Evaluates a batch of immutable forecasts against future causal events.
 * Computes multi-class Brier Score, Log Loss, First-Hit Accuracy, Abstention & Ambiguous Tie rate.
 */
function evaluateForecastBatch(forecasts = [], futureEvents = []) {
  let total = 0;
  let abstained = 0;
  let ambiguous = 0;
  let evaluated = 0;
  let correct = 0;
  let brierSum = 0;
  let logLossSum = 0;
  const actualCounts = { UPPER_FIRST: 0, LOWER_FIRST: 0, NEITHER: 0 };

  for (const fc of forecasts) {
    total += 1;
    if (!fc || fc.abstain || !fc.firstHit) {
      abstained += 1;
      continue;
    }
    const res = evaluateFirstPassageBarriers(futureEvents, {
      startTs: fc.asOfMs,
      horizonMs: fc.horizonSec * 1000,
      upperBarrier: fc.upperBarrier,
      lowerBarrier: fc.lowerBarrier,
    });
    if (res.ambiguous || res.outcome === 'AMBIGUOUS_TIE_UNKNOWN') {
      ambiguous += 1;
      continue;
    }
    if (!['UPPER_FIRST', 'LOWER_FIRST', 'NEITHER'].includes(res.outcome)) continue;

    evaluated += 1;
    actualCounts[res.outcome] += 1;

    const yUp = res.outcome === 'UPPER_FIRST' ? 1 : 0;
    const yDown = res.outcome === 'LOWER_FIRST' ? 1 : 0;
    const yNone = res.outcome === 'NEITHER' ? 1 : 0;

    const pUp = clampProb(fc.firstHit.upper);
    const pDown = clampProb(fc.firstHit.lower);
    const pNone = clampProb(fc.firstHit.neither);

    brierSum += ((pUp - yUp) ** 2) + ((pDown - yDown) ** 2) + ((pNone - yNone) ** 2);
    const realizedProb = res.outcome === 'UPPER_FIRST' ? pUp : (res.outcome === 'LOWER_FIRST' ? pDown : pNone);
    logLossSum += -Math.log(realizedProb);

    const predicted = (pUp >= pDown && pUp >= pNone)
      ? 'UPPER_FIRST'
      : (pDown >= pUp && pDown >= pNone ? 'LOWER_FIRST' : 'NEITHER');
    if (predicted === res.outcome) correct += 1;
  }

  const baseRate = evaluated > 0
    ? Number((Math.max(actualCounts.UPPER_FIRST, actualCounts.LOWER_FIRST, actualCounts.NEITHER) / evaluated).toFixed(4))
    : null;

  return {
    totalForecasts: total,
    evaluated,
    abstained,
    ambiguousTies: ambiguous,
    abstentionCoverage: total > 0 ? Number((abstained / total).toFixed(4)) : 0,
    firstHitAccuracy: evaluated > 0 ? Number((correct / evaluated).toFixed(4)) : null,
    baseRate,
    brierScore: evaluated > 0 ? Number((brierSum / evaluated).toFixed(4)) : null,
    logLoss: evaluated > 0 ? Number((logLossSum / evaluated).toFixed(4)) : null,
  };
}

module.exports = {
  PricePathEngine,
  evaluateForecastBatch,
  DEFAULT_HORIZONS_SEC,
  MODEL_VERSION,
};
