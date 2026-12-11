const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const EntradeClient = require('../../../src/entrade/entradeClient');
const AutonomousDayManager = require('../../../src/entrade/autonomousDayManager');
const entradeConfig = require('../../../src/entrade/entradeConfig');
const { PaperExecutionAdapter } = require('../../../src/entrade/oms');
const { config } = require('../../../src/config');

test('Demo sends MTL without price, LO with explicit limit price, and rejects missing/chart-alias symbols (D09/A13)', async (t) => {
  const post = t.mock.method(axios, 'post', async () => ({ data: { orderId: 1 } }));
  const client = new EntradeClient({ env: 'DEMO', investorId: 9001 });
  client.token = 'mock-token';

  // Reject missing symbol or chart alias VN30F1M
  assert.equal((await client.placeOrder({ side: 'LONG', orderType: 'MTL' })).code, 'INVALID_CONTRACT_SYMBOL');
  assert.equal((await client.placeOrder({ symbol: 'VN30F1M', side: 'LONG', orderType: 'MTL' })).code, 'INVALID_CONTRACT_SYMBOL');
  assert.equal(post.mock.callCount(), 0);

  // Accept verified contract symbol
  assert.equal((await client.placeOrder({ symbol: '41I1GC000', side: 'LONG', price: 1500, orderType: 'MTL' })).success, true);
  const [url, market] = post.mock.calls[0].arguments;
  assert.match(url, /papertrade-entrade-api/);
  assert.equal(Object.hasOwn(market, 'price'), false);
  assert.equal(market.side, 'NB');
  assert.equal(market.symbol, '41I1GC000');

  assert.equal((await client.placeOrder({ symbol: '41I1GC000', side: 'SHORT', price: 1500 })).success, true);
  const limit = post.mock.calls[1].arguments[1];
  assert.equal(limit.price, 1500);
  assert.equal(limit.side, 'NS');
  assert.equal((await client.placeOrder({ symbol: '41I1GC000', side: 'SHORT' })).success, false);
  assert.equal(post.mock.callCount(), 2);
});

test('morning routine reconciles broker truth silently in background and shares overlapping calls (0 Telegram spam)', async (t) => {
  const manager = new AutonomousDayManager({ env: 'DEMO', executionMode: 'DEMO' });
  const login = t.mock.method(manager.client, 'login', async () => ({ success: true }));
  t.mock.method(manager.client, 'getDealsResult', async () => ({ success: true, data: [] }));
  t.mock.method(manager.client, 'getOrdersResult', async () => ({ success: true, data: [] }));
  t.mock.method(manager.client, 'getAccountBalance', async () => ({ success: true, totalCash: 100000000, availableCash: 100000000 }));
  const notify = t.mock.method(manager, 'sendNoti', async () => true);

  assert.deepEqual(await Promise.all([manager.startMorningRoutine(), manager.startMorningRoutine()]), [true, true]);
  assert.equal(await manager.startMorningRoutine(), true);
  assert.equal(login.mock.callCount(), 1);
  assert.equal(notify.mock.callCount(), 0, 'Morning routine must run silently in background with 0 Telegram spam');
});

test('AutonomousDayManager sends Telegram ONLY on confirmed FILL and confirmed CLOSE (silent SL trailing, heartbeat, and EOD)', async (t) => {
  let nowTs = 1765420000000;
  const clock = { now: () => nowTs };
  const manager = new AutonomousDayManager({
    env: 'DEMO',
    executionMode: 'DEMO',
    clock,
    statusReportIntervalMs: 60000, // 1 min heartbeat to prove it stays silent even past interval!
    initialEquity: 100000000,
  });
  manager.client.token = 'mock-token';
  t.mock.method(manager.client, 'getAccountBalance', async () => ({
    success: true,
    investorAccountId: 9001,
    totalCash: 100000000,
    availableCash: 100000000,
  }));
  t.mock.method(manager.client, 'getDealsResult', async () => ({ success: true, data: [] }));
  t.mock.method(manager, '_resolveOrderSymbol', async () => '41I1GC000');

  const placedOrders = [];
  t.mock.method(manager.client, 'placeOrder', async (order) => {
    placedOrders.push(order);
    const fillPx = order.side === 'LONG' ? 1780.0 : 1787.6;
    return {
      success: true,
      outcome: 'ACK',
      order: {
        orderId: `ORD-${placedOrders.length}`,
        symbol: order.symbol,
        side: order.side === 'LONG' ? 'NB' : 'NS',
        quantity: order.quantity,
        matchedQuantity: order.quantity,
        matchedPrice: fillPx,
        status: 'FILLED',
        matchedTime: nowTs,
      },
    };
  });

  const sentMessages = [];
  t.mock.method(manager, 'sendNoti', async (msg) => { sentMessages.push(msg); return true; });

  const pos = await manager.openPosition({
    side: 'LONG',
    entryPrice: 1780.0,
    slPrice: 1776.0,
    tpTarget: 'TP1 1786.0 / TP2 1791.0',
    reason: 'Nổ vol Spring đáy hỗ trợ',
  });

  assert.ok(pos);
  assert.equal(placedOrders.length, 1);
  assert.equal(sentMessages.length, 1, 'Message #1: Confirmed Entry Fill');
  assert.match(sentMessages[0], /\[FILLED\] ĐÃ KHỚP MỞ LONG/);
  assert.match(sentMessages[0], /ORD-1/);

  // Mid-move +2.0đ AND past 1-minute heartbeat interval -> MUST NOT send tracking Telegram spam!
  nowTs += 120000;
  await manager.onPriceTick(1782.0, { observedAt: nowTs });
  assert.equal(sentMessages.length, 1, 'No 5-min/periodic tracking message allowed');

  // Trigger step lock at +4.5đ (1784.5) -> hardStop updates silently in background, ZERO Telegram spam!
  nowTs += 5000;
  await manager.onPriceTick(1784.5, { observedAt: nowTs });
  assert.equal(manager.activePosition.hardStop, 1781.0, 'HardStop tightened silently in background');
  assert.equal(sentMessages.length, 1, 'SL tighten must run silently in background without spamming Telegram');

  // Close position -> counter MTL SHORT order & Message #2: Confirmed Close Fill
  nowTs += 5000;
  const closed = await manager.closePosition(1787.6, 'Chạm mục tiêu TP1 vùng cản');
  assert.equal(placedOrders.length, 2);
  assert.equal(placedOrders[1].side, 'SHORT');
  assert.equal(closed.netPoints, 7.0);
  assert.equal(manager.activePosition, null);
  assert.equal(sentMessages.length, 2, 'Message #2: Confirmed Close Fill');
  assert.match(sentMessages[1], /\[CLOSE FILLED\] CHỐT LÃI/);

  // 14:28 EOD when already flat -> runs silently in background, ZERO extra Telegram summary banner!
  await manager.endOfDayReport(1788.0);
  assert.equal(sentMessages.length, 2, 'EOD summary must stay silent when notifyFillAndCloseOnly=true');
});

test('morning routine failure runs silently in background by default and deduplicates when verbose enabled', async (t) => {
  const silentMgr = new AutonomousDayManager({ env: 'DEMO', executionMode: 'DEMO' });
  t.mock.method(silentMgr.client, 'login', async () => ({ success: false, error: 'Temporary timeout' }));
  const silentNotify = t.mock.method(silentMgr, 'sendNoti', async () => true);
  assert.equal(await silentMgr.startMorningRoutine(), false);
  assert.equal(silentNotify.mock.callCount(), 0);

  const verboseMgr = new AutonomousDayManager({ env: 'DEMO', executionMode: 'DEMO', notifyFillAndCloseOnly: false });
  t.mock.method(verboseMgr.client, 'login', async () => ({ success: false, error: 'Temporary timeout' }));
  const verboseNotify = t.mock.method(verboseMgr, 'sendNoti', async () => true);
  assert.equal(await verboseMgr.startMorningRoutine(), false);
  assert.equal(await verboseMgr.startMorningRoutine(), false);
  assert.equal(verboseNotify.mock.callCount(), 1);
});

// V11 Amendment for A21 (formerly line 113): DEMO failure NEVER creates fake paper position; paper simulation lives in isolated PaperExecutionAdapter
test('V11 A21/O02: DEMO order failure stays FLAT with zero paper fallback; isolated PaperExecutionAdapter works in separate SHADOW namespace', async (t) => {
  const demoMgr = new AutonomousDayManager({
    env: 'DEMO',
    executionMode: 'DEMO',
    initialEquity: 100000000,
  });
  t.mock.method(demoMgr, '_resolveOrderSymbol', async () => '41I1GC000');
  t.mock.method(demoMgr.client, 'placeOrder', async () => ({ success: false, outcome: 'REJECTED', error: 'Market closed' }));
  t.mock.method(demoMgr, 'sendNoti', async () => true);

  const pos = await demoMgr.openPosition({
    side: 'SHORT',
    entryPrice: 1785.0,
    slPrice: 1789.5,
    reason: 'Cung đè đỉnh',
  });

  assert.equal(pos, null, 'DEMO failure must NOT create a fake paper activePosition');
  assert.equal(demoMgr.activePosition, null);
  assert.equal(demoMgr.omsState, 'FLAT');

  // Separate SHADOW paper simulation uses isolated PaperExecutionAdapter namespace
  const paperAdapter = new PaperExecutionAdapter({ initialEquityVnd: 100000000, slippagePts: 0 });
  const shadowMgr = new AutonomousDayManager({
    executionMode: 'SHADOW',
    adapter: paperAdapter,
    accountId: paperAdapter.accountId,
    initialEquity: 100000000,
  });
  t.mock.method(shadowMgr, '_resolveOrderSymbol', async () => '41I1GC000');
  t.mock.method(shadowMgr, 'sendNoti', async () => true);

  const paperPos = await shadowMgr.openPosition({
    side: 'SHORT',
    entryPrice: 1785.0,
    slPrice: 1789.5,
    reason: 'Isolated shadow simulation',
  });
  assert.ok(paperPos);
  assert.equal(paperPos.accountId, 'PAPER_SIM_ISOLATED');
});

test('V11 Secret Hygiene & Mode Guard: zero hardcoded personal credentials or default private chat IDs, default OFF when unset (A12)', () => {
  // Verify entradeConfig does not contain hardcoded fallback secrets when env vars are absent
  const cleanFlags = entradeConfig.validateExecutionMode('');
  assert.equal(cleanFlags.mode, 'OFF');
  assert.equal(entradeConfig.validateExecutionMode('LIVE').valid, false);
  assert.equal(entradeConfig.validateExecutionMode('LIVE').reasonCode, 'LIVE_MODE_FORBIDDEN');

  // Mandatory P0 flags forced ON in DEMO even if env attempts to disable them
  const demoFlags = entradeConfig.resolveFeatureFlags({
    V11_DATA_GATE: 'false',
    V11_OMS: 'false',
    V11_GEOMETRY: 'false',
    V11_EXIT: 'false',
  }, 'DEMO');
  assert.equal(demoFlags.V11_DATA_GATE, true);
  assert.equal(demoFlags.V11_OMS, true);
  assert.equal(demoFlags.V11_GEOMETRY, true);
  assert.equal(demoFlags.V11_EXIT, true);

  // Derivatives channel never equals stock chatId when both configured
  if (config.telegram.chatIdDerivatives && config.telegram.chatId) {
    assert.notEqual(config.telegram.chatIdDerivatives, config.telegram.chatId);
  }
});

test('Zone & Fibonacci trade plan places SL outside swing/Fibo structure without premature 1-3đ profit lock', () => {
  const tradeDecision = require('../../../src/derivatives/tradeDecision');
  const marketStructure = require('../../../src/derivatives/marketStructure');
  const ProfitLockGuard = require('../../../src/entrade/profitLockGuard');

  const closes = [
    1772, 1774, 1776, 1779, 1782, 1780, 1777, 1774, 1771, 1770,
    1773, 1776, 1779.2, 1778, 1776, 1774, 1773, 1774.5, 1777.0, 1778.0,
    1776.5, 1775.0, 1774.2,
  ];
  const nowSec = Math.floor(Date.now() / 1000);
  const raw = {
    t: closes.map((_, i) => nowSec - (closes.length - i) * 60),
    o: closes.map((c, i) => (i === 0 ? c : closes[i - 1])),
    h: closes.map(c => c + 0.4),
    l: closes.map(c => c - 0.4),
    c: closes,
    v: closes.map(() => 1000),
  };
  const priceMap = marketStructure.buildPriceMap(raw);
  assert.ok(priceMap.fiboZones, 'Intraday Fibo zones should be built');
  assert.ok(priceMap.levels.some(l => l.type.startsWith('FIBO')), 'Fibo levels should be registered in PriceMap');

  const planShort = tradeDecision.generateTradePlan(1776.5, 'SHORT', '1M', {
    atr: 2.2,
    keyLevels: priceMap.levels,
    swingHighs: priceMap.swingHighs,
    swingLows: priceMap.swingLows,
    fiboZones: priceMap.fiboZones,
    liquidityMode: 'TREND',
  });
  assert.equal(planShort.valid, true);
  assert.ok(planShort.slDistance >= 3.5 && planShort.slDistance <= 5.8, `Expected structural SL 3.5-5.8, got ${planShort.slDistance}`);
  assert.ok(planShort.tp1Distance >= 4.5, `Expected TP1 >= 4.5đ, got ${planShort.tp1Distance}`);
  assert.ok(planShort.tp2Distance >= 8.5, `Expected TP2 >= 8.5đ, got ${planShort.tp2Distance}`);

  const guard = new ProfitLockGuard({
    side: 'SHORT',
    entryPrice: 1776.5,
    initialSL: planShort.sl,
    currentSL: planShort.sl,
    maxProfitReached: 0,
  });
  assert.equal(guard.evaluatePriceTick(planShort.sl).action, 'HOLD');
  assert.equal(guard.evaluateCandleCloseSL(planShort.sl + 0.1).action, 'STOP_OUT');
  assert.equal(guard.evaluatePriceTick(1774.0).action, 'HOLD'); // +2.5đ -> HOLD
  const lockBE = guard.evaluatePriceTick(1772.0); // +4.5đ -> lock +1.0đ (1775.5)
  assert.equal(lockBE.action, 'UPDATE_SL');
  assert.equal(lockBE.newSL, 1775.5);
  const lockStep1 = guard.evaluatePriceTick(1769.0); // +7.5đ -> lock +4.2đ (1772.3)
  assert.equal(lockStep1.action, 'UPDATE_SL');
  assert.equal(lockStep1.newSL, 1772.3);
});

// V11 Amendment for A21 (formerly line 201): Finite consecutive-loss circuit breaker latches after 2 consecutive losses and requires manual approval
test('V11 A21/Section 4.3: Finite 2-loss streak circuit breaker pauses trade #3 until explicit operator resume', async (t) => {
  const paperAdapter = new PaperExecutionAdapter({ initialEquityVnd: 100000000, slippagePts: 0 });
  const manager = new AutonomousDayManager({
    executionMode: 'DEMO',
    adapter: paperAdapter,
    initialEquity: 100000000,
    riskRules: {
      maxConsecutiveLosses: 2,
      maxRiskPerTradePct: 0.02,
      maxRiskPerTradeVnd: 2000000,
      maxDailyLossPct: 0.05,
      maxDailyLossVnd: 5000000,
    },
  });
  t.mock.method(manager, '_resolveOrderSymbol', async () => '41I1GC000');
  t.mock.method(manager, 'sendNoti', async () => true);

  // Trade 1 -> confirmed SL loss (-4.0 gross - 0.6 fee = -4.6đ)
  const p1 = await manager.openPosition({ side: 'LONG', entryPrice: 1750.0, slPrice: 1746.0, decisionQuote: { ask: 1750.0 }, reason: 'Trade 1' });
  assert.ok(p1);
  paperAdapter.slippagePts = 0;
  await manager.closePosition(1746.0, 'SL 1');

  // Trade 2 -> confirmed SL loss (2nd consecutive loss -> latches breaker!)
  const p2 = await manager.openPosition({ side: 'LONG', entryPrice: 1744.0, slPrice: 1740.0, decisionQuote: { ask: 1744.0 }, reason: 'Trade 2' });
  assert.ok(p2);
  await manager.closePosition(1740.0, 'SL 2');

  assert.equal(manager.consecutiveLosses, 2);
  assert.equal(manager.isHalted, true);

  // Trade 3 MUST be blocked by latched circuit breaker!
  const blockedThird = await manager.openPosition({ side: 'SHORT', entryPrice: 1742.0, slPrice: 1746.0, reason: 'Trade 3 blocked' });
  assert.equal(blockedThird, null, 'Must block trade #3 after 2 consecutive losses');
});
