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
    slPrice: 1778.5,
    tpTarget: 'TP1 1782.0 / TP2 1784.0',
    reason: 'Nổ vol Spring đáy',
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

  // Trigger profit lock at +1.0đ (1781.0)
  await manager.onPriceTick(1781.0);
  assert.match(sentMessages[1], /PROFIT LOCK GUARD/);
  assert.match(sentMessages[1], /Lãi ròng tạm tính/);

  // Close position at 1782.6 -> must send counter MTL SHORT order & log PnL
  const closed = await manager.closePosition(1782.6, 'Chạm mục tiêu TP1');
  assert.equal(placedOrders.length, 2);
  assert.equal(placedOrders[1].side, 'SHORT');
  assert.equal(placedOrders[1].orderType, 'MTL');
  assert.equal(placedOrders[1].symbol, '41I1GC000');
  assert.equal(closed.netPoints, 2.0); // +2.6 gross - 0.6 fee = +2.0đ
  assert.match(sentMessages[2], /KHUYẾN NGHỊ ĐÓNG LỆNH — CHỐT LÃI/);
  assert.match(sentMessages[2], /\+2\.0đ/);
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
  assert.ok(entradeConfig.credentials.username.length > 0);
  assert.ok(entradeConfig.credentials.password.length > 0);
});
