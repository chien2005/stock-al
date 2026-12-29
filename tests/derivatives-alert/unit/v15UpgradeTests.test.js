/**
 * PROJECT 99 — V14.1 -> V15 QA/QC Mandatory Test Matrix (TC-01 -> TC-12)
 * Locks every P0 bug fix (BUG-01..BUG-05) and V15 architectural upgrade.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const entradeConfig = require('../../../src/entrade/entradeConfig');
const AutonomousDayManager = require('../../../src/entrade/autonomousDayManager');
const ProfitLockGuard = require('../../../src/entrade/profitLockGuard');
const { RiskGate, OMS_STATES } = require('../../../src/entrade/oms');
const volumeScalper = require('../../../src/derivatives/volumeScalper');
const {
  V14LiveContextAdapter,
  RegimeEntryLocationEngine,
  BehaviorTrapRadar,
  BEHAVIOR_STATES,
  DecisionStateMachine,
  LiquidityMapEngine,
  SupplyDemandMomentumEngine,
  computeAdaptiveStopAndSize,
} = require('../../../src/derivatives/v14');

function makeBars(specs, startMs = Date.parse('2026-12-16T02:30:00.000Z')) {
  return specs.map((s, i) => {
    const openTs = startMs + i * 60_000;
    const o = s.o ?? s.open ?? s.c ?? s.close;
    const c = s.c ?? s.close;
    const h = s.h ?? s.high ?? Math.max(o, c) + 0.3;
    const l = s.l ?? s.low ?? Math.min(o, c) - 0.3;
    const v = s.v ?? s.volume ?? 1000;
    return {
      timestamp: Math.floor(openTs / 1000),
      openTs,
      closeTs: openTs + 60_000,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: v,
      isToday: true,
    };
  });
}

test('TC-01: Fix BUG-01 (volumeScalper Shadow Hook) runs without crash & writes JSONL with verified HNX contract', () => {
  const prevShadow = process.env.V14_SHADOW_ENABLED;
  const prevContract = process.env.ENTRADE_ACTIVE_CONTRACT;
  const tmpFile = path.join(os.tmpdir(), `v14_tc01_${Date.now()}.jsonl`);

  try {
    volumeScalper.reset();
    process.env.V14_SHADOW_ENABLED = 'true';
    process.env.ENTRADE_ACTIVE_CONTRACT = '41I1GC000';

    const now = Date.parse('2026-12-16T03:00:00.000Z'); // 10:00 VN continuous session
    volumeScalper._setTestState({
      lastQuote: { price: 1755, bid: 1754.8, ask: 1755.2, ts: now },
    });

    const closed1m = makeBars(
      Array.from({ length: 16 }, (_, idx) => ({
        o: 1754.5 + (idx % 2) * 0.4,
        h: 1756.0,
        l: 1754.0,
        c: 1755.0,
        v: 800,
      })),
      now - 16 * 60_000
    );
    const target1m = closed1m[closed1m.length - 1];

    const res = volumeScalper._evaluateV14ShadowNonBlocking(
      target1m,
      closed1m,
      { bias: 'NEUTRAL' },
      { omsState: 'FLAT', activePosition: null },
      { ts: now, journalFilePath: tmpFile }
    );

    assert.ok(res, 'Expected valid lastDecision object from _evaluateV14ShadowNonBlocking');
    assert.equal(res.contract, '41I1GC000');
    assert.equal(entradeConfig.isBrokerVerifiedContractSymbol(res.contract), true);
    assert.ok(res.decision && typeof res.decision.state === 'string');
    assert.equal(fs.existsSync(tmpFile), true, 'Shadow journal JSONL must be written');
    const lines = fs.readFileSync(tmpFile, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 1, 'Exactly 1 JSONL decision record must be persisted');
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.contract, '41I1GC000');
  } finally {
    volumeScalper.reset();
    if (prevShadow === undefined) delete process.env.V14_SHADOW_ENABLED;
    else process.env.V14_SHADOW_ENABLED = prevShadow;
    if (prevContract === undefined) delete process.env.ENTRADE_ACTIVE_CONTRACT;
    else process.env.ENTRADE_ACTIVE_CONTRACT = prevContract;
    try { fs.unlinkSync(tmpFile); } catch (_) { /* ignore */ }
  }
});

test('TC-02: Fix BUG-02 (RANGE_LOW_LIQUIDITY alive with dynamic baselineVolPerBar)', () => {
  const engine = new RegimeEntryLocationEngine();
  const bars = makeBars([
    { o: 1755.0, h: 1756.8, l: 1753.3, c: 1755.2, v: 400 },
    { o: 1755.2, h: 1756.5, l: 1753.5, c: 1754.8, v: 410 },
    { o: 1754.8, h: 1756.7, l: 1753.4, c: 1755.5, v: 390 },
    { o: 1755.5, h: 1756.8, l: 1753.6, c: 1754.6, v: 400 },
    { o: 1754.6, h: 1756.4, l: 1753.3, c: 1755.1, v: 420 },
    { o: 1755.1, h: 1756.8, l: 1753.5, c: 1754.9, v: 380 },
    { o: 1754.9, h: 1756.6, l: 1753.4, c: 1755.3, v: 400 },
    { o: 1755.3, h: 1756.7, l: 1753.3, c: 1754.7, v: 410 },
    { o: 1754.7, h: 1756.5, l: 1753.5, c: 1755.0, v: 390 },
    { o: 1755.0, h: 1756.8, l: 1753.4, c: 1754.8, v: 400 },
    { o: 1754.8, h: 1756.6, l: 1753.3, c: 1755.2, v: 405 },
    { o: 1755.2, h: 1756.7, l: 1753.5, c: 1754.9, v: 395 },
    { o: 1754.9, h: 1756.8, l: 1753.4, c: 1755.1, v: 400 },
    { o: 1755.1, h: 1756.6, l: 1753.3, c: 1754.8, v: 400 },
    { o: 1754.8, h: 1756.8, l: 1753.3, c: 1755.0, v: 400 },
  ]);

  const regimeInfo = engine.classifyRegime({
    bars,
    baselineVolPerBar: 1000,
    dataQuality: { healthy: true },
  });

  assert.equal(regimeInfo.regime, 'RANGE_LOW_LIQUIDITY');
  assert.equal(regimeInfo.vol_vs_baseline, 0.4);
});

test('TC-03: Fix BUG-02 (SSI Flow & VPS Orderbook feed into BehaviorTrapRadar -> POSSIBLE_SELL_ABSORPTION)', () => {
  const adapter = new V14LiveContextAdapter();
  const radar = new BehaviorTrapRadar();
  const now = Date.parse('2026-12-16T03:05:00.000Z');

  const bars = makeBars([
    { o: 1758.5, h: 1758.8, l: 1757.5, c: 1757.8, v: 900 },
    { o: 1757.8, h: 1758.0, l: 1757.2, c: 1757.4, v: 1000 },
    { o: 1757.4, h: 1757.6, l: 1757.1, c: 1757.2, v: 1100 },
    { o: 1757.2, h: 1757.5, l: 1757.0, c: 1757.1, v: 1650 },
  ], now - 4 * 60_000);

  const shadowInput = adapter.buildShadowInput({
    ts: now,
    target1m: bars[bars.length - 1],
    closed1m: bars,
    explicitContract: '41I1GC000',
    quote: {
      price: 1757.1,
      receivedTs: now - 2000,
      orderbook: {
        bestBid: 1757.0,
        bestAsk: 1757.2,
        bids: [{ price: 1757.0, vol: 220 }, { price: 1756.9, vol: 180 }, { price: 1756.8, vol: 150 }],
        asks: [{ price: 1757.2, vol: 120 }, { price: 1757.3, vol: 110 }, { price: 1757.4, vol: 100 }],
        totalBidDepth: 550,
        totalAskDepth: 330,
        bidReplenished: true,
      },
    },
    ssiFlow: {
      aggressiveSellVol: 1400,
      aggressiveBuyVol: 300,
      delta: -1100,
      aggressorKnown: true,
    },
  });

  const res = radar.analyze({
    bars: shadowInput.bars,
    flow: shadowInput.flow,
    orderbook: shadowInput.orderbook,
    dataQuality: shadowInput.dataQuality,
  });

  assert.equal(res.aggressorUsed, true);
  assert.equal(res.depthUsed, true);
  assert.ok(res.states.includes(BEHAVIOR_STATES.POSSIBLE_SELL_ABSORPTION));
});

test('TC-04: Fix BUG-03 (OMS activePosition Adapter maps qty/hardStop/tp1 & triggers REDUCE on FAILED_BREAKDOWN)', () => {
  const adapter = new V14LiveContextAdapter();
  const fsm = new DecisionStateMachine();
  const engine = new RegimeEntryLocationEngine();

  const normalizedPos = adapter.normalizeActivePosition({
    side: 'SHORT',
    qty: 5,
    avgEntryPrice: 1760,
    hardStop: 1766,
    tp1: 1754,
    tp2: 1750,
  });

  assert.equal(normalizedPos.size, 5);
  assert.equal(normalizedPos.stopPrice, 1766);
  assert.equal(normalizedPos.targetPrice, 1754);

  const stepRes = fsm.step({
    ts: Date.parse('2026-12-16T03:15:00.000Z'),
    contract: '41I1GC000',
    currentPrice: 1754.1,
    bars: makeBars([{ o: 1754.5, h: 1754.6, l: 1753.8, c: 1754.1, v: 900 }]),
    behaviorRadar: { states: [BEHAVIOR_STATES.FAILED_BREAKDOWN], evidence: ['SWEEP_RECLAIM'] },
    regimeInfo: { regime: 'RANGE_NORMAL', atr: 2.0 },
    entryEngine: engine,
    dataQuality: { healthy: true },
    brokerState: adapter.normalizeBrokerState({ omsState: 'OPEN' }),
    activePosition: normalizedPos,
  });

  assert.equal(stepRes.state, 'REDUCE_OR_EXIT');
  assert.equal(stepRes.action, 'REDUCE');
});

test('TC-05: Machine Mode Unlimited Recovery by default + Profit Tiers (2M-3.3M 50% positive-after-SL, >3.3M rest) + explicit RiskGate overrides', () => {
  // Default config: unlimited trades & recovery (< 2M), 50% positive-after-SL at 2M..3.3M, stop > 3.3M
  assert.equal(entradeConfig.riskRules.maxConsecutiveLosses, null);
  assert.equal(entradeConfig.riskRules.maxDailyLossPct, null);
  assert.equal(entradeConfig.riskRules.maxDailyLossVnd, null);
  assert.equal(entradeConfig.riskRules.dailyProfitHalfSizeMinVnd, 2_000_000);
  assert.equal(entradeConfig.riskRules.dailyProfitStopVnd, 3_300_000);

  const defaultGate = new RiskGate();
  const baseIntent = {
    contractId: '41I1GC000',
    side: 'SHORT',
    quantity: 5,
    entryPrice: 1760,
    hardStop: 1764, // 4.0pt + 0.3 slip + 0.6 fee = 4.9pt = 490,000 VND/contract
  };
  const baseCtx = {
    executionMode: 'DEMO',
    env: 'DEMO',
    omsState: OMS_STATES.FLAT,
    equityVnd: 250_000_000,
    availableCashVnd: 250_000_000,
    dataQuality: { state: 'FRESH_VERIFIED', isTradable: true },
    isSessionTradable: true,
  };

  // 1. Default gate allows trading normally after consecutive losses OR slight recovery (+400k < 2M)
  assert.equal(defaultGate.evaluateEntry(baseIntent, { ...baseCtx, consecutiveLosses: 3, dailyRealizedNetVnd: -2_500_000 }).approved, true);
  assert.equal(defaultGate.evaluateEntry(baseIntent, { ...baseCtx, consecutiveLosses: 0, dailyRealizedNetVnd: 400_000 }).approved, true);

  // 2. Profit 2M..3.3M (+2,400,000): rejects full 5 HĐ, approves 50% (2 HĐ) where post-SL net stays positive (+1,420,000 > 0)
  const fullInHalfTier = defaultGate.evaluateEntry(baseIntent, { ...baseCtx, dailyRealizedNetVnd: 2_400_000 });
  assert.equal(fullInHalfTier.approved, false);
  assert.equal(fullInHalfTier.reasonCode, 'PROFIT_TIER_50PCT_CAP_EXCEEDED');
  const halfInHalfTier = defaultGate.evaluateEntry({ ...baseIntent, quantity: 2 }, { ...baseCtx, dailyRealizedNetVnd: 2_400_000 });
  assert.equal(halfInHalfTier.approved, true);

  // 3. Profit > 3.3M (+3,350,000): stops opening new entries for the day
  const stopAbove3m3 = defaultGate.evaluateEntry({ ...baseIntent, quantity: 1 }, { ...baseCtx, dailyRealizedNetVnd: 3_350_000 });
  assert.equal(stopAbove3m3.approved, false);
  assert.equal(stopAbove3m3.reasonCode, 'DAILY_PROFIT_TARGET_REACHED');

  // 4. Explicit RiskGate rules still enforce custom maxConsecutiveLosses & maxDailyLossVnd when configured
  const customGate = new RiskGate({
    rules: { maxConsecutiveLosses: 2, maxDailyLossPct: 0.02, maxDailyLossVnd: 5_000_000 },
  });
  const streakReject = customGate.evaluateEntry({ ...baseIntent, quantity: 2 }, {
    ...baseCtx,
    consecutiveLosses: 2,
    dailyRealizedNetVnd: -1_000_000,
  });
  assert.equal(streakReject.approved, false);
  assert.equal(streakReject.reasonCode, 'LOSS_STREAK_LIMIT_HIT');

  const lossReject = customGate.evaluateEntry({ ...baseIntent, quantity: 2 }, {
    ...baseCtx,
    consecutiveLosses: 1,
    dailyRealizedNetVnd: -5_000_000,
  });
  assert.equal(lossReject.approved, false);
  assert.equal(lossReject.reasonCode, 'DAILY_LOSS_BUDGET_EXHAUSTED');
});

test('TC-06: Fix BUG-04 (Default disables premature 50% SL cut at -2.5pt & disables 13:45 forced daily probe)', async () => {
  assert.equal(entradeConfig.riskRules.halfSlCutEnabled, false);
  assert.equal(entradeConfig.riskRules.demoMinDailyTradesEnabled, false);
  assert.ok(entradeConfig.riskRules.tp1Points >= 4.5, 'TP1 must be >= 4.5pt by default');

  // 1. Price moves -2.5pt adverse on 6.0pt SL -> MUST HOLD (no premature 60% cut)
  const pos = {
    positionId: 'POS-TC06',
    epoch: 1,
    contractId: '41I1GC000',
    side: 'SHORT',
    initialQty: 5,
    confirmedQty: 5,
    avgEntryPrice: 1760.0,
    hardStop: 1766.0,
    softStop: 1766.0,
    tp1: 1755.5,
    tp2: 1753.5,
    tp1Hit: false,
    tp2Hit: false,
    halfSlCutDone: false,
    isLocked: false,
    firstFillTs: 1000,
  };
  const guard = new ProfitLockGuard(pos);
  const prop = guard.proposePriceTick(1762.5, 5000, pos);
  assert.equal(prop.action, 'HOLD', 'Must NOT cut 60% at -2.5pt adverse');

  // 2. Clock at 13:50 with 0 trades today -> maybeOpenDemoDailyProbe returns null (disabled by default)
  const t1350 = Date.parse('2026-12-16T06:50:00.000Z'); // 13:50 VN
  const mgr = new AutonomousDayManager({
    env: 'DEMO',
    executionMode: 'DEMO',
    clock: { now: () => t1350 },
    initialEquity: 500_000_000,
  });
  const probeRes = await mgr.maybeOpenDemoDailyProbe({
    currentPrice: 1760.0,
    currentTimeHHMM: '13:50',
    candles1m: makeBars([{ o: 1761, h: 1761.5, l: 1759.8, c: 1760.0, v: 1000 }]),
  });
  assert.equal(probeRes, null, 'maybeOpenDemoDailyProbe must return null when disabled by default');
});

test('TC-11: Real-Data Backtest Zero Look-Ahead (mutating bars 1001+ produces 100% identical trace hash for bars 1..1000)', () => {
  const { loadNormalizedBars, runCausalDecisionTrace } = require('../../../scripts/backtest_v14_real');
  const dataPath1m = path.join(__dirname, '../../../data/eod-v12/normalized/VN30F1M-1.json.gz');
  let bars1mOrig;
  let bars5mOrig;
  let bars15mOrig;
  if (fs.existsSync(dataPath1m)) {
    bars1mOrig = loadNormalizedBars('VN30F1M-1.json.gz', 60).slice(0, 1500);
    bars5mOrig = loadNormalizedBars('VN30F1M-5.json.gz', 300).slice(0, 400);
    bars15mOrig = loadNormalizedBars('VN30F1M-15.json.gz', 900).slice(0, 150);
  } else {
    const startSec = Math.floor(Date.parse('2026-12-01T02:00:00Z') / 1000);
    const buildBars = (count, intervalSec) => Array.from({ length: count }, (_, i) => {
      const openTsSec = startSec + i * intervalSec;
      const base = 1750 + Math.sin(i / 11) * 4.5 + Math.cos(i / 29) * 2.0;
      const open = Number(base.toFixed(1));
      const close = Number((base + ((i % 2 === 0 ? 1 : -1) * 0.4)).toFixed(1));
      return {
        timestamp: openTsSec,
        openTs: openTsSec * 1000,
        closeTs: (openTsSec + intervalSec) * 1000,
        open,
        high: Number((Math.max(open, close) + 0.5).toFixed(1)),
        low: Number((Math.min(open, close) - 0.5).toFixed(1)),
        close,
        volume: 800 + (i % 5) * 220,
      };
    });
    bars1mOrig = buildBars(1500, 60);
    bars5mOrig = buildBars(400, 300);
    bars15mOrig = buildBars(150, 900);
  }

  // Clone and wildly mutate ALL future bars after index 1000
  const bars1mMutated = bars1mOrig.map((b, idx) => (idx >= 1000
    ? { ...b, open: b.open + 50, high: b.high + 60, low: b.low - 40, close: b.close + 55, volume: b.volume * 5 }
    : { ...b }));
  const cutoffTs = bars1mOrig[999].closeTs;
  const bars5mMutated = bars5mOrig.map(b => (b.closeTs > cutoffTs
    ? { ...b, open: b.open - 45, high: b.high + 30, low: b.low - 50, close: b.close - 40 }
    : { ...b }));
  const bars15mMutated = bars15mOrig.map(b => (b.closeTs > cutoffTs
    ? { ...b, open: b.open + 70, high: b.high + 80, low: b.low + 10, close: b.close + 75 }
    : { ...b }));

  const runA = runCausalDecisionTrace({ bars1m: bars1mOrig, bars5m: bars5mOrig, bars15m: bars15mOrig, limit: 1000 });
  const runB = runCausalDecisionTrace({ bars1m: bars1mMutated, bars5m: bars5mMutated, bars15m: bars15mMutated, limit: 1000 });

  assert.equal(runA.traceLength, 1000);
  assert.equal(runB.traceLength, 1000);
  assert.equal(runA.traceHash, runB.traceHash, 'Decision hash for bars 1..1000 MUST be 100% invariant to future bar mutations');
});

test('TC-07: Stateful Sweep-First FSM (WATCH_LONG -> SWEEP_DETECTED -> READY_LONG with full EntryContract)', () => {
  const fsm = new DecisionStateMachine();
  const engine = new RegimeEntryLocationEngine();
  const t0 = Date.parse('2026-12-16T03:00:00.000Z');
  const regimeInfo = {
    regime: 'RANGE_NORMAL',
    confidence: 0.78,
    range_high: 1762.0,
    range_low: 1750.0,
    range_mid: 1756.0,
    range_width_pts: 12.0,
    range_too_narrow: false,
    atr: 2.0,
    noise_band: { low: 1749.5, high: 1752.0 },
  };
  const liquidityMap = {
    zones: [
      { zone_id: 'Z_ABOVE_1762', side: 'ABOVE_PRICE', lower_price: 1761.5, upper_price: 1762.5, distance_points: 11.0, estimated_attraction_score: 0.85, zone_type: 'SWING_HIGH' },
    ],
    nearestAbove: { zone_id: 'Z_ABOVE_1762', lower_price: 1761.5, upper_price: 1762.5, distance_points: 11.0 },
    nearestBelow: null,
  };

  // Bar 1: First touch near support 1750.2 (no sweep yet) -> WATCH_LONG (NO immediate entry!)
  const bars1 = makeBars([
    { o: 1755.0, h: 1755.5, l: 1753.0, c: 1753.5, v: 900 },
    { o: 1753.5, h: 1754.0, l: 1751.2, c: 1751.5, v: 950 },
    { o: 1751.5, h: 1751.8, l: 1750.1, c: 1750.2, v: 850 },
  ], t0);
  const step1 = fsm.step({
    ts: bars1[2].closeTs,
    contract: '41I1GC000',
    currentPrice: 1750.2,
    bars: bars1,
    liquidityMap,
    behaviorRadar: { states: [], evidence: [], short_trap_risk: 0.1, long_trap_risk: 0.1, two_sided_sweep_risk: 0.1 },
    regimeInfo,
    entryEngine: engine,
    dataQuality: { healthy: true, hasOrderBook: true, hasAggressor: true, depthStale: false },
    riskContext: { equityVnd: 500_000_000, maxRiskPerTradePct: 0.02, maxRiskPerTradeVnd: 5_000_000, desiredContracts: 5, maxContracts: 5 },
  });
  assert.equal(step1.state, 'WATCH_LONG');
  assert.equal(step1.action, 'WAIT');
  assert.ok(fsm.getWatchedSetup(), 'watchedSetup memory must be stored');
  assert.equal(fsm.getWatchedSetup().zonePrice, 1750.0);

  // Bar 2: Sweeps 6pt below support down to 1744.0 (still closing below 1750 -> falling knife) -> SWEEP_DETECTED
  const bars2 = [
    ...bars1,
    ...makeBars([{ o: 1750.2, h: 1750.3, l: 1744.0, c: 1746.5, v: 1800 }], bars1[2].closeTs),
  ];
  const step2 = fsm.step({
    ts: bars2[3].closeTs,
    contract: '41I1GC000',
    currentPrice: 1746.5,
    bars: bars2,
    liquidityMap,
    behaviorRadar: { states: [], evidence: ['SWEEP_BELOW_1750'], short_trap_risk: 0.25, long_trap_risk: 0.1, two_sided_sweep_risk: 0.15 },
    regimeInfo,
    entryEngine: engine,
    dataQuality: { healthy: true, hasOrderBook: true, hasAggressor: true, depthStale: false },
    riskContext: { equityVnd: 500_000_000, maxRiskPerTradePct: 0.02, maxRiskPerTradeVnd: 5_000_000, desiredContracts: 5, maxContracts: 5 },
  });
  assert.equal(step2.state, 'SWEEP_DETECTED');
  assert.equal(step2.action, 'WAIT');
  assert.equal(fsm.getWatchedSetup().sweepExtremePrice, 1744.0);

  // Bar 3: Seller exhaustion + closes back above 1750.0 at 1750.5 -> READY_LONG + complete EntryContract!
  const bars3 = [
    ...bars2,
    ...makeBars([{ o: 1746.5, h: 1751.0, l: 1746.2, c: 1750.5, v: 1300 }], bars2[3].closeTs),
  ];
  const step3 = fsm.step({
    ts: bars3[4].closeTs,
    contract: '41I1GC000',
    currentPrice: 1750.5,
    bars: bars3,
    liquidityMap,
    behaviorRadar: {
      states: [BEHAVIOR_STATES.SELLER_EXHAUSTION, BEHAVIOR_STATES.FAILED_BREAKDOWN],
      evidence: ['SELL_FLOW_DECLINING', 'RECLAIMED_1750'],
      short_trap_risk: 0.72,
      long_trap_risk: 0.1,
      two_sided_sweep_risk: 0.2,
    },
    regimeInfo: { ...regimeInfo, noise_band: { low: 1744.0, high: 1751.0 } },
    entryEngine: engine,
    dataQuality: { healthy: true, hasOrderBook: true, hasAggressor: true, depthStale: false },
    riskContext: { equityVnd: 500_000_000, maxRiskPerTradePct: 0.02, maxRiskPerTradeVnd: 5_000_000, desiredContracts: 5, maxContracts: 5 },
  });
  assert.equal(step3.state, 'READY_LONG');
  assert.equal(step3.action, 'ENTER');
  assert.ok(step3.entryContract, 'Must emit full EntryContract upon reclaim confirmation');
  assert.equal(step3.entryContract.side, 'LONG');
  assert.equal(step3.entryContract.entry_type, 'SWEEP_RECLAIM');
  assert.ok(step3.entryContract.stop_price < 1744.0, 'SL must sit strictly outside sweep extreme 1744.0');
  assert.ok(step3.entryContract.position_size >= 1);
});

test('TC-08: Stateful FSM Timeout (WATCH_EXPIRED after 25m) & Acceptance Invalidation (WATCH_INVALIDATED_ACCEPTANCE)', () => {
  const engine = new RegimeEntryLocationEngine();
  const t0 = Date.parse('2026-12-16T03:00:00.000Z');
  const regimeInfo = {
    regime: 'RANGE_NORMAL',
    confidence: 0.75,
    range_high: 1760.0,
    range_low: 1750.0,
    range_mid: 1755.0,
    range_width_pts: 10.0,
    range_too_narrow: false,
    atr: 2.0,
  };
  const touchBars = makeBars([
    { o: 1754, h: 1754.5, l: 1752, c: 1752.5, v: 900 },
    { o: 1752.5, h: 1753, l: 1750.1, c: 1750.2, v: 900 },
  ], t0);

  // Case (a): TTL expiration after 25 minutes (default TTL = 20m)
  const fsmTimeout = new DecisionStateMachine();
  const s1 = fsmTimeout.step({
    ts: touchBars[1].closeTs,
    contract: '41I1GC000',
    currentPrice: 1750.2,
    bars: touchBars,
    behaviorRadar: { states: [], evidence: [], short_trap_risk: 0.1, long_trap_risk: 0.1 },
    regimeInfo,
    entryEngine: engine,
    dataQuality: { healthy: true },
  });
  assert.equal(s1.state, 'WATCH_LONG');

  const expiredRes = fsmTimeout.step({
    ts: touchBars[1].closeTs + 25 * 60_000,
    contract: '41I1GC000',
    currentPrice: 1751.0,
    bars: touchBars,
    behaviorRadar: { states: [], evidence: [] },
    regimeInfo,
    entryEngine: engine,
    dataQuality: { healthy: true },
  });
  assert.equal(expiredRes.state, 'FLAT');
  assert.equal(fsmTimeout.getWatchedSetup(), null);
  assert.ok(expiredRes.reasonCodes.includes('WATCH_EXPIRED'));

  // Case (b): 3 bars closing below 1742 / DIRECTIONAL_ACCEPTANCE_DOWN -> WATCH_INVALIDATED_ACCEPTANCE
  const fsmInv = new DecisionStateMachine();
  fsmInv.step({
    ts: touchBars[1].closeTs,
    contract: '41I1GC000',
    currentPrice: 1750.2,
    bars: touchBars,
    behaviorRadar: { states: [], evidence: [] },
    regimeInfo,
    entryEngine: engine,
    dataQuality: { healthy: true },
  });
  const breakBars = [
    ...touchBars,
    ...makeBars([
      { o: 1746.0, h: 1746.2, l: 1741.0, c: 1741.5, v: 1500 },
      { o: 1741.5, h: 1742.0, l: 1740.2, c: 1740.8, v: 1400 },
      { o: 1740.8, h: 1741.5, l: 1739.5, c: 1740.0, v: 1300 },
    ], touchBars[1].closeTs),
  ];
  const invRes = fsmInv.step({
    ts: breakBars[4].closeTs,
    contract: '41I1GC000',
    currentPrice: 1740.0,
    bars: breakBars,
    behaviorRadar: { states: [BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_DOWN], evidence: ['ACCEPTED_BELOW_1742'] },
    regimeInfo,
    entryEngine: engine,
    dataQuality: { healthy: true },
  });
  assert.equal(invRes.state, 'FLAT');
  assert.equal(fsmInv.getWatchedSetup(), null);
  assert.ok(invRes.reasonCodes.includes('WATCH_INVALIDATED_ACCEPTANCE'));
});

test('TC-09: Wide SL (10.5pt outside noiseBand) auto-reduces size from 5 -> 4 (and supports 2-tranche scale-in) without squeezing SL', () => {
  // equityVnd=250M, 2% risk budget = 5,000,000 VND.
  // entry=1750, noiseBand low=1740.5 + noiseBuffer=1.0 -> stop_price=1739.5 (risk_points=10.5pt).
  // total risk per contract = (10.5 + 0.6 fee + 0.7 slSlip) * 100k = 11.8 * 100k = 1,180,000 VND.
  // floor(5,000,000 / 1,180,000) = 4 contracts!
  const res = computeAdaptiveStopAndSize({
    entry: 1750.0,
    side: 'LONG',
    invalidationPrice: 1746.0, // naive stop inside noiseBand -> Noise-Zone Guard pushes to 1740.5!
    regimeInfo: {
      regime: 'VOLATILE_TWO_SIDED',
      atr: 2.0,
      noise_band: { low: 1740.5, high: 1754.0 },
    },
    noiseBufferOverride: 1.0,
    equityVnd: 250_000_000,
    maxRiskPerTradePct: 0.02,
    maxRiskPerTradeVnd: 5_000_000,
    desiredContracts: 5,
    maxContracts: 5,
    feePts: 0.6,
    slSlippagePts: 0.7,
    scaleInEnabled: true,
  });

  assert.equal(res.valid, true);
  assert.equal(res.pushed_outside_noise, true);
  assert.equal(res.stop_price, 1739.5);
  assert.equal(res.risk_points, 10.5);
  assert.equal(res.position_size, 4, 'Size must auto-reduce from 5 to 4 contracts to stay inside 5M VND risk budget');
  assert.equal(res.size_reduced, true);
  assert.equal(res.scale_in_enabled, true);
  assert.equal(res.tranches.length, 2);
  assert.equal(res.tranches[0].quantity + res.tranches[1].quantity, 4);
  assert.equal(res.tranches[0].stop_price, 1739.5);
  assert.equal(res.tranches[1].stop_price, 1739.5);
});

test('TC-10: V14 Execution Gate (V14_VETO_GATE_MODE) blocks 5M Breakout Short chase after 8pt Marubozu with V14_VETO_LATE_IMPULSE & 0 orders placed', async () => {
  const { V14ExecutionBridge } = require('../../../src/derivatives/v14');
  const bridge = new V14ExecutionBridge({
    env: {
      V14_EXECUTION_ENABLED: 'true',
      V14_EXECUTION_MODE: 'VETO_GATE',
    },
  });

  let orderCoordinatorCalls = 0;
  const mockOrderCoordinator = {
    submitEntry: async () => {
      orderCoordinatorCalls += 1;
      return { accepted: true };
    },
  };

  const marubozuBars = makeBars([
    { o: 1758.0, h: 1758.2, l: 1750.0, c: 1750.0, v: 2400 }, // 8pt bearish Marubozu!
  ]);
  const gateRes = bridge.evaluateLegacyEntry({
    source: '5M_BREAKOUT',
    side: 'SHORT',
    entryPrice: 1750.0,
    isReverse: false,
    bars: marubozuBars,
    candle: marubozuBars[0],
  }, null);

  if (gateRes.allowed) {
    await mockOrderCoordinator.submitEntry();
  }

  assert.equal(gateRes.allowed, false);
  assert.equal(gateRes.vetoed, true);
  assert.equal(gateRes.reasonCode, 'V14_VETO_LATE_IMPULSE');
  assert.equal(orderCoordinatorCalls, 0, 'OrderCoordinator MUST receive 0 orders when vetoed by V14');

  // Also verify blind AUTO_REVERSE is blocked under VETO_GATE
  const revRes = bridge.evaluateLegacyEntry({
    source: 'AUTO_REVERSE',
    side: 'LONG',
    entryPrice: 1751.0,
    isReverse: true,
    bars: [],
  }, null);
  assert.equal(revRes.allowed, false);
  assert.equal(revRes.reasonCode, 'V14_VETO_BLIND_REVERSE_BLOCKED');

  // Verify PRIMARY mode locks legacy paths and builds valid EntryContract orderPlan
  const primaryBridge = new V14ExecutionBridge({
    env: {
      V14_EXECUTION_ENABLED: 'true',
      V14_EXECUTION_MODE: 'PRIMARY',
    },
  });
  const legacyBlocked = primaryBridge.evaluateLegacyEntry({ source: '1M', side: 'LONG', entryPrice: 1750 }, null);
  assert.equal(legacyBlocked.allowed, false);
  assert.equal(legacyBlocked.reasonCode, 'V14_PRIMARY_MODE_LEGACY_LOCKED');
});

test('TC-12: Ephemeral Disk Persistence Fallback (Render Free restart survival via GoogleSheet + Telegram daily digest & /v14status /v14report)', async () => {
  const prevShadow = process.env.V14_SHADOW_ENABLED;
  const prevContract = process.env.ENTRADE_ACTIVE_CONTRACT;
  const tmpJournal = path.join(os.tmpdir(), `v14_tc12_j_${Date.now()}.jsonl`);
  const tmpSummary = path.join(os.tmpdir(), `v14_tc12_s_${Date.now()}.json`);

  try {
    volumeScalper.reset();
    process.env.V14_SHADOW_ENABLED = 'true';
    process.env.ENTRADE_ACTIVE_CONTRACT = '41I1GC000';

    const now = Date.parse('2026-12-16T03:00:00.000Z');
    volumeScalper._setTestState({
      lastQuote: {
        price: 1755,
        bid: 1754.8,
        ask: 1755.2,
        ts: now,
        receivedTs: now,
        contractId: '41I1GC000',
        orderbook: { bids: [{ price: 1754.8, vol: 120 }], asks: [{ price: 1755.2, vol: 110 }], totalBidDepth: 120, totalAskDepth: 110 },
      },
    });
    const closed1m = makeBars(
      Array.from({ length: 12 }, (_, idx) => ({ o: 1754.5, h: 1756, l: 1754, c: 1755 + (idx % 2) * 0.2, v: 900 })),
      now - 12 * 60_000
    );
    volumeScalper._evaluateV14ShadowNonBlocking(
      closed1m[closed1m.length - 1],
      closed1m,
      { bias: 'NEUTRAL' },
      { omsState: 'FLAT', activePosition: null },
      { ts: now, journalFilePath: tmpJournal }
    );

    // Flush shadow digest to external GoogleSheet + Telegram BEFORE simulated Node.js process restart / ephemeral disk wipe
    const syncedPayloads = [];
    const sentDigests = [];
    const flushRes = await volumeScalper.flushV14ShadowDigest({
      syncFn: async (payload) => {
        syncedPayloads.push(payload);
        return { success: true };
      },
      telegramSender: async (msg) => {
        sentDigests.push(msg);
      },
      backupFilePath: tmpSummary,
    });

    assert.equal(flushRes.flushed, true);
    assert.equal(flushRes.syncedToSheet, true);
    assert.equal(flushRes.telegramSent, true);
    assert.equal(syncedPayloads.length, 1);
    assert.equal(syncedPayloads[0].action, 'appendV14ShadowSummary');
    assert.equal(syncedPayloads[0].data.totalCycles, 1);
    assert.equal(syncedPayloads[0].data.liveBrokerCalls, 0);
    assert.match(sentDigests[0], /V14 SHADOW DAILY DIGEST/);

    // Verify Executive Telegram formatters (/v14status & /v14report)
    const { formatV14StatusMessage, formatV14ReportMessage } = require('../../../src/botHandler');
    const summaryBeforeRestart = volumeScalper.getV14ShadowSummary();
    const statusMsg = formatV14StatusMessage(summaryBeforeRestart, volumeScalper.getState());
    const reportMsg = formatV14ReportMessage(summaryBeforeRestart);
    assert.match(statusMsg, /V14 \/ V15 EXECUTIVE STATUS/);
    assert.match(statusMsg, /41I1GC000/);
    assert.match(reportMsg, /V14 \/ V15 SHADOW/);
    assert.match(reportMsg, /Good Skip vs Missed Opportunity/);

    // Simulate Render Free restart wiping local in-memory state & ephemeral journal file
    volumeScalper.reset();
    try { fs.unlinkSync(tmpJournal); } catch (_) { /* wiped */ }
    assert.equal(fs.existsSync(tmpJournal), false);
    // External audit trail remains 100% intact in Google Sheet payloads & Telegram daily digest!
    assert.equal(syncedPayloads[0].data.totalCycles, 1);
    assert.equal(sentDigests.length, 1);
  } finally {
    volumeScalper.reset();
    if (prevShadow === undefined) delete process.env.V14_SHADOW_ENABLED;
    else process.env.V14_SHADOW_ENABLED = prevShadow;
    if (prevContract === undefined) delete process.env.ENTRADE_ACTIVE_CONTRACT;
    else process.env.ENTRADE_ACTIVE_CONTRACT = prevContract;
    try { fs.unlinkSync(tmpJournal); } catch (_) { /* ignore */ }
    try { fs.unlinkSync(tmpSummary); } catch (_) { /* ignore */ }
  }
});

test('V151-01: Big Long with brief 1M pause (RSI healthy, MACD bullish, Buyers dominant in book & flow) -> refuses counter-trend SHORT', () => {
  const sdmEngine = new SupplyDemandMomentumEngine();
  const entryEngine = new RegimeEntryLocationEngine();

  // 20-bar Big Long uptrend pausing slightly on bar 19 without divergence
  const prices = [
    1740, 1741.2, 1742.5, 1743.4, 1744.8, 1746.0, 1747.1, 1748.5, 1749.8, 1751.0,
    1752.4, 1753.6, 1755.0, 1756.2, 1757.5, 1758.8, 1760.2, 1761.5, 1762.8, 1762.5,
  ];
  const bars = makeBars(prices.map((c, i) => ({
    o: i === 0 ? c - 0.5 : prices[i - 1],
    h: Math.max(c, i === 0 ? c : prices[i - 1]) + 0.4,
    l: Math.min(c, i === 0 ? c : prices[i - 1]) - 0.2,
    c,
    v: 1200,
  })));

  const sdm = sdmEngine.analyze({
    bars,
    flow: { aggressiveBuyVol: 1600, aggressiveSellVol: 550, delta: 1050, buyRateTrend: 'RISING', aggressorKnown: true },
    orderbook: { totalBidDepth: 850, totalAskDepth: 320, spreadPts: 0.1, bidReplenished: true, fresh: true },
    behaviorRadar: { states: [BEHAVIOR_STATES.FAILED_BREAKOUT] }, // even with a minor 1M upper wick
    dataQuality: { hasOrderBook: true, depthStale: false, hasAggressor: true },
  });

  assert.equal(sdm.dominantSide, 'BUYERS');
  assert.ok(sdm.dominanceScore >= 0.4, `Expected strong buyer dominance, got ${sdm.dominanceScore}`);
  assert.equal(sdm.momentumState, 'STRONG_BULL');
  assert.ok(sdm.counterTrendEvidence.SHORT.score < 40, `Expected weak counter-trend SHORT evidence, got ${sdm.counterTrendEvidence.SHORT.score}`);

  const regimeInfo = entryEngine.classifyRegime({ bars, baselineVolPerBar: 1000, dataQuality: { healthy: true } });
  const evalShort = entryEngine.evaluateEntryLocation({
    side: 'SHORT',
    bars,
    currentPrice: 1762.5,
    regimeInfo,
    liquidityMap: { zones: [], nearestAbove: null, nearestBelow: null },
    behaviorRadar: { states: [BEHAVIOR_STATES.FAILED_BREAKOUT], short_trap_risk: 0.1, long_trap_risk: 0.35 },
    supplyDemandMomentum: sdm,
    higherTfBias: 'UP',
  });

  assert.ok(evalShort.score < 60, `Must NOT allow blind counter-trend SHORT during dominant Big Long (got score=${evalShort.score})`);
  assert.ok(evalShort.reason_codes.includes('BUYERS_DOMINANT_HEADWIND'));
});

test('V151-02: Big Long genuine top reversal (RSI/MACD bearish divergence + Sellers dominate flow & Ask wall) -> confirms reversal evidence (non-mechanical)', () => {
  const sdmEngine = new SupplyDemandMomentumEngine();

  // Construct 24 bars: strong rally to first peak (bar 10 @ 1765, high RSI), pullback to 1759,
  // weaker push to higher price peak (bar 22 @ 1766.2 -> lower RSI/MACD hist), then sharp sell bar 23 @ 1764.0
  const seq = [
    1748, 1750, 1752.5, 1755, 1757.5, 1760, 1762, 1763.5, 1764.8, 1765.0,
    1763.5, 1761.5, 1759.8, 1760.5, 1761.8, 1762.8, 1763.6, 1764.3, 1764.9, 1765.4,
    1765.8, 1766.2, 1765.5, 1764.0,
  ];
  const bars = makeBars(seq.map((c, i) => ({
    o: i === 0 ? c - 0.5 : seq[i - 1],
    h: Math.max(c, i === 0 ? c : seq[i - 1]) + 0.3,
    l: Math.min(c, i === 0 ? c : seq[i - 1]) - 0.3,
    c,
    v: i >= 22 ? 1900 : 1100,
  })));

  const sdm = sdmEngine.analyze({
    bars,
    flow: { aggressiveBuyVol: 450, aggressiveSellVol: 1750, delta: -1300, sellRateTrend: 'RISING', aggressorKnown: true },
    orderbook: { totalBidDepth: 280, totalAskDepth: 920, spreadPts: 0.1, askReplenished: true, fresh: true },
    behaviorRadar: { states: [BEHAVIOR_STATES.FAILED_BREAKOUT, BEHAVIOR_STATES.POSSIBLE_BUY_ABSORPTION] },
    dataQuality: { hasOrderBook: true, depthStale: false, hasAggressor: true },
  });

  assert.equal(sdm.dominantSide, 'SELLERS');
  assert.equal(sdm.divergence.type, 'BEARISH');
  assert.ok(sdm.counterTrendEvidence.SHORT.score >= 65, `Genuine multi-source reversal must score >= 65, got ${sdm.counterTrendEvidence.SHORT.score}`);
});

test('V151-03: Big Short tight consolidation flag with dominant sellers + bearish RSI/MACD -> qualifies TREND_FLAG_CONTINUATION', () => {
  const sdmEngine = new SupplyDemandMomentumEngine();
  const entryEngine = new RegimeEntryLocationEngine();

  // Steady downtrend followed by a tight 3-bar flag pause and clean downward resumption
  const seq = [
    1770, 1768.5, 1767.2, 1765.8, 1764.5, 1763.0, 1761.6, 1760.2, 1759.0, 1757.8,
    1756.5, 1755.5, 1755.8, 1755.3, 1755.6, 1753.8,
  ];
  const bars = makeBars(seq.map((c, i) => ({
    o: i === 0 ? c + 0.5 : seq[i - 1],
    h: Math.max(c, i === 0 ? c : seq[i - 1]) + 0.3,
    l: Math.min(c, i === 0 ? c : seq[i - 1]) - 0.3,
    c,
    v: i === 15 ? 1600 : (i >= 12 ? 650 : 1200),
  })));

  const sdm = sdmEngine.analyze({
    bars,
    flow: { aggressiveBuyVol: 350, aggressiveSellVol: 1450, delta: -1100, sellRateTrend: 'RISING', aggressorKnown: true },
    orderbook: { totalBidDepth: 260, totalAskDepth: 780, spreadPts: 0.1, askReplenished: true, fresh: true },
    behaviorRadar: { states: [BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_DOWN] },
    dataQuality: { hasOrderBook: true, depthStale: false, hasAggressor: true },
  });

  assert.equal(sdm.dominantSide, 'SELLERS');
  assert.equal(sdm.continuationFlag.SHORT.qualified, true);

  const regimeInfo = entryEngine.classifyRegime({
    bars,
    baselineVolPerBar: 1000,
    behaviorRadar: { states: [BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_DOWN] },
    dataQuality: { healthy: true },
  });
  const evalShort = entryEngine.evaluateEntryLocation({
    side: 'SHORT',
    bars,
    currentPrice: 1753.8,
    regimeInfo,
    liquidityMap: {
      zones: [{ zone_id: 'Z_LOW', side: 'BELOW_PRICE', lower_price: 1744, upper_price: 1745, distance_points: 8.8, estimated_attraction_score: 0.85 }],
      nearestBelow: { zone_id: 'Z_LOW', lower_price: 1744, upper_price: 1745, distance_points: 8.8 },
      nearestAbove: null,
    },
    behaviorRadar: { states: [BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_DOWN], short_trap_risk: 0.08, long_trap_risk: 0.2 },
    supplyDemandMomentum: sdm,
    higherTfBias: 'DOWN',
  });

  assert.equal(evalShort.entry_type, 'TREND_FLAG_CONTINUATION');
  assert.equal(evalShort.is_late_entry, false);
  assert.ok(evalShort.score >= 70, `Expected high continuation flag score >= 70, got ${evalShort.score}`);
});

test('V151-04: V-Shape 9pt stop-hunt sweep (single Marubozu with NO follow-through, immediate buyer snapback) -> recovers & triggers READY_LONG', () => {
  const fsm = new DecisionStateMachine();
  const entryEngine = new RegimeEntryLocationEngine();
  const t0 = Date.parse('2026-12-16T03:00:00.000Z');
  const regimeInfo = {
    regime: 'VOLATILE_TWO_SIDED',
    confidence: 0.80,
    range_high: 1765.0,
    range_low: 1750.0,
    range_mid: 1757.5,
    range_width_pts: 15.0,
    range_too_narrow: false,
    atr: 2.2,
    noise_band: { low: 1741.2, high: 1752.0 },
  };
  const liquidityMap = {
    zones: [{ zone_id: 'Z_UP', side: 'ABOVE_PRICE', lower_price: 1765.0, upper_price: 1766.0, distance_points: 14.5, estimated_attraction_score: 0.9 }],
    nearestAbove: { zone_id: 'Z_UP', lower_price: 1765.0, upper_price: 1766.0, distance_points: 14.5 },
    nearestBelow: null,
  };

  // Bar 1: First touch 1750.2 -> WATCH_LONG
  const b1 = makeBars([
    { o: 1755, h: 1755.5, l: 1752.5, c: 1753, v: 900 },
    { o: 1753, h: 1753.2, l: 1750.1, c: 1750.2, v: 950 },
  ], t0);
  const r1 = fsm.step({
    ts: b1[1].closeTs,
    contract: '41I1GC000',
    currentPrice: 1750.2,
    bars: b1,
    liquidityMap,
    behaviorRadar: { states: [], short_trap_risk: 0.1, long_trap_risk: 0.1 },
    regimeInfo,
    entryEngine,
    dataQuality: { healthy: true },
  });
  assert.equal(r1.state, 'WATCH_LONG');

  // Bar 2: Sharp 9pt stop-hunt Marubozu down to 1741.2 (close 1743.5) -> stays SWEEP_DETECTED (waits 1 bar for follow-through!)
  const b2 = [...b1, ...makeBars([{ o: 1750.2, h: 1750.3, l: 1741.2, c: 1743.5, v: 2200 }], b1[1].closeTs)];
  const r2 = fsm.step({
    ts: b2[2].closeTs,
    contract: '41I1GC000',
    currentPrice: 1743.5,
    bars: b2,
    liquidityMap,
    behaviorRadar: { states: [], short_trap_risk: 0.25, long_trap_risk: 0.1 },
    regimeInfo,
    entryEngine,
    dataQuality: { healthy: true },
  });
  assert.equal(r2.state, 'SWEEP_DETECTED');

  // Bar 3: NO sell follow-through! Immediate V-shape snapback to 1750.6 with buyers dominant & FAILED_BREAKDOWN -> READY_LONG!
  const b3 = [...b2, ...makeBars([{ o: 1743.5, h: 1751.2, l: 1743.3, c: 1750.6, v: 1900 }], b2[2].closeTs)];
  const r3 = fsm.step({
    ts: b3[3].closeTs,
    contract: '41I1GC000',
    currentPrice: 1750.6,
    bars: b3,
    liquidityMap,
    behaviorRadar: { states: [BEHAVIOR_STATES.FAILED_BREAKDOWN, BEHAVIOR_STATES.POSSIBLE_SELL_ABSORPTION], short_trap_risk: 0.78, long_trap_risk: 0.1 },
    regimeInfo,
    supplyDemandMomentum: {
      dominantSide: 'BUYERS',
      dominanceScore: 0.55,
      momentumState: 'STRONG_BULL',
      divergence: { type: 'BULLISH', strength: 0.65, reasons: ['RSI_BULLISH_DIVERGENCE'] },
      counterTrendEvidence: { LONG: { score: 75, reasons: [] }, SHORT: { score: 15, reasons: [] } },
      continuationFlag: { LONG: { score: 0, qualified: false }, SHORT: { score: 0, qualified: false } },
    },
    entryEngine,
    dataQuality: { healthy: true },
    riskContext: { equityVnd: 500_000_000, maxRiskPerTradePct: 0.02, maxRiskPerTradeVnd: 5_000_000, desiredContracts: 5, maxContracts: 5 },
  });

  assert.equal(r3.state, 'READY_LONG');
  assert.equal(r3.action, 'ENTER');
  assert.ok(r3.entryContract.stop_price < 1741.2, 'Wide SL must protect outside 9pt sweep low 1741.2');
  assert.ok(r3.entryContract.position_size >= 1 && r3.entryContract.position_size <= 4, 'Size must auto-scale for wide stop');
});

test('V151-05: Wide Sideway 20pt (1740..1760) classified as WIDE_RANGE_TWO_SIDED & penalizes buying near macro ceiling', () => {
  const entryEngine = new RegimeEntryLocationEngine();
  // 40 bars oscillating twice across a 20pt range (1740 -> 1760 -> 1741 -> 1758.5)
  const pathPts = [
    1742, 1744, 1747, 1750, 1753, 1756, 1758.5, 1760, 1758, 1755,
    1752, 1749, 1746, 1743, 1740.5, 1740, 1742, 1745, 1748, 1751,
    1754, 1757, 1759.5, 1758, 1755, 1751, 1747, 1743, 1740.5, 1742,
    1744, 1746.5, 1749, 1751.5, 1753.5, 1755.5, 1757, 1758, 1758.8, 1759.0,
  ];
  const bars = makeBars(pathPts.map((c, i) => ({
    o: i === 0 ? c : pathPts[i - 1],
    h: Math.max(c, i === 0 ? c : pathPts[i - 1]) + 0.3,
    l: Math.min(c, i === 0 ? c : pathPts[i - 1]) - 0.3,
    c,
    v: 1000,
  })));

  const regimeInfo = entryEngine.classifyRegime({ bars, baselineVolPerBar: 1000, dataQuality: { healthy: true } });
  assert.equal(regimeInfo.regime, 'WIDE_RANGE_TWO_SIDED');
  assert.ok(regimeInfo.macro_box && regimeInfo.macro_box.width_pts >= 19.0);

  const evalLongAtTop = entryEngine.evaluateEntryLocation({
    side: 'LONG',
    bars,
    currentPrice: 1759.0,
    regimeInfo,
    liquidityMap: { zones: [], nearestAbove: null, nearestBelow: null },
    behaviorRadar: { states: [], short_trap_risk: 0.1, long_trap_risk: 0.2 },
    dataQuality: { healthy: true },
  });
  assert.ok(evalLongAtTop.reason_codes.includes('WIDE_RANGE_NEAR_UPPER_CEILING_NO_LONG'));
  assert.ok(evalLongAtTop.score < 55, `Must NOT chase LONG at 1759 near 1760 macro ceiling (got score=${evalLongAtTop.score})`);
});

test('V151-06: SupplyDemandMomentumEngine gracefully redistributes weights on missing/stale SSI & VPS feeds', () => {
  const sdmEngine = new SupplyDemandMomentumEngine();
  const bars = makeBars([
    { o: 1750, h: 1751, l: 1749.8, c: 1750.8, v: 900 },
    { o: 1750.8, h: 1752, l: 1750.6, c: 1751.8, v: 1000 },
    { o: 1751.8, h: 1753.2, l: 1751.5, c: 1753.0, v: 1100 },
    { o: 1753.0, h: 1754.5, l: 1752.8, c: 1754.2, v: 1200 },
    { o: 1754.2, h: 1755.5, l: 1754.0, c: 1755.3, v: 1300 },
  ]);

  const res = sdmEngine.analyze({
    bars,
    flow: { aggressiveBuyVol: 0, aggressiveSellVol: 0, aggressorKnown: false },
    orderbook: { totalBidDepth: 500, totalAskDepth: 100, fresh: false },
    dataQuality: { hasOrderBook: false, depthStale: true, hasAggressor: false },
  });

  assert.equal(res.orderbookSummary.available, false);
  assert.equal(res.aggressorSummary.available, false);
  assert.equal(res.dataCoverage, 'OHLCV_MOMENTUM_ONLY');
  assert.ok(res.dominanceScore > 0, 'Must still compute valid positive momentum/CLV dominance without inventing L2/SSI');
  assert.ok(Number.isFinite(res.rsi) && res.rsi > 50);
});




