'use strict';

const test = require('node:test');
const assert = require('node:assert');
const orderFlowTracker = require('../../../src/derivatives/orderFlowTracker');
const flowEngine = require('../../../src/derivatives/flowEngine');
const tradeDecision = require('../../../src/derivatives/tradeDecision');
const { PositionStore, OMS_STATES } = require('../../../src/entrade/oms/positionStore');
const { FillLedger } = require('../../../src/entrade/oms/fillLedger');
const { RiskGate } = require('../../../src/entrade/oms/riskGate');
const { BrokerReconciler } = require('../../../src/entrade/oms/brokerReconciler');
const { OrderCoordinator } = require('../../../src/entrade/oms/orderCoordinator');
const { EntradeDemoExecutionAdapter } = require('../../../src/entrade/oms/executionAdapter');

function mkBar(idx, o, h, l, c, v, hhmm = '10:00') {
  const baseTs = Math.floor(new Date('2026-12-25T09:00:00+07:00').getTime() / 1000);
  return {
    timestamp: baseTs + idx * 60,
    time: hhmm,
    open: o,
    high: h,
    low: l,
    close: c,
    volume: v,
    isGreen: c >= o,
    body: Number(Math.abs(c - o).toFixed(2)),
    upperWick: Number((h - Math.max(o, c)).toFixed(2)),
    lowerWick: Number((Math.min(o, c) - l).toFixed(2)),
  };
}

function toRaw(bars) {
  return {
    t: bars.map(b => b.timestamp),
    o: bars.map(b => b.open),
    h: bars.map(b => b.high),
    l: bars.map(b => b.low),
    c: bars.map(b => b.close),
    v: bars.map(b => b.volume),
  };
}

test('V15.4 Rule #1: Sideway vol <800 HĐ blocked; 1 bar >=1000 or 3 consecutive >=2000 allowed', () => {
  const sidewayBars = [];
  for (let i = 0; i < 15; i++) {
    const px = 1667 + (i % 2 === 0 ? 0.5 : -0.5);
    sidewayBars.push(mkBar(i, px, px + 0.8, px - 0.8, px + 0.1, 550, '10:15'));
  }

  // Case A: Breaking sideway high with 650 HĐ -> BLOCKED
  const weakBreak = mkBar(15, 1667.8, 1668.7, 1667.7, 1668.6, 650, '10:30');
  const rWeak = tradeDecision.evaluateSidewayVolumeGate({
    candle: weakBreak,
    allCandles: [...sidewayBars, weakBreak],
    direction: 'LONG',
    dominanceResult: { dayType: 'SIDEWAY' },
    marketStructureData: { volumeProfile: { poc: 1668.0 } },
  });
  assert.strictEqual(rWeak.allowed, false);
  assert.strictEqual(rWeak.reasonCode, 'SIDEWAY_VOL_BELOW_800');

  // Case B: Single bar >= 1,000 HĐ -> ALLOWED
  const strong1k = mkBar(15, 1667.8, 1669.2, 1667.7, 1669.0, 1150, '10:30');
  const r1k = tradeDecision.evaluateSidewayVolumeGate({
    candle: strong1k,
    allCandles: [...sidewayBars, strong1k],
    direction: 'LONG',
    dominanceResult: { dayType: 'SIDEWAY' },
    marketStructureData: { volumeProfile: { poc: 1668.0 } },
  });
  assert.strictEqual(r1k.allowed, true);
  assert.strictEqual(r1k.singleBarOver1k, true);

  // Case C: 3 consecutive green bars summing >= 2,000 HĐ (700 + 720 + 680 = 2,100) -> ALLOWED
  const c1 = mkBar(15, 1667.2, 1667.8, 1667.1, 1667.6, 700, '10:30');
  const c2 = mkBar(16, 1667.6, 1668.3, 1667.5, 1668.1, 720, '10:31');
  const c3 = mkBar(17, 1668.1, 1668.9, 1668.0, 1668.7, 680, '10:32');
  const r3 = tradeDecision.evaluateSidewayVolumeGate({
    candle: c3,
    allCandles: [...sidewayBars, c1, c2, c3],
    direction: 'LONG',
    dominanceResult: { dayType: 'SIDEWAY' },
    marketStructureData: { volumeProfile: { poc: 1668.0 } },
  });
  assert.strictEqual(r3.allowed, true);
  assert.strictEqual(r3.threeConsecutiveOver2k, true);
});

test('V15.4 Rule #2: Entrade Smart STOP lifecycle (arm, partial TP re-arm, & double-fill race guard)', async () => {
  let smartSeq = 0;
  const smartOrders = new Map();
  let brokerOpenQty = 0;
  let brokerSide = null;
  let brokerEntry = 1668.0;
  const regularOrderCalls = [];
  const smartPostCalls = [];
  const smartCancelCalls = [];
  let failNextSmartCancelBecauseTriggered = false;

  const mockClient = {
    env: 'DEMO',
    insecureTlsRequested: false,
    async getAccountBalance() {
      return { success: true, totalCash: 1000000000, availableCash: 1000000000 };
    },
    async placeOrder(order) {
      regularOrderCalls.push(order);
      if (order.side === 'SHORT' && brokerOpenQty === 0) {
        brokerOpenQty = order.quantity;
        brokerSide = 'SHORT';
        brokerEntry = 1668.0;
        return {
          success: true,
          outcome: 'ACK',
          order: { id: 'ORD_ENT_1', symbol: order.symbol, side: 'NS', quantity: order.quantity, matchedQuantity: order.quantity, matchedPrice: 1668.0, status: 'FILLED' },
        };
      }
      if (order.side === 'LONG' && brokerOpenQty > 0) {
        brokerOpenQty = Math.max(0, brokerOpenQty - order.quantity);
        return {
          success: true,
          outcome: 'ACK',
          order: { id: `ORD_EXT_${regularOrderCalls.length}`, symbol: order.symbol, side: 'NB', quantity: order.quantity, matchedQuantity: order.quantity, matchedPrice: 1663.5, status: 'FILLED' },
        };
      }
      return { success: true, outcome: 'ACK', order: { id: 'ORD_EXTRA', symbol: order.symbol, side: order.side === 'LONG' ? 'NB' : 'NS', quantity: order.quantity, matchedQuantity: order.quantity, matchedPrice: 1672.0, status: 'FILLED' } };
    },
    async getOrdersResult() { return { success: true, data: [] }; },
    async getDealsResult() {
      return {
        success: true,
        data: brokerOpenQty > 0
          ? [{ id: 'D1', symbol: '41I1GC000', side: brokerSide === 'SHORT' ? 'NS' : 'NB', openQuantity: brokerOpenQty, averageCostPrice: brokerEntry, status: 'OPEN' }]
          : [],
      };
    },
    async cancelOrder() { return { success: true }; },
    async placeSmartStopOrder(params) {
      smartSeq += 1;
      const id = `SSTOP_${smartSeq}`;
      smartPostCalls.push({ id, ...params });
      smartOrders.set(id, { id, status: 'PendingTrigger', ...params });
      return { success: true, smartOrderId: id, raw: { id } };
    },
    async cancelSmartOrder(id) {
      smartCancelCalls.push(id);
      if (failNextSmartCancelBecauseTriggered) {
        brokerOpenQty = 0; // Simulate broker STOP triggered right before manual cancel!
        return { success: false, code: 'ALREADY_TRIGGERED', error: 'Order already triggered' };
      }
      smartOrders.delete(id);
      return { success: true, smartOrderId: id };
    },
    async getSmartOrders() {
      return { success: true, data: Array.from(smartOrders.values()) };
    },
  };

  const adapter = new EntradeDemoExecutionAdapter(mockClient);
  const store = new PositionStore({ initialState: OMS_STATES.FLAT });
  const ledger = new FillLedger();
  const riskGate = new RiskGate();
  const reconciler = new BrokerReconciler({ adapter, positionStore: store, fillLedger: ledger, riskGate, verifyPollAttempts: 1, verifyPollIntervalMs: 0 });
  const coord = new OrderCoordinator({ adapter, positionStore: store, fillLedger: ledger, riskGate, reconciler, executionMode: 'DEMO' });

  // 1. Open SHORT 5 HĐ @ 1668, SL 1672 -> MUST arm Smart STOP NB 5 HĐ >= 1672.0 (targetPrice 1674.0)
  const openRes = await coord.submitEntry({
    contractId: '41I1GC000',
    side: 'SHORT',
    quantity: 5,
    entryPrice: 1668.0,
    hardStop: 1672.0,
    softStop: 1672.0,
  }, { equityVnd: 1000000000, availableCashVnd: 1000000000, requireDataQuality: false });

  assert.strictEqual(openRes.filled, true);
  assert.strictEqual(smartPostCalls.length, 1);
  assert.strictEqual(smartPostCalls[0].side, 'LONG');
  assert.strictEqual(smartPostCalls[0].quantity, 5);
  assert.strictEqual(smartPostCalls[0].triggerPrice, 1672.0);
  assert.strictEqual(smartPostCalls[0].targetPrice, 1674.0);
  assert.strictEqual(store.position.brokerStopOrderId, 'SSTOP_1');

  // 2. Partial TP1 close 2 HĐ -> cancels SSTOP_1, leaves 3 HĐ, arms SSTOP_2 with qty 3
  const partialRes = await coord.submitClose({
    triggerPrice: 1663.5,
    quantity: 2,
    reasonCode: 'TP1_PARTIAL_TAKE_PROFIT',
  });
  assert.strictEqual(partialRes.partial, true);
  assert.strictEqual(partialRes.residualQty, 3);
  assert.ok(smartCancelCalls.includes('SSTOP_1'));
  assert.strictEqual(smartPostCalls.length, 2);
  assert.strictEqual(smartPostCalls[1].quantity, 3);
  assert.strictEqual(store.position.brokerStopOrderId, 'SSTOP_2');

  // 3. Double-fill race guard: when cancelSmartOrder fails because STOP already Triggered on broker & deals===0,
  //    MUST mark CLOSED without firing a duplicate LONG close order!
  const regCountBefore = regularOrderCalls.length;
  failNextSmartCancelBecauseTriggered = true;
  const raceRes = await coord.submitClose({
    triggerPrice: 1672.1,
    reasonCode: 'HARD_STOP_VIOLATED',
  });
  assert.strictEqual(raceRes.closed, true);
  assert.strictEqual(raceRes.closedByServerStop, true);
  assert.strictEqual(store.state, OMS_STATES.FLAT);
  assert.strictEqual(regularOrderCalls.length, regCountBefore, 'Must NOT send duplicate close order after server STOP filled!');
});

test('V15.4 Rule #3, #5, #6: Rolling SSI 1m shift (54%->52%), 1800 thrust & block Short on rest pullback', () => {
  orderFlowTracker.resetOrderFlowState('25/12/2026');
  const t0 = new Date('2026-12-25T13:10:00+07:00').getTime();

  // Snap 0: Long 54% (5400 / 4600)
  const f0 = orderFlowTracker.recordAndAnalyzeRealtimeFlow({
    rawSsiFlow: { longVol: 5400, shortVol: 4600, totalVol: 10000, source: 'SSI_IBOARD' },
    nowMs: t0,
    timeLabel: '13:10:00',
    tradingDate: '25/12/2026',
  });
  assert.strictEqual(f0.ssiMetrics.longPct, 54);

  // Snap 1 (+60s): Long drops to 52% (5500 / 5077 -> ~52%L / 48%S) -> SUPPLY_SURGING!
  const f1 = orderFlowTracker.recordAndAnalyzeRealtimeFlow({
    rawSsiFlow: { longVol: 5500, shortVol: 5077, totalVol: 10577, source: 'SSI_IBOARD' },
    nowMs: t0 + 60 * 1000,
    timeLabel: '13:11:00',
    tradingDate: '25/12/2026',
  });
  assert.strictEqual(f1.ssiMetrics.ssiImpulse, 'SUPPLY_SURGING');
  assert.ok(f1.ssiMetrics.longPctShift1m <= -1.5);

  // Afternoon 25/12 wave: strong rally 1654.4 -> 1665.1 with green 1800+ bars, then 1 low-vol red rest bar (retracing >60% of single prior green bar)
  const bars = [
    mkBar(0, 1655.1, 1657.2, 1654.4, 1657.0, 1005, '13:00'),
    mkBar(1, 1656.9, 1657.6, 1655.9, 1655.9, 837, '13:01'),
    mkBar(2, 1656.0, 1657.2, 1655.6, 1656.8, 503, '13:02'),
    mkBar(3, 1656.7, 1659.8, 1656.6, 1659.6, 1998, '13:03'),
    mkBar(4, 1659.7, 1661.0, 1658.9, 1658.9, 1400, '13:04'),
    mkBar(5, 1658.8, 1661.2, 1658.8, 1660.4, 1220, '13:05'),
    mkBar(6, 1660.5, 1662.8, 1660.3, 1662.5, 1900, '13:12'),
    mkBar(7, 1662.4, 1663.9, 1661.9, 1662.5, 1878, '13:13'),
    mkBar(8, 1662.5, 1664.9, 1662.5, 1664.7, 1978, '13:14'),
  ];

  // Check thrust 1800 detected on bar 8
  const rwThrust = flowEngine.analyzeRollingWaveAndThrust(toRaw(bars), { flowRegime: 'STRONG_DEMAND_INFLOW' });
  assert.strictEqual(rwThrust.demandThrust1800Now, true);

  // Add red pullback bar retracing >60% of bar 8 body with lower vol (950 HĐ)
  bars.push(mkBar(9, 1664.7, 1664.9, 1663.2, 1663.3, 950, '13:15'));
  const rwRest = flowEngine.analyzeRollingWaveAndThrust(toRaw(bars), { flowRegime: 'NEUTRAL' });
  assert.strictEqual(rwRest.isBullishRestPullback, true);

  const shortBlocked = tradeDecision.calculateConfidence({
    candle: bars[bars.length - 1],
    allCandles: bars,
    direction: 'SHORT',
    flowData: { rollingWave: rwRest },
  });
  assert.strictEqual(shortBlocked.hardBlock, true);
  assert.ok(shortBlocked.hardBlockReason.includes('NHỊP NGHỈ CẦU MẠNH'));

  // Next bar turns green -> bullishPullbackResumeNow = true -> LONG setup ready!
  bars.push(mkBar(10, 1663.4, 1665.6, 1663.2, 1665.1, 1770, '13:16'));
  const rwResume = flowEngine.analyzeRollingWaveAndThrust(toRaw(bars), { flowRegime: 'STRONG_DEMAND_INFLOW' });
  assert.strictEqual(rwResume.bullishPullbackResumeNow, true);
});

test('V15.4 Rule #4: Anti-Climax blocks LONG top chase at 1678.9 (1M 4324 HĐ & 5M 11652 HĐ)', () => {
  const bars = [];
  for (let i = 0; i < 25; i++) {
    const px = 1660 + i * 0.7;
    bars.push(mkBar(i, px, px + 1.0, px - 0.3, px + 0.6, 1200, '13:40'));
  }
  const climaxBar = mkBar(25, 1677.4, 1680.0, 1677.1, 1678.9, 4324, '13:54');
  bars.push(climaxBar);

  const chk1m = tradeDecision.evaluateClimaxAndExtensionGuard({
    candle: climaxBar,
    allCandles: bars,
    direction: 'LONG',
    marketStructureData: { vwap: 1668.3, ema20: 1672.5 },
    timeframe: '1M',
  });
  assert.strictEqual(chk1m.allowed, false);
  assert.strictEqual(chk1m.reasonCode, 'ANTI_BUYING_CLIMAX_TOP');

  const climax5m = mkBar(26, 1672.6, 1680.0, 1671.6, 1678.9, 11652, '13:50');
  const chk5m = tradeDecision.evaluateClimaxAndExtensionGuard({
    candle: climax5m,
    allCandles: bars,
    direction: 'LONG',
    marketStructureData: { vwap: 1668.3, ema20: 1672.5 },
    timeframe: '5M',
  });
  assert.strictEqual(chk5m.allowed, false);
});
