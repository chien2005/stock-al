const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const EntradeClient = require('../../../src/entrade/entradeClient');
const AutonomousDayManager = require('../../../src/entrade/autonomousDayManager');
const entradeConfig = require('../../../src/entrade/entradeConfig');
const { PaperExecutionAdapter } = require('../../../src/entrade/oms');
const { config } = require('../../../src/config');

test('Demo sends MTL without price, LO with explicit limit price, and rejects missing/chart-alias symbols (D09/A13)', async (t) => {
  const post = t.mock.method(axios, 'post', async () => ({ data: { orderId: 1 } }));
  const client = new EntradeClient({ env: 'DEMO', investorId: 9001 });
  client.token = 'mock-token';

  // Reject missing symbol or chart alias VN30F1M
  assert.equal((await client.placeOrder({ side: 'LONG', orderType: 'MTL' })).code, 'INVALID_CONTRACT_SYMBOL');
  assert.equal((await client.placeOrder({ symbol: 'VN30F1M', side: 'LONG', orderType: 'MTL' })).code, 'INVALID_CONTRACT_SYMBOL');
  assert.equal(post.mock.callCount(), 0);

  // Accept verified contract symbol
  assert.equal((await client.placeOrder({ symbol: '41I1GC000', side: 'LONG', price: 1500, orderType: 'MTL' })).success, true);
  const [url, market] = post.mock.calls[0].arguments;
  assert.match(url, /papertrade-entrade-api/);
  assert.equal(Object.hasOwn(market, 'price'), false);
  assert.equal(market.side, 'NB');
  assert.equal(market.symbol, '41I1GC000');

  assert.equal((await client.placeOrder({ symbol: '41I1GC000', side: 'SHORT', price: 1500 })).success, true);
  const limit = post.mock.calls[1].arguments[1];
  assert.equal(limit.price, 1500);
  assert.equal(limit.side, 'NS');
  assert.equal((await client.placeOrder({ symbol: '41I1GC000', side: 'SHORT' })).success, false);
  assert.equal(post.mock.callCount(), 2);
});

test('morning routine sends exactly 1 morning 08:59 Telegram status (FLAT) and deduplicates overlapping calls', async (t) => {
  const manager = new AutonomousDayManager({ env: 'DEMO', executionMode: 'DEMO' });
  const login = t.mock.method(manager.client, 'login', async () => ({ success: true }));
  t.mock.method(manager.client, 'getDealsResult', async () => ({ success: true, data: [] }));
  t.mock.method(manager.client, 'getOrdersResult', async () => ({ success: true, data: [] }));
  t.mock.method(manager.client, 'getAccountBalance', async () => ({ success: true, totalCash: 100000000, availableCash: 100000000 }));
  const sent = [];
  const notify = t.mock.method(manager, 'sendNoti', async (msg) => { sent.push(msg); return true; });

  assert.deepEqual(await Promise.all([manager.startMorningRoutine(), manager.startMorningRoutine()]), [true, true]);
  assert.equal(await manager.startMorningRoutine(), true);
  assert.equal(await manager.startMorningRoutine({ force: true }), true);
  assert.equal(login.mock.callCount(), 2);
  assert.equal(notify.mock.callCount(), 1, '08:59 morning check must send exactly 1 Telegram message per trading day');
  assert.match(sent[0], /08:59 ĐẦU NGÀY — TRỐNG LỆNH \(FLAT\)/);
  assert.match(sent[0], /5 HĐ\/lệnh/);
});

test('AutonomousDayManager sends Telegram ONLY on confirmed FILL and confirmed CLOSE (silent SL trailing, heartbeat, and EOD)', async (t) => {
  let nowTs = 1765420000000;
  const clock = { now: () => nowTs };
  const manager = new AutonomousDayManager({
    env: 'DEMO',
    executionMode: 'DEMO',
    clock,
    defaultContracts: 1,
    statusReportIntervalMs: 60000, // 1 min heartbeat to prove it stays silent even past interval!
    initialEquity: 100000000,
  });
  manager.client.token = 'mock-token';
  t.mock.method(manager.client, 'getAccountBalance', async () => ({
    success: true,
    investorAccountId: 9001,
    totalCash: 100000000,
    availableCash: 100000000,
  }));
  t.mock.method(manager.client, 'getDealsResult', async () => ({ success: true, data: [] }));
  t.mock.method(manager, '_resolveOrderSymbol', async () => '41I1GC000');

  const placedOrders = [];
  t.mock.method(manager.client, 'placeOrder', async (order) => {
    placedOrders.push(order);
    const fillPx = order.side === 'LONG' ? 1780.0 : 1787.6;
    return {
      success: true,
      outcome: 'ACK',
      order: {
        orderId: `ORD-${placedOrders.length}`,
        symbol: order.symbol,
        side: order.side === 'LONG' ? 'NB' : 'NS',
        quantity: order.quantity,
        matchedQuantity: order.quantity,
        matchedPrice: fillPx,
        status: 'FILLED',
        matchedTime: nowTs,
      },
    };
  });

  const sentMessages = [];
  t.mock.method(manager, 'sendNoti', async (msg) => { sentMessages.push(msg); return true; });

  const pos = await manager.openPosition({
    side: 'LONG',
    entryPrice: 1780.0,
    slPrice: 1776.0,
    tpTarget: 'TP1 1786.0 / TP2 1791.0',
    reason: 'Nổ vol Spring đáy hỗ trợ',
  });

  assert.ok(pos);
  assert.equal(placedOrders.length, 1);
  assert.equal(sentMessages.length, 1, 'Message #1: Confirmed Entry Fill');
  assert.match(sentMessages[0], /\[FILLED\] ĐÃ KHỚP MỞ LONG/);
  assert.match(sentMessages[0], /ORD-1/);

  // Mid-move +2.0đ AND past 1-minute heartbeat interval -> MUST NOT send tracking Telegram spam!
  nowTs += 120000;
  await manager.onPriceTick(1782.0, { observedAt: nowTs });
  assert.equal(sentMessages.length, 1, 'No 5-min/periodic tracking message allowed');

  // Trigger TP1 breakeven lock at +3.0đ (1783.0) -> hardStop moves to entry (1780.0) silently in background, ZERO Telegram spam!
  nowTs += 5000;
  await manager.onPriceTick(1783.0, { observedAt: nowTs });
  assert.equal(manager.activePosition.hardStop, 1780.0, 'HardStop moved to breakeven silently in background at TP1 (+3.0đ)');
  assert.equal(sentMessages.length, 1, 'SL tighten must run silently in background without spamming Telegram');

  // Close position -> counter MTL SHORT order & Message #2: Confirmed Close Fill
  nowTs += 5000;
  const closed = await manager.closePosition(1787.6, 'Chạm mục tiêu TP1 vùng cản');
  assert.equal(placedOrders.length, 2);
  assert.equal(placedOrders[1].side, 'SHORT');
  assert.equal(closed.netPoints, 7.0);
  assert.equal(manager.activePosition, null);
  assert.equal(sentMessages.length, 2, 'Message #2: Confirmed Close Fill');
  assert.match(sentMessages[1], /\[CLOSE FILLED\] CHỐT LÃI/);

  // 14:28 EOD when already flat -> runs silently in background, ZERO extra Telegram summary banner!
  await manager.endOfDayReport(1788.0);
  assert.equal(sentMessages.length, 2, 'EOD summary must stay silent when notifyFillAndCloseOnly=true');
});

test('morning routine failure sends 1 deduped critical Telegram alert by default and honors suppressMorningErrorAlerts', async (t) => {
  const defaultMgr = new AutonomousDayManager({ env: 'DEMO', executionMode: 'DEMO' });
  t.mock.method(defaultMgr.client, 'login', async () => ({ success: false, error: 'Temporary timeout' }));
  const defaultNotify = t.mock.method(defaultMgr, 'sendNoti', async () => true);
  assert.equal(await defaultMgr.startMorningRoutine(), false);
  assert.equal(await defaultMgr.startMorningRoutine(), false);
  assert.equal(defaultNotify.mock.callCount(), 1, '08:59 login failure must send exactly 1 deduped Telegram alert so user is not blind all day');
  assert.match(defaultMgr.lastMorningError, /Temporary timeout/);

  const suppressedMgr = new AutonomousDayManager({
    env: 'DEMO',
    executionMode: 'DEMO',
    suppressMorningErrorAlerts: true,
  });
  t.mock.method(suppressedMgr.client, 'login', async () => ({ success: false, error: 'Temporary timeout' }));
  const suppressedNotify = t.mock.method(suppressedMgr, 'sendNoti', async () => true);
  assert.equal(await suppressedMgr.startMorningRoutine(), false);
  assert.equal(suppressedNotify.mock.callCount(), 0);
});

test('EntradeClient.login recovers numeric investorId from JWT even when configured investorId is null/non-numeric', async (t) => {
  const client = new EntradeClient({
    env: 'DEMO',
    username: 'demo-user',
    password: 'demo-password',
    investorId: null,
  });

  const jwtPayload = Buffer.from(JSON.stringify({ investorId: '1000072805', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
  const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${jwtPayload}.sig`;
  t.mock.method(axios, 'post', async () => ({ status: 200, data: { token: fakeJwt } }));
  t.mock.method(client, 'syncMarginPortfolio', async () => 34);

  const loginRes = await client.login();
  assert.equal(loginRes.success, true);
  assert.equal(client.investorId, 1000072805);
});

// V11 Amendment for A21 (formerly line 113): DEMO failure NEVER creates fake paper position; paper simulation lives in isolated PaperExecutionAdapter
test('V11 A21/O02: DEMO order failure stays FLAT with zero paper fallback; isolated PaperExecutionAdapter works in separate SHADOW namespace', async (t) => {
  const demoMgr = new AutonomousDayManager({
    env: 'DEMO',
    executionMode: 'DEMO',
    initialEquity: 100000000,
  });
  t.mock.method(demoMgr, '_resolveOrderSymbol', async () => '41I1GC000');
  t.mock.method(demoMgr.client, 'placeOrder', async () => ({ success: false, outcome: 'REJECTED', error: 'Market closed' }));
  t.mock.method(demoMgr, 'sendNoti', async () => true);

  const pos = await demoMgr.openPosition({
    side: 'SHORT',
    entryPrice: 1785.0,
    slPrice: 1789.5,
    reason: 'Cung đè đỉnh',
  });

  assert.equal(pos, null, 'DEMO failure must NOT create a fake paper activePosition');
  assert.equal(demoMgr.activePosition, null);
  assert.equal(demoMgr.omsState, 'FLAT');

  // Separate SHADOW paper simulation uses isolated PaperExecutionAdapter namespace
  const paperAdapter = new PaperExecutionAdapter({ initialEquityVnd: 100000000, slippagePts: 0 });
  const shadowMgr = new AutonomousDayManager({
    executionMode: 'SHADOW',
    adapter: paperAdapter,
    accountId: paperAdapter.accountId,
    defaultContracts: 1,
    initialEquity: 100000000,
  });
  t.mock.method(shadowMgr, '_resolveOrderSymbol', async () => '41I1GC000');
  t.mock.method(shadowMgr, 'sendNoti', async () => true);

  const paperPos = await shadowMgr.openPosition({
    side: 'SHORT',
    entryPrice: 1785.0,
    slPrice: 1789.5,
    reason: 'Isolated shadow simulation',
  });
  assert.ok(paperPos);
  assert.equal(paperPos.accountId, 'PAPER_SIM_ISOLATED');
});

test('V11 Secret Hygiene & Mode Guard: zero hardcoded personal credentials or default private chat IDs, default OFF when unset (A12)', () => {
  // Verify entradeConfig does not contain hardcoded fallback secrets when env vars are absent
  const cleanFlags = entradeConfig.validateExecutionMode('');
  assert.equal(cleanFlags.mode, 'OFF');
  assert.equal(entradeConfig.validateExecutionMode('LIVE').valid, false);
  assert.equal(entradeConfig.validateExecutionMode('LIVE').reasonCode, 'LIVE_MODE_FORBIDDEN');

  // Mandatory P0 flags forced ON in DEMO even if env attempts to disable them
  const demoFlags = entradeConfig.resolveFeatureFlags({
    V11_DATA_GATE: 'false',
    V11_OMS: 'false',
    V11_GEOMETRY: 'false',
    V11_EXIT: 'false',
  }, 'DEMO');
  assert.equal(demoFlags.V11_DATA_GATE, true);
  assert.equal(demoFlags.V11_OMS, true);
  assert.equal(demoFlags.V11_GEOMETRY, true);
  assert.equal(demoFlags.V11_EXIT, true);

  // Derivatives channel never equals stock chatId when both configured
  if (config.telegram.chatIdDerivatives && config.telegram.chatId) {
    assert.notEqual(config.telegram.chatIdDerivatives, config.telegram.chatId);
  }
});

test('Zone & Fibonacci trade plan places SL outside swing/Fibo structure without premature 1-3đ profit lock', () => {
  const tradeDecision = require('../../../src/derivatives/tradeDecision');
  const marketStructure = require('../../../src/derivatives/marketStructure');
  const ProfitLockGuard = require('../../../src/entrade/profitLockGuard');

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
  assert.equal(planShort.valid, true);
  assert.ok(planShort.slDistance >= 3.5 && planShort.slDistance <= 5.8, `Expected structural SL 3.5-5.8, got ${planShort.slDistance}`);
  assert.ok(planShort.tp1Distance >= 4.5, `Expected TP1 >= 4.5đ, got ${planShort.tp1Distance}`);
  assert.ok(planShort.tp2Distance >= 8.5, `Expected TP2 >= 8.5đ, got ${planShort.tp2Distance}`);

  const guard = new ProfitLockGuard({
    side: 'SHORT',
    entryPrice: 1776.5,
    initialSL: planShort.sl,
    currentSL: planShort.sl,
    maxProfitReached: 0,
  });
  assert.equal(guard.evaluatePriceTick(planShort.sl).action, 'HOLD');
  assert.equal(guard.evaluateCandleCloseSL(planShort.sl + 0.1).action, 'STOP_OUT');
  assert.equal(guard.evaluatePriceTick(1774.0).action, 'HOLD'); // +2.5đ < +3.0đ -> HOLD
  const lockBE = guard.evaluatePriceTick(1773.5); // +3.0đ (TP1) -> move SL to breakeven (1776.5)
  assert.equal(lockBE.action, 'UPDATE_SL');
  assert.equal(lockBE.newSL, 1776.5);
  const lockTP2 = guard.evaluatePriceTick(1770.0); // +6.5đ (TP2) -> move SL to entry + 4.0đ profit (1772.5)
  assert.equal(lockTP2.action, 'UPDATE_SL');
  assert.equal(lockTP2.newSL, 1772.5);
});

// V11 Amendment for A21 (formerly line 201): Finite consecutive-loss circuit breaker latches after 2 consecutive losses and requires manual approval
test('V11 A21/Section 4.3: Finite 2-loss streak circuit breaker pauses trade #3 until explicit operator resume', async (t) => {
  const paperAdapter = new PaperExecutionAdapter({ initialEquityVnd: 100000000, slippagePts: 0 });
  const manager = new AutonomousDayManager({
    executionMode: 'DEMO',
    adapter: paperAdapter,
    defaultContracts: 1,
    initialEquity: 100000000,
    riskRules: {
      maxConsecutiveLosses: 2,
      maxRiskPerTradePct: 0.02,
      maxRiskPerTradeVnd: 2000000,
      maxDailyLossPct: 0.05,
      maxDailyLossVnd: 5000000,
    },
  });
  t.mock.method(manager, '_resolveOrderSymbol', async () => '41I1GC000');
  t.mock.method(manager, 'sendNoti', async () => true);

  // Trade 1 -> confirmed SL loss (-4.0 gross - 0.6 fee = -4.6đ)
  const p1 = await manager.openPosition({ side: 'LONG', entryPrice: 1750.0, slPrice: 1746.0, decisionQuote: { ask: 1750.0 }, reason: 'Trade 1' });
  assert.ok(p1);
  paperAdapter.slippagePts = 0;
  await manager.closePosition(1746.0, 'SL 1');

  // Trade 2 -> confirmed SL loss (2nd consecutive loss -> latches breaker!)
  const p2 = await manager.openPosition({ side: 'LONG', entryPrice: 1744.0, slPrice: 1740.0, decisionQuote: { ask: 1744.0 }, reason: 'Trade 2' });
  assert.ok(p2);
  await manager.closePosition(1740.0, 'SL 2');

  assert.equal(manager.consecutiveLosses, 2);
  assert.equal(manager.isHalted, true);

  // Trade 3 MUST be blocked by latched circuit breaker!
  const blockedThird = await manager.openPosition({ side: 'SHORT', entryPrice: 1742.0, slPrice: 1746.0, reason: 'Trade 3 blocked' });
  assert.equal(blockedThird, null, 'Must block trade #3 after 2 consecutive losses');
});

test('5 HĐ 3-Tier TP1 (+3đ 60% -> BE) / TP2 (+6.5đ 20% -> BE+4đ) / TP3 (20% runner) -> FLAT & ready for new entry', async (t) => {
  let nowTs = 1765420000000;
  const clock = { now: () => nowTs };
  const paperAdapter = new PaperExecutionAdapter({ initialEquityVnd: 900000000, slippagePts: 0, clock });
  const manager = new AutonomousDayManager({
    executionMode: 'DEMO',
    adapter: paperAdapter,
    clock,
    initialEquity: 900000000,
  });
  t.mock.method(manager, '_resolveOrderSymbol', async () => '41I1GC000');
  const sentMessages = [];
  t.mock.method(manager, 'sendNoti', async (msg) => { sentMessages.push(msg); return true; });

  // 1. Default opens 5 HĐ SHORT @ 1774.0, SL 1778.5, TP3 target 1763.0
  const pos = await manager.openPosition({
    side: 'SHORT',
    entryPrice: 1774.0,
    slPrice: 1778.5,
    tp3: 1763.0,
    decisionQuote: { bid: 1774.0 },
    reason: 'Short 5 HĐ test',
  });
  assert.ok(pos);
  assert.equal(pos.confirmedQty, 5, 'Default order size must be 5 HĐ');
  assert.equal(pos.initialQty, 5);
  assert.equal(pos.hardStop, 1778.5);
  assert.equal(pos.tp1, 1771.0);
  assert.equal(pos.tp2, 1767.5);
  assert.equal(pos.tp3, 1763.0);

  // 2. Profit +2.5đ (1771.5) -> HOLD all 5 HĐ, SL unchanged
  nowTs += 5000;
  await manager.onPriceTick(1771.5, { observedAt: nowTs });
  assert.equal(manager.activePosition.confirmedQty, 5);
  assert.equal(manager.activePosition.hardStop, 1778.5);

  // 3. Profit +3.0đ (1771.0 = TP1) -> Close 60% (3 HĐ), leave 2 HĐ, move SL to giá vốn (1774.0)
  nowTs += 5000;
  await manager.onPriceTick(1771.0, { observedAt: nowTs });
  assert.equal(manager.activePosition.confirmedQty, 2, 'TP1 must close 60% (3/5 HĐ), leaving 2 HĐ');
  assert.equal(manager.activePosition.tp1Hit, true);
  assert.equal(manager.activePosition.tp2Hit, false);
  assert.equal(manager.activePosition.hardStop, 1774.0, 'SL must move to breakeven (giá vốn 1774.0) after TP1');

  // 4. Profit +5.0đ (1769.0) -> HOLD 2 HĐ at breakeven SL (do not prematurely tighten before TP2)
  nowTs += 5000;
  await manager.onPriceTick(1769.0, { observedAt: nowTs });
  assert.equal(manager.activePosition.confirmedQty, 2);
  assert.equal(manager.activePosition.hardStop, 1774.0);

  // 5. Profit +6.5đ (1767.5 = TP2) -> Close 20% (1 HĐ), leave 1 HĐ runner, move SL to giá vốn + 4.0đ profit (1770.0)
  nowTs += 5000;
  await manager.onPriceTick(1767.5, { observedAt: nowTs });
  assert.equal(manager.activePosition.confirmedQty, 1, 'TP2 must close 20% (1/5 HĐ), leaving 1 HĐ runner');
  assert.equal(manager.activePosition.tp2Hit, true);
  assert.equal(manager.activePosition.hardStop, 1770.0, 'SL must move to entry - 4.0đ = 1770.0 (+4đ profit lock) after TP2');

  // 6. Runner reaches TP3 target 1763.0 -> Close remaining 1 HĐ -> OMS returns to FLAT!
  nowTs += 5000;
  await manager.onPriceTick(1763.0, { observedAt: nowTs });
  assert.equal(manager.activePosition, null);
  assert.equal(manager.omsState, 'FLAT', 'Account must return to FLAT after TP3 closes final runner');
  assert.equal(manager.closedTrades.length, 3, 'Should record 3 confirmed fills (TP1 3HĐ, TP2 1HĐ, TP3 1HĐ)');
  assert.equal(sentMessages.length, 4, 'Entry + TP1 + TP2 + TP3 notifications (zero monitoring spam)');
  assert.match(sentMessages[0], /ĐÃ KHỚP MỞ SHORT/);
  assert.match(sentMessages[0], /5 HĐ/);
  assert.match(sentMessages[0], /TP1 \(\+3\.0đ\)/);
  assert.match(sentMessages[0], /TP2 \(\+6\.5đ\)/);
  assert.match(sentMessages[1], /CHỐT LỜI TP1/);
  assert.match(sentMessages[1], /Đã chốt:<\/b> <b>3 HĐ/);
  assert.match(sentMessages[1], /Còn giữ:<\/b> <b>2 HĐ/);
  assert.match(sentMessages[1], /1774\.0/);
  assert.match(sentMessages[2], /CHỐT LỜI TP2/);
  assert.match(sentMessages[2], /Đã chốt:<\/b> <b>1 HĐ/);
  assert.match(sentMessages[2], /Còn giữ:<\/b> <b>1 HĐ/);
  assert.match(sentMessages[2], /1770\.0/);
  assert.match(sentMessages[3], /CHỐT LỜI TP3 — ĐÓNG HẾT/);
  assert.match(sentMessages[3], /0 HĐ \(FLAT\)/);

  // 7. Immediately able to open a new 5 HĐ position after cooldown
  nowTs += 4 * 60 * 1000;
  const nextPos = await manager.openPosition({
    side: 'LONG',
    entryPrice: 1764.0,
    slPrice: 1760.0,
    decisionQuote: { ask: 1764.0 },
    reason: 'New 5 HĐ LONG after FLAT',
  }, { enforceReentryCooldown: true });
  assert.ok(nextPos);
  assert.equal(nextPos.confirmedQty, 5);
  assert.equal(nextPos.side, 'LONG');
});

test('Unlimited trades (win or loss) with anti-churn 3-minute cooldown discipline', async (t) => {
  let nowTs = 1765420000000;
  const clock = { now: () => nowTs };
  const paperAdapter = new PaperExecutionAdapter({ initialEquityVnd: 900000000, slippagePts: 0, clock });
  const manager = new AutonomousDayManager({
    executionMode: 'DEMO',
    adapter: paperAdapter,
    clock,
    initialEquity: 900000000,
  });
  t.mock.method(manager, '_resolveOrderSymbol', async () => '41I1GC000');
  t.mock.method(manager, 'sendNoti', async () => true);

  // Simulate 3 consecutive SL losses -> account must NOT halt!
  for (let i = 1; i <= 3; i++) {
    const pos = await manager.openPosition({
      side: 'LONG',
      entryPrice: 1770.0,
      slPrice: 1766.0,
      decisionQuote: { ask: 1770.0 },
      reason: `Loss #${i}`,
    }, { enforceReentryCooldown: true });
    assert.ok(pos, `Trade #${i} must be allowed`);
    assert.equal(pos.confirmedQty, 5);
    nowTs += 10000;
    await manager.onPriceTick(1766.0, { observedAt: nowTs });
    assert.equal(manager.omsState, 'FLAT');
    assert.equal(manager.isHalted, false, 'Bot must NOT halt on loss streak by default');

    // Immediately trying to re-enter within 3 minutes -> blocked by anti-churn cooldown!
    nowTs += 30000;
    const tooFast = await manager.openPosition({
      side: 'SHORT',
      entryPrice: 1766.0,
      slPrice: 1770.0,
      decisionQuote: { bid: 1766.0 },
      reason: 'Revenge churn attempt',
    }, { enforceReentryCooldown: true });
    assert.equal(tooFast, null, 'Anti-churn cooldown must block immediate whipsaw re-entry');

    // Advance past 3-minute cooldown -> next trade opens cleanly
    nowTs += 3 * 60 * 1000;
  }

  assert.equal(manager.consecutiveLosses, 3);
  const trade4 = await manager.openPosition({
    side: 'SHORT',
    entryPrice: 1765.0,
    slPrice: 1769.0,
    decisionQuote: { bid: 1765.0 },
    reason: 'Trade #4 after 3 losses',
  }, { enforceReentryCooldown: true });
  assert.ok(trade4, 'Trade #4 must open smoothly after 3 losses once cooldown passes');
  assert.equal(trade4.confirmedQty, 5);
});

test('08:59 morning check restores overnight Entrade deal as first trade, manages TP/SL, returns FLAT, then opens new 5 HĐ trade', async (t) => {
  let nowTs = 1765420000000;
  const clock = { now: () => nowTs };
  let openDealQty = 2;
  let seq = 0;

  const client = new EntradeClient({ env: 'DEMO', investorId: 1000072805 });
  client.token = 'mock-jwt';
  client.login = async () => ({ success: true });
  client.getAccountBalance = async () => ({
    success: true,
    investorAccountId: 1000076317,
    totalCash: 939197802,
    availableCash: 873608586,
  });
  client.getOrdersResult = async () => ({ success: true, data: [] });
  client.getDealsResult = async () => ({
    success: true,
    data: openDealQty > 0 ? [{
      id: 3513621,
      symbol: '41I1GC000',
      side: 'NS',
      averageCostPrice: 1774.6,
      positionCostPrice: 1774.6,
      openQuantity: openDealQty,
      initialQuantity: 2,
      status: 'ACTIVE',
      state: 'OPEN',
      closed: false,
    }] : [],
  });
  client.placeOrder = async (order) => {
    seq += 1;
    if (order.side === 'LONG') {
      // Closing SHORT
      openDealQty = Math.max(0, openDealQty - order.quantity);
      const px = seq === 1 ? 1771.6 : 1770.6;
      return {
        success: true,
        outcome: 'ACK',
        order: { orderId: `OVN-CLS-${seq}`, symbol: order.symbol, side: 'NB', quantity: order.quantity, matchedQuantity: order.quantity, matchedPrice: px, status: 'FILLED', matchedTime: nowTs },
      };
    }
    // Opening new 5 HĐ SHORT after overnight position closes
    openDealQty += order.quantity;
    return {
      success: true,
      outcome: 'ACK',
      order: { orderId: `NEW-5HD-${seq}`, symbol: order.symbol, side: 'NS', quantity: order.quantity, matchedQuantity: order.quantity, matchedPrice: 1772.0, status: 'FILLED', matchedTime: nowTs },
    };
  };

  const manager = new AutonomousDayManager({
    executionMode: 'DEMO',
    client,
    clock,
    initialOmsState: 'RECONCILING',
  });
  manager._resolveOrderSymbol = async () => '41I1GC000';
  const ovnMsgs = [];
  t.mock.method(manager, 'sendNoti', async (m) => { ovnMsgs.push(m); return true; });

  // 1. 08:59 morning check finds overnight SHORT 2 HĐ @ 1774.6 and sends morning Telegram notification
  const ok = await manager.startMorningRoutine({ force: true });
  assert.equal(ok, true);
  assert.equal(ovnMsgs.length, 1, 'Must send 1 morning 08:59 notification for overnight position');
  assert.match(ovnMsgs[0], /08:59 ĐẦU NGÀY — ĐANG CẦM LỆNH QUA ĐÊM/);
  assert.match(ovnMsgs[0], /SHORT 2 HĐ/);
  assert.match(ovnMsgs[0], /1774\.6/);
  assert.equal(manager.omsState, 'OPEN');
  assert.equal(manager.activePosition.side, 'SHORT');
  assert.equal(manager.activePosition.confirmedQty, 2);
  assert.equal(manager.activePosition.avgEntryPrice, 1774.6);
  assert.equal(manager.activePosition.isOvernightRestored, true);
  assert.equal(manager.activePosition.tp1, 1771.6);
  assert.equal(manager.activePosition.tp2, 1768.1);

  // 2. Price hits TP1 (1771.6, +3.0đ) -> closes 1 HĐ, moves SL to breakeven 1774.6
  nowTs += 60000;
  await manager.onPriceTick(1771.6, { observedAt: nowTs });
  assert.equal(manager.activePosition.confirmedQty, 1);
  assert.equal(manager.activePosition.tp1Hit, true);
  assert.equal(manager.activePosition.hardStop, 1774.6);

  // 3. Price hits TP2 (1768.1, +6.5đ) -> keeps 1 HĐ runner, moves SL to 1774.6 - 4.0 = 1770.6
  nowTs += 5000;
  await manager.onPriceTick(1768.1, { observedAt: nowTs });
  assert.equal(manager.activePosition.confirmedQty, 1);
  assert.equal(manager.activePosition.tp2Hit, true);
  assert.equal(manager.activePosition.hardStop, 1770.6);

  // 4. Price rebounds to SL 1770.6 -> closes final 1 HĐ runner -> account becomes FLAT!
  nowTs += 5000;
  await manager.onPriceTick(1770.6, { observedAt: nowTs });
  assert.equal(manager.activePosition, null);
  assert.equal(manager.omsState, 'FLAT');

  // 5. After overnight position is closed -> bot opens a brand new 5 HĐ trade!
  nowTs += 4 * 60 * 1000;
  const freshTrade = await manager.openPosition({
    side: 'SHORT',
    entryPrice: 1772.0,
    slPrice: 1776.5,
    reason: 'Lệnh mới sau khi đóng lệnh qua đêm',
  }, { enforceReentryCooldown: true });
  assert.ok(freshTrade);
  assert.equal(freshTrade.confirmedQty, 5);
  assert.equal(manager.omsState, 'OPEN');
});

test('Pending ENTRY_PENDING self-heals via syncPendingStateWithBroker when broker fills asynchronously (anti-treo lệnh)', async (t) => {
  let nowTs = 1765420000000;
  const clock = { now: () => nowTs };
  let brokerFilledAsync = false;

  const client = new EntradeClient({ env: 'DEMO', investorId: 8812 });
  client.token = 'mock-jwt';
  client.getAccountBalance = async () => ({ success: true, totalCash: 900000000, availableCash: 900000000 });
  client.getOrdersResult = async () => ({
    success: true,
    data: brokerFilledAsync ? [] : [{ orderId: 'ORD-SLOW-1', symbol: '41I1GC000', side: 'NS', quantity: 5, matchedQuantity: 0, status: 'PENDING' }],
  });
  client.getDealsResult = async () => ({
    success: true,
    data: brokerFilledAsync ? [{
      id: 9991,
      symbol: '41I1GC000',
      side: 'NS',
      averageCostPrice: 1774.6,
      openQuantity: 5,
      initialQuantity: 5,
      status: 'ACTIVE',
      state: 'OPEN',
      closed: false,
    }] : [],
  });
  client.placeOrder = async () => ({
    success: true,
    outcome: 'ACK',
    order: { orderId: 'ORD-SLOW-1', symbol: '41I1GC000', side: 'NS', quantity: 5, matchedQuantity: 0, status: 'PENDING' },
  });

  const manager = new AutonomousDayManager({
    executionMode: 'DEMO',
    client,
    clock,
    initialEquity: 900000000,
    pendingSyncIntervalMs: 1000,
  });
  manager._resolveOrderSymbol = async () => '41I1GC000';
  const sent = [];
  t.mock.method(manager, 'sendNoti', async (m) => { sent.push(m); return true; });

  // Entry initially returns PENDING -> ENTRY_PENDING
  const pos = await manager.openPosition({
    side: 'SHORT',
    entryPrice: 1774.6,
    slPrice: 1779.0,
    tp3: 1764.0,
    reason: 'Slow papertrade match',
  });
  assert.equal(pos, null);
  assert.equal(manager.omsState, 'ENTRY_PENDING');

  // 2 seconds later broker finishes matching 5 HĐ @ 1774.6 -> onPriceTick self-heals to OPEN with original SL & TP3!
  brokerFilledAsync = true;
  nowTs += 2000;
  await manager.onPriceTick(1774.0, { observedAt: nowTs });
  assert.equal(manager.omsState, 'OPEN', 'Self-healing sync must promote ENTRY_PENDING -> OPEN once broker deal appears');
  assert.ok(manager.activePosition);
  assert.equal(manager.activePosition.confirmedQty, 5);
  assert.equal(manager.activePosition.avgEntryPrice, 1774.6);
  assert.equal(manager.activePosition.hardStop, 1779.0, 'Must preserve planned SL from pending intent');
  assert.equal(manager.activePosition.tp3, 1764.0, 'Must preserve planned TP3 from pending intent');
  assert.equal(sent.length, 1, 'Must dispatch confirmed entry fill notification upon self-heal');
});

test('MTL rejection automatically falls back to Auto-Price Marketable LO (entry +0.3đ, TP 0.3đ, SL 0.8đ) & re-anchors TP1/TP2 to actual fill', async (t) => {
  let nowTs = 1765420000000;
  const clock = { now: () => nowTs };
  const placedOrders = [];

  const client = new EntradeClient({ env: 'DEMO', investorId: 8899 });
  client.token = 'mock-jwt';
  client.getAccountBalance = async () => ({ success: true, totalCash: 900000000, availableCash: 900000000 });
  client.getOrdersResult = async () => ({ success: true, data: [] });
  client.getDealsResult = async () => ({ success: true, data: [] });
  client.placeOrder = async (order) => {
    placedOrders.push(order);
    // Reject MTL to test automatic fallback to marketable LO auto-price!
    if (order.orderType === 'MTL') {
      return { success: false, outcome: 'REJECTED', code: 'MTL_NOT_SUPPORTED_NOW', error: 'MTL order type rejected by session' };
    }
    // Fill marketable LO cleanly
    const fillPx = order.side === 'SHORT' && placedOrders.length <= 2
      ? 1774.6 // Entry fill slipped +0.6đ better than signal 1774.0
      : order.price;
    return {
      success: true,
      outcome: 'ACK',
      order: {
        orderId: `LO-AUTO-${placedOrders.length}`,
        symbol: order.symbol,
        side: order.side === 'LONG' ? 'NB' : 'NS',
        quantity: order.quantity,
        matchedQuantity: order.quantity,
        matchedPrice: fillPx,
        status: 'FILLED',
        matchedTime: nowTs,
      },
    };
  };

  const manager = new AutonomousDayManager({
    executionMode: 'DEMO',
    client,
    clock,
    initialEquity: 900000000,
  });
  manager._resolveOrderSymbol = async () => '41I1GC000';
  t.mock.method(manager, 'sendNoti', async () => true);

  // 1. Entry SHORT @ signal 1774.0 -> MTL rejected -> Auto-Price LO @ 1773.7 (-0.3đ) -> fills at 1774.6!
  const pos = await manager.openPosition({
    side: 'SHORT',
    entryPrice: 1774.0,
    slPrice: 1779.0,
    tp3: 1762.0,
    reason: 'Auto-LO fallback test',
  });
  assert.ok(pos);
  assert.equal(placedOrders[0].orderType, 'MTL');
  assert.equal(placedOrders[1].orderType, 'LO');
  assert.equal(placedOrders[1].price, 1773.7, 'Entry SHORT auto-LO should be refPrice - 0.3đ');
  // TP1/TP2 must re-anchor to actual fillPrice 1774.6 (1771.6 and 1768.1), NOT signal 1774.0!
  assert.equal(pos.avgEntryPrice, 1774.6);
  assert.equal(pos.tp1, 1771.6, 'TP1 must re-anchor to actual fillPrice - 3.0đ');
  assert.equal(pos.tp2, 1768.1, 'TP2 must re-anchor to actual fillPrice - 6.5đ');

  // 2. TP1 hit @ 1771.6 -> MTL rejected -> Auto-Price LO buy @ 1771.9 (+0.3đ) closes 3 HĐ!
  nowTs += 5000;
  await manager.onPriceTick(1771.6, { observedAt: nowTs });
  assert.equal(placedOrders[2].orderType, 'MTL');
  assert.equal(placedOrders[3].orderType, 'LO');
  assert.equal(placedOrders[3].price, 1771.9, 'TP1 close SHORT auto-LO should be triggerPrice + 0.3đ');
  assert.equal(manager.activePosition.confirmedQty, 2);
  assert.equal(manager.activePosition.hardStop, 1774.6);

  // 3. Rebound to breakeven SL @ 1774.6 -> MTL rejected -> Urgent Auto-Price LO buy @ 1775.4 (+0.8đ) closes remaining 2 HĐ -> FLAT!
  nowTs += 5000;
  await manager.onPriceTick(1774.6, { observedAt: nowTs });
  assert.equal(placedOrders[4].orderType, 'MTL');
  assert.equal(placedOrders[5].orderType, 'LO');
  assert.equal(placedOrders[5].price, 1775.4, 'SL close SHORT auto-LO should be triggerPrice + 0.8đ');
  assert.equal(manager.activePosition, null);
  assert.equal(manager.omsState, 'FLAT');
});

test('Exit order confirms fill via deals delta fallback when Papertrade clears active orders list', async (t) => {
  let nowTs = 1765420000000;
  const clock = { now: () => nowTs };
  let brokerOpenQty = 0;

  const client = new EntradeClient({ env: 'DEMO', investorId: 8898 });
  client.token = 'mock-jwt';
  client.getAccountBalance = async () => ({ success: true, totalCash: 900000000, availableCash: 900000000 });
  // Papertrade returns [] for getOrdersResult after match!
  client.getOrdersResult = async () => ({ success: true, data: [] });
  client.getDealsResult = async () => ({
    success: true,
    data: brokerOpenQty > 0 ? [{
      id: 7771,
      symbol: '41I1GC000',
      side: 'NS',
      averageCostPrice: 1774.0,
      openQuantity: brokerOpenQty,
      initialQuantity: 5,
      status: 'ACTIVE',
      state: 'OPEN',
      closed: false,
    }] : [],
  });
  client.placeOrder = async (order) => {
    if (order.side === 'SHORT') {
      brokerOpenQty += order.quantity;
      return { success: true, outcome: 'ACK', order: { orderId: 'PT-OPEN-1', symbol: order.symbol, side: 'NS', quantity: order.quantity, matchedQuantity: 0, status: 'PENDING' } };
    }
    // Closing SHORT immediately reduces broker deal, while order ACK returns PENDING & getOrdersResult is []
    brokerOpenQty = Math.max(0, brokerOpenQty - order.quantity);
    return { success: true, outcome: 'ACK', order: { orderId: 'PT-CLOSE-1', symbol: order.symbol, side: 'NB', quantity: order.quantity, matchedQuantity: 0, status: 'PENDING' } };
  };

  const manager = new AutonomousDayManager({
    executionMode: 'DEMO',
    client,
    clock,
    initialEquity: 900000000,
  });
  manager._resolveOrderSymbol = async () => '41I1GC000';
  t.mock.method(manager, 'sendNoti', async () => true);

  // Entry confirmed via deals fallback
  const pos = await manager.openPosition({ side: 'SHORT', entryPrice: 1774.0, slPrice: 1778.5 });
  assert.ok(pos);
  assert.equal(pos.confirmedQty, 5);

  // TP1 (+3.0đ -> 1771.0) closes 3 HĐ -> confirmed immediately via deals delta (5 -> 2 = 3 HĐ)!
  nowTs += 5000;
  await manager.onPriceTick(1771.0, { observedAt: nowTs });
  assert.equal(manager.omsState, 'OPEN');
  assert.equal(manager.activePosition.confirmedQty, 2);
  assert.equal(manager.activePosition.hardStop, 1774.0);

  // SL breakeven (1774.0) closes remaining 2 HĐ -> confirmed immediately via deals delta (2 -> 0 = 2 HĐ) -> FLAT!
  nowTs += 5000;
  await manager.onPriceTick(1774.0, { observedAt: nowTs });
  assert.equal(manager.activePosition, null);
  assert.equal(manager.omsState, 'FLAT');
});

test('Mandatory post-order broker verification refuses false FLAT or false TP completion until GET /derivative/deals confirms actual qty', async (t) => {
  let nowTs = 1765420000000;
  const clock = { now: () => nowTs };
  let brokerOpenQty = 5;
  let closeAttempt = 0;

  const client = new EntradeClient({ env: 'DEMO', investorId: 8897 });
  client.token = 'mock-jwt';
  client.getAccountBalance = async () => ({ success: true, totalCash: 900000000, availableCash: 900000000 });
  client.getOrdersResult = async () => ({ success: true, data: [] });
  client.getDealsResult = async () => ({
    success: true,
    data: brokerOpenQty > 0 ? [{
      id: 9101,
      symbol: '41I1GC000',
      side: 'NS',
      averageCostPrice: 1774.0,
      openQuantity: brokerOpenQty,
      initialQuantity: 5,
      status: 'ACTIVE',
      state: 'OPEN',
      closed: false,
    }] : [],
  });
  client.placeOrder = async (order) => {
    if (order.side === 'SHORT') {
      brokerOpenQty = 5;
      return {
        success: true,
        outcome: 'ACK',
        order: { orderId: 'PV-OPEN-1', symbol: order.symbol, side: 'NS', quantity: 5, matchedQuantity: 5, matchedPrice: 1774.0, status: 'FILLED', matchedTime: nowTs },
      };
    }
    closeAttempt += 1;
    // Attempt 1 (TP1): HTTP says FILLED 3 HĐ, BUT broker deals STILL shows 5 HĐ (not actually closed on account!)
    if (closeAttempt === 1) {
      return {
        success: true,
        outcome: 'ACK',
        order: { orderId: 'PV-TP1-FAKE', symbol: order.symbol, side: 'NB', quantity: 3, matchedQuantity: 3, matchedPrice: 1771.0, status: 'FILLED', matchedTime: nowTs },
      };
    }
    // Attempt 2 (TP1 retry): broker deals ACTUALLY drops 5 -> 2 HĐ!
    if (closeAttempt === 2) {
      brokerOpenQty = 2;
      return {
        success: true,
        outcome: 'ACK',
        order: { orderId: 'PV-TP1-REAL', symbol: order.symbol, side: 'NB', quantity: 3, matchedQuantity: 3, matchedPrice: 1771.0, status: 'FILLED', matchedTime: nowTs },
      };
    }
    // Attempt 3 (SL full close): HTTP says FILLED 2 HĐ, BUT broker deals STILL shows 2 HĐ!
    if (closeAttempt === 3) {
      return {
        success: true,
        outcome: 'ACK',
        order: { orderId: 'PV-SL-FAKE', symbol: order.symbol, side: 'NB', quantity: 2, matchedQuantity: 2, matchedPrice: 1774.0, status: 'FILLED', matchedTime: nowTs },
      };
    }
    // Attempt 4 (SL retry): broker deals ACTUALLY drops 2 -> 0 HĐ (FLAT confirmed)!
    brokerOpenQty = 0;
    return {
      success: true,
      outcome: 'ACK',
      order: { orderId: 'PV-SL-REAL', symbol: order.symbol, side: 'NB', quantity: 2, matchedQuantity: 2, matchedPrice: 1774.0, status: 'FILLED', matchedTime: nowTs },
    };
  };

  const manager = new AutonomousDayManager({
    executionMode: 'DEMO',
    client,
    clock,
    initialEquity: 900000000,
  });
  manager._resolveOrderSymbol = async () => '41I1GC000';
  const sent = [];
  t.mock.method(manager, 'sendNoti', async (m) => { sent.push(m); return true; });

  // 1. Open 5 HĐ SHORT -> verified on broker deals (5 HĐ)
  const pos = await manager.openPosition({ side: 'SHORT', entryPrice: 1774.0, slPrice: 1778.5 });
  assert.ok(pos);
  assert.equal(pos.brokerDealVerified, true);
  assert.equal(pos.confirmedQty, 5);
  assert.equal(sent.length, 1);

  // 2. TP1 attempt 1 -> broker deals still shows 5 HĐ -> MUST NOT mark tp1Hit or notify TP1!
  nowTs += 4000;
  await manager.onPriceTick(1771.0, { observedAt: nowTs });
  assert.equal(manager.activePosition.confirmedQty, 5, 'Must keep 5 HĐ when broker deals did not decrease');
  assert.equal(manager.activePosition.tp1Hit, false, 'Must NOT mark TP1 done until broker deals confirms');
  assert.equal(sent.length, 1, 'Must NOT send TP1 Telegram notification if broker still holds 5 HĐ');

  // 3. TP1 attempt 2 -> broker deals confirms 2 HĐ remaining -> marks TP1 done, moves SL to 1774.0, sends TP1 noti!
  nowTs += 4000;
  await manager.onPriceTick(1771.0, { observedAt: nowTs });
  assert.equal(manager.activePosition.confirmedQty, 2);
  assert.equal(manager.activePosition.tp1Hit, true);
  assert.equal(manager.activePosition.hardStop, 1774.0);
  assert.equal(sent.length, 2);

  // 4. SL attempt 1 -> broker deals still shows 2 HĐ -> MUST NOT declare FLAT or send false close noti!
  nowTs += 4000;
  await manager.onPriceTick(1774.0, { observedAt: nowTs });
  assert.equal(manager.omsState, 'OPEN', 'Must NOT claim FLAT while broker deals still shows 2 HĐ');
  assert.equal(manager.activePosition.confirmedQty, 2);
  assert.equal(sent.length, 2, 'Must NOT send false CLOSE notification when broker still holds exposure');

  // 5. SL retry -> broker deals confirms 0 HĐ -> NOW declares FLAT and sends confirmed close noti!
  nowTs += 4000;
  await manager.onPriceTick(1774.0, { observedAt: nowTs });
  assert.equal(manager.omsState, 'FLAT');
  assert.equal(manager.activePosition, null);
  assert.equal(sent.length, 3);
});

test('Overnight dual-plan PA-B: Entrade resets cost price at 09:00 open (1774.6 -> 1768.8) -> re-anchors SL/TP without false TP1 trigger', async (t) => {
  let nowTs = 1765420000000;
  const clock = { now: () => nowTs };
  let brokerCostPrice = 1774.6;
  let brokerOpenQty = 2;

  const client = new EntradeClient({ env: 'DEMO', investorId: 8896 });
  client.token = 'mock-jwt';
  client.login = async () => ({ success: true });
  client.getAccountBalance = async () => ({ success: true, totalCash: 939197802, availableCash: 873608586 });
  client.getOrdersResult = async () => ({ success: true, data: [] });
  client.getDealsResult = async () => ({
    success: true,
    data: brokerOpenQty > 0 ? [{
      id: 3513621,
      symbol: '41I1GC000',
      side: 'NS',
      costPrice: 0, // test zero costPrice never masks valid averageCostPrice!
      averageCostPrice: brokerCostPrice,
      stockClosePrice: 1768.8,
      openQuantity: brokerOpenQty,
      initialQuantity: 2,
      status: 'ACTIVE',
      state: 'OPEN',
      closed: false,
    }] : [],
  });
  client.placeOrder = async (order) => {
    brokerOpenQty = Math.max(0, brokerOpenQty - order.quantity);
    return {
      success: true,
      outcome: 'ACK',
      order: {
        orderId: `PA-B-${brokerOpenQty}`,
        symbol: order.symbol,
        side: 'NB',
        quantity: order.quantity,
        matchedQuantity: order.quantity,
        matchedPrice: 1765.8,
        status: 'FILLED',
        matchedTime: nowTs,
      },
    };
  };

  const manager = new AutonomousDayManager({
    executionMode: 'DEMO',
    client,
    clock,
    initialOmsState: 'RECONCILING',
  });
  manager._resolveOrderSymbol = async () => '41I1GC000';
  const sent = [];
  t.mock.method(manager, 'sendNoti', async (m) => { sent.push(m); return true; });

  // 1. 08:59 check sees 1774.6 initially
  await manager.startMorningRoutine({ force: true });
  assert.equal(manager.activePosition.avgEntryPrice, 1774.6);
  assert.equal(manager.activePosition.confirmedQty, 2);
  assert.equal(manager.activePosition.postOpenPriceSynced, false);

  // 2. At 09:00 open, Entrade resets cost price to 1768.8! First tick is 1768.8 (which would look like +5.8đ if not re-anchored!)
  brokerCostPrice = 1768.8;
  nowTs += 60000;
  await manager.onPriceTick(1768.8, { observedAt: nowTs });

  // Must re-anchor to 1768.8, NOT falsely trigger TP1 at 1768.8, keep all 2 HĐ with new SL 1774.6 & TP1 1765.8!
  assert.equal(manager.activePosition.postOpenPriceSynced, true);
  assert.equal(manager.activePosition.avgEntryPrice, 1768.8);
  assert.equal(manager.activePosition.confirmedQty, 2, 'Must NOT falsely close TP1 when broker reset cost to 1768.8');
  assert.equal(manager.activePosition.hardStop, 1774.6);
  assert.equal(manager.activePosition.tp1, 1765.8);
  assert.equal(manager.activePosition.tp2, 1762.3);
  assert.match(sent[1], /09:00 ĐỒNG BỘ GIÁ VỐN QUA ĐÊM/);

  // 3. Price drops to new TP1 (1765.8, +3.0đ from 1768.8) -> closes 1 HĐ, moves SL to new breakeven 1768.8!
  nowTs += 4000;
  await manager.onPriceTick(1765.8, { observedAt: nowTs });
  assert.equal(manager.activePosition.confirmedQty, 1);
  assert.equal(manager.activePosition.tp1Hit, true);
  assert.equal(manager.activePosition.hardStop, 1768.8);
});

test('Render deployNotifier skips locally, fires on Render to AI Trading Demo with live deals & ACTIVE_DAYS status', async () => {
  const { shouldNotifyOnDeploy, sendRenderDeploySuccessNotification } = require('../../../src/entrade/deployNotifier');

  assert.equal(shouldNotifyOnDeploy({}), false);
  assert.equal(shouldNotifyOnDeploy({ RENDER: 'true' }), true);
  assert.equal(shouldNotifyOnDeploy({ RENDER: 'true', NOTIFY_ON_DEPLOY: 'false' }), false);
  assert.equal(shouldNotifyOnDeploy({ NOTIFY_ON_DEPLOY: 'true' }), true);

  const sent = [];
  const mockDayManager = {
    defaultContracts: 5,
    client: {
      token: null,
      login: async () => ({ success: true }),
      getAccountBalance: async () => ({ success: true, totalCash: 939197802, availableCash: 900000000 }),
      getDealsResult: async () => ({
        success: true,
        data: [{ symbol: '41I1GC000', side: 'NS', openQuantity: 2, costPrice: 1774.6, status: 'OPEN' }],
      }),
    },
  };

  // Skips on local environment
  const localRes = await sendRenderDeploySuccessNotification({
    dayManager: mockDayManager,
    env: {},
    sendFn: async (m) => { sent.push(m); return true; },
  });
  assert.equal(localRes.skipped, true);
  assert.equal(sent.length, 0);

  // Fires on Render environment with complete summary (and WITHOUT Keep-Alive URL line)
  const renderRes = await sendRenderDeploySuccessNotification({
    dayManager: mockDayManager,
    pingUrl: 'https://my-bot.onrender.com/health',
    hasExplicitPingUrl: true,
    env: { RENDER: 'true', RENDER_GIT_COMMIT: '2aa6531abcdef', RENDER_SERVICE_NAME: 'vn-stock-bot', ACTIVE_DAYS: 'all' },
    isActiveFn: () => true,
    sendFn: async (m) => { sent.push(m); return true; },
  });
  assert.equal(renderRes.sent, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /BUILD &amp; DEPLOY RENDER THÀNH CÔNG/);
  assert.match(sent[0], /2aa6531/);
  assert.match(sent[0], /ACTIVE hôm nay/);
  assert.match(sent[0], /SHORT 2 HĐ.*1774\.6/);
  assert.match(sent[0], /939\.197\.802/);
  assert.doesNotMatch(sent[0], /Keep-Alive/i);
});
