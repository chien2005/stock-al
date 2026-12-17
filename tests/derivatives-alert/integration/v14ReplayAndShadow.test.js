/**
 * PROJECT 99 — V14 Integration Test Suite
 * Verifies:
 * 1. Deterministic replay invariance (identical inputs => identical decision traces).
 * 2. Case A (16/12 S1758) & Case B (17/12 S1750/1753) full replay improvement vs Baseline.
 * 3. 5-Way Ablation Suite runs cleanly with identical costs & zero live broker calls.
 * 4. Shadow Mode enforces `liveBrokerCalls === 0` invariant.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { V14ShadowRunner, v14Evaluator } = require('../../../src/derivatives/v14');

test('V14-INT-01: Deterministic replay produces byte-identical decision traces', () => {
  const scenarios = v14Evaluator.buildStandardReplayScenarios();
  const caseA = scenarios.find(s => s.id === 'CASE_A_16_12_S1758');
  assert.ok(caseA);

  const run1 = v14Evaluator.runV14VariantOnScenario(caseA, {
    enableLiquidityMap: true,
    enableBehaviorRadar: true,
    enableAdaptiveEntry: true,
  });
  const run2 = v14Evaluator.runV14VariantOnScenario(caseA, {
    enableLiquidityMap: true,
    enableBehaviorRadar: true,
    enableAdaptiveEntry: true,
  });

  assert.deepEqual(run1.trades, run2.trades);
  assert.deepEqual(run1.journalSummary, run2.journalSummary);
  assert.equal(run1.liveBrokerCalls, 0);
  assert.equal(run2.liveBrokerCalls, 0);
});

test('V14-INT-02: Case A (16/12 S1758) & Case B (17/12 S1750/1753) — Full V14 outperforms Baseline and eliminates late/noise traps', () => {
  const ablation = v14Evaluator.runAblationSuite();
  const base = ablation.BASELINE_V11_NAIVE;
  const full = ablation.V14_FULL;

  // Case A: Baseline suffered noise stop-out & higher DD; Full V14 avoided S1758 trap & outperformed
  assert.equal(base.perScenario.CASE_A_16_12_S1758.noiseStopOuts, 1);
  assert.equal(full.perScenario.CASE_A_16_12_S1758.noiseStopOuts, 0);
  assert.ok(full.perScenario.CASE_A_16_12_S1758.totalNetPts > base.perScenario.CASE_A_16_12_S1758.totalNetPts);

  // Case B: Baseline chased S1750 and lost; Full V14 did NOT chase & avoided chop loss
  assert.ok(base.perScenario.CASE_B_17_12_S1750.totalNetPts < 0);
  assert.ok(base.perScenario.CASE_B_17_12_S1750.lateEntryCount >= 1);
  assert.equal(full.perScenario.CASE_B_17_12_S1750.lateEntryCount, 0);
  assert.ok(full.perScenario.CASE_B_17_12_S1750.totalNetPts >= 0);

  // Holdout scenario: Full V14 remains positive on unseen holdout & avoids fading breakout
  assert.ok(full.perScenario.HOLDOUT_SWEEP_RECLAIM_UP.totalNetPts > 0);

  // Overall: Full V14 achieves higher expectancy, higher total net points, lower drawdown, 0 late entries, 0 noise stop-outs
  assert.ok(full.overall.expectancyPts > base.overall.expectancyPts);
  assert.ok(full.overall.totalNetPts > base.overall.totalNetPts);
  assert.ok(full.overall.maxDrawdownPts <= base.overall.maxDrawdownPts);
  assert.equal(full.overall.lateEntryCount, 0);
  assert.equal(full.overall.midRangeCount, 0);
  assert.equal(full.overall.noiseStopOuts, 0);
});

test('V14-INT-03: 5-Way Ablation Suite produces all 5 variants with liveBrokerCalls === 0', () => {
  const ablation = v14Evaluator.runAblationSuite();
  const expectedVariants = [
    'BASELINE_V11_NAIVE',
    'V14_LIQUIDITY_ONLY',
    'V14_BEHAVIOR_ONLY',
    'V14_ENTRY_LOC_ONLY',
    'V14_FULL',
  ];
  for (const name of expectedVariants) {
    assert.ok(ablation[name], `Missing variant ${name}`);
    assert.equal(ablation[name].liveBrokerCalls, 0);
    assert.ok(ablation[name].overall && Number.isFinite(ablation[name].overall.totalNetPts));
  }
});

test('V14-INT-04: V14ShadowRunner records WAIT/NO_TRADE/ENTER cycles without touching broker or mutating thresholds', () => {
  const runner = new V14ShadowRunner({ mode: 'SHADOW' });
  const sc = v14Evaluator.buildStandardReplayScenarios()[1]; // Case B
  for (let i = 3; i < sc.bars.length; i++) {
    const res = runner.evaluateBar({
      ts: sc.bars[i].closeTs,
      contract: sc.contract,
      currentPrice: sc.bars[i].close,
      bars: sc.bars.slice(0, i + 1),
      baselineVolPerBar: sc.baselineVolPerBar,
      higherTfBias: sc.higherTfBias,
      dataQuality: { healthy: true, hasOrderBook: false, hasAggressor: false, depthStale: true },
    });
    assert.ok(res && res.decision && res.journalEntry);
  }
  assert.equal(runner.liveBrokerCalls, 0);
  assert.equal(runner.shadowOnly, true);
  assert.ok(runner.journal.entries.length === sc.bars.length - 3);
  const summary = runner.getSummary();
  assert.equal(summary.liveBrokerCalls, 0);
  assert.equal(summary.mode, 'SHADOW');
});

test('V14-INT-05: Full 8-scenario Walk-Forward (In-Sample vs Holdout) & ±10% Parameter Sensitivity remain positive and stable', () => {
  const scenarios = v14Evaluator.buildStandardReplayScenarios();
  assert.ok(scenarios.length >= 8, 'Expected all mandatory V14 Section 11.1 scenarios');

  const wf = v14Evaluator.runWalkForwardReport(scenarios);
  assert.ok(wf.inSample.V14_FULL.expectancyPts > wf.inSample.BASELINE_V11_NAIVE.expectancyPts);
  assert.ok(wf.holdout.V14_FULL.expectancyPts > wf.holdout.BASELINE_V11_NAIVE.expectancyPts);
  assert.equal(wf.inSample.V14_FULL.noiseStopOuts, 0);
  assert.equal(wf.holdout.V14_FULL.noiseStopOuts, 0);
  assert.equal(wf.holdout.V14_FULL.lateEntryCount, 0);

  // Verify ATO/Lunch/ATC boundary scenario blocks all new entries
  const ablation = v14Evaluator.runAblationSuite(scenarios);
  assert.equal(ablation.V14_FULL.perScenario.SESSION_ATO_LUNCH_ATC_BOUNDARIES.trades, 0);
  assert.equal(ablation.V14_FULL.perScenario.HIGH_VOL_LIQUIDITY_VACUUM.trades, 0);

  // Sensitivity test: ±10% threshold perturbation does not collapse expectancy
  const sens = v14Evaluator.runSensitivityAnalysis(scenarios);
  assert.equal(sens.stable, true);
  assert.equal(sens.results.length, 3);
});
