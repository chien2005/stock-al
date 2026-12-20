/**
 * AI STOCK HUNTER V5.3 — Smart News Intelligence Digest & Daily Backtest Agent
 *
 * Kiến trúc gom tin ngầm 24/7 + Tổng hợp AI 2 lần/ngày (07:55 Sáng & 20:00 Tối):
 * 1. Không bắn lẻ tẻ từng tin gây loãng group Cơ sở — toàn bộ tin Global + VN lưu ngầm dạng System News Notes.
 * 2. Đúng 07:55 sáng & 20:00 tối: AI Agent (Gemini mới nhất -> OpenRouter -> Fallback) tổng hợp Note tin tức theo chủ đề,
 *    đối chiếu dữ liệu kỹ thuật + Smart Money khối ngoại của 131 mã Seed Universe để lọc ra CP liên quan hưởng lợi / chịu áp lực.
 * 3. Daily Backtest Engine: Tự động lưu dự báo từng phiên vào Ledger riêng (sh_news_backtest_ledger.json),
 *    chấm điểm HIT/MISS dựa trên giá thực tế phiên giao dịch, tính Win Rate tích lũy & tự rút kinh nghiệm nạp lại cho AI!
 * 4. Auto-Clean 24h: Sau mỗi kỳ tổng hợp, tự động dọn sạch toàn bộ cache & data tin tức lưu ngầm quá 24h để hệ thống luôn nhẹ và sạch.
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { config } = require('../../config');
const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { SEED_INSTRUMENTS, SEED_MAP } = require('../config/universeSeed');
const { toVnComponents, addTradingDays } = require('../core/calendar');
const { loadDailyCache, fetchRealtimeBatch } = require('../data/marketDataProvider');
const { loadSmartMoneyCache } = require('../data/smartMoneyProvider');
const {
  pollVietnamNewsCatalysts,
  getPendingNewsNotes,
  markNotesDigested,
  cleanupExpiredNewsData,
} = require('../data/vnNewsRadarService');
const { sendTelegramMessage } = require('../../telegramService');
const { escHtml, fmtK, fmtSignedPct } = require('./notifierService');

const DATA_DIR = path.join(__dirname, '..', '..', '..', 'data');
const BACKTEST_LEDGER_FILE = path.join(DATA_DIR, 'sh_news_backtest_ledger.json');

const SECTOR_BELLWETHERS = {
  BANK: ['VCB', 'TCB', 'MBB', 'CTG', 'BID', 'ACB'],
  SECURITIES: ['SSI', 'VCI', 'HCM', 'VIX', 'MBS'],
  REAL_ESTATE: ['VHM', 'KDH', 'NLG', 'DXG', 'PDR'],
  INDUSTRIAL_RE: ['KBC', 'IDC', 'SZC', 'GVR', 'VGC'],
  STEEL_MAT: ['HPG', 'HSG', 'NKG'],
  OIL_GAS: ['GAS', 'PVD', 'PVS', 'BSR', 'PLX'],
  TECH: ['FPT', 'CMG'],
  SEAPORT: ['GMD', 'HAH', 'VSC', 'PVT'],
  INFRASTRUCTURE: ['VCG', 'HHV', 'CTD', 'LCG'],
  CHEMICALS: ['DGC', 'DCM', 'DPM', 'CSV'],
};

const THEME_LABELS = {
  MACRO_CB: '🏦 Vĩ mô & Ngân hàng TW',
  TRADE_TARIFF: '🚢 Thuế quan & Thương mại',
  GEOPOLITICS_ENERGY: '🛢️ Địa chính trị & Năng lượng',
  GLOBAL_TECH: '💻 Công nghệ & Big Tech',
  VN_DOMESTIC: '🇻🇳 Nội địa VN & Doanh nghiệp',
};

let _backtestLedgerMemory = null;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadBacktestLedger(forceDisk = false) {
  if (!forceDisk && _backtestLedgerMemory) return _backtestLedgerMemory;
  try {
    if (fs.existsSync(BACKTEST_LEDGER_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(BACKTEST_LEDGER_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.records)) {
        _backtestLedgerMemory = {
          updatedAt: parsed.updatedAt || null,
          records: parsed.records,
        };
        return _backtestLedgerMemory;
      }
    }
  } catch (e) { /* fallback */ }
  _backtestLedgerMemory = { updatedAt: null, records: [] };
  return _backtestLedgerMemory;
}

function saveBacktestLedger(ledger) {
  _backtestLedgerMemory = ledger;
  try {
    ensureDataDir();
    const tmp = `${BACKTEST_LEDGER_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2), 'utf8');
    fs.renameSync(tmp, BACKTEST_LEDGER_FILE);
  } catch (e) { /* ignore */ }
}

/**
 * Xác định phiên giao dịch mục tiêu để chấm backtest:
 * - Bản tin SÁNG 07:55 vào ngày giao dịch -> chấm trên chính phiên hôm đó (hoặc phiên giao dịch kế tiếp nếu T7/CN/Lễ)
 * - Bản tin TỐI 20:00 -> chấm trên phiên giao dịch kế tiếp
 */
function resolveTargetSessionDate(slotType = 'MORNING', asOf = new Date()) {
  const vn = toVnComponents(asOf);
  const isWeekday = vn.dayOfWeek >= 1 && vn.dayOfWeek <= 5;
  const holidays = new Set(STOCK_HUNTER_CONFIG.market.holidays || []);
  const isTodayTrading = isWeekday && !holidays.has(vn.dateStr);

  if (slotType === 'MORNING' && isTodayTrading && vn.hhmm < 1445) {
    return vn.dateStr;
  }
  return addTradingDays(vn.dateStr, 1);
}

/**
 * Phân nhóm note tin tức vào 5 chủ đề rõ ràng để tránh liệt kê lộn xộn
 */
function classifyNoteTheme(note) {
  const txt = `${note.title || ''} ${note.titleVi || ''} ${note.eventKey || ''}`.toLowerCase();
  if (/tariff|thuế quan|trade war|trade deal|thương mại|export|xuất khẩu|cảng biển|shipping/i.test(txt)) return 'TRADE_TARIFF';
  if (/iran|israel|ukraine|russia|missile|airstrike|war|ceasefire|hormuz|opec|brent|oil|giá dầu|dầu thô|chiến tranh|tên lửa/i.test(txt)) return 'GEOPOLITICS_ENERGY';
  if (/nvidia|tsmc|micron|semiconductor|chip|ai |nasdaq|apple|microsoft|công nghệ|bán dẫn|fpt/i.test(txt)) return 'GLOBAL_TECH';
  if (note.region === 'VN' && note.impactScope !== 'MACRO') return 'VN_DOMESTIC';
  if (/fed|fomc|powell|boj|ecb|pboc|nhnn|lãi suất|cpi|pce|lạm phát|tỷ giá|dxy|gdp|recession|nâng hạng|ftse|krx/i.test(txt)) return 'MACRO_CB';
  return note.region === 'GLOBAL' ? 'MACRO_CB' : 'VN_DOMESTIC';
}

/**
 * Trích xuất & làm giàu dữ liệu kỹ thuật + dòng tiền Khối ngoại cho danh sách CP liên quan từ tin tức
 */
function buildRelatedStockSnapshots(notes = [], dailyBarsBySymbol = {}, smartMoneyBySymbol = {}, liveQuotesMap = new Map()) {
  const scoreBySymbol = new Map();

  const bump = (sym, delta, sector, note) => {
    const clean = String(sym || '').toUpperCase().trim();
    if (!SEED_MAP.has(clean)) return;
    if (!scoreBySymbol.has(clean)) {
      const meta = SEED_MAP.get(clean);
      scoreBySymbol.set(clean, {
        symbol: clean,
        sector: meta.sectorCode || sector || 'OTHER',
        sectorName: meta.sector || sector || 'Khác',
        bullScore: 0,
        bearScore: 0,
        mentionCount: 0,
        directMention: false,
        reasons: [],
      });
    }
    const entry = scoreBySymbol.get(clean);
    entry.mentionCount += 1;
    if ((note.affectedSymbols || []).includes(clean)) entry.directMention = true;
    if (note.sentiment === 'BULLISH') entry.bullScore += delta;
    else if (note.sentiment === 'BEARISH') entry.bearScore += delta;
    const reasonText = note.titleVi || note.title;
    if (reasonText && entry.reasons.length < 3 && !entry.reasons.includes(reasonText)) {
      entry.reasons.push(reasonText);
    }
  };

  for (const note of notes) {
    const w = Math.max(1, (note.impactStrength || 6) - 4);
    const directSyms = Array.isArray(note.affectedSymbols) ? note.affectedSymbols : [];
    for (const s of directSyms) {
      bump(s, w * 1.5, note.affectedSectors?.[0], note);
    }
    const sectors = Array.isArray(note.affectedSectors) ? note.affectedSectors : [];
    for (const sec of sectors) {
      const bellwethers = (SECTOR_BELLWETHERS[sec] || []).slice(0, 3);
      for (const s of bellwethers) {
        if (!directSyms.includes(s)) bump(s, w * 0.85, sec, note);
      }
    }
  }

  const enriched = [];
  for (const item of scoreBySymbol.values()) {
    const bars = dailyBarsBySymbol[item.symbol] || [];
    const liveQ = liveQuotesMap instanceof Map ? liveQuotesMap.get(item.symbol) : null;
    const lastBar = bars.length > 0 ? bars[bars.length - 1] : null;
    const prevBar = bars.length > 1 ? bars[bars.length - 2] : null;
    const bar5Ago = bars.length >= 6 ? bars[bars.length - 6] : null;

    const priceVnd = (liveQ && liveQ.quality === 'VALID' && liveQ.priceVnd > 0)
      ? liveQ.priceVnd
      : (lastBar?.close || null);
    const change1dPct = (liveQ && liveQ.quality === 'VALID' && Number.isFinite(liveQ.changePct))
      ? liveQ.changePct
      : (lastBar && prevBar && prevBar.close > 0 ? parseFloat((((lastBar.close - prevBar.close) / prevBar.close) * 100).toFixed(2)) : null);
    const change5dPct = (priceVnd && bar5Ago && bar5Ago.close > 0)
      ? parseFloat((((priceVnd - bar5Ago.close) / bar5Ago.close) * 100).toFixed(2))
      : null;

    let ma20 = null;
    if (bars.length >= 20) {
      const slice20 = bars.slice(-20);
      ma20 = slice20.reduce((s, b) => s + (b.close || 0), 0) / slice20.length;
    }
    const aboveMa20 = (priceVnd && ma20) ? priceVnd >= ma20 : null;

    const smRows = smartMoneyBySymbol?.[item.symbol] || [];
    let foreignNet5dBil = null;
    if (Array.isArray(smRows) && smRows.length > 0) {
      const sum5 = smRows.slice(-5).reduce((s, r) => s + (Number(r.foreignNetValueVnd || r.netValVnd || 0)), 0);
      foreignNet5dBil = parseFloat((sum5 / 1e9).toFixed(1));
    }

    const netScore = parseFloat((item.bullScore - item.bearScore).toFixed(2));
    const overheated = (change1dPct !== null && change1dPct >= 4.5) || (change5dPct !== null && change5dPct >= 9.0);

    enriched.push({
      ...item,
      netScore,
      absImpact: parseFloat((item.bullScore + item.bearScore).toFixed(2)),
      priceVnd,
      change1dPct,
      change5dPct,
      aboveMa20,
      foreignNet5dBil,
      overheated,
    });
  }

  enriched.sort((a, b) => b.absImpact - a.absImpact || Math.abs(b.netScore) - Math.abs(a.netScore));
  return enriched.slice(0, 18);
}

/**
 * Chấm điểm Backtest thực tế cho toàn bộ dự báo PENDING đã đến/qua ngày giao dịch mục tiêu!
 */
function evaluatePendingBacktests({ dailyBarsBySymbol = {}, liveQuotesMap = new Map(), asOf = new Date(), ledgerOverride = null } = {}) {
  const ledger = ledgerOverride || loadBacktestLedger();
  const vnNow = toVnComponents(asOf);
  const vnindexBars = dailyBarsBySymbol['VNINDEX'] || [];
  let updatedCount = 0;

  const findBarForDate = (bars, dateStr) => {
    if (!Array.isArray(bars) || bars.length === 0) return null;
    // Tìm đúng ngày targetSessionDate hoặc phiên giao dịch gần nhất ngay sau đó
    const exact = bars.find(b => b.dateStr === dateStr || (b.time && new Date(b.time).toISOString().slice(0, 10) === dateStr));
    if (exact) return exact;
    const after = bars.find(b => {
      const d = b.dateStr || (b.time ? new Date(b.time).toISOString().slice(0, 10) : '');
      return d > dateStr;
    });
    return after || null;
  };

  for (const rec of ledger.records || []) {
    const targetDate = rec.targetSessionDate;
    if (!targetDate) continue;
    // Chỉ chấm khi targetDate < hôm nay, HOẶC targetDate === hôm nay và đã qua 14:45 đóng cửa
    const canEvaluateToday = targetDate < vnNow.dateStr || (targetDate === vnNow.dateStr && vnNow.hhmm >= 1445);
    if (!canEvaluateToday) continue;

    const vniBar = findBarForDate(vnindexBars, targetDate);
    const vniRetPct = (vniBar && Number.isFinite(rec.vnindexRefClose) && rec.vnindexRefClose > 0)
      ? parseFloat((((vniBar.close - rec.vnindexRefClose) / rec.vnindexRefClose) * 100).toFixed(2))
      : null;

    for (const pred of rec.predictions || []) {
      if (pred.status === 'EVALUATED') continue;
      if (!Number.isFinite(pred.refPriceVnd) || pred.refPriceVnd <= 0) {
        pred.status = 'SKIPPED_NO_REF';
        continue;
      }

      const bars = dailyBarsBySymbol[pred.symbol] || [];
      const bar = findBarForDate(bars, targetDate);
      const liveQ = (targetDate === vnNow.dateStr && liveQuotesMap instanceof Map) ? liveQuotesMap.get(pred.symbol) : null;
      const evalPrice = bar?.close || (liveQ && liveQ.quality === 'VALID' ? liveQ.priceVnd : null);
      if (!Number.isFinite(evalPrice) || evalPrice <= 0) continue;

      const returnPct = parseFloat((((evalPrice - pred.refPriceVnd) / pred.refPriceVnd) * 100).toFixed(2));
      const alphaPct = vniRetPct !== null ? parseFloat((returnPct - vniRetPct).toFixed(2)) : null;

      let outcome = 'FLAT';
      if (pred.bias === 'BULLISH') {
        if (returnPct >= 0.5 || (returnPct >= 0 && alphaPct !== null && alphaPct >= 0.6)) outcome = 'HIT';
        else if (returnPct <= -0.5) outcome = 'MISS';
      } else if (pred.bias === 'BEARISH') {
        if (returnPct <= -0.5 || (returnPct <= 0 && alphaPct !== null && alphaPct <= -0.6)) outcome = 'HIT';
        else if (returnPct >= 0.5) outcome = 'MISS';
      }

      pred.status = 'EVALUATED';
      pred.evalDate = bar?.dateStr || targetDate;
      pred.evalPriceVnd = evalPrice;
      pred.returnPct = returnPct;
      pred.vnindexReturnPct = vniRetPct;
      pred.alphaPct = alphaPct;
      pred.outcome = outcome;
      updatedCount += 1;
    }
  }

  if (updatedCount > 0 && !ledgerOverride) {
    ledger.updatedAt = asOf.toISOString();
    saveBacktestLedger(ledger);
  }

  return buildBacktestScorecard(ledger, asOf);
}

/**
 * Tổng hợp Scorecard Backtest hàng ngày & rolling 14 ngày + bài học tự điều chỉnh cho AI Agent
 */
function buildBacktestScorecard(ledger, asOf = new Date()) {
  const records = Array.isArray(ledger?.records) ? ledger.records : [];
  const cutoff14d = asOf.getTime() - 14 * 24 * 3600 * 1000;

  const evaluatedAll = [];
  let latestEvaluatedRecord = null;

  for (const rec of records) {
    const recMs = rec.createdAt ? Date.parse(rec.createdAt) : 0;
    const evalPreds = (rec.predictions || []).filter(p => p.status === 'EVALUATED');
    if (evalPreds.length > 0 && !latestEvaluatedRecord) {
      latestEvaluatedRecord = { ...rec, evaluatedPredictions: evalPreds };
    }
    if (recMs >= cutoff14d) {
      for (const p of evalPreds) {
        evaluatedAll.push({ ...p, targetSessionDate: rec.targetSessionDate, slotType: rec.slotType });
      }
    }
  }

  const hits = evaluatedAll.filter(p => p.outcome === 'HIT');
  const misses = evaluatedAll.filter(p => p.outcome === 'MISS');
  const flats = evaluatedAll.filter(p => p.outcome === 'FLAT');
  const decided = hits.length + misses.length;
  const winRatePct = decided > 0 ? parseFloat(((hits.length / decided) * 100).toFixed(1)) : null;

  const bullPreds = evaluatedAll.filter(p => p.bias === 'BULLISH' && Number.isFinite(p.returnPct));
  const bearPreds = evaluatedAll.filter(p => p.bias === 'BEARISH' && Number.isFinite(p.returnPct));
  const bullAvgRetPct = bullPreds.length > 0
    ? parseFloat((bullPreds.reduce((s, p) => s + p.returnPct, 0) / bullPreds.length).toFixed(2))
    : null;
  const bearAvgRetPct = bearPreds.length > 0
    ? parseFloat((bearPreds.reduce((s, p) => s + p.returnPct, 0) / bearPreds.length).toFixed(2))
    : null;

  const directionalScore = (p) => (p.bias === 'BEARISH' ? -(p.returnPct || 0) : (p.returnPct || 0));
  const sortedByPerf = [...evaluatedAll].sort((a, b) => directionalScore(b) - directionalScore(a));
  const bestCall = sortedByPerf[0] || null;
  const worstCall = sortedByPerf.length > 0 ? sortedByPerf[sortedByPerf.length - 1] : null;

  // Rút ra bài học tự động cho AI Agent dựa trên dữ liệu thực tế
  let selfLearningLesson = 'Chưa có đủ phiên backtest hoàn tất — ưu tiên luận điểm có xác nhận dòng tiền & tránh mua đuổi giá đã kéo >4.5%.';
  if (decided >= 3) {
    if (bullAvgRetPct !== null && bullAvgRetPct < 0 && bearAvgRetPct !== null && bearAvgRetPct < 0) {
      selfLearningLesson = 'Thị trường đang yếu diện rộng (cả nhóm tin tốt cũng bị bán) — siết chặt lọc nhóm hưởng lợi, ưu tiên phòng thủ & cảnh báo Sell-the-news.';
    } else if (winRatePct >= 65) {
      selfLearningLesson = `Độ chính xác AI 14 ngày đạt ${winRatePct}% (${hits.length}W/${misses.length}L) — tiếp tục duy trì kỷ luật lọc theo cụm ngành dẫn dắt & khối ngoại.`;
    } else if (worstCall && worstCall.outcome === 'MISS') {
      selfLearningLesson = `Rút kinh nghiệm từ ca sai gần nhất (${worstCall.symbol} ${worstCall.bias} -> thực tế ${fmtSignedPct(worstCall.returnPct)}): kiểm tra kỹ áp lực chốt lời & MA20 trước khi xếp nhóm hưởng lợi.`;
    }
  }

  return {
    totalEvaluated14d: evaluatedAll.length,
    hits14d: hits.length,
    misses14d: misses.length,
    flats14d: flats.length,
    winRate14dPct: winRatePct,
    bullAvgRetPct,
    bearAvgRetPct,
    bestCall,
    worstCall,
    latestEvaluatedRecord,
    pendingCount: records.reduce((s, r) => s + (r.predictions || []).filter(p => p.status === 'PENDING').length, 0),
    selfLearningLesson,
  };
}

/**
 * Ghi nhận dự báo mới vào Daily Backtest Ledger (rolling 30 ngày)
 */
function recordDigestPredictions({ slotKey, slotType, targetSessionDate, marketBias, vnindexRefClose, bullishStocks = [], bearishStocks = [], snapshotsBySymbol = new Map(), asOf = new Date(), ledgerOverride = null }) {
  const ledger = ledgerOverride || loadBacktestLedger();
  const preds = [];
  const seenSyms = new Set();

  for (const st of (bullishStocks || []).slice(0, 5)) {
    const sym = String(st.symbol || '').toUpperCase();
    if (!sym || seenSyms.has(sym) || !SEED_MAP.has(sym)) continue;
    seenSyms.add(sym);
    const snap = snapshotsBySymbol.get(sym);
    preds.push({
      symbol: sym,
      sector: st.sector || snap?.sector || SEED_MAP.get(sym)?.sectorCode || 'OTHER',
      bias: 'BULLISH',
      thesis: String(st.thesis || '').slice(0, 140),
      refPriceVnd: snap?.priceVnd || null,
      status: 'PENDING',
      evalDate: null,
      evalPriceVnd: null,
      returnPct: null,
      vnindexReturnPct: null,
      alphaPct: null,
      outcome: null,
    });
  }

  for (const st of (bearishStocks || []).slice(0, 4)) {
    const sym = String(st.symbol || '').toUpperCase();
    if (!sym || seenSyms.has(sym) || !SEED_MAP.has(sym)) continue;
    seenSyms.add(sym);
    const snap = snapshotsBySymbol.get(sym);
    preds.push({
      symbol: sym,
      sector: st.sector || snap?.sector || SEED_MAP.get(sym)?.sectorCode || 'OTHER',
      bias: 'BEARISH',
      thesis: String(st.thesis || '').slice(0, 140),
      refPriceVnd: snap?.priceVnd || null,
      status: 'PENDING',
      evalDate: null,
      evalPriceVnd: null,
      returnPct: null,
      vnindexReturnPct: null,
      alphaPct: null,
      outcome: null,
    });
  }

  if (preds.length === 0) return ledger;

  // Thay thế nếu cùng slotKey chạy lại trong ngày, ngược lại chèn đầu
  const nextRecords = (ledger.records || []).filter(r => r.digestId !== slotKey);
  nextRecords.unshift({
    digestId: slotKey,
    slotType,
    createdAt: asOf.toISOString(),
    targetSessionDate,
    marketRegimeBias: marketBias || 'DIVERGENT',
    vnindexRefClose: Number.isFinite(vnindexRefClose) ? vnindexRefClose : null,
    predictions: preds,
  });

  const cutoff30d = asOf.getTime() - 30 * 24 * 3600 * 1000;
  const trimmed = nextRecords
    .filter(r => !r.createdAt || Date.parse(r.createdAt) >= cutoff30d)
    .slice(0, 60);

  const updated = { updatedAt: asOf.toISOString(), records: trimmed };
  if (!ledgerOverride) saveBacktestLedger(updated);
  return updated;
}

function getAvailableGeminiKeys() {
  return Array.from(new Set([
    config.geminiAI1?.apiKey,
    config.geminiAI2?.apiKey,
    config.geminiAI3?.apiKey,
    config.geminiAI4?.apiKey,
    process.env.GEMINI_API_KEY,
  ].filter(Boolean)));
}

/**
 * Fallback tổng hợp deterministic thông minh khi AI bị lỗi/rate-limit
 */
function buildFallbackSynthesis({ slotType, notes = [], snapshots = [], scorecard }) {
  const bullCount = notes.filter(n => n.sentiment === 'BULLISH').length;
  const bearCount = notes.filter(n => n.sentiment === 'BEARISH').length;
  const marketBias = bullCount > bearCount + 1 ? 'RISK_ON' : (bearCount > bullCount + 1 ? 'RISK_OFF' : 'DIVERGENT');

  // Gom note theo chủ đề
  const byTheme = new Map();
  for (const n of notes.slice(0, 20)) {
    const th = classifyNoteTheme(n);
    if (!byTheme.has(th)) byTheme.set(th, []);
    byTheme.get(th).push(n);
  }

  const themeNotes = [];
  for (const [thCode, list] of byTheme.entries()) {
    const top = list[0];
    const extraCount = list.length - 1;
    themeNotes.push({
      theme: THEME_LABELS[thCode] || thCode,
      sentiment: top.sentiment || 'NEUTRAL',
      summary: `${top.titleVi || top.title}${extraCount > 0 ? ` (+${extraCount} tin cùng chủ đề)` : ''} — ${top.oneLineTakeaway || ''}`.slice(0, 220),
      source: (top.corroboratingSources || [top.source]).slice(0, 2).join(', '),
    });
  }

  const bullishStocks = snapshots
    .filter(s => s.netScore > 0)
    .sort((a, b) => b.netScore - a.netScore)
    .slice(0, 4)
    .map(s => ({
      symbol: s.symbol,
      sector: s.sector,
      thesis: (s.reasons[0] || 'Hưởng lợi từ cụm tin vĩ mô/ngành mới nhất').slice(0, 120),
      actionHint: s.overheated
        ? 'Đã tăng nóng ngắn hạn — KHÔNG mua đuổi, chờ test nền/VWAP'
        : (s.aboveMa20 === false ? 'Còn dưới MA20 — chỉ theo dõi phản ứng cầu vượt cản' : 'Quan sát lực cầu chủ động giữ trên MA20/VWAP'),
      sellTheNewsWarning: Boolean(s.overheated),
    }));

  const bearishStocks = snapshots
    .filter(s => s.netScore < 0)
    .sort((a, b) => a.netScore - b.netScore)
    .slice(0, 3)
    .map(s => ({
      symbol: s.symbol,
      sector: s.sector,
      thesis: (s.reasons[0] || 'Chịu áp lực từ tin tiêu cực vĩ mô/ngành').slice(0, 120),
      riskHint: 'Tránh bắt đáy sớm, ưu tiên kiểm tra mốc SL nếu đang nắm giữ',
    }));

  const biasText = marketBias === 'RISK_ON'
    ? 'thiên hướng TÍCH CỰC (Risk-On)'
    : marketBias === 'RISK_OFF'
      ? 'thiên hướng PHÒNG THỦ (Risk-Off)'
      : 'PHÂN HÓA mạnh giữa các nhóm ngành';

  const executiveSummary = notes.length === 0
    ? `Trong 24h qua không ghi nhận tin sốc vĩ mô/doanh nghiệp đột biến nào. Thị trường dự kiến vận động theo cung cầu kỹ thuật và dòng tiền luân chuyển nội tại.`
    : `Tổng hợp ${notes.length} tin tức trọng tâm (Quốc tế & VN) trong 24h cho thấy bối cảnh ${biasText} (${bullCount} tin tích cực / ${bearCount} tin tiêu cực). Trọng tâm xoay quanh ${themeNotes.slice(0, 2).map(t => t.theme).join(' và ')}.`;

  const actionPlan = slotType === 'MORNING'
    ? [
        'Quan sát 15 phút đầu sau ATO (09:00–09:15) để đánh giá GAP phản ánh tin tức, không mua đuổi xanh mạnh đầu phiên.',
        'Chỉ giải ngân với nhóm hưởng lợi khi giữ được trên VWAP kèm khối lượng chủ động xác nhận.',
        'Giữ kỷ luật SL/chặn lãi với các mã thuộc nhóm chịu áp lực tin xấu.',
      ]
    : [
        'Cập nhật phản ứng của chứng khoán Mỹ, DXY và giá dầu trong phiên tối để chuẩn bị kịch bản ATO ngày mai.',
        'Lọc trước danh sách theo dõi (Watchlist) nhóm hưởng lợi còn sát nền MA20, loại bỏ mã đã kéo xa nền >5%.',
        'Rà soát tỷ trọng danh mục nếu các tin rủi ro địa chính trị/lãi suất tiếp tục leo thang qua đêm.',
      ];

  return {
    engine: 'DETERMINISTIC_FALLBACK',
    marketBias,
    executiveSummary,
    themeNotes: themeNotes.slice(0, 5),
    bullishStocks,
    bearishStocks,
    actionPlan,
    aiSelfNote: scorecard?.selfLearningLesson || '',
  };
}

/**
 * Tổng hợp thông minh bằng AI Agent (Gemini 2.5 Pro/Flash -> OpenRouter -> Fallback)
 */
async function synthesizeDigestWithAI({ slotType = 'MORNING', notes = [], snapshots = [], scorecard, useAI = true }) {
  const fallback = buildFallbackSynthesis({ slotType, notes, snapshots, scorecard });
  if (!useAI || notes.length === 0) return fallback;

  const slotLabel = slotType === 'MORNING' ? 'SÁNG 07:55 (TRƯỚC GIỜ MỞ CỬA HOSE)' : 'TỐI 20:00 (TỔNG KẾT NGÀY & ĐẦU PHIÊN ÂU/MỸ)';
  const notesText = notes.slice(0, 24).map((n, i) => {
    const pub = n.publishedAt ? n.publishedAt.slice(0, 16).replace('T', ' ') : 'N/A';
    return `${i + 1}. [${n.region}|${n.source}|${n.sentiment}|${n.impactStrength}/10|${pub}] ${n.titleVi || n.title} => ${n.oneLineTakeaway || ''} (Sectors: ${(n.affectedSectors || []).join(',')}; Syms: ${(n.affectedSymbols || []).join(',')})`;
  }).join('\n');

  const stocksText = snapshots.slice(0, 15).map(s =>
    `- ${s.symbol} (${s.sector}): Giá ${fmtK(s.priceVnd)} | 1D: ${fmtSignedPct(s.change1dPct)} | 5D: ${fmtSignedPct(s.change5dPct)} | MA20: ${s.aboveMa20 === true ? 'TRÊN' : s.aboveMa20 === false ? 'DƯỚI' : 'N/A'} | NN 5p: ${s.foreignNet5dBil !== null ? `${s.foreignNet5dBil} tỷ` : 'N/A'} | Bull/Bear: +${s.bullScore}/-${s.bearScore}${s.overheated ? ' | ⚠️ ĐÃ TĂNG NÓNG' : ''}`
  ).join('\n');

  const backtestContext = scorecard && scorecard.totalEvaluated14d > 0
    ? `Backtest 14 ngày gần nhất của chính bạn: WinRate ${scorecard.winRate14dPct ?? 'N/A'}% (${scorecard.hits14d} Đúng / ${scorecard.misses14d} Sai / ${scorecard.flats14d} Hòa), TB nhóm Bullish: ${fmtSignedPct(scorecard.bullAvgRetPct)}, TB nhóm Bearish: ${fmtSignedPct(scorecard.bearAvgRetPct)}. Bài học: ${scorecard.selfLearningLesson}`
    : 'Chưa có lịch sử backtest 14 ngày — hãy chấm chọn cực kỳ kỷ luật, không hô hào theo tin đã phản ánh.';

  const prompt = [
    `Bạn là AI Agent Nghiên Cứu Tin Tức & Chiến Lược Chứng Khoán Cơ Sở Việt Nam (T+).`,
    `Nhiệm vụ: Lập BÁO CÁO TỔNG HỢP TIN TỨC ${slotLabel} cực kỳ sắc bén, tổng hợp theo chủ đề (KHÔNG liệt kê lặp lại), suy luận tác động sâu sắc tới cổ phiếu Việt Nam, và rút kinh nghiệm từ dữ liệu Backtest hằng ngày.`,
    `QUY TẮC CỨNG:`,
    `- CHỈ chọn cổ phiếu nằm trong danh sách DỮ LIỆU CỔ PHIẾU LIÊN QUAN bên dưới (KHÔNG tự bịa mã ngoài danh sách hoặc bịa giá).`,
    `- Phân biệt rõ tin đã phản ánh (Sell-the-news) với tin mới thực sự tạo sóng; nếu mã đã tăng nóng (>4.5% 1D hoặc >9% 5D) phải bật sellTheNewsWarning=true và nhắc KHÔNG mua đuổi.`,
    `- Trả về DUY NHẤT 1 JSON object hợp lệ (KHÔNG markdown, KHÔNG chữ thừa ngoài JSON) theo schema:`,
    `{"marketBias":"RISK_ON|RISK_OFF|DIVERGENT","executiveSummary":"3-4 câu tiếng Việt sắc bén tổng hợp bức tranh vĩ mô Quốc tế + VN","themeNotes":[{"theme":"Tên chủ đề có emoji","sentiment":"BULLISH|BEARISH|NEUTRAL","summary":"Tóm tắt 1-2 câu sắc bén gồm số liệu & tác động VN","source":"Nguồn chính"}],"bullishStocks":[{"symbol":"MÃ","sector":"SECTOR","thesis":"Luận điểm gắn tin tức + dòng tiền/kỹ thuật <=130 ký tự","actionHint":"Cách hành động cụ thể <=100 ký tự","sellTheNewsWarning":false}],"bearishStocks":[{"symbol":"MÃ","sector":"SECTOR","thesis":"Áp lực từ tin tức <=130 ký tự","riskHint":"Cảnh báo phòng thủ <=100 ký tự"}],"actionPlan":["3 gạch đầu dòng hành động thực chiến"],"aiSelfNote":"1 câu tự điều chỉnh dựa trên kết quả Backtest"}`,
    ``,
    `=== KẾT QUẢ BACKTEST TỰ HỌC ===`,
    backtestContext,
    ``,
    `=== KHO NOTE TIN TỨC 24H (QUỐC TẾ & VN) ===`,
    notesText,
    ``,
    `=== DỮ LIỆU KỸ THUẬT & KHỐI NGOẠI CỔ PHIẾU LIÊN QUAN ===`,
    stocksText || '(Chưa có mã liên quan cụ thể — chỉ tập trung nhận định Vĩ mô & VN-Index)',
  ].join('\n');

  let rawText = null;
  let usedEngine = 'DETERMINISTIC_FALLBACK';
  const keys = getAvailableGeminiKeys();
  const models = [
    process.env.GEMINI_NEWS_DIGEST_MODEL || 'gemini-2.5-flash',
    'gemini-2.5-pro',
    'gemini-flash-latest',
  ];

  for (let i = 0; i < Math.min(keys.length, 3) && !rawText; i++) {
    const apiKey = keys[i];
    const model = models[i % models.length];
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      const res = await axios.post(url, {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.2, responseMimeType: 'application/json' },
      }, { timeout: 18000 });
      rawText = res.data?.candidates?.[0]?.content?.parts?.[0]?.text || null;
      if (rawText) usedEngine = `GEMINI:${model}`;
    } catch (e) { /* try next key/model */ }
  }

  if (!rawText && config.openRouter?.apiKey) {
    try {
      const res = await axios.post(
        `${config.openRouter.baseURL}/chat/completions`,
        {
          model: config.openRouter.modelAI3 || 'meta-llama/llama-3.3-70b-instruct:free',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.2,
        },
        {
          headers: { Authorization: `Bearer ${config.openRouter.apiKey}`, 'Content-Type': 'application/json' },
          timeout: 18000,
        }
      );
      rawText = res.data?.choices?.[0]?.message?.content || null;
      if (rawText) usedEngine = 'OPENROUTER';
    } catch (e) { /* fallback */ }
  }

  if (rawText) {
    try {
      const cleaned = rawText.replace(/```json|```/gi, '').trim();
      const objMatch = cleaned.match(/\{[\s\S]*\}/);
      const parsed = JSON.parse(objMatch ? objMatch[0] : cleaned);
      if (parsed && typeof parsed.executiveSummary === 'string') {
        const validSyms = new Set(snapshots.map(s => s.symbol));
        const filterStocks = (arr) => (Array.isArray(arr) ? arr : [])
          .filter(x => x && x.symbol && (validSyms.size === 0 ? SEED_MAP.has(String(x.symbol).toUpperCase()) : validSyms.has(String(x.symbol).toUpperCase())))
          .map(x => ({
            ...x,
            symbol: String(x.symbol).toUpperCase(),
          }));

        return {
          engine: usedEngine,
          marketBias: ['RISK_ON', 'RISK_OFF', 'DIVERGENT'].includes(parsed.marketBias) ? parsed.marketBias : fallback.marketBias,
          executiveSummary: parsed.executiveSummary.trim(),
          themeNotes: Array.isArray(parsed.themeNotes) && parsed.themeNotes.length > 0 ? parsed.themeNotes.slice(0, 5) : fallback.themeNotes,
          bullishStocks: filterStocks(parsed.bullishStocks).slice(0, 5),
          bearishStocks: filterStocks(parsed.bearishStocks).slice(0, 4),
          actionPlan: Array.isArray(parsed.actionPlan) && parsed.actionPlan.length > 0 ? parsed.actionPlan.slice(0, 4) : fallback.actionPlan,
          aiSelfNote: String(parsed.aiSelfNote || fallback.aiSelfNote || '').trim(),
        };
      }
    } catch (e) { /* fallback */ }
  }

  return fallback;
}

/**
 * Format báo cáo Tổng hợp Tin Tức + CP Liên Quan + Backtest Hằng Ngày cho Telegram HTML (Group Cơ Sở)
 */
function formatNewsDigestTelegramMessage({
  slotType = 'MORNING',
  asOf = new Date(),
  notesCount = 0,
  globalNotesCount = 0,
  vnNotesCount = 0,
  synthesis,
  snapshotsBySymbol = new Map(),
  scorecard,
  cleanupStats = null,
}) {
  const vn = toVnComponents(asOf);
  const isMorning = slotType === 'MORNING';
  const headerIcon = isMorning ? '🌅' : '🌙';
  const headerTitle = isMorning
    ? 'TỔNG HỢP TIN TỨC SÁNG &amp; AI AGENT (07:55)'
    : 'TỔNG HỢP TIN TỨC TỐI &amp; AI AGENT (20:00)';
  const biasBadge = synthesis.marketBias === 'RISK_ON'
    ? '🟢 RISK-ON (Tích cực)'
    : synthesis.marketBias === 'RISK_OFF'
      ? '🔴 RISK-OFF (Phòng thủ)'
      : '🟡 PHÂN HÓA';

  const lines = [
    `${headerIcon} <b>[${vn.dateStr} ${vn.timeLabel} | ${headerTitle}]</b>`,
    `• Chế độ tin tức: <b>${biasBadge}</b> | Kho Note 24h: <b>${notesCount}</b> tin (🌍 ${globalNotesCount} Quốc tế | 🇻🇳 ${vnNotesCount} VN)`,
    `• AI Engine: <code>${escHtml(synthesis.engine || 'AI')}</code>`,
    '',
    `🧭 <b>BỨC TRANH TỔNG THỂ:</b>`,
    escHtml(synthesis.executiveSummary || ''),
  ];

  if (Array.isArray(synthesis.themeNotes) && synthesis.themeNotes.length > 0) {
    lines.push('');
    lines.push(`🗂️ <b>NOTE TIN TỨC CỐT LÕI THEO CHỦ ĐỀ:</b>`);
    for (const tn of synthesis.themeNotes.slice(0, 5)) {
      const sIcon = tn.sentiment === 'BULLISH' ? '🟢' : tn.sentiment === 'BEARISH' ? '🔴' : '🟡';
      lines.push(
        `${sIcon} <b>${escHtml(tn.theme || 'Tin nổi bật')}</b>: ${escHtml(tn.summary || '')}` +
        (tn.source ? ` <i>(${escHtml(tn.source)})</i>` : '')
      );
    }
  }

  lines.push('');
  if (Array.isArray(synthesis.bullishStocks) && synthesis.bullishStocks.length > 0) {
    lines.push(`🟢 <b>CỔ PHIẾU LIÊN QUAN HƯỞNG LỢI / ĐÁNG THEO DÕI:</b>`);
    for (const st of synthesis.bullishStocks.slice(0, 5)) {
      const snap = snapshotsBySymbol.get(st.symbol);
      const metrics = snap && snap.priceVnd
        ? ` | Giá <b>${fmtK(snap.priceVnd)}</b> (${fmtSignedPct(snap.change1dPct)})${snap.aboveMa20 === true ? ' >MA20' : snap.aboveMa20 === false ? ' &lt;MA20' : ''}${snap.foreignNet5dBil !== null ? ` | NN 5p: ${snap.foreignNet5dBil >= 0 ? '+' : ''}${snap.foreignNet5dBil} tỷ` : ''}`
        : '';
      const warn = st.sellTheNewsWarning ? ' ⚠️<i>Cẩn trọng Sell-the-news</i>' : '';
      lines.push(
        `• <b>${escHtml(st.symbol)}</b> (${escHtml(st.sector || snap?.sector || '')})${metrics}${warn}\n` +
        `  ↳ ${escHtml(st.thesis || '')}${st.actionHint ? ` → <i>${escHtml(st.actionHint)}</i>` : ''}`
      );
    }
  } else {
    lines.push(`⚪ <b>NHÓM HƯỞNG LỢI:</b> Chưa có mã nổi trội đủ độ tin cậy từ tin tức 24h qua.`);
  }

  if (Array.isArray(synthesis.bearishStocks) && synthesis.bearishStocks.length > 0) {
    lines.push('');
    lines.push(`🔴 <b>CỔ PHIẾU CHỊU ÁP LỰC / CẦN PHÒNG THỦ:</b>`);
    for (const st of synthesis.bearishStocks.slice(0, 4)) {
      const snap = snapshotsBySymbol.get(st.symbol);
      const metrics = snap && snap.priceVnd ? ` | Giá <b>${fmtK(snap.priceVnd)}</b> (${fmtSignedPct(snap.change1dPct)})` : '';
      lines.push(
        `• <b>${escHtml(st.symbol)}</b> (${escHtml(st.sector || snap?.sector || '')})${metrics}\n` +
        `  ↳ ${escHtml(st.thesis || '')}${st.riskHint ? ` → <i>${escHtml(st.riskHint)}</i>` : ''}`
      );
    }
  }

  if (Array.isArray(synthesis.actionPlan) && synthesis.actionPlan.length > 0) {
    lines.push('');
    lines.push(`🎯 <b>CHIẾN LƯỢC HÀNH ĐỘNG:</b>`);
    for (const step of synthesis.actionPlan.slice(0, 3)) {
      lines.push(`• ${escHtml(step)}`);
    }
  }

  // ── PHẦN BACKTEST AI AGENT HẰNG NGÀY ──
  lines.push('');
  lines.push(`📈 <b>BACKTEST AI AGENT HẰNG NGÀY (TỰ CHẤM ĐIỂM THỰC TẾ):</b>`);
  if (scorecard && scorecard.totalEvaluated14d > 0) {
    const wrStr = scorecard.winRate14dPct !== null ? `<b>${scorecard.winRate14dPct}%</b>` : 'N/A';
    lines.push(
      `• Rolling 14 ngày: WinRate ${wrStr} (<b>${scorecard.hits14d} Đúng</b> / <b>${scorecard.misses14d} Sai</b> / ${scorecard.flats14d} Hòa)` +
      `${scorecard.bullAvgRetPct !== null ? ` | TB Bull: ${fmtSignedPct(scorecard.bullAvgRetPct)}` : ''}` +
      `${scorecard.bearAvgRetPct !== null ? ` | TB Bear: ${fmtSignedPct(scorecard.bearAvgRetPct)}` : ''}`
    );
    const latest = scorecard.latestEvaluatedRecord;
    if (latest && (latest.evaluatedPredictions || []).length > 0) {
      const tagList = latest.evaluatedPredictions.slice(0, 5).map(p => {
        const ic = p.outcome === 'HIT' ? '✅' : p.outcome === 'MISS' ? '❌' : '➖';
        return `${ic}${p.symbol}(${p.bias === 'BULLISH' ? '↑' : '↓'} ${fmtSignedPct(p.returnPct)})`;
      }).join(' | ');
      lines.push(`• Phiên chấm gần nhất (<code>${escHtml(latest.targetSessionDate)}</code>): ${tagList}`);
    }
    if (synthesis.aiSelfNote) {
      lines.push(`• 🧠 <i>Tự rút kinh nghiệm: ${escHtml(synthesis.aiSelfNote)}</i>`);
    }
  } else {
    lines.push(`• <i>Đang tích lũy dữ liệu phiên đầu (hiện có ${scorecard?.pendingCount || 0} dự báo đang chờ đóng cửa để chấm điểm tự động).</i>`);
  }

  if (cleanupStats) {
    lines.push('');
    lines.push(
      `🧹 <i>Tự động làm sạch hệ thống (&gt;24h): đã xóa ${cleanupStats.removedNotes} note &amp; ${cleanupStats.removedCatalysts} cache cũ (đang giữ ${cleanupStats.remainingNotes} note trong 24h).</i>`
    );
  }

  return lines.join('\n').trim();
}

/**
 * Chạy trọn gói quy trình Tổng Hợp Tin Tức 2 lần/ngày (07:55 Sáng & 20:00 Tối):
 * 1. Quét nhanh 1 vòng cuối để không lọt tin sát giờ
 * 2. Chấm Backtest thực tế cho các dự báo phiên trước
 * 3. Tổng hợp kho Note 24h + Làm giàu dữ liệu kỹ thuật & Smart Money 131 mã
 * 4. Gọi AI Agent phân tích tổng hợp -> Bắn Telegram 1 bản tin duy nhất sang Group Cơ Sở
 * 5. Lưu dự báo mới vào Backtest Ledger -> Dọn sạch cache & data tin tức lưu ngầm quá 24h!
 */
async function runScheduledNewsDigest({
  slotType = 'MORNING',
  sendTelegram = true,
  useAI = true,
  skipLivePoll = false,
  asOf = new Date(),
} = {}) {
  const normalizedSlot = String(slotType || 'MORNING').toUpperCase() === 'EVENING' ? 'EVENING' : 'MORNING';
  const vn = toVnComponents(asOf);
  const slotKey = `${vn.dateStr}_${normalizedSlot}`;
  const nowMs = asOf.getTime();

  // 1. Quét nhanh 1 lượt cuối để chắc chắn bắt mọi tin sát 07:55 hoặc 20:00 (lưu ngầm vào notes)
  if (!skipLivePoll) {
    await pollVietnamNewsCatalysts({ useAI, nowMs }).catch((err) => {
      console.warn(`⚠️ [NewsDigest ${normalizedSlot}] Lỗi quét tin sát giờ:`, err.message);
    });
  }

  // 2. Lấy toàn bộ Note tin tức 24h gần nhất từ hệ thống lưu ngầm
  const notes = getPendingNewsNotes({ slotKey, maxAgeHours: 24, includeDigested: true, nowMs });
  const globalNotesCount = notes.filter(n => n.region === 'GLOBAL').length;
  const vnNotesCount = notes.filter(n => n.region !== 'GLOBAL').length;

  // 3. Nạp dữ liệu giá 1D + Smart Money + giá live cho các mã liên quan & mã đang chờ chấm backtest
  const dailyCache = loadDailyCache();
  const dailyBarsBySymbol = dailyCache?.barsBySymbol || {};
  const smCache = loadSmartMoneyCache();
  const smartMoneyBySymbol = smCache?.foreignBySymbol || {};

  const existingLedger = loadBacktestLedger();
  const pendingBacktestSyms = new Set();
  for (const r of existingLedger.records || []) {
    for (const p of r.predictions || []) {
      if (p.status === 'PENDING' && p.symbol) pendingBacktestSyms.add(p.symbol);
    }
  }

  const candidateSyms = new Set(pendingBacktestSyms);
  for (const n of notes) {
    for (const s of (n.affectedSymbols || [])) {
      if (SEED_MAP.has(s)) candidateSyms.add(s);
    }
    for (const sec of (n.affectedSectors || [])) {
      for (const s of (SECTOR_BELLWETHERS[sec] || []).slice(0, 3)) {
        if (SEED_MAP.has(s)) candidateSyms.add(s);
      }
    }
  }

  let liveQuotesMap = new Map();
  if (!skipLivePoll && candidateSyms.size > 0) {
    const symList = Array.from(candidateSyms).slice(0, 40);
    const exMap = {};
    for (const s of symList) exMap[s] = SEED_MAP.get(s)?.exchange || 'HOSE';
    liveQuotesMap = await fetchRealtimeBatch(symList, exMap).catch(() => new Map());
  }

  // 4. Chấm Backtest hằng ngày TRƯỚC khi gọi AI để nạp bài học thực tế vào prompt!
  const scorecard = evaluatePendingBacktests({ dailyBarsBySymbol, liveQuotesMap, asOf });

  // 5. Làm giàu danh sách CP liên quan từ 131 mã Seed
  const snapshots = buildRelatedStockSnapshots(notes, dailyBarsBySymbol, smartMoneyBySymbol, liveQuotesMap);
  const snapshotsBySymbol = new Map(snapshots.map(s => [s.symbol, s]));

  // 6. AI Agent phân tích tổng hợp thông minh
  const synthesis = await synthesizeDigestWithAI({
    slotType: normalizedSlot,
    notes,
    snapshots,
    scorecard,
    useAI,
  });

  // 7. Lưu dự báo mới vào Daily Backtest Ledger cho phiên mục tiêu
  const targetSessionDate = resolveTargetSessionDate(normalizedSlot, asOf);
  const vniBars = dailyBarsBySymbol['VNINDEX'] || [];
  const vnindexRefClose = vniBars.length > 0 ? vniBars[vniBars.length - 1]?.close : null;
  recordDigestPredictions({
    slotKey,
    slotType: normalizedSlot,
    targetSessionDate,
    marketBias: synthesis.marketBias,
    vnindexRefClose,
    bullishStocks: synthesis.bullishStocks,
    bearishStocks: synthesis.bearishStocks,
    snapshotsBySymbol,
    asOf,
  });

  // 8. Đánh dấu đã tổng hợp & Dọn sạch toàn bộ cache + data tin tức lưu ngầm quá 24h!
  markNotesDigested(notes.map(n => n.newsId), slotKey, nowMs);
  const ttlHours = STOCK_HUNTER_CONFIG.notifications.newsCacheTtlHours || 24;
  const cleanupStats = cleanupExpiredNewsData({ maxAgeHours: ttlHours, nowMs, clearHttpCache: true });

  // 9. Format & gửi Telegram 1 báo cáo tổng hợp duy nhất sang Group Cơ Sở
  const message = formatNewsDigestTelegramMessage({
    slotType: normalizedSlot,
    asOf,
    notesCount: notes.length,
    globalNotesCount,
    vnNotesCount,
    synthesis,
    snapshotsBySymbol,
    scorecard,
    cleanupStats,
  });

  if (sendTelegram) {
    await sendTelegramMessage(message);
    console.log(`📰 [NewsDigest ${normalizedSlot}] Đã gửi báo cáo tổng hợp (${notes.length} note, ${synthesis.bullishStocks.length} Bull / ${synthesis.bearishStocks.length} Bear, dọn ${cleanupStats.removedNotes} note >24h).`);
  }

  return {
    slotKey,
    slotType: normalizedSlot,
    targetSessionDate,
    notesCount: notes.length,
    synthesis,
    scorecard,
    cleanupStats,
    message,
  };
}

function formatBacktestSummaryMessage(scorecard) {
  const lines = [
    `📈 <b>BẢNG CHẤM ĐIỂM BACKTEST AI TIN TỨC HẰNG NGÀY (14 NGÀY)</b>`,
    '',
  ];
  if (!scorecard || scorecard.totalEvaluated14d === 0) {
    lines.push(`⚪ <i>Chưa có phiên nào đáo hạn để chấm điểm (đang chờ: ${scorecard?.pendingCount || 0} dự báo).</i>`);
    return lines.join('\n');
  }
  lines.push(`• Tổng số dự báo đã chấm: <b>${scorecard.totalEvaluated14d}</b> | Đang chờ phiên mới: <b>${scorecard.pendingCount}</b>`);
  lines.push(`• Win Rate thực tế: <b>${scorecard.winRate14dPct ?? 'N/A'}%</b> (✅ ${scorecard.hits14d} Đúng | ❌ ${scorecard.misses14d} Sai | ➖ ${scorecard.flats14d} Hòa)`);
  lines.push(`• Hiệu suất TB nhóm Hưởng lợi (Bull): <b>${fmtSignedPct(scorecard.bullAvgRetPct)}</b> | Nhóm Áp lực (Bear): <b>${fmtSignedPct(scorecard.bearAvgRetPct)}</b>`);
  if (scorecard.bestCall) {
    lines.push(`• 🏆 Call tốt nhất: <b>${scorecard.bestCall.symbol}</b> (${scorecard.bestCall.bias}) → <b>${fmtSignedPct(scorecard.bestCall.returnPct)}</b> (${scorecard.bestCall.targetSessionDate})`);
  }
  if (scorecard.worstCall && scorecard.worstCall.outcome === 'MISS') {
    lines.push(`• ⚠️ Call sai lớn nhất: <b>${scorecard.worstCall.symbol}</b> (${scorecard.worstCall.bias}) → <b>${fmtSignedPct(scorecard.worstCall.returnPct)}</b> (${scorecard.worstCall.targetSessionDate})`);
  }
  if (scorecard.latestEvaluatedRecord) {
    lines.push('');
    lines.push(`📋 <b>Chi tiết phiên gần nhất (${escHtml(scorecard.latestEvaluatedRecord.targetSessionDate)}):</b>`);
    for (const p of scorecard.latestEvaluatedRecord.evaluatedPredictions || []) {
      const ic = p.outcome === 'HIT' ? '✅' : p.outcome === 'MISS' ? '❌' : '➖';
      lines.push(`• ${ic} <b>${escHtml(p.symbol)}</b> [${p.bias}]: ${fmtK(p.refPriceVnd)} → <b>${fmtK(p.evalPriceVnd)}</b> (<b>${fmtSignedPct(p.returnPct)}</b>${p.alphaPct !== null ? ` | Alpha ${fmtSignedPct(p.alphaPct)}` : ''})`);
    }
  }
  lines.push('');
  lines.push(`🧠 <i>Bài học tự động nạp cho AI phiên kế tiếp: ${escHtml(scorecard.selfLearningLesson)}</i>`);
  return lines.join('\n');
}

module.exports = {
  loadBacktestLedger,
  saveBacktestLedger,
  resolveTargetSessionDate,
  classifyNoteTheme,
  buildRelatedStockSnapshots,
  evaluatePendingBacktests,
  buildBacktestScorecard,
  recordDigestPredictions,
  buildFallbackSynthesis,
  synthesizeDigestWithAI,
  formatNewsDigestTelegramMessage,
  formatBacktestSummaryMessage,
  runScheduledNewsDigest,
};
