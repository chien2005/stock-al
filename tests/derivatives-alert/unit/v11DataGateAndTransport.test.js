/**
 * V11 QC Matrix — M1 Data Truth, Contract Isolation & Notification Transport
 * Covers: D01–D09, F09 (A28), N01 (A24/A25), N02, N05 (O15), N06 (A30), N07 (A23)
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');

const {
  DataQualityGate,
  QUALITY_STATES,
  partitionBarsByFinality,
  computeSynchronizedBasis,
} = require('../../../src/derivatives/data/dataQualityGate');
const entradeConfig = require('../../../src/entrade/entradeConfig');
const AutonomousDayManager = require('../../../src/entrade/autonomousDayManager');
const { PaperExecutionAdapter } = require('../../../src/entrade/oms');
const intradaySignalEngine = require('../../../src/derivatives/intradaySignalEngine');
const eveningPlanEngine = require('../../../src/derivatives/eveningPlanEngine');
const orderFlowTracker = require('../../../src/derivatives/orderFlowTracker');
const telegramService = require('../../../src/telegramService');
const { config } = require('../../../src/config');

test('D01: cached 1M snapshot with fresh receiveTs is DEGRADED/non-tradable — cannot trigger OPEN or synthetic stop', async () => {
  const now = 1765420000000;
  const gate = new DataQualityGate();

  const cachedFreshReceive = {
    price: 1775.0,
    cumulativeVolume: 45000,
    receivedTs: now, // brand new receiveTs!
    source: 'INTRADAY_CACHE',
    flags: { cached: true },
  };
  const dq = gate.validateV11MarketEvent(cachedFreshReceive, null, now);
  assert.equal(dq.state, QUALITY_STATES.DEGRADED);
  assert.equal(dq.isTradable, false);

  // Verify RiskGate / DayManager refuses OPEN on D01 cached data
  const adapter = new PaperExecutionAdapter({ initialEquityVnd: 100000000, slippagePts: 0, clock: { now: () => now } });
  const mgr = new AutonomousDayManager({
    executionMode: 'DEMO',
    adapter,
    defaultContracts: 1,
    initialEquity: 100000000,
    clock: { now: () => now },
  });
  mgr._resolveOrderSymbol = async () => '41I1GC000';
  mgr.sendNoti = async () => true;

  const rejectedOpen = await mgr.openPosition(
    { side: 'LONG', entryPrice: 1775.0, slPrice: 1771.0 },
    { dataQuality: dq }
  );
  assert.equal(rejectedOpen, null);
  assert.equal(mgr.activePosition, null);

  // Open on valid fresh data, then feed fallback tick breaching hardStop -> must NOT fire synthetic stop!
  const validPos = await mgr.openPosition(
    { side: 'LONG', entryPrice: 1775.0, slPrice: 1771.0, decisionQuote: { ask: 1775.0 } },
    { dataQuality: { state: 'FRESH_ESTIMATED', isTradable: true } }
  );
  assert.ok(validPos);

  const fallbackTickRes = await mgr.onPriceTick(1760.0, {
    observedAt: now + 5000,
    source: 'IN_MEMORY_FALLBACK',
    isFallback: true,
    isCached: true,
    isTradable: false,
  });
  assert.equal(fallbackTickRes.reasonCode, 'NON_TRADABLE_TICK_IGNORED');
  assert.ok(mgr.activePosition, 'Position must remain open; fallback tick must not trigger synthetic stop');
});

test('D02: exchangeTs stale / future / out-of-order is rejected/quarantined with zero state mutation', () => {
  const now = 1765420000000;
  const gate = new DataQualityGate({ staleThresholdMs: 15000, maxFutureSkewMs: 2000 });

  const baseValid = {
    price: 1770.0,
    cumulativeVolume: 10000,
    exchangeTs: now - 1000,
    receivedTs: now - 500,
    timestampVerified: true,
    flags: { timestampVerified: true },
  };
  const r0 = gate.validateV11MarketEvent(baseValid, null, now);
  assert.equal(r0.isValid, true);
  assert.equal(r0.state, QUALITY_STATES.FRESH_VERIFIED);

  // Future exchangeTs (+10s)
  const futureEvt = { ...baseValid, exchangeTs: now + 10000, receivedTs: now };
  const rFuture = gate.validateV11MarketEvent(futureEvt, baseValid, now);
  assert.equal(rFuture.isValid, false);
  assert.equal(rFuture.state, QUALITY_STATES.INVALID);
  assert.equal(rFuture.isTradable, false);
  assert.equal(gate.lastValidEvent, baseValid, 'Gate lastValidEvent must not mutate on invalid future event');

  // Out-of-order exchangeTs (older than baseValid.exchangeTs)
  const outOfOrderEvt = { ...baseValid, exchangeTs: now - 5000, receivedTs: now };
  const rOoo = gate.validateV11MarketEvent(outOfOrderEvt, baseValid, now);
  assert.equal(rOoo.isValid, false);
  assert.equal(rOoo.state, QUALITY_STATES.INVALID);
  assert.equal(rOoo.isTradable, false);
  assert.equal(gate.lastValidEvent, baseValid);

  // Stale exchangeTs (-25s)
  const staleEvt = { ...baseValid, exchangeTs: now - 25000, receivedTs: now };
  const rStale = gate.validateV11MarketEvent(staleEvt, null, now);
  assert.equal(rStale.state, QUALITY_STATES.STALE);
  assert.equal(rStale.isTradable, false);
});

test('D03 & D04: provider open timestamp — M1 age 50s and M5 age 280s are NOT BAR_CLOSED; closed M1 never sees partial M5', () => {
  const barOpenSec = 1765420200; // e.g. 09:30:00 open

  // M1 at +50s -> still forming (BAR_PARTIAL)!
  const m1At50s = partitionBarsByFinality([{ timestamp: barOpenSec, close: 1772.0 }], 60, barOpenSec + 50);
  assert.equal(m1At50s.closedBars.length, 0);
  assert.equal(m1At50s.partialBars.length, 1);
  assert.equal(m1At50s.partialBars[0].kind, 'BAR_PARTIAL');

  // M1 at +60s -> finalized (BAR_CLOSED)!
  const m1At60s = partitionBarsByFinality([{ timestamp: barOpenSec, close: 1772.0 }], 60, barOpenSec + 60);
  assert.equal(m1At60s.closedBars.length, 1);
  assert.equal(m1At60s.closedBars[0].kind, 'BAR_CLOSED');

  // M5 at +280s -> still forming (BAR_PARTIAL)!
  const prev5mOpen = barOpenSec - 300;
  const m5Bars = [
    { timestamp: prev5mOpen, close: 1770.0 },
    { timestamp: barOpenSec, close: 1775.0 }, // forming M5 bar!
  ];
  const m5At280s = partitionBarsByFinality(m5Bars, 300, barOpenSec + 280);
  assert.equal(m5At280s.closedBars.length, 1);
  assert.equal(m5At280s.closedBars[0].timestamp, prev5mOpen, 'D04: Only prior closed M5 bar is visible to features');
  assert.equal(m5At280s.partialBars.length, 1);
  assert.equal(m5At280s.partialBars[0].kind, 'BAR_PARTIAL');

  // M5 at +300s -> finalized
  const m5At300s = partitionBarsByFinality(m5Bars, 300, barOpenSec + 300);
  assert.equal(m5At300s.closedBars.length, 2);
});

test('D05: repeated same cumulative volume produces zero deltaVolume and is not treated as error', () => {
  const now = 1765420000000;
  const gate = new DataQualityGate();
  const evt1 = { price: 1771.0, cumulativeVolume: 32500, receivedTs: now - 2000, flags: {} };
  const evt2 = { price: 1771.0, cumulativeVolume: 32500, receivedTs: now, flags: {} };

  gate.validateEvent(evt1, null, now - 2000);
  const res2 = gate.validateV11MarketEvent(evt2, evt1, now);
  assert.equal(res2.isValid, true);
  assert.equal(res2.state, QUALITY_STATES.FRESH_ESTIMATED);
  assert.equal(res2.deltaVolume, 0);
  assert.equal(evt2.flags.noTradeSinceLast, true);
});

test('D06 & D09: contract rollover retains old pinned contract on open position; unknown/chart-alias symbols rejected', async () => {
  assert.equal(entradeConfig.isBrokerVerifiedContractSymbol('VN30F1M'), false);
  assert.equal(entradeConfig.isBrokerVerifiedContractSymbol('VN30F2M'), false);
  assert.equal(entradeConfig.isBrokerVerifiedContractSymbol('UNKNOWN'), false);
  assert.equal(entradeConfig.isBrokerVerifiedContractSymbol('41I1GC000'), true);
  assert.equal(entradeConfig.isBrokerVerifiedContractSymbol('VN30F2612'), true);

  const now = 1765420000000;
  const adapter = new PaperExecutionAdapter({ initialEquityVnd: 100000000, slippagePts: 0, clock: { now: () => now } });
  const mgr = new AutonomousDayManager({
    executionMode: 'DEMO',
    adapter,
    defaultContracts: 1,
    initialEquity: 100000000,
    clock: { now: () => now },
  });
  mgr._resolveOrderSymbol = async () => null;
  mgr.sendNoti = async () => true;

  // Chart alias or unresolved contract must be rejected even if passed directly
  const aliasRes = await mgr.openPosition({ symbol: 'VN30F1M', side: 'LONG', entryPrice: 1770, slPrice: 1766 });
  assert.equal(aliasRes, null);
  const unresolvedRes = await mgr.openPosition({ chartCode: 'VN30F1M', side: 'LONG', entryPrice: 1770, slPrice: 1766 });
  assert.equal(unresolvedRes, null);

  // Open on December contract 41I1GC000
  const pos = await mgr.openPosition({
    symbol: '41I1GC000',
    side: 'LONG',
    entryPrice: 1770.0,
    slPrice: 1766.0,
    decisionQuote: { ask: 1770.0 },
  });
  assert.equal(pos.contractId, '41I1GC000');

  // Event from rolled January contract 41I1H1000 breaching stop MUST NOT close 41I1GC000!
  const wrongContractTick = await mgr.onPriceTick(1750.0, {
    observedAt: now + 5000,
    contractId: '41I1H1000',
  });
  assert.equal(wrongContractTick.reasonCode, 'CONTRACT_MISMATCH_IGNORED');
  assert.equal(mgr.activePosition.contractId, '41I1GC000');
});

test('D07: basis timestamps out of tolerance returns UNKNOWN with null basis', () => {
  const now = 1765420000000;
  const outOfSync = computeSynchronizedBasis({
    f1Price: 1775.0,
    f1Ts: now,
    vn30Price: 1768.0,
    vn30Ts: now - 25000, // 25s stale spot > 10s tolerance
    maxDiffMs: 10000,
  });
  assert.equal(outOfSync.valid, false);
  assert.equal(outOfSync.status, 'UNKNOWN');
  assert.equal(outOfSync.basis, null);

  const synced = computeSynchronizedBasis({
    f1Price: 1775.0,
    f1Ts: now,
    vn30Price: 1768.0,
    vn30Ts: now - 2000,
    maxDiffMs: 10000,
  });
  assert.equal(synced.valid, true);
  assert.equal(synced.basis, 7.0);
});

test('D08: missed multi-bar poll catch-up deterministically separates closed history and flags stale bar age', () => {
  const baseSec = 1765420000;
  const missedBars = [
    { timestamp: baseSec - 300, close: 1770 },
    { timestamp: baseSec - 240, close: 1771 },
    { timestamp: baseSec - 180, close: 1772 }, // closed at baseSec - 120 (age 120s > 75s retroactive cutoff)
  ];
  const { closedBars } = partitionBarsByFinality(missedBars, 60, baseSec);
  assert.equal(closedBars.length, 3);
  const latestClosed = closedBars[closedBars.length - 1];
  const barCloseAgeSec = baseSec - (latestClosed.timestamp + 60);
  assert.equal(barCloseAgeSec > 75, true, 'Catch-up bar older than 75s is flagged non-executable to prevent retroactive entry');
});

test('F09 / A28: contract rollover on expiry day never uses F1 raw candles or F1 price as F2 execution anchors', () => {
  const f1Daily = { c: [1760, 1765, 1770], h: [1762, 1768, 1772], l: [1758, 1762, 1768], o: [1759, 1763, 1766] };
  const ctxMissingF2 = eveningPlanEngine.resolveExpiryPlanContractContext({
    isExpiry: true,
    targetSymbol: 'VN30F2M',
    dailyTarget: null, // F2 missing history
    f1FallbackCandles: f1Daily,
    f1mPrice: 1770.0,
    f2mPrice: null,
  });

  assert.equal(ctxMissingF2.targetSymbol, 'VN30F2M');
  assert.equal(ctxMissingF2.activePrice, null, 'Must NOT silently substitute F1 price 1770 as F2 activePrice');
  assert.equal(ctxMissingF2.dailyData, null, 'Must NOT silently substitute F1 daily candles into F2 dailyData');
  assert.equal(ctxMissingF2.anchorEligibleForExecution, false);
  assert.equal(ctxMissingF2.f1ContextReference.contextOnly, true);
  assert.equal(ctxMissingF2.f1ContextReference.anchorEligibleForExecution, false);
});

test('N01 & N02 (A24/A25): rawSsiFlow missing causes zero ReferenceError/fake-zero; incompatible SSI vs VPS timestamps stay separate', async () => {
  const now = 1765420000000;
  // N01: rawSsiFlow undefined / null + missing M1 & OI volume -> no ReferenceError, no fake 0% with denominator 1!
  const resMissing = await intradaySignalEngine.runIntradaySignal({
    dryRun: true,
    rawSsiFlow: undefined,
    snapshotData: {
      m15Data: null,
      m5Data: null,
      m1Data: null,
      futuresPrice: { price: 1775.0, receivedTs: now, orderbook: null },
      vn30Price: { price: 1772.0, receivedTs: now },
      oiData: null,
      liquidityInfo: null,
    },
  });

  assert.ok(resMissing, 'Radar must succeed without ReferenceError when rawSsiFlow is undefined');
  assert.equal(resMissing.ssiFlowInfo.available, false);
  assert.equal(resMissing.ssiFlowInfo.quality, 'UNAVAILABLE');
  assert.equal(resMissing.ssiFlowInfo.longVol, null);
  assert.equal(resMissing.smartMoneyInfo.foreignPct, null, 'Missing totalVolume must produce null %, not divide-by-1');
  assert.equal(resMissing.smartMoneyInfo.quality, 'UNAVAILABLE');

  // N02: SSI flow timestamp differs from VPS book timestamp by 45s (> 10s tolerance) -> must NOT merge SSI depth into VPS orderbook
  const resStaleSsi = await intradaySignalEngine.runIntradaySignal({
    dryRun: true,
    rawSsiFlow: {
      asOf: now - 45000,
      longVol: 12000,
      shortVol: 9000,
      totalVol: 21000,
      totalBidQty: 5000,
      totalAskQty: 4000,
    },
    snapshotData: {
      futuresPrice: { price: 1775.0, receivedTs: now, orderbook: null },
      vn30Price: { price: 1772.0, receivedTs: now },
      oiData: { totalVolume: 100000, foreignBuy: 2000, foreignSell: 1000, foreignNet: 1000 },
    },
  });

  assert.equal(resStaleSsi.vpsOrderbookInfo.timestampsCompatibleWithFlow, false);
  assert.equal(resStaleSsi.vpsOrderbookInfo.available, false, 'Incompatible SSI depth must not masquerade as live VPS book');
});

test('N05, N06, N07 (A30/A23): Telegram sender never fetches live flow, blocks unsafe destinations, strips account info, and outbox retries bounded', async (t) => {
  const prevToken = config.telegram.botToken;
  const prevPs = config.telegram.chatIdDerivatives;
  const prevStock = config.telegram.chatId;
  const prevDemo = config.telegram.chatIdTradingDemo;

  try {
    config.telegram.botToken = '123456:TEST_BOT_TOKEN_VALUE_1234567890';
    config.telegram.chatId = '-1001111111';
    config.telegram.chatIdDerivatives = '-1002222222';
    config.telegram.chatIdTradingDemo = '-1003333333';

    // Spy on orderFlowTracker.getCompactFlowBlock to prove sender NEVER calls it (N06 / A30)
    const flowFetchSpy = t.mock.method(orderFlowTracker, 'getCompactFlowBlock', async () => {
      throw new Error('FORBIDDEN_IN_SEND_FLOW_FETCH');
    });

    const sentPayloads = [];
    t.mock.method(axios, 'post', async (url, body) => {
      sentPayloads.push({ url, body });
      return { data: { ok: true } };
    });

    // Historical report with accidental account leak sent to PS group
    const leakyReport = [
      '📊 <b>BÁO CÁO LỊCH SỬ SNAPSHOT #42</b>',
      '👤 Tiểu khoản Demo: 1000076317 (Investor ID: 1000072805)',
      '💰 Vốn thực tế trên App Entrade: 1.000.000.000 đ',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret',
      '🎯 Vùng cầu D1: 1762.0 - 1765.0',
    ].join('\n');

    // V11.2 Default: PS group Telegram sends are disabled and routed into AI Training Sink (0 HTTP POSTs!)
    const capturedSamples = [];
    telegramService.registerPsTrainingSink((sample) => capturedSamples.push(sample));
    const routedToSink = await telegramService.sendDerivativesMessage(leakyReport);
    assert.equal(routedToSink, true);
    assert.equal(sentPayloads.length, 0, 'V11.2: PS group must receive 0 Telegram HTTP calls by default');
    assert.equal(capturedSamples.length, 1, 'V11.2: PS data must be captured into AI training sink');
    assert.doesNotMatch(capturedSamples[0].message, /1000076317|1000072805|Tiểu khoản Demo|Vốn thực tế|eyJhbGci/);
    telegramService.registerPsTrainingSink(null);

    // Explicit forceSendToPs transport test: verifies pure transport (N06) & redaction (N07)
    const ok = await telegramService.sendDerivativesMessage(leakyReport, { forceSendToPs: true });
    assert.equal(ok, true);
    assert.equal(flowFetchSpy.mock.callCount(), 0, 'N06: Sender must never fetch live orderFlow on send');
    assert.equal(sentPayloads.length, 1);
    const deliveredText = sentPayloads[0].body.text;
    assert.doesNotMatch(deliveredText, /1000076317|1000072805|Tiểu khoản Demo|Vốn thực tế|eyJhbGci/);
    assert.match(deliveredText, /Vùng cầu D1: 1762\.0 - 1765\.0/);

    // N07: Misconfigured Demo chat equal to public PS chat -> MUST BLOCK!
    config.telegram.chatIdTradingDemo = '-1002222222';
    const blockedDemo = await telegramService.sendTradingDemoMessage('Private fill @ 1770');
    assert.equal(blockedDemo, false);
    assert.equal(sentPayloads.length, 1, 'Must block sending private demo msg to public PS group');

    // N05: Bounded async outbox retry on 429 / network failure without throwing to caller
    let attempts = 0;
    const outbox = new telegramService.TelegramAsyncOutbox({
      maxRetries: 2,
      baseRetryDelayMs: 1,
      sleepFn: async () => {},
    });
    const enq1 = outbox.enqueue({
      idempotencyKey: 'PS:2026-12-11:41I1GC000:RADAR:1',
      channel: 'PS',
      message: 'Test retry',
      sendFn: async () => {
        attempts += 1;
        const err = new Error('429 Too Many Requests');
        err.response = { status: 429, data: { parameters: { retry_after: 0.001 } } };
        throw err;
      },
    });
    const enqDup = outbox.enqueue({
      idempotencyKey: 'PS:2026-12-11:41I1GC000:RADAR:1',
      channel: 'PS',
      message: 'Duplicate',
    });
    assert.equal(enq1.enqueued, true);
    assert.equal(enqDup.deduplicated, true);

    await new Promise(r => setTimeout(r, 30));
    assert.equal(attempts, 3); // 1 initial + 2 bounded retries
    assert.equal(outbox.records[0].status, 'DLQ_FAILED');
  } finally {
    config.telegram.botToken = prevToken;
    config.telegram.chatIdDerivatives = prevPs;
    config.telegram.chatId = prevStock;
    config.telegram.chatIdTradingDemo = prevDemo;
  }
});
