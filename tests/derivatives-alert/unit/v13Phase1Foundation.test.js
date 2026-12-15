const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const entradeConfig = require('../../../src/entrade/entradeConfig');
const { V13MarketDataHub, EVENT_TYPES } = require('../../../src/derivatives/data/v13MarketDataHub');
const { MicrostructureRecorder } = require('../../../src/derivatives/data/microstructureRecorder');
const { V13ReplayEngine, evaluateFirstPassageBarriers } = require('../../../src/derivatives/backtest/v13ReplayEngine');

test('V13 Feature Flags default OFF across all decision/execution/recording flags', () => {
  const flags = entradeConfig.resolveFeatureFlags({}, 'DEMO');
  assert.equal(flags.V13_RECORD_ONLY, false);
  assert.equal(flags.V13_RADAR_SHADOW, false);
  assert.equal(flags.V13_REGIME_SHADOW, false);
  assert.equal(flags.V13_PRICE_PATH_SHADOW, false);
  assert.equal(flags.V13_LEARNING_OFFLINE, false);
  assert.equal(flags.V13_EXECUTION_ENABLED, false);
});

test('TC25, TC26, TC27, TC28, TC70, TC73: Data Hub enforces aggressor honesty, dedup, ordering, staleness, sampled flag & contract verification', () => {
  const baseTs = 1797300000000;
  let now = baseTs;
  const hub = new V13MarketDataHub({ clock: { now: () => now }, staleThresholdMs: 10000 });

  // TC73: Reject unresolved / chart alias VN30F1M as derivative instrumentId
  const badContract = hub.ingest({
    source: 'VPS_SNAPSHOT',
    instrumentId: 'VN30F1M',
    eventType: EVENT_TYPES.BOOK_SNAPSHOT,
    receivedTs: baseTs,
    payload: { lastPrice: 1775.0 },
  });
  assert.equal(badContract.isValid, false);
  assert.equal(badContract.isTradable, false);
  assert.ok(badContract.qualityFlags.includes('UNRESOLVED_CONTRACT_MAPPING'));

  // TC70: Polling snapshot must carry SAMPLED_SNAPSHOT_LIMITATION & ESTIMATED_EXCHANGE_TS
  const vpsEv = hub.normalizeVpsFuturesSnapshot({
    lastPrice: '1775.0',
    lot: '12500',
    g1: '1774.9|120',
    g4: '1775.0|95',
    g7: '4200|3900|e',
  }, { instrumentId: '41I1GC000', receivedTs: baseTs });
  assert.equal(vpsEv.isValid, true);
  assert.equal(vpsEv.isTradable, true);
  assert.equal(vpsEv.payload.totalBidVol, 4200);
  assert.equal(vpsEv.payload.totalAskVol, 3900);
  assert.ok(vpsEv.qualityFlags.includes('SAMPLED_SNAPSHOT_LIMITATION'));
  assert.ok(vpsEv.qualityFlags.includes('ESTIMATED_EXCHANGE_TS'));

  // Crossed book outside auction -> invalid
  const crossed = hub.ingest({
    source: 'SYNTHETIC_FIXTURE',
    instrumentId: '41I1GC000',
    eventType: EVENT_TYPES.BOOK_SNAPSHOT,
    exchangeTs: baseTs + 100,
    receivedTs: baseTs + 100,
    payload: { bestBid: 1776.0, bestAsk: 1775.5 },
  });
  assert.equal(crossed.isValid, false);
  assert.ok(crossed.qualityFlags.includes('CROSSED_BOOK_INVALID'));

  // TC25: Trade without aggressor side stays UNKNOWN, never fake BUY/SELL
  const unknownTrade = hub.ingest({
    source: 'SYNTHETIC_FIXTURE',
    instrumentId: '41I1GC000',
    eventType: EVENT_TYPES.TRADE,
    eventId: 'TR-1',
    exchangeTs: baseTs + 200,
    receivedTs: baseTs + 200,
    payload: { price: 1775.1, size: 15 },
  });
  assert.equal(unknownTrade.payload.aggressorSide, 'UNKNOWN');
  assert.ok(unknownTrade.qualityFlags.includes('AGGRESSOR_SIDE_UNKNOWN'));

  // TC26: Exact duplicate eventId rejected & never double-counted
  const dupTrade = hub.ingest({
    source: 'SYNTHETIC_FIXTURE',
    instrumentId: '41I1GC000',
    eventType: EVENT_TYPES.TRADE,
    eventId: 'TR-1',
    exchangeTs: baseTs + 200,
    receivedTs: baseTs + 200,
    payload: { price: 1775.1, size: 15 },
  });
  assert.equal(dupTrade.isDuplicate, true);
  assert.equal(dupTrade.isTradable, false);
  assert.ok(dupTrade.qualityFlags.includes('DUPLICATE_EVENT'));

  // TC27: Out-of-order exchangeTs rejected deterministically
  const oooTrade = hub.ingest({
    source: 'SYNTHETIC_FIXTURE',
    instrumentId: '41I1GC000',
    eventType: EVENT_TYPES.TRADE,
    eventId: 'TR-OOO',
    exchangeTs: baseTs + 50, // earlier than TR-1 (baseTs + 200)
    receivedTs: baseTs + 300,
    payload: { price: 1774.8, size: 10, aggressorSide: 'SELL' },
  });
  assert.equal(oooTrade.isValid, false);
  assert.equal(oooTrade.isTradable, false);
  assert.ok(oooTrade.qualityFlags.includes('OUT_OF_ORDER_EVENT'));

  // TC28: Stale quote blocks trading
  now = baseTs + 20000;
  const stale = hub.ingest({
    source: 'SYNTHETIC_FIXTURE',
    instrumentId: '41I1GC000',
    eventType: EVENT_TYPES.BOOK_SNAPSHOT,
    exchangeTs: baseTs + 500,
    receivedTs: baseTs + 500,
    payload: { bestBid: 1774.9, bestAsk: 1775.0 },
  });
  assert.equal(stale.isTradable, false);
  assert.ok(stale.qualityFlags.includes('STALE_QUOTE'));
});

test('TC72: Sequence gap invalidates book until a fresh BOOK_SNAPSHOT resyncs stream', () => {
  const baseTs = 1797300000000;
  const hub = new V13MarketDataHub({ clock: { now: () => baseTs } });

  const snap1 = hub.ingest({
    source: 'SYNTHETIC_FIXTURE',
    instrumentId: '41I1GC000',
    eventType: EVENT_TYPES.BOOK_SNAPSHOT,
    sequence: '100',
    exchangeTs: baseTs,
    receivedTs: baseTs,
    payload: { bestBid: 1774.9, bestAsk: 1775.0 },
  });
  assert.equal(snap1.isValid, true);

  // Delta 101 -> ok
  const d101 = hub.ingest({
    source: 'SYNTHETIC_FIXTURE',
    instrumentId: '41I1GC000',
    eventType: EVENT_TYPES.BOOK_DELTA,
    sequence: '101',
    exchangeTs: baseTs + 100,
    receivedTs: baseTs + 100,
    payload: { bestBid: 1775.0, bestAsk: 1775.1 },
  });
  assert.equal(d101.isValid, true);

  // Sequence jump 101 -> 105 (gap!) -> invalidates book
  const d105 = hub.ingest({
    source: 'SYNTHETIC_FIXTURE',
    instrumentId: '41I1GC000',
    eventType: EVENT_TYPES.BOOK_DELTA,
    sequence: '105',
    exchangeTs: baseTs + 200,
    receivedTs: baseTs + 200,
    payload: { bestBid: 1775.2, bestAsk: 1775.3 },
  });
  assert.equal(d105.isValid, false);
  assert.ok(d105.qualityFlags.includes('SEQUENCE_GAP_DETECTED'));
  assert.ok(d105.qualityFlags.includes('BOOK_RESYNC_REQUIRED'));

  // Subsequent delta 106 MUST stay invalid while pending resync
  const d106 = hub.ingest({
    source: 'SYNTHETIC_FIXTURE',
    instrumentId: '41I1GC000',
    eventType: EVENT_TYPES.BOOK_DELTA,
    sequence: '106',
    exchangeTs: baseTs + 300,
    receivedTs: baseTs + 300,
    payload: { bestBid: 1775.3, bestAsk: 1775.4 },
  });
  assert.equal(d106.isValid, false);
  assert.ok(d106.qualityFlags.includes('BOOK_INVALID_PENDING_RESYNC'));

  // Fresh BOOK_SNAPSHOT restores valid state
  const snapResync = hub.ingest({
    source: 'SYNTHETIC_FIXTURE',
    instrumentId: '41I1GC000',
    eventType: EVENT_TYPES.BOOK_SNAPSHOT,
    sequence: '107',
    exchangeTs: baseTs + 400,
    receivedTs: baseTs + 400,
    payload: { bestBid: 1775.4, bestAsk: 1775.5 },
  });
  assert.equal(snapResync.isValid, true);
  assert.ok(snapResync.qualityFlags.includes('BOOK_RESYNCED'));
});

test('TC24 & TC71: Cross-provider comparison keeps VPS & SSI separate without double counting and flags misalignment', () => {
  const baseTs = 1797300000000;
  const hub = new V13MarketDataHub({ clock: { now: () => baseTs } });

  hub.normalizeVpsFuturesSnapshot({ lastPrice: '1775.0', lot: '10000', g1: '1774.9|50', g4: '1775.0|60' }, {
    instrumentId: '41I1GC000',
    receivedTs: baseTs,
  });
  hub.normalizeSsiMatchedFlow({ source: 'SSI_MATCHED', longVol: 5200, shortVol: 4800, totalVol: 10000 }, {
    instrumentId: '41I1GC000',
    receivedTs: baseTs + 2000,
  });

  const aligned = hub.compareProviders('41I1GC000', 'VPS_SNAPSHOT', 'SSI_MATCHED_FLOW', { maxTimeDiffMs: 5000 });
  assert.equal(aligned.aligned, true);
  assert.equal(aligned.doubleCountProtected, true);
  assert.equal(aligned.volumeA, 10000);
  assert.equal(aligned.volumeB, 10000);

  // Misaligned timestamps -> flagged
  hub.normalizeSsiMatchedFlow({ source: 'SSI_MATCHED', longVol: 5400, shortVol: 4900, totalVol: 10300 }, {
    instrumentId: '41I1GC000',
    receivedTs: baseTs + 30000,
    asOfMs: baseTs + 30000,
  });
  const misaligned = hub.compareProviders('41I1GC000', 'VPS_SNAPSHOT', 'SSI_MATCHED_FLOW', { maxTimeDiffMs: 10000 });
  assert.equal(misaligned.aligned, false);
  assert.equal(misaligned.status, 'TIMESTAMP_MISALIGNED');
});

test('TC62, TC66, TC67, TC68, TC80: Causal replay guarantees prefix determinism, OHLC tie ambiguity, EOD OI lag & shadow zero live calls', () => {
  const t0 = 1797300000000;
  const prefix = [
    { source: 'SYNTHETIC_FIXTURE', instrumentId: '41I1GC000', eventType: 'BOOK_SNAPSHOT', eventId: 'P1', exchangeTs: t0, receivedTs: t0, availableTs: t0, payload: { lastPrice: 1770.0, bestBid: 1769.9, bestAsk: 1770.1 } },
    { source: 'SYNTHETIC_FIXTURE', instrumentId: '41I1GC000', eventType: 'BOOK_SNAPSHOT', eventId: 'P2', exchangeTs: t0 + 1000, receivedTs: t0 + 1000, availableTs: t0 + 1000, payload: { lastPrice: 1773.0, bestBid: 1772.9, bestAsk: 1773.1 } },
  ];
  const pathA = [...prefix, { source: 'SYNTHETIC_FIXTURE', instrumentId: '41I1GC000', eventType: 'BOOK_SNAPSHOT', eventId: 'A3', exchangeTs: t0 + 2000, receivedTs: t0 + 2000, availableTs: t0 + 2000, payload: { lastPrice: 1780.0, bestBid: 1779.9, bestAsk: 1780.1 } }];
  const pathB = [...prefix, { source: 'SYNTHETIC_FIXTURE', instrumentId: '41I1GC000', eventType: 'BOOK_SNAPSHOT', eventId: 'B3', exchangeTs: t0 + 2000, receivedTs: t0 + 2000, availableTs: t0 + 2000, payload: { lastPrice: 1760.0, bestBid: 1759.9, bestAsk: 1760.1 } }];

  const replay = new V13ReplayEngine();
  const consumer = ({ event, visibleHistory, adapter }) => {
    // Even if strategy tries to place order in shadow mode, liveCallCount MUST be 0 (TC80)
    const ord = adapter.submitOrder({ side: 'LONG', qty: 1 });
    assert.equal(ord.liveCallCount, 0);
    return {
      price: event.payload.lastPrice,
      seenCount: visibleHistory.length,
    };
  };

  // TC66: Prefix outputs MUST be byte-for-byte identical regardless of future path A vs B
  const resA = replay.runCausalReplay(pathA, { onStep: consumer, executionMode: 'SHADOW' });
  const resB = replay.runCausalReplay(pathB, { onStep: consumer, executionMode: 'SHADOW' });
  assert.deepEqual(resA.outputs.slice(0, 2), resB.outputs.slice(0, 2));

  // TC80: Attaching a live broker adapter in SHADOW mode MUST throw immediately
  assert.throws(() => {
    replay.runCausalReplay(pathA, { executionMode: 'SHADOW', brokerAdapter: { isLiveBroker: true } });
  }, /SHADOW_MODE_LIVE_BROKER_FORBIDDEN/);

  // TC68: EOD OI published at t0 + 6h MUST NOT be visible during intraday step at t0 + 1000
  const oiLate = {
    source: 'OI_FEED',
    instrumentId: '41I1GC000',
    eventType: 'OI',
    eventId: 'OI-EOD',
    receivedTs: t0 + 500, // even if ingested early in fixture array
    publishedAt: t0 + 21600000,
    availableTs: t0 + 21600000,
    payload: { openInterest: 55000, publishedAt: t0 + 21600000 },
  };
  let oiLeakedAtIntraday = false;
  replay.runCausalReplay([...prefix, oiLate], {
    executionMode: 'SHADOW',
    onStep: ({ asOfMs, visibleHistory }) => {
      if (asOfMs <= t0 + 1000 && visibleHistory.some(e => e.eventType === 'OI')) {
        oiLeakedAtIntraday = true;
      }
    },
  });
  assert.equal(oiLeakedAtIntraday, false, 'TC68: Late EOD OI must never leak into earlier intraday timestamps');

  // TC67: Single OHLC bar touching BOTH upper (1777) and lower (1764) -> AMBIGUOUS_TIE_UNKNOWN
  const ambiguousBar = [{
    eventType: 'BAR_OHLC',
    availableTs: t0 + 60000,
    payload: { open: 1770, high: 1778.0, low: 1763.5, close: 1771.0 },
  }];
  const barrierRes = evaluateFirstPassageBarriers(ambiguousBar, {
    startTs: t0,
    horizonMs: 300000,
    upperBarrier: 1777.0,
    lowerBarrier: 1764.0,
  });
  assert.equal(barrierRes.outcome, 'AMBIGUOUS_TIE_UNKNOWN');
  assert.equal(barrierRes.ambiguous, true);
});

test('MicrostructureRecorder writes append-only JSONL, redacts secrets, creates checkpoints & replays cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v13_rec_'));
  const t0 = Date.parse('2026-12-15T02:30:00.000Z'); // 09:30 VN
  try {
    const recorder = new MicrostructureRecorder({
      baseDir: tmpDir,
      enabled: true,
      checkpointInterval: 2,
      maxRetentionDays: 30,
      clock: { now: () => t0 },
    });

    // Seed an expired file from 90 days ago to test automatic retention pruning
    fs.writeFileSync(path.join(tmpDir, '2026-08-01.jsonl'), '{"old":true}\n', 'utf8');

    const hub = new V13MarketDataHub({ clock: { now: () => t0 } });
    const ev1 = hub.normalizeVpsFuturesSnapshot({
      lastPrice: '1775.0',
      lot: '5000',
      g1: '1774.9|100',
      g4: '1775.0|80',
      g7: '3000|2800|e',
      token: 'SHOULD_BE_REDACTED',
    }, { instrumentId: '41I1GC000', receivedTs: t0 });

    const ev2 = hub.normalizeVpsFuturesSnapshot({
      lastPrice: '1775.4',
      lot: '5120',
      g1: '1775.3|90',
      g4: '1775.4|110',
      g7: '3100|2950|e',
    }, { instrumentId: '41I1GC000', receivedTs: t0 + 4000, asOfMs: t0 + 4000 });

    assert.equal(recorder.record(ev1).recorded, true);
    assert.equal(recorder.record(ev2).recorded, true);

    // Expired file pruned
    assert.equal(fs.existsSync(path.join(tmpDir, '2026-08-01.jsonl')), false);
    // Checkpoint created on event #2
    assert.equal(fs.existsSync(recorder.getCheckpointFilePath('2026-12-15')), true);

    // Secrets redacted on disk
    const rawDisk = fs.readFileSync(recorder.getEventFilePath('2026-12-15'), 'utf8');
    assert.equal(rawDisk.includes('SHOULD_BE_REDACTED'), false);
    assert.ok(rawDisk.includes('[REDACTED]'));

    // Round-trip load into V13ReplayEngine
    const loaded = recorder.readSessionEvents('2026-12-15');
    assert.equal(loaded.length, 2);
    const replay = new V13ReplayEngine().runCausalReplay(loaded, { executionMode: 'SHADOW' });
    assert.equal(replay.processedEvents, 2);
    assert.equal(replay.droppedDuplicates, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
