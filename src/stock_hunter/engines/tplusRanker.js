/**
 * AI STOCK HUNTER V5.1 - Adaptive Top 10 T+ Graded Ranking Engine (S / A / B / C / D / F)
 * Giải quyết triệt để bài toán Over-Filtering (lọc quá chặt bằng chuỗi AND cứng khiến cả tháng không có mã):
 * - Chấm điểm đa chiều (0–100) cho TẤT CẢ cổ phiếu đủ thanh khoản & chất lượng trong Universe (không bỏ rơi khi lệch nhẹ 1 tiêu chí)
 * - Phân cấp 6 mức độ minh bạch:
 *     + Grade S (82–100): Cơ hội T+ đặc biệt mạnh — Mua chủ động (Size chuẩn)
 *     + Grade A (70–81):  Cơ hội T+ tốt — Mua T+ / Giải ngân nhịp 1 (50–70%)
 *     + Grade B (58–69):  Tiềm năng sát điểm mua — Thăm dò nhỏ (20–30%) hoặc canh vượt trigger
 *     + Grade C (45–57):  Đang tích lũy / hồi sớm — Quan sát Watchlist (Chưa mua)
 *     + Grade D (< 45):   Xu hướng yếu — Bỏ qua
 *     + Grade F (BLOCK):  Vi phạm an toàn cứng (WARNING, mất thanh khoản, penny <5k, NVL/HBC, NN xả nặng, tin xấu, rơi tự do B0) -> Loại tuyệt đối khỏi Top 10
 * - Tách bạch hoàn toàn: `buySignals` (Đủ chuẩn mua tuyệt đối) vs `top10TPlus` (Top 10 xếp hạng T+ theo mức độ, đa dạng tối đa 3 mã/ngành)
 * - Trả kèm Kế hoạch T+ (Entry / Trigger / Khoảng cách % / SL chuẩn tick / TP1 / R:R ròng) & Lý do còn thiếu
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { roundToTick, getTickSize } = require('../core/tickRules');
const { evaluateDnaEntryPlan } = require('./dnaEntryPlanner');
const { analyzeOverheadSupplyAndWall } = require('./antiSharkEngine');

const GRADE_META = {
  S: {
    grade: 'S',
    icon: '🟣',
    labelVi: 'Xuất sắc',
    actionVi: 'MUA CHỦ ĐỘNG (Size chuẩn)',
    sizeHint: '100% size chuẩn',
  },
  A: {
    grade: 'A',
    icon: '🟢',
    labelVi: 'Tốt',
    actionVi: 'MUA T+ / NHỊP 1 (50-70%)',
    sizeHint: '50-70% size',
  },
  B: {
    grade: 'B',
    icon: '🟡',
    labelVi: 'Tiềm năng',
    actionVi: 'CANH MUA / THĂM DÒ 20-30%',
    sizeHint: '20-30% hoặc chờ trigger',
  },
  C: {
    grade: 'C',
    icon: '🔵',
    labelVi: 'Theo dõi',
    actionVi: 'QUAN SÁT (Chưa mua)',
    sizeHint: 'Watchlist',
  },
  D: {
    grade: 'D',
    icon: '⚪',
    labelVi: 'Yếu',
    actionVi: 'BỎ QUA',
    sizeHint: '0%',
  },
  F: {
    grade: 'F',
    icon: '⛔',
    labelVi: 'Chặn an toàn',
    actionVi: 'CẤM GIAO DỊCH',
    sizeHint: '0%',
  },
};

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Xây dựng kế hoạch tham khảo T+ (Entry, Trigger, Stop chuẩn bước giá, TP1, R:R ròng) cho mọi mã đủ chuẩn thanh khoản
 */
function buildAdaptiveTPlusPlan({ symbol, exchange = 'HOSE', feature, zones, existingBuyPlan = null, preferredSetup = null }) {
  if (existingBuyPlan && existingBuyPlan.valid) {
    const triggerVnd = preferredSetup?.triggerLevel
      ? roundToTick(preferredSetup.triggerLevel, exchange, 'round')
      : existingBuyPlan.entryZone.min;
    const price = feature.currentPrice;
    const distPct = price > 0 && triggerVnd > 0
      ? parseFloat((((triggerVnd - price) / price) * 100).toFixed(2))
      : 0;
    return {
      entryZone: existingBuyPlan.entryZone,
      triggerVnd,
      distanceToTriggerPct: distPct,
      stopVnd: existingBuyPlan.stopVnd,
      stopDistancePct: existingBuyPlan.stopDistancePct,
      tp1Vnd: existingBuyPlan.tpRef1,
      tp1GainPct: parseFloat((((existingBuyPlan.tpRef1 - existingBuyPlan.entryWorst) / existingBuyPlan.entryWorst) * 100).toFixed(2)),
      rrNet: existingBuyPlan.rrNet,
      fromConfirmedPlan: true,
    };
  }

  const cfgR = STOCK_HUNTER_CONFIG.risk;
  const price = feature?.currentPrice;
  if (!Number.isFinite(price) || price <= 0) return null;

  const d = feature.daily || {};
  const atrD = d.atr14Prior || d.atr14 || (price * 0.025);
  const tick = getTickSize(price, exchange);
  const curBar = d.currentBar;

  // Trigger thông minh: lấy mốc trigger từ setup (nếu có), hoặc MA9/MA20 nếu đang sát dưới, hoặc giá hiện tại
  let rawTrigger = preferredSetup?.triggerLevel || price;
  if (!preferredSetup?.triggerLevel) {
    if (d.ma9 && price < d.ma9 && (d.ma9 - price) / price <= 0.03) {
      rawTrigger = d.ma9;
    } else if (d.ma20 && price < d.ma20 && (d.ma20 - price) / price <= 0.035) {
      rawTrigger = d.ma20;
    } else {
      rawTrigger = price;
    }
  }
  const triggerVnd = roundToTick(rawTrigger, exchange, 'round');
  const distToTriggerPct = parseFloat((((triggerVnd - price) / price) * 100).toFixed(2));

  const entryAnchor = Math.max(price, Math.min(triggerVnd, price * 1.015));
  const entryMin = roundToTick(Math.min(price * 0.992, entryAnchor * 0.992), exchange, 'floor');
  const entryMax = roundToTick(Math.max(price * 1.004, entryAnchor * 1.004), exchange, 'ceil');
  const entryWorst = entryMax;

  // Structural stop có trần an toàn tối đa 6.2% và sàn 1.8%
  const candidatesStop = [];
  if (preferredSetup?.invalidationLevel && preferredSetup.invalidationLevel < entryMin) {
    candidatesStop.push(preferredSetup.invalidationLevel - Math.max(2 * tick, 0.12 * atrD));
  }
  if (zones?.nearestSupport?.low && zones.nearestSupport.low < entryMin) {
    candidatesStop.push(zones.nearestSupport.low - Math.max(2 * tick, 0.12 * atrD));
  }
  if (d.ma20 && d.ma20 < entryMin) {
    candidatesStop.push(d.ma20 - 0.35 * atrD);
  }
  if (curBar?.low && curBar.low < entryMin) {
    candidatesStop.push(curBar.low - Math.max(2 * tick, 0.15 * atrD));
  }
  candidatesStop.push(entryWorst - Math.max(1.2 * atrD, entryWorst * 0.035));

  const minStopAllowed = entryWorst * (1 - 0.062);
  const maxStopAllowed = entryWorst * (1 - 0.018);
  const validStops = candidatesStop.filter(s => Number.isFinite(s) && s >= minStopAllowed && s <= maxStopAllowed);
  const chosenRawStop = validStops.length > 0
    ? Math.max(...validStops) // ưu tiên stop cấu trúc gần nhất hợp lý để tối ưu R:R
    : clamp(entryWorst - 1.3 * atrD, minStopAllowed, maxStopAllowed);

  const stopVnd = roundToTick(Math.min(chosenRawStop, entryMin - tick), exchange, 'floor');
  const stopDistancePct = entryWorst > 0 ? parseFloat((((entryWorst - stopVnd) / entryWorst) * 100).toFixed(2)) : 4.5;

  // TP1: kháng cự gần nhất (> +3.2%) hoặc measured move 2.1 * ATR (tối thiểu +4.5%)
  // Anti-Shark V7: trên dữ liệu thật (closedBars >= 25), giới hạn TP1 theo cản thật để không bịa R:R xuyên trần bê tông!
  const resZones = (zones?.resistanceZones || []).filter(z => z.low > entryWorst * 1.032);
  let tp1Vnd = resZones[0] ? roundToTick(resZones[0].low, exchange, 'floor') : null;
  if (!tp1Vnd) {
    tp1Vnd = roundToTick(Math.max(entryWorst + atrD * 2.1, entryWorst * 1.055), exchange, 'floor');
  }
  if (Array.isArray(d.closedBars) && d.closedBars.length >= 25) {
    const wall = analyzeOverheadSupplyAndWall({ bars: d.closedBars, refPriceVnd: entryWorst });
    if (!wall.isBlueSkyCleanAir && Number.isFinite(wall.trueResistanceVnd) && wall.trueResistanceVnd > entryWorst * 1.003) {
      tp1Vnd = Math.min(tp1Vnd, roundToTick(wall.trueResistanceVnd, exchange, 'floor'));
    }
  }
  const tp1GainPct = entryWorst > 0 ? parseFloat((((tp1Vnd - entryWorst) / entryWorst) * 100).toFixed(2)) : 5.5;

  // Net R:R sau phí mua + phí bán + thuế 0.1% + trượt giá
  const buyCostRate = cfgR.buyFeeRate;
  const sellCostRate = cfgR.sellFeeRate + cfgR.sellTaxRate;
  const slip = Math.round(stopVnd * cfgR.exitSlippageBuffer);
  const netEntry = entryWorst * (1 + buyCostRate);
  const netTp = tp1Vnd * (1 - sellCostRate);
  const netStop = (stopVnd - slip) * (1 - sellCostRate);
  const netReward = Math.max(0, netTp - netEntry);
  const netRisk = Math.max(1, netEntry - netStop);
  const rrNet = parseFloat((netReward / netRisk).toFixed(2));

  return {
    entryZone: { min: entryMin, max: entryMax },
    triggerVnd,
    distanceToTriggerPct: distToTriggerPct,
    stopVnd,
    stopDistancePct,
    tp1Vnd,
    tp1GainPct,
    rrNet,
    fromConfirmedPlan: false,
  };
}

/**
 * Xác định nhãn mẫu hình T+ dễ hiểu ngay cả khi mã chưa khớp đúng 100% điều kiện cứng S01-S10
 */
function inferTPlusPatternTag({ approvedBuy, earlyRadar, watchSetup, feature, zones, supplyDemand, shakeoutInfo, orderbook }) {
  if (approvedBuy) return { tag: approvedBuy.strategyId, labelVi: approvedBuy.strategyName };
  if (earlyRadar) return { tag: earlyRadar.strategyId, labelVi: earlyRadar.strategyName };
  if (watchSetup) return { tag: watchSetup.strategyId, labelVi: watchSetup.strategyName };

  const d = feature?.daily || {};
  const price = feature?.currentPrice || 0;
  const ma9 = d.ma9;
  const ma20 = d.ma20;
  const curM = d.currentMetrics;

  if (shakeoutInfo?.verdict === 'CONFIRMED_SHAKEOUT_RECLAIM' || shakeoutInfo?.verdict === 'SHAKEOUT_PROBATION') {
    return { tag: 'T+_U&R', labelVi: 'Rũ bỏ lấy lại nền MA9' };
  }
  if (d.high20D && price >= d.high20D * 0.985 && (d.rvolPartial ?? 0) >= 1.1) {
    return { tag: 'T+_BRK', labelVi: 'Áp sát / Bứt đỉnh 20 phiên' };
  }
  if (ma9 && price >= ma9 * 0.992 && (d.ma9SlopePct ?? 0) > 0 && (d.upDownVolRatio8d ?? 0) >= 1.15) {
    return { tag: 'T+_MA9', labelVi: 'Bám MA9 hút dòng tiền' };
  }
  if (ma20 && price >= ma20 * 0.985 && price <= ma20 * 1.03 && (zones?.structure === 'HH_HL' || (d.ma20SlopePct ?? 0) >= 0)) {
    return { tag: 'T+_PB20', labelVi: 'Test nền MA20 / Hỗ trợ' };
  }
  if (orderbook?.aboveVwap && (d.reboundFromLowPct ?? 0) >= 1.5 && (curM?.clv ?? 0) >= 0.55) {
    return { tag: 'T+_VWAP', labelVi: 'Rút chân giữ trên VWAP' };
  }
  if ((d.vcpContractionRatio !== null && d.vcpContractionRatio <= 0.88) || (supplyDemand?.cues || []).includes('HEALTHY_PULLBACK_LOW_VOL')) {
    return { tag: 'T+_BASE', labelVi: 'Tích lũy cạn cung chờ nổ' };
  }
  if ((feature?.rs5 ?? 0) > 0 || (feature?.rs20 ?? 0) > 0) {
    return { tag: 'T+_RS', labelVi: 'Khỏe hơn VN-Index' };
  }
  return { tag: 'T+_WATCH', labelVi: 'Tích lũy / Theo dõi T+' };
}

/**
 * Chấm điểm & phân hạng S/A/B/C/D/F cho 1 mã cổ phiếu trong Universe
 */
function gradeSingleStockTPlus({
  inst,
  feature,
  zones,
  supplyDemand,
  smartMoney,
  orderbook,
  shakeoutInfo,
  catalystEval,
  sectorState,
  marketRegime,
  specialWatchEpisode,
  metaFlags = {},
  quote = null,
  dna = null,
  priorMemory = null,
  approvedBuy = null,
  earlyRadar = null,
  watchSetup = null,
  isHeld = false,
}) {
  const sym = inst.symbol;

  // ── 1. HARD SAFETY BLOCK -> GRADE F (Tuyệt đối không vào Top 10) ──
  const hardBlockReasons = [];
  if (!inst.eligibleForBuy) {
    hardBlockReasons.push(...(inst.failReasons?.length ? inst.failReasons : [`QUALITY_${inst.qualityState || 'UNVERIFIED'}`]));
  }
  if (!feature || !feature.daily || !Number.isFinite(feature.currentPrice) || feature.currentPrice <= 0) {
    hardBlockReasons.push('MISSING_FEATURE_DATA');
  }
  if (!quote || quote.quality !== 'VALID') {
    hardBlockReasons.push('STALE_OR_INVALID_QUOTE');
  }
  if (quote?.isLimitDownLocked) {
    hardBlockReasons.push('LIMIT_DOWN_LOCKED');
  }
  if (metaFlags.materialRisk || metaFlags.highRiskUpcomingEvent) {
    hardBlockReasons.push('MATERIAL_OR_EVENT_RISK');
  }
  if (smartMoney?.isForeignDumpVeto) {
    hardBlockReasons.push('A12_FOREIGN_DUMP');
  }
  if (catalystEval?.verdict === 'NEGATIVE_CATALYST' || catalystEval?.verdict === 'SELL_THE_NEWS_TRAP') {
    hardBlockReasons.push(`CATALYST_${catalystEval.verdict}`);
  }
  if (specialWatchEpisode?.state === 'B0_FALLING_KNIFE') {
    hardBlockReasons.push('B0_FALLING_KNIFE');
  }
  if (inst.fundamentalClass === 'PUMP_DUMP_BLACKLIST') {
    hardBlockReasons.push('PUMP_DUMP_BLACKLIST');
  }

  if (hardBlockReasons.length > 0) {
    return {
      symbol: sym,
      sector: inst.sector,
      sectorCode: inst.sectorCode,
      qualityTier: inst.qualityTier || 'FAIL',
      grade: 'F',
      ...GRADE_META.F,
      tplusScore: 0,
      hardBlockReasons,
      isHeld,
    };
  }

  // ── 2. SOFT MULTI-DIMENSIONAL SCORING (0 - 100) ──
  const d = feature.daily;
  const price = feature.currentPrice;
  const curM = d.currentMetrics || {};
  const ma9 = d.ma9;
  const ma20 = d.ma20;
  const ma50 = d.ma50;
  const stage = shakeoutInfo?.stage || 'UNKNOWN';
  const passedTags = [];
  const missingTags = [];

  // (a) Trend & Structure (max 22)
  let trendPts = 4;
  if (zones?.structure === 'HH_HL' || stage === 'STAGE_2_ADVANCE') {
    trendPts += 8;
    passedTags.push('Cấu trúc tăng');
  } else if (zones?.structure === 'RANGE' || zones?.structure === 'TRANSITION' || stage === 'STAGE_1_BASE_OR_TURN') {
    trendPts += 5;
  } else if (stage === 'STAGE_4_MARKDOWN') {
    trendPts -= 3;
    missingTags.push('Đang xu hướng giảm (Stage 4)');
  }

  const aboveMA9 = Boolean(ma9 && price >= ma9 * 0.995);
  const aboveMA20 = Boolean(ma20 && price >= ma20 * 0.992);
  if (aboveMA9) {
    trendPts += 4;
    if ((d.ma9SlopePct ?? 0) > 0) trendPts += 2;
  } else {
    missingTags.push('Chưa vượt MA9');
  }
  if (aboveMA20) {
    trendPts += 3;
  } else if (aboveMA9) {
    // đang hồi sớm trên MA9 nhưng dưới MA20
    missingTags.push('Còn dưới MA20');
  } else {
    missingTags.push('Chưa lấy lại MA20');
  }
  if (feature.weekly?.trend === 'UP') trendPts += 1;
  trendPts = clamp(trendPts, 0, 22);

  // (b) Relative Strength & Sector Flow (max 16)
  let rsPts = 4;
  const rs5 = feature.rs5 ?? 0;
  const rs20 = feature.rs20 ?? 0;
  if (rs5 >= 2.0) { rsPts += 5; passedTags.push(`RS5 +${rs5.toFixed(1)}%`); }
  else if (rs5 > 0) { rsPts += 3; passedTags.push(`RS5 dương`); }
  else if (rs5 < -2.0) { rsPts -= 2; missingTags.push('RS5 yếu hơn VNI'); }

  if (rs20 >= 3.0) rsPts += 4;
  else if (rs20 > 0) rsPts += 2;

  if (sectorState?.state === 'LEADING') { rsPts += 3; passedTags.push(`Ngành ${inst.sector} dẫn sóng`); }
  else if (sectorState?.state === 'IMPROVING') rsPts += 2;
  else if (sectorState?.state === 'DISTRIBUTION_RISK') { rsPts -= 2; missingTags.push('Ngành đang suy yếu'); }
  rsPts = clamp(rsPts, 0, 16);

  // (c) Supply/Demand, Volume & Intraday Tape (max 24)
  let sdPts = clamp(Math.round((supplyDemand?.demandScore || 0) * 0.65), 0, 15);
  const rvolD = supplyDemand?.rvolD ?? d.rvolPartial ?? null;
  const rvol15 = supplyDemand?.rvol15 ?? feature.m15?.rvol15 ?? null;
  const upDownRatio = d.upDownVolRatio8d ?? null;

  if ((rvolD ?? 0) >= 1.25 || (rvol15 ?? 0) >= 1.35) {
    sdPts += 4;
    passedTags.push(`Vol ${rvolD ?? rvol15}x TB`);
  } else if ((rvolD ?? 0) >= 0.95) {
    sdPts += 2;
  } else if ((supplyDemand?.cues || []).includes('HEALTHY_PULLBACK_LOW_VOL') || (supplyDemand?.cues || []).includes('SUCCESSFUL_SUPPLY_TEST')) {
    sdPts += 3;
    passedTags.push('Test cung cạn vol');
  } else {
    missingTags.push('Vol chưa bùng nổ');
  }

  if ((upDownRatio ?? 0) >= 1.35) {
    sdPts += 3;
    passedTags.push(`Cầu/Cung ${upDownRatio}x`);
  } else if ((upDownRatio ?? 0) >= 1.1) {
    sdPts += 1;
  }

  if ((curM.clv ?? 0) >= 0.60 && (curM.upperWickRatio ?? 1) <= 0.35) {
    sdPts += 2;
  } else if ((curM.clv ?? 0) < 0.40) {
    sdPts -= 2;
    missingTags.push('Áp lực bán râu trên');
  }

  const aboveVwap = orderbook?.available ? orderbook.aboveVwap : (d.vwapVnd ? price >= d.vwapVnd * 0.998 : true);
  if (aboveVwap) sdPts += 1;
  else missingTags.push('Dưới VWAP phiên');

  sdPts = clamp(sdPts, 0, 24);

  // (d) Smart Money & Catalyst (max 12)
  let smPts = clamp(smartMoney?.scorePts ?? 5, 0, 9);
  if (smartMoney?.pattern === 'FOREIGN_ACCUMULATION' || (smartMoney?.foreignNet5dBil ?? 0) >= 20) {
    passedTags.push(`NN 5p +${smartMoney.foreignNet5dBil}tỷ`);
  } else if (smartMoney?.pattern === 'FOREIGN_DISTRIBUTION') {
    smPts = Math.max(0, smPts - 3);
    missingTags.push('NN đang bán ròng');
  }
  if (catalystEval?.verdict === 'CONFIRMED_BULL_CATALYST') {
    smPts = Math.min(12, smPts + 3);
    passedTags.push('Tin tốt xác nhận');
  }

  // (e) Adaptive T+ Trade Plan & R:R Geometry (max 14)
  const preferredSetup = approvedBuy || earlyRadar || watchSetup || null;
  const plan = buildAdaptiveTPlusPlan({
    symbol: sym,
    exchange: inst.exchange,
    feature,
    zones,
    existingBuyPlan: approvedBuy?.tradePlan || null,
    preferredSetup,
  });

  let rrPts = 4;
  if (plan) {
    if (plan.rrNet >= 2.2) { rrPts = 14; passedTags.push(`R:R ${plan.rrNet}`); }
    else if (plan.rrNet >= 1.7) rrPts = 11;
    else if (plan.rrNet >= 1.35) rrPts = 8;
    else if (plan.rrNet >= 1.1) { rrPts = 5; missingTags.push(`R:R mỏng (${plan.rrNet})`); }
    else { rrPts = 2; missingTags.push(`Sát cản (R:R ${plan.rrNet})`); }
  }

  // (f) Setup Confirmation, Quality Tier & AI Agent Continuity (max 12)
  let bonusPts = 0;
  if (approvedBuy) bonusPts += 10;
  else if (earlyRadar) bonusPts += 6;
  else if (watchSetup) bonusPts += 3;

  if (inst.qualityTier === 'TIER_A') bonusPts += 2;
  else if (inst.qualityTier === 'TIER_B') bonusPts += 1;

  if (priorMemory?.continuityBonus) {
    bonusPts += clamp(Math.round(priorMemory.continuityBonus * 0.4), -3, 3);
  }
  bonusPts = clamp(bonusPts, 0, 12);

  // (g) V6.0: DNA-Adaptive Entry Tactic & Dual-MA Strong Trend Leader Persistence (Khỏe kép MA9 & MA20)
  const dnaPlan = evaluateDnaEntryPlan({
    symbol: sym,
    exchange: inst.exchange,
    sectorCode: inst.sectorCode,
    feature,
    dna,
    sectorState,
    quote,
    marketRegime,
  });

  if (dnaPlan.isTrueTrendLeader) {
    passedTags.unshift('Khỏe kép MA9>MA20');
  }
  if (dnaPlan.entryTactic === 'LOOSE_BASE_RETEST_READY') {
    passedTags.unshift('Retest nền chặt cạn vol');
  } else if (dnaPlan.entryTactic === 'NO_BUY_OVERHEAD_WALL_OR_DISTRIBUTION') {
    missingTags.unshift('Sát cản kẹp hàng / có nến phân phối');
  } else if (dnaPlan.entryTactic === 'NO_BUY_LOOSE_EXTENDED') {
    missingTags.unshift('Biên lỏng thiếu nền — cấm đuổi');
  } else if (dnaPlan.entryTactic === 'WAIT_DEEP_BASE_RETEST') {
    missingTags.unshift('Biên lỏng vừa trần — chờ retest MA9/nền');
  }

  let penaltyPts = dnaPlan.chasePenaltyPts || 0;
  const changePct = feature.changePct ?? 0;
  const nearCeiling = Boolean(quote?.ceilingVnd && price >= quote.ceilingVnd * 0.992);
  if (marketRegime?.regime === 'PANIC') {
    penaltyPts += 15;
    missingTags.push('TT đang hoảng loạn (PANIC)');
  } else if (marketRegime?.regime === 'DOWNTREND' && !approvedBuy?.isEarlyProactive && !dnaPlan.isTrueTrendLeader) {
    penaltyPts += 5;
  }

  // Ghi đè vùng đón mua theo DNA (rũ nông cho FPT/VNM biên chặt, hoặc vùng retest MA9/50% nến cho BSI biên lỏng) khi chưa có lệnh BUY cứng
  if (!approvedBuy && plan && dnaPlan.customEntryZone) {
    plan.entryZone = dnaPlan.customEntryZone;
    const minSafeStopBelowZone = roundToTick(dnaPlan.customEntryZone.min * 0.968, inst.exchange, 'floor');
    if (plan.stopVnd >= dnaPlan.customEntryZone.min * 0.988) {
      plan.stopVnd = Math.min(plan.stopVnd, minSafeStopBelowZone);
      const worst = dnaPlan.customEntryZone.max;
      plan.stopDistancePct = worst > 0 ? parseFloat((((worst - plan.stopVnd) / worst) * 100).toFixed(2)) : plan.stopDistancePct;
    }
  }

  const persistenceAndRetestPts = (dnaPlan.isHealthyRestingDip ? 6 : (dnaPlan.isTrueTrendLeader ? 3 : 0)) + (dnaPlan.retestBonusPts || 0);
  let tplusScore = clamp(Math.round(trendPts + rsPts + sdPts + smPts + rrPts + bonusPts + persistenceAndRetestPts - penaltyPts), 0, 100);
  // Nếu đã lọt approvedBuy với điểm cao hơn, tôn trọng điểm chuẩn tối thiểu
  if (approvedBuy && Number.isFinite(approvedBuy.score)) {
    tplusScore = Math.max(tplusScore, Math.min(100, approvedBuy.score));
  }

  // ── 3. PHÂN HẠNG MINH BẠCH S / A / B / C / D ──
  const isMarketPanic = marketRegime?.regime === 'PANIC';
  const isWeakMarketChop = marketRegime?.regime === 'DOWNTREND'
    || (marketRegime?.regime === 'RANGE_NARROW' && (marketRegime?.breadth?.pctAboveMA20 ?? 50) < 38);
  const isBlockedChaseByDna = Boolean(dnaPlan.capMaxGrade) || (dnaPlan.dnaClass !== 'TIGHT_DNA' && (nearCeiling || changePct > (STOCK_HUNTER_CONFIG.strategies.maxSingleDayGainChase || 5.5)));
  const rrNet = plan?.rrNet ?? 0;

  let grade = 'D';
  if (approvedBuy && !isMarketPanic && tplusScore >= 82 && rrNet >= 1.5) {
    grade = 'S';
  } else if (
    !isMarketPanic &&
    !isBlockedChaseByDna &&
    (approvedBuy || (!isWeakMarketChop && tplusScore >= 72 && stage !== 'STAGE_4_MARKDOWN' && (aboveMA9 || aboveMA20) && rrNet >= 1.35))
  ) {
    grade = 'A';
  } else if (tplusScore >= 58 && stage !== 'STAGE_4_MARKDOWN') {
    grade = 'B';
  } else if (tplusScore >= 45) {
    grade = 'C';
  } else {
    grade = 'D';
  }

  // Áp trần hạng theo kỷ luật DNA & Anti-Shark (sát cản phân phối / biên lỏng thiếu nền tối đa C)
  const gradeOrder = { S: 5, A: 4, B: 3, C: 2, D: 1, F: 0 };
  if (!approvedBuy && dnaPlan.capMaxGrade && gradeOrder[grade] > gradeOrder[dnaPlan.capMaxGrade]) {
    grade = dnaPlan.capMaxGrade;
  }
  if (!approvedBuy && dnaPlan.entryTactic === 'NO_BUY_OVERHEAD_WALL_OR_DISTRIBUTION' && rrNet < 0.9 && gradeOrder[grade] > gradeOrder.C) {
    grade = 'C';
  }

  const pattern = inferTPlusPatternTag({
    approvedBuy,
    earlyRadar,
    watchSetup,
    feature,
    zones,
    supplyDemand,
    shakeoutInfo,
    orderbook,
  });

  const meta = GRADE_META[grade];
  return {
    symbol: sym,
    sector: inst.sector,
    sectorCode: inst.sectorCode,
    exchange: inst.exchange,
    isVn30: Boolean(inst.isVn30),
    qualityTier: inst.qualityTier || 'TIER_B',
    grade,
    icon: meta.icon,
    gradeLabelVi: meta.labelVi,
    actionSuggestion: approvedBuy
      ? (grade === 'S' ? 'MUA CHỦ ĐỘNG (Đạt chuẩn)' : 'MUA T+ (Đạt chuẩn)')
      : (dnaPlan.tacticActionVi || meta.actionVi),
    sizeHint: meta.sizeHint,
    isApprovedBuy: Boolean(approvedBuy),
    isTrueTrendLeader: dnaPlan.isTrueTrendLeader,
    isHeld,
    tplusScore,
    scoreBreakdown: { trendPts, rsPts, sdPts, smPts, rrPts, bonusPts, persistenceAndRetestPts, penaltyPts },
    setupTag: pattern.tag,
    setupLabelVi: pattern.labelVi,
    stage,
    priceVnd: price,
    changePct,
    rvolD: rvolD !== null ? parseFloat(Number(rvolD).toFixed(2)) : null,
    rs5: feature.rs5 ?? null,
    rs20: feature.rs20 ?? null,
    foreignNet5dBil: smartMoney?.foreignNet5dBil ?? null,
    dnaTagVi: dna?.dnaTagVi || dnaPlan.dnaLabelVi,
    dnaPlan,
    plan,
    passedTags: Array.from(new Set(passedTags)).slice(0, 3),
    missingTags: Array.from(new Set(missingTags)).slice(0, 2),
  };
}

/**
 * Xây dựng bảng xếp hạng Top 10 CP Trading T+ (đa dạng hóa tối đa 3 mã/ngành) & Thống kê Phễu Lọc
 */
function buildTop10TPlusRanking({
  allInstruments = [],
  featuresMap = new Map(),
  zonesMap = new Map(),
  sdMap = new Map(),
  smartMoneyMap = new Map(),
  orderbookMap = new Map(),
  shakeoutMap = new Map(),
  catalystEvalMap = new Map(),
  dnaMap = new Map(),
  priorMemoryMap = new Map(),
  sectorRotationMap = new Map(),
  specialWatchMap = {},
  quotesBySymbol = new Map(),
  metadataBySymbol = {},
  marketRegime = null,
  approvedBuys = [],
  earlyRadarList = [],
  watchList = [],
  heldSymbols = new Set(),
  funnelCounters = {},
  topN = 10,
  maxPerSector = 3,
}) {
  const approvedMap = new Map((approvedBuys || []).map(b => [b.symbol, b]));
  const earlyMap = new Map((earlyRadarList || []).map(e => [e.symbol, e]));
  const watchMap = new Map((watchList || []).map(w => [w.symbol, w]));

  const gradeCounts = { S: 0, A: 0, B: 0, C: 0, D: 0, F: 0 };
  const gradedAll = [];

  for (const inst of allInstruments) {
    const sym = inst.symbol;
    const quote = quotesBySymbol instanceof Map ? quotesBySymbol.get(sym) : quotesBySymbol[sym];
    const item = gradeSingleStockTPlus({
      inst,
      feature: featuresMap.get(sym) || null,
      zones: zonesMap.get(sym) || null,
      supplyDemand: sdMap.get(sym) || null,
      smartMoney: smartMoneyMap.get(sym) || null,
      orderbook: orderbookMap.get(sym) || null,
      shakeoutInfo: shakeoutMap.get(sym) || null,
      catalystEval: catalystEvalMap.get(sym) || null,
      sectorState: sectorRotationMap.get(inst.sectorCode) || null,
      marketRegime,
      specialWatchEpisode: specialWatchMap[sym] || null,
      metaFlags: metadataBySymbol[sym] || {},
      quote,
      dna: dnaMap.get(sym) || null,
      priorMemory: priorMemoryMap.get(sym) || null,
      approvedBuy: approvedMap.get(sym) || null,
      earlyRadar: earlyMap.get(sym) || null,
      watchSetup: watchMap.get(sym) || null,
      isHeld: heldSymbols.has(sym),
    });

    gradeCounts[item.grade] = (gradeCounts[item.grade] || 0) + 1;
    gradedAll.push(item);
  }

  // Sắp xếp ứng viên vào Top 10: CHỈ lấy hạng S / A / B / C (tuyệt đối loại F & D)
  // V6.0 Ưu tiên: Hạng cao hơn (S > A > B > C) -> đã đạt chuẩn mua -> Khỏe kép MA9>MA20 (True Trend Leader) -> chưa nắm giữ -> điểm T+ cao
  const gradeRank = { S: 5, A: 4, B: 3, C: 2, D: 1, F: 0 };
  const eligibleForTop10 = gradedAll
    .filter(item => ['S', 'A', 'B', 'C'].includes(item.grade))
    .sort((a, b) =>
      (gradeRank[b.grade] - gradeRank[a.grade]) ||
      (Number(b.isApprovedBuy) - Number(a.isApprovedBuy)) ||
      (Number(Boolean(b.isTrueTrendLeader)) - Number(Boolean(a.isTrueTrendLeader))) ||
      (Number(a.isHeld) - Number(b.isHeld)) ||
      (b.tplusScore - a.tplusScore) ||
      ((b.plan?.rrNet || 0) - (a.plan?.rrNet || 0)) ||
      ((b.rs5 || 0) - (a.rs5 || 0)) ||
      a.symbol.localeCompare(b.symbol)
    );

  // Đa dạng hóa ngành: tối đa `maxPerSector` mã/ngành trong lượt chọn đầu; nếu chưa đủ topN mới bổ sung tiếp
  const top10 = [];
  const sectorCount = new Map();
  const deferred = [];

  for (const item of eligibleForTop10) {
    if (top10.length >= topN) break;
    const sc = sectorCount.get(item.sectorCode) || 0;
    if (sc < maxPerSector) {
      top10.push({ ...item, rank: top10.length + 1 });
      sectorCount.set(item.sectorCode, sc + 1);
    } else {
      deferred.push(item);
    }
  }
  for (const item of deferred) {
    if (top10.length >= topN) break;
    top10.push({ ...item, rank: top10.length + 1 });
  }

  // Chẩn đoán Phễu Lọc (Opportunity Funnel) để biết chính xác vì sao có/không có lệnh BUY chuẩn
  const universeTotal = allInstruments.length;
  const eligibleCount = funnelCounters.eligibleCount ?? gradedAll.filter(g => g.grade !== 'F').length;
  const strategyMatched = funnelCounters.strategyMatched ?? 0;
  const planValid = funnelCounters.planValid ?? 0;
  const criteriaPassed = funnelCounters.criteriaPassed ?? 0;
  const approvedBuyCount = approvedBuys.length;

  let dominantBlocker = null;
  if (approvedBuyCount === 0) {
    if (marketRegime?.regime === 'UNKNOWN' || marketRegime?.regime === 'PANIC') {
      dominantBlocker = `Bối cảnh TT ${marketRegime.regime}`;
    } else if (eligibleCount === 0) {
      dominantBlocker = 'Thiếu dữ liệu / Không đủ mã qua cổng thanh khoản';
    } else if (strategyMatched === 0) {
      dominantBlocker = 'Chưa có mã khớp điểm nổ cứng S01-S10 (xem Top 10 phân tầng)';
    } else if (planValid === 0) {
      dominantBlocker = 'Bị loại ở bước R:R / khoảng cách SL';
    } else if (criteriaPassed === 0) {
      dominantBlocker = 'Chưa đạt đồng thời điểm AI >= 70 & bộ lọc tiêu chí';
    } else {
      dominantBlocker = 'Giới hạn phân bổ vốn / rủi ro danh mục (NAV / Exposure Cap)';
    }
  }

  return {
    top10,
    gradeCounts,
    gradedAll,
    opportunityFunnel: {
      universeTotal,
      eligibleCount,
      strategyMatched,
      planValid,
      criteriaPassed,
      approvedBuyCount,
      top10Count: top10.length,
      dominantBlocker,
    },
  };
}

module.exports = {
  GRADE_META,
  buildAdaptiveTPlusPlan,
  inferTPlusPatternTag,
  gradeSingleStockTPlus,
  buildTop10TPlusRanking,
};
