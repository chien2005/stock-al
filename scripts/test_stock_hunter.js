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
console.log('🧪 CHẠY TEST SUITE P0/P1 — AI STOCK HUNTER T+ v2.0');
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

console.log('\n═══════════════════════════════════════════════════════════════');
console.log(`🏁 KẾT QUẢ TEST STOCK HUNTER V3.0: ${passed} PASSED | ${failed} FAILED`);
console.log('═══════════════════════════════════════════════════════════════\n');

if (failed > 0) process.exit(1);
