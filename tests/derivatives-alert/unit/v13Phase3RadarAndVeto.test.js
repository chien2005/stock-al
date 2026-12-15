const test = require('node:test');
const assert = require('node:assert/strict');

const { DynamicLiquidityMap } = require('../../../src/derivatives/intelligence/dynamicLiquidityMap');
const { PredictiveLiquidityRadar, RADAR_STATES } = require('../../../src/derivatives/intelligence/predictiveLiquidityRadar');
const { TrapVetoEngine, VETO_VERDICTS } = require('../../../src/derivatives/decision/trapVetoEngine');

test('TC69: DynamicLiquidityMap swing pivots are strictly causal (invisible until rightBars close, zero look-ahead)', () => {
  const t0 = 1797300000000;
  const map = new DynamicLiquidityMap({ leftBars: 2, rightBars: 2 });

  // Bars 0..4: Bar 2 peaks at 1777.0 -> confirmed ONLY when Bar 4 closes at t0 + 5*60000!
  const bars = [
    { open: 1770, high: 1772.0, low: 1769.5, close: 1771.5, volume: 1000, closeTs: t0 + 60000 },
    { open: 1771.5, high: 1774.5, low: 1771.0, close: 1774.0, volume: 1200, closeTs: t0 + 120000 },
    { open: 1774.0, high: 1777.0, low: 1773.5, close: 1775.5, volume: 1800, closeTs: t0 + 180000 }, // Pivot bar i=2
    { open: 1775.5, high: 1776.0, low: 1773.0, close: 1773.5, volume: 1100, closeTs: t0 + 240000 }, // rightBar 1
    { open: 1773.5, high: 1774.0, low: 1771.5, close: 1772.0, volume: 950, closeTs: t0 + 300000 },  // rightBar 2 -> confirms i=2!
  ];

  for (const b of bars) map.ingestClosedBar(b);

  // Querying BEFORE bar 4 closed (at bar 2 or bar 3 closeTs) MUST NOT see the confirmed swing high!
  const zonesAtBar2 = map.getObservableZones(t0 + 180000).filter(z => z.type === 'CONFIRMED_SWING_HIGH');
  const zonesAtBar3 = map.getObservableZones(t0 + 240000).filter(z => z.type === 'CONFIRMED_SWING_HIGH');
  const zonesAtBar4 = map.getObservableZones(t0 + 300000).filter(z => z.type === 'CONFIRMED_SWING_HIGH');

  assert.equal(zonesAtBar2.length, 0, 'TC69: Swing high must NOT exist at pivot bar close');
  assert.equal(zonesAtBar3.length, 0, 'TC69: Swing high must NOT exist before rightBars complete');
  assert.equal(zonesAtBar4.length, 1, 'TC69: Swing high becomes observable strictly at rightBar confirmation closeTs');
  assert.equal(zonesAtBar4[0].center, 1777.0);
  assert.equal(zonesAtBar4[0].availableAt, t0 + 300000);
  assert.equal(zonesAtBar4[0].probableClusterOnly, true);
});

test('TC01, TC02, TC03, TC04: BEFORE-sweep lead time, Bull Trap, Bear Trap, and Two-Way Sweep (1765->1777.x->1763.9->1776)', () => {
  const t0 = 1797300000000;
  const map = new DynamicLiquidityMap();
  map.seedPriorSessionLevels({ pdh: 1777.0, pdl: 1764.0, asOfMs: t0, sessionDate: '2026-12-14' });

  const radar = new PredictiveLiquidityRadar({ approachDistancePts: 2.2, reclaimBufferPts: 0.5 });

  // 1. BEFORE upper sweep: price approaches 1775.8 with buy absorption + bearish CVD divergence -> high SweepRiskUp BEFORE breach!
  const beforeUp = radar.evaluate({
    price: 1775.8,
    asOfMs: t0 + 10000,
    liquidityMap: map,
    microFeatures: {
      d07_absorption: { candidate: 'BUY_ABSORPTION_CANDIDATE' },
      d05_cvd: { cvdDivergence: 'BEARISH_CVD_DIVERGENCE' },
    },
  });
  assert.equal(beforeUp.upperState, RADAR_STATES.APPROACH);
  assert.equal(beforeUp.scores.SweepRiskUp.scoreType, 'HEURISTIC_SCORE');
  assert.equal(beforeUp.scores.SweepRiskUp.calibratedProbability, null);
  assert.ok(beforeUp.scores.SweepRiskUp.score >= 65, 'Must raise BEFORE-sweep hazard score');

  // 2. DURING upper breach: price spikes to 1777.9 (above 1777.0 + 0.6 = 1777.6)
  const duringUp = radar.evaluate({ price: 1777.9, asOfMs: t0 + 40000, liquidityMap: map });
  assert.equal(duringUp.upperState, RADAR_STATES.BREACH);
  assert.equal(duringUp.twoWaySweepDetected, false);

  // 3. AFTER upper reclaim (TC01 Bull Trap): price drops back to 1776.2 <= 1776.5
  const afterUp = radar.evaluate({ price: 1776.2, asOfMs: t0 + 70000, liquidityMap: map });
  assert.equal(afterUp.upperState, RADAR_STATES.RECLAIM);
  assert.equal(afterUp.suggestedAction, 'PROPOSE_SHORT');
  assert.equal(afterUp.candidatePlaybook, 'SWEEP_RECLAIM');
  assert.equal(afterUp.recentSweeps.length, 1);
  assert.equal(afterUp.recentSweeps[0].leadTimeMs, 30000, 'Must record genuine BEFORE-breach lead time (30s)');
  assert.equal(afterUp.twoWaySweepDetected, false);

  // 4. Lower breach (1763.2 < 1764.0 - 0.6 = 1763.4) then reclaim to 1765.0 (TC02 Bear Trap + TC03 Two-Way Sweep!)
  const duringDown = radar.evaluate({ price: 1763.2, asOfMs: t0 + 150000, liquidityMap: map });
  assert.equal(duringDown.lowerState, RADAR_STATES.BREACH);

  const afterDown = radar.evaluate({ price: 1765.0, asOfMs: t0 + 190000, liquidityMap: map });
  assert.equal(afterDown.lowerState, RADAR_STATES.RECLAIM);
  assert.equal(afterDown.twoWaySweepDetected, true, 'TC03: Two-way sweep detected strictly AFTER both sweeps occur causally');
  assert.equal(afterDown.suggestedAction, 'PROPOSE_LONG');

  // TC04: Reverse order (lower sweep first, then upper sweep) works identically
  const revRadar = new PredictiveLiquidityRadar({ approachDistancePts: 2.2, reclaimBufferPts: 0.5 });
  revRadar.evaluate({ price: 1763.1, asOfMs: t0 + 10000, liquidityMap: map });
  revRadar.evaluate({ price: 1765.0, asOfMs: t0 + 30000, liquidityMap: map });
  revRadar.evaluate({ price: 1778.0, asOfMs: t0 + 60000, liquidityMap: map });
  const revBoth = revRadar.evaluate({ price: 1776.0, asOfMs: t0 + 90000, liquidityMap: map });
  assert.equal(revBoth.twoWaySweepDetected, true, 'TC04: Reverse lower->upper sequence supported');
});

test('TC05, TC06: Repeated whipsaw shifts to defensive WAIT; sustained breakout acceptance does NOT lock reversal permanently', () => {
  const t0 = 1797300000000;
  const map = new DynamicLiquidityMap();
  map.seedPriorSessionLevels({ pdh: 1777.0, pdl: 1764.0, asOfMs: t0 });
  const radar = new PredictiveLiquidityRadar({ acceptanceSustainedMs: 60000, acceptanceDistancePts: 1.5 });

  // 2 cycles of upper + lower sweep -> repeatedWhipsaw=true -> defensive WAIT (TC05)
  radar.evaluate({ price: 1778.0, asOfMs: t0 + 10000, liquidityMap: map });
  radar.evaluate({ price: 1776.0, asOfMs: t0 + 20000, liquidityMap: map });
  radar.evaluate({ price: 1763.0, asOfMs: t0 + 30000, liquidityMap: map });
  radar.evaluate({ price: 1765.0, asOfMs: t0 + 40000, liquidityMap: map });
  radar.evaluate({ price: 1778.2, asOfMs: t0 + 50000, liquidityMap: map });
  const whipsaw = radar.evaluate({ price: 1776.0, asOfMs: t0 + 60000, liquidityMap: map });
  assert.equal(whipsaw.repeatedWhipsaw, true);
  assert.equal(whipsaw.suggestedAction, 'WAIT');

  // TC06: Later genuine sustained breakout beyond 1777.6 + 1.5 = 1779.1 held for >= 60s -> ACCEPTANCE (not permanently locked to reversal!)
  radar.evaluate({ price: 1779.5, asOfMs: t0 + 100000, liquidityMap: map });
  const accepted = radar.evaluate({
    price: 1780.2,
    asOfMs: t0 + 170000,
    liquidityMap: map,
    microFeatures: {
      d09_breadthPillars: { broadAgreement: true, concentrationFlag: false },
      d12_sessionVolatility: { efficiencyRatio60s: 0.72 },
    },
  });
  assert.equal(accepted.upperState, RADAR_STATES.ACCEPTANCE);
  assert.ok(accepted.scores.BreakoutStrength.score >= 60);
});

test('TC14, TC23, TC33, TC34, TC63: Independent Trap Veto blocks chase/mid-range chop, never forces reversal on basis/CVD alone, logs full ledger', () => {
  const t0 = 1797300000000;
  const veto = new TrapVetoEngine();

  // 1. Chasing LONG breakout directly into high SweepRiskUp near upper barrier -> VETO
  const chaseVeto = veto.challenge({
    decisionId: 'DEC-1',
    candidate: { side: 'LONG', playbook: 'BREAKOUT_CONTINUATION', entryPrice: 1776.0, stopPrice: 1771.5 },
    radar: {
      repeatedWhipsaw: false,
      barriers: { distToUpper: 1.0, distToLower: 12.0, rangePos: 0.92 },
      scores: { SweepRiskUp: { score: 78 }, DataConfidence: { score: 95 } },
    },
    asOfMs: t0,
  });
  assert.equal(chaseVeto.allowed, false);
  assert.equal(chaseVeto.verdict, VETO_VERDICTS.VETO);
  assert.equal(chaseVeto.forcedReversal, false);
  assert.ok(chaseVeto.reasonCodes.includes('CHASE_INTO_SWEEP_HAZARD_VETO'));

  // 2. TC14: Noisy mid-range (rangePos=0.5, eff=0.15, room 3.0 / stop 4.5 = 0.67 < 1.0) -> WAIT
  const midVeto = veto.challenge({
    decisionId: 'DEC-2',
    candidate: { side: 'LONG', playbook: 'TREND_PULLBACK', entryPrice: 1770.5, stopPrice: 1766.0 },
    radar: {
      repeatedWhipsaw: false,
      barriers: { distToUpper: 3.0, distToLower: 3.0, rangePos: 0.50 },
      scores: { SweepRiskUp: { score: 30 }, DataConfidence: { score: 95 } },
    },
    microFeatures: { d12_sessionVolatility: { efficiencyRatio60s: 0.15 } },
    asOfMs: t0 + 5000,
  });
  assert.equal(midVeto.allowed, false);
  assert.equal(midVeto.verdict, VETO_VERDICTS.WAIT);
  assert.ok(midVeto.reasonCodes.includes('NOISY_MID_RANGE_NO_NET_EDGE'));

  // 3. TC23, TC33, TC34: Clean trend setup with large basis (+5.5) & CVD divergence -> ALLOW with audit warning, ZERO forced reversal!
  const allowClean = veto.challenge({
    decisionId: 'DEC-3',
    candidate: { side: 'LONG', playbook: 'TREND_PULLBACK', entryPrice: 1770.0, stopPrice: 1766.0 },
    radar: {
      repeatedWhipsaw: false,
      barriers: { distToUpper: 8.5, distToLower: 4.0, rangePos: 0.32 },
      scores: { SweepRiskUp: { score: 25 }, DataConfidence: { score: 95 } },
    },
    microFeatures: {
      d05_cvd: { cvdDivergence: 'BEARISH_CVD_DIVERGENCE' },
      d10_basisSpread: { basis: 5.5 },
      d12_sessionVolatility: { efficiencyRatio60s: 0.62 },
    },
    asOfMs: t0 + 10000,
  });
  assert.equal(allowClean.allowed, true);
  assert.equal(allowClean.verdict, VETO_VERDICTS.ALLOW);
  assert.equal(allowClean.forcedReversal, false);
  assert.ok(allowClean.contraryEvidence.some(e => e.includes('LARGE_BASIS')));
  assert.ok(allowClean.contraryEvidence.some(e => e.includes('NON_AUTOMATIC_REVERSAL')));

  // 4. TC63: Full ledger tracks all 3 accepted & vetoed decisions for opportunity cost auditing
  assert.equal(veto.getLedger().length, 3);
});
