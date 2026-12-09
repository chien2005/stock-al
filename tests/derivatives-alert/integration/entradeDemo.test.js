const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const EntradeClient = require('../../../src/entrade/entradeClient');
const AutonomousDayManager = require('../../../src/entrade/autonomousDayManager');
const { config } = require('../../../src/config');

test('Demo sends MTL without price and LO with its explicit limit price', async (t) => {
  const post = t.mock.method(axios, 'post', async () => ({ data: { orderId: 1 } }));
  const client = new EntradeClient({ env: 'DEMO' });
  client.token = 'mock-token';

  assert.equal((await client.placeOrder({ side: 'LONG', price: 1500, orderType: 'MTL' })).success, true);
  const [url, market] = post.mock.calls[0].arguments;
  assert.match(url, /papertrade-entrade-api/);
  assert.equal(Object.hasOwn(market, 'price'), false);
  assert.equal(market.side, 'NB');

  assert.equal((await client.placeOrder({ side: 'SHORT', price: 1500 })).success, true);
  const limit = post.mock.calls[1].arguments[1];
  assert.equal(limit.price, 1500);
  assert.equal(limit.side, 'NS');
  assert.equal((await client.placeOrder({ side: 'SHORT' })).success, false);
  assert.equal(post.mock.callCount(), 2);
});

test('morning routine shares overlapping calls and only announces once per day', async (t) => {
  const manager = new AutonomousDayManager({ env: 'DEMO' });
  const login = t.mock.method(manager.client, 'login', async () => ({ success: true }));
  t.mock.method(manager.client, 'getAccountBalance', async () => ({ totalCash: 1000000 }));
  const notify = t.mock.method(manager, 'sendNoti', async () => {});

  assert.deepEqual(await Promise.all([manager.startMorningRoutine(), manager.startMorningRoutine()]), [true, true]);
  assert.equal(await manager.startMorningRoutine(), true);
  assert.equal(login.mock.callCount(), 1);
  assert.equal(notify.mock.callCount(), 1);
});

test('AutonomousDayManager logs full entry, floating Profit Lock, and close PnL text + executes MTL close order', async (t) => {
  const manager = new AutonomousDayManager({ env: 'DEMO', statusReportIntervalMs: 600000 });
  manager.initialEquity = 100000000;
  manager.currentEquity = 100000000;
  manager.client.token = 'mock-token';
  t.mock.method(manager.client, 'getAccountBalance', async () => ({
    success: true,
    investorAccountId: 1000076317,
    totalCash: 100000000,
    availableCash: 100000000,
  }));
  t.mock.method(manager, '_resolveOrderSymbol', async () => '41I1GC000');

  const placedOrders = [];
  t.mock.method(manager.client, 'placeOrder', async (order) => {
    placedOrders.push(order);
    return { success: true, order: { orderId: `ORD-${placedOrders.length}` } };
  });

  const sentMessages = [];
  t.mock.method(manager, 'sendNoti', async (msg) => { sentMessages.push(msg); });

  const pos = await manager.openPosition({
    side: 'LONG',
    entryPrice: 1780.0,
    slPrice: 1776.0,
    tpTarget: 'TP1 1786.0 / TP2 1791.0',
    reason: 'Nổ vol Spring đáy hỗ trợ',
  });

  assert.ok(pos);
  assert.equal(placedOrders.length, 1);
  assert.equal(placedOrders[0].symbol, '41I1GC000');
  assert.equal(placedOrders[0].orderType, 'MTL');
  assert.equal(Object.hasOwn(placedOrders[0], 'price'), false);
  assert.match(sentMessages[0], /KHUYẾN NGHỊ &amp; MỞ VỊ THẾ LONG/);
  assert.match(sentMessages[0], /Tài khoản Demo/);
  assert.match(sentMessages[0], /NB \(Mua\/Long\)/);
  assert.match(sentMessages[0], /1780\.0/);
  assert.match(sentMessages[0], /ORD-1/);

  // Mid-move +2.0đ must HOLD without premature profit lock
  await manager.onPriceTick(1782.0);
  assert.equal(sentMessages.length, 1);

  // Trigger breakeven lock at +4.5đ (1784.5)
  await manager.onPriceTick(1784.5);
  assert.match(sentMessages[1], /PROFIT LOCK GUARD/);
  assert.match(sentMessages[1], /Lãi ròng tạm tính/);

  // Close position at 1787.6 -> must send counter MTL SHORT order & log PnL
  const closed = await manager.closePosition(1787.6, 'Chạm mục tiêu TP1 vùng cản');
  assert.equal(placedOrders.length, 2);
  assert.equal(placedOrders[1].side, 'SHORT');
  assert.equal(placedOrders[1].orderType, 'MTL');
  assert.equal(placedOrders[1].symbol, '41I1GC000');
  assert.equal(closed.netPoints, 7.0); // +7.6 gross - 0.6 fee = +7.0đ
  assert.match(sentMessages[2], /KHUYẾN NGHỊ ĐÓNG LỆNH — CHỐT LÃI/);
  assert.match(sentMessages[2], /\+7\.0đ/);
  assert.match(sentMessages[2], /Lũy kế hôm nay/);
  assert.match(sentMessages[2], /ORD-1/);
});

test('morning routine suppresses repeated failure spam within the same day', async (t) => {
  const manager = new AutonomousDayManager({ env: 'DEMO' });
  t.mock.method(manager.client, 'login', async () => ({ success: false, error: 'Temporary timeout' }));
  const notify = t.mock.method(manager, 'sendNoti', async () => {});

  assert.equal(await manager.startMorningRoutine(), false);
  assert.equal(await manager.startMorningRoutine(), false);
  assert.equal(await manager.startMorningRoutine(), false);
  assert.equal(notify.mock.callCount(), 1);
});

test('AutonomousDayManager still tracks recommendation text even if Entrade API fails', async (t) => {
  const manager = new AutonomousDayManager({ env: 'DEMO' });
  t.mock.method(manager.client, 'login', async () => ({ success: false, error: 'Market closed' }));
  t.mock.method(manager, '_resolveOrderSymbol', async () => '41I1GC000');
  t.mock.method(manager.client, 'placeOrder', async () => ({ success: false, error: 'Market closed' }));

  const sentMessages = [];
  t.mock.method(manager, 'sendNoti', async (msg) => { sentMessages.push(msg); });

  const pos = await manager.openPosition({
    side: 'SHORT',
    entryPrice: 1785.0,
    slPrice: 1786.5,
    reason: 'Cung đè đỉnh',
  });

  assert.ok(pos);
  assert.equal(pos.apiOrderPlaced, false);
  assert.match(sentMessages[0], /KHUYẾN NGHỊ &amp; MỞ VỊ THẾ SHORT/);
  assert.match(sentMessages[0], /Market closed/);
  assert.match(sentMessages[0], /theo dõi vị thế giả lập qua Telegram/);
});

test('Derivatives chat ID never falls back to Stock group chatId and Entrade Demo has default config', () => {
  const entradeConfig = require('../../../src/entrade/entradeConfig');
  assert.notEqual(config.telegram.chatIdDerivatives, config.telegram.chatId);
  assert.equal(config.telegram.chatIdDerivatives, '-1004377440384');
  assert.equal(config.telegram.chatIdTradingDemo, '-5509642518');
  assert.equal(config.entradeDemoEnabled, true);
  assert.equal(entradeConfig.credentials.username.length > 0, true);
  assert.ok(entradeConfig.credentials.password.length > 0);
});

test('Zone & Fibonacci trade plan places SL outside swing/Fibo structure without premature 1-3đ profit lock', () => {
  const tradeDecision = require('../../../src/derivatives/tradeDecision');
  const marketStructure = require('../../../src/derivatives/marketStructure');
  const ProfitLockGuard = require('../../../src/entrade/profitLockGuard');

  // Build synthetic intraday candles forming Lower High (đỉnh sau thấp hơn đỉnh trước) + Fibo range 1770 -> 1782 (range 12đ)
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
  assert.ok(planShort.slDistance >= 3.5 && planShort.slDistance <= 6.2, `Expected sweep-proof SL 3.5-6.2, got ${planShort.slDistance}`);
  assert.ok(planShort.tp1Distance >= 4.5, `Expected TP1 >= 4.5đ, got ${planShort.tp1Distance}`);
  assert.ok(planShort.tp2Distance >= 8.5, `Expected TP2 >= 8.5đ, got ${planShort.tp2Distance}`);

  // Verify ProfitLockGuard does NOT lock at +2.5đ, shields intra-minute wick touching initialSL, locks +1.0đ at +4.5đ, and locks +4.2đ at +7.5đ
  const guard = new ProfitLockGuard({
    side: 'SHORT',
    entryPrice: 1776.5,
    initialSL: planShort.sl,
    currentSL: planShort.sl,
    maxProfitReached: 0,
  });
  assert.equal(guard.evaluatePriceTick(planShort.sl).action, 'HOLD'); // Wick touching initialSL -> HOLD until close confirmation
  assert.equal(guard.evaluateCandleCloseSL(planShort.sl + 0.1).action, 'STOP_OUT'); // Candle close beyond SL -> STOP_OUT
  assert.equal(guard.evaluatePriceTick(1774.0).action, 'HOLD'); // +2.5đ -> HOLD
  const lockBE = guard.evaluatePriceTick(1772.0); // +4.5đ -> lock +1.0đ (1775.5)
  assert.equal(lockBE.action, 'UPDATE_SL');
  assert.equal(lockBE.newSL, 1775.5);
  const lockStep1 = guard.evaluatePriceTick(1769.0); // +7.5đ -> lock +4.2đ (1772.3)
  assert.equal(lockStep1.action, 'UPDATE_SL');
  assert.equal(lockStep1.newSL, 1772.3);
});

test('AutonomousDayManager removes 2-loss circuit breaker and opens unlimited sequential trades cleanly', async (t) => {
  const manager = new AutonomousDayManager({ env: 'DEMO' });
  t.mock.method(manager, '_resolveOrderSymbol', async () => '41I1GC000');
  t.mock.method(manager.client, 'placeOrder', async () => ({ success: false, error: 'Simulated market' }));
  t.mock.method(manager, 'sendNoti', async () => {});

  // Trade 1 -> SL loss
  await manager.openPosition({ side: 'LONG', entryPrice: 1750.0, slPrice: 1746.0, reason: 'Trade 1' });
  await manager.closePosition(1746.0, 'SL 1');
  // Trade 2 -> SL loss (2 consecutive losses)
  await manager.openPosition({ side: 'LONG', entryPrice: 1744.0, slPrice: 1740.0, reason: 'Trade 2' });
  await manager.closePosition(1740.0, 'SL 2');

  assert.equal(manager.consecutiveLosses, 2);
  assert.equal(manager.haltUntil, 0);
  assert.equal(manager.isHalted, false);

  // Trade 3 must still open immediately without halt!
  const thirdPos = await manager.openPosition({ side: 'SHORT', entryPrice: 1742.0, slPrice: 1746.5, reason: 'Trade 3 after 2 losses' });
  assert.ok(thirdPos, 'Must allow opening trade #3 after 2 consecutive losses');
});
