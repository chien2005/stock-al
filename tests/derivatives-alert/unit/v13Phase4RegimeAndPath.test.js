const test = require('node:test');
const assert = require('node:assert/strict');

const { ConceptDriftDetector } = require('../../../src/derivatives/intelligence/conceptDriftDetector');
const { RegimeTransitionEngine, PRIMARY_REGIMES } = require('../../../src/derivatives/intelligence/regimeTransitionEngine');
const { PricePathEngine, evaluateForecastBatch } = require('../../../src/derivatives/intelligence/pricePathEngine');

test('TC07, TC08, TC09, TC15, TC42: RegimeTransitionEngine handles hysteresis, Range->BigTrend, momentum loss, unknown & news shock defense', () => {
  const t0 = 1797300000000;
  const engine = new RegimeTransitionEngine({ hysteresisCount: 2 });

  // 1. Healthy sideway (2 confirmations -> transitions cleanly from R16 to R05)
  const sidewayMicro = {
    windows: { '60s': { priceDelta: 0.4 }, '300s': { priceDelta: 0.5 } },
    d12_sessionVolatility: { efficiencyRatio60s: 0.40, realizedVol60s: 0.4, relativeVolRatio: 0.9 },
    d09_breadthPillars: { broadAgreement: false, concentrationFlag: false },
  };
  engine.evaluate({ microFeatures: sidewayMicro, asOfMs: t0 });
  const rSide = engine.evaluate({ microFeatures: sidewayMicro, asOfMs: t0 + 5000 });
  assert.equal(rSide.activeRegime, PRIMARY_REGIMES.R05_HEALTHY_SIDEWAY);

  // Sum of mutually exclusive primary probabilities MUST equal 1.000
  const probSum = Object.values(rSide.probabilities).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(probSum - 1.0) < 0.002, `Primary regime probabilities must sum to 1.0, got ${probSum}`);

  // 2. TC07: Range -> Big Trend Long (1 tick does NOT flip due to hysteresis; 2nd confirmation transitions!)
  const bigLongMicro = {
    windows: { '60s': { priceDelta: 3.8 }, '300s': { priceDelta: 6.2 } },
    d12_sessionVolatility: { efficiencyRatio60s: 0.78, realizedVol60s: 1.4, relativeVolRatio: 1.8 },
    d09_breadthPillars: { broadAgreement: true, concentrationFlag: false },
  };
  const step1Long = engine.evaluate({ microFeatures: bigLongMicro, asOfMs: t0 + 10000 });
  assert.equal(step1Long.activeRegime, PRIMARY_REGIMES.R05_HEALTHY_SIDEWAY, 'Hysteresis prevents 1-tick flip');
  const step2Long = engine.evaluate({ microFeatures: bigLongMicro, asOfMs: t0 + 15000 });
  assert.equal(step2Long.activeRegime, PRIMARY_REGIMES.R01_BIG_TREND_LONG);
  assert.equal(step2Long.transitionDetected, true);
  assert.equal(step2Long.contextFlags.R12_VOLATILITY_EXPANSION, true);

  // 3. TC09: Uptrend loses progress (low efficiency + opposing buy absorption -> transitions out of R01)
  const stalledMicro = {
    windows: { '60s': { priceDelta: 0.2 }, '300s': { priceDelta: 0.3 } },
    d07_absorption: { candidate: 'BUY_ABSORPTION_CANDIDATE' },
    d12_sessionVolatility: { efficiencyRatio60s: 0.14, realizedVol60s: 0.6, relativeVolRatio: 1.2 },
  };
  engine.evaluate({ microFeatures: stalledMicro, asOfMs: t0 + 20000 });
  const rStall = engine.evaluate({ microFeatures: stalledMicro, asOfMs: t0 + 25000 });
  assert.notEqual(rStall.activeRegime, PRIMARY_REGIMES.R01_BIG_TREND_LONG);
  assert.equal(rStall.activeRegime, PRIMARY_REGIMES.R10_DISTRIBUTION_CANDIDATE);

  // 4. TC08: Big Trend Short
  const bigShortMicro = {
    windows: { '60s': { priceDelta: -4.1 }, '300s': { priceDelta: -6.5 } },
    d12_sessionVolatility: { efficiencyRatio60s: 0.80, realizedVol60s: 1.5, relativeVolRatio: 1.9 },
    d09_breadthPillars: { broadAgreement: true, concentrationFlag: false },
  };
  engine.evaluate({ microFeatures: bigShortMicro, asOfMs: t0 + 30000 });
  const rShort = engine.evaluate({ microFeatures: bigShortMicro, asOfMs: t0 + 35000 });
  assert.equal(rShort.activeRegime, PRIMARY_REGIMES.R02_BIG_TREND_SHORT);

  // 5. TC42: Unexpected News Shock -> immediate fastOverride defense (never waits for hysteresis!)
  const rNews = engine.evaluate({ microFeatures: bigShortMicro, newsShock: true, asOfMs: t0 + 40000 });
  assert.equal(rNews.activeRegime, PRIMARY_REGIMES.R16_UNKNOWN_DANGER_CHOP);
  assert.equal(rNews.contextFlags.R14_NEWS_SHOCK, true);
  assert.equal(rNews.eligibleHypothesis, 'DEFENSE');
  assert.equal(rNews.fastOverride, true);
  assert.equal(rNews.hardRiskLimitsIntact, true);

  // 6. TC15: Low confidence / missing data -> abstains as R16_UNKNOWN_DANGER_CHOP
  const rUnknown = engine.evaluate({ microFeatures: null, dataConfidence: 20, asOfMs: t0 + 45000 });
  assert.equal(rUnknown.activeRegime, PRIMARY_REGIMES.R16_UNKNOWN_DANGER_CHOP);
  assert.equal(rUnknown.eligibleHypothesis, 'ABSTAIN');
});

test('TC57: ConceptDriftDetector detects playbook expectancy deterioration without mutating production weights', () => {
  const detector = new ConceptDriftDetector({ delta: 0.05, lambda: 4.0, minSamples: 8 });
  const t0 = 1797300000000;

  // Healthy baseline: 6 profitable outcomes (+2.0 pts)
  for (let i = 0; i < 6; i++) {
    const r = detector.observe('BREAKOUT_CONTINUATION', 2.0, t0 + i * 60000);
    assert.equal(r.driftDetected, false);
  }
  // Regime shifts -> 6 losing outcomes (-2.5 pts) -> Page-Hinkley triggers drift alert!
  let finalRes = null;
  for (let i = 0; i < 6; i++) {
    finalRes = detector.observe('BREAKOUT_CONTINUATION', -2.5, t0 + (6 + i) * 60000);
  }
  assert.equal(finalRes.driftDetected, true);
  assert.equal(finalRes.autoMutatedProduction, false, 'Drift detector must NEVER auto-mutate production weights');
  assert.equal(finalRes.recommendedAction, 'REDUCE_CONFIDENCE_AND_INVESTIGATE_OFFLINE_CHALLENGER');
});

test('TC32 & First-Passage Calibration: Pillar reversal refreshes immutable forecast ledger & batch evaluator computes Brier/LogLoss', () => {
  const t0 = 1797300000000;
  const pathEngine = new PricePathEngine();

  // 1. Bullish pillars & flow at 1770 (barriers 1777 / 1764) -> higher upper probability
  const fc1 = pathEngine.forecastBarrierPath({
    instrumentId: '41I1GC000',
    price: 1770.0,
    upperBarrier: 1777.0,
    lowerBarrier: 1764.0,
    horizonSec: 900,
    microFeatures: {
      d04_ofi: { ofi60s: 150 },
      d05_cvd: { cvd60s: 300 },
      d09_breadthPillars: { advancingRatio: 0.80 },
      d12_sessionVolatility: { realizedVol60s: 1.0 },
    },
    asOfMs: t0,
  });

  assert.equal(fc1.abstain, false);
  assert.equal(fc1.modelStatus, 'HEURISTIC_UNCALIBRATED');
  assert.equal(Object.isFrozen(fc1), true, 'Forecast snapshot must be immutable');
  const sum1 = fc1.firstHit.upper + fc1.firstHit.lower + fc1.firstHit.neither;
  assert.ok(Math.abs(sum1 - 1.0) < 0.002);
  assert.ok(fc1.firstHit.upper > fc1.firstHit.lower);

  // 2. TC32: Pillar suddenly reverses -> refreshed forecast shifts bias downward WITHOUT mutating fc1!
  const fc2 = pathEngine.forecastBarrierPath({
    instrumentId: '41I1GC000',
    price: 1770.0,
    upperBarrier: 1777.0,
    lowerBarrier: 1764.0,
    horizonSec: 900,
    microFeatures: {
      d04_ofi: { ofi60s: -180 },
      d05_cvd: { cvd60s: -320 },
      d09_breadthPillars: { advancingRatio: 0.20 },
      d12_sessionVolatility: { realizedVol60s: 1.0 },
    },
    asOfMs: t0 + 30000,
  });

  assert.ok(fc2.firstHit.lower > fc2.firstHit.upper, 'TC32: Sudden pillar reversal must refresh forecast downward');
  assert.ok(fc1.firstHit.upper > fc1.firstHit.lower, 'Prior forecast fc1 remains immutable in ledger');
  assert.equal(pathEngine.getLedger().length, 2);

  // 3. Batch evaluation against causal future events computes Brier Score, LogLoss, Accuracy & Base Rate
  const futureEvents = [
    { availableTs: t0 + 120000, payload: { lastPrice: 1763.5 }, isValid: true, isDuplicate: false },
  ];
  const evalMetrics = evaluateForecastBatch([fc1, fc2], futureEvents);
  assert.equal(evalMetrics.evaluated, 2);
  assert.equal(evalMetrics.firstHitAccuracy, 0.5);
  assert.ok(Number.isFinite(evalMetrics.brierScore) && evalMetrics.brierScore > 0);
  assert.ok(Number.isFinite(evalMetrics.logLoss) && evalMetrics.logLoss > 0);
  assert.equal(evalMetrics.baseRate, 1.0);
});
