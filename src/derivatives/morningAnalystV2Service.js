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
 * Computes Pivot (P, R1, R2, S1, S2), 10-session Fibonacci retracements, short-term 15m swing Fibo,
 * and deterministic projected LONG/SHORT entry zones from real market bars.
 */
function computePivotAndFibo(dailyBars, bars15m = []) {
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

  // Tighter short-term swing Fibo from recent 15m bars (2-3 sessions) or fallback last 3 daily bars
  let shortSwingFibo = null;
  const shortSrc = (Array.isArray(bars15m) && bars15m.length >= 8)
    ? bars15m.slice(-36)
    : dailyBars.slice(-3);
  if (shortSrc.length >= 2) {
    let sHi = -Infinity;
    let sLo = Infinity;
    for (const b of shortSrc) {
      if (Number.isFinite(b.high) && b.high > sHi) sHi = b.high;
      if (Number.isFinite(b.low) && b.low < sLo) sLo = b.low;
    }
    if (sHi > sLo && Number.isFinite(sHi) && Number.isFinite(sLo)) {
      const sDiff = Math.max(0.1, sHi - sLo);
      shortSwingFibo = {
        source: (Array.isArray(bars15m) && bars15m.length >= 8) ? '15M_RECENT' : 'DAILY_3D',
        swingHigh: round1(sHi),
        swingLow: round1(sLo),
        spanPts: round1(sDiff),
        f236_fromHigh: round1(sHi - sDiff * 0.236),
        f382_fromHigh: round1(sHi - sDiff * 0.382),
        f500: round1(sHi - sDiff * 0.5),
        f618_fromHigh: round1(sHi - sDiff * 0.618),
        f786_fromHigh: round1(sHi - sDiff * 0.786),
      };
    }
  }

  return { pivot, fibo, shortSwingFibo };
}

/**
 * Builds deterministic Fibo + Pivot/S/R projected LONG/SHORT reference entry plans
 * so both the Gemini prompt and fallback report always provide concrete zones.
 */
function buildProjectedFiboEntryPlan(levels, latestClose = null, atr = null) {
  const piv = levels?.pivot;
  const fib = levels?.shortSwingFibo || levels?.fibo;
  if (!piv && !fib) return null;

  const refPx = Number.isFinite(latestClose) ? latestClose : (piv?.C ?? piv?.P ?? fib?.f500);
  if (!Number.isFinite(refPx)) return null;

  const slPad = Math.max(2.5, Math.min(5.0, Number.isFinite(atr) ? round1(atr * 0.25) : 3.5));

  // LONG zone: confluence of support / Fibo 61.8%-50% / S1 below or near price
  const longCandidates = [
    fib?.f618_fromHigh,
    fib?.f500,
    fib?.f786_fromHigh,
    piv?.S1,
    piv?.P,
  ].filter(v => Number.isFinite(v) && v <= refPx + 2.0)
    .sort((a, b) => Math.abs(refPx - a) - Math.abs(refPx - b));
  const longAnchor = longCandidates[0] ?? round1(piv?.S1 ?? (refPx - 4.0));
  const longLow = round1(Math.min(longAnchor - 1.0, fib?.f618_fromHigh && fib.f618_fromHigh <= longAnchor ? Math.max(longAnchor - 2.5, fib.f618_fromHigh) : longAnchor - 1.0));
  const longHigh = round1(longAnchor + 1.0);
  const longMid = round1((longLow + longHigh) / 2);
  const longSl = round1(Math.min(longLow - slPad, Number.isFinite(piv?.S2) && piv.S2 < longLow && longLow - piv.S2 <= 7 ? piv.S2 - 0.8 : longLow - slPad));
  const longTp1 = round1(Math.max(longHigh + 4.5, Number.isFinite(piv?.P) && piv.P > longHigh + 3 ? piv.P : (Number.isFinite(piv?.R1) && piv.R1 > longHigh + 3 ? piv.R1 : longHigh + 5.0)));
  const longTp2 = round1(Math.max(longTp1 + 4.0, Number.isFinite(piv?.R1) && piv.R1 > longTp1 + 2 ? piv.R1 : (Number.isFinite(fib?.swingHigh) && fib.swingHigh > longTp1 + 2 ? fib.swingHigh : longTp1 + 5.5)));

  // SHORT zone: confluence of resistance / Fibo 38.2%-50%-23.6% / R1 above or near price
  const shortCandidates = [
    fib?.f382_fromHigh,
    fib?.f236_fromHigh,
    fib?.f500,
    piv?.R1,
    piv?.P,
  ].filter(v => Number.isFinite(v) && v >= refPx - 2.0)
    .sort((a, b) => Math.abs(a - refPx) - Math.abs(b - refPx));
  const shortAnchor = shortCandidates[0] ?? round1(piv?.R1 ?? (refPx + 4.0));
  const shortLow = round1(shortAnchor - 1.0);
  const shortHigh = round1(Math.max(shortAnchor + 1.0, fib?.f236_fromHigh && fib.f236_fromHigh >= shortAnchor ? Math.min(shortAnchor + 2.5, fib.f236_fromHigh) : shortAnchor + 1.0));
  const shortMid = round1((shortLow + shortHigh) / 2);
  const shortSl = round1(Math.max(shortHigh + slPad, Number.isFinite(piv?.R2) && piv.R2 > shortHigh && piv.R2 - shortHigh <= 7 ? piv.R2 + 0.8 : shortHigh + slPad));
  const shortTp1 = round1(Math.min(shortLow - 4.5, Number.isFinite(piv?.P) && piv.P < shortLow - 3 ? piv.P : (Number.isFinite(piv?.S1) && piv.S1 < shortLow - 3 ? piv.S1 : shortLow - 5.0)));
  const shortTp2 = round1(Math.min(shortTp1 - 4.0, Number.isFinite(piv?.S1) && piv.S1 < shortTp1 - 2 ? piv.S1 : (Number.isFinite(fib?.swingLow) && fib.swingLow < shortTp1 - 2 ? fib.swingLow : shortTp1 - 5.5)));

  return {
    fiboBasis: fib === levels?.shortSwingFibo ? (fib?.source || '15M_RECENT') : 'DAILY_10D',
    long: {
      entryZone: `${longLow}–${longHigh}`,
      entryMid: longMid,
      sl: longSl,
      tp1: longTp1,
      tp2: longTp2,
    },
    short: {
      entryZone: `${shortLow}–${shortHigh}`,
      entryMid: shortMid,
      sl: shortSl,
      tp1: shortTp1,
      tp2: shortTp2,
    },
  };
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
  const levels = computePivotAndFibo(f1Daily, f115m);
  if (levels) {
    levels.projectedPlan = buildProjectedFiboEntryPlan(levels, lastF1?.close ?? null, indicators.daily?.atr14 ?? null);
  }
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

HƯỚNG DẪN XUẤT BÁO CÁO CHO TELEGRAM (BẮT BUỘC NGẮN GỌN TỐI ĐA 18 DÒNG):
- Hãy tự thực hiện đầy đủ phân tích 15 phần theo chuẩn V2.0 ở bên trong suy luận (dữ liệu Mỹ/Châu Á, tin tức sáng nay, 7 trụ, OI/NN/TD, đa khung, thống kê GAP ATO/ATC).
- NHƯNG ĐẦU RA GỬI TELEGRAM **CHỈ XUẤT BẢN PLAN NGẮN GỌN 15–18 DÒNG** (tuyệt đối KHÔNG quá 19 dòng trước chữ ký, KHÔNG chèn dòng trống, KHÔNG dùng khối code \`\`\`text hoặc biểu đồ ASCII nhiều dòng, KHÔNG viết bài luận 15 phần):
  • Dòng 1: Tiêu đề **🌅 PLAN PS ĐẦU NGÀY — [MÃ HĐ] ([NGÀY])**
  • Dòng 2: F1M đóng cửa, VN30, Basis, ATR14, RSI/MACD ngắn gọn
  • Dòng 3: Bối cảnh Mỹ/Châu Á & dự báo GAP ATO (1 dòng) + Xu hướng ưu tiên (LONG / SHORT / SIDEWAY 2 CHIỀU)
  • Kháng cự chính (R1, R2, Swing High / vùng Cung chính)
  • Trục cân bằng Pivot P & Hỗ trợ chính (S1, S2, Swing Low / vùng Cầu chính)
  • Vùng Fibonacci trọng yếu: 23.6%, 38.2%, 50%, 61.8% (Golden), 78.6% (ghi rõ biên Swing Low–High)
  • Chiều MUA (LONG) dự kiến: vùng Fibo/Hỗ trợ canh vào + điều kiện xác nhận cung–cầu (chờ hồi kiểm định cung yếu rồi bật lại), SL, TP1, TP2
  • Chiều BÁN (SHORT) dự kiến: vùng Fibo/Kháng cự canh vào + điều kiện xác nhận (chờ hồi cầu yếu / đỉnh sau thấp hơn quay đầu xuống), SL, TP1, TP2
  • Kỷ luật GAP ATO (1 dòng ngắn: GAP ≥ 3đ không đuổi 09h00–09h15, chờ xác nhận cung–cầu)
- Dùng Markdown gọn (\`**đậm**\`, \`mã\`), KHÔNG dùng thẻ HTML thô, không hỏi lại người dùng, xuất thẳng đúng 15–18 dòng cô đọng ngay bây giờ. Không bịa số liệu!`;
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
          if (text.trim().length >= 160) {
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
 * Deterministic concise fallback morning PS plan (<= 18 lines, zero blank lines)
 * with Pivot S/R, Fibonacci retracements, and projected LONG/SHORT entry zones.
 */
function buildDeterministicFallbackReport(bundle, errorSummary = '') {
  const f1 = bundle?.vn30f1m?.latestBar;
  const piv = bundle?.levels?.pivot;
  const fib = bundle?.levels?.shortSwingFibo || bundle?.levels?.fibo;
  const proj = bundle?.levels?.projectedPlan || buildProjectedFiboEntryPlan(
    bundle?.levels,
    f1?.close ?? null,
    bundle?.indicators?.daily?.atr14 ?? null
  );
  const gap = bundle?.gapStats;
  const usTop = (bundle?.globalMarkets?.indices || []).filter(i => /Mỹ|S&P|NASDAQ|Dow/i.test(`${i.region} ${i.name}`)).slice(0, 2);
  const asiaTop = (bundle?.globalMarkets?.indices || []).filter(i => /Nhật|Hàn|Hồng|Trung|Nikkei|Hang/i.test(`${i.region} ${i.name}`)).slice(0, 1);
  const macroParts = [...usTop, ...asiaTop].map(i => `${i.name} ${i.changePercent || i.changePct || i.price || ''}`.trim());
  const rsi = bundle?.indicators?.daily?.rsi14;
  const macdH = bundle?.indicators?.daily?.macd?.histogram;
  const atr = bundle?.indicators?.daily?.atr14;
  const f1Close = f1 && Number.isFinite(f1.close) ? round1(f1.close) : null;
  const bias = Number.isFinite(f1Close) && Number.isFinite(piv?.P)
    ? (f1Close > piv.P + 1.5 ? 'ƯU TIÊN LONG THEO CẤU TRÚC' : (f1Close < piv.P - 1.5 ? 'ƯU TIÊN SHORT THEO CẤU TRÚC' : 'SIDEWAY 2 CHIỀU QUANH PIVOT'))
    : 'THEO DÕI 2 CHIỀU';
  const dateShort = bundle?.generatedAt?.dateStr || '';
  const contractSym = bundle?.contract?.f1mSymbol || 'VN30F1M';

  const lines = [
    `🌅 <b>PLAN PS ĐẦU NGÀY — ${escapeHtml(contractSym)} (${escapeHtml(dateShort)})</b>`,
    `📊 F1M: <b>${f1Close ?? 'N/A'}</b> | VN30: <b>${bundle?.indices?.vn30 ? round1(bundle.indices.vn30.close) : 'N/A'}</b> | Basis: <b>${bundle?.indices?.basis ?? 'N/A'}đ</b> | ATR14: <b>${atr ?? 'N/A'}đ</b>`,
    `📈 KT Ngày: RSI14 <b>${rsi ?? 'N/A'}</b> | MACD Hist <b>${macdH ?? 'N/A'}</b> | Xu hướng: <b>${bias}</b>`,
    macroParts.length
      ? `🌍 Quốc tế: ${escapeHtml(macroParts.join(' | '))}`
      : `🌍 Quốc tế: Dữ liệu đang đồng bộ${errorSummary ? ' (fallback định lượng)' : ''}`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `🔴 <b>Kháng cự chính:</b> R1 <b>${piv?.R1 ?? 'N/A'}</b> | R2 <b>${piv?.R2 ?? 'N/A'}</b>${fib ? ` | Đỉnh biên <b>${fib.swingHigh}</b>` : ''}`,
    `🟡 <b>Cân bằng (Pivot P):</b> <b>${piv?.P ?? 'N/A'}</b>`,
    `🟢 <b>Hỗ trợ chính:</b> S1 <b>${piv?.S1 ?? 'N/A'}</b> | S2 <b>${piv?.S2 ?? 'N/A'}</b>${fib ? ` | Đáy biên <b>${fib.swingLow}</b>` : ''}`,
    fib
      ? `🌀 <b>Fibo (${fib.swingLow}–${fib.swingHigh}):</b> 23.6% <code>${fib.f236_fromHigh}</code> | 38.2% <code>${fib.f382_fromHigh}</code> | 50% <code>${fib.f500}</code>`
      : `🌀 <b>Fibo:</b> Chưa đủ dữ liệu nến`,
    fib
      ? `🎯 <b>Golden Pocket:</b> 61.8% <code>${fib.f618_fromHigh}</code> | 78.6% <code>${fib.f786_fromHigh}</code>`
      : null,
    `🟢 <b>MUA (LONG) dự kiến:</b> Vùng <code>${proj?.long?.entryZone || 'S1/Fibo 61.8%'}</code> (chờ hồi cung yếu / rút chân bật lên)`,
    `  └ SL: <code>${proj?.long?.sl ?? 'Dưới S1/Fibo'}</code> | TP1: <code>${proj?.long?.tp1 ?? 'Pivot/R1'}</code> | TP2: <code>${proj?.long?.tp2 ?? 'R1/Đỉnh biên'}</code>`,
    `🔴 <b>BÁN (SHORT) dự kiến:</b> Vùng <code>${proj?.short?.entryZone || 'R1/Fibo 38.2%'}</code> (chờ hồi cầu yếu / đỉnh 2 thấp hơn quay đầu)`,
    `  └ SL: <code>${proj?.short?.sl ?? 'Trên R1/Fibo'}</code> | TP1: <code>${proj?.short?.tp1 ?? 'Pivot/S1'}</code> | TP2: <code>${proj?.short?.tp2 ?? 'S1/Đáy biên'}</code>`,
    gap
      ? `⚠️ <b>GAP ATO:</b> TB ${gap.avgAbsGapPts}đ (lấp ${gap.gapFillRateGe3Pct ?? 'N/A'}%) — GAP ≥3đ không đuổi 09h00–09h15, chờ 15s–2p xác nhận.`
      : `⚠️ <b>GAP ATO:</b> GAP ≥3đ không đuổi 09h00–09h15, chờ xác nhận cung–cầu 15s–2p rồi mới vào lệnh.`,
  ];

  return lines.filter(Boolean).slice(0, 18).join('\n');
}

/**
 * Guarantees the delivered morning PS plan stays strictly <= maxLines (default 20),
 * strips verbose <pre> ASCII blocks & blank lines, and ensures Fibo, S/R, and LONG/SHORT plans exist.
 */
function enforceCompactMorningPlanHtml(bodyHtml, bundle, footerLine = '', maxLines = 20) {
  const maxBodyLines = Math.max(1, maxLines - (footerLine ? 1 : 0));
  const cleaned = String(bodyHtml || '')
    .replace(/<pre>[\s\S]*?<\/pre>/gi, '')
    .replace(/\r\n/g, '\n');

  let lines = cleaned
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0 && !/^━+$/.test(l) && !/^📑\s*<b>\[VN30F/i.test(l));

  const joined = lines.join('\n');
  const hasFibo = /fibo|61\.8|38\.2|50%/i.test(joined);
  const hasSR = /hỗ trợ|kháng cự|\bR1\b|\bS1\b|pivot/i.test(joined);
  const hasLong = /\bLONG\b|\bMUA\b/i.test(joined);
  const hasShort = /\bSHORT\b|\bBÁN\b/i.test(joined);

  if (lines.length < 4 || !hasFibo || !hasSR || !hasLong || !hasShort) {
    lines = buildDeterministicFallbackReport(bundle).split('\n').filter(Boolean);
  }

  if (lines.length > maxBodyLines) {
    const priorityRe = /PLAN PS|🌅|F1M:|Kháng cự|Hỗ trợ|Pivot|Cân bằng|Fibo|Golden|61\.8|38\.2|MUA|LONG|BÁN|SHORT|SL:|TP1|GAP ATO/i;
    const priority = [];
    const others = [];
    lines.forEach((ln, idx) => {
      if (idx === 0 || priorityRe.test(ln)) {
        priority.push({ idx, ln });
      } else {
        others.push({ idx, ln });
      }
    });
    const selected = priority.slice(0, maxBodyLines);
    const remainingSlots = maxBodyLines - selected.length;
    if (remainingSlots > 0) {
      selected.push(...others.slice(0, remainingSlots));
    }
    selected.sort((a, b) => a.idx - b.idx);
    lines = selected.map(x => x.ln);
  }

  const finalLines = footerLine ? [...lines.slice(0, maxBodyLines), footerLine] : lines.slice(0, maxBodyLines);
  return finalLines.join('\n');
}

/**
 * Main entry point: runs at 08:05 AM Mon-Fri (or on-demand via /morningplan) and delivers
 * a concise <=20-line V2.0 strategy plan (Fibo, S/R, projected LONG/SHORT entries) to Telegram.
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

  const modelTag = aiRes.success && aiRes.modelUsed ? aiRes.modelUsed : 'FALLBACK';
  const groundingTag = aiRes.success && aiRes.groundingUsed ? ' + Live Search' : '';
  const timeShort = bundle?.generatedAt?.timeStr || '';
  const footerLine = `<i>🤖 Trading Analyst V2.0 | ${escapeHtml(modelTag)}${groundingTag}${timeShort ? ` • ${escapeHtml(timeShort)}` : ''}</i>`;

  if (aiRes.success && aiRes.text) {
    rawMarkdown = aiRes.text;
    const bodyHtml = markdownToTelegramHtml(aiRes.text);
    htmlReport = enforceCompactMorningPlanHtml(bodyHtml, bundle, footerLine, 20);
    console.log(`   ✅ [MorningAnalystV2] Gemini hoàn tất (${aiRes.modelUsed}, grounding=${aiRes.groundingUsed}, ${htmlReport.split('\n').length} dòng)`);
  } else {
    const errSummary = (aiRes.errors || []).slice(0, 2).join('; ') || 'NO_GEMINI_KEY';
    console.warn(`   ⚠️ [MorningAnalystV2] Gemini failover thất bại (${errSummary}) -> dùng fallback dữ liệu thật`);
    const fallbackBody = buildDeterministicFallbackReport(bundle, errSummary);
    htmlReport = enforceCompactMorningPlanHtml(fallbackBody, bundle, footerLine, 20);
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
    lineCount: htmlReport.split('\n').length,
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
  buildProjectedFiboEntryPlan,
  enforceCompactMorningPlanHtml,
  buildDeterministicFallbackReport,
  computeAtoAtcGapStatistics,
  fetchLatestFinancialNewsRss,
  markdownToTelegramHtml,
  splitTelegramHtmlReport,
  getCandidateGeminiModels,
  loadMorningAnalystMasterPrompt,
};
