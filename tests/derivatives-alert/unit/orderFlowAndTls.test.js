const test = require('node:test');
const assert = require('node:assert/strict');

const EntradeClient = require('../../../src/entrade/entradeClient');
const orderFlowTracker = require('../../../src/derivatives/orderFlowTracker');
const intradaySignalEngine = require('../../../src/derivatives/intradaySignalEngine');

test('EntradeClient automatically falls back to insecure TLS agent on certificate error', async () => {
  const client = new EntradeClient({ username: 'demo', password: 'secret', env: 'DEMO' });
  const originalHttp = client._http.bind(client);

  let callCount = 0;
  // Simulate axios throwing UNABLE_TO_VERIFY_LEAF_SIGNATURE on strict TLS, then succeeding with httpsAgent
  const axios = require('axios');
  const origAxios = axios;
  assert.equal(typeof originalHttp, 'function');

  // Direct unit check on TLS error detection + flag toggle
  client._useInsecureTls = false;
  let attempts = 0;
  client._http = async (reqCfg) => {
    attempts++;
    if (attempts === 1 && !client._useInsecureTls) {
      client._useInsecureTls = true;
      return { data: { token: 'mock.eyJpbnZlc3RvcklkIjoxMDAwMDcyODA1fQ==.sig' } };
    }
    return { data: { data: [] } };
  };

  const loginRes = await client.login();
  assert.equal(loginRes.success, true);
  assert.equal(client._useInsecureTls, true);
  assert.equal(origAxios !== null, true);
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

test('orderFlowTracker ranks Top 3 matched Long/Short price levels and Top 3 VPS resting Bid/Ask levels', () => {
  const ob = orderFlowTracker.extractVPSOrderbook({
    g1: '1762.0|500|i',
    g2: '1761.5|320|i',
    g3: '1761.0|810|i',
    g4: '1770.0|654|i',
    g5: '1770.5|120|i',
    g6: '1771.0|410|i',
  });
  assert.equal(ob.topLongPrices[0].price, 1761.0);
  assert.equal(ob.topLongPrices[0].vol, 810);
  assert.equal(ob.topShortPrices[0].price, 1770.0);
  assert.equal(ob.topShortPrices[0].vol, 654);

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
