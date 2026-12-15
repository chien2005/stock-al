const test = require('node:test');
const assert = require('node:assert/strict');

const { V13MarketDataHub, EVENT_TYPES } = require('../../../src/derivatives/data/v13MarketDataHub');
const { MicrostructureEngine } = require('../../../src/derivatives/intelligence/microstructureEngine');
const {
  ExpiryRolloverEngine,
  EXPIRY_PHASES,
  SESSION_MICRO_PHASES,
  getThirdThursdayDateStr,
} = require('../../../src/derivatives/intelligence/expiryRolloverEngine');
const AutonomousDayManager = require('../../../src/entrade/autonomousDayManager');

test('TC16, TC17, TC20: Quote withdrawal & replenishment candidates flagged with strict epistemic honesty (no spoofing claim)', () => {
  const t0 = Date.parse('2026-12-15T02:30:00.000Z'); // 09:30 VN
  const hub = new V13MarketDataHub({ clock: { now: () => t0 } });
  const engine = new MicrostructureEngine();

  // 1. Large resting bid 500 @ 1774.9 and ask 450 @ 1775.0
  const ev1 = hub.normalizeVpsFuturesSnapshot({
    lastPrice: '1775.0',
    lot: '5000',
    g1: '1774.9|500',
    g4: '1775.0|450',
    g7: '3500|3200|e',
  }, { instrumentId: '41I1GC000', receivedTs: t0, asOfMs: t0 });
  engine.ingestEvent(ev1);

  // 2. TC16: Large resting bid drops 500 -> 80 with ONLY 10 contracts traded -> bidWithdrawalCandidate=true, intentInferred=false!
  const ev2 = hub.normalizeVpsFuturesSnapshot({
    lastPrice: '1775.0',
    lot: '5010',
    g1: '1774.9|80',
    g4: '1775.0|450',
    g7: '3080|3200|e',
  }, { instrumentId: '41I1GC000', receivedTs: t0 + 4000, asOfMs: t0 + 4000 });
  const snap2 = engine.ingestEvent(ev2);
  assert.equal(snap2.d08_quoteDynamics.bidWithdrawalCandidate, true);
  assert.equal(snap2.d08_quoteDynamics.intentInferred, false, 'Must NEVER claim proven spoofing from snapshot');
  assert.equal(snap2.d08_quoteDynamics.samplingLimitation, true);

  // 3. TC17: Large resting ask drops 450 -> 50 with only 5 contracts traded -> askWithdrawalCandidate=true
  const ev3 = hub.normalizeVpsFuturesSnapshot({
    lastPrice: '1775.0',
    lot: '5015',
    g1: '1774.9|200',
    g4: '1775.0|50',
    g7: '3200|2800|e',
  }, { instrumentId: '41I1GC000', receivedTs: t0 + 8000, asOfMs: t0 + 8000 });
  const snap3 = engine.ingestEvent(ev3);
  assert.equal(snap3.d08_quoteDynamics.askWithdrawalCandidate, true);

  // 4. TC20: 150 contracts trade at 1774.9 yet resting bid refills back to 210 -> bidReplenishmentCandidate=true
  const ev4 = hub.normalizeVpsFuturesSnapshot({
    lastPrice: '1774.9',
    lot: '5165',
    g1: '1774.9|210',
    g4: '1775.0|60',
    g7: '3210|2810|e',
  }, { instrumentId: '41I1GC000', receivedTs: t0 + 12000, asOfMs: t0 + 12000 });
  const snap4 = engine.ingestEvent(ev4);
  assert.equal(snap4.d08_quoteDynamics.bidReplenishmentCandidate, true);
});

test('TC18, TC19, TC21, TC22: Absorption candidates, Liquidity Vacuum, OFI & CVD divergence', () => {
  const t0 = Date.parse('2026-12-15T02:45:00.000Z'); // 09:45 VN
  const hub = new V13MarketDataHub({ clock: { now: () => t0 } });
  const engine = new MicrostructureEngine({ todVolumeBaseline: { '09:45': 1000 } });

  // TC18: Heavy aggressive buy trades (+600) while price stalls (+0.2pt) -> BUY_ABSORPTION_CANDIDATE
  engine.ingestEvent(hub.ingest({
    source: 'SYNTHETIC_FIXTURE', instrumentId: '41I1GC000', eventType: EVENT_TYPES.BOOK_SNAPSHOT,
    exchangeTs: t0, receivedTs: t0, payload: { lastPrice: 1777.0, bestBid: 1776.9, bestAsk: 1777.0, bestBidVol: 150, bestAskVol: 400 },
  }, { asOfMs: t0 }));
  engine.ingestEvent(hub.ingest({
    source: 'SYNTHETIC_FIXTURE', instrumentId: '41I1GC000', eventType: EVENT_TYPES.TRADE,
    eventId: 'T-BUY-1', exchangeTs: t0 + 2000, receivedTs: t0 + 2000, payload: { price: 1777.1, size: 650, aggressorSide: 'BUY' },
  }, { asOfMs: t0 + 2000 }));
  const absSnap = engine.ingestEvent(hub.ingest({
    source: 'SYNTHETIC_FIXTURE', instrumentId: '41I1GC000', eventType: EVENT_TYPES.BOOK_SNAPSHOT,
    exchangeTs: t0 + 4000, receivedTs: t0 + 4000, payload: { lastPrice: 1777.2, bestBid: 1777.1, bestAsk: 1777.2, bestBidVol: 160, bestAskVol: 420 },
  }, { asOfMs: t0 + 4000 }));

  assert.equal(absSnap.d07_absorption.candidate, 'BUY_ABSORPTION_CANDIDATE');
  assert.equal(absSnap.d07_absorption.isHypothesisOnly, true);
  assert.ok(Number.isFinite(absSnap.d04_ofi.ofi60s));

  // TC21: Liquidity Vacuum in fresh engine (fast +2.0pt move on only 120 contracts & thin depth)
  const vacEngine = new MicrostructureEngine({ todVolumeBaseline: { '09:45': 1000 } });
  const vacHub = new V13MarketDataHub({ clock: { now: () => t0 } });
  vacEngine.ingestEvent(vacHub.normalizeVpsFuturesSnapshot({
    lastPrice: '1770.0', lot: '1000', g1: '1769.9|40', g4: '1770.0|35',
  }, { instrumentId: '41I1GC000', receivedTs: t0, asOfMs: t0 }));
  const vacSnap = vacEngine.ingestEvent(vacHub.normalizeVpsFuturesSnapshot({
    lastPrice: '1772.0', lot: '1120', g1: '1771.9|45', g4: '1772.0|40',
  }, { instrumentId: '41I1GC000', receivedTs: t0 + 8000, asOfMs: t0 + 8000 }));
  assert.equal(vacSnap.d06_liquidityVacuum.detected, true);
  assert.ok(vacSnap.uncertaintyReasons.includes('LIQUIDITY_VACUUM_RISK'));

  // TC22: Price rises +1.5pt while CVD is negative (-250) -> BEARISH_CVD_DIVERGENCE raises uncertainty
  const divEngine = new MicrostructureEngine({ todVolumeBaseline: { '09:45': 1000 } });
  const divHub = new V13MarketDataHub({ clock: { now: () => t0 } });
  divEngine.ingestEvent(divHub.ingest({
    source: 'SYNTHETIC_FIXTURE', instrumentId: '41I1GC000', eventType: EVENT_TYPES.BOOK_SNAPSHOT,
    exchangeTs: t0, receivedTs: t0, payload: { lastPrice: 1770.0, bestBid: 1769.9, bestAsk: 1770.0, bestBidVol: 200, bestAskVol: 200 },
  }, { asOfMs: t0 }));
  divEngine.ingestEvent(divHub.ingest({
    source: 'SYNTHETIC_FIXTURE', instrumentId: '41I1GC000', eventType: EVENT_TYPES.TRADE,
    eventId: 'T-SELL-DIV', exchangeTs: t0 + 3000, receivedTs: t0 + 3000, payload: { price: 1770.5, size: 250, aggressorSide: 'SELL' },
  }, { asOfMs: t0 + 3000 }));
  const divSnap = divEngine.ingestEvent(divHub.ingest({
    source: 'SYNTHETIC_FIXTURE', instrumentId: '41I1GC000', eventType: EVENT_TYPES.BOOK_SNAPSHOT,
    exchangeTs: t0 + 6000, receivedTs: t0 + 6000, payload: { lastPrice: 1771.5, bestBid: 1771.4, bestAsk: 1771.5, bestBidVol: 200, bestAskVol: 200 },
  }, { asOfMs: t0 + 6000 }));
  assert.equal(divSnap.d05_cvd.cvdDivergence, 'BEARISH_CVD_DIVERGENCE');
  assert.ok(divSnap.uncertaintyScore > 0);
});

test('TC29, TC30, TC31, TC35, TC36, TC37: Basis lead-lag, pillar concentration, ToD volume baseline & session micro-phases', () => {
  // TC36: 08:50 VN (futures open before HOSE spot opens -> canUseSpotBasis=false)
  const preOpenTs = Date.parse('2026-12-15T01:50:00.000Z');
  const preEngine = new MicrostructureEngine();
  const preHub = new V13MarketDataHub({ clock: { now: () => preOpenTs } });
  const preSnap = preEngine.ingestEvent(preHub.normalizeVpsFuturesSnapshot({
    lastPrice: '1772.0', lot: '100', g1: '1771.9|50', g4: '1772.0|50',
  }, { instrumentId: '41I1GC000', receivedTs: preOpenTs, asOfMs: preOpenTs }));
  assert.equal(preSnap.d12_sessionVolatility.sessionPhase, SESSION_MICRO_PHASES.PRE_OPEN_FUTURES);
  assert.equal(preSnap.d10_basisSpread.isBasisValid, false);

  // TC37: 13:02 VN (lunch reopen warmup active)
  const lunchTs = Date.parse('2026-12-15T06:02:00.000Z');
  const lunchSnap = preEngine.computeFeatures(lunchTs);
  assert.equal(lunchSnap.d12_sessionVolatility.sessionPhase, SESSION_MICRO_PHASES.LUNCH_REOPEN_WARMUP);
  assert.equal(lunchSnap.d12_sessionVolatility.isWarmup, true);

  // TC29, TC30, TC31, TC35: Continuous session 10:15 VN
  const t1 = Date.parse('2026-12-15T03:15:00.000Z');
  const engine = new MicrostructureEngine({ todVolumeBaseline: { '10:15': 800 } });
  const hub = new V13MarketDataHub({ clock: { now: () => t1 } });

  engine.ingestEvent(hub.normalizeVn30IndexSnapshot({ price: 1768.0 }, { receivedTs: t1, asOfMs: t1 }));
  engine.ingestEvent(hub.normalizeVpsFuturesSnapshot({ lastPrice: '1770.0', lot: '2000', g1: '1769.9|100', g4: '1770.0|100' }, {
    instrumentId: '41I1GC000', receivedTs: t1, asOfMs: t1,
  }));

  // 20s later: F1 surges +2.5pt while VN30 stays flat +0.1pt, only 8/30 pillars advancing with 75% top-3 concentration
  engine.ingestEvent(hub.normalizeVn30IndexSnapshot({ price: 1768.1 }, { receivedTs: t1 + 20000, asOfMs: t1 + 20000 }));
  const snap = engine.ingestEvent(hub.normalizeVpsFuturesSnapshot({ lastPrice: '1772.5', lot: '2400', g1: '1772.4|100', g4: '1772.5|100' }, {
    instrumentId: '41I1GC000', receivedTs: t1 + 20000, asOfMs: t1 + 20000,
  }), {
    pillars: { advancing: 8, declining: 22, total: 30, top3ContributionShare: 0.75 },
  });

  assert.equal(snap.d10_basisSpread.isBasisValid, true);
  assert.equal(snap.d10_basisSpread.divergence, 'F1_LEAD_BULLISH');
  assert.equal(snap.d09_breadthPillars.concentrationFlag, true);
  assert.equal(snap.d12_sessionVolatility.todBucket, '10:15');
  assert.equal(snap.d12_sessionVolatility.baselineVolPerMin, 800);
  assert.equal(snap.d12_sessionVolatility.relativeVolRatio, 0.5);

  // TC31: Broad spot agreement (24/30 advancing)
  const broadSnap = engine.computeFeatures(t1 + 21000, {
    pillars: { advancing: 24, declining: 6, total: 30, top3ContributionShare: 0.30 },
  });
  // Update pillarLatest via ingest
  engine.pillarLatest = { ts: t1 + 21000, advancing: 24, declining: 6, total: 30, top3ContributionShare: 0.30 };
  const broadSnap2 = engine.computeFeatures(t1 + 21000);
  assert.equal(broadSnap2.d09_breadthPillars.broadAgreement, true);
  assert.equal(broadSnap2.d09_breadthPillars.concentrationFlag, false);
});

test('TC40 & TC41: Smooth Pre-Expiry -> Expiry Day -> Post-Expiry Rollover transition & Expiry Day blocks overnight Big Trend hold', async (t) => {
  // Dec 2026 3rd Thursday is 2026-12-17!
  assert.equal(getThirdThursdayDateStr(2026, 12), '2026-12-17');

  const expiryEngine = new ExpiryRolloverEngine();

  // 1. Pre-Expiry (Tue 2026-12-15 10:00 VN): T-2
  const tueMs = Date.parse('2026-12-15T03:00:00.000Z');
  const preRes = expiryEngine.evaluate({
    asOfMs: tueMs,
    f1Symbol: '41I1GC000',
    f2Symbol: '41I1H1000',
    f1MatureDate: '17/12/2026',
    f1Volume: 90000,
    f2Volume: 5000,
    f1Price: 1770.0,
    f2Price: 1773.5,
  });
  assert.equal(preRes.expiryPhase, EXPIRY_PHASES.PRE_EXPIRY);
  assert.equal(preRes.daysToExpiry, 2);
  assert.equal(preRes.noOvernightHold, false);
  assert.equal(preRes.rolloverRecommended, false);
  assert.equal(preRes.calendarSpread, 3.5);

  // 2. Expiry Day Afternoon (Thu 2026-12-17 13:35 VN): T-0 -> noOvernightHold=true, new entries roll to F2, open F1 stays pinned to F1!
  const thuPmMs = Date.parse('2026-12-17T06:35:00.000Z');
  const expRes = expiryEngine.evaluate({
    asOfMs: thuPmMs,
    f1Symbol: '41I1GC000',
    f2Symbol: '41I1H1000',
    f1MatureDate: '17/12/2026',
    f1Volume: 55000,
    f2Volume: 60000,
    openPositionContractId: '41I1GC000',
  });
  assert.equal(expRes.expiryPhase, EXPIRY_PHASES.EXPIRY_DAY);
  assert.equal(expRes.daysToExpiry, 0);
  assert.equal(expRes.noOvernightHold, true);
  assert.equal(expRes.rolloverRecommended, true);
  assert.equal(expRes.targetNewEntryContract, '41I1H1000', 'New entries smoothly route to F2');
  assert.equal(expRes.openPositionPinnedContract, '41I1GC000', 'Open F1 position MUST stay pinned to F1 (F09/TC41)');

  // 3. Post-Expiry Rollover Morning (Fri 2026-12-18 09:05 VN): new front-month F1 is now 41I1H1000!
  const friAmMs = Date.parse('2026-12-18T02:05:00.000Z');
  const postRes = expiryEngine.evaluate({
    asOfMs: friAmMs,
    f1Symbol: '41I1H1000',
    f2Symbol: '41I1H2000',
    f1MatureDate: '21/01/2027',
  });
  assert.equal(postRes.expiryPhase, EXPIRY_PHASES.POST_EXPIRY_ROLLOVER);
  assert.equal(postRes.contractRolledOver, true);
  assert.equal(postRes.resetMicrostructureStateRequired, true);
  assert.equal(postRes.previousF1Symbol, '41I1GC000');
  assert.equal(postRes.activeF1Symbol, '41I1H1000');

  // 4. MicrostructureEngine automatically resets old F1 buffers when contract rolls over!
  const micro = new MicrostructureEngine();
  const hub = new V13MarketDataHub({ clock: { now: () => thuPmMs } });
  micro.ingestEvent(hub.normalizeVpsFuturesSnapshot({ lastPrice: '1770.0', lot: '50000', g1: '1769.9|100', g4: '1770.0|100' }, {
    instrumentId: '41I1GC000', receivedTs: thuPmMs, asOfMs: thuPmMs,
  }));
  assert.equal(micro.bookSamples.length, 1);
  micro.ingestEvent(hub.normalizeVpsFuturesSnapshot({ lastPrice: '1785.0', lot: '200', g1: '1784.9|50', g4: '1785.0|50' }, {
    instrumentId: '41I1H1000', receivedTs: friAmMs, asOfMs: friAmMs,
  }));
  assert.equal(micro.activeContractId, '41I1H1000');
  assert.equal(micro.bookSamples.length, 1, 'Old F1 contract samples MUST be flushed on rollover');
  assert.equal(micro.bookSamples[0].price, 1785.0);

  // 5. Champion AutonomousDayManager MUST refuse Big Trend overnight hold on Expiry Day (2026-12-17 14:28 VN) and flatten before ATC!
  let openNow = Date.parse('2026-12-17T07:28:00.000Z'); // 14:28 VN on Expiry Day Thu Dec 17, 2026
  const ordersPlaced = [];
  const mockClient = {
    env: 'DEMO',
    investorId: 1000072805,
    token: 'mock-token',
    getAccountBalance: async () => ({ success: true, totalCash: 500000000, availableCash: 500000000 }),
    getOrdersResult: async () => ({ success: true, data: [] }),
    getDealsResult: async () => ({ success: true, data: ordersPlaced.length >= 2 ? [] : [{ id: 'D-EXP', symbol: '41I1GC000', side: 'NS', openQuantity: 1, costPrice: 1775.0, status: 'OPEN' }] }),
    placeOrder: async (order) => {
      ordersPlaced.push(order);
      return { success: true, outcome: 'ACK', order: { orderId: `ORD-EXP-${ordersPlaced.length}`, symbol: order.symbol, side: order.side === 'LONG' ? 'NB' : 'NS', quantity: order.quantity, matchedQuantity: order.quantity, matchedPrice: ordersPlaced.length === 1 ? 1775.0 : 1763.0, status: 'FILLED' } };
    },
  };
  const mgr = new AutonomousDayManager({
    env: 'DEMO',
    executionMode: 'DEMO',
    client: mockClient,
    defaultContracts: 1,
    initialEquity: 500000000,
    clock: { now: () => openNow },
  });
  mgr._resolveOrderSymbol = async () => '41I1GC000';
  t.mock.method(mgr, 'sendNoti', async () => true);

  await mgr.openPosition({ side: 'SHORT', quantity: 1, entryPrice: 1775.0, hardStop: 1780.0 });
  openNow += 1000;
  await mgr.onPriceTick(1763.0, { observedAt: openNow });
  mgr.oms.positionStore.markTpMilestone({ milestone: 'TP2', closedQty: 0, observedAt: openNow });

  const eodRes = await mgr.endOfDayReport(1763.0);
  assert.equal(eodRes.verifiedFlat, true, 'Expiry Day MUST flatten expiring contract before ATC even in Big Trend!');
  assert.equal(ordersPlaced.length, 2);
});

test('Phase 2 MicrostructureEngine internal latency p95 stays well below 50ms budget across 200 events', () => {
  const t0 = Date.parse('2026-12-15T02:30:00.000Z');
  const hub = new V13MarketDataHub({ clock: { now: () => t0 } });
  const engine = new MicrostructureEngine();
  const durations = [];

  for (let i = 0; i < 200; i++) {
    const ts = t0 + i * 1000;
    const ev = hub.normalizeVpsFuturesSnapshot({
      lastPrice: String((1770 + Math.sin(i / 10) * 2).toFixed(1)),
      lot: String(1000 + i * 25),
      g1: `${(1769.9 + Math.sin(i / 10) * 2).toFixed(1)}|${100 + (i % 50)}`,
      g4: `${(1770.0 + Math.sin(i / 10) * 2).toFixed(1)}|${100 + ((i + 10) % 50)}`,
      g7: `${3000 + i * 5}|${2900 + i * 4}|e`,
    }, { instrumentId: '41I1GC000', receivedTs: ts, asOfMs: ts });

    const s = performance.now();
    engine.ingestEvent(ev);
    durations.push(performance.now() - s);
  }
  durations.sort((a, b) => a - b);
  const p95 = durations[Math.floor(durations.length * 0.95)];
  assert.ok(p95 < 50, `Expected p95 < 50ms, got ${p95.toFixed(2)}ms`);
});
