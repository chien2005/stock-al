/**
 * PROJECT 99 — V14 CLI Replay, 5-Way Ablation, Walk-Forward & Sensitivity Runner
 * Usage: npm run backtest:v14
 * Runs strictly offline / deterministic with ZERO live broker calls.
 */

const { v14Evaluator } = require('../src/derivatives/v14');

function main() {
  const scenarios = v14Evaluator.buildStandardReplayScenarios();
  const ablation = v14Evaluator.runAblationSuite(scenarios);
  const walkForward = v14Evaluator.runWalkForwardReport(scenarios);
  const sensitivity = v14Evaluator.runSensitivityAnalysis(scenarios);

  console.log('═══════════════════════════════════════════════════════════════════════');
  console.log('🔮 PROJECT 99 — V14: REPLAY, 5-WAY ABLATION, WALK-FORWARD & SENSITIVITY');
  console.log(`   Scenarios: ${scenarios.length} (${walkForward.inSampleCount} In-Sample | ${walkForward.holdoutCount} Unseen Holdout)`);
  console.log(`   Costs: fee=${v14Evaluator.DEFAULT_COSTS.feePts}pt + slippage=${v14Evaluator.DEFAULT_COSTS.slippagePts}pt = 0.9pt/trade`);
  console.log('═══════════════════════════════════════════════════════════════════════\n');

  console.log('--- 1. 5-WAY ABLATION COMPARISON ---');
  for (const [name, data] of Object.entries(ablation)) {
    const o = data.overall;
    console.log(
      `${name.padEnd(20)} | Trades:${String(o.trades).padStart(2)} (${o.wins}W/${o.losses}L) | Net:${String(o.totalNetPts).padStart(6)}pt | Exp:${String(o.expectancyPts).padStart(5)} | PF:${String(o.profitFactor).padStart(5)} | DD:${String(o.maxDrawdownPts).padStart(4)} | MFE/MAE:${o.avgMfePts}/${o.avgMaePts} | NoiseSL:${o.noiseStopOuts} | Late:${o.lateEntryCount} | Mid:${o.midRangeCount} | LiveCalls:${data.liveBrokerCalls}`
    );
  }

  console.log('\n--- 2. PER-SCENARIO BREAKDOWN (BASELINE vs V14_FULL) ---');
  for (const sc of scenarios) {
    const b = ablation.BASELINE_V11_NAIVE.perScenario[sc.id];
    const v = ablation.V14_FULL.perScenario[sc.id];
    const tag = sc.isHoldout ? '[HOLDOUT]' : '[IN-SAMP]';
    console.log(
      `${tag} ${sc.id.padEnd(34)} | Base: ${String(b.trades).padStart(2)}T ${String(b.totalNetPts).padStart(6)}pt (Late:${b.lateEntryCount}, NoiseSL:${b.noiseStopOuts})  ==>  V14_FULL: ${String(v.trades).padStart(2)}T ${String(v.totalNetPts).padStart(6)}pt (Late:${v.lateEntryCount}, NoiseSL:${v.noiseStopOuts})`
    );
  }

  console.log('\n--- 3. CHRONOLOGICAL WALK-FORWARD (IN-SAMPLE vs UNSEEN HOLDOUT) ---');
  console.log('  In-Sample Baseline :', JSON.stringify(walkForward.inSample.BASELINE_V11_NAIVE));
  console.log('  In-Sample V14_FULL :', JSON.stringify(walkForward.inSample.V14_FULL));
  console.log('  Holdout Baseline   :', JSON.stringify(walkForward.holdout.BASELINE_V11_NAIVE));
  console.log('  Holdout V14_FULL   :', JSON.stringify(walkForward.holdout.V14_FULL));

  console.log('\n--- 4. PARAMETER SENSITIVITY TEST (±10% THRESHOLD PERTURBATION) ---');
  console.log(`  Stable across all perturbations: ${sensitivity.stable ? 'YES ✅' : 'NO ❌'}`);
  for (const r of sensitivity.results) {
    const m = r.metrics;
    console.log(
      `  ${r.label.padEnd(20)} | Trades:${m.trades} (${m.wins}W/${m.losses}L) | Net:${m.totalNetPts}pt | Exp:${m.expectancyPts} | MaxDD:${m.maxDrawdownPts} | NoiseSL:${m.noiseStopOuts}`
    );
  }
}

if (require.main === module) {
  main();
}
