const test = require('node:test');
const assert = require('node:assert/strict');

const { ALERT_CONFIG } = require('../../../src/derivatives/alertConfig');
const { AlertRuntime } = require('../../../src/derivatives/alertRuntime');

test('disabled and OFF runtimes do not start a polling timer', async () => {
  for (const overrides of [{ enabled: false }, { mode: 'OFF' }]) {
    const runtime = new AlertRuntime({ ...ALERT_CONFIG, enabled: true, mode: 'SHADOW', ...overrides });
    await runtime.start();
    assert.equal(runtime.isRunning, false);
    assert.equal(runtime.pollTimer, null);
  }
});

test('snapshot polling counts cumulative deltas and resets when the contract changes', async () => {
  const runtime = new AlertRuntime();
  runtime.isRunning = true;
  let now = 60000;
  runtime.marketDataService.clock = { now: () => now };
  let nextSnapshot;
  runtime.snapshotAdapter.fetchFuturesEnvelope = async () => (
    runtime.marketDataService.createEnvelope({ price: 1500, lastTradeVolume: 5, ...nextSnapshot })
  );

  async function poll(snapshot) {
    nextSnapshot = { contractId: 'F1', ...snapshot };
    await runtime.pollCycle();
    now += 5000;
  }

  await poll({ cumulativeVolume: 100 });
  await poll({ cumulativeVolume: 100 });
  assert.equal(runtime.aggregator1m.getCurrentBar().volume, 0);
  await poll({ cumulativeVolume: 107 });
  assert.equal(runtime.aggregator1m.getCurrentBar().volume, 7);

  await poll({ price: 1510, cumulativeVolume: 110, flags: { cached: true } });
  assert.equal(runtime.aggregator1m.getCurrentBar().high, 1500);
  await poll({ cumulativeVolume: 120 });
  assert.equal(runtime.aggregator1m.getCurrentBar().volume, 20);

  await poll({ contractId: 'F2', price: 1510, cumulativeVolume: 30 });
  assert.equal(runtime.aggregator1m.getCurrentBar().open, 1510);
  assert.equal(runtime.aggregator1m.getCurrentBar().volume, 0);

  await poll({ contractId: 'F2', cumulativeVolume: 4 });
  await poll({ contractId: 'F2', cumulativeVolume: 9 });
  assert.equal(runtime.aggregator1m.getCurrentBar().volume, 5);
});
