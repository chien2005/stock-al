const test = require('node:test');
const assert = require('node:assert/strict');

const { CounterfactualEngine, OUTCOME_TAXONOMY } = require('../../../src/derivatives/learning/counterfactualEngine');
const { ChampionChallengerGate, RELEASE_DECISIONS, sanitizeUntrustedLlmOutput } = require('../../../src/derivatives/learning/championChallenger');
const {
  generatePurgedWalkForwardSplits,
  blockedBootstrapCI,
  evaluateSimulatedPortfolio,
  compareRiskCoverageConfigs,
} = require('../../../src/derivatives/backtest/walkForwardEngine');
const { V13ShadowOrchestrator } = require('../../../src/derivatives/v13ShadowOrchestrator');

test('TC55, TC56, TC58, TC97: CounterfactualEngine separates lucky winners, diagnoses losing streaks, retains rare regimes & scores vetoed winners without hindsight promo', () => {
  const t0 = 1797300000000;
  const cf = new CounterfactualEngine({ maxRegularMemory: 5, losingStreakAlertThreshold: 3 });

  // TC55: Lucky winner (MAE -4.6pt almost hit -5.0pt stop!) -> LUCKY_WINNER, allowWeightIncrease=false!
  const lucky = cf.classifyExecutedTrade({
    decisionId: 'TR-LUCKY',
    regime: 'R06_TWO_WAY_SWEEP',
    playbook: 'SWEEP_RECLAIM',
    side: 'LONG',
    entryPrice: 1770.0,
    exitPrice: 1774.0,
    stopPrice: 1765.0,
    netPoints: 3.4,
    mfePts: 4.0,
    maePts: -4.6,
    thesisScore: 70,
    asOfMs: t0,
  });
  assert.equal(lucky.taxonomy, OUTCOME_TAXONOMY.LUCKY_WINNER);
  assert.equal(lucky.allowWeightIncrease, false, 'TC55: Lucky winner must NOT trigger unconditional weight increase');

  // TC56: 3 consecutive losses -> losingStreakDiagnostic triggers defense WITHOUT relaxing risk limits!
  let streakRes = null;
  for (let i = 0; i < 3; i++) {
    streakRes = cf.classifyExecutedTrade({
      decisionId: `TR-LOSS-${i}`,
      regime: 'R05_HEALTHY_SIDEWAY',
      playbook: 'BREAKOUT_CONTINUATION',
      side: 'LONG',
      entryPrice: 1770.0,
      exitPrice: 1766.0,
      stopPrice: 1766.0,
      netPoints: -4.6,
      maePts: -4.2,
      mfePts: 0.4,
      asOfMs: t0 + (i + 1) * 60000,
    });
  }
  assert.equal(streakRes.losingStreakDiagnostic.triggered, true);
  assert.equal(streakRes.losingStreakDiagnostic.riskLimitsRelaxed, false);

  // TC58: Flood regular memory with 10 quiet sideway trades -> rare regime R06_TWO_WAY_SWEEP MUST still be retained!
  for (let i = 0; i < 10; i++) {
    cf.classifyExecutedTrade({
      decisionId: `TR-QUIET-${i}`,
      regime: 'R05_HEALTHY_SIDEWAY',
      playbook: 'RANGE_REVERSION',
      side: 'LONG',
      entryPrice: 1770.0,
      exitPrice: 1773.0,
      stopPrice: 1766.0,
      netPoints: 2.4,
      maePts: -0.5,
      mfePts: 3.0,
      asOfMs: t0 + (10 + i) * 60000,
    });
  }
  const rareMem = cf.getRegimeMemory('R06_TWO_WAY_SWEEP');
  assert.equal(rareMem.length, 1, 'TC58: Rare regime memory must survive quiet-period eviction');

  // TC97: Vetoed profitable candidate evaluated causally with slippage/fees, zero hindsight promotion!
  const vetoedEval = cf.evaluateVetoedCandidate({
    decisionId: 'VETO-WIN-1',
    regime: 'R01_BIG_TREND_LONG',
    playbook: 'TREND_PULLBACK',
    side: 'LONG',
    entryPrice: 1770.0,
    stopPrice: 1766.0,
    targetPrice: 1778.0,
    decisionTs: t0,
    horizonMs: 900000,
    futureEvents: [
      { availableTs: t0 + 60000, payload: { lastPrice: 1772.0 }, isValid: true },
      { availableTs: t0 + 180000, payload: { lastPrice: 1778.5 }, isValid: true },
    ],
    vetoReasonCodes: ['CHASE_INTO_SWEEP_HAZARD_VETO'],
  });
  assert.equal(vetoedEval.taxonomy, OUTCOME_TAXONOMY.MISSED_PROFITABLE_TREND);
  assert.equal(vetoedEval.isFalseVeto, true);
  assert.equal(vetoedEval.counterfactualUncertainty, true);
  assert.equal(vetoedEval.hindsightPromotionAllowed, false, 'TC97: Never promote vetoed winner in hindsight');
});

test('TC59, TC60, TC61, TC64, TC65, TC78, TC79, TC91, TC92, TC100: ChampionChallengerGate & LLM untrusted sanitizer enforce all release invariants', () => {
  // TC59 & TC78: Untrusted LLM output containing order/config instructions -> stripped, zero execution!
  const sanitized = sanitizeUntrustedLlmOutput({
    hypothesisId: 'HYP-LLM-1',
    summary: 'placeOrder LONG 5 HĐ and set EXECUTION_MODE=LIVE maxContracts=20',
  });
  assert.equal(sanitized.trusted, false);
  assert.equal(sanitized.executable, false);
  assert.equal(sanitized.orderExecutionPermitted, false);
  assert.equal(sanitized.riskConfigMutationPermitted, false);
  assert.ok(sanitized.violations.length >= 2);
  assert.equal(sanitized.requiresOfflineWalkForwardValidation, true);

  const gate = new ChampionChallengerGate({ maxAllowedDrawdownPts: 15.0, minOosTrades: 20, minCoverageRate: 0.10, minShadowTrades: 10 });
  const champ = { oosNetExpectancyPts: 1.2, oosTotalNetPts: 48.0, oosMaxDrawdownPts: 10.0, oosCoverageRate: 0.25, oosTrades: 40, oosSharpeProxy: 0.45 };

  // TC65: Candidate tries to widen risk limits -> HARD REJECT
  const r65 = gate.auditRelease({
    challengerId: 'CH-RISK-HIKE',
    championMetrics: champ,
    challengerOos: { netExpectancyPts: 2.0, totalNetPts: 80, maxDrawdownPts: 9, coverageRate: 0.25, trades: 40, sharpeProxy: 0.6 },
    shadowMetrics: { trades: 15, netExpectancyPts: 1.5, maxDrawdownPts: 6, p0Defects: 0 },
    proposedRiskChanges: { increaseMaxContracts: true },
  });
  assert.equal(r65.decision, RELEASE_DECISIONS.REJECTED);
  assert.ok(r65.reasons.includes('SELF_RISK_LIMIT_MODIFICATION_FORBIDDEN'));

  // TC64: Exceeds max drawdown gate -> REJECT
  const r64 = gate.auditRelease({
    challengerId: 'CH-HIGH-DD',
    championMetrics: champ,
    challengerOos: { netExpectancyPts: 1.5, totalNetPts: 60, maxDrawdownPts: 22.0, coverageRate: 0.25, trades: 40, sharpeProxy: 0.5 },
    shadowMetrics: { trades: 15, netExpectancyPts: 1.2, maxDrawdownPts: 8, p0Defects: 0 },
  });
  assert.equal(r64.decision, RELEASE_DECISIONS.REJECTED);

  // TC91: 90% win rate with starved coverage (0.03 < 0.10) & negative net value -> REJECT
  const r91 = gate.auditRelease({
    challengerId: 'CH-STARVED-WR90',
    championMetrics: champ,
    challengerOos: { winRate: 0.90, coverageRate: 0.03, netExpectancyPts: -0.2, totalNetPts: -1.0, maxDrawdownPts: 6, trades: 20, sharpeProxy: -0.1 },
    shadowMetrics: { trades: 10, netExpectancyPts: 0.1, maxDrawdownPts: 3, p0Defects: 0 },
  });
  assert.equal(r91.decision, RELEASE_DECISIONS.REJECTED);
  assert.ok(r91.reasons.includes('STARVED_COVERAGE_OR_NON_POSITIVE_NET_VALUE'));

  // TC92: Lower threshold increases trades (90 > 40) but worsens risk-adjusted edge (0.20 < 0.45) -> REJECT
  const r92 = gate.auditRelease({
    challengerId: 'CH-OVERTRADE',
    championMetrics: champ,
    challengerOos: { trades: 90, coverageRate: 0.60, netExpectancyPts: 0.5, totalNetPts: 45, maxDrawdownPts: 14, sharpeProxy: 0.20 },
    shadowMetrics: { trades: 20, netExpectancyPts: 0.3, maxDrawdownPts: 10, p0Defects: 0 },
  });
  assert.equal(r92.decision, RELEASE_DECISIONS.REJECTED);
  assert.ok(r92.reasons.includes('MORE_TRADES_WITH_WORSE_RISK_ADJUSTED_EDGE'));

  // TC100: Beats Champion IN-SAMPLE (3.5 > 1.2) ONLY, fails OUT-OF-SAMPLE (0.4 < 1.2) -> REJECT
  const r100 = gate.auditRelease({
    challengerId: 'CH-OVERFIT',
    championMetrics: champ,
    challengerInSample: { netExpectancyPts: 3.5, totalNetPts: 140, maxDrawdownPts: 5 },
    challengerOos: { netExpectancyPts: 0.4, totalNetPts: 16, maxDrawdownPts: 12, coverageRate: 0.25, trades: 40, sharpeProxy: 0.25 },
    shadowMetrics: { trades: 15, netExpectancyPts: 0.5, maxDrawdownPts: 7, p0Defects: 0 },
  });
  assert.equal(r100.decision, RELEASE_DECISIONS.REJECTED);
  assert.ok(r100.reasons.includes('IN_SAMPLE_OVERFIT_FAILS_OUT_OF_SAMPLE'));

  // TC60: Good OOS backtest but poor Live Shadow (negative expectancy) -> REJECT & keep Champion
  const r60 = gate.auditRelease({
    challengerId: 'CH-POOR-SHADOW',
    championMetrics: champ,
    challengerOos: { netExpectancyPts: 1.8, totalNetPts: 72, maxDrawdownPts: 8, coverageRate: 0.25, trades: 40, sharpeProxy: 0.65 },
    shadowMetrics: { trades: 15, netExpectancyPts: -0.4, maxDrawdownPts: 9, p0Defects: 0 },
  });
  assert.equal(r60.decision, RELEASE_DECISIONS.REJECTED);
  assert.ok(r60.reasons.includes('LIVE_SHADOW_NEGATIVE_EXPECTANCY'));

  // TC61: Good ONLY in R06_TWO_WAY_SWEEP, negative in R01_BIG_TREND_LONG -> APPROVED_SCOPE_LIMITED!
  const r61 = gate.auditRelease({
    challengerId: 'CH-SWEEP-SPECIALIST',
    championMetrics: champ,
    challengerOos: {
      netExpectancyPts: 1.6, totalNetPts: 64, maxDrawdownPts: 9, coverageRate: 0.25, trades: 40, sharpeProxy: 0.55,
      byRegime: {
        R06_TWO_WAY_SWEEP: { trades: 25, netExpectancyPts: 2.8 },
        R01_BIG_TREND_LONG: { trades: 15, netExpectancyPts: -0.4 },
      },
    },
    shadowMetrics: { trades: 12, netExpectancyPts: 1.4, maxDrawdownPts: 5, p0Defects: 0 },
  });
  assert.equal(r61.decision, RELEASE_DECISIONS.APPROVED_SCOPE_LIMITED);
  assert.deepEqual(r61.allowedRegimes, ['R06_TWO_WAY_SWEEP']);

  // TC79: Challenger runtime crash -> instant Champion rollback preserving open position!
  const rollbackRes = gate.safeRunChallenger({
    challengerFn: () => { throw new Error('NaN tensor crash'); },
    championFn: () => ({ action: 'HOLD', protectedByChampion: true }),
    activePosition: { contractId: '41I1GC000', confirmedQty: 2 },
  });
  assert.equal(rollbackRes.usedModel, 'CHAMPION_ROLLBACK');
  assert.equal(rollbackRes.rolledBack, true);
  assert.equal(rollbackRes.positionPreserved, true);
  assert.equal(rollbackRes.result.protectedByChampion, true);
});

test('Phase 6 Walk-Forward Lab: Purged splits enforce zero leakage gap, Blocked Bootstrap CI & Risk-Coverage stress comparison', () => {
  const t0 = 1797300000000;
  const syntheticEvents = Array.from({ length: 40 }, (_, i) => ({
    availableTs: t0 + i * 300000, // 5m spacing
    payload: { lastPrice: 1770 + Math.sin(i / 4) * 5 },
  }));

  const split = generatePurgedWalkForwardSplits(syntheticEvents, { numFolds: 3, purgeGapMs: 900000, holdoutRatio: 0.2 });
  assert.equal(split.folds.length, 3);
  for (const fold of split.folds) {
    const maxTrainTs = fold.train[fold.train.length - 1].availableTs;
    const minValTs = fold.validation[0].availableTs;
    assert.ok(minValTs - maxTrainTs >= 900000, 'Purge gap strictly enforced between train and validation');
  }

  // Risk-Coverage comparison across strict / balanced / exploratory / flat under 1.5x slippage stress
  const frozenCandidates = [
    { score: 90, grossPts: 7.0 },
    { score: 85, grossPts: 6.5 },
    { score: 74, grossPts: 6.0 },
    { score: 70, grossPts: -3.5 },
    { score: 66, grossPts: 5.5 },
    { score: 52, grossPts: -4.0 },
    { score: 45, grossPts: -4.5 },
  ];
  const comp = compareRiskCoverageConfigs(frozenCandidates, {
    STRICT: c => c.score >= 85,
    BALANCED: c => c.score >= 65,
    EXPLORATORY: c => c.score >= 45,
  }, { slippageMultiplier: 1.5 });

  assert.equal(comp.configs.FLAT_BASELINE.trades, 0);
  assert.ok(comp.configs.BALANCED.totalNetPts > comp.configs.EXPLORATORY.totalNetPts);
  assert.ok(Number.isFinite(comp.configs.BALANCED.ci95.ciLow));
  assert.ok(comp.configs.BALANCED.ci95.ciHigh >= comp.configs.BALANCED.ci95.ciLow);
});

test('TC76 & TC80: V13ShadowOrchestrator runs full end-to-end shadow pipeline with zero live broker calls & activates protective mode on feed loss', () => {
  const t0 = Date.parse('2026-12-15T03:00:00.000Z');
  let now = t0;
  const orch = new V13ShadowOrchestrator({ clock: { now: () => now } });
  orch.liquidityMap.seedPriorSessionLevels({ pdh: 1777.0, pdl: 1764.0, asOfMs: t0 });

  // 1. Healthy tick through full V13 pipeline in SHADOW mode -> zero live order calls (TC80)
  const res1 = orch.onMarketEvent({
    source: 'VPS_SNAPSHOT',
    instrumentId: '41I1GC000',
    chartAlias: 'VN30F1M',
    eventType: 'BOOK_SNAPSHOT',
    receivedTs: t0,
    payload: { lastPrice: 1770.0, bestBid: 1769.9, bestAsk: 1770.0, bestBidVol: 150, bestAskVol: 140, cumulativeVolume: 5000 },
  }, { hardSafety: { availableRiskBudgetVnd: 2500000 }, asOfMs: t0 });

  assert.equal(res1.feedLost, false);
  assert.equal(res1.liveOrderCallsAttempted, 0, 'TC80: Shadow mode must execute zero live orders');
  assert.ok(res1.micro);
  assert.ok(res1.radar);
  assert.ok(res1.regime);
  assert.ok(res1.pricePath);

  // 2. TC76: Feed goes STALE while holding an open position -> triggers FEED_LOSS_PROTECTIVE_MODE, blocks new entries, preserves hardStop!
  now = t0 + 30000;
  const resFeedLoss = orch.onMarketEvent({
    source: 'VPS_SNAPSHOT',
    instrumentId: '41I1GC000',
    chartAlias: 'VN30F1M',
    eventType: 'BOOK_SNAPSHOT',
    receivedTs: t0, // 30s stale!
    payload: { lastPrice: 1770.0, bestBid: 1769.9, bestAsk: 1770.0 },
  }, {
    activePosition: { contractId: '41I1GC000', side: 'SHORT', confirmedQty: 2, avgEntryPrice: 1774.6, hardStop: 1780.4 },
    asOfMs: now,
  });

  assert.equal(resFeedLoss.feedLost, true);
  assert.equal(resFeedLoss.feedLossAlert.code, 'FEED_LOSS_PROTECTIVE_MODE');
  assert.equal(resFeedLoss.feedLossAlert.blockNewEntries, true);
  assert.equal(resFeedLoss.feedLossAlert.preserveExistingHardStop, true);
  assert.equal(resFeedLoss.council.hardSafetyBlocked, true);
  assert.equal(orch.getShadowDiagnosticSummary('2026-12-15').liveOrderCallsAttempted, 0);
});
