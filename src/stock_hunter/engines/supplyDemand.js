/**
 * AI STOCK HUNTER V3.0 - Supply-Demand & Selling Exhaustion Engine
 * - Sử dụng `feature.m15.closedBars` đã lọc `final !== false` (Fix P1-07)
 * - Tích hợp Smart Money cues (FOREIGN_ACCUMULATION / FOREIGN_DUMP_PRESSURE)
 * - Bổ sung Checklist 8 Tiêu Chí Kiệt Bán (Selling Exhaustion 0–8 từ SKILL.md Bước 7)
 * - State machine: UNKNOWN | BALANCED | DEMAND_CANDIDATE | DEMAND_CONFIRMED | SUPPLY_WARNING | SUPPLY_PRESSURE | ABSORPTION_WATCH
 */

const { computeBarMetrics } = require('./features');

/**
 * Đánh giá Checklist 8 Tiêu Chí Kiệt Bán (Selling Exhaustion)
 */
function computeSellingExhaustion({ feature, zones, smartMoney = null }) {
  const d = feature?.daily;
  if (!d || !Array.isArray(d.closedBars) || d.closedBars.length < 10) {
    return { score: 0, max: 8, status: 'NONE', checks: [] };
  }

  const closed = d.closedBars;
  const curBar = d.currentBar;
  const curM = d.currentMetrics;
  const medVol = d.medianVol20 || 0;
  const atrD = d.atr14 || (feature.currentPrice * 0.025);

  const last5 = closed.slice(-5);
  const last3 = closed.slice(-3);
  const prior5 = closed.slice(-8, -3);

  const avgVol5 = last5.reduce((s, b) => s + b.volume, 0) / last5.length;
  const avgRange3 = last3.reduce((s, b) => s + (b.high - b.low), 0) / last3.length;
  const downBodies3 = last3.filter(b => b.close < b.open).map(b => b.open - b.close);
  const downBodiesPrior = prior5.filter(b => b.close < b.open).map(b => b.open - b.close);
  const avgDown3 = downBodies3.length > 0 ? downBodies3.reduce((a, b) => a + b, 0) / downBodies3.length : 0;
  const avgDownPrior = downBodiesPrior.length > 0 ? downBodiesPrior.reduce((a, b) => a + b, 0) / downBodiesPrior.length : 0;

  const minLowPrior5 = prior5.length > 0 ? Math.min(...prior5.map(b => b.low)) : 0;
  const minLowLast3 = Math.min(...last3.map(b => b.low), curBar?.low || Infinity);
  const stoppedFalling = minLowPrior5 > 0 && minLowLast3 >= minLowPrior5 * 0.992;

  const checks = [
    { key: 'VOL_CONTRACTED', ok: medVol > 0 && avgVol5 <= medVol * 0.68 },
    { key: 'RSI_OVERSOLD_ZONE', ok: d.rsi14 !== null && d.rsi14 <= 36 },
    { key: 'SELL_PRESSURE_FADING', ok: avgDownPrior > 0 ? avgDown3 < avgDownPrior * 0.8 : (downBodies3.length <= 1) },
    { key: 'NARROW_BASE_STOPPED_FALLING', ok: atrD > 0 && avgRange3 <= atrD * 0.78 && stoppedFalling },
    { key: 'BOUNCE_VOLUME_CONFIRM', ok: Boolean(curM && !curM.flatBar && curM.returnPct >= 1.5 && curM.clv >= 0.65 && (d.rvolPartial ?? 0) >= 1.35) },
    { key: 'RSI_TURNING_UP', ok: d.rsi14 !== null && d.rsiMin5 !== null && d.rsi14 > d.rsiMin5 + 3 },
    { key: 'FOREIGN_STOPPED_DUMPING', ok: !smartMoney || (smartMoney.consecutiveForeignSellDays < 3 && !smartMoney.isForeignDumpVeto) },
    { key: 'STRONG_SUPPORT_ZONE', ok: Boolean(zones?.nearestSupport && zones.nearestSupport.independentTests >= 2 && feature.currentPrice <= zones.nearestSupport.high * 1.03) },
  ];

  // Quy tắc vàng: Thanh khoản cạn + giá vẫn đang rơi mạnh != kiệt bán
  const score = checks.filter(c => c.ok).length;
  let status = 'NOT_EXHAUSTED';
  if (score >= 6 && stoppedFalling) status = 'CONFIRMED_EXHAUSTION';
  else if (score >= 4 && stoppedFalling) status = 'NEAR_EXHAUSTION';

  return {
    score,
    max: 8,
    status,
    stoppedFalling,
    passedKeys: checks.filter(c => c.ok).map(c => c.key),
  };
}

/**
 * Đánh giá chuỗi nến 15m (đã đóng) & nến Ngày để tạo bằng chứng Cung-Cầu khách quan
 */
function analyzeSupplyDemand({ feature, zones, bars15m = [], smartMoney = null, priorState = null }) {
  if (!feature || !feature.daily || feature.daily.closedCount < 15) {
    return {
      state: 'UNKNOWN',
      cues: [],
      evidenceIds: [],
      confidence: 'LOW',
      demandScore: 0,
      supplyRiskScore: 0,
      sellingExhaustion: { score: 0, max: 8, status: 'NONE', passedKeys: [] },
    };
  }

  const d = feature.daily;
  const curBar = d.currentBar;
  const curM = d.currentMetrics;
  const closed = d.closedBars;
  const prevBar = closed[closed.length - 1];
  const prev2Bar = closed[closed.length - 2];
  const prevM = prevBar && prev2Bar ? computeBarMetrics(prevBar, prev2Bar.close) : null;

  const rvolD = d.rvolPartial;
  const atrD = d.atr14Prior || d.atr14 || (feature.currentPrice * 0.025);
  const cues = [];

  // ── 1. Kiểm tra trên khung 15m (CHỈ dùng nến 15m đã đóng — Fix P1-07) ──
  const m15 = feature.m15;
  const m15M = m15?.metrics;
  const rvol15 = m15?.rvol15;
  const closed15 = m15?.closedBars || (Array.isArray(bars15m) ? bars15m.filter(b => b.final !== false) : []);
  let m15DemandImpulse = false;
  let m15FollowThrough = false;
  let m15SupplyPressure = false;

  if (m15 && m15M && !m15M.flatBar) {
    if (rvol15 !== null && rvol15 >= 1.5 && m15M.clv >= 0.72 && m15M.bodyRatio >= 0.48 && m15.lastBar.close >= m15.recentHigh5) {
      m15DemandImpulse = true;
      cues.push('DEMAND_IMPULSE_15M');
    }

    if (closed15.length >= 4) {
      const b1 = closed15[closed15.length - 2];
      const b2 = closed15[closed15.length - 1];
      const m1 = computeBarMetrics(b1, closed15[closed15.length - 3].close);
      if (m1 && !m1.flatBar && m1.clv >= 0.65 && b2.low >= b1.low && m15M.clv >= 0.55 && b2.close >= (m15.ema5 || b1.close)) {
        m15FollowThrough = true;
        cues.push('DEMAND_FOLLOW_THROUGH_15M');
      }
    }

    if (rvol15 !== null && rvol15 >= 1.5 && m15M.clv <= 0.25 && m15M.returnPct < -0.3) {
      m15SupplyPressure = true;
      cues.push('SUPPLY_PRESSURE_15M');
    }
  }

  // ── 2. Kiểm tra trên khung Ngày (1D) ──
  const medVol = d.medianVol20 || 0;
  const last2ClosedLowVol = medVol > 0 && closed.slice(-2).every(b => b.volume <= medVol * 0.85);
  if (last2ClosedLowVol && zones?.nearestSupport && feature.currentPrice <= zones.nearestSupport.high * 1.02) {
    cues.push('HEALTHY_PULLBACK_LOW_VOL');
  }

  if (curM && !curM.flatBar && zones?.nearestSupport) {
    const touchedSupport = curBar.low <= zones.nearestSupport.high * 1.008;
    if (touchedSupport && curM.clv >= 0.65 && (rvolD === null || rvolD <= 1.35 || curM.lowerWickRatio >= 0.35)) {
      cues.push('SUCCESSFUL_SUPPLY_TEST');
    }
  }

  if (curM && !curM.flatBar && zones?.nearestSupport) {
    const piercedSupport = curBar.low < zones.nearestSupport.low;
    const reclaimedSupport = curBar.close >= zones.nearestSupport.low;
    if (piercedSupport && reclaimedSupport && curM.lowerWickRatio >= 0.40 && curM.clv >= 0.60) {
      cues.push('FAILED_BREAKDOWN_SPRING');
    }
  }

  if (curM && !curM.flatBar && curM.clv <= 0.25 && curM.returnPct <= -1.2 && rvolD !== null && rvolD >= 1.3) {
    cues.push('SUPPLY_PRESSURE_D');
  }

  if (curM && !curM.flatBar && curM.returnPct > 0.2 && curM.returnPct < 1.2 && rvolD !== null && rvolD < 0.70 && curM.clv < 0.45) {
    cues.push('WEAK_REBOUND');
  }

  if (curM && !curM.flatBar && rvolD !== null && rvolD >= 2.0 && curM.range >= atrD * 1.4) {
    const isNear20Low = d.low20D && curBar.low <= d.low20D * 1.01;
    if (isNear20Low && (curM.lowerWickRatio >= 0.35 || curM.returnPct <= -3.0)) {
      cues.push('SELLING_CLIMAX_CANDIDATE');
    }
  }

  if (curM && !curM.flatBar && zones?.nearestResistance) {
    const nearOrAboveRes = curBar.high >= zones.nearestResistance.low * 0.995;
    if (nearOrAboveRes && curM.upperWickRatio >= 0.35 && curM.clv <= 0.45 && (rvolD === null || rvolD >= 1.3)) {
      cues.push('SUPPLY_AT_RESISTANCE');
    }
    if (curBar.high > zones.nearestResistance.high && curBar.close < zones.nearestResistance.center && curM.clv <= 0.40) {
      cues.push('FAILED_BREAKOUT');
    }
  }

  if (curM && !curM.flatBar && rvolD !== null && rvolD >= 1.8 && Math.abs(curM.returnPct) < 1.0 && curM.clv < 0.50) {
    cues.push('EFFORT_NO_RESULT_STALL');
  }

  if (rvolD !== null && rvolD < 0.55 && (feature.spreadPct === null || feature.spreadPct > 0.8)) {
    cues.push('DRY_LIQUIDITY');
  }

  // V3.0 Calibration: 1D Demand Expansion / Thrust (giúp S02 Breakout & nến nổ ngày có điểm Cung-Cầu xứng đáng!)
  if (curM && !curM.flatBar && curM.returnPct >= 1.5 && curM.clv >= 0.68 && curM.upperWickRatio <= 0.30 && rvolD !== null && rvolD >= 1.35) {
    cues.push('DEMAND_EXPANSION_D');
  } else if (curM && !curM.flatBar && curM.returnPct >= 0.8 && curM.clv >= 0.65 && curM.upperWickRatio <= 0.32 && rvolD !== null && rvolD >= 1.10 && prevBar && curBar.close > prevBar.high) {
    cues.push('DEMAND_CONTINUATION_D');
  }

  // ── 2b. Tín hiệu Smart Money (Khối ngoại) ──
  if (smartMoney) {
    if (smartMoney.pattern === 'SILENT_ACCUMULATION') cues.push('FOREIGN_ACCUMULATION');
    if (smartMoney.isForeignDumpVeto) cues.push('FOREIGN_DUMP_PRESSURE');
  }

  const sellingExhaustion = computeSellingExhaustion({ feature, zones, smartMoney });
  if (sellingExhaustion.status === 'CONFIRMED_EXHAUSTION') {
    cues.push('SELLING_EXHAUSTION_CONFIRMED');
  }

  // ── 3. Chấm điểm chống double-counting & cập nhật State Machine ──
  const hasStrongSupply = cues.includes('SUPPLY_PRESSURE_D') || cues.includes('FAILED_BREAKOUT') || (m15SupplyPressure && (curM?.clv ?? 0.5) < 0.4);
  const hasSupplyWarn = cues.includes('SUPPLY_AT_RESISTANCE') || cues.includes('EFFORT_NO_RESULT_STALL') || m15SupplyPressure || cues.includes('FOREIGN_DUMP_PRESSURE');
  const hasDemandConfirm =
    (m15DemandImpulse && m15FollowThrough) ||
    cues.includes('DEMAND_EXPANSION_D') ||
    (cues.includes('SUCCESSFUL_SUPPLY_TEST') && (curM?.returnPct ?? 0) >= 1.2 && (rvolD ?? 1) >= 1.1);
  const hasDemandCandidate =
    m15DemandImpulse ||
    cues.includes('DEMAND_CONTINUATION_D') ||
    cues.includes('SUCCESSFUL_SUPPLY_TEST') ||
    cues.includes('FAILED_BREAKDOWN_SPRING');
  const hasAbsorption = cues.includes('SELLING_CLIMAX_CANDIDATE') || (cues.includes('FAILED_BREAKDOWN_SPRING') && (d.rsi14 ?? 50) <= 38);

  let state = 'BALANCED';
  if (hasStrongSupply) {
    state = hasAbsorption ? 'ABSORPTION_WATCH' : 'SUPPLY_PRESSURE';
  } else if (hasSupplyWarn) {
    state = 'SUPPLY_WARNING';
  } else if (hasDemandConfirm && !hasSupplyWarn) {
    state = 'DEMAND_CONFIRMED';
  } else if (hasDemandCandidate) {
    state = 'DEMAND_CANDIDATE';
  } else if (hasAbsorption) {
    state = 'ABSORPTION_WATCH';
  }

  let rawDemandPts = 0;
  if (m15DemandImpulse) rawDemandPts += 11;
  if (m15FollowThrough) rawDemandPts += 7;
  if (cues.includes('DEMAND_EXPANSION_D')) rawDemandPts += 18;
  if (cues.includes('DEMAND_CONTINUATION_D')) rawDemandPts += 12;
  if (cues.includes('SUCCESSFUL_SUPPLY_TEST')) rawDemandPts += 10;
  if (cues.includes('HEALTHY_PULLBACK_LOW_VOL')) rawDemandPts += 6;
  if (cues.includes('FAILED_BREAKDOWN_SPRING')) rawDemandPts += 10;
  if (cues.includes('SELLING_EXHAUSTION_CONFIRMED')) rawDemandPts += 5;
  if (prevM && prevM.clv !== null && prevM.clv >= 0.65 && (curM?.clv ?? 0) >= 0.65) rawDemandPts += 4;
  // Thưởng tính liên tục nếu phiên trước đã là DEMAND_CANDIDATE/CONFIRMED (StateStore persisted)
  if (priorState?.state === 'DEMAND_CANDIDATE' && state === 'DEMAND_CONFIRMED') rawDemandPts += 3;
  const demandScore = Math.min(27, rawDemandPts);

  let supplyRiskScore = 0;
  if (cues.includes('SUPPLY_PRESSURE_D')) supplyRiskScore += 18;
  if (cues.includes('FAILED_BREAKOUT')) supplyRiskScore += 16;
  if (cues.includes('SUPPLY_AT_RESISTANCE')) supplyRiskScore += 10;
  if (m15SupplyPressure) supplyRiskScore += 10;
  if (cues.includes('EFFORT_NO_RESULT_STALL')) supplyRiskScore += 8;
  if (cues.includes('FOREIGN_DUMP_PRESSURE')) supplyRiskScore += 12;

  return {
    state,
    priorState: priorState?.state || null,
    cues,
    evidenceIds: cues.map((c, idx) => `sd_${feature.symbol}_${idx}_${c}`),
    demandScore,
    supplyRiskScore: Math.min(30, supplyRiskScore),
    sellingExhaustion,
    rvolD,
    rvol15,
    clvD: curM?.clv !== null && curM?.clv !== undefined ? parseFloat(curM.clv.toFixed(2)) : null,
    clv15: m15M?.clv !== null && m15M?.clv !== undefined ? parseFloat(m15M.clv.toFixed(2)) : null,
    confidence: m15 ? 'HIGH' : 'MEDIUM',
  };
}

module.exports = { analyzeSupplyDemand, computeSellingExhaustion };
