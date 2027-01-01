/**
 * AI STOCK HUNTER V6.1 - Nearest Entry Zones (Z1/Z2), Exact V1 Net R Gate, A/B Parallel Research & 8×Top 10 Tables
 * - TUYỆT ĐỐI KHÔNG đọc nhãn M5/ATC để lọc, tính điểm, phá hòa, thay mã, chọn Z1/Z2 hay trạng thái BUY/QS.
 * - Phí mô phỏng mặc định V6.1: Mua 0.20% | Bán 0.30%.
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { roundToTick, stepTicks, getTickSize } = require('../core/tickRules');
const { calculateSettlementDate, addTradingDays } = require('../core/calendar');

const BUY_FEE = STOCK_HUNTER_CONFIG.v61?.buyFeeRate ?? 0.002;
const SELL_FEE = STOCK_HUNTER_CONFIG.v61?.sellFeeRate ?? 0.003;

function fmtK(vnd) {
  if (!Number.isFinite(vnd) || vnd <= 0) return '—';
  return (vnd / 1000).toFixed(2).replace(/\.?0+$/, '');
}

/**
 * R(X) = (0.997*X - 1.002*E) / (1.002*E - 0.997*L)
 */
function calcNetR(targetVnd, entryCeilVnd, stopVnd, buyFee = BUY_FEE, sellFee = SELL_FEE) {
  if (![targetVnd, entryCeilVnd, stopVnd].every(Number.isFinite)) return null;
  const risk = (1 + buyFee) * entryCeilVnd - (1 - sellFee) * stopVnd;
  if (risk <= 0) return null;
  const reward = (1 - sellFee) * targetVnd - (1 + buyFee) * entryCeilVnd;
  return reward / risk;
}

/**
 * Công thức V6 Top 1 Daily: TP = 1.02*1.002*O/0.997 làm tròn LÊN bước giá; SL = 0.98*1.002*O/0.997 làm tròn LÊN bước giá.
 */
function computeV6DailyLevels(openPriceVnd, exchange = 'HOSE') {
  if (!Number.isFinite(openPriceVnd) || openPriceVnd <= 0) return null;
  const rawTp = (1.02 * (1 + BUY_FEE) * openPriceVnd) / (1 - SELL_FEE);
  const rawSl = (0.98 * (1 + BUY_FEE) * openPriceVnd) / (1 - SELL_FEE);
  return {
    tpVnd: roundToTick(rawTp, exchange, 'ceil'),
    slVnd: roundToTick(rawSl, exchange, 'ceil'),
  };
}

function findConfirmedSwingHighLow(bars = []) {
  if (!Array.isArray(bars) || bars.length < 15) return null;
  const win = bars.slice(-60);
  let lowIdx = 0;
  let lowVal = Infinity;
  for (let i = 0; i < win.length; i++) {
    if (win[i].low < lowVal) {
      lowVal = win[i].low;
      lowIdx = i;
    }
  }
  let highIdx = lowIdx;
  let highVal = win[lowIdx].high;
  for (let i = lowIdx; i < win.length; i++) {
    if (win[i].high > highVal) {
      highVal = win[i].high;
      highIdx = i;
    }
  }
  // Fallback if low is at the very end -> use prior high before low
  if (highVal <= lowVal * 1.02) {
    let pHigh = -Infinity;
    let pHighIdx = 0;
    for (let i = 0; i < lowIdx; i++) {
      if (win[i].high > pHigh) {
        pHigh = win[i].high;
        pHighIdx = i;
      }
    }
    if (pHigh > lowVal) {
      return {
        swingLow: { price: win[lowIdx].low, dateStr: win[lowIdx].dateStr },
        swingHigh: { price: pHigh, dateStr: win[pHighIdx].dateStr },
        isDownSwing: true,
      };
    }
  }
  return {
    swingLow: { price: lowVal, dateStr: win[lowIdx].dateStr },
    swingHigh: { price: highVal, dateStr: win[highIdx].dateStr },
    isDownSwing: false,
  };
}

/**
 * Xây dựng Z1 gần nhất (có điều kiện), Z2 hỗ trợ thấp hơn độc lập (không chồng lấn),
 * SL/TP1/TP2, R1/R gộp/R trượt 1 bước, nhánh A/B nghiên cứu song song & A1/B1 bắt đáy.
 */
function buildV61ZonesAndPlan(m, targetDateStr, liveIntradayQuote = null, options = {}) {
  if (!m || !Number.isFinite(m.close) || m.close <= 0) return null;
  const strictZeroWeightV61 = Boolean(options.strictZeroWeightV61);
  const ex = m.exchange || 'HOSE';
  // Anti-Shark: nếu chưa có giá trong phiên thì neo theo giá thực trước ATC (P_14h25), không neo theo giá ảo kéo ATC!
  const P0 = (liveIntradayQuote && Number.isFinite(liveIntradayQuote.priceVnd) && liveIntradayQuote.priceVnd > 0)
    ? liveIntradayQuote.priceVnd
    : ((!strictZeroWeightV61 && Number.isFinite(m.antiShark?.anchorPriceVnd) && m.antiShark.anchorPriceVnd > 0)
      ? m.antiShark.anchorPriceVnd
      : m.close);
  const atr = Number.isFinite(m.atr14) && m.atr14 > 0 ? m.atr14 : P0 * 0.025;
  const tick = getTickSize(P0, ex);
  const swing = findConfirmedSwingHighLow(m.bars || []);
  const skipShallowSpikeAnchors = !strictZeroWeightV61 && Number.isFinite(m.ret1dPct) && m.ret1dPct >= 2.8;

  // Candidate support levels <= P0
  const candidates = [];
  if (swing && !swing.isDownSwing && swing.swingHigh.price > swing.swingLow.price) {
    const span = swing.swingHigh.price - swing.swingLow.price;
    const fibRatios = skipShallowSpikeAnchors ? [0.382, 0.50, 0.618, 0.786] : [0.236, 0.382, 0.50, 0.618, 0.786];
    for (const r of fibRatios) {
      const lvl = swing.swingHigh.price - r * span;
      if (lvl > 0 && lvl <= P0 * 1.006) {
        candidates.push({ price: lvl, tag: `Fibo ${(r * 100).toFixed(1)}% (${swing.swingLow.dateStr}→${swing.swingHigh.dateStr})` });
      }
    }
  }
  if (Number.isFinite(m.ma20) && m.ma20 > 0 && m.ma20 <= P0 * 1.005) candidates.push({ price: m.ma20, tag: 'MA20' });
  if (Number.isFinite(m.ma50) && m.ma50 > 0 && m.ma50 <= P0 * 1.005) candidates.push({ price: m.ma50, tag: 'MA50' });
  if (Number.isFinite(m.low20) && m.low20 > 0 && m.low20 <= P0 * 1.005) candidates.push({ price: m.low20, tag: 'Đáy 20p' });
  if (Number.isFinite(m.low60) && m.low60 > 0 && m.low60 <= P0 * 1.005) candidates.push({ price: m.low60, tag: 'Đáy 60p' });
  if (Number.isFinite(m.low120) && m.low120 > 0 && m.low120 <= P0 * 1.005) candidates.push({ price: m.low120, tag: 'Đáy 120p' });
  if (!skipShallowSpikeAnchors && m.latestBar?.low > 0 && m.latestBar.low <= P0 * 1.005 && m.latestBar.low >= P0 * 0.96) {
    candidates.push({ price: m.latestBar.low, tag: 'Đáy nến gần nhất' });
  }
  candidates.sort((a, b) => b.price - a.price);

  const halfBand = Math.max(tick, Math.min(P0 * 0.008, atr * 0.18));
  let z1 = null;
  let z2 = null;

  if (candidates.length > 0) {
    const c1 = candidates[0];
    const z1Max = roundToTick(Math.min(P0, c1.price + halfBand * 0.6), ex, 'floor');
    const z1Min = roundToTick(Math.max(tick, z1Max - Math.max(2 * tick, halfBand * 1.4)), ex, 'floor');
    if (z1Min < z1Max) {
      z1 = { min: z1Min, max: z1Max, anchor: c1.tag };
    }
    // Find independent lower Z2 strictly below Z1.min (no overlap!)
    const z2Cand = candidates.find(c => c.price < (z1 ? z1.min - Math.max(2 * tick, atr * 0.35) : P0 * 0.94));
    if (z2Cand) {
      const maxAllowed = z1 ? stepTicks(z1.min, -2, ex) : roundToTick(z2Cand.price, ex, 'floor');
      const z2Max = roundToTick(Math.min(maxAllowed, z2Cand.price + halfBand * 0.5), ex, 'floor');
      const z2Min = roundToTick(Math.max(tick, z2Max - Math.max(2 * tick, halfBand * 1.4)), ex, 'floor');
      if (z2Min < z2Max && (!z1 || z2Max < z1.min)) {
        z2 = { min: z2Min, max: z2Max, anchor: z2Cand.tag };
      }
    }
  }

  // Distance Z1 %
  let distZ1Pct = null;
  let inZoneNow = false;
  let lostZ1 = false;
  if (z1) {
    if (P0 >= z1.min && P0 <= z1.max) {
      distZ1Pct = 0;
      inZoneNow = true;
    } else if (P0 > z1.max) {
      distZ1Pct = ((z1.max / P0) - 1) * 100;
    } else {
      distZ1Pct = ((z1.max / P0) - 1) * 100;
      lostZ1 = true;
    }
  }

  // SL / TP1 / TP2 / V1 Net R (never stretch TP or squeeze SL artificially)
  let slVnd = null;
  let tp1Vnd = null;
  let tp2Vnd = null;
  let r1Raw = null;
  let rAvgRaw = null;
  let rSlip1Raw = null;
  let rSlip2PctRaw = null;
  let passesV1Gate = false;

  if (z1) {
    const E = z1.max;
    const rawSl = z1.min - Math.max(2 * tick, atr * 0.35);
    slVnd = roundToTick(Math.max(tick, Math.min(rawSl, stepTicks(z1.min, -2, ex))), ex, 'floor');

    // Resistance targets: Fix lỗi mù kháng cự < 2% bằng trueResistanceVnd thực tế từ antiSharkEngine!
    const naturalRes = [];
    if (!strictZeroWeightV61 && m.antiShark && !m.antiShark.isBlueSkyCleanAir && Number.isFinite(m.antiShark.trueResistanceVnd) && m.antiShark.trueResistanceVnd > E * 1.002) {
      naturalRes.push(m.antiShark.trueResistanceVnd);
    }
    if (Number.isFinite(m.high20) && m.high20 > (strictZeroWeightV61 ? E * 1.02 : E * 1.004)) naturalRes.push(m.high20);
    if (Number.isFinite(m.high60) && m.high60 > E * 1.03) naturalRes.push(m.high60);
    if (Number.isFinite(m.high120) && m.high120 > E * 1.05) naturalRes.push(m.high120);
    naturalRes.sort((a, b) => a - b);

    // Deduplicate levels closer than 0.6%
    const dedupRes = [];
    for (const lvl of naturalRes) {
      if (dedupRes.length === 0 || (lvl - dedupRes[dedupRes.length - 1]) / dedupRes[dedupRes.length - 1] >= 0.006) {
        dedupRes.push(lvl);
      }
    }

    tp1Vnd = roundToTick(dedupRes[0] || (E + atr * 2.0), ex, 'floor');
    tp2Vnd = roundToTick(dedupRes[1] || Math.max(tp1Vnd + atr * 1.2, E + atr * 3.0), ex, 'floor');
    if (tp2Vnd <= tp1Vnd) tp2Vnd = roundToTick(tp1Vnd + Math.max(3 * tick, atr * 1.0), ex, 'ceil');

    r1Raw = calcNetR(tp1Vnd, E, slVnd);
    rAvgRaw = calcNetR((tp1Vnd + tp2Vnd) / 2, E, slVnd);
    const slSlip1 = stepTicks(slVnd, -1, ex);
    rSlip1Raw = calcNetR((tp1Vnd + tp2Vnd) / 2, E, slSlip1);
    rSlip2PctRaw = calcNetR((tp1Vnd + tp2Vnd) / 2, E, slVnd * 0.98);

    const antiOk = strictZeroWeightV61 || !m.antiShark?.hardBlockedForTPlusBuy;
    const weakRegimeOk = strictZeroWeightV61 || !m.isWeakMarketChop || (
      Boolean(m.antiShark?.isCore)
      && ((m.antiShark?.roomToResistancePct ?? 0) >= 5.5 || m.antiShark?.isBlueSkyCleanAir)
      && (m.antiShark?.overheadSupplyRatio ?? 0) <= 1.10
      && (m.ret1dPct ?? 0) <= 2.2
    );

    // Strictly evaluated BEFORE rounding; V1 allows ONLY T group passing Anti-Shark & Weak-Regime gates
    passesV1Gate = Boolean(
      m.partitionGroup === 'T'
      && !m.isOutOfSample
      && !lostZ1
      && !m.isFloorLocked
      && !m.isAtCeiling
      && antiOk
      && weakRegimeOk
      && Number.isFinite(r1Raw) && r1Raw >= 1.0
      && Number.isFinite(rAvgRaw) && rAvgRaw >= 1.5
      && Number.isFinite(rSlip1Raw) && rSlip1Raw >= 1.5
    );
  }

  const earliestSellDate = targetDateStr ? calculateSettlementDate(targetDateStr) : null;
  const maxHoldDateV1 = targetDateStr ? addTradingDays(targetDateStr, 10) : null;
  const maxHoldDateV6 = targetDateStr ? addTradingDays(targetDateStr, 5) : null;

  // Parallel Research Plans A & B (V6.1 — for tables 6 & 7, separate from A1/B1 & V1)
  const planA = z1 && slVnd && tp1Vnd && !lostZ1 && Number.isFinite(r1Raw) && r1Raw >= 1.0
    ? {
        type: 'A',
        status: 'ACTIVE',
        entryCeilVnd: z1.max,
        zoneMinVnd: z1.min,
        zoneMaxVnd: z1.max,
        slVnd,
        tpVnd: tp1Vnd,
        conditionVi: `Chờ xuyên ${fmtK(z1.max)}, giữ ≥${fmtK(z1.min)}`,
        cancelVi: `Gap<${fmtK(slVnd)} hoặc thủng ${fmtK(z1.min)}`,
        expiryVi: `Trong phiên ${targetDateStr || ''}`,
      }
    : {
        type: 'A',
        status: 'QS',
        reasonVi: !z1 ? 'Thiếu neo Z1' : (lostZ1 ? 'Đã mất Z1' : 'R1 < 1 sau phí'),
      };

  // Branch B: breakout above confirmed prior peak K (requires M15 close > K with KL >= 20-session same-slot avg)
  const kLevel = Number.isFinite(m.prevHigh20) && m.prevHigh20 > 0 ? roundToTick(m.prevHigh20, ex, 'ceil') : null;
  const eB = kLevel ? roundToTick(kLevel * 1.012, ex, 'floor') : null;
  const slB = kLevel ? roundToTick(Math.max(tick, kLevel - Math.max(3 * tick, atr * 1.1)), ex, 'floor') : null;
  const tpB = kLevel ? roundToTick(Math.max(m.high60 || 0, eB + atr * 2.2), ex, 'floor') : null;
  const rBRaw = (eB && slB && tpB && tpB > eB) ? calcNetR(tpB, eB, slB) : null;
  const gapTooHigh = Boolean(eB && liveIntradayQuote?.priceVnd > eB);

  const planB = (kLevel && eB && slB && tpB && !gapTooHigh && Number.isFinite(rBRaw) && rBRaw >= 1.1 && P0 <= eB)
    ? {
        type: 'B',
        status: 'ACTIVE',
        kLevelVnd: kLevel,
        entryCeilVnd: eB,
        slVnd: slB,
        tpVnd: tpB,
        rNetRaw: rBRaw,
        conditionVi: `M15 đóng>${fmtK(kLevel)}, KL≥TB20`,
        cancelVi: `Gap>${fmtK(eB)} hoặc đóng<${fmtK(slB)}`,
        expiryVi: `Trong phiên ${targetDateStr || ''}`,
      }
    : {
        type: 'B',
        status: 'QS',
        kLevelVnd: kLevel,
        reasonVi: !kLevel ? 'Thiếu đỉnh nền K' : (gapTooHigh || (eB && P0 > eB) ? `Giá>${fmtK(eB)}` : 'Dư địa sau phí mỏng'),
      };

  // Bottom group A1 (first touch limit at Z1) vs B1 (reclaim confirmation) + 3 branches
  const bottomA1B1 = z1 && slVnd && tp1Vnd ? {
    A1: { entryVnd: z1.max, slVnd, tp1Vnd, tp2Vnd, ruleVi: `Limit chạm đầu ${fmtK(z1.max)}` },
    B1: {
      triggerVnd: stepTicks(z1.min, 2, ex),
      entryCeilVnd: roundToTick(z1.max * 1.008, ex, 'floor'),
      slVnd,
      tp1Vnd,
      tp2Vnd,
      ruleVi: `Thu hồi >${fmtK(stepTicks(z1.min, 2, ex))}, vào ≤${fmtK(roundToTick(z1.max * 1.008, ex, 'floor'))}`,
    },
    branches: [
      `Bật→cản ${fmtK(tp1Vnd)}`,
      `Xuyên→thu hồi >${fmtK(z1.min)}`,
      `Thủng ${fmtK(slVnd)}/gap bỏ`,
    ],
  } : null;

  return {
    P0,
    z1,
    z2,
    distZ1Pct,
    inZoneNow,
    lostZ1,
    entryCeilVnd: z1?.max || null,
    slVnd,
    tp1Vnd,
    tp2Vnd,
    r1Raw,
    rAvgRaw,
    rSlip1Raw,
    rSlip2PctRaw,
    passesV1Gate,
    earliestSellDate,
    maxHoldDateV1,
    maxHoldDateV6,
    cancelVi: z1 && slVnd ? `Gap>${fmtK(z1.max)}/thủng ${fmtK(z1.min)}` : 'Thiếu neo',
    triggerVi: z1 ? (inZoneNow ? 'Tại vùng Z1 (giữ cầu)' : `Về ${fmtK(z1.min)}–${fmtK(z1.max)}`) : '—',
    planA,
    planB,
    bottomA1B1,
  };
}

function getSectorConcentrationTag(rows = []) {
  const counts = new Map();
  for (const r of rows) {
    if (!r || !r.sector) continue;
    counts.set(r.sector, (counts.get(r.sector) || 0) + 1);
  }
  let topSec = null;
  let topCnt = 0;
  for (const [sec, cnt] of counts.entries()) {
    if (cnt > topCnt) { topSec = sec; topCnt = cnt; }
  }
  if (topCnt >= 4) return `${topCnt}/10 ${topSec}`;
  return null;
}

function makeTableRow(rank, m, plan, scoreRaw, scoreLabel, statusText, extra = {}) {
  return {
    rank,
    symbol: m.symbol,
    sector: m.sector,
    sectorCode: m.sectorCode,
    exchange: m.exchange,
    isVn30: m.isVn30,
    isOutOfSample: m.isOutOfSample,
    scoreRaw: Number.isFinite(scoreRaw) ? scoreRaw : null,
    scoreDisplay: Number.isFinite(scoreRaw) ? scoreRaw.toFixed(1) : '—',
    scoreLabel,
    priceVnd: plan?.P0 ?? m.close,
    ret1dPct: m.ret1dPct,
    z1: plan?.z1 || null,
    z2: plan?.z2 || null,
    distZ1Pct: plan?.distZ1Pct ?? null,
    inZoneNow: Boolean(plan?.inZoneNow),
    lostZ1: Boolean(plan?.lostZ1),
    statusText,
    fiveFactors: m.fiveFactors || null,
    plan,
    ...extra,
  };
}

function pickTop10Distinct(pool = [], scoreFn, buildRowFn, tieBreakFn, { preferCleanAntiShark = false } = {}) {
  const sorted = [...pool].sort((a, b) => {
    if (preferCleanAntiShark) {
      const ca = a.antiShark?.hardBlockedForTPlusBuy ? 0 : 1;
      const cb = b.antiShark?.hardBlockedForTPlusBuy ? 0 : 1;
      if (cb !== ca) return cb - ca;
    }
    const sa = scoreFn(a);
    const sb = scoreFn(b);
    const na = Number.isFinite(sa);
    const nb = Number.isFinite(sb);
    if (na !== nb) return na ? -1 : 1;
    if (na && nb && sb !== sa) return sb - sa;
    return tieBreakFn(a, b);
  });
  const seen = new Set();
  const rows = [];
  for (const m of sorted) {
    if (seen.has(m.symbol)) continue;
    seen.add(m.symbol);
    rows.push(buildRowFn(rows.length + 1, m));
    if (rows.length >= 10) break;
  }
  return rows;
}

/**
 * Xây dựng bảng TOP 1 DAILY V6, bảng "T — đầu vào sổ V1" và BẮT BUỘC 8 bảng TOP 10 riêng biệt.
 */
function buildV61DecisionTables({ partResult, targetDateStr, liveQuotesMap = new Map(), strictZeroWeightV61 = false }) {
  const plansBySymbol = new Map();
  const allToPlan = [...partResult.qualified, ...partResult.insufficient, ...partResult.oosMetrics];
  for (const m of allToPlan) {
    const liveQ = liveQuotesMap instanceof Map ? liveQuotesMap.get(m.symbol) : null;
    plansBySymbol.set(m.symbol, buildV61ZonesAndPlan(m, targetDateStr, liveQ, { strictZeroWeightV61 }));
  }

  const tieBreakCommon = (a, b) =>
    ((b.rs20 ?? -999) - (a.rs20 ?? -999))
    || ((b.tv20Bil ?? 0) - (a.tv20Bil ?? 0))
    || a.symbol.localeCompare(b.symbol);

  // ── 0. TOP 1 DAILY V6 (Đúng 1 dòng, KHÔNG QS, giá O chưa biết -> minh họa ước tính theo giá chốt) ──
  const top1M = partResult.top1Metric;
  let top1DailyV6 = null;
  if (top1M) {
    const estO = top1M.close;
    const estLevels = computeV6DailyLevels(estO, top1M.exchange);
    const compactDate = String(targetDateStr || '').replace(/-/g, '');
    const stratStr = partResult.dailyUsedFallback
      ? 'Dự phòng VN30 TV20'
      : `${top1M.v6?.strategy || 'B'}:${top1M.v6?.strategyLabel || 'Hỗ trợ'}`;
    top1DailyV6 = {
      id: `D6-${compactDate}-${top1M.symbol}`,
      symbol: top1M.symbol,
      sector: top1M.sector,
      exchange: top1M.exchange,
      strategy: stratStr,
      strategyCode: partResult.dailyUsedFallback ? 'FALLBACK_VN30' : (top1M.v6?.strategy || 'B'),
      forced: Boolean(partResult.top1Forced),
      usedFallback: Boolean(partResult.dailyUsedFallback),
      scoreDisplay: partResult.dailyUsedFallback
        ? `P(TV20)=${(top1M.v6FallbackScoreRaw ?? 0).toFixed(1)}`
        : `${(top1M.v6?.scoreV6Raw ?? 0).toFixed(1)} (${top1M.v6?.coverageWeight ?? 0}/100)`,
      closeVnd: top1M.close,
      estTpVnd: estLevels?.tpVnd || null,
      estSlVnd: estLevels?.slVnd || null,
      earliestSellDate: calculateSettlementDate(targetDateStr),
      maxHoldDate: addTradingDays(targetDateStr, 5),
      reasonVi: partResult.dailyUsedFallback ? 'Thiếu điểm V6 đủ — chọn VN30 TV20 cao nhất' : (top1M.v6?.reasonVi || ''),
      specificRiskVi: top1M.v6?.specificRiskVi || 'Gap mở cửa & áp lực bán T+2',
    };
  }

  // ── 1. BẢNG "T — ĐẦU VÀO SỔ V1" (Chỉ T đủ luật R1>=1, R gộp>=1.5, R trượt 1 bước>=1.5 & sạch bẫy Anti-Shark) ──
  const v1Inputs = [];
  const maxV1WeakMarket = (!strictZeroWeightV61 && partResult.isWeakMarketChop) ? 3 : Infinity;
  for (const m of partResult.groupT) {
    if (v1Inputs.length >= maxV1WeakMarket) break;
    const plan = plansBySymbol.get(m.symbol);
    if (plan?.passesV1Gate) {
      v1Inputs.push({
        rank: v1Inputs.length + 1,
        symbol: m.symbol,
        sector: m.sector,
        exchange: m.exchange,
        scoreTRaw: m.scoreTRaw,
        scoreTDisplay: Number.isFinite(m.scoreTRaw) ? m.scoreTRaw.toFixed(1) : '—',
        priceVnd: plan.P0,
        z1: plan.z1,
        z2: plan.z2,
        distZ1Pct: plan.distZ1Pct,
        entryCeilVnd: plan.entryCeilVnd,
        cancelVi: plan.cancelVi,
        slVnd: plan.slVnd,
        tp1Vnd: plan.tp1Vnd,
        tp2Vnd: plan.tp2Vnd,
        r1Raw: plan.r1Raw,
        rAvgRaw: plan.rAvgRaw,
        rSlip1Raw: plan.rSlip1Raw,
        rSlip2PctRaw: plan.rSlip2PctRaw,
        triggerVi: plan.triggerVi,
        antiSharkArchetype: m.antiShark?.archetype || 'NONE',
        expiryVi: `Phiên ${targetDateStr}`,
        earliestSellDate: plan.earliestSellDate,
      });
    }
  }

  // ── 8 BẢNG TOP 10 RIÊNG BIỆT ──
  const qual = partResult.qualified;

  // Bảng 1: Ứng viên T+ Daily (V6 score)
  const cleanOpt = { preferCleanAntiShark: !strictZeroWeightV61 };
  const tbl1Rows = pickTop10Distinct(
    partResult.dailyCandidatesRanked,
    m => partResult.dailyUsedFallback ? m.v6FallbackScoreRaw : m.v6?.scoreV6Raw,
    (rank, m) => {
      const p = plansBySymbol.get(m.symbol);
      const status = rank === 1 ? 'LỆNH V6 (O)' : `QS (Z1 tk)`;
      return makeTableRow(rank, m, p, partResult.dailyUsedFallback ? m.v6FallbackScoreRaw : m.v6?.scoreV6Raw, partResult.dailyUsedFallback ? 'P(TV20)' : 'V6', status);
    },
    (a, b) => ((a.v6?.riskScore ?? 99) - (b.v6?.riskScore ?? 99)) || ((b.tv20Bil ?? 0) - (a.tv20Bil ?? 0)) || a.symbol.localeCompare(b.symbol),
    cleanOpt
  );

  // Bảng 2: T+ xu hướng (T score)
  const tbl2Rows = pickTop10Distinct(
    partResult.groupT,
    m => m.scoreTRaw,
    (rank, m) => {
      const p = plansBySymbol.get(m.symbol);
      const status = p?.passesV1Gate
        ? `BUY · E ${fmtK(p.entryCeilVnd)} SL ${fmtK(p.slVnd)} TP ${fmtK(p.tp1Vnd)}/${fmtK(p.tp2Vnd)}`
        : `QS${p?.lostZ1 ? ' · mất Z1' : ''}`;
      return makeTableRow(rank, m, p, m.scoreTRaw, 'T', status);
    },
    tieBreakCommon,
    cleanOpt
  );

  // Bảng 3: Hỗ trợ doanh nghiệp tốt (D1 score)
  const goodSupportPool = qual.filter(m =>
    m.profile?.verified
    && ['CORE_COMPOUNDER', 'CORE_CYCLICAL_LEADER'].includes(m.profile.fundamentalClass)
    && (m.profile.qualityScore || 0) >= 76
    && m.closePosVsRange20 <= 0.65
  );
  const tbl3Rows = pickTop10Distinct(
    goodSupportPool.length >= 10 ? goodSupportPool : [...goodSupportPool, ...qual.filter(m => m.profile?.fundamentalClass !== 'PUMP_DUMP_BLACKLIST')],
    m => m.scoreD1Raw,
    (rank, m) => {
      const p = plansBySymbol.get(m.symbol);
      const verifiedGood = m.profile?.verified && ['CORE_COMPOUNDER', 'CORE_CYCLICAL_LEADER'].includes(m.profile.fundamentalClass);
      const status = !verifiedGood ? 'QS · thiếu thẩm định DN' : (p?.inZoneNow && Number.isFinite(p?.rAvgRaw) && p.rAvgRaw >= 1.5 ? `QS/canh Z1 · R ${p.rAvgRaw.toFixed(1)}` : 'QS · hỗ trợ DN tốt');
      return makeTableRow(rank, m, p, m.scoreD1Raw, 'D1', status);
    },
    tieBreakCommon,
    cleanOpt
  );

  // Bảng 4: Bắt đáy B (Score_B)
  const tbl4Rows = pickTop10Distinct(
    partResult.groupB,
    m => m.scoreBRaw,
    (rank, m) => {
      const p = plansBySymbol.get(m.symbol);
      const a1b1 = p?.bottomA1B1 ? `A1 ${fmtK(p.bottomA1B1.A1.entryVnd)} | B1>${fmtK(p.bottomA1B1.B1.triggerVnd)}` : '';
      const status = `QS · ${m.bottomState || 'ĐANG RƠI'}${a1b1 ? ` · ${a1b1}` : ''}`;
      return makeTableRow(rank, m, p, m.scoreBRaw, 'B', status);
    },
    tieBreakCommon
  );

  // Bảng 5: Sàn / thoát sàn (thực tế trước, thiếu bổ sung kịch bản giả định về sàn)
  const actualFloorPool = qual.filter(m => m.isAtFloor || m.isEscapedFloor);
  const floorScenarioPool = qual.filter(m => !m.isAtFloor && !m.isEscapedFloor && m.profile?.fundamentalClass !== 'PUMP_DUMP_BLACKLIST' && m.tv20Bil >= 10);
  const tbl5Rows = [];
  const used5 = new Set();
  for (const m of [...actualFloorPool].sort((a, b) => ((b.scoreBRaw ?? -1) - (a.scoreBRaw ?? -1)) || tieBreakCommon(a, b))) {
    if (tbl5Rows.length >= 10) break;
    used5.add(m.symbol);
    const p = plansBySymbol.get(m.symbol);
    const tag = m.isEscapedFloor ? 'THOÁT SÀN' : 'ĐANG SÀN';
    tbl5Rows.push(makeTableRow(tbl5Rows.length + 1, m, p, m.scoreBRaw ?? m.scoreD1Raw, 'B', `QS · ${tag}`));
  }
  const actualFloorCount = tbl5Rows.length;
  for (const m of [...floorScenarioPool].sort((a, b) => ((b.scoreD1Raw ?? -1) - (a.scoreD1Raw ?? -1)) || tieBreakCommon(a, b))) {
    if (tbl5Rows.length >= 10) break;
    if (used5.has(m.symbol)) continue;
    used5.add(m.symbol);
    const p = plansBySymbol.get(m.symbol);
    const hypFloor = { min: m.floorPx, max: m.floorPx, anchor: 'Giá sàn giả định' };
    const distHyp = m.close > 0 ? ((m.floorPx / m.close) - 1) * 100 : null;
    tbl5Rows.push(makeTableRow(tbl5Rows.length + 1, m, { ...p, z1: hypFloor, distZ1Pct: distHyp }, m.scoreBRaw ?? m.scoreD1Raw, 'B/D1', 'QS · Giả định về sàn', { isHypotheticalFloor: true }));
  }

  // Bảng 6: Mua vì khỏe / dẫn dắt (P(RS5) với RS5>0, RS20>0, C>=MA20) + 5 dấu + A/B
  const strongPool = qual.filter(m => Number.isFinite(m.rs5) && m.rs5 > 0 && Number.isFinite(m.rs20) && m.rs20 > 0 && m.ma20 !== null && m.close >= m.ma20);
  const strongFallback = strongPool.length >= 10 ? strongPool : [...strongPool, ...qual.filter(m => Number.isFinite(m.rs5) && m.rs5 > 0 && !strongPool.includes(m))];
  const tbl6Rows = pickTop10Distinct(
    strongFallback,
    m => m.pRS5Raw,
    (rank, m) => {
      const p = plansBySymbol.get(m.symbol);
      const ff = m.fiveFactors ? `${m.fiveFactors.flags} ${m.fiveFactors.phase}` : '';
      const ab = `A:${p?.planA?.status === 'ACTIVE' ? `${fmtK(p.planA.entryCeilVnd)}` : 'QS'}|B:${p?.planB?.status === 'ACTIVE' ? `>${fmtK(p.planB.kLevelVnd)}≤${fmtK(p.planB.entryCeilVnd)}` : 'QS'}`;
      const isStrict = (m.rs5 > 0 && m.rs20 > 0 && m.ma20 !== null && m.close >= m.ma20);
      return makeTableRow(rank, m, p, m.pRS5Raw, 'P(RS5)', `QS${isStrict ? '' : '(mở rộng)'} · ${ff} · ${ab}`);
    },
    tieBreakCommon,
    cleanOpt
  );

  // Bảng 7: Phát hiện sớm dòng tiền (D1) — bao gồm mẫu VJC sớm / NKG / co cung + 5 dấu + A/B
  const earlyPool = qual.filter(m => m.vjcEarly?.matched || m.nkgFilter?.matched || m.volContracted || m.reclaimedLow20 || ((m.rv5 ?? 0) >= 1.1 && (m.cmf20 ?? 0) > 0 && !m.alreadyRan));
  const tbl7Rows = pickTop10Distinct(
    earlyPool.length >= 10 ? earlyPool : [...earlyPool, ...qual.filter(m => !m.alreadyRan && !earlyPool.includes(m))],
    m => m.scoreD1Raw,
    (rank, m) => {
      const p = plansBySymbol.get(m.symbol);
      const ff = m.fiveFactors ? `${m.fiveFactors.flags} ${m.fiveFactors.phase}` : '';
      const tag = m.vjcEarly?.matched ? 'VJC*' : (m.nkgFilter?.matched ? `NKG*(NN ${m.nkgFilter.foreignBuyDays8 ?? '?'}/8)` : (m.reclaimedLow20 ? 'THU HỒI' : (m.volContracted ? 'CO CUNG' : 'SOM')));
      const ab = `A:${p?.planA?.status === 'ACTIVE' ? `${fmtK(p.planA.entryCeilVnd)}` : 'QS'}|B:${p?.planB?.status === 'ACTIVE' ? `>${fmtK(p.planB.kLevelVnd)}≤${fmtK(p.planB.entryCeilVnd)}` : 'QS'}`;
      return makeTableRow(rank, m, p, m.scoreD1Raw, 'D1', `QS ${tag} · ${ff} · ${ab}`);
    },
    tieBreakCommon,
    cleanOpt
  );

  // Bảng 8: Trung hạn 20–60 phiên (D1) — ưu tiên verified DN tốt + vùng chiết khấu/tích lũy
  const medPool = qual.filter(m => m.profile?.verified && m.profile.allowMediumTerm && m.profile.fundamentalClass !== 'PUMP_DUMP_BLACKLIST');
  const tbl8Rows = pickTop10Distinct(
    medPool.length >= 10 ? medPool : [...medPool, ...qual.filter(m => m.profile?.fundamentalClass !== 'PUMP_DUMP_BLACKLIST' && !medPool.includes(m))],
    m => m.scoreD1Raw,
    (rank, m) => {
      const p = plansBySymbol.get(m.symbol);
      const verified = m.profile?.verified && m.profile.allowMediumTerm;
      return makeTableRow(rank, m, p, m.scoreD1Raw, 'D1', verified ? 'QS · Trung hạn 20–60p' : 'QS · thiếu thẩm định DN');
    },
    tieBreakCommon,
    cleanOpt
  );

  const tables = [
    { key: 'DAILY_V6', title: '1. Ứng viên T+ Daily (V6)', shortTitle: 'Daily V6', rows: tbl1Rows, concTag: getSectorConcentrationTag(tbl1Rows), shortfall: Math.max(0, 10 - tbl1Rows.length) },
    { key: 'T_TREND', title: '2. T+ xu hướng (T)', shortTitle: 'T+ xu hướng', rows: tbl2Rows, concTag: getSectorConcentrationTag(tbl2Rows), shortfall: Math.max(0, 10 - tbl2Rows.length) },
    { key: 'GOOD_SUPPORT', title: '3. Hỗ trợ doanh nghiệp tốt (D1)', shortTitle: 'Hỗ trợ DN tốt', rows: tbl3Rows, concTag: getSectorConcentrationTag(tbl3Rows), shortfall: Math.max(0, 10 - tbl3Rows.length) },
    { key: 'BOTTOM_B', title: '4. Bắt đáy B', shortTitle: 'Bắt đáy B', rows: tbl4Rows, concTag: getSectorConcentrationTag(tbl4Rows), shortfall: Math.max(0, 10 - tbl4Rows.length) },
    { key: 'FLOOR_ESCAPE', title: `5. Sàn / thoát sàn (${actualFloorCount} thực, ${Math.max(0, tbl5Rows.length - actualFloorCount)} giả định)`, shortTitle: 'Sàn/thoát sàn', rows: tbl5Rows, concTag: getSectorConcentrationTag(tbl5Rows), shortfall: Math.max(0, 10 - tbl5Rows.length) },
    { key: 'STRONG_LEAD', title: '6. Mua vì khỏe / dẫn dắt (P(RS5))', shortTitle: 'Khỏe/dẫn dắt', rows: tbl6Rows, concTag: getSectorConcentrationTag(tbl6Rows), shortfall: Math.max(0, 10 - tbl6Rows.length) },
    { key: 'EARLY_FLOW', title: '7. Phát hiện sớm dòng tiền (D1)', shortTitle: 'Sớm dòng tiền', rows: tbl7Rows, concTag: getSectorConcentrationTag(tbl7Rows), shortfall: Math.max(0, 10 - tbl7Rows.length) },
    { key: 'MEDIUM_TERM', title: '8. Trung hạn 20–60 phiên (D1)', shortTitle: 'Trung hạn', rows: tbl8Rows, concTag: getSectorConcentrationTag(tbl8Rows), shortfall: Math.max(0, 10 - tbl8Rows.length) },
  ];

  // Snapshot cơ sở (khóa TRƯỚC khi gắn nhãn M5/ATC) để kiểm bất biến trọng số 0
  const coreSnapshot = {
    top1Id: top1DailyV6?.id || null,
    top1Symbol: top1DailyV6?.symbol || null,
    v1Symbols: v1Inputs.map(r => `${r.symbol}:${r.scoreTDisplay}:${r.entryCeilVnd}:${r.slVnd}`),
    tableSignatures: tables.map(t => ({
      key: t.key,
      rows: t.rows.map(r => `${r.rank}:${r.symbol}:${r.scoreDisplay}:${r.statusText}:${r.z1?.min || ''}-${r.z1?.max || ''}:${r.z2?.min || ''}-${r.z2?.max || ''}`),
    })),
  };

  return {
    top1DailyV6,
    v1Inputs,
    tables,
    plansBySymbol,
    coreSnapshot,
  };
}

module.exports = {
  calcNetR,
  computeV6DailyLevels,
  findConfirmedSwingHighLow,
  buildV61ZonesAndPlan,
  buildV61DecisionTables,
  getSectorConcentrationTag,
};
