/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🌅 VN30F MORNING ANALYST V2.0 — FULL INTRADAY STRATEGY SERVICE     ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Schedule: 08:05 AM Mon-Fri (Asia/Ho_Chi_Minh) + /morningplan CLI  ║
 * ║  • AI Engine: Latest Gemini (gemini-2.5-pro -> gemini-2.5-flash ->   ║
 * ║               gemini-flash-latest) with Google Search Grounding      ║
 * ║  • Data Fusion: VN30F1M D/60m/15m/5m, VN30, VNINDEX, OI, NN/TD,      ║
 * ║                 7 Pillars, Real ATO/ATC Gap Stats, Global Markets,   ║
 * ║                 US Big Tech, DXY/Gold/Oil/VIX, Global & VN News RSS  ║
 * ║  • Transport: Safe Telegram HTML chunking for 2,500-3,500-word plans ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { config } = require('../config');
const dataFetcher = require('./dataFetcher');
const pillarMonitor = require('./pillarMonitor');
const { resolveActiveContracts } = require('./data/contractResolver');
const globalMarketService = require('../globalMarketService');
const { computeRsiSeries, computeMacdSeries } = require('./v14/supplyDemandMomentumEngine');
const { loadMorningAnalystMasterPrompt } = require('./prompts/loadMorningAnalystPrompt');
const { sendTelegramMessage, sendToChat, sendDerivativesMessage } = require('../telegramService');

const LAST_REPORT_PATH = path.join(__dirname, '..', '..', 'data', 'vn30f_morning_analyst_v2_last.json');

const RSS_FEEDS = [
  {
    region: 'GLOBAL_US',
    label: 'Tin tài chính Mỹ & Fed (24h)',
    url: 'https://news.google.com/rss/search?q=US+stock+market+S%26P+500+Fed+tariff+when:1d&hl=en-US&gl=US&ceid=US:en',
  },
  {
    region: 'GLOBAL_ASIA_MACRO',
    label: 'Tin Châu Á, Dầu, DXY & Địa chính trị (24h)',
    url: 'https://news.google.com/rss/search?q=Asia+stock+market+Nikkei+Hang+Seng+oil+price+dollar+when:1d&hl=en-US&gl=US&ceid=US:en',
  },
  {
    region: 'VIETNAM_MARKET',
    label: 'Tin chứng khoán & vĩ mô Việt Nam (24h)',
    url: 'https://news.google.com/rss/search?q=VN-Index+OR+VN30F1M+OR+%22ph%C3%A1i+sinh%22+OR+%22ch%E1%BB%A9ng+kho%C3%A1n+Vi%E1%BB%87t+Nam%22+when:2d&hl=vi&gl=VN&ceid=VN:vi',
  },
];

function round1(n) {
  return Number.isFinite(n) ? Number(Number(n).toFixed(1)) : null;
}

function round2(n) {
  return Number.isFinite(n) ? Number(Number(n).toFixed(2)) : null;
}

function getVnDateStrings(now = new Date()) {
  const tz = config.timezone || 'Asia/Ho_Chi_Minh';
  const dateStr = now.toLocaleDateString('vi-VN', { timeZone: tz });
  const timeStr = now.toLocaleTimeString('vi-VN', { timeZone: tz, hour12: false });
  const weekday = now.toLocaleDateString('vi-VN', { timeZone: tz, weekday: 'long' });
  return { dateStr, timeStr, weekday, full: `${timeStr} ${weekday}, ${dateStr} (Asia/Ho_Chi_Minh)` };
}

/**
 * Converts DNSE/Entrade raw OHLCV `{ t, o, h, l, c, v }` into structured candle objects.
 */
function normalizeRawOhlcv(raw) {
  if (!raw || !Array.isArray(raw.t) || raw.t.length === 0) return [];
  const out = [];
  for (let i = 0; i < raw.t.length; i++) {
    const close = Number(raw.c?.[i]);
    if (!Number.isFinite(close) || close <= 0) continue;
    const open = Number.isFinite(Number(raw.o?.[i])) ? Number(raw.o[i]) : close;
    const high = Math.max(Number(raw.h?.[i] ?? close), open, close);
    const low = Math.min(Number(raw.l?.[i] ?? close), open, close);
    const volume = Math.max(0, Number(raw.v?.[i] || 0));
    const tsSec = Number(raw.t[i]);
    const vnDate = new Date(tsSec * 1000 + 7 * 3600 * 1000);
    const dateKey = vnDate.toISOString().slice(0, 10);
    const hhmm = vnDate.toISOString().slice(11, 16);
    out.push({ tsSec, dateKey, hhmm, open, high, low, close, volume });
  }
  return out;
}

function computeSma(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;
  const slice = values.slice(-period);
  return round2(slice.reduce((s, v) => s + v, 0) / period);
}

function computeEmaLast(values, period) {
  if (!Array.isArray(values) || values.length < 2) return null;
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return round2(ema);
}

function computeAtr(bars, period = 14) {
  if (!Array.isArray(bars) || bars.length < 2) return null;
  const slice = bars.slice(-(period + 1));
  let sum = 0;
  let cnt = 0;
  for (let i = 1; i < slice.length; i++) {
    const cur = slice[i];
    const prevC = slice[i - 1].close;
    const tr = Math.max(cur.high - cur.low, Math.abs(cur.high - prevC), Math.abs(cur.low - prevC));
    if (Number.isFinite(tr)) {
      sum += tr;
      cnt += 1;
    }
  }
  return cnt > 0 ? round2(sum / cnt) : null;
}

/**
 * Computes exact technical indicators on real closed candles so Gemini NEVER fabricates values.
 */
function computeTimeframeIndicators(bars, tfLabel) {
  if (!Array.isArray(bars) || bars.length < 5) {
    return { tf: tfLabel, barsCount: bars?.length || 0, available: false };
  }
  const closes = bars.map(b => b.close);
  const vols = bars.map(b => b.volume);
  const last = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const rsiArr = computeRsiSeries(closes, 14);
  const macd = computeMacdSeries(closes, 12, 26, 9);
  const avgVol5 = computeSma(vols, Math.min(5, vols.length));
  const avgVol20 = computeSma(vols, Math.min(20, vols.length));

  return {
    tf: tfLabel,
    available: true,
    barsCount: bars.length,
    lastClose: round1(last.close),
    lastChangePts: round1(last.close - prev.close),
    lastRangePts: round1(last.high - last.low),
    ma20: computeSma(closes, 20),
    ma50: computeSma(closes, 50),
    ema20: computeEmaLast(closes, 20),
    rsi14: rsiArr[rsiArr.length - 1],
    macd: {
      macd: macd.macd,
      signal: macd.signal,
      histogram: macd.histogram,
      histSlope: macd.histSlope,
      cross: macd.cross,
    },
    atr14: computeAtr(bars, 14),
    lastVol: last.volume,
    avgVol5: avgVol5 ? Math.round(avgVol5) : null,
    avgVol20: avgVol20 ? Math.round(avgVol20) : null,
    volVsMa20: avgVol20 > 0 ? round2(last.volume / avgVol20) : null,
  };
}

/**
 * Computes Pivot (P, R1, R2, S1, S2) and short-term Fibonacci retracements from real daily bars.
 */
function computePivotAndFibo(dailyBars) {
  if (!Array.isArray(dailyBars) || dailyBars.length < 2) return null;
  const last = dailyBars[dailyBars.length - 1];
  const P = (last.high + last.low + last.close) / 3;
  const pivot = {
    P: round1(P),
    R1: round1(2 * P - last.low),
    S1: round1(2 * P - last.high),
    R2: round1(P + (last.high - last.low)),
    S2: round1(P - (last.high - last.low)),
    sourceDate: last.dateKey,
    H: round1(last.high),
    L: round1(last.low),
    C: round1(last.close),
  };

  const swingWin = dailyBars.slice(-10);
  let hi = -Infinity;
  let lo = Infinity;
  let hiDate = null;
  let loDate = null;
  for (const b of swingWin) {
    if (b.high > hi) { hi = b.high; hiDate = b.dateKey; }
    if (b.low < lo) { lo = b.low; loDate = b.dateKey; }
  }
  const diff = Math.max(0.1, hi - lo);
  const fibo = {
    swingHigh: round1(hi),
    swingHighDate: hiDate,
    swingLow: round1(lo),
    swingLowDate: loDate,
    spanPts: round1(diff),
    f236_fromHigh: round1(hi - diff * 0.236),
    f382_fromHigh: round1(hi - diff * 0.382),
    f500: round1(hi - diff * 0.5),
    f618_fromHigh: round1(hi - diff * 0.618),
    f786_fromHigh: round1(hi - diff * 0.786),
  };

  return { pivot, fibo };
}

/**
 * Computes empirical VN30F1M ATO Gap & ATC Jump statistics over the last 20-30 real trading sessions.
 */
function computeAtoAtcGapStatistics(dailyBars = [], bars5m = []) {
  const gaps = [];
  for (let i = 1; i < dailyBars.length; i++) {
    const prev = dailyBars[i - 1];
    const cur = dailyBars[i];
    const gapPts = round1(cur.open - prev.close);
    const absGap = Math.abs(gapPts);
    const filledIntraday = gapPts > 0
      ? (cur.low <= prev.close + 0.3)
      : (gapPts < 0 ? cur.high >= prev.close - 0.3 : true);
    gaps.push({
      date: cur.dateKey,
      prevClose: round1(prev.close),
      open: round1(cur.open),
      close: round1(cur.close),
      gapPts,
      absGap: round1(absGap),
      filledIntraday,
    });
  }

  const recent20 = gaps.slice(-20);
  const gapGe3 = recent20.filter(g => g.absGap >= 3.0);
  const gapGe5 = recent20.filter(g => g.absGap >= 5.0);
  const gapGe8 = recent20.filter(g => g.absGap >= 8.0);
  const filledCountGe3 = gapGe3.filter(g => g.filledIntraday).length;
  const maxAbsGap = recent20.length ? Math.max(...recent20.map(g => g.absGap)) : 0;
  const avgAbsGap = recent20.length
    ? round2(recent20.reduce((s, g) => s + g.absGap, 0) / recent20.length)
    : 0;

  // Estimate latest session ATC jump (14:25-14:29 bar vs final daily close) if 5m bars exist
  let lastSessionAtcJump = null;
  if (dailyBars.length > 0 && Array.isArray(bars5m) && bars5m.length > 0) {
    const lastDay = dailyBars[dailyBars.length - 1];
    const sameDay5m = bars5m.filter(b => b.dateKey === lastDay.dateKey);
    const preAtcBar = sameDay5m.filter(b => b.hhmm <= '14:25').pop();
    if (preAtcBar) {
      lastSessionAtcJump = {
        date: lastDay.dateKey,
        preAtcPrice: round1(preAtcBar.close),
        atcClosePrice: round1(lastDay.close),
        atcDeltaPts: round1(lastDay.close - preAtcBar.close),
        isAbnormalAtc: Math.abs(lastDay.close - preAtcBar.close) >= 2.5,
      };
    }
  }

  return {
    sessionsAnalyzed: recent20.length,
    avgAbsGapPts: avgAbsGap,
    maxAbsGapPts: round1(maxAbsGap),
    countGapGe3: gapGe3.length,
    countGapGe5: gapGe5.length,
    countGapGe8: gapGe8.length,
    gapFillRateGe3Pct: gapGe3.length > 0 ? round1((filledCountGe3 / gapGe3.length) * 100) : null,
    recent5Gaps: recent20.slice(-5),
    lastSessionAtcJump,
  };
}

/**
 * Fetches latest global & Vietnam financial news headlines via Google News RSS (zero API key required).
 */
async function fetchLatestFinancialNewsRss(maxPerFeed = 6) {
  const results = [];
  await Promise.all(RSS_FEEDS.map(async (feed) => {
    try {
      const res = await axios.get(feed.url, {
        timeout: 6500,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          Accept: 'application/rss+xml, application/xml, text/xml',
        },
      });
      const xml = String(res.data || '');
      const items = [];
      const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
      let match;
      while ((match = itemRegex.exec(xml)) !== null && items.length < maxPerFeed) {
        const block = match[1];
        const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
        const pubMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
        const srcMatch = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i);
        const title = titleMatch
          ? titleMatch[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/<[^>]+>/g, '').trim()
          : '';
        if (title) {
          items.push({
            title,
            source: srcMatch ? srcMatch[1].trim() : 'News',
            pubDate: pubMatch ? pubMatch[1].trim() : '',
          });
        }
      }
      results.push({ region: feed.region, label: feed.label, count: items.length, items });
    } catch (err) {
      results.push({ region: feed.region, label: feed.label, count: 0, items: [], error: err.message });
    }
  }));
  return results;
}

function loadPreviousMorningReport() {
  try {
    if (fs.existsSync(LAST_REPORT_PATH)) {
      return JSON.parse(fs.readFileSync(LAST_REPORT_PATH, 'utf8'));
    }
  } catch (_) {
    // ignore corrupted cache
  }
  return null;
}

function saveMorningReportSnapshot(snapshot) {
  try {
    fs.mkdirSync(path.dirname(LAST_REPORT_PATH), { recursive: true });
    fs.writeFileSync(LAST_REPORT_PATH, JSON.stringify(snapshot, null, 2), 'utf8');
  } catch (err) {
    console.warn('   ⚠️ [MorningAnalystV2] Không lưu được snapshot:', err.message);
  }
}

/**
 * Collects a rich, verified market data bundle for Gemini V2.0 (VN30F + VN30 + VNINDEX + OI + 7 Pillars + Global Markets + News).
 */
async function collectMorningResearchBundle() {
  const vnNow = getVnDateStrings();
  const [
    contracts,
    rawF1Daily,
    rawF160m,
    rawF115m,
    rawF15m,
    rawVn30Daily,
    rawVnIndexDaily,
    oiData,
    pillars,
    globalData,
    usBigTech,
    goldData,
    newsRss,
  ] = await Promise.all([
    resolveActiveContracts().catch(() => ({ resolved: false })),
    dataFetcher.fetchOHLCV('VN30F1M', 'D', 60).catch(() => null),
    dataFetcher.fetchOHLCV('VN30F1M', '60', 10).catch(() => null),
    dataFetcher.fetchOHLCV('VN30F1M', '15', 5).catch(() => null),
    dataFetcher.fetchOHLCV('VN30F1M', '5', 3).catch(() => null),
    dataFetcher.fetchOHLCV('VN30', 'D', 30).catch(() => null),
    dataFetcher.fetchOHLCV('VNINDEX', 'D', 30).catch(() => null),
    dataFetcher.fetchDerivativesOIData().catch(() => null),
    pillarMonitor.analyzePillars().catch(() => null),
    globalMarketService.fetchAllGlobalData().catch(() => null),
    globalMarketService.fetchUsBigTechStocks().catch(() => null),
    globalMarketService.fetchGoldPrices().catch(() => null),
    fetchLatestFinancialNewsRss(6).catch(() => []),
  ]);

  const f1Daily = normalizeRawOhlcv(rawF1Daily);
  const f160m = normalizeRawOhlcv(rawF160m);
  const f115m = normalizeRawOhlcv(rawF115m);
  const f15m = normalizeRawOhlcv(rawF15m);
  const vn30Daily = normalizeRawOhlcv(rawVn30Daily);
  const vnIndexDaily = normalizeRawOhlcv(rawVnIndexDaily);

  const lastF1 = f1Daily.length ? f1Daily[f1Daily.length - 1] : null;
  const prevF1 = f1Daily.length >= 2 ? f1Daily[f1Daily.length - 2] : null;
  const lastVn30 = vn30Daily.length ? vn30Daily[vn30Daily.length - 1] : null;
  const lastVnIndex = vnIndexDaily.length ? vnIndexDaily[vnIndexDaily.length - 1] : null;
  const basis = (lastF1 && lastVn30) ? round2(lastF1.close - lastVn30.close) : null;

  const indicators = {
    daily: computeTimeframeIndicators(f1Daily, 'D'),
    h1: computeTimeframeIndicators(f160m, '60m'),
    m15: computeTimeframeIndicators(f115m, '15m'),
    m5: computeTimeframeIndicators(f15m, '5m'),
  };
  const levels = computePivotAndFibo(f1Daily);
  const gapStats = computeAtoAtcGapStatistics(f1Daily, f15m);
  const prevReport = loadPreviousMorningReport();

  return {
    generatedAt: vnNow,
    contract: {
      f1mSymbol: contracts?.f1m?.symbol || 'CHƯA_XÁC_MINH_TỪ_VPS',
      f1mMatureDate: contracts?.f1m?.matureDate || null,
      f2mSymbol: contracts?.f2m?.symbol || null,
      f2mMatureDate: contracts?.f2m?.matureDate || null,
    },
    vn30f1m: {
      latestBar: lastF1,
      prevBar: prevF1,
      recent10Days: f1Daily.slice(-10),
      recent20Closes: f1Daily.slice(-20).map(b => ({ d: b.dateKey, o: round1(b.open), h: round1(b.high), l: round1(b.low), c: round1(b.close), v: b.volume })),
      recent12Bars15m: f115m.slice(-12).map(b => ({ t: `${b.dateKey} ${b.hhmm}`, o: round1(b.open), h: round1(b.high), l: round1(b.low), c: round1(b.close), v: b.volume })),
    },
    indices: {
      vn30: lastVn30,
      vn30Prev: vn30Daily.length >= 2 ? vn30Daily[vn30Daily.length - 2] : null,
      vnindex: lastVnIndex,
      vnindexPrev: vnIndexDaily.length >= 2 ? vnIndexDaily[vnIndexDaily.length - 2] : null,
      basis,
    },
    oiAndFlows: oiData || null,
    pillars: pillars ? {
      bias: pillars.bias,
      consensus: pillars.consensus,
      bullishCount: pillars.bullishCount,
      bearishCount: pillars.bearishCount,
      score: pillars.score ?? pillars.netScore ?? null,
      details: Array.isArray(pillars.pillars) ? pillars.pillars.slice(0, 7) : null,
    } : null,
    indicators,
    levels,
    gapStats,
    globalMarkets: {
      indices: globalData?.indices || [],
      sectorETFs: globalData?.etfs || [],
      currenciesCommodities: globalData?.currencies || [],
      usBigTech: usBigTech || [],
      gold: goldData || null,
    },
    newsRss,
    previousReportSummary: prevReport ? {
      date: prevReport.dateStr,
      modelUsed: prevReport.modelUsed,
      excerpt: String(prevReport.rawMarkdown || '').slice(0, 1200),
    } : null,
  };
}

/**
 * Builds the combined system+data prompt feeding the Master Prompt V2.0 agent with live verified data.
 */
function buildMorningAnalystPrompt(bundle, masterPrompt = null) {
  const agentSpec = masterPrompt || loadMorningAnalystMasterPrompt();
  const compactJson = JSON.stringify(bundle, null, 2);
  return `${agentSpec}

═══════════════════════════════════════════════════════════════════════
DỮ LIỆU THỰC TẾ HỆ THỐNG ĐÃ THU THẬP LÚC ${bundle.generatedAt.full}
(BẮT BUỘC dùng làm số liệu gốc, kết hợp đối chiếu thêm bằng Google Search cho tin tức tài chính Mỹ/Thế giới/Việt Nam sáng nay; TUYỆT ĐỐI KHÔNG BỊA SỐ LIỆU!)
═══════════════════════════════════════════════════════════════════════

\`\`\`json
${compactJson}
\`\`\`

HƯỚNG DẪN XUẤT BÁO CÁO CHO TELEGRAM:
- Viết trọn vẹn ĐỦ 15 PHẦN (PHẦN 01 → PHẦN 15), hướng tới 2.500–3.500 từ tiếng Việt chuyên sâu, thực chiến.
- ĐẶC BIỆT nhấn mạnh PHẦN 03 (Tin tức tài chính Mỹ & các quốc gia mới nhất sáng nay), PHẦN 09 (Bản đồ giá ASCII), PHẦN 10 (Dự báo đường giá & Ma trận thích ứng GAP ATO/ATC), PHẦN 11 (Timeline 8 khung giờ trong phiên), PHẦN 12 (Setup Long/Short kèm Re-Anchor nếu mở GAP bất ngờ), và PHẦN 15 (Final Trading Plan + 3 mốc giá sinh tử).
- Mọi bảng biểu, bản đồ giá, biểu đồ nến/đường giá dùng khối code \`\`\`text ... \`\`\` để hiển thị thẳng cột trên Telegram.
- Không hỏi lại người dùng, xuất thẳng toàn bộ báo cáo hoàn chỉnh ngay bây giờ.`;
}

/**
 * Resolves latest Gemini candidate models in priority order.
 */
function getCandidateGeminiModels(env = process.env) {
  const custom = String(env?.GEMINI_MORNING_PLAN_MODEL || '').trim();
  const list = [
    custom || null,
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-flash-latest',
  ].filter(Boolean);
  return Array.from(new Set(list));
}

function getCandidateGeminiKeys() {
  return Array.from(new Set([
    config.geminiAI4?.apiKey,
    config.geminiAI2?.apiKey,
    config.geminiAI1?.apiKey,
    config.geminiAI3?.apiKey,
    process.env.GEMINI_API_KEY,
  ].filter(Boolean)));
}

/**
 * Calls latest Gemini model with Google Search Grounding enabled (auto-fallback if grounding or model unavailable).
 */
async function generateReportWithLatestGemini(promptText, options = {}) {
  const { GoogleGenerativeAI } = require('@google/generative-ai');
  const keys = options.apiKeys || getCandidateGeminiKeys();
  const models = options.models || getCandidateGeminiModels();
  const genAIFactory = options.genAIFactory || ((key) => new GoogleGenerativeAI(key));

  const errors = [];

  for (const apiKey of keys) {
    const genAI = genAIFactory(apiKey);
    for (const modelName of models) {
      const supportsGrounding = /^gemini-2\.5/i.test(modelName) || /^gemini-2\.0/i.test(modelName);
      const attempts = supportsGrounding
        ? [{ useSearch: true }, { useSearch: false }]
        : [{ useSearch: false }];

      for (const attempt of attempts) {
        try {
          const modelOpts = {
            model: modelName,
            generationConfig: {
              temperature: 0.35,
              maxOutputTokens: 8192,
            },
            ...(attempt.useSearch ? { tools: [{ googleSearch: {} }] } : {}),
          };
          const model = genAI.getGenerativeModel(modelOpts);
          const result = await model.generateContent(promptText);
          const text = result?.response?.text?.() || '';
          if (text.trim().length >= 400) {
            return {
              success: true,
              text: text.trim(),
              modelUsed: modelName,
              groundingUsed: attempt.useSearch,
            };
          }
          errors.push(`${modelName}(search=${attempt.useSearch}): output too short (${text.trim().length} chars)`);
        } catch (err) {
          errors.push(`${modelName}(search=${attempt.useSearch}): ${err.message}`);
        }
      }
    }
  }

  return {
    success: false,
    text: null,
    modelUsed: null,
    groundingUsed: false,
    errors,
  };
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Converts Markdown report (with headings, bold, italic, and ASCII code blocks) into safe Telegram HTML.
 */
function markdownToTelegramHtml(mdText) {
  if (!mdText) return '';
  const codeBlocks = [];
  let text = String(mdText).replace(/\r\n/g, '\n');

  // Preserve fenced code blocks as <pre>...</pre>
  text = text.replace(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g, (_, inner) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre>${escapeHtml(inner.trimEnd())}</pre>`);
    return `@@CODEBLOCK_${idx}@@`;
  });

  // Escape HTML special chars outside code blocks
  text = escapeHtml(text);

  // Headings -> bold uppercase/section banner
  text = text.replace(/^#{1,3}\s+(.+)$/gm, '<b>$1</b>');
  // Bold & inline code
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');

  // Restore code blocks
  text = text.replace(/@@CODEBLOCK_(\d+)@@/g, (_, i) => codeBlocks[Number(i)] || '');
  return text.trim();
}

/**
 * Splits a long Telegram HTML report safely along section/paragraph boundaries (max 3,800 chars/chunk)
 * without breaking `<pre>` or `<b>` tags, and adds `[i/N]` pagination headers.
 */
function splitTelegramHtmlReport(htmlText, maxLen = 3800) {
  if (!htmlText) return [];
  if (htmlText.length <= maxLen) return [htmlText];

  // Split first by logical blocks (keeping <pre>...</pre> atomic whenever possible)
  const blocks = htmlText.split(/\n{2,}/);
  const rawChunks = [];
  let current = '';

  const pushCurrent = () => {
    if (current.trim()) rawChunks.push(current.trim());
    current = '';
  };

  for (const blk of blocks) {
    const candidate = current ? `${current}\n\n${blk}` : blk;
    if (candidate.length <= maxLen) {
      current = candidate;
      continue;
    }
    pushCurrent();
    if (blk.length <= maxLen) {
      current = blk;
      continue;
    }
    // Very large single block (e.g. long <pre>): split safely by lines
    const isPre = blk.startsWith('<pre>') && blk.endsWith('</pre>');
    const inner = isPre ? blk.slice(5, -6) : blk;
    const lines = inner.split('\n');
    let sub = '';
    for (const ln of lines) {
      const nextSub = sub ? `${sub}\n${ln}` : ln;
      const limit = isPre ? maxLen - 12 : maxLen;
      if (nextSub.length <= limit) {
        sub = nextSub;
      } else {
        if (sub) rawChunks.push(isPre ? `<pre>${sub}</pre>` : sub);
        sub = ln.slice(0, limit);
      }
    }
    if (sub) rawChunks.push(isPre ? `<pre>${sub}</pre>` : sub);
  }
  pushCurrent();

  const total = rawChunks.length;
  if (total <= 1) return rawChunks;
  return rawChunks.map((c, idx) => `📑 <b>[VN30F MORNING PLAN V2.0 — Trang ${idx + 1}/${total}]</b>\n\n${c}`);
}

/**
 * Deterministic structured fallback report if Gemini API is temporarily unreachable.
 */
function buildDeterministicFallbackReport(bundle, errorSummary = '') {
  const f1 = bundle.vn30f1m?.latestBar;
  const piv = bundle.levels?.pivot;
  const fib = bundle.levels?.fibo;
  const gap = bundle.gapStats;
  const usIndices = (bundle.globalMarkets?.indices || []).filter(i => /Mỹ|S&P|NASDAQ|Dow/i.test(`${i.region} ${i.name}`)).slice(0, 4);
  const asiaIndices = (bundle.globalMarkets?.indices || []).filter(i => /Nhật|Trung|Hồng|Hàn|Singapore/i.test(`${i.region} ${i.name}`)).slice(0, 4);
  const headlines = (bundle.newsRss || []).flatMap(f => (f.items || []).slice(0, 2).map(it => `• [${f.region}] ${it.title}`));

  return [
    `🌅 <b>TRADING ANALYST V2.0 (FALLBACK DỮ LIỆU THẬT) — VN30F1M</b>`,
    `📅 <b>Thời điểm:</b> ${bundle.generatedAt.full}`,
    `⚠️ <i>Lưu ý: Gemini API tạm thời không phản hồi (${escapeHtml(errorSummary.slice(0, 140))}), hệ thống xuất bản kế hoạch định lượng từ dữ liệu thật.</i>`,
    ``,
    `<b>PHẦN 01 — DASHBOARD TỔNG QUAN</b>`,
    `• Hợp đồng: <code>${bundle.contract.f1mSymbol}</code> (Đáo hạn: ${bundle.contract.f1mMatureDate || 'N/A'})`,
    `• F1M đóng cửa: <b>${f1 ? round1(f1.close) : 'N/A'}</b> | Basis: <b>${bundle.indices?.basis ?? 'N/A'}đ</b> | VN30: <b>${bundle.indices?.vn30 ? round1(bundle.indices.vn30.close) : 'N/A'}</b> | VNINDEX: <b>${bundle.indices?.vnindex ? round1(bundle.indices.vnindex.close) : 'N/A'}</b>`,
    `• Kỹ thuật (Daily): RSI14=<b>${bundle.indicators?.daily?.rsi14 ?? 'N/A'}</b> | MACD Hist=<b>${bundle.indicators?.daily?.macd?.histogram ?? 'N/A'}</b> | ATR14=<b>${bundle.indicators?.daily?.atr14 ?? 'N/A'}đ</b>`,
    ``,
    `<b>PHẦN 03 — THỊ TRƯỜNG TOÀN CẦU & TIN TỨC 24H</b>`,
    ...(usIndices.length ? usIndices.map(i => `• 🇺🇸 ${i.name}: ${i.price} (${i.changePercent || i.changePct || 'N/A'})`) : ['• Chưa lấy được chỉ số Mỹ']),
    ...(asiaIndices.length ? asiaIndices.map(i => `• 🌏 ${i.name}: ${i.price} (${i.changePercent || i.changePct || 'N/A'})`) : []),
    ...(headlines.length ? headlines.slice(0, 6) : []),
    ``,
    `<b>PHẦN 08 & 09 — PIVOT, FIBONACCI & THÍCH ỨNG GAP ATO/ATC</b>`,
    piv ? `• Pivot: P=<b>${piv.P}</b> | R1=<b>${piv.R1}</b> | R2=<b>${piv.R2}</b> | S1=<b>${piv.S1}</b> | S2=<b>${piv.S2}</b>` : '• Pivot: N/A',
    fib ? `• Fibo (${fib.swingLow}–${fib.swingHigh}): 38.2%=<b>${fib.f382_fromHigh}</b> | 50%=<b>${fib.f500}</b> | 61.8%=<b>${fib.f618_fromHigh}</b>` : '• Fibo: N/A',
    gap ? `• Thống kê GAP ATO (${gap.sessionsAnalyzed} phiên): TB <b>${gap.avgAbsGapPts}đ</b> | Max <b>${gap.maxAbsGapPts}đ</b> | ≥3đ: <b>${gap.countGapGe3}</b> phiên (tỉ lệ lấp gap: <b>${gap.gapFillRateGe3Pct ?? 'N/A'}%</b>)` : '',
    gap?.lastSessionAtcJump ? `• Giật ATC phiên trước: 14h25 <code>${gap.lastSessionAtcJump.preAtcPrice}</code> ➔ ATC <code>${gap.lastSessionAtcJump.atcClosePrice}</code> (${gap.lastSessionAtcJump.atcDeltaPts >= 0 ? '+' : ''}${gap.lastSessionAtcJump.atcDeltaPts}đ)` : '',
    ``,
    `<b>PHẦN 10 & 12 — QUY TẮC THÍCH ỨNG GAP ATO (08h45–09h15)</b>`,
    `• GAP &lt; 3đ: Giao dịch theo bản đồ Pivot/Fibo bình thường.`,
    `• GAP 3–8đ: CẤM đuổi 09h00–09h15, chờ Opening Range 15p xác nhận Gap-Fill vs Gap-Acceptance.`,
    `• GAP &gt; 8đ: Re-Anchor toàn bộ điểm vào & SL ra ngoài cực trị 15p đầu, giảm số HĐ giữ nguyên rủi ro.`,
  ].filter(Boolean).join('\n');
}

/**
 * Main entry point: runs at 08:05 AM Mon-Fri (or on-demand via /morningplan) and delivers
 * the full V2.0 strategy plan to Telegram.
 */
async function runMorningAnalystV2Job(options = {}) {
  const sendTelegram = options.sendTelegram !== false;
  const targetChatId = options.chatId || process.env.TELEGRAM_CHAT_ID_MORNING_PLAN || config.telegram.chatId;
  console.log('\n🌅 [MorningAnalystV2 08:05] Bắt đầu thu thập dữ liệu toàn cầu + VN30F1M & chạy Gemini mới nhất...');

  const bundle = options.bundle || await collectMorningResearchBundle();
  const promptText = buildMorningAnalystPrompt(bundle);

  const aiRes = await generateReportWithLatestGemini(promptText, options.geminiOptions || {});
  let htmlReport = '';
  let rawMarkdown = '';

  if (aiRes.success && aiRes.text) {
    rawMarkdown = aiRes.text;
    const footer = `\n\n━━━━━━━━━━━━━━━━━━━━━━\n<i>🤖 Trading Analyst V2.0 | Model: <code>${escapeHtml(aiRes.modelUsed)}</code>${aiRes.groundingUsed ? ' + Google Search Live' : ''} | ${escapeHtml(bundle.generatedAt.full)}</i>`;
    htmlReport = markdownToTelegramHtml(aiRes.text) + footer;
    console.log(`   ✅ [MorningAnalystV2] Gemini hoàn tất (${aiRes.modelUsed}, grounding=${aiRes.groundingUsed}, ${aiRes.text.length} ký tự)`);
  } else {
    const errSummary = (aiRes.errors || []).slice(0, 2).join('; ') || 'NO_GEMINI_KEY';
    console.warn(`   ⚠️ [MorningAnalystV2] Gemini failover thất bại (${errSummary}) -> dùng fallback dữ liệu thật`);
    htmlReport = buildDeterministicFallbackReport(bundle, errSummary);
    rawMarkdown = htmlReport.replace(/<[^>]+>/g, '');
  }

  saveMorningReportSnapshot({
    dateStr: bundle.generatedAt.dateStr,
    generatedAt: bundle.generatedAt.full,
    contract: bundle.contract.f1mSymbol,
    modelUsed: aiRes.modelUsed || 'FALLBACK_DETERMINISTIC',
    groundingUsed: Boolean(aiRes.groundingUsed),
    charLength: rawMarkdown.length,
    rawMarkdown,
  });

  const chunks = splitTelegramHtmlReport(htmlReport, 3800);
  let delivered = false;

  if (sendTelegram) {
    const sender = typeof options.sendChunkFn === 'function'
      ? options.sendChunkFn
      : async (chunk) => {
          if (targetChatId && targetChatId !== config.telegram.chatId) {
            await sendToChat(targetChatId, chunk);
            return true;
          }
          return sendTelegramMessage(chunk);
        };

    let allOk = true;
    for (let i = 0; i < chunks.length; i++) {
      const ok = await sender(chunks[i], i, chunks.length);
      if (ok === false) allOk = false;
      if (i < chunks.length - 1 && typeof options.sendChunkFn !== 'function') {
        await new Promise(r => setTimeout(r, 600));
      }
    }
    delivered = allOk;

    // Optional mirror to PS group if explicitly requested via MORNING_PLAN_SEND_TO_PS=true
    if (String(process.env.MORNING_PLAN_SEND_TO_PS || '').toLowerCase() === 'true' && !options.chatId) {
      for (const chunk of chunks) {
        await sendDerivativesMessage(chunk, { forceSendToPs: true, source: 'MORNING_ANALYST_V2' }).catch(() => {});
      }
    }
  }

  return {
    success: true,
    usedAi: Boolean(aiRes.success),
    modelUsed: aiRes.modelUsed || 'FALLBACK_DETERMINISTIC',
    groundingUsed: Boolean(aiRes.groundingUsed),
    chunksCount: chunks.length,
    charLength: htmlReport.length,
    delivered,
    bundle,
    chunks,
  };
}

module.exports = {
  runMorningAnalystV2Job,
  collectMorningResearchBundle,
  buildMorningAnalystPrompt,
  generateReportWithLatestGemini,
  computeTimeframeIndicators,
  computePivotAndFibo,
  computeAtoAtcGapStatistics,
  fetchLatestFinancialNewsRss,
  markdownToTelegramHtml,
  splitTelegramHtmlReport,
  getCandidateGeminiModels,
  loadMorningAnalystMasterPrompt,
};
