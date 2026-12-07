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
const FLOW_CACHE_TTL_MS = 8000;

function resetOrderFlowState(tradingDate = null) {
  _prevSSIState = null;
  _prevVPSOrderbookState = null;
  _lastTradingDate = tradingDate;
  _flowCache = { ts: 0, symbol: null, block: '', ssiFlowInfo: null, vpsOrderbookInfo: null };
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
 * Fetch SSI derivative matched Long/Short (active buy/sell) + optional le-table top prices.
 * Falls back gracefully to null if endpoint is unreachable or blocked.
 */
async function fetchSSIMatchedFlow(symbol) {
  if (!symbol) return null;
  const ssiHeaders = {
    ...HEADERS,
    'Origin': 'https://iboard.ssi.com.vn',
    'Referer': 'https://iboard.ssi.com.vn/',
  };

  let stockSummary = null;
  let lePrices = { topLongPrices: [], topShortPrices: [], leLongVol: 0, leShortVol: 0 };

  const [stockRes, leRes] = await Promise.all([
    axios.get(`https://iboard-query.ssi.com.vn/stock/${encodeURIComponent(symbol)}`, {
      headers: ssiHeaders,
      timeout: 2500,
    }).catch(() => null),
    axios.get(`https://iboard-query.ssi.com.vn/le-table/stock/${encodeURIComponent(symbol)}`, {
      headers: ssiHeaders,
      timeout: 2500,
    }).catch(() => null),
  ]);

  const stockData = stockRes?.data?.data;
  const item = Array.isArray(stockData) ? stockData[0] : stockData;
  if (item) {
    const activeBuy = parseInt(
      item.stockBUVol ?? item.activeBuyVol ?? item.bu ?? item.buyVolume ?? item.matchedBuyVol ?? '0',
      10
    ) || 0;
    const activeSell = parseInt(
      item.stockSDVol ?? item.activeSellVol ?? item.sd ?? item.sellVolume ?? item.matchedSellVol ?? '0',
      10
    ) || 0;
    const totalBidQty = parseInt(item.totalBidQty ?? '0', 10) || 0;
    const totalAskQty = parseInt(item.totalAskQty ?? '0', 10) || 0;

    if (activeBuy > 0 || activeSell > 0 || totalBidQty > 0 || totalAskQty > 0) {
      stockSummary = {
        longVol: activeBuy,
        shortVol: activeSell,
        totalVol: activeBuy + activeSell,
        totalBidQty,
        totalAskQty,
      };
    }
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
      hypothesis = `Khớp chủ động Long đang chiếm ưu thế (${longPct}% vs ${shortPct}%).`;
    } else if (overallDominant === 'SHORT') {
      hypothesis = `Khớp chủ động Short đang chiếm ưu thế (${shortPct}% vs ${longPct}%).`;
    } else {
      hypothesis = 'Cung cầu khớp lệnh đang cân bằng đầu phiên.';
    }
  } else {
    const deltaDiff = deltaLong - deltaShort;
    const minMeaningful = Math.max(50, Math.round((deltaLong + deltaShort) * 0.1));

    if (overallDominant === 'SHORT' && deltaDiff > minMeaningful) {
      hypothesis = `⚠️ Short tổng vẫn chiếm ưu thế (${shortPct}%), nhưng nhịp vừa qua Long khớp thêm ${formatContracts(deltaLong)} > Short ${formatContracts(deltaShort)} → Dấu hiệu đang sideway hấp thụ, CHƯA Short đuổi ngay; đề phòng nhịp Long hồi hoặc kéo rướn quét SL Short!`;
    } else if (overallDominant === 'LONG' && -deltaDiff > minMeaningful) {
      hypothesis = `⚠️ Long tổng vẫn chiếm ưu thế (${longPct}%), nhưng nhịp vừa qua Short khớp thêm ${formatContracts(deltaShort)} > Long ${formatContracts(deltaLong)} → Lực chốt lời/bán chủ động đang tăng, đề phòng nhịp chỉnh hoặc nhúng quét SL Long!`;
    } else if (overallDominant === 'LONG' && deltaDiff > minMeaningful) {
      hypothesis = `🟢 Đồng thuận Long: Cả tổng ngày (${longPct}%) và xung lực mới (+${formatContracts(deltaLong)} Long vs +${formatContracts(deltaShort)} Short) đều nghiêng Long.`;
    } else if (overallDominant === 'SHORT' && -deltaDiff > minMeaningful) {
      hypothesis = `🔴 Đồng thuận Short: Cả tổng ngày (${shortPct}%) và xung lực mới (+${formatContracts(deltaShort)} Short vs +${formatContracts(deltaLong)} Long) đều nghiêng Short.`;
    } else {
      hypothesis = `⚖️ Độ biến thiên Long/Short (+${formatContracts(deltaLong)} / +${formatContracts(deltaShort)}) đang giằng co cân bằng → Thị trường có xu hướng sideway tích lũy.`;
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
      deltaComment = `Kê Long tăng (${formatDeltaContracts(deltaBid)}), kê Short rút bớt (${formatDeltaContracts(deltaAsk)}) → Phe Long đang chủ động kê đỡ giá.`;
    } else if (deltaAsk > 0 && deltaBid < 0) {
      deltaComment = `Kê Short tăng (${formatDeltaContracts(deltaAsk)}), kê Long rút bớt (${formatDeltaContracts(deltaBid)}) → Áp lực kê chặn trên đang gia tăng.`;
    } else if (deltaBid > deltaAsk) {
      deltaComment = `Tốc độ kê thêm bên Long (${formatDeltaContracts(deltaBid)}) vượt trội bên Short (${formatDeltaContracts(deltaAsk)}) → Cầu chờ đang chiếm ưu thế.`;
    } else if (deltaAsk > deltaBid) {
      deltaComment = `Tốc độ kê thêm bên Short (${formatDeltaContracts(deltaAsk)}) vượt trội bên Long (${formatDeltaContracts(deltaBid)}) → Cung chặn đang chiếm ưu thế.`;
    } else {
      deltaComment = `Lượng kê chờ Long/Short biến động cân bằng (${formatDeltaContracts(deltaBid)} / ${formatDeltaContracts(deltaAsk)}).`;
    }
  } else {
    deltaComment = `Tổng kê chờ: ${formatContracts(bidVol)} Long (${bidPct}%) vs ${formatContracts(askVol)} Short (${askPct}%).`;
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

function formatCompactFlowBlock(ssiFlowInfo, vpsOrderbookInfo) {
  if (!ssiFlowInfo && !vpsOrderbookInfo) return '';
  let block = `\n📊 <b>Khớp SSI &amp; Kê VPS:</b>`;
  if (ssiFlowInfo) {
    const deltaPart = ssiFlowInfo.hasDelta
      ? ` (Δ: ${formatDeltaContracts(ssiFlowInfo.deltaLong)} L / ${formatDeltaContracts(ssiFlowInfo.deltaShort)} S)`
      : '';
    block += `\n• 🔥 <b>SSI Khớp (${formatContracts(ssiFlowInfo.totalVol)} HĐ):</b> 🟢 <b>${formatContracts(ssiFlowInfo.longVol)} Long (${ssiFlowInfo.longPct}%)</b> | 🔴 <b>${formatContracts(ssiFlowInfo.shortVol)} Short (${ssiFlowInfo.shortPct}%)</b>${deltaPart}`;
  }
  if (vpsOrderbookInfo) {
    const deltaPart = vpsOrderbookInfo.hasDelta
      ? ` (Δ: ${formatDeltaContracts(vpsOrderbookInfo.deltaBid)} L / ${formatDeltaContracts(vpsOrderbookInfo.deltaAsk)} S)`
      : '';
    block += `\n• 📥 <b>VPS Chờ kê (Tổng sổ lệnh):</b> 🟢 <b>${formatContracts(vpsOrderbookInfo.bidVol)} Long (${vpsOrderbookInfo.bidPct}%)</b> | 🔴 <b>${formatContracts(vpsOrderbookInfo.askVol)} Short (${vpsOrderbookInfo.askPct}%)</b>${deltaPart}`;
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

    const [futuresPrice, m1Data] = await Promise.all([
      options.futuresPrice ? Promise.resolve(options.futuresPrice) : dataFetcher.fetchRealtimeFuturesPrice().catch(() => null),
      options.m1Data ? Promise.resolve(options.m1Data) : Promise.resolve(null),
    ]);

    const symbol = options.symbol || futuresPrice?.symbol || '41I1GC000';
    let rawSsiFlow = await fetchSSIMatchedFlow(symbol).catch(() => null);
    if (!rawSsiFlow && m1Data) {
      rawSsiFlow = estimateMatchedFlowFromCandles(m1Data, futuresPrice?.lot || 0);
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
    const block = formatCompactFlowBlock(ssiFlowInfo, vpsOrderbookInfo);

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

module.exports = {
  parseOrderbookLevel,
  extractVPSOrderbook,
  fetchSSIMatchedFlow,
  estimateMatchedFlowFromCandles,
  analyzeSSIMatchedFlow,
  analyzeVPSOrderbook,
  resetOrderFlowState,
  formatContracts,
  formatDeltaContracts,
  formatTopPriceLevels,
  formatCompactFlowBlock,
  getCompactFlowBlock,
};
