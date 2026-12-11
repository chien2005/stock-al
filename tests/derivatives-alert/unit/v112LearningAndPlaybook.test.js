/**
 * V11.2 QC Matrix — Adaptive Environment, Behavior Episodes, Strategy Selector,
 * Adaptive Position Policy (including 11/12/2026 1760/1755.9/1771 arms),
 * Trade-by-Trade Learning Loop, Conditional Knowledge Store, Model Registry,
 * and PS-to-AI-Trading Knowledge Bridge (L01–L42).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');

const { MarketEnvironmentEngine, LIQUIDITY_TRAJECTORIES, VOLATILITY_STATES, PARTICIPATION_STATES } = require('../../../src/derivatives/engines/marketEnvironmentEngine');
const { BehaviorEpisodeTracker, EPISODE_STATES } = require('../../../src/derivatives/learning/behaviorEpisodeTracker');
const { StrategySelector } = require('../../../src/derivatives/execution/strategySelector');
const { PositionPolicy, THESIS_STATES } = require('../../../src/derivatives/execution/positionPolicy');
const { ExitArbiter, EXIT_PRIORITY } = require('../../../src/derivatives/execution/exitArbiter');
const { ExperienceLedger } = require('../../../src/derivatives/learning/experienceLedger');
const { KnowledgeStore } = require('../../../src/derivatives/learning/knowledgeStore');
const { ModelRegistry, MODEL_STATUSES } = require('../../../src/derivatives/learning/modelRegistry');
const { MarketKnowledgeBridge } = require('../../../src/derivatives/learning/marketKnowledgeBridge');
const { OMS_STATES } = require('../../../src/entrade/oms');

test('L01–L08: Multi-axis MarketEnvironmentEngine distinguishes low-liq chop, thin-liq trend, incremental rvol trajectory, dual horizons, stale breadth, and instant SHOCK override', () => {
  const now = 1765422000000;
  const engine = new MarketEnvironmentEngine({ hysteresisMinEvents: 2, cooldownMs: 60000 });

  // L01: Low liquidity + two-sided sweep -> LOW_LIQ_CHOP, StrategySelector picks RANGE_FADE/WAIT (no chase!)
  const envChop = engine.evaluate({
    observedAt: now,
    incrementalRelativeVolumes: [0.5, 0.55, 0.48],
    bars5m: [{ close: 1770 }, { close: 1772 }, { close: 1769 }, { close: 1771 }, { close: 1770 }],
    behaviorHint: 'TWO_SIDED_SWEEP',
  });
  assert.equal(envChop.liquidityLevel, 'LOW');
  assert.equal(envChop.compositeRegime, 'LOW_LIQ_CHOP');

  const selector = new StrategySelector();
  const selChop = selector.selectPlaybook({ environment: envChop, isChasingExtension: true });
  assert.equal(selChop.selectedPlaybook, 'NO_TRADE', 'L01: Must veto breakout chase in low-liq chop');

  // L02: Low liquidity + persistent downward acceptance -> THIN_LIQ_TREND_DOWN (NOT assumed RANGE!)
  const engine2 = new MarketEnvironmentEngine({ hysteresisMinEvents: 1, cooldownMs: 0 });
  const envThinTrend = engine2.evaluate({
    observedAt: now,
    incrementalRelativeVolumes: [0.52, 0.50, 0.48],
    bars5m: [{ close: 1780 }, { close: 1777 }, { close: 1774 }, { close: 1771 }, { close: 1767 }],
  });
  assert.equal(envThinTrend.liquidityLevel, 'LOW');
  assert.equal(envThinTrend.trendQuality, 'PERSISTENT');
  assert.equal(envThinTrend.compositeRegime, 'THIN_LIQ_TREND_DOWN');
  const selThin = selector.selectPlaybook({ environment: envThinTrend, roomToBarrierPts: 8, requiredStopPts: 4.5 });
  assert.equal(selThin.selectedPlaybook, 'BREAKOUT_CONTINUATION');

  // L03: Incremental relative volume falling -> NEVER labeled RISING_STEADY!
  const envFallRvol = engine2.evaluate({
    observedAt: now + 60000,
    incrementalRelativeVolumes: [1.4, 1.1, 0.85, 0.65],
    bars5m: [{ close: 1770 }, { close: 1771 }, { close: 1772 }],
  });
  assert.equal(envFallRvol.liquidityTrajectory, LIQUIDITY_TRAJECTORIES.FALLING);

  // L04: Rising steady liquidity + broad participation + persistent trend -> STEADY_PARTICIPATION_TREND (B06)
  const envSteady = engine2.evaluate({
    observedAt: now + 120000,
    incrementalRelativeVolumes: [0.85, 1.0, 1.2, 1.45],
    bars5m: [{ close: 1770 }, { close: 1773 }, { close: 1776 }, { close: 1779 }, { close: 1783 }],
    breadth: { advancing: 25, declining: 5, stale: false },
    basisInfo: { valid: true, basis: 2.0 },
  });
  assert.equal(envSteady.liquidityTrajectory, LIQUIDITY_TRAJECTORIES.RISING_STEADY);
  assert.equal(envSteady.marketParticipation, PARTICIPATION_STATES.BROAD);

  // L06: Parent DOWN, micro UP -> both horizons preserved without rewriting trend day!
  const envDual = engine2.evaluate({
    observedAt: now + 180000,
    bars15m: [{ close: 1790 }, { close: 1784 }, { close: 1778 }, { close: 1772 }],
    bars5m: [{ close: 1778 }, { close: 1775 }, { close: 1772 }],
    bars1m: [{ close: 1770 }, { close: 1771.2 }, { close: 1772.5 }],
  });
  assert.equal(envDual.direction.parent, 'DOWN');
  assert.equal(envDual.direction.micro, 'UP');
  assert.equal(envDual.direction.counterMicroPullback, true);

  // L07: Stale breadth -> UNKNOWN participation (never synthesized!)
  const envStaleBreadth = engine2.evaluate({
    observedAt: now + 240000,
    breadth: { advancing: 28, declining: 2, stale: true },
  });
  assert.equal(envStaleBreadth.marketParticipation, PARTICIPATION_STATES.UNKNOWN);

  // L08: SHOCK during regime cooldown immediately overrides hysteresis!
  const envShock = engine.evaluate({
    observedAt: now + 5000, // well inside 60s cooldown!
    currentBarRange: 12.0,
    baselineBarRange: 2.5,
  });
  assert.equal(envShock.volatility, VOLATILITY_STATES.SHOCK);
  assert.equal(envShock.compositeRegime, 'SHOCK');
  assert.equal(envShock.shockOverrideApplied, true);
});

test('L05, L09–L11: BehaviorEpisodeTracker keeps wick as CANDIDATE (not CONFIRMED), invalidates on acceptance outside, and tracks B09 continuation', () => {
  const tracker = new BehaviorEpisodeTracker();
  const ts = 1765422000000;

  // L09: Wick pierces support 1760 without reclaim hold -> CANDIDATE (never CONFIRMED!)
  const r1 = tracker.observeZoneInteraction({
    zoneId: 'SUP_1760',
    zoneLo: 1760.0,
    zoneHi: 1762.0,
    zoneSide: 'SUPPORT',
    bar: { open: 1761.0, high: 1761.5, low: 1758.8, close: 1760.4 },
    reclaimedInside: false,
    retestHeld: false,
    observedAt: ts,
  });
  assert.equal(r1.episode.state, EPISODE_STATES.CANDIDATE);

  // L10 & L11: Acceptance outside (2 closes below 1760) invalidates old sweep & confirms B09 continuation
  const r2 = tracker.observeZoneInteraction({
    zoneId: 'SUP_1760',
    zoneLo: 1760.0,
    zoneHi: 1762.0,
    zoneSide: 'SUPPORT',
    bar: { open: 1759.2, high: 1759.5, low: 1756.0, close: 1756.5 },
    consecutiveClosesOutside: 2,
    observedAt: ts + 60000,
  });
  assert.equal(r2.invalidatedSweepEpisode.state, EPISODE_STATES.FAILED);
  assert.equal(r2.episode.patternCode, 'B09');
  assert.equal(r2.episode.state, EPISODE_STATES.CONFIRMED);

  // L05: Volume burst with tiny body at resistance -> B08 absorption CANDIDATE (no auto-reverse)
  const rAbs = tracker.observeZoneInteraction({
    zoneId: 'RES_1780',
    zoneLo: 1779.0,
    zoneHi: 1781.0,
    zoneSide: 'RESISTANCE',
    bar: { open: 1779.5, high: 1780.8, low: 1778.8, close: 1779.7 },
    relativeVolume: 2.2,
    observedAt: ts + 120000,
  });
  assert.equal(rAbs.episode.patternCode, 'B08');
  assert.equal(rAbs.episode.state, EPISODE_STATES.CANDIDATE);
});

test('L12–L20 (Case 11/12/2026 Synthetic Fixture: LONG 1760, 1755.9, TP 1771): PositionPolicy & ExitArbiter enforce conditional HOLD, hard-stop priority, invalidation close, single-opposite hold, edge-decay exit, and no stop widening', () => {
  const fillTs = 1765422000000;
  const policy = new PositionPolicy();
  const basePos = {
    positionId: 'SYNTH_1760',
    epoch: 1,
    side: 'LONG',
    confirmedQty: 1,
    avgEntryPrice: 1760.0,
    softStop: 1755.5,
    hardStop: 1754.5,
    firstFillTs: fillTs,
    exitPolicy: 'STRUCTURE',
  };

  // L12: Adverse move to 1755.9 while hardStop (1754.5) & support intact -> ADVERSE_TEST conditional HOLD!
  const l12 = policy.evaluatePosition({
    position: basePos,
    currentPrice: 1755.9,
    structuralSupportIntact: true,
    acceptanceBeyondInvalidation: false,
    observedAt: fillTs + 60000,
  });
  assert.equal(l12.thesisState, THESIS_STATES.ADVERSE_TEST);
  assert.equal(l12.proposal.action, 'HOLD');

  // L13: Same fixture with hardStop at 1756.0 (breached at 1755.9) -> P0 HARD_RISK CLOSE wins over every HOLD!
  const posTightHard = { ...basePos, hardStop: 1756.0 };
  const l13 = policy.evaluatePosition({
    position: posTightHard,
    currentPrice: 1755.9,
    structuralSupportIntact: true,
    observedAt: fillTs + 60000,
  });
  assert.equal(l13.thesisState, THESIS_STATES.HARD_RISK);
  assert.equal(l13.proposal.action, 'CLOSE');
  assert.equal(l13.proposal.priority, EXIT_PRIORITY.P0_HARD_RISK);

  // L14: Acceptance below support -> P2 THESIS_INVALID CLOSE (zero hindsight about 1771!)
  const l14 = policy.evaluatePosition({
    position: basePos,
    currentPrice: 1755.9,
    structuralSupportIntact: false,
    acceptanceBeyondInvalidation: true,
    observedAt: fillTs + 120000,
  });
  assert.equal(l14.thesisState, THESIS_STATES.THESIS_INVALID);
  assert.equal(l14.proposal.action, 'CLOSE');
  assert.equal(l14.proposal.priority, EXIT_PRIORITY.P2_INVALIDATION);

  // L15 & L16: Re-entry after confirmed flat — allowed with fresh reclaim + room, blocked when chasing near 1771
  const selector = new StrategySelector();
  const envUp = { compositeRegime: 'TREND_UP', volatility: 'NORMAL' };
  const l15 = selector.selectPlaybook({
    environment: envUp,
    isReentry: true,
    reclaimConfirmed: true,
    roomToBarrierPts: 8.0,
    requiredStopPts: 4.0,
  });
  assert.notEqual(l15.selectedPlaybook, 'NO_TRADE');

  const l16 = selector.selectPlaybook({
    environment: envUp,
    isReentry: true,
    reclaimConfirmed: true,
    roomToBarrierPts: 1.5, // too close to 1771 target!
    requiredStopPts: 4.0,
  });
  assert.equal(l16.selectedPlaybook, 'NO_TRADE');

  // L17: Big trend single opposite candle while structure holds -> HOLD
  const l17 = policy.evaluatePosition({
    position: basePos,
    currentPrice: 1764.0,
    singleOppositeCandleOnly: true,
    structuralSupportIntact: true,
    observedAt: fillTs + 180000,
  });
  assert.equal(l17.proposal.action, 'HOLD');

  // L18: Observable edge decay -> P3 CLOSE proposal via ExitArbiter
  const l18 = policy.evaluatePosition({
    position: basePos,
    currentPrice: 1766.5,
    edgeDecayEvidence: true,
    observedAt: fillTs + 240000,
  });
  assert.equal(l18.thesisState, THESIS_STATES.EDGE_DECAY);
  assert.equal(l18.proposal.action, 'CLOSE');

  // L20: Attempt to widen hardStop from 1754.5 down to 1750.0 -> REJECTED!
  const l20 = policy.evaluatePosition({
    position: basePos,
    currentPrice: 1762.0,
    newFavorableSwingStop: 1750.0,
    observedAt: fillTs + 250000,
  });
  assert.equal(l20.rejectedReasonCode, 'STOP_WIDENING_FORBIDDEN');
  assert.equal(l20.proposal.action, 'HOLD');
});

test('L21–L34: ExperienceLedger & KnowledgeStore enforce confirmed-only closes, restart idempotency, lucky-win isolation, causal delayed labels, episode clustering, bounded overlay, and pinned contracts', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v112-learn-'));
  const ledgerPath = path.join(tmpDir, 'ledger.jsonl');
  const ksPath = path.join(tmpDir, 'knowledge.json');
  const closeTs = 1765425000000;

  try {
    const ledger = new ExperienceLedger({ filePath: ledgerPath, clock: { now: () => closeTs } });

    // L21: Unconfirmed ACK -> rejected!
    const unconf = ledger.recordConfirmedClose({
      brokerConfirmed: false,
      contractId: '41I1GC000',
      positionEpoch: 1,
      side: 'LONG',
      quantity: 1,
      entryPrice: 1760,
      exitPrice: 1765,
      netPnlVnd: 440000,
    });
    assert.equal(unconf.recorded, false);

    // L23: Partial close + Final close -> only 1 completed trade counted!
    const part = ledger.recordConfirmedClose({
      brokerConfirmed: true,
      contractId: '41I1GC000',
      positionEpoch: 1,
      closeRevision: 'PARTIAL_1',
      isPartial: true,
      side: 'LONG',
      quantity: 1,
      entryPrice: 1760,
      exitPrice: 1765,
      netPnlVnd: 440000,
      closedConfirmedAt: closeTs,
    });
    assert.equal(part.recorded, true);
    assert.equal(ledger.getCompletedTrades().length, 0);

    // L24: Lucky win with INVALID process -> recorded, NOT eligible for positive reinforcement!
    const luckyWin = ledger.recordConfirmedClose({
      brokerConfirmed: true,
      contractId: '41I1GC000',
      positionEpoch: 1,
      closeRevision: 'FINAL',
      isPartial: false,
      side: 'LONG',
      quantity: 1,
      entryPrice: 1760,
      exitPrice: 1768,
      netPnlVnd: 740000,
      processQuality: 'INVALID',
      closedConfirmedAt: closeTs,
    });
    assert.equal(luckyWin.recorded, true);
    assert.equal(luckyWin.record.diagnosis.primary, 'LUCKY_WIN_INVALID_PROCESS');
    assert.equal(luckyWin.record.eligibleForPositiveReinforcement, false);

    // L22: Restart reloads ledger & deduplicates same idempotencyKey!
    const reloadedLedger = new ExperienceLedger({ filePath: ledgerPath });
    const dup = reloadedLedger.recordConfirmedClose({
      brokerConfirmed: true,
      contractId: '41I1GC000',
      positionEpoch: 1,
      closeRevision: 'FINAL',
      side: 'LONG',
      quantity: 1,
      entryPrice: 1760,
      exitPrice: 1768,
      netPnlVnd: 740000,
    });
    assert.equal(dup.duplicate, true);
    assert.equal(reloadedLedger.getCompletedTrades().length, 1);

    // L26, L27, L28: Delayed post-exit labels stay PENDING before maturity, invisible to earlier decisions, and CENSORED across session end
    assert.equal(luckyWin.record.labels.every(l => l.status === 'PENDING'), true);
    assert.equal(ledger.getVisibleLabelsAsOf(luckyWin.record.observationId, closeTs + 30000).length, 0);

    ledger.matureDelayedLabels({
      observationId: luckyWin.record.observationId,
      postExitBars: [{ closeTs: closeTs + 60000, high: 1772, low: 1767, close: 1771 }],
      targetPrice: 1771,
      stopPrice: 1765,
      sessionEndTs: closeTs + 600000, // 10m until session end -> 15m and 30m labels must be CENSORED!
      observedAt: closeTs + 600000,
    });
    const visibleAt1m = ledger.getVisibleLabelsAsOf(luckyWin.record.observationId, closeTs + 600000);
    assert.ok(visibleAt1m.some(l => l.labelId === 'post_1m' && l.value.postExitTargetHit === true));
    const label30m = luckyWin.record.labels.find(l => l.labelId === 'post_30m');
    assert.equal(label30m.status, 'CENSORED');

    // L29: Rejected candidate logged as NO_TRADE (never counted as actual WIN)
    const rej = ledger.recordRejectedCandidate({
      contractId: '41I1GC000',
      side: 'LONG',
      signalPrice: 1760,
      reasonCode: 'NO_TRADE_RISK_GEOMETRY',
    });
    assert.equal(rej.observedOutcome, 'NO_TRADE');
    assert.equal(rej.countsAsCompletedTrade, false);

    // L30 & L31 & L32 & L33: Episode clustering (100 snapshots of 1 episode = 1), low-support fallback, overlay cap, pinned contract
    const ks = new KnowledgeStore({ filePath: ksPath, minEffectiveEpisodes: 15, minDistinctSessions: 5 });
    for (let i = 0; i < 100; i++) {
      ks.commitObservation({
        namespace: 'DEMO',
        environmentBucket: 'TREND_UP',
        behaviorPattern: 'BIG_TREND_UP',
        setupFamily: 'TREND_PULLBACK',
        side: 'LONG',
        episodeId: 'SAME_EPISODE_1',
        sessionDate: '2026-12-11',
        observedOutcome: 'WIN',
        netPnlVnd: 500000,
      });
    }
    const overlayLowSupport = ks.getBoundedOverlay({
      namespace: 'DEMO',
      environmentBucket: 'TREND_UP',
      behaviorPattern: 'BIG_TREND_UP',
      setupFamily: 'TREND_PULLBACK',
      side: 'LONG',
    });
    assert.equal(overlayLowSupport.effectiveEpisodes, 1, 'L30: 100 snapshots from 1 episode must count as 1 effective episode');
    assert.equal(overlayLowSupport.applied, false, 'L31: Low support must fall back to prior (scoreDelta = 0)');
    assert.equal(overlayLowSupport.scoreDelta, 0);

    // L32: Overlay proposal violating risk/cap rejected
    assert.equal(ks.validateOverlayProposal({ scoreDelta: 25 }, { maxScoreDelta: 8 }).approved, false);
    assert.equal(ks.validateOverlayProposal({ scoreDelta: 2, widenHardStop: true }).approved, false);

    // L33: Pinned contract immutable when later knowledge commits happen
    const pinned = ks.createPinnedPositionContract('v11.2');
    ks.commitObservation({ episodeId: 'EP_LATER', sessionDate: '2026-12-12', observedOutcome: 'LOSS', netPnlVnd: -400000 });
    assert.notEqual(pinned.pinnedKnowledgeVersion, `K${ks.version}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('L38, L39, L40, L42: ModelRegistry rejects bad OOS challenger, degrades on drift without auto-promote, swaps atomically ONLY when FLAT, and learning bridge captures PS intelligence without blocking', () => {
  const reg = new ModelRegistry();

  // Register & promote baseline champion M1
  reg.registerCandidate({
    modelId: 'M1_BASELINE',
    oosMetrics: { samples: 80, netExpectancyVnd: 150000, netProfitFactor: 1.45, maxDrawdownVnd: 900000 },
  });
  assert.equal(reg.evaluateChallenger('M1_BASELINE').passed, true);
  assert.equal(reg.approveByOwner('M1_BASELINE', 'Owner approved M1').ok, true);
  // L42: Cannot swap while position OPEN!
  assert.equal(reg.promoteToChampion('M1_BASELINE', { omsState: OMS_STATES.OPEN }).promoted, false);
  // Atomic swap when FLAT succeeds
  assert.equal(reg.promoteToChampion('M1_BASELINE', { omsState: OMS_STATES.FLAT }).promoted, true);

  // L38: Challenger M2 looks great on train, fails OOS PF & drawdown -> REJECTED!
  reg.registerCandidate({
    modelId: 'M2_OVERFIT',
    trainMetrics: { netProfitFactor: 4.2 },
    oosMetrics: { samples: 80, netExpectancyVnd: -50000, netProfitFactor: 0.85, maxDrawdownVnd: 3500000 },
  });
  const evalM2 = reg.evaluateChallenger('M2_OVERFIT');
  assert.equal(evalM2.passed, false);
  assert.equal(evalM2.status, MODEL_STATUSES.REJECTED);
  assert.equal(reg.getChampion().modelId, 'M1_BASELINE');

  // L39: Drift alert degrades M1 without auto-promoting M2!
  const driftRes = reg.recordDriftAlert({ reason: 'PSI_SHIFT' });
  assert.equal(driftRes.autoPromoted, false);
  assert.equal(reg.getChampion().status, MODEL_STATUSES.DEGRADED);

  // L40 & Unified Bridge: Ingests PS data & confirmed trade closes non-blockingly
  const bridge = new MarketKnowledgeBridge({ persist: false });
  bridge.ingestPsIntelligence({ source: 'EVENING_PLAN', contractId: '41I1GC000', message: 'S1 1778, D1 1762' });
  const learnRes = bridge.onConfirmedTradeClosed({
    contractId: '41I1GC000',
    positionId: 'POS_1',
    side: 'LONG',
    quantity: 1,
    entry: 1760,
    exit: 1771,
    netMoney: 1040000,
    openTs: 1765420000000,
    closeTs: 1765421000000,
  });
  assert.equal(learnRes.ledgerRes.recorded, true);
  assert.equal(bridge.getHealthSummary().psTrainingSamplesCaptured, 1);
  assert.equal(bridge.getHealthSummary().completedTradesLearned, 1);
});
