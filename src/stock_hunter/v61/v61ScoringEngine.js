/**
 * AI STOCK HUNTER V6.1 - Core Scoring, Partition (T/W/B), 5-Factor Audit & V6 Daily 100-pt Engine
 * TUYỆT ĐỐI CÁCH LY (WEIGHT = 0) với mọi nhãn M5 và phân tích ATC!
 * Chỉ sử dụng dữ liệu OHLCV ngày đã hoàn tất <= evalDateStr (hoặc trước giờ khóa sáng).
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { getQualityProfile } = require('../config/qualityProfiles');
const { computeSMASeries, computeEMASeries, computeWilderATR, computeWilderRSI, median } = require('../engines/features');
const { getPriceBand } = require('../core/tickRules');

function mean(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const finite = arr.filter(Number.isFinite);
  if (finite.length === 0) return null;
  return finite.reduce((a, b) => a + b, 0) / finite.length;
}

/**
 * Thứ hạng bách phân vị P(x) tăng dần chia số quan sát × 100, hạng bằng nhau lấy trung bình.
 */
function computePercentileMap(entries = [], valueFn) {
  const valid = [];
  for (const e of entries) {
    const v = valueFn(e);
    if (Number.isFinite(v)) valid.push({ key: e.symbol, v });
  }
  const n = valid.length;
  const out = new Map();
  if (n === 0) return out;
  valid.sort((a, b) => a.v - b.v);

  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && valid[j + 1].v === valid[i].v) j++;
    // 1-based average rank for ties: ((i + 1) + (j + 1)) / 2
    const avgRank = (i + j + 2) / 2;
    const pct = (avgRank / n) * 100;
    for (let k = i; k <= j; k++) {
      out.set(valid[k].key, pct);
    }
    i = j + 1;
  }
  return out;
}

function computeMACDSeries(closes = []) {
  if (!Array.isArray(closes) || closes.length < 35) return null;
  const ema12 = computeEMASeries(closes, 12);
  const ema26 = computeEMASeries(closes, 26);
  const macdLine = [];
  for (let i = 0; i < closes.length; i++) {
    if (Number.isFinite(ema12[i]) && Number.isFinite(ema26[i])) {
      macdLine.push(ema12[i] - ema26[i]);
    }
  }
  if (macdLine.length < 9) return null;
  const sig = computeEMASeries(macdLine, 9);
  const lastM = macdLine[macdLine.length - 1];
  const lastS = sig[sig.length - 1];
  const prevM = macdLine[macdLine.length - 2];
  const prevS = sig[sig.length - 2];
  if (!Number.isFinite(lastM) || !Number.isFinite(lastS)) return null;
  return {
    macd: Math.round(lastM),
    signal: Math.round(lastS),
    hist: Math.round(lastM - lastS),
    prevHist: Number.isFinite(prevM) && Number.isFinite(prevS) ? Math.round(prevM - prevS) : null,
  };
}

function computeIchimokuSnapshot(bars = []) {
  if (!Array.isArray(bars) || bars.length < 52) return null;
  const hlMid = (slice) => (Math.max(...slice.map(b => b.high)) + Math.min(...slice.map(b => b.low))) / 2;
  const tenkan9 = hlMid(bars.slice(-9));
  const kijun26 = hlMid(bars.slice(-26));
  // Senkou Span A/B shifted forward 26 bars -> current cloud comes from 26 bars ago
  let cloudA = null;
  let cloudB = null;
  if (bars.length >= 78) {
    const shifted = bars.slice(0, -26);
    const tShift = hlMid(shifted.slice(-9));
    const kShift = hlMid(shifted.slice(-26));
    cloudA = (tShift + kShift) / 2;
    cloudB = hlMid(shifted.slice(-52));
  } else {
    cloudA = (tenkan9 + kijun26) / 2;
    cloudB = hlMid(bars.slice(-52));
  }
  return {
    tenkan9: Math.round(tenkan9),
    kijun26: Math.round(kijun26),
    cloudA: Math.round(cloudA),
    cloudB: Math.round(cloudB),
    cloudTop: Math.round(Math.max(cloudA, cloudB)),
    cloudBottom: Math.round(Math.min(cloudA, cloudB)),
  };
}

function computeAlignedReturnDiff(symBars = [], vniBars = [], lookback = 20) {
  if (!Array.isArray(symBars) || !Array.isArray(vniBars)) return null;
  if (symBars.length <= lookback || vniBars.length <= lookback) return null;
  const vniMap = new Map();
  for (const b of vniBars) {
    if (b?.dateStr && Number.isFinite(b.close) && b.close > 0) vniMap.set(b.dateStr, b.close);
  }
  const aligned = [];
  for (const s of symBars) {
    if (s?.dateStr && Number.isFinite(s.close) && s.close > 0 && vniMap.has(s.dateStr)) {
      aligned.push({ sc: s.close, bc: vniMap.get(s.dateStr) });
    }
  }
  if (aligned.length <= lookback) return null;
  const cur = aligned[aligned.length - 1];
  const prev = aligned[aligned.length - 1 - lookback];
  if (prev.sc <= 0 || prev.bc <= 0) return null;
  const sRet = ((cur.sc - prev.sc) / prev.sc) * 100;
  const bRet = ((cur.bc - prev.bc) / prev.bc) * 100;
  return sRet - bRet;
}

function computeCmf20(bars = []) {
  if (!Array.isArray(bars) || bars.length < 20) return null;
  const slice = bars.slice(-20);
  let num = 0;
  let den = 0;
  for (const b of slice) {
    const v = b.volume || 0;
    const range = b.high - b.low;
    const mfm = range > 1e-9 ? ((2 * b.close - b.high - b.low) / range) : 0;
    num += v * mfm;
    den += v;
  }
  if (den <= 0) return null;
  return num / den;
}

function computeLiquidityTier(tv20Bil) {
  if (!Number.isFinite(tv20Bil) || tv20Bil <= 0) return 'UNKNOWN';
  if (tv20Bil >= 100) return '>=100';
  if (tv20Bil >= 50) return '50-<100';
  if (tv20Bil >= 20) return '20-<50';
  if (tv20Bil >= 10) return '10-<20';
  return '<10';
}

function computeSymbolStructure(bars = []) {
  if (!Array.isArray(bars) || bars.length < 15) return 'UNKNOWN';
  const win = bars.slice(-40);
  const half = Math.floor(win.length / 2);
  const first = win.slice(0, half);
  const second = win.slice(half);
  const h1 = Math.max(...first.map(b => b.high));
  const l1 = Math.min(...first.map(b => b.low));
  const h2 = Math.max(...second.map(b => b.high));
  const l2 = Math.min(...second.map(b => b.low));
  if (h2 > h1 && l2 > l1) return 'HH_HL';
  if (h2 < h1 && l2 < l1) return 'LH_LL';
  return 'RANGE';
}

/**
 * Mẫu VJC sớm trước bùng nổ: trong 5 phiên có nến tăng vượt thị trường, sau đó điều chỉnh KL thấp hơn phiên tăng,
 * giữ/lấy lại nền, đóng nửa trên, chú ý nâng đáy.
 */
function detectVjcEarlyPattern(bars = [], vniBars = []) {
  if (!Array.isArray(bars) || bars.length < 12) return { matched: false };
  const vniMap = new Map((vniBars || []).map(b => [b.dateStr, b.close]));
  const n = bars.length;
  const latest = bars[n - 1];
  const latestRange = latest.high - latest.low;
  const latestClv = latestRange > 1e-9 ? (latest.close - latest.low) / latestRange : 0.5;

  // Tìm phiên tăng mạnh vượt VNI trong cửa sổ [n-6 .. n-2]
  for (let i = n - 2; i >= Math.max(1, n - 6); i--) {
    const b = bars[i];
    const p = bars[i - 1];
    if (!p || p.close <= 0) continue;
    const stockRet = ((b.close - p.close) / p.close) * 100;
    const vCur = vniMap.get(b.dateStr);
    const vPrev = vniMap.get(p.dateStr);
    const vniRet = vCur && vPrev ? ((vCur - vPrev) / vPrev) * 100 : 0;
    const outperf = stockRet - vniRet;
    if (stockRet >= 1.5 && outperf >= 1.0 && b.close > b.open && b.volume > 0) {
      const pullBars = bars.slice(i + 1);
      if (pullBars.length === 0) continue;
      const pullAvgVol = mean(pullBars.map(x => x.volume)) || 0;
      const volRatio = pullAvgVol / b.volume;
      const bodySpan = b.close - b.open;
      const retraceRatio = bodySpan > 0 ? (b.close - latest.close) / bodySpan : 0;
      const heldBase = latest.low >= b.low * 0.995 && latest.close >= b.open;
      const upperHalfClose = latestClv >= 0.48;
      if (volRatio < 0.92 && heldBase && retraceRatio <= 0.78 && upperHalfClose) {
        return {
          matched: true,
          impulseDate: b.dateStr,
          impulseRetPct: parseFloat(stockRet.toFixed(2)),
          outperfPct: parseFloat(outperf.toFixed(2)),
          retracePct: parseFloat((Math.max(0, retraceRatio) * 100).toFixed(1)),
          pullbackVolPct: parseFloat((volRatio * 100).toFixed(1)),
          higherLow: latest.low > p.low,
        };
      }
    }
  }
  return { matched: false };
}

/**
 * Bộ lọc NKG thử nghiệm (V2-C): giảm >=4% trong 5 phiên, C cách đáy 20p <=3%, TV20 >=20 tỷ, kèm cờ ngoại mua ròng 6-8/8.
 */
function detectNkgFilter({ ret5dPct, close, low20, tv20Bil, smProfile }) {
  const step1Drop5d = Number.isFinite(ret5dPct) && ret5dPct <= -4.0;
  const step2NearLow20 = Number.isFinite(close) && Number.isFinite(low20) && low20 > 0 && ((close / low20) - 1) * 100 <= 3.0;
  const step3Tv20 = Number.isFinite(tv20Bil) && tv20Bil >= 20;
  const matched = step1Drop5d && step2NearLow20 && step3Tv20;

  let foreignBuyDays8 = null;
  let foreignNet8Bil = null;
  let foreign6to8Flag = false;
  if (smProfile && Array.isArray(smProfile.historyRows) && smProfile.historyRows.length > 0) {
    const last8 = smProfile.historyRows.slice(-8);
    foreignBuyDays8 = last8.filter(r => (r.netValVnd ?? r.netVol ?? 0) > 0).length;
    foreignNet8Bil = parseFloat((last8.reduce((s, r) => s + (r.netValVnd || 0), 0) / 1e9).toFixed(2));
    foreign6to8Flag = last8.length >= 8 && foreignBuyDays8 >= 6;
  } else if (smProfile && Number.isFinite(smProfile.consecutiveForeignBuyDays)) {
    foreignBuyDays8 = Math.min(8, smProfile.consecutiveForeignBuyDays);
    foreign6to8Flag = foreignBuyDays8 >= 6;
  }

  return {
    step1Drop5d,
    step2NearLow20,
    step3Tv20,
    matched,
    foreignBuyDays8,
    foreignNet8Bil,
    foreign6to8Flag,
  };
}

/**
 * Tính toàn bộ chỉ số nền V6.1 cho 1 mã tại evalDateStr (HOÀN TOÀN KHÔNG ĐỌC M5/ATC).
 */
function computeV61SymbolBaseMetrics({
  inst,
  dailyBars = [],
  weeklyBars = [],
  monthlyBars = [],
  bars15m = [],
  vnindexBars = [],
  smProfile = null,
  fundData = null,
  metadata = {},
  evalDateStr = null,
  liveQuote = null,
}) {
  const sym = inst.symbol;
  const ex = (inst.exchange || 'HOSE').toUpperCase();
  const profile = getQualityProfile(sym);
  const status = String(metadata.status || profile.status || 'ACTIVE').toUpperCase();

  const filteredD = evalDateStr ? dailyBars.filter(b => b.dateStr <= evalDateStr) : dailyBars;
  const filteredVni = evalDateStr ? vnindexBars.filter(b => b.dateStr <= evalDateStr) : vnindexBars;
  const cleanD = filteredD.filter(b => b && b.close > 0 && b.high >= b.low && b.volume >= 0);

  if (['SUSPENDED', 'HALTED'].includes(status)) {
    return {
      symbol: sym, inst, exchange: ex, sector: inst.sector, sectorCode: inst.sectorCode,
      isVn30: Boolean(inst.isVn30), isOutOfSample: Boolean(inst.isOutOfSample),
      dataGate: 'NO_TRADE_SUSPENDED', qualifiedTech: false, barsCount: cleanD.length,
      profile, status,
    };
  }
  if (cleanD.length === 0) {
    return {
      symbol: sym, inst, exchange: ex, sector: inst.sector, sectorCode: inst.sectorCode,
      isVn30: Boolean(inst.isVn30), isOutOfSample: Boolean(inst.isOutOfSample),
      dataGate: 'NO_DATA', qualifiedTech: false, barsCount: 0,
      profile, status,
    };
  }

  const latest = cleanD[cleanD.length - 1];
  const prev = cleanD.length > 1 ? cleanD[cleanD.length - 2] : null;
  const prevC = prev?.close || latest.open || latest.close;
  const close = latest.close;
  const closes = cleanD.map(b => b.close);
  const vols = cleanD.map(b => b.volume);

  const ma9S = computeSMASeries(closes, 9);
  const ma20S = computeSMASeries(closes, 20);
  const ma26S = computeSMASeries(closes, 26);
  const ma50S = computeSMASeries(closes, 50);
  const ma200S = computeSMASeries(closes, 200);
  const ma9 = ma9S.length ? ma9S[ma9S.length - 1] : null;
  const ma20 = ma20S.length ? ma20S[ma20S.length - 1] : null;
  const ma20Prev5 = ma20S.length >= 6 ? ma20S[ma20S.length - 6] : null;
  const ma26 = ma26S.length ? ma26S[ma26S.length - 1] : null;
  const ma50 = ma50S.length ? ma50S[ma50S.length - 1] : null;
  const ma200 = ma200S.length ? ma200S[ma200S.length - 1] : null;

  const atrRes = computeWilderATR(cleanD, 14);
  const atr14 = atrRes.atr;
  const rsi14 = computeWilderRSI(closes, 14);
  const macd = computeMACDSeries(closes);
  const ichimoku = computeIchimokuSnapshot(cleanD);

  const ret1dPct = prevC > 0 ? ((close - prevC) / prevC) * 100 : 0;
  const ret5dPct = cleanD.length >= 6 ? ((close - cleanD[cleanD.length - 6].close) / cleanD[cleanD.length - 6].close) * 100 : null;
  const ret20dPct = cleanD.length >= 21 ? ((close - cleanD[cleanD.length - 21].close) / cleanD[cleanD.length - 21].close) * 100 : null;

  const rs5 = computeAlignedReturnDiff(cleanD, filteredVni, 5);
  const rs20 = computeAlignedReturnDiff(cleanD, filteredVni, 20);

  // TV20 = median 20d matched value (billion VND); note estimated if from C * volume
  const last20 = cleanD.slice(-20);
  const val20Arr = last20.map(b => (b.matchedValueVnd || (b.close * b.volume)));
  const tv20Estimated = last20.some(b => b.matchedValueEstimated !== false);
  const tv20Vnd = median(val20Arr) || 0;
  const tv20Bil = tv20Vnd / 1e9;
  const liqTier = computeLiquidityTier(tv20Bil);

  // High / Low 20, 60, 120 including today (latest)
  const high20 = Math.max(...last20.map(b => b.high));
  const low20 = Math.min(...last20.map(b => b.low));
  const last60 = cleanD.slice(-60);
  const high60 = Math.max(...last60.map(b => b.high));
  const low60 = Math.min(...last60.map(b => b.low));
  const last120 = cleanD.slice(-120);
  const high120 = Math.max(...last120.map(b => b.high));
  const low120 = Math.min(...last120.map(b => b.low));

  // Prior 20 low break & reclaim check
  const prior20Low = cleanD.length >= 21 ? Math.min(...cleanD.slice(-21, -1).map(b => b.low)) : null;
  const brokeLow20 = prior20Low !== null && latest.low < prior20Low;
  const reclaimedLow20 = brokeLow20 && close >= prior20Low;

  const cmf20 = computeCmf20(cleanD);
  const avgVol5 = vols.length >= 5 ? mean(vols.slice(-5)) : null;
  const avgVolPrior20ForRv5 = vols.length >= 25 ? mean(vols.slice(-25, -5)) : null;
  const rv5 = avgVol5 !== null && avgVolPrior20ForRv5 !== null && avgVolPrior20ForRv5 > 0
    ? avgVol5 / avgVolPrior20ForRv5
    : null;

  const prior20AvgVol = vols.length >= 21 ? mean(vols.slice(-21, -1)) : (vols.length >= 5 ? mean(vols.slice(0, -1)) : null);
  const volVsPrior20Avg = prior20AvgVol !== null && prior20AvgVol > 0 ? latest.volume / prior20AvgVol : null;

  const dayRange = latest.high - latest.low;
  const clv = dayRange > 1e-9 ? (close - latest.low) / dayRange : 0.5;
  const upperWickRatio = dayRange > 1e-9 ? (latest.high - Math.max(latest.open, close)) / dayRange : 0;
  const lowerWickRatio = dayRange > 1e-9 ? (Math.min(latest.open, close) - latest.low) / dayRange : 0;

  // K = 40 if C>=MA20 + 30 if C>=MA50 + 30 if MA20 > MA20_prev5
  const K = (ma20 !== null && close >= ma20 ? 40 : 0)
    + (ma50 !== null && close >= ma50 ? 30 : 0)
    + (ma20 !== null && ma20Prev5 !== null && ma20 > ma20Prev5 ? 30 : 0);

  const distHigh20Atr = (atr14 && atr14 > 0) ? (close - high20) / atr14 : null;
  const distLow20Atr = (atr14 && atr14 > 0) ? (low20 - close) / atr14 : null;
  const oneMinusCloseOverLow20 = low20 > 0 ? 1 - (close / low20) : null;
  const drawdown20Pct = high20 > 0 ? ((close - high20) / high20) * 100 : null;
  const drawdown60Pct = high60 > 0 ? ((close - high60) / high60) * 100 : null;
  const drawdown120Pct = high120 > 0 ? ((close - high120) / high120) * 100 : null;

  // Floor & Exit-floor detection
  const band = getPriceBand(prevC, ex);
  const floorPx = band.floor;
  const ceilPx = band.ceiling;
  const isAtFloor = floorPx > 0 && close <= floorPx + 1e-6;
  const isEscapedFloor = floorPx > 0 && latest.low <= floorPx + 1e-6 && close > floorPx;
  const isAtCeiling = ceilPx > 0 && close >= ceilPx - 1e-6;
  const isFloorLocked = Boolean(liveQuote?.isLimitDownLocked) || (isAtFloor && latest.high <= floorPx + 1e-6 && dayRange <= 1e-6);

  const structure = computeSymbolStructure(cleanD);
  const vjcEarly = detectVjcEarlyPattern(cleanD, filteredVni);
  const nkgFilter = detectNkgFilter({ ret5dPct, close, low20, tv20Bil, smProfile });

  // Weekly & Monthly context
  const wCloses = (weeklyBars || []).filter(b => b.final !== false).map(b => b.close);
  const ma20W = wCloses.length >= 20 ? mean(wCloses.slice(-20)) : null;
  const rsi14W = wCloses.length >= 15 ? computeWilderRSI(wCloses, 14) : null;
  const mCloses = (monthlyBars || []).filter(b => b.final !== false).map(b => b.close);
  const ma12M = mCloses.length >= 12 ? mean(mCloses.slice(-12)) : null;

  // Data Gate
  let dataGate = 'FULL_CORE';
  if (cleanD.length < 20) dataGate = 'EOD_ONLY';
  else if (cleanD.length < 50 || !Number.isFinite(ma50) || !Number.isFinite(rs20)) dataGate = 'PARTIAL_TECH';
  else if (latest.volume === 0) dataGate = 'NO_TRADE_SUSPENDED';

  const qualifiedTech = cleanD.length >= 20 && tv20Bil >= 5 && dataGate !== 'NO_TRADE_SUSPENDED';

  // Volume contraction check (last 5 vs prior 15)
  const vol5Avg = vols.length >= 5 ? mean(vols.slice(-5)) : null;
  const vol15Prior = vols.length >= 20 ? mean(vols.slice(-20, -5)) : null;
  const volContracted = vol5Avg !== null && vol15Prior !== null && vol15Prior > 0 && (vol5Avg / vol15Prior) <= 0.85;
  const closePosVsRange20 = high20 > low20 ? (close - low20) / (high20 - low20) : 0.5;

  // Base breakout / near breakout (pre-move vs already ran)
  const prevHigh20 = cleanD.length >= 21 ? Math.max(...cleanD.slice(-21, -1).map(b => b.high)) : high20;
  const brokePrevHigh20 = close > prevHigh20;
  const alreadyRan = (ret5dPct !== null && ret5dPct >= 7.0) || (ma20 !== null && close > ma20 * 1.09);

  return {
    symbol: sym,
    inst,
    exchange: ex,
    sector: inst.sector,
    sectorCode: inst.sectorCode,
    riskCluster: inst.riskCluster,
    isVn30: Boolean(inst.isVn30),
    isCore31: Boolean(inst.isCore31),
    isViettelGroup: Boolean(inst.isViettelGroup),
    isOutOfSample: Boolean(inst.isOutOfSample),
    dataGate,
    qualifiedTech,
    barsCount: cleanD.length,
    bars: cleanD,
    latestBar: latest,
    prevBar: prev,
    evalDateStr: latest.dateStr,
    close,
    open: latest.open,
    high: latest.high,
    low: latest.low,
    prevClose: prevC,
    volume: latest.volume,
    floorPx,
    ceilPx,
    isAtFloor,
    isEscapedFloor,
    isAtCeiling,
    isFloorLocked,
    ret1dPct,
    ret5dPct,
    ret20dPct,
    rs5,
    rs20,
    tv20Vnd,
    tv20Bil,
    tv20Estimated,
    liqTier,
    ma9,
    ma20,
    ma20Prev5,
    ma26,
    ma50,
    ma200,
    ma20W,
    rsi14W,
    ma12M,
    atr14,
    atr14Pct: atr14 && close > 0 ? (atr14 / close) * 100 : null,
    rsi14,
    macd,
    ichimoku,
    high20,
    low20,
    high60,
    low60,
    high120,
    low120,
    prevHigh20,
    brokePrevHigh20,
    brokeLow20,
    reclaimedLow20,
    cmf20,
    rv5,
    volVsPrior20Avg,
    clv,
    upperWickRatio,
    lowerWickRatio,
    K,
    distHigh20Atr,
    distLow20Atr,
    oneMinusCloseOverLow20,
    drawdown20Pct,
    drawdown60Pct,
    drawdown120Pct,
    closePosVsRange20,
    volContracted,
    alreadyRan,
    structure,
    vjcEarly,
    nkgFilter,
    smProfile,
    fundData,
    profile,
    status,
    bars15m: bars15m || [],
  };
}

/**
 * Xếp loại trạng thái thị trường V5.0 (A/B/C/D/E/F) từ dữ liệu hoàn tất <= evalDateStr.
 */
function classifyV5MarketState({ vnindexBars = [], vn30Bars = [], metricsList = [], evalDateStr = null }) {
  const vni = (evalDateStr ? vnindexBars.filter(b => b.dateStr <= evalDateStr) : vnindexBars).filter(b => b && b.close > 0);
  const v30 = (evalDateStr ? vn30Bars.filter(b => b.dateStr <= evalDateStr) : vn30Bars).filter(b => b && b.close > 0);

  const latestVni = vni[vni.length - 1] || null;
  const prevVni = vni.length > 1 ? vni[vni.length - 2] : null;
  const vniPct = latestVni && prevVni && prevVni.close > 0
    ? ((latestVni.close - prevVni.close) / prevVni.close) * 100
    : null;

  const latestV30 = v30[v30.length - 1] || null;
  const prevV30 = v30.length > 1 ? v30[v30.length - 2] : null;
  const v30Pct = latestV30 && prevV30 && prevV30.close > 0
    ? ((latestV30.close - prevV30.close) / prevV30.close) * 100
    : null;

  // HOSE matched value estimate (VNINDEX volume * close or matchedValueVnd) compared to TB5/20/60
  const vniVals = vni.map(b => b.matchedValueVnd || (b.close * b.volume));
  const curVal = vniVals.length ? vniVals[vniVals.length - 1] : null;
  const priorVals = vniVals.slice(0, -1);
  const tb5 = priorVals.length >= 5 ? mean(priorVals.slice(-5)) : null;
  const tb20 = priorVals.length >= 20 ? mean(priorVals.slice(-20)) : null;
  const tb60 = priorVals.length >= 60 ? mean(priorVals.slice(-60)) : null;

  const baseMetrics = metricsList.filter(m => !m.isOutOfSample && m.barsCount > 0 && Number.isFinite(m.close));
  const adv = baseMetrics.filter(m => m.ret1dPct > 0).length;
  const dec = baseMetrics.filter(m => m.ret1dPct < 0).length;
  const unch = baseMetrics.length - adv - dec;
  const medianRet = median(baseMetrics.map(m => m.ret1dPct)) ?? 0;
  const aboveMa20Cnt = baseMetrics.filter(m => m.ma20 !== null && m.close >= m.ma20).length;
  const aboveMa50Cnt = baseMetrics.filter(m => m.ma50 !== null && m.close >= m.ma50).length;
  const ma20BaseCnt = baseMetrics.filter(m => m.ma20 !== null).length;
  const ma50BaseCnt = baseMetrics.filter(m => m.ma50 !== null).length;
  const pctAboveMa20 = ma20BaseCnt > 0 ? (aboveMa20Cnt / ma20BaseCnt) * 100 : null;
  const pctAboveMa50 = ma50BaseCnt > 0 ? (aboveMa50Cnt / ma50BaseCnt) * 100 : null;

  const low20Breaks = baseMetrics.filter(m => m.brokeLow20).length;
  const low20Reclaims = baseMetrics.filter(m => m.reclaimedLow20).length;
  const atFloorCnt = baseMetrics.filter(m => m.isAtFloor).length;
  const escapedFloorCnt = baseMetrics.filter(m => m.isEscapedFloor).length;

  const v30Avg = mean(baseMetrics.filter(m => m.isVn30).map(m => m.ret1dPct)) ?? 0;
  const nonV30Avg = mean(baseMetrics.filter(m => !m.isVn30).map(m => m.ret1dPct)) ?? 0;
  const pillarLeadFlag = (vniPct !== null && vniPct >= 0.25) && (dec > adv * 1.3 || medianRet < -0.3 || (v30Avg - nonV30Avg) >= 1.2);

  // Sector stats
  const bySec = new Map();
  for (const m of baseMetrics) {
    if (!bySec.has(m.sectorCode)) bySec.set(m.sectorCode, { sector: m.sector, sectorCode: m.sectorCode, items: [] });
    bySec.get(m.sectorCode).items.push(m);
  }
  const sectors = [];
  for (const s of bySec.values()) {
    const validRs20 = s.items.filter(x => Number.isFinite(x.rs20));
    const medRs20 = median(validRs20.map(x => x.rs20));
    const medRet1d = median(s.items.map(x => x.ret1dPct));
    const ma20Items = s.items.filter(x => x.ma20 !== null);
    const ratioMa20 = ma20Items.length > 0 ? ma20Items.filter(x => x.close >= x.ma20).length / ma20Items.length : 0;
    sectors.push({
      sector: s.sector,
      sectorCode: s.sectorCode,
      count: s.items.length,
      medianRs20: medRs20,
      medianRet1d: medRet1d,
      ratioAboveMa20: ratioMa20,
    });
  }
  sectors.sort((a, b) => ((b.medianRs20 ?? -999) - (a.medianRs20 ?? -999)));
  const strongSectors = sectors.slice(0, 2).map(s => s.sector);
  const weakSectors = sectors.slice(-2).map(s => s.sector);

  const valVsTb20 = curVal && tb20 && tb20 > 0 ? curVal / tb20 : null;
  const valVsTb5 = curVal && tb5 && tb5 > 0 ? curVal / tb5 : null;
  const valVsTb60 = curVal && tb60 && tb60 > 0 ? curVal / tb60 : null;

  let code = 'C';
  let labelVi = 'Tiền yếu / phân hóa';
  if (pillarLeadFlag && (valVsTb20 === null || valVsTb20 < 1.05)) {
    code = 'F';
    labelVi = 'Kéo trụ, phần lớn yếu';
  } else if ((vniPct !== null && vniPct <= -1.8 && dec > adv * 2.5) || atFloorCnt >= 5) {
    code = 'D';
    labelVi = 'Bán tháo, tìm hấp thụ/sàn';
  } else if (vniPct !== null && vniPct >= 1.2 && adv > dec * 1.8 && low20Reclaims >= 3) {
    code = 'E';
    labelVi = 'Hồi chữ V, tìm cầu sớm';
  } else if (vniPct !== null && vniPct >= 0.6 && adv > dec * 1.5 && (pctAboveMa20 ?? 0) >= 50 && (valVsTb20 ?? 1) >= 1.0) {
    code = 'A';
    labelVi = 'Tăng lan tỏa';
  } else if ((pctAboveMa20 ?? 0) >= 40 && adv >= dec * 0.8) {
    code = 'B';
    labelVi = 'Luân chuyển ngành';
  }

  return {
    evalDateStr: latestVni?.dateStr || evalDateStr,
    vnindex: latestVni ? { close: latestVni.close, prevClose: prevVni?.close || null, changePct: vniPct } : null,
    vn30: latestV30 ? { close: latestV30.close, prevClose: prevV30?.close || null, changePct: v30Pct } : null,
    hoseValVsTb5: valVsTb5,
    hoseValVsTb20: valVsTb20,
    hoseValVsTb60: valVsTb60,
    hoseVolRatioTb20: (latestVni && vni.length >= 21) ? latestVni.volume / mean(vni.slice(-21, -1).map(b => b.volume)) : null,
    breadth: { total: baseMetrics.length, adv, dec, unch, medianRet, pctAboveMa20, pctAboveMa50, low20Breaks, low20Reclaims, atFloorCnt, escapedFloorCnt },
    pillarLeadFlag,
    strongSectors,
    weakSectors,
    sectors,
    stateCode: code,
    stateLabelVi: labelVi,
    v1ActionHint: ['A', 'B', 'E'].includes(code) ? 'Ưu tiên vùng hỗ trợ ngành dẫn' : (code === 'D' ? 'Thận trọng, tìm hấp thụ/sàn' : 'Đứng ngoài / mua thấp'),
  };
}

/**
 * Chấm 5 dấu kiểm định V6.1 (+ / - / ?) & pha (SỚM / XÁC NHẬN / ĐÃ CHẠY / HỎNG) — KHÔNG cộng vào điểm gốc.
 */
function evaluateFiveFactorsV61(m, sectorMap) {
  const prof = m.profile || {};
  // 1. Doanh nghiệp
  let f1 = '?';
  if (prof.verified) {
    if (prof.fundamentalClass === 'PUMP_DUMP_BLACKLIST' || (prof.qualityScore || 0) < 65) f1 = '-';
    else if (['CORE_COMPOUNDER', 'CORE_CYCLICAL_LEADER'].includes(prof.fundamentalClass) && (prof.qualityScore || 0) >= 76) f1 = '+';
    else f1 = '?';
  }
  // 2. Cổ phiếu (RS5 dương & giữ được cầu / không phải bẫy trả lãi)
  let f2 = '?';
  if (Number.isFinite(m.rs5) && Number.isFinite(m.clv)) {
    if (m.rs5 > 0 && m.clv >= 0.45 && (m.upperWickRatio ?? 0) <= 0.55) f2 = '+';
    else if (m.rs5 < 0 || m.clv < 0.30) f2 = '-';
    else f2 = '-';
  }
  // 3. Xu hướng (HH_HL hoặc vượt nền giữ đóng trên nền)
  let f3 = '?';
  if (m.barsCount >= 20 && m.ma20 !== null) {
    if (m.structure === 'HH_HL' || (m.brokePrevHigh20 && m.close >= m.prevHigh20) || (m.vjcEarly?.matched && m.close >= m.ma20)) f3 = '+';
    else f3 = '-';
  }
  // 4. Chu kỳ (ngành đang cải thiện / dẫn dắt hoặc động lực riêng)
  let f4 = '?';
  const sec = sectorMap?.get(m.sectorCode);
  if (sec && Number.isFinite(sec.medianRs20)) {
    if (sec.medianRs20 > 0 || sec.ratioAboveMa20 >= 0.5) f4 = '+';
    else f4 = '-';
  }
  // 5. Thanh khoản (TV20 >= 20 tỷ & không khóa sàn)
  let f5 = '?';
  if (Number.isFinite(m.tv20Bil) && m.tv20Bil > 0) {
    f5 = (m.tv20Bil >= 20 && !m.isFloorLocked) ? '+' : '-';
  }

  const flags = `${f1}${f2}${f3}${f4}${f5}`;
  const plusCount = [f1, f2, f3, f4, f5].filter(x => x === '+').length;
  const unknownCount = [f1, f2, f3, f4, f5].filter(x => x === '?').length;

  let phase = 'SỚM';
  if (m.structure === 'LH_LL' && m.ma20 !== null && m.close < m.ma20 * 0.96 && !m.reclaimedLow20) phase = 'HỎNG';
  else if (m.alreadyRan) phase = 'ĐÃ CHẠY';
  else if (m.brokePrevHigh20 && (m.volVsPrior20Avg ?? 0) >= 1.15) phase = 'XÁC NHẬN';
  else if (m.vjcEarly?.matched || (m.volContracted && m.rs5 !== null && m.rs5 > 0) || m.reclaimedLow20) phase = 'SỚM';
  else if (m.ma20 !== null && m.close >= m.ma20 && (m.rs20 ?? 0) > 0) phase = 'XÁC NHẬN';

  return { flags, f1, f2, f3, f4, f5, plusCount, unknownCount, phase };
}

/**
 * Thang riêng V6 Daily 100 điểm trên 7 chiến lược A..G (không chuẩn hóa lên 100 nếu thiếu tiêu chí!).
 */
function scoreV6DailyCandidate(m, marketState, sectorMap, { strictZeroWeightV61 = false } = {}) {
  if (!m || m.dataGate === 'NO_DATA' || m.dataGate === 'NO_TRADE_SUSPENDED' || !Number.isFinite(m.close)) {
    return null;
  }

  const sec = sectorMap?.get(m.sectorCode);
  const prof = m.profile || {};
  const verifiedWeights = [];
  let sum = 0;

  // 1. Vị trí đa khung (15)
  if (m.ma20 !== null && m.ma50 !== null) {
    let p = 5;
    if (m.structure === 'HH_HL') p += 5;
    else if (m.reclaimedLow20 || m.closePosVsRange20 <= 0.35) p += 4;
    if (m.ma20W !== null && m.close >= m.ma20W) p += 3;
    else if (m.rsi14W !== null && m.rsi14W <= 38) p += 3;
    if (m.close >= m.ma20) p += 2;
    sum += Math.min(15, p);
    verifiedWeights.push(15);
  }
  // 2. Khả năng đạt +2% ròng sau khi hàng về (20)
  if (Number.isFinite(m.atr14Pct) && Number.isFinite(m.clv)) {
    let p = 6;
    if (m.atr14Pct >= 1.8 && m.atr14Pct <= 4.5) p += 6;
    else if (m.atr14Pct > 1.0) p += 3;
    if (m.clv >= 0.55) p += 4;
    else if (m.lowerWickRatio >= 0.4) p += 4;
    if (m.volContracted || (m.volVsPrior20Avg ?? 0) >= 1.1) p += 4;
    if (m.alreadyRan) p -= 5;
    sum += Math.max(0, Math.min(20, p));
    verifiedWeights.push(20);
  }
  // 3. Thay đổi cung cầu (15)
  if (Number.isFinite(m.cmf20) && Number.isFinite(m.rv5)) {
    let p = 4;
    if (m.cmf20 > 0.08) p += 5;
    else if (m.cmf20 > 0) p += 3;
    if (m.rv5 >= 1.05 && m.ret1dPct >= 0) p += 3;
    else if (m.rv5 < 0.85 && m.ret1dPct <= 0) p += 3;
    if (m.reclaimedLow20 || m.isEscapedFloor || m.vjcEarly?.matched) p += 3;
    sum += Math.min(15, p);
    verifiedWeights.push(15);
  }
  // 4. Thanh khoản / thoát (10)
  if (Number.isFinite(m.tv20Bil) && m.tv20Bil > 0) {
    let p = m.tv20Bil >= 100 ? 10 : (m.tv20Bil >= 50 ? 8 : (m.tv20Bil >= 20 ? 6 : (m.tv20Bil >= 10 ? 3 : 1)));
    if (m.isFloorLocked || m.isAtCeiling) p = 0;
    sum += p;
    verifiedWeights.push(10);
  }
  // 5. Mạnh tương đối (10)
  if (Number.isFinite(m.rs5) && Number.isFinite(m.rs20)) {
    let p = 3;
    if (m.rs5 > 1.5) p += 4; else if (m.rs5 > 0) p += 2;
    if (m.rs20 > 2.0) p += 3; else if (m.rs20 > 0) p += 1.5;
    sum += Math.min(10, p);
    verifiedWeights.push(10);
  }
  // 6. Ngành / thị trường (10)
  if (sec && Number.isFinite(sec.medianRs20)) {
    let p = sec.medianRs20 > 1.0 ? 6 : (sec.medianRs20 > 0 ? 4.5 : 2.5);
    if (['A', 'B', 'E'].includes(marketState?.stateCode)) p += 4;
    else if (marketState?.stateCode === 'C') p += 2;
    else p += 1;
    sum += Math.min(10, p);
    verifiedWeights.push(10);
  }
  // 7. Doanh nghiệp (5) — chỉ chấm khi đã thẩm định
  if (prof.verified) {
    let p = prof.fundamentalClass === 'PUMP_DUMP_BLACKLIST' ? 0
      : (prof.qualityScore >= 85 ? 5 : (prof.qualityScore >= 76 ? 4 : 2.5));
    sum += p;
    verifiedWeights.push(5);
  }
  // 8. Dư địa đến cản (5)
  if (Number.isFinite(m.high20) && m.high20 > 0) {
    const roomPct = ((m.high20 - m.close) / m.close) * 100;
    let p = roomPct >= 5.0 ? 5 : (roomPct >= 3.0 ? 4 : (m.brokePrevHigh20 ? 3.5 : 1.5));
    sum += p;
    verifiedWeights.push(5);
  }
  // 9. An toàn gap/tin/quyền (10)
  {
    let p = 7;
    if (m.isAtCeiling || m.isFloorLocked) p = 0;
    else if (m.alreadyRan) p -= 3;
    if (m.exchange === 'UPCOM') p -= 2;
    sum += Math.max(0, Math.min(10, p));
    verifiedWeights.push(10);
  }

  const coverageWeight = verifiedWeights.reduce((a, b) => a + b, 0);

  // Xác định nhánh chiến lược cạnh tranh A..G
  let strategy = 'B';
  let strategyLabel = 'Hỗ trợ tới cản';
  if (m.isAtFloor || m.isEscapedFloor) {
    strategy = 'E'; strategyLabel = 'Sàn/thoát sàn';
  } else if (m.vjcEarly?.matched || (m.nkgFilter?.matched && m.nkgFilter?.foreignBuyDays8 >= 3)) {
    strategy = 'C'; strategyLabel = 'Đi trước dòng tiền';
  } else if (prof.verified && ['CORE_COMPOUNDER', 'CORE_CYCLICAL_LEADER'].includes(prof.fundamentalClass) && (m.drawdown60Pct ?? 0) <= -15 && (m.rsi14 ?? 50) <= 38) {
    strategy = 'A'; strategyLabel = 'Bắt đáy DN tốt';
  } else if ((m.rs5 ?? 0) >= 1.5 && (m.rs20 ?? 0) > 0 && m.ma20 !== null && m.close >= m.ma20) {
    strategy = 'D'; strategyLabel = 'Sức mạnh tương đối';
  } else if (sec && (sec.medianRs20 ?? 0) > 0 && (m.ret5dPct ?? 0) > -2) {
    strategy = 'F'; strategyLabel = 'Luân chuyển ngành';
  } else if ((m.ret5dPct ?? 0) <= -5 && prof.verified && prof.fundamentalClass !== 'PUMP_DUMP_BLACKLIST') {
    strategy = 'G'; strategyLabel = 'Giảm tạm thời';
  }

  const antiBlocked = !strictZeroWeightV61 && Boolean(m.antiShark?.hardBlockedForTPlusBuy);
  if (antiBlocked) {
    // Khóa điểm bẫy cá mập (kéo ảo ATC, bo cung, blacklist, sát cản phân phối, tăng nóng cuối sóng)
    sum = Math.max(5, sum - 35);
  }
  const riskScore = (m.atr14Pct ?? 3.5)
    + (m.alreadyRan ? 2 : 0)
    + (m.isFloorLocked ? 10 : 0)
    + (prof.fundamentalClass === 'PUMP_DUMP_BLACKLIST' ? 4 : 0)
    + (antiBlocked ? 25 : 0);

  return {
    symbol: m.symbol,
    scoreV6Raw: sum,
    scoreV6Display: Number(sum.toFixed(1)),
    coverageWeight,
    isFullCoverage: coverageWeight === 100,
    strategy,
    strategyLabel,
    riskScore,
    antiSharkBlocked: antiBlocked,
    tv20Bil: m.tv20Bil,
    reasonVi: buildV6ReasonShort(m, strategyLabel),
    specificRiskVi: antiBlocked && m.antiShark?.trapReasonVi ? m.antiShark.trapReasonVi : buildV6RiskShort(m, marketState),
  };
}

function buildV6ReasonShort(m, strategyLabel) {
  const parts = [strategyLabel];
  if (m.vjcEarly?.matched) parts.push('nền chặt sau nến vượt VNI');
  else if (m.reclaimedLow20) parts.push('phá đáy 20p rồi thu hồi');
  else if ((m.rs5 ?? 0) > 1) parts.push(`RS5 +${m.rs5.toFixed(1)}%`);
  else if ((m.cmf20 ?? 0) > 0.05) parts.push(`CMF20 +${m.cmf20.toFixed(2)}`);
  if (m.tv20Bil >= 50) parts.push(`TV20 ${Math.round(m.tv20Bil)}tỷ`);
  return parts.slice(0, 3).join(', ');
}

function buildV6RiskShort(m, marketState) {
  if (m.isFloorLocked) return 'Rủi ro khóa sàn kẹt thanh khoản T+2';
  if (m.isAtCeiling) return 'Khóa trần, rủi ro không khớp/trả gap ATO';
  if (m.alreadyRan) return 'Đã chạy ngắn hạn, dễ rung lắc khi hàng về T+2';
  if (m.ma20 !== null && m.close < m.ma20) return 'Dưới MA20, rủi ro thủng hỗ trợ nếu TT xấu';
  if (['D', 'F'].includes(marketState?.stateCode)) return `Thị trường ${marketState.stateCode} yếu, áp lực bán T+2`;
  return `Biến động ATR ${m.atr14Pct ? m.atr14Pct.toFixed(1) : '—'}%, gap mở cửa bất lợi`;
}

/**
 * Phân tách chặt toàn bộ M mã: T + W + B + insufficient === M (không trùng),
 * tính đồng nhất Score_T, Score_B, D1, 5 dấu V6.1 và chọn TOP 1 DAILY V6.
 */
function partitionAndScoreUniverse(allMetrics = [], marketState = null, options = {}) {
  const strictZeroWeightV61 = Boolean(options.strictZeroWeightV61);
  const isWeakMarketChop = ['C', 'D', 'F'].includes(marketState?.stateCode)
    || ((marketState?.breadth?.pctAboveMa20 ?? 50) < 38);
  const baseMetrics = allMetrics.filter(m => !m.isOutOfSample);
  const oosMetrics = allMetrics.filter(m => m.isOutOfSample);

  const sectorMap = new Map((marketState?.sectors || []).map(s => [s.sectorCode, s]));

  // Tập đủ điều kiện xếp hạng kỹ thuật đồng nhất (M base: >=20 nến sạch, TV20 >= 5 tỷ)
  const qualified = baseMetrics.filter(m => m.qualifiedTech);
  const insufficient = baseMetrics.filter(m => !m.qualifiedTech);

  // Tính N ngành (trên các ngành có >= 3 mã đạt chuẩn; < 3 mã -> N=50 trung lập, thinSectorSample=true)
  const qualBySec = new Map();
  for (const m of qualified) {
    if (!qualBySec.has(m.sectorCode)) qualBySec.set(m.sectorCode, []);
    qualBySec.get(m.sectorCode).push(m);
  }
  const eligibleSectors = [];
  for (const [sc, items] of qualBySec.entries()) {
    if (items.length >= 3) {
      const medRs20 = median(items.filter(x => Number.isFinite(x.rs20)).map(x => x.rs20));
      const ratioMa20 = items.filter(x => x.ma20 !== null && x.close >= x.ma20).length / items.length;
      if (Number.isFinite(medRs20)) {
        eligibleSectors.push({ symbol: sc, sectorCode: sc, medRs20, ratioMa20, count: items.length });
      }
    }
  }
  const pSecRs20 = computePercentileMap(eligibleSectors, x => x.medRs20);
  const sectorNMap = new Map();
  for (const s of eligibleSectors) {
    const pVal = pSecRs20.get(s.symbol) ?? 50;
    sectorNMap.set(s.sectorCode, { N: 0.5 * pVal + 50 * s.ratioMa20, thin: false, count: s.count });
  }

  // Percentiles trên toàn tập qualified (hoặc tập con B cho Score_B)
  const pRS20 = computePercentileMap(qualified, m => m.rs20);
  const pRS5 = computePercentileMap(qualified, m => m.rs5);
  const pDistHigh20 = computePercentileMap(qualified, m => m.distHigh20Atr);
  const pCMF20 = computePercentileMap(qualified, m => m.cmf20);
  const pRV5 = computePercentileMap(qualified, m => m.rv5);
  const pTV20 = computePercentileMap(qualified, m => m.tv20Bil);
  const pOneMinusLow20 = computePercentileMap(qualified, m => m.oneMinusCloseOverLow20);

  // Phân chia T / B / W
  const groupT = [];
  const groupB = [];
  const groupW = [];

  for (const m of qualified) {
    m.isWeakMarketChop = isWeakMarketChop;
    const secNInfo = sectorNMap.get(m.sectorCode) || { N: 50, thin: true, count: qualBySec.get(m.sectorCode)?.length || 0 };
    m.sectorN = secNInfo.N;
    m.thinSectorSample = secNInfo.thin;

    // 5 dấu V6.1
    m.fiveFactors = evaluateFiveFactorsV61(m, sectorMap);

    // D1 = 30%P(TV20) + 25%P(RS5) + 25%P(CMF20) + 20%P(1 - C/đáy20)
    m.scoreD1Raw = (pTV20.has(m.symbol) && pRS5.has(m.symbol) && pCMF20.has(m.symbol) && pOneMinusLow20.has(m.symbol))
      ? 0.30 * pTV20.get(m.symbol) + 0.25 * pRS5.get(m.symbol) + 0.25 * pCMF20.get(m.symbol) + 0.20 * pOneMinusLow20.get(m.symbol)
      : null;

    // Score_T = 0.20P(RS20) + 0.10P(RS5) + 0.20K + 0.10P((C-high20)/ATR14) + 0.15P(CMF20) + 0.10P(RV5) + 0.15N
    const hasTInputs = [pRS20, pRS5, pDistHigh20, pCMF20, pRV5].every(mp => mp.has(m.symbol));
    m.scoreTRaw = hasTInputs
      ? 0.20 * pRS20.get(m.symbol)
        + 0.10 * pRS5.get(m.symbol)
        + 0.20 * m.K
        + 0.10 * pDistHigh20.get(m.symbol)
        + 0.15 * pCMF20.get(m.symbol)
        + 0.10 * pRV5.get(m.symbol)
        + 0.15 * m.sectorN
      : null;

    // P(RS5) riêng cho bảng khỏe
    m.pRS5Raw = pRS5.get(m.symbol) ?? null;

    // Score_V6 (100pt, unnormalized)
    m.v6 = scoreV6DailyCandidate(m, marketState, sectorMap, { strictZeroWeightV61 });

    const isT = m.ma20 !== null && m.close >= m.ma20 && Number.isFinite(m.rs20) && m.rs20 > 0;
    const isB = !isT && m.ma20 !== null && m.close < m.ma20 && (
      (Number.isFinite(m.ret5dPct) && m.ret5dPct <= -4.0) ||
      (Number.isFinite(m.drawdown20Pct) && m.drawdown20Pct <= -8.0)
    );

    if (isT) {
      m.partitionGroup = 'T';
      groupT.push(m);
    } else if (isB) {
      m.partitionGroup = 'B';
      groupB.push(m);
    } else {
      m.partitionGroup = 'W';
      groupW.push(m);
    }
  }

  for (const m of insufficient) {
    m.isWeakMarketChop = isWeakMarketChop;
    m.partitionGroup = 'INSUFFICIENT';
    m.fiveFactors = evaluateFiveFactorsV61(m, sectorMap);
    m.v6 = scoreV6DailyCandidate(m, marketState, sectorMap, { strictZeroWeightV61 });
  }

  // Tính Score_B trên TOÀN TẬP đạt chuẩn B (rồi xếp hạng trong từng nhóm)
  const pNegRet5 = computePercentileMap(groupB, m => Number.isFinite(m.ret5dPct) ? -m.ret5dPct : null);
  const pLow20MinusC = computePercentileMap(groupB, m => m.distLow20Atr);
  const pClv = computePercentileMap(groupB, m => m.clv);
  const pVol20 = computePercentileMap(groupB, m => m.volVsPrior20Avg);

  for (const m of groupB) {
    const hasB = [pNegRet5, pLow20MinusC, pClv, pVol20].every(mp => mp.has(m.symbol));
    m.scoreBRaw = hasB
      ? 0.30 * pNegRet5.get(m.symbol)
        + 0.25 * pLow20MinusC.get(m.symbol)
        + 0.25 * pClv.get(m.symbol)
        + 0.20 * pVol20.get(m.symbol)
      : null;

    if (m.reclaimedLow20 || (m.clv >= 0.65 && m.ret1dPct >= 0.5)) {
      m.bottomState = 'THU HỒI';
    } else if ((m.lowerWickRatio >= 0.40 || m.clv >= 0.50) && (m.volVsPrior20Avg ?? 0) >= 1.1) {
      m.bottomState = 'HẤP THỤ CẦN KIỂM';
    } else if (m.brokeLow20 && m.clv < 0.35 && m.ret1dPct < -1.5) {
      m.bottomState = 'ĐANG RƠI';
    } else {
      m.bottomState = 'ĐANG RƠI';
    }
  }

  // Xử lý OOS metrics (tính điểm riêng, KHÔNG gộp vào phân hoạch M!)
  for (const m of oosMetrics) {
    m.isWeakMarketChop = isWeakMarketChop;
    m.partitionGroup = 'OUT_OF_SAMPLE';
    m.fiveFactors = evaluateFiveFactorsV61(m, sectorMap);
    m.v6 = scoreV6DailyCandidate(m, marketState, sectorMap, { strictZeroWeightV61 });
  }

  // Sort T & B by unrounded score desc, tie-break RS20 -> TV20 -> ABC
  const tieBreak = (a, b) =>
    ((b.rs20 ?? -999) - (a.rs20 ?? -999))
    || ((b.tv20Bil ?? 0) - (a.tv20Bil ?? 0))
    || a.symbol.localeCompare(b.symbol);

  groupT.sort((a, b) => ((b.scoreTRaw ?? -1) - (a.scoreTRaw ?? -1)) || tieBreak(a, b));
  groupB.sort((a, b) => ((b.scoreBRaw ?? -1) - (a.scoreBRaw ?? -1)) || tieBreak(a, b));

  // Chọn TOP 1 DAILY V6 (cạnh tranh trên M + ứng viên OOS giao dịch bình thường)
  const v6Candidates = [...baseMetrics, ...oosMetrics]
    .filter(m => m.v6 && m.dataGate !== 'NO_DATA' && m.dataGate !== 'NO_TRADE_SUSPENDED' && !m.isFloorLocked && !m.isAtCeiling && Number.isFinite(m.close));

  // Ưu tiên bộ đủ (isFullCoverage === true), sau đó mới đến bộ thiếu; không chuẩn hóa lên 100
  const v6Full = v6Candidates.filter(m => m.v6.isFullCoverage);
  const v6Pool = v6Full.length > 0 ? v6Full : v6Candidates;

  const minForcedScore = STOCK_HUNTER_CONFIG.v61?.v6ForceEdgeMinScore || 62;
  let dailyCandidatesRanked = [];
  let dailyUsedFallback = false;

  if (v6Pool.length > 0 && v6Pool.some(m => m.v6.scoreV6Raw > 0)) {
    dailyCandidatesRanked = [...v6Pool].sort((a, b) =>
      (Number(b.v6.isFullCoverage) - Number(a.v6.isFullCoverage))
      || (b.v6.scoreV6Raw - a.v6.scoreV6Raw)
      || (a.v6.riskScore - b.v6.riskScore)
      || ((b.tv20Bil ?? 0) - (a.tv20Bil ?? 0))
      || a.symbol.localeCompare(b.symbol)
    );
  } else {
    // Dự phòng VN30 theo TV20 giảm dần, điểm dự phòng = P(TV20) trong VN30 (ghi rõ không phải điểm V6)
    dailyUsedFallback = true;
    const vn30Tradable = baseMetrics.filter(m => m.isVn30 && m.dataGate !== 'NO_DATA' && m.dataGate !== 'NO_TRADE_SUSPENDED' && Number.isFinite(m.close));
    const pVn30Tv = computePercentileMap(vn30Tradable, x => x.tv20Bil > 0 ? x.tv20Bil : (x.latestBar?.matchedValueVnd || 0) / 1e9);
    dailyCandidatesRanked = vn30Tradable
      .map(m => {
        const fbPts = pVn30Tv.get(m.symbol) ?? 0;
        m.v6FallbackScoreRaw = fbPts;
        return m;
      })
      .sort((a, b) => ((b.tv20Bil ?? 0) - (a.tv20Bil ?? 0)) || a.symbol.localeCompare(b.symbol));
  }

  const top1Metric = dailyCandidatesRanked[0] || null;
  const top1Forced = Boolean(
    dailyUsedFallback
    || !top1Metric
    || !top1Metric.v6?.isFullCoverage
    || top1Metric.v6?.antiSharkBlocked
    || (top1Metric.v6?.scoreV6Raw ?? 0) < minForcedScore
    || ['D', 'F'].includes(marketState?.stateCode)
  );

  // Phát hiện tối đa 3 cơ hội nổi bật ngoài mẫu M (không gộp bảng hạng M hay V1!)
  const extraNotable = oosMetrics
    .filter(m => m.dataGate !== 'NO_DATA' && (m.tv20Bil ?? 0) >= 5 && (m.vjcEarly?.matched || m.reclaimedLow20 || m.isEscapedFloor || (m.rs5 ?? 0) >= 3 || (m.volVsPrior20Avg ?? 0) >= 1.8))
    .sort((a, b) => ((b.rs5 ?? 0) - (a.rs5 ?? 0)) || ((b.tv20Bil ?? 0) - (a.tv20Bil ?? 0)))
    .slice(0, 3);

  return {
    M: baseMetrics.length,
    partitionCheck: {
      T: groupT.length,
      W: groupW.length,
      B: groupB.length,
      insufficient: insufficient.length,
      sum: groupT.length + groupW.length + groupB.length + insufficient.length,
      exactMatch: (groupT.length + groupW.length + groupB.length + insufficient.length) === baseMetrics.length,
    },
    qualified,
    insufficient,
    groupT,
    groupW,
    groupB,
    oosMetrics,
    extraNotable,
    dailyCandidatesRanked,
    dailyUsedFallback,
    top1Metric,
    top1Forced,
    isWeakMarketChop,
    marketState,
    sectorMap,
    nkgCountStep1: baseMetrics.filter(m => m.nkgFilter?.step1Drop5d).length,
    nkgCountStep2: baseMetrics.filter(m => m.nkgFilter?.step1Drop5d && m.nkgFilter?.step2NearLow20).length,
    nkgCountMatched: baseMetrics.filter(m => m.nkgFilter?.matched).length,
  };
}

module.exports = {
  computePercentileMap,
  computeMACDSeries,
  computeIchimokuSnapshot,
  computeAlignedReturnDiff,
  computeCmf20,
  detectVjcEarlyPattern,
  detectNkgFilter,
  computeV61SymbolBaseMetrics,
  classifyV5MarketState,
  evaluateFiveFactorsV61,
  scoreV6DailyCandidate,
  partitionAndScoreUniverse,
};
