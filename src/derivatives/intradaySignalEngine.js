/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║   ⚡ VN30F v9.0 — Radar Cung Cầu & Bản Đồ Fibonacci Realtime ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  Bản đồ Cung Cầu Realtime + Kẻ Fibonacci Động Đa Khung        ║
 * ║  • Xác định các mức Fibo giá có khả năng cao sắp quét tới     ║
 * ║  • Cảnh báo vùng Sideway / Tụ tập đám đông (Tránh bẫy 50/50) ║
 * ║  • Đọc VSA Volume vs Nến:                                    ║
 * ║    - Đạp thiếu Vol / Kiệt bán ➔ Cấm Short đuổi đáy           ║
 * ║    - Kéo cố / Long giả / Bull trap ➔ Cấm đua Long            ║
 * ║    - Nổ Vol liên tiếp phá cản ➔ Sóng thật tiếp diễn          ║
 * ║    - Vùng Quá bán / Quá mua kiệt sức                         ║
 * ║  • Đa khung 15p - 5p - 1p + Smart Money + Thanh khoản sàn    ║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const { config } = require('../config');
const dataFetcher = require('./dataFetcher');
const marketStructure = require('./marketStructure');
const marketContext = require('./marketContext');
const oiEstimator = require('./oiEstimator');
const { fetchMarketLiquidity } = require('../stockService');
const { sendDerivativesMessage } = require('../telegramService');
const fibonacciLiquidityEngine = require('./fibonacciLiquidityEngine');
const orderFlowTracker = require('./orderFlowTracker');

// ─── STATE QUẢN LÝ VÒNG CHẠY ─────────────────────────────────
let _signalCount = 0;
let _lastSignalTime = null;

function resetIntradayState() {
  _signalCount = 0;
  _lastSignalTime = null;
  orderFlowTracker.resetOrderFlowState();
  console.log('   🔄 Radar Cung Cầu & Fibonacci State đã reset');
}

// ─── PHÂN TÍCH THANH KHOẢN VÀ TỐC ĐỘ GIAO DỊCH ────────────────
async function calculateMarketLiquiditySpeed() {
  let liquidity = null;
  try {
    liquidity = await fetchMarketLiquidity();
  } catch (e) {
    console.error('⚠️ Lỗi fetchMarketLiquidity:', e.message);
  }

  const vnTime = dataFetcher.getVnTime();
  const hour = vnTime.getHours();
  const minute = vnTime.getMinutes();

  let elapsedMinutes = 0;
  if (hour < 9) {
    elapsedMinutes = 5;
  } else if (hour === 9) {
    elapsedMinutes = Math.max(5, minute);
  } else if (hour === 10) {
    elapsedMinutes = 60 + minute;
  } else if (hour === 11) {
    elapsedMinutes = 120 + Math.min(30, minute);
  } else if (hour === 12) {
    elapsedMinutes = 150;
  } else if (hour === 13) {
    elapsedMinutes = 150 + minute;
  } else if (hour >= 14) {
    elapsedMinutes = 150 + 60 + Math.min(45, minute);
  }
  elapsedMinutes = Math.max(10, Math.min(255, elapsedMinutes));

  const totalVal = liquidity ? (liquidity.total || 0) : 0;
  const hoseVal = liquidity ? (liquidity.hose || 0) : 0;

  const speed = totalVal > 0 ? +(totalVal / elapsedMinutes).toFixed(1) : 0;
  const totalTradingMinutes = 255;
  const projectedTotal = totalVal > 0 ? Math.round(totalVal * (totalTradingMinutes / elapsedMinutes)) : 0;

  const isLowLiquidity = projectedTotal > 0 ? projectedTotal < 16000 : true;
  const mode = isLowLiquidity ? 'SCALP' : 'TREND';

  return {
    totalVal: Math.round(totalVal),
    hoseVal: Math.round(hoseVal),
    elapsedMinutes,
    speed,
    projectedTotal,
    isLowLiquidity,
    mode,
    modeLabel: isLowLiquidity
      ? '⚠️ THANH KHOẢN THẤP (Dưới 16k tỷ) ➔ ƯU TIÊN ĂN NGẮN SCALP'
      : '🔥 THANH KHOẢN TỐT (Từ 16k tỷ trở lên) ➔ CÓ THỂ GỒNG THEO TREND',
  };
}

// ─── PHÂN TÍCH CẤU TRÚC THỊ TRƯỜNG TỪ NẾN (SWING HIGH/LOW) ─────
function analyzeMarketStructureFromCandles(m5Data, m15Data) {
  if (!m5Data || !m5Data.c || m5Data.c.length < 6) {
    return {
      highLowStructure: 'SIDEWAY',
      structureTag: '⚪ CHƯA RÕ CẤU TRÚC (Thiếu dữ liệu)',
      swingHighDesc: 'Chưa đủ nến',
      swingLowDesc: 'Chưa đủ nến',
      isHigherHighs: false,
      isLowerHighs: false,
      isHigherLows: false,
      isLowerLows: false,
      recentHigh: 0,
      recentLow: 0,
    };
  }

  const closes = m5Data.c;
  const highs = m5Data.h || closes;
  const lows = m5Data.l || closes;
  const len = closes.length;

  const windowSize = Math.min(12, len);
  const recentHighs = highs.slice(-windowSize);
  const recentLows = lows.slice(-windowSize);

  const half = Math.floor(windowSize / 2);
  const firstHalfHigh = Math.max(...recentHighs.slice(0, half));
  const secondHalfHigh = Math.max(...recentHighs.slice(half));
  const firstHalfLow = Math.min(...recentLows.slice(0, half));
  const secondHalfLow = Math.min(...recentLows.slice(half));

  const isHigherHighs = secondHalfHigh > firstHalfHigh + 0.5;
  const isLowerHighs = secondHalfHigh < firstHalfHigh - 0.5;
  const isHigherLows = secondHalfLow > firstHalfLow + 0.5;
  const isLowerLows = secondHalfLow < firstHalfLow - 0.5;

  let swingHighDesc = '';
  if (isHigherHighs) {
    swingHighDesc = `Đỉnh sau (${secondHalfHigh.toFixed(1)}) cao hơn Đỉnh trước (${firstHalfHigh.toFixed(1)}) ➔ NÂNG ĐỈNH`;
  } else if (isLowerHighs) {
    swingHighDesc = `Đỉnh sau (${secondHalfHigh.toFixed(1)}) thấp hơn Đỉnh trước (${firstHalfHigh.toFixed(1)}) ➔ HẠ ĐỈNH`;
  } else {
    swingHighDesc = `Đỉnh ngang bằng (${secondHalfHigh.toFixed(1)} ≈ ${firstHalfHigh.toFixed(1)})`;
  }

  let swingLowDesc = '';
  if (isHigherLows) {
    swingLowDesc = `Đáy sau (${secondHalfLow.toFixed(1)}) cao hơn Đáy trước (${firstHalfLow.toFixed(1)}) ➔ NÂNG ĐÁY`;
  } else if (isLowerLows) {
    swingLowDesc = `Đáy sau (${secondHalfLow.toFixed(1)}) thấp hơn Đáy trước (${firstHalfLow.toFixed(1)}) ➔ HẠ ĐÁY`;
  } else {
    swingLowDesc = `Đáy ngang bằng (${secondHalfLow.toFixed(1)} ≈ ${firstHalfLow.toFixed(1)})`;
  }

  let highLowStructure = 'SIDEWAY';
  let structureTag = '';
  if (isHigherHighs && isHigherLows) {
    highLowStructure = 'UPTREND';
    structureTag = '🟢 NÂNG ĐỈNH + NÂNG ĐÁY (Swing Up) ➔ THUẬN THẾ LONG';
  } else if (isLowerHighs && isLowerLows) {
    highLowStructure = 'DOWNTREND';
    structureTag = '🔴 HẠ ĐỈNH + HẠ ĐÁY (Swing Down) ➔ THUẬN THẾ SHORT';
  } else if (isLowerHighs && isHigherLows) {
    highLowStructure = 'TRIANGLE';
    structureTag = '🟡 HẠ ĐỈNH + NÂNG ĐÁY (Thu hẹp tam giác) ➔ CHỜ BỨT PHÁ';
  } else if (isHigherHighs && isLowerLows) {
    highLowStructure = 'EXPANDING';
    structureTag = '⚠️ NÂNG ĐỈNH + HẠ ĐÁY (Kéo xả 2 đầu) ➔ RỦI RO BẪY CAO';
  } else {
    highLowStructure = 'SIDEWAY';
    structureTag = '⚪ ĐỈNH ĐÁY ĐAN XEN (Sideway giằng co)';
  }

  return {
    highLowStructure,
    structureTag,
    swingHighDesc,
    swingLowDesc,
    isHigherHighs,
    isLowerHighs,
    isHigherLows,
    isLowerLows,
    recentHigh: Math.max(...recentHighs),
    recentLow: Math.min(...recentLows),
    secondHalfHigh,
    secondHalfLow,
  };
}

// ─── MULTI-TIMEFRAME ANALYSIS (15M - 5M - 1M) ────────────────
function analyze15mTimeframe(m15Data) {
  if (!m15Data || !m15Data.c || m15Data.c.length < 5) {
    return { trend: 'UNKNOWN', signal: 'NEUTRAL', confidence: 50, description: '15p chưa đủ nến' };
  }

  const closes = m15Data.c;
  const len = closes.length;
  const ema5 = marketStructure.calculateEMA(closes, 5);
  const ema13 = marketStructure.calculateEMA(closes, 13);
  const last4 = closes.slice(-4);
  const slope = (last4[last4.length - 1] - last4[0]) / Math.max(1, last4.length - 1);

  let trend = 'SIDEWAY';
  let signal = 'NEUTRAL';
  let confidence = 50;
  let description = '';

  if (ema5 && ema13) {
    if (ema5 > ema13 + 0.5 && slope > 0.2) {
      trend = 'UPTREND';
      signal = 'BULLISH';
      confidence = Math.min(90, Math.round(60 + slope * 15));
      description = `15p Uptrend (EMA5 trên EMA13, dốc +${slope.toFixed(2)})`;
    } else if (ema5 < ema13 - 0.5 && slope < -0.2) {
      trend = 'DOWNTREND';
      signal = 'BEARISH';
      confidence = Math.min(90, Math.round(60 + Math.abs(slope) * 15));
      description = `15p Downtrend (EMA5 dưới EMA13, dốc ${slope.toFixed(2)})`;
    } else {
      trend = 'SIDEWAY';
      signal = 'NEUTRAL';
      confidence = 50;
      description = `15p Sideway đi ngang (EMA5 ≈ EMA13)`;
    }
  }

  return { trend, signal, confidence, description, ema5, ema13, slope };
}

function analyze5mTimeframe(m5Data, m15Signal = 'NEUTRAL') {
  if (!m5Data || !m5Data.c || m5Data.c.length < 5) {
    return { signal: 'NEUTRAL', entrySignal: 'NONE', confidence: 50, description: '5p chưa đủ nến', currentPrice: 0 };
  }

  const closes = m5Data.c;
  const opens = m5Data.o || closes;
  const highs = m5Data.h || closes;
  const lows = m5Data.l || closes;
  const volumes = m5Data.v || [];
  const len = closes.length;

  const currentPrice = closes[len - 1];
  const prevPrice = len > 1 ? closes[len - 2] : currentPrice;
  const ema9 = marketStructure.calculateEMA(closes, 9);
  const ema20 = marketStructure.calculateEMA(closes, 20);

  let signal = 'NEUTRAL';
  let entrySignal = 'NONE';
  let confidence = 50;
  let description = '';

  if (ema9 && ema20) {
    if (currentPrice > ema9 && ema9 > ema20) {
      signal = 'BULLISH';
      entrySignal = 'LONG';
      confidence = 75;
      description = `5p Bullish (Giá trên EMA9 &amp; EMA20)`;
    } else if (currentPrice < ema9 && ema9 < ema20) {
      signal = 'BEARISH';
      entrySignal = 'SHORT';
      confidence = 75;
      description = `5p Bearish (Giá dưới EMA9 &amp; EMA20)`;
    } else {
      signal = 'NEUTRAL';
      entrySignal = 'NONE';
      confidence = 50;
      description = `5p Giằng co (Nến kẹp giữa EMA9/EMA20)`;
    }
  }

  return {
    signal,
    entrySignal,
    confidence,
    description,
    currentPrice,
    prevPrice,
    ema9,
    ema20,
  };
}

function analyze1mTimeframe(m1Data, m5EntrySignal = 'NONE') {
  if (!m1Data || !m1Data.c || m1Data.c.length < 5) {
    return { signal: 'NEUTRAL', confidence: 50, description: '1p chưa đủ nến' };
  }

  const closes = m1Data.c;
  const opens = m1Data.o || closes;
  const len = closes.length;
  const last3 = closes.slice(-3);
  const last3Opens = opens.slice(-3);

  let greenCount = 0;
  let redCount = 0;
  for (let i = 0; i < last3.length; i++) {
    if (last3[i] > last3Opens[i]) greenCount++;
    else if (last3[i] < last3Opens[i]) redCount++;
  }

  let signal = 'NEUTRAL';
  let confidence = 50;
  let description = '';

  if (greenCount >= 2) {
    signal = 'BULLISH';
    confidence = 70;
    description = `1p Vi mô: ${greenCount}/3 nến xanh ➔ Xung lực Mua áp đảo`;
  } else if (redCount >= 2) {
    signal = 'BEARISH';
    confidence = 70;
    description = `1p Vi mô: ${redCount}/3 nến đỏ ➔ Xung lực Bán áp đảo`;
  } else {
    signal = 'NEUTRAL';
    confidence = 50;
    description = `1p Vi mô: Nến giằng co phân hóa`;
  }

  return { signal, confidence, description, greenCount, redCount };
}

// ─── FORMAT RADAR NOTIFICATION (FIBONACCI & CUNG CẦU) ─────────
function formatRadarNotification(params) {
  const {
    f1mPrice,
    vn30Price,
    basis,
    fibo,
    sdTargets,
    sidewayInfo,
    vsaAction,
    m15Analysis,
    m5Analysis,
    m1Analysis,
    structureInfo,
    liquidityInfo,
    smartMoneyInfo,
    ssiFlowInfo,
    vpsOrderbookInfo,
    contextInfo,
    signalCount,
    triggerContext,
  } = params;

  const basisVal = basis ? basis.basis : (f1mPrice && vn30Price ? +(f1mPrice - vn30Price).toFixed(1) : 0);
  const basisStr = `${basisVal >= 0 ? '+' : ''}${basisVal}đ`;
  const marketBiasBanner = fibonacciLiquidityEngine.generateMarketBiasBanner(structureInfo, m15Analysis, sidewayInfo, vsaAction);

  let msg = `${marketBiasBanner} | #${signalCount || 1} (${dataFetcher.vnNow()})\n`;
  msg += `📍 <b>F1M: ${f1mPrice?.toFixed(1) || 'N/A'}</b> | VN30: <b>${vn30Price?.toFixed(1) || 'N/A'}</b> | Basis: <b>${basisStr}</b>\n`;

  if (triggerContext && triggerContext.label) {
    msg += `⚡ ${triggerContext.label}\n`;
  }
  if (vsaAction?.headline) {
    msg += `• VSA: ${vsaAction.headline}\n`;
  }

  // ĐA KHUNG
  const m15Emoji = m15Analysis.signal === 'BULLISH' ? '🟢' : m15Analysis.signal === 'BEARISH' ? '🔴' : '🟡';
  const m5Emoji = m5Analysis.signal === 'BULLISH' ? '🟢' : m5Analysis.signal === 'BEARISH' ? '🔴' : '🟡';
  const m1Emoji = m1Analysis.signal === 'BULLISH' ? '🟢' : m1Analysis.signal === 'BEARISH' ? '🔴' : '🟡';
  msg += `📊 <b>Khung:</b> ${m15Emoji} 15p: ${m15Analysis.signal} | ${m5Emoji} 5p: ${m5Analysis.signal} | ${m1Emoji} 1p: ${m1Analysis.signal}`;
  if (structureInfo.structureTag) {
    msg += ` | Swing: <b>${structureInfo.structureTag}</b>`;
  }
  msg += `\n`;

  // SMART MONEY & THANH KHOẢN
  if (smartMoneyInfo) {
    const smSign = smartMoneyInfo.smartMoneyNet >= 0 ? `+${smartMoneyInfo.smartMoneyNet.toLocaleString('vi-VN')}` : smartMoneyInfo.smartMoneyNet.toLocaleString('vi-VN');
    const nnSign = smartMoneyInfo.foreignNet >= 0 ? `+${smartMoneyInfo.foreignNet.toLocaleString('vi-VN')}` : smartMoneyInfo.foreignNet.toLocaleString('vi-VN');
    const tdSign = smartMoneyInfo.effectiveTD >= 0 ? `+${smartMoneyInfo.effectiveTD.toLocaleString('vi-VN')}` : smartMoneyInfo.effectiveTD.toLocaleString('vi-VN');
    msg += `🐋 <b>Smart Money:</b> NN <b>${nnSign} HĐ</b> (${smartMoneyInfo.foreignPct}%) | TD <b>${tdSign} HĐ</b>${smartMoneyInfo.tdIsEstimated ? ' <i>(ước)</i>' : ''} | Hợp lực <b>${smSign} HĐ</b> | Đám đông <b>${smartMoneyInfo.crowdNet >= 0 ? '+' : ''}${smartMoneyInfo.crowdNet.toLocaleString('vi-VN')} HĐ</b>\n`;
  }
  if (liquidityInfo && liquidityInfo.totalVal !== undefined) {
    msg += `💧 <b>TT:</b> <b>${liquidityInfo.totalVal.toLocaleString('vi-VN')} tỷ</b> (${liquidityInfo.speed} tỷ/p | <b>${liquidityInfo.mode}</b>)\n`;
  }

  // KHỚP LỆNH (SSI) & KÊ CHỜ (VPS)
  if (ssiFlowInfo || vpsOrderbookInfo) {
    msg += `📊 <b>KHỚP LỆNH (SSI) & KÊ CHỜ (VPS):</b>\n`;
    if (ssiFlowInfo) {
      const fmtC = orderFlowTracker.formatContracts;
      const fmtD = orderFlowTracker.formatDeltaContracts;
      const srcLabel = ssiFlowInfo.source === 'INTRADAY_TICK_FLOW' ? 'SSI/Ước Khớp' : 'SSI Khớp ngày';
      msg += `  • <b>${srcLabel} (${fmtC(ssiFlowInfo.totalVol)} HĐ):</b> 🟢 <b>${fmtC(ssiFlowInfo.longVol)} L (${ssiFlowInfo.longPct}%)</b> | 🔴 <b>${fmtC(ssiFlowInfo.shortVol)} S (${ssiFlowInfo.shortPct}%)</b>`;
      if (ssiFlowInfo.hasDelta) {
        msg += ` | Δ Long ${fmtD(ssiFlowInfo.deltaLong)} / Short ${fmtD(ssiFlowInfo.deltaShort)}`;
      }
      msg += `\n`;
      if (ssiFlowInfo.topLongPrices?.length || ssiFlowInfo.topShortPrices?.length) {
        const fmtP = orderFlowTracker.formatTopPriceLevels;
        msg += `    └ Top 3 khớp: 🟢 <b>${fmtP(ssiFlowInfo.topLongPrices)}</b> | 🔴 <b>${fmtP(ssiFlowInfo.topShortPrices)}</b>\n`;
      }
    }
    if (vpsOrderbookInfo) {
      const fmtC = orderFlowTracker.formatContracts;
      const fmtD = orderFlowTracker.formatDeltaContracts;
      msg += `  • <b>VPS Kê chờ khớp (Tổng sổ lệnh):</b> 🟢 <b>${fmtC(vpsOrderbookInfo.bidVol)} L (${vpsOrderbookInfo.bidPct}%)</b> | 🔴 <b>${fmtC(vpsOrderbookInfo.askVol)} S (${vpsOrderbookInfo.askPct}%)</b>`;
      if (vpsOrderbookInfo.hasDelta) {
        msg += ` | Δ Long ${fmtD(vpsOrderbookInfo.deltaBid)} / Short ${fmtD(vpsOrderbookInfo.deltaAsk)}`;
      }
      msg += `\n`;
    }
  }

  // FIBO TARGETS
  if (fibo && fibo.isAvailable !== false) {
    const fParts = [`Biên ${fibo.swingLow}–${fibo.swingHigh} (${fibo.range}đ)`, `F50%: <b>${fibo.f500}</b>`];
    if (sdTargets.nextSupplyTarget) fParts.push(`Cung: <b>${sdTargets.nextSupplyTarget.price}</b> (${sdTargets.nextSupplyTarget.dist}đ)`);
    if (sdTargets.nextDemandTarget) fParts.push(`Cầu: <b>${sdTargets.nextDemandTarget.price}</b> (${sdTargets.nextDemandTarget.dist}đ)`);
    msg += `🎯 <b>Fibo:</b> ${fParts.join(' | ')}`;
  }

  return msg.trim();
}

// ─── MASTER INTRADAY CYCLE ────────────────────────────────────
async function runIntradaySignal(triggerContext = null) {
  const startTime = Date.now();
  console.log('\n' + '═'.repeat(55));
  console.log('⚡ RADAR CUNG CẦU & BẢN ĐỒ FIBONACCI — 5p Intraday');
  console.log('═'.repeat(55));

  try {
    _signalCount++;

    // 1. Lấy toàn bộ dữ liệu song song (hoặc nhận injected snapshot/flow cho replay & test — A24, A25, N01)
    const hasInjectedFlow = Boolean(triggerContext && Object.prototype.hasOwnProperty.call(triggerContext, 'rawSsiFlow'));
    const injectedData = triggerContext?.snapshotData || null;

    const [
      m15Data,
      m5Data,
      m1Data,
      futuresPrice,
      vn30Price,
      vnindexPrice,
      oiData,
      liquidityInfo,
      fetchedSsiFlow,
    ] = injectedData
      ? [
          injectedData.m15Data ?? null,
          injectedData.m5Data ?? null,
          injectedData.m1Data ?? null,
          injectedData.futuresPrice ?? null,
          injectedData.vn30Price ?? null,
          injectedData.vnindexPrice ?? null,
          injectedData.oiData ?? null,
          injectedData.liquidityInfo ?? null,
          hasInjectedFlow ? triggerContext.rawSsiFlow : (injectedData.rawSsiFlow ?? null),
        ]
      : await Promise.all([
          dataFetcher.fetchOHLCV('VN30F1M', '15', 3).catch(() => null),
          dataFetcher.fetchIntraday5m('VN30F1M').catch(() => null),
          dataFetcher.fetchIntraday1m('VN30F1M').catch(() => null),
          dataFetcher.fetchRealtimeFuturesPrice().catch(() => null),
          dataFetcher.fetchRealtimeVN30Price().catch(() => null),
          dataFetcher.fetchRealtimeVNINDEXPrice().catch(() => null),
          dataFetcher.fetchDerivativesOIData().catch(() => null),
          calculateMarketLiquiditySpeed().catch(() => null),
          hasInjectedFlow
            ? Promise.resolve(triggerContext.rawSsiFlow)
            : orderFlowTracker.fetchSSIMatchedFlow('VN30F1M').catch(() => null),
        ]);

    const rawSsiFlow = hasInjectedFlow ? (triggerContext.rawSsiFlow ?? null) : (fetchedSsiFlow ?? null);
    const snapshotAsOf = startTime;

    const f1mPrice = (futuresPrice && Number.isFinite(futuresPrice.price) && futuresPrice.price > 0)
      ? futuresPrice.price
      : (m5Data?.c?.length ? m5Data.c[m5Data.c.length - 1] : null);
    const vn30PriceVal = (vn30Price && Number.isFinite(vn30Price.price) && vn30Price.price > 0)
      ? vn30Price.price
      : null;

    // 2. Phân tích Fibonacci & Cung cầu
    const fibo = fibonacciLiquidityEngine.calculateDynamicFibonacci(m5Data, m1Data, f1mPrice);
    const sdTargets = fibonacciLiquidityEngine.mapSupplyDemandTargets(fibo, f1mPrice, m5Data, m1Data, oiData);
    const sidewayInfo = fibonacciLiquidityEngine.detectSidewayCrowdZone(fibo, f1mPrice, m5Data, m1Data);
    const vsaAction = fibonacciLiquidityEngine.analyzeVSAIntradayAction(m5Data, m1Data, f1mPrice, oiData);

    // 3. Phân tích đa khung
    const m15Analysis = analyze15mTimeframe(m15Data);
    const m5Analysis = analyze5mTimeframe(m5Data, m15Analysis.signal);
    const m1Analysis = analyze1mTimeframe(m1Data, m5Analysis.entrySignal);
    const structureInfo = analyzeMarketStructureFromCandles(m5Data, m15Data);

    // 4. Smart Money (A25: null cho dữ liệu thiếu, không dùng mẫu số giả = 1)
    const hasValidOiVolume = Boolean(oiData && Number.isFinite(oiData.totalVolume) && oiData.totalVolume > 0);
    const hasForeignFlow = Boolean(oiData && (Number.isFinite(oiData.foreignBuy) || Number.isFinite(oiData.foreignSell) || Number.isFinite(oiData.foreignNet)));
    const foreignBuy = hasForeignFlow && Number.isFinite(oiData.foreignBuy) ? oiData.foreignBuy : null;
    const foreignSell = hasForeignFlow && Number.isFinite(oiData.foreignSell) ? oiData.foreignSell : null;
    const foreignNet = hasForeignFlow
      ? (Number.isFinite(oiData.foreignNet) ? oiData.foreignNet : ((foreignBuy || 0) - (foreignSell || 0)))
      : null;

    const vnTime = dataFetcher.getVnTime();
    const todayStr = `${vnTime.getDate()}/${vnTime.getMonth() + 1}/${vnTime.getFullYear()}`;
    const foreignStore = oiEstimator.loadForeignOIData ? oiEstimator.loadForeignOIData() : { history: [] };
    const existingToday = (foreignStore.history || []).find(h => h.date === todayStr);
    const tuDoanhNet = existingToday ? (existingToday.tuDoanhOvernight || 0) : 0;
    const tdEst = oiEstimator.estimateTuDoanh(foreignNet || 0, tuDoanhNet);
    const effectiveTD = hasForeignFlow ? (tuDoanhNet !== 0 ? tuDoanhNet : tdEst.value) : null;
    const smartMoneyNet = hasForeignFlow && effectiveTD !== null ? (foreignNet + effectiveTD) : null;
    const crowdNet = smartMoneyNet !== null ? -smartMoneyNet : null;

    const smartMoneyInfo = {
      asOf: oiData?.asOf || snapshotAsOf,
      source: hasForeignFlow ? 'OI_FOREIGN_FEED' : 'UNAVAILABLE',
      quality: hasForeignFlow && hasValidOiVolume ? 'ESTIMATED_INTRADAY' : 'UNAVAILABLE',
      foreignBuy: foreignBuy ?? 0,
      foreignSell: foreignSell ?? 0,
      foreignNet: foreignNet ?? 0,
      effectiveTD: effectiveTD ?? 0,
      tdIsEstimated: Boolean(tdEst.isEstimated),
      smartMoneyNet: smartMoneyNet ?? 0,
      crowdNet: crowdNet ?? 0,
      foreignPct: hasValidOiVolume && foreignNet !== null ? ((Math.abs(foreignNet) / oiData.totalVolume) * 100).toFixed(1) : null,
      tdPct: hasValidOiVolume && effectiveTD !== null ? ((Math.abs(effectiveTD) / oiData.totalVolume) * 100).toFixed(1) : null,
      smartMoneyPct: hasValidOiVolume && smartMoneyNet !== null ? ((Math.abs(smartMoneyNet) / oiData.totalVolume) * 100).toFixed(1) : null,
    };

    const contextInfo = marketContext.buildMarketContext(f1mPrice, vn30PriceVal, oiData);

    // 4b. SSI Matched Flow & VPS Resting Orderbook — separate asOf & quality, never merge incompatible timestamps (N01, N02)
    const hh = String(vnTime.getHours()).padStart(2, '0');
    const mm = String(vnTime.getMinutes()).padStart(2, '0');
    const timeLabel = `${hh}:${mm}`;
    const ssiAsOf = rawSsiFlow?.asOf ?? rawSsiFlow?.receivedTs ?? snapshotAsOf;
    const vpsAsOf = futuresPrice?.receivedTs ?? snapshotAsOf;
    const timestampsCompatible = Math.abs(ssiAsOf - vpsAsOf) <= 10000;

    let orderbook = futuresPrice?.orderbook || null;
    if (
      (!orderbook || !orderbook.hasTotalDepth) &&
      rawSsiFlow &&
      timestampsCompatible &&
      (rawSsiFlow.totalBidQty > 0 || rawSsiFlow.totalAskQty > 0)
    ) {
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

    const hasValidM1ForProxy = Boolean(m1Data && Array.isArray(m1Data.c) && m1Data.c.length > 0);
    const proxyLot = futuresPrice?.lot || oiData?.f1mVolume || 0;
    const proxyFlow = (!rawSsiFlow && hasValidM1ForProxy && proxyLot > 0)
      ? orderFlowTracker.estimateMatchedFlowFromCandles(m1Data, proxyLot)
      : null;
    const effectiveFlow = rawSsiFlow || proxyFlow;
    const flowQuality = rawSsiFlow
      ? 'SSI_MATCHED'
      : (proxyFlow ? 'CANDLE_PROXY' : 'UNAVAILABLE');

    const ssiFlowInfo = effectiveFlow
      ? {
          ...orderFlowTracker.analyzeSSIMatchedFlow(effectiveFlow, timeLabel, todayStr),
          asOf: ssiAsOf,
          quality: flowQuality,
          isProxy: !rawSsiFlow,
        }
      : {
          available: false,
          asOf: ssiAsOf,
          quality: 'UNAVAILABLE',
          isProxy: false,
          longVol: null,
          shortVol: null,
        };

    const vpsOrderbookInfo = orderbook
      ? {
          ...orderFlowTracker.analyzeVPSOrderbook(orderbook, timeLabel, todayStr),
          asOf: vpsAsOf,
          quality: futuresPrice?.isTradable === false ? 'DEGRADED' : 'L1_RESTING_BOOK',
          timestampsCompatibleWithFlow: timestampsCompatible,
        }
      : {
          available: false,
          asOf: vpsAsOf,
          quality: 'UNAVAILABLE',
          timestampsCompatibleWithFlow: timestampsCompatible,
        };

    // 5. Format & Gửi Telegram (frozen snapshot, sender không fetch lại — A30, N06)
    const msg = formatRadarNotification({
      f1mPrice,
      vn30Price: vn30PriceVal,
      basis: contextInfo?.basis,
      fibo,
      sdTargets,
      sidewayInfo,
      vsaAction,
      m15Analysis,
      m5Analysis,
      m1Analysis,
      structureInfo,
      liquidityInfo,
      smartMoneyInfo,
      ssiFlowInfo,
      vpsOrderbookInfo,
      contextInfo,
      signalCount: _signalCount,
      triggerContext,
    });

    if (!triggerContext?.dryRun) {
      await sendDerivativesMessage(msg, { skipOrderFlow: true });
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`   ✅ Radar Cung Cầu & Fibo #${_signalCount} hoàn thành [${elapsed}s]`);

    return {
      fibo,
      sdTargets,
      sidewayInfo,
      vsaAction,
      ssiFlowInfo,
      vpsOrderbookInfo,
      smartMoneyInfo,
      message: msg,
      signalCount: _signalCount,
    };
  } catch (err) {
    console.error(`   ❌ Radar Cung Cầu & Fibo lỗi:`, err.message);
    return null;
  }
}

// Giữ hàm tương thích nếu có module gọi
async function generateAndSendDailyReport() {
  return {};
}

module.exports = {
  runIntradaySignal,
  runAIEnhancedSignal: runIntradaySignal,
  generateAndSendDailyReport,
  resetIntradayState,
  calculateMarketLiquiditySpeed,
  analyzeMarketStructureFromCandles,
  analyze15mTimeframe,
  analyze5mTimeframe,
  analyze1mTimeframe,
  formatIntradaySignal: formatRadarNotification,
  formatRadarNotification,
  getState: () => ({ signalCount: _signalCount }),
};
