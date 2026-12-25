/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🧠 VN30F — Autonomous Historical Backtest & Daily Self-Evaluator    ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Chủ động kéo đồ thị quá khứ 1M/5M/15M từ VPS -> VNDirect -> Entrade║
 * ║    (kèm fallback kho dữ liệu chuẩn hóa data/eod-v12/ khi offline).    ║
 * ║  • Tự chấm điểm từng lệnh cuối phiên (14:46 T2-T6 chạy ngầm):         ║
 * ║      - STOP_HUNT_VICTIM (Bị quét SL oan rồi giá chạy đúng hướng >=6đ) ║
 * ║      - DISCIPLINED_GOOD_CUT (Cắt lỗ chuẩn, tránh sập/kéo ngược sâu)   ║
 * ║      - CLEAN_WINNER / EARLY_EXIT_RUNNER_LEFT                          ║
 * ║  • Thống kê Fake Breakout vs Real Breakout & Sóng lớn >=8đ bỏ lỡ.     ║
 * ║  • Phục vụ lệnh Telegram /tudanhgia và /backtestf1 [số_phiên].        ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const dataFetcher = require('../dataFetcher');
const marketStructure = require('../marketStructure');
const marketContext = require('../marketContext');
const flowEngine = require('../flowEngine');
const predictiveEntry = require('../predictiveEntry');
const dominanceClassifier = require('../dominanceClassifier');
const breakoutAuthenticityEngine = require('../breakoutAuthenticityEngine');
const tradeDecision = require('../tradeDecision');
const googleSheetService = require('../googleSheetService');
const ProfitLockGuard = require('../../entrade/profitLockGuard');
const entradeConfig = require('../../entrade/entradeConfig');

const SELF_EVAL_JOURNAL_PATH = path.join(__dirname, '../../../data/vn30f_self_eval_journal.jsonl');
const NIGHTLY_CHART_MEMORY_PATH = path.join(__dirname, '../../../data/vn30f_nightly_chart_memory.json');
const FOREIGN_OI_PATH = path.join(__dirname, '../../../data/foreign_oi.json');
const OI_HISTORY_PATH = path.join(__dirname, '../../../data/oi_history.json');
const LOCAL_NORMALIZED_1M = path.join(__dirname, '../../../data/eod-v12/normalized/VN30F1M-1.json.gz');
const LOCAL_NORMALIZED_5M = path.join(__dirname, '../../../data/eod-v12/normalized/VN30F1M-5.json.gz');

/**
 * Tìm ngày Thứ 6 đầu hợp đồng F1M hiện tại (ngay sau ngày Thứ 5 tuần thứ 3 đáo hạn hợp đồng trước).
 * Tính dựa trên ngày giao dịch mới nhất trên biểu đồ (refDateStr YYYY-MM-DD) để luôn khớp chuẩn với dữ liệu chart thực tế!
 */
function resolveCurrentContractStartDate(refDateStr = null) {
  const base = refDateStr ? new Date(`${refDateStr}T12:00:00+07:00`) : new Date();
  const vn = new Date(base.toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
  const y = vn.getFullYear();
  const m = vn.getMonth() + 1; // 1..12
  const d = vn.getDate();

  const thirdThuThisMonth = dataFetcher.getThirdThursdayOfMonth(y, m);
  let startDateObj;
  if (d > thirdThuThisMonth) {
    // Đã qua Thứ 5 tuần thứ 3 của tháng này -> Hợp đồng mới bắt đầu từ Thứ 6 ngay hôm sau!
    startDateObj = new Date(Date.UTC(y, m - 1, thirdThuThisMonth + 1));
  } else {
    // Chưa qua đáo hạn tháng này -> Hợp đồng hiện tại bắt đầu từ Thứ 6 sau Thứ 5 tuần thứ 3 của tháng trước!
    const prevMonth = m === 1 ? 12 : m - 1;
    const prevYear = m === 1 ? y - 1 : y;
    const thirdThuPrev = dataFetcher.getThirdThursdayOfMonth(prevYear, prevMonth);
    startDateObj = new Date(Date.UTC(prevYear, prevMonth - 1, thirdThuPrev + 1));
  }
  return startDateObj.toISOString().slice(0, 10);
}

/**
 * Đọc vị thế OI, Khối Ngoại & Tự Doanh đang cầm (CHỈ THAM KHẢO — tuyệt đối không khóa chiều biểu đồ!).
 */
async function collectOiAndSmartMoneyReference({ fetcher = dataFetcher } = {}) {
  let liveOi = null;
  try {
    liveOi = await fetcher.fetchDerivativesOIData();
  } catch (_) { /* optional live OI */ }

  let oiHistLast = null;
  let foreignHistLast = null;
  try {
    if (fs.existsSync(OI_HISTORY_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(OI_HISTORY_PATH, 'utf8'));
      if (Array.isArray(parsed?.history) && parsed.history.length > 0) {
        oiHistLast = parsed.history[parsed.history.length - 1];
      }
    }
  } catch (_) { /* ignore */ }
  try {
    if (fs.existsSync(FOREIGN_OI_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(FOREIGN_OI_PATH, 'utf8'));
      if (Array.isArray(parsed?.history) && parsed.history.length > 0) {
        foreignHistLast = parsed.history[parsed.history.length - 1];
      }
    }
  } catch (_) { /* ignore */ }

  const oiEstimator = require('../oiEstimator');
  const fnToday = (Number.isFinite(liveOi?.foreignBuy) && Number.isFinite(liveOi?.foreignSell))
    ? (liveOi.foreignBuy - liveOi.foreignSell)
    : (foreignHistLast?.overnightNet ?? 0);
  const cumulativeForeignNet = Number.isFinite(foreignHistLast?.cumulativeNN)
    ? foreignHistLast.cumulativeNN
    : fnToday;
  const tdEst = oiEstimator.estimateTuDoanh(fnToday, liveOi?.tuDoanhNet || 0);
  const cumulativeTuDoanhNet = Number.isFinite(foreignHistLast?.cumulativeTD)
    ? foreignHistLast.cumulativeTD
    : tdEst.value;
  const totalOI = Number(liveOi?.totalOI || oiHistLast?.totalOI || oiHistLast?.f1mOI || 0);
  const positionState = oiHistLast?.positionState || 'UNKNOWN';

  // Chỉ mang tính tham khảo bối cảnh (referenceBias), KHÔNG dùng để cấm ngược biểu đồ
  let referenceBias = 'NEUTRAL';
  if (fnToday >= 400 || (cumulativeForeignNet >= 1500 && fnToday >= 0)) {
    referenceBias = 'LEAN_LONG';
  } else if (fnToday <= -400 || (cumulativeForeignNet <= -1500 && fnToday <= 0)) {
    referenceBias = 'LEAN_SHORT';
  }

  return {
    role: 'REFERENCE_ONLY_NO_LOCK',
    note: 'OI, Khối Ngoại & Tự Doanh chỉ dùng tham khảo bối cảnh, ưu tiên tuyệt đối hành động giá & cung cầu trên biểu đồ.',
    totalOI,
    oiPositionState: positionState,
    foreignNetSession: fnToday,
    cumulativeForeignNet,
    tuDoanhNetSession: tdEst.value,
    cumulativeTuDoanhNet,
    referenceBias,
    lastOiRecordDate: oiHistLast?.date || foreignHistLast?.date || null,
  };
}

function _fmtDateVN(tsSec) {
  return new Date(tsSec * 1000).toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
}

function _fmtTimeVN(tsSec) {
  return new Date(tsSec * 1000).toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function parseRawOhlcvToBars(raw) {
  if (!raw || !Array.isArray(raw.t) || !Array.isArray(raw.c) || raw.c.length === 0) return [];
  const out = [];
  for (let i = 0; i < raw.t.length; i++) {
    const ts = Number(raw.t[i]);
    const c = Number(raw.c[i]);
    if (!Number.isFinite(ts) || !Number.isFinite(c) || c <= 0) continue;
    const o = Number.isFinite(Number(raw.o?.[i])) ? Number(raw.o[i]) : c;
    const h = Number.isFinite(Number(raw.h?.[i])) ? Math.max(Number(raw.h[i]), o, c) : Math.max(o, c);
    const l = Number.isFinite(Number(raw.l?.[i])) ? Math.min(Number(raw.l[i]), o, c) : Math.min(o, c);
    const v = Math.max(0, Number(raw.v?.[i] || 0));
    out.push({
      timestamp: ts,
      openTs: ts * 1000,
      closeTs: (ts + 60) * 1000,
      date: _fmtDateVN(ts),
      time: _fmtTimeVN(ts),
      open: o,
      high: h,
      low: l,
      close: c,
      volume: v,
      isGreen: c >= o,
      body: Number(Math.abs(c - o).toFixed(2)),
      upperWick: Number((h - Math.max(o, c)).toFixed(2)),
      lowerWick: Number((Math.min(o, c) - l).toFixed(2)),
    });
  }
  out.sort((a, b) => a.timestamp - b.timestamp);
  return out;
}

function _loadLocalNormalizedFallback(filePath, maxDays = 10) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = zlib.gunzipSync(fs.readFileSync(filePath)).toString('utf8');
    const parsed = JSON.parse(raw);
    const rows = Array.isArray(parsed) ? parsed : (parsed.bars || parsed.candles || parsed.data || []);
    const t = [];
    const o = [];
    const h = [];
    const l = [];
    const c = [];
    const v = [];
    for (const r of rows) {
      if (Array.isArray(r) && r.length >= 6) {
        t.push(Number(r[0]));
        o.push(Number(r[1]));
        h.push(Number(r[2]));
        l.push(Number(r[3]));
        c.push(Number(r[4]));
        v.push(Number(r[5] || 0));
      } else if (r && typeof r === 'object') {
        const ts = Number(r.timestamp ?? r.t ?? Math.floor((r.openTs || 0) / 1000));
        t.push(ts);
        o.push(Number(r.open ?? r.o ?? r.close ?? r.c));
        h.push(Number(r.high ?? r.h ?? r.close ?? r.c));
        l.push(Number(r.low ?? r.l ?? r.close ?? r.c));
        c.push(Number(r.close ?? r.c));
        v.push(Number(r.volume ?? r.v ?? 0));
      }
    }
    const allBars = parseRawOhlcvToBars({ t, o, h, l, c, v });
    const uniqueDates = [...new Set(allBars.map(b => b.date))].sort();
    const keepSet = new Set(uniqueDates.slice(-Math.max(1, maxDays + 1)));
    return allBars.filter(b => keepSet.has(b.date));
  } catch (_) {
    return [];
  }
}

/**
 * Chủ động tải đồ thị quá khứ 1M + 5M + VN30 cơ sở từ VPS -> VNDirect -> Entrade (fallback local HNX/EOD).
 */
async function fetchHistoricalMultiTfCharts({
  days = 5,
  symbol = 'VN30F1M',
  fetcher = dataFetcher,
} = {}) {
  const calendarDays = Math.max(4, Math.ceil(days * 1.8) + 2);
  let source = 'LIVE_API_VPS_VNDIRECT_ENTRADE';

  const [raw1m, raw5m, rawVn30] = await Promise.all([
    fetcher.fetchOHLCV(symbol, '1', calendarDays).catch(() => null),
    fetcher.fetchOHLCV(symbol, '5', calendarDays + 2).catch(() => null),
    fetcher.fetchOHLCV('VN30', '1', calendarDays).catch(() => null),
  ]);

  let bars1m = parseRawOhlcvToBars(raw1m);
  let bars5m = parseRawOhlcvToBars(raw5m);
  const barsVn30 = parseRawOhlcvToBars(rawVn30);

  if (bars1m.length === 0) {
    bars1m = _loadLocalNormalizedFallback(LOCAL_NORMALIZED_1M, days);
    bars5m = _loadLocalNormalizedFallback(LOCAL_NORMALIZED_5M, days);
    source = bars1m.length > 0 ? 'LOCAL_EOD_V12_ARCHIVE' : 'UNAVAILABLE';
  }

  return {
    source,
    bars1m,
    bars5m,
    barsVn30,
  };
}

/**
 * Phân tích Post-Mortem 1 lệnh đã đóng bằng cách đối chiếu đường đi giá 35 phút sau khi thoát lệnh.
 */
function classifyTradePostMortem(trade, sessionBars1m = []) {
  const side = String(trade.side || trade.type || '').toUpperCase();
  const isLong = side === 'LONG';
  const entry = Number(trade.entry ?? trade.entryPrice ?? 0);
  const exit = Number(trade.exit ?? trade.exitPrice ?? entry);
  const netPts = Number.isFinite(Number(trade.netPoints))
    ? Number(trade.netPoints)
    : (Number.isFinite(Number(trade.pnl)) ? Number(trade.pnl) - 0.6 : 0);
  const netMoney = Number.isFinite(Number(trade.netMoney))
    ? Number(trade.netMoney)
    : Math.round(netPts * 100000 * Number(trade.quantity || 1));

  // Xác định thời điểm đóng lệnh để quét các nến 1M sau khi lệnh đóng (cửa sổ 35 phút)
  const closeSec = trade.closeTs ? Math.floor(Number(trade.closeTs) / 1000) : null;
  const exitTimeHHMM = trade.exitTime ? String(trade.exitTime).slice(0, 5) : null;

  const afterBars = sessionBars1m.filter(b => {
    if (closeSec !== null && Number.isFinite(b.timestamp)) {
      return b.timestamp >= closeSec && b.timestamp <= closeSec + 35 * 60;
    }
    if (exitTimeHHMM && b.time) {
      return b.time > exitTimeHHMM;
    }
    return false;
  }).slice(0, 35);

  let postExitFavorableFromExitPts = 0;
  let postExitFavorableFromEntryPts = 0;
  let postExitAdversePastExitPts = 0;

  if (afterBars.length > 0) {
    const maxAfterHigh = Math.max(...afterBars.map(b => b.high));
    const minAfterLow = Math.min(...afterBars.map(b => b.low));
    if (isLong) {
      postExitFavorableFromExitPts = Number(Math.max(0, maxAfterHigh - exit).toFixed(2));
      postExitFavorableFromEntryPts = Number(Math.max(0, maxAfterHigh - entry).toFixed(2));
      postExitAdversePastExitPts = Number(Math.max(0, exit - minAfterLow).toFixed(2));
    } else {
      postExitFavorableFromExitPts = Number(Math.max(0, exit - minAfterLow).toFixed(2));
      postExitFavorableFromEntryPts = Number(Math.max(0, entry - minAfterLow).toFixed(2));
      postExitAdversePastExitPts = Number(Math.max(0, maxAfterHigh - exit).toFixed(2));
    }
  }

  let classification = 'SMALL_SCRATCH';
  let label = '⚖️ Hòa / Lướt biên nhỏ';
  let lesson = null;

  if (netPts <= -0.8) {
    // Lệnh thua / cắt lỗ SL: kiểm tra xem bị quét SL oan hay cắt lỗ đúng!
    if (postExitFavorableFromExitPts >= 5.5 && postExitAdversePastExitPts <= 3.8) {
      classification = 'STOP_HUNT_VICTIM';
      label = `🩸 BỊ QUÉT SL OAN (Quét thêm ${postExitAdversePastExitPts.toFixed(1)}đ rồi chạy đúng hướng +${postExitFavorableFromExitPts.toFixed(1)}đ)`;
      lesson = `Ổ SL bị nhúng quét thêm ${postExitAdversePastExitPts.toFixed(1)}đ trước khi đi đúng hướng -> Cần chờ Sweep & Reclaim hoặc nới đệm ngoài cực trị cụm`;
    } else if (postExitAdversePastExitPts >= 3.5) {
      classification = 'DISCIPLINED_GOOD_CUT';
      label = `🛡️ CẮT LỖ ĐÚNG KỶ LUẬT (Sau SL giá còn đi ngược thêm ${postExitAdversePastExitPts.toFixed(1)}đ)`;
      lesson = 'Cắt lỗ dứt khoát giúp bảo vệ tài khoản khỏi pha kéo/đạp ngược xu hướng';
    } else {
      classification = 'NORMAL_STOP_LOSS';
      label = '🛑 Cắt lỗ thông thường trong vùng nhiễu';
    }
  } else if (netPts >= 2.0) {
    if (postExitFavorableFromExitPts >= 7.0) {
      classification = 'EARLY_EXIT_RUNNER_LEFT';
      label = `🏃 CHỐT HƠI SỚM (+${netPts.toFixed(1)}đ, sau đó sóng còn chạy tiếp +${postExitFavorableFromExitPts.toFixed(1)}đ)`;
      lesson = 'Cân nhắc giữ 1 HĐ runner TP3 lâu hơn khi xu hướng & cung cầu chưa đảo chiều';
    } else {
      classification = 'CLEAN_WINNER';
      label = `✅ BẮT SÓNG CHUẨN (+${netPts.toFixed(1)}đ)`;
    }
  }

  return {
    side,
    entry,
    exit,
    netPoints: Number(netPts.toFixed(2)),
    netMoney,
    classification,
    label,
    postExitFavorableFromExitPts,
    postExitFavorableFromEntryPts,
    postExitAdversePastExitPts,
    lesson,
    reason: trade.reason || '',
  };
}

/**
 * Quét các con sóng lớn (>= minWavePts trong vòng 35 phút) trên đồ thị 1M để tìm sóng bị bỏ lỡ.
 */
function detectMajorIntradayWaves(sessionBars1m = [], minWavePts = 8.0) {
  const tradableBars = (sessionBars1m || []).filter(b => b.time >= '09:00' && b.time <= '14:25');
  if (tradableBars.length < 10) return [];

  const waves = [];
  let i = 0;
  while (i < tradableBars.length - 4) {
    const startBar = tradableBars[i];
    const windowEnd = Math.min(tradableBars.length, i + 35);
    let maxH = startBar.high;
    let maxIdx = i;
    let minL = startBar.low;
    let minIdx = i;

    for (let j = i + 1; j < windowEnd; j++) {
      if (tradableBars[j].high > maxH) { maxH = tradableBars[j].high; maxIdx = j; }
      if (tradableBars[j].low < minL) { minL = tradableBars[j].low; minIdx = j; }
    }

    const upAmp = Number((maxH - startBar.low).toFixed(1));
    const downAmp = Number((startBar.high - minL).toFixed(1));

    if (downAmp >= minWavePts && downAmp >= upAmp && minIdx > i) {
      waves.push({
        direction: 'SHORT',
        startTime: startBar.time,
        endTime: tradableBars[minIdx].time,
        startTs: startBar.timestamp,
        endTs: tradableBars[minIdx].timestamp,
        fromPrice: startBar.high,
        toPrice: minL,
        amplitudePts: downAmp,
      });
      i = minIdx + 3;
      continue;
    }
    if (upAmp >= minWavePts && maxIdx > i) {
      waves.push({
        direction: 'LONG',
        startTime: startBar.time,
        endTime: tradableBars[maxIdx].time,
        startTs: startBar.timestamp,
        endTs: tradableBars[maxIdx].timestamp,
        fromPrice: startBar.low,
        toPrice: maxH,
        amplitudePts: upAmp,
      });
      i = maxIdx + 3;
      continue;
    }
    i += 3;
  }

  return waves;
}

/**
 * Tự kiểm điểm 1 phiên giao dịch: chấm điểm từng lệnh, đếm Fake/Real Breakout trên chart & sóng lớn bỏ lỡ.
 */
async function evaluateSessionSelfAudit({
  dateStr = null,
  bars1m = [],
  closedTrades = [],
  diagnostics = null,
  journalPath = SELF_EVAL_JOURNAL_PATH,
  persist = true,
  syncSheet = false,
} = {}) {
  const sessionDate = dateStr || (bars1m[bars1m.length - 1]?.date) || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
  const dayBars = bars1m.filter(b => (!b.date || b.date === sessionDate) && b.time >= '08:45' && b.time <= '14:45');

  // 1. Chấm điểm từng lệnh đã đóng
  const tradeAudits = (closedTrades || []).map(t => classifyTradePostMortem(t, dayBars));
  const stopHuntVictims = tradeAudits.filter(t => t.classification === 'STOP_HUNT_VICTIM');
  const goodCuts = tradeAudits.filter(t => t.classification === 'DISCIPLINED_GOOD_CUT');
  const cleanWinners = tradeAudits.filter(t => t.classification === 'CLEAN_WINNER' || t.classification === 'EARLY_EXIT_RUNNER_LEFT');

  // 2. Quét bản đồ Fake Breakout vs Real Breakout thực tế xuất hiện trên chart hôm nay
  let fakeBreakoutsOnChart = 0;
  let suspectedTrapsOnChart = 0;
  let realBreakoutsOnChart = 0;
  const sampleFakeouts = [];

  for (let i = 10; i < dayBars.length; i++) {
    const slice = dayBars.slice(0, i + 1);
    const rawSlice = {
      t: slice.map(b => b.timestamp),
      o: slice.map(b => b.open),
      h: slice.map(b => b.high),
      l: slice.map(b => b.low),
      c: slice.map(b => b.close),
      v: slice.map(b => b.volume),
    };
    const flow = {
      ...flowEngine.analyzeFlow(rawSlice),
      supplyDemandMTF: flowEngine.analyzeMultiTFSupplyDemand(rawSlice),
    };
    const auth = breakoutAuthenticityEngine.evaluateBreakoutAuthenticity({
      candle: dayBars[i],
      allCandles: slice,
      flowData: flow,
    });
    if (
      auth.verdict === breakoutAuthenticityEngine.BREAKOUT_VERDICTS.CONFIRMED_FAKE_BREAKOUT_BEARISH ||
      auth.verdict === breakoutAuthenticityEngine.BREAKOUT_VERDICTS.CONFIRMED_FAKE_BREAKDOWN_BULLISH
    ) {
      fakeBreakoutsOnChart += 1;
      if (sampleFakeouts.length < 4) {
        sampleFakeouts.push({
          time: dayBars[i].time,
          verdict: auth.verdict,
          counterDir: auth.counterStrikeSignal?.direction,
          sweptLevel: auth.counterStrikeSignal?.sweptLevel,
          sweepExtreme: auth.counterStrikeSignal?.sweepExtreme,
        });
      }
    } else if (
      auth.verdict === breakoutAuthenticityEngine.BREAKOUT_VERDICTS.SUSPECTED_BULL_TRAP_IN_PROGRESS ||
      auth.verdict === breakoutAuthenticityEngine.BREAKOUT_VERDICTS.SUSPECTED_BEAR_TRAP_IN_PROGRESS
    ) {
      suspectedTrapsOnChart += 1;
    } else if (
      auth.verdict === breakoutAuthenticityEngine.BREAKOUT_VERDICTS.CONFIRMED_REAL_BREAKOUT_UP ||
      auth.verdict === breakoutAuthenticityEngine.BREAKOUT_VERDICTS.CONFIRMED_REAL_BREAKDOWN_DOWN
    ) {
      realBreakoutsOnChart += 1;
    }
  }

  // 3. Quét sóng lớn >= 8.0đ trong ngày & đối chiếu xem bot đã ăn được hay bỏ lỡ
  const majorWaves = detectMajorIntradayWaves(dayBars, 8.0);
  const missedWaves = [];
  let capturedWavesCount = 0;

  for (const w of majorWaves) {
    const captured = (closedTrades || []).some(t => {
      const tSide = String(t.side || t.type || '').toUpperCase();
      if (tSide !== w.direction) return false;
      const net = Number(t.netPoints ?? ((t.pnl ?? 0) - 0.6));
      if (net <= 0.5) return false;
      if (t.openTs && Number.isFinite(w.endTs)) {
        const openSec = Math.floor(Number(t.openTs) / 1000);
        const closeSec = t.closeTs ? Math.floor(Number(t.closeTs) / 1000) : openSec + 1800;
        return openSec <= w.endTs && closeSec >= w.startTs;
      }
      return true;
    });
    if (captured) capturedWavesCount += 1;
    else missedWaves.push(w);
  }

  const totalNetPts = Number(tradeAudits.reduce((s, t) => s + t.netPoints, 0).toFixed(2));
  const totalNetVnd = tradeAudits.reduce((s, t) => s + t.netMoney, 0);
  const topBlocks = diagnostics?.topBlocks || [];

  const recommendedSweepBufferPts = stopHuntVictims.length > 0
    ? Number(Math.max(1.8, Math.max(...stopHuntVictims.map(v => v.postExitAdversePastExitPts)) + 0.5).toFixed(1))
    : null;

  const auditReport = {
    evaluatedAt: new Date().toISOString(),
    sessionDate,
    barsAnalyzed: dayBars.length,
    totalTrades: tradeAudits.length,
    wins: tradeAudits.filter(t => t.netPoints > 0).length,
    losses: tradeAudits.filter(t => t.netPoints <= 0).length,
    totalNetPts,
    totalNetVnd,
    stopHuntVictimCount: stopHuntVictims.length,
    disciplinedGoodCutCount: goodCuts.length,
    cleanWinnerCount: cleanWinners.length,
    recommendedSweepBufferPts,
    trapStats: {
      fakeBreakoutsOnChart,
      suspectedTrapsOnChart,
      realBreakoutsOnChart,
      sampleFakeouts,
    },
    waveCapture: {
      totalMajorWaves: majorWaves.length,
      capturedWavesCount,
      missedWaves: missedWaves.slice(0, 4),
      topBlockReasons: topBlocks.slice(0, 4),
    },
    tradeAudits,
  };

  if (persist && journalPath) {
    try {
      const dir = path.dirname(journalPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(journalPath, JSON.stringify(auditReport) + '\n', 'utf8');
    } catch (_) { /* isolated persistence */ }
  }

  if (syncSheet) {
    googleSheetService.syncToGoogleSheets({
      action: 'appendSelfEvaluation',
      data: auditReport,
    }).catch(() => null);
  }

  return auditReport;
}

/**
 * Chạy Tự Kiểm Điểm Cuối Phiên (14:46 T2-T6 hoặc qua lệnh /tudanhgia) trên dữ liệu live của bot + chart thực tế.
 */
async function runLiveEodSelfEvaluation({
  dayManager = null,
  scalperDiagnostics = null,
  fetcher = dataFetcher,
  persist = true,
  syncSheet = true,
} = {}) {
  const charts = await fetchHistoricalMultiTfCharts({ days: 2, fetcher });
  const uniqueDates = [...new Set(charts.bars1m.map(b => b.date))].sort();
  const targetDate = uniqueDates[uniqueDates.length - 1] || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
  const todayBars = charts.bars1m.filter(b => b.date === targetDate);

  const closedTrades = dayManager?.closedTrades || [];
  const audit = await evaluateSessionSelfAudit({
    dateStr: targetDate,
    bars1m: todayBars,
    closedTrades,
    diagnostics: scalperDiagnostics,
    persist,
    syncSheet,
  });
  return {
    ...audit,
    chartSource: charts.source,
  };
}

function _calcSMA(arr, period) {
  if (!arr || arr.length < period) return null;
  let s = 0;
  for (let i = arr.length - period; i < arr.length; i++) s += arr[i];
  return Number((s / period).toFixed(2));
}

function _calcEMA(data, period) {
  if (!data || data.length < period) return [];
  const k = 2 / (period + 1);
  const ema = [];
  let sum = 0;
  for (let i = 0; i < period; i++) sum += data[i];
  let prev = sum / period;
  ema.push(prev);
  for (let i = period; i < data.length; i++) {
    prev = data[i] * k + prev * (1 - k);
    ema.push(prev);
  }
  return ema;
}

/**
 * Tự động tải chart quá khứ nhiều phiên từ VPS/VNDirect/Entrade (hoặc kho EOD local)
 * và chạy Backtest nhân quả (Causal Replay) chiến lược V15.2 Anti-Stop-Hunt + Tự chấm điểm!
 */
async function runHistoricalSelfBacktest({
  days = 5,
  fromDate = null,
  toDate = null,
  fetcher = dataFetcher,
} = {}) {
  const safeDays = Math.max(1, Math.min(30, Number(days) || 10));
  const charts = await fetchHistoricalMultiTfCharts({ days: safeDays, fetcher });
  const allBars1m = charts.bars1m.filter(b => b.time >= '08:45' && b.time <= '14:45');
  if (allBars1m.length === 0) {
    return {
      ok: false,
      source: charts.source,
      reason: 'Không lấy được dữ liệu chart 1M từ API hoặc kho lưu trữ.',
    };
  }

  const allDates = [...new Set(allBars1m.map(b => b.date))].sort();
  let targetDates;
  if (fromDate) {
    targetDates = allDates.filter(d => d >= fromDate && (!toDate || d <= toDate));
    if (targetDates.length === 0) {
      // Fallback nếu đồng hồ hệ thống lệch năm so với dữ liệu API thực tế: lấy từ Thứ 6 đầu hợp đồng của ngày chart mới nhất!
      const chartContractStart = resolveCurrentContractStartDate(allDates[allDates.length - 1]);
      targetDates = allDates.filter(d => d >= chartContractStart);
      if (targetDates.length === 0) targetDates = allDates.slice(-Math.min(safeDays, allDates.length));
    }
  } else {
    targetDates = allDates.slice(-safeDays);
  }
  const feePts = entradeConfig.riskRules.taxFeePerContract || 0.6;

  const perDay = [];
  const allTrades = [];
  let totalStopHuntVictims = 0;
  let totalFakeoutsDetected = 0;
  let totalRealBreakouts = 0;

  for (const date of targetDates) {
    dominanceClassifier.resetClassification();
    const day1m = allBars1m.filter(b => b.date === date && b.time >= '09:00' && b.time <= '14:30');
    const prior1m = allBars1m.filter(b => b.date < date).slice(-60);
    const dayVn30 = charts.barsVn30.filter(b => b.date === date);
    if (day1m.length < 20) continue;

    let pos = null;
    let pendingWatch = null;
    const dayTrades = [];

    for (let i = 0; i < day1m.length; i++) {
      const candle = day1m[i];
      const window1m = prior1m.concat(day1m.slice(0, i + 1));
      const intradayOnly = day1m.slice(0, i + 1);
      const closes = window1m.map(c => c.close);
      const bars5mUpToNow = charts.bars5m.filter(b => b.timestamp + 300 <= candle.timestamp + 60);

      // 1. Quản trị vị thế đang mở
      if (pos) {
        const isLong = pos.side === 'LONG';
        let exitPx = null;
        let exitReason = null;
        const checkPath = isLong
          ? [candle.open, candle.low, candle.high, candle.close]
          : [candle.open, candle.high, candle.low, candle.close];
        for (const px of checkPath) {
          const ev = pos.guard.evaluatePriceTick(px);
          if (ev.action === 'STOP_OUT') {
            exitPx = ev.exitPrice;
            exitReason = ev.reason;
            break;
          }
        }
        if (exitPx === null) {
          const clEv = pos.guard.evaluateCandleCloseSL(candle.close);
          if (clEv.action === 'STOP_OUT') {
            exitPx = clEv.exitPrice;
            exitReason = clEv.reason;
          }
        }
        if (exitPx === null && pos.plan?.tp2) {
          if (isLong && candle.high >= pos.plan.tp2) {
            exitPx = pos.plan.tp2;
            exitReason = `🎯 Chốt TP (${pos.plan.tp2})`;
          } else if (!isLong && candle.low <= pos.plan.tp2) {
            exitPx = pos.plan.tp2;
            exitReason = `🎯 Chốt TP (${pos.plan.tp2})`;
          }
        }
        if (exitPx === null && candle.time >= '14:28') {
          exitPx = candle.close;
          exitReason = '⏰ Đóng phiên 14:28';
        }
        if (exitPx !== null) {
          const gross = isLong ? (exitPx - pos.entryPrice) : (pos.entryPrice - exitPx);
          const net = Number((gross - feePts).toFixed(2));
          dayTrades.push({
            date,
            side: pos.side,
            entry: pos.entryPrice,
            exit: Number(exitPx.toFixed(1)),
            openTs: pos.openTs,
            closeTs: candle.closeTs,
            entryTime: pos.entryTime,
            exitTime: candle.time,
            grossPoints: Number(gross.toFixed(2)),
            netPoints: net,
            netMoney: Math.round(net * 100000 * pos.qty),
            quantity: pos.qty,
            setupType: pos.setupType,
            reason: exitReason,
          });
          pos = null;
          continue;
        }
      }

      // 2. Tìm điểm vào khi FLAT (09:00 -> 14:24)
      if (!pos && candle.time >= '09:00' && candle.time <= '14:24') {
        if (candle.time >= '11:25' && candle.time < '13:00') continue;

        // Quản trị lãi ngày 2tr-3tr3 (50% khối lượng dương vốn) & > 3tr3 (nghỉ!)
        const dayNetVndSoFar = dayTrades.reduce((s, t) => s + t.netMoney, 0);
        if (dayNetVndSoFar > (entradeConfig.riskRules.dailyProfitStopVnd || 3300000)) {
          continue;
        }

        const rawSlice = {
          t: intradayOnly.map(b => b.timestamp),
          o: intradayOnly.map(b => b.open),
          h: intradayOnly.map(b => b.high),
          l: intradayOnly.map(b => b.low),
          c: intradayOnly.map(b => b.close),
          v: intradayOnly.map(b => b.volume),
        };
        const rawVn30Slice = dayVn30.filter(b => b.timestamp <= candle.timestamp);
        const rawVn30Obj = rawVn30Slice.length >= 6 ? {
          t: rawVn30Slice.map(b => b.timestamp),
          h: rawVn30Slice.map(b => b.high),
          l: rawVn30Slice.map(b => b.low),
          c: rawVn30Slice.map(b => b.close),
        } : null;

        const msData = intradayOnly.length > 5
          ? marketStructure.buildPriceMap({ intradayF1M: rawSlice })
          : null;
        const flowCombined = intradayOnly.length > 5 ? (() => {
          const baseFlow = flowEngine.analyzeFlow(rawSlice);
          const efficiency = flowEngine.calculateEfficiency(rawSlice);
          const rollingWaveBase = flowEngine.analyzeRollingWaveAndThrust(rawSlice, null);
          const estFlowRegime = rollingWaveBase.activeWave === 'STRONG_DEMAND_WAVE'
            ? 'STRONG_DEMAND_INFLOW'
            : (rollingWaveBase.activeWave === 'STRONG_SUPPLY_WAVE' ? 'STRONG_SUPPLY_OUTFLOW' : 'NEUTRAL');
          const rollingWave = flowEngine.analyzeRollingWaveAndThrust(rawSlice, { flowRegime: estFlowRegime });
          return {
            ...baseFlow,
            absorption: flowEngine.detectAbsorption(rawSlice),
            supplyDemandMTF: flowEngine.analyzeMultiTFSupplyDemand(rawSlice),
            efficiency,
            rollingWave,
          };
        })() : null;

        const ema9Arr = _calcEMA(closes, 9);
        const ema21Arr = _calcEMA(closes, 21);
        const c5m = bars5mUpToNow.map(b => b.close);
        const e5 = _calcEMA(c5m, 5);
        const e13 = _calcEMA(c5m, 13);
        const indicators = {
          ma9: _calcSMA(closes, 9),
          ma26: _calcSMA(closes, 26),
          ema9: ema9Arr.length ? Number(ema9Arr[ema9Arr.length - 1].toFixed(2)) : null,
          ema21: ema21Arr.length ? Number(ema21Arr[ema21Arr.length - 1].toFixed(2)) : null,
          mtfContext: {
            trend5m: e5.length && e13.length ? (e5[e5.length - 1] >= e13[e13.length - 1] ? 'BULL' : 'BEAR') : 'NEUTRAL',
          },
        };
        const volMA20 = _calcSMA(window1m.map(b => b.volume), 20) || 1200;
        const volRatio = volMA20 > 0 ? Number((candle.volume / volMA20).toFixed(2)) : 1;
        const mktCtx = marketContext.buildMarketContext(candle.close, null, null, candle.time);
        const domRes = dominanceClassifier.classifyDominance({
          flowData: flowCombined,
          marketStructureData: msData,
          currentPrice: candle.close,
          allCandles: intradayOnly,
          timestampMs: candle.closeTs,
        });
        const pred = predictiveEntry.analyzePredictiveEntry({
          candle,
          allCandles: intradayOnly,
          flowData: flowCombined,
          marketStructureData: msData,
          dominanceResult: domRes,
          volMA20,
          indicators,
        });
        const bAuth = breakoutAuthenticityEngine.evaluateBreakoutAuthenticity({
          candle,
          allCandles: intradayOnly,
          marketStructureData: msData,
          flowData: flowCombined,
          rawVN30Intraday1m: rawVn30Obj,
          indicators,
          dominanceResult: domRes,
        });

        const tryOpenPos = (dir, setupObj, slAnc) => {
          const plan = tradeDecision.generateTradePlan(candle.close, dir, '1M', {
            atr: 2.2,
            keyLevels: msData?.levels,
            swingHighs: msData?.swingHighs,
            swingLows: msData?.swingLows,
            fiboZones: msData?.fiboZones,
            slAnchor: slAnc,
            maxSlPoints: 9.5,
          });
          if (!plan || !plan.valid) return false;
          let qty = 5;
          if (dayNetVndSoFar >= 2000000) {
            const riskPerLot = Math.round((plan.slDistance + 0.9) * 100000);
            const maxPosLots = Math.floor((dayNetVndSoFar - 50000) / Math.max(1, riskPerLot));
            qty = Math.min(2, maxPosLots);
            if (qty < 1) return false;
          }
          pos = {
            side: dir,
            entryPrice: candle.close,
            entryTime: candle.time,
            openTs: candle.closeTs,
            qty,
            setupType: setupObj?.type || 'V15_2',
            plan,
            guard: new ProfitLockGuard({
              side: dir,
              entryPrice: candle.close,
              initialSL: plan.sl,
              currentSL: plan.sl,
              maxProfitReached: 0,
            }),
          };
          return true;
        };

        if (pendingWatch && pendingWatch.triggerBarTimestamp < candle.timestamp) {
          tradeDecision.updateRetestWatchOnBar(pendingWatch, candle, { nowMs: candle.closeTs });
          const evW = tradeDecision.evaluatePendingRetestWatch(pendingWatch, {
            currentPrice: candle.close,
            nowMs: candle.closeTs,
            latestBar: candle,
            dominanceDayType: domRes?.dayType,
          });
          if (evW.action === 'ENTER') {
            const w = pendingWatch;
            pendingWatch = null;
            tryOpenPos(w.direction, w.setupInfo, evW.updatedSlAnchor ?? w.anchorExtreme);
            continue;
          }
          if (evW.action === 'CANCEL') {
            pendingWatch = null;
          } else {
            continue;
          }
        }

        const rwBt = flowCombined?.rollingWave || null;
        let dir;
        if (bAuth.counterStrikeSignal?.direction && !(bAuth.counterStrikeSignal.direction === 'SHORT' && rwBt?.isBullishRestPullback) && !(bAuth.counterStrikeSignal.direction === 'LONG' && rwBt?.isBearishRestPullback)) {
          dir = bAuth.counterStrikeSignal.direction;
        } else if (pred?.signal?.direction) {
          dir = pred.signal.direction;
        } else if (rwBt?.demandThrust1800Now || rwBt?.bullishPullbackResumeNow) {
          dir = 'LONG';
        } else if (rwBt?.supplyThrust1800Now || rwBt?.bearishPullbackResumeNow) {
          dir = 'SHORT';
        } else if ((rwBt?.isBullishRestPullback && !candle.isGreen) || (rwBt?.isBearishRestPullback && candle.isGreen)) {
          continue;
        } else {
          dir = candle.isGreen ? 'LONG' : 'SHORT';
        }
        if (!dominanceClassifier.isDirectionAllowed(dir).allowed) continue;

        const setupInfo = tradeDecision.detectPlaybookSetup({
          candle,
          allCandles: intradayOnly,
          direction: dir,
          marketStructureData: msData,
          flowData: flowCombined,
          predictiveSignal: pred?.signal || null,
          breakoutAuth: bAuth,
          indicators,
        });
        const swGateBt = tradeDecision.evaluateSidewayVolumeGate({
          candle,
          allCandles: intradayOnly,
          direction: dir,
          marketStructureData: msData,
          dominanceResult: domRes,
          flowData: flowCombined,
          setupInfo,
        });
        if (!swGateBt.allowed) continue;
        const climaxGateBt = tradeDecision.evaluateClimaxAndExtensionGuard({
          candle,
          allCandles: intradayOnly,
          direction: dir,
          marketStructureData: msData,
          indicators,
          timeframe: '1M',
        });
        if (!climaxGateBt.allowed) continue;
        const dec = tradeDecision.calculateConfidence({
          candle,
          allCandles: intradayOnly,
          direction: dir,
          indicators,
          marketContext: mktCtx,
          volRatio,
          marketStructureData: msData,
          flowData: flowCombined,
          setupInfo,
          dominanceResult: domRes,
          predictiveSignal: pred?.signal || null,
          breakoutAuth: bAuth,
        });

        if (dec.shouldTrade && !dec.hardBlock) {
          const stg = tradeDecision.shouldStageRetestConfirmation({
            candle,
            allCandles: intradayOnly,
            direction: dir,
            setupInfo,
            isFirstTradeOfDay: dayTrades.length === 0,
          });
          const snap = bAuth?.firstBreakSnapback?.blockedChaseDirection === dir ? bAuth.firstBreakSnapback : null;
          if (stg.shouldStage) {
            pendingWatch = tradeDecision.createPendingRetestWatch({
              direction: dir,
              candle,
              allCandles: intradayOnly,
              setupInfo,
              decision: dec,
              isFirstTradeOfDay: dayTrades.length === 0,
              nowMs: candle.closeTs,
              extraContext: {
                customMaxWaitMs: snap ? snap.recommendedRetestWaitMs : null,
                customMaxBarsObserved: snap ? 10 : null,
              },
            });
          } else {
            tryOpenPos(dir, setupInfo, stg.anchorExtreme ?? setupInfo?.slAnchor ?? null);
          }
        }
      }
    }

    const dayAudit = await evaluateSessionSelfAudit({
      dateStr: date,
      bars1m: day1m,
      closedTrades: dayTrades,
      persist: false,
      syncSheet: false,
    });

    totalStopHuntVictims += dayAudit.stopHuntVictimCount;
    totalFakeoutsDetected += dayAudit.trapStats.fakeBreakoutsOnChart;
    totalRealBreakouts += dayAudit.trapStats.realBreakoutsOnChart;
    allTrades.push(...dayTrades);
    perDay.push({
      date,
      trades: dayTrades.length,
      wins: dayAudit.wins,
      losses: dayAudit.losses,
      netPoints: dayAudit.totalNetPts,
      netVnd: dayAudit.totalNetVnd,
      stopHuntVictims: dayAudit.stopHuntVictimCount,
      fakeoutsOnChart: dayAudit.trapStats.fakeBreakoutsOnChart,
    });
  }

  const wins = allTrades.filter(t => t.netPoints > 0);
  const losses = allTrades.filter(t => t.netPoints <= 0);
  const grossWinPts = wins.reduce((s, t) => s + t.netPoints, 0);
  const grossLossPts = Math.abs(losses.reduce((s, t) => s + t.netPoints, 0));

  // Thống kê theo từng loại Setup & theo Phiên Sáng vs Phiên Chiều để AI học biểu đồ
  const bySetup = {};
  let morningTrades = 0, morningWins = 0, morningNetPts = 0;
  let afternoonTrades = 0, afternoonWins = 0, afternoonNetPts = 0;

  for (const t of allTrades) {
    const st = t.setupType || 'STANDARD';
    if (!bySetup[st]) bySetup[st] = { trades: 0, wins: 0, losses: 0, netPts: 0 };
    bySetup[st].trades += 1;
    if (t.netPoints > 0) bySetup[st].wins += 1;
    else bySetup[st].losses += 1;
    bySetup[st].netPts = Number((bySetup[st].netPts + t.netPoints).toFixed(2));

    if ((t.entryTime || '') < '12:00') {
      morningTrades += 1;
      if (t.netPoints > 0) morningWins += 1;
      morningNetPts = Number((morningNetPts + t.netPoints).toFixed(2));
    } else {
      afternoonTrades += 1;
      if (t.netPoints > 0) afternoonWins += 1;
      afternoonNetPts = Number((afternoonNetPts + t.netPoints).toFixed(2));
    }
  }

  for (const k of Object.keys(bySetup)) {
    bySetup[k].winRatePct = Number(((bySetup[k].wins / bySetup[k].trades) * 100).toFixed(1));
  }

  return {
    ok: true,
    source: charts.source,
    fromDate: targetDates[0] || null,
    toDate: targetDates[targetDates.length - 1] || null,
    sessionsTested: perDay.length,
    totalTrades: allTrades.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: allTrades.length > 0 ? Number(((wins.length / allTrades.length) * 100).toFixed(1)) : 0,
    totalNetPts: Number(allTrades.reduce((s, t) => s + t.netPoints, 0).toFixed(2)),
    totalNetVnd: allTrades.reduce((s, t) => s + t.netMoney, 0),
    profitFactor: grossLossPts > 0 ? Number((grossWinPts / grossLossPts).toFixed(2)) : (grossWinPts > 0 ? 99 : 0),
    totalStopHuntVictims,
    stopHuntVictimRatePct: allTrades.length > 0 ? Number(((totalStopHuntVictims / allTrades.length) * 100).toFixed(1)) : 0,
    totalFakeoutsDetected,
    totalRealBreakouts,
    bySetup,
    sessionSplit: {
      morning: { trades: morningTrades, wins: morningWins, netPts: morningNetPts },
      afternoon: { trades: afternoonTrades, wins: afternoonWins, netPts: afternoonNetPts },
    },
    allTrades,
    perDay,
  };
}

/**
 * TIẾN TRÌNH HỌC BACKTEST BIỂU ĐỒ MỖI TỐI (22:00 – 23:00):
 * 1. Tập trung học Backtest Biểu Đồ Hệ Thống Quá Khứ (từ Thứ 6 đầu hợp đồng hiện tại đến nay, hoặc N phiên gần nhất).
 * 2. Đối chiếu lệnh thực tế của chính bot (dayManager / trades_history.json).
 * 3. Tổng hợp OI + Smart Money Khối Ngoại & Tự Doanh đang cầm (CHỈ THAM KHẢO, không khóa chiều biểu đồ).
 * 4. Lưu tri thức mềm vào data/vn30f_nightly_chart_memory.json (overlay linh động [-3, +5] điểm, không cấm cứng!).
 */
async function runNightlyChartLearning({
  fromContractStart = true,
  fromDate = null,
  days = 12,
  dayManager = null,
  scalperDiagnostics = null,
  fetcher = dataFetcher,
  memoryPath = NIGHTLY_CHART_MEMORY_PATH,
  persist = true,
  syncSheet = true,
} = {}) {
  // 1. Lấy biểu đồ để xác định ngày mới nhất & ngày Thứ 6 đầu hợp đồng hiện tại
  const probeCharts = await fetchHistoricalMultiTfCharts({ days, fetcher });
  const chartDates = [...new Set(probeCharts.bars1m.map(b => b.date))].sort();
  const latestChartDate = chartDates[chartDates.length - 1] || null;
  const effectiveFromDate = fromDate || (fromContractStart && latestChartDate ? resolveCurrentContractStartDate(latestChartDate) : null);

  // 2. Chạy Backtest Biểu Đồ từ đầu hợp đồng (hoặc theo khoảng chọn)
  const bt = await runHistoricalSelfBacktest({
    days,
    fromDate: effectiveFromDate,
    fetcher: {
      fetchOHLCV: async (sym, res) => {
        const bars = sym === 'VN30' ? probeCharts.barsVn30 : (res === '5' ? probeCharts.bars5m : probeCharts.bars1m);
        return {
          t: bars.map(b => b.timestamp),
          o: bars.map(b => b.open),
          h: bars.map(b => b.high),
          l: bars.map(b => b.low),
          c: bars.map(b => b.close),
          v: bars.map(b => b.volume),
        };
      },
    },
  });

  // 3. Kiểm điểm lệnh thực tế của chính bot (hôm nay + lịch sử trades_history.json)
  const liveAudit = await evaluateSessionSelfAudit({
    dateStr: latestChartDate,
    bars1m: probeCharts.bars1m.filter(b => b.date === latestChartDate),
    closedTrades: dayManager?.closedTrades || [],
    diagnostics: scalperDiagnostics,
    persist,
    syncSheet: false,
  });

  const savedHistory = googleSheetService.loadTradeHistory?.() || { trades: [] };
  const ownRecordedTradesCount = (dayManager?.closedTrades?.length || 0) + (savedHistory.trades?.length || 0);

  // 4. Đọc OI + Smart Money Ngoại / Tự Doanh (CHỈ THAM KHẢO)
  const smartMoneyReference = await collectOiAndSmartMoneyReference({ fetcher });

  // 5. Rút trích trọng số mềm (Flexible Confidence Overlay [-3, +5] điểm — tuyệt đối không cấm lệnh!)
  const setupConfidenceOverlay = {};
  if (bt.ok && bt.bySetup) {
    for (const [setupType, st] of Object.entries(bt.bySetup)) {
      if (st.trades >= 2 && st.winRatePct >= 60 && st.netPts > 0) {
        setupConfidenceOverlay[setupType] = st.trades >= 4 ? 5 : 3;
      } else if (st.trades >= 2 && st.netPts > 2.0) {
        setupConfidenceOverlay[setupType] = 2;
      } else if (st.trades >= 3 && st.winRatePct < 34 && st.netPts < -4.0) {
        setupConfidenceOverlay[setupType] = -3; // Chỉ giảm nhẹ 3đ nhắc thận trọng, không bao giờ cấm!
      } else {
        setupConfidenceOverlay[setupType] = 0;
      }
    }
  }

  const memoryRecord = {
    learnedAt: new Date().toISOString(),
    windowLabel: 'NIGHTLY_22H_23H_CHART_LEARNING',
    chartSource: probeCharts.source,
    contractStartDate: effectiveFromDate,
    latestSessionDate: latestChartDate,
    sessionsStudied: bt.ok ? bt.sessionsTested : 0,
    backtestSummary: bt.ok ? {
      fromDate: bt.fromDate,
      toDate: bt.toDate,
      totalTrades: bt.totalTrades,
      wins: bt.wins,
      losses: bt.losses,
      winRatePct: bt.winRatePct,
      totalNetPts: bt.totalNetPts,
      totalNetVnd: bt.totalNetVnd,
      profitFactor: bt.profitFactor,
      stopHuntVictims: bt.totalStopHuntVictims,
      stopHuntVictimRatePct: bt.stopHuntVictimRatePct,
      fakeoutsDetected: bt.totalFakeoutsDetected,
      realBreakouts: bt.totalRealBreakouts,
      sessionSplit: bt.sessionSplit,
      bySetup: bt.bySetup,
      perDay: bt.perDay,
    } : null,
    ownTradesSummary: {
      todayLiveTrades: liveAudit.totalTrades,
      todayNetPts: liveAudit.totalNetPts,
      todayStopHuntVictims: liveAudit.stopHuntVictimCount,
      historicalRecordedTrades: ownRecordedTradesCount,
    },
    smartMoneyReference,
    setupConfidenceOverlay,
  };

  if (persist && memoryPath) {
    try {
      const dir = path.dirname(memoryPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(memoryPath, JSON.stringify(memoryRecord, null, 2), 'utf8');
    } catch (_) { /* safe write */ }
  }

  if (syncSheet) {
    googleSheetService.syncToGoogleSheets({
      action: 'appendNightlyChartLearning',
      data: memoryRecord,
    }).catch(() => null);
  }

  return {
    ok: Boolean(bt.ok),
    memoryRecord,
    backtest: bt,
    liveAudit,
  };
}

function formatNightlyLearningTelegramMessage(learnRes) {
  const mem = learnRes?.memoryRecord;
  const bt = mem?.backtestSummary;
  const sm = mem?.smartMoneyReference;
  if (!mem || !bt) {
    return '⚠️ Chưa đủ dữ liệu biểu đồ để tổng hợp bài học Backtest.';
  }
  const overlayPairs = Object.entries(mem.setupConfidenceOverlay || {})
    .filter(([, v]) => v !== 0)
    .map(([k, v]) => `${k}: ${v > 0 ? `+${v}` : v}đ`)
    .join(' | ') || 'Giữ cân bằng mặc định (0đ)';

  const lines = [
    `🌙 <b>AI HỌC BACKTEST BIỂU ĐỒ (${bt.fromDate} ➔ ${bt.toDate})</b>`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `• <b>Nguồn Chart:</b> <code>${mem.chartSource}</code> (${mem.sessionsStudied} phiên từ đầu kỳ HĐ)`,
    `• <b>Kết quả Replay Biểu Đồ:</b> <b>${bt.totalTrades}</b> lệnh (${bt.wins}W/${bt.losses}L — WR: <b>${bt.winRatePct}%</b> | PF: <b>${bt.profitFactor}</b>)`,
    `• <b>Tổng PnL Ròng:</b> <b>${bt.totalNetPts >= 0 ? '+' : ''}${bt.totalNetPts}đ</b> (<b>${bt.totalNetVnd >= 0 ? '+' : ''}${bt.totalNetVnd.toLocaleString('vi-VN')} đ</b>)`,
    `• <b>Phân bổ Sáng vs Chiều:</b> Sáng ${bt.sessionSplit?.morning?.trades || 0} lệnh (${bt.sessionSplit?.morning?.netPts >= 0 ? '+' : ''}${bt.sessionSplit?.morning?.netPts || 0}đ) | Chiều ${bt.sessionSplit?.afternoon?.trades || 0} lệnh (${bt.sessionSplit?.afternoon?.netPts >= 0 ? '+' : ''}${bt.sessionSplit?.afternoon?.netPts || 0}đ)`,
    `• <b>Chống quét SL &amp; Bẫy Lái:</b> Quét oan <b>${bt.stopHuntVictims}</b> lệnh (${bt.stopHuntVictimRatePct}%) | Bắt <b>${bt.fakeoutsDetected}</b> pha Fake Breakout`,
    `• <b>Trọng số mềm AI tự nạp (không cấm cứng):</b> <code>${overlayPairs}</code>`,
  ];

  if (sm) {
    lines.push(
      `• <b>OI &amp; Smart Money (Chỉ tham khảo):</b> OI <b>${(sm.totalOI || 0).toLocaleString('vi-VN')}</b> (${sm.oiPositionState}) | NN phiên: <b>${sm.foreignNetSession >= 0 ? '+' : ''}${sm.foreignNetSession} HĐ</b> (Lũy kế: ${sm.cumulativeForeignNet >= 0 ? '+' : ''}${sm.cumulativeForeignNet}) | TD: <b>${sm.tuDoanhNetSession >= 0 ? '+' : ''}${sm.tuDoanhNetSession} HĐ</b>`
    );
  }

  lines.push(`• <b>Chi tiết từng phiên đã học:</b>`);
  for (const d of (bt.perDay || []).slice(-10)) {
    lines.push(
      `  └ <code>${d.date}</code>: ${d.trades} lệnh (${d.wins}W/${d.losses}L) | <b>${d.netPoints >= 0 ? '+' : ''}${d.netPoints}đ</b> (${d.netVnd >= 0 ? '+' : ''}${Math.round(d.netVnd / 1000).toLocaleString('vi-VN')}k)`
    );
  }
  return lines.join('\n');
}

/**
 * BẢN TIN NGẮN GỌN cuối ngày sau khi hệ thống tự backtest (bắn 1 lần/ngày lúc 22:15).
 */
function formatCompactDailyBacktestReport(learnRes) {
  const mem = learnRes?.memoryRecord;
  const bt = mem?.backtestSummary;
  if (!mem || !bt) return '⚠️ <b>Backtest cuối ngày:</b> chưa đủ dữ liệu chart.';
  const s = (v) => `${Number(v || 0) >= 0 ? '+' : ''}${Number(v || 0)}`;
  const k = (v) => `${s(Math.round(Number(v || 0) / 1000))}k`;
  const today = (bt.perDay || []).find(d => d.date === mem.latestSessionDate) || (bt.perDay || []).slice(-1)[0];
  const own = mem.ownTradesSummary || {};
  const sm = mem.smartMoneyReference || {};
  const setups = Object.entries(bt.bySetup || {}).filter(([, v]) => v.trades > 0);
  const best = setups.slice().sort((a, b) => b[1].netPts - a[1].netPts)[0];
  const worst = setups.slice().sort((a, b) => a[1].netPts - b[1].netPts)[0];
  const lines = [
    `🌙 <b>BACKTEST CUỐI NGÀY VN30F1M — ${mem.latestSessionDate}</b>`,
  ];
  if (today) {
    lines.push(`• <b>Hôm nay (replay):</b> ${today.trades} lệnh ${today.wins}W/${today.losses}L | <b>${s(today.netPoints)}đ</b> (${k(today.netVnd)}) | Quét oan: ${today.stopHuntVictims ?? 0}`);
  }
  lines.push(`• <b>Bot thực tế hôm nay:</b> ${own.todayLiveTrades ?? 0} lệnh | ${s(own.todayNetPts)}đ | Quét oan: ${own.todayStopHuntVictims ?? 0}`);
  lines.push(`• <b>Lũy kế từ đầu HĐ (${bt.fromDate}, ${mem.sessionsStudied} phiên):</b> ${bt.totalTrades} lệnh | WR ${bt.winRatePct}% | PF ${bt.profitFactor} | <b>${s(bt.totalNetPts)}đ</b>`);
  lines.push(`• <b>Sáng / Chiều:</b> ${s(bt.sessionSplit?.morning?.netPts)}đ / ${s(bt.sessionSplit?.afternoon?.netPts)}đ | Quét SL oan: ${bt.stopHuntVictims} (${bt.stopHuntVictimRatePct}%)`);
  if (best) {
    lines.push(`• <b>Setup tốt nhất:</b> ${best[0]} (${s(best[1].netPts)}đ)${worst && worst[0] !== best[0] && worst[1].netPts < 0 ? ` | <b>Yếu nhất:</b> ${worst[0]} (${s(worst[1].netPts)}đ)` : ''}`);
  }
  lines.push(`• <b>OI/NN/TD (tham khảo):</b> NN ${s(sm.foreignNetSession)} | TD ${s(sm.tuDoanhNetSession)} | ${sm.referenceBias || 'NEUTRAL'}`);
  lines.push(`<i>Chi tiết: /tudanhgia | /backtestf1</i>`);
  return lines.join('\n');
}

function formatSelfAuditTelegramMessage(audit) {
  if (!audit) return '⚠️ Chưa có dữ liệu tự đánh giá.';
  const lines = [
    `🧠 <b>AI TRADING — TỰ KIỂM ĐIỂM SAU PHIÊN (${audit.sessionDate})</b>`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `• <b>Nguồn Chart:</b> <code>${audit.chartSource || 'LIVE_API'}</code> (${audit.barsAnalyzed} nến 1M)`,
    `• <b>Kết quả phiên:</b> <b>${audit.totalTrades}</b> lượt đóng (${audit.wins}W/${audit.losses}L) | Ròng: <b>${audit.totalNetPts >= 0 ? '+' : ''}${audit.totalNetPts}đ</b> (<b>${audit.totalNetVnd >= 0 ? '+' : ''}${audit.totalNetVnd.toLocaleString('vi-VN')} đ</b>)`,
    `• <b>Chấm điểm chống quét SL:</b>`,
    `  └ ✅ Bắt đúng sóng: <b>${audit.cleanWinnerCount}</b> | 🛡️ Cắt lỗ chuẩn (né sập thật): <b>${audit.disciplinedGoodCutCount}</b> | 🩸 Bị quét SL oan: <b>${audit.stopHuntVictimCount}</b>`,
    `• <b>Bản đồ Bẫy Lái trên Chart:</b> Fake Breakout/SFP: <b>${audit.trapStats?.fakeBreakoutsOnChart ?? 0}</b> | Nghi kéo/đạp ảo: <b>${audit.trapStats?.suspectedTrapsOnChart ?? 0}</b> | Breakout thật: <b>${audit.trapStats?.realBreakoutsOnChart ?? 0}</b>`,
  ];

  if (audit.recommendedSweepBufferPts) {
    lines.push(`• 🔧 <b> Gợi ý đệm chống râu quét:</b> <code>${audit.recommendedSweepBufferPts}đ</code> ngoài cực trị Đỉnh/Đáy`);
  }

  if (Array.isArray(audit.tradeAudits) && audit.tradeAudits.length > 0) {
    lines.push(`• <b>Chi tiết từng lệnh:</b>`);
    for (const ta of audit.tradeAudits.slice(0, 6)) {
      lines.push(`  └ ${ta.side} @ ${ta.entry} → ${ta.exit}: ${ta.label}`);
    }
  }

  const wc = audit.waveCapture || {};
  lines.push(
    `• <b>Sóng lớn ≥ 8đ trong ngày:</b> Bắt được <b>${wc.capturedWavesCount ?? 0}/${wc.totalMajorWaves ?? 0}</b> sóng`
  );
  if (Array.isArray(wc.missedWaves) && wc.missedWaves.length > 0) {
    const mwText = wc.missedWaves.map(w => `${w.direction} ${w.startTime}-${w.endTime} (${w.amplitudePts}đ)`).join(' | ');
    lines.push(`  └ Bỏ lỡ: <code>${mwText}</code>`);
  }
  if (Array.isArray(wc.topBlockReasons) && wc.topBlockReasons.length > 0) {
    const blk = wc.topBlockReasons.map(b => `${b.code}(${b.count})`).join(', ');
    lines.push(`  └ Bộ lọc chặn nhiều nhất: <code>${blk}</code>`);
  }

  return lines.join('\n');
}

function formatBacktestTelegramMessage(bt) {
  if (!bt || !bt.ok) {
    return `⚠️ <b>Không chạy được Backtest VN30F:</b> ${bt?.reason || 'Lỗi dữ liệu'}`;
  }
  const lines = [
    `📊 <b>AI TRADING — TỰ BACKTEST &amp; ĐÁNH GIÁ (${bt.sessionsTested} PHIÊN)</b>`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `• <b>Nguồn Chart:</b> <code>${bt.source}</code>`,
    `• <b>Tổng số lệnh:</b> <b>${bt.totalTrades}</b> (${bt.wins}W / ${bt.losses}L — Win Rate: <b>${bt.winRatePct}%</b> | PF: <b>${bt.profitFactor}</b>)`,
    `• <b>Tổng PnL Ròng (đã trừ phí 0.6đ):</b> <b>${bt.totalNetPts >= 0 ? '+' : ''}${bt.totalNetPts}đ</b> (<b>${bt.totalNetVnd >= 0 ? '+' : ''}${bt.totalNetVnd.toLocaleString('vi-VN')} đ</b>)`,
    `• <b>Tỷ lệ bị quét SL oan (Stop-Hunt Victim):</b> <b>${bt.totalStopHuntVictims} lệnh (${bt.stopHuntVictimRatePct}%)</b>`,
    `• <b>Bẫy Fake Breakout nhận diện:</b> <b>${bt.totalFakeoutsDetected}</b> pha Fakeout vs <b>${bt.totalRealBreakouts}</b> pha Breakout thật`,
    `• <b>Chi tiết từng phiên:</b>`,
  ];

  for (const d of bt.perDay.slice(-10)) {
    lines.push(
      `  └ <code>${d.date}</code>: ${d.trades} lệnh (${d.wins}W/${d.losses}L) | <b>${d.netPoints >= 0 ? '+' : ''}${d.netPoints}đ</b> (${d.netVnd >= 0 ? '+' : ''}${Math.round(d.netVnd / 1000).toLocaleString('vi-VN')}k) | Quét oan: ${d.stopHuntVictims} | Bẫy SFP: ${d.fakeoutsOnChart}`
    );
  }
  return lines.join('\n');
}

module.exports = {
  NIGHTLY_CHART_MEMORY_PATH,
  resolveCurrentContractStartDate,
  collectOiAndSmartMoneyReference,
  parseRawOhlcvToBars,
  fetchHistoricalMultiTfCharts,
  classifyTradePostMortem,
  detectMajorIntradayWaves,
  evaluateSessionSelfAudit,
  runLiveEodSelfEvaluation,
  runHistoricalSelfBacktest,
  runNightlyChartLearning,
  formatSelfAuditTelegramMessage,
  formatBacktestTelegramMessage,
  formatNightlyLearningTelegramMessage,
  formatCompactDailyBacktestReport,
};
