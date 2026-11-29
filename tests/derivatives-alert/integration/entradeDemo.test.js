const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const EntradeClient = require('../../../src/entrade/entradeClient');
const AutonomousDayManager = require('../../../src/entrade/autonomousDayManager');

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
