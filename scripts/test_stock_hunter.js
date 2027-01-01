/**
 * AI STOCK HUNTER - P0 & P1 Deterministic Test Suite (Master Plan V2.0 Section 24)
 * Kiểm thử toàn bộ các quy tắc sinh tử:
 * - Data & Unit Normalization (D01-D13)
 * - Exchange Calendar & T+2 Settlement (T01-T09, P01-P08)
 * - Feature Engine & Zero Look-ahead Pivots (F01-F08)
 * - Market Regime & Sector Concentration (M01-M06)
 * - Strategies, Special Watch B0-B7 & Hard Gates (S01-S18)
 * - Risk Sizing, 60M NAV, Fees/Tax & Never Lower Stop (R01-R12)
 * - Exit Guardian Priorities P0-P6 (E01-E10)
 * - Notification Formatter & Dedupe (N01-N07)
 */

const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

const sh = require('../src/stock_hunter');

let passed = 0;
let failed = 0;

function test(id, desc, fn) {
  try {
    fn();
    console.log(`✅ [PASS] ${id}: ${desc}`);
    passed++;
  } catch (err) {
    console.error(`❌ [FAIL] ${id}: ${desc} -> ${err.message}`);
    failed++;
  }
}

// Helper tạo chuỗi nến D giả lập
function makeDailyBars({ count = 70, startPrice = 20000, step = 100, volume = 1000000, startDate = '2026-08-01' } = {}) {
  const bars = [];
  let cursor = new Date(`${startDate}T14:30:00+07:00`);
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    while (cursor.getDay() === 0 || cursor.getDay() === 6) {
      cursor = new Date(cursor.getTime() + 86400000);
    }
    const open = price;
    const close = Math.max(5000, price + step);
    const high = Math.max(open, close) + 200;
    const low = Math.min(open, close) - 200;
    bars.push({
      symbol: 'DEMO',
      exchange: 'HOSE',
      timeframe: '1D',
      timestamp: Math.floor(cursor.getTime() / 1000),
      dateStr: sh.calendar.toVnComponents(cursor).dateStr,
      open,
      high,
      low,
      close,
      volume,
      matchedValueVnd: close * volume,
      final: true,
      quality: 'VALID',
    });
    price = close;
    cursor = new Date(cursor.getTime() + 86400000);
  }
  return bars;
}

console.log('═══════════════════════════════════════════════════════════════');
console.log('🧪 CHẠY TEST SUITE P0/P1/V3.1/V4.0/V5.0 — AI STOCK HUNTER v5.0');
console.log('═══════════════════════════════════════════════════════════════\n');

// ── 1. DATA & UNIT NORMALIZATION ──
test('D01', 'Chuẩn hóa giá VPS 20.0 nghìn -> 20,000 VND đúng 1 lần, lot*10 = shares, fix dấu changePct', () => {
  const q = sh.marketDataProvider.normalizeVpsQuote({
    sym: 'DEMO', lastPrice: '20.0', r: '20.5', c: '21.9', f: '19.1',
    openPrice: '20.3', highPrice: '20.4', lowPrice: '19.9', lot: '1000', changePc: '2.44',
  });
  assert.strictEqual(q.priceVnd, 20000);
  assert.strictEqual(q.volumeShares, 10000);
  assert.strictEqual(q.changePct, -2.44);
  assert.strictEqual(q.foreignNetShares, null); // D13: không gán 0 giả khi thiếu field NN
});

test('D02', 'Reject bar có OHLC sai (low > close)', () => {
  const res = sh.marketDataProvider.validateBar({ open: 20000, high: 20500, low: 20200, close: 20100, volume: 100 });
  assert.strictEqual(res.valid, false);
  assert.strictEqual(res.reason, 'INVALID_OHLC_BOUNDS');
});

test('D03', 'Deduplicate bar cùng timestamp (không cộng trùng volume)', () => {
  const ts = Math.floor(new Date('2026-11-20T14:30:00+07:00').getTime() / 1000);
  const parsed = sh.marketDataProvider.normalizeTradingViewBars('DEMO', {
    t: [ts, ts], o: [20, 20], h: [21, 21], l: [19.5, 19.5], c: [20.5, 20.6], v: [500000, 600000],
  }, '1D', 'THOUSAND_VND');
  assert.strictEqual(parsed.bars.length, 1);
  assert.strictEqual(parsed.bars[0].volume, 600000);
});

// ── 2. CALENDAR, TICK RULES & T+2 SETTLEMENT ──
test('T01-T05', 'Phân loại chính xác session HOSE ATO / Continuous / Lunch / ATC / Closed', () => {
  assert.strictEqual(sh.calendar.sessionAt('2026-11-25T09:05:00+07:00', 'HOSE'), 'ATO');
  assert.strictEqual(sh.calendar.sessionAt('2026-11-25T09:30:00+07:00', 'HOSE'), 'CONTINUOUS_AM');
  assert.strictEqual(sh.calendar.sessionAt('2026-11-25T12:00:00+07:00', 'HOSE'), 'LUNCH_BREAK');
  assert.strictEqual(sh.calendar.sessionAt('2026-11-25T14:35:00+07:00', 'HOSE'), 'ATC');
  assert.strictEqual(sh.calendar.sessionAt('2026-11-25T14:46:00+07:00', 'HOSE'), 'PUT_THROUGH_ONLY');
  assert.strictEqual(sh.calendar.sessionAt('2026-04-30T10:00:00+07:00', 'HOSE'), 'CLOSED_HOLIDAY');
});

test('P01-P03', 'Tính T+2 qua cuối tuần & ngày nghỉ lễ chính xác', () => {
  // Lịch VSDC: nghỉ 24/11. Mua 23/11 về 26/11, mua 20/11 về 25/11.
  assert.strictEqual(sh.calendar.calculateSettlementDate('2026-11-23'), '2026-11-26');
  assert.strictEqual(sh.calendar.calculateSettlementDate('2026-11-20'), '2026-11-25');
  // Mua Thứ Năm 2026-04-29 (trước lễ 30/4 & 01/5) -> nhảy qua lễ + T7/CN
  const settleHoliday = sh.calendar.calculateSettlementDate('2026-04-29');
  assert.strictEqual(settleHoliday, '2026-05-05');
});

test('TICK', 'Làm tròn bước giá HOSE (<10k:10đ, 10k-49.95k:50đ, >=50k:100đ) & HNX (100đ)', () => {
  assert.strictEqual(sh.tickRules.roundToTick(9847, 'HOSE', 'floor'), 9840);
  assert.strictEqual(sh.tickRules.roundToTick(20130, 'HOSE', 'floor'), 20100);
  assert.strictEqual(sh.tickRules.roundToTick(62380, 'HOSE', 'ceil'), 62400);
  assert.strictEqual(sh.tickRules.roundToTick(20130, 'HNX', 'floor'), 20100);
});

// ── 3. FEATURES & ZERO LOOK-AHEAD ──
test('F01-F05', 'Flat bar không chia 0; Warmup thiếu trả null; Flat series RSI = 50', () => {
  const flatM = sh.features.computeBarMetrics({ open: 20000, high: 20000, low: 20000, close: 20000, volume: 100 }, 20000);
  assert.strictEqual(flatM.flatBar, true);
  assert.strictEqual(flatM.clv, null);
  assert.strictEqual(sh.features.computeSMA([10, 20], 20), null);
  assert.strictEqual(sh.features.computeWilderRSI(Array(20).fill(20000), 14), 50);
});

test('F06-F08', 'Pivot không look-ahead (chỉ biết sau rightBars) và đếm test độc lập không trùng', () => {
  const bars = makeDailyBars({ count: 20, startPrice: 20000, step: 0 });
  bars[10].low = 18000;
  const { lows } = sh.zones.findConfirmedPivots(bars, 2, 2);
  assert.strictEqual(lows.length, 1);
  assert.strictEqual(lows[0].confirmedAtIndex, 12);
  // 10 nến liền chạm cùng vùng chỉ tính tối đa ~3 lần test độc lập (gap >= 3)
  const zones = sh.zones.clusterPriceZones([{ price: 20000 }], bars.slice(0, 10), 500, 3);
  assert(zones[0].independentTests <= 4);
});

// ── 4. MARKET REGIME & FAIL-CLOSED ──
test('D07-M06', 'Coverage < 90% hoặc thiếu benchmark -> Market UNKNOWN (fail-closed)', () => {
  const mr = sh.marketRegime.classifyMarketRegime({
    vnindexBars: makeDailyBars({ count: 30 }),
    featureList: [],
    expectedUniverseCount: 130,
  });
  assert.strictEqual(mr.regime, 'UNKNOWN');
  assert.strictEqual(mr.exposureCap, 0);
});

test('M01-M04', 'Index xanh nhưng trụ kéo -> concentrationFlag=true; PANIC block ngay không đợi hysteresis', () => {
  const vniBars = makeDailyBars({ count: 65, startPrice: 1200, step: 2 });
  const features = [];
  for (let i = 0; i < 100; i++) {
    features.push({
      symbol: `S${i}`,
      currentPrice: 20000,
      changePct: i < 20 ? 2.0 : -2.5, // chỉ 20% tăng, 80% giảm
      daily: { ma20: 21000, ma50: 21500 },
    });
  }
  const mrConc = sh.marketRegime.classifyMarketRegime({
    vnindexBars: vniBars,
    vnindexLive: { index: 1335, changePct: 0.6 },
    featureList: features,
    expectedUniverseCount: 100,
    asOf: new Date('2026-11-25T14:00:00+07:00'),
  });
  assert.strictEqual(mrConc.concentrationFlag, true);

  const mrPanic = sh.marketRegime.classifyMarketRegime({
    vnindexBars: vniBars,
    vnindexLive: { index: 1280, changePct: -2.8 },
    featureList: features,
    expectedUniverseCount: 100,
    priorRegimeState: { baseRegime: 'UPTREND_STRONG' },
    asOf: new Date('2026-11-25T14:00:00+07:00'),
  });
  assert.strictEqual(mrPanic.regime, 'PANIC');
  assert.strictEqual(mrPanic.exposureCap, 0);
});

// ── 5. STRATEGIES & SPECIAL WATCH B0-B7 ──
test('S02-S09-S10-S11-S12', 'Cấm S01 trên LH_LL; Cấm nhảy B2->B5 từ 1 nến rút chân; Bắt buộc B2->B3->B4->B5; Thủng đáy -> B7_FAILED', () => {
  // S10: 1 nến rút chân climax -> chỉ vào B2, tuyệt đối không B5
  const downBars = makeDailyBars({ count: 30, startPrice: 30000, step: -350, volume: 1000000 });
  const lastBar = downBars[downBars.length - 1];
  const featB2 = {
    symbol: 'FALL',
    currentPrice: 19500,
    daily: {
      closedCount: 30,
      closedBars: downBars,
      currentBar: { open: 19000, high: 19600, low: 17500, close: 19500, volume: 2500000 },
      currentMetrics: { clv: 0.95, lowerWickRatio: 0.71, upperWickRatio: 0.05, range: 2100, returnPct: -1.0 },
      ma20: 22000, ma50: 25000, rsi14: 24, drawdown60D: -32, low20D: 17500,
    },
  };
  const ep2 = sh.specialWatch.evaluateSpecialWatch({
    symbol: 'FALL',
    feature: featB2,
    zones: { structure: 'LH_LL', latestSwingHigh: { price: 20500 } },
    supplyDemand: { state: 'ABSORPTION_WATCH', cues: ['SELLING_CLIMAX_CANDIDATE'] },
    asOf: new Date('2026-11-20T14:00:00+07:00'),
  });
  assert.strictEqual(ep2.state, 'B2_CLIMAX_OR_SPRING');

  // S12: Phiên sau thủng đáy climaxLow 17500 -> B7_FAILED
  const epFail = sh.specialWatch.evaluateSpecialWatch({
    symbol: 'FALL',
    feature: { ...featB2, currentPrice: 17100, daily: { ...featB2.daily, currentBar: { open: 18500, high: 18600, low: 17000, close: 17100 } } },
    zones: { structure: 'LH_LL' },
    supplyDemand: { state: 'SUPPLY_PRESSURE', cues: ['SUPPLY_PRESSURE_D'] },
    priorEpisode: ep2,
    asOf: new Date('2026-11-23T14:00:00+07:00'),
  });
  assert.strictEqual(epFail.state, 'B7_FAILED');
});

// ── 6. TRADE PLAN, RISK SIZING 60M & FEES/TAX ──
test('R01-R05-R06-R07-R12', 'Tính stop chính xác, sizing lô 100 từ 60tr, chặn 1 lô giá 248k > cap 35%, PnL ròng +1% gộp', () => {
  // R12: 500 cp mua 20,000, bán 20,200 (+1% giá), phí 0.15%/chiều, thuế 0.1%
  const pnl = sh.riskEngine.calculateNetPnL({ buyPriceVnd: 20000, sellPriceVnd: 20200, qty: 500 });
  assert.strictEqual(pnl.netPnlVnd, 59750); // +0.60% ròng, KHÔNG phải +1%

  // R05: 60tr, risk 0.5% = 300k, risk/cp = 900 -> 333 -> làm tròn xuống 300 cp (kiểm tra với override 0.5%)
  const dummyCand = {
    symbol: 'DEMO',
    riskCluster: 'TECH_GROWTH',
    medianVol20: 1000000,
    tradePlan: {
      valid: true, entryWorst: 20000, stopVnd: 19200, netRiskPerShare: 900, stressedLossPerShare: 1500,
    },
  };
  const alloc = sh.riskEngine.allocatePortfolioCandidates(
    [dummyCand],
    { availableCashVnd: 60000000, positionLots: [], navPeakVnd: 60000000 },
    new Map(),
    { regime: 'UPTREND_STRONG', exposureCap: 1.0 },
    { riskPerTrade: 0.005 }
  );
  assert.strictEqual(alloc.allocated[0].recommendedQty, 300);

  // R07: 1 lô giá 248,000đ = 24.8tr > 35% của 60tr (21tr) -> NO_TRADE_SIZE
  const expensiveCand = {
    symbol: 'VIC',
    riskCluster: 'VINGROUP_ECOSYSTEM',
    medianVol20: 2000000,
    tradePlan: {
      valid: true, entryWorst: 248000, stopVnd: 240000, netRiskPerShare: 9000, stressedLossPerShare: 35000,
    },
  };
  const allocExp = sh.riskEngine.allocatePortfolioCandidates(
    [expensiveCand],
    { availableCashVnd: 60000000, positionLots: [], navPeakVnd: 60000000 },
    new Map(),
    { regime: 'UPTREND_STRONG', exposureCap: 1.0 }
  );
  assert.strictEqual(allocExp.allocated[0].allocationStatus, 'NO_TRADE_SIZE');
});

// ── 7. LEDGER T+2, NEVER LOWER STOP & EXIT GUARDIAN ──
test('R02-P01-P06-E01-E05-E08', 'Ledger T+2 locked/available, chống duplicate fill, cấm hạ stop, P1 EXIT_PENDING_LOCKED & P2 EXIT khi +1%', () => {
  const tmpLedgerPath = path.join(os.tmpdir(), `sh_test_ledger_${Date.now()}.json`);
  const ledger = new sh.LedgerService(tmpLedgerPath, 60000000);

  // Mua Thứ Hai 2026-11-23
  const buy1 = ledger.recordBuyFill({
    fillId: 'F-001',
    symbol: 'DEMO',
    qty: 500,
    priceVnd: 20000,
    stopVnd: 19200,
    buyTimestamp: new Date('2026-11-23T10:00:00+07:00'),
  });
  assert.strictEqual(buy1.ok, true);
  assert.strictEqual(buy1.lot.settleDate, '2026-11-26');

  // P06: Duplicate fill ID -> reject
  const dup = ledger.recordBuyFill({ fillId: 'F-001', symbol: 'DEMO', qty: 500, priceVnd: 20000 });
  assert.strictEqual(dup.ok, false);
  assert.strictEqual(dup.reason, 'DUPLICATE_FILL_ID');

  // R02: Cấm hạ stop xuống 19,150đ
  const lowerStop = ledger.updateLotStop(buy1.lot.lotId, 19150);
  assert.strictEqual(lowerStop.ok, false);
  assert.strictEqual(lowerStop.reason, 'NEVER_LOWER_STOP_POLICY');

  // P01 + E01: Thứ Tư 2026-11-25 giá chạm 19,150đ -> EXIT_PENDING_LOCKED (hàng chưa về!)
  const exitTue = sh.exitEngine.evaluateExitForSymbol({
    symbol: 'DEMO',
    lots: ledger.state.positionLots,
    quote: { priceVnd: 19150, lowVnd: 19150, quality: 'VALID' },
    asOf: new Date('2026-11-25T10:00:00+07:00'),
  });
  assert.strictEqual(exitTue.priority, 'P1');
  assert.strictEqual(exitTue.action, 'EXIT_PENDING_LOCKED');
  assert.strictEqual(exitTue.lockedQty, 500);

  // E05: Chiều Thứ Năm 2026-11-26 (14:00, hàng T+2 đã về), giá lãi +1% (20,200) nhưng FAILED_BREAKOUT -> P2 EXIT!
  const exitWed = sh.exitEngine.evaluateExitForSymbol({
    symbol: 'DEMO',
    lots: ledger.state.positionLots,
    quote: { priceVnd: 20200, lowVnd: 20000, quality: 'VALID' },
    supplyDemand: { state: 'SUPPLY_PRESSURE', cues: ['FAILED_BREAKOUT'] },
    asOf: new Date('2026-11-26T14:00:00+07:00'),
  });
  assert.strictEqual(exitWed.priority, 'P2');
  assert.strictEqual(exitWed.action, 'EXIT');
  assert.strictEqual(exitWed.availableQty, 500);

  try { fs.unlinkSync(tmpLedgerPath); } catch (e) { /* ignore */ }
});

// ── 8. NOTIFICATION FORMATTER ──
test('N01', 'Bản tin NO_TRADE khi không có kèo đạt chuẩn & không ép đủ ngành', () => {
  const msg = sh.notifierService.formatMainScanReport({
    asOf: '2026-11-26T14:00:00+07:00',
    session: 'CONTINUOUS_PM',
    marketRegime: {
      regime: 'DOWNTREND', liquidityLabel: 'LOW', liquidityRatio: 0.78, exposureCap: 0.2,
      vnindex: { index: 1210, changePct: -1.1, ma20: 1235 },
      breadth: { validCount: 130, expectedCount: 131, advancing: 25, declining: 95, unchanged: 10, pctAboveMA20: 22.5 },
    },
    portfolioRiskState: { navVnd: 60000000, availableCashVnd: 60000000 },
    buySignals: [],
    watchList: [],
    specialWatchList: [],
    avoidList: [],
    exitDecisions: [],
  }, '14:00');
  assert(msg.includes('KHÔNG CÓ KÈO ĐẠT CHUẨN'));
  assert(msg.includes('Xu hướng giảm'));
});

// ── 9. V2.1 UPGRADE INVARIANTS ──
test('V21-01', 'RVOL15 yêu cầu tối thiểu 15 phiên cùng khung giờ, thiếu trả null; lọc bỏ nến 15m chưa đóng', () => {
  const short15m = Array.from({ length: 12 }, (_, idx) => ({
    timeLabel: '09:30', dateStr: `2026-11-${String(idx + 1).padStart(2, '0')}`, volume: 10000, final: true, open: 20000, high: 20200, low: 19900, close: 20100,
  }));
  assert.strictEqual(sh.features.computeRVOL15(short15m, 20, 15), null);

  const full15m = Array.from({ length: 17 }, (_, idx) => ({
    timeLabel: '09:30', dateStr: `2026-10-${String(idx + 1).padStart(2, '0')}`, volume: idx === 16 ? 25000 : 10000, final: true, open: 20000, high: 20200, low: 19900, close: 20100,
  }));
  // Thêm 1 nến chưa đóng final: false ở cuối -> phải bị lọc bỏ, không làm sai RVOL15
  full15m.push({ timeLabel: '09:45', dateStr: '2026-10-18', volume: 999999, final: false, open: 20100, high: 20500, low: 20000, close: 20400 });
  assert.strictEqual(sh.features.computeRVOL15(full15m, 20, 15), 2.5);
});

test('V21-02', 'SL đã bị xuyên -> lưu stopBreached=true, giá hồi lên trên SL vẫn bắt buộc P1 EXIT + cập nhật NAV đỉnh', () => {
  const tmpPath = path.join(os.tmpdir(), `sh_v21_ledger_${Date.now()}.json`);
  const ledger = new sh.LedgerService(tmpPath, 60000000);
  const buy = ledger.recordBuyFill({
    fillId: 'V21-1', symbol: 'DEMO', qty: 500, priceVnd: 20000, stopVnd: 19200,
    buyTimestamp: new Date('2026-11-20T10:00:00+07:00'),
  });
  assert.strictEqual(buy.ok, true);

  ledger.markSymbolStopBreached('DEMO', 19100, new Date('2026-11-23T10:00:00+07:00'));
  // Giá hồi lại lên 19,500 (> SL 19,200) -> Vẫn phải bắt buộc EXIT!
  const exitRes = sh.exitEngine.evaluateExitForSymbol({
    symbol: 'DEMO',
    lots: ledger.state.positionLots,
    quote: { priceVnd: 19500, lowVnd: 19400, quality: 'VALID' },
    asOf: new Date('2026-11-25T14:00:00+07:00'),
  });
  assert.strictEqual(exitRes.priority, 'P1');
  assert.strictEqual(exitRes.action, 'EXIT');

  // NAV đỉnh cập nhật & Kill Switch khi drawdown >= 8%
  ledger.updateNavTracking(65000000, new Date('2026-11-25T14:00:00+07:00'));
  assert.strictEqual(ledger.state.navPeakVnd, 65000000);
  ledger.updateNavTracking(59000000, new Date('2026-11-25T14:15:00+07:00'));
  assert.strictEqual(ledger.state.killSwitchActive, true);

  try { fs.unlinkSync(tmpPath); } catch (e) { /* ignore */ }
});

// ── 10. V3.0 UPGRADE INVARIANTS (V30-01 .. V30-16) ──
test('V30-01', 'Universe Tier B: Midcap thanh khoản >= 25 tỷ (chưa có qualityProfile) đạt QUALITY_TIER_B, không bị A11_QUALITY_UNKNOWN', () => {
  const bars = makeDailyBars({ count: 140, startPrice: 25000, step: 20, volume: 1500000 });
  const gate = sh.universe.evaluateInstrumentGates(
    { symbol: 'FTS', sector: 'Chứng khoán', sectorCode: 'SECURITIES', exchange: 'HOSE', riskCluster: 'FINANCE_CREDIT' },
    bars,
    { priceVnd: 28000, exchange: 'HOSE', spreadPct: 0.2, isLimitDownLocked: false, quality: 'VALID' },
    { verified: false, status: 'ACTIVE', qualityScore: null, qualityCoverage: 0 }
  );
  assert.strictEqual(gate.eligibleForBuy, true);
  assert.strictEqual(gate.qualityState, 'QUALITY_TIER_B');
  assert.strictEqual(gate.qualityTier, 'TIER_B');
  const av = sh.avoidList.evaluateAvoidReasons({ symbol: 'FTS', universeGate: gate, feature: { currentPrice: 28000, daily: {} }, dataStatus: 'VALID' });
  assert.strictEqual(av, null);
});

test('V30-02', 'Universe Hard Block: HBC (WARNING) và NVL (qualityScore=45 < 65) luôn bị khóa BUY', () => {
  const bars = makeDailyBars({ count: 140, startPrice: 12000, step: 10, volume: 5000000 });
  const uni = sh.universe.buildActiveUniverse({ HBC: bars, NVL: bars, FPT: bars });
  assert.strictEqual(uni.eligibleMap.has('HBC'), false);
  assert.strictEqual(uni.eligibleMap.has('NVL'), false);
  assert.strictEqual(uni.eligibleMap.has('FPT'), true);
});

test('V30-03', 'Exit T+0 Fix P0-02: Mua 14:00 trên nến rút chân (low sáng < SL) KHÔNG bị cắt lỗ oan P1', () => {
  const lotToday = [{
    lotId: 'LOT_T0', symbol: 'DEMO', exchange: 'HOSE', qty: 300, entryPriceVnd: 20000, stopVnd: 19200,
    buyDate: '2026-11-25', buyTimestamp: '2026-11-25T14:00:00+07:00', settleDate: '2026-11-27',
  }];
  const res = sh.exitEngine.evaluateExitForSymbol({
    symbol: 'DEMO',
    lots: lotToday,
    quote: { priceVnd: 20100, lowVnd: 18900, quality: 'VALID' }, // Low buổi sáng 18.9 < SL 19.2!
    asOf: new Date('2026-11-25T14:05:00+07:00'),
  });
  assert.strictEqual(res.action, 'HOLD');
});

test('V30-04', 'Exit T+1: Sang phiên hôm sau lowVnd <= SL phải kích hoạt P1 đúng kỷ luật', () => {
  const lotPrev = [{
    lotId: 'LOT_T1', symbol: 'DEMO', exchange: 'HOSE', qty: 300, entryPriceVnd: 20000, stopVnd: 19200,
    buyDate: '2026-11-24', buyTimestamp: '2026-11-24T14:00:00+07:00', settleDate: '2026-11-26',
  }];
  const res = sh.exitEngine.evaluateExitForSymbol({
    symbol: 'DEMO',
    lots: lotPrev,
    quote: { priceVnd: 19400, lowVnd: 19150, quality: 'VALID' },
    asOf: new Date('2026-11-25T10:30:00+07:00'),
  });
  assert.strictEqual(res.priority, 'P1');
  assert.strictEqual(res.action, 'EXIT_PENDING_LOCKED');
});

test('V30-05', 'Fix P0-03 isFinalBar 15m: nến mở lúc 10:00 chưa đóng tại 10:05 (final=false), đóng tại 10:15:01 (final=true); loại ATC 14:30', () => {
  const ts1000 = Math.floor(new Date('2026-11-25T10:00:00+07:00').getTime() / 1000);
  const ts1430 = Math.floor(new Date('2026-11-25T14:30:00+07:00').getTime() / 1000);
  const raw = { t: [ts1000, ts1430], o: [20, 20.5], h: [20.5, 20.6], l: [19.9, 20.4], c: [20.4, 20.5], v: [100000, 200000] };

  const at1005 = sh.marketDataProvider.normalizeTradingViewBars('DEMO', raw, '15m', 'THOUSAND_VND', 'HOSE', 'VPS', new Date('2026-11-25T10:05:00+07:00').getTime());
  assert.strictEqual(at1005.bars.length, 1); // Nến ATC 14:30 đã bị loại
  assert.strictEqual(at1005.bars[0].final, false);

  const at1015 = sh.marketDataProvider.normalizeTradingViewBars('DEMO', raw, '15m', 'THOUSAND_VND', 'HOSE', 'VPS', new Date('2026-11-25T10:15:01+07:00').getTime());
  assert.strictEqual(at1015.bars[0].final, true);
});

test('V30-06', 'Fix P0-04 RS Date Alignment: Cổ phiếu và VNINDEX cùng giảm -3% hôm nay -> RS5/RS20 đồng bộ = 0% không lệch ngày', () => {
  const sBars = makeDailyBars({ count: 30, startPrice: 20000, step: 0, startDate: '2026-09-01' });
  const bBars = makeDailyBars({ count: 30, startPrice: 5000, step: 0, startDate: '2026-09-01' }).map(b => ({ ...b, open: 1200, high: 1210, low: 1190, close: 1200 }));
  const asOf = new Date('2026-11-25T14:00:00+07:00');
  const feat = sh.features.computeSymbolFeatures({
    symbol: 'DEMO',
    dailyBars: sBars,
    benchmarkDailyBars: bBars,
    vnindexLive: { index: 1200 * 0.97, changePct: -3.0 },
    quote: { priceVnd: 20000 * 0.97, openVnd: 20000, highVnd: 20000, lowVnd: 19400, volumeShares: 1000000, changePct: -3.0 },
    asOf,
  });
  assert.strictEqual(feat.rs5, 0);
  assert.strictEqual(feat.rs20, 0);
});

test('V30-07', 'Fix P0-05 Strategy S02 Breakout: Vượt đỉnh nhưng RVOL yếu (0.5x) KHÔNG được CONFIRMED', () => {
  const closed = makeDailyBars({ count: 30, startPrice: 20000, step: 10, volume: 1000000 });
  const max15 = Math.max(...closed.slice(-15).map(b => b.high));
  const setups = sh.strategies.evaluateStrategies({
    symbol: 'DEMO',
    feature: {
      currentPrice: max15 + 200,
      daily: {
        closedBars: closed, ma20: 20100, ma50: 19500, ma20SlopePct: 0.4, atr14: 600, rvolPartial: 0.5,
        currentBar: { open: max15, high: max15 + 250, low: max15 - 50, close: max15 + 200 },
        currentMetrics: { clv: 0.85, upperWickRatio: 0.15, returnPct: 2.0 },
      },
      m15: { rvol15: 0.6 },
    },
    zones: { structure: 'HH_HL' },
    supplyDemand: { state: 'DEMAND_CANDIDATE', cues: [] },
    marketRegime: { regime: 'UPTREND_STRONG', liquidityLabel: 'NORMAL' },
    sectorState: { state: 'LEADING' },
    asOf: new Date('2026-11-25T14:00:00+07:00'),
  });
  assert.strictEqual(setups.some(s => s.strategyId === 'S02' && s.status === 'CONFIRMED'), false);
});

test('V30-08', 'Fix P1-06 Strategy S06 Spring: Uptrend Spring mở khóa CONFIRMED kể cả khi reversalLiveEnabled=false', () => {
  const closed = makeDailyBars({ count: 30, startPrice: 20000, step: 50, volume: 1000000 });
  const setups = sh.strategies.evaluateStrategies({
    symbol: 'DEMO',
    feature: {
      currentPrice: 21500,
      daily: {
        closedBars: closed, ma20: 21000, ma50: 20200, ma20SlopePct: 0.5, atr14: 500, rsi14: 52,
        currentBar: { open: 21200, high: 21600, low: 20600, close: 21500 },
        currentMetrics: { clv: 0.90, lowerWickRatio: 0.60, returnPct: 1.2 },
      },
    },
    zones: { structure: 'HH_HL', nearestSupport: { low: 20800, center: 21000, high: 21200 } },
    supplyDemand: { state: 'DEMAND_CANDIDATE', cues: ['FAILED_BREAKDOWN_SPRING'] },
    marketRegime: { regime: 'UPTREND_STRONG', liquidityLabel: 'NORMAL' },
    asOf: new Date('2026-11-25T14:00:00+07:00'),
  });
  const s06 = setups.find(s => s.strategyId === 'S06');
  assert(s06 && s06.status === 'CONFIRMED', 'Uptrend Spring phải CONFIRMED');
});

test('V30-09', 'Fix P1-06 SpecialWatch: Đáy 2 mất 6 phiên sau B2 vẫn chuyển thành công B2->B3->B4->B5_CONFIRMED (không bị timeout 3p)', () => {
  const downBars = makeDailyBars({ count: 30, startPrice: 30000, step: -300, volume: 1000000 });
  const baseFeat = (price, low, high, rvol = 0.65) => ({
    symbol: 'BOT', currentPrice: price,
    daily: {
      closedCount: 30, closedBars: downBars, ema10: 20200, ma20: 22500, ma50: 25000, rsi14: 28, drawdown60D: -30, low20D: 18000, rvolPartial: rvol,
      currentBar: { open: price - 100, high, low, close: price, volume: 700000 },
      currentMetrics: { clv: 0.8, lowerWickRatio: 0.45, upperWickRatio: 0.1, range: high - low, returnPct: 2.0 },
    },
  });
  const ep2 = sh.specialWatch.evaluateSpecialWatch({
    symbol: 'BOT', feature: baseFeat(19500, 18000, 19800, 2.3), zones: { structure: 'LH_LL' },
    supplyDemand: { state: 'ABSORPTION_WATCH', cues: ['SELLING_CLIMAX_CANDIDATE'] },
    asOf: new Date('2026-11-12T14:00:00+07:00'),
  });
  assert.strictEqual(ep2.state, 'B2_CLIMAX_OR_SPRING');
  assert(ep2.reclaimLevel <= 20500, `reclaimLevel phải thực tế, nhận ${ep2.reclaimLevel}`);

  // 4 phiên sau (18/11): giữ trên đáy 18000 với vol cạn -> B3
  const ep3 = sh.specialWatch.evaluateSpecialWatch({
    symbol: 'BOT', feature: baseFeat(19200, 18400, 19400, 0.60), zones: { structure: 'LH_LL' },
    supplyDemand: { state: 'BALANCED', cues: [] }, priorEpisode: ep2,
    asOf: new Date('2026-11-18T14:00:00+07:00'),
  });
  assert.strictEqual(ep3.state, 'B3_STABILIZING');

  // 5 phiên sau (19/11): vượt reclaimLevel -> B4
  const ep4 = sh.specialWatch.evaluateSpecialWatch({
    symbol: 'BOT', feature: baseFeat(ep2.reclaimLevel + 200, 19000, ep2.reclaimLevel + 300, 1.4), zones: { structure: 'TRANSITION' },
    supplyDemand: { state: 'DEMAND_CANDIDATE', cues: ['SUCCESSFUL_SUPPLY_TEST'] }, priorEpisode: ep3,
    asOf: new Date('2026-11-19T14:00:00+07:00'),
  });
  assert.strictEqual(ep4.state, 'B4_RECLAIM');

  // 6 phiên sau (20/11): DEMAND_CONFIRMED -> B5_CONFIRMED!
  const ep5 = sh.specialWatch.evaluateSpecialWatch({
    symbol: 'BOT', feature: baseFeat(ep2.reclaimLevel + 500, 19600, ep2.reclaimLevel + 600, 1.6), zones: { structure: 'TRANSITION' },
    supplyDemand: { state: 'DEMAND_CONFIRMED', cues: ['DEMAND_IMPULSE_15M'] }, priorEpisode: ep4,
    asOf: new Date('2026-11-20T14:00:00+07:00'),
  });
  assert.strictEqual(ep5.state, 'B5_CONFIRMED');
});

test('V30-10', 'Smart Money Veto A12: Khối ngoại bán ròng 6 phiên liên tiếp tổng -150 tỷ -> Veto A12_FOREIGN_DUMP', () => {
  const hist = [
    { dateStr: '2026-11-16', netValVnd: -25e9 },
    { dateStr: '2026-11-17', netValVnd: -30e9 },
    { dateStr: '2026-11-18', netValVnd: -20e9 },
    { dateStr: '2026-11-19', netValVnd: -35e9 },
    { dateStr: '2026-11-20', netValVnd: -40e9 },
  ];
  const sm = sh.smartMoneyProvider.computeSmartMoneyProfile({
    symbol: 'FPT', historyRows: hist,
    quote: { foreignNetValueVnd: -30e9, matchedValueVnd: 400e9, changePct: -1.5 },
  });
  assert.strictEqual(sm.isForeignDumpVeto, true);
  assert.strictEqual(sm.consecutiveForeignSellDays, 6);
  const av = sh.avoidList.evaluateAvoidReasons({ symbol: 'FPT', feature: { currentPrice: 45000, daily: {} }, smartMoney: sm, dataStatus: 'VALID' });
  assert.strictEqual(av.primaryCode, 'A12_FOREIGN_DUMP');
});

test('V30-11', 'Macro Bridge: US Big Tech giảm -2.5% -> gắn TECH_HEADWIND và hạ nhóm TECH phiên sáng xuống WATCH', () => {
  const macro = sh.contextBridge.buildMacroContextFromReport({
    indices: [{ symbol: '.SPX', changePct: -1.6 }, { symbol: '.IXIC', changePct: -2.4 }],
    usBigTech: [{ symbol: 'NVDA', changePct: -3.2 }, { symbol: 'AAPL', changePct: -2.1 }, { symbol: 'GOOGL', changePct: -2.2 }],
  });
  assert(macro.flags.includes('MACRO_RISK_OFF'));
  assert(macro.flags.includes('TECH_HEADWIND'));
  const closed = makeDailyBars({ count: 30, startPrice: 40000, step: 100, volume: 1000000 });
  const setups = sh.strategies.evaluateStrategies({
    symbol: 'FPT', sectorCode: 'TECH',
    feature: {
      currentPrice: 43000,
      daily: {
        closedBars: closed, ma20: 42800, ma50: 41000, ma20SlopePct: 0.4, atr14: 800, rvolPartial: 1.5,
        currentBar: { open: 42600, high: 43100, low: 42500, close: 43000 },
        currentMetrics: { clv: 0.85, upperWickRatio: 0.1, returnPct: 1.5 },
      },
    },
    zones: { structure: 'HH_HL', nearestSupport: { low: 42200, center: 42600, high: 43000 } },
    supplyDemand: { state: 'DEMAND_CONFIRMED', cues: ['SUCCESSFUL_SUPPLY_TEST'] },
    marketRegime: { regime: 'UPTREND_STRONG', liquidityLabel: 'NORMAL', macroContext: macro },
    asOf: new Date('2026-11-25T10:15:00+07:00'),
  });
  assert(setups.every(s => s.status === 'WATCH'), 'Phiên sáng gặp TECH_HEADWIND phải hạ xuống WATCH');
});

test('V30-12', 'Fix P1-04 MarketRegime: vnindexLive lỗi lúc 09:30 -> liquidityRatio KHÔNG vọt 10x từ volume hôm qua', () => {
  const vniBars = makeDailyBars({ count: 65, startPrice: 1200, step: 2, volume: 800000000 });
  const feats = Array.from({ length: 100 }, (_, i) => ({
    symbol: `M${i}`, currentPrice: 20000, changePct: 0.2, daily: { ma20: 19500, ma50: 19000 },
  }));
  const mr = sh.marketRegime.classifyMarketRegime({
    vnindexBars: vniBars,
    vnindexLive: null,
    featureList: feats,
    expectedUniverseCount: 100,
    asOf: new Date('2026-11-25T09:30:00+07:00'),
  });
  assert.strictEqual(mr.liquidityRatio, null);
  assert.strictEqual(mr.liquidityLabel, 'UNKNOWN');
});

test('V30-13', 'Fix P0-06 Tiered Sizing NAV 60tr: Risk 1% (600k) định cỡ được mã VN30 giá 60,000đ (>= 200 cp) thay vì NO_TRADE_SIZE', () => {
  const bluechip = {
    symbol: 'FPT', qualityTier: 'TIER_A', riskCluster: 'TECH_GROWTH', medianVol20: 3000000, score: 86,
    tradePlan: { valid: true, entryWorst: 60000, stopVnd: 57700, netRiskPerShare: 2600, stressedLossPerShare: 8500 },
  };
  const alloc = sh.riskEngine.allocatePortfolioCandidates(
    [bluechip],
    { availableCashVnd: 60000000, positionLots: [], navPeakVnd: 60000000 },
    new Map(),
    { regime: 'UPTREND_STRONG', exposureCap: 1.0 }
  );
  assert.strictEqual(alloc.allocated[0].allocationStatus, 'APPROVED_BUY');
  assert(alloc.allocated[0].recommendedQty >= 200, `Phải mua được >= 200 cp, nhận ${alloc.allocated[0].recommendedQty}`);
});

test('V30-14', 'Ledger V3.0: Chặn lô lẻ 150cp, reset weeklyStartNavVnd sang tuần mới, syncMarkPrices giúp nâng Trailing Stop thành công', () => {
  const ledger = new sh.LedgerService(null, 60000000);
  const odd = ledger.recordBuyFill({ fillId: 'ODD1', symbol: 'VCB', qty: 150, priceVnd: 50000 });
  assert.strictEqual(odd.ok, false);
  assert.strictEqual(odd.reason, 'INVALID_LOT_SIZE_MUST_BE_MULTIPLE_OF_100');

  const buy = ledger.recordBuyFill({
    fillId: 'OK1', symbol: 'VCB', qty: 200, priceVnd: 50000, stopVnd: 48000,
    buyTimestamp: new Date('2026-11-16T10:00:00+07:00'),
  });
  assert.strictEqual(buy.ok, true);
  ledger.syncMarkPrices(new Map([['VCB', { priceVnd: 53000, quality: 'VALID' }]]));
  const upStop = ledger.updateLotStop(buy.lot.lotId, 50500);
  assert.strictEqual(upStop.ok, true);

  // Reset weekly NAV khi sang tuần ISO tiếp theo
  ledger.updateNavTracking(63000000, new Date('2026-11-23T14:00:00+07:00'));
  assert.strictEqual(ledger.state.weeklyStartNavVnd, 63000000);
});

test('V30-15', 'Exit V3.0 Partial TP1: Vị thế 400 cp khả dụng đạt TP1 (+7%) -> đề xuất chốt 50% (200 cp) + nâng SL hòa vốn +0.8%', () => {
  const lots = [{
    lotId: 'TP1_LOT', symbol: 'HPG', exchange: 'HOSE', qty: 400, entryPriceVnd: 20000, stopVnd: 19200, tpRef1: 21400,
    partialTp1Taken: false, buyDate: '2026-11-16', buyTimestamp: '2026-11-16T14:00:00+07:00', settleDate: '2026-11-18',
  }];
  const ex = sh.exitEngine.evaluateExitForSymbol({
    symbol: 'HPG', lots,
    quote: { priceVnd: 21500, lowVnd: 21000, quality: 'VALID' },
    asOf: new Date('2026-11-20T14:00:00+07:00'),
  });
  assert.strictEqual(ex.action, 'PARTIAL_TP1');
  assert.strictEqual(ex.partialSellQty, 200);
  assert(ex.proposedTrailStopVnd >= 20150, `SL khóa lãi phải >= 20150, nhận ${ex.proposedTrailStopVnd}`);
});

test('V30-16', '09:30 Early-Session Guard & Compact Buy Alert: Trước 09:45 hạ BUY xuống WATCH; formatCompactBuyAlert gọn không dump AvoidList', () => {
  const closed = makeDailyBars({ count: 30, startPrice: 20000, step: 100, volume: 1000000 });
  const setups = sh.strategies.evaluateStrategies({
    symbol: 'HPG', sectorCode: 'STEEL_MAT',
    feature: {
      currentPrice: 23000,
      daily: {
        closedBars: closed, ma20: 22800, ma50: 21000, ma20SlopePct: 0.5, atr14: 500, rvolPartial: 1.5,
        currentBar: { open: 22700, high: 23100, low: 22600, close: 23000 },
        currentMetrics: { clv: 0.85, upperWickRatio: 0.1, returnPct: 1.8 },
      },
    },
    zones: { structure: 'HH_HL', nearestSupport: { low: 22400, center: 22700, high: 23000 } },
    supplyDemand: { state: 'DEMAND_CONFIRMED', cues: ['SUCCESSFUL_SUPPLY_TEST'] },
    marketRegime: { regime: 'UPTREND_STRONG', liquidityLabel: 'NORMAL' },
    asOf: new Date('2026-11-25T09:30:00+07:00'),
  });
  assert(setups.every(s => s.status === 'WATCH' && s.reasonCodes.includes('EARLY_SESSION_NOISE_GUARD')));

  const compactMsg = sh.notifierService.formatCompactBuyAlert([{
    symbol: 'HPG', sector: 'Thép / Vật liệu', qualityTier: 'TIER_A', score: 85, criteriaPct: 90, confidence: 'HIGH',
    recommendedQty: 300, estimatedCashRequiredVnd: 6900000, riskPctOfNav: 0.9, rvolD: 1.6,
    reasonCodes: ['DAILY_HH_HL'], missingCriteria: [],
    tradePlan: { entryZone: { min: 22800, max: 23100 }, stopVnd: 22100, stopDistancePct: 4.3, tpRef1: 25000, rrNet: 1.8 },
  }], { marketRegime: { regime: 'UPTREND_STRONG', exposureCap: 1.0, vnindex: { index: 1280, changePct: 0.8 } } });
  assert(compactMsg.includes('TÍN HIỆU MUA MỚI T+'));
  assert(!compactMsg.includes('DANH SÁCH TRÁNH XA'));
});

test('V30-17', 'Adaptive Liquidity Gate: Thị trường cạn (median 20 tỷ) tự hạ ngưỡng động -> mã tốt 8-10 tỷ (hoặc MA9 > 1.15*MA20) vẫn PASS; hàng bo cung 1.5 tỷ vẫn bị chặn', () => {
  const dryCtx = {
    universeMedianVal20Vnd: 20_000_000_000,
    dynamicMinValVnd: 4_400_000_000,      // 22% của 20 tỷ
    dynamicTierBMinValVnd: 5_000_000_000, // 25% của 20 tỷ
  };
  // Mã midcap tốt thanh khoản 9 tỷ/phiên khi TT cạn -> PHẢI ĐẠT Tier B
  const bars9B = makeDailyBars({ count: 130, startPrice: 30000, step: 0, volume: 300000 }); // 30k * 300k = 9 tỷ
  const gate9B = sh.universe.evaluateInstrumentGates(
    { symbol: 'HAH', sector: 'Cảng biển', sectorCode: 'SEAPORT', exchange: 'HOSE', riskCluster: 'EXPORT_LOGISTICS' },
    bars9B,
    { priceVnd: 30000, exchange: 'HOSE', spreadPct: 0.3, isLimitDownLocked: false, quality: 'VALID' },
    { verified: false, status: 'ACTIVE', qualityScore: null, qualityCoverage: 0 },
    dryCtx
  );
  assert.strictEqual(gate9B.eligibleForBuy, true);
  assert.strictEqual(gate9B.qualityState, 'QUALITY_TIER_B');

  // Mã thanh khoản thấp 4 tỷ nhưng MA9 tăng mạnh > 1.15 * MA20 (tiền đang vào) -> PHẢI ĐẠT
  const barsRising = makeDailyBars({ count: 130, startPrice: 20000, step: 0, volume: 180000 }); // 3.6 tỷ
  for (let i = barsRising.length - 9; i < barsRising.length; i++) {
    barsRising[i].volume = 260000; // 5.2 tỷ -> MA9/MA20 > 1.25
    barsRising[i].matchedValueVnd = barsRising[i].close * barsRising[i].volume;
  }
  const gateRising = sh.universe.evaluateInstrumentGates(
    { symbol: 'PC1', sector: 'Hạ tầng', sectorCode: 'INFRASTRUCTURE', exchange: 'HOSE', riskCluster: 'PUBLIC_INVESTMENT' },
    barsRising,
    { priceVnd: 20000, exchange: 'HOSE', spreadPct: 0.3, isLimitDownLocked: false, quality: 'VALID' },
    { verified: false, status: 'ACTIVE', qualityScore: null, qualityCoverage: 0 },
    { dynamicMinValVnd: 8_000_000_000, dynamicTierBMinValVnd: 10_000_000_000 }
  );
  assert.strictEqual(gateRising.eligibleForBuy, true);

  // Mã bo cung 1.5 tỷ/phiên (< sàn 3 tỷ) -> LUÔN BỊ CHẶN U04
  const barsDead = makeDailyBars({ count: 130, startPrice: 15000, step: 0, volume: 100000 }); // 1.5 tỷ
  const gateDead = sh.universe.evaluateInstrumentGates(
    { symbol: 'DEAD', sector: 'Khác', sectorCode: 'OTHER', exchange: 'HOSE', riskCluster: 'OTHER' },
    barsDead,
    { priceVnd: 15000, exchange: 'HOSE', spreadPct: 0.5, isLimitDownLocked: false, quality: 'VALID' },
    { verified: false, status: 'ACTIVE', qualityScore: null, qualityCoverage: 0 },
    dryCtx
  );
  assert.strictEqual(gateDead.eligibleForBuy, false);
  assert(gateDead.failReasons.some(r => r.startsWith('U04_LOW_LIQUIDITY')));
});

// ═══════════════════════════════════════════════════════════════
// V4.0 PROACTIVE INFLECTION, CLASSIC PATTERNS & ADAPTIVE CATALYST TESTS (V40-01..V40-12)
// ═══════════════════════════════════════════════════════════════

test('V40-01', 'Weinstein Stage + Shakeout Classifier (100% Data-Driven): Phân tách rạch ròi Stage 2/1 Rũ bỏ vs Stage 4 Markdown (cả trên dữ liệu thật sh_cache_d.json)', () => {
  // 1) Kiểm tra synthetic symbol-agnostic: dùng tên giả AAA/BBB chứng minh không hardcode tên mã
  const upBars = makeDailyBars({ count: 65, startPrice: 20000, step: 150, volume: 1500000 });
  // Tạo 1 phiên đạp rũ -4% thủng MA9 có râu rút chân ở bar -2, sau đó bar cuối lấy lại MA9
  const lastIdx = upBars.length - 1;
  upBars[lastIdx - 1] = {
    ...upBars[lastIdx - 1],
    open: 29400, high: 29500, low: 27800, close: 28600, volume: 2400000, matchedValueVnd: 28600 * 2400000,
  };
  upBars[lastIdx] = {
    ...upBars[lastIdx],
    open: 28700, high: 29700, low: 28600, close: 29600, volume: 2200000, matchedValueVnd: 29600 * 2200000,
  };
  const benchFlat = makeDailyBars({ count: 65, startPrice: 1200, step: 0, volume: 10000000 }).map(b => ({ ...b, open: 1200, high: 1205, low: 1195, close: 1200 }));
  const featUp = sh.features.computeSymbolFeatures({
    symbol: 'AAA', dailyBars: upBars, benchmarkDailyBars: benchFlat,
    quote: { priceVnd: 29600, avgVnd: 29100, openVnd: 28700, highVnd: 29700, lowVnd: 28600, refPriceVnd: 28600, volumeShares: 2200000, changePct: 3.5, quality: 'VALID' },
  });
  const obUp = sh.orderbookTape.analyzeOrderbookTape({
    quote: { priceVnd: 29600, avgVnd: 29100, lowVnd: 28600, quality: 'VALID' },
    feature: featUp,
  });
  const shkUp = sh.shakeoutClassifier.classifyDropOrShakeout({ feature: featUp, orderbook: obUp });
  assert.strictEqual(shkUp.stage, 'STAGE_2_ADVANCE');
  assert.strictEqual(shkUp.verdict, 'CONFIRMED_SHAKEOUT_RECLAIM');
  assert(shkUp.shakeoutScore >= 65, `Shakeout score phải >= 65, nhận ${shkUp.shakeoutScore}`);

  // Stage 4 downtrend cắm đầu
  const downBars = makeDailyBars({ count: 65, startPrice: 40000, step: -320, volume: 1500000 });
  const dLast = downBars.length - 1;
  downBars[dLast] = {
    ...downBars[dLast],
    open: 19600, high: 19700, low: 18400, close: 18450, volume: 2800000, matchedValueVnd: 18450 * 2800000,
  };
  const featDown = sh.features.computeSymbolFeatures({
    symbol: 'BBB', dailyBars: downBars, benchmarkDailyBars: benchFlat,
    quote: { priceVnd: 18450, avgVnd: 19000, openVnd: 19600, highVnd: 19700, lowVnd: 18400, refPriceVnd: 19600, volumeShares: 2800000, changePct: -5.87, quality: 'VALID' },
  });
  const shkDown = sh.shakeoutClassifier.classifyDropOrShakeout({ feature: featDown });
  assert.strictEqual(shkDown.stage, 'STAGE_4_MARKDOWN');
  assert.strictEqual(shkDown.verdict, 'REAL_BREAKDOWN_SOW');

  // 2) Kiểm chứng trên dữ liệu thực tế sh_cache_d.json (nếu có trên máy — chọn động mã đang trên MA20>MA50 vs dưới MA9<MA20<MA50 để không phụ thuộc chu kỳ tháng)
  const cache = sh.marketDataProvider.loadDailyCache();
  if (cache?.barsBySymbol?.VNINDEX) {
    const vni = cache.barsBySymbol.VNINDEX;
    let checkedUp = 0;
    let checkedDown = 0;
    for (const [sym, bars] of Object.entries(cache.barsBySymbol)) {
      if (sym === 'VNINDEX' || sym === 'VN30' || !Array.isArray(bars) || bars.length < 120) continue;
      const f = sh.features.computeSymbolFeatures({ symbol: sym, dailyBars: bars, benchmarkDailyBars: vni });
      const d = f.daily;
      if (!d?.ma9 || !d?.ma20 || !d?.ma50) continue;
      const res = sh.shakeoutClassifier.classifyDropOrShakeout({ feature: f });
      if (checkedUp < 3 && f.currentPrice > d.ma20 && d.ma20 > d.ma50 && (d.ma20SlopePct ?? 0) > 0) {
        assert.notStrictEqual(res.stage, 'STAGE_4_MARKDOWN', `${sym} đang Uptrend (Giá>MA20>MA50) không được nhận STAGE_4_MARKDOWN`);
        checkedUp++;
      } else if (checkedDown < 3 && f.currentPrice < d.ma9 * 0.98 && d.ma9 < d.ma20 && d.ma20 < d.ma50 && (d.ma50SlopePct ?? 0) < -1.0) {
        assert.strictEqual(res.stage, 'STAGE_4_MARKDOWN', `${sym} đang Markdown rõ rệt phải nhận STAGE_4_MARKDOWN, nhận ${res.stage}`);
        checkedDown++;
      }
      if (checkedUp >= 3 && checkedDown >= 3) break;
    }
    assert(checkedDown >= 1 || checkedUp >= 1, 'Phải kiểm chứng được ít nhất 1 mã thực tế từ sh_cache_d.json');
  }
});

test('V40-02', 'Chiến lược S08 Undercut & Rally: Bật CONFIRMED khi Stage 2/1 lấy lại MA9 + trên VWAP; bị CHẶN tuyệt đối trên Stage 4', () => {
  const closed = makeDailyBars({ count: 35, startPrice: 25000, step: 80, volume: 1200000 });
  const baseFeat = {
    currentPrice: 28200,
    rs5: 1.4,
    daily: {
      closedBars: closed, ma9: 27900, ma20: 27400, ma50: 26200, ma9SlopePct: 0.2, ma20SlopePct: 0.4,
      atr14: 650, atr14Pct: 2.3, rvolPartial: 1.25, vwapVnd: 27950,
      currentBar: { open: 27500, high: 28300, low: 27400, close: 28200 },
      currentMetrics: { clv: 0.88, upperWickRatio: 0.11, returnPct: 2.5 },
    },
  };
  const s08Ok = sh.strategies.evaluateStrategies({
    symbol: 'SYM_A', sectorCode: 'BANKING',
    feature: baseFeat,
    zones: { structure: 'HH_HL' },
    supplyDemand: { state: 'NEUTRAL', cues: [] },
    shakeoutInfo: {
      stage: 'STAGE_2_ADVANCE', hasDropEvent: true, verdict: 'CONFIRMED_SHAKEOUT_RECLAIM',
      shakeoutScore: 82, holdingAboveDropLow: true,
      dropEvent: { low: 26800, undercutPriorLow: true, hadStrongWickAbsorption: true },
    },
    orderbook: { available: true, aboveVwap: true, vwapReclaim: true, isFakeBidSpoof: false },
    marketRegime: { regime: 'RANGE_WIDE', liquidityLabel: 'NORMAL' },
    quote: { priceVnd: 28200, openVnd: 27500, ceilingVnd: 30000, quality: 'VALID' },
    asOf: new Date('2026-11-25T13:45:00+07:00'),
  });
  const s08 = s08Ok.find(c => c.strategyId === 'S08');
  assert(s08 && s08.status === 'CONFIRMED', 'S08 phải kích hoạt CONFIRMED');
  assert.strictEqual(s08.trancheMode, 'TWO_TRANCHE_50');

  // Chặn trên Stage 4
  const s08Blocked = sh.strategies.evaluateStrategies({
    symbol: 'SYM_B', sectorCode: 'BANKING',
    feature: baseFeat,
    zones: { structure: 'LH_LL' },
    supplyDemand: { state: 'SUPPLY_PRESSURE', cues: [] },
    shakeoutInfo: {
      stage: 'STAGE_4_MARKDOWN', hasDropEvent: true, verdict: 'CONFIRMED_SHAKEOUT_RECLAIM',
      shakeoutScore: 40, holdingAboveDropLow: true,
      dropEvent: { low: 26800, undercutPriorLow: true, hadStrongWickAbsorption: false },
    },
    orderbook: { available: true, aboveVwap: true, isFakeBidSpoof: false },
    marketRegime: { regime: 'RANGE_WIDE', liquidityLabel: 'NORMAL' },
    quote: { priceVnd: 28200, openVnd: 27500, ceilingVnd: 30000, quality: 'VALID' },
    asOf: new Date('2026-11-25T13:45:00+07:00'),
  });
  assert(!s08Blocked.some(c => c.strategyId === 'S08'), 'S08 không được phép kích hoạt trên STAGE_4_MARKDOWN');
});

test('V40-03 & V40-04', 'Chiến lược S10 MA9 Quiet Accumulation: Bật EARLY_RADAR khi nén chặt bám MA9 (Cầu/Cung >= 1.35x) và nâng lên CONFIRMED khi nổ Pocket Pivot', () => {
  const closed = makeDailyBars({ count: 25, startPrice: 22000, step: 50, volume: 1000000 });
  // Làm cho 3 phiên gần nhất nén chặt + đáy nâng dần + 1 phiên test cung cạn vol
  for (let i = closed.length - 5; i < closed.length; i++) {
    closed[i].low = 23100 + (i - (closed.length - 5)) * 40;
    closed[i].high = closed[i].low + 350;
    closed[i].close = closed[i].low + 250;
    closed[i].volume = i === closed.length - 2 ? 650000 : 1000000;
  }

  const common = {
    symbol: 'QUIET', sectorCode: 'TECH_TELECOM',
    zones: { structure: 'RANGE' },
    supplyDemand: { state: 'NEUTRAL', cues: [] },
    shakeoutInfo: { stage: 'STAGE_2_ADVANCE', hasDropEvent: false, verdict: 'NEUTRAL', shakeoutScore: 75 },
    orderbook: { available: true, aboveVwap: true, isFakeBidSpoof: false },
    marketRegime: { regime: 'RANGE_WIDE', liquidityLabel: 'NORMAL' },
    quote: { priceVnd: 23450, openVnd: 23250, ceilingVnd: 25000, quality: 'VALID' },
    asOf: new Date('2026-11-25T14:00:00+07:00'),
  };

  // Chưa có Pocket Pivot -> EARLY_RADAR
  const pre = sh.strategies.evaluateStrategies({
    ...common,
    feature: {
      currentPrice: 23450, rs5: 1.2,
      daily: {
        closedBars: closed, ma9: 23350, ma20: 23100, ma50: 22500, ma9SlopePct: 0.25,
        atr14: 500, atr14Pct: 2.1, distMA9Atr: 0.2, medianVol20: 1000000,
        upDownVolRatio8d: 1.65, vcpContractionRatio: 0.72, maxDownVol10d: 1200000,
        projectedDayVol: 950000, rvolPartial: 0.95, vwapVnd: 23380,
        currentBar: { open: 23350, high: 23500, low: 23300, close: 23450 },
        currentMetrics: { clv: 0.75, upperWickRatio: 0.25, returnPct: 0.3 },
      },
    },
  });
  const s10Early = pre.find(c => c.strategyId === 'S10');
  assert(s10Early && s10Early.status === 'EARLY_RADAR', 'S10 phải bắn EARLY_RADAR trước khi nổ Pocket Pivot');

  // Nổ Pocket Pivot (projectedDayVol > maxDownVol10d + nến xanh CLV cao) -> CONFIRMED
  const live = sh.strategies.evaluateStrategies({
    ...common,
    feature: {
      currentPrice: 23700, rs5: 1.8,
      daily: {
        closedBars: closed, ma9: 23350, ma20: 23100, ma50: 22500, ma9SlopePct: 0.35,
        atr14: 500, atr14Pct: 2.1, distMA9Atr: 0.7, medianVol20: 1000000,
        upDownVolRatio8d: 1.85, vcpContractionRatio: 0.72, maxDownVol10d: 1200000,
        projectedDayVol: 1650000, rvolPartial: 1.4, vwapVnd: 23450,
        currentBar: { open: 23300, high: 23750, low: 23280, close: 23700 },
        currentMetrics: { clv: 0.89, upperWickRatio: 0.10, returnPct: 1.5 },
      },
    },
  });
  const s10Conf = live.find(c => c.strategyId === 'S10');
  assert(s10Conf && s10Conf.status === 'CONFIRMED', 'S10 phải nâng lên CONFIRMED khi xuất hiện Pocket Pivot');
  assert(s10Conf.reasonCodes.includes('POCKET_PIVOT_PRE_BREAKOUT'));
});

test('V40-05', 'Chiến lược S09 Intraday Reversal Surge (ATR-Normalized): Kích hoạt TWO_TRANCHE_50 khi rút chân >= 1.05×ATR + vượt VWAP + giữ 15m + Bull Shock (kể cả lúc 09:35)', () => {
  const closed = makeDailyBars({ count: 25, startPrice: 30000, step: 40, volume: 1000000 });
  const res = sh.strategies.evaluateStrategies({
    symbol: 'SHOCK_LEADER', sectorCode: 'SECURITIES',
    feature: {
      currentPrice: 31500, rs5: 2.1,
      daily: {
        closedBars: closed, ma9: 31100, ma20: 30900, ma50: 30200, atr14: 750, atr14Pct: 2.4,
        rvolPartial: 1.6, vwapVnd: 31000, priceVsVwapPct: 1.61,
        reboundFromLowPct: 4.3, reboundAtrMultiple: 1.79, redToGreenFlip: true,
        currentBar: { open: 30600, high: 31600, low: 30200, close: 31500 },
        currentMetrics: { clv: 0.93, upperWickRatio: 0.07, returnPct: 2.3 },
      },
      m15: {
        ema5: 31200, rvol15: 1.9,
        closedBars: [
          { open: 30500, high: 31200, low: 30400, close: 31150, volume: 300000 },
          { open: 31150, high: 31550, low: 31100, close: 31500, volume: 350000 },
        ],
      },
    },
    zones: { structure: 'RANGE' },
    supplyDemand: { state: 'DEMAND_CONFIRMED', cues: ['DEMAND_EXPANSION_15M'] },
    shakeoutInfo: { stage: 'STAGE_1_BASE_OR_TURN', hasDropEvent: true, verdict: 'SHAKEOUT_PROBATION', shakeoutScore: 68 },
    orderbook: { available: true, aboveVwap: true, vwapReclaim: true, isFakeBidSpoof: false },
    shockState: { type: 'INTRADAY_BULL_SHOCK', bearShockLockActive: false },
    marketRegime: { regime: 'DOWNTREND', liquidityLabel: 'NORMAL' },
    quote: { priceVnd: 31500, openVnd: 30600, ceilingVnd: 33200, quality: 'VALID' },
    asOf: new Date('2026-11-25T09:35:00+07:00'), // Ngoại lệ 09:30 Noise Guard khi có BULL SHOCK!
  });
  const s09 = res.find(c => c.strategyId === 'S09');
  assert(s09 && s09.status === 'CONFIRMED', 'S09 phải bắn CONFIRMED khi có INTRADAY_BULL_SHOCK');
  assert.strictEqual(s09.trancheMode, 'TWO_TRANCHE_50');
  assert(s09.reasonCodes.includes('MARKET_INTRADAY_BULL_SHOCK'));
});

test('V40-06', 'Orderbook Tape & Spoofing Guard: Kê lệnh Bid dày giả nhưng giá lùi 2 nhịp liên tiếp -> FAKE_BID_SPOOF_DISTRIBUTION & khóa S09', () => {
  const obSpoof = sh.orderbookTape.analyzeOrderbookTape({
    quote: {
      priceVnd: 24800, avgVnd: 25000, lowVnd: 24600, volumeShares: 260000, quality: 'VALID',
      bids: [{ priceVnd: 24750, volumeShares: 500000 }, { priceVnd: 24700, volumeShares: 400000 }],
      asks: [{ priceVnd: 24850, volumeShares: 100000 }, { priceVnd: 24900, volumeShares: 100000 }],
    },
    recentSnapshots: [
      { tsMs: 1, priceVnd: 25100, volumeShares: 100000 },
      { tsMs: 2, priceVnd: 24950, volumeShares: 180000 },
      { tsMs: 3, priceVnd: 24800, volumeShares: 260000 },
    ],
  });
  assert.strictEqual(obSpoof.isFakeBidSpoof, true);
  assert.strictEqual(obSpoof.state, 'FAKE_BID_SPOOF_DISTRIBUTION');

  const closed = makeDailyBars({ count: 25, startPrice: 24000, step: 30, volume: 1000000 });
  const res = sh.strategies.evaluateStrategies({
    symbol: 'SPOOF', sectorCode: 'REAL_ESTATE',
    feature: {
      currentPrice: 24800, rs5: 1.0,
      daily: {
        closedBars: closed, ma9: 24600, ma20: 24500, ma50: 24000, atr14: 600, atr14Pct: 2.4,
        rvolPartial: 1.8, vwapVnd: 24700, reboundFromLowPct: 3.5, reboundAtrMultiple: 1.45,
        currentBar: { open: 24200, high: 24900, low: 23950, close: 24800 },
        currentMetrics: { clv: 0.89, upperWickRatio: 0.1, returnPct: 2.0 },
      },
    },
    zones: { structure: 'RANGE' },
    supplyDemand: { state: 'DEMAND_CONFIRMED', cues: [] },
    shakeoutInfo: { stage: 'STAGE_2_ADVANCE', hasDropEvent: false, verdict: 'NEUTRAL' },
    orderbook: obSpoof,
    shockState: { type: 'INTRADAY_BULL_SHOCK', bearShockLockActive: false },
    marketRegime: { regime: 'RANGE_WIDE', liquidityLabel: 'NORMAL' },
    quote: { priceVnd: 24800, openVnd: 24200, ceilingVnd: 26500, quality: 'VALID' },
    asOf: new Date('2026-11-25T13:30:00+07:00'),
  });
  assert(!res.some(c => c.strategyId === 'S09'), 'S09 phải bị khóa khi orderbook phát hiện FAKE_BID_SPOOF_DISTRIBUTION');
});

test('V40-07', 'IntradayShockDetector (ATR-Normalized): Phát hiện INTRADAY_BULL_SHOCK & INTRADAY_BEAR_SHOCK kèm khóa mua mới 45 phút', () => {
  const det = new sh.IntradayShockDetector(20);
  const syms = Array.from({ length: 40 }, (_, i) => `M${i + 1}`);
  const atrMap = {};
  const q1 = new Map();
  const q2 = new Map();
  const q3 = new Map();
  const q4 = new Map();

  for (const s of syms) {
    atrMap[s] = 2.0; // ATR = 2% -> 0.5*ATR = 1.0%, 1.05*ATR = 2.1%
    q1.set(s, { priceVnd: 20000, lowVnd: 19400, highVnd: 20100, avgVnd: 19900, refPriceVnd: 20000, volumeShares: 100000, changePct: 0, quality: 'VALID' });
    q2.set(s, { priceVnd: 19800, lowVnd: 19400, highVnd: 20100, avgVnd: 19850, refPriceVnd: 20000, volumeShares: 200000, changePct: -1.0, quality: 'VALID' });
    // 15p sau: đồng loạt bật mạnh từ 19.8 lên 20.3 (+2.5% > 0.5*ATR) + vol vọt 3x
    q3.set(s, { priceVnd: 20300, lowVnd: 19400, highVnd: 20350, avgVnd: 20000, refPriceVnd: 20000, volumeShares: 550000, changePct: 1.5, quality: 'VALID' });
    // 15p tiếp theo: sập ngược toàn sàn về 19.4 + vol xả mạnh
    q4.set(s, { priceVnd: 19400, lowVnd: 19350, highVnd: 20350, avgVnd: 19900, refPriceVnd: 20000, volumeShares: 1200000, changePct: -3.0, quality: 'VALID' });
  }

  det.recordSnapshot(q1, atrMap, null, new Date('2026-11-25T10:00:00+07:00'));
  det.recordSnapshot(q2, atrMap, null, new Date('2026-11-25T10:15:00+07:00'));
  const bull = det.recordSnapshot(q3, atrMap, { basis: 4.5 }, new Date('2026-11-25T10:30:00+07:00'));
  assert.strictEqual(bull.type, 'INTRADAY_BULL_SHOCK');
  assert(bull.deepReboundCount >= 30);
  assert(bull.topReversers.length >= 5);

  const bear = det.recordSnapshot(q4, atrMap, { basis: -8.0 }, new Date('2026-11-25T10:45:00+07:00'));
  assert.strictEqual(bear.type, 'INTRADAY_BEAR_SHOCK');
  assert.strictEqual(bear.bearShockLockActive, true);
});

test('V40-08 & V40-09', 'VN News Radar × Tape: Phân biệt CONFIRMED_BULL_CATALYST, SELL_THE_NEWS_TRAP & NEGATIVE_CATALYST (A13_NEGATIVE_CATALYST)', () => {
  const bullCat = [{
    newsId: 'N1', impactScope: 'MACRO', sentiment: 'BULLISH', impactStrength: 9,
    affectedSectors: ['BANKING'], affectedSymbols: ['TCB'], sellTheNewsRisk: false,
    title: 'Đạt thỏa thuận thương mại thuế quan tích cực', oneLineTakeaway: 'Thuế quan hạ nhiệt mạnh',
  }];
  const confirmed = sh.vnNewsRadarService.evaluateSymbolCatalyst({
    symbol: 'TCB', sectorCode: 'BANKING', activeCatalysts: bullCat,
    feature: { currentPrice: 25500, daily: { currentMetrics: { clv: 0.85, upperWickRatio: 0.1 } } },
    orderbook: { available: true, aboveVwap: true },
  });
  assert.strictEqual(confirmed.verdict, 'CONFIRMED_BULL_CATALYST');

  // Tin tốt ra nhưng giá đạp dưới VWAP + râu trên dài -> SELL_THE_NEWS_TRAP
  const trap = sh.vnNewsRadarService.evaluateSymbolCatalyst({
    symbol: 'TCB', sectorCode: 'BANKING', activeCatalysts: bullCat,
    feature: { currentPrice: 24500, daily: { currentMetrics: { clv: 0.22, upperWickRatio: 0.55 } } },
    orderbook: { available: true, aboveVwap: false },
  });
  assert.strictEqual(trap.verdict, 'SELL_THE_NEWS_TRAP');

  const negCat = [{
    newsId: 'N2', impactScope: 'STOCK', sentiment: 'BEARISH', impactStrength: 9,
    affectedSectors: ['REAL_ESTATE'], affectedSymbols: ['NVL'], sellTheNewsRisk: false,
    title: 'Thanh tra sai phạm trái phiếu doanh nghiệp', oneLineTakeaway: 'Rủi ro pháp lý nghiêm trọng',
  }];
  const negEval = sh.vnNewsRadarService.evaluateSymbolCatalyst({
    symbol: 'NVL', sectorCode: 'REAL_ESTATE', activeCatalysts: negCat,
  });
  assert.strictEqual(negEval.verdict, 'NEGATIVE_CATALYST');

  const av = sh.avoidList.evaluateAvoidReasons({
    symbol: 'NVL',
    universeGate: { eligibleForBuy: true, medianValue20Bil: 100 },
    feature: { currentPrice: 12000, changePct: -3.5, daily: {} },
    catalystEval: negEval,
    dataStatus: 'VALID',
  });
  assert(av && av.primaryCode === 'A13_NEGATIVE_CATALYST', `Phải gán A13_NEGATIVE_CATALYST, nhận ${av?.primaryCode}`);
});

test('V40-10', 'Risk Engine V4.0 Two-Tranche Sizing: Nhịp 1 (TWO_TRANCHE_50) tự chia đúng 50% khối lượng về bội số 100 cp và gắn nhãn Nhịp 1 (50%)', () => {
  const baseCand = {
    symbol: 'TCB', exchange: 'HOSE', sector: 'Ngân hàng', sectorCode: 'BANKING', riskCluster: 'FINANCIALS',
    score: 88, isReversal: false, medianVol20: 15000000,
    tradePlan: { valid: true, entryWorst: 25000, stopVnd: 24000, netRiskPerShare: 1080, stressedLossPerShare: 3000, rrNet: 2.2 },
  };
  const fullAlloc = sh.riskEngine.allocatePortfolioCandidates(
    [{ ...baseCand, trancheMode: 'FULL_OR_TRANCHE' }],
    { availableCashVnd: 60000000, positionLots: [], navPeakVnd: 60000000 },
    new Map(),
    { regime: 'UPTREND_STRONG', exposureCap: 1.0 }
  );
  const halfAlloc = sh.riskEngine.allocatePortfolioCandidates(
    [{ ...baseCand, trancheMode: 'TWO_TRANCHE_50' }],
    { availableCashVnd: 60000000, positionLots: [], navPeakVnd: 60000000 },
    new Map(),
    { regime: 'UPTREND_STRONG', exposureCap: 1.0 }
  );
  assert.strictEqual(halfAlloc.allocated[0].allocationStatus, 'APPROVED_BUY');
  assert.strictEqual(halfAlloc.allocated[0].trancheLabel, 'Nhịp 1 (50%)');
  assert.strictEqual(halfAlloc.allocated[0].recommendedQty % 100, 0);
  assert(halfAlloc.allocated[0].recommendedQty <= Math.ceil(fullAlloc.allocated[0].recommendedQty * 0.55),
    `Nhịp 1 (${halfAlloc.allocated[0].recommendedQty}) phải ≈ 50% Full (${fullAlloc.allocated[0].recommendedQty})`);
});

test('V40-11', 'Exit Engine V4.0: P2_FAKE_BREAKOUT_LOCK_PROFIT khóa lãi sớm khi gãy MA9 kèm Vol lớn trong TT yếu; nâng chặn lãi động bám MA9 khi lãi >= +3.5%', () => {
  const lots = [{
    lotId: 'EARLY_1', symbol: 'MSB', exchange: 'HOSE', qty: 400, entryPriceVnd: 12000, stopVnd: 11400, tpRef1: 13200,
    partialTp1Taken: false, buyDate: '2026-11-16', buyTimestamp: '2026-11-16T14:00:00+07:00', settleDate: '2026-11-18',
  }];
  // Trường hợp 1: Đang lãi +2.5% nhưng bị đánh gãy MA9 kèm Vol lớn trong RANGE_WIDE -> P2_FAKE_BREAKOUT_LOCK_PROFIT
  const lock = sh.exitEngine.evaluateExitForSymbol({
    symbol: 'MSB', lots,
    quote: { priceVnd: 12300, lowVnd: 12250, quality: 'VALID' },
    feature: { currentPrice: 12300, daily: { ma9: 12500, ma20: 12100, atr14: 350, rvolPartial: 1.6, currentMetrics: { clv: 0.2, upperWickRatio: 0.45 } } },
    marketRegime: { regime: 'RANGE_WIDE' },
    asOf: new Date('2026-11-20T14:00:00+07:00'),
  });
  assert.strictEqual(lock.priority, 'P2');
  assert.strictEqual(lock.action, 'EXIT');
  assert(lock.reasonCodes.includes('P2_FAKE_BREAKOUT_LOCK_PROFIT'));

  // Trường hợp 2: Đang lãi +4.0% trong RANGE_WIDE, giữ khỏe trên MA9 -> HOLD và tự động đề xuất nâng chặn lãi động theo MA9
  const trail = sh.exitEngine.evaluateExitForSymbol({
    symbol: 'MSB', lots,
    quote: { priceVnd: 12480, lowVnd: 12400, quality: 'VALID' },
    feature: { currentPrice: 12480, daily: { ma9: 12350, ma20: 12000, atr14: 300, rvolPartial: 1.1, currentMetrics: { clv: 0.8, upperWickRatio: 0.1 } } },
    marketRegime: { regime: 'RANGE_WIDE' },
    asOf: new Date('2026-11-20T14:00:00+07:00'),
  });
  assert.strictEqual(trail.action, 'HOLD');
  assert(trail.proposedTrailStopVnd >= 12150, `Chặn lãi MA9 phải >= 12150, nhận ${trail.proposedTrailStopVnd}`);
});

test('V40-12', 'Decision Pipeline V4.0 End-to-End: Trả về earlyRadarList và tự gỡ A05_SELLING_PRESSURE khi cổ phiếu xác nhận CONFIRMED_SHAKEOUT_RECLAIM', () => {
  // Kiểm tra gỡ A05 trực tiếp
  const avLifted = sh.avoidList.evaluateAvoidReasons({
    symbol: 'RECLAIM_TEST',
    universeGate: { eligibleForBuy: true, medianValue20Bil: 80 },
    feature: { currentPrice: 25000, changePct: 2.1, daily: {} },
    supplyDemand: { state: 'SUPPLY_PRESSURE', cues: ['SUPPLY_PRESSURE_D'] },
    shakeoutInfo: { stage: 'STAGE_2_ADVANCE', verdict: 'CONFIRMED_SHAKEOUT_RECLAIM', shakeoutScore: 80 },
    dataStatus: 'VALID',
  });
  assert.strictEqual(avLifted, null, 'CONFIRMED_SHAKEOUT_RECLAIM phải tự gỡ A05_SELLING_PRESSURE');

  // Kiểm tra pipeline end-to-end sinh earlyRadarList
  const bars = makeDailyBars({ count: 65, startPrice: 20000, step: 80, volume: 1500000 });
  const n = bars.length;
  // Nén 5 phiên cuối bám MA9, cầu/cung cao, chưa nổ Pocket Pivot
  for (let i = n - 8; i < n; i++) {
    const isUp = i % 2 === 0;
    bars[i].open = 24800;
    bars[i].close = isUp ? 25050 : 24750;
    bars[i].high = 25100;
    bars[i].low = 24700;
    bars[i].volume = isUp ? 1900000 : 750000;
    bars[i].matchedValueVnd = bars[i].close * bars[i].volume;
  }
  bars[n - 1] = { ...bars[n - 1], open: 24950, high: 25100, low: 24900, close: 25000, volume: 850000, matchedValueVnd: 25000 * 850000 };
  const bench = makeDailyBars({ count: 65, startPrice: 1200, step: 0, volume: 10000000 }).map(b => ({ ...b, open: 1200, high: 1205, low: 1195, close: 1200 }));
  const inst = { symbol: 'EARLY_SYM', sector: 'Ngân hàng', sectorCode: 'BANKING', exchange: 'HOSE', riskCluster: 'FINANCIALS', eligibleForBuy: true, qualityState: 'QUALITY_TIER_A', qualityTier: 'TIER_A', medianValue20Bil: 45 };
  const quotes = new Map([
    ['EARLY_SYM', { priceVnd: 25000, avgVnd: 24980, openVnd: 24950, highVnd: 25100, lowVnd: 24900, refPriceVnd: 24950, ceilingVnd: 26650, volumeShares: 850000, changePct: 0.2, spreadPct: 0.2, quality: 'VALID' }],
  ]);

  const pipeRes = sh.decisionEngine.runDecisionPipeline({
    universeResult: { eligible: [inst], rejected: [], eligibleMap: new Map([['EARLY_SYM', inst]]), tradeableSeedCount: 1 },
    dailyBarsBySymbol: { EARLY_SYM: bars, VNINDEX: bench },
    quotesBySymbol: quotes,
    vnindexBars: bench,
    asOf: new Date('2026-11-25T13:45:00+07:00'),
  });
  assert(Array.isArray(pipeRes.earlyRadarList), 'Pipeline V4.0 phải trả về mảng earlyRadarList');
  assert(pipeRes.earlyRadarList.some(e => e.symbol === 'EARLY_SYM'), `EARLY_SYM phải xuất hiện trong earlyRadarList`);
});

// ═══════════════════════════════════════════════════════════════
// V5.0 STATEFUL AI AGENT MEMORY, STOCK DNA & CLOSED-LOOP SELF-LEARNING (V50-01..V50-06)
// ═══════════════════════════════════════════════════════════════

test('V50-01', 'StockDnaProfiler (Zero Look-Ahead): Phân biệt chính xác DNA FAKEOUT_PRONE (phạt S02 -5đ) vs SHAKEOUT_MASTER (thưởng S08/S09 +4đ)', () => {
  // Chuỗi 120 nến tạo 5 lần breakout đỉnh 15p nhưng đều bị xả ngược -3% trong T+5 -> FAKEOUT_PRONE
  const fakeBars = makeDailyBars({ count: 120, startPrice: 20000, step: 0, volume: 1000000 });
  for (let idx of [30, 48, 66, 84, 102]) {
    fakeBars[idx].open = 20100;
    fakeBars[idx].high = 21100;
    fakeBars[idx].low = 20050;
    fakeBars[idx].close = 21000; // Vượt đỉnh 15p (20200)
    fakeBars[idx + 1].close = 20300;
    fakeBars[idx + 2].close = 19700; // Xả thủng đỉnh cũ
    fakeBars[idx + 5].close = 19400; // T+5 lỗ sâu
  }
  sh.stockLearning.clearDnaCache();
  const fakeDna = sh.stockLearning.computeStockDnaProfile('FAKE_SYM', fakeBars);
  assert.strictEqual(fakeDna.available, true);
  assert.strictEqual(fakeDna.dnaTag, 'FAKEOUT_PRONE', `Phải nhận diện FAKEOUT_PRONE, nhận ${fakeDna.dnaTag}`);
  const fakeFit = sh.stockLearning.scoreDnaStrategyFit(fakeDna, 'S02');
  assert.strictEqual(fakeFit.delta, -5);

  // Chuỗi 120 nến tăng mượt có 5 cú đạp rũ thủng MA9 rồi lấy lại MA9 và giữ mặt bằng giá cao hơn hẳn -> SHAKEOUT_MASTER
  const shkBars = makeDailyBars({ count: 120, startPrice: 20000, step: 40, volume: 1000000 });
  for (let idx of [28, 45, 62, 79, 96]) {
    const baseC = shkBars[idx - 1].close;
    shkBars[idx].open = baseC;
    shkBars[idx].low = baseC - 1300;
    shkBars[idx].close = baseC - 400;
    shkBars[idx + 1].open = baseC - 300;
    shkBars[idx + 1].close = baseC + 150;
    shkBars[idx + 1].high = baseC + 250;
    shkBars[idx + 1].low = baseC - 350;
    // Nâng mặt bằng giá tất cả các phiên sau đó để mô phỏng sóng tăng bền vững sau rũ bỏ
    for (let k = idx + 2; k < shkBars.length; k++) {
      const lift = Math.min(1200, (k - idx - 1) * 220);
      shkBars[k].open += lift;
      shkBars[k].high += lift;
      shkBars[k].low += lift;
      shkBars[k].close += lift;
    }
  }
  const shkDna = sh.stockLearning.computeStockDnaProfile('SHK_SYM', shkBars);
  assert.strictEqual(shkDna.dnaTag, 'SHAKEOUT_MASTER', `Phải nhận diện SHAKEOUT_MASTER, nhận ${shkDna.dnaTag}`);
  const shkFit = sh.stockLearning.scoreDnaStrategyFit(shkDna, 'S08');
  assert.strictEqual(shkFit.delta, 4);
});

test('V50-02', 'StockMemoryEngine Anti-Flip-Flop: Mã đang EARLY_RADAR rung lắc nhẹ 1 phiên trên mốc bảo vệ -> HOLD_THESIS_PULLBACK (không lật kèo/xóa sổ vô cớ)', () => {
  const mem = new sh.stockLearning.StockMemoryEngine(null);
  const featD1 = new Map([['FPT', { currentPrice: 50000, changePct: 0.8, rs5: 1.5, daily: { ma9: 49500, atr14: 1000, rvolPartial: 1.1 } }]]);
  const shkD1 = new Map([['FPT', { stage: 'STAGE_2_ADVANCE', verdict: 'NEUTRAL' }]]);

  // Ngày 1: FPT vào EARLY_RADAR (S10)
  mem.observePipelineResult({
    asOf: new Date('2026-12-09T14:50:00+07:00'),
    featuresMap: featD1, shakeoutMap: shkD1, dnaMap: new Map(),
    earlyRadarList: [{ symbol: 'FPT', strategyId: 'S10', invalidationLevel: 48500 }],
  });

  // Ngày 2: FPT rung lắc nhẹ -0.6% về 49.7 (chưa thủng 48.5 & vẫn trên MA9-0.65ATR), không có trong earlyRadarList hôm nay
  const featD2 = new Map([['FPT', { currentPrice: 49700, changePct: -0.6, rs5: 1.1, daily: { ma9: 49600, atr14: 1000, rvolPartial: 0.8 } }]]);
  const tr2 = mem.observePipelineResult({
    asOf: new Date('2026-12-10T14:50:00+07:00'),
    featuresMap: featD2, shakeoutMap: shkD1, dnaMap: new Map(),
    earlyRadarList: [],
  });
  assert.strictEqual(mem.getSymbolMemory('FPT').activeThesis.state, 'HOLD_THESIS_PULLBACK');
  assert(tr2.thesisPullbacks.some(p => p.symbol === 'FPT'), 'Phải báo HOLD_THESIS_PULLBACK trong transitions');

  // Ngày 3: FPT bật lại thành BUY -> phải ghi nhận THĂNG CẤP và có continuityBonus > 0!
  const prior3 = mem.getPriorContextForSymbol('FPT', '2026-12-11');
  assert(prior3.streakSessions >= 2 && prior3.continuityBonus >= 4, `Chuỗi giữ nền phải thưởng điểm liên tục, nhận bonus=${prior3.continuityBonus}`);
  const featD3 = new Map([['FPT', { currentPrice: 51200, changePct: 3.0, rs5: 3.2, daily: { ma9: 49800, atr14: 1000, rvolPartial: 1.6 } }]]);
  const tr3 = mem.observePipelineResult({
    asOf: new Date('2026-12-11T14:50:00+07:00'),
    featuresMap: featD3, shakeoutMap: shkD1, dnaMap: new Map(),
    buySignals: [{ symbol: 'FPT', strategyId: 'S10', tradePlan: { stopVnd: 49000 } }],
  });
  assert(tr3.upgraded.some(u => u.symbol === 'FPT' && u.toState === 'ACTIVE_BUY'), 'FPT phải xuất hiện ở mục THĂNG CẤP -> ĐIỂM MUA');
});

test('V50-03', 'StockMemoryEngine First-Bounce Guard: Mã nằm Stage 4 liên tiếp 5 phiên -> hồi phiên đầu phải gắn TURNAROUND_WATCH & isFirstBounceAfterDowntrend=true', () => {
  const mem = new sh.stockLearning.StockMemoryEngine(null);
  const dates = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-07'];
  for (const d of dates) {
    mem.observePipelineResult({
      asOf: new Date(`${d}T14:50:00+07:00`),
      featuresMap: new Map([['DOWN_X', { currentPrice: 18000, changePct: -1.5, rs5: -4.0, daily: { ma9: 19200, atr14: 500 } }]]),
      shakeoutMap: new Map([['DOWN_X', { stage: 'STAGE_4_MARKDOWN', verdict: 'REAL_BREAKDOWN_SOW' }]]),
      dnaMap: new Map(),
    });
  }
  const prior = mem.getPriorContextForSymbol('DOWN_X', '2026-12-08');
  assert.strictEqual(prior.avoidStreakSessions, 5);
  assert.strictEqual(prior.isFirstBounceAfterDowntrend, true);

  // Phiên ngày 08 hồi lấy lại MA9 + RS5 dương -> TURNAROUND_WATCH (chuyển pha từ yếu sang mạnh!)
  const tr = mem.observePipelineResult({
    asOf: new Date('2026-12-08T14:50:00+07:00'),
    featuresMap: new Map([['DOWN_X', { currentPrice: 19400, changePct: 4.0, rs5: 1.5, daily: { ma9: 19100, atr14: 500 } }]]),
    shakeoutMap: new Map([['DOWN_X', { stage: 'STAGE_1_BASE_OR_TURN', verdict: 'CONFIRMED_SHAKEOUT_RECLAIM' }]]),
    dnaMap: new Map(),
  });
  assert(tr.turnarounds.some(t => t.symbol === 'DOWN_X' && t.priorAvoidDays === 5), 'Phải phát hiện CHUYỂN PHA sau 5 phiên Stage 4');
});

test('V50-04', 'StockKnowledgeStore Bayesian Shrinkage & Clustering: < 8 mẫu giữ OBSERVED (0đ); >= 15 mẫu trên >= 5 phiên nâng VALIDATED với overlay giới hạn [-10, +10]', () => {
  const ks = new sh.stockLearning.StockKnowledgeStore({ filePath: null });
  // Nạp 5 lệnh thắng -> vẫn dưới ngưỡng 8 -> OBSERVED, overlay PHẢI = 0 (chống học vẹt!)
  for (let i = 1; i <= 5; i++) {
    ks.commitMaturedObservation({
      episodeId: `EP_${i}`, symbol: `S${i}`, entryDate: `2026-10-0${i}`,
      strategyId: 'S09', regime: 'UPTREND_STRONG', outcome: 'WIN', netRetPct: 5.0,
    });
  }
  // Nạp trùng episodeId EP_1 -> KHÔNG được cộng trùng!
  ks.commitMaturedObservation({
    episodeId: 'EP_1', symbol: 'S1', entryDate: '2026-10-01',
    strategyId: 'S09', regime: 'UPTREND_STRONG', outcome: 'WIN', netRetPct: 5.0,
  });
  const earlyOv = ks.getLearningOverlay({ regime: 'UPTREND_STRONG', strategyId: 'S09' });
  assert.strictEqual(earlyOv.status, 'OBSERVED');
  assert.strictEqual(earlyOv.samples, 5);
  assert.strictEqual(earlyOv.overlayPts, 0);

  // Nạp đủ 16 mẫu thắng trên nhiều phiên -> VALIDATED, overlay dương và <= +10
  for (let i = 6; i <= 16; i++) {
    ks.commitMaturedObservation({
      episodeId: `EP_${i}`, symbol: `S${i}`, entryDate: `2026-10-${String(i).padStart(2, '0')}`,
      strategyId: 'S09', regime: 'UPTREND_STRONG', outcome: 'WIN', netRetPct: 6.0,
    });
  }
  const valOv = ks.getLearningOverlay({ regime: 'UPTREND_STRONG', strategyId: 'S09' });
  assert.strictEqual(valOv.status, 'VALIDATED');
  assert(valOv.overlayPts >= 4 && valOv.overlayPts <= 10, `Overlay dương phải nằm trong [4, 10], nhận ${valOv.overlayPts}`);

  // Nạp 16 mẫu thua cho S02 trong RANGE_WIDE -> VALIDATED, overlay âm và >= -10
  for (let i = 1; i <= 16; i++) {
    ks.commitMaturedObservation({
      episodeId: `LOSS_${i}`, symbol: `L${i}`, entryDate: `2026-11-${String(i).padStart(2, '0')}`,
      strategyId: 'S02', regime: 'RANGE_WIDE', outcome: 'LOSS', netRetPct: -3.5,
    });
  }
  const negOv = ks.getLearningOverlay({ regime: 'RANGE_WIDE', strategyId: 'S02' });
  assert.strictEqual(negOv.status, 'VALIDATED');
  assert(negOv.overlayPts <= -4 && negOv.overlayPts >= -10, `Overlay phạt phải nằm trong [-10, -4], nhận ${negOv.overlayPts}`);
});

test('V50-05', 'StockKnowledgeStore Delayed T+5 Causal Evaluation: Đo retT2 tại T+2 và tự đáo hạn nạp tri thức đúng tại T+5', () => {
  const ks = new sh.stockLearning.StockKnowledgeStore({ filePath: null });
  ks.recordPendingSignal({
    symbol: 'IDC', dateStr: '2026-12-01', signalType: 'EARLY_RADAR',
    strategyId: 'S10', regime: 'RANGE_WIDE', entryPriceVnd: 35000, stopVnd: 33500, tpRef1: 37500,
  });

  // T+2 (2026-12-03): Chưa đáo hạn, ghi nhận retT2Pct
  const r2 = ks.evaluatePendingOutcomes(new Map([['IDC', { priceVnd: 36050, highVnd: 36200, lowVnd: 35100, quality: 'VALID' }]]), new Date('2026-12-03T14:50:00+07:00'));
  assert.strictEqual(r2.maturedCount, 0);
  assert.strictEqual(ks.state.pendingObservations[0].retT2Pct, 3);

  // T+5 (2026-12-08): Đáo hạn thành WIN
  const r5 = ks.evaluatePendingOutcomes(new Map([['IDC', { priceVnd: 37800, highVnd: 38000, lowVnd: 36500, quality: 'VALID' }]]), new Date('2026-12-08T14:50:00+07:00'));
  assert.strictEqual(r5.maturedCount, 1);
  assert.strictEqual(ks.state.totalMatured, 1);
  assert.strictEqual(ks.state.maturedHistory[0].outcome, 'WIN');
});

test('V50-06', 'Notifier V5.0 Formatters: Hiển thị khối Trí Nhớ AI Agent trong báo cáo chính, /hoso & /hoc chuẩn HTML', () => {
  const dossier = {
    symbol: 'FPT',
    dna: { available: true, sampleBars: 180, dnaTagVi: 'Đi mượt bám MA9 bài bản', whipsawIndex: 0.21, medianAtrPct: 2.1, shakeoutReclaimRate: 62, shakeoutSamples: 8, shakeoutAvgT5Pct: 3.4, breakoutFollowThroughRate: 55, fakeoutRate: 25, breakoutSamples: 6, ma9WinRateT5: 64, ma9Samples: 14, ma9AvgT5Pct: 2.8 },
    memory: { activeThesis: { state: 'EARLY_RADAR', strategyId: 'S10', sinceDate: '2026-12-09', originPriceVnd: 47000, streakSessions: 3, invalidationLevel: 45500 }, recentTimeline: [{ dateStr: '2026-12-11', priceVnd: 47600, changePct: 1.2, rs5: 1.68, thesisState: 'EARLY_RADAR', strategyId: 'S10' }] },
  };
  const hosoMsg = sh.notifierService.formatStockDossier(dossier);
  assert(hosoMsg.includes('HỒ SƠ AI AGENT — FPT') && hosoMsg.includes('Đi mượt bám MA9 bài bản') && hosoMsg.includes('Chuỗi <b>3 phiên</b>'));

  const hocMsg = sh.notifierService.formatLearningDashboard({
    totalMatured: 120, pendingCount: 8, validatedBins: 4, provisionalBins: 3,
    buyAccuracyPct: 54.5, buySamples: 22, earlyRadarAccuracyPct: 58.2, earlyRadarSamples: 98,
    topPositiveEdges: [{ regime: 'UPTREND_STRONG', strategyId: 'S09', status: 'VALIDATED', overlayPts: 6, shrunkWinProb: 0.56, expectancyPct: 2.4, wins: 12, losses: 6 }],
    topNegativeTraps: [{ regime: 'RANGE_WIDE', strategyId: 'S02', status: 'VALIDATED', overlayPts: -5, shrunkWinProb: 0.31, expectancyPct: -1.8, wins: 4, losses: 14 }],
  });
  assert(hocMsg.includes('KHO TRI THỨC') && hocMsg.includes('UPTREND_STRONG × S09') && hocMsg.includes('AI <b>+6đ</b>'));
});

// ── 12. V5.1 ADAPTIVE TOP 10 T+ GRADED RANKING & ANTI-OVERFILTERING ──
test('V51-01', 'Top 10 T+ Ranker: Xếp hạng S/A/B/C/D/F, chặn tuyệt đối Grade F (HBC/NVL/NN xả), đa dạng hóa tối đa 3 mã/ngành', () => {
  const mkInst = (symbol, sector, sectorCode, eligible = true, failReasons = [], tier = 'TIER_A') => ({
    symbol, sector, sectorCode, exchange: 'HOSE', eligibleForBuy: eligible, failReasons, qualityTier: tier, qualityState: eligible ? `QUALITY_${tier}` : 'QUALITY_FAIL',
  });
  const mkFeat = (symbol, price, ma9, ma20, rs5, rs20, rvol = 1.3, chg = 1.8) => ({
    symbol,
    currentPrice: price,
    changePct: chg,
    rs5,
    rs20,
    weekly: { trend: 'UP' },
    daily: {
      ma9, ma20, ma50: ma20 * 0.96, ma9SlopePct: 0.4, ma20SlopePct: 0.2,
      atr14Prior: price * 0.025, rvolPartial: rvol, upDownVolRatio8d: 1.45,
      vwapVnd: price * 0.995, high20D: price * 1.01,
      currentMetrics: { clv: 0.72, upperWickRatio: 0.15, returnPct: chg },
      currentBar: { open: price * 0.99, high: price * 1.005, low: price * 0.985, close: price, volume: 1500000 },
    },
  });

  // 4 mã Ngân hàng + 2 mã Công nghệ + 2 mã Chứng khoán + 2 mã BĐS + 2 mã Bán lẻ + 2 mã Grade F (NVL, HBC)
  const instruments = [
    mkInst('MBB', 'Ngân hàng', 'BANK'),
    mkInst('ACB', 'Ngân hàng', 'BANK'),
    mkInst('CTG', 'Ngân hàng', 'BANK'),
    mkInst('TCB', 'Ngân hàng', 'BANK'),
    mkInst('FPT', 'Công nghệ', 'TECH'),
    mkInst('CMG', 'Công nghệ', 'TECH'),
    mkInst('SSI', 'Chứng khoán', 'SECURITIES'),
    mkInst('HCM', 'Chứng khoán', 'SECURITIES'),
    mkInst('MWG', 'Bán lẻ', 'RETAIL'),
    mkInst('FRT', 'Bán lẻ', 'RETAIL'),
    mkInst('HPG', 'Thép', 'STEEL'),
    mkInst('NVL', 'BĐS', 'REAL_ESTATE', false, ['U06_QUALITY_SCORE_LOW'], 'FAIL'),
    mkInst('HBC', 'Xây dựng', 'CONSTRUCTION', false, ['U02_TRADING_STATUS_WARNING'], 'FAIL'),
    mkInst('DUMP', 'BĐS', 'REAL_ESTATE', true, [], 'TIER_B'), // bị khối ngoại xả nặng -> Grade F
  ];

  const featuresMap = new Map();
  const zonesMap = new Map();
  const sdMap = new Map();
  const smartMoneyMap = new Map();
  const orderbookMap = new Map();
  const shakeoutMap = new Map();
  const quotesBySymbol = new Map();

  for (const inst of instruments) {
    const px = 30000;
    featuresMap.set(inst.symbol, mkFeat(inst.symbol, px, 29400, 28800, 2.5, 4.0, 1.35, 1.6));
    zonesMap.set(inst.symbol, { structure: 'HH_HL', nearestSupport: { low: 28800, center: 29000 }, resistanceZones: [{ low: 32500, center: 32800 }] });
    sdMap.set(inst.symbol, { state: 'DEMAND_CONFIRMED', demandScore: 20, rvolD: 1.35, cues: ['DEMAND_EXPANSION_D'] });
    smartMoneyMap.set(inst.symbol, inst.symbol === 'DUMP'
      ? { isForeignDumpVeto: true, scorePts: 0, pattern: 'FOREIGN_DISTRIBUTION', foreignNet5dBil: -180 }
      : { isForeignDumpVeto: false, scorePts: 8, pattern: 'FOREIGN_ACCUMULATION', foreignNet5dBil: 45 });
    orderbookMap.set(inst.symbol, { available: true, aboveVwap: true, vwapVnd: 29800 });
    shakeoutMap.set(inst.symbol, { stage: 'STAGE_2_ADVANCE', verdict: 'NONE', shakeoutScore: 0 });
    quotesBySymbol.set(inst.symbol, { priceVnd: px, quality: 'VALID', isLimitDownLocked: false, ceilingVnd: 32100 });
  }

  const approvedFpt = {
    symbol: 'FPT', strategyId: 'S10', strategyName: 'MA9 Quiet Accumulation', score: 86,
    tradePlan: { valid: true, entryZone: { min: 29750, max: 30150 }, entryWorst: 30150, stopVnd: 28750, stopDistancePct: 4.64, tpRef1: 32800, rrNet: 1.75 },
  };

  const ranked = sh.tplusRanker.buildTop10TPlusRanking({
    allInstruments: instruments,
    featuresMap,
    zonesMap,
    sdMap,
    smartMoneyMap,
    orderbookMap,
    shakeoutMap,
    quotesBySymbol,
    marketRegime: { regime: 'RANGE_WIDE', exposureCap: 0.6 },
    approvedBuys: [approvedFpt],
    funnelCounters: { eligibleCount: 11, strategyMatched: 1, planValid: 1, criteriaPassed: 1 },
    topN: 10,
    maxPerSector: 3,
  });

  assert.strictEqual(ranked.top10.length, 10, 'Phải trả về đủ Top 10 mã đạt từ C trở lên');
  assert.strictEqual(ranked.top10[0].symbol, 'FPT', 'Mã đạt chuẩn điểm cao nhất phải đứng #1');
  assert.strictEqual(ranked.top10[0].grade, 'S', 'FPT đạt chuẩn 86đ + R:R 1.75 phải đạt Hạng S');
  assert.strictEqual(ranked.gradeCounts.F, 3, 'NVL + HBC + DUMP phải bị xếp Hạng F');
  assert(!ranked.top10.some(i => ['NVL', 'HBC', 'DUMP'].includes(i.symbol)), 'Grade F tuyệt đối không được lọt Top 10');
  const bankInTop10 = ranked.top10.filter(i => i.sectorCode === 'BANK').length;
  assert(bankInTop10 <= 3, `Đa dạng hóa ngành: tối đa 3 mã Ngân hàng trong Top 10 (thực tế: ${bankInTop10})`);
  assert(ranked.top10.every(i => i.plan && i.plan.stopVnd > 0 && i.plan.tp1Vnd > i.plan.entryZone.max), 'Mọi mã trong Top 10 đều phải có kế hoạch Entry/SL/TP1 hợp lệ');
});

test('V51-02', 'Formatter V5.1: Tách bạch MUA MỚI (NO_TRADE) vs TOP 10 CP T+ theo mức độ và định dạng /top10 chuẩn HTML', () => {
  const sampleResult = {
    asOf: '2026-12-15T14:00:00+07:00',
    session: 'CONTINUOUS_PM',
    marketRegime: {
      regime: 'RANGE_WIDE', liquidityLabel: 'NORMAL', liquidityRatio: 1.02, exposureCap: 0.6,
      vnindex: { index: 1275, changePct: 0.35, ma20: 1268 },
      breadth: { validCount: 125, expectedCount: 131, advancing: 70, declining: 45, unchanged: 10, pctAboveMA20: 55.2 },
    },
    portfolioRiskState: { navVnd: 60000000, availableCashVnd: 60000000 },
    buySignals: [],
    top10TPlus: [
      {
        rank: 1, symbol: 'FPT', sector: 'Công nghệ', qualityTier: 'TIER_A', grade: 'A', icon: '🟢', gradeLabelVi: 'Tốt',
        actionSuggestion: 'MUA T+ / NHỊP 1 (50-70%)', setupTag: 'T+_MA9', setupLabelVi: 'Bám MA9 hút dòng tiền',
        tplusScore: 76, priceVnd: 132000, changePct: 1.54, rvolD: 1.32, rs5: 2.1, foreignNet5dBil: 85,
        plan: { entryZone: { min: 131000, max: 132500 }, triggerVnd: 132000, distanceToTriggerPct: 0, stopVnd: 126500, stopDistancePct: 4.53, tp1Vnd: 141000, rrNet: 1.58 },
        passedTags: ['Cấu trúc tăng', 'Vol 1.32x TB'], missingTags: ['Chờ chốt nến 15m'],
      },
      {
        rank: 2, symbol: 'MBB', sector: 'Ngân hàng', qualityTier: 'TIER_A', grade: 'B', icon: '🟡', gradeLabelVi: 'Tiềm năng',
        actionSuggestion: 'CANH MUA / THĂM DÒ 20-30%', setupTag: 'T+_PB20', setupLabelVi: 'Test nền MA20 / Hỗ trợ',
        tplusScore: 64, priceVnd: 24800, changePct: 0.81, rvolD: 0.95, rs5: 0.9, foreignNet5dBil: 15,
        plan: { entryZone: { min: 24600, max: 24900 }, triggerVnd: 25200, distanceToTriggerPct: 1.61, stopVnd: 23800, stopDistancePct: 4.42, tp1Vnd: 26600, rrNet: 1.41 },
        passedTags: ['Test cung cạn vol'], missingTags: ['Vol chưa bùng nổ'],
      },
    ],
    tplusGradeCounts: { S: 0, A: 1, B: 4, C: 12, D: 80, F: 28 },
    opportunityFunnel: { universeTotal: 131, eligibleCount: 97, strategyMatched: 4, planValid: 2, criteriaPassed: 0, approvedBuyCount: 0, top10Count: 2, dominantBlocker: 'Chưa đạt đồng thời điểm AI >= 70 & bộ lọc tiêu chí' },
    watchList: [],
    specialWatchList: [],
    avoidList: [],
    exitDecisions: [],
  };

  const mainMsg = sh.notifierService.formatMainScanReport(sampleResult, '14:00');
  assert(mainMsg.includes('KHÔNG CÓ KÈO ĐẠT CHUẨN'), 'Giữ rạch ròi trạng thái chưa có kèo mua chuẩn');
  assert(mainMsg.includes('TOP 2 CP TRADING T+ THEO MỨC ĐỘ'), 'Hiển thị khối Top 10 CP Trading T+ ngay trong báo cáo chính');
  assert(mainMsg.includes('[Hạng A] FPT') && mainMsg.includes('[Hạng B] MBB'), 'Hiển thị đúng thứ hạng & phân cấp S/A/B/C');
  assert(mainMsg.includes('Phễu lọc:'), 'Hiển thị phễu lọc chẩn đoán nguyên nhân');

  const top10Msg = sh.notifierService.formatTop10TPlusReport(sampleResult, 'TOP 10 T+');
  assert(top10Msg.includes('TOP 10 CP TRADING T+ THEO MỨC ĐỘ') && top10Msg.includes('FPT') && top10Msg.includes('MBB'));
});

test('V51-03', 'Anti-Overfiltering NAV 60tr: Mở khóa ADVISORY_MIN_LOT_100 cho kèo chất lượng 76đ (giá 90k, rủi ro 1 lô <= 1.25% NAV)', () => {
  const qualityCand = {
    symbol: 'MWG',
    score: 76,
    riskCluster: 'RETAIL',
    qualityTier: 'TIER_A',
    medianVol20: 3000000,
    tradePlan: {
      valid: true, entryWorst: 90000, stopVnd: 84000, netRiskPerShare: 6500, stressedLossPerShare: 13000,
    },
  };
  const alloc = sh.riskEngine.allocatePortfolioCandidates(
    [qualityCand],
    { availableCashVnd: 60000000, positionLots: [], navPeakVnd: 60000000 },
    new Map(),
    { regime: 'UPTREND_STRONG', exposureCap: 1.0 }
  );
  // 100 cp * 6,500đ = 650,000đ = 1.08% NAV (<= 1.25% NAV), vượt nhẹ 600k risk cơ bản -> mở khóa ADVISORY_MIN_LOT_100 thay vì loại trắng!
  assert.strictEqual(alloc.allocated[0].allocationStatus, 'ADVISORY_MIN_LOT_100');
  assert.strictEqual(alloc.allocated[0].recommendedQty, 100);
});

// ═══════════════════════════════════════════════════════════════
// V6.0: MORNING 08:10 TRI-TIER HUNTER & ANTI-SHARK CONTRARIAN TESTS
// ═══════════════════════════════════════════════════════════════

test('V60-01', 'Universe V6.0: Đầy đủ 100% 30/30 mã VN30 trên sàn HOSE (kể cả TCX, MCH, BSR, VPL) + >100 mã ngành chủ lực', () => {
  const vn30Required = [
    'ACB', 'BID', 'BSR', 'CTG', 'FPT', 'GAS', 'GVR', 'HDB', 'HPG', 'LPB',
    'MBB', 'MCH', 'MSN', 'MWG', 'SAB', 'SHB', 'SSB', 'SSI', 'STB', 'TCB',
    'TCX', 'VCB', 'VHM', 'VIB', 'VIC', 'VJC', 'VNM', 'VPB', 'VPL', 'VRE',
  ];
  assert(sh.SEED_INSTRUMENTS.length >= 130, `Universe phải có >= 130 mã chủ lực (hiện tại: ${sh.SEED_INSTRUMENTS.length})`);
  for (const sym of vn30Required) {
    const meta = sh.SEED_MAP.get(sym);
    assert(meta, `Thiếu mã VN30 ${sym} trong SEED_MAP`);
    assert.strictEqual(meta.exchange, 'HOSE', `Mã VN30 ${sym} phải thuộc sàn HOSE (thực tế: ${meta.exchange})`);
    assert.strictEqual(meta.trackOnly, false, `Mã VN30 ${sym} không được bị khóa trackOnly`);
    assert.strictEqual(meta.isVn30, true, `Mã VN30 ${sym} phải gắn cờ isVn30=true`);
  }
  // 30 mã đầu tiên trong danh sách ưu tiên phải đều là VN30
  assert(sh.SEED_INSTRUMENTS.slice(0, 30).every(i => i.isVn30), '30 mã đầu tiên của SEED_INSTRUMENTS phải ưu tiên rổ VN30');

  // Dynamic VN30 injection khi HOSE thêm mã mới
  const dyn = sh.mergeDynamicVn30Instruments([...vn30Required, 'NEWVN30']);
  assert.strictEqual(dyn[0].symbol, 'NEWVN30');
  assert.strictEqual(dyn[0].isVn30, true);
});

test('V60-02', 'Quality & Blacklist V6.0: Mở khóa bắt đáy cho Core (VCB, TCB, SSI, FPT, HPG) & Chặn cứng BĐS yếu / Thủy sản / Dược kéo xả', () => {
  for (const good of ['VCB', 'BID', 'CTG', 'TCB', 'MBB', 'ACB', 'SSI', 'TCX', 'FPT', 'VNM', 'MCH', 'HPG', 'DGC', 'REE']) {
    assert.strictEqual(sh.qualityProfiles.isEligibleForBottomFishing(good), true, `${good} phải đủ chuẩn bắt đáy sớm`);
    assert.strictEqual(sh.qualityProfiles.isEligibleForMediumTerm(good), true, `${good} phải đủ chuẩn danh mục trung hạn`);
  }
  for (const trashOrSpec of ['NVL', 'HBC', 'DIG', 'PDR', 'CEO', 'DXG', 'ANV', 'FMC', 'VHC', 'DHG', 'IMP', 'DBD', 'BSI', 'FTS', 'VIX']) {
    assert.strictEqual(sh.qualityProfiles.isEligibleForBottomFishing(trashOrSpec), false, `${trashOrSpec} phải bị CẤM bắt đáy sớm Tầng 3`);
  }
});

test('V60-03', 'Features V6.0 (Zero Look-Ahead): Chu kỳ 2N Fibo, Bollinger & RSI Tuần/Tháng, Nền 15p & Tín hiệu Cá mập Undercut Đáy 1', () => {
  // Tạo chuỗi 260 phiên: tăng từ 20k lên 40k rồi chỉnh sâu về 24k (Fibo 0.20 < 0.236, chạm BB Dưới Tuần) kèm Undercut rút chân
  const bars = [];
  let cursor = new Date('2025-11-01T14:30:00+07:00');
  for (let i = 0; i < 260; i++) {
    while (cursor.getDay() === 0 || cursor.getDay() === 6) cursor = new Date(cursor.getTime() + 86400000);
    let close;
    if (i < 120) close = 20000 + Math.round((i / 120) * 20000); // 20k -> 40k
    else if (i < 245) close = 40000 - Math.round(((i - 120) / 125) * 15500); // 40k -> 24.5k
    else if (i === 248) close = 24000; // Đáy 1 tại 24,000
    else if (i < 257) close = 25000;   // Nảy nhẹ lên 25,000
    else close = 24100;                // Phiên cuối đạp thủng Đáy 1 xuống low=23,600 rồi rút chân lên 24,100
    const low = i === 248 ? 23900 : (i === 259 ? 23600 : close - 250);
    const high = close + 300;
    bars.push({
      symbol: 'TCB', exchange: 'HOSE', timeframe: '1D',
      timestamp: Math.floor(cursor.getTime() / 1000),
      dateStr: sh.calendar.toVnComponents(cursor).dateStr,
      open: close + 100, high, low, close, volume: 3000000, matchedValueVnd: close * 3000000, final: true, quality: 'VALID',
    });
    cursor = new Date(cursor.getTime() + 86400000);
  }
  const asOfStr = bars[bars.length - 1].dateStr;
  const wBars = sh.marketDataProvider.aggregateTimeframeBars(bars, '1W', asOfStr);
  const mBars = sh.marketDataProvider.aggregateTimeframeBars(bars, '1M', asOfStr);
  const lastB = bars[bars.length - 1];
  const feat = sh.features.computeSymbolFeatures({
    symbol: 'TCB',
    dailyBars: bars,
    weeklyBars: wBars,
    monthlyBars: mBars,
    quote: { priceVnd: lastB.close, openVnd: lastB.open, highVnd: lastB.high, lowVnd: lastB.low, volumeShares: lastB.volume, changePct: -1.2, quality: 'VALID' },
    asOf: new Date(`${asOfStr}T14:50:00+07:00`),
  });

  assert(feat.cycle && feat.cycle.drawdown2YPct <= -38, `Phải đo đúng chiết khấu chu kỳ <= -38% (thực tế: ${feat.cycle?.drawdown2YPct}%)`);
  assert(feat.cycle.cycleFibPos <= 0.25, `Vị trí Fibo chu kỳ phải nằm vùng sâu <= 0.25 (thực tế: ${feat.cycle.cycleFibPos})`);
  assert(feat.weekly.bb20 && feat.weekly.bb20.lower > 0, 'Phải tính được Bollinger Bands khung Tuần');
  assert(Number.isFinite(feat.weekly.rsi14), 'Phải tính được RSI14 khung Tuần');
  assert(feat.daily.undercutSignal && feat.daily.undercutSignal.didUndercutBottom1 === true, 'Phải phát hiện cú đạp thủng giả Đáy 1');
  assert.strictEqual(feat.daily.undercutSignal.reclaimedBottom1, true, 'Phải phát hiện rút chân lấy lại Đáy 1');
});

test('V60-04', 'DNA Entry Planner V6.0: FPT DNA Chặt +5% cho canh rũ nông vs BSI DNA Lỏng +6% thiếu nền bị khóa C, có nền chặt chờ Retest', () => {
  // 1) FPT DNA Chặt (ATR 1.8%), MA9 > MA20, vừa tăng +4.9% (45 -> 47.2)
  const fptPlan = sh.dnaEntryPlanner.evaluateDnaEntryPlan({
    symbol: 'FPT', exchange: 'HOSE', sectorCode: 'TECH',
    feature: {
      currentPrice: 47200, changePct: 4.9, rs5: 3.2, rs20: 4.5,
      daily: { ma9: 46100, ma20: 45200, ma9SlopePct: 0.6, ma20SlopePct: 0.3, atr14Pct: 1.85, distMA20Atr: 1.9, rvolPartial: 1.4 },
    },
    dna: { medianAtrPct: 1.82, whipsawIndex: 0.14, fakeoutRate: 0.20 },
    sectorState: { tightnessState: 'TIGHT_COHESIVE', tightnessLabelVi: 'Chặt & Đồng thuận' },
  });
  assert.strictEqual(fptPlan.dnaClass, 'TIGHT_DNA');
  assert.strictEqual(fptPlan.isTrueTrendLeader, true);
  assert.strictEqual(fptPlan.entryTactic, 'BUY_SHALLOW_SHAKEOUT');
  assert(fptPlan.chasePenaltyPts <= 2, 'DNA Chặt bứt nền không bị phạt nặng -10đ');
  assert(fptPlan.customEntryZone && fptPlan.customEntryZone.max < 47200, 'Vùng đón mua FPT là canh rũ nông dưới giá đóng cửa');

  // 2) BSI DNA Lỏng (ATR 3.6%), tăng trần +6.4% KHÔNG có nền chặt (biên nền 22%)
  const bsiNoBase = sh.dnaEntryPlanner.evaluateDnaEntryPlan({
    symbol: 'BSI', exchange: 'HOSE', sectorCode: 'SECURITIES',
    feature: {
      currentPrice: 28200, changePct: 6.4, rs5: 4.0, rs20: 2.0,
      daily: {
        ma9: 26800, ma20: 26000, ma9SlopePct: 0.5, ma20SlopePct: 0.2, atr14Pct: 3.65, rvolPartial: 1.8,
        surgeBase: { hasRecentSurge: true, daysSinceSurge: 0, surgePct: 6.4, baseWidth15dPct: 22.5, isTightPriorBase: false, surgeMidpointVnd: 27300, baseHighVnd: 27000 },
      },
    },
    dna: { medianAtrPct: 3.55, whipsawIndex: 0.32 },
    sectorState: { tightnessState: 'LOOSE_VOLATILE', tightnessLabelVi: 'Biên lỏng / Phân hóa' },
  });
  assert.strictEqual(bsiNoBase.dnaClass, 'LOOSE_DNA');
  assert.strictEqual(bsiNoBase.entryTactic, 'NO_BUY_LOOSE_EXTENDED');
  assert.strictEqual(bsiNoBase.capMaxGrade, 'C');

  // 3) BSI DNA Lỏng, T+3 sau khi trần từ nền tích lũy chặt (biên 11.5%), đang retest cạn vol (RVOL 0.72x) về MA9 / 50% thân nến nổ!
  const bsiRetestOk = sh.dnaEntryPlanner.evaluateDnaEntryPlan({
    symbol: 'BSI', exchange: 'HOSE', sectorCode: 'SECURITIES',
    feature: {
      currentPrice: 27200, changePct: -1.1, rs5: 2.5, rs20: 3.1,
      daily: {
        ma9: 27000, ma20: 26200, ma9SlopePct: 0.5, ma20SlopePct: 0.25, atr14Pct: 3.4, rvolPartial: 0.72,
        surgeBase: { hasRecentSurge: true, daysSinceSurge: 3, surgePct: 6.5, baseWidth15dPct: 11.5, isTightPriorBase: true, surgeMidpointVnd: 27150, baseHighVnd: 26800 },
      },
    },
    dna: { medianAtrPct: 3.45, whipsawIndex: 0.26 },
  });
  assert.strictEqual(bsiRetestOk.entryTactic, 'LOOSE_BASE_RETEST_READY');
  assert(bsiRetestOk.retestBonusPts >= 6, 'Phải cộng điểm thưởng khi mã biên lỏng hoàn tất retest cạn cung trên nền chặt');
});

test('V60-05 & V60-06', 'Medium-Term & Contrarian Bottom V6.0: Lọc đúng Tầng 2, Tầng 3A (30-30-40), Tầng 3B (Chuẩn bị bắt đáy) & Loại bỏ NVL/ANV/DHG', () => {
  const allInstruments = [
    sh.SEED_MAP.get('FPT'),
    sh.SEED_MAP.get('VCB'),
    sh.SEED_MAP.get('CTG'),
    sh.SEED_MAP.get('NVL'),
    sh.SEED_MAP.get('ANV'),
    sh.SEED_MAP.get('DHG'),
  ];
  const featuresMap = new Map([
    // FPT: Đã chiết khấu -55%, vừa lấy lại MA20/MA9 -> Hạng đầu Tầng 2 Trung hạn!
    ['FPT', {
      symbol: 'FPT', currentPrice: 47100, changePct: 3.5, matchedValueVnd: 650_000_000_000,
      daily: { ma9: 47000, ma20: 46800, ma50: 51000, ma200: 72000, ma9SlopePct: 0.3, rsi14: 47, medianVal20: 500_000_000_000, upDownVolRatio8d: 1.25, vcpContractionRatio: 0.85 },
      weekly: { rsi14: 34, atrCompressionRatio: 0.82, bb20: { lower: 40100, mid: 52000, upper: 63900 } },
      monthly: { rsi14: 40, bb20: { lower: 39000 } },
      cycle: { high1Y: 95000, low1Y: 43000, high2Y: 115000, low2Y: 43000, high3Y: 115000, low3Y: 40000, drawdown1YPct: -50.4, drawdown2YPct: -59.0, percentile3Y: 0.095, meaningfulWave: true, cycleFibPos: 0.08, fibLevels: { fib382: 70500, fib236: 59900 } },
    }],
    // VCB: Chiết khấu -43%, xuyên dưới BB Tuần 45.1k, RSI Ngày 21 / Tuần 20 + Undercut Đáy 1 -> Tầng 3A Bắt Đáy Sớm Chủ Động!
    ['VCB', {
      symbol: 'VCB', currentPrice: 43950, changePct: -1.8, matchedValueVnd: 220_000_000_000,
      daily: {
        ma9: 45800, ma20: 47600, ma50: 52000, ma200: 61000, rsi14: 21, low20D: 43800, medianVal20: 180_000_000_000,
        undercutSignal: { bottom1LowVnd: 44100, didUndercutBottom1: true, bullishRsiDivergence: true, reclaimedBottom1: false, touchClusters: 2, isMultiBottomWashout: true },
      },
      weekly: { rsi14: 20, bb20: { lower: 45100, mid: 52000, upper: 58900 } },
      monthly: { rsi14: 31, bb20: { lower: 43500 } },
      cycle: { high1Y: 78000, low1Y: 43800, high2Y: 78150, low2Y: 43800, high3Y: 78150, low3Y: 42000, drawdown1YPct: -43.6, drawdown2YPct: -43.8, percentile3Y: 0.054, meaningfulWave: true, cycleFibPos: 0.05, fibLevels: { fib382: 56900, fib236: 51900 } },
    }],
    // CTG: Đang giảm -28%, còn cách BB Dưới Tuần 27.2k khoảng ~4.2% (RSI_D = 36) -> Tầng 3B List Chuẩn Bị Bắt Đáy!
    ['CTG', {
      symbol: 'CTG', currentPrice: 28400, changePct: -0.9, matchedValueVnd: 190_000_000_000,
      daily: { ma9: 29100, ma20: 29800, ma50: 32500, ma200: 34000, rsi14: 36, low20D: 28000, medianVal20: 170_000_000_000 },
      weekly: { rsi14: 39, bb20: { lower: 27200, mid: 31500, upper: 35800 } },
      monthly: { rsi14: 44, bb20: { lower: 25500 } },
      cycle: { high1Y: 40000, low1Y: 27000, high2Y: 42800, low2Y: 24000, high3Y: 42800, low3Y: 22000, drawdown1YPct: -29.0, drawdown2YPct: -33.6, percentile3Y: 0.307, meaningfulWave: true, cycleFibPos: 0.44, fibLevels: { fib382: 31180, fib236: 27500 } },
    }],
    // NVL, ANV, DHG: Giảm -55% và RSI=20 nhưng nằm trong Blacklist -> Phải bị chặn sạch!
    ...['NVL', 'ANV', 'DHG'].map(s => [s, {
      symbol: s, currentPrice: 10000, changePct: -4.0, matchedValueVnd: 50_000_000_000,
      daily: { ma9: 11000, ma20: 12000, rsi14: 20, medianVal20: 40_000_000_000 },
      weekly: { rsi14: 22, bb20: { lower: 10500 } },
      cycle: { high1Y: 22000, low1Y: 9800, high2Y: 24000, low2Y: 9800, high3Y: 25000, low3Y: 9500, drawdown1YPct: -54.5, drawdown2YPct: -58.3, percentile3Y: 0.03, meaningfulWave: true, cycleFibPos: 0.02, fibLevels: { fib382: 15000, fib236: 12500 } },
    }]),
  ]);

  const quotes = new Map(Array.from(featuresMap.entries()).map(([s, f]) => [s, { priceVnd: f.currentPrice, quality: 'VALID', isLimitDownLocked: false }]));

  const medRes = sh.mediumTermEngine.evaluateMediumTermCandidates({ allInstruments, featuresMap, quotesBySymbol: quotes });
  assert(medRes.mediumTermPicks.some(p => p.symbol === 'FPT'), 'FPT chiết khấu sâu lấy lại MA20 phải lọt Danh mục Trung hạn');
  assert(!medRes.mediumTermPicks.some(p => ['NVL', 'ANV', 'DHG'].includes(p.symbol)), 'Cổ phiếu yếu/kéo xả không được vào Trung hạn');

  const botRes = sh.contrarianBottomEngine.evaluateContrarianBottomFishing({ allInstruments, featuresMap, quotesBySymbol: quotes });
  assert.strictEqual(botRes.activeBottomList.length, 1);
  assert.strictEqual(botRes.activeBottomList[0].symbol, 'VCB', 'VCB xuyên BB Tuần + RSI 21 + Undercut phải vào Tầng 3A Bắt đáy sớm');
  assert.deepStrictEqual(botRes.activeBottomList[0].tranchePlan.weightsPct, [30, 30, 40]);
  assert(botRes.activeBottomList[0].sharkSignals.length >= 2, 'Phải bắt được tín hiệu Cá mập đạp thủng giả Đáy 1 trên VCB');

  assert.strictEqual(botRes.prepareBottomList.length, 1);
  assert.strictEqual(botRes.prepareBottomList[0].symbol, 'CTG', 'CTG đang tiến sát BB Dưới Tuần phải vào Tầng 3B List Chuẩn bị bắt đáy');
  assert(!botRes.activeBottomList.some(x => ['NVL', 'ANV', 'DHG'].includes(x.symbol)), 'Tuyệt đối chặn NVL/ANV/DHG khỏi Tầng 3A');
  assert(!botRes.prepareBottomList.some(x => ['NVL', 'ANV', 'DHG'].includes(x.symbol)), 'Tuyệt đối chặn NVL/ANV/DHG khỏi Tầng 3B');
  assert.strictEqual(botRes.excludedWeakSamples.length, 3, 'Ghi nhận minh bạch 3 mã yếu bị loại để nhắc nhà đầu tư tránh xa');
});

test('V60-07 & V60-08', 'Pre-Market 08:10 Quote Hydration (chống lỗi 0-volume trước ATO) & Định dạng Bản tin Telegram 08:10 4 khối', () => {
  const insts = [sh.SEED_MAP.get('FPT')];
  const dailyBySym = {
    VNINDEX: [
      { dateStr: '2026-12-24', open: 1580, high: 1590, low: 1568, close: 1571.11, volume: 650000000 },
      { dateStr: '2026-12-25', open: 1571, high: 1579, low: 1566, close: 1573.14, volume: 610000000 },
    ],
    FPT: [
      { dateStr: '2026-12-24', open: 46800, high: 47000, low: 45400, close: 45500, volume: 8200000 },
      { dateStr: '2026-12-25', open: 45600, high: 47400, low: 45500, close: 47100, volume: 11500000 },
    ],
  };
  // Giả lập lúc 08:10 sáng Thứ Hai 2026-12-28 khi bảng điện VPS trả volumeShares = 0
  const rawQuotes = new Map([['FPT', { symbol: 'FPT', priceVnd: 47100, refPriceVnd: 47100, ceilingVnd: 50350, floorVnd: 43850, volumeShares: 0, changePct: 0, noTrade: true, quality: 'VALID' }]]);
  const hydrated = sh.morningTriTierService.hydratePreMarketQuotesAndAnchorDate(
    insts,
    dailyBySym,
    rawQuotes,
    new Date('2026-12-28T08:10:00+07:00')
  );
  assert.strictEqual(hydrated.usePreMarketBarAnchor, true);
  const qFpt = hydrated.hydratedQuotes.get('FPT');
  assert.strictEqual(qFpt.volumeShares, 11500000, 'Lúc 08:10 sáng phải giữ đúng khối lượng phiên đóng cửa gần nhất thay vì 0');
  assert.strictEqual(qFpt.changePct, 3.52, 'Phải giữ đúng % tăng +3.52% (45.5 -> 47.1) của phiên vừa đóng để DNA Planner phân tích');

  const html = sh.notifierService.formatMorningTriTierReport({
    asOf: '2026-12-28T08:10:00+07:00',
    marketRegime: { regime: 'DOWNTREND', vnindex: { index: 1573.14, changePct: 0.13 } },
    opportunityFunnel: { universeTotal: 136 },
    top10TPlus: [{
      symbol: 'VNM', isVn30: true, isTrueTrendLeader: true, grade: 'A', icon: '🟢', tplusScore: 78,
      priceVnd: 53200, changePct: -0.5, actionSuggestion: 'Top ưu tiên T+: Mua gom vùng rũ nông 52,400–53,100đ',
      dnaPlan: { dnaLabelVi: 'Biên chặt (1.76%)', sectorTightnessLabelVi: 'Chặt & Đồng thuận' },
      plan: { entryZone: { min: 52400, max: 53100 }, stopVnd: 50600, stopDistancePct: 4.5, tp1Vnd: 56800, rrNet: 1.65 },
    }],
    mediumTermPicks: [{
      symbol: 'FPT', isVn30: true, sector: 'Công nghệ', priceVnd: 47100, drawdown2YPct: -59.0,
      impliedMultipleLabel: 'P/E ước tính ~14.2x (TB 3N: 21x)', phaseLabelVi: 'Đã lấy lại MA9 & MA20 từ đáy chiết khấu',
      accumulationZone: { min: 45600, max: 46500 }, targetRangeVnd: { min: 58000, max: 66000 }, expectedGainRangePct: { min: 23.1, max: 40.1 },
    }],
    activeBottomList: [{
      symbol: 'VCB', isVn30: true, priceVnd: 43950, drawdown2YPct: -43.8, bottomScore: 86,
      supportConfluenceTags: ['Xuyên dưới BB Tuần (45,100đ)', 'Quá bán cực hạn RSI Ngày 21 / Tuần 20'],
      sharkSignals: [{ code: 'SHARK_FAKE_BOTTOM1_UNDERCUT', labelVi: 'Đạp thủng giả Đáy 1 tạo Phân kỳ dương RSI' }],
      tranchePlan: { tranche1Zone: { min: 43100, max: 44100 }, tranche2AmbushVnd: 41300, harvestTp1Vnd: 50500, harvestTp1Pct: 15, harvestTp2Vnd: 56200, harvestTp2Pct: 28, catastropheStopVnd: 36250 },
    }],
    prepareBottomList: [{
      symbol: 'CTG', isVn30: true, priceVnd: 28400, drawdown2YPct: -33.6, rsi14D: 36, rsi14W: 37,
      ambushZone: { min: 27100, max: 27700 }, requiredDropPct: -2.46, supportAnchorLabelVi: 'BB Dưới Tuần (27,500đ)',
    }],
    excludedBottomSamples: [{ symbol: 'NVL', drawdown2YPct: -55.2 }, { symbol: 'ANV', drawdown2YPct: -48.0 }],
  }, '08:10 SÁNG');

  assert(html.includes('1. TOP CỔ PHIẾU TRADING T+') && html.includes('VNM [VN30]'));
  assert(html.includes('2. CỔ PHIẾU TRUNG HẠN') && html.includes('FPT [VN30]'));
  assert(html.includes('3A. BẮT ĐÁY SỚM CHỦ ĐỘNG') && html.includes('VCB [VN30]'));
  assert(html.includes('3B. LIST CHUẨN BỊ BẮT ĐÁY') && html.includes('CTG [VN30]'));
  assert(html.includes('NVL (-55.20%)'));
});

// ═══════════════════════════════════════════════════════════════
// V6.1: T+ TRƯỚC PHIÊN • TRONG PHIÊN • SAU PHIÊN (M=149, M5, ATC, V1/V6)
// ═══════════════════════════════════════════════════════════════

test('V61-01', 'Universe V6.1: Chính xác 149 mã nền duy nhất (17 nhóm), TCX≠TCB, 30/30 VN30, nhóm Viettel & phân hoạch T+W+B+Thiếu=M', () => {
  assert.strictEqual(sh.SEED_INSTRUMENTS.length, 149, `Phải đúng 149 mã nền (thực tế: ${sh.SEED_INSTRUMENTS.length})`);
  assert.strictEqual(sh.SEED_GROUPS.length, 17, 'Phải đúng 17 nhóm nghiên cứu');
  assert(sh.SEED_MAP.has('TCX') && sh.SEED_MAP.has('TCB') && sh.SEED_MAP.get('TCX').sectorCode === 'SECURITIES' && sh.SEED_MAP.get('TCB').sectorCode === 'BANK');
  for (const s of ['VGI', 'CTR', 'VTP', 'VTK', 'MBB']) assert(sh.SEED_MAP.has(s), `Thiếu mã Viettel ${s}`);
  assert.strictEqual(sh.SEED_INSTRUMENTS.filter(i => i.isVn30).length, 30);

  // Kiểm phân hoạch T + W + B + insufficient === M
  const vni = makeDailyBars({ count: 70, startPrice: 1200, step: 1, volume: 500000000, startDate: '2026-09-15' });
  const evalDate = vni[vni.length - 1].dateStr;
  const metricsList = sh.SEED_INSTRUMENTS.map((inst, idx) => {
    const step = idx % 3 === 0 ? 150 : (idx % 3 === 1 ? -180 : 10);
    const bars = idx >= 145 ? [] : makeDailyBars({ count: 70, startPrice: 25000, step, volume: 1500000, startDate: '2026-09-15' });
    return sh.v61.computeV61SymbolBaseMetrics({ inst, dailyBars: bars, vnindexBars: vni, evalDateStr: evalDate });
  });
  const ms = sh.v61.classifyV5MarketState({ vnindexBars: vni, metricsList, evalDateStr: evalDate });
  const part = sh.v61.partitionAndScoreUniverse(metricsList, ms);
  assert.strictEqual(part.M, 149);
  assert.strictEqual(part.partitionCheck.exactMatch, true, `T+W+B+insufficient=${part.partitionCheck.sum} != 149`);
});

test('V61-02', 'Công thức V6.1: P(x) average tie, CMF20 flat bar safe, V6 partial coverage không chuẩn hóa & VN30 P(TV20) fallback', () => {
  const pMap = sh.v61.computePercentileMap([
    { symbol: 'A', v: 10 }, { symbol: 'B', v: 20 }, { symbol: 'C', v: 20 }, { symbol: 'D', v: 30 },
  ], x => x.v);
  assert.strictEqual(pMap.get('A'), 25);
  assert.strictEqual(pMap.get('B'), 62.5); // avg(2,3)=2.5 / 4 * 100
  assert.strictEqual(pMap.get('C'), 62.5);
  assert.strictEqual(pMap.get('D'), 100);

  const flatBars = Array.from({ length: 20 }, (_, i) => ({ open: 10000, high: 10000, low: 10000, close: 10000, volume: 1000 + i }));
  assert.strictEqual(sh.v61.computeCmf20(flatBars), 0);

  // V6 unnormalized partial coverage when unverified quality profile
  const mUnverified = {
    symbol: 'TESTX', exchange: 'HOSE', sectorCode: 'TECH', dataGate: 'PARTIAL_TECH',
    close: 25000, ma20: 24000, ma50: 23000, ma20W: null, rsi14W: null,
    atr14Pct: 2.5, clv: 0.7, lowerWickRatio: 0.2, volContracted: true, alreadyRan: false,
    cmf20: 0.1, rv5: 1.2, tv20Bil: 40, rs5: 2, rs20: 3, high20: 27000,
    isFloorLocked: false, isAtCeiling: false, profile: { verified: false },
  };
  const sc = sh.v61.scoreV6DailyCandidate(mUnverified, { stateCode: 'B' }, new Map([['TECH', { medianRs20: 1.5 }]]));
  assert.strictEqual(sc.coverageWeight, 95, 'Thiếu thẩm định DN (5đ) phải ghi coverage 95/100, không scale lên 100');
  assert.strictEqual(sc.isFullCoverage, false);
});

test('V61-03', 'stepTicks HOSE biên 10k/50k, Z1/Z2 không chồng lấn & luật lọc R ròng V1 trước làm tròn', () => {
  assert.strictEqual(sh.tickRules.stepTicks(50000, -1, 'HOSE'), 49950);
  assert.strictEqual(sh.tickRules.stepTicks(49950, 1, 'HOSE'), 50000);
  assert.strictEqual(sh.tickRules.stepTicks(10000, -1, 'HOSE'), 9990);
  assert.strictEqual(sh.tickRules.stepTicks(9990, 1, 'HOSE'), 10000);

  const r1 = sh.v61.calcNetR(55000, 50000, 48000);
  assert(r1 > 1.0 && r1 < 3.0);
  const bars = makeDailyBars({ count: 65, startPrice: 25000, step: 150, volume: 2000000, startDate: '2026-09-15' });
  const vni = makeDailyBars({ count: 65, startPrice: 1200, step: 2, volume: 500000000, startDate: '2026-09-15' });
  const m = sh.v61.computeV61SymbolBaseMetrics({ inst: sh.SEED_MAP.get('FPT'), dailyBars: bars, vnindexBars: vni, evalDateStr: bars[bars.length - 1].dateStr });
  m.partitionGroup = 'T';
  const plan = sh.v61.buildV61ZonesAndPlan(m, '2027-01-04');
  assert(plan.z1 && plan.z1.min < plan.z1.max);
  if (plan.z2) assert(plan.z2.max < plan.z1.min, 'Z2 phải thấp hơn độc lập, không chồng lấn Z1');
});

test('V61-04', '8 bảng TOP 10 đủ 10 mã không trùng, bảng Sàn bổ sung kịch bản giả định, bảng 6/7 có 5 dấu & A/B', () => {
  const vni = makeDailyBars({ count: 70, startPrice: 1200, step: 1, volume: 500000000, startDate: '2026-09-15' });
  const evalDate = vni[vni.length - 1].dateStr;
  const metricsList = sh.SEED_INSTRUMENTS.map((inst, idx) => {
    const step = idx < 35 ? 180 : (idx < 70 ? -220 : 15);
    const bars = makeDailyBars({ count: 70, startPrice: 30000, step, volume: 1800000, startDate: '2026-09-15' });
    return sh.v61.computeV61SymbolBaseMetrics({ inst, dailyBars: bars, vnindexBars: vni, evalDateStr: evalDate });
  });
  const ms = sh.v61.classifyV5MarketState({ vnindexBars: vni, metricsList, evalDateStr: evalDate });
  const part = sh.v61.partitionAndScoreUniverse(metricsList, ms);
  const dec = sh.v61.buildV61DecisionTables({ partResult: part, targetDateStr: '2027-01-04' });

  assert.strictEqual(dec.tables.length, 8, 'Phải có đúng 8 bảng TOP 10 riêng biệt');
  for (const tbl of dec.tables) {
    assert.strictEqual(tbl.rows.length, 10, `Bảng ${tbl.key} phải đủ 10 mã`);
    assert.strictEqual(new Set(tbl.rows.map(r => r.symbol)).size, 10, `Bảng ${tbl.key} không được trùng mã`);
  }
  const floorTbl = dec.tables.find(t => t.key === 'FLOOR_ESCAPE');
  assert(floorTbl.rows.some(r => r.isHypotheticalFloor), 'Thiếu mã sàn thực phải bổ sung giả định về sàn');
  const strongTbl = dec.tables.find(t => t.key === 'STRONG_LEAD');
  assert(strongTbl.rows[0].statusText.includes('A:') && strongTbl.rows[0].statusText.includes('B:'), 'Bảng khỏe phải có nhánh A/B');
  assert(/[+\-?]{5}/.test(strongTbl.rows[0].statusText), 'Bảng khỏe phải có chuỗi 5 dấu V6.1');
});

test('V61-05 & V61-06', 'M5 2 chiều + ATC trọng số 0 + Bảng Biến động ATC độc lập & Bất biến không đổi xếp hạng/lệnh', () => {
  // Tạo đủ 45 nến liên tục HOSE + 1 nến ATC 14:45 có cú kéo +2.5%
  const mkHoSeDay = (p5Px, pPx, cPx) => {
    const bars = [];
    let t = Math.floor(new Date('2026-12-31T09:15:00+07:00').getTime() / 1000);
    for (let i = 0; i < 45; i++) {
      const d = new Date(t * 1000);
      const vn = sh.calendar.toVnComponents(d);
      if (vn.hhmm >= 1130 && vn.hhmm < 1300) {
        t = Math.floor(new Date('2026-12-31T13:00:00+07:00').getTime() / 1000);
      }
      const vn2 = sh.calendar.toVnComponents(new Date(t * 1000));
      const px = vn2.hhmm === 1420 ? p5Px : (vn2.hhmm === 1425 ? pPx : 40000);
      bars.push({
        symbol: 'FPT', exchange: 'HOSE', timestamp: t, dateStr: '2026-12-31', timeLabel: vn2.timeLabel, hhmm: vn2.hhmm,
        barKind: vn2.hhmm < 1130 ? 'CONTINUOUS_AM' : 'CONTINUOUS_PM', open: px, high: px, low: px, close: px, volume: 100000, source: 'VPS',
      });
      t += 300;
    }
    bars.push({
      symbol: 'FPT', exchange: 'HOSE', timestamp: Math.floor(new Date('2026-12-31T14:45:00+07:00').getTime() / 1000),
      dateStr: '2026-12-31', timeLabel: '14:45', hhmm: 1445, barKind: 'ATC', open: cPx, high: cPx, low: cPx, close: cPx, volume: 500000, source: 'VPS',
    });
    return bars;
  };

  const aPull = sh.v61.analyzeSymbolM5AndAtc({
    symbol: 'FPT', sectorCode: 'TECH', exchange: 'HOSE',
    d1Bar: { open: 40000, high: 41000, low: 39800, close: 41000, volume: 5000000 }, prevClose: 40000,
    m5Bars: mkHoSeDay(40000, 40000, 41000), m5Source: 'VPS',
  });
  assert.strictEqual(aPull.m5CoverageStatus, 'FULL');
  assert.strictEqual(aPull.m5Label, '(kéo giật)');
  assert(Math.abs(aPull.dRaw - 2.5) < 0.01);

  const aUpcom = sh.v61.analyzeSymbolM5AndAtc({ symbol: 'ACV', exchange: 'UPCOM', d1Bar: { open: 30000, high: 31000, low: 29500, close: 30300, volume: 100000 }, prevClose: 30000, m5Bars: [] });
  assert.strictEqual(aUpcom.atcStatus, 'NOT_APPLICABLE');
  assert(aUpcom.mergedTag.includes('ATC không áp dụng'));

  const aZero = sh.v61.analyzeSymbolM5AndAtc({
    symbol: 'VCB', exchange: 'HOSE', d1Bar: { open: 40000, high: 40500, low: 39800, close: 40000, volume: 5000000 }, prevClose: 40000,
    m5Bars: mkHoSeDay(40000, 40000, 40000), m5Source: 'VPS',
  });
  const atcTbl = sh.v61.buildStandaloneAtcTable(new Map([['FPT', aPull], ['ACV', aUpcom], ['VCB', aZero]]), new Map([['FPT', { sector: 'CNTT' }]]), '2026-12-31');
  assert.strictEqual(atcTbl.top10Pull.length, 1);
  assert.strictEqual(atcTbl.top10Pull[0].symbol, 'FPT');
  assert.strictEqual(atcTbl.zeroCount, 1); // VCB excluded from Top 10 pull/dump

  // Kiểm bất biến trọng số 0: gắn nhãn kéo/đạp cực đoan không đổi TOP 1, V1 hay 8 bảng
  const vni = makeDailyBars({ count: 65, startPrice: 1200, step: 1, volume: 500000000, startDate: '2026-09-15' });
  const evalDate = vni[vni.length - 1].dateStr;
  const ml = sh.SEED_INSTRUMENTS.slice(0, 25).map((inst, i) =>
    sh.v61.computeV61SymbolBaseMetrics({ inst, dailyBars: makeDailyBars({ count: 65, startPrice: 25000, step: i % 2 === 0 ? 120 : -120, volume: 1500000, startDate: '2026-09-15' }), vnindexBars: vni, evalDateStr: evalDate })
  );
  const part = sh.v61.partitionAndScoreUniverse(ml, sh.v61.classifyV5MarketState({ vnindexBars: vni, metricsList: ml, evalDateStr: evalDate }));
  const dec = sh.v61.buildV61DecisionTables({ partResult: part, targetDateStr: '2027-01-04' });
  sh.v61.attachZeroWeightAnnotations(dec, new Map([['FPT', aPull], ['VCB', aZero]]));
  assert.strictEqual(sh.v61.assertZeroWeightInvariance(dec.coreSnapshot, dec), true);
});

test('V61-07 & V61-08', 'Run modes (TPlus_AM khóa trước 09:00, trễ, ngày nghỉ, sau giờ), word budget <=80 & HTML chunk <3850', () => {
  assert.strictEqual(sh.v61.resolveV61RunMode(new Date('2027-01-01T11:00:00+07:00')).runMode, 'HOLIDAY');
  assert.strictEqual(sh.v61.resolveV61RunMode(new Date('2027-01-04T08:10:00+07:00')).runMode, 'OFFICIAL_PRE_MARKET');
  assert.strictEqual(sh.v61.resolveV61RunMode(new Date('2027-01-04T10:30:00+07:00')).runMode, 'INTRADAY_TRIAL');
  assert.strictEqual(sh.v61.resolveV61RunMode(new Date('2027-01-04T15:30:00+07:00')).runMode, 'POST_CLOSE_TRIAL');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-v61-test-'));
  try {
    const planPath = path.join(tmpDir, 'am.json');
    const ledgerPath = path.join(tmpDir, 'led.json');
    const vni = makeDailyBars({ count: 65, startPrice: 1200, step: 1, volume: 500000000, startDate: '2026-09-25' });
    const dbs = { VNINDEX: vni, VN30: vni };
    for (const inst of sh.SEED_INSTRUMENTS) dbs[inst.symbol] = makeDailyBars({ count: 65, startPrice: 25000, step: 80, volume: 1500000, startDate: '2026-09-25' });

    const p1 = sh.v61.runV61PlanFromData({ now: new Date('2027-01-04T08:10:00+07:00'), dailyBarsBySymbol: dbs, planStorePath: planPath, ledgerFilePath: ledgerPath });
    assert.strictEqual(p1.locked, true);
    assert.strictEqual(p1.headerLabel, 'TPlus_AM_20270104 V6.1');

    // Gọi lại 08:25 -> phải tái sử dụng bản khóa đầu tiên (không ghi đè)
    const p2 = sh.v61.runV61PlanFromData({ now: new Date('2027-01-04T08:25:00+07:00'), dailyBarsBySymbol: dbs, planStorePath: planPath, ledgerFilePath: ledgerPath });
    assert.strictEqual(p2.reusedLockedPlan, true);
    assert.strictEqual(p2.runId, p1.runId);

    // Kiểm tra format sạch đẹp cho khách hàng: không <pre>, không thuật ngữ nội bộ, rõ Vùng vào & SL
    const html = sh.v61.formatV61PreOrIntraReport(p1);
    assert(!html.includes('<pre>'), 'Không được dùng hộp <pre> gây khó đọc trên Telegram');
    assert(!/\bZ1\b|\bZ2\b|Rg\/Rs1|rũ nông|rũ sâu/.test(html), 'Không được để thuật ngữ nội bộ (Z1/Z2/Rg/Rs1/rũ nông/rũ sâu)');
    assert(html.includes('Vùng vào:') && html.includes('SL:'), 'Phải hiển thị rõ Vùng vào và SL');
    const chunks = sh.v61.splitV61HtmlIntoTelegramChunks(html, 3850);
    assert(chunks.length <= 3, `Bản sáng phải gọn <= 3 tin (thực tế: ${chunks.length})`);
    assert(chunks.every(c => c.length <= 3850), 'Mọi mảnh Telegram phải <= 3850 ký tự');
    assert(chunks.every(c => (c.match(/<b>/g) || []).length === (c.match(/<\/b>/g) || []).length), 'Thẻ <b> phải cân bằng trong từng mảnh');
    assert(chunks.every(c => (c.match(/<i>/g) || []).length === (c.match(/<\/i>/g) || []).length), 'Thẻ <i> phải cân bằng trong từng mảnh');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V61-09 & V61-10', 'Sổ V1 60tr (genesis 30/12, bội 200, xuyên ≥1 bước), V6 độc lập 100cp@O (TP/SL ceil), r(X) ATC', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-v61-eod-'));
  try {
    const ledgerPath = path.join(tmpDir, 'sim_ledger.json');
    const dbs = {
      VNINDEX: [
        { dateStr: '2026-12-30', open: 1500, high: 1510, low: 1495, close: 1505, volume: 600000000 },
        { dateStr: '2026-12-31', open: 1505, high: 1512, low: 1500, close: 1510, volume: 620000000 },
      ],
      PET: [{ dateStr: '2026-12-30', open: 53000, high: 53500, low: 52500, close: 52800, volume: 1000000 }],
      FPT: [
        { dateStr: '2026-12-30', open: 44000, high: 45000, low: 43900, close: 44600, volume: 4000000 },
        { dateStr: '2026-12-31', open: 44500, high: 45200, low: 43900, close: 44900, volume: 4500000 },
      ],
    };
    const r0 = sh.v61.runV61AfterMarketReconcile({ sessionDateStr: '2026-12-30', dailyBarsBySymbol: dbs, ledgerFilePath: ledgerPath });
    assert.strictEqual(r0.ledger.navVnd, 60_000_000);
    assert.strictEqual(r0.ledger.baseVnIndexClose, 1505);
    assert.strictEqual(r0.ledger.genesisCheck20261230.find(x => x.symbol === 'PET').touched, true);

    const mockLockedAm = {
      locked: true,
      runId: 'TPlus_AM_20261231_V61',
      completedAt: '2026-12-31T08:15:00+07:00',
      top1DailyV6: { id: 'D6-20261231-FPT', symbol: 'FPT', exchange: 'HOSE', strategy: 'B:Hỗ trợ', forced: false },
      v1Inputs: [{
        symbol: 'FPT', sector: 'Công nghệ', exchange: 'HOSE',
        z1: { min: 43800, max: 44200 }, entryCeilVnd: 44200, slVnd: 43000, tp1Vnd: 46500, tp2Vnd: 49000,
      }],
      tables: [],
    };
    const r1 = sh.v61.runV61AfterMarketReconcile({
      sessionDateStr: '2026-12-31', dailyBarsBySymbol: dbs, lockedAmPlanOverride: mockLockedAm, ledgerFilePath: ledgerPath,
    });
    assert.strictEqual(r1.ledger.v1FilledTotal, 1);
    assert.strictEqual(r1.ledger.v1OpenLots[0].qty % 200, 0);
    assert.strictEqual(r1.ledger.v6.simBuyCount, 1);
    const v6Levels = sh.v61.computeV6DailyLevels(44500, 'HOSE');
    assert.strictEqual(r1.ledger.v6.openLots[0].tpVnd, v6Levels.tpVnd);
    assert.strictEqual(r1.ledger.v6.openLots[0].slVnd, v6Levels.slVnd);
    assert(r1.ledger.v6.openLots[0].tpVnd > 44500 * 1.025); // covers +2% net after 0.2%/0.3% fees

    // r(X) ATC retrace: kéo 40k -> 41k, hôm sau đóng 40.5k -> trả lại 50%
    assert.strictEqual(sh.v61.calcAtcRetracePct(40000, 41000, 40500), 50);
    assert.strictEqual(sh.v61.calcAtcRetracePct(40000, 41000, 41000), 0);
    assert.strictEqual(sh.v61.calcAtcRetracePct(40000, 41000, 40000), 100);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════════
// V7.0 (V6.2): ANTI-SHARK INSTITUTIONAL T+ DEFENSE TESTS
// ═══════════════════════════════════════════════════════════════

test('V70-01', 'Anti-Shark Fake ATC Mark-Up Veto & Pre-ATC Price Anchor (PET +6.43%/69.8% vol, VIB +1.47%/61.6% vol)', () => {
  const petBars = makeDailyBars({ count: 65, startPrice: 44000, step: 140, volume: 600000, startDate: '2026-09-25' });
  const petLast = petBars[petBars.length - 1];
  petLast.open = 51800;
  petLast.high = 53200;
  petLast.low = 49400;
  petLast.close = 53000;
  petBars[petBars.length - 2].close = 52000;

  const petAudit = {
    m5CoverageStatus: 'FULL',
    m5Label: '(kéo giật)',
    atcStatus: 'VALID',
    P: 49800,
    C: 53000,
    dRaw: 6.4257,
    klAtcPct: 69.8,
  };
  const vPet = sh.antiSharkEngine.evaluateAntiSharkVerdict({
    inst: { symbol: 'PET', isVn30: false },
    bars: petBars,
    prevClose: 52000,
    m5Audit: petAudit,
    tv20Bil: 30,
  });
  assert.strictEqual(vPet.atcM5.isFakeAtcPull, true, 'PET đỏ liên tục rồi kéo ATC +6.43% (69.8% KL) phải bị bắt');
  assert.strictEqual(vPet.atcM5.paintedGreenInAtc, true, 'Phải gắn cờ đỏ suốt phiên kéo xanh ATC');
  assert.strictEqual(vPet.anchorPriceVnd, 49800, 'Phải neo vùng mua theo giá thực trước ATC 49.80, không neo 53.00');
  assert.strictEqual(vPet.hardBlockedForTPlusBuy, true, 'PET phải bị chặn cứng khỏi danh sách mua T+');

  const vibBars = makeDailyBars({ count: 65, startPrice: 12000, step: 28, volume: 4000000, startDate: '2026-09-25' });
  const vibLast = vibBars[vibBars.length - 1];
  vibLast.close = 13800;
  const vVib = sh.antiSharkEngine.evaluateAntiSharkVerdict({
    inst: { symbol: 'VIB', isVn30: true },
    bars: vibBars,
    prevClose: 13700,
    m5Audit: { m5CoverageStatus: 'FULL', m5Label: '(kéo giật)', atcStatus: 'VALID', P: 13600, C: 13800, dRaw: 1.47, klAtcPct: 61.6 },
    tv20Bil: 59,
  });
  assert.strictEqual(vVib.atcM5.isFakeAtcPull, true, 'VIB 61.6% vol dồn ATC (+1.47%) phải bị bắt');
  assert.strictEqual(vVib.anchorPriceVnd, 13600);
  assert.strictEqual(vVib.hardBlockedForTPlusBuy, true);
});

test('V70-02', 'Anti-Shark Mathematical Bo-Cung & Blacklist Veto: SBT & PAN bị chặn, STB (VN30 thanh khoản thật) sạch', () => {
  const cache = sh.marketDataProvider.loadDailyCache();
  const dbs = cache?.barsBySymbol || {};
  if (dbs.SBT?.length >= 60 && dbs.STB?.length >= 60 && dbs.PAN?.length >= 60) {
    const sbtV = sh.antiSharkEngine.evaluateAntiSharkVerdict({ inst: sh.SEED_MAP.get('SBT'), bars: dbs.SBT });
    const stbV = sh.antiSharkEngine.evaluateAntiSharkVerdict({ inst: sh.SEED_MAP.get('STB'), bars: dbs.STB });
    const panV = sh.antiSharkEngine.evaluateAntiSharkVerdict({ inst: sh.SEED_MAP.get('PAN'), bars: dbs.PAN });
    assert.strictEqual(sbtV.boCung.isBoCung, true, `SBT phải bị phát hiện bo cung toán học (cvVol15=${sbtV.boCung.cvVol15})`);
    assert.strictEqual(sbtV.hardBlockedForTPlusBuy, true);
    assert.strictEqual(panV.isBlacklist, true, 'PAN phải bị chặn blacklist');
    assert.strictEqual(panV.hardBlockedForTPlusBuy, true);
    assert.strictEqual(stbV.boCung.isBoCung, false, `STB (Sacombank VN30) tuyệt đối không được nhận nhầm là bo cung (cvVol15=${stbV.boCung.cvVol15})`);

    // Kiểm tra cổng Universe chặn SBT & PAN
    const uni = sh.universe.buildActiveUniverse({ SBT: dbs.SBT, PAN: dbs.PAN, STB: dbs.STB });
    assert.strictEqual(uni.eligibleMap.has('SBT'), false, 'Universe phải loại SBT');
    assert.strictEqual(uni.eligibleMap.has('PAN'), false, 'Universe phải loại PAN');
  } else {
    // Synthetic fallback if cache absent
    const wash = makeDailyBars({ count: 30, startPrice: 20000, step: 50, volume: 1000000 }).map((b, i) => ({
      ...b, volume: 1000000 + ((i % 2 === 0 ? 1 : -1) * 80000), low: b.open - 50, high: b.close, close: b.close,
    }));
    const res = sh.antiSharkEngine.detectWashTradingBoCung({ bars: wash, tv20Bil: 24, isVn30: false });
    assert.strictEqual(res.isBoCung, true);
  }
});

test('V70-03', 'Anti-Shark Case thực chiến BSI tháng 12/2026: Chặn bẫy cản kẹp hàng & phân phối vol lớn (không đề xuất retest 27.0-27.5)', () => {
  const cache = sh.marketDataProvider.loadDailyCache();
  const bsiBars = cache?.barsBySymbol?.BSI || [];
  if (bsiBars.length >= 65) {
    for (const dStr of ['2026-12-23', '2026-12-24', '2026-12-29', '2026-12-30', '2026-12-31']) {
      const idx = bsiBars.findIndex(b => b.dateStr === dStr);
      if (idx < 60) continue;
      const slice = bsiBars.slice(0, idx + 1);
      const last = slice[slice.length - 1];
      const prev = slice[slice.length - 2];
      const v = sh.antiSharkEngine.evaluateAntiSharkVerdict({ inst: sh.SEED_MAP.get('BSI'), bars: slice });
      if (['2026-12-24', '2026-12-29', '2026-12-30', '2026-12-31'].includes(dStr)) {
        assert.strictEqual(v.hardBlockedForTPlusBuy, true, `BSI ngày ${dStr} phải bị khóa mua T+ (${v.trapFlags.join(',')})`);
      }
      const dnaRes = sh.dnaEntryPlanner.evaluateDnaEntryPlan({
        symbol: 'BSI', exchange: 'HOSE', sectorCode: 'SECURITIES',
        feature: {
          currentPrice: last.close,
          changePct: ((last.close - prev.close) / prev.close) * 100,
          daily: { closedBars: slice, ma9: 27000, ma20: 26300, atr14Pct: 3.5, rvolPartial: 1.0 },
        },
        dna: { medianAtrPct: 3.5, whipsawIndex: 0.30 },
      });
      if (['2026-12-24', '2026-12-29', '2026-12-30', '2026-12-31'].includes(dStr)) {
        assert.strictEqual(dnaRes.entryTactic, 'NO_BUY_OVERHEAD_WALL_OR_DISTRIBUTION', `dnaEntryPlanner BSI ${dStr} không được xúi retest`);
        assert.strictEqual(dnaRes.capMaxGrade, 'C');
        assert.strictEqual(dnaRes.customEntryZone, null);
      }
    }
  }
});

test('V70-04', 'Anti-Shark Chặn bẫy sách vở tăng trần/nóng hôm nay (VJC +6.8%): isSpikeChaseTrap = true', () => {
  const bars = makeDailyBars({ count: 65, startPrice: 140000, step: 150, volume: 800000, startDate: '2026-09-25' });
  const prevC = bars[bars.length - 2].close;
  bars[bars.length - 1].close = Math.round(prevC * 1.068);
  bars[bars.length - 1].high = Math.round(prevC * 1.069);
  const v = sh.antiSharkEngine.evaluateAntiSharkVerdict({ inst: { symbol: 'VJC', isVn30: true }, bars, prevClose: prevC });
  assert.strictEqual(v.isSpikeChaseTrap, true);
  assert.strictEqual(v.hardBlockedForTPlusBuy, true);
});

test('V70-05', 'Anti-Shark Telegram Formatter sạch đẹp: hiện tỷ trọng tiền mặt, khối 🦈 cảnh báo bẫy, không <pre>, không jargon', () => {
  const vni = makeDailyBars({ count: 65, startPrice: 1550, step: -0.5, volume: 600000000, startDate: '2026-09-25' });
  const dbs = { VNINDEX: vni, VN30: vni };
  for (const inst of sh.SEED_INSTRUMENTS) {
    dbs[inst.symbol] = makeDailyBars({ count: 65, startPrice: 25000, step: inst.symbol === 'VJC' ? 120 : -20, volume: 1800000, startDate: '2026-09-25' });
  }
  const m5Mock = new Map([
    ['PET', { m5Source: 'VPS', m5Bars: [] }],
  ]);
  // Inject a fake ATC bar via direct check on VJC surge
  const vjcArr = dbs.VJC;
  vjcArr[vjcArr.length - 1].close = Math.round(vjcArr[vjcArr.length - 2].close * 1.068);
  vjcArr[vjcArr.length - 1].high = vjcArr[vjcArr.length - 1].close;

  const plan = sh.v61.runV61PlanFromData({
    now: new Date('2027-01-01T11:00:00+07:00'),
    dailyBarsBySymbol: dbs,
    m5AuditDataBySymbol: m5Mock,
    dryRun: true,
  });
  assert(plan.sharkTrapWarnings && plan.sharkTrapWarnings.length > 0, 'Phải có cảnh báo bẫy cá mập');
  assert(!plan.v1Inputs.some(x => x.symbol === 'VJC'), 'VJC tăng trần +6.8% không được lọt v1Inputs');
  const html = sh.v61.formatV61PreOrIntraReport(plan);
  assert(html.includes('Quản trị vốn:'), 'Phải nêu tỷ trọng tiền mặt');
  assert(html.includes('TOP 10 MÃ ĐỐI ỨNG'), 'Phải đủ Top 10 mã đối ứng');
  assert(html.includes('TOP 10 CP T+'), 'Phải đủ Top 10 CP T+ & chờ mua');
  assert(html.includes('CẦN TRÁNH — BẪY CÁ MẬP'), 'Phải hiển thị khối Cần tránh ngắn gọn');
  assert(!html.includes('<pre>'), 'Không được dùng hộp <pre>');
  assert(!/\bZ1\b|\bZ2\b|Rg\/Rs1|rũ nông|rũ sâu/.test(html), 'Không được có thuật ngữ nội bộ');
  const chunks = sh.v61.splitV61HtmlIntoTelegramChunks(html, 3850);
  assert(chunks.length <= 3, `Bản sáng phải gọn <= 3 tin (thực tế: ${chunks.length})`);
  assert(chunks.every(c => (c.match(/<b>/g) || []).length === (c.match(/<\/b>/g) || []).length), 'Thẻ <b> cân bằng');
  assert(chunks.every(c => (c.match(/<i>/g) || []).length === (c.match(/<\/i>/g) || []).length), 'Thẻ <i> cân bằng');
});

console.log('\n═══════════════════════════════════════════════════════════════');
console.log(`🏁 KẾT QUẢ TEST STOCK HUNTER V7 (ANTI-SHARK): ${passed} PASSED | ${failed} FAILED`);
console.log('═══════════════════════════════════════════════════════════════\n');

if (failed > 0) process.exit(1);
