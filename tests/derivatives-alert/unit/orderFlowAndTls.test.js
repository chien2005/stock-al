const test = require('node:test');
const assert = require('node:assert/strict');

const EntradeClient = require('../../../src/entrade/entradeClient');
const orderFlowTracker = require('../../../src/derivatives/orderFlowTracker');
const intradaySignalEngine = require('../../../src/derivatives/intradaySignalEngine');

test('EntradeClient fails closed on TLS certificate error and blocks insecure TLS / LIVE mode (V11 A12/O14)', async (t) => {
  const axios = require('axios');
  const certErr = new Error('unable to verify the first certificate');
  certErr.code = 'UNABLE_TO_VERIFY_LEAF_SIGNATURE';
  const postMock = t.mock.method(axios, 'post', async () => {
    throw certErr;
  });

  const client = new EntradeClient({ username: 'demo', password: 'secret', env: 'DEMO' });
  const loginRes = await client.login();
  assert.equal(loginRes.success, false);
  assert.equal(loginRes.isTlsError, true);
  // Must attempt strictly ONCE and fail closed — never retry with rejectUnauthorized:false!
  assert.equal(postMock.mock.callCount(), 1);

  const insecureClient = new EntradeClient({ username: 'demo', password: 'secret', env: 'DEMO', insecureTls: true });
  const insecureRes = await insecureClient.login();
  assert.equal(insecureRes.success, false);
  assert.equal(insecureRes.code, 'UNSAFE_TLS_FORBIDDEN');

  const liveClient = new EntradeClient({ username: 'demo', password: 'secret', env: 'LIVE' });
  const liveRes = await liveClient.placeOrder({ symbol: '41I1GC000', side: 'LONG', quantity: 1, orderType: 'MTL' });
  assert.equal(liveRes.success, false);
  assert.equal(liveRes.code, 'LIVE_MODE_FORBIDDEN');
});

test('orderFlowTracker parses VPS g1-g6 resting orderbook and computes delta across notifications', () => {
  orderFlowTracker.resetOrderFlowState('5/12/2026');

  const snap1 = {
    g1: '1320.0|1500|i',
    g2: '1319.9|1500|i',
    g3: '1319.8|1000|i',
    g4: '1320.1|3000|i',
    g5: '1320.2|3000|i',
    g6: '1320.3|2000|i',
  };
  const ob1 = orderFlowTracker.extractVPSOrderbook(snap1);
  assert.equal(ob1.bidVol, 4000);
  assert.equal(ob1.askVol, 8000);

  const res1 = orderFlowTracker.analyzeVPSOrderbook(ob1, '09:30', '5/12/2026');
  assert.equal(res1.hasDelta, false);
  assert.equal(res1.bidVol, 4000);
  assert.equal(res1.askVol, 8000);

  const snap2 = {
    g1: '1320.2|2000|i',
    g2: '1320.1|1500|i',
    g3: '1320.0|1000|i',
    g4: '1320.3|2800|i',
    g5: '1320.4|3000|i',
    g6: '1320.5|2000|i',
  };
  const ob2 = orderFlowTracker.extractVPSOrderbook(snap2);
  const res2 = orderFlowTracker.analyzeVPSOrderbook(ob2, '09:35', '5/12/2026');
  assert.equal(res2.hasDelta, true);
  assert.equal(res2.deltaBid, 500);
  assert.equal(res2.deltaAsk, -200);
  assert.match(res2.deltaComment, /Kê Long tăng/);
});

test('orderFlowTracker computes SSI matched Long/Short % and sideway/sweep SL hypothesis when delta Long > delta Short', () => {
  orderFlowTracker.resetOrderFlowState('5/12/2026');

  const f1 = orderFlowTracker.analyzeSSIMatchedFlow(
    { longVol: 10000, shortVol: 11000, totalVol: 21000, source: 'SSI_IBOARD' },
    '09:20',
    '5/12/2026'
  );
  assert.equal(f1.hasDelta, false);
  assert.equal(f1.overallDominant, 'SHORT');

  // 9h25: Long +3k (13k), Short +2k (13k -> or 13.5k so Short still > Long overall)
  const f2 = orderFlowTracker.analyzeSSIMatchedFlow(
    { longVol: 13000, shortVol: 13500, totalVol: 26500, source: 'SSI_IBOARD' },
    '09:25',
    '5/12/2026'
  );
  assert.equal(f2.hasDelta, true);
  assert.equal(f2.deltaLong, 3000);
  assert.equal(f2.deltaShort, 2500);
  assert.equal(f2.overallDominant, 'SHORT');
  assert.match(f2.hypothesis, /sideway|CHƯA Short đuổi ngay/i);
});

test('formatRadarNotification includes SSI matched flow and VPS resting orderbook sections', () => {
  const msg = intradaySignalEngine.formatRadarNotification({
    f1mPrice: 1325.5,
    vn30Price: 1324.0,
    basis: { basis: 1.5 },
    fibo: { isAvailable: false },
    sdTargets: {},
    sidewayInfo: {},
    vsaAction: {},
    m15Analysis: { signal: 'NEUTRAL', description: 'Sideway' },
    m5Analysis: { signal: 'NEUTRAL', description: 'Sideway' },
    m1Analysis: { signal: 'NEUTRAL', description: 'Sideway' },
    structureInfo: { structureTag: 'SIDEWAY' },
    ssiFlowInfo: {
      longVol: 13000,
      shortVol: 13500,
      totalVol: 26500,
      longPct: 49.1,
      shortPct: 50.9,
      hasDelta: true,
      deltaLong: 3000,
      deltaShort: 2500,
      prevTimeLabel: '09:20',
      timeLabel: '09:25',
      hypothesis: 'Dấu hiệu sideway hấp thụ, chưa Short đuổi ngay.',
    },
    vpsOrderbookInfo: {
      bidVol: 4500,
      askVol: 7800,
      bidPct: 36.6,
      askPct: 63.4,
      hasDelta: true,
      prevBidVol: 4000,
      prevAskVol: 8000,
      deltaBid: 500,
      deltaAsk: -200,
      prevTimeLabel: '09:30',
      timeLabel: '09:35',
      deltaComment: 'Kê Long tăng (+500), kê Short rút bớt (-200).',
    },
    signalCount: 2,
  });

  assert.match(msg, /KHỚP LỆNH \(SSI\) & KÊ CHỜ \(VPS\)/);
  assert.match(msg, /SSI Khớp ngày/);
  assert.match(msg, /VPS Kê chờ khớp/);
  assert.match(msg, /Δ Long \+3\.00k/);
});

test('orderFlowTracker prefers VPS g7 total orderbook depth and formats compact flow without Top 3 resting prices', () => {
  const obFull = orderFlowTracker.extractVPSOrderbook({
    g1: '1770.6|10|i',
    g2: '1770.2|3|i',
    g3: '1770.0|27|i',
    g4: '1771.0|212|i',
    g5: '1771.1|56|i',
    g6: '1771.2|32|i',
    g7: '5798|2781|e',
  });
  assert.equal(obFull.hasTotalDepth, true);
  assert.equal(obFull.top3BidVol, 40);
  assert.equal(obFull.top3AskVol, 300);
  assert.equal(obFull.bidVol, 5798);
  assert.equal(obFull.askVol, 2781);

  const compact = orderFlowTracker.formatCompactFlowBlock(
    { longVol: 114033, shortVol: 109262, totalVol: 223295, longPct: 51.1, shortPct: 48.9, hasDelta: false },
    { bidVol: 5798, askVol: 2781, bidPct: 67.6, askPct: 32.4, hasDelta: false }
  );
  assert.match(compact, /SSI Khớp \(223\.29k HĐ\)/);
  assert.match(compact, /VPS Chờ kê \(Tổng sổ lệnh\)/);
  assert.match(compact, /5\.80k Long/);
  assert.doesNotMatch(compact, /Top 3 giá kê/);

  const radarMsg = intradaySignalEngine.formatRadarNotification({
    f1mPrice: 1771.0,
    vn30Price: 1767.3,
    basis: { basis: 3.7 },
    fibo: { isAvailable: false },
    sdTargets: {},
    sidewayInfo: {},
    vsaAction: {},
    m15Analysis: { signal: 'NEUTRAL', description: 'Sideway' },
    m5Analysis: { signal: 'NEUTRAL', description: 'Sideway' },
    m1Analysis: { signal: 'NEUTRAL', description: 'Sideway' },
    structureInfo: { structureTag: 'SIDEWAY' },
    vpsOrderbookInfo: { bidVol: 5798, askVol: 2781, bidPct: 67.6, askPct: 32.4, hasDelta: false },
    signalCount: 1,
  });
  assert.match(radarMsg, /VPS Kê chờ khớp \(Tổng sổ lệnh\)/);
  assert.doesNotMatch(radarMsg, /Top 3 giá kê nhiều nhất/);

  const flow = orderFlowTracker.estimateMatchedFlowFromCandles({
    t: [1764810000, 1764810060, 1764810120, 1764810180],
    o: [1764.0, 1765.0, 1770.0, 1768.0],
    h: [1765.5, 1766.0, 1770.5, 1769.0],
    l: [1763.8, 1764.8, 1768.0, 1767.5],
    c: [1765.0, 1765.8, 1768.5, 1768.8],
    v: [300, 200, 450, 150],
  }, 1100);
  assert.equal(flow.topLongPrices.length, 3);
  assert.equal(flow.topShortPrices.length, 3);
});

test('orderFlowTracker falls back to intraday candles + VPS lot when SSI fails and omits Senior AI fluff in formatters', async (t) => {
  const axios = require('axios');
  const dataFetcher = require('../../../src/derivatives/dataFetcher');
  const proNotifier = require('../../../src/derivatives/proNotifier');

  orderFlowTracker.resetOrderFlowState('8/12/2026');
  t.mock.method(axios, 'get', async () => { throw new Error('SSI timeout'); });
  t.mock.method(dataFetcher, 'fetchIntraday1m', async () => ({
    t: [1765160000, 1765160060],
    o: [1748.0, 1749.0],
    h: [1749.5, 1750.5],
    l: [1747.8, 1748.8],
    c: [1749.2, 1750.0],
    v: [1200, 1500],
  }));

  const block = await orderFlowTracker.getCompactFlowBlock({
    forceRefresh: true,
    symbol: '41I1GC000',
    futuresPrice: {
      symbol: '41I1GC000',
      lot: 238328,
      orderbook: orderFlowTracker.extractVPSOrderbook({
        g1: '1749.5|12|i',
        g4: '1750.0|18|i',
        g7: '3059|10808|e',
      }),
    },
  });

  assert.match(block, /SSI\/Ước Khớp \(238\.33k HĐ\)/);
  assert.match(block, /VPS Chờ kê \(Tổng sổ lệnh\):.*3\.06k Long.*10\.81k Short/);
  assert.match(block, /Khớp VPS: <b>238\.33k HĐ<\/b>/);

  const fomoMsg = proNotifier.formatFomoWarning({
    candle: { time: '10:15', close: 1750.0, open: 1748.0, high: 1750.5, low: 1747.9, isGreen: true, volume: 3200 },
  });
  assert.doesNotMatch(fomoMsg, /Senior Trader|TẠI SAO CẤM ĐU LỆNH/i);
  assert.match(fomoMsg, /3[,.]200 HĐ/);
});
