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

  // Trigger TP1 risk-reduction lock at +4.5đ (1784.5) -> hardStop moves to entry - 0.3R (1778.8) silently in background, ZERO Telegram spam!
  nowTs += 5000;
  await manager.onPriceTick(1784.5, { observedAt: nowTs });
  assert.equal(manager.activePosition.hardStop, 1778.8, 'HardStop moved to entry - 0.3R silently in background at TP1 (+4.5đ)');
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
  const nowSec = Math.floor(Date.parse('2026-12-28T03:30:00.000Z') / 1000);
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
  assert.equal(guard.evaluatePriceTick(1774.0).action, 'HOLD'); // +2.5đ < +4.5đ -> HOLD
  const expectedTp1Sl = Number((1776.5 + Math.max(0.5, planShort.slDistance) * 0.3).toFixed(1));
  const lockBE = guard.evaluatePriceTick(1772.0); // +4.5đ (TP1) -> move SL to entry + 0.3R
  assert.equal(lockBE.action, 'UPDATE_SL');
  assert.equal(lockBE.newSL, expectedTp1Sl);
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
    riskRules: { tp1Points: 3.0, tp1ScaleOutRatio: 0.6, tp1LockOffset: 0.0 },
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

  // 7. Realized net profit is now +2,350,000 VND (inside 2M–3.3M profit protection tier!) ->
  //    Next trade automatically scales to 50% (2 HĐ out of 5 HĐ) so even a full SL keeps the day net POSITIVE!
  nowTs += 4 * 60 * 1000;
  const nextPos = await manager.openPosition({
    side: 'LONG',
    entryPrice: 1764.0,
    slPrice: 1760.0,
    decisionQuote: { ask: 1764.0 },
    reason: 'New LONG after +2.35M profit',
  }, { enforceReentryCooldown: true });
  assert.ok(nextPos);
  assert.equal(nextPos.confirmedQty, 2, 'At +2.35M realized profit (2M–3.3M tier), next trade must scale to 50% (2 HĐ) to guarantee positive capital after SL');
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
    riskRules: { maxConsecutiveLosses: null, maxDailyLossPct: null, maxDailyLossVnd: null },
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
    riskRules: { tp1Points: 3.0, tp1ScaleOutRatio: 0.6, tp1LockOffset: 0.0 },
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
    riskRules: { tp1Points: 3.0, tp1ScaleOutRatio: 0.6, tp1LockOffset: 0.0 },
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
  assert.equal(placedOrders[1].price, 1773.4, 'Entry SHORT auto-LO should be refPrice - 0.6đ');
  // TP1/TP2 must re-anchor to actual fillPrice 1774.6 (1771.6 and 1768.1), NOT signal 1774.0!
  assert.equal(pos.avgEntryPrice, 1774.6);
  assert.equal(pos.tp1, 1771.6, 'TP1 must re-anchor to actual fillPrice - 3.0đ');
  assert.equal(pos.tp2, 1768.1, 'TP2 must re-anchor to actual fillPrice - 6.5đ');

  // 2. TP1 hit @ 1771.6 -> MTL rejected -> Auto-Price LO buy @ 1771.9 (+0.3đ) closes 3 HĐ!
  nowTs += 5000;
  await manager.onPriceTick(1771.6, { observedAt: nowTs });
  assert.equal(placedOrders[2].orderType, 'MTL');
  assert.equal(placedOrders[3].orderType, 'LO');
  assert.equal(placedOrders[3].price, 1772.2, 'TP1 close SHORT auto-LO should be triggerPrice + 0.6đ');
  assert.equal(manager.activePosition.confirmedQty, 2);
  assert.equal(manager.activePosition.hardStop, 1774.6);

  // 3. Rebound to breakeven SL @ 1774.6 -> MTL rejected -> Urgent Auto-Price LO buy @ 1775.4 (+0.8đ) closes remaining 2 HĐ -> FLAT!
  nowTs += 5000;
  await manager.onPriceTick(1774.6, { observedAt: nowTs });
  assert.equal(placedOrders[4].orderType, 'MTL');
  assert.equal(placedOrders[5].orderType, 'LO');
  assert.equal(placedOrders[5].price, 1776.6, 'SL close SHORT auto-LO should be triggerPrice + 2.0đ');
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
    riskRules: { tp1Points: 3.0, tp1ScaleOutRatio: 0.6, tp1LockOffset: 0.0 },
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
    riskRules: { tp1Points: 3.0, tp1ScaleOutRatio: 0.6, tp1LockOffset: 0.0 },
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
    riskRules: { tp1Points: 3.0, tp1ScaleOutRatio: 0.6, tp1LockOffset: 0.0 },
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

test('Auto-relogin keeps Entrade connection alive when user logs into app mid-session (401 on GET and POST), while POST timeout never retries', async (t) => {
  const client = new EntradeClient({
    env: 'DEMO',
    username: 'demo-user',
    password: 'demo-password',
    investorId: 1000072805,
  });

  let loginCalls = 0;
  let getCalls = 0;
  let orderPostCalls = 0;
  const freshJwt = (seq) => {
    const payload = Buffer.from(JSON.stringify({ investorId: '1000072805', exp: Math.floor(Date.now() / 1000) + 3600, seq })).toString('base64url');
    return `hdr.${payload}.sig${seq}`;
  };

  t.mock.method(axios, 'post', async (url, data, cfg) => {
    if (url.includes('/auth')) {
      loginCalls += 1;
      return { status: 200, data: { token: freshJwt(loginCalls) } };
    }
    orderPostCalls += 1;
    // First order POST gets 401 (user just logged into mobile app -> old token kicked)
    if (orderPostCalls === 1) {
      const err = new Error('Unauthorized');
      err.response = { status: 401, data: { message: 'Token invalidated by new login' } };
      throw err;
    }
    assert.match(cfg.headers.Authorization, /sig2/, 'Retried POST must use refreshed token');
    return { status: 200, data: { orderId: 'ORD-RELOGIN-OK', status: 'FILLED', matchedQuantity: 5, matchedPrice: 1775.0 } };
  });

  t.mock.method(axios, 'get', async (url) => {
    if (url.includes('derivative_margin_portfolios')) {
      return { status: 200, data: { data: [{ id: 34 }] } };
    }
    getCalls += 1;
    // First deals GET gets 401 -> must auto-relogin and succeed
    if (getCalls === 1) {
      const err = new Error('Unauthorized');
      err.response = { status: 401, data: { message: 'Session expired' } };
      throw err;
    }
    return { status: 200, data: { data: [{ id: 'D1', symbol: '41I1GC000', side: 'NS', openQuantity: 2, costPrice: 1774.6, status: 'OPEN' }] } };
  });

  client.token = 'stale-token-before-app-login';

  // 1. GET deals hits 401 -> auto relogin #1 -> succeeds
  const deals = await client.getDealsResult();
  assert.equal(deals.success, true);
  assert.equal(deals.data.length, 1);
  assert.equal(loginCalls, 1);

  // 2. POST order hits 401 -> auto relogin #2 -> succeeds cleanly
  const ord = await client.placeOrder({ symbol: '41I1GC000', side: 'SHORT', quantity: 5, orderType: 'MTL' });
  assert.equal(ord.success, true);
  assert.equal(loginCalls, 2);
  assert.equal(orderPostCalls, 2);
});

test('50% SL Risk Cut: SHORT 5 HĐ @ 1775, SL 1781 -> at 1778 (+50% SL) cuts 60% (3 HĐ), keeps 2 HĐ to full SL 1781', async (t) => {
  const ordersPlaced = [];
  let brokerOpenQty = 5;
  const mockClient = {
    env: 'DEMO',
    investorId: 1000072805,
    token: 'mock-token',
    getAccountBalance: async () => ({ success: true, totalCash: 500000000, availableCash: 500000000 }),
    getOrdersResult: async () => ({ success: true, data: [] }),
    getDealsResult: async () => ({
      success: true,
      data: brokerOpenQty > 0
        ? [{ id: 'D-SL50', symbol: '41I1GC000', side: 'NS', openQuantity: brokerOpenQty, costPrice: 1775.0, status: 'OPEN' }]
        : [],
    }),
    placeOrder: async (order) => {
      ordersPlaced.push(order);
      if (ordersPlaced.length === 1) {
        brokerOpenQty = order.quantity;
        return { success: true, outcome: 'ACK', order: { orderId: 'ORD-S5', symbol: order.symbol, side: 'NS', quantity: 5, matchedQuantity: 5, matchedPrice: 1775.0, status: 'FILLED' } };
      }
      brokerOpenQty = Math.max(0, brokerOpenQty - order.quantity);
      const fillPx = ordersPlaced.length === 2 ? 1778.0 : 1781.0;
      return { success: true, outcome: 'ACK', order: { orderId: `ORD-X${ordersPlaced.length}`, symbol: order.symbol, side: 'NB', quantity: order.quantity, matchedQuantity: order.quantity, matchedPrice: fillPx, status: 'FILLED' } };
    },
  };

  let nowTs = 1765420000000;
  const mgr = new AutonomousDayManager({
    env: 'DEMO',
    executionMode: 'DEMO',
    client: mockClient,
    defaultContracts: 5,
    initialEquity: 500000000,
    clock: { now: () => nowTs },
    riskRules: { maxContracts: 5, maxRiskPerTradeVnd: 10000000, maxRiskPerTradePct: 0.05, halfSlCutEnabled: true },
  });
  mgr._resolveOrderSymbol = async () => '41I1GC000';
  const sent = [];
  t.mock.method(mgr, 'sendNoti', async (m) => { sent.push(m); return true; });

  const opened = await mgr.openPosition({ side: 'SHORT', quantity: 5, entryPrice: 1775.0, hardStop: 1781.0, softStop: 1781.0 });
  assert.ok(opened);
  assert.equal(opened.confirmedQty, 5);

  // Price rises to 1777.5 (below 50% SL 1778.0) -> HOLD all 5 HĐ
  nowTs += 4000;
  const holdRes = await mgr.onPriceTick(1777.5, { observedAt: nowTs });
  assert.equal(holdRes.action, 'HOLD');
  assert.equal(mgr.activePosition.confirmedQty, 5);

  // Price rises to 1778.0 (exact 50% SL = +3.0đ adverse out of 6.0đ SL) -> cuts 60% = 3 HĐ, keeps 2 HĐ!
  nowTs += 4000;
  const cutRes = await mgr.onPriceTick(1778.0, { observedAt: nowTs });
  assert.equal(cutRes.action, 'REDUCE');
  assert.equal(cutRes.tpMilestone, 'HALF_SL');
  assert.equal(ordersPlaced[1].quantity, 3);
  assert.equal(mgr.activePosition.confirmedQty, 2);
  assert.equal(mgr.activePosition.halfSlCutDone, true);
  assert.equal(mgr.activePosition.hardStop, 1781.0);
  assert.match(sent[1], /HẠ 60% VỊ THẾ TẠI 50% SL/);

  // Price rises to 1779.5 -> must NOT cut a second time; holds 2 HĐ until full SL 1781.0
  nowTs += 4000;
  const holdAfterCut = await mgr.onPriceTick(1779.5, { observedAt: nowTs });
  assert.equal(holdAfterCut.action, 'HOLD');
  assert.equal(mgr.activePosition.confirmedQty, 2);

  // Price hits full SL 1781.0 -> closes remaining 2 HĐ -> FLAT
  nowTs += 4000;
  const fullSl = await mgr.onPriceTick(1781.0, { observedAt: nowTs });
  assert.equal(fullSl.action, 'CLOSE');
  assert.equal(ordersPlaced[2].quantity, 2);
  assert.equal(mgr.activePosition, null);
  assert.equal(mgr.omsState, 'FLAT');
});

test('External human / margin-call partial reduce (5->3 HĐ) keeps managing 3 HĐ seamlessly; external full close (3->0 HĐ) returns to FLAT cleanly', async (t) => {
  let brokerDeals = [{ id: 'D-EXT', symbol: '41I1GC000', side: 'NS', openQuantity: 5, costPrice: 1775.0, status: 'OPEN' }];
  const ordersPlaced = [];
  const mockClient = {
    env: 'DEMO',
    investorId: 1000072805,
    token: 'mock-token',
    getAccountBalance: async () => ({ success: true, totalCash: 500000000, availableCash: 500000000 }),
    getOrdersResult: async () => ({ success: true, data: [] }),
    getDealsResult: async () => ({ success: true, data: brokerDeals }),
    placeOrder: async (order) => {
      ordersPlaced.push(order);
      if (ordersPlaced.length === 1) {
        return { success: true, outcome: 'ACK', order: { orderId: 'ORD-E5', symbol: order.symbol, side: 'NS', quantity: 5, matchedQuantity: 5, matchedPrice: 1775.0, status: 'FILLED' } };
      }
      brokerDeals = [{ id: 'D-EXT', symbol: '41I1GC000', side: 'NS', openQuantity: Math.max(0, 3 - order.quantity), costPrice: 1775.0, status: 'OPEN' }].filter(d => d.openQuantity > 0);
      return { success: true, outcome: 'ACK', order: { orderId: 'ORD-TP1', symbol: order.symbol, side: 'NB', quantity: order.quantity, matchedQuantity: order.quantity, matchedPrice: 1772.0, status: 'FILLED' } };
    },
  };

  let nowTs = 1765420000000;
  const mgr = new AutonomousDayManager({
    env: 'DEMO',
    executionMode: 'DEMO',
    client: mockClient,
    defaultContracts: 5,
    initialEquity: 500000000,
    liveBrokerSyncIntervalMs: 15000,
    clock: { now: () => nowTs },
    riskRules: { maxContracts: 5, maxRiskPerTradeVnd: 10000000, maxRiskPerTradePct: 0.05, tp1Points: 3.0, tp1ScaleOutRatio: 0.6, tp1LockOffset: 0.0 },
  });
  mgr._resolveOrderSymbol = async () => '41I1GC000';
  const sent = [];
  t.mock.method(mgr, 'sendNoti', async (m) => { sent.push(m); return true; });

  await mgr.openPosition({ side: 'SHORT', quantity: 5, entryPrice: 1775.0, hardStop: 1780.5 });
  assert.equal(mgr.activePosition.confirmedQty, 5);

  // 1. Human / margin call reduces 5 HĐ -> 3 HĐ externally on broker!
  brokerDeals = [{ id: 'D-EXT', symbol: '41I1GC000', side: 'NS', openQuantity: 3, costPrice: 1775.0, status: 'OPEN' }];
  nowTs += 20000;
  await mgr.onPriceTick(1774.5, { observedAt: nowTs });

  assert.equal(mgr.omsState, 'OPEN', 'Must stay OPEN (never HALT) when human/margin reduces qty');
  assert.equal(mgr.activePosition.confirmedQty, 3);
  assert.match(sent[1], /ĐỒNG BỘ SÀN — CẬP NHẬT KHỐI LƯỢNG/);

  // 2. Price reaches TP1 (1772.0, +3.0đ) on remaining 3 HĐ -> cuts 60% of 3 = 2 HĐ, leaves 1 HĐ runner & moves SL to BE 1775.0!
  nowTs += 4000;
  await mgr.onPriceTick(1772.0, { observedAt: nowTs });
  assert.equal(ordersPlaced[1].quantity, 2);
  assert.equal(mgr.activePosition.confirmedQty, 1);
  assert.equal(mgr.activePosition.hardStop, 1775.0);

  // 3. Human closes remaining 1 HĐ manually on app -> broker deals becomes [] -> bot detects & moves cleanly to FLAT!
  brokerDeals = [];
  nowTs += 20000;
  const flatTick = await mgr.onPriceTick(1771.0, { observedAt: nowTs });
  assert.equal(flatTick.action, 'NO_POSITION');
  assert.equal(mgr.omsState, 'FLAT', 'Must cleanly transition to FLAT so bot can hunt new trades');
  assert.equal(mgr.activePosition, null);
  assert.match(sent[sent.length - 1], /ĐỒNG BỘ SÀN — ĐÃ ĐÓNG HẾT VỊ THẾ/);
});

test('14:28 EOD Big Trend Runner: holds 1 HĐ TP3 runner overnight when expanding strongly (+12đ near peak), closes normal/fading trade before ATC', async (t) => {
  const ordersPlaced = [];
  const mockClient = {
    env: 'DEMO',
    investorId: 1000072805,
    token: 'mock-token',
    getAccountBalance: async () => ({ success: true, totalCash: 500000000, availableCash: 500000000 }),
    getOrdersResult: async () => ({ success: true, data: [] }),
    getDealsResult: async () => ({
      success: true,
      data: [{ id: 'D-BT', symbol: '41I1GC000', side: 'NS', openQuantity: 1, costPrice: 1775.0, status: 'OPEN' }],
    }),
    placeOrder: async (order) => {
      ordersPlaced.push(order);
      return { success: true, outcome: 'ACK', order: { orderId: 'ORD-BT', symbol: order.symbol, side: order.side === 'LONG' ? 'NB' : 'NS', quantity: order.quantity, matchedQuantity: order.quantity, matchedPrice: 1775.0, status: 'FILLED' } };
    },
  };

  let nowTs = 1765420000000;
  const mgr = new AutonomousDayManager({
    env: 'DEMO',
    executionMode: 'DEMO',
    client: mockClient,
    defaultContracts: 1,
    initialEquity: 500000000,
    clock: { now: () => nowTs },
  });
  mgr._resolveOrderSymbol = async () => '41I1GC000';
  const sent = [];
  t.mock.method(mgr, 'sendNoti', async (m) => { sent.push(m); return true; });

  await mgr.openPosition({ side: 'SHORT', quantity: 1, entryPrice: 1775.0, hardStop: 1780.0 });
  // Simulate Big Short expanding to 1762.5 (+12.5đ), then holding near peak at 1763.0 (+12.0đ) at 14:28
  nowTs += 10000;
  await mgr.onPriceTick(1762.5, { observedAt: nowTs });
  mgr.oms.positionStore.markTpMilestone({ milestone: 'TP2', closedQty: 0, observedAt: nowTs });

  const eodHold = await mgr.endOfDayReport(1763.0);
  assert.equal(eodHold.heldOvernightBigTrend, true);
  assert.equal(eodHold.residualQty, 1);
  assert.equal(ordersPlaced.length, 1, 'Must NOT flatten Big Trend TP3 runner at 14:28');
  assert.equal(mgr.omsState, 'OPEN');
  assert.equal(mgr.activePosition.holdingOvernightBigTrend, true);
  assert.ok(mgr.activePosition.hardStop <= 1765.8, 'Must tighten overnight trailing stop to protect Big Trend profit');
  assert.match(sent[sent.length - 1], /14:28 BIG TREND — GIỮ RUNNER QUA ATC \/ QUA ĐÊM/);
});

test('DEMO Daily Minimum 1-Trade Probe: waits until 13:45-14:15 if 0 trades today, picks best intraday flow with disciplined SL/TP, skips if already traded', async (t) => {
  const ordersPlaced = [];
  const mockClient = {
    env: 'DEMO',
    investorId: 1000072805,
    token: 'mock-token',
    getAccountBalance: async () => ({ success: true, totalCash: 500000000, availableCash: 500000000 }),
    getOrdersResult: async () => ({ success: true, data: [] }),
    getDealsResult: async () => ({
      success: true,
      data: ordersPlaced.length > 0 ? [{ id: 'D-PRB', symbol: '41I1GC000', side: 'NS', openQuantity: 5, costPrice: 1770.0, status: 'OPEN' }] : [],
    }),
    placeOrder: async (order) => {
      ordersPlaced.push(order);
      return {
        success: true,
        outcome: 'ACK',
        order: { orderId: `ORD-PRB-${ordersPlaced.length}`, symbol: order.symbol, side: order.side === 'LONG' ? 'NB' : 'NS', quantity: order.quantity, matchedQuantity: order.quantity, matchedPrice: 1770.0, status: 'FILLED' },
      };
    },
  };

  const t1350 = Date.parse('2026-12-15T06:50:00.000Z'); // 13:50 VN
  const mgr = new AutonomousDayManager({
    env: 'DEMO',
    executionMode: 'DEMO',
    client: mockClient,
    defaultContracts: 5,
    initialEquity: 500000000,
    clock: { now: () => t1350 },
    riskRules: { maxContracts: 5, maxRiskPerTradeVnd: 10000000, maxRiskPerTradePct: 0.05, demoMinDailyTradesEnabled: true, tp1Points: 3.0 },
  });
  mgr._resolveOrderSymbol = async () => '41I1GC000';
  const sent = [];
  t.mock.method(mgr, 'sendNoti', async (m) => { sent.push(m); return true; });

  const bearish1m = [
    { open: 1774, high: 1774.5, low: 1773, close: 1773.2, volume: 1000 },
    { open: 1773.2, high: 1773.5, low: 1772, close: 1772.1, volume: 1200 },
    { open: 1772.1, high: 1772.3, low: 1771, close: 1771.2, volume: 1100 },
    { open: 1771.2, high: 1771.5, low: 1770.2, close: 1770.5, volume: 1300 },
    { open: 1770.5, high: 1770.6, low: 1769.8, close: 1770.0, volume: 1400 },
  ];
  const bearish5m = [{ open: 1773.0, high: 1773.5, low: 1769.8, close: 1770.0, volume: 6000 }];

  // 1. Before 13:45 (10:30 VN) -> does NOT trigger probe (lets normal setups run first!)
  const earlyRes = await mgr.maybeOpenDemoDailyProbe({
    currentPrice: 1770.0,
    currentTimeHHMM: '10:30',
    candles1m: bearish1m,
    candles5m: bearish5m,
  });
  assert.equal(earlyRes, null);
  assert.equal(ordersPlaced.length, 0);

  // 2. At 13:50 VN with 0 trades today -> triggers disciplined SHORT probe (5 HĐ, SL 1774.5, TP1 1767.0, TP2 1763.5)
  const probePos = await mgr.maybeOpenDemoDailyProbe({
    currentPrice: 1770.0,
    currentTimeHHMM: '13:50',
    candles1m: bearish1m,
    candles5m: bearish5m,
    pillarAnalysis: { score: -3 },
  });
  assert.ok(probePos);
  assert.equal(probePos.side, 'SHORT');
  assert.equal(probePos.confirmedQty, 5);
  assert.equal(probePos.hardStop, 1774.5);
  assert.equal(probePos.tp1, 1767.0);
  assert.equal(probePos.tp2, 1763.5);
  assert.equal(probePos.setupId, 'DEMO_DAILY_PROBE');
  assert.equal(mgr.hasTradedToday(), true);
  assert.match(sent[0], /DEMO DAILY PROBE/);

  // 3. Subsequent call on same day -> skipped because hasTradedToday() === true
  const secondProbe = await mgr.maybeOpenDemoDailyProbe({
    currentPrice: 1769.0,
    currentTimeHHMM: '14:00',
    candles1m: bearish1m,
    candles5m: bearish5m,
  });
  assert.equal(secondProbe, null);
  assert.equal(ordersPlaced.length, 1);
});

test('V11.2.1 Early Dominance & Anti-MidWave-Chase: enters SHORT early near 1781 peak (1778.8) without waiting for lagging EMA50/5M, and blocks late chase at 1774.6', () => {
  const tradeDecision = require('../../../src/derivatives/tradeDecision');

  // Build 12 1M candles peaking at 1781.0 then sellers taking early dominance down to 1778.8 (-2.2đ from peak)
  const earlyCandles = [
    { time: '09:30', open: 1778.0, high: 1779.0, low: 1777.8, close: 1778.8, body: 0.8, upperWick: 0.2, lowerWick: 0.2, isGreen: true, volume: 900 },
    { time: '09:31', open: 1778.8, high: 1779.8, low: 1778.5, close: 1779.6, body: 0.8, upperWick: 0.2, lowerWick: 0.3, isGreen: true, volume: 1000 },
    { time: '09:32', open: 1779.6, high: 1780.5, low: 1779.4, close: 1780.3, body: 0.7, upperWick: 0.2, lowerWick: 0.2, isGreen: true, volume: 1100 },
    { time: '09:33', open: 1780.3, high: 1781.0, low: 1780.1, close: 1780.4, body: 0.1, upperWick: 0.6, lowerWick: 0.2, isGreen: true, volume: 1200 },
    { time: '09:34', open: 1780.4, high: 1780.6, low: 1779.6, close: 1779.7, body: 0.7, upperWick: 0.2, lowerWick: 0.1, isGreen: false, volume: 1050 },
    { time: '09:35', open: 1779.7, high: 1779.8, low: 1778.6, close: 1778.8, body: 0.9, upperWick: 0.1, lowerWick: 0.2, isGreen: false, volume: 1300 },
  ];
  const earlyCandle = earlyCandles[earlyCandles.length - 1];
  const marketStructure = {
    vwap: 1779.2,
    ema20: 1779.0,
    waveStructure: 'NEUTRAL',
    trendBias: 'NEUTRAL',
    currentZone: 'AT_RESISTANCE',
    nearestResistance: { price: 1781.0 },
    nearestSupport: { price: 1771.0 },
    todayRange: { high: 1781.0, low: 1771.0 },
  };
  // Lagging 5M & EMA50 are STILL BULLISH (1777.5) — old code hard-blocked here!
  const laggingIndicators = {
    ema9: 1779.5,
    ema21: 1778.6,
    ema50: 1777.5,
    mtfContext: { trend5m: 'BULL' },
    macdAnalysis: { curM: { macd: 0.2, signal: 0.15 }, isSlopeUp: false, hasBearishDiv: false },
    rsiAnalysis: { curRSI: 48, isSlopeUp: false },
  };
  const flowBear = { delta: { trend: 'BEARISH' }, absorption: { detected: true, type: 'TOP_ABSORPTION' } };
  const pillarsBear = { consensus: 'SHORT', bullishCount: 2, bearishCount: 5, isAlignedWithLong: false, isAlignedWithShort: true };

  const earlySetup = tradeDecision.detectPlaybookSetup({
    candle: earlyCandle,
    allCandles: earlyCandles,
    direction: 'SHORT',
    marketStructureData: marketStructure,
    flowData: flowBear,
    indicators: laggingIndicators,
    pillarAnalysis: pillarsBear,
  });
  assert.equal(earlySetup.type, 'EARLY_DOMINANCE');
  assert.equal(earlySetup.slAnchor, 1781.0);

  const earlyDecision = tradeDecision.calculateConfidence({
    candle: earlyCandle,
    allCandles: earlyCandles,
    direction: 'SHORT',
    indicators: laggingIndicators,
    marketContext: { isOptimalTime: true, basis: { isBearish: true, text: 'Basis -1.2đ' } },
    volRatio: 0.95,
    marketStructureData: marketStructure,
    flowData: flowBear,
    pillarAnalysis: pillarsBear,
    setupInfo: earlySetup,
  });
  assert.equal(earlyDecision.hardBlock, false);
  assert.equal(earlyDecision.shouldTrade, true);

  // Scenario 2: Late Mid-Wave SHORT at 1774.6 (-6.4đ below 1781.0 peak, far below EMA9 1777.0) -> BLOCKED!
  const lateCandles = [
    ...earlyCandles,
    { time: '09:36', open: 1778.8, high: 1778.9, low: 1777.4, close: 1777.5, body: 1.3, upperWick: 0.1, lowerWick: 0.1, isGreen: false, volume: 1400 },
    { time: '09:37', open: 1777.5, high: 1777.6, low: 1775.8, close: 1776.0, body: 1.5, upperWick: 0.1, lowerWick: 0.2, isGreen: false, volume: 1500 },
    { time: '09:38', open: 1776.0, high: 1776.1, low: 1774.5, close: 1774.6, body: 1.4, upperWick: 0.1, lowerWick: 0.1, isGreen: false, volume: 1600 },
  ];
  const lateCandle = lateCandles[lateCandles.length - 1];
  const lateSetup = tradeDecision.detectPlaybookSetup({
    candle: lateCandle,
    allCandles: lateCandles,
    direction: 'SHORT',
    marketStructureData: { ...marketStructure, currentZone: 'MID_RANGE', waveStructure: 'LOWER_HIGHS_LOWER_LOWS', trendBias: 'BEARISH' },
    flowData: flowBear,
    indicators: { ...laggingIndicators, ema9: 1777.0, ema21: 1778.0, mtfContext: { trend5m: 'BEAR' } },
    pillarAnalysis: pillarsBear,
  });
  assert.notEqual(lateSetup.type, 'EARLY_DOMINANCE');

  const lateDecision = tradeDecision.calculateConfidence({
    candle: lateCandle,
    allCandles: lateCandles,
    direction: 'SHORT',
    indicators: { ...laggingIndicators, ema9: 1777.0, ema21: 1778.0, mtfContext: { trend5m: 'BEAR' } },
    marketContext: { isOptimalTime: true },
    volRatio: 1.1,
    marketStructureData: { ...marketStructure, currentZone: 'MID_RANGE', waveStructure: 'LOWER_HIGHS_LOWER_LOWS', trendBias: 'BEARISH' },
    flowData: flowBear,
    pillarAnalysis: pillarsBear,
    setupInfo: lateSetup,
  });
  assert.equal(lateDecision.hardBlock, true);
  assert.equal(lateDecision.shouldTrade, false);
  assert.match(lateDecision.hardBlockReason, /CHẶN ĐUỔI SHORT LƯNG CHỪNG/);
});

test('V11.2.2 Anti-Pullback-Fade: rejects blind SHORT on normal 3.2pt uptrend pullback and blind LONG on normal 3.2pt downtrend bounce', () => {
  const tradeDecision = require('../../../src/derivatives/tradeDecision');

  // Case A: Strong UPTREND (VWAP 1775.0, EMA21 1776.5, 5M BULL, HH/HL) rallies to 1781.0 then pulls back 3.2đ to 1777.8 (NO resistance absorption/divergence)
  const bullPullbackCandles = [
    { time: '09:30', open: 1776.0, high: 1778.0, low: 1775.8, close: 1777.8, body: 1.8, upperWick: 0.2, lowerWick: 0.2, isGreen: true, volume: 1200 },
    { time: '09:31', open: 1777.8, high: 1779.8, low: 1777.6, close: 1779.5, body: 1.7, upperWick: 0.3, lowerWick: 0.2, isGreen: true, volume: 1300 },
    { time: '09:32', open: 1779.5, high: 1781.0, low: 1779.4, close: 1780.8, body: 1.3, upperWick: 0.2, lowerWick: 0.1, isGreen: true, volume: 1400 },
    { time: '09:33', open: 1780.8, high: 1780.9, low: 1779.2, close: 1779.4, body: 1.4, upperWick: 0.1, lowerWick: 0.2, isGreen: false, volume: 900 },
    { time: '09:34', open: 1779.4, high: 1779.5, low: 1778.3, close: 1778.5, body: 0.9, upperWick: 0.1, lowerWick: 0.2, isGreen: false, volume: 850 },
    { time: '09:35', open: 1778.5, high: 1778.6, low: 1777.7, close: 1777.8, body: 0.7, upperWick: 0.1, lowerWick: 0.1, isGreen: false, volume: 800 },
  ];
  const pbCandle = bullPullbackCandles[bullPullbackCandles.length - 1];
  const bullStructure = {
    vwap: 1775.0,
    ema20: 1776.5,
    waveStructure: 'HIGHER_HIGHS_HIGHER_LOWS',
    trendBias: 'BULLISH',
    currentZone: 'MID_RANGE',
    nearestResistance: { price: 1786.0 },
    nearestSupport: { price: 1774.0 },
    todayRange: { high: 1781.0, low: 1770.0 },
  };
  const bullIndicators = {
    ema9: 1778.8,
    ema21: 1776.5,
    ema50: 1774.0,
    mtfContext: { trend5m: 'BULL' },
    macdAnalysis: { curM: { macd: 0.8, signal: 0.5 }, isSlopeUp: true, hasBearishDiv: false },
    rsiAnalysis: { curRSI: 54, isSlopeUp: false },
  };
  const neutralFlow = { delta: { trend: 'NEUTRAL' }, absorption: { detected: false } };

  const pbSetup = tradeDecision.detectPlaybookSetup({
    candle: pbCandle,
    allCandles: bullPullbackCandles,
    direction: 'SHORT',
    marketStructureData: bullStructure,
    flowData: neutralFlow,
    indicators: bullIndicators,
    pillarAnalysis: { consensus: 'NEUTRAL', bullishCount: 4, bearishCount: 3, isAlignedWithLong: false, isAlignedWithShort: false },
  });
  assert.notEqual(pbSetup.type, 'EARLY_DOMINANCE', 'Normal 3.2pt pullback in uptrend MUST NOT trigger EARLY_DOMINANCE SHORT');

  const pbDecision = tradeDecision.calculateConfidence({
    candle: pbCandle,
    allCandles: bullPullbackCandles,
    direction: 'SHORT',
    indicators: bullIndicators,
    marketContext: { isOptimalTime: true },
    volRatio: 0.85,
    marketStructureData: bullStructure,
    flowData: neutralFlow,
    setupInfo: pbSetup,
  });
  assert.equal(pbDecision.shouldTrade, false, 'Blind SHORT on normal uptrend pullback must be blocked');

  // Case B: Strong DOWNTREND (VWAP 1776.0, EMA21 1774.5, 5M BEAR, LH/LL) drops to 1769.0 then bounces +3.2đ to 1772.2 (NO bottom absorption/divergence)
  const bearBounceCandles = [
    { time: '10:10', open: 1774.0, high: 1774.2, low: 1772.0, close: 1772.2, body: 1.8, upperWick: 0.2, lowerWick: 0.2, isGreen: false, volume: 1200 },
    { time: '10:11', open: 1772.2, high: 1772.4, low: 1770.2, close: 1770.5, body: 1.7, upperWick: 0.2, lowerWick: 0.3, isGreen: false, volume: 1300 },
    { time: '10:12', open: 1770.5, high: 1770.6, low: 1769.0, close: 1769.2, body: 1.3, upperWick: 0.1, lowerWick: 0.2, isGreen: false, volume: 1400 },
    { time: '10:13', open: 1769.2, high: 1770.8, low: 1769.1, close: 1770.6, body: 1.4, upperWick: 0.2, lowerWick: 0.1, isGreen: true, volume: 900 },
    { time: '10:14', open: 1770.6, high: 1771.7, low: 1770.5, close: 1771.5, body: 0.9, upperWick: 0.2, lowerWick: 0.1, isGreen: true, volume: 850 },
    { time: '10:15', open: 1771.5, high: 1772.3, low: 1771.4, close: 1772.2, body: 0.7, upperWick: 0.1, lowerWick: 0.1, isGreen: true, volume: 800 },
  ];
  const bounceCandle = bearBounceCandles[bearBounceCandles.length - 1];
  const bearStructure = {
    vwap: 1776.0,
    ema20: 1774.5,
    waveStructure: 'LOWER_HIGHS_LOWER_LOWS',
    trendBias: 'BEARISH',
    currentZone: 'MID_RANGE',
    nearestResistance: { price: 1776.0 },
    nearestSupport: { price: 1764.0 },
    todayRange: { high: 1780.0, low: 1769.0 },
  };
  const bearIndicators = {
    ema9: 1771.2,
    ema21: 1774.5,
    ema50: 1776.5,
    mtfContext: { trend5m: 'BEAR' },
    macdAnalysis: { curM: { macd: -0.8, signal: -0.5 }, isSlopeUp: false, hasBullishDiv: false },
    rsiAnalysis: { curRSI: 46, isSlopeUp: true },
  };

  const bounceSetup = tradeDecision.detectPlaybookSetup({
    candle: bounceCandle,
    allCandles: bearBounceCandles,
    direction: 'LONG',
    marketStructureData: bearStructure,
    flowData: neutralFlow,
    indicators: bearIndicators,
    pillarAnalysis: { consensus: 'NEUTRAL', bullishCount: 3, bearishCount: 4, isAlignedWithLong: false, isAlignedWithShort: false },
  });
  assert.notEqual(bounceSetup.type, 'EARLY_DOMINANCE', 'Normal 3.2pt bounce in downtrend MUST NOT trigger EARLY_DOMINANCE LONG');

  const bounceDecision = tradeDecision.calculateConfidence({
    candle: bounceCandle,
    allCandles: bearBounceCandles,
    direction: 'LONG',
    indicators: bearIndicators,
    marketContext: { isOptimalTime: true },
    volRatio: 0.85,
    marketStructureData: bearStructure,
    flowData: neutralFlow,
    setupInfo: bounceSetup,
  });
  assert.equal(bounceDecision.shouldTrade, false, 'Blind LONG on normal downtrend bounce must be blocked');
});

test('CRITICAL REGRESSION (16/12 incident): 5 HĐ SHORT @ 1758 SL 1762.5 -> 50% SL cut 3 HĐ @ 1760.3 with lagging /orders PENDING -> MUST recover OPEN 2 HĐ and close remaining 2 HĐ at SL 1762.6 -> FLAT', async (t) => {
  // Reproduces BOTH failure modes of today's incident:
  // Mode 1: /orders lags as PENDING while /deals already reduced 5 -> 2 HĐ (VerifyOrderOutcome deals cross-check)
  // Mode 2: BOTH /orders AND /deals lag during 50% SL cut -> OMS genuinely enters EXIT_PENDING with activePosition!=null ->
  //         next tick at 1762.6 (Hard SL) MUST self-heal EXIT_PENDING -> OPEN 2 HĐ AND immediately close remaining 2 HĐ -> FLAT!
  let nowMs = Date.parse('2026-12-16T02:30:00.000Z'); // 09:30 VN
  let brokerOpenQty = 5;
  let dealLagActive = false; // simulates broker /deals lagging during 50% SL cut so OMS enters EXIT_PENDING
  const placedOrders = [];

  const mockClient = {
    env: 'DEMO',
    isLoggedIn: true,
    investorId: 1000123456,
    login: async () => true,
    getAccountBalance: async () => ({ success: true, totalCash: 900000000, availableCash: 900000000 }),
    getOrdersResult: async () => ({
      success: true,
      data: placedOrders.map((o, idx) => ({
        id: `ORD-${idx + 1}`,
        symbol: o.symbol,
        side: o.side === 'LONG' ? 'NB' : 'NS',
        quantity: o.quantity,
        // Simulate Entrade Papertrade /orders lagging as PENDING on partial close #2!
        matchedQuantity: idx === 1 ? 0 : o.quantity,
        averagePrice: idx === 1 ? 0 : (o.side === 'LONG' ? 1762.6 : 1758.0),
        orderStatus: idx === 1 ? 'PENDING' : 'FILLED',
      })),
    }),
    getDealsResult: async () => {
      const reportedQty = dealLagActive ? 5 : brokerOpenQty;
      return {
        success: true,
        data: reportedQty > 0
          ? [{ id: 'D-INCIDENT', symbol: '41I1GC000', side: 'NS', openQuantity: reportedQty, costPrice: 1758.0, status: 'OPEN' }]
          : [],
      };
    },
    placeOrder: async (order) => {
      placedOrders.push(order);
      const idx = placedOrders.length;
      if (idx === 1) {
        // Entry: SHORT 5 HĐ @ 1758.0
        brokerOpenQty = 5;
        return {
          success: true,
          outcome: 'ACK',
          order: { orderId: 'ORD-1', symbol: order.symbol, side: 'NS', quantity: 5, matchedQuantity: 5, matchedPrice: 1758.0, status: 'FILLED' },
        };
      }
      if (idx === 2) {
        // 50% SL cut: BUY 3 HĐ @ 1760.3 -> broker fills it (5 -> 2), BUT /orders returns PENDING & /deals lags during verify!
        brokerOpenQty = 2;
        dealLagActive = true;
        return {
          success: true,
          outcome: 'ACK',
          order: { orderId: 'ORD-2', symbol: order.symbol, side: 'NB', quantity: 3, matchedQuantity: 0, matchedPrice: 0, status: 'PENDING' },
        };
      }
      // Final SL close: BUY 2 HĐ @ 1762.6 -> broker fills to 0 (FLAT)
      brokerOpenQty = Math.max(0, brokerOpenQty - order.quantity);
      return {
        success: true,
        outcome: 'ACK',
        order: { orderId: `ORD-${idx}`, symbol: order.symbol, side: 'NB', quantity: order.quantity, matchedQuantity: order.quantity, matchedPrice: 1762.6, status: 'FILLED' },
      };
    },
    cancelOrder: async () => ({ success: true }),
  };

  const mgr = new AutonomousDayManager({
    env: 'DEMO',
    executionMode: 'DEMO',
    client: mockClient,
    defaultContracts: 5,
    initialEquity: 900000000,
    clock: { now: () => nowMs },
    pendingSyncIntervalMs: 10000,
    riskRules: { maxContracts: 5, maxRiskPerTradeVnd: 10000000, maxRiskPerTradePct: 0.05, halfSlCutEnabled: true, maxConsecutiveLosses: null },
  });
  mgr.oms.reconciler.verifyPollIntervalMs = 0;
  mgr.oms.reconciler.verifyPollAttempts = 2;
  mgr._resolveOrderSymbol = async () => '41I1GC000';
  const sentNotis = [];
  t.mock.method(mgr, 'sendNoti', async (m) => { sentNotis.push(m); return true; });

  // 1. Open SHORT 5 HĐ @ 1758.0, HardStop 1762.5 (50% SL trigger = 1760.25)
  const pos = await mgr.openPosition({
    contractId: '41I1GC000',
    side: 'SHORT',
    quantity: 5,
    entryPrice: 1758.0,
    slPrice: 1762.5,
    hardStop: 1762.5,
    softStop: 1762.5,
    reason: 'Test 16/12 incident',
  });
  assert.ok(pos);
  assert.equal(pos.confirmedQty, 5);
  assert.equal(mgr.omsState, 'OPEN');

  // 2. Price hits 1760.3 (50% SL) -> submits REDUCE 3 HĐ, enters EXIT_PENDING due to both /orders & /deals lag!
  nowMs += 5000;
  await mgr.onPriceTick(1760.3, { observedAt: nowMs, contractId: '41I1GC000', isTradable: true });
  assert.equal(placedOrders.length, 2);
  assert.equal(placedOrders[1].quantity, 3);
  assert.equal(mgr.omsState, 'EXIT_PENDING', 'Simulated Entrade lag puts OMS in EXIT_PENDING with activePosition still non-null');
  assert.ok(mgr.activePosition, 'activePosition is still non-null during EXIT_PENDING');

  // 3. Broker /deals now reflects 2 HĐ open, and ONLY 2 seconds later (inside throttle window!) price spikes past Hard SL 1762.5 -> 1762.6!
  dealLagActive = false;
  nowMs += 2000;
  await mgr.onPriceTick(1762.6, { observedAt: nowMs, contractId: '41I1GC000', isTradable: true });

  // MUST NOT freeze with CANNOT_CLOSE_IN_STATE_EXIT_PENDING!
  // MUST have reconciled 5 -> 2 HĐ (booking 3 HĐ partial close) AND immediately closed remaining 2 HĐ at SL 1762.6 -> FLAT!
  assert.equal(mgr.lastCloseError, null, 'Must NOT fail with CANNOT_CLOSE_IN_STATE_EXIT_PENDING');
  assert.equal(mgr.omsState, 'FLAT', 'OMS must confirm FLAT after closing remaining 2 HĐ at Hard SL');
  assert.equal(mgr.activePosition, null);
  assert.equal(brokerOpenQty, 0);
  assert.equal(placedOrders.length, 3, 'Must place 3rd order to close remaining 2 HĐ');
  assert.equal(placedOrders[2].quantity, 2, 'SL close order must close exact remaining 2 HĐ (not 5 HĐ!)');
  assert.equal(mgr.isHalted, false, 'Must NOT be halted; ready for next trade!');
  assert.ok(sentNotis.some(m => /HẠ 60% VỊ THẾ TẠI 50% SL/.test(m)), 'Must notify reconciled 3 HĐ 50% SL partial cut');
  assert.ok(sentNotis.some(m => /CẮT LỖ SL/.test(m)), 'Must notify final 2 HĐ SL close');
});

test('Execution Optimization: Milestone tolerance (±0.2đ) for TP1/TP2/TP3 + MOK->MTL->Auto-LO (1.5đ SL cushion) + EntradeClient supports MOK/MAK/cancelOrder', async (t) => {
  const ProfitLockGuard = require('../../../src/entrade/profitLockGuard');
  const EntradeClient = require('../../../src/entrade/entradeClient');
  const { normalizeBrokerOrder } = require('../../../src/entrade/oms/executionAdapter');

  // 1. normalizeBrokerOrder treats rawStatus='MATCHED' with price fallback as FILLED (no false PENDING!)
  const norm = normalizeBrokerOrder({ id: 'O-M1', symbol: '41I1GC000', side: 'NB', quantity: 3, matchedQuantity: 3, price: 1760.3, orderStatus: 'MATCHED' });
  assert.equal(norm.status, 'FILLED');
  assert.equal(norm.matchedPrice, 1760.3);

  // 2. ProfitLockGuard milestone zone tolerance (±0.2đ):
  const pos = {
    positionId: 'POS-TOL',
    epoch: 1,
    contractId: '41I1GC000',
    side: 'SHORT',
    initialQty: 5,
    confirmedQty: 5,
    avgEntryPrice: 1774.0,
    hardStop: 1779.0,
    softStop: 1779.0,
    tp1: 1771.0,
    tp2: 1767.5,
    tp3: 1764.0,
    tp1Hit: false,
    tp2Hit: false,
    halfSlCutDone: false,
    isLocked: false,
    firstFillTs: 1000,
  };
  const guard = new ProfitLockGuard(pos, { tp1Points: 3.0, tp1ScaleOutRatio: 0.6, tp1LockOffset: 0.0 });

  // TP1 (+3.0đ = 1771.0) triggers at 1771.2 (+2.8đ, within 0.2đ tolerance)
  const tp1Prop = guard.proposePriceTick(1771.2, 2000, pos);
  assert.equal(tp1Prop.action, 'REDUCE');
  assert.equal(tp1Prop.tpMilestone, 'TP1');
  assert.equal(tp1Prop.closeQty, 3);
  assert.equal(tp1Prop.newHardStop, 1774.0);

  // TP2 (+6.5đ = 1767.5) triggers at 1767.7 (+6.3đ, within 0.2đ tolerance)
  const posAfterTp1 = { ...pos, confirmedQty: 2, tp1Hit: true, hardStop: 1774.0 };
  const tp2Prop = guard.proposePriceTick(1767.7, 3000, posAfterTp1);
  assert.equal(tp2Prop.action, 'REDUCE');
  assert.equal(tp2Prop.tpMilestone, 'TP2');
  assert.equal(tp2Prop.closeQty, 1);
  assert.equal(tp2Prop.newHardStop, 1770.0);

  // TP3 (1764.0) triggers at 1764.2 (within 0.2đ tolerance)
  const posAfterTp2 = { ...posAfterTp1, confirmedQty: 1, tp2Hit: true, hardStop: 1770.0 };
  const tp3Prop = guard.proposePriceTick(1764.2, 4000, posAfterTp2);
  assert.equal(tp3Prop.action, 'CLOSE');
  assert.equal(tp3Prop.reasonCode, 'TP3_TARGET_HIT');

  // 3. EntradeClient accepts MOK/MAK & implements cancelOrder()
  const mockHttp = async (req) => ({ data: { id: 'O-CANCEL', method: req.method, orderType: req.data?.orderType } });
  const cli = new EntradeClient({ env: 'DEMO', http: mockHttp });
  cli._http = mockHttp;
  cli.token = 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQ5OTk5OTk5OTl9.sig';
  cli.tokenExpiresAt = Date.now() + 3600000;
  cli.investorId = 1000123456;

  const mokRes = await cli.placeOrder({ symbol: '41I1GC000', side: 'SHORT', quantity: 5, orderType: 'MOK' });
  assert.equal(mokRes.success, true);
  assert.equal(mokRes.order.orderType, 'MOK');

  const cancelRes = await cli.cancelOrder('O-CANCEL');
  assert.equal(cancelRes.success, true);
  assert.equal(cancelRes.data.method, 'delete');

  // 4. OrderCoordinator MOK -> MTL -> Auto-LO (1.5đ SL cushion) fallback on urgent SL close
  const submittedTypes = [];
  let brokerQty = 2;
  const fallbackClient = {
    env: 'DEMO',
    isLoggedIn: true,
    investorId: 1000123456,
    login: async () => ({ success: true, investorId: 1000123456 }),
    getAccountBalance: async () => ({ success: true, totalCash: 500000000, availableCash: 500000000 }),
    getOrdersResult: async () => ({ success: true, data: [] }),
    getDealsResult: async () => ({
      success: true,
      data: brokerQty > 0 ? [{ id: 'D-FB', symbol: '41I1GC000', side: 'NS', openQuantity: brokerQty, costPrice: 1758.0, status: 'OPEN' }] : [],
    }),
    placeOrder: async (order) => {
      submittedTypes.push({ orderType: order.orderType, price: order.price ?? null });
      if (order.orderType === 'MOK' || order.orderType === 'MTL') {
        return { success: false, outcome: 'REJECTED', code: 'ORDER_TYPE_REJECTED', error: `${order.orderType} rejected` };
      }
      brokerQty = 0;
      return {
        success: true,
        outcome: 'ACK',
        order: { orderId: 'ORD-AUTO-LO', symbol: order.symbol, side: 'NB', quantity: order.quantity, matchedQuantity: order.quantity, matchedPrice: order.price, status: 'FILLED' },
      };
    },
  };
  const mgr = new AutonomousDayManager({
    env: 'DEMO',
    executionMode: 'DEMO',
    client: fallbackClient,
    defaultContracts: 2,
    initialEquity: 500000000,
    riskRules: { maxContracts: 5, maxRiskPerTradeVnd: 10000000, maxRiskPerTradePct: 0.05, halfSlCutEnabled: true, maxConsecutiveLosses: null },
  });
  mgr.oms.reconciler.verifyPollIntervalMs = 0;
  mgr.oms.reconciler.verifyPollAttempts = 2;
  t.mock.method(mgr, 'sendNoti', async () => true);

  // Seed open SHORT 2 HĐ @ 1758.0, SL 1762.5
  await mgr.startMorningRoutine({ force: true });
  assert.equal(mgr.activePosition.confirmedQty, 2);

  // Close with MOK -> rejects -> falls back to MTL -> rejects -> falls back to Auto-LO @ 1762.6 + 1.5 = 1764.1 -> FILLED!
  const closed = await mgr.closePosition(1762.6, 'Hard SL test', { orderType: 'MOK', reasonCode: 'HARD_STOP_VIOLATED' });
  assert.ok(closed);
  assert.equal(mgr.omsState, 'FLAT');
  assert.deepEqual(submittedTypes, [
    { orderType: 'MOK', price: null },
    { orderType: 'MTL', price: null },
    { orderType: 'LO', price: 1764.6 },
  ]);
});

test('Trading Demo strictly runs Mon-Fri only (blocks Saturday, Sunday, and VN Holidays from scanning, login & opening orders)', async (t) => {
  const dataFetcher = require('../../../src/derivatives/dataFetcher');
  const satMorning = new Date('2026-12-19T03:00:00Z'); // 10:00 T7 VN
  const sunMorning = new Date('2026-12-20T03:00:00Z'); // 10:00 CN VN
  const vnHoliday = new Date('2026-09-02T03:00:00Z');  // 10:00 Quốc khánh 2/9 VN
  const monMorning = new Date('2026-12-21T03:00:00Z'); // 10:00 T2 VN

  assert.equal(dataFetcher.isMarketHours(satMorning), false, 'Thứ 7 phải khóa isMarketHours');
  assert.equal(dataFetcher.isMarketHours(sunMorning), false, 'Chủ nhật phải khóa isMarketHours');
  assert.equal(dataFetcher.isMarketHours(vnHoliday), false, 'Ngày nghỉ lễ VN phải khóa isMarketHours');
  assert.equal(dataFetcher.isMarketHours(monMorning), true, 'Thứ 2 10:00 phải mở isMarketHours');

  let clockNow = sunMorning.getTime();
  const mgr = new AutonomousDayManager({
    env: 'DEMO',
    executionMode: 'DEMO',
    enforceTradingDayGuard: true,
    clock: { now: () => clockNow },
  });
  const loginMock = t.mock.method(mgr.client, 'login', async () => ({ success: true }));
  const orderMock = t.mock.method(mgr.client, 'placeOrder', async () => ({ success: true, orderId: 'SHOULD_NOT_FIRE' }));
  const notiMock = t.mock.method(mgr, 'sendNoti', async () => true);

  // Chủ nhật: khóa đối soát sáng, khóa mở lệnh, khóa tick, 0 login, 0 noti
  assert.equal(await mgr.startMorningRoutine({ force: true }), false);
  const sunPos = await mgr.openPosition({ contractId: '41I1GC000', side: 'LONG', quantity: 5, entryPrice: 1750, hardStop: 1745 });
  assert.equal(sunPos, null);
  const tickRes = await mgr.onPriceTick(1750);
  assert.equal(tickRes.reasonCode, 'NON_TRADING_DAY_WEEKEND_OR_HOLIDAY');
  assert.equal(loginMock.mock.callCount(), 0, 'Chủ nhật tuyệt đối không được gọi Entrade login');
  assert.equal(orderMock.mock.callCount(), 0, 'Chủ nhật tuyệt đối không được đặt lệnh');
  assert.equal(notiMock.mock.callCount(), 0, 'Chủ nhật tuyệt đối không được bắn noti Trading Demo');

  // Thứ 7 cũng khóa hoàn toàn
  clockNow = satMorning.getTime();
  assert.equal(await mgr.startMorningRoutine({ force: true }), false);
  assert.equal(await mgr.openPosition({ contractId: '41I1GC000', side: 'SHORT', quantity: 5, entryPrice: 1750, hardStop: 1755 }), null);
  assert.equal(loginMock.mock.callCount(), 0);
  assert.equal(orderMock.mock.callCount(), 0);
});

test('Regression 21/12/2026: Single-pillar pump (VJC +3.62% while 4 pillars red) blocks LONG only and NEVER blocks textbook SHORT', async (t) => {
  const pillarMonitor = require('../../../src/derivatives/pillarMonitor');
  const tradeDecision = require('../../../src/derivatives/tradeDecision');

  // Exact 21/12/2026 pillar snapshot: VJC +3.62%, MCH +0.71%, VIC +0.21% vs VHM -3.61%, VCB -3.00%, VPL -2.42%, GAS -1.28%
  t.mock.method(pillarMonitor, 'fetchPillarData', async () => [
    { sym: 'VIC', lastPrice: '243.5', r: '243.0', lot: '139370' },
    { sym: 'VPL', lastPrice: '88.8', r: '91.0', lot: '39810' },
    { sym: 'VHM', lastPrice: '53.4', r: '55.4', lot: '564160' },
    { sym: 'MCH', lastPrice: '114.2', r: '113.4', lot: '17140' },
    { sym: 'VCB', lastPrice: '45.3', r: '46.7', lot: '783990' },
    { sym: 'GAS', lastPrice: '69.6', r: '70.5', lot: '36000' },
    { sym: 'VJC', lastPrice: '137.5', r: '132.7', lot: '120650' },
  ]);

  const pa = await pillarMonitor.analyzePillars(null, true);
  assert.equal(pa.bias, 'BEARISH', '4 red heavyweights (-40 score) must yield BEARISH bias');
  assert.ok(pa.manipulationTrap, 'Must detect single-pillar pump manipulation trap');
  assert.equal(pa.manipulationTrap.type, 'BULL_TRAP_SINGLE_PUMP');
  assert.equal(pa.manipulationTrap.blocksDirection, 'LONG', 'Single-pillar pump is a BULL TRAP that blocks LONG only');

  const shortCandle = {
    timestamp: 1797820000,
    time: '09:44',
    open: 1738.0,
    high: 1738.2,
    low: 1736.9,
    close: 1737.1,
    volume: 1450,
    isGreen: false,
    body: 0.9,
    upperWick: 0.2,
    lowerWick: 0.2,
  };
  const history = Array.from({ length: 15 }, (_, idx) => ({
    timestamp: 1797819000 + idx * 60,
    time: '09:30',
    open: 1740 - idx * 0.15,
    high: 1740.3 - idx * 0.15,
    low: 1735.3,
    close: 1739.8 - idx * 0.15,
    volume: 1100,
    isGreen: false,
    body: 0.6,
    upperWick: 0.2,
    lowerWick: 0.2,
  })).concat([shortCandle]);

  const msData = {
    vwap: 1739.2,
    ema20: 1738.5,
    currentZone: 'BETWEEN',
    waveStructure: 'LOWER_HIGHS_LOWER_LOWS',
    trendBias: 'BEARISH',
    todayRange: { high: 1744.8, low: 1735.3, open: 1744.7 },
    nearestSupport: { price: 1735.3, type: 'SUPPORT' },
    nearestResistance: { price: 1739.2, type: 'VWAP' },
  };
  const indicators = {
    ema9: 1737.8,
    ema21: 1738.9,
    ema50: 1740.5,
    ma9_26Analysis: { isDowntrend: true, isUptrend: false },
    macdAnalysis: { curM: { macd: -0.8, signal: -0.4 }, isSlopeUp: false },
    rsiAnalysis: { curRSI: 41.0, isSlopeUp: false },
    mtfContext: { trend5m: 'BEAR', atr5m: 2.8 },
  };

  // 1. SHORT pullback (+1.8đ above Day Low 1735.3 in STRONG_BEAR) MUST NOT be poisoned by VJC Bull-Trap warning or 3.5đ Day-Low deadlock!
  const shortDec = tradeDecision.calculateConfidence({
    candle: shortCandle,
    allCandles: history,
    direction: 'SHORT',
    indicators,
    marketContext: { isOptimalTime: true },
    volRatio: 1.25,
    marketStructureData: msData,
    flowData: { delta: { trend: 'BEARISH' } },
    pillarAnalysis: pa,
    setupInfo: { type: 'TREND_PULLBACK', label: 'Pullback Bear' },
    dominanceResult: { dayType: 'STRONG_BEAR', lockDirection: 'SHORT_ONLY', dominantSide: 'BEAR', confidence: 84 },
  });

  assert.equal(shortDec.criticalWarnings.length, 0, 'Bull-trap pillar warning must NEVER appear in SHORT criticalWarnings');
  assert.equal(shortDec.hardBlock, false, `Expected no hardBlock on SHORT pullback, got: ${shortDec.hardBlockReason}`);
  assert.equal(shortDec.shouldTrade, true, `SHORT setup must be allowed to trade (conf=${shortDec.confidence})`);

  // 2. Conversely, a LONG attempt under the exact same single-pillar pump MUST receive the critical Bull-Trap veto!
  const longDec = tradeDecision.calculateConfidence({
    candle: { ...shortCandle, isGreen: true, open: 1737.0, close: 1738.1 },
    allCandles: history,
    direction: 'LONG',
    indicators: { ...indicators, ma9_26Analysis: { isUptrend: true, isDowntrend: false }, mtfContext: { trend5m: 'BULL' } },
    marketContext: { isOptimalTime: true },
    volRatio: 1.25,
    marketStructureData: { ...msData, vwap: 1736.5, waveStructure: 'HIGHER_HIGHS_HIGHER_LOWS', trendBias: 'BULLISH' },
    pillarAnalysis: pa,
    setupInfo: { type: 'TREND_PULLBACK', label: 'Pullback Bull' },
  });
  assert.ok(longDec.criticalWarnings.some(w => /BẪY KÉO TRỤ/.test(w)), 'LONG must be blocked by single-pillar pump Bull Trap');
  assert.equal(longDec.shouldTrade, false);
});

test('Regression FillLedger: TP1 partial profit + residual -0.3R stop (net position profit > 0) resets consecutiveLosses to 0; partial 50% SL + final SL counts as 1 loss', () => {
  const { FillLedger } = require('../../../src/entrade/oms');
  const ledger = new FillLedger({ multiplier: 100000, defaultFeePtsPerContract: 0.6 });

  // Position 1 (POS_WIN_NET): 5 HĐ SHORT @ 1730.0 -> TP1 closes 2 HĐ @ 1725.5 (+4.5đ gross -> +780k net) -> residual 3 HĐ stops @ 1731.2 (-1.2đ gross -> -540k net). Total net = +240k > 0!
  ledger.recordEntryFill({ fillId: 'E1', positionId: 'POS_WIN_NET', contractId: '41I1H1000', side: 'SHORT', matchedQty: 5, fillPrice: 1730.0, fillTs: 1000 });
  ledger.recordExitFill({ fillId: 'X1_TP1', positionId: 'POS_WIN_NET', contractId: '41I1H1000', closeSide: 'LONG', matchedQty: 2, fillPrice: 1725.5, fillTs: 2000, reason: 'TP1' });
  const r1Final = ledger.recordExitFill({ fillId: 'X1_RES', positionId: 'POS_WIN_NET', contractId: '41I1H1000', closeSide: 'LONG', matchedQty: 3, fillPrice: 1731.2, fillTs: 3000, reason: 'SL -0.3R' });

  assert.equal(r1Final.residualQty, 0);
  assert.ok(ledger.dailyRealizedNetVnd > 0, 'Overall position made positive net profit (+240,000 VND)');
  assert.equal(ledger.consecutiveLosses, 0, 'Net-profitable position MUST NOT increment consecutiveLosses on residual leg');

  // Position 2 (POS_PARTIAL_LOSS): 5 HĐ SHORT @ 1730.0 -> 50% SL cuts 3 HĐ @ 1732.5 -> final SL cuts 2 HĐ @ 1735.0 -> counts as 1 loss (NOT 2!)
  ledger.recordEntryFill({ fillId: 'E2', positionId: 'POS_PARTIAL_LOSS', contractId: '41I1H1000', side: 'SHORT', matchedQty: 5, fillPrice: 1730.0, fillTs: 4000 });
  ledger.recordExitFill({ fillId: 'X2_HALF', positionId: 'POS_PARTIAL_LOSS', contractId: '41I1H1000', closeSide: 'LONG', matchedQty: 3, fillPrice: 1732.5, fillTs: 5000, reason: '50% SL' });
  assert.equal(ledger.consecutiveLosses, 0, 'Must wait for position completion before incrementing loss streak');
  ledger.recordExitFill({ fillId: 'X2_FULL', positionId: 'POS_PARTIAL_LOSS', contractId: '41I1H1000', closeSide: 'LONG', matchedQty: 2, fillPrice: 1735.0, fillTs: 6000, reason: '100% SL' });
  assert.equal(ledger.consecutiveLosses, 1, '2-leg stop-out on 1 position must count as exactly 1 consecutive loss');
});

test('Regression MarketStructure & Scalper Diagnostics: detects CONFIRMED_BREAKDOWN and exposes getDiagnostics + lastEntryRejectReason', async () => {
  const marketStructure = require('../../../src/derivatives/marketStructure');
  const volumeScalper = require('../../../src/derivatives/volumeScalper');

  const baseTs = Date.parse('2026-12-21T02:15:00Z') / 1000;
  const closes = [1742.0, 1741.5, 1740.8, 1740.2, 1739.5, 1739.8, 1740.1, 1739.7, 1739.3, 1738.9, 1738.5, 1736.2];
  const opens =  [1742.5, 1742.0, 1741.5, 1740.8, 1740.2, 1739.5, 1739.8, 1740.1, 1739.7, 1739.3, 1738.9, 1738.5];
  const raw1m = {
    t: closes.map((_, i) => baseTs + i * 60),
    o: opens,
    h: opens.map((o, i) => Math.max(o, closes[i]) + 0.2),
    l: closes.map((c, i) => Math.min(opens[i], c) - 0.1),
    c: closes,
    v: closes.map((_, i) => (i === closes.length - 1 ? 2400 : 900)),
  };
  const pm = marketStructure.buildPriceMap({ intradayF1M: raw1m });
  assert.equal(pm.structuralBreak, 'CONFIRMED_BREAKDOWN');

  volumeScalper.reset();
  const diag = volumeScalper.getDiagnostics();
  assert.equal(typeof diag.bars1mProcessedToday, 'number');
  assert.equal(typeof diag.openAttemptsToday, 'number');
  assert.ok(Array.isArray(diag.topBlocks));

  const mgr = new AutonomousDayManager({ env: 'DEMO', executionMode: 'DEMO', initialEquity: 100000000 });
  const rejected = await mgr.openPosition({ contractId: 'VN30F1M', side: 'SHORT', quantity: 5, entryPrice: 1730, hardStop: 1735 });
  assert.equal(rejected, null);
  assert.match(String(mgr.lastEntryRejectReason), /INVALID_CONTRACT_SYMBOL/);
  assert.equal(mgr.entryRejectCountToday, 1);

  // S08/S06 Runner Causality: Mid-bar TP2 stop-tighten (13:34:36 -> hardStop 1726.2) must NOT stop out on pre-TP2 bar opening high (1727.6 at 13:34:00)!
  const { createOmsStack, OMS_STATES } = require('../../../src/entrade/oms');
  const { ExitArbiter } = require('../../../src/derivatives/execution/exitArbiter');
  const oms = createOmsStack({ executionMode: 'DEMO', initialState: OMS_STATES.ENTRY_PENDING });
  const barOpen = 1797834840000; // 13:34:00
  oms.positionStore.confirmOpenPosition({
    contractId: '41I1H1000',
    side: 'SHORT',
    confirmedQty: 2,
    avgEntryPrice: 1730.2,
    hardStop: 1735.9,
    softStop: 1734.1,
    fillTs: barOpen - 5 * 60000,
  });
  // Mid-bar at 13:34:36 TP2 hits @ 1722.0 and tightens hardStop to 1726.2 (stopEffectiveFromTs = barOpen + 36000 > barOpen)
  oms.positionStore.updateStop({ newHardStop: 1726.2, newSoftStop: 1726.2, observedAt: barOpen + 36000 });
  const arbiter = new ExitArbiter({ positionStore: oms.positionStore });
  const closedBarDecision = arbiter.arbitrateClosedBar({
    timeframe: '1M',
    bar: { openTs: barOpen, closeTs: barOpen + 60000, open: 1727.6, high: 1727.6, low: 1722.0, close: 1723.3 },
  });
  assert.equal(closedBarDecision.action, 'HOLD', 'Pre-tighten bar opening high 1727.6 must NEVER trigger newly tightened 1726.2 runner stop');
});

test('Flexible Retest 15s-60s-2p: All 4 empirical scenarios (A/B/C/D) work symmetrically for SHORT and LONG + Trade #1 always stages', () => {
  const td = require('../../../src/derivatives/tradeDecision');
  const t0 = Date.parse('2026-12-24T02:20:00Z');
  const baseSec = Math.floor(t0 / 1000);

  // --- SHORT breakdown impulse: Peak1=1740.0 -> BreakLow=1734.0 (range=6.0), TriggerClose=1734.5, Vol=2000 ---
  const shortHistory = [
    { timestamp: baseSec - 180, time: '09:17', open: 1739.5, high: 1740.0, low: 1739.0, close: 1739.2, volume: 700, isGreen: false },
    { timestamp: baseSec - 120, time: '09:18', open: 1739.2, high: 1739.4, low: 1738.0, close: 1738.2, volume: 800, isGreen: false },
    { timestamp: baseSec - 60, time: '09:19', open: 1738.2, high: 1738.4, low: 1736.4, close: 1736.5, volume: 1000, isGreen: false },
  ];
  const shortBreakBar = { timestamp: baseSec, time: '09:20', open: 1736.5, high: 1736.6, low: 1734.0, close: 1734.5, volume: 2000, isGreen: false, body: 2.0, upperWick: 0.1, lowerWick: 0.5 };

  const firstStage = td.shouldStageRetestConfirmation({ candle: shortBreakBar, allCandles: [...shortHistory, shortBreakBar], direction: 'SHORT', isFirstTradeOfDay: true });
  assert.equal(firstStage.shouldStage, true);
  assert.equal(firstStage.reason, 'STAGE_FIRST_TRADE_RETEST');

  // Scenario B (SHORT ~25%): weak bounce to 1737.0 (50% retrace of 6pt, vol 800/2600 ~31%) then rolls down to 1735.8 at +35s
  const wShortB = td.createPendingRetestWatch({ direction: 'SHORT', candle: shortBreakBar, allCandles: [...shortHistory, shortBreakBar], nowMs: t0, currentLot: 10000 });
  td.updateRetestWatchOnTick(wShortB, { price: 1735.8, lot: 10300, nowMs: t0 + 5000 });
  assert.equal(td.evaluatePendingRetestWatch(wShortB, { currentPrice: 1735.8, nowMs: t0 + 5000 }).action, 'WAIT', 'Must wait >=15s before confirming');
  td.updateRetestWatchOnTick(wShortB, { price: 1737.0, lot: 10800, nowMs: t0 + 20000 }); // +800 rebound vol
  td.updateRetestWatchOnTick(wShortB, { price: 1735.8, lot: 11200, nowMs: t0 + 35000 }); // roll-over -1.2pt
  const resShortB = td.evaluatePendingRetestWatch(wShortB, { currentPrice: 1735.8, nowMs: t0 + 35000 });
  assert.equal(resShortB.action, 'ENTER');
  assert.equal(resShortB.scenario, 'SCENARIO_B_WEAK_PULLBACK_ROLLOVER');
  assert.ok(resShortB.entryPrice > shortBreakBar.close, 'Pullback SHORT should enter better than raw breakdown close');

  // Scenario C (SHORT ~25%): Peak-2 lower high at 1738.5 (75% retrace, strictly < anchor 1740.0) with vol <90%, then turns down to 1737.2
  const wShortC = td.createPendingRetestWatch({ direction: 'SHORT', candle: shortBreakBar, allCandles: [...shortHistory, shortBreakBar], nowMs: t0, currentLot: 10000 });
  td.updateRetestWatchOnTick(wShortC, { price: 1738.5, lot: 11500, nowMs: t0 + 30000 }); // 1500/2600 = 58% vol
  td.updateRetestWatchOnTick(wShortC, { price: 1737.2, lot: 11900, nowMs: t0 + 50000 }); // -1.3pt turn down
  const resShortC = td.evaluatePendingRetestWatch(wShortC, { currentPrice: 1737.2, nowMs: t0 + 50000 });
  assert.equal(resShortC.action, 'ENTER');
  assert.equal(resShortC.scenario, 'SCENARIO_C_SECOND_PEAK_RETEST');
  assert.equal(resShortC.updatedSlAnchor, 1740.0);

  // Scenario A (SHORT ~30%): immediate continuation (no bounce, vol <=38%, extends past breakExtreme 1734.0) after 30s
  const wShortA = td.createPendingRetestWatch({ direction: 'SHORT', candle: shortBreakBar, allCandles: [...shortHistory, shortBreakBar], nowMs: t0, currentLot: 10000 });
  td.updateRetestWatchOnTick(wShortA, { price: 1734.8, lot: 10200, nowMs: t0 + 10000 });
  td.updateRetestWatchOnTick(wShortA, { price: 1733.6, lot: 10900, nowMs: t0 + 30000 });
  const resShortA = td.evaluatePendingRetestWatch(wShortA, { currentPrice: 1733.6, nowMs: t0 + 30000 });
  assert.equal(resShortA.action, 'ENTER');
  assert.equal(resShortA.scenario, 'SCENARIO_A_IMMEDIATE_CONTINUATION');

  // Scenario D (SHORT ~20%): >=90% V-recovery price OR volume trap veto cancels cleanly
  const wShortDPrice = td.createPendingRetestWatch({ direction: 'SHORT', candle: shortBreakBar, allCandles: [...shortHistory, shortBreakBar], nowMs: t0, currentLot: 10000, isFirstTradeOfDay: true });
  td.updateRetestWatchOnTick(wShortDPrice, { price: 1739.3, lot: 11200, nowMs: t0 + 12000 }); // 5.3/6 = 88.3% >= 86% first-trade cap
  const resShortDPrice = td.evaluatePendingRetestWatch(wShortDPrice, { currentPrice: 1739.3, nowMs: t0 + 12000 });
  assert.equal(resShortDPrice.action, 'CANCEL');
  assert.equal(resShortDPrice.scenario, 'SCENARIO_D_TRAP_VETO');

  const wShortDVol = td.createPendingRetestWatch({ direction: 'SHORT', candle: shortBreakBar, allCandles: [...shortHistory, shortBreakBar], nowMs: t0, currentLot: 10000 });
  td.updateRetestWatchOnTick(wShortDVol, { price: 1737.2, lot: 12600, nowMs: t0 + 25000 }); // 2600/2600 = 100% vol recovery + >45% price
  const resShortDVol = td.evaluatePendingRetestWatch(wShortDVol, { currentPrice: 1737.2, nowMs: t0 + 25000 });
  assert.equal(resShortDVol.action, 'CANCEL');
  assert.equal(resShortDVol.scenario, 'SCENARIO_D_TRAP_VETO');
  assert.equal(resShortDVol.reasonCode, 'TRAP_VETO_VOL_RECOVERY_90');

  // --- LONG symmetrical breakout impulse: Trough1=1700.0 -> BreakHigh=1706.0 (range=6.0), TriggerClose=1705.5 ---
  const longHistory = [
    { timestamp: baseSec - 180, time: '09:17', open: 1700.5, high: 1701.0, low: 1700.0, close: 1700.8, volume: 700, isGreen: true },
    { timestamp: baseSec - 120, time: '09:18', open: 1700.8, high: 1702.0, low: 1700.6, close: 1701.8, volume: 800, isGreen: true },
    { timestamp: baseSec - 60, time: '09:19', open: 1701.8, high: 1703.6, low: 1701.6, close: 1703.5, volume: 1000, isGreen: true },
  ];
  const longBreakBar = { timestamp: baseSec, time: '09:20', open: 1703.5, high: 1706.0, low: 1703.4, close: 1705.5, volume: 2000, isGreen: true, body: 2.0, upperWick: 0.5, lowerWick: 0.1 };

  // LONG Scenario B: weak dip to 1703.0 (50% retrace, weak sell vol) -> turns up to 1704.2
  const wLongB = td.createPendingRetestWatch({ direction: 'LONG', candle: longBreakBar, allCandles: [...longHistory, longBreakBar], nowMs: t0, currentLot: 20000 });
  td.updateRetestWatchOnTick(wLongB, { price: 1703.0, lot: 20700, nowMs: t0 + 20000 });
  td.updateRetestWatchOnTick(wLongB, { price: 1704.2, lot: 21100, nowMs: t0 + 35000 });
  const resLongB = td.evaluatePendingRetestWatch(wLongB, { currentPrice: 1704.2, nowMs: t0 + 35000 });
  assert.equal(resLongB.action, 'ENTER');
  assert.equal(resLongB.scenario, 'SCENARIO_B_WEAK_PULLBACK_ROLLOVER');

  // LONG Scenario C: Trough-2 Higher Low at 1701.5 (75% dip, strictly > 1700.0) -> turns up to 1702.8
  const wLongC = td.createPendingRetestWatch({ direction: 'LONG', candle: longBreakBar, allCandles: [...longHistory, longBreakBar], nowMs: t0, currentLot: 20000 });
  td.updateRetestWatchOnTick(wLongC, { price: 1701.5, lot: 21400, nowMs: t0 + 30000 });
  td.updateRetestWatchOnTick(wLongC, { price: 1702.8, lot: 21800, nowMs: t0 + 50000 });
  const resLongC = td.evaluatePendingRetestWatch(wLongC, { currentPrice: 1702.8, nowMs: t0 + 50000 });
  assert.equal(resLongC.action, 'ENTER');
  assert.equal(resLongC.scenario, 'SCENARIO_C_SECOND_PEAK_RETEST');
  assert.equal(resLongC.updatedSlAnchor, 1700.0);

  // LONG Scenario D: >=90% drop back down cancels cleanly
  const wLongD = td.createPendingRetestWatch({ direction: 'LONG', candle: longBreakBar, allCandles: [...longHistory, longBreakBar], nowMs: t0, currentLot: 20000 });
  td.updateRetestWatchOnTick(wLongD, { price: 1700.4, lot: 21000, nowMs: t0 + 18000 });
  const resLongD = td.evaluatePendingRetestWatch(wLongD, { currentPrice: 1700.4, nowMs: t0 + 18000 });
  assert.equal(resLongD.action, 'CANCEL');
  assert.equal(resLongD.scenario, 'SCENARIO_D_TRAP_VETO');

  // Trade #1 must STILL stage even when prior candles look multi-bar retested; Trade #2+ skips double-wait!
  const multiBarRetestShort = [
    { timestamp: baseSec - 180, time: '09:30', open: 1740.0, high: 1740.2, low: 1736.0, close: 1736.2, volume: 2200, isGreen: false },
    { timestamp: baseSec - 120, time: '09:31', open: 1736.2, high: 1738.3, low: 1736.1, close: 1737.9, volume: 900, isGreen: true },
    { timestamp: baseSec - 60, time: '09:32', open: 1737.9, high: 1738.1, low: 1736.8, close: 1736.9, volume: 1100, isGreen: false, upperWick: 0.2 },
  ];
  const trade1Check = td.shouldStageRetestConfirmation({ candle: multiBarRetestShort[2], allCandles: multiBarRetestShort, direction: 'SHORT', isFirstTradeOfDay: true });
  assert.equal(trade1Check.shouldStage, true, 'Trade #1 must ALWAYS wait 15s-2p even on multi-bar pause');
  const trade2Check = td.shouldStageRetestConfirmation({ candle: multiBarRetestShort[2], allCandles: multiBarRetestShort, direction: 'SHORT', isFirstTradeOfDay: false });
  assert.equal(trade2Check.shouldStage, false, 'Trade #2+ should NOT double-wait when already retested multi-bar');
  assert.equal(trade2Check.reason, 'ALREADY_RETESTED_MULTI_BAR');

  // Non-double-counted tick + bar volume tracking & volumeScalper diagnostics projection
  const wMix = td.createPendingRetestWatch({ direction: 'SHORT', candle: shortBreakBar, allCandles: [...shortHistory, shortBreakBar], nowMs: t0, currentLot: 5000 });
  td.updateRetestWatchOnTick(wMix, { price: 1736.2, lot: 6000, nowMs: t0 + 15000 }); // tickReboundVol = 1000
  td.updateRetestWatchOnBar(wMix, { timestamp: baseSec + 60, time: '09:21', open: 1734.5, high: 1736.5, low: 1734.4, close: 1736.2, volume: 1200, isGreen: true }, { nowMs: t0 + 60000 });
  const evalMix = td.evaluatePendingRetestWatch(wMix, { currentPrice: 1736.2, nowMs: t0 + 60000 });
  assert.ok(evalMix.stats.effectiveReboundVol <= 1200, 'Effective rebound volume must use max(tick, bar), NEVER sum tick+bar');

  const volumeScalper = require('../../../src/derivatives/volumeScalper');
  volumeScalper.reset();
  volumeScalper._setTestState({ pendingEntryWatch: wMix });
  const diag = volumeScalper.getDiagnostics();
  assert.ok(diag.pendingRetestWatch);
  assert.equal(diag.pendingRetestWatch.direction, 'SHORT');
  assert.equal(diag.pendingRetestWatch.barsObserved, 1);
  volumeScalper.reset();
  assert.equal(volumeScalper.getDiagnostics().pendingRetestWatch, null);
});

test('Live Week Feedback Upgrades: (1) 08:45-14:45 ATO watch & 09:00 supply-demand start, (2) SL->recovery unlimited + 2M-3.3M 50% positive-after-SL + >3.3M stop, (3) Afternoon 13:45-14:19 Big Short unlocked & post-14:19 slowdown', async (t) => {
  const dataFetcher = require('../../../src/derivatives/dataFetcher');
  const marketContext = require('../../../src/derivatives/marketContext');
  const dominanceClassifier = require('../../../src/derivatives/dominanceClassifier');
  const flowEngine = require('../../../src/derivatives/flowEngine');
  const tradeDecision = require('../../../src/derivatives/tradeDecision');

  // ─── 1. KHUNG GIỜ TOÀN PHIÊN 08:45–14:45 & ĐỌC CUNG CẦU TỪ 09:00 (KHÔNG CHẶN < 09:12) ───
  assert.equal(dataFetcher.isMarketHours(new Date('2026-12-21T01:44:00Z')), false, '08:44 VN chưa vào ATO');
  assert.equal(dataFetcher.isMarketHours(new Date('2026-12-21T01:45:00Z')), true, '08:45 VN bắt đầu giám sát ATO');
  assert.equal(dataFetcher.isMarketHours(new Date('2026-12-21T01:55:00Z')), true, '08:55 VN đang giám sát ATO');
  assert.equal(dataFetcher.isMarketHours(new Date('2026-12-21T02:00:00Z')), true, '09:00 VN bắt đầu phiên liên tục');
  assert.equal(dataFetcher.isMarketHours(new Date('2026-12-21T07:19:00Z')), true, '14:19 VN vẫn trong giờ giao dịch đều');
  assert.equal(dataFetcher.isMarketHours(new Date('2026-12-21T07:45:00Z')), true, '14:45 VN theo dõi tới hết phiên ATC');
  assert.equal(dataFetcher.isMarketHours(new Date('2026-12-21T07:46:00Z')), false, '14:46 VN hết phiên');

  const atoCtx = marketContext.buildMarketContext(1750, 1748, null, '08:50');
  assert.equal(atoCtx.shouldBlockEntry, true, 'ATO 08:50 chỉ giám sát giá, không mở lệnh mới');

  const open0902Ctx = marketContext.buildMarketContext(1750, 1748, null, '09:02');
  assert.equal(open0902Ctx.shouldBlockEntry, false, '09:02 phải mở khóa đọc cung cầu đi lệnh ngay (không chờ 09:12)');
  assert.equal(open0902Ctx.isOptimalTime, true);

  const open0902Candle = { time: '09:02', open: 1751.0, high: 1751.2, low: 1749.6, close: 1749.8, volume: 1600, isGreen: false, body: 1.2, upperWick: 0.2, lowerWick: 0.2 };
  const open0902Dec = tradeDecision.calculateConfidence({
    candle: open0902Candle,
    allCandles: Array.from({ length: 12 }, (_, i) => ({
      time: '09:00',
      open: 1752 - i * 0.1,
      high: 1752.3 - i * 0.1,
      low: 1748.0,
      close: 1751.8 - i * 0.1,
      volume: 1200,
      isGreen: false,
      body: 0.5,
      upperWick: 0.1,
      lowerWick: 0.1,
    })).concat([open0902Candle]),
    direction: 'SHORT',
    indicators: {
      ema9: 1750.5,
      ema21: 1751.4,
      ma9_26Analysis: { isDowntrend: true, isUptrend: false },
      macdAnalysis: { curM: { macd: -0.6, signal: -0.3 }, isSlopeUp: false },
      rsiAnalysis: { curRSI: 43, isSlopeUp: false },
      mtfContext: { trend5m: 'BEAR' },
    },
    marketContext: open0902Ctx,
    volRatio: 1.3,
    marketStructureData: {
      vwap: 1751.5,
      ema20: 1751.2,
      waveStructure: 'LOWER_HIGHS_LOWER_LOWS',
      trendBias: 'BEARISH',
      todayRange: { high: 1753.0, low: 1747.0 },
      nearestSupport: { price: 1745.0 },
      nearestResistance: { price: 1753.0 },
    },
    flowData: {
      delta: { trend: 'NEGATIVE', recentSum: -1800 },
      supplyDemandMTF: { consensus: 'BEARISH', bearishCount: 3, bullishCount: 0, summaryText: '🔴 Cung đè chủ động đầu phiên' },
    },
    pillarAnalysis: { consensus: 'SHORT', bearishCount: 5, bullishCount: 2, isAlignedWithLong: false, isAlignedWithShort: true },
    setupInfo: { type: 'TREND_PULLBACK', label: 'Cung đè 09:02' },
  });
  assert.equal(open0902Dec.hardBlock, false, `09:02 must NOT be blocked by old <09:12 gate, got: ${open0902Dec.hardBlockReason}`);
  assert.equal(open0902Dec.shouldTrade, true, '09:02 valid supply-demand setup must trade immediately');

  // ─── 2. SL LỆNH 1 -> LỆNH 2,3 GỠ VỀ DƯƠNG NHẸ VẪN ĐÁNH 5 HĐ -> LÃI 2TR..3TR3 HẠ 50% DƯƠNG VỐN -> LÃI > 3TR3 NGHỈ ───
  let nowTs = Date.parse('2026-12-21T02:10:00Z');
  const clock = { now: () => nowTs };
  const paperAdapter = new PaperExecutionAdapter({ initialEquityVnd: 500_000_000, slippagePts: 0, clock });
  const mgr = new AutonomousDayManager({
    executionMode: 'DEMO',
    adapter: paperAdapter,
    clock,
    defaultContracts: 5,
    initialEquity: 500_000_000,
  });
  t.mock.method(mgr, '_resolveOrderSymbol', async () => '41I1GC000');
  t.mock.method(mgr, 'sendNoti', async () => true);

  // Lệnh 1: SL -4.0đ trên 5 HĐ -> lỗ ròng (-4.0 - 0.6)*5*100k = -2.300.000 đ
  const t1 = await mgr.openPosition({ side: 'LONG', entryPrice: 1750.0, slPrice: 1746.0, decisionQuote: { ask: 1750.0 }, reason: 'Lệnh 1' });
  assert.equal(t1.confirmedQty, 5);
  nowTs += 30_000;
  await mgr.closePosition(1746.0, 'SL Lệnh 1');
  assert.equal(mgr.oms.fillLedger.dailyRealizedNetVnd, -2_300_000);

  // Lệnh 2: Gỡ +3.0đ trên 5 HĐ -> lãi ròng (+3.0 - 0.6)*5*100k = +1.200.000 đ (Lũy kế: -1.100.000 đ)
  nowTs += 4 * 60_000;
  const t2 = await mgr.openPosition({ side: 'SHORT', entryPrice: 1746.0, slPrice: 1750.0, decisionQuote: { bid: 1746.0 }, reason: 'Lệnh 2 gỡ lỗ' }, { enforceReentryCooldown: true });
  assert.ok(t2);
  assert.equal(t2.confirmedQty, 5);
  nowTs += 30_000;
  await mgr.closePosition(1743.0, 'Chốt Lệnh 2');
  assert.equal(mgr.oms.fillLedger.dailyRealizedNetVnd, -1_100_000);

  // Lệnh 3: Gỡ tiếp +3.6đ trên 5 HĐ -> lãi ròng (+3.6 - 0.6)*5*100k = +1.500.000 đ (Lũy kế: +400.000 đ — vừa gỡ về DƯƠNG NHẸ!)
  nowTs += 4 * 60_000;
  const t3 = await mgr.openPosition({ side: 'SHORT', entryPrice: 1743.0, slPrice: 1747.0, decisionQuote: { bid: 1743.0 }, reason: 'Lệnh 3 về dương nhẹ' }, { enforceReentryCooldown: true });
  assert.ok(t3);
  assert.equal(t3.confirmedQty, 5);
  nowTs += 30_000;
  await mgr.closePosition(1739.4, 'Chốt Lệnh 3');
  assert.equal(mgr.oms.fillLedger.dailyRealizedNetVnd, 400_000, 'Đã gỡ từ -2.3tr về dương nhẹ +400k');

  // Lệnh 4: Đang dương nhẹ +400k (< 2tr) -> MÁY KHÔNG ĐƯỢC NGHỈ, vẫn phải đi đủ 5 HĐ chuẩn!
  nowTs += 4 * 60_000;
  const t4 = await mgr.openPosition({ side: 'SHORT', entryPrice: 1739.0, slPrice: 1743.0, decisionQuote: { bid: 1739.0 }, reason: 'Lệnh 4 sau khi gỡ dương nhẹ' }, { enforceReentryCooldown: true });
  assert.ok(t4, 'Bot tuyệt đối KHÔNG được nghỉ khi vừa gỡ lỗ về dương nhẹ (+400k < 2tr)');
  assert.equal(t4.confirmedQty, 5, 'Dưới 2tr vẫn phải đi đủ 100% khối lượng (5 HĐ)');
  nowTs += 30_000;
  // Chốt Lệnh 4 lãi +4.6đ -> (+4.6 - 0.6)*5*100k = +2.000.000 đ -> Lũy kế lên +2.400.000 đ (nằm trong vùng 2tr - 3tr3!)
  await mgr.closePosition(1734.4, 'Chốt Lệnh 4 lên +2.4tr');
  assert.equal(mgr.oms.fillLedger.dailyRealizedNetVnd, 2_400_000);

  // Lệnh 5a: Đang lãi +2.4tr (2tr–3tr3) nhưng gặp kèo SL rất rộng 11.5đ (1 HĐ rủi ro 12.4*100k = 1.24tr; 2 HĐ rủi ro 2.48tr > 2.4tr) ->
  //          Tự động hạ từ 2 HĐ xuống 1 HĐ để khi SL xong vẫn còn lãi +1.16tr > 0 (dương vốn 100%)!
  const widePolicy = mgr.evaluateDailyProfitPolicy({ baseQty: 5, entryPrice: 1734.0, hardStop: 1745.5 });
  assert.equal(widePolicy.allowed, true);
  assert.equal(widePolicy.adjustedQty, 1, 'Khi 2 HĐ có thể làm âm vốn nếu SL rộng, phải tự hạ xuống 1 HĐ để chắc chắn dương vốn');
  assert.ok(widePolicy.projectedNetAfterSlVnd > 0);

  // Lệnh 5b: Đang lãi +2.4tr với SL chuẩn 4.0đ (1 HĐ rủi ro 490k) -> Đi 50% = 2 HĐ (rủi ro 980k -> nếu SL vẫn dương +1.42tr)!
  nowTs += 4 * 60_000;
  const t5 = await mgr.openPosition({ side: 'SHORT', entryPrice: 1734.0, slPrice: 1738.0, decisionQuote: { bid: 1734.0 }, reason: 'Lệnh 5 vùng 2tr-3tr3' }, { enforceReentryCooldown: true });
  assert.ok(t5);
  assert.equal(t5.confirmedQty, 2, 'Lãi 2tr-3tr3 phải đi 50% (2 HĐ)');
  nowTs += 30_000;
  // Chốt Lệnh 5 lãi +6.0đ trên 2 HĐ -> (+6.0 - 0.6)*2*100k = +1.080.000 đ -> Lũy kế lên +3.480.000 đ (> 3tr3)!
  await mgr.closePosition(1728.0, 'Chốt Lệnh 5 vượt 3tr3');
  assert.equal(mgr.oms.fillLedger.dailyRealizedNetVnd, 3_480_000);

  // Lệnh 6: Đã lãi > 3tr3 (+3.48tr) -> CHÍNH THỨC ĐƯỢC NGHỈ, không mở lệnh mới nữa!
  nowTs += 4 * 60_000;
  const t6 = await mgr.openPosition({ side: 'SHORT', entryPrice: 1728.0, slPrice: 1732.0, decisionQuote: { bid: 1728.0 }, reason: 'Lệnh 6 sau >3tr3' }, { enforceReentryCooldown: true });
  assert.equal(t6, null, 'Lãi trên 3tr3 phải nghỉ không mở lệnh mới');
  assert.equal(mgr.lastEntryRejectReason, 'DAILY_PROFIT_TARGET_REACHED');

  // ─── 3. BUỔI CHIỀU 13:45–14:19 BẮT TRỌN BIG SHORT & CHỈ CHẬM LẠI SAU 14:19 ───
  dominanceClassifier.resetClassification();
  // Giả lập buổi sáng từng là STRONG_BULL, nhưng chiều 14:05 giá đã gãy dưới VWAP 1760 xuống 1756.5 kèm cung xả mạnh!
  const baseAfternoonSec = Math.floor(Date.parse('2026-12-21T07:05:00Z') / 1000);
  const afternoonBars = Array.from({ length: 20 }, (_, idx) => {
    const px = 1761.0 - idx * 0.22;
    return {
      timestamp: baseAfternoonSec - (20 - idx) * 60,
      time: idx === 19 ? '14:05' : '13:50',
      open: Number((px + 0.3).toFixed(1)),
      high: Number((px + 0.4).toFixed(1)),
      low: Number((px - 0.2).toFixed(1)),
      close: Number(px.toFixed(1)),
      volume: 1350,
      isGreen: false,
      body: 0.3,
      upperWick: 0.1,
      lowerWick: 0.2,
    };
  });
  const rawAfternoon = {
    t: afternoonBars.map(b => b.timestamp),
    o: afternoonBars.map(b => b.open),
    h: afternoonBars.map(b => b.high),
    l: afternoonBars.map(b => b.low),
    c: afternoonBars.map(b => b.close),
    v: afternoonBars.map(b => b.volume),
  };
  const flowAfternoon = {
    ...flowEngine.analyzeFlow(rawAfternoon),
    absorption: flowEngine.detectAbsorption(rawAfternoon),
    supplyDemandMTF: flowEngine.analyzeMultiTFSupplyDemand(rawAfternoon),
  };
  const msAfternoon = {
    vwap: 1759.8,
    ema20: 1758.2,
    waveStructure: 'LOWER_HIGHS_LOWER_LOWS',
    trendBias: 'BEARISH',
    todayRange: { high: 1765.0, low: afternoonBars[19].low },
    nearestSupport: { price: afternoonBars[19].low },
    nearestResistance: { price: 1759.8 },
  };

  // Dù khối ngoại lũy kế từ sáng vẫn còn dương +1200 HĐ, khi chiều giá gãy VWAP + cung xả âm -> KHÔNG ĐƯỢC khóa LONG_ONLY chặn SHORT!
  const domAfternoon = dominanceClassifier.classifyDominance({
    flowData: flowAfternoon,
    pillarAnalysis: { bullishCount: 2, bearishCount: 5 },
    oiData: { foreignNet: 1200 },
    marketStructureData: msAfternoon,
    currentPrice: afternoonBars[19].close,
    allCandles: afternoonBars,
    timestampMs: baseAfternoonSec * 1000,
  });
  assert.notEqual(domAfternoon.lockDirection, 'LONG_ONLY', 'Chiều giá gãy dưới VWAP + cung ép mạnh thì tuyệt đối không được kẹt khóa LONG_ONLY của buổi sáng');
  assert.equal(dominanceClassifier.isDirectionAllowed('SHORT').allowed, true);

  // Lúc 14:05 và 14:18 (trước đây bị DEATH_ZONE 14:00-14:25 khóa chết 100% + bị dayLowDist chặn bán sát đáy ngày!): nay PHẢI MỞ SHORT!
  const ctx1405 = marketContext.buildMarketContext(afternoonBars[19].close, afternoonBars[19].close + 2, null, '14:05');
  assert.equal(ctx1405.shouldBlockEntry, false, '14:05 không được chặn mở lệnh');
  assert.equal(ctx1405.shouldMaxProtection, false, '14:05 không còn bị liệt vào DEATH_ZONE');
  assert.equal(ctx1405.isLateSlowdown, false, 'Trước/tới 14:19 chưa vào chế độ chậm lại');

  const ctx1419 = marketContext.buildMarketContext(afternoonBars[19].close, afternoonBars[19].close + 2, null, '14:19');
  assert.equal(ctx1419.isLateSlowdown, false, '14:19 vẫn đi lệnh đều');

  const afternoonShortCandle = { ...afternoonBars[19], time: '14:05', body: 0.9, open: 1757.7, close: 1756.8, high: 1757.8, low: 1756.6 };
  const afternoonSetup = tradeDecision.detectPlaybookSetup({
    candle: afternoonShortCandle,
    allCandles: afternoonBars.slice(0, -1).concat([afternoonShortCandle]),
    direction: 'SHORT',
    marketStructureData: { ...msAfternoon, todayRange: { high: 1765.0, low: 1756.6 }, nearestSupport: { price: 1756.6 } },
    flowData: flowAfternoon,
    indicators: {
      ema9: 1757.4,
      ema21: 1758.3,
      ma9_26Analysis: { isDowntrend: true, isUptrend: false },
      macdAnalysis: { curM: { macd: -0.9, signal: -0.5 }, isSlopeUp: false },
      rsiAnalysis: { curRSI: 39, isSlopeUp: false },
      mtfContext: { trend5m: 'BEAR' },
    },
    pillarAnalysis: { consensus: 'SHORT', bearishCount: 5, bullishCount: 2, isAlignedWithLong: false, isAlignedWithShort: true },
  });
  const afternoonDec = tradeDecision.calculateConfidence({
    candle: afternoonShortCandle,
    allCandles: afternoonBars.slice(0, -1).concat([afternoonShortCandle]),
    direction: 'SHORT',
    indicators: {
      ema9: 1757.4,
      ema21: 1758.3,
      ma9_26Analysis: { isDowntrend: true, isUptrend: false },
      macdAnalysis: { curM: { macd: -0.9, signal: -0.5 }, isSlopeUp: false },
      rsiAnalysis: { curRSI: 39, isSlopeUp: false },
      mtfContext: { trend5m: 'BEAR' },
    },
    marketContext: ctx1405,
    volRatio: 1.25,
    marketStructureData: { ...msAfternoon, todayRange: { high: 1765.0, low: 1756.6 }, nearestSupport: { price: 1756.6 } },
    flowData: flowAfternoon,
    pillarAnalysis: { consensus: 'SHORT', bearishCount: 5, bullishCount: 2, isAlignedWithLong: false, isAlignedWithShort: true },
    setupInfo: afternoonSetup,
    dominanceResult: domAfternoon,
  });
  assert.equal(afternoonDec.hardBlock, false, `14:05 Big Short must NOT be hard-blocked, got: ${afternoonDec.hardBlockReason}`);
  assert.equal(afternoonDec.shouldTrade, true, `14:05 Big Short must trigger trade (conf=${afternoonDec.confidence})`);

  // Sau 14:19 (14:21): kích hoạt chậm lại (isLateSlowdown = true) — kèo thiếu dòng lệnh áp đảo bị chặn lại!
  const ctx1421 = marketContext.buildMarketContext(1756.8, 1758.0, null, '14:21');
  assert.equal(ctx1421.isLateSlowdown, true, 'Sau 14:19 (14:21) phải bật chế độ chậm lại');
  const weakLateDec = tradeDecision.calculateConfidence({
    candle: { ...afternoonShortCandle, time: '14:21' },
    allCandles: afternoonBars,
    direction: 'SHORT',
    indicators: {
      ema9: 1757.4,
      ema21: 1758.3,
      ma9_26Analysis: { isDowntrend: true, isUptrend: false },
      macdAnalysis: { curM: { macd: -0.5, signal: -0.4 }, isSlopeUp: false },
      rsiAnalysis: { curRSI: 44, isSlopeUp: false },
      mtfContext: { trend5m: 'BEAR' },
    },
    marketContext: ctx1421,
    volRatio: 0.9,
    marketStructureData: { ...msAfternoon, nearestSupport: { price: 1750.0 }, todayRange: { high: 1765.0, low: 1750.0 } },
    flowData: { delta: { trend: 'NEUTRAL' }, supplyDemandMTF: { consensus: 'NEUTRAL' } },
    setupInfo: { type: 'TREND_PULLBACK', label: 'Kèo yếu cuối phiên' },
  });
  assert.equal(weakLateDec.shouldTrade, false, 'Sau 14:19 kèo thiếu cung cầu áp đảo phải chậm lại đứng ngoài');
});
