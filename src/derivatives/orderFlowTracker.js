/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║   📊 VN30F — SSI Matched Flow & VPS Orderbook Delta Tracker   ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  1. SSI Matched Flow: Tổng HĐ khớp Long/Short, % và Δ biến    ║
 * ║     thiên giữa các noti + Phỏng đoán hành vi (Sideway, hồi,   ║
 * ║     kéo quét SL).                                             ║
 * ║  2. VPS Resting Orderbook: Tổng HĐ đang kê chờ khớp Long      ║
 * ║     vs Short (từ tổng dư mua/bán g7 trên toàn sổ lệnh) + Δ.   ║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const axios = require('axios');

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Accept': 'application/json',
};

let _prevSSIState = null;
let _prevVPSOrderbookState = null;
let _lastTradingDate = null;
let _flowCache = { ts: 0, symbol: null, block: '', ssiFlowInfo: null, vpsOrderbookInfo: null };
let _ssiHistory = [];
let _vpsHistory = [];
const FLOW_CACHE_TTL_MS = 8000;
const ROLLING_HISTORY_MAX_ITEMS = 180;
const ROLLING_SAMPLE_MIN_GAP_MS = 10000;

function resetOrderFlowState(tradingDate = null) {
  _prevSSIState = null;
  _prevVPSOrderbookState = null;
  _lastTradingDate = tradingDate;
  _flowCache = { ts: 0, symbol: null, block: '', ssiFlowInfo: null, vpsOrderbookInfo: null };
  _ssiHistory = [];
  _vpsHistory = [];
}

function _ensureSameDay(tradingDate) {
  if (tradingDate && _lastTradingDate && _lastTradingDate !== tradingDate) {
    resetOrderFlowState(tradingDate);
  } else if (tradingDate && !_lastTradingDate) {
    _lastTradingDate = tradingDate;
  }
}

/**
 * Parse VPS snapshot level string "price|vol|i" or "price|vol"
 */
function parseOrderbookLevel(raw) {
  if (!raw || typeof raw !== 'string') return { price: 0, vol: 0 };
  const parts = raw.split('|');
  const price = parseFloat(parts[0]) || 0;
  const vol = parseInt(parts[1] || '0', 10) || 0;
  return { price, vol };
}

/**
 * Extract VPS resting Long vs Short from snapshot item.
 * Note: g1..g3 and g4..g6 are only the top 3 best bid/ask steps;
 * g7 ("totalBid|totalAsk|e") carries the full orderbook resting totals shown on the VPS app.
 */
function extractVPSOrderbook(snapshotItem) {
  if (!snapshotItem) return null;
  const bids = [snapshotItem.g1, snapshotItem.g2, snapshotItem.g3].map(parseOrderbookLevel);
  const asks = [snapshotItem.g4, snapshotItem.g5, snapshotItem.g6].map(parseOrderbookLevel);

  const top3BidVol = bids.reduce((sum, l) => sum + l.vol, 0);
  const top3AskVol = asks.reduce((sum, l) => sum + l.vol, 0);

  let totalBidFromBook = 0;
  let totalAskFromBook = 0;
  if (typeof snapshotItem.g7 === 'string' && snapshotItem.g7.includes('|')) {
    const parts = snapshotItem.g7.split('|');
    totalBidFromBook = parseInt(parts[0] || '0', 10) || 0;
    totalAskFromBook = parseInt(parts[1] || '0', 10) || 0;
  }

  const hasTotalDepth = totalBidFromBook > 0 || totalAskFromBook > 0;
  const bidVol = hasTotalDepth ? totalBidFromBook : top3BidVol;
  const askVol = hasTotalDepth ? totalAskFromBook : top3AskVol;
  const totalPending = bidVol + askVol;

  const bidPct = totalPending > 0 ? +((bidVol / totalPending) * 100).toFixed(1) : 50.0;
  const askPct = totalPending > 0 ? +((askVol / totalPending) * 100).toFixed(1) : 50.0;

  return {
    bidVol,
    askVol,
    top3BidVol,
    top3AskVol,
    hasTotalDepth,
    totalPending,
    bidPct,
    askPct,
    bestBid: bids[0]?.price || 0,
    bestAsk: asks[0]?.price || 0,
    bids,
    asks,
  };
}

/**
 * Resolve abstract chart codes like 'VN30F1M' to exchange contract symbols (e.g. '41I1GC000').
 */
async function _resolveFuturesContractSymbol(symbol) {
  if (!symbol || !String(symbol).toUpperCase().startsWith('VN30F')) return symbol;
  try {
    const { resolveActiveContracts } = require('./data/contractResolver');
    const contracts = await resolveActiveContracts();
    if (contracts?.resolved) {
      if (String(symbol).toUpperCase() === 'VN30F2M' && contracts.f2m?.symbol) return contracts.f2m.symbol;
      if (contracts.f1m?.symbol) return contracts.f1m.symbol;
    }
  } catch (e) { /* fallback */ }
  return symbol;
}

function _parseSSIStockItem(item) {
  if (!item) return null;
  const activeBuy = parseInt(
    item.stockBUVol ?? item.activeBuyVol ?? item.bu ?? item.buyVolume ?? item.matchedBuyVol ?? '0',
    10
  ) || 0;
  const activeSell = parseInt(
    item.stockSDVol ?? item.activeSellVol ?? item.sd ?? item.sellVolume ?? item.matchedSellVol ?? '0',
    10
  ) || 0;
  const totalMatchedQty = parseInt(
    item.nmTotalTradedQty ?? item.stockVol ?? item.matchedVol ?? item.totalTradedQty ?? '0',
    10
  ) || (activeBuy + activeSell);
  const totalBidQty = parseInt(item.totalBidQty ?? '0', 10) || 0;
  const totalAskQty = parseInt(item.totalAskQty ?? '0', 10) || 0;

  if (activeBuy > 0 || activeSell > 0 || totalMatchedQty > 0 || totalBidQty > 0 || totalAskQty > 0) {
    return {
      longVol: activeBuy,
      shortVol: activeSell,
      totalVol: activeBuy + activeSell > 0 ? activeBuy + activeSell : totalMatchedQty,
      totalMatchedQty,
      totalBidQty,
      totalAskQty,
    };
  }
  return null;
}

/**
 * Fetch SSI derivative matched Long/Short (active buy/sell) + optional le-table top prices.
 * Auto-resolves VN30F1M -> contract symbol and fails over to /stock/exchange/vnf.
 */
async function fetchSSIMatchedFlow(symbol = 'VN30F1M') {
  const targetSym = await _resolveFuturesContractSymbol(symbol);
  const ssiHeaders = {
    ...HEADERS,
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*',
    'Origin': 'https://iboard.ssi.com.vn',
    'Referer': 'https://iboard.ssi.com.vn/',
  };

  let stockSummary = null;
  let lePrices = { topLongPrices: [], topShortPrices: [], leLongVol: 0, leShortVol: 0 };

  const [stockRes, leRes] = await Promise.all([
    targetSym && !String(targetSym).startsWith('VN30F')
      ? axios.get(`https://iboard-query.ssi.com.vn/stock/${encodeURIComponent(targetSym)}`, {
          headers: ssiHeaders,
          timeout: 4500,
        }).catch(() => null)
      : Promise.resolve(null),
    targetSym && !String(targetSym).startsWith('VN30F')
      ? axios.get(`https://iboard-query.ssi.com.vn/le-table/stock/${encodeURIComponent(targetSym)}`, {
          headers: ssiHeaders,
          timeout: 3500,
        }).catch(() => null)
      : Promise.resolve(null),
  ]);

  const stockData = stockRes?.data?.data;
  stockSummary = _parseSSIStockItem(Array.isArray(stockData) ? stockData[0] : stockData);

  // Failover: query /stock/exchange/vnf and match contract symbol (or nearest active futures by highest volume)
  if (!stockSummary) {
    try {
      const vnfRes = await axios.get('https://iboard-query.ssi.com.vn/stock/exchange/vnf', {
        headers: ssiHeaders,
        timeout: 4500,
      });
      const list = Array.isArray(vnfRes?.data?.data) ? vnfRes.data.data : [];
      if (list.length > 0) {
        const matched = list.find((it) => it.stockSymbol === targetSym)
          || [...list].sort((a, b) => (Number(b.nmTotalTradedQty || 0) - Number(a.nmTotalTradedQty || 0)))[0];
        stockSummary = _parseSSIStockItem(matched);
      }
    } catch (e) { /* fall through */ }
  }

  const leData = leRes?.data?.data;
  const ticks = Array.isArray(leData) ? leData : (Array.isArray(leData?.items) ? leData.items : null);
  if (ticks && ticks.length > 0) {
    let leLongVol = 0;
    let leShortVol = 0;
    const longMap = new Map();
    const shortMap = new Map();

    for (const tick of ticks) {
      const p = Number(tick.matchedPrice ?? tick.price ?? tick.p ?? 0);
      const v = parseInt(tick.matchedVol ?? tick.vol ?? tick.qtty ?? tick.v ?? '0', 10);
      const sideRaw = String(tick.side ?? tick.type ?? tick.bs ?? '').toUpperCase();
      if (p <= 0 || v <= 0) continue;
      const pKey = Number(p.toFixed(1));
      if (sideRaw === 'B' || sideRaw === 'BU' || sideRaw === 'BUY' || sideRaw === 'LONG') {
        leLongVol += v;
        longMap.set(pKey, (longMap.get(pKey) || 0) + v);
      } else if (sideRaw === 'S' || sideRaw === 'SD' || sideRaw === 'SELL' || sideRaw === 'SHORT') {
        leShortVol += v;
        shortMap.set(pKey, (shortMap.get(pKey) || 0) + v);
      }
    }
    const toTop3 = (m) => Array.from(m.entries())
      .map(([price, vol]) => ({ price, vol }))
      .sort((a, b) => b.vol - a.vol)
      .slice(0, 3);
    lePrices = {
      topLongPrices: toTop3(longMap),
      topShortPrices: toTop3(shortMap),
      leLongVol,
      leShortVol,
    };
  }

  if (stockSummary && (stockSummary.longVol > 0 || stockSummary.shortVol > 0)) {
    return {
      longVol: stockSummary.longVol,
      shortVol: stockSummary.shortVol,
      totalVol: stockSummary.totalVol,
      totalMatchedQty: stockSummary.totalMatchedQty,
      totalBidQty: stockSummary.totalBidQty,
      totalAskQty: stockSummary.totalAskQty,
      topLongPrices: lePrices.topLongPrices,
      topShortPrices: lePrices.topShortPrices,
      isEstimatedPrices: false,
      source: 'SSI_IBOARD',
    };
  }

  if (lePrices.leLongVol > 0 || lePrices.leShortVol > 0) {
    return {
      longVol: lePrices.leLongVol,
      shortVol: lePrices.leShortVol,
      totalVol: lePrices.leLongVol + lePrices.leShortVol,
      totalMatchedQty: stockSummary?.totalMatchedQty || (lePrices.leLongVol + lePrices.leShortVol),
      totalBidQty: stockSummary?.totalBidQty || 0,
      totalAskQty: stockSummary?.totalAskQty || 0,
      topLongPrices: lePrices.topLongPrices,
      topShortPrices: lePrices.topShortPrices,
      isEstimatedPrices: false,
      source: 'SSI_IBOARD',
    };
  }

  return null;
}

/**
 * Estimate matched Long/Short volume from intraday 1m candles scaled to exchange lot.
 */
function estimateMatchedFlowFromCandles(m1Data, totalLot) {
  if (!m1Data || !Array.isArray(m1Data.c) || m1Data.c.length === 0) {
    return null;
  }

  const c = m1Data.c;
  const o = m1Data.o || c;
  const h = m1Data.h || c;
  const l = m1Data.l || c;
  const v = m1Data.v || [];
  const t = m1Data.t || [];

  // Chỉ lấy các nến của phiên giao dịch gần nhất (tránh trộn nến hôm qua)
  let startIdx = 0;
  if (t.length === c.length && t.length > 0) {
    const toVnDate = (tsSec) => new Date(tsSec * 1000).toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
    const latestDay = toVnDate(t[t.length - 1]);
    for (let i = t.length - 1; i >= 0; i--) {
      if (toVnDate(t[i]) !== latestDay) {
        startIdx = i + 1;
        break;
      }
    }
  }

  let rawBuy = 0;
  let rawSell = 0;
  const longPriceMap = new Map();
  const shortPriceMap = new Map();

  for (let i = startIdx; i < c.length; i++) {
    const vol = Number(v[i] || 0);
    if (vol <= 0) continue;
    const close = Number(c[i]);
    const open = Number(o[i] ?? close);
    const high = Number(h[i] ?? Math.max(open, close));
    const low = Number(l[i] ?? Math.min(open, close));
    const prev = i > 0 ? Number(c[i - 1]) : open;

    // Phân bổ áp lực Mua/Bán trong nến 1p theo vị trí đóng cửa trong biên độ (tránh gán 100%/0%)
    const range = high - low;
    let buyRatio = 0.5;
    if (range > 0) {
      const closePos = (close - low) / range; // 0..1
      const bodyBias = close > open ? 0.08 : close < open ? -0.08 : 0;
      buyRatio = Math.max(0.15, Math.min(0.85, 0.5 + (closePos - 0.5) * 0.5 + bodyBias));
    } else if (close > prev) {
      buyRatio = 0.65;
    } else if (close < prev) {
      buyRatio = 0.35;
    }

    const barBuy = vol * buyRatio;
    const barSell = vol * (1 - buyRatio);
    rawBuy += barBuy;
    rawSell += barSell;

    const pKey = Number(close.toFixed(1));
    longPriceMap.set(pKey, (longPriceMap.get(pKey) || 0) + barBuy);
    shortPriceMap.set(pKey, (shortPriceMap.get(pKey) || 0) + barSell);
  }

  const rawTotal = rawBuy + rawSell;
  if (rawTotal <= 0) return null;

  const targetTotal = totalLot > 0 ? totalLot : Math.round(rawTotal);
  const scale = targetTotal / rawTotal;
  const longVol = Math.round(rawBuy * scale);
  const shortVol = Math.max(0, targetTotal - longVol);

  const toTop3 = (m) => Array.from(m.entries())
    .map(([price, rawVol]) => ({ price, vol: Math.round(rawVol * scale) }))
    .filter((item) => item.vol > 0)
    .sort((a, b) => b.vol - a.vol)
    .slice(0, 3);

  return {
    longVol,
    shortVol,
    totalVol: targetTotal,
    topLongPrices: toTop3(longPriceMap),
    topShortPrices: toTop3(shortPriceMap),
    isEstimatedPrices: true,
    source: 'INTRADAY_TICK_FLOW',
  };
}

function formatContracts(n) {
  const abs = Math.abs(n);
  if (abs >= 1000) {
    return `${(n / 1000).toFixed(2)}k`;
  }
  return `${Math.round(n)}`;
}

function formatDeltaContracts(delta) {
  const sign = delta > 0 ? '+' : delta < 0 ? '-' : '';
  return `${sign}${formatContracts(Math.abs(delta))}`;
}

/**
 * Analyze SSI matched flow + delta vs previous notification and infer market behavior.
 */
function analyzeSSIMatchedFlow(currentFlow, timeLabel, tradingDate = null) {
  _ensureSameDay(tradingDate);
  if (!currentFlow || currentFlow.totalVol <= 0) return null;

  const { longVol, shortVol, totalVol, topLongPrices = [], topShortPrices = [], isEstimatedPrices = false, source } = currentFlow;
  const longPct = +((longVol / totalVol) * 100).toFixed(1);
  const shortPct = +((shortVol / totalVol) * 100).toFixed(1);
  const overallDominant = longVol > shortVol ? 'LONG' : shortVol > longVol ? 'SHORT' : 'BALANCED';

  let deltaLong = 0;
  let deltaShort = 0;
  let prevTimeLabel = null;
  let hasDelta = false;

  if (_prevSSIState && totalVol >= _prevSSIState.totalVol) {
    deltaLong = longVol - _prevSSIState.longVol;
    deltaShort = shortVol - _prevSSIState.shortVol;
    prevTimeLabel = _prevSSIState.timeLabel;
    hasDelta = true;
  }

  _prevSSIState = {
    longVol,
    shortVol,
    totalVol,
    timeLabel,
  };

  let hypothesis = '';
  if (!hasDelta) {
    if (overallDominant === 'LONG') {
      hypothesis = `Khớp Long ưu thế (${longPct}% vs ${shortPct}%)`;
    } else if (overallDominant === 'SHORT') {
      hypothesis = `Khớp Short ưu thế (${shortPct}% vs ${longPct}%)`;
    } else {
      hypothesis = `Khớp Long/Short cân bằng (${longPct}% / ${shortPct}%)`;
    }
  } else {
    const deltaDiff = deltaLong - deltaShort;
    const minMeaningful = Math.max(50, Math.round((deltaLong + deltaShort) * 0.08));

    if (overallDominant === 'SHORT' && deltaDiff > minMeaningful) {
      hypothesis = `Sideway hấp thụ (+${formatContracts(deltaLong)} L vs +${formatContracts(deltaShort)} S) — CHƯA Short đuổi ngay`;
    } else if (overallDominant === 'LONG' && -deltaDiff > minMeaningful) {
      hypothesis = `Hấp thụ cung (+${formatContracts(deltaShort)} S vs +${formatContracts(deltaLong)} L) — Chưa Long đuổi ngay`;
    } else if (deltaLong > deltaShort) {
      hypothesis = `Cầu chủ động tăng (+${formatContracts(deltaLong)} L vs +${formatContracts(deltaShort)} S)`;
    } else if (deltaShort > deltaLong) {
      hypothesis = `Cung chủ động tăng (+${formatContracts(deltaShort)} S vs +${formatContracts(deltaLong)} L)`;
    } else {
      hypothesis = `Khớp cân bằng (+${formatContracts(deltaLong)} L / +${formatContracts(deltaShort)} S)`;
    }
  }

  return {
    longVol,
    shortVol,
    totalVol,
    longPct,
    shortPct,
    overallDominant,
    hasDelta,
    deltaLong,
    deltaShort,
    prevTimeLabel,
    timeLabel,
    topLongPrices,
    topShortPrices,
    isEstimatedPrices,
    hypothesis,
    source,
  };
}

/**
 * Analyze VPS resting orderbook (pending Long/Short) + delta vs previous notification.
 */
function analyzeVPSOrderbook(orderbook, timeLabel, tradingDate = null) {
  _ensureSameDay(tradingDate);
  if (!orderbook || orderbook.totalPending <= 0) return null;

  const {
    bidVol,
    askVol,
    totalPending,
    bidPct,
    askPct,
    bestBid,
    bestAsk,
    hasTotalDepth = false,
  } = orderbook;

  let deltaBid = 0;
  let deltaAsk = 0;
  let prevBidVol = null;
  let prevAskVol = null;
  let prevTimeLabel = null;
  let hasDelta = false;

  if (_prevVPSOrderbookState) {
    deltaBid = bidVol - _prevVPSOrderbookState.bidVol;
    deltaAsk = askVol - _prevVPSOrderbookState.askVol;
    prevBidVol = _prevVPSOrderbookState.bidVol;
    prevAskVol = _prevVPSOrderbookState.askVol;
    prevTimeLabel = _prevVPSOrderbookState.timeLabel;
    hasDelta = true;
  }

  _prevVPSOrderbookState = {
    bidVol,
    askVol,
    timeLabel,
  };

  let dominantSide = bidVol > askVol ? 'LONG (Kê Mua)' : askVol > bidVol ? 'SHORT (Kê Bán)' : 'CÂN BẰNG';
  let deltaComment = '';

  if (hasDelta) {
    if (deltaBid > 0 && deltaAsk < 0) {
      deltaComment = `Kê Long tăng (${formatDeltaContracts(deltaBid)}), Kê Short giảm (${formatDeltaContracts(deltaAsk)})`;
    } else if (deltaAsk > 0 && deltaBid < 0) {
      deltaComment = `Kê Short tăng (${formatDeltaContracts(deltaAsk)}), Kê Long giảm (${formatDeltaContracts(deltaBid)})`;
    } else if (deltaBid > deltaAsk) {
      deltaComment = `Kê Long tăng nhanh hơn Short (${formatDeltaContracts(deltaBid)} vs ${formatDeltaContracts(deltaAsk)})`;
    } else if (deltaAsk > deltaBid) {
      deltaComment = `Kê Short tăng nhanh hơn Long (${formatDeltaContracts(deltaAsk)} vs ${formatDeltaContracts(deltaBid)})`;
    } else {
      deltaComment = `Kê Long/Short cân bằng (${formatDeltaContracts(deltaBid)} / ${formatDeltaContracts(deltaAsk)})`;
    }
  } else {
    deltaComment = `Tổng kê: ${formatContracts(bidVol)} L (${bidPct}%) / ${formatContracts(askVol)} S (${askPct}%)`;
  }

  return {
    bidVol,
    askVol,
    totalPending,
    bidPct,
    askPct,
    bestBid,
    bestAsk,
    hasTotalDepth,
    dominantSide,
    hasDelta,
    deltaBid,
    deltaAsk,
    prevBidVol,
    prevAskVol,
    prevTimeLabel,
    timeLabel,
    deltaComment,
  };
}

function formatCompactFlowBlock(ssiFlowInfo, vpsOrderbookInfo, extra = {}) {
  const vpsMatchedLot = extra?.vpsMatchedLot || 0;
  if (!ssiFlowInfo && !vpsOrderbookInfo && vpsMatchedLot <= 0) return '';
  let block = `\n📊 <b>Khớp SSI &amp; Kê VPS:</b>`;
  if (ssiFlowInfo) {
    const srcLabel = ssiFlowInfo.source === 'INTRADAY_TICK_FLOW' ? 'SSI/Ước Khớp' : 'SSI Khớp';
    const deltaPart = ssiFlowInfo.hasDelta
      ? ` (Δ ${formatDeltaContracts(ssiFlowInfo.deltaLong)} L / ${formatDeltaContracts(ssiFlowInfo.deltaShort)} S)`
      : '';
    block += `\n• 🔥 <b>${srcLabel} (${formatContracts(ssiFlowInfo.totalVol)} HĐ):</b> 🟢 <b>${formatContracts(ssiFlowInfo.longVol)} Long (${ssiFlowInfo.longPct}%)</b> | 🔴 <b>${formatContracts(ssiFlowInfo.shortVol)} Short (${ssiFlowInfo.shortPct}%)</b>${deltaPart}`;
  } else if (vpsMatchedLot > 0) {
    block += `\n• 🔥 <b>KL đã khớp (VPS):</b> <b>${formatContracts(vpsMatchedLot)} HĐ</b>`;
  }
  if (vpsOrderbookInfo) {
    const deltaPart = vpsOrderbookInfo.hasDelta
      ? ` (Δ ${formatDeltaContracts(vpsOrderbookInfo.deltaBid)} L / ${formatDeltaContracts(vpsOrderbookInfo.deltaAsk)} S)`
      : '';
    const vpsLotTag = ssiFlowInfo && vpsMatchedLot > 0 ? ` | Khớp VPS: <b>${formatContracts(vpsMatchedLot)} HĐ</b>` : '';
    block += `\n• 📥 <b>VPS Chờ kê (Tổng sổ lệnh):</b> 🟢 <b>${formatContracts(vpsOrderbookInfo.bidVol)} Long (${vpsOrderbookInfo.bidPct}%)</b> | 🔴 <b>${formatContracts(vpsOrderbookInfo.askVol)} Short (${vpsOrderbookInfo.askPct}%)</b>${deltaPart}${vpsLotTag}`;
  }
  return block;
}

async function getCompactFlowBlock(options = {}) {
  const now = Date.now();
  if (!options.forceRefresh && _flowCache.ts && (now - _flowCache.ts) < FLOW_CACHE_TTL_MS) {
    return _flowCache.block;
  }

  try {
    const dataFetcher = require('./dataFetcher');
    const vnTime = dataFetcher.getVnTime();
    const todayStr = `${vnTime.getDate()}/${vnTime.getMonth() + 1}/${vnTime.getFullYear()}`;
    const hh = String(vnTime.getHours()).padStart(2, '0');
    const mm = String(vnTime.getMinutes()).padStart(2, '0');
    const timeLabel = `${hh}:${mm}`;

    const futuresPrice = options.futuresPrice
      ? options.futuresPrice
      : await dataFetcher.fetchRealtimeFuturesPrice().catch(() => null);

    const symbol = options.symbol || futuresPrice?.symbol || 'VN30F1M';
    let rawSsiFlow = await fetchSSIMatchedFlow(symbol).catch(() => null);
    let totalMatchedLot = futuresPrice?.lot || 0;

    if (!rawSsiFlow) {
      const m1Data = options.m1Data
        ? options.m1Data
        : await dataFetcher.fetchIntraday1m('VN30F1M').catch(() => null);
      if (totalMatchedLot <= 0) {
        const oi = await dataFetcher.fetchDerivativesOIData().catch(() => null);
        totalMatchedLot = oi?.f1mVolume || oi?.totalVolume || 0;
      }
      if (m1Data) {
        rawSsiFlow = estimateMatchedFlowFromCandles(m1Data, totalMatchedLot);
      }
    } else if (totalMatchedLot <= 0 && rawSsiFlow.totalMatchedQty > 0) {
      totalMatchedLot = rawSsiFlow.totalMatchedQty;
    }

    let orderbook = futuresPrice?.orderbook || null;
    if ((!orderbook || !orderbook.hasTotalDepth) && rawSsiFlow && (rawSsiFlow.totalBidQty > 0 || rawSsiFlow.totalAskQty > 0)) {
      const bidVol = rawSsiFlow.totalBidQty;
      const askVol = rawSsiFlow.totalAskQty;
      const totalPending = bidVol + askVol;
      orderbook = {
        ...(orderbook || {}),
        bidVol,
        askVol,
        totalPending,
        bidPct: totalPending > 0 ? +((bidVol / totalPending) * 100).toFixed(1) : 50.0,
        askPct: totalPending > 0 ? +((askVol / totalPending) * 100).toFixed(1) : 50.0,
        hasTotalDepth: true,
      };
    }

    const ssiFlowInfo = analyzeSSIMatchedFlow(rawSsiFlow, timeLabel, todayStr);
    const vpsOrderbookInfo = analyzeVPSOrderbook(orderbook, timeLabel, todayStr);
    const block = formatCompactFlowBlock(ssiFlowInfo, vpsOrderbookInfo, { vpsMatchedLot: totalMatchedLot });

    _flowCache = { ts: now, symbol, block, ssiFlowInfo, vpsOrderbookInfo };
    return block;
  } catch (e) {
    return '';
  }
}

function formatTopPriceLevels(levels) {
  if (!Array.isArray(levels) || levels.length === 0) return 'Chưa có';
  return levels
    .map((l) => `${Number(l.price).toFixed(1)} (${formatContracts(l.vol)} HĐ)`)
    .join(' | ');
}

function _findHistoryAnchor(history, nowMs, windowMs) {
  if (!Array.isArray(history) || history.length < 2) return null;
  const targetTs = nowMs - windowMs;
  // Find latest snapshot at or before targetTs; if history spans less than windowMs, use oldest when >= 45% window elapsed
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].ts <= targetTs) return history[i];
  }
  const oldest = history[0];
  if (oldest && (nowMs - oldest.ts) >= Math.min(windowMs * 0.45, 35000)) {
    return oldest;
  }
  return null;
}

/**
 * Rolling 1p / 3p / 5p SSI Matched % Delta & VPS Pre-Queue Tracker.
 * Detects real-time shifts like Long 54% -> 52% (Short 46% -> 48%) within 1 minute even when
 * cumulative morning totals are still biased the opposite way.
 */
function recordAndAnalyzeRealtimeFlow({
  rawSsiFlow = null,
  orderbook = null,
  m1Data = null,
  totalLot = 0,
  nowMs = Date.now(),
  timeLabel = null,
  tradingDate = null,
} = {}) {
  _ensureSameDay(tradingDate);
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const effectiveFlow = (rawSsiFlow && (Number(rawSsiFlow.longVol || 0) + Number(rawSsiFlow.shortVol || 0)) > 0)
    ? rawSsiFlow
    : (m1Data ? estimateMatchedFlowFromCandles(m1Data, totalLot) : null);

  let ssiMetrics = null;
  if (effectiveFlow && Number(effectiveFlow.totalVol || 0) > 0) {
    const longVol = Number(effectiveFlow.longVol || 0);
    const shortVol = Number(effectiveFlow.shortVol || 0);
    const totalVol = Math.max(1, Number(effectiveFlow.totalVol || (longVol + shortVol)));
    const longPct = +((longVol / totalVol) * 100).toFixed(2);
    const shortPct = +((shortVol / totalVol) * 100).toFixed(2);
    const overallDominant = longVol > shortVol ? 'LONG' : shortVol > longVol ? 'SHORT' : 'BALANCED';

    const lastSnap = _ssiHistory.length > 0 ? _ssiHistory[_ssiHistory.length - 1] : null;
    const isNewDayReset = Boolean(lastSnap && totalVol < lastSnap.totalVol);
    if (isNewDayReset) {
      _ssiHistory = [];
    }
    const shouldPush = !lastSnap || isNewDayReset || (ts - lastSnap.ts >= ROLLING_SAMPLE_MIN_GAP_MS) || totalVol > lastSnap.totalVol;
    if (shouldPush) {
      _ssiHistory.push({ ts, longVol, shortVol, totalVol, longPct, shortPct, timeLabel });
      if (_ssiHistory.length > ROLLING_HISTORY_MAX_ITEMS) {
        _ssiHistory = _ssiHistory.slice(-ROLLING_HISTORY_MAX_ITEMS);
      }
    }

    const computeWindow = (windowMs) => {
      const anchor = _findHistoryAnchor(_ssiHistory, ts, windowMs);
      if (!anchor) {
        return {
          hasData: false,
          longPctShift: 0,
          shortPctShift: 0,
          deltaLong: 0,
          deltaShort: 0,
          windowVol: 0,
          windowLongPct: 50,
          elapsedSec: 0,
        };
      }
      const deltaLong = Math.max(0, longVol - anchor.longVol);
      const deltaShort = Math.max(0, shortVol - anchor.shortVol);
      const windowVol = deltaLong + deltaShort;
      return {
        hasData: true,
        longPctShift: +(longPct - anchor.longPct).toFixed(2),
        shortPctShift: +(shortPct - anchor.shortPct).toFixed(2),
        deltaLong,
        deltaShort,
        windowVol,
        windowLongPct: windowVol > 0 ? +((deltaLong / windowVol) * 100).toFixed(1) : 50,
        elapsedSec: Math.round((ts - anchor.ts) / 1000),
      };
    };

    const w1m = computeWindow(60 * 1000);
    const w3m = computeWindow(180 * 1000);
    const w5m = computeWindow(300 * 1000);

    let ssiImpulse = 'NEUTRAL';
    const demandSurging = (
      (w1m.hasData && w1m.longPctShift >= 0.35) ||
      (w3m.hasData && w3m.longPctShift >= 0.60) ||
      (w1m.hasData && w1m.windowVol >= 300 && w1m.windowLongPct >= 58) ||
      (w3m.hasData && w3m.windowVol >= 900 && w3m.windowLongPct >= 57)
    );
    const supplySurging = (
      (w1m.hasData && w1m.shortPctShift >= 0.35) ||
      (w3m.hasData && w3m.shortPctShift >= 0.60) ||
      (w1m.hasData && w1m.windowVol >= 300 && w1m.windowLongPct <= 42) ||
      (w3m.hasData && w3m.windowVol >= 900 && w3m.windowLongPct <= 43)
    );

    if (demandSurging && !supplySurging) ssiImpulse = 'DEMAND_SURGING';
    else if (supplySurging && !demandSurging) ssiImpulse = 'SUPPLY_SURGING';
    else if (demandSurging && supplySurging) {
      // Break tie by latest 1m shift
      if (w1m.longPctShift > w1m.shortPctShift) ssiImpulse = 'DEMAND_SURGING';
      else if (w1m.shortPctShift > w1m.longPctShift) ssiImpulse = 'SUPPLY_SURGING';
    }

    ssiMetrics = {
      source: effectiveFlow.source || 'SSI_IBOARD',
      longVol,
      shortVol,
      totalVol,
      longPct: +longPct.toFixed(1),
      shortPct: +shortPct.toFixed(1),
      overallDominant,
      longPctShift1m: w1m.longPctShift,
      shortPctShift1m: w1m.shortPctShift,
      deltaLong1m: w1m.deltaLong,
      deltaShort1m: w1m.deltaShort,
      windowVol1m: w1m.windowVol,
      windowLongPct1m: w1m.windowLongPct,
      longPctShift3m: w3m.longPctShift,
      shortPctShift3m: w3m.shortPctShift,
      deltaLong3m: w3m.deltaLong,
      deltaShort3m: w3m.deltaShort,
      windowVol3m: w3m.windowVol,
      windowLongPct3m: w3m.windowLongPct,
      longPctShift5m: w5m.longPctShift,
      shortPctShift5m: w5m.shortPctShift,
      windowVol5m: w5m.windowVol,
      windowLongPct5m: w5m.windowLongPct,
      ssiImpulse,
      timeLabel,
    };
  }

  let effectiveBook = orderbook || null;
  if ((!effectiveBook || !effectiveBook.hasTotalDepth) && rawSsiFlow && (Number(rawSsiFlow.totalBidQty || 0) > 0 || Number(rawSsiFlow.totalAskQty || 0) > 0)) {
    const bidVol = Number(rawSsiFlow.totalBidQty || 0);
    const askVol = Number(rawSsiFlow.totalAskQty || 0);
    const totalPending = bidVol + askVol;
    effectiveBook = {
      ...(effectiveBook || {}),
      bidVol,
      askVol,
      totalPending,
      bidPct: totalPending > 0 ? +((bidVol / totalPending) * 100).toFixed(1) : 50.0,
      askPct: totalPending > 0 ? +((askVol / totalPending) * 100).toFixed(1) : 50.0,
      hasTotalDepth: true,
    };
  }

  let vpsMetrics = null;
  if (effectiveBook && Number(effectiveBook.totalPending || 0) > 0) {
    const bidVol = Number(effectiveBook.bidVol || 0);
    const askVol = Number(effectiveBook.askVol || 0);
    const totalPending = Math.max(1, bidVol + askVol);
    const bidPct = Number.isFinite(Number(effectiveBook.bidPct)) ? Number(effectiveBook.bidPct) : +((bidVol / totalPending) * 100).toFixed(1);
    const askPct = Number.isFinite(Number(effectiveBook.askPct)) ? Number(effectiveBook.askPct) : +((askVol / totalPending) * 100).toFixed(1);

    const lastVps = _vpsHistory.length > 0 ? _vpsHistory[_vpsHistory.length - 1] : null;
    if (!lastVps || (ts - lastVps.ts >= ROLLING_SAMPLE_MIN_GAP_MS) || bidVol !== lastVps.bidVol || askVol !== lastVps.askVol) {
      _vpsHistory.push({ ts, bidVol, askVol, bidPct, askPct, timeLabel });
      if (_vpsHistory.length > ROLLING_HISTORY_MAX_ITEMS) {
        _vpsHistory = _vpsHistory.slice(-ROLLING_HISTORY_MAX_ITEMS);
      }
    }

    const vpsAnchor1m = _findHistoryAnchor(_vpsHistory, ts, 60 * 1000);
    const deltaBid1m = vpsAnchor1m ? (bidVol - vpsAnchor1m.bidVol) : 0;
    const deltaAsk1m = vpsAnchor1m ? (askVol - vpsAnchor1m.askVol) : 0;
    const bidPctShift1m = vpsAnchor1m ? +(bidPct - vpsAnchor1m.bidPct).toFixed(2) : 0;

    let queueBias = 'BALANCED';
    if (bidPct >= 56 || ((deltaBid1m - deltaAsk1m) >= 250 && bidPct >= 51)) {
      queueBias = 'BID_SUPPORT_QUEUED';
    } else if (askPct >= 56 || ((deltaAsk1m - deltaBid1m) >= 250 && askPct >= 51)) {
      queueBias = 'ASK_PRESSURE_QUEUED';
    }

    vpsMetrics = {
      bidVol,
      askVol,
      totalPending: bidVol + askVol,
      bidPct,
      askPct,
      top3BidVol: Number(effectiveBook.top3BidVol || 0),
      top3AskVol: Number(effectiveBook.top3AskVol || 0),
      deltaBid1m,
      deltaAsk1m,
      bidPctShift1m,
      queueBias,
      hasTotalDepth: Boolean(effectiveBook.hasTotalDepth),
      timeLabel,
    };
  }

  let flowRegime = 'NEUTRAL';
  if (
    ssiMetrics?.ssiImpulse === 'DEMAND_SURGING' ||
    (vpsMetrics?.queueBias === 'BID_SUPPORT_QUEUED' && ssiMetrics && ssiMetrics.windowLongPct1m >= 54)
  ) {
    flowRegime = 'STRONG_DEMAND_INFLOW';
  } else if (
    ssiMetrics?.ssiImpulse === 'SUPPLY_SURGING' ||
    (vpsMetrics?.queueBias === 'ASK_PRESSURE_QUEUED' && ssiMetrics && ssiMetrics.windowLongPct1m <= 46)
  ) {
    flowRegime = 'STRONG_SUPPLY_OUTFLOW';
  }

  return {
    ts,
    timeLabel,
    ssiMetrics,
    vpsMetrics,
    flowRegime,
  };
}

module.exports = {
  parseOrderbookLevel,
  extractVPSOrderbook,
  fetchSSIMatchedFlow,
  estimateMatchedFlowFromCandles,
  analyzeSSIMatchedFlow,
  analyzeVPSOrderbook,
  recordAndAnalyzeRealtimeFlow,
  resetOrderFlowState,
  formatContracts,
  formatDeltaContracts,
  formatTopPriceLevels,
  formatCompactFlowBlock,
  getCompactFlowBlock,
};
