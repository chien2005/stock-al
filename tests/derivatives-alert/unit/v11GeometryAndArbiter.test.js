/**
 * V11 QC Matrix — M3 Stop Geometry, Single-Owner ExitArbiter & Monotonic Stops
 * Covers: S01–S11, E01, and property-based fuzz checks for monotonic stops & temporal filtering.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const tradeDecision = require('../../../src/derivatives/tradeDecision');
const { computeStopGeometry } = require('../../../src/derivatives/execution/stopGeometry');
const { ExitArbiter, EXIT_PRIORITY } = require('../../../src/derivatives/execution/exitArbiter');
const ProfitLockGuard = require('../../../src/entrade/profitLockGuard');
const AutonomousDayManager = require('../../../src/entrade/autonomousDayManager');
const EntradeClient = require('../../../src/entrade/entradeClient');
const { createOmsStack, OMS_STATES } = require('../../../src/entrade/oms');

test('S01 (Repro A01): LONG entry 1770, support/anchor 1762 with maxSlPoints 5.8 rejects with NO_TRADE_RISK_GEOMETRY — NEVER clamps SL to 1764.2', () => {
  const plan = tradeDecision.generateTradePlan(1770, 'LONG', '1M', {
    atr: 2,
    atr5m: 3,
    slAnchor: 1762,
    keyLevels: [{ type: 'SUPPORT', price: 1762 }],
  });

  assert.equal(plan.valid, false);
  assert.equal(plan.status, 'NO_TRADE_RISK_GEOMETRY');
  assert.equal(plan.reasonCode, 'STOP_EXCEEDS_RISK_BUDGET');
  assert.equal(plan.sl, null);
  assert.ok(plan.requiredHardStop < 1762, `Required stop ${plan.requiredHardStop} must be strictly below support 1762`);
});

test('S02: Mirrored SHORT stop geometry (entry 1770, resistance/anchor 1778, maxSlPoints 5.8) rejects without clamping below 1778', () => {
  const plan = tradeDecision.generateTradePlan(1770, 'SHORT', '1M', {
    atr: 2,
    atr5m: 3,
    slAnchor: 1778,
    keyLevels: [{ type: 'RESISTANCE', price: 1778 }],
  });

  assert.equal(plan.valid, false);
  assert.equal(plan.status, 'NO_TRADE_RISK_GEOMETRY');
  assert.equal(plan.reasonCode, 'STOP_EXCEEDS_RISK_BUDGET');
  assert.equal(plan.sl, null);
  assert.ok(plan.requiredHardStop > 1778, `Required stop ${plan.requiredHardStop} must be strictly above resistance 1778`);

  // When entry is near anchor so stop fits budget (SHORT 1776.5, resistance 1778.0), hardStop is strictly > 1778.0
  const validShort = computeStopGeometry({
    entry: 1776.5,
    direction: 'SHORT',
    atr: 2.0,
    atr5m: 2.5,
    slAnchor: 1778.0,
    maxStopPoints: 5.8,
  });
  assert.equal(validShort.valid, true);
  assert.ok(validShort.hardStop > 1778.0);
});

test('E01: Impulse LONG near opposing resistance barrier with tiny room returns NO_TRADE_INSUFFICIENT_ROOM', () => {
  const plan = tradeDecision.generateTradePlan(1770, 'LONG', '1M', {
    atr: 2.0,
    slAnchor: 1767.0, // valid stop geometry: 1767 - 1.9 = 1765.1 (dist 4.9 <= 5.8)
    keyLevels: [{ type: 'RESISTANCE', price: 1772.0 }], // only 2.0đ room!
    enforceBarrierRoom: true,
    minRoomPts: 3.0,
  });

  assert.equal(plan.valid, false);
  assert.equal(plan.status, 'NO_TRADE_INSUFFICIENT_ROOM');
  assert.equal(plan.roomToFirstBarrier, 2.0);
});

test('S03: Post-fill price drift beyond entry band or risk budget triggers immediate protective close without widening stop', async () => {
  const ordersSent = [];
  const client = new EntradeClient({ env: 'DEMO', investorId: 7701 });
  client.token = 'mock-jwt';
  client.getAccountBalance = async () => ({ success: true, totalCash: 55000000, availableCash: 55000000 });
  client.getOrdersResult = async () => ({ success: true, data: [] });
  client.getDealsResult = async () => ({ success: true, data: [] });
  client.placeOrder = async (order) => {
    ordersSent.push(order);
    if (ordersSent.length === 1) {
      // Planned LONG @ 1770.0 (hardStop 1766.0 -> planned risk 4.9pts = 490k <= 550k 1% budget)
      // Actual MTL fill slips badly to 1772.5 (outside entryBand [1769.5, 1770.8] and actual risk 7.1pts = 710k > 550k budget!)
      return {
        success: true,
        outcome: 'ACK',
        order: { orderId: 'ORD-DRIFT-OPEN', symbol: order.symbol, side: 'NB', quantity: 1, matchedQuantity: 1, matchedPrice: 1772.5, status: 'FILLED' },
      };
    }
    return {
      success: true,
      outcome: 'ACK',
      order: { orderId: 'ORD-DRIFT-CLOSE', symbol: order.symbol, side: 'NS', quantity: 1, matchedQuantity: 1, matchedPrice: 1772.3, status: 'FILLED' },
    };
  };

  const oms = createOmsStack({
    client,
    executionMode: 'DEMO',
    initialState: OMS_STATES.FLAT,
    riskRules: { maxRiskPerTradePct: 0.01, maxRiskPerTradeVnd: 550000, maxDailyLossPct: 0.03, maxDailyLossVnd: 1500000 },
  });

  const res = await oms.coordinator.submitEntry({
    contractId: '41I1GC000',
    side: 'LONG',
    quantity: 1,
    entryPrice: 1770.0,
    hardStop: 1766.0,
    entryBand: [1769.5, 1770.8],
  }, {
    equityVnd: 55000000,
    availableCashVnd: 55000000,
    dataQuality: { state: 'FRESH_ESTIMATED', isTradable: true },
  });

  assert.equal(res.postFillClosed, true);
  assert.equal(ordersSent.length, 2, 'Must submit protective close immediately after excessive fill drift');
  assert.equal(ordersSent[1].side, 'SHORT');
  assert.equal(oms.positionStore.state, OMS_STATES.FLAT);
});

test('S04 & S05: Soft-stop intra-bar wick holds while hardStop intact; hardStop breach triggers immediate emergency CLOSE before bar closes', () => {
  const fillTs = 1765420000000;
  const oms = createOmsStack({ executionMode: 'DEMO', initialState: OMS_STATES.ENTRY_PENDING });
  oms.positionStore.confirmOpenPosition({
    contractId: '41I1GC000',
    side: 'LONG',
    confirmedQty: 1,
    avgEntryPrice: 1770.0,
    softStop: 1766.5, // structural soft level
    hardStop: 1765.0, // approved hard risk stop
    fillTs,
  });

  const arbiter = new ExitArbiter({ positionStore: oms.positionStore, journal: oms.journal });

  // S04: Intra-bar wick dips to 1766.2 (below softStop 1766.5, above hardStop 1765.0) -> HOLD!
  const wickRes = arbiter.arbitrateTick({
    price: 1766.2,
    observedAt: fillTs + 10000,
  });
  assert.equal(wickRes.action, 'HOLD');

  // Reclaim to 1768.0 -> still HOLD
  const reclaimRes = arbiter.arbitrateTick({
    price: 1768.0,
    observedAt: fillTs + 20000,
  });
  assert.equal(reclaimRes.action, 'HOLD');

  // S05: Intra-bar drop hits 1764.9 (<= hardStop 1765.0) before M1 bar closes -> immediate P0 CLOSE!
  const hardBreach = arbiter.arbitrateTick({
    price: 1764.9,
    observedAt: fillTs + 25000,
  });
  assert.equal(hardBreach.action, 'CLOSE');
  assert.equal(hardBreach.winner.priority, EXIT_PRIORITY.P0_HARD_RISK);
  assert.equal(hardBreach.reasonCode, 'HARD_STOP_VIOLATED');
});

test('S06 (A08): Closed bar high/low predating fillTs never updates MFE/MAE or triggers stop', () => {
  // Bar 09:30:00 -> 09:31:00 (openTs = 1000000, closeTs = 1060000)
  // Fill occurs mid-bar at 1040000 @ 1770.0. Earlier at 1010000 the bar had low=1762.0 and high=1785.0!
  const barOpenTs = 1765420000000;
  const fillTs = barOpenTs + 40000;
  const barCloseTs = barOpenTs + 60000;

  const oms = createOmsStack({ executionMode: 'DEMO', initialState: OMS_STATES.ENTRY_PENDING });
  oms.positionStore.confirmOpenPosition({
    contractId: '41I1GC000',
    side: 'LONG',
    confirmedQty: 1,
    avgEntryPrice: 1770.0,
    softStop: 1766.0,
    hardStop: 1765.0,
    fillTs,
  });
  const arbiter = new ExitArbiter({ positionStore: oms.positionStore, journal: oms.journal });

  // 1. Pre-fill tick (fillTs - 5000) at 1760.0 -> completely ignored!
  const prefillTick = arbiter.arbitrateTick({ price: 1760.0, observedAt: fillTs - 5000 });
  assert.equal(prefillTick.action, 'HOLD');
  assert.equal(prefillTick.reasonCode, 'PREFILL_EVENT_IGNORED');
  assert.equal(oms.positionStore.position.mfe, 0);
  assert.equal(oms.positionStore.position.mae, 0);

  // 2. Bar that opened BEFORE fillTs with pre-fill low 1762.0 & high 1785.0, closing at 1770.5 (above softStop):
  // Must NOT stop out on pre-fill low 1762.0 and must NOT record MFE=+15 / MAE=-8 from pre-fill extremes!
  const partialBarRes = arbiter.arbitrateClosedBar({
    timeframe: '1M',
    bar: { openTs: barOpenTs, closeTs: barCloseTs, open: 1772, high: 1785.0, low: 1762.0, close: 1770.5 },
  });
  assert.equal(partialBarRes.action, 'HOLD');
  assert.equal(oms.positionStore.position.mfe, 0.5, 'MFE may only reflect post-fill bar close 1770.5 (+0.5), never pre-fill high 1785');
  assert.equal(oms.positionStore.position.mae, 0, 'MAE must not use pre-fill low 1762');
});

test('S07 (A15): 5M opposite high-volume / climax P4 advisory is suppressed when setup & stops remain intact', () => {
  const fillTs = 1765420000000;
  const oms = createOmsStack({ executionMode: 'DEMO', initialState: OMS_STATES.ENTRY_PENDING });
  oms.positionStore.confirmOpenPosition({
    contractId: '41I1GC000',
    side: 'LONG',
    confirmedQty: 1,
    avgEntryPrice: 1770.0,
    softStop: 1766.0,
    hardStop: 1765.0,
    fillTs,
  });
  const arbiter = new ExitArbiter({ positionStore: oms.positionStore, journal: oms.journal });

  const res = arbiter.arbitrateProposals(oms.positionStore.position, [
    {
      ruleId: 'OPPOSITE_5M_VOL_ADVISORY',
      priority: EXIT_PRIORITY.P4_ADVISORY,
      action: 'CLOSE',
      triggerPrice: 1771.5,
      observedAt: fillTs + 300000,
      reasonCode: 'OPPOSITE_5M_HIGH_VOLUME_EVIDENCE',
    },
  ], fillTs + 300000);

  assert.equal(res.action, 'HOLD');
  assert.equal(res.suppressedProposals.length, 1);
  assert.equal(res.suppressedProposals[0].suppressedReason, 'ADVISORY_CANNOT_FORCE_CLOSE_WITHOUT_INVALIDATION');
});

test('S08 & Property Fuzz: Trailing stop updates are strictly monotonic and never retroactively fill at ideal stop', () => {
  const fillTs = 1765420000000;
  const oms = createOmsStack({ executionMode: 'DEMO', initialState: OMS_STATES.ENTRY_PENDING });
  oms.positionStore.confirmOpenPosition({
    contractId: '41I1GC000',
    side: 'LONG',
    confirmedQty: 1,
    avgEntryPrice: 1770.0,
    softStop: 1766.0,
    hardStop: 1765.0,
    fillTs,
  });
  const guard = new ProfitLockGuard(oms.positionStore.position);
  const arbiter = new ExitArbiter({ positionStore: oms.positionStore, journal: oms.journal });

  // Rally to 1785.0 (+15.0đ -> trailing activates: 1785.0 - 2.8 = 1782.2)
  const rallyRes = arbiter.arbitrateTick({
    price: 1785.0,
    observedAt: fillTs + 60000,
    profitGuard: guard,
  });
  assert.equal(rallyRes.action, 'TIGHTEN_STOP');
  assert.equal(oms.positionStore.position.hardStop, 1782.2);
  assert.equal(oms.positionStore.position.stopVersion, 2);

  // Pullback to 1783.0 -> must NOT lower trailing stop from 1782.2 to 1780.2!
  const pullbackRes = arbiter.arbitrateTick({
    price: 1783.0,
    observedAt: fillTs + 65000,
    profitGuard: guard,
  });
  assert.equal(pullbackRes.action, 'HOLD');
  assert.equal(oms.positionStore.position.hardStop, 1782.2);

  // Direct attempt to widen stop -> rejected
  const widenAttempt = oms.positionStore.updateStop({ newHardStop: 1775.0, observedAt: fillTs + 70000 });
  assert.equal(widenAttempt.updated, false);
  assert.equal(widenAttempt.reasonCode, 'STOP_WIDENING_FORBIDDEN');
  assert.equal(oms.positionStore.position.hardStop, 1782.2);

  // Gap through stop to 1781.4 -> exit trigger is actual observed tick 1781.4, NOT ideal stop 1782.2!
  const stopHit = arbiter.arbitrateTick({
    price: 1781.4,
    observedAt: fillTs + 75000,
    profitGuard: guard,
  });
  assert.equal(stopHit.action, 'CLOSE');
  assert.equal(stopHit.triggerPrice, 1781.4);

  // Property fuzz across 200 deterministic pseudo-random SHORT ticks: hardStop never increases!
  const shortOms = createOmsStack({ executionMode: 'DEMO', initialState: OMS_STATES.ENTRY_PENDING });
  shortOms.positionStore.confirmOpenPosition({
    contractId: '41I1GC000',
    side: 'SHORT',
    confirmedQty: 1,
    avgEntryPrice: 1800.0,
    hardStop: 1805.0,
    fillTs,
  });
  const shortGuard = new ProfitLockGuard(shortOms.positionStore.position);
  const shortArbiter = new ExitArbiter({ positionStore: shortOms.positionStore });

  let seed = 42;
  let px = 1800.0;
  let prevStop = shortOms.positionStore.position.hardStop;
  for (let i = 1; i <= 200; i++) {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    const step = ((seed / 4294967296) - 0.52) * 2.4; // slight downward drift
    px = Number(Math.max(1750, Math.min(1804.5, px + step)).toFixed(1));
    shortArbiter.arbitrateTick({ price: px, observedAt: fillTs + i * 1000, profitGuard: shortGuard });
    const currStop = shortOms.positionStore.position.hardStop;
    assert.ok(currStop <= prevStop, `SHORT stop widened from ${prevStop} to ${currStop} at step ${i}`);
    prevStop = currStop;
  }
});

test('S09: 1 HĐ with 50% scale-out proposal rejects fractional 0.5 qty and chooses deterministic full HOLD or CLOSE', () => {
  const fillTs = 1765420000000;
  const oms = createOmsStack({ executionMode: 'DEMO', initialState: OMS_STATES.ENTRY_PENDING });
  oms.positionStore.confirmOpenPosition({
    contractId: '41I1GC000',
    side: 'LONG',
    confirmedQty: 1,
    avgEntryPrice: 1770.0,
    hardStop: 1765.5,
    fillTs,
  });

  // Policy 1: HOLD (default)
  const holdArbiter = new ExitArbiter({ positionStore: oms.positionStore, singleContractScaleOutPolicy: 'HOLD' });
  const rHold = holdArbiter.arbitrateProposals(oms.positionStore.position, [{
    ruleId: 'TP1_SCALE_OUT_50',
    priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
    action: 'REDUCE',
    closeQty: 0.5,
    triggerPrice: 1775.5,
    observedAt: fillTs + 30000,
    reasonCode: 'TP1_HIT',
  }], fillTs + 30000);
  assert.equal(rHold.action, 'HOLD');
  assert.equal(rHold.suppressedProposals[0].suppressedReason, 'FRACTIONAL_OR_SINGLE_CONTRACT_SCALEOUT_REJECTED');

  // Policy 2: Full integer CLOSE
  const closeArbiter = new ExitArbiter({ positionStore: oms.positionStore, singleContractScaleOutPolicy: 'CLOSE' });
  const rClose = closeArbiter.arbitrateProposals(oms.positionStore.position, [{
    ruleId: 'TP1_SCALE_OUT_50',
    priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
    action: 'REDUCE',
    closeQty: 0.5,
    triggerPrice: 1775.5,
    observedAt: fillTs + 35000,
    reasonCode: 'TP1_HIT',
  }], fillTs + 35000);
  assert.equal(rClose.action, 'CLOSE');
  assert.equal(rClose.closeQty, 1);
  assert.equal(Number.isInteger(rClose.closeQty), true);
});

test('S10: Risk budget exhausted rejects entry despite rawScore = 100', () => {
  // Equity 50M, 1% risk/trade = 500k. Stop 5.8 + slip 0.3 + fee 0.6 = 6.7pts = 670k > 500k!
  const oms = createOmsStack({
    executionMode: 'DEMO',
    initialState: OMS_STATES.FLAT,
    riskRules: { maxRiskPerTradePct: 0.01, maxRiskPerTradeVnd: 500000, maxDailyLossPct: 0.02, maxDailyLossVnd: 1000000 },
  });

  const evalTradeCap = oms.riskGate.evaluateEntry({
    contractId: '41I1GC000',
    side: 'LONG',
    quantity: 1,
    entryPrice: 1770.0,
    hardStop: 1764.2, // 5.8pts + 0.3 slip + 0.6 fee = 6.7pts = 670,000 VND
    rawScore: 100,
  }, {
    executionMode: 'DEMO',
    omsState: OMS_STATES.FLAT,
    equityVnd: 50000000,
    availableCashVnd: 50000000,
    dailyRealizedNetVnd: 0,
    consecutiveLosses: 0,
    dataQuality: { state: 'FRESH_ESTIMATED', isTradable: true },
  });
  assert.equal(evalTradeCap.approved, false);
  assert.equal(evalTradeCap.reasonCode, 'NO_TRADE_RISK_BUDGET_EXCEEDED');

  // Daily loss already -850,000 VND out of 1,000,000 VND cap -> even a 3.5pt stop (440k risk) exceeds remaining daily budget!
  const evalDailyCap = oms.riskGate.evaluateEntry({
    contractId: '41I1GC000',
    side: 'LONG',
    quantity: 1,
    entryPrice: 1770.0,
    hardStop: 1766.5,
    rawScore: 100,
  }, {
    executionMode: 'DEMO',
    omsState: OMS_STATES.FLAT,
    equityVnd: 50000000,
    availableCashVnd: 50000000,
    dailyRealizedNetVnd: -850000,
    consecutiveLosses: 1,
    dataQuality: { state: 'FRESH_ESTIMATED', isTradable: true },
  });
  assert.equal(evalDailyCap.approved, false);
  assert.equal(evalDailyCap.reasonCode, 'DAILY_LOSS_BUDGET_EXHAUSTED');
});

test('S11 (Section 3.1 Repro): +2.5 then -5.5 then hard stop reproduces baseline guard & V11 logs exact reason and confirmed fills', async () => {
  // 1. Offline baseline ProfitLockGuard repro (entry 1770, initialSL 1765, LONG, emergencyHardSLBuffer 1.2 -> 1763.8)
  const baselineGuard = new ProfitLockGuard({
    side: 'LONG',
    entryPrice: 1770.0,
    initialSL: 1765.0,
    currentSL: 1765.0,
    maxProfitReached: 0,
    isLocked: false,
  });
  assert.equal(baselineGuard.evaluatePriceTick(1772.5).action, 'HOLD'); // +2.5 < +4.5 lock trigger
  assert.equal(baselineGuard.evaluatePriceTick(1764.5).action, 'HOLD'); // -5.5 waiting close confirm (hard emergency 1763.8)
  const stopOut = baselineGuard.evaluatePriceTick(1763.8);
  assert.equal(stopOut.action, 'STOP_OUT');
  assert.equal(Number(stopOut.netPoints.toFixed(1)), -6.2);
  assert.equal(Number(stopOut.netAfterFee.toFixed(1)), -6.8);

  // 2. V11 OMS + ExitArbiter end-to-end with softStop 1765.0 and hardStop 1763.8
  let fillSeq = 0;
  const client = new EntradeClient({ env: 'DEMO', investorId: 7711 });
  client.token = 'mock-jwt';
  client.getAccountBalance = async () => ({ success: true, totalCash: 100000000, availableCash: 100000000 });
  client.getOrdersResult = async () => ({ success: true, data: [] });
  client.getDealsResult = async () => ({ success: true, data: [] });
  client.placeOrder = async (order) => {
    fillSeq += 1;
    const px = fillSeq === 1 ? 1770.0 : 1763.7; // actual exit fill slips 0.1 beyond 1763.8 trigger!
    return {
      success: true,
      outcome: 'ACK',
      order: { orderId: `S11-${fillSeq}`, symbol: order.symbol, side: order.side === 'LONG' ? 'NB' : 'NS', quantity: 1, matchedQuantity: 1, matchedPrice: px, status: 'FILLED' },
    };
  };

  let nowTs = 1765420000000;
  const mgr = new AutonomousDayManager({
    executionMode: 'DEMO',
    client,
    defaultContracts: 1,
    clock: { now: () => nowTs },
    initialEquity: 100000000,
    riskRules: { maxRiskPerTradeVnd: 1000000, maxRiskPerTradePct: 0.01 },
  });
  mgr._resolveOrderSymbol = async () => '41I1GC000';
  mgr.sendNoti = async () => true;

  await mgr.openPosition({
    side: 'LONG',
    entryPrice: 1770.0,
    softStop: 1765.0,
    hardStop: 1763.8,
  });

  nowTs += 5000;
  assert.equal((await mgr.onPriceTick(1772.5, { observedAt: nowTs })).action, 'HOLD');
  nowTs += 5000;
  assert.equal((await mgr.onPriceTick(1764.5, { observedAt: nowTs })).action, 'HOLD');
  nowTs += 5000;
  const finalDecision = await mgr.onPriceTick(1763.8, { observedAt: nowTs });
  assert.equal(finalDecision.action, 'CLOSE');
  assert.equal(finalDecision.reasonCode, 'HARD_STOP_VIOLATED');
  assert.equal(mgr.activePosition, null);
  assert.equal(mgr.closedTrades.length, 1);
  // Ledger uses confirmed fill 1763.7 (-6.3 gross - 0.6 fee = -6.9pts = -690,000 VND), NOT trigger 1763.8!
  assert.equal(mgr.closedTrades[0].exit, 1763.7);
  assert.equal(mgr.closedTrades[0].exitTriggerPrice, 1763.8);
  assert.equal(mgr.closedTrades[0].netMoney, -690000);
});
