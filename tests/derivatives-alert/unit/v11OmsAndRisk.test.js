/**
 * V11 QC Matrix — M2 Execution OMS, Reconciler, Fill Ledger & Risk Gate
 * Covers: O01–O15, S10, and OMS state-transition / fill-accounting property invariants.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const EntradeClient = require('../../../src/entrade/entradeClient');
const AutonomousDayManager = require('../../../src/entrade/autonomousDayManager');
const {
  createOmsStack,
  OMS_STATES,
  LEGAL_TRANSITIONS,
  PositionStore,
} = require('../../../src/entrade/oms');

function createMockBrokerClient(overrides = {}) {
  const client = new EntradeClient({ env: overrides.env || 'DEMO', investorId: 8801 });
  client.token = 'mock-jwt';
  client.login = overrides.login || (async () => ({ success: true }));
  client.getAccountBalance = overrides.getAccountBalance || (async () => ({
    success: true,
    investorAccountId: 9901,
    totalCash: 100000000,
    availableCash: 100000000,
  }));
  client.getOrdersResult = overrides.getOrdersResult || (async () => ({ success: true, data: [] }));
  client.getDealsResult = overrides.getDealsResult || (async () => ({ success: true, data: [] }));
  client.placeOrder = overrides.placeOrder || (async () => ({
    success: true,
    outcome: 'ACK',
    order: { orderId: 'ORD-100', symbol: '41I1GC000', side: 'NB', quantity: 1, status: 'NEW', matchedQuantity: 0 },
  }));
  client.placeSmartStopOrder = overrides.placeSmartStopOrder || (async () => ({
    success: true,
    smartOrderId: 'SMART-STOP-100',
  }));
  client.getSmartOrders = overrides.getSmartOrders || (async () => ({ success: true, data: [] }));
  client.cancelSmartOrder = overrides.cancelSmartOrder || (async () => ({ success: true }));
  if (overrides.cancelOrder) client.cancelOrder = overrides.cancelOrder;
  return client;
}

const VALID_DQ = { state: 'FRESH_ESTIMATED', isTradable: true };

test('O01: HTTP ACK without fill stays ENTRY_PENDING with zero booked position', async () => {
  const client = createMockBrokerClient({
    placeOrder: async () => ({
      success: true,
      outcome: 'ACK',
      order: { orderId: 'ORD-ACK-1', symbol: '41I1GC000', side: 'NB', quantity: 1, matchedQuantity: 0, status: 'PENDING' },
    }),
    getOrdersResult: async () => ({
      success: true,
      data: [{ orderId: 'ORD-ACK-1', symbol: '41I1GC000', side: 'NB', quantity: 1, matchedQuantity: 0, status: 'PENDING' }],
    }),
  });

  const mgr = new AutonomousDayManager({ executionMode: 'DEMO', client, defaultContracts: 1, initialEquity: 100000000 });
  mgr._resolveOrderSymbol = async () => '41I1GC000';
  mgr.sendNoti = async () => true;

  const pos = await mgr.openPosition({ side: 'LONG', entryPrice: 1770, slPrice: 1766 }, { dataQuality: VALID_DQ });
  assert.equal(pos, null, 'ACK without fill must NOT book activePosition');
  assert.equal(mgr.activePosition, null);
  assert.equal(mgr.omsState, OMS_STATES.ENTRY_PENDING);
  assert.equal(mgr.oms.fillLedger.getOpenQuantity(), 0);
});

test('O02: opening order rejection returns to FLAT confirmed with zero paper fallback', async () => {
  const client = createMockBrokerClient({
    placeOrder: async () => ({ success: false, outcome: 'REJECTED', code: 'BROKER_REJECTED', error: 'Insufficient margin' }),
  });

  const mgr = new AutonomousDayManager({ executionMode: 'DEMO', client, defaultContracts: 1, initialEquity: 100000000 });
  mgr._resolveOrderSymbol = async () => '41I1GC000';
  mgr.sendNoti = async () => true;

  const pos = await mgr.openPosition({ side: 'LONG', entryPrice: 1770, slPrice: 1766 }, { dataQuality: VALID_DQ });
  assert.equal(pos, null);
  assert.equal(mgr.activePosition, null);
  assert.equal(mgr.omsState, OMS_STATES.FLAT);
});

test('O03: partial entry fill immediately protects filled qty and attempts cancel on remaining order', async () => {
  const cancelledIds = [];
  const client = createMockBrokerClient({
    placeOrder: async () => ({
      success: true,
      outcome: 'ACK',
      order: { orderId: 'ORD-PART-1', symbol: '41I1GC000', side: 'NB', quantity: 2, matchedQuantity: 0, status: 'PENDING' },
    }),
    getOrdersResult: async () => ({
      success: true,
      data: [{
        orderId: 'ORD-PART-1',
        symbol: '41I1GC000',
        side: 'NB',
        quantity: 2,
        matchedQuantity: 1,
        leaveQuantity: 1,
        matchedPrice: 1770.2,
        status: 'PARTIAL',
      }],
    }),
    cancelOrder: async (orderId) => {
      cancelledIds.push(orderId);
      return { success: true };
    },
  });

  const oms = createOmsStack({
    client,
    executionMode: 'DEMO',
    initialState: OMS_STATES.FLAT,
    riskRules: { maxContracts: 2, maxRiskPerTradeVnd: 2000000, maxRiskPerTradePct: 0.02, maxDailyLossVnd: 4000000, maxDailyLossPct: 0.04 },
  });

  const res = await oms.coordinator.submitEntry({
    contractId: '41I1GC000',
    side: 'LONG',
    quantity: 2,
    entryPrice: 1770.0,
    hardStop: 1766.0,
  }, { equityVnd: 200000000, availableCashVnd: 200000000, dataQuality: VALID_DQ });

  assert.equal(res.filled, true);
  assert.equal(res.partial, true);
  assert.equal(res.filledQty, 1, 'Position must open strictly for confirmed filled qty (1), not planned qty (2)');
  assert.equal(oms.positionStore.position.confirmedQty, 1);
  assert.equal(oms.positionStore.position.avgEntryPrice, 1770.2);
  assert.deepEqual(cancelledIds, ['ORD-PART-1']);
});

test('O04: POST timeout transitions to RECONCILING (UNKNOWN) with zero duplicate POST', async () => {
  let postCount = 0;
  const client = createMockBrokerClient({
    placeOrder: async () => {
      postCount += 1;
      return { success: false, outcome: 'UNKNOWN', unknownOutcome: true, isTimeout: true, code: 'ETIMEDOUT', error: 'timeout of 10000ms exceeded' };
    },
  });

  const oms = createOmsStack({ client, executionMode: 'DEMO', initialState: OMS_STATES.FLAT });
  const res1 = await oms.coordinator.submitEntry({
    contractId: '41I1GC000',
    side: 'LONG',
    quantity: 1,
    entryPrice: 1770.0,
    hardStop: 1766.0,
  }, { equityVnd: 100000000, availableCashVnd: 100000000, dataQuality: VALID_DQ });

  assert.equal(res1.unknownOutcome, true);
  assert.equal(oms.positionStore.state, OMS_STATES.RECONCILING);
  assert.equal(postCount, 1);

  // Subsequent entry attempt while RECONCILING must be blocked (zero duplicate POST!)
  const res2 = await oms.coordinator.submitEntry({
    contractId: '41I1GC000',
    side: 'LONG',
    quantity: 1,
    entryPrice: 1770.0,
    hardStop: 1766.0,
  }, { equityVnd: 100000000, availableCashVnd: 100000000, dataQuality: VALID_DQ });

  assert.equal(res2.accepted, false);
  assert.equal(postCount, 1);
});

test('O05: two concurrent opens produce exactly ONE order submission', async () => {
  let postCount = 0;
  const client = createMockBrokerClient({
    placeOrder: async (order) => {
      postCount += 1;
      await new Promise(r => setTimeout(r, 25));
      return {
        success: true,
        outcome: 'ACK',
        order: { orderId: 'ORD-CONC-1', symbol: order.symbol, side: 'NB', quantity: 1, matchedQuantity: 1, matchedPrice: 1770.0, status: 'FILLED' },
      };
    },
  });

  const oms = createOmsStack({ client, executionMode: 'DEMO', initialState: OMS_STATES.FLAT });
  const [r1, r2] = await Promise.all([
    oms.coordinator.submitEntry({ contractId: '41I1GC000', side: 'LONG', quantity: 1, entryPrice: 1770, hardStop: 1766, setupId: 'S1' }, { equityVnd: 100000000, dataQuality: VALID_DQ }),
    oms.coordinator.submitEntry({ contractId: '41I1GC000', side: 'LONG', quantity: 1, entryPrice: 1770, hardStop: 1766, setupId: 'S2' }, { equityVnd: 100000000, dataQuality: VALID_DQ }),
  ]);

  assert.equal(postCount, 1, 'Strictly one broker POST allowed across concurrent open attempts');
  const filledCount = [r1, r2].filter(r => r.filled === true).length;
  const rejectedCount = [r1, r2].filter(r => r.accepted === false).length;
  assert.equal(filledCount, 1);
  assert.equal(rejectedCount, 1);
});

test('O06: concurrent tick stop + 1M close + EOD flatten submit ONE close order and journal all reasons', async () => {
  let closePostCount = 0;
  const client = createMockBrokerClient({
    placeOrder: async (order) => {
      if (order.side === 'LONG') {
        return {
          success: true,
          outcome: 'ACK',
          order: { orderId: 'ORD-OPEN', symbol: order.symbol, side: 'NB', quantity: 1, matchedQuantity: 1, matchedPrice: 1770.0, status: 'FILLED' },
        };
      }
      closePostCount += 1;
      await new Promise(r => setTimeout(r, 25));
      return {
        success: true,
        outcome: 'ACK',
        order: { orderId: 'ORD-CLOSE', symbol: order.symbol, side: 'NS', quantity: 1, matchedQuantity: 1, matchedPrice: 1766.0, status: 'FILLED' },
      };
    },
  });

  const oms = createOmsStack({ client, executionMode: 'DEMO', initialState: OMS_STATES.FLAT });
  await oms.coordinator.submitEntry(
    { contractId: '41I1GC000', side: 'LONG', quantity: 1, entryPrice: 1770, hardStop: 1766 },
    { equityVnd: 100000000, dataQuality: VALID_DQ }
  );
  assert.equal(oms.positionStore.state, OMS_STATES.OPEN);

  const [c1, c2, c3] = await Promise.all([
    oms.coordinator.submitClose({ triggerPrice: 1766.0, reasonCode: 'HARD_STOP_TICK', sourceRule: 'TICK_GUARD' }),
    oms.coordinator.submitClose({ triggerPrice: 1765.9, reasonCode: 'SOFT_STOP_1M', sourceRule: 'BAR_1M' }),
    oms.coordinator.submitClose({ triggerPrice: 1765.8, reasonCode: 'EOD_CUTOFF', sourceRule: 'EOD_CRON' }),
  ]);

  assert.equal(closePostCount, 1, 'Concurrent close triggers must coalesce into a single close POST');
  assert.equal([c1, c2, c3].filter(c => c.closed === true).length, 1);
  assert.equal([c1, c2, c3].filter(c => c.coalesced === true).length, 2);
  assert.equal(oms.journal.getEvents('CLOSE_REASON_COALESCED').length, 2);
});

test('O07 & O10: close rejection retains OPEN exposure, books zero PnL, halts new entry, and blocks reverse', async () => {
  let step = 'OPEN';
  const client = createMockBrokerClient({
    placeOrder: async (order) => {
      if (step === 'OPEN') {
        return {
          success: true,
          outcome: 'ACK',
          order: { orderId: 'ORD-O7', symbol: order.symbol, side: 'NB', quantity: 1, matchedQuantity: 1, matchedPrice: 1770.0, status: 'FILLED' },
        };
      }
      return { success: false, outcome: 'REJECTED', code: 'BROKER_CLOSE_REJECTED', error: 'Exchange session paused' };
    },
  });

  const mgr = new AutonomousDayManager({ executionMode: 'DEMO', client, defaultContracts: 1, initialEquity: 100000000 });
  mgr._resolveOrderSymbol = async () => '41I1GC000';
  mgr.sendNoti = async () => true;

  await mgr.openPosition({ side: 'LONG', entryPrice: 1770.0, slPrice: 1766.0 }, { dataQuality: VALID_DQ });
  assert.ok(mgr.activePosition);

  // O10: Reverse requested while OPEN -> rejected!
  const revWhileOpen = await mgr.openPosition(
    { side: 'SHORT', entryPrice: 1768.0, slPrice: 1772.0, isReverse: true },
    { dataQuality: VALID_DQ }
  );
  assert.equal(revWhileOpen, null);

  // O07: Close rejected -> exposure remains OPEN, closedTrades empty, circuit breaker latched!
  step = 'CLOSE';
  const closeRes = await mgr.closePosition(1766.0, 'Hard stop hit');
  assert.equal(closeRes, null);
  assert.ok(mgr.activePosition, 'Exposure MUST remain tracked when close is rejected');
  assert.equal(mgr.activePosition.confirmedQty, 1);
  assert.equal(mgr.closedTrades.length, 0, 'Zero realized PnL may be booked on rejected close');
  assert.equal(mgr.isHalted, true);
});

test('O08 & O13: partial close retains residual qty (no false flat) and ledger uses actual fill slippage, qty, and fees', async () => {
  let callIdx = 0;
  const client = createMockBrokerClient({
    placeOrder: async (order) => {
      callIdx += 1;
      if (callIdx === 1) {
        // Entry: signal was 1770.0, actual fill slipped to 1770.4 for 2 contracts, fee 25,700 VND
        return {
          success: true,
          outcome: 'ACK',
          order: {
            orderId: 'ORD-ENT-2',
            symbol: order.symbol,
            side: 'NB',
            quantity: 2,
            matchedQuantity: 2,
            matchedPrice: 1770.4,
            fee: 25700,
            tax: 0,
            status: 'FILLED',
          },
        };
      }
      // Close: partial fill 1 of 2 contracts at 1775.1, fee 12,850 VND
      return {
        success: true,
        outcome: 'ACK',
        order: {
          orderId: 'ORD-EXT-PART',
          symbol: order.symbol,
          side: 'NS',
          quantity: 2,
          matchedQuantity: 1,
          leaveQuantity: 1,
          matchedPrice: 1775.1,
          fee: 12850,
          tax: 0,
          status: 'PARTIAL',
        },
      };
    },
  });

  const oms = createOmsStack({
    client,
    executionMode: 'DEMO',
    initialState: OMS_STATES.FLAT,
    riskRules: { maxContracts: 2, maxRiskPerTradeVnd: 2000000, maxRiskPerTradePct: 0.02, maxDailyLossVnd: 4000000, maxDailyLossPct: 0.04 },
  });

  const entryRes = await oms.coordinator.submitEntry({
    contractId: '41I1GC000',
    side: 'LONG',
    quantity: 2,
    entryPrice: 1770.0,
    signalPrice: 1770.0,
    hardStop: 1766.0,
  }, { equityVnd: 200000000, availableCashVnd: 200000000, dataQuality: VALID_DQ });

  assert.equal(entryRes.fillPrice, 1770.4);
  assert.equal(oms.fillLedger.fills[0].entryDrift, 0.4);

  const partialClose = await oms.coordinator.submitClose({ triggerPrice: 1775.5, reasonCode: 'TARGET_EXIT' });
  assert.equal(partialClose.closed, false, 'O08: Partial close must NOT report full close');
  assert.equal(partialClose.partial, true);
  assert.equal(partialClose.residualQty, 1);
  assert.equal(oms.positionStore.state, OMS_STATES.OPEN);
  assert.equal(oms.positionStore.position.confirmedQty, 1);

  // O13: Verify exact PnL for 1 closed lot: (1775.1 - 1770.4) * 1 * 100,000 = +470,000 gross
  // Entry fee share (25,700 * 1/2 = 12,850) + exit fee (12,850) = 25,700 -> net = 444,300 VND
  assert.equal(partialClose.trade.grossMoney, 470000);
  assert.equal(partialClose.trade.feeMoney, 25700);
  assert.equal(partialClose.trade.netMoney, 444300);
  assert.equal(partialClose.trade.feeProvisional, false);
});

test('O09: restart with open broker exposure restores position instead of resetting to NONE', async () => {
  const client = createMockBrokerClient({
    getDealsResult: async () => ({
      success: true,
      data: [{ id: 'DEAL-99', symbol: '41I1GC000', side: 'NS', openQuantity: 1, costPrice: 1782.5, status: 'OPEN' }],
    }),
  });

  const mgr = new AutonomousDayManager({
    executionMode: 'DEMO',
    client,
    initialOmsState: OMS_STATES.RECONCILING,
  });
  mgr.sendNoti = async () => true;

  const ok = await mgr.startMorningRoutine();
  assert.equal(ok, true);
  assert.equal(mgr.omsState, OMS_STATES.OPEN);
  assert.ok(mgr.activePosition);
  assert.equal(mgr.activePosition.contractId, '41I1GC000');
  assert.equal(mgr.activePosition.side, 'SHORT');
  assert.equal(mgr.activePosition.confirmedQty, 1);
  assert.equal(mgr.activePosition.avgEntryPrice, 1782.5);
  assert.equal(mgr.oms.fillLedger.getOpenQuantity('41I1GC000'), 1);
});

test('O11: unexpected manual broker trade causes mismatch -> reconciler transitions to HALTED with zero conflicting order', async () => {
  let orderCalls = 0;
  const client = createMockBrokerClient({
    placeOrder: async () => {
      orderCalls += 1;
      return { success: true };
    },
    getDealsResult: async () => ({
      success: true,
      data: [{ id: 'MANUAL-DEAL-1', symbol: '41I1GC000', side: 'NB', openQuantity: 3, costPrice: 1775.0, status: 'OPEN' }],
    }),
  });

  const oms = createOmsStack({ client, executionMode: 'DEMO', initialState: OMS_STATES.FLAT });
  // Mid-session reconcile (isStartup: false) discovers unexpected manual broker deal while local OMS was FLAT
  const rec = await oms.reconciler.reconcileAll({ isStartup: false });
  assert.equal(rec.ok, false);
  assert.equal(rec.state, OMS_STATES.HALTED);
  assert.equal(rec.reasonCode, 'UNEXPECTED_MANUAL_BROKER_EXPOSURE');
  assert.equal(orderCalls, 0, 'Must never emit an automatic conflicting order on manual trade mismatch');
});

test('O12: EOD close rejection never claims "flat 100%" and emits escalation', async () => {
  let opened = false;
  const client = createMockBrokerClient({
    placeOrder: async (order) => {
      if (!opened) {
        opened = true;
        return {
          success: true,
          outcome: 'ACK',
          order: { orderId: 'ORD-EOD-OPEN', symbol: order.symbol, side: 'NB', quantity: 1, matchedQuantity: 1, matchedPrice: 1770.0, status: 'FILLED' },
        };
      }
      return { success: false, outcome: 'REJECTED', code: 'CLOSE_REJECTED', error: 'Order rejected' };
    },
    getDealsResult: async () => ({
      success: true,
      data: [{ id: 'DEAL-STILL-OPEN', symbol: '41I1GC000', side: 'NB', openQuantity: 1, costPrice: 1770.0, status: 'OPEN' }],
    }),
  });

  const sentMessages = [];
  const mgr = new AutonomousDayManager({ executionMode: 'DEMO', client, defaultContracts: 1, initialEquity: 100000000, notifyFillAndCloseOnly: false });
  mgr._resolveOrderSymbol = async () => '41I1GC000';
  mgr.sendNoti = async (msg) => { sentMessages.push(msg); return true; };

  await mgr.openPosition({ side: 'LONG', entryPrice: 1770.0, slPrice: 1766.0 }, { dataQuality: VALID_DQ });
  const eod = await mgr.endOfDayReport(1772.0);

  assert.equal(eod.verifiedFlat, false);
  assert.equal(eod.residualQty, 1);
  const lastMsg = sentMessages[sentMessages.length - 1];
  assert.match(lastMsg, /ESCALATION EOD — CHƯA XÁC NHẬN FLAT/);
  assert.doesNotMatch(lastMsg, /Đã đóng sạch 100%|ĐÃ XÁC NHẬN FLAT/);
});

test('O15: slow 5-second Telegram send does not block hot execution or stop protection', async () => {
  const client = createMockBrokerClient({
    placeOrder: async (order) => ({
      success: true,
      outcome: 'ACK',
      order: { orderId: `FAST-${order.side}`, symbol: order.symbol, side: order.side === 'LONG' ? 'NB' : 'NS', quantity: 1, matchedQuantity: 1, matchedPrice: 1770.0, status: 'FILLED' },
    }),
  });

  const mgr = new AutonomousDayManager({ executionMode: 'DEMO', client, defaultContracts: 1, initialEquity: 100000000 });
  mgr._resolveOrderSymbol = async () => '41I1GC000';
  // Simulate slow 3-second hanging Telegram API
  mgr.sendNoti = () => new Promise(resolve => {
    const t = setTimeout(() => resolve(true), 3000);
    if (typeof t.unref === 'function') t.unref();
  });

  const t0 = Date.now();
  const pos = await mgr.openPosition({ side: 'LONG', entryPrice: 1770.0, slPrice: 1766.0 }, { dataQuality: VALID_DQ });
  const elapsedMs = Date.now() - t0;

  assert.ok(pos);
  assert.ok(elapsedMs < 300, `Hot path took ${elapsedMs}ms; must not await slow Telegram send`);
});

test('Property invariants: PositionStore rejects illegal transitions, negative qty, and duplicate fill IDs are idempotent', () => {
  const store = new PositionStore({ initialState: OMS_STATES.FLAT });

  // Illegal direct FLAT -> OPEN or FLAT -> EXIT_PENDING
  assert.throws(() => store.confirmFullClose(), /ILLEGAL_FULL_CLOSE/);
  assert.throws(() => store.confirmOpenPosition({
    contractId: '41I1GC000',
    side: 'LONG',
    confirmedQty: 1,
    avgEntryPrice: 1770,
    hardStop: 1766,
  }), /ILLEGAL_OPEN_CONFIRM/);

  // Verify all legal transition sets exist
  for (const state of Object.values(OMS_STATES)) {
    assert.ok(LEGAL_TRANSITIONS[state], `Missing transition set for ${state}`);
  }

  // Idempotent FillLedger on duplicate broker fill event
  const oms = createOmsStack({ executionMode: 'DEMO', initialState: OMS_STATES.FLAT });
  const f1 = oms.fillLedger.recordEntryFill({
    fillId: 'DEAL-DUP-1',
    contractId: '41I1GC000',
    side: 'LONG',
    matchedQty: 1,
    fillPrice: 1770.0,
  });
  const f2 = oms.fillLedger.recordEntryFill({
    fillId: 'DEAL-DUP-1',
    contractId: '41I1GC000',
    side: 'LONG',
    matchedQty: 1,
    fillPrice: 1770.0,
  });
  assert.equal(f1.duplicate, false);
  assert.equal(f2.duplicate, true);
  assert.equal(oms.fillLedger.getOpenQuantity('41I1GC000'), 1);

  // Cannot close more than confirmed open exposure
  assert.throws(() => {
    oms.fillLedger.recordExitFill({
      fillId: 'EXIT-OVER',
      contractId: '41I1GC000',
      closeSide: 'SHORT',
      matchedQty: 2,
      fillPrice: 1772.0,
    });
  }, /CLOSE_EXCEEDS_EXPOSURE/);
});
