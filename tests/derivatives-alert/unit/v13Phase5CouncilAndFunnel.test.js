const test = require('node:test');
const assert = require('node:assert/strict');

const { OpportunityFunnel } = require('../../../src/derivatives/decision/opportunityFunnel');
const { V13DecisionCouncil, GRADES, scoreIndependentEvidenceGroups } = require('../../../src/derivatives/decision/v13DecisionCouncil');
const { PositionThesisMonitor, THESIS_ACTIONS } = require('../../../src/derivatives/execution/positionThesisMonitor');

test('TC82, TC83, TC84, TC85, TC93: Multi-Playbook OR avoids global AND, caps correlated momentum, tolerates optional feed outage & transitions Sideway->Trend', () => {
  const t0 = Date.parse('2026-12-15T03:00:00.000Z');
  const council = new V13DecisionCouncil();

  // TC82: Valid RANGE_REVERSION LONG even when RSI & MACD disagree (bearish) -> NOT a global hard veto!
  const rangeRes = council.evaluateCouncil({
    instrumentId: '41I1GC000',
    price: 1765.0,
    asOfMs: t0,
    regime: { activeRegime: 'R05_HEALTHY_SIDEWAY' },
    radar: {
      barriers: { nearestUpper: { id: 'Z_HI', center: 1776.0 }, nearestLower: { id: 'Z_LO', center: 1764.0 }, distToUpper: 11.0, distToLower: 1.0, rangePos: 0.08 },
      scores: { SweepRiskUp: { score: 20 }, DataConfidence: { score: 95 } },
    },
    microFeatures: {
      d04_ofi: { ofi60s: 120 },
      d05_cvd: { cvd60s: 220 },
      d07_absorption: { candidate: 'SELL_ABSORPTION_CANDIDATE' },
      d12_sessionVolatility: { efficiencyRatio60s: 0.42 },
    },
    softIndicators: { rsiBullish: false, macdBullish: false }, // Disagreeing momentum indicators!
    hardSafety: { availableRiskBudgetVnd: 2000000, maxExposureContracts: 5 },
  });
  assert.equal(rangeRes.action, 'LONG', 'TC82: Disagreeing RSI/MACD must NOT globally veto valid RANGE_REVERSION setup');
  assert.ok(rangeRes.approvedQty >= 1);

  // TC83: 5 correlated momentum indicators all true vs 2 true must NOT multiply confidence unboundedly (capped in Group 3!)
  const twoInd = scoreIndependentEvidenceGroups({ side: 'LONG', playbook: 'TREND_PULLBACK', softIndicators: { rsiBullish: true, macdBullish: true } });
  const fiveInd = scoreIndependentEvidenceGroups({ side: 'LONG', playbook: 'TREND_PULLBACK', softIndicators: { rsiBullish: true, macdBullish: true, maBullish: true, stochBullish: true, rocBullish: true } });
  assert.equal(twoInd.groups.contextScore, fiveInd.groups.contextScore, 'TC83: Correlated momentum indicators pooled & capped, no artificial multiplication');

  // TC84: Sideway transitions to confirmed R01_BIG_TREND_LONG -> immediately selects TREND_PULLBACK/BREAKOUT_CONTINUATION
  const trendRes = council.evaluateCouncil({
    instrumentId: '41I1GC000',
    price: 1779.0,
    asOfMs: t0 + 60000,
    regime: { activeRegime: 'R01_BIG_TREND_LONG' },
    radar: {
      upperState: 'ACCEPTANCE',
      barriers: { distToUpper: 10.0, distToLower: 5.0, rangePos: 0.6 },
      scores: { SweepRiskUp: { score: 20 }, DataConfidence: { score: 95 } },
    },
    microFeatures: {
      d04_ofi: { ofi60s: 180 },
      d05_cvd: { cvd60s: 350 },
      d09_breadthPillars: { broadAgreement: true },
      d10_basisSpread: { basis: 4.5 }, // TC93: non-critical large basis warning does NOT kill strong setup!
      d12_sessionVolatility: { efficiencyRatio60s: 0.72 },
    },
    softIndicators: { rsiBullish: true, macdBullish: true },
    optionalFeedsMissing: ['OI_FEED'], // TC85: optional feed missing -> gentle certainty reduction, no global veto!
    hardSafety: { availableRiskBudgetVnd: 3000000, maxExposureContracts: 5 },
  });
  assert.equal(trendRes.action, 'LONG');
  assert.equal(trendRes.selectedCandidate.playbook, 'BREAKOUT_CONTINUATION');
  assert.ok(trendRes.approvedQty >= 1);
});

test('TC38, TC77, TC86, TC90, TC94, TC95: Hard safety blocks stale feed/ATC/limits; Net EV<=0 waits; insufficient risk budget forces qty=0', () => {
  const t0 = Date.parse('2026-12-15T03:30:00.000Z');
  const council = new V13DecisionCouncil();
  const baseCand = [{ side: 'LONG', playbook: 'SWEEP_RECLAIM', entryPrice: 1770.0, stopPrice: 1765.0, targetPrice: 1780.0 }];

  // TC86: Critical execution feed stale -> Grade F hard block
  const staleRes = council.evaluateCouncil({
    price: 1770.0, asOfMs: t0, candidateOverrides: baseCand,
    hardSafety: { executionFeedFresh: false, availableRiskBudgetVnd: 5000000 },
  });
  assert.equal(staleRes.hardSafetyBlocked, true);
  assert.equal(staleRes.grade, GRADES.F);
  assert.equal(staleRes.approvedQty, 0);

  // TC95: Exceeds hard risk limit -> Grade F hard block
  const riskHardRes = council.evaluateCouncil({
    price: 1770.0, asOfMs: t0, candidateOverrides: baseCand,
    hardSafety: { withinHardRiskLimits: false, availableRiskBudgetVnd: 5000000 },
  });
  assert.equal(riskHardRes.hardSafetyBlocked, true);
  assert.equal(riskHardRes.grade, GRADES.F);

  // TC38: ATC auction state -> blocks new entries
  const atcRes = council.evaluateCouncil({
    price: 1770.0, asOfMs: t0, candidateOverrides: baseCand,
    microFeatures: { d12_sessionVolatility: { isAuction: true, sessionPhase: 'ATC_AUCTION' } },
    hardSafety: { availableRiskBudgetVnd: 5000000 },
  });
  assert.equal(atcRes.hardSafetyBlocked, true);
  assert.ok(atcRes.reasonCodes.includes('ATC_OR_AUCTION_NEW_ENTRY_BLOCKED'));

  // TC90: Candidate with negative Net EV after fees/slippage -> WAIT (zero live trades!)
  const negEvRes = council.evaluateCouncil({
    price: 1770.0, asOfMs: t0,
    candidateOverrides: [{ side: 'LONG', playbook: 'RANGE_REVERSION', entryPrice: 1770.0, stopPrice: 1764.0, targetPrice: 1771.5, pWinOverride: 0.45 }],
    hardSafety: { availableRiskBudgetVnd: 5000000 },
  });
  assert.equal(negEvRes.action, 'WAIT');
  assert.equal(negEvRes.approvedQty, 0);

  // TC77 & TC94: Stop 5pt + 0.4 slip + 0.6 fee = 6.0pt = 600,000 VND/HĐ > available budget 400,000 VND -> qty=0 (WAIT/SHADOW, never force 1 HĐ!)
  const smallBudgetRes = council.evaluateCouncil({
    price: 1770.0, asOfMs: t0,
    candidateOverrides: baseCand,
    radar: { lowerState: 'RECLAIM', scores: { SweepRiskDown: { score: 30 }, DataConfidence: { score: 95 } } },
    microFeatures: { d04_ofi: { ofi60s: 120 }, d05_cvd: { cvd60s: 200 } },
    hardSafety: { availableRiskBudgetVnd: 400000, maxExposureContracts: 5 },
  });
  assert.equal(smallBudgetRes.action, 'WAIT');
  assert.equal(smallBudgetRes.approvedQty, 0);
  assert.ok(smallBudgetRes.reasonCodes.includes('RISK_BUDGET_INSUFFICIENT_FOR_1_CONTRACT'));
});

test('TC81, TC87, TC88, TC89, TC96: OpportunityFunnel deduplicates episodes, detects global-AND blocker & emits inactivity diagnostics without forcing trades', () => {
  const funnel = new OpportunityFunnel({ episodeBucketMs: 300000 });
  const t0 = Date.parse('2026-12-15T02:30:00.000Z');

  // TC96: 5 repeated ticks for the SAME setup within 5m bucket -> counts as 1 distinct episode!
  for (let i = 0; i < 5; i++) {
    funnel.recordEvaluation({
      sessionDate: '2026-12-10',
      playbook: 'SWEEP_RECLAIM',
      side: 'LONG',
      structureZoneId: 'EQL_1764',
      asOfMs: t0 + i * 4000,
      reachedStage: 'APPROVED',
    });
  }
  const rep10 = funnel.getSessionReport('2026-12-10');
  assert.equal(rep10.distinctEpisodes, 1, 'TC96: Repeated ticks for same setup must deduplicate into 1 episode');
  assert.equal(rep10.stages.APPROVED, 1);

  // TC81: 6 distinct episodes ALL blocked by a single soft filter -> flags potentialGlobalAndOverfilter=true
  for (let i = 0; i < 6; i++) {
    funnel.recordEvaluation({
      sessionDate: '2026-12-11',
      episodeId: `EP_${i}`,
      playbook: i % 2 === 0 ? 'RANGE_REVERSION' : 'SWEEP_RECLAIM',
      side: 'LONG',
      reachedStage: 'PLAYBOOK_ELIGIBLE',
      firstBlocker: 'MACD_MANDATORY_BLOCK',
      allBlockers: ['MACD_MANDATORY_BLOCK'],
    });
  }
  const rep11 = funnel.getSessionReport('2026-12-11');
  assert.equal(rep11.potentialGlobalAndOverfilter, true, 'TC81: Single dominant blocker blocking >=85% with 0 approvals flagged');

  // TC87 & TC88: 3 consecutive normal sessions with 0 approvals (including last session with 0 raw candidates); holiday excluded
  funnel.registerSession('2026-12-12', 'MARKET_HOLIDAY');
  funnel.registerSession('2026-12-13', 'NORMAL');
  funnel.registerSession('2026-12-14', 'NORMAL');
  funnel.registerSession('2026-12-15', 'NORMAL');

  const diag = funnel.runCoverageDiagnostics();
  assert.equal(diag.excludedNonNormalSessions, 1);
  assert.equal(diag.trailingZeroCandidates, 3);
  assert.equal(diag.trailingZeroApprovals, 4); // 12-11, 12-13, 12-14, 12-15
  assert.ok(diag.alerts.some(a => a.code === 'ZERO_RAW_CANDIDATES_DIAGNOSTIC'));
  assert.ok(diag.alerts.some(a => a.code === 'ZERO_APPROVALS_DROUGHT_DIAGNOSTIC'));
  assert.equal(diag.forcedTrade, false);
  assert.equal(diag.autoLoosenedThresholds, false);

  // TC89: 5 consecutive normal sessions with approvals > 0 but 0 fills -> execution diagnostic
  const execFunnel = new OpportunityFunnel();
  for (let d = 1; d <= 5; d++) {
    execFunnel.recordEvaluation({
      sessionDate: `2026-12-0${d}`,
      episodeId: `APP_${d}`,
      playbook: 'TREND_PULLBACK',
      side: 'LONG',
      reachedStage: 'APPROVED',
    });
  }
  const execDiag = execFunnel.runCoverageDiagnostics();
  assert.ok(execDiag.alerts.some(a => a.code === 'APPROVALS_WITHOUT_FILLS_DIAGNOSTIC'));
});

test('TC44 & TC45: PositionThesisMonitor proposes Early Exit on thesis breakdown, Reduce/Tighten on profit fade, and HOLD on normal noise', () => {
  const t0 = 1797300000000;
  const monitor = new PositionThesisMonitor({ minHoldingMsBeforeEarlyExit: 60000 });
  const pos = { side: 'LONG', contractId: '41I1GC000', confirmedQty: 3, avgEntryPrice: 1770.0, hardStop: 1765.0, firstFillTs: t0 };

  // Normal minor adverse noise (-1.5pt) with intact regime -> HOLD, stop never widened
  const noiseRes = monitor.evaluate({
    position: pos, currentPrice: 1768.5, asOfMs: t0 + 90000,
    regime: { activeRegime: 'R03_SLOW_TREND_LONG' },
    microFeatures: { d04_ofi: { ofi60s: -20 }, d05_cvd: { cvd60s: -30 } },
  });
  assert.equal(noiseRes.action, THESIS_ACTIONS.HOLD);
  assert.equal(noiseRes.stopWidened, false);

  // TC44: Structural thesis invalidation (opposing BIG_TREND_SHORT + strong opposing OFI/CVD) -> PROPOSE_EARLY_EXIT
  const invalidRes = monitor.evaluate({
    position: pos, currentPrice: 1768.0, asOfMs: t0 + 120000,
    regime: { activeRegime: 'R02_BIG_TREND_SHORT' },
    microFeatures: { d04_ofi: { ofi60s: -180 }, d05_cvd: { cvd60s: -350 } },
  });
  assert.equal(invalidRes.action, THESIS_ACTIONS.PROPOSE_EARLY_EXIT);
  assert.equal(invalidRes.thesisValid, false);

  // TC45: Profitable position (+4.5pt) where momentum fades (buy absorption + low efficiency) -> PROPOSE_REDUCE & tightened stop
  const fadeRes = monitor.evaluate({
    position: pos, currentPrice: 1774.5, asOfMs: t0 + 180000,
    regime: { activeRegime: 'R10_DISTRIBUTION_CANDIDATE' },
    microFeatures: { d07_absorption: { candidate: 'BUY_ABSORPTION_CANDIDATE' }, d12_sessionVolatility: { efficiencyRatio60s: 0.18 } },
  });
  assert.equal(fadeRes.action, THESIS_ACTIONS.PROPOSE_REDUCE);
  assert.equal(fadeRes.suggestedReduceQty, 1);
  assert.ok(fadeRes.suggestedHardStop > pos.hardStop, 'Suggested stop must tighten, never widen');
});
