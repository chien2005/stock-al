/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║   📍 VN30F v4.0 — LỚP 1: Market Structure Engine            ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  Xây dựng Price Map — trả lời "giá đang ở đâu?"             ║
 * ║  Key Levels, VWAP, Volume Profile (POC/VAH/VAL),             ║
 * ║  EMA9/20/50, Cấu trúc Sóng LH/LL - HH/HL, Breakdown/Breakout║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const { config } = require('../config');

/**
 * Tính VWAP từ dữ liệu intraday
 * VWAP = Σ(TP × Volume) / Σ(Volume) với TP = (High + Low + Close) / 3
 */
function calculateVWAP(intradayData) {
  if (!intradayData || !intradayData.c || intradayData.c.length < 2) return null;

  const { h, l, c, v, t } = intradayData;
  const todayStart = _getTodayStartTs(t);

  let cumTPV = 0;
  let cumVol = 0;

  for (let i = 0; i < c.length; i++) {
    if (t && t[i] < todayStart) continue;
    const tp = ((h ? h[i] : c[i]) + (l ? l[i] : c[i]) + c[i]) / 3;
    const vol = v ? v[i] : 1;
    cumTPV += tp * vol;
    cumVol += vol;
  }

  return cumVol > 0 ? parseFloat((cumTPV / cumVol).toFixed(2)) : null;
}

/**
 * Tính EMA
 */
function calculateEMA(prices, period) {
  if (!prices || prices.length < period) return null;
  const k = 2 / (period + 1);
  let ema = prices.slice(0, period).reduce((s, p) => s + p, 0) / period;
  for (let i = period; i < prices.length; i++) {
    ema = prices[i] * k + ema * (1 - k);
  }
  return parseFloat(ema.toFixed(2));
}

/**
 * Tính Volume Profile → POC, VAH, VAL
 */
function calculateVolumeProfile(intradayData) {
  if (!intradayData || !intradayData.c || intradayData.c.length < 10) {
    return { poc: null, vah: null, val: null, nodes: [] };
  }

  const { h, l, c, v, t } = intradayData;
  const todayStart = _getTodayStartTs(t);
  const BIN_SIZE = 1;

  const volumeMap = {};

  for (let i = 0; i < c.length; i++) {
    if (t && t[i] < todayStart) continue;
    const vol = v ? v[i] : 1;
    const high = h ? h[i] : c[i];
    const low = l ? l[i] : c[i];

    const lowBin = Math.floor(low / BIN_SIZE) * BIN_SIZE;
    const highBin = Math.floor(high / BIN_SIZE) * BIN_SIZE;
    const numBins = Math.max(1, (highBin - lowBin) / BIN_SIZE + 1);
    const volPerBin = vol / numBins;

    for (let price = lowBin; price <= highBin; price += BIN_SIZE) {
      volumeMap[price] = (volumeMap[price] || 0) + volPerBin;
    }
  }

  const entries = Object.entries(volumeMap).map(([p, v]) => ({ price: parseFloat(p), volume: v }));
  if (entries.length === 0) return { poc: null, vah: null, val: null, nodes: [] };

  entries.sort((a, b) => b.volume - a.volume);
  const poc = entries[0].price;

  const totalVol = entries.reduce((s, e) => s + e.volume, 0);
  const targetVol = totalVol * 0.70;

  entries.sort((a, b) => a.price - b.price);
  const pocIdx = entries.findIndex(e => e.price === poc);

  let vaVol = entries[pocIdx].volume;
  let lowIdx = pocIdx;
  let highIdx = pocIdx;

  while (vaVol < targetVol && (lowIdx > 0 || highIdx < entries.length - 1)) {
    const addLow = lowIdx > 0 ? entries[lowIdx - 1].volume : 0;
    const addHigh = highIdx < entries.length - 1 ? entries[highIdx + 1].volume : 0;

    if (addLow >= addHigh && lowIdx > 0) {
      lowIdx--;
      vaVol += entries[lowIdx].volume;
    } else if (highIdx < entries.length - 1) {
      highIdx++;
      vaVol += entries[highIdx].volume;
    } else {
      break;
    }
  }

  const val = entries[lowIdx].price;
  const vah = entries[highIdx].price;

  const nodes = entries
    .sort((a, b) => b.volume - a.volume)
    .slice(0, 5)
    .map(e => ({ price: e.price, volume: Math.round(e.volume) }));

  return {
    poc: parseFloat(poc.toFixed(1)),
    vah: parseFloat(vah.toFixed(1)),
    val: parseFloat(val.toFixed(1)),
    nodes,
  };
}

/**
 * Phát hiện Swing High/Low
 */
function findSwingPoints(intradayData, lookback = 4) {
  if (!intradayData || !intradayData.c || intradayData.c.length < lookback * 2 + 1) {
    return { swingHighs: [], swingLows: [] };
  }

  const { h, l, c, t } = intradayData;
  const highs = h || c;
  const lows = l || c;
  const todayStart = _getTodayStartTs(t);

  const swingHighs = [];
  const swingLows = [];

  for (let i = lookback; i < c.length - lookback; i++) {
    if (t && t[i] < todayStart) continue;

    let isSwingHigh = true;
    let isSwingLow = true;

    for (let j = i - lookback; j <= i + lookback; j++) {
      if (j === i) continue;
      if (highs[j] >= highs[i]) isSwingHigh = false;
      if (lows[j] <= lows[i]) isSwingLow = false;
    }

    if (isSwingHigh) {
      swingHighs.push({ price: parseFloat(highs[i].toFixed(1)), index: i, time: t ? t[i] : null });
    }
    if (isSwingLow) {
      swingLows.push({ price: parseFloat(lows[i].toFixed(1)), index: i, time: t ? t[i] : null });
    }
  }

  return { swingHighs, swingLows };
}

/**
 * Build complete Price Map
 */
function buildPriceMap(input, rawVN30 = null, raw5m = null) {
  let intradayF1M, dailyF1M, dailyVN30, intraday5M;
  if (input && (input.intradayF1M || input.dailyF1M)) {
    intradayF1M = input.intradayF1M;
    dailyF1M = input.dailyF1M;
    dailyVN30 = input.dailyVN30;
    intraday5M = input.intraday5m || raw5m;
  } else {
    intradayF1M = input;
    dailyVN30 = rawVN30;
    dailyF1M = null;
    intraday5M = raw5m;
  }
  const levels = [];

  // ─── Previous Day Levels ──────────────────────────
  let previousDay = { high: null, low: null, close: null };
  if (dailyF1M && dailyF1M.c && dailyF1M.c.length >= 2) {
    const len = dailyF1M.c.length;
    previousDay = {
      high: dailyF1M.h ? dailyF1M.h[len - 2] : null,
      low: dailyF1M.l ? dailyF1M.l[len - 2] : null,
      close: dailyF1M.c[len - 2],
    };

    if (previousDay.high) levels.push({ price: previousDay.high, type: 'RESISTANCE', label: 'Đỉnh ngày trước', strength: 'STRONG' });
    if (previousDay.low) levels.push({ price: previousDay.low, type: 'SUPPORT', label: 'Đáy ngày trước', strength: 'STRONG' });
    if (previousDay.close) levels.push({ price: previousDay.close, type: 'REFERENCE', label: 'Đóng cửa hôm trước', strength: 'MEDIUM' });
  }

  // ─── Today Range ──────────────────────────────────
  let todayRange = { high: null, low: null, open: null };
  let priorTodayRange = { high: null, low: null };
  let todayBarIndices = [];
  if (intradayF1M && intradayF1M.c && intradayF1M.c.length > 0) {
    const todayStart = _getTodayStartTs(intradayF1M.t);

    for (let i = 0; i < intradayF1M.c.length; i++) {
      if (intradayF1M.t && intradayF1M.t[i] >= todayStart) {
        todayBarIndices.push(i);
      }
    }

    if (todayBarIndices.length > 0) {
      const first = todayBarIndices[0];
      const highs = todayBarIndices.map(i => intradayF1M.h ? intradayF1M.h[i] : intradayF1M.c[i]);
      const lows = todayBarIndices.map(i => intradayF1M.l ? intradayF1M.l[i] : intradayF1M.c[i]);

      todayRange = {
        high: Math.max(...highs),
        low: Math.min(...lows),
        open: intradayF1M.o ? intradayF1M.o[first] : intradayF1M.c[first],
      };

      if (todayBarIndices.length >= 6) {
        const priorSliceEnd = Math.max(3, todayBarIndices.length - 3);
        const priorHighs = highs.slice(0, priorSliceEnd);
        const priorLows = lows.slice(0, priorSliceEnd);
        priorTodayRange = {
          high: Math.max(...priorHighs),
          low: Math.min(...priorLows),
        };
      }

      levels.push({ price: todayRange.high, type: 'RESISTANCE', label: 'Đỉnh hôm nay', strength: 'MEDIUM' });
      levels.push({ price: todayRange.low, type: 'SUPPORT', label: 'Đáy hôm nay', strength: 'MEDIUM' });
    }
  }

  // ─── Gap ──────────────────────────────────────────
  let gap = { points: 0, type: 'NO_GAP' };
  if (todayRange.open && previousDay.close) {
    gap.points = parseFloat((todayRange.open - previousDay.close).toFixed(1));
    if (gap.points > 1) gap.type = 'GAP_UP';
    else if (gap.points < -1) gap.type = 'GAP_DOWN';
  }

  // ─── VWAP & EMAs ──────────────────────────────────
  const vwap = calculateVWAP(intradayF1M);
  if (vwap) {
    levels.push({ price: vwap, type: 'VWAP', label: 'Giá trung bình phiên (VWAP)', strength: 'MEDIUM' });
  }

  const ema9 = intradayF1M && intradayF1M.c ? calculateEMA(intradayF1M.c, 9) : null;
  const ema20 = intradayF1M && intradayF1M.c ? calculateEMA(intradayF1M.c, 20) : null;

  // ─── Volume Profile ───────────────────────────────
  const volumeProfile = calculateVolumeProfile(intradayF1M);
  if (volumeProfile.poc) {
    levels.push({ price: volumeProfile.poc, type: 'POC', label: 'Vùng khớp nhiều nhất (POC)', strength: 'STRONG' });
  }
  if (volumeProfile.vah) {
    levels.push({ price: volumeProfile.vah, type: 'VAH', label: 'Cản trên vùng giá trị (VAH)', strength: 'MEDIUM' });
  }
  if (volumeProfile.val) {
    levels.push({ price: volumeProfile.val, type: 'VAL', label: 'Hỗ trợ dưới vùng giá trị (VAL)', strength: 'MEDIUM' });
  }

  // ─── Fibonacci Retracement / Zones & Extensions trong phiên ────
  let fiboZones = null;
  if (todayRange.high && todayRange.low && (todayRange.high - todayRange.low) >= 7.0) {
    const lo = todayRange.low;
    const hi = todayRange.high;
    const diff = hi - lo;
    fiboZones = {
      low: parseFloat(lo.toFixed(1)),
      high: parseFloat(hi.toFixed(1)),
      f236: parseFloat((hi - diff * 0.236).toFixed(1)),
      f382: parseFloat((hi - diff * 0.382).toFixed(1)),
      f500: parseFloat((hi - diff * 0.5).toFixed(1)),
      f618: parseFloat((hi - diff * 0.618).toFixed(1)),
      f786: parseFloat((hi - diff * 0.786).toFixed(1)),
      ext1272Up: parseFloat((lo + diff * 1.272).toFixed(1)),
      ext1618Up: parseFloat((lo + diff * 1.618).toFixed(1)),
      ext1272Down: parseFloat((hi - diff * 1.272).toFixed(1)),
      ext1618Down: parseFloat((hi - diff * 1.618).toFixed(1)),
    };
    const cp = intradayF1M?.c?.[intradayF1M.c.length - 1] || fiboZones.f500;
    const addFibo = (price, label, strength = 'MEDIUM') => {
      const fType = price < cp - 0.5 ? 'FIBO_SUPPORT' : price > cp + 0.5 ? 'FIBO_RESISTANCE' : 'FIBO';
      levels.push({ price, type: fType, label, strength });
    };
    addFibo(fiboZones.f382, 'Fibo 38.2%');
    addFibo(fiboZones.f500, 'Fibo 50.0%');
    addFibo(fiboZones.f618, 'Fibo 61.8%', 'STRONG');
    addFibo(fiboZones.f786, 'Fibo 78.6%');
    addFibo(fiboZones.ext1272Up, 'Fibo Ext 127.2% Up');
    addFibo(fiboZones.ext1272Down, 'Fibo Ext 127.2% Down');
  }

  // ─── Swing Points (1M & 5M) ───────────────────────
  const swings = findSwingPoints(intradayF1M, 4);
  const swings5m = intraday5M && intraday5M.c && intraday5M.c.length >= 9
    ? findSwingPoints(intraday5M, 3)
    : { swingHighs: [], swingLows: [] };

  for (const sh of swings5m.swingHighs.slice(-4)) {
    levels.push({ price: sh.price, type: 'RESISTANCE', label: 'Đỉnh cấu trúc 5M', strength: 'STRONG' });
  }
  for (const sl of swings5m.swingLows.slice(-4)) {
    levels.push({ price: sl.price, type: 'SUPPORT', label: 'Đáy cấu trúc 5M', strength: 'STRONG' });
  }
  for (const sh of swings.swingHighs.slice(-4)) {
    if (!levels.find(l => Math.abs(l.price - sh.price) < 1.2)) {
      levels.push({ price: sh.price, type: 'RESISTANCE', label: 'Đỉnh ngắn hạn', strength: 'MEDIUM' });
    }
  }
  for (const sl of swings.swingLows.slice(-4)) {
    if (!levels.find(l => Math.abs(l.price - sl.price) < 1.2)) {
      levels.push({ price: sl.price, type: 'SUPPORT', label: 'Đáy ngắn hạn', strength: 'MEDIUM' });
    }
  }

  levels.sort((a, b) => b.price - a.price);

  const deduped = [];
  for (const level of levels) {
    const existing = deduped.find(l => Math.abs(l.price - level.price) < 1.5);
    if (existing) {
      if (_strengthRank(level.strength) > _strengthRank(existing.strength)) {
        Object.assign(existing, level);
      }
    } else {
      deduped.push({ ...level, price: parseFloat(level.price.toFixed(1)) });
    }
  }

  const currentPrice = intradayF1M && intradayF1M.c ? intradayF1M.c[intradayF1M.c.length - 1] : null;

  // ─── CẤU TRÚC SÓNG & MẪU HÌNH ĐỈNH/ĐÁY (LH/LL, HH/HL, 2 ĐỈNH/2 ĐÁY) ─────
  let waveStructure = 'NEUTRAL';
  let swingPattern = null;
  if (swings.swingHighs.length >= 2 && swings.swingLows.length >= 2) {
    const last2Highs = swings.swingHighs.slice(-2);
    const last2Lows = swings.swingLows.slice(-2);

    const isLowerHighs = last2Highs[1].price < last2Highs[0].price - 0.5 && (last2Highs[1].index - last2Highs[0].index >= 6);
    const isLowerLows = last2Lows[1].price < last2Lows[0].price - 0.5 && (last2Lows[1].index - last2Lows[0].index >= 6);
    const isHigherHighs = last2Highs[1].price > last2Highs[0].price + 0.5 && (last2Highs[1].index - last2Highs[0].index >= 6);
    const isHigherLows = last2Lows[1].price > last2Lows[0].price + 0.5 && (last2Lows[1].index - last2Lows[0].index >= 6);
    const isDoubleTop = Math.abs(last2Highs[1].price - last2Highs[0].price) <= 1.8 &&
                        (last2Highs[1].index - last2Highs[0].index >= 10) &&
                        currentPrice && currentPrice < last2Highs[1].price - 1.2 && (!ema20 || currentPrice < ema20);
    const isDoubleBottom = Math.abs(last2Lows[1].price - last2Lows[0].price) <= 1.8 &&
                           (last2Lows[1].index - last2Lows[0].index >= 10) &&
                           currentPrice && currentPrice > last2Lows[1].price + 1.2 && (!ema20 || currentPrice > ema20);

    // CHỐNG BẪY QUÉT SL ĐỈNH 1-2 / ĐÁY 1-2:
    // Khi Đỉnh 2 < Đỉnh 1 nhưng cách Đỉnh 1 <= 4.2đ (ổ thanh khoản kép), bắt buộc neo SL ngoài Đỉnh 1 (outerPeak), CẤM đặt ở Đỉnh 2!
    const safeLowerHighAnchor = Math.abs(last2Highs[0].price - last2Highs[1].price) <= 4.2
      ? Math.max(last2Highs[0].price, last2Highs[1].price)
      : last2Highs[1].price;
    const safeHigherLowAnchor = Math.abs(last2Lows[1].price - last2Lows[0].price) <= 4.2
      ? Math.min(last2Lows[0].price, last2Lows[1].price)
      : last2Lows[1].price;

    if (isLowerHighs && isLowerLows) {
      waveStructure = 'LOWER_HIGHS_LOWER_LOWS';
      swingPattern = { type: 'LOWER_HIGH', direction: 'SHORT', label: `Cấu trúc LH/LL (${last2Highs[1].price} < ${last2Highs[0].price})`, slAnchor: safeLowerHighAnchor, outerPeak: Math.max(last2Highs[0].price, last2Highs[1].price), innerPeak: last2Highs[1].price };
    } else if (isHigherHighs && isHigherLows) {
      waveStructure = 'HIGHER_HIGHS_HIGHER_LOWS';
      swingPattern = { type: 'HIGHER_LOW', direction: 'LONG', label: `Cấu trúc HH/HL (${last2Lows[1].price} > ${last2Lows[0].price})`, slAnchor: safeHigherLowAnchor, outerTrough: Math.min(last2Lows[0].price, last2Lows[1].price), innerTrough: last2Lows[1].price };
    } else if (isDoubleTop) {
      swingPattern = { type: 'DOUBLE_TOP', direction: 'SHORT', label: `2 Đỉnh (${last2Highs[0].price}/${last2Highs[1].price})`, slAnchor: Math.max(last2Highs[0].price, last2Highs[1].price) };
    } else if (isDoubleBottom) {
      swingPattern = { type: 'DOUBLE_BOTTOM', direction: 'LONG', label: `2 Đáy (${last2Lows[0].price}/${last2Lows[1].price})`, slAnchor: Math.min(last2Lows[0].price, last2Lows[1].price) };
    } else if (isLowerHighs) {
      swingPattern = { type: 'LOWER_HIGH', direction: 'SHORT', label: `Đỉnh sau thấp hơn (${last2Highs[1].price} < ${last2Highs[0].price})`, slAnchor: safeLowerHighAnchor, outerPeak: Math.max(last2Highs[0].price, last2Highs[1].price), innerPeak: last2Highs[1].price };
    } else if (isHigherLows) {
      swingPattern = { type: 'HIGHER_LOW', direction: 'LONG', label: `Đáy sau cao hơn (${last2Lows[1].price} > ${last2Lows[0].price})`, slAnchor: safeHigherLowAnchor, outerTrough: Math.min(last2Lows[0].price, last2Lows[1].price), innerTrough: last2Lows[1].price };
    }
  } else if (swings.swingHighs.length >= 2) {
    const h = swings.swingHighs.slice(-2);
    if (h[1].price < h[0].price - 0.5) {
      const safeAnchor = Math.abs(h[0].price - h[1].price) <= 4.2 ? Math.max(h[0].price, h[1].price) : h[1].price;
      swingPattern = { type: 'LOWER_HIGH', direction: 'SHORT', label: `Đỉnh sau thấp hơn (${h[1].price} < ${h[0].price})`, slAnchor: safeAnchor, outerPeak: h[0].price, innerPeak: h[1].price };
    }
  } else if (swings.swingLows.length >= 2) {
    const l = swings.swingLows.slice(-2);
    if (l[1].price > l[0].price + 0.5) {
      const safeAnchor = Math.abs(l[1].price - l[0].price) <= 4.2 ? Math.min(l[0].price, l[1].price) : l[1].price;
      swingPattern = { type: 'HIGHER_LOW', direction: 'LONG', label: `Đáy sau cao hơn (${l[1].price} > ${l[0].price})`, slAnchor: safeAnchor, outerTrough: l[0].price, innerTrough: l[1].price };
    }
  }

  // ─── XÁC ĐỊNH TREND RÕ RÀNG ──────────────────────
  let trendBias = 'NEUTRAL';
  let trendStrength = 0;

  if (currentPrice && vwap) {
    const diffVWAP = currentPrice - vwap;

    if (diffVWAP <= -2.0) {
      trendBias = 'BEARISH';
      trendStrength = Math.min(90, Math.round(50 + Math.abs(diffVWAP) * 6));
    } else if (diffVWAP >= 2.0) {
      trendBias = 'BULLISH';
      trendStrength = Math.min(90, Math.round(50 + diffVWAP * 6));
    } else if (diffVWAP < 0) {
      trendBias = 'MILD_BEARISH';
      trendStrength = 40;
    } else {
      trendBias = 'MILD_BULLISH';
      trendStrength = 40;
    }

    // Kết hợp EMA20
    if (ema20 && currentPrice < ema20 && trendBias.includes('BEARISH')) {
      trendStrength += 15;
    } else if (ema20 && currentPrice > ema20 && trendBias.includes('BULLISH')) {
      trendStrength += 15;
    }
  }

  // Breakdown / Breakout detection (cả Failed Breakout/Breakdown lẫn Confirmed Breakdown/Breakout thực chất!)
  let structuralBreak = null;
  if (todayRange.high && volumeProfile.vah && currentPrice && todayRange.high >= volumeProfile.vah + 3 && currentPrice <= volumeProfile.vah - 1) {
    structuralBreak = 'FAILED_BREAKOUT_BEARISH';
  } else if (todayRange.low && volumeProfile.val && currentPrice && todayRange.low <= volumeProfile.val - 3 && currentPrice >= volumeProfile.val + 1) {
    structuralBreak = 'FAILED_BREAKDOWN_BULLISH';
  } else if (currentPrice && intradayF1M && intradayF1M.c && todayBarIndices.length >= 10) {
    const lastIdx = intradayF1M.c.length - 1;
    const lastOpen = intradayF1M.o ? intradayF1M.o[lastIdx] : currentPrice;
    const lastHigh = intradayF1M.h ? intradayF1M.h[lastIdx] : Math.max(lastOpen, currentPrice);
    const lastLow = intradayF1M.l ? intradayF1M.l[lastIdx] : Math.min(lastOpen, currentPrice);
    const body = Math.abs(currentPrice - lastOpen);
    const lowerWick = Math.min(lastOpen, currentPrice) - lastLow;
    const upperWick = lastHigh - Math.max(lastOpen, currentPrice);

    const priorSwingLow = swings.swingLows.length > 0 ? swings.swingLows[swings.swingLows.length - 1].price : null;
    const priorSwingHigh = swings.swingHighs.length > 0 ? swings.swingHighs[swings.swingHighs.length - 1].price : null;
    const refFloor = Number.isFinite(priorTodayRange.low)
      ? (Number.isFinite(priorSwingLow) ? Math.max(priorTodayRange.low, priorSwingLow) : priorTodayRange.low)
      : priorSwingLow;
    const refCeiling = Number.isFinite(priorTodayRange.high)
      ? (Number.isFinite(priorSwingHigh) ? Math.min(priorTodayRange.high, priorSwingHigh) : priorTodayRange.high)
      : priorSwingHigh;

    if (
      Number.isFinite(refFloor) &&
      currentPrice <= refFloor - 0.2 &&
      currentPrice < lastOpen &&
      lowerWick <= Math.max(0.5, body * 1.1) &&
      (!vwap || currentPrice <= vwap - 1.0) &&
      (!ema20 || currentPrice <= ema20 - 0.4)
    ) {
      structuralBreak = 'CONFIRMED_BREAKDOWN';
    } else if (
      Number.isFinite(refCeiling) &&
      currentPrice >= refCeiling + 0.2 &&
      currentPrice > lastOpen &&
      upperWick <= Math.max(0.5, body * 1.1) &&
      (!vwap || currentPrice >= vwap + 1.0) &&
      (!ema20 || currentPrice >= ema20 + 0.4)
    ) {
      structuralBreak = 'CONFIRMED_BREAKOUT';
    }
  }

  let currentZone = 'UNKNOWN';
  let nearestSupport = null;
  let nearestResistance = null;

  if (currentPrice) {
    // 1. Tập hợp tất cả mức Hỗ trợ (Levels <= currentPrice + 0.8 hoặc Day Low)
    const supports = deduped
      .filter(l => (l.type === 'SUPPORT' || l.type === 'VAL' || l.type === 'FIBO_SUPPORT') && l.price <= currentPrice + 0.8)
      .sort((a, b) => b.price - a.price);

    if (todayRange.low && !supports.find(s => Math.abs(s.price - todayRange.low) < 1.0)) {
      supports.push({ price: parseFloat(todayRange.low.toFixed(1)), type: 'SUPPORT', label: 'Đáy trong ngày (Day Low)', strength: 'HIGH' });
      supports.sort((a, b) => b.price - a.price);
    }
    nearestSupport = supports.length > 0 ? supports[0] : null;

    // 2. Tập hợp tất cả mức Kháng cự (Levels >= currentPrice - 0.8 hoặc Day High)
    const resistances = deduped
      .filter(l => (l.type === 'RESISTANCE' || l.type === 'VAH' || l.type === 'FIBO_RESISTANCE') && l.price >= currentPrice - 0.8)
      .sort((a, b) => a.price - b.price);

    if (todayRange.high && !resistances.find(r => Math.abs(r.price - todayRange.high) < 1.0)) {
      resistances.push({ price: parseFloat(todayRange.high.toFixed(1)), type: 'RESISTANCE', label: 'Đỉnh trong ngày (Day High)', strength: 'HIGH' });
      resistances.sort((a, b) => a.price - b.price);
    }
    nearestResistance = resistances.length > 0 ? resistances[0] : null;

    const distToSupport = nearestSupport ? Math.abs(currentPrice - nearestSupport.price) : 999;
    const distToResistance = nearestResistance ? Math.abs(currentPrice - nearestResistance.price) : 999;

    if (distToSupport <= 2.5) {
      currentZone = 'AT_SUPPORT';
    } else if (distToResistance <= 2.5) {
      currentZone = 'AT_RESISTANCE';
    } else {
      currentZone = 'BETWEEN';
    }
  }

  return {
    levels: deduped,
    fiboZones,
    currentZone,
    nearestSupport,
    nearestResistance,
    currentPrice: currentPrice ? parseFloat(currentPrice.toFixed(1)) : null,
    vwap,
    ema9,
    ema20,
    poc: volumeProfile.poc,
    vah: volumeProfile.vah,
    val: volumeProfile.val,
    todayRange,
    priorTodayRange,
    previousDay,
    prevDayHigh: previousDay.high,
    prevDayLow: previousDay.low,
    gap,
    swingHighs: swings.swingHighs.map(s => s.price),
    swingLows: swings.swingLows.map(s => s.price),
    swingHighs5m: swings5m.swingHighs.map(s => s.price),
    swingLows5m: swings5m.swingLows.map(s => s.price),
    waveStructure,
    swingPattern,
    trendBias,
    trendStrength,
    structuralBreak,
  };
}

function findNearestLevels(priceMap, fromPrice) {
  if (!priceMap || !priceMap.levels || !fromPrice) return { support: null, resistance: null };

  const supports = priceMap.levels
    .filter(l => (l.type === 'SUPPORT' || l.type === 'POC' || l.type === 'VAL') && l.price < fromPrice)
    .sort((a, b) => b.price - a.price);

  const resistances = priceMap.levels
    .filter(l => (l.type === 'RESISTANCE' || l.type === 'VAH') && l.price > fromPrice)
    .sort((a, b) => a.price - b.price);

  return {
    support: supports[0] || null,
    resistance: resistances[0] || null,
  };
}

function _getTodayStartTs(timestamps) {
  if (!timestamps || timestamps.length === 0) return 0;
  const refDate = new Date(timestamps[timestamps.length - 1] * 1000);
  const vnTime = new Date(refDate.toLocaleString('en-US', { timeZone: config.timezone }));
  vnTime.setHours(0, 0, 0, 0);
  return Math.floor(vnTime.getTime() / 1000);
}

function _strengthRank(strength) {
  return { 'STRONG': 3, 'MEDIUM': 2, 'WEAK': 1 }[strength] || 0;
}

module.exports = {
  buildPriceMap,
  calculateVWAP,
  calculateEMA,
  calculateVolumeProfile,
  findSwingPoints,
  findNearestLevels,
};
