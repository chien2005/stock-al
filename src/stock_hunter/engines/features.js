/**
 * AI STOCK HUNTER V3.0 - Multi-Timeframe Feature Engine
 * - Zero divide-by-zero (flat bar -> null ratios, Test F01)
 * - Zero look-ahead (ATR_prior, RVOL baseline loại trừ bar hiện tại)
 * - No zero-fill when warmup insufficient (MA/RSI thiếu -> null, Test F04)
 * - Wilder smoothing cho ATR14 & RSI14 (flat series -> 50, Test F05)
 * - V3.0:
 *   + Căn chỉnh Relative Strength (RS5/RS20) theo đúng `dateStr` & gắn `vnindexLive` (Fix P0-04)
 *   + Bổ sung `ema10` khung Ngày (hỗ trợ SpecialWatch reclaimLevel thực tế & Trailing)
 *   + Truyền `m15.closedBars` đã lọc `final !== false` cho SupplyDemand
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { getSessionElapsedWeight, toVnComponents } = require('../core/calendar');

function median(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function computeBarMetrics(bar, prevClose = null) {
  if (!bar) return null;
  const { open, high, low, close, volume } = bar;
  const range = high - low;
  const returnPct = prevClose && prevClose > 0 ? ((close - prevClose) / prevClose) * 100 : 0;
  const direction = close > open ? 1 : close < open ? -1 : 0;

  if (range <= 1e-9) {
    return {
      range: 0,
      flatBar: true,
      bodyRatio: null,
      upperWickRatio: null,
      lowerWickRatio: null,
      clv: null,
      direction,
      returnPct: parseFloat(returnPct.toFixed(2)),
      volume,
    };
  }

  return {
    range,
    flatBar: false,
    bodyRatio: Math.abs(close - open) / range,
    upperWickRatio: (high - Math.max(open, close)) / range,
    lowerWickRatio: (Math.min(open, close) - low) / range,
    clv: (close - low) / range,
    direction,
    returnPct: parseFloat(returnPct.toFixed(2)),
    volume,
  };
}

function computeSMA(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;
  const slice = values.slice(-period);
  if (slice.some(v => !Number.isFinite(v))) return null;
  return slice.reduce((a, b) => a + b, 0) / period;
}

function computeEMASeries(values, period) {
  if (!Array.isArray(values) || values.length < period) return [];
  const k = 2 / (period + 1);
  const out = new Array(values.length).fill(null);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = ema;
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function computeSMASeries(values, period) {
  if (!Array.isArray(values) || values.length < period) return [];
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function computeMASlopePct(series, lookback = 5) {
  if (!Array.isArray(series) || series.length <= lookback) return null;
  const cur = series[series.length - 1];
  const prev = series[series.length - 1 - lookback];
  if (!Number.isFinite(cur) || !Number.isFinite(prev) || prev <= 0) return null;
  return ((cur - prev) / prev) * 100;
}

function computeWilderATR(bars, period = 14) {
  if (!Array.isArray(bars) || bars.length < period + 1) {
    return { atr: null, atrPrior: null, atrSeries: [] };
  }
  const trs = new Array(bars.length).fill(0);
  trs[0] = bars[0].high - bars[0].low;
  for (let i = 1; i < bars.length; i++) {
    const h = bars[i].high;
    const l = bars[i].low;
    const pc = bars[i - 1].close;
    trs[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }

  const atrSeries = new Array(bars.length).fill(null);
  let atr = trs.slice(1, period + 1).reduce((a, b) => a + b, 0) / period;
  atrSeries[period] = atr;
  for (let i = period + 1; i < bars.length; i++) {
    atr = ((atr * (period - 1)) + trs[i]) / period;
    atrSeries[i] = atr;
  }

  const last = atrSeries[atrSeries.length - 1];
  const prior = atrSeries[atrSeries.length - 2];
  return { atr: last, atrPrior: prior, atrSeries };
}

function computeWilderRSI(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length < period + 1) return null;
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gainSum += diff;
    else if (diff < 0) lossSum -= diff;
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const g = diff > 0 ? diff : 0;
    const l = diff < 0 ? -diff : 0;
    avgGain = ((avgGain * (period - 1)) + g) / period;
    avgLoss = ((avgLoss * (period - 1)) + l) / period;
  }

  if (avgGain === 0 && avgLoss === 0) return 50; // Test F05: flat series convention
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return parseFloat((100 - (100 / (1 + rs))).toFixed(2));
}

function computeWilderRSISeries(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length < period + 1) return [];
  const out = new Array(closes.length).fill(null);
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gainSum += diff;
    else if (diff < 0) lossSum -= diff;
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  const calc = (g, l) => (g === 0 && l === 0 ? 50 : l === 0 ? 100 : parseFloat((100 - 100 / (1 + g / l)).toFixed(2)));
  out[period] = calc(avgGain, avgLoss);

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const g = diff > 0 ? diff : 0;
    const l = diff < 0 ? -diff : 0;
    avgGain = ((avgGain * (period - 1)) + g) / period;
    avgLoss = ((avgLoss * (period - 1)) + l) / period;
    out[i] = calc(avgGain, avgLoss);
  }
  return out;
}

/**
 * V2.1/V3.0: Tính RVOL15 BẮT BUỘC tối thiểu 15 phiên cùng khung giờ
 */
function computeRVOL15(bars15m, historySessions = 20, minSameSlot = STOCK_HUNTER_CONFIG.features.minSameSlot15mSessions || 15) {
  if (!Array.isArray(bars15m) || bars15m.length < minSameSlot) return null;
  const closed15m = bars15m.filter(b => b.final !== false);
  if (closed15m.length < minSameSlot) return null;

  const current = closed15m[closed15m.length - 1];
  const prior = closed15m.slice(0, -1);

  const sameSlot = prior
    .filter(b => b.timeLabel === current.timeLabel && b.dateStr !== current.dateStr && b.volume >= 0)
    .slice(-historySessions)
    .map(b => b.volume);

  if (sameSlot.length < minSameSlot) return null;
  const baseline = median(sameSlot);

  if (!Number.isFinite(baseline) || baseline <= 0) return null;
  return parseFloat((current.volume / baseline).toFixed(2));
}

/**
 * Tính RVOL ngày đã đóng (loại trừ bar cuối nếu bar cuối là hôm nay)
 */
function computeDailyRVOL(closedDailyBars, currentDayVolume = null, timestamp = new Date(), minHistory = 15) {
  if (!Array.isArray(closedDailyBars) || closedDailyBars.length < minHistory) return null;
  const histVols = closedDailyBars.slice(-20).map(b => b.volume).filter(v => v >= 0);
  if (histVols.length < minHistory) return null;
  const med = median(histVols);
  if (!Number.isFinite(med) || med <= 0) return null;

  if (currentDayVolume !== null) {
    const weight = getSessionElapsedWeight(timestamp);
    const projected = currentDayVolume / Math.max(0.05, weight);
    return parseFloat((projected / med).toFixed(2));
  }
  const latest = closedDailyBars[closedDailyBars.length - 1];
  return parseFloat((latest.volume / med).toFixed(2));
}

/**
 * V3.0 (Fix P0-04): Tính Relative Strength (RS) căn chỉnh chính xác theo `dateStr` chung
 * Tránh lệch ngày khi cổ phiếu dùng giá live hôm nay còn VNINDEX chưa có nến hôm nay hoặc mã bị tạm ngừng GD
 */
function computeRelativeStrength(symbolDailyBars, benchmarkDailyBars, lookback = 20) {
  if (!Array.isArray(symbolDailyBars) || !Array.isArray(benchmarkDailyBars)) return null;
  if (symbolDailyBars.length <= lookback || benchmarkDailyBars.length <= lookback) return null;

  const hasDates = Boolean(symbolDailyBars[symbolDailyBars.length - 1]?.dateStr && benchmarkDailyBars[benchmarkDailyBars.length - 1]?.dateStr);
  if (hasDates) {
    const benchByDate = new Map();
    for (const b of benchmarkDailyBars) {
      if (b?.dateStr && Number.isFinite(b.close) && b.close > 0) {
        benchByDate.set(b.dateStr, b.close);
      }
    }
    const aligned = [];
    for (const s of symbolDailyBars) {
      if (s?.dateStr && Number.isFinite(s.close) && s.close > 0 && benchByDate.has(s.dateStr)) {
        aligned.push({ sClose: s.close, bClose: benchByDate.get(s.dateStr) });
      }
    }
    if (aligned.length > lookback) {
      const cur = aligned[aligned.length - 1];
      const prev = aligned[aligned.length - 1 - lookback];
      if (prev.sClose > 0 && prev.bClose > 0) {
        const sRet = ((cur.sClose - prev.sClose) / prev.sClose) * 100;
        const bRet = ((cur.bClose - prev.bClose) / prev.bClose) * 100;
        return parseFloat((sRet - bRet).toFixed(2));
      }
    }
  }

  // Fallback theo chỉ số mảng khi dữ liệu mock không có dateStr
  const sCur = symbolDailyBars[symbolDailyBars.length - 1].close;
  const sPrev = symbolDailyBars[symbolDailyBars.length - 1 - lookback].close;
  const bCur = benchmarkDailyBars[benchmarkDailyBars.length - 1].close;
  const bPrev = benchmarkDailyBars[benchmarkDailyBars.length - 1 - lookback].close;
  if (sPrev <= 0 || bPrev <= 0) return null;
  const sRet = ((sCur - sPrev) / sPrev) * 100;
  const bRet = ((bCur - bPrev) / bPrev) * 100;
  return parseFloat((sRet - bRet).toFixed(2));
}

/**
 * Tạo snapshot Feature tổng hợp cho 1 mã tại thời điểm asOf (Multi-timeframe: 15m, 1D, 1W, 1M)
 */
function computeSymbolFeatures({
  symbol,
  dailyBars = [],
  weeklyBars = [],
  monthlyBars = [],
  bars15m = [],
  benchmarkDailyBars = [],
  vnindexLive = null,
  quote = null,
  asOf = new Date(),
}) {
  const cfg = STOCK_HUNTER_CONFIG.features;
  const vnNow = toVnComponents(asOf);

  // Tách nến ngày đã đóng hoàn toàn (< hôm nay) và nến tạm thời trong phiên
  const closedDaily = dailyBars.filter(b => b.dateStr < vnNow.dateStr);
  const todayBarFromHistory = dailyBars.find(b => b.dateStr === vnNow.dateStr) || null;

  const baseDaily = closedDaily.length >= 20 ? closedDaily : dailyBars;
  const closesD = baseDaily.map(b => b.close);
  const ma9SeriesD = computeSMASeries(closesD, 9);
  const ema9SeriesD = computeEMASeries(closesD, 9);
  const ema10SeriesD = computeEMASeries(closesD, 10);
  const ma20SeriesD = computeSMASeries(closesD, 20);
  const ma26SeriesD = computeSMASeries(closesD, 26);
  const ma50SeriesD = computeSMASeries(closesD, 50);

  const ma9D = ma9SeriesD.length > 0 ? ma9SeriesD[ma9SeriesD.length - 1] : null;
  const ema9D = ema9SeriesD.length > 0 ? ema9SeriesD[ema9SeriesD.length - 1] : null;
  const ema10D = ema10SeriesD.length > 0 ? ema10SeriesD[ema10SeriesD.length - 1] : null;
  const ma20D = ma20SeriesD.length > 0 ? ma20SeriesD[ma20SeriesD.length - 1] : null;
  const ma26D = ma26SeriesD.length > 0 ? ma26SeriesD[ma26SeriesD.length - 1] : null;
  const ma50D = ma50SeriesD.length > 0 ? ma50SeriesD[ma50SeriesD.length - 1] : null;
  const ma9SlopeD = computeMASlopePct(ma9SeriesD, 3);
  const ma20SlopeD = computeMASlopePct(ma20SeriesD, 5);
  const ma50SlopeD = computeMASlopePct(ma50SeriesD, 10);
  const atrResultD = computeWilderATR(baseDaily, cfg.atrPeriod);
  const atr5ResultD = computeWilderATR(baseDaily, 5);
  const atr20ResultD = computeWilderATR(baseDaily, 20);
  const rsiSeriesD = computeWilderRSISeries(closesD, cfg.rsiPeriod);
  const rsi14D = rsiSeriesD.length > 0 ? rsiSeriesD[rsiSeriesD.length - 1] : computeWilderRSI(closesD, cfg.rsiPeriod);
  const rsiMin5D = rsiSeriesD.length >= 6
    ? Math.min(...rsiSeriesD.slice(-6, -1).filter(Number.isFinite))
    : null;

  // V4.0: Các chỉ báo cấu trúc ngắn hạn (MA9, VCP contraction, Up/Down Vol, Pocket Pivot, Days>MA50)
  let daysAboveMA50_20 = 0;
  let daysAboveMA20_20 = 0;
  const look20Start = Math.max(0, baseDaily.length - 20);
  for (let i = look20Start; i < baseDaily.length; i++) {
    if (ma50SeriesD[i] && baseDaily[i].close >= ma50SeriesD[i]) daysAboveMA50_20++;
    if (ma20SeriesD[i] && baseDaily[i].close >= ma20SeriesD[i]) daysAboveMA20_20++;
  }

  const last8 = baseDaily.slice(-8);
  const upVols8 = [];
  const downVols8 = [];
  for (let i = 0; i < last8.length; i++) {
    const b = last8[i];
    const prevC = i > 0 ? last8[i - 1].close : (baseDaily.length > last8.length ? baseDaily[baseDaily.length - last8.length - 1].close : b.open);
    if (b.close >= prevC) upVols8.push(b.volume);
    else downVols8.push(b.volume);
  }
  const avgUpVol8 = upVols8.length > 0 ? upVols8.reduce((a, b) => a + b, 0) / upVols8.length : null;
  const avgDownVol8 = downVols8.length > 0 ? downVols8.reduce((a, b) => a + b, 0) / downVols8.length : null;
  const upDownVolRatio8d = avgUpVol8 !== null && avgDownVol8 !== null && avgDownVol8 > 0
    ? parseFloat((avgUpVol8 / avgDownVol8).toFixed(2))
    : (avgUpVol8 !== null && downVols8.length === 0 ? 2.0 : null);

  const last10 = baseDaily.slice(-10);
  let maxDownVol10d = 0;
  for (let i = 0; i < last10.length; i++) {
    const b = last10[i];
    const prevC = i > 0 ? last10[i - 1].close : (baseDaily.length > last10.length ? baseDaily[baseDaily.length - last10.length - 1].close : b.open);
    if (b.close < prevC && b.volume > maxDownVol10d) maxDownVol10d = b.volume;
  }

  const atr5D = atr5ResultD.atr || null;
  const atr20D = atr20ResultD.atr || null;
  const vcpContractionRatio = atr5D && atr20D && atr20D > 0
    ? parseFloat((atr5D / atr20D).toFixed(2))
    : null;
  const last3Ranges = baseDaily.slice(-3).map(b => b.high - b.low);
  const prior10Ranges = baseDaily.slice(-13, -3).map(b => b.high - b.low);
  const rangeContractionRatio = last3Ranges.length === 3 && prior10Ranges.length >= 5
    ? parseFloat(((last3Ranges.reduce((a, b) => a + b, 0) / 3) / Math.max(1, prior10Ranges.reduce((a, b) => a + b, 0) / prior10Ranges.length)).toFixed(2))
    : null;

  let currentPrice = quote?.priceVnd || (dailyBars.length > 0 ? dailyBars[dailyBars.length - 1].close : null);
  let currentBarD = todayBarFromHistory;
  if (quote && quote.priceVnd > 0) {
    currentBarD = {
      symbol,
      dateStr: vnNow.dateStr,
      open: quote.openVnd || quote.priceVnd,
      high: quote.highVnd || quote.priceVnd,
      low: quote.lowVnd || quote.priceVnd,
      close: quote.priceVnd,
      volume: quote.volumeShares || 0,
      matchedValueVnd: quote.matchedValueVnd || Math.round(quote.priceVnd * (quote.volumeShares || 0)),
      final: false,
      provisional: true,
    };
  }
  const prevCloseD = closedDaily.length > 0
    ? closedDaily[closedDaily.length - 1].close
    : (baseDaily.length > 1 ? baseDaily[baseDaily.length - 2].close : null);
  const currentBarMetricsD = currentBarD ? computeBarMetrics(currentBarD, prevCloseD) : null;

  const rvolDayPartial = quote
    ? computeDailyRVOL(closedDaily, quote.volumeShares, asOf, cfg.minRvolHistory)
    : computeDailyRVOL(closedDaily, null, asOf, cfg.minRvolHistory);

  const volHist20 = closedDaily.slice(-20).map(b => b.volume);
  const medianVol20D = volHist20.length >= cfg.minRvolHistory ? median(volHist20) : null;
  const valHist20 = closedDaily.slice(-20).map(b => b.matchedValueVnd || (b.close * b.volume));
  const medianVal20D = valHist20.length >= cfg.minRvolHistory ? median(valHist20) : null;

  const prior60 = closedDaily.slice(-60);
  const high60D = prior60.length > 0 ? Math.max(...prior60.map(b => b.high)) : null;
  const low20D = closedDaily.slice(-20).length > 0 ? Math.min(...closedDaily.slice(-20).map(b => b.low)) : null;
  const high20D = closedDaily.slice(-20).length > 0 ? Math.max(...closedDaily.slice(-20).map(b => b.high)) : null;
  const drawdown60D = high60D && currentPrice ? parseFloat((((currentPrice - high60D) / high60D) * 100).toFixed(2)) : null;
  const distMA20Atr = ma20D && atrResultD.atr && currentPrice ? parseFloat(((currentPrice - ma20D) / atrResultD.atr).toFixed(2)) : null;
  const distMA9Atr = ma9D && atrResultD.atr && currentPrice ? parseFloat(((currentPrice - ma9D) / atrResultD.atr).toFixed(2)) : null;
  const distMA9Pct = ma9D && currentPrice ? parseFloat((((currentPrice - ma9D) / ma9D) * 100).toFixed(2)) : null;
  const atr14Pct = atrResultD.atr && currentPrice > 0 ? parseFloat(((atrResultD.atr / currentPrice) * 100).toFixed(2)) : null;

  // V4.0: VWAP thực tế từ Sở (`quote.avgVnd`) & Biên độ rút chân intraday chuẩn hóa ATR
  const vwapVnd = quote?.avgVnd > 0 ? quote.avgVnd : (currentBarD ? Math.round((currentBarD.high + currentBarD.low + currentBarD.close) / 3) : null);
  const priceVsVwapPct = vwapVnd && currentPrice ? parseFloat((((currentPrice - vwapVnd) / vwapVnd) * 100).toFixed(2)) : null;
  const dayLow = currentBarD?.low || quote?.lowVnd || currentPrice;
  const reboundFromLowPct = dayLow > 0 && currentPrice ? parseFloat((((currentPrice - dayLow) / dayLow) * 100).toFixed(2)) : 0;
  const reboundAtrMultiple = atrResultD.atr > 0 && dayLow > 0 && currentPrice
    ? parseFloat(((currentPrice - dayLow) / atrResultD.atr).toFixed(2))
    : 0;
  const refForLow = quote?.refPriceVnd || prevCloseD || 0;
  const lowFromRefPct = refForLow > 0 && dayLow > 0 ? parseFloat((((dayLow - refForLow) / refForLow) * 100).toFixed(2)) : 0;
  const effectiveChgPct = quote?.changePct ?? currentBarMetricsD?.returnPct ?? 0;
  const redToGreenFlip = atr14Pct !== null
    ? (lowFromRefPct <= -Math.max(1.5, atr14Pct * 0.75) && effectiveChgPct >= 0.2)
    : (lowFromRefPct <= -2.0 && effectiveChgPct >= 0.2);
  const projectedDayVol = quote
    ? Math.round((quote.volumeShares || 0) / Math.max(0.05, getSessionElapsedWeight(asOf)))
    : (currentBarD?.volume || 0);

  // Khung Tuần (MA20W/MA50W tính trên tuần đã đóng final; BB20W & RSI14W phản ánh cả giá hiện tại point-in-time không look-ahead)
  const closedWeekly = weeklyBars.filter(b => b.final);
  const closesW = closedWeekly.map(b => b.close);
  const ma20W = computeSMA(closesW, 20);
  const ma50W = computeSMA(closesW, 50);
  const weeklyTrend = ma20W && closesW.length > 0
    ? (closesW[closesW.length - 1] > ma20W ? 'UP' : 'DOWN')
    : 'UNKNOWN';

  const weeklyClosesPointInTime = Number.isFinite(currentPrice) && currentPrice > 0
    ? [...closesW, currentPrice]
    : closesW;
  const bb20W = computeBollingerBands(weeklyClosesPointInTime, 20, 2.0, currentPrice);
  const rsi14W = weeklyClosesPointInTime.length >= 15 ? computeWilderRSI(weeklyClosesPointInTime, 14) : null;
  const atr4W = closedWeekly.length >= 6 ? computeWilderATR(closedWeekly, 4).atr : null;
  const atr16W = closedWeekly.length >= 18 ? computeWilderATR(closedWeekly, 16).atr : null;
  const weeklyAtrCompression = atr4W && atr16W && atr16W > 0
    ? parseFloat((atr4W / atr16W).toFixed(2))
    : null;

  // Khung Tháng
  const closedMonthly = monthlyBars.filter(b => b.final);
  const closesM = closedMonthly.map(b => b.close);
  const ma12M = computeSMA(closesM, 12);
  const monthlyContext = ma12M && closesM.length > 0
    ? (closesM[closesM.length - 1] > ma12M ? 'ABOVE_MA12M' : 'BELOW_MA12M')
    : 'UNKNOWN';

  const monthlyClosesPointInTime = Number.isFinite(currentPrice) && currentPrice > 0
    ? [...closesM, currentPrice]
    : closesM;
  const bb20M = monthlyClosesPointInTime.length >= 20
    ? computeBollingerBands(monthlyClosesPointInTime, 20, 2.0, currentPrice)
    : computeBollingerBands(monthlyClosesPointInTime, 12, 2.0, currentPrice);
  const rsi14M = monthlyClosesPointInTime.length >= 15 ? computeWilderRSI(monthlyClosesPointInTime, 14) : null;

  // V6.0: Chu kỳ 1-3 năm, Fibonacci chu kỳ lớn, Độ chặt nền tích lũy 15p trước nổ & Tín hiệu Cá mập đánh thủng Đáy 1 giả
  const ma200D = computeSMA(closesD, 200);
  const cycle = computeCycleAndMacroSupport(baseDaily, currentPrice, dayLow);
  const surgeBase = computeRecentSurgeAndBaseTightness(baseDaily, ma20SeriesD, currentBarD, prevCloseD);
  const undercutSignal = computeUndercutAndDivergence(baseDaily, rsiSeriesD, currentBarD, currentPrice, dayLow, rsi14D);

  // Khung 15m (chỉ dùng các nến đã đóng final !== false)
  let m15 = null;
  const closedBars15m = Array.isArray(bars15m) ? bars15m.filter(b => b.final !== false) : [];
  if (closedBars15m.length >= 10) {
    const last15 = closedBars15m[closedBars15m.length - 1];
    const prev15 = closedBars15m[closedBars15m.length - 2];
    const closes15 = closedBars15m.map(b => b.close);
    const ema5_15 = computeEMASeries(closes15, 5);
    const ma10_15 = computeSMASeries(closes15, 10);
    const atr15 = computeWilderATR(closedBars15m, 14);
    const metrics15 = computeBarMetrics(last15, prev15.close);
    const rvol15 = computeRVOL15(closedBars15m, 20);
    m15 = {
      barsCount: closedBars15m.length,
      closedBars: closedBars15m,
      lastBar: last15,
      metrics: metrics15,
      rvol15,
      ema5: ema5_15[ema5_15.length - 1],
      ma10: ma10_15[ma10_15.length - 1],
      atr15: atr15.atr,
      atr15Prior: atr15.atrPrior,
      recentHigh5: Math.max(...closedBars15m.slice(-6, -1).map(b => b.high)),
      recentLow5: Math.min(...closedBars15m.slice(-6, -1).map(b => b.low)),
    };
  }

  // V3.0 (Fix P0-04): Relative Strength vs Benchmark đồng bộ ngày + gắn vnindexLive
  const seriesForRS = currentPrice && closedDaily.length > 0
    ? [...closedDaily, { dateStr: vnNow.dateStr, close: currentPrice }]
    : closedDaily;
  const closedBenchmark = benchmarkDailyBars.filter(b => !b.dateStr || b.dateStr < vnNow.dateStr);
  const benchBase = closedBenchmark.length >= 20 ? closedBenchmark : benchmarkDailyBars;
  const benchmarkForRS = vnindexLive?.index > 0 && benchBase.length > 0
    ? [...benchBase, { dateStr: vnNow.dateStr, close: vnindexLive.index }]
    : benchmarkDailyBars;

  const rs5 = computeRelativeStrength(seriesForRS, benchmarkForRS, 5);
  const rs20 = computeRelativeStrength(seriesForRS, benchmarkForRS, 20);

  return {
    symbol,
    asOf: asOf.toISOString(),
    currentPrice,
    prevCloseD,
    changePct: quote?.changePct ?? currentBarMetricsD?.returnPct ?? 0,
    matchedValueVnd: quote?.matchedValueVnd ?? currentBarD?.matchedValueVnd ?? 0,
    daily: {
      closedCount: closedDaily.length,
      closedBars: closedDaily,
      currentBar: currentBarD,
      currentMetrics: currentBarMetricsD,
      ma9: ma9D ? Math.round(ma9D) : null,
      ema9: ema9D ? Math.round(ema9D) : null,
      ema10: ema10D ? Math.round(ema10D) : null,
      ma20: ma20D ? Math.round(ma20D) : null,
      ma26: ma26D ? Math.round(ma26D) : null,
      ma50: ma50D ? Math.round(ma50D) : null,
      ma200: ma200D ? Math.round(ma200D) : null,
      ma9SlopePct: ma9SlopeD !== null ? parseFloat(ma9SlopeD.toFixed(2)) : null,
      ma20SlopePct: ma20SlopeD !== null ? parseFloat(ma20SlopeD.toFixed(2)) : null,
      ma50SlopePct: ma50SlopeD !== null ? parseFloat(ma50SlopeD.toFixed(2)) : null,
      atr5: atr5D ? Math.round(atr5D) : null,
      atr14: atrResultD.atr ? Math.round(atrResultD.atr) : null,
      atr14Prior: atrResultD.atrPrior ? Math.round(atrResultD.atrPrior) : null,
      atr20: atr20D ? Math.round(atr20D) : null,
      atr14Pct,
      vcpContractionRatio,
      rangeContractionRatio,
      daysAboveMA50_20,
      daysAboveMA20_20,
      upDownVolRatio8d,
      maxDownVol10d,
      projectedDayVol,
      rsi14: rsi14D,
      rsiMin5: Number.isFinite(rsiMin5D) ? rsiMin5D : null,
      rvolPartial: rvolDayPartial,
      medianVol20: medianVol20D,
      medianVal20: medianVal20D,
      high60D,
      high20D,
      low20D,
      drawdown60D,
      distMA9Atr,
      distMA9Pct,
      distMA20Atr,
      vwapVnd,
      priceVsVwapPct,
      reboundFromLowPct,
      reboundAtrMultiple,
      lowFromRefPct,
      redToGreenFlip,
      surgeBase,
      undercutSignal,
    },
    weekly: {
      closedCount: closedWeekly.length,
      closedBars: closedWeekly,
      ma20W: ma20W ? Math.round(ma20W) : null,
      ma50W: ma50W ? Math.round(ma50W) : null,
      trend: weeklyTrend,
      high20W: closedWeekly.length > 0 ? Math.max(...closedWeekly.slice(-20).map(b => b.high)) : null,
      low20W: closedWeekly.length > 0 ? Math.min(...closedWeekly.slice(-20).map(b => b.low)) : null,
      rsi14: rsi14W,
      bb20: bb20W,
      atrCompressionRatio: weeklyAtrCompression,
    },
    monthly: {
      closedCount: closedMonthly.length,
      ma12M: ma12M ? Math.round(ma12M) : null,
      context: monthlyContext,
      rsi14: rsi14M,
      bb20: bb20M,
    },
    cycle,
    m15,
    rs5,
    rs20,
    foreignNetValueVnd: quote?.foreignNetValueVnd ?? null,
    spreadPct: quote?.spreadPct ?? null,
  };
}

/**
 * V6.0: Tính Bollinger Bands chuẩn không look-ahead cho khung Tuần / Tháng / Ngày
 */
function computeBollingerBands(closes = [], period = 20, mult = 2.0, refPrice = null) {
  if (!Array.isArray(closes) || closes.length < period) return null;
  const slice = closes.slice(-period);
  if (!slice.every(Number.isFinite)) return null;
  const mid = slice.reduce((s, v) => s + v, 0) / period;
  if (mid <= 0) return null;
  let variance = 0;
  for (const v of slice) variance += (v - mid) ** 2;
  const std = Math.sqrt(variance / period);
  const upper = mid + mult * std;
  const minSliceVal = Math.min(...slice);
  const lower = Math.max(Math.round(minSliceVal * 0.72), Math.round(mid - mult * std));
  const px = Number.isFinite(refPrice) && refPrice > 0 ? refPrice : slice[slice.length - 1];
  const bandSpan = Math.max(1, upper - lower);
  const pctB = parseFloat(((px - lower) / bandSpan).toFixed(3));
  const distToLowerPct = lower > 0 ? parseFloat((((px - lower) / lower) * 100).toFixed(2)) : null;
  const bandwidthPct = parseFloat((((upper - lower) / mid) * 100).toFixed(2));
  return {
    period,
    upper: Math.round(upper),
    mid: Math.round(mid),
    lower: Math.round(lower),
    std: Math.round(std),
    pctB,
    distToLowerPct,
    bandwidthPct,
  };
}

/**
 * V6.0: Phân tích Đỉnh/Đáy Chu kỳ 1-3 Năm & Thang Fibonacci Chu Kỳ (Zero Look-Ahead)
 */
function computeCycleAndMacroSupport(baseDaily = [], currentPrice = null, currentDayLow = null) {
  if (!Array.isArray(baseDaily) || baseDaily.length < 40 || !Number.isFinite(currentPrice) || currentPrice <= 0) {
    return null;
  }
  const win1Y = baseDaily.slice(-252);
  const win2Y = baseDaily.slice(-500);
  const win3Y = baseDaily.slice(-760);

  const high1Y = Math.max(...win1Y.map(b => b.high));
  const low1Y = Math.min(...win1Y.map(b => b.low));
  const high2Y = Math.max(...win2Y.map(b => b.high));
  const low2Y = Math.min(...win2Y.map(b => b.low));
  const high3Y = Math.max(...win3Y.map(b => b.high));
  const low3Y = Math.min(...win3Y.map(b => b.low));

  const drawdown1YPct = high1Y > 0 ? parseFloat((((currentPrice - high1Y) / high1Y) * 100).toFixed(2)) : null;
  const drawdown2YPct = high2Y > 0 ? parseFloat((((currentPrice - high2Y) / high2Y) * 100).toFixed(2)) : null;
  const percentile3Y = high3Y > low3Y
    ? parseFloat(Math.max(0, Math.min(1, (currentPrice - low3Y) / (high3Y - low3Y))).toFixed(3))
    : 0.5;

  // Tìm đỉnh chu kỳ 2 năm và chân sóng lớn TRƯỚC đỉnh đó để kẻ Fibonacci thoái lui chu kỳ thật sự
  const peakIdx = win2Y.findIndex(b => b.high === high2Y);
  const peakBar = win2Y[peakIdx] || win2Y[win2Y.length - 1];
  const prePeakWindow = peakIdx >= 25
    ? win2Y.slice(0, peakIdx + 1)
    : win2Y.slice(0, Math.max(10, win2Y.length - 40));
  const cycleAnchorLow = prePeakWindow.length > 0
    ? Math.min(...prePeakWindow.map(b => b.low))
    : low2Y;
  const cycleSpan = Math.max(0, high2Y - cycleAnchorLow);
  const meaningfulWave = cycleAnchorLow > 0 && (cycleSpan / cycleAnchorLow) >= 0.25;

  // cycleFibPos = 1.0 tại đỉnh chu kỳ, 0.382 khi đã chỉnh 61.8% sóng tăng, 0.236 khi đã chỉnh 76.4% sóng tăng, 0.0 tại chân sóng lớn
  const effLow = Number.isFinite(currentDayLow) && currentDayLow > 0 ? Math.min(currentPrice, currentDayLow) : currentPrice;
  const cycleFibPos = cycleSpan > 0
    ? parseFloat(((currentPrice - cycleAnchorLow) / cycleSpan).toFixed(3))
    : 0.5;
  const cycleFibLowPos = cycleSpan > 0
    ? parseFloat(((effLow - cycleAnchorLow) / cycleSpan).toFixed(3))
    : cycleFibPos;

  return {
    barsAnalyzed: win3Y.length,
    high1Y: Math.round(high1Y),
    low1Y: Math.round(low1Y),
    high2Y: Math.round(high2Y),
    low2Y: Math.round(low2Y),
    high3Y: Math.round(high3Y),
    low3Y: Math.round(low3Y),
    peakDate2Y: peakBar?.dateStr || null,
    drawdown1YPct,
    drawdown2YPct,
    percentile3Y,
    meaningfulWave,
    cycleAnchorLow: Math.round(cycleAnchorLow),
    cyclePeakHigh: Math.round(high2Y),
    cycleFibPos,
    cycleFibLowPos,
    fibLevels: {
      fib618: Math.round(cycleAnchorLow + 0.618 * cycleSpan),
      fib500: Math.round(cycleAnchorLow + 0.500 * cycleSpan),
      fib382: Math.round(cycleAnchorLow + 0.382 * cycleSpan),
      fib236: Math.round(cycleAnchorLow + 0.236 * cycleSpan),
      cycleLow: Math.round(cycleAnchorLow),
    },
  };
}

/**
 * V6.0: Kiểm định cây nến nổ gần nhất (trong 6 phiên) & Độ chặt của Nền Tích Lũy 15 phiên TRƯỚC cây nổ
 * (Phục vụ phân hóa DNA Chặt FPT vs DNA Lỏng BSI/FTS/Chứng khoán sau phiên tăng trần +5.5%..+7%)
 */
function computeRecentSurgeAndBaseTightness(baseDaily = [], ma20Series = [], currentBarD = null, prevCloseD = null) {
  if (!Array.isArray(baseDaily) || baseDaily.length < 22) return null;

  // Ghép nến hôm nay nếu là nến mới sau chuỗi baseDaily
  const series = [...baseDaily];
  if (currentBarD && currentBarD.dateStr && series[series.length - 1]?.dateStr !== currentBarD.dateStr) {
    series.push(currentBarD);
  }
  const n = series.length;

  // Quét ngược tối đa 6 phiên gần nhất để tìm phiên bùng nổ >= +4.2%
  let surgeIdx = -1;
  let surgePct = 0;
  for (let i = n - 1; i >= Math.max(18, n - 6); i--) {
    const prevC = series[i - 1]?.close || 0;
    if (prevC <= 0) continue;
    const chg = ((series[i].close - prevC) / prevC) * 100;
    if (chg >= 4.2) {
      surgeIdx = i;
      surgePct = parseFloat(chg.toFixed(2));
      break;
    }
  }

  // Đo độ chặt của 15 phiên ngay trước điểm đang xét (hoặc ngay trước cây nổ nếu vừa có cây nổ)
  const anchorIdx = surgeIdx >= 16 ? surgeIdx : n - 1;
  const baseSlice = series.slice(Math.max(0, anchorIdx - 15), anchorIdx);
  if (baseSlice.length < 10) return null;

  const baseHigh = Math.max(...baseSlice.map(b => b.high));
  const baseLow = Math.min(...baseSlice.map(b => b.low));
  const baseWidthPct = baseLow > 0 ? parseFloat((((baseHigh - baseLow) / baseLow) * 100).toFixed(2)) : 99;
  const preIdx = Math.min(anchorIdx - 1, ma20Series.length - 1);
  const preMa20 = preIdx >= 0 ? ma20Series[preIdx] : null;
  const preClose = series[anchorIdx - 1]?.close || null;
  const preSurgeDistMa20Pct = preMa20 && preClose
    ? parseFloat((((preClose - preMa20) / preMa20) * 100).toFixed(2))
    : 0;

  const surgeBar = surgeIdx >= 0 ? series[surgeIdx] : null;
  const surgeMidpointVnd = surgeBar ? Math.round((surgeBar.open + surgeBar.close) / 2) : null;

  return {
    hasRecentSurge: surgeIdx >= 0,
    daysSinceSurge: surgeIdx >= 0 ? (n - 1 - surgeIdx) : null,
    surgeDate: surgeBar?.dateStr || null,
    surgePct,
    surgeOpenVnd: surgeBar ? Math.round(surgeBar.open) : null,
    surgeCloseVnd: surgeBar ? Math.round(surgeBar.close) : null,
    surgeLowVnd: surgeBar ? Math.round(surgeBar.low) : null,
    surgeMidpointVnd,
    baseHighVnd: Math.round(baseHigh),
    baseLowVnd: Math.round(baseLow),
    baseWidth15dPct: baseWidthPct,
    preSurgeDistMa20Pct,
    isTightPriorBase: baseWidthPct <= (STOCK_HUNTER_CONFIG.triTierMorning?.maxTightBaseWidth15dPct || 15.0) &&
      preSurgeDistMa20Pct <= (STOCK_HUNTER_CONFIG.triTierMorning?.maxPreSurgeDistMa20Pct || 6.5),
  };
}

/**
 * V6.0: Nhận diện Chiêu Trò Cá Mập Đánh Thủng Đáy 1 Giả (Undercut + Phân kỳ dương RSI / Rút chân)
 * & Đạp Gãy Nền Ngang 2-3 Đáy Cuối Chu Kỳ (Triple-Bottom Final Washout)
 */
function computeUndercutAndDivergence(baseDaily = [], rsiSeriesD = [], currentBarD = null, currentPrice = null, dayLow = null, curRsiD = null) {
  if (!Array.isArray(baseDaily) || baseDaily.length < 30 || !Number.isFinite(currentPrice)) return null;

  // Vùng đáy tham chiếu (Đáy 1) trong cửa sổ [-28 .. -4] phiên trước (cách tối thiểu 3 phiên để là 2 nhịp đáy riêng biệt)
  const n = baseDaily.length;
  const startIdx = Math.max(5, n - 28);
  const endIdx = Math.max(startIdx + 3, n - 3);
  let bottom1Low = Infinity;
  let bottom1Idx = -1;
  for (let i = startIdx; i < endIdx; i++) {
    if (baseDaily[i].low < bottom1Low) {
      bottom1Low = baseDaily[i].low;
      bottom1Idx = i;
    }
  }
  if (!Number.isFinite(bottom1Low) || bottom1Idx < 0) return null;

  const bottom1Rsi = Number.isFinite(rsiSeriesD[bottom1Idx]) ? rsiSeriesD[bottom1Idx] : null;
  const recent3Lows = baseDaily.slice(-3).map(b => b.low);
  const probeLow = Math.min(Number.isFinite(dayLow) && dayLow > 0 ? dayLow : currentPrice, ...recent3Lows);
  const undercutDepthPct = parseFloat((((probeLow - bottom1Low) / bottom1Low) * 100).toFixed(2));

  // Thủng nhẹ hoặc chớm thủng Đáy 1 từ +0.4% tới -7.5%
  const didUndercutBottom1 = undercutDepthPct <= 0.4 && undercutDepthPct >= -7.5;
  const reclaimedBottom1 = didUndercutBottom1 && currentPrice >= bottom1Low * 0.996;
  const bullishRsiDivergence = didUndercutBottom1 &&
    Number.isFinite(curRsiD) &&
    Number.isFinite(bottom1Rsi) &&
    curRsiD >= bottom1Rsi + 1.2 &&
    bottom1Rsi <= 38;

  // Nhận diện 2-3 đáy đi ngang rồi rũ cuối (đếm số cụm ngày chạm quanh bottom1Low ±2.2% trong 30 phiên)
  let touchClusters = 0;
  let lastClusterIdx = -10;
  for (let i = startIdx; i < n; i++) {
    if (i - lastClusterIdx >= 4 && Math.abs(baseDaily[i].low - bottom1Low) / bottom1Low <= 0.022) {
      touchClusters++;
      lastClusterIdx = i;
    }
  }
  const isMultiBottomWashout = touchClusters >= 2 && undercutDepthPct <= -0.5 && undercutDepthPct >= -7.0;

  return {
    bottom1LowVnd: Math.round(bottom1Low),
    bottom1Date: baseDaily[bottom1Idx]?.dateStr || null,
    bottom1Rsi,
    undercutDepthPct,
    didUndercutBottom1,
    reclaimedBottom1,
    bullishRsiDivergence,
    touchClusters,
    isMultiBottomWashout,
  };
}

module.exports = {
  median,
  computeBarMetrics,
  computeSMA,
  computeSMASeries,
  computeEMASeries,
  computeMASlopePct,
  computeWilderATR,
  computeWilderRSI,
  computeWilderRSISeries,
  computeBollingerBands,
  computeCycleAndMacroSupport,
  computeRecentSurgeAndBaseTightness,
  computeUndercutAndDivergence,
  computeRVOL15,
  computeDailyRVOL,
  computeRelativeStrength,
  computeSymbolFeatures,
};

