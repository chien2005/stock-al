/**
 * AI STOCK HUNTER V3.0 - Market Data Provider & Validator
 * Chuẩn hóa hợp đồng dữ liệu:
 * - Giá cổ phiếu lưu nội bộ bằng VND/cổ phiếu (VPS source nghìn đồng -> * 1000 đúng 1 lần)
 * - Volume lưu bằng số cổ phiếu (VPS realtime `lot` -> * 10; TradingView history `v` đã là shares)
 * - V3.0:
 *   + In-memory singleton cache cho 1D (`_dailyCacheMemory`) — zero disk I/O trong Guardian 45s
 *   + Lưu đĩa compact v3 (giảm ~75% dung lượng từ 25MB -> ~5MB) + atomic write, tương thích ngược bản cũ
 *   + Fix `isFinalBar` 15m chuẩn open-timestamp TradingView (`asOfMs >= (tsSec + 900) * 1000`), loại bỏ ATO/ATC
 *   + Incremental 15m in-memory cache (lần đầu 45 ngày, các lần sau chỉ fetch 2 ngày & merge)
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { toVnComponents, getIsoWeekKey, sessionAt, isContinuousSession } = require('../core/calendar');

const VPS_REALTIME_URL = 'https://bgapidatafeed.vps.com.vn/getliststockdata';
const VPS_HISTORY_URL = 'https://histdatafeed.vps.com.vn/tradingview/history';
const VPS_INDEX_DETAIL_URL = 'https://bgapidatafeed.vps.com.vn/getlistindexdetail/10,02,03';
const VNDIRECT_CHART_URL = 'https://dchart-api.vndirect.com.vn/dchart/history';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Accept': 'application/json',
};

const DATA_DIR = path.join(__dirname, '..', '..', '..', 'data');
const CACHE_D_FILE = path.join(DATA_DIR, 'sh_cache_d.json');

// In-memory singleton caches (zero blocking fs.readFileSync during 45s Guardian!)
let _dailyCacheMemory = null;
const _m15CacheMemory = new Map(); // symbol -> { dateStr, updatedAtMs, bars }

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Kiểm tra tính toàn vẹn của một cây nến OHLCV (Test D02, D03, D08)
 */
function validateBar(bar) {
  if (!bar || typeof bar !== 'object') return { valid: false, reason: 'NULL_BAR' };
  const { open, high, low, close, volume } = bar;
  if (![open, high, low, close, volume].every(Number.isFinite)) {
    return { valid: false, reason: 'NON_FINITE_OHLCV' };
  }
  if (open <= 0 || high <= 0 || low <= 0 || close <= 0) {
    return { valid: false, reason: 'NON_POSITIVE_PRICE' };
  }
  if (volume < 0) {
    return { valid: false, reason: 'NEGATIVE_VOLUME' };
  }
  if (low > Math.min(open, close) + 1e-6 || high < Math.max(open, close) - 1e-6 || low > high) {
    return { valid: false, reason: 'INVALID_OHLC_BOUNDS' };
  }
  return { valid: true, reason: null };
}

/**
 * Chuẩn hóa danh sách nến TradingView (c, o, h, l, v, t) thành Bar Contract chuẩn
 * V3.0:
 * - TradingView UDF trả `t[i]` là open timestamp của nến.
 * - Nến 15m chỉ `final: true` khi `asOfMs >= (tsSec + 900) * 1000`.
 * - Loại bỏ hoàn toàn nến ATO (`09:00` HOSE), nghỉ trưa (`11:30–12:59`) và ATC (`14:30`).
 */
function normalizeTradingViewBars(
  symbol,
  rawTv,
  timeframe,
  priceUnit = 'THOUSAND_VND',
  exchange = 'HOSE',
  source = 'VPS',
  asOfMs = Date.now()
) {
  if (!rawTv || !Array.isArray(rawTv.c) || !Array.isArray(rawTv.t) || rawTv.c.length === 0) {
    return { bars: [], rejected: 0 };
  }

  const mult = priceUnit === 'THOUSAND_VND' ? 1000 : 1;
  const dedup = new Map();
  let rejected = 0;

  for (let i = 0; i < rawTv.c.length; i++) {
    const tsSec = Number(rawTv.t[i]);
    if (!Number.isFinite(tsSec) || tsSec <= 0) {
      rejected++;
      continue;
    }

    const close = Math.round(Number(rawTv.c[i]) * mult * 100) / 100;
    const open = rawTv.o && rawTv.o[i] != null ? Math.round(Number(rawTv.o[i]) * mult * 100) / 100 : close;
    const high = rawTv.h && rawTv.h[i] != null ? Math.round(Number(rawTv.h[i]) * mult * 100) / 100 : Math.max(open, close);
    const low = rawTv.l && rawTv.l[i] != null ? Math.round(Number(rawTv.l[i]) * mult * 100) / 100 : Math.min(open, close);
    const volume = rawTv.v && rawTv.v[i] != null ? Math.round(Number(rawTv.v[i])) : 0;

    const openMs = tsSec * 1000;
    const vn = toVnComponents(new Date(openMs));
    const session = timeframe === '15m' ? sessionAt(new Date(openMs), exchange) : 'DAILY_CLOSE';

    // V3.0: Chỉ giữ nến 15m nằm trong phiên khớp lệnh liên tục (loại ATO 09:00 HOSE, nghỉ trưa, ATC 14:30)
    if (timeframe === '15m') {
      if (!isContinuousSession(session)) {
        continue;
      }
      if (vn.hhmm >= 1430 || (vn.hhmm >= 1130 && vn.hhmm < 1300)) {
        continue;
      }
    }

    // V3.0: Nến 15m chỉ đóng (final = true) sau khi đủ 900 giây từ open timestamp
    const isFinalBar = timeframe === '15m'
      ? asOfMs >= (tsSec + 900) * 1000
      : true;

    const bar = {
      symbol,
      exchange,
      timeframe,
      timestamp: tsSec,
      dateStr: vn.dateStr,
      timeLabel: vn.timeLabel,
      session,
      open,
      high,
      low,
      close,
      volume,
      matchedValueVnd: Math.round(close * volume),
      matchedValueEstimated: true,
      noTrade: volume === 0,
      source,
      final: isFinalBar,
      quality: 'VALID',
    };

    const check = validateBar(bar);
    if (!check.valid) {
      rejected++;
      continue;
    }

    dedup.set(tsSec, bar);
  }

  const bars = Array.from(dedup.values()).sort((a, b) => a.timestamp - b.timestamp);
  return { bars, rejected };
}

function parseBidAskSide(g1, g2, g3) {
  return [g1, g2, g3]
    .map((g) => {
      if (!g || typeof g !== 'string') return null;
      const parts = g.split('|');
      if (parts.length < 2) return null;
      const rawPrice = parseFloat(parts[0]);
      const volLots = parseInt(parts[1], 10);
      if (!Number.isFinite(rawPrice) || rawPrice <= 0 || !Number.isFinite(volLots) || volLots < 0) return null;
      return {
        priceVnd: Math.round(rawPrice * 1000),
        volumeShares: volLots * 10,
      };
    })
    .filter(Boolean);
}

/**
 * Chuẩn hóa quote realtime VPS (Test D01, D12, D13)
 */
function normalizeVpsQuote(raw, receivedAt = new Date(), exchangeHint = 'HOSE') {
  if (!raw || !raw.sym) return null;
  const symbol = String(raw.sym).trim().toUpperCase();
  const priceVnd = Math.round(parseFloat(raw.lastPrice || 0) * 1000);
  const refPriceVnd = Math.round(parseFloat(raw.r || 0) * 1000);
  const ceilingVnd = Math.round(parseFloat(raw.c || 0) * 1000);
  const floorVnd = Math.round(parseFloat(raw.f || 0) * 1000);
  const openVnd = Math.round(parseFloat(raw.openPrice || 0) * 1000);
  const highVnd = Math.round(parseFloat(raw.highPrice || 0) * 1000);
  const lowVnd = Math.round(parseFloat(raw.lowPrice || 0) * 1000);
  const avgVnd = Math.round(parseFloat(raw.avePrice || 0) * 1000);

  const volumeShares = Math.max(0, parseInt(raw.lot || 0, 10) * 10);
  const effectivePrice = priceVnd > 0 ? priceVnd : refPriceVnd;
  const changePct = refPriceVnd > 0 && effectivePrice > 0
    ? parseFloat((((effectivePrice - refPriceVnd) / refPriceVnd) * 100).toFixed(2))
    : 0;

  const hasForeignFields = raw.fBVol !== undefined && raw.fSVolume !== undefined;
  const foreignBuyShares = hasForeignFields ? parseInt(raw.fBVol || 0, 10) * 10 : null;
  const foreignSellShares = hasForeignFields ? parseInt(raw.fSVolume || 0, 10) * 10 : null;
  const foreignNetShares = hasForeignFields ? foreignBuyShares - foreignSellShares : null;
  const foreignNetValueVnd = hasForeignFields && effectivePrice > 0 ? foreignNetShares * effectivePrice : null;

  const bids = parseBidAskSide(raw.g1, raw.g2, raw.g3);
  const asks = parseBidAskSide(raw.g4, raw.g5, raw.g6);
  const bestBid = bids[0]?.priceVnd || null;
  const bestAsk = asks[0]?.priceVnd || null;
  const spreadPct = bestBid && bestAsk && bestBid > 0 ? parseFloat((((bestAsk - bestBid) / bestBid) * 100).toFixed(3)) : null;

  const exchange = raw.marketId === 'STO' ? 'HOSE'
    : raw.marketId === 'HNO' ? 'HNX'
      : raw.marketId === 'UPX' ? 'UPCOM'
        : exchangeHint;

  const matchedValueVnd = avgVnd > 0 ? volumeShares * avgVnd : volumeShares * effectivePrice;
  const isLimitDownLocked = floorVnd > 0 && effectivePrice <= floorVnd && (!bids || bids.length === 0);
  const isLimitUpLocked = ceilingVnd > 0 && effectivePrice >= ceilingVnd && (!asks || asks.length === 0);

  return {
    symbol,
    exchange,
    priceVnd: effectivePrice,
    refPriceVnd,
    ceilingVnd,
    floorVnd,
    openVnd: openVnd > 0 ? openVnd : effectivePrice,
    highVnd: highVnd > 0 ? highVnd : effectivePrice,
    lowVnd: lowVnd > 0 ? lowVnd : effectivePrice,
    avgVnd,
    changePct,
    volumeShares,
    matchedValueVnd,
    foreignBuyShares,
    foreignSellShares,
    foreignNetShares,
    foreignNetValueVnd,
    bids,
    asks,
    spreadPct,
    isLimitDownLocked,
    isLimitUpLocked,
    noTrade: volumeShares === 0,
    receivedAt: receivedAt.toISOString(),
    source: 'VPS',
    quality: effectivePrice > 0 ? 'VALID' : 'INVALID',
  };
}

/**
 * Tổng hợp nến Tuần (1W) hoặc Tháng (1M) từ nến Ngày (1D) point-in-time
 */
function aggregateTimeframeBars(dailyBars, timeframe = '1W', asOfDateStr = null) {
  if (!Array.isArray(dailyBars) || dailyBars.length === 0) return [];
  const filtered = asOfDateStr
    ? dailyBars.filter(b => b.dateStr <= asOfDateStr)
    : dailyBars;
  if (filtered.length === 0) return [];

  const groups = new Map();
  for (const bar of filtered) {
    const key = timeframe === '1M'
      ? bar.dateStr.slice(0, 7)
      : getIsoWeekKey(bar.dateStr);

    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(bar);
  }

  const keys = Array.from(groups.keys()).sort();
  const lastKey = keys[keys.length - 1];
  const asOfPeriodKey = asOfDateStr
    ? (timeframe === '1M' ? asOfDateStr.slice(0, 7) : getIsoWeekKey(asOfDateStr))
    : lastKey;

  return keys.map((key) => {
    const chunk = groups.get(key);
    const first = chunk[0];
    const last = chunk[chunk.length - 1];
    let high = -Infinity;
    let low = Infinity;
    let volume = 0;
    let matchedValueVnd = 0;
    for (const b of chunk) {
      if (b.high > high) high = b.high;
      if (b.low < low) low = b.low;
      volume += b.volume;
      matchedValueVnd += b.matchedValueVnd || (b.close * b.volume);
    }

    // Chỉ đánh dấu provisional nếu kỳ đang chạy trùng với kỳ của asOfDateStr
    const isCurrentPeriod = key === asOfPeriodKey;
    return {
      symbol: first.symbol,
      exchange: first.exchange,
      timeframe,
      periodKey: key,
      timestamp: last.timestamp,
      dateStr: last.dateStr,
      open: first.open,
      high,
      low,
      close: last.close,
      volume,
      matchedValueVnd,
      final: !isCurrentPeriod,
      provisional: isCurrentPeriod,
      quality: 'VALID',
    };
  });
}

/**
 * Fetch batch realtime quotes từ VPS theo chunk 40 mã
 */
async function fetchRealtimeBatch(symbols, exchangeMap = {}) {
  if (!Array.isArray(symbols) || symbols.length === 0) return new Map();
  const chunkSize = 40;
  const chunks = [];
  for (let i = 0; i < symbols.length; i += chunkSize) {
    chunks.push(symbols.slice(i, i + chunkSize));
  }

  const results = new Map();
  const now = new Date();

  await Promise.all(chunks.map(async (chunk) => {
    const url = `${VPS_REALTIME_URL}/${chunk.join(',')}`;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await axios.get(url, { headers: HEADERS, timeout: 10000 });
        if (Array.isArray(res.data)) {
          for (const raw of res.data) {
            const sym = String(raw?.sym || '').toUpperCase();
            if (!sym) continue;
            const norm = normalizeVpsQuote(raw, now, exchangeMap[sym] || 'HOSE');
            if (norm) results.set(sym, norm);
          }
          return;
        }
      } catch (err) {
        if (attempt < 3) await sleep(600 * attempt);
      }
    }
  }));

  return results;
}

/**
 * Fetch TradingView OHLCV history (VPS primary -> VNDirect fallback)
 */
async function fetchTvHistory(symbol, resolution = 'D', lookbackDays = 140, priceUnit = 'THOUSAND_VND', exchange = 'HOSE', asOfMs = Date.now()) {
  const toSec = Math.floor(asOfMs / 1000);
  const fromSec = toSec - lookbackDays * 86400;

  const sources = [
    { name: 'VPS', url: `${VPS_HISTORY_URL}?symbol=${encodeURIComponent(symbol)}&resolution=${resolution}&from=${fromSec}&to=${toSec}` },
    { name: 'VNDIRECT', url: `${VNDIRECT_CHART_URL}?symbol=${encodeURIComponent(symbol)}&resolution=${resolution}&from=${fromSec}&to=${toSec}` },
  ];

  const timeframe = resolution === '15' ? '15m' : '1D';
  for (const src of sources) {
    try {
      const res = await axios.get(src.url, { headers: HEADERS, timeout: 9000 });
      if (res.data && Array.isArray(res.data.c) && res.data.c.length > 0) {
        const parsed = normalizeTradingViewBars(symbol, res.data, timeframe, priceUnit, exchange, src.name, asOfMs);
        if (parsed.bars.length > 0) {
          return parsed.bars;
        }
      }
    } catch (e) {
      // Fallback sang nguồn tiếp theo
    }
  }
  return [];
}

// ── COMPACT SERIALIZATION HELPERS (V3.0: 25MB -> ~5MB) ──

function packBarsCompact(bars = []) {
  return bars.map(b => [b.timestamp, b.dateStr, b.open, b.high, b.low, b.close, b.volume]);
}

function unpackBarsCompact(symbol, rows = [], exchange = 'HOSE') {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  // Tương thích ngược với file cache V2 (object array)
  if (!Array.isArray(rows[0])) return rows;
  return rows.map(([timestamp, dateStr, open, high, low, close, volume]) => ({
    symbol,
    exchange,
    timeframe: '1D',
    timestamp,
    dateStr,
    open,
    high,
    low,
    close,
    volume,
    matchedValueVnd: Math.round(close * volume),
    matchedValueEstimated: true,
    noTrade: volume === 0,
    final: true,
    quality: 'VALID',
  }));
}

/**
 * V3.0: Đọc Cache 1D từ RAM singleton (chỉ đọc ổ cứng lần đầu hoặc khi forceDiskReload=true)
 */
function loadDailyCache(forceDiskReload = false) {
  if (!forceDiskReload && _dailyCacheMemory && _dailyCacheMemory.barsBySymbol) {
    return _dailyCacheMemory;
  }
  try {
    if (fs.existsSync(CACHE_D_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CACHE_D_FILE, 'utf8'));
      if (parsed && parsed.barsBySymbol) {
        const hydrated = {};
        const exchanges = parsed.exchangeBySymbol || {};
        for (const [sym, arr] of Object.entries(parsed.barsBySymbol)) {
          hydrated[sym] = unpackBarsCompact(sym, arr, exchanges[sym] || 'HOSE');
        }
        _dailyCacheMemory = {
          updatedAt: parsed.updatedAt || null,
          dateStr: parsed.dateStr || null,
          barsBySymbol: hydrated,
        };
        return _dailyCacheMemory;
      }
    }
  } catch (e) {
    console.error('⚠️ Lỗi đọc sh_cache_d.json:', e.message);
  }
  _dailyCacheMemory = { updatedAt: null, dateStr: null, barsBySymbol: {} };
  return _dailyCacheMemory;
}

function saveDailyCache(cacheObj) {
  _dailyCacheMemory = cacheObj;
  try {
    ensureDataDir();
    const compactBars = {};
    const exchangeBySymbol = {};
    for (const [sym, bars] of Object.entries(cacheObj.barsBySymbol || {})) {
      compactBars[sym] = packBarsCompact(bars);
      if (bars[0]?.exchange) exchangeBySymbol[sym] = bars[0].exchange;
    }
    const payload = {
      format: 'compact_v3',
      updatedAt: cacheObj.updatedAt || new Date().toISOString(),
      dateStr: cacheObj.dateStr || toVnComponents(new Date()).dateStr,
      exchangeBySymbol,
      barsBySymbol: compactBars,
    };
    const tmpFile = `${CACHE_D_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmpFile, CACHE_D_FILE);
  } catch (e) {
    console.error('⚠️ Không lưu được sh_cache_d.json:', e.message);
  }
}

function clearMemoryCaches() {
  _dailyCacheMemory = null;
  _m15CacheMemory.clear();
}

/**
 * Tải & cập nhật Cache nến Ngày (1D) cho toàn bộ universe + VNINDEX + VN30 theo batch an toàn
 */
async function refreshDailyCache(instruments, force = false) {
  const todayStr = toVnComponents(new Date()).dateStr;
  const existing = loadDailyCache();
  const barsBySymbol = { ...(existing.barsBySymbol || {}) };

  const targets = [
    { symbol: 'VNINDEX', exchange: 'HOSE', priceUnit: 'POINTS' },
    { symbol: 'VN30', exchange: 'HOSE', priceUnit: 'POINTS' },
    ...instruments.map(inst => ({
      symbol: inst.symbol,
      exchange: inst.exchange || 'HOSE',
      priceUnit: 'THOUSAND_VND',
    })),
  ];

  const lookbackDays = STOCK_HUNTER_CONFIG.market.dailyLookbackDays || 850;
  const toFetch = force
    ? targets
    : targets.filter(t => !barsBySymbol[t.symbol] || barsBySymbol[t.symbol].length < 180 || existing.dateStr !== todayStr);

  if (toFetch.length === 0) {
    return existing;
  }

  const batchSize = 6;
  for (let i = 0; i < toFetch.length; i += batchSize) {
    const batch = toFetch.slice(i, i + batchSize);
    const fetched = await Promise.all(
      batch.map(t => fetchTvHistory(t.symbol, 'D', lookbackDays, t.priceUnit, t.exchange))
    );
    batch.forEach((t, idx) => {
      if (fetched[idx] && fetched[idx].length > 0) {
        barsBySymbol[t.symbol] = fetched[idx];
      }
    });
    if (i + batchSize < toFetch.length) {
      await sleep(200);
    }
  }

  const updated = {
    updatedAt: new Date().toISOString(),
    dateStr: todayStr,
    barsBySymbol,
  };
  saveDailyCache(updated);
  return updated;
}

/**
 * V3.0: Fetch nến 15m theo cơ chế Incremental In-Memory Cache
 * - Lần đầu cho 1 mã: tải 45 ngày (~30 phiên -> đủ tối thiểu 15 phiên cùng khung giờ cho RVOL15)
 * - Các lần quét tiếp theo trong ngày: chỉ tải 2 ngày gần nhất & merge theo timestamp (nhanh hơn 5x, tránh rate-limit)
 */
async function fetchIntraday15mBatch(symbols, exchangeMap = {}, options = {}) {
  const result = new Map();
  if (!Array.isArray(symbols) || symbols.length === 0) return result;
  const cfgM = STOCK_HUNTER_CONFIG.market;
  const fullLookback = cfgM.intraday15mLookbackDays || 45;
  const incLookback = cfgM.intraday15mIncrementalDays || 2;
  const forceFull = options.forceFull === true;
  const asOfMs = options.asOfMs || Date.now();
  const todayStr = toVnComponents(new Date(asOfMs)).dateStr;

  const batchSize = 8;
  for (let i = 0; i < symbols.length; i += batchSize) {
    const batch = symbols.slice(i, i + batchSize);
    const fetched = await Promise.all(
      batch.map((sym) => {
        const cached = _m15CacheMemory.get(sym);
        const canIncremental = !forceFull && cached && cached.dateStr === todayStr && cached.bars.length >= 60;
        const days = canIncremental ? incLookback : fullLookback;
        return fetchTvHistory(sym, '15', days, 'THOUSAND_VND', exchangeMap[sym] || 'HOSE', asOfMs);
      })
    );
    batch.forEach((sym, idx) => {
      const freshBars = fetched[idx] || [];
      const cached = _m15CacheMemory.get(sym);
      const mergedMap = new Map();
      if (cached && Array.isArray(cached.bars)) {
        for (const b of cached.bars) mergedMap.set(b.timestamp, b);
      }
      for (const b of freshBars) {
        mergedMap.set(b.timestamp, b);
      }
      const merged = Array.from(mergedMap.values())
        .sort((a, b) => a.timestamp - b.timestamp)
        .slice(-500); // Giữ tối đa ~33 phiên 15m trên RAM

      // Cập nhật lại trạng thái final của các nến cũ trong cache theo asOfMs hiện tại
      for (const b of merged) {
        b.final = asOfMs >= (b.timestamp + 900) * 1000;
      }

      if (merged.length > 0) {
        _m15CacheMemory.set(sym, { dateStr: todayStr, updatedAtMs: asOfMs, bars: merged });
        result.set(sym, merged);
      }
    });
    if (i + batchSize < symbols.length) await sleep(100);
  }
  return result;
}

/**
 * Fetch chỉ số VN-Index, VN30 và thanh khoản thị trường
 */
async function fetchMarketIndicesSnapshot() {
  try {
    const res = await axios.get(VPS_INDEX_DETAIL_URL, { headers: HEADERS, timeout: 10000 });
    if (!Array.isArray(res.data)) return null;

    const out = {
      receivedAt: new Date().toISOString(),
      vnindex: null,
      hnxindex: null,
      upcomindex: null,
      hoseMatchedValueVnd: null,
      hosePutThroughValueVnd: null,
      totalValueBil: 0,
    };

    for (const item of res.data) {
      const idxPoint = parseFloat(item.cIndex || item.indexValue || 0);
      const refPoint = parseFloat(item.refIndex || item.oIndex || 0);
      const changePct = refPoint > 0
        ? parseFloat((((idxPoint - refPoint) / refPoint) * 100).toFixed(2))
        : parseFloat(item.changePercent || 0);
      const valBil = parseFloat(item.value || 0) / 1000; // tỷ VND
      const volShares = parseInt(item.vol || 0, 10);

      const entry = {
        index: idxPoint,
        refIndex: refPoint,
        changePct,
        valueBil: valBil,
        volumeShares: volShares,
        advances: item.advances !== undefined ? parseInt(item.advances, 10) : null,
        declines: item.declines !== undefined ? parseInt(item.declines, 10) : null,
        noChanges: item.noChanges !== undefined ? parseInt(item.noChanges, 10) : null,
      };

      if (item.mc === '10') {
        out.vnindex = entry;
        out.hoseMatchedValueVnd = valBil * 1e9;
      } else if (item.mc === '02') {
        out.hnxindex = entry;
      } else if (item.mc === '03') {
        out.upcomindex = entry;
      }
      out.totalValueBil += valBil;
    }

    return out;
  } catch (e) {
    return null;
  }
}

/**
 * V6.1: Parse raw intraday bars (M5 / M15 / M1) preserving ALL continuous bars AND the 14:45 ATC match bar.
 * Does NOT alter existing `normalizeTradingViewBars(..., '15m', ...)` behavior (preserving V30-05).
 */
function normalizeRawIntradayBars(symbol, rawTv, resolution = '5', exchange = 'HOSE', source = 'VPS', priceUnit = 'THOUSAND_VND') {
  if (!rawTv || !Array.isArray(rawTv.c) || !Array.isArray(rawTv.t) || rawTv.c.length === 0) {
    return { bars: [], rejected: 0 };
  }
  const mult = priceUnit === 'THOUSAND_VND' ? 1000 : 1;
  const ex = (exchange || 'HOSE').toUpperCase();
  const dedup = new Map();
  let rejected = 0;

  for (let i = 0; i < rawTv.c.length; i++) {
    const tsSec = Number(rawTv.t[i]);
    if (!Number.isFinite(tsSec) || tsSec <= 0) { rejected++; continue; }
    const close = Math.round(Number(rawTv.c[i]) * mult * 100) / 100;
    const open = rawTv.o && rawTv.o[i] != null ? Math.round(Number(rawTv.o[i]) * mult * 100) / 100 : close;
    const high = rawTv.h && rawTv.h[i] != null ? Math.round(Number(rawTv.h[i]) * mult * 100) / 100 : Math.max(open, close);
    const low = rawTv.l && rawTv.l[i] != null ? Math.round(Number(rawTv.l[i]) * mult * 100) / 100 : Math.min(open, close);
    const volume = rawTv.v && rawTv.v[i] != null ? Math.round(Number(rawTv.v[i])) : 0;

    const bar = { open, high, low, close, volume };
    if (!validateBar(bar).valid) { rejected++; continue; }

    const vn = toVnComponents(new Date(tsSec * 1000));
    let barKind = 'OTHER';
    if (vn.hhmm === 1445 && ex !== 'UPCOM') {
      barKind = 'ATC';
    } else if (vn.hhmm >= 900 && vn.hhmm < 915 && ex === 'HOSE') {
      barKind = 'ATO';
    } else if ((ex === 'UPCOM' ? vn.hhmm >= 900 : vn.hhmm >= 915) && vn.hhmm < 1130) {
      barKind = 'CONTINUOUS_AM';
    } else if (vn.hhmm >= 1300 && (ex === 'UPCOM' ? vn.hhmm < 1500 : vn.hhmm < 1430)) {
      barKind = 'CONTINUOUS_PM';
    } else if (ex === 'HNX' && vn.hhmm >= 1445 && vn.hhmm <= 1500) {
      barKind = 'PLO';
    }

    dedup.set(tsSec, {
      symbol,
      exchange: ex,
      resolution: String(resolution),
      timestamp: tsSec,
      dateStr: vn.dateStr,
      timeLabel: vn.timeLabel,
      hhmm: vn.hhmm,
      barKind,
      open,
      high,
      low,
      close,
      volume,
      source,
    });
  }

  return {
    bars: Array.from(dedup.values()).sort((a, b) => a.timestamp - b.timestamp),
    rejected,
  };
}

/**
 * V6.1: Fetch raw intraday history (M5/M15/M1) from an explicit source ('VPS' or 'VNDIRECT').
 */
async function fetchRawIntradayHistory(symbol, resolution = '5', lookbackDays = 6, exchange = 'HOSE', preferredSource = 'VPS', asOfMs = Date.now(), priceUnit = 'THOUSAND_VND') {
  const toSec = Math.floor(asOfMs / 1000);
  const fromSec = toSec - lookbackDays * 86400;
  const order = preferredSource === 'VNDIRECT'
    ? [
        { name: 'VNDIRECT', url: `${VNDIRECT_CHART_URL}?symbol=${encodeURIComponent(symbol)}&resolution=${resolution}&from=${fromSec}&to=${toSec}` },
        { name: 'VPS', url: `${VPS_HISTORY_URL}?symbol=${encodeURIComponent(symbol)}&resolution=${resolution}&from=${fromSec}&to=${toSec}` },
      ]
    : [
        { name: 'VPS', url: `${VPS_HISTORY_URL}?symbol=${encodeURIComponent(symbol)}&resolution=${resolution}&from=${fromSec}&to=${toSec}` },
        { name: 'VNDIRECT', url: `${VNDIRECT_CHART_URL}?symbol=${encodeURIComponent(symbol)}&resolution=${resolution}&from=${fromSec}&to=${toSec}` },
      ];

  for (const src of order) {
    try {
      const res = await axios.get(src.url, { headers: HEADERS, timeout: 10000 });
      if (res.data && Array.isArray(res.data.c) && res.data.c.length > 0) {
        const parsed = normalizeRawIntradayBars(symbol, res.data, resolution, exchange, src.name, priceUnit);
        if (parsed.bars.length > 0) {
          return { bars: parsed.bars, source: src.name, rejected: parsed.rejected };
        }
      }
    } catch (e) {
      // Fallback sang nguồn tiếp theo
    }
  }
  return { bars: [], source: null, rejected: 0 };
}

/**
 * V6.1: Fetch strictly one named source (used for independent secondary cross-check without self-fallback).
 */
async function fetchRawIntradayFromSingleSource(symbol, resolution = '5', lookbackDays = 6, exchange = 'HOSE', sourceName = 'VNDIRECT', asOfMs = Date.now(), priceUnit = 'THOUSAND_VND') {
  const toSec = Math.floor(asOfMs / 1000);
  const fromSec = toSec - lookbackDays * 86400;
  const url = sourceName === 'VNDIRECT'
    ? `${VNDIRECT_CHART_URL}?symbol=${encodeURIComponent(symbol)}&resolution=${resolution}&from=${fromSec}&to=${toSec}`
    : `${VPS_HISTORY_URL}?symbol=${encodeURIComponent(symbol)}&resolution=${resolution}&from=${fromSec}&to=${toSec}`;
  try {
    const res = await axios.get(url, { headers: HEADERS, timeout: 10000 });
    if (res.data && Array.isArray(res.data.c) && res.data.c.length > 0) {
      const parsed = normalizeRawIntradayBars(symbol, res.data, resolution, exchange, sourceName, priceUnit);
      return { bars: parsed.bars, source: sourceName, rejected: parsed.rejected };
    }
  } catch (e) {
    // caller records missing secondary source
  }
  return { bars: [], source: null, rejected: 0 };
}

/**
 * V6.1: Batch M5 (+ optional independent VNDIRECT cross-check & M15 fallback) for a target session date.
 */
async function fetchM5BatchForSession(symbols = [], exchangeMap = {}, {
  targetDateStr = null,
  lookbackDays = 5,
  crossCheckSymbols = new Set(),
  asOfMs = Date.now(),
  batchSize = 8,
} = {}) {
  const out = new Map();
  if (!Array.isArray(symbols) || symbols.length === 0) return out;

  for (let i = 0; i < symbols.length; i += batchSize) {
    const batch = symbols.slice(i, i + batchSize);
    await Promise.all(batch.map(async (sym) => {
      const ex = exchangeMap[sym] || 'HOSE';
      const primary = await fetchRawIntradayHistory(sym, '5', lookbackDays, ex, 'VPS', asOfMs);
      const dayBars = targetDateStr ? primary.bars.filter(b => b.dateStr === targetDateStr) : primary.bars;
      let m15Bars = [];
      let m15Source = null;
      let secondaryBars = [];
      let secondarySource = null;

      if (dayBars.length === 0) {
        const fb15 = await fetchRawIntradayHistory(sym, '15', lookbackDays, ex, 'VPS', asOfMs);
        m15Bars = targetDateStr ? fb15.bars.filter(b => b.dateStr === targetDateStr) : fb15.bars;
        m15Source = fb15.source;
      } else if (crossCheckSymbols && crossCheckSymbols.has(sym)) {
        const secName = primary.source === 'VPS' ? 'VNDIRECT' : 'VPS';
        const sec = await fetchRawIntradayFromSingleSource(sym, '5', lookbackDays, ex, secName, asOfMs);
        secondaryBars = targetDateStr ? sec.bars.filter(b => b.dateStr === targetDateStr) : sec.bars;
        secondarySource = sec.source;
      }

      out.set(sym, {
        symbol: sym,
        exchange: ex,
        targetDateStr,
        m5Bars: dayBars,
        m5Source: primary.source,
        m5SecondaryBars: secondaryBars,
        m5SecondarySource: secondarySource,
        m15Bars,
        m15Source,
        allM5HistoryBars: primary.bars,
      });
    }));
    if (i + batchSize < symbols.length) await sleep(80);
  }
  return out;
}

module.exports = {
  validateBar,
  normalizeTradingViewBars,
  normalizeRawIntradayBars,
  normalizeVpsQuote,
  aggregateTimeframeBars,
  fetchRealtimeBatch,
  fetchTvHistory,
  fetchRawIntradayHistory,
  fetchRawIntradayFromSingleSource,
  fetchM5BatchForSession,
  loadDailyCache,
  saveDailyCache,
  clearMemoryCaches,
  refreshDailyCache,
  fetchIntraday15mBatch,
  fetchMarketIndicesSnapshot,
};
