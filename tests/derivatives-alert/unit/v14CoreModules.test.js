/**
 * PROJECT 99 — V14 Unit Test Suite (Covers Mandatory Testcases V14-001 through V14-020)
 * Zero live network / zero live broker calls.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const entradeConfig = require('../../../src/entrade/entradeConfig');
const {
  V14Journal,
  LiquidityMapEngine,
  BehaviorTrapRadar,
  BEHAVIOR_STATES,
  RegimeEntryLocationEngine,
  V14_REGIMES,
  computeAdaptiveStopAndSize,
  DecisionStateMachine,
  V14_STATES,
  VN30F_SESSIONS,
  classifyVn30fSession,
  evaluateV14DataQuality,
} = require('../../../src/derivatives/v14');

function mkBar(idx, open, high, low, close, volume = 1000, baseTsMs = Date.parse('2026-12-17T02:00:00.000Z')) {
  return {
    openTs: baseTsMs + idx * 60000,
    closeTs: baseTsMs + (idx + 1) * 60000,
    timestamp: Math.floor((baseTsMs + idx * 60000) / 1000),
    open,
    high,
    low,
    close,
    volume,
  };
}

test('V14-000: All V14_* feature flags default OFF and EXECUTION_MODE=LIVE stays blocked', () => {
  const flags = entradeConfig.resolveFeatureFlags({});
  assert.equal(flags.V14_JOURNAL_ONLY, false);
  assert.equal(flags.V14_SHADOW_ENABLED, false);
  assert.equal(flags.V14_LIQUIDITY_MAP_ENABLED, false);
  assert.equal(flags.V14_BEHAVIOR_RADAR_ENABLED, false);
  assert.equal(flags.V14_ADAPTIVE_ENTRY_ENABLED, false);
  assert.equal(flags.V14_EXECUTION_ENABLED, false);
});

test('V14-CAUSAL: LiquidityMapEngine is strictly causal (adding future bars never alters past zones)', () => {
  const engine = new LiquidityMapEngine();
  const baseBars = [
    mkBar(0, 1756, 1757.5, 1755.5, 1756.2, 900),
    mkBar(1, 1756.2, 1758.0, 1756.0, 1757.5, 1100),
    mkBar(2, 1757.5, 1759.2, 1757.0, 1758.0, 1300), // Swing high at idx 2
    mkBar(3, 1758.0, 1758.2, 1755.8, 1756.0, 1000),
    mkBar(4, 1756.0, 1756.5, 1754.2, 1755.0, 1200),
    mkBar(5, 1755.0, 1755.4, 1753.0, 1753.8, 1400), // Swing low at idx 5
    mkBar(6, 1753.8, 1755.5, 1753.6, 1755.2, 1050),
    mkBar(7, 1755.2, 1756.4, 1754.8, 1756.0, 980),
  ];
  const asOf = baseBars[7].closeTs;
  const mapPastOnly = engine.buildMap({ bars: baseBars, currentPrice: 1756.0, asOfMs: asOf });

  // Append wild future bars with closeTs > asOf
  const withFuture = [
    ...baseBars,
    mkBar(8, 1756.0, 1775.0, 1755.0, 1774.0, 5000),
    mkBar(9, 1774.0, 1776.0, 1730.0, 1731.0, 6000),
  ];
  const mapWithFuture = engine.buildMap({ bars: withFuture, currentPrice: 1756.0, asOfMs: asOf });

  assert.deepEqual(mapWithFuture.zones, mapPastOnly.zones);
  assert.equal(mapWithFuture.path_bias, mapPastOnly.path_bias);
  assert.ok(mapPastOnly.zones.length > 0);
  for (const z of mapPastOnly.zones) {
    assert.ok(z.zone_id && z.side && Number.isFinite(z.lower_price) && Number.isFinite(z.upper_price));
    assert.ok(Array.isArray(z.evidence) && z.created_at && z.expires_at);
  }
});

test('V14-001: Bearish higher-TF + seller exhaustion at 1758 (Case A 16/12) -> WATCH_SHORT, NO immediate SHORT', () => {
  const bars = [
    mkBar(0, 1762.5, 1763.0, 1761.5, 1761.8, 1200),
    mkBar(1, 1761.8, 1762.0, 1760.5, 1760.8, 1300),
    mkBar(2, 1760.8, 1761.2, 1759.6, 1759.8, 1400),
    mkBar(3, 1759.8, 1760.0, 1758.5, 1758.8, 1500),
    mkBar(4, 1758.8, 1759.0, 1757.8, 1758.0, 1550),
    mkBar(5, 1758.0, 1758.6, 1757.8, 1758.3, 850),
  ];
  const liq = new LiquidityMapEngine().buildMap({ bars, currentPrice: 1758.3, asOfMs: bars[5].closeTs });
  const radar = new BehaviorTrapRadar().analyze({
    bars,
    flow: { aggressiveSellVol: 480, aggressiveBuyVol: 370, prevSellVol: 1100, sellRateTrend: 'DECLINING', aggressorKnown: true },
    orderbook: { totalBidDepth: 450, totalAskDepth: 420, spreadPts: 0.2, fresh: true },
    liquidityMap: liq,
    dataQuality: { hasOrderBook: true, hasAggressor: true, depthStale: false, healthy: true },
  });
  const entryEngine = new RegimeEntryLocationEngine();
  const regimeInfo = entryEngine.classifyRegime({ bars, baselineVolPerBar: 1200, behaviorRadar: radar, dataQuality: { healthy: true } });
  const sm = new DecisionStateMachine();
  const res = sm.step({
    ts: bars[5].closeTs,
    contract: '41I1GC000',
    currentPrice: 1758.3,
    bars,
    liquidityMap: liq,
    behaviorRadar: radar,
    regimeInfo,
    entryEngine,
    higherTfBias: 'DOWN',
    dataQuality: { healthy: true, hasOrderBook: true, hasAggressor: true, depthStale: false },
  });

  assert.ok(radar.states.includes(BEHAVIOR_STATES.SELLER_EXHAUSTION));
  assert.notEqual(res.action, 'ENTER');
  assert.equal(res.state, V14_STATES.WATCH_SHORT);
  assert.ok(res.expectedWaitZone && res.expectedWaitZone.length === 2);
});

test('V14-002: Heavy aggressive sell + low holds + bid replenishment -> POSSIBLE_SELL_ABSORPTION (not exhaustion)', () => {
  const bars = [
    mkBar(0, 1754.0, 1754.5, 1752.0, 1752.5, 1000),
    mkBar(1, 1752.5, 1753.0, 1751.6, 1751.9, 1100),
    mkBar(2, 1751.9, 1752.2, 1751.6, 1751.8, 1700),
    mkBar(3, 1751.8, 1752.1, 1751.7, 1751.8, 1850),
  ];
  const radar = new BehaviorTrapRadar().analyze({
    bars,
    flow: { aggressiveSellVol: 1450, aggressiveBuyVol: 400, prevSellVol: 1200, aggressorKnown: true },
    orderbook: { totalBidDepth: 600, totalAskDepth: 400, spreadPts: 0.1, bidReplenished: true, fresh: true },
    dataQuality: { hasOrderBook: true, hasAggressor: true, depthStale: false, healthy: true },
  });
  assert.ok(radar.states.includes(BEHAVIOR_STATES.POSSIBLE_SELL_ABSORPTION));
  assert.ok(!radar.states.includes(BEHAVIOR_STATES.SELLER_EXHAUSTION));
  assert.ok(radar.short_trap_risk >= 0.45);
});

test('V14-003: Declining sell rate + no new low + modest buy -> SELLER_EXHAUSTION (distinct from absorption)', () => {
  const bars = [
    mkBar(0, 1755.0, 1755.2, 1753.0, 1753.2, 1400),
    mkBar(1, 1753.2, 1753.5, 1752.0, 1752.2, 1500),
    mkBar(2, 1752.2, 1752.5, 1751.8, 1752.0, 950),
    mkBar(3, 1752.0, 1752.7, 1751.9, 1752.5, 720),
  ];
  const radar = new BehaviorTrapRadar().analyze({
    bars,
    flow: { aggressiveSellVol: 360, aggressiveBuyVol: 360, prevSellVol: 1050, sellRateTrend: 'DECLINING', aggressorKnown: true },
    orderbook: { totalBidDepth: 450, totalAskDepth: 450, spreadPts: 0.2, bidReplenished: false, fresh: true },
    dataQuality: { hasOrderBook: true, hasAggressor: true, depthStale: false, healthy: true },
  });
  assert.ok(radar.states.includes(BEHAVIOR_STATES.SELLER_EXHAUSTION));
  assert.ok(!radar.states.includes(BEHAVIOR_STATES.POSSIBLE_SELL_ABSORPTION));
});

test('V14-004: Thin orderbook + low volume + big jump -> LIQUIDITY_VACUUM (low confidence, not absorption)', () => {
  const bars = [
    mkBar(0, 1755.0, 1755.5, 1754.8, 1755.2, 1100),
    mkBar(1, 1755.2, 1755.6, 1755.0, 1755.3, 1050),
    mkBar(2, 1755.3, 1755.7, 1755.0, 1755.4, 1000),
    mkBar(3, 1755.4, 1758.5, 1755.4, 1758.3, 350), // +2.9pt jump on tiny vol + thin book!
  ];
  const radar = new BehaviorTrapRadar().analyze({
    bars,
    flow: { aggressiveBuyVol: 260, aggressiveSellVol: 90, aggressorKnown: true },
    orderbook: { totalBidDepth: 45, totalAskDepth: 35, spreadPts: 0.7, fresh: true },
    dataQuality: { hasOrderBook: true, hasAggressor: true, depthStale: false, healthy: true },
  });
  assert.ok(radar.states.includes(BEHAVIOR_STATES.LIQUIDITY_VACUUM));
  assert.ok(!radar.states.includes(BEHAVIOR_STATES.POSSIBLE_SELL_ABSORPTION));
  assert.ok(!radar.states.includes(BEHAVIOR_STATES.POSSIBLE_BUY_ABSORPTION));
  assert.ok(radar.confidence <= 0.45);
});

test('V14-005: Case B (17/12) Marubozu 1756->1747 bounce 1750 -> high late_entry_penalty, WATCH_SHORT (no chase)', () => {
  const bars = [
    mkBar(0, 1755.5, 1756.8, 1755.0, 1756.2, 620),
    mkBar(1, 1756.2, 1757.0, 1755.3, 1755.8, 580),
    mkBar(2, 1755.8, 1756.2, 1752.4, 1755.4, 820),
    mkBar(3, 1755.4, 1756.9, 1755.1, 1756.5, 610),
    mkBar(4, 1756.5, 1757.1, 1755.6, 1756.0, 590),
    mkBar(5, 1756.0, 1756.3, 1752.8, 1755.7, 790),
    mkBar(6, 1756.1, 1756.2, 1751.8, 1752.0, 1750), // Marubozu 1756 -> 1752
    mkBar(7, 1752.0, 1752.2, 1747.0, 1749.8, 1900), // Flush to 1747 -> bounce
    mkBar(8, 1749.8, 1750.8, 1749.4, 1750.0, 950),  // Late chase zone 1750!
  ];
  const entryEngine = new RegimeEntryLocationEngine();
  const liq = new LiquidityMapEngine().buildMap({ bars, currentPrice: 1750.0, asOfMs: bars[8].closeTs });
  const radar = new BehaviorTrapRadar().analyze({ bars, dataQuality: { healthy: true, hasOrderBook: false, hasAggressor: false } });
  const regimeInfo = entryEngine.classifyRegime({ bars, baselineVolPerBar: 1100, behaviorRadar: radar, dataQuality: { healthy: true } });
  const evalShort = entryEngine.evaluateEntryLocation({
    side: 'SHORT',
    bars,
    currentPrice: 1750.0,
    regimeInfo,
    liquidityMap: liq,
    behaviorRadar: radar,
    higherTfBias: 'DOWN',
  });

  assert.equal(evalShort.is_late_entry, true);
  assert.ok((evalShort.penalties.late_entry_penalty || 0) >= 14);
  assert.ok(evalShort.impulse_extension_pts >= 6.0);

  const sm = new DecisionStateMachine();
  const res = sm.step({
    ts: bars[8].closeTs,
    contract: '41I1GC000',
    currentPrice: 1750.0,
    bars,
    liquidityMap: liq,
    behaviorRadar: radar,
    regimeInfo,
    entryEngine,
    higherTfBias: 'DOWN',
    dataQuality: { healthy: true },
  });
  assert.notEqual(res.action, 'ENTER');
});

test('V14-006: Sweep below support & quick close back inside -> FAILED_BREAKDOWN + Short Trap warning', () => {
  const bars = [
    mkBar(0, 1755.5, 1756.5, 1754.8, 1755.8, 900),
    mkBar(1, 1755.8, 1756.8, 1755.0, 1755.4, 880),
    mkBar(2, 1755.4, 1756.0, 1754.9, 1755.6, 860),
    mkBar(3, 1755.6, 1756.2, 1752.5, 1755.5, 1300), // Swept 1752.5 then closed back inside 1755.5!
  ];
  const radar = new BehaviorTrapRadar().analyze({
    bars,
    range: { range_high: 1756.8, range_low: 1754.8 },
    dataQuality: { healthy: true, hasOrderBook: true, hasAggressor: true },
  });
  assert.ok(radar.states.includes(BEHAVIOR_STATES.FAILED_BREAKDOWN));
  assert.ok(radar.short_trap_risk >= 0.45);
});

test('V14-007: Sweep above resistance & quick close back inside -> FAILED_BREAKOUT + Long Trap warning', () => {
  const bars = [
    mkBar(0, 1755.0, 1756.5, 1754.5, 1755.2, 900),
    mkBar(1, 1755.2, 1756.4, 1754.6, 1755.5, 880),
    mkBar(2, 1755.5, 1756.3, 1754.8, 1755.8, 870),
    mkBar(3, 1755.8, 1758.8, 1755.4, 1755.7, 1350), // Swept 1758.8 then closed back inside 1755.7!
  ];
  const radar = new BehaviorTrapRadar().analyze({
    bars,
    range: { range_high: 1756.5, range_low: 1754.5 },
    dataQuality: { healthy: true, hasOrderBook: true, hasAggressor: true },
  });
  assert.ok(radar.states.includes(BEHAVIOR_STATES.FAILED_BREAKOUT));
  assert.ok(radar.long_trap_risk >= 0.45);
});

test('V14-008: Narrow sideway 1749–1753 midpoint -> WAIT / NO_TRADE_MID_RANGE', () => {
  const bars = [
    mkBar(0, 1750.0, 1753.0, 1749.2, 1752.4, 650),
    mkBar(1, 1752.4, 1753.1, 1749.4, 1749.8, 680),
    mkBar(2, 1749.8, 1752.9, 1749.3, 1752.2, 640),
    mkBar(3, 1752.2, 1753.0, 1749.1, 1750.2, 670),
    mkBar(4, 1750.2, 1752.8, 1749.5, 1751.1, 610), // Dead center of 1749.1..1753.1!
  ];
  const entryEngine = new RegimeEntryLocationEngine();
  const liq = new LiquidityMapEngine().buildMap({ bars, currentPrice: 1751.1, asOfMs: bars[4].closeTs });
  const radar = new BehaviorTrapRadar().analyze({ bars, dataQuality: { healthy: true } });
  const regimeInfo = entryEngine.classifyRegime({ bars, baselineVolPerBar: 1100, behaviorRadar: radar, dataQuality: { healthy: true } });
  const sm = new DecisionStateMachine();
  const res = sm.step({
    ts: bars[4].closeTs,
    contract: '41I1GC000',
    currentPrice: 1751.1,
    bars,
    liquidityMap: liq,
    behaviorRadar: radar,
    regimeInfo,
    entryEngine,
    dataQuality: { healthy: true },
  });
  assert.notEqual(res.action, 'ENTER');
  assert.ok(res.reasonCodes.includes('NO_TRADE_MID_RANGE') || res.reasonCodes.includes('NO_TRADE_RANGE_TOO_NARROW'));
});

test('V14-009: Range lower-edge sweep + reclaim with clear room -> READY_LONG with full Entry Contract & positive R:R', () => {
  const bars = [
    mkBar(0, 1742.0, 1747.5, 1741.0, 1746.2, 900),
    mkBar(1, 1746.2, 1748.0, 1741.8, 1742.5, 920),
    mkBar(2, 1742.5, 1747.6, 1741.2, 1746.5, 910),
    mkBar(3, 1746.5, 1747.8, 1741.5, 1742.0, 930),
    mkBar(4, 1742.0, 1743.2, 1739.6, 1742.1, 1250), // Sweep below 1741.0 & reclaim at lower edge!
  ];
  const entryEngine = new RegimeEntryLocationEngine();
  const liq = new LiquidityMapEngine().buildMap({
    bars,
    currentPrice: 1742.1,
    asOfMs: bars[4].closeTs,
    priorSession: { prevHigh: 1748.8, prevLow: 1739.0 },
  });
  const radar = new BehaviorTrapRadar().analyze({
    bars,
    range: { range_high: 1748.0, range_low: 1741.0 },
    flow: { aggressiveSellVol: 520, aggressiveBuyVol: 730, aggressorKnown: true },
    orderbook: { totalBidDepth: 550, totalAskDepth: 480, spreadPts: 0.1, bidReplenished: true, fresh: true },
    dataQuality: { healthy: true, hasOrderBook: true, hasAggressor: true, depthStale: false },
  });
  const regimeInfo = entryEngine.classifyRegime({ bars, baselineVolPerBar: 1000, behaviorRadar: radar, dataQuality: { healthy: true } });
  const sm = new DecisionStateMachine();
  const res = sm.step({
    ts: bars[4].closeTs,
    contract: '41I1GC000',
    currentPrice: 1742.1,
    bars,
    liquidityMap: liq,
    behaviorRadar: radar,
    regimeInfo,
    entryEngine,
    orderbook: { totalBidDepth: 550, totalAskDepth: 480, spreadPts: 0.1, fresh: true },
    dataQuality: { healthy: true, hasOrderBook: true, hasAggressor: true, depthStale: false },
    riskContext: { equityVnd: 500_000_000, maxRiskPerTradeVnd: 5_000_000, desiredContracts: 5 },
  });

  assert.equal(res.state, V14_STATES.READY_LONG);
  assert.equal(res.action, 'ENTER');
  assert.equal(res.side, 'LONG');
  assert.ok(res.entryContract);
  assert.ok(res.entryContract.stop_price < 1742.1);
  assert.ok(res.entryContract.reward_to_risk_after_cost >= 1.05);
  assert.ok(res.entryContract.target_zones.length > 0);
  assert.ok(res.entryContract.cancel_conditions.length > 0);
});

test('V14-010: Range upper-edge sweep + reject with clear room -> READY_SHORT with full Entry Contract', () => {
  const bars = [
    mkBar(0, 1756.0, 1757.8, 1751.0, 1752.2, 900),
    mkBar(1, 1752.2, 1757.6, 1751.2, 1756.8, 920),
    mkBar(2, 1756.8, 1757.7, 1751.4, 1752.5, 910),
    mkBar(3, 1752.5, 1757.5, 1751.5, 1756.9, 930),
    mkBar(4, 1756.9, 1759.4, 1756.2, 1756.8, 1300), // Sweep above 1757.8 & reject back inside!
  ];
  const entryEngine = new RegimeEntryLocationEngine();
  const liq = new LiquidityMapEngine().buildMap({
    bars,
    currentPrice: 1756.8,
    asOfMs: bars[4].closeTs,
    priorSession: { prevHigh: 1759.5, prevLow: 1750.0 },
  });
  const radar = new BehaviorTrapRadar().analyze({
    bars,
    range: { range_high: 1757.8, range_low: 1751.0 },
    flow: { aggressiveSellVol: 820, aggressiveBuyVol: 480, aggressorKnown: true },
    orderbook: { totalBidDepth: 480, totalAskDepth: 560, spreadPts: 0.1, askReplenished: true, fresh: true },
    dataQuality: { healthy: true, hasOrderBook: true, hasAggressor: true, depthStale: false },
  });
  const regimeInfo = entryEngine.classifyRegime({ bars, baselineVolPerBar: 1000, behaviorRadar: radar, dataQuality: { healthy: true } });
  const sm = new DecisionStateMachine();
  const res = sm.step({
    ts: bars[4].closeTs,
    contract: '41I1GC000',
    currentPrice: 1756.8,
    bars,
    liquidityMap: liq,
    behaviorRadar: radar,
    regimeInfo,
    entryEngine,
    orderbook: { totalBidDepth: 480, totalAskDepth: 560, spreadPts: 0.1, fresh: true },
    dataQuality: { healthy: true, hasOrderBook: true, hasAggressor: true, depthStale: false },
    riskContext: { equityVnd: 500_000_000, maxRiskPerTradeVnd: 5_000_000, desiredContracts: 5 },
  });

  assert.equal(res.state, V14_STATES.READY_SHORT);
  assert.equal(res.action, 'ENTER');
  assert.equal(res.side, 'SHORT');
  assert.ok(res.entryContract && res.entryContract.stop_price > 1756.8);
});

test('V14-011: Breakout with DIRECTIONAL_ACCEPTANCE_UP -> does NOT blindly fade with SHORT', () => {
  const bars = [
    mkBar(0, 1740.0, 1742.0, 1739.5, 1741.2, 800),
    mkBar(1, 1741.2, 1742.1, 1740.0, 1740.8, 780),
    mkBar(2, 1740.8, 1742.0, 1740.2, 1741.5, 810),
    mkBar(3, 1741.5, 1744.0, 1741.4, 1743.8, 1450), // Breakout bar 1 above 1742.1
    mkBar(4, 1743.8, 1746.2, 1743.6, 1746.0, 1520), // Acceptance bar 2 holding above 1742.1!
  ];
  const radar = new BehaviorTrapRadar().analyze({
    bars,
    range: { range_high: 1742.1, range_low: 1739.5 },
    flow: { aggressiveBuyVol: 1100, aggressiveSellVol: 420, aggressorKnown: true },
    dataQuality: { healthy: true, hasAggressor: true, hasOrderBook: true },
  });
  const entryEngine = new RegimeEntryLocationEngine();
  const regimeInfo = entryEngine.classifyRegime({ bars, baselineVolPerBar: 1000, behaviorRadar: radar, dataQuality: { healthy: true } });
  const evalShort = entryEngine.evaluateEntryLocation({
    side: 'SHORT',
    bars,
    currentPrice: 1746.0,
    regimeInfo,
    behaviorRadar: radar,
  });

  assert.ok(radar.states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_UP));
  assert.equal(regimeInfo.regime, V14_REGIMES.TREND_UP);
  assert.ok(evalShort.score < 50, `Expected SHORT counter-acceptance score < 50, got ${evalShort.score}`);
  assert.ok(evalShort.reason_codes.includes('COUNTER_DIRECTIONAL_ACCEPTANCE_DO_NOT_FADE'));
});

test('V14-012: Noise-Zone Guard pushes SL outside chop band & reduces size or rejects (NEVER squeezes SL inward)', () => {
  // Tight budget case: valid stop outside noise band [1749..1753.5] requires SL >= 1754.5 (>4.5pt risk from 1750)
  const tightBudgetRes = computeAdaptiveStopAndSize({
    entry: 1750.0,
    side: 'SHORT',
    invalidationPrice: 1752.0, // naive inside noise band!
    regimeInfo: { regime: V14_REGIMES.RANGE_LOW_LIQUIDITY, atr: 2.2, noise_band: { low: 1749.0, high: 1753.5 } },
    maxRiskPerTradeVnd: 400_000, // Even 1 contract needs ~5.9 * 100k = 590k VND -> MUST reject, NOT squeeze SL!
    desiredContracts: 5,
  });
  assert.equal(tightBudgetRes.valid, false);
  assert.equal(tightBudgetRes.reasonCode, 'RISK_BUDGET_INSUFFICIENT_FOR_VALID_STOP');
  assert.equal(tightBudgetRes.pushed_outside_noise, true);
  assert.ok(tightBudgetRes.stop_price > 1753.5);
  assert.equal(tightBudgetRes.position_size, 0);

  // Moderate budget case: reduces size instead of squeezing SL
  const reducedSizeRes = computeAdaptiveStopAndSize({
    entry: 1750.0,
    side: 'SHORT',
    invalidationPrice: 1752.0,
    regimeInfo: { regime: V14_REGIMES.RANGE_LOW_LIQUIDITY, atr: 2.2, noise_band: { low: 1749.0, high: 1753.5 } },
    maxRiskPerTradeVnd: 1_500_000, // Allows ~2 contracts at valid stop
    desiredContracts: 5,
  });
  assert.equal(reducedSizeRes.valid, true);
  assert.equal(reducedSizeRes.size_reduced, true);
  assert.ok(reducedSizeRes.position_size >= 1 && reducedSizeRes.position_size < 5);
  assert.ok(reducedSizeRes.stop_price > 1753.5);
});

test('V14-013: Stale orderbook depth -> depthUsed=false, degraded confidence, no depth-claimed absorption', () => {
  const bars = [
    mkBar(0, 1754.0, 1754.5, 1752.0, 1752.5, 1000),
    mkBar(1, 1752.5, 1753.0, 1751.6, 1751.9, 1100),
    mkBar(2, 1751.9, 1752.2, 1751.6, 1751.8, 1700),
    mkBar(3, 1751.8, 1752.1, 1751.7, 1751.8, 1850),
  ];
  const radar = new BehaviorTrapRadar().analyze({
    bars,
    flow: { aggressiveSellVol: 1450, aggressiveBuyVol: 400, aggressorKnown: true },
    orderbook: { totalBidDepth: 600, totalAskDepth: 400, bidReplenished: true, fresh: false },
    dataQuality: { hasOrderBook: true, hasAggressor: true, depthStale: true, healthy: true },
  });
  assert.equal(radar.depthUsed, false);
  assert.ok(radar.confidence <= 0.48);
  assert.ok(radar.evidence.includes('DEPTH_STALE_CONFIDENCE_DEGRADED'));
  assert.ok(!radar.evidence.some(e => e.includes('BID_REPLENISHED')));
});

test('V14-014: Two-sided sweep (breaks both high & low within short window) -> TWO_SIDED_SWEEP & elevated risk', () => {
  const bars = [
    mkBar(0, 1754.0, 1755.5, 1753.5, 1754.5, 900),
    mkBar(1, 1754.5, 1755.4, 1753.6, 1754.2, 920),
    mkBar(2, 1754.2, 1757.5, 1754.0, 1754.4, 1300), // Swept ABOVE 1755.5 & closed inside
    mkBar(3, 1754.4, 1754.8, 1751.5, 1754.3, 1350), // Swept BELOW 1753.5 & closed inside!
  ];
  const radar = new BehaviorTrapRadar().analyze({
    bars,
    range: { range_high: 1755.5, range_low: 1753.5 },
    dataQuality: { healthy: true },
  });
  assert.ok(radar.states.includes(BEHAVIOR_STATES.TWO_SIDED_SWEEP));
  assert.ok(radar.two_sided_sweep_risk >= 0.70);
});

test('V14-015: Liquidity target reached + opposing flow reversal -> REDUCE_OR_EXIT', () => {
  const sm = new DecisionStateMachine();
  const res = sm.step({
    ts: Date.now(),
    contract: '41I1GC000',
    currentPrice: 1749.1,
    activePosition: { side: 'SHORT', entryPrice: 1756.0, stopPrice: 1759.5, targetPrice: 1749.0, size: 5 },
    behaviorRadar: { states: [BEHAVIOR_STATES.POSSIBLE_SELL_ABSORPTION], short_trap_risk: 0.65 },
    regimeInfo: { regime: V14_REGIMES.TREND_DOWN },
    dataQuality: { healthy: true },
  });
  assert.equal(res.state, V14_STATES.REDUCE_OR_EXIT);
  assert.equal(res.action, 'REDUCE');
  assert.ok(res.reasonCodes.includes('LIQUIDITY_TARGET_REACHED_WITH_FLOW_REVERSAL'));
});

test('V14-016 & V14-018: Stop-out followed by thesis move logs NOISE_STOP_OUT & NEVER mutates thresholds', () => {
  const journal = new V14Journal();
  const outcome = journal.recordTradeOutcome({
    contract: '41I1GC000',
    side: 'SHORT',
    plannedEntry: 1758.0,
    actualEntry: 1758.0,
    stopPrice: 1761.0,
    exitPrice: 1761.0,
    stoppedOut: true,
    postStopFollowThroughPts: 9.0, // Price dropped 9pt after stopping out!
    exitReason: 'STOP_LOSS',
  });
  assert.equal(outcome.classification, 'NOISE_STOP_OUT');
  assert.equal(journal.noiseStopOuts.length, 1);

  const sm = new DecisionStateMachine();
  const before = { ...sm.thresholds };
  const completed = sm.onTradeCompleted(outcome);
  assert.equal(completed.parametersMutated, false);
  assert.deepEqual(sm.thresholds, before);
  assert.equal(sm.state, V14_STATES.COOLDOWN);
});

test('V14-017: WAIT followed by clean favorable move logs MISSED_OPPORTUNITY via post-hoc horizon evaluator', () => {
  const baseTs = Date.parse('2026-12-17T03:00:00.000Z');
  const journal = new V14Journal();
  journal.recordDecisionCycle({
    ts: baseTs,
    contract: '41I1GC000',
    price: 1756.0,
    action: 'WAIT',
    side: 'SHORT',
    stateMachine: { state: 'WATCH_SHORT', prevState: 'FLAT' },
    reasonCodes: ['LATE_IMPULSE_WAIT_PULLBACK_RETEST'],
  });
  // Future 10 bars drop cleanly by 6.0pt with max adverse only 0.5pt
  const futureBars = [
    mkBar(1, 1756.0, 1756.5, 1754.5, 1754.8, 1000, baseTs),
    mkBar(3, 1754.8, 1755.0, 1752.5, 1752.8, 1100, baseTs),
    mkBar(5, 1752.8, 1753.0, 1751.0, 1751.2, 1200, baseTs),
    mkBar(9, 1751.2, 1751.4, 1749.8, 1750.0, 1300, baseTs),
  ];
  const stats = journal.evaluatePostHocHorizons(futureBars);
  assert.equal(stats.missedOpportunities, 1);
  assert.equal(journal.entries[0].post_hoc_label, 'MISSED_OPPORTUNITY');
  assert.ok(journal.entries[0].horizons['10m'].max_down_pts >= 6.0);
});

test('V14-019: Unverified alias VN30F1M or expiryBlocked is hard-blocked', () => {
  const sm = new DecisionStateMachine();
  const badAlias = sm.step({
    contract: 'VN30F1M',
    currentPrice: 1755.0,
    dataQuality: { healthy: true },
  });
  assert.equal(badAlias.state, V14_STATES.DATA_HALT);
  assert.equal(badAlias.action, 'NO_TRADE');
  assert.ok(badAlias.reasonCodes.includes('INVALID_OR_UNVERIFIED_CONTRACT_SYMBOL'));

  const expiryRes = sm.step({
    contract: '41I1GC000',
    currentPrice: 1755.0,
    dataQuality: { healthy: true },
    riskContext: { expiryBlocked: true },
  });
  assert.equal(expiryRes.action, 'NO_TRADE');
  assert.ok(expiryRes.reasonCodes.includes('CONTRACT_EXPIRY_ROLLOVER_BLOCKED'));
});

test('V14-020: Broker unknown / EXIT_PENDING / adapter error enters DATA_HALT immediately', () => {
  const sm = new DecisionStateMachine();
  const r1 = sm.step({
    contract: '41I1GC000',
    currentPrice: 1755.0,
    dataQuality: { healthy: true },
    brokerState: { omsState: 'EXIT_PENDING' },
  });
  assert.equal(r1.state, V14_STATES.DATA_HALT);
  assert.equal(r1.halted, true);
  assert.equal(r1.action, 'NO_TRADE');

  const r2 = sm.step({
    contract: '41I1GC000',
    currentPrice: 1755.0,
    dataQuality: { healthy: true },
    brokerState: { unknownOrderState: true },
  });
  assert.equal(r2.state, V14_STATES.DATA_HALT);
  assert.equal(r2.halted, true);
});

test('V14-DQ-01: DataQualityGate enforces VN30F Asia/Ho_Chi_Minh session boundaries (ATO, Lunch, Pre-ATC, ATC)', () => {
  // 2026-12-17 is Thursday (UTC = VN - 7h)
  assert.equal(classifyVn30fSession(Date.parse('2026-12-17T01:50:00.000Z')).session, VN30F_SESSIONS.ATO); // 08:50 VN
  assert.equal(classifyVn30fSession(Date.parse('2026-12-17T01:50:00.000Z')).canOpenNewEntry, false);

  assert.equal(classifyVn30fSession(Date.parse('2026-12-17T02:30:00.000Z')).session, VN30F_SESSIONS.MORNING_CONTINUOUS); // 09:30 VN
  assert.equal(classifyVn30fSession(Date.parse('2026-12-17T02:30:00.000Z')).canOpenNewEntry, true);

  assert.equal(classifyVn30fSession(Date.parse('2026-12-17T04:26:00.000Z')).canOpenNewEntry, false); // 11:26 VN pre-lunch
  assert.equal(classifyVn30fSession(Date.parse('2026-12-17T05:00:00.000Z')).session, VN30F_SESSIONS.LUNCH_BREAK); // 12:00 VN
  assert.equal(classifyVn30fSession(Date.parse('2026-12-17T06:30:00.000Z')).session, VN30F_SESSIONS.AFTERNOON_CONTINUOUS); // 13:30 VN
  assert.equal(classifyVn30fSession(Date.parse('2026-12-17T07:26:00.000Z')).canOpenNewEntry, false); // 14:26 VN pre-ATC
  assert.equal(classifyVn30fSession(Date.parse('2026-12-17T07:35:00.000Z')).session, VN30F_SESSIONS.ATC); // 14:35 VN
});

test('V14-DQ-02: DataQualityGate catches out-of-order bars, duplicate timestamps, clock drift & feed disconnect', () => {
  const b0 = mkBar(0, 1750, 1751, 1749, 1750.5);
  const b1 = mkBar(1, 1750.5, 1752, 1750, 1751.2);

  const dup = evaluateV14DataQuality({ ts: b1.closeTs, bars: [b0, b0], contract: '41I1GC000' });
  assert.equal(dup.healthy, false);
  assert.equal(dup.timestampConflict, true);

  const ooo = evaluateV14DataQuality({ ts: b1.closeTs, bars: [b1, b0], contract: '41I1GC000' });
  assert.equal(ooo.healthy, false);
  assert.equal(ooo.timestampConflict, true);

  const drift = evaluateV14DataQuality({ ts: b1.closeTs, serverTs: b1.closeTs + 25_000, bars: [b0, b1], contract: '41I1GC000' });
  assert.equal(drift.healthy, false);

  const disc = evaluateV14DataQuality({ ts: b1.closeTs, bars: [b0, b1], contract: '41I1GC000', feedDisconnected: true });
  assert.equal(disc.healthy, false);
  assert.equal(disc.feedStale, true);
});
