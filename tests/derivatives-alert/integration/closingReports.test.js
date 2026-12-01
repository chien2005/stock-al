const test = require('node:test');
const assert = require('node:assert/strict');
const dataFetcher = require('../../../src/derivatives/dataFetcher');
const { readDailyBars, readForeignFlow } = require('../../../src/derivatives/closingSession');
const { buildOIEveningNotificationAsync } = require('../../../src/derivatives/oiTracker');
const { buildEveningPlanNotification, computeTrendIndicators, assessDirection } = require('../../../src/derivatives/eveningPlanEngine');

const friday = Date.parse('2026-11-27T00:00:00Z') / 1000;
const monday = Date.parse('2026-11-30T00:00:00Z') / 1000;
const snapshot = {
  f1mData: { mappingVerified: true, symbol: 'F1', price: 1757.1, volume: 262073, foreignBuy: 6574, foreignSell: 5749, oi: 42780 },
  f1mRealtime: { sym: 'F1', fBVol: '6574', fSVolume: '5749' },
};

test('uses completed bars and rejects flow from a stale or unmapped contract', () => {
  const bars = readDailyBars({ t: [friday, monday], c: [1757.1, 1790], v: [262073, 3500] },
    new Date('2026-11-30T11:00:00+07:00'));
  assert.deepEqual(bars.map(bar => bar.date), ['2026-11-27']);
  assert.equal(readForeignFlow(snapshot, bars[0]).net, 825);
  assert.equal(readForeignFlow(snapshot, { ...bars[0], volume: 185882 }), null);
  assert.equal(readForeignFlow({ ...snapshot, f1mRealtime: { sym: 'F2' } }, bars[0]), null);
  assert.equal(readForeignFlow({ ...snapshot, f1mRealtime: { sym: 'F1', fBVol: '' } }, bars[0]), null);
  assert.equal(readForeignFlow({ ...snapshot, f1mData: { ...snapshot.f1mData, mappingVerified: false } }, bars[0]), null);
});

test('19h35 and 19h50 share the same dated flow, even if the second provider fetch would differ', async (t) => {
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'eod-test-'));
  const original = process.env.EOD_STORE_DIR;
  const previousArchive = process.env.EOD_V12_DIR;
  process.env.EOD_V12_DIR = dir;
  process.env.EOD_STORE_DIR = dir;
  t.after(() => {
    if (previousArchive === undefined) delete process.env.EOD_V12_DIR;
    else process.env.EOD_V12_DIR = previousArchive;
    if (original === undefined) delete process.env.EOD_STORE_DIR;
    else process.env.EOD_STORE_DIR = original;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-29T19:35:00+07:00') });
  t.mock.method(dataFetcher, 'fetchOHLCV', async (symbol) => (
    symbol === 'VN30'
      ? { t: [friday], c: [1753.53] }
      : { t: [friday], c: [1757.1], v: [262073] }
  ));
  const fetchFlow = t.mock.method(dataFetcher, 'fetchDerivativesOIData', async () => (
    fetchFlow.mock.callCount() === 0 ? snapshot : { ...snapshot, f1mRealtime: { ...snapshot.f1mRealtime, fBVol: '5000' } }
  ));
  const first = await buildOIEveningNotificationAsync('evening');
  const second = await buildEveningPlanNotification();
  for (const message of [first, second]) {
    assert.match(message, /27\/11\/2026/);
    assert.match(message, /\+825/);
    assert.match(message, /42\.780/);
  }
  assert.equal(fetchFlow.mock.callCount(), 1);
});

test('technical direction abstains on missing or conflicting evidence', () => {
  const shortHistory = computeTrendIndicators(Array.from({length: 19}, (_, i) => ({ close: i + 1 })));
  assert.equal(shortHistory.ma20, null);
  assert.equal(shortHistory.ma200, null);
  assert.equal(assessDirection(20, shortHistory).direction, 'WATCH');
  const bearish = { ma20: 110, ma50: 120, ma200: 130, rsi: 40, macdGap: -1 };
  assert.equal(assessDirection(100, bearish).direction, 'DOWN');
  assert.equal(assessDirection(100, { ...bearish, ma200: 90 }).direction, 'WATCH');
  assert.equal(assessDirection(100, { ...bearish, macdGap: 1 }).direction, 'WATCH');
});
