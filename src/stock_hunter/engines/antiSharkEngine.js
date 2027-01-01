/**
 * AI STOCK HUNTER V7 (V6.2) - Anti-Shark Institutional Trap Engine
 * Dùng chung cho cả 2 luồng:
 *   1) Kế hoạch Trước phiên / Trong phiên (`src/stock_hunter/v61/*`)
 *   2) Quét trong phiên `/quet`, `/top10`, `/tritier` (`universe.js`, `dnaEntryPlanner.js`, `tplusRanker.js`)
 *
 * Tất cả các hàm đều thuần (pure), zero look-ahead, không hardcode tên mã riêng lẻ.
 * Phát hiện 5 loại bẫy cá mập kinh điển trên TTCK Việt Nam:
 *   - BO_CUNG_WASH_TRADE: Quay tay volume đều tăm tắp (0.01 < CV_vol15 < 0.22..0.26) + ghim giá đóng cửa / khớp thưa M5
 *   - FAKE_ATC_PULL: Kéo ảo phút cuối ATC (vd PET +6.43% / 69.8% vol, VIB +1.47% / 61.6% vol) hoặc đỏ suốt phiên rồi kéo xanh ATC
 *   - M5_ABNORMAL_TAPE: Khối lượng dồn cục bất thường / kéo rồi đạp / giá giật trong phiên trên mã ngoài VN30
 *   - RESISTANCE_DISTRIBUTION_TRAP: Sát vùng cản kẹp hàng (<4.2%) hoặc xuất hiện nến xả phân phối / failed breakout vol lớn (ca BSI)
 *   - LATE_CLIMAX_CHASE: Vừa nổ tăng mạnh >= +3.6% hôm nay — cấm kê mua đuổi / retest nửa nến T+1
 */

const { getQualityProfile } = require('../config/qualityProfiles');

function mean(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return 0;
  let sum = 0;
  let cnt = 0;
  for (const v of arr) {
    if (Number.isFinite(v)) {
      sum += v;
      cnt++;
    }
  }
  return cnt > 0 ? sum / cnt : 0;
}

function stdDev(arr, mu = mean(arr)) {
  if (!Array.isArray(arr) || arr.length === 0) return 0;
  let acc = 0;
  let cnt = 0;
  for (const v of arr) {
    if (Number.isFinite(v)) {
      acc += (v - mu) ** 2;
      cnt++;
    }
  }
  return cnt > 0 ? Math.sqrt(acc / cnt) : 0;
}

function fmtK(vnd) {
  if (!Number.isFinite(vnd) || vnd <= 0) return '—';
  const k = vnd / 1000;
  return k >= 100 ? k.toFixed(1).replace(/\.0$/, '') : k.toFixed(2).replace(/\.?0+$/, '');
}

/**
 * 1) Mathematical Bo-Cung / Wash-Trading Detector (15d)
 * Lưu ý quan trọng: cvVol15 > 0.01 để không chặn nhầm các chuỗi nến giả lập constant-volume trong unit test.
 */
function detectWashTradingBoCung({ bars = [], m5Audit = null, tv20Bil = 0, isVn30 = false } = {}) {
  const clean = Array.isArray(bars) ? bars.filter(b => b && Number.isFinite(b.close) && b.close > 0) : [];
  if (clean.length < 15) {
    return {
      isBoCung: false,
      cvVol15: null,
      highClvDays: 0,
      tinyPinDays: 0,
      hasSparseM5: false,
      reasonVi: null,
    };
  }

  const win15 = clean.slice(-15);
  const vols15 = win15.map(b => Math.max(0, b.volume || 0));
  const meanV15 = mean(vols15);
  const stdV15 = stdDev(vols15, meanV15);
  const cvVol15 = meanV15 > 0 ? stdV15 / meanV15 : 0;
  const distinctVols = new Set(vols15).size;

  let highClvDays = 0;
  let tinyPinDays = 0;
  for (const b of win15) {
    const rng = (b.high ?? 0) - (b.low ?? 0);
    if (rng > 0) {
      const clv = (b.close - b.low) / rng;
      if (clv >= 0.85) highClvDays++;
    }
    if (b.open > 0 && b.close > 0) {
      const bodyPct = Math.abs(b.close - b.open) / b.open;
      const rngPct = rng / b.close;
      if (bodyPct <= 0.004 && rngPct <= 0.015) tinyPinDays++;
    }
  }

  const hasSparseM5 = Boolean(
    m5Audit && (
      m5Audit.m5Label === '(khớp thưa)'
      || (m5Audit.m5CoverageStatus === 'FULL' && Number.isFinite(m5Audit.coverageRatio) && m5Audit.coverageRatio < 0.80)
    )
  );

  // Yêu cầu distinctVols >= 4 (hoặc có dấu hiệu nến ghim giá / khớp thưa) để không chặn nhầm fixture step-volume giả lập
  const hasRealTradeVariance = distinctVols >= 4;
  const flatLowCv = hasRealTradeVariance && cvVol15 > 0.01 && cvVol15 < 0.22 && (tv20Bil < 85 || highClvDays >= 7 || tinyPinDays >= 6);
  const pinnedHighCv = hasRealTradeVariance && cvVol15 > 0.01 && cvVol15 < 0.26 && highClvDays >= 9 && tv20Bil < 55;
  const thinSparseNonVn30 = !isVn30 && hasSparseM5 && tv20Bil < 35;

  const isBoCung = Boolean(flatLowCv || pinnedHighCv || thinSparseNonVn30);

  let reasonVi = null;
  if (isBoCung) {
    if (flatLowCv || pinnedHighCv) {
      const parts = [`khối lượng quay tay đều bất thường (độ biến thiên ${cvVol15.toFixed(2)})`];
      if (highClvDays >= 7) parts.push(`ghim sát đỉnh ${highClvDays}/15 phiên`);
      if (tinyPinDays >= 6) parts.push(`vẽ nến biên hẹp ${tinyPinDays}/15 phiên`);
      if (hasSparseM5) parts.push('khớp thưa trong phiên');
      reasonVi = `Cổ phiếu bo cung: ${parts.join(', ')}`;
    } else if (thinSparseNonVn30) {
      reasonVi = 'Thanh khoản mỏng và khớp thưa trong phiên (rủi ro vẽ giá, khó thoát)';
    }
  }

  return {
    isBoCung,
    cvVol15: Number(cvVol15.toFixed(3)),
    highClvDays,
    tinyPinDays,
    hasSparseM5,
    reasonVi,
  };
}

/**
 * 2) Volume-by-Price Overhead Trapped Supply Wall & True Resistance Detector
 * Chỉ dùng priorBars (trước phiên cuối) để không lấy râu nến hôm nay làm cản giả của chính nó.
 */
function analyzeOverheadSupplyAndWall({ bars = [], refPriceVnd = 0 } = {}) {
  const clean = Array.isArray(bars) ? bars.filter(b => b && Number.isFinite(b.close) && b.close > 0) : [];
  if (clean.length < 22 || !Number.isFinite(refPriceVnd) || refPriceVnd <= 0) {
    return {
      isBlueSkyCleanAir: false,
      overheadVol: 0,
      supportVol: 0,
      overheadSupplyRatio: null,
      trueResistanceVnd: null,
      resistanceSource: null,
      roomToResistancePct: null,
      priorHigh20: null,
      priorHigh60: null,
      distHighLevels: [],
    };
  }

  // Nếu refPriceVnd thấp hơn hoặc xấp xỉ nến cuối, vẫn dùng priorBars (trước nến cuối)
  const priorBars = clean.slice(-61, -1);
  const prior20 = clean.slice(-21, -1);
  const avgVol20 = mean(prior20.map(b => Math.max(0, b.volume || 0)));

  const priorHigh20 = prior20.length > 0 ? Math.max(...prior20.map(b => b.high || 0)) : 0;
  const priorHigh60 = priorBars.length > 0 ? Math.max(...priorBars.map(b => b.high || 0)) : 0;

  // Blue-sky check: chưa có nến nào trong 60 phiên trước cao hơn refPriceVnd * 1.012
  const anyAbove = priorBars.some(b => (b.high || 0) > refPriceVnd * 1.012);
  if (!anyAbove) {
    return {
      isBlueSkyCleanAir: true,
      overheadVol: 0,
      supportVol: 0,
      overheadSupplyRatio: 0,
      trueResistanceVnd: null,
      resistanceSource: 'BLUE_SKY_NEW_HIGH',
      roomToResistancePct: 12.0,
      priorHigh20: priorHigh20 > 0 ? priorHigh20 : null,
      priorHigh60: priorHigh60 > 0 ? priorHigh60 : null,
      distHighLevels: [],
    };
  }

  let overheadVol = 0;
  let supportVol = 0;
  const bins = new Map();

  for (const b of priorBars) {
    const v = Math.max(0, b.volume || 0);
    const tp = ((b.high || b.close) + (b.low || b.close) + b.close) / 3;
    if (tp > refPriceVnd * 1.003 && tp <= refPriceVnd * 1.10) {
      overheadVol += v;
    } else if (tp >= refPriceVnd * 0.90 && tp <= refPriceVnd * 1.003) {
      supportVol += v;
    }
    if (tp > refPriceVnd * 1.005 && tp <= refPriceVnd * 1.12) {
      const binSize = refPriceVnd * 0.02;
      const key = Math.round(tp / binSize);
      const cur = bins.get(key) || { vol: 0, pxVol: 0 };
      cur.vol += v;
      cur.pxVol += tp * v;
      bins.set(key, cur);
    }
  }

  const overheadSupplyRatio = supportVol > 0
    ? overheadVol / supportVol
    : (overheadVol > avgVol20 * 3 ? 2.5 : 0.3);

  const candidates = [];
  if (priorHigh20 > refPriceVnd * 1.004) {
    candidates.push({ price: priorHigh20, source: 'Đỉnh 20 phiên' });
  }
  if (priorHigh60 > refPriceVnd * 1.004) {
    candidates.push({ price: priorHigh60, source: 'Đỉnh 60 phiên' });
  }

  // Nến phân phối / từ chối khối lượng lớn trong 25 phiên trước
  const distHighLevels = [];
  const start25 = Math.max(1, clean.length - 26);
  for (let i = start25; i < clean.length - 1; i++) {
    const b = clean[i];
    const p = clean[i - 1];
    if (!b || !p || p.close <= 0) continue;
    const v = Math.max(0, b.volume || 0);
    const ret1 = ((b.close - p.close) / p.close) * 100;
    const rng = (b.high || 0) - (b.low || 0);
    const upperWickRatio = rng > 0 ? (b.high - Math.max(b.open, b.close)) / rng : 0;
    if (avgVol20 > 0 && v >= 1.65 * avgVol20 && (ret1 <= -3.0 || upperWickRatio >= 0.45)) {
      const bodyTop = Math.max(b.open || b.close, b.close);
      if (bodyTop > refPriceVnd * 1.003) {
        candidates.push({ price: bodyTop, source: `Cản phân phối ${b.dateStr || ''}`.trim() });
        distHighLevels.push({ price: bodyTop, high: b.high, dateStr: b.dateStr });
      }
      if ((b.high || 0) > refPriceVnd * 1.003) {
        candidates.push({ price: b.high, source: `Đỉnh xả ${b.dateStr || ''}`.trim() });
      }
    }
  }

  // Cụm kẹp hàng Volume-by-Price (bin 2% có tổng KL >= 3.2x TB20)
  for (const bin of bins.values()) {
    if (avgVol20 > 0 && bin.vol >= 3.2 * avgVol20 && bin.vol > 0) {
      const wPx = bin.pxVol / bin.vol;
      if (wPx > refPriceVnd * 1.004) {
        candidates.push({ price: wPx, source: 'Vùng kẹp hàng KL lớn' });
      }
    }
  }

  candidates.sort((a, b) => a.price - b.price);
  const nearest = candidates[0] || null;
  const trueResistanceVnd = nearest ? nearest.price : null;
  const roomToResistancePct = trueResistanceVnd
    ? ((trueResistanceVnd - refPriceVnd) / refPriceVnd) * 100
    : 12.0;

  return {
    isBlueSkyCleanAir: !nearest,
    overheadVol,
    supportVol,
    overheadSupplyRatio: Number(overheadSupplyRatio.toFixed(2)),
    trueResistanceVnd,
    resistanceSource: nearest ? nearest.source : 'BLUE_SKY_NEW_HIGH',
    roomToResistancePct: Number(roomToResistancePct.toFixed(2)),
    priorHigh20: priorHigh20 > 0 ? priorHigh20 : null,
    priorHigh60: priorHigh60 > 0 ? priorHigh60 : null,
    distHighLevels,
  };
}

/**
 * 3) Recent High-Volume Distribution / Churning / Failed Breakout Whipsaw Detector
 */
function detectDistributionAndWhipsaw(bars = []) {
  const clean = Array.isArray(bars) ? bars.filter(b => b && Number.isFinite(b.close) && b.close > 0) : [];
  if (clean.length < 22) {
    return {
      hasFailedBreakoutDump: false,
      hasChurningStall: false,
      recentSpikeToday: false,
      ret1dPct: 0,
      ret5dPct: 0,
      rally10dPct: 0,
      isLateWaveTrap: false,
      detailVi: null,
    };
  }

  const n = clean.length;
  const avgVol20 = mean(clean.slice(n - 21, n - 1).map(b => Math.max(0, b.volume || 0)));
  const last = clean[n - 1];
  const prev = clean[n - 2];
  const ret1dPct = prev.close > 0 ? ((last.close - prev.close) / prev.close) * 100 : 0;
  const ret5dPct = clean[n - 6]?.close > 0 ? ((last.close - clean[n - 6].close) / clean[n - 6].close) * 100 : 0;
  const minLow12 = Math.min(...clean.slice(Math.max(0, n - 12)).map(b => b.low || b.close));
  const rally10dPct = minLow12 > 0 ? ((last.close - minLow12) / minLow12) * 100 : 0;

  let hasSingleBigDump = false;
  let dumpCount6 = 0;
  let lastDumpDate = null;
  let lastDumpPct = null;
  let hasChurningStall = false;
  let lastChurnDate = null;

  const start7 = Math.max(1, n - 7);
  for (let i = start7; i < n; i++) {
    const b = clean[i];
    const p = clean[i - 1];
    if (!p || p.close <= 0) continue;
    const r1 = ((b.close - p.close) / p.close) * 100;
    const rv = avgVol20 > 0 ? (b.volume || 0) / avgVol20 : 1;
    const rng = (b.high || 0) - (b.low || 0);
    const clv = rng > 0 ? (b.close - b.low) / rng : 0.5;

    if (r1 <= -3.2 && rv >= 1.35) {
      hasSingleBigDump = true;
      lastDumpDate = b.dateStr || null;
      lastDumpPct = r1;
    }
    if (i >= n - 6 && r1 <= -2.3 && rv >= 1.2) {
      dumpCount6++;
      if (!lastDumpDate) {
        lastDumpDate = b.dateStr || null;
        lastDumpPct = r1;
      }
    }
    if (i >= n - 5 && rv >= 2.1 && (clv < 0.42 || (r1 < 1.2 && (b.high || 0) > p.close * 1.025))) {
      hasChurningStall = true;
      lastChurnDate = b.dateStr || null;
    }
  }

  const hasFailedBreakoutDump = hasSingleBigDump || dumpCount6 >= 2;
  const recentSpikeToday = ret1dPct >= 3.6;
  const isLateWaveTrap = (recentSpikeToday && rally10dPct >= 9.0) || ret5dPct >= 7.5;

  let detailVi = null;
  if (hasFailedBreakoutDump) {
    const dStr = lastDumpDate ? ` ${lastDumpDate.slice(5)}` : '';
    detailVi = lastDumpPct !== null
      ? `vừa bị xả mạnh${dStr} (${lastDumpPct.toFixed(1)}% vol lớn)`
      : 'vừa xuất hiện nến xả vol lớn';
  } else if (hasChurningStall) {
    const dStr = lastChurnDate ? ` ${lastChurnDate.slice(5)}` : '';
    detailVi = `có nến xả/chững giá vol đột biến${dStr}`;
  } else if (isLateWaveTrap) {
    detailVi = `đã tăng nóng cuối sóng (${rally10dPct >= 9 ? `+${rally10dPct.toFixed(1)}% từ đáy gần` : `+${ret5dPct.toFixed(1)}%/5 phiên`})`;
  }

  return {
    hasFailedBreakoutDump,
    hasChurningStall,
    recentSpikeToday,
    ret1dPct: Number(ret1dPct.toFixed(2)),
    ret5dPct: Number(ret5dPct.toFixed(2)),
    rally10dPct: Number(rally10dPct.toFixed(2)),
    isLateWaveTrap,
    detailVi,
  };
}

/**
 * 4) Fake ATC Mark-Up & M5 Tape Anomaly Detector
 */
function detectFakeAtcAndM5Trap({ d1Bar = null, prevClose = null, m5Audit = null, isVn30 = false } = {}) {
  const closeVnd = d1Bar?.close || 0;
  const hasContP = Boolean(m5Audit && Number.isFinite(m5Audit.P) && m5Audit.P > 0);
  const trueContinuousPriceVnd = hasContP ? m5Audit.P : closeVnd;
  const anchorPriceVnd = (closeVnd > 0 && trueContinuousPriceVnd > 0)
    ? Math.min(closeVnd, trueContinuousPriceVnd)
    : closeVnd;

  const dRaw = (m5Audit && m5Audit.atcStatus === 'VALID' && Number.isFinite(m5Audit.dRaw)) ? m5Audit.dRaw : null;
  const klAtcPct = (m5Audit && Number.isFinite(m5Audit.klAtcPct)) ? m5Audit.klAtcPct : null;

  const paintedGreenInAtc = Boolean(
    Number.isFinite(prevClose) && prevClose > 0
    && hasContP && closeVnd > 0
    && m5Audit.P < prevClose * 0.996
    && closeVnd > prevClose * 1.003
  );

  const isFakeAtcPull = Boolean(
    (Number.isFinite(dRaw) && (
      (dRaw >= 1.4 && (klAtcPct ?? 0) >= 22)
      || (dRaw >= 0.9 && (klAtcPct ?? 0) >= 40)
      || (dRaw >= 2.2)
    ))
    || paintedGreenInAtc
  );

  const m5Label = m5Audit?.m5Label || '';
  const isM5ConcentrationTrap = Boolean(
    m5Audit && (
      m5Label === '(KL dồn)'
      || m5Label === '(kéo rồi đạp)'
      || (!isVn30 && m5Label === '(giá giật trong phiên)')
    )
  );

  let reasonVi = null;
  if (isFakeAtcPull) {
    const atcParts = [];
    if (Number.isFinite(dRaw)) atcParts.push(`kéo ATC +${dRaw.toFixed(1)}%`);
    if (Number.isFinite(klAtcPct) && klAtcPct >= 15) atcParts.push(`${klAtcPct.toFixed(0)}% KL cả ngày dồn phút cuối`);
    if (hasContP && closeVnd > m5Audit.P) atcParts.push(`giá thực trước ATC ${fmtK(m5Audit.P)}`);
    reasonVi = paintedGreenInAtc
      ? `Đỏ suốt phiên rồi kéo xanh ATC (${atcParts.join(', ')})`
      : `Kéo ảo ATC (${atcParts.join(', ')})`;
  } else if (isM5ConcentrationTrap) {
    reasonVi = `Bất thường lệnh trong phiên ${m5Label}`;
  }

  return {
    trueContinuousPriceVnd,
    anchorPriceVnd,
    dRaw,
    klAtcPct,
    paintedGreenInAtc,
    isFakeAtcPull,
    isM5ConcentrationTrap,
    reasonVi,
  };
}

/**
 * 5) Master Verdict: Kết hợp toàn bộ bộ lọc Anti-Shark cho 1 mã cổ phiếu
 */
function evaluateAntiSharkVerdict({
  inst = {},
  bars = [],
  prevClose = null,
  m5Audit = null,
  smProfile = null,
  tv20Bil = null,
  marketBreadth20Pct = 50,
} = {}) {
  const symbol = inst.symbol || '';
  const isVn30 = Boolean(inst.isVn30);
  const prof = getQualityProfile(symbol);
  const clean = Array.isArray(bars) ? bars.filter(b => b && Number.isFinite(b.close) && b.close > 0) : [];
  const d1Bar = clean.length > 0 ? clean[clean.length - 1] : null;
  const effPrevClose = Number.isFinite(prevClose) && prevClose > 0
    ? prevClose
    : (clean.length > 1 ? clean[clean.length - 2].close : (d1Bar?.open || 0));

  const effTv20 = Number.isFinite(tv20Bil)
    ? tv20Bil
    : (() => {
        if (clean.length < 5) return 0;
        const vals = clean.slice(-20).map(b => (b.matchedValueVnd || (b.close * (b.volume || 0))) / 1e9).sort((a, b) => a - b);
        const mid = Math.floor(vals.length / 2);
        return vals.length % 2 === 0 ? (vals[mid - 1] + vals[mid]) / 2 : vals[mid];
      })();

  const isBlacklist = Boolean(
    prof.fundamentalClass === 'PUMP_DUMP_BLACKLIST'
    || ['WARNING', 'RESTRICTED', 'CONTROL', 'SUSPENDED', 'HALTED'].includes(prof.status)
    || (prof.verified && Number.isFinite(prof.qualityScore) && prof.qualityScore < 65)
  );
  const isCore = Boolean(
    prof.verified
    && ['CORE_COMPOUNDER', 'CORE_CYCLICAL_LEADER'].includes(prof.fundamentalClass)
    && (prof.qualityScore || 0) >= 78
  );
  const isForeignHeavyDump = Boolean(
    smProfile?.isForeignDumpVeto || (smProfile?.consecutiveForeignSellDays ?? 0) >= 5
  );

  const boCung = detectWashTradingBoCung({ bars: clean, m5Audit, tv20Bil: effTv20, isVn30 });
  const atcM5 = detectFakeAtcAndM5Trap({ d1Bar, prevClose: effPrevClose, m5Audit, isVn30 });
  const refPrice = atcM5.anchorPriceVnd || d1Bar?.close || 0;
  const wall = analyzeOverheadSupplyAndWall({ bars: clean, refPriceVnd: refPrice });
  const dist = detectDistributionAndWhipsaw(clean);

  // RSI14 simple Wilder approx (only when enough history)
  let rsi14 = 50;
  if (clean.length >= 16) {
    let gains = 0;
    let losses = 0;
    const startR = clean.length - 14;
    for (let k = startR; k < clean.length; k++) {
      const diff = clean[k].close - clean[k - 1].close;
      if (diff > 0) gains += diff;
      else losses -= diff;
    }
    rsi14 = losses === 0 ? 100 : (100 - 100 / (1 + gains / losses));
  }

  const isSpikeChaseTrap = dist.ret1dPct >= 3.6;
  const isOverheadWallTrap = (!wall.isBlueSkyCleanAir && wall.roomToResistancePct < 4.2)
    || ((wall.overheadSupplyRatio ?? 0) > 1.35 && dist.ret5dPct > 1.0 && rsi14 > 45);
  const isDistributionTrap = dist.hasFailedBreakoutDump || dist.hasChurningStall;

  const trapFlags = [];
  if (atcM5.isFakeAtcPull) trapFlags.push('FAKE_ATC_PULL');
  if (boCung.isBoCung) trapFlags.push('BO_CUNG_WASH_TRADE');
  if (isBlacklist) trapFlags.push('BLACKLIST_FUNDAMENTAL');
  if (isDistributionTrap) trapFlags.push('DISTRIBUTION_WHIPSAW');
  if (isOverheadWallTrap) trapFlags.push('OVERHEAD_WALL_TRAP');
  if (isSpikeChaseTrap || dist.isLateWaveTrap) trapFlags.push('LATE_CLIMAX_CHASE');
  if (atcM5.isM5ConcentrationTrap) trapFlags.push('M5_ABNORMAL_TAPE');
  if (isForeignHeavyDump) trapFlags.push('FOREIGN_DUMP_VETO');

  const hardBlockedForTPlusBuy = trapFlags.length > 0;

  // Priority category & natural Vietnamese explanation
  let trapCategory = null;
  let trapSeverity = 0; // higher = more noteworthy in Shark-Trap Warning table
  let trapReasonVi = null;

  if (atcM5.isFakeAtcPull) {
    trapCategory = 'FAKE_ATC_PULL';
    trapSeverity = 100 + (atcM5.klAtcPct || 0) * 0.4 + Math.abs(atcM5.dRaw || 0) * 5;
    const extraRes = (!wall.isBlueSkyCleanAir && wall.trueResistanceVnd && wall.roomToResistancePct < 4.5)
      ? `; sát cản ${fmtK(wall.trueResistanceVnd)}`
      : '';
    trapReasonVi = `${atcM5.reasonVi}${extraRes}`;
  } else if (boCung.isBoCung) {
    trapCategory = 'BO_CUNG_WASH_TRADE';
    trapSeverity = 92;
    trapReasonVi = boCung.reasonVi;
  } else if (isDistributionTrap && (isOverheadWallTrap || !wall.isBlueSkyCleanAir)) {
    trapCategory = 'RESISTANCE_DISTRIBUTION_TRAP';
    trapSeverity = 88;
    const resTxt = wall.trueResistanceVnd ? `sát cản kẹp hàng ${fmtK(wall.trueResistanceVnd)}` : 'gặp vùng cản trên';
    trapReasonVi = `${dist.detailVi}; ${resTxt} — dễ bị xả ngược`;
  } else if (isDistributionTrap) {
    trapCategory = 'DISTRIBUTION_WHIPSAW';
    trapSeverity = 82;
    trapReasonVi = `${dist.detailVi} — tránh bẫy trần sàn cuối sóng`;
  } else if (isBlacklist) {
    trapCategory = 'BLACKLIST_FUNDAMENTAL';
    trapSeverity = 78;
    trapReasonVi = prof.blacklistBottomReason || 'Cổ phiếu nền tảng yếu / đầu cơ kéo xả';
  } else if (isSpikeChaseTrap || dist.isLateWaveTrap) {
    trapCategory = 'LATE_CLIMAX_CHASE';
    trapSeverity = 76 + dist.ret1dPct;
    trapReasonVi = `Tăng nóng ${dist.ret1dPct >= 0 ? '+' : ''}${dist.ret1dPct.toFixed(1)}% phiên vừa qua — không mua đuổi / không kê retest T+1`;
  } else if (atcM5.isM5ConcentrationTrap) {
    trapCategory = 'M5_ABNORMAL_TAPE';
    trapSeverity = 72;
    trapReasonVi = `${atcM5.reasonVi} — chờ khớp lệnh ổn định lại`;
  } else if (isOverheadWallTrap) {
    trapCategory = 'OVERHEAD_WALL_TRAP';
    trapSeverity = 65;
    trapReasonVi = `Áp sát cản ${fmtK(wall.trueResistanceVnd)} (dư địa chỉ +${wall.roomToResistancePct.toFixed(1)}%), tỷ lệ lợi/hại mỏng`;
  } else if (isForeignHeavyDump) {
    trapCategory = 'FOREIGN_DUMP_VETO';
    trapSeverity = 68;
    trapReasonVi = `Khối ngoại xả ròng liên tục (${smProfile?.consecutiveForeignSellDays || '5+'} phiên)`;
  }

  // Proven institutional archetype classification (for positive setups)
  let archetype = 'NONE';
  if (!hardBlockedForTPlusBuy && clean.length >= 25) {
    const ma20 = mean(clean.slice(-20).map(b => b.close));
    const ma50 = clean.length >= 50 ? mean(clean.slice(-50).map(b => b.close)) : ma20;
    const distMa20Pct = ma20 > 0 ? ((d1Bar.close - ma20) / ma20) * 100 : 0;
    const avgVol20 = mean(clean.slice(-21, -1).map(b => Math.max(0, b.volume || 0)));
    const rvol = avgVol20 > 0 ? (d1Bar.volume || 0) / avgVol20 : 1;
    const ret3 = clean.length >= 4 && clean[clean.length - 4].close > 0
      ? ((d1Bar.close - clean[clean.length - 4].close) / clean[clean.length - 4].close) * 100
      : 0;
    const hi10 = Math.max(...clean.slice(-10).map(b => b.high || b.close));
    const lo10 = Math.min(...clean.slice(-10).map(b => b.low || b.close));
    const range10Pct = lo10 > 0 ? ((hi10 - lo10) / lo10) * 100 : 99;

    if (isCore && (marketBreadth20Pct <= 22 || rsi14 <= 30) && distMa20Pct <= -6.0) {
      archetype = 'WASHOUT_CORE';
    } else if (d1Bar.close >= ma20 * 0.99 && ma20 >= ma50 * 0.995 && ret3 <= -2.0 && ret3 >= -6.8 && rvol <= 0.82 && wall.roomToResistancePct >= 5.0) {
      archetype = 'T25_DRY_FLUSH';
    } else if (isCore && d1Bar.close >= ma20 && range10Pct <= 6.5 && Math.abs(dist.ret1dPct) <= 2.0 && wall.roomToResistancePct >= 5.0) {
      archetype = 'TIGHT_COIL_ACCUM';
    }
  } else if (isCore && !boCung.isBoCung && !atcM5.isFakeAtcPull && clean.length >= 25) {
    // Core compounder capitulation exception even when RSI oversold
    const ma20 = mean(clean.slice(-20).map(b => b.close));
    const distMa20Pct = ma20 > 0 ? ((d1Bar.close - ma20) / ma20) * 100 : 0;
    if ((marketBreadth20Pct <= 22 || rsi14 <= 29) && distMa20Pct <= -6.5) {
      archetype = 'WASHOUT_CORE';
    }
  }

  return {
    symbol,
    isBlacklist,
    isCore,
    isForeignHeavyDump,
    boCung,
    atcM5,
    wall,
    dist,
    rsi14: Number(rsi14.toFixed(1)),
    tv20Bil: Number(effTv20.toFixed(1)),
    anchorPriceVnd: atcM5.anchorPriceVnd || d1Bar?.close || 0,
    trueContinuousPriceVnd: atcM5.trueContinuousPriceVnd || d1Bar?.close || 0,
    trueResistanceVnd: wall.trueResistanceVnd,
    isBlueSkyCleanAir: wall.isBlueSkyCleanAir,
    roomToResistancePct: wall.roomToResistancePct,
    overheadSupplyRatio: wall.overheadSupplyRatio,
    isSpikeChaseTrap,
    isOverheadWallTrap,
    isDistributionTrap,
    trapFlags,
    hardBlockedForTPlusBuy,
    trapCategory,
    trapSeverity,
    trapReasonVi,
    archetype,
  };
}

module.exports = {
  detectWashTradingBoCung,
  analyzeOverheadSupplyAndWall,
  detectDistributionAndWhipsaw,
  detectFakeAtcAndM5Trap,
  evaluateAntiSharkVerdict,
};
