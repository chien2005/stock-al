/**
 * V16 APEX SNIPER — QA/QC Test Matrix (V16-01 -> V16-07)
 * Khóa các hành vi cốt lõi: Rổ cơ sở + Basis, Lá chắn trưa 11:23 / Re-Anchor 12:55,
 * Ổ phục kích nhịp rũ đồng thuận cơ sở, Thu hoạch bất đối xứng 4+1, Gemini Veto Gate.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CashBasketBasisEngine,
  NewsMacroShockBridge,
  GeminiSniperGate,
  V16ApexSniperEngine,
} = require('../../../src/derivatives/v16');
const {
  VN30_FREE_FLOAT_WEIGHTS,
  TOP12_HEAVY_VN30,
} = require('../../../src/derivatives/v16/cashBasketBasisEngine');
const { EXIT_PRIORITY } = require('../../../src/derivatives/execution/exitArbiter');
const dominanceClassifier = require('../../../src/derivatives/dominanceClassifier');
const ProfitLockGuard = require('../../../src/entrade/profitLockGuard');

// 09:00 ICT ngày 28/12/2026 = 02:00Z
const DAY_OPEN_MS = Date.parse('2026-12-28T02:00:00.000Z');
const hhmmToMs = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return DAY_OPEN_MS + ((h - 9) * 60 + m) * 60_000;
};
const pad = (n) => String(n).padStart(2, '0');
const minuteToHHMM = (minFromNine) => `${pad(9 + Math.floor(minFromNine / 60))}:${pad(minFromNine % 60)}`;

function mkBar(hhmm, { open, high, low, close, volume = 500 }) {
  const body = Math.abs(close - open);
  return {
    time: hhmm,
    timestamp: Math.floor(hhmmToMs(hhmm) / 1000),
    open,
    high,
    low,
    close,
    volume,
    isGreen: close >= open,
    body,
    upperWick: high - Math.max(open, close),
    lowerWick: Math.min(open, close) - low,
  };
}

/** F1 dao động trong hộp 1800–1806 từ 09:00–09:29, Spot hộp 1795–1798 từ 09:15–09:29. */
function buildMorningBox() {
  const f1 = [];
  for (let i = 0; i < 30; i++) {
    const hhmm = minuteToHHMM(i);
    const up = i % 2 === 0;
    const base = 1801 + (i % 4);
    f1.push(mkBar(hhmm, {
      open: up ? base : base + 1,
      close: up ? base + 1 : base,
      high: i === 7 ? 1806 : base + 1.3,
      low: i === 3 ? 1800 : base - 0.4,
      volume: 500,
    }));
  }
  const spot = [];
  for (let i = 15; i < 30; i++) {
    const hhmm = minuteToHHMM(i);
    spot.push(mkBar(hhmm, {
      open: 1796.2,
      close: 1796.8,
      high: i === 20 ? 1798 : 1797.4,
      low: i === 18 ? 1795 : 1795.9,
      volume: 0,
    }));
  }
  return { f1, spot };
}

const BULL_BASKET = {
  totalStocks: 30,
  greenCount: 21,
  redCount: 6,
  top12Total: 12,
  top12Green: 9,
  top12Red: 2,
  weightedBullPct: 71,
  weightedBearPct: 18,
};

function newEngineWithBullBasket() {
  const cash = new CashBasketBasisEngine();
  cash.ingestCashBasket(BULL_BASKET, hhmmToMs('09:29'));
  const news = new NewsMacroShockBridge({ lunchMode: 'PROTECTED_RUNNER_ONLY' });
  const engine = new V16ApexSniperEngine({ selectivityMode: 'APEX_SNIPER', cashBasketEngine: cash, newsBridge: news });
  return { cash, news, engine };
}

/** Chạy tới khi gài ổ phục kích LONG ở nến 09:31. */
function armLongAmbush(engine) {
  const { f1, spot } = buildMorningBox();
  const bar0930 = mkBar('09:30', { open: 1804.6, close: 1805.2, high: 1805.5, low: 1804.4, volume: 520 });
  const spot0930 = mkBar('09:30', { open: 1797.0, close: 1797.5, high: 1797.7, low: 1796.9, volume: 0 });
  f1.push(bar0930);
  spot.push(spot0930);
  const r0 = engine.evaluateOnClosed1mBar({
    bar: bar0930, f1Closed1m: f1, spotClosed1m: spot, spotPrice: 1797.5, catalystsOverride: [],
  });

  const bar0931 = mkBar('09:31', { open: 1805.5, close: 1807.2, high: 1807.5, low: 1805.3, volume: 700 });
  const spot0931 = mkBar('09:31', { open: 1797.6, close: 1799.0, high: 1799.1, low: 1797.5, volume: 0 });
  f1.push(bar0931);
  spot.push(spot0931);
  const r1 = engine.evaluateOnClosed1mBar({
    bar: bar0931, f1Closed1m: f1, spotClosed1m: spot, spotPrice: 1799.0, catalystsOverride: [],
  });
  return { f1, spot, r0, r1 };
}

// ─────────────────────────────────────────────────────────────────────────────
test('V16-01a Rổ cơ sở: tự tính %thay đổi từ giá/tham chiếu, bỏ qua changePc không dấu của VPS', () => {
  const cash = new CashBasketBasisEngine();
  const syms = Object.keys(VN30_FREE_FLOAT_WEIGHTS).slice(0, 30);
  assert.ok(syms.length >= 30, 'Bảng tỷ trọng free-float phải đủ 30 mã VN30');
  const raw = syms.map((sym, i) => {
    const r = 30;
    const isRed = i >= 20;
    return { sym, r, lastPrice: isRed ? r * 0.99 : r * 1.01, changePc: 1.0 /* VPS không dấu */ };
  });
  const snap = cash.ingestCashBasket({ raw }, hhmmToMs('10:00'));
  assert.equal(snap.totalStocks, 30);
  assert.equal(snap.greenCount, 20);
  assert.equal(snap.redCount, 10, 'Mã đỏ phải được nhận diện đỏ dù changePc không dấu');
  const expectedTop12 = TOP12_HEAVY_VN30.filter(s => syms.includes(s)).length;
  assert.equal(snap.top12Total, expectedTop12);
  assert.ok(Math.abs(snap.weightedBullPct + snap.weightedBearPct - 100) < 0.05);
  // Free-float weighting: tỷ trọng xanh khác tỷ lệ đếm thuần 66.67% (trừ khi trùng hợp)
  assert.ok(Number.isFinite(snap.weightedAvgChangePct));
});

test('V16-01b Basis: phát hiện KÉO F1 LÁO (fake pump) và chặn LONG đuổi giá', () => {
  const cash = new CashBasketBasisEngine();
  const t0 = hhmmToMs('10:00');
  cash.ingestCashBasket({ totalStocks: 30, greenCount: 8, redCount: 15, top12Total: 12, top12Green: 3, top12Red: 7, weightedBullPct: 30, weightedBearPct: 55 }, t0);
  cash.ingestPrices({ f1Price: 1800.0, spotPrice: 1795.0, ts: t0 });
  cash.ingestPrices({ f1Price: 1801.0, spotPrice: 1795.1, ts: t0 + 60_000 });
  cash.ingestPrices({ f1Price: 1801.8, spotPrice: 1795.15, ts: t0 + 120_000 });
  const m = cash.ingestPrices({ f1Price: 1802.5, spotPrice: 1795.2, ts: t0 + 180_000 });
  assert.equal(m.manipulationFlag, 'DERIVATIVES_FAKE_PUMP');
  assert.ok(m.basisStretch3m >= 1.6);
  assert.equal(m.blocksLongChase, true);
  const v = cash.verifyBreakoutConsensus('LONG', { fExcessPts: 1.0, sExcessPts: 0.5 });
  assert.equal(v.aligned, false);
  assert.equal(v.reasonCode, 'DERIVATIVES_FAKE_PUMP_VETO');
});

test('V16-01c Live Cash-Hold Cancel: Spot sập lại vào hộp hoặc rổ trụ lật đỏ -> hủy phục kích LONG', () => {
  const cash = new CashBasketBasisEngine();
  cash.ingestCashBasket(BULL_BASKET, hhmmToMs('09:40'));
  const collapse = cash.shouldCancelArmedAmbush({ side: 'LONG', spotPrice: 1796.5, spotBoxHigh: 1798, spotBoxLow: 1795 });
  assert.equal(collapse.cancel, true);
  assert.equal(collapse.reasonCode, 'CASH_SPOT_COLLAPSED_INSIDE_BOX');
  const hold = cash.shouldCancelArmedAmbush({ side: 'LONG', spotPrice: 1797.9, spotBoxHigh: 1798, spotBoxLow: 1795 });
  assert.equal(hold.cancel, false);

  cash.ingestCashBasket({ totalStocks: 30, greenCount: 8, redCount: 19, top12Total: 12, top12Green: 3, top12Red: 8, weightedBullPct: 25, weightedBearPct: 64 }, hhmmToMs('09:41'));
  const flip = cash.shouldCancelArmedAmbush({ side: 'LONG', spotPrice: 1798.5, spotBoxHigh: 1798, spotBoxLow: 1795 });
  assert.equal(flip.cancel, true);
  assert.equal(flip.reasonCode, 'CASH_BREADTH_FLIPPED_BEARISH');
});

// ─────────────────────────────────────────────────────────────────────────────
test('V16-02a Lá chắn trưa 11:23: 5 HĐ chưa TP1 -> đóng 100%; đã TP1 + đệm -> giữ đúng 1 Runner', () => {
  const news = new NewsMacroShockBridge({ lunchMode: 'PROTECTED_RUNNER_ONLY' });
  const nowMs = hhmmToMs('11:25');

  const pre = news.evaluatePreLunchShield({ timeHHMM: '11:15', position: { side: 'LONG', confirmedQty: 5, avgEntryPrice: 1800 }, currentPrice: 1801, nowMs, catalystsOverride: [] });
  assert.equal(pre.action, 'NONE');
  assert.equal(pre.blockNewEntries, false);

  const r1 = news.evaluatePreLunchShield({
    timeHHMM: '11:25',
    position: { positionId: 'P1', side: 'LONG', confirmedQty: 5, avgEntryPrice: 1800, hardStop: 1795, tp1Hit: false },
    currentPrice: 1802,
    nowMs,
    catalystsOverride: [],
  });
  assert.equal(r1.action, 'CLOSE');
  assert.equal(r1.proposal.reasonCode, 'PRE_LUNCH_UNPROTECTED_FLATTEN');
  assert.equal(r1.proposal.closeQty, 5);
  assert.equal(r1.blockNewEntries, true);

  const r2 = news.evaluatePreLunchShield({
    timeHHMM: '11:24',
    position: { positionId: 'P2', side: 'LONG', confirmedQty: 3, avgEntryPrice: 1800, hardStop: 1798.8, tp1Hit: true },
    currentPrice: 1805,
    nowMs,
    catalystsOverride: [],
  });
  assert.equal(r2.action, 'REDUCE');
  assert.equal(r2.proposal.reasonCode, 'PRE_LUNCH_TRIM_TO_1_RUNNER');
  assert.equal(r2.proposal.closeQty, 2);
  assert.equal(r2.proposal.newHardStop, 1801.5);

  const r3 = news.evaluatePreLunchShield({
    timeHHMM: '11:26',
    position: { positionId: 'P3', side: 'LONG', confirmedQty: 1, avgEntryPrice: 1800, hardStop: 1801.5, tp1Hit: true },
    currentPrice: 1805,
    nowMs,
    catalystsOverride: [],
  });
  assert.equal(r3.action, 'HOLD_PROTECTED_RUNNER');

  // Runner chưa đủ đệm +4.5đ -> vẫn đóng
  const r4 = news.evaluatePreLunchShield({
    timeHHMM: '11:26',
    position: { positionId: 'P4', side: 'LONG', confirmedQty: 1, avgEntryPrice: 1800, hardStop: 1798.8, tp1Hit: true },
    currentPrice: 1803,
    nowMs,
    catalystsOverride: [],
  });
  assert.equal(r4.action, 'CLOSE');
});

test('V16-02b Lá chắn trưa: chế độ CLOSE_ALL_1123 hoặc tin vĩ mô ngược chiều -> đóng toàn bộ', () => {
  const nowMs = hhmmToMs('11:25');
  const pos = { positionId: 'P5', side: 'LONG', confirmedQty: 1, avgEntryPrice: 1800, hardStop: 1801.5, tp1Hit: true };

  const closeAll = new NewsMacroShockBridge({ lunchMode: 'CLOSE_ALL_1123' });
  const a = closeAll.evaluatePreLunchShield({ timeHHMM: '11:25', position: pos, currentPrice: 1806, nowMs, catalystsOverride: [] });
  assert.equal(a.action, 'CLOSE');
  assert.equal(a.proposal.reasonCode, 'PRE_LUNCH_SHIELD_FLATTEN');

  const protectedMode = new NewsMacroShockBridge({ lunchMode: 'PROTECTED_RUNNER_ONLY' });
  const bearish = [{
    newsId: 'N-BEAR',
    title: 'Ngân hàng Nhà nước bất ngờ siết room tín dụng khẩn cấp',
    sentiment: 'BEARISH',
    impactStrength: 9,
    impactScope: 'MACRO',
    publishedMs: nowMs - 20 * 60_000,
  }];
  const b = protectedMode.evaluatePreLunchShield({ timeHHMM: '11:25', position: pos, currentPrice: 1806, nowMs, catalystsOverride: bearish });
  assert.equal(b.action, 'CLOSE');
  assert.equal(b.proposal.reasonCode, 'PRE_LUNCH_SHIELD_FLATTEN');
});

test('V16-02c Re-Anchor 12:55: tin Thủ tướng cực tốt giờ trưa -> phá khóa sáng, cấm SHORT, thoát Runner SHORT lúc 13:00 (P0)', () => {
  dominanceClassifier.resetClassification();
  try {
    const news = new NewsMacroShockBridge({ lunchMode: 'PROTECTED_RUNNER_ONLY' });
    const nowMs = hhmmToMs('12:55');
    const bull = [{
      newsId: 'N-PM',
      title: 'Thủ tướng chỉ đạo giảm mạnh lãi suất, hỗ trợ thị trường chứng khoán',
      sentiment: 'BULLISH',
      impactStrength: 9,
      impactScope: 'MACRO',
      publishedMs: nowMs - 30 * 60_000,
    }];
    const shortRunner = { positionId: 'P-S', side: 'SHORT', confirmedQty: 1, avgEntryPrice: 1810, hardStop: 1806, tp1Hit: true };
    const res = news.runMiddayMacroReAnchor({ nowMs, activePosition: shortRunner, catalystsOverride: bull });
    assert.equal(res.shock.state, 'CRITICAL_BULL_SHOCK');
    assert.equal(res.dominanceOverridden, true);
    assert.ok(res.pendingPostLunchExit);

    assert.equal(dominanceClassifier.isDirectionAllowed('SHORT', nowMs + 60_000).allowed, false);
    assert.equal(dominanceClassifier.isDirectionAllowed('LONG', nowMs + 60_000).allowed, true);

    const exit = news.consumePostLunchOpeningExit(shortRunner, 1812, hhmmToMs('13:00'));
    assert.ok(exit);
    assert.equal(exit.reasonCode, 'MIDDAY_MACRO_FLIP_EMERGENCY');
    assert.equal(exit.priority, EXIT_PRIORITY.P0_HARD_RISK);
    assert.equal(exit.closeQty, 1);
    // Chỉ tiêu thụ đúng 1 lần
    assert.equal(news.consumePostLunchOpeningExit(shortRunner, 1812, hhmmToMs('13:00')), null);

    // Không có tin sốc -> không override
    const calm = new NewsMacroShockBridge({ lunchMode: 'PROTECTED_RUNNER_ONLY' });
    const r2 = calm.runMiddayMacroReAnchor({ nowMs, activePosition: shortRunner, catalystsOverride: [] });
    assert.equal(r2.dominanceOverridden, false);
    assert.equal(r2.pendingPostLunchExit, null);
  } finally {
    dominanceClassifier.resetClassification();
  }
});

test('V16-02d Cầu chì trong phiên: tin tốt + VN30 dựng đứng khi đang SHORT -> thoát khẩn P0', () => {
  const news = new NewsMacroShockBridge({ lunchMode: 'PROTECTED_RUNNER_ONLY' });
  const cash = new CashBasketBasisEngine();
  const t0 = hhmmToMs('10:20');
  cash.ingestCashBasket({ totalStocks: 30, greenCount: 24, redCount: 3, top12Total: 12, top12Green: 10, top12Red: 1, weightedBullPct: 80, weightedBearPct: 8 }, t0);
  cash.ingestPrices({ f1Price: 1800, spotPrice: 1796, ts: t0 });
  cash.ingestPrices({ f1Price: 1802, spotPrice: 1797.5, ts: t0 + 90_000 });
  cash.ingestPrices({ f1Price: 1804, spotPrice: 1799.4, ts: t0 + 180_000 });
  const catalysts = [{ title: 'Chính phủ công bố gói hỗ trợ', sentiment: 'BULLISH', impactStrength: 8, impactScope: 'MACRO', publishedMs: t0 }];
  const pos = { positionId: 'P-S2', side: 'SHORT', confirmedQty: 5, avgEntryPrice: 1801 };
  const flip = news.evaluateIntradayEmergencyFlip({ position: pos, currentPrice: 1804, cashBasketEngine: cash, nowMs: t0 + 180_000, catalystsOverride: catalysts });
  assert.ok(flip);
  assert.equal(flip.reasonCode, 'NEWS_CASH_SURGE_FLIP_EMERGENCY');
  assert.equal(flip.priority, EXIT_PRIORITY.P0_HARD_RISK);
  // Không có tin -> không thoát chỉ vì nhiễu cơ sở
  assert.equal(news.evaluateIntradayEmergencyFlip({ position: pos, currentPrice: 1804, cashBasketEngine: cash, nowMs: t0 + 180_000, catalystsOverride: [] }), null);
});

// ─────────────────────────────────────────────────────────────────────────────
test('V16-03a Khung giờ khóa nhiễu: 09:00–09:29, 11:09–12:59, 13:00–13:14, sau 14:05', () => {
  const engine = new V16ApexSniperEngine({ selectivityMode: 'APEX_SNIPER' });
  assert.equal(engine.getWindowStatus('08:59').tradable, false);
  assert.equal(engine.getWindowStatus('09:15').reasonCode, 'MORNING_IB_FORMATION_0900_0930');
  assert.equal(engine.getWindowStatus('09:30').tradable, true);
  assert.equal(engine.getWindowStatus('11:08').tradable, true);
  assert.equal(engine.getWindowStatus('11:20').tradable, false);
  assert.equal(engine.getWindowStatus('13:05').reasonCode, 'POST_LUNCH_IB_FORMATION_1300_1315');
  assert.equal(engine.getWindowStatus('13:15').windowTag, 'PM');
  assert.equal(engine.getWindowStatus('14:10').reasonCode, 'LATE_CALL_MARGIN_ATC_LOCK');
});

test('V16-03b Phá hộp đồng thuận cơ sở -> GÀI Ổ PHỤC KÍCH (không đuổi giá), nhịp rũ chạm vùng -> BÓP CÒ 4+1', () => {
  const { engine } = newEngineWithBullBasket();
  const { f1, spot, r0, r1 } = armLongAmbush(engine);

  assert.equal(r0.action, 'NO_TRADE');
  const box = engine.boxes.AM;
  assert.ok(box, 'Hộp AM phải được dựng lúc 09:30');
  assert.equal(box.fHigh, 1806);
  assert.equal(box.fLow, 1800);
  assert.equal(box.sHigh, 1798);
  assert.equal(box.widthValid, true);

  assert.equal(r1.action, 'ARM_AMBUSH', `Kỳ vọng ARM_AMBUSH nhưng nhận ${r1.action}/${r1.reasonCode}`);
  const amb = r1.armedAmbush;
  assert.equal(amb.side, 'LONG');
  assert.equal(amb.limitPrice, 1804.9);
  assert.equal(amb.ambushTriggerPx, 1804.9);
  assert.equal(amb.hardStop, 1800.3);
  assert.ok(amb.slDistance >= 3.0 && amb.slDistance <= 6.2, 'HardStop cấu trúc phải trong 3.0–6.2đ');
  assert.ok(amb.sniperScore >= 82);

  // Nến 09:32: F1 nhúng rũ về 1804.7 trong khi VN30 Spot vẫn giữ trên mép hộp
  const bar0932 = mkBar('09:32', { open: 1807.0, close: 1805.8, high: 1807.2, low: 1804.7, volume: 600 });
  const spot0932 = mkBar('09:32', { open: 1798.8, close: 1798.5, high: 1798.9, low: 1798.2, volume: 0 });
  f1.push(bar0932);
  spot.push(spot0932);
  const r2 = engine.evaluateOnClosed1mBar({ bar: bar0932, f1Closed1m: f1, spotClosed1m: spot, spotPrice: 1798.5, catalystsOverride: [] });
  assert.equal(r2.action, 'FIRE_SNIPER_ENTRY', `Kỳ vọng FIRE nhưng nhận ${r2.action}/${r2.reasonCode}`);
  const c = r2.candidate;
  assert.equal(c.entryPrice, 1804.9);
  assert.equal(c.hardStop, 1800.3);
  assert.equal(c.tp1, 1809.1);
  assert.equal(c.harvestRules.harvestProfile, 'V16_ASYMMETRIC_4_1');
  assert.equal(c.harvestRules.tp1ScaleOutRatio, 0.8);
  assert.equal(c.harvestRules.tp1LockOffset, -1.2);
  assert.equal(engine.armedAmbush, null);
});

test('V16-03c Spot sập ngược vào hộp khi đang treo phục kích -> HỦY 0đ (né cú quét)', () => {
  const { engine } = newEngineWithBullBasket();
  const { f1, spot, r1 } = armLongAmbush(engine);
  assert.equal(r1.action, 'ARM_AMBUSH');

  // Spot nến 09:32 tụt về 1796.0 < 1798 - 1.2 => khi xét nến 09:33 (prevSpot = 09:32) phải hủy
  const bar0932 = mkBar('09:32', { open: 1807.0, close: 1806.4, high: 1807.1, low: 1806.1, volume: 600 });
  const spot0932 = mkBar('09:32', { open: 1798.8, close: 1796.0, high: 1798.8, low: 1795.9, volume: 0 });
  f1.push(bar0932);
  spot.push(spot0932);
  engine.evaluateOnClosed1mBar({ bar: bar0932, f1Closed1m: f1, spotClosed1m: spot, spotPrice: 1798.0, catalystsOverride: [] });

  const bar0933 = mkBar('09:33', { open: 1806.4, close: 1805.8, high: 1806.5, low: 1804.7, volume: 600 });
  const spot0933 = mkBar('09:33', { open: 1796.0, close: 1795.8, high: 1796.2, low: 1795.6, volume: 0 });
  f1.push(bar0933);
  spot.push(spot0933);
  const r3 = engine.evaluateOnClosed1mBar({ bar: bar0933, f1Closed1m: f1, spotClosed1m: spot, spotPrice: 1795.8, catalystsOverride: [] });
  assert.notEqual(r3.action, 'FIRE_SNIPER_ENTRY');
  assert.equal(engine.armedAmbush, null);
  assert.equal(engine.stats.ambushesFilledToday, 0);
  assert.ok(engine.stats.ambushesCancelledByCashToday >= 1);
});

test('V16-03d Fast tick: Spot sập -> hủy; F1 nhúng vào vùng mà Spot giữ -> khớp intra-bar', () => {
  const a = newEngineWithBullBasket();
  assert.equal(armLongAmbush(a.engine).r1.action, 'ARM_AMBUSH');
  const cancel = a.engine.evaluateOnFastTick({ f1Price: 1806.5, spotPrice: 1796.2, timeHHMM: '09:32', nowMs: hhmmToMs('09:32') + 10_000, catalystsOverride: [] });
  assert.equal(cancel.action, 'CANCEL_AMBUSH');
  assert.equal(cancel.reasonCode, 'CASH_SPOT_COLLAPSED_INSIDE_BOX');

  const b = newEngineWithBullBasket();
  assert.equal(armLongAmbush(b.engine).r1.action, 'ARM_AMBUSH');
  const wait = b.engine.evaluateOnFastTick({ f1Price: 1806.8, spotPrice: 1798.6, timeHHMM: '09:32', nowMs: hhmmToMs('09:32') + 4_000, catalystsOverride: [] });
  assert.equal(wait.action, 'WAIT_AMBUSH');
  const fire = b.engine.evaluateOnFastTick({ f1Price: 1804.8, spotPrice: 1798.4, timeHHMM: '09:32', nowMs: hhmmToMs('09:32') + 8_000, catalystsOverride: [] });
  assert.equal(fire.action, 'FIRE_SNIPER_ENTRY');
  assert.equal(fire.candidate.entryPrice, 1804.8);
});

// ─────────────────────────────────────────────────────────────────────────────
test('V16-04 Quản trị luận điểm: Cash-Fakeout Abort qua trục giữa hộp & Stale Momentum Scratch', () => {
  const { engine } = newEngineWithBullBasket();
  const { f1, spot } = armLongAmbush(engine);
  const bar0932 = mkBar('09:32', { open: 1807.0, close: 1805.8, high: 1807.2, low: 1804.7, volume: 600 });
  f1.push(bar0932);
  spot.push(mkBar('09:32', { open: 1798.8, close: 1798.5, high: 1798.9, low: 1798.2, volume: 0 }));
  const fired = engine.evaluateOnClosed1mBar({ bar: bar0932, f1Closed1m: f1, spotClosed1m: spot, spotPrice: 1798.5, catalystsOverride: [] });
  assert.equal(fired.action, 'FIRE_SNIPER_ENTRY');

  const fillTs = hhmmToMs('09:33');
  engine.recordEntryFilled(fired.candidate, { firstFillTs: fillTs });
  assert.equal(engine.tradesExecutedByWindow.AM, 1);
  const pos = { positionId: 'V16P', side: 'LONG', confirmedQty: 5, avgEntryPrice: 1804.9, hardStop: 1800.3, tp1Hit: false, firstFillTs: fillTs };

  // Nhịp rung lắc bình thường quanh điểm phục kích 1804.8 (trên fMid 1803) KHÔNG bị tự cắt non!
  const n1 = engine.evaluateOpenPositionThesis({ position: pos, bar: mkBar('09:33', { open: 1805.2, close: 1804.8, high: 1805.4, low: 1804.5 }), spotPrice: 1798.1, nowMs: hhmmToMs('09:34') });
  assert.equal(n1, null);
  const n2 = engine.evaluateOpenPositionThesis({ position: pos, bar: mkBar('09:34', { open: 1804.8, close: 1804.6, high: 1805.0, low: 1804.4 }), spotPrice: 1797.8, nowMs: hhmmToMs('09:35') });
  assert.equal(n2, null, 'Nhịp nhúng rũ trên trục giữa hộp không được cắt non!');

  // Khi cả F1 (<= 1802.5 < fMid-0.3) lẫn Spot (<= 1796.2 < sMid) gãy sâu qua trục giữa hộp -> Abort sớm trước HardStop 1800.3
  const abort = engine.evaluateOpenPositionThesis({ position: pos, bar: mkBar('09:35', { open: 1804.2, close: 1802.4, high: 1804.3, low: 1802.2 }), spotPrice: 1796.2, nowMs: hhmmToMs('09:36') });
  assert.ok(abort);
  assert.equal(abort.reasonCode, 'V16_CASH_FAKEOUT_ABORT');
  assert.equal(abort.closeQty, 5);
  assert.ok(1804.9 - abort.triggerPrice < fired.candidate.slDistance);

  // Đã quota cửa sổ AM -> không gài thêm lệnh
  const bar0940 = mkBar('09:40', { open: 1805.5, close: 1807.2, high: 1807.5, low: 1805.3, volume: 700 });
  const q = engine.evaluateOnClosed1mBar({ bar: bar0940, f1Closed1m: [...f1, bar0940], spotClosed1m: spot, spotPrice: 1798.8, catalystsOverride: [] });
  assert.equal(q.action, 'NO_TRADE');
  assert.equal(q.reasonCode, 'WINDOW_AM_QUOTA_COMPLETED');

  // Stale scratch: 21 phút chưa TP1, lãi +2.0đ, cơ sở lịm + rổ yếu
  const cash2 = new CashBasketBasisEngine();
  const t0 = hhmmToMs('10:00');
  cash2.ingestCashBasket({ totalStocks: 30, greenCount: 12, redCount: 14, top12Total: 12, top12Green: 5, top12Red: 6, weightedBullPct: 42, weightedBearPct: 47 }, t0);
  cash2.ingestPrices({ f1Price: 1807.4, spotPrice: 1799.0, ts: t0 });
  cash2.ingestPrices({ f1Price: 1807.6, spotPrice: 1799.0, ts: t0 + 300_000 });
  const eng2 = new V16ApexSniperEngine({ selectivityMode: 'APEX_SNIPER', cashBasketEngine: cash2 });
  eng2.recordEntryFilled({ setupId: 'S', setupType: 'CASH_CONFIRMED_SHAKEOUT_AMBUSH', side: 'LONG', windowTag: 'AM', box: null }, { firstFillTs: t0 - 16 * 60_000 });
  const stalePos = { positionId: 'V16S', side: 'LONG', confirmedQty: 5, avgEntryPrice: 1805.6, hardStop: 1800.4, firstFillTs: t0 - 16 * 60_000 };
  const scratch = eng2.evaluateOpenPositionThesis({ position: stalePos, bar: mkBar('10:05', { open: 1807.5, close: 1807.6, high: 1807.8, low: 1807.3 }), spotPrice: 1799.0, nowMs: t0 + 300_000 });
  assert.ok(scratch);
  assert.equal(scratch.reasonCode, 'V16_STALE_MOMENTUM_SCRATCH');
});

test('V16-04b Thế đánh 2: EXTREME_BASIS_TRAP_REVERSAL bắt đỉnh kéo F1 láo lệch cơ sở', () => {
  const cash = new CashBasketBasisEngine();
  const engine = new V16ApexSniperEngine({ selectivityMode: 'APEX_SNIPER', cashBasketEngine: cash });
  const bars = [];
  // 20 nến tích lũy quanh VWAP ~ 1800 với khối lượng cao để neo VWAP, sau đó F1 kéo dựng đứng láo lên 1811 trong khi Spot đứng yên
  for (let i = 0; i < 20; i++) {
    bars.push(mkBar(minuteToHHMM(15 + i), { open: 1800, close: 1800.3, high: 1800.5, low: 1799.8, volume: 1200 }));
  }
  for (let k = 0; k < 4; k++) {
    const base = 1801 + k * 2.5;
    bars.push(mkBar(minuteToHHMM(35 + k), { open: base, close: base + 2.3, high: base + 2.4, low: base - 0.1, volume: 600 }));
  }
  const tPump = hhmmToMs('09:36');
  cash.ingestCashBasket({ totalStocks: 30, greenCount: 7, redCount: 16, top12Total: 12, top12Green: 2, top12Red: 8, weightedBullPct: 24, weightedBearPct: 62 }, tPump);
  cash.ingestPrices({ f1Price: 1804.0, spotPrice: 1796.0, ts: tPump });
  cash.ingestPrices({ f1Price: 1809.5, spotPrice: 1796.1, ts: tPump + 120_000 });
  // Nến rút râu đỏ giảm từ đỉnh 1811.2 đóng tại 1807.5 (hardStop = 1812.1 -> slDist = 4.6đ, cách VWAP > 6.5đ)
  const trapBar = mkBar('09:39', { open: 1809.6, high: 1811.2, low: 1807.3, close: 1807.5, volume: 1500 });
  bars.push(trapBar);
  const res = engine.evaluateOnClosed1mBar({
    bar: trapBar,
    f1Closed1m: bars,
    spotClosed1m: [],
    spotPrice: 1796.2,
    nowMs: hhmmToMs('09:40'),
    catalystsOverride: [],
  });
  assert.equal(res.action, 'FIRE_SNIPER_ENTRY');
  assert.equal(res.candidate.setupType, 'EXTREME_BASIS_TRAP_REVERSAL');
  assert.equal(res.candidate.side, 'SHORT');
  assert.equal(res.candidate.harvestRules.harvestProfile, 'V16_ASYMMETRIC_4_1');
});

// ─────────────────────────────────────────────────────────────────────────────
test('V16-05 Thu hoạch bất đối xứng 4+1: TP1 chốt 4/5 HĐ, Runner -1.2đ, tổng 5 HĐ luôn lãi ròng > +10đ', () => {
  const v16Rules = new V16ApexSniperEngine({ selectivityMode: 'APEX_SNIPER' })._buildHarvestContract();
  const pos = { positionId: 'H1', side: 'LONG', avgEntryPrice: 1780, hardStop: 1775, confirmedQty: 5, initialQty: 5, harvestRules: v16Rules };
  const guard = new ProfitLockGuard(pos);
  const tp1 = guard.proposePriceTick(1784.0, Date.now(), pos);
  assert.equal(tp1.action, 'REDUCE');
  assert.equal(tp1.closeQty, 4);
  assert.equal(tp1.newHardStop, 1778.8);

  // Kịch bản xấu nhất sau TP1: Runner bị quét về SL -1.2đ
  const worstCaseNet = 4 * 4.0 + 1 * (1778.8 - 1780);
  assert.ok(worstCaseNet > 10, `Lãi ròng tệ nhất phải > +10đ, nhận ${worstCaseNet}`);
  const feesAndSlip = 5 * 0.7;
  assert.ok(worstCaseNet - feesAndSlip > 10);

  // Runner 1 HĐ chạm +6.5đ -> nâng SL lên Entry +4.0 (không chốt thêm)
  const runner = { ...pos, confirmedQty: 1, tp1Hit: true, hardStop: 1778.8 };
  const tp2 = new ProfitLockGuard(runner).proposePriceTick(1786.5, Date.now(), runner);
  assert.equal(tp2.action, 'TIGHTEN_STOP');
  assert.equal(tp2.newHardStop, 1784.0);

  // Runner đạt TP3 -> chốt hết
  const runner3 = { ...runner, tp2Hit: true, hardStop: 1784.0, tp3: 1791.5 };
  const tp3 = new ProfitLockGuard(runner3).proposePriceTick(1791.4, Date.now(), runner3);
  assert.equal(tp3.action, 'CLOSE');
  assert.equal(tp3.reasonCode, 'TP3_TARGET_HIT');

  // Tài khoản 1 HĐ: đạt +4.0đ khóa lãi dương +1.2đ
  const single = { positionId: 'H2', side: 'LONG', avgEntryPrice: 1780, hardStop: 1775, confirmedQty: 1, initialQty: 1, harvestRules: v16Rules };
  const one = new ProfitLockGuard(single).proposePriceTick(1784.0, Date.now(), single);
  assert.equal(one.action, 'TIGHTEN_STOP');
  assert.equal(one.newHardStop, 1781.2);

  // SHORT đối xứng
  const shortPos = { positionId: 'H3', side: 'SHORT', avgEntryPrice: 1800, hardStop: 1805, confirmedQty: 5, initialQty: 5, harvestRules: v16Rules };
  const s1 = new ProfitLockGuard(shortPos).proposePriceTick(1796.0, Date.now(), shortPos);
  assert.equal(s1.closeQty, 4);
  assert.equal(s1.newHardStop, 1801.2);
});

test('V16-05b Vị thế không phải V16 vẫn giữ nguyên luật V15 (không hồi quy)', () => {
  const legacy = { positionId: 'L1', side: 'LONG', avgEntryPrice: 1780, hardStop: 1776, initialHardStop: 1776, confirmedQty: 5, initialQty: 5 };
  const p = new ProfitLockGuard(legacy).proposePriceTick(1784.4, Date.now(), legacy);
  assert.ok(p, 'TP1 V15 (+4.5đ ±0.2) phải kích hoạt ở +4.4đ');
  assert.equal(p.action, 'REDUCE');
  assert.notEqual(p.closeQty, 4, 'V15 không được dùng tỷ lệ 80% của V16');
  assert.equal(p.newHardStop, 1778.8);
  const notYet = new ProfitLockGuard(legacy).proposePriceTick(1784.0, Date.now(), legacy);
  assert.equal(notYet.action, 'HOLD', 'V15 chưa tới TP1 ở +4.0đ');
});

// ─────────────────────────────────────────────────────────────────────────────
test('V16-06 Gemini Veto Gate: VETO_TRAP chặn, APPROVE cho qua, timeout -> fallback định lượng', async () => {
  const candidate = { side: 'LONG', setupType: 'CASH_CONFIRMED_SHAKEOUT_AMBUSH', entryPrice: 1805.6, hardStop: 1800.4, tp1: 1809.6, tp3: 1817.1, sniperScore: 92 };

  const veto = new GeminiSniperGate({ enabled: true, timeoutMs: 500, aiClientFn: async () => ({ verdict: 'VETO_TRAP', reason: 'Khối ngoại xả mạnh' }) });
  const v = await veto.evaluateSniperCandidate({ candidate });
  assert.equal(v.allowed, false);
  assert.equal(v.verdict, 'VETO_TRAP');
  assert.equal(veto.stats.vetoedCount, 1);

  const approve = new GeminiSniperGate({ enabled: true, timeoutMs: 500, aiClientFn: async () => '```json\n{"verdict":"APPROVE","confidence":88,"reason":"ok"}\n```' });
  const a = await approve.evaluateSniperCandidate({ candidate });
  assert.equal(a.allowed, true);
  assert.equal(a.verdict, 'APPROVE');

  const slow = new GeminiSniperGate({ enabled: true, timeoutMs: 50, aiClientFn: () => new Promise(resolve => setTimeout(() => resolve({ verdict: 'VETO_TRAP' }), 400)) });
  const s = await slow.evaluateSniperCandidate({ candidate });
  assert.equal(s.allowed, true);
  assert.equal(s.fallback, true);
  assert.equal(s.verdict, 'FALLBACK_QUANT_APPROVE');
  assert.ok(s.latencyMs < 1800);

  const off = new GeminiSniperGate({ enabled: false });
  const o = await off.evaluateSniperCandidate({ candidate });
  assert.equal(o.allowed, true);
  assert.equal(o.verdict, 'GATE_DISABLED_QUANT_APPROVE');
});

// ─────────────────────────────────────────────────────────────────────────────
test('V16-07 Bảng trạng thái /v16 hiển thị đúng trên Telegram', () => {
  const volumeScalper = require('../../../src/derivatives/volumeScalper');
  const { formatV16StatusMessage } = require('../../../src/botHandler');
  const status = volumeScalper.getV16Status();
  assert.ok(status.sniper);
  assert.ok(['APEX_SNIPER', 'ACTIVE_SNIPER'].includes(status.sniper.selectivityMode));
  const msg = formatV16StatusMessage(status, volumeScalper.getState());
  assert.equal(typeof msg, 'string');
  assert.match(msg, /V16/);
  assert.match(msg, /APEX|ACTIVE/);
});

// ─────────────────────────────────────────────────────────────────────────────
test('V16-08 Bài học 29/12: Cô lập nến trong ngày & Khóa kiệt sức biên độ ngày (>= 26đ từ đáy/đỉnh ngày)', () => {
  const { engine } = newEngineWithBullBasket();
  const { f1, spot } = buildMorningBox();

  // Thêm nến ngày hôm trước ở vùng 1740 -> updateEquilibriumBoxes phải tự cô lập đúng ngày hôm nay (width = 6.0đ)
  const yesterdayBar = {
    ...mkBar('09:10', { open: 1740, high: 1742, low: 1738, close: 1741, volume: 800 }),
    timestamp: Math.floor((DAY_OPEN_MS - 24 * 3600_000) / 1000),
  };
  engine.updateEquilibriumBoxes([yesterdayBar, ...f1], spot, '09:30');
  assert.equal(engine.boxes.AM.fWidth, 6);
  assert.equal(engine.boxes.AM.widthValid, true);

  // Mô phỏng chiều 29/12: buổi sáng có đáy sâu 1775.0, chiều hộp PM 1800–1806, lúc 13:43 F1 đóng 1807.2 (+32.2đ từ đáy ngày >= 26đ)
  const pmF1 = [
    mkBar('09:05', { open: 1780, high: 1781, low: 1775.0, close: 1776, volume: 900 }),
  ];
  const pmSpot = [];
  for (let m = 0; m < 15; m++) {
    const hhmm = `13:${pad(m)}`;
    pmF1.push(mkBar(hhmm, { open: 1802, high: m === 5 ? 1806 : 1804.5, low: m === 2 ? 1800 : 1801, close: 1803, volume: 500 }));
    pmSpot.push(mkBar(hhmm, { open: 1796, high: m === 6 ? 1798 : 1797.2, low: m === 3 ? 1795 : 1795.8, close: 1796.8, volume: 0 }));
  }
  const bar1315 = mkBar('13:15', { open: 1804.6, high: 1805.5, low: 1804.4, close: 1805.2, volume: 520 });
  const spot1315 = mkBar('13:15', { open: 1797.0, high: 1797.7, low: 1796.9, close: 1797.5, volume: 0 });
  pmF1.push(bar1315);
  pmSpot.push(spot1315);
  engine.evaluateOnClosed1mBar({ bar: bar1315, f1Closed1m: pmF1, spotClosed1m: pmSpot, spotPrice: 1797.5, catalystsOverride: [] });

  const bullTrap1343 = mkBar('13:43', { open: 1805.5, high: 1807.5, low: 1805.3, close: 1807.2, volume: 900 });
  const spot1343 = mkBar('13:43', { open: 1797.6, high: 1799.1, low: 1797.5, close: 1799.0, volume: 0 });
  pmF1.push(bullTrap1343);
  pmSpot.push(spot1343);
  const blocked = engine.evaluateOnClosed1mBar({
    bar: bullTrap1343,
    f1Closed1m: pmF1,
    spotClosed1m: pmSpot,
    spotPrice: 1799.0,
    catalystsOverride: [],
  });
  assert.equal(blocked.action, 'NO_TRADE');
  assert.equal(blocked.reasonCode, 'DAY_RANGE_EXHAUSTION_LONG_BLOCK');
  assert.equal(engine.armedAmbush, null);
});

test('V16-09 Định dạng tín hiệu Group PS đầy đủ 4 pha (Gài ổ / Hủy 0đ / Khớp / Thu hoạch 80%) & không lộ tài khoản (N07)', () => {
  const volumeScalper = require('../../../src/derivatives/volumeScalper');
  const { sanitizePublicPsMessage } = require('../../../src/telegramService');

  const ambMsg = volumeScalper.formatV16PublicAmbushArmedMsg({
    side: 'LONG',
    limitPrice: 1664.1,
    ambushTriggerPx: 1664.1,
    hardStop: 1658.8,
    slDistance: 5.3,
    tp1: 1668.3,
    tp2: 1670.6,
    tp3: 1675.6,
    box: { tag: 'PM', fLow: 1655.5, fHigh: 1665.2, hasSpot: true, sLow: 1648.0, sHigh: 1655.1 },
  }, { basket: { available: true, top12Green: 9, top12Total: 12, weightedBullPct: 68.5 }, metrics: { basis: 6.7 } });
  assert.match(ambMsg, /V16 PHỤC KÍCH/);
  assert.match(ambMsg, /1664\.1/);

  const cancelMsg = volumeScalper.formatV16PublicAmbushCancelMsg('LONG', 'VN30 Spot tụt ngược vào hộp');
  assert.match(cancelMsg, /HỦY Ổ PHỤC KÍCH/);
  assert.match(cancelMsg, /0đ/);

  const fillMsg = volumeScalper.formatV16PublicEntryFillMsg({
    side: 'SHORT',
    entryPrice: 1751.1,
    hardStop: 1755.7,
    tp3: 1739.6,
    sniperScore: 90,
    label: 'V16 Phục Kích Nhịp Rũ Hộp PM',
    harvestRules: { tp1Points: 4.2, tp2Points: 6.5, tp1ScaleOutRatio: 0.8 },
  }, 1751.1);
  assert.match(fillMsg, /KHỚP MỞ/);
  assert.match(fillMsg, /80%/);

  const partialMsg = volumeScalper.formatV16PublicExitMsg({
    eventType: 'PARTIAL_CLOSE',
    trade: { side: 'SHORT', entry: 1751.1, exit: 1746.9, grossPoints: 4.2, quantity: 4 },
    closeMeta: { tpMilestone: 'TP1', reasonText: 'Đạt TP1 chốt 80% bỏ két' },
    remainingPosition: { initialQty: 5, confirmedQty: 1, hardStop: 1752.3, tp3: 1739.6 },
  });
  assert.match(partialMsg, /CHỐT 80% BỎ KÉT/);
  assert.doesNotMatch(sanitizePublicPsMessage(partialMsg), /Investor|Vốn thực tế|1000\d{6}/i);
});

// ─────────────────────────────────────────────────────────────────────────────
test('V16-10 Bài học sáng 29/12: Hộp AM1 quá rộng 23đ -> Tái cân bằng hậu ATO (AM2 09:35–09:49) bắt trọn sóng LONG', () => {
  const { engine } = newEngineWithBullBasket();
  const f1 = [];
  const spot = [];

  // 09:00–09:29: biên độ 23.0đ (1635.5–1658.5) để AM1 bị khóa BOX_TOO_WIDE_EXHAUSTED
  for (let i = 0; i < 30; i++) {
    const t = minuteToHHMM(i);
    f1.push(mkBar(t, {
      open: 1645.0,
      close: 1646.0,
      high: i === 20 ? 1658.5 : 1647.0,
      low: i === 5 ? 1635.5 : 1644.0,
      volume: 1000,
    }));
    if (i >= 15) {
      spot.push(mkBar(t, {
        open: 1640.0,
        close: 1640.5,
        high: i === 20 ? 1646.0 : 1641.5,
        low: i === 18 ? 1637.0 : 1639.5,
        volume: 0,
      }));
    }
  }
  // 09:30–09:34: ổn định dần
  for (let i = 30; i < 35; i++) {
    const t = minuteToHHMM(i);
    f1.push(mkBar(t, { open: 1648.0, close: 1648.2, high: 1649.0, low: 1647.0, volume: 700 }));
    spot.push(mkBar(t, { open: 1640.5, close: 1640.2, high: 1641.0, low: 1639.5, volume: 0 }));
  }
  // 09:35–09:48: hộp tái cân bằng AM2 F1 1644.0–1652.3 (width 8.3đ), Spot 1633.5–1641.4 (width 7.9đ <= 10.3đ)
  for (let i = 35; i < 49; i++) {
    const t = minuteToHHMM(i);
    f1.push(mkBar(t, {
      open: 1646.5,
      close: 1647.0,
      high: i === 38 ? 1652.3 : 1649.0,
      low: i === 45 ? 1644.0 : 1645.5,
      volume: 900,
    }));
    spot.push(mkBar(t, {
      open: 1637.5,
      close: 1638.0,
      high: i === 40 ? 1641.4 : 1639.2,
      low: i === 45 ? 1633.5 : 1636.0,
      volume: 0,
    }));
  }
  // 09:49–09:51: tích lũy sát mép hộp
  for (let i = 49; i < 52; i++) {
    const t = minuteToHHMM(i);
    f1.push(mkBar(t, { open: 1648.0, close: 1649.5, high: 1651.0, low: 1647.5, volume: 1000 }));
    spot.push(mkBar(t, { open: 1639.0, close: 1640.8, high: 1641.2, low: 1638.8, volume: 0 }));
    engine.evaluateOnClosed1mBar({
      bar: f1[f1.length - 1],
      f1Closed1m: f1,
      spotClosed1m: spot,
      spotPrice: 1640.8,
      catalystsOverride: [],
    });
  }

  assert.equal(engine.boxes.AM.widthValid, false);
  assert.equal(engine.boxes.AM.invalidReason, 'BOX_TOO_WIDE_EXHAUSTED');
  assert.ok(engine.secondaryBoxes.AM2);
  assert.equal(engine.secondaryBoxes.AM2.widthValid, true);
  assert.equal(engine.secondaryBoxes.AM2.fWidth, 8.3);

  // 09:52: F1 phá hộp AM2 lên 1653.0 với Vol lớn & Spot xác nhận 1642.8
  const brk0952 = mkBar('09:52', { open: 1650.0, high: 1653.2, low: 1649.8, close: 1653.0, volume: 2200 });
  const sp0952 = mkBar('09:52', { open: 1641.0, high: 1643.0, low: 1640.9, close: 1642.8, volume: 0 });
  f1.push(brk0952);
  spot.push(sp0952);
  const armRes = engine.evaluateOnClosed1mBar({
    bar: brk0952, f1Closed1m: f1, spotClosed1m: spot, spotPrice: 1642.8, catalystsOverride: [],
  });
  assert.equal(armRes.action, 'ARM_AMBUSH', `Kỳ vọng ARM_AMBUSH AM2 nhưng nhận ${armRes.action}/${armRes.reasonCode}`);
  assert.equal(armRes.reasonCode, 'SECONDARY_EQUILIBRIUM_BREAKOUT_CONFIRMED');
  assert.equal(armRes.armedAmbush.box.tag, 'AM2');
  assert.equal(armRes.armedAmbush.side, 'LONG');
  assert.ok(armRes.armedAmbush.slDistance >= 3.0 && armRes.armedAmbush.slDistance <= 6.2);

  // 09:53: nhúng rũ về 1650.5 trong khi Spot vẫn giữ vững 1642.9 -> bóp cò 4+1
  const dip0953 = mkBar('09:53', { open: 1652.8, high: 1653.0, low: 1650.5, close: 1651.8, volume: 1200 });
  const sp0953 = mkBar('09:53', { open: 1642.8, high: 1643.1, low: 1642.5, close: 1642.9, volume: 0 });
  f1.push(dip0953);
  spot.push(sp0953);
  const fireRes = engine.evaluateOnClosed1mBar({
    bar: dip0953, f1Closed1m: f1, spotClosed1m: spot, spotPrice: 1642.9, catalystsOverride: [],
  });
  assert.equal(fireRes.action, 'FIRE_SNIPER_ENTRY');
  assert.equal(fireRes.candidate.side, 'LONG');
  assert.equal(fireRes.candidate.harvestRules.harvestProfile, 'V16_ASYMMETRIC_4_1');
});

test('V16-11 Bài học chiều 30/12: Xung lực Rổ Trụ nội phiên (PM impulse breadth) & Hộp lò xo hẹp PM_COIL sàn SL 3.2đ', () => {
  // Phần A: Rổ trụ còn đỏ so với tham chiếu sáng 09:00 nhưng tăng đồng loạt >= 7/12 mã trong 20 phút kèm Spot +3.5đ
  const cash = new CashBasketBasisEngine();
  const t0 = hhmmToMs('13:15');
  const tMid = hhmmToMs('13:25');
  const tPrev = hhmmToMs('13:33');
  const t1 = hhmmToMs('13:35');

  const mkPillarSnap = (overrides) => TOP12_HEAVY_VN30.map((sym, idx) => ({
    sym,
    r: 100,
    lastPrice: overrides(idx),
  }));

  cash.ingestCashBasket({ raw: mkPillarSnap(i => (i < 6 ? 99.55 : (i < 9 ? 99.70 : 99.80))) }, t0);
  cash.ingestPrices({ f1Price: 1667.5, spotPrice: 1660.0, ts: t0 });
  cash.ingestCashBasket({ raw: mkPillarSnap(i => (i < 6 ? 99.65 : (i < 9 ? 99.80 : 99.90))) }, tMid);
  cash.ingestPrices({ f1Price: 1669.8, spotPrice: 1661.5, ts: tMid });
  cash.ingestPrices({ f1Price: 1671.3, spotPrice: 1662.5, ts: tPrev });
  // Tại t1: 6 mã vẫn <= -0.20% (đỏ so với sáng), 3 mã -0.05%, 3 mã +0.05% (neutral) -> top12Green=0, top12Red=6
  // Nhưng 9/12 mã tăng +0.25% so với t0 (20p trước -> cửa sổ 15p/30p) và Spot +3.5đ
  const snapT1 = cash.ingestCashBasket({ raw: mkPillarSnap(i => (i < 6 ? 99.80 : (i < 9 ? 99.95 : 100.05))) }, t1);
  cash.ingestPrices({ f1Price: 1672.5, spotPrice: 1663.5, ts: t1 });
  assert.equal(snapT1.top12Green, 0);
  assert.equal(snapT1.top12Red, 6);

  const strictPrimary = cash.verifyBreakoutConsensus('LONG', { fExcessPts: 1.2, sExcessPts: 0.5, allowImpulseBreadth: false });
  assert.equal(strictPrimary.aligned, false);
  assert.equal(strictPrimary.reasonCode, 'VN30_CASH_BREADTH_WEAK_FOR_LONG');

  const pmImpulse = cash.verifyBreakoutConsensus('LONG', { fExcessPts: 1.2, sExcessPts: 0.5, allowImpulseBreadth: true });
  assert.equal(pmImpulse.aligned, true);
  assert.equal(pmImpulse.reasonCode, 'INTRADAY_IMPULSE_BREADTH_CONFIRMED');

  // Phần B: Hộp PM1 lò xo hẹp 2.2đ (1666.4–1668.6) -> mở khóa PM_COIL với HardStop sàn 3.2đ
  const { engine } = newEngineWithBullBasket();
  const f1 = [];
  const spot = [];
  for (let m = 0; m < 15; m++) {
    const t = `13:${pad(m)}`;
    f1.push(mkBar(t, {
      open: 1667.2,
      close: 1667.5,
      high: m === 8 ? 1668.6 : 1668.0,
      low: m === 3 ? 1666.4 : 1666.8,
      volume: 400,
    }));
    spot.push(mkBar(t, {
      open: 1660.8,
      close: 1661.0,
      high: m === 10 ? 1662.2 : 1661.5,
      low: m === 4 ? 1660.0 : 1660.4,
      volume: 0,
    }));
  }
  const bar1315 = mkBar('13:15', { open: 1667.5, high: 1668.4, low: 1667.3, close: 1668.0, volume: 450 });
  const sp1315 = mkBar('13:15', { open: 1661.0, high: 1661.8, low: 1660.8, close: 1661.4, volume: 0 });
  f1.push(bar1315);
  spot.push(sp1315);
  engine.evaluateOnClosed1mBar({ bar: bar1315, f1Closed1m: f1, spotClosed1m: spot, spotPrice: 1661.4, catalystsOverride: [] });

  assert.equal(engine.boxes.PM.widthValid, false);
  assert.equal(engine.boxes.PM.invalidReason, 'BOX_TOO_NARROW');

  const brk1320 = mkBar('13:20', { open: 1668.0, high: 1669.8, low: 1667.9, close: 1669.5, volume: 1200 });
  const sp1320 = mkBar('13:20', { open: 1661.8, high: 1663.2, low: 1661.7, close: 1663.0, volume: 0 });
  f1.push(brk1320);
  spot.push(sp1320);
  const coilArm = engine.evaluateOnClosed1mBar({ bar: brk1320, f1Closed1m: f1, spotClosed1m: spot, spotPrice: 1663.0, catalystsOverride: [] });
  assert.equal(coilArm.action, 'ARM_AMBUSH', `Kỳ vọng ARM_AMBUSH PM_COIL nhưng nhận ${coilArm.action}/${coilArm.reasonCode}`);
  assert.equal(coilArm.armedAmbush.box.tag, 'PM_COIL');
  assert.equal(coilArm.armedAmbush.slDistance, 3.2);
});
