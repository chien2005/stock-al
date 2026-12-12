/**
 * AI STOCK HUNTER V3.0 - Decision Engine & Ranking Pipeline
 * Nâng cấp V3.0:
 * - Fix P0-01: Tôn trọng `requireVerifiedQualityProfile` (cho phép Tier A + Tier B liquid auto-screened)
 * - Tích hợp Smart Money (Khối ngoại 10D + Intraday): 10đ trong thang 100đ + Hard Veto A12_FOREIGN_DUMP
 * - Tích hợp Macro 08:00 (Big Tech Mỹ) & VN30F Basis vào bối cảnh thị trường và sizing
 * - Fix P1-08: Sửa phân bậc `confidence` (HIGH / MEDIUM / LOW) và lưu `supplyDemandBySymbol` vào StateStore
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { sessionAt, isContinuousSession } = require('../core/calendar');
const { computeSymbolFeatures } = require('./features');
const { buildPriceZones } = require('./zones');
const { classifyMarketRegime } = require('./marketRegime');
const { evaluateSectorRotation } = require('./sectorRotation');
const { analyzeSupplyDemand } = require('./supplyDemand');
const { evaluateSpecialWatch } = require('./specialWatch');
const { evaluateAvoidReasons } = require('./avoidList');
const { evaluateStrategies } = require('./strategies');
const { buildTradePlan } = require('./tradePlan');
const { allocatePortfolioCandidates } = require('./riskEngine');
const { evaluateExitForSymbol } = require('./exitEngine');
const { computeSmartMoneyProfile } = require('../data/smartMoneyProvider');

function scoreCandidate({ setup, tradePlan, marketRegime, sectorState, zones, supplyDemand, smartMoney, quote, feature, inst }) {
  // 1. Market Context (max 15)
  const regimePtsMap = {
    UPTREND_STRONG: 15,
    RECOVERY: 13,
    UPTREND_WEAK: 10,
    RANGE_WIDE: 10,
    RANGE_NARROW: 6,
    DOWNTREND: setup.isReversal ? 8 : 3,
    PANIC: 0,
    UNKNOWN: 0,
  };
  const marketPts = regimePtsMap[marketRegime.regime] ?? 0;

  // 2. Sector + Relative Strength (max 10)
  let sectorPts = 5;
  if (sectorState) {
    if (sectorState.state === 'LEADING') sectorPts = 8;
    else if (sectorState.state === 'IMPROVING') sectorPts = 7;
    else if (sectorState.state === 'LAGGING') sectorPts = 3;
    else if (sectorState.state === 'DISTRIBUTION_RISK') sectorPts = 1;
  }
  if ((feature.rs20 || 0) > 3.0) sectorPts = Math.min(10, sectorPts + 2);

  // 3. Structure đa khung (max 18)
  let structPts = 7;
  if (!setup.isReversal) {
    if (zones.structure === 'HH_HL') structPts = 13;
    else if (zones.structure === 'RANGE' || zones.structure === 'TRANSITION') structPts = 10;
    if (feature.weekly?.trend === 'UP') structPts += 3;
    if (feature.monthly?.context === 'ABOVE_MA12M') structPts += 2;
  } else {
    structPts = 12;
    if (feature.m15) structPts += 4;
    if ((supplyDemand?.sellingExhaustion?.score || 0) >= 6) structPts += 2;
  }
  structPts = Math.min(18, structPts);

  // 4. Supply/Demand + confirmation (max 27)
  const sdPts = Math.min(27, supplyDemand?.demandScore || 0);

  // 5. Smart Money Flow (max 10 — V3.0)
  const smartMoneyPts = Math.min(10, smartMoney?.scorePts ?? 5);

  // 6. Entry Geometry & Net R/R (max 12)
  let rrPts = 4;
  if (tradePlan && tradePlan.valid) {
    if (tradePlan.rrNet >= 2.5) rrPts = 12;
    else if (tradePlan.rrNet >= 2.0) rrPts = 10;
    else if (tradePlan.rrNet >= 1.5) rrPts = 8;
  }

  // 7. Execution Quality & Fundamental Tier (max 8)
  let execPts = 4;
  if (feature.m15) execPts += 1;
  if (quote && quote.spreadPct !== null && quote.spreadPct <= 0.4) execPts += 1;
  if (inst?.qualityTier === 'TIER_A') execPts += 2;
  else if (inst?.qualityTier === 'TIER_B') execPts += 1;
  if (quote && (quote.isLimitUpLocked || quote.isLimitDownLocked)) execPts = 0;

  const total = Math.min(100, Math.round(marketPts + sectorPts + structPts + sdPts + smartMoneyPts + rrPts + execPts));
  return {
    total,
    breakdown: { marketPts, sectorPts, structPts, sdPts, smartMoneyPts, rrPts, execPts },
  };
}

/**
 * Đánh giá bộ 10 tiêu chí mua T+ (linh hoạt >= 70% tiêu chí vẫn khuyến nghị, ghi rõ % & lý do thiếu)
 */
function evaluateBuyCriteria({ setup, tradePlan, marketRegime, sectorState, zones, supplyDemand, smartMoney, feature, scoreTotal }) {
  const d = feature?.daily || {};
  const curM = d.currentMetrics;
  const checks = [
    {
      passed: ['UPTREND_STRONG', 'UPTREND_WEAK', 'RECOVERY', 'RANGE_WIDE'].includes(marketRegime?.regime),
      missingLabel: `Bối cảnh TT chưa thuận lợi (${marketRegime?.regime || 'UNKNOWN'})`,
    },
    {
      passed: (sectorState && ['LEADING', 'IMPROVING'].includes(sectorState.state)) || (feature?.rs20 || 0) > 0,
      missingLabel: 'Dòng tiền ngành chưa dẫn dắt',
    },
    {
      passed: zones?.structure === 'HH_HL' || (Boolean(d.ma20) && feature?.currentPrice >= d.ma20 * 0.99),
      missingLabel: 'Cấu trúc giá ngày chưa tạo đỉnh đáy cao dần',
    },
    {
      passed: feature?.weekly?.trend === 'UP' || (feature?.weekly?.trend !== 'DOWN'),
      missingLabel: 'Xu hướng khung Tuần chưa đồng thuận tăng',
    },
    {
      passed: supplyDemand?.state === 'DEMAND_CONFIRMED' || (supplyDemand?.demandScore || 0) >= 16,
      missingLabel: 'Lực cầu chưa xác nhận bùng nổ',
    },
    {
      passed: (supplyDemand?.rvolD ?? 0) >= 1.2 || (supplyDemand?.rvol15 ?? 0) >= 1.3 || (supplyDemand?.cues || []).includes('SUCCESSFUL_SUPPLY_TEST'),
      missingLabel: 'Thanh khoản chưa đạt ngưỡng xác nhận (>= 1.2x TB)',
    },
    {
      passed: (curM?.clv ?? 0) >= 0.58 && (curM?.upperWickRatio ?? 1) <= 0.35,
      missingLabel: 'Nến đóng cửa chưa thực sự khỏe / có râu trên',
    },
    {
      passed: Boolean(tradePlan?.valid) && (tradePlan?.rrNet || 0) >= 1.5,
      missingLabel: 'Tỷ lệ Lời/Lỗ (R:R) dưới 1.5',
    },
    {
      passed: !smartMoney || (!smartMoney.isForeignDumpVeto && smartMoney.pattern !== 'FOREIGN_DISTRIBUTION'),
      missingLabel: 'Khối ngoại đang bán ròng gây áp lực',
    },
    {
      passed: (scoreTotal || 0) >= 70,
      missingLabel: 'Điểm AI tổng hợp dưới 70',
    },
  ];

  const passedCount = checks.filter(c => c.passed).length;
  const totalCount = checks.length;
  const criteriaPct = Math.round((passedCount / totalCount) * 100);
  const missingCriteria = checks.filter(c => !c.passed).map(c => c.missingLabel);

  return {
    criteriaPct,
    passedCount,
    totalCount,
    missingCriteria,
  };
}

/**
 * Chạy toàn bộ pipeline quét & ra quyết định tại thời điểm `asOf`
 */
function runDecisionPipeline({
  universeResult,
  dailyBarsBySymbol = {},
  weeklyBarsBySymbol = {},
  monthlyBarsBySymbol = {},
  bars15mBySymbol = new Map(),
  quotesBySymbol = new Map(),
  vnindexBars = [],
  vnindexLive = null,
  marketLiquidity = null,
  smartMoneyHistoryBySymbol = {},
  macroContext = null,
  derivContext = null,
  ledgerSnapshot = null,
  priorState = {},
  metadataBySymbol = {},
  asOf = new Date(),
}) {
  const cfg = STOCK_HUNTER_CONFIG;
  const benchmarkDailyBars = dailyBarsBySymbol['VNINDEX'] || vnindexBars || [];
  const allInstruments = [...(universeResult?.eligible || []), ...(universeResult?.rejected || [])];

  // 1. Tính Feature, SmartMoney, Zones & SupplyDemand cho toàn bộ Universe
  const featuresMap = new Map();
  const zonesMap = new Map();
  const sdMap = new Map();
  const smartMoneyMap = new Map();

  for (const inst of allInstruments) {
    const sym = inst.symbol;
    const dBars = dailyBarsBySymbol[sym] || [];
    if (dBars.length === 0) continue;

    const quote = quotesBySymbol instanceof Map ? quotesBySymbol.get(sym) : quotesBySymbol[sym];
    const bars15 = bars15mBySymbol instanceof Map ? (bars15mBySymbol.get(sym) || []) : (bars15mBySymbol[sym] || []);

    const feat = computeSymbolFeatures({
      symbol: sym,
      dailyBars: dBars,
      weeklyBars: weeklyBarsBySymbol[sym] || [],
      monthlyBars: monthlyBarsBySymbol[sym] || [],
      bars15m: bars15,
      benchmarkDailyBars,
      vnindexLive,
      quote,
      asOf,
    });
    const sm = computeSmartMoneyProfile({
      symbol: sym,
      historyRows: smartMoneyHistoryBySymbol[sym] || [],
      quote,
      feature: feat,
    });
    const zones = buildPriceZones(feat, inst.exchange);
    const sd = analyzeSupplyDemand({
      feature: feat,
      zones,
      bars15m: feat.m15?.closedBars || bars15,
      smartMoney: sm,
      priorState: priorState.supplyDemandBySymbol?.[sym],
    });

    featuresMap.set(sym, feat);
    smartMoneyMap.set(sym, sm);
    zonesMap.set(sym, zones);
    sdMap.set(sym, sd);
  }

  const featureList = Array.from(featuresMap.values());
  const tradeableFeatures = featureList.filter(f => {
    const inst = allInstruments.find(i => i.symbol === f.symbol);
    return !inst?.trackOnly;
  });
  const expectedTradeableCount = universeResult?.tradeableSeedCount || allInstruments.filter(i => !i.trackOnly).length || allInstruments.length;

  // 2. Market Regime (Fail-closed nếu coverage < 90% hoặc thiếu benchmark)
  const marketRegime = classifyMarketRegime({
    vnindexBars: benchmarkDailyBars,
    vnindexLive,
    marketLiquidity,
    featureList: tradeableFeatures.length > 0 ? tradeableFeatures : featureList,
    expectedUniverseCount: expectedTradeableCount,
    priorRegimeState: priorState.marketRegime,
    macroContext,
    derivContext,
    asOf,
  });

  // 3. Sector Rotation (map đủ 16 ngành qua SEED_MAP)
  const sectorRotation = evaluateSectorRotation(featureList, universeResult?.eligibleMap || new Map(), sdMap);

  // 4. Exit Guardian (ĐỘC LẬP với Universe/Entry — chạy cho mọi lô đang giữ!)
  const exitDecisions = [];
  const openLots = ledgerSnapshot?.positionLots || [];
  const lotsBySym = new Map();
  for (const lot of openLots) {
    if (lot.qty <= 0) continue;
    if (!lotsBySym.has(lot.symbol)) lotsBySym.set(lot.symbol, []);
    lotsBySym.get(lot.symbol).push(lot);
  }

  for (const [sym, lots] of lotsBySym.entries()) {
    const quote = quotesBySymbol instanceof Map ? quotesBySymbol.get(sym) : quotesBySymbol[sym];
    const feat = featuresMap.get(sym) || null;
    const zones = zonesMap.get(sym) || null;
    const sd = sdMap.get(sym) || null;
    const dataStatus = quote && quote.quality === 'VALID' ? 'VALID' : 'STALE_OR_MISSING';

    const exitRes = evaluateExitForSymbol({
      symbol: sym,
      lots,
      quote,
      feature: feat,
      zones,
      supplyDemand: sd,
      marketRegime,
      dataStatus,
      asOf,
    });
    if (exitRes) exitDecisions.push(exitRes);
  }

  const priOrder = { P0: 0, P1: 1, P2: 2, P3: 3, P4: 4, P5: 5, P6: 6 };
  exitDecisions.sort((a, b) => (priOrder[a.priority] ?? 9) - (priOrder[b.priority] ?? 9));

  // 5. Quét Entry / Special Watch / Avoid cho từng mã trong Universe
  const buyCandidates = [];
  const watchCandidates = [];
  const specialWatchList = [];
  const avoidCandidates = [];
  const nextSpecialEpisodes = { ...(priorState.specialWatchBySymbol || {}) };
  const nextSupplyDemandState = {};

  const currentSessionHOSE = sessionAt(asOf, 'HOSE');
  const isSessionOpenContinuous = isContinuousSession(currentSessionHOSE);
  const reqVerified = cfg.universe.requireVerifiedQualityProfile === true;

  for (const inst of allInstruments) {
    const sym = inst.symbol;
    const feat = featuresMap.get(sym);
    const zones = zonesMap.get(sym);
    const sd = sdMap.get(sym);
    const sm = smartMoneyMap.get(sym) || null;
    const quote = quotesBySymbol instanceof Map ? quotesBySymbol.get(sym) : quotesBySymbol[sym];
    const metaFlags = metadataBySymbol[sym] || {};
    const sectorState = sectorRotation.sectorMap.get(inst.sectorCode);

    if (sd) {
      nextSupplyDemandState[sym] = {
        state: sd.state,
        demandScore: sd.demandScore,
        exhaustionScore: sd.sellingExhaustion?.score ?? 0,
        updatedAt: asOf.toISOString(),
      };
    }

    // Special Watch state machine
    const ep = evaluateSpecialWatch({
      symbol: sym,
      feature: feat,
      zones,
      supplyDemand: sd,
      universeGate: inst,
      quote,
      priorEpisode: nextSpecialEpisodes[sym] || null,
      asOf,
    });
    if (ep) {
      nextSpecialEpisodes[sym] = ep;
      if (['B1_OVERSOLD_WATCH', 'B2_CLIMAX_OR_SPRING', 'B3_STABILIZING', 'B4_RECLAIM', 'B5_CONFIRMED'].includes(ep.state)) {
        specialWatchList.push({
          ...ep,
          sector: inst.sector,
          priceVnd: feat?.currentPrice || null,
          changePct: feat?.changePct ?? null,
        });
      }
    }

    // Avoid List
    const avoid = evaluateAvoidReasons({
      symbol: sym,
      universeGate: inst,
      feature: feat,
      zones,
      supplyDemand: sd,
      smartMoney: sm,
      marketRegime,
      quote,
      eventFlags: metaFlags,
      dataStatus: feat && quote?.quality === 'VALID' ? 'VALID' : 'STALE_OR_MISSING',
    });
    if (avoid) avoidCandidates.push({ ...avoid, sector: inst.sector });

    // Hard Gates trước khi xét BUY
    if ((marketRegime.breadth?.coverage ?? 0) < cfg.market.minUniverseCoverage) continue;
    if (!inst.eligibleForBuy || !feat || !zones || !sd) continue;
    if (quote?.quality !== 'VALID') continue;

    // Fix P0-01: Tôn trọng `requireVerifiedQualityProfile` (hỗ trợ Tier A, Tier B và legacy QUALITY_PASS)
    const qualityAllowed = reqVerified
      ? (inst.qualityState === 'QUALITY_TIER_A' || inst.qualityState === 'QUALITY_PASS')
      : ['QUALITY_TIER_A', 'QUALITY_TIER_B', 'QUALITY_PASS'].includes(inst.qualityState);
    if (!qualityAllowed) continue;

    // Hard Veto: Sự kiện trọng yếu / Khối ngoại xả ròng quyết liệt (A12) / Market PANIC-UNKNOWN
    if (metaFlags.materialRisk || metaFlags.highRiskUpcomingEvent) continue;
    if (sm?.isForeignDumpVeto) continue;
    if (marketRegime.regime === 'UNKNOWN' || marketRegime.regime === 'PANIC') continue;
    if (lotsBySym.has(sym)) continue;

    const setups = evaluateStrategies({
      symbol: sym,
      sectorCode: inst.sectorCode,
      feature: feat,
      zones,
      supplyDemand: sd,
      marketRegime,
      sectorState,
      specialWatchEpisode: ep,
      asOf,
    });
    if (setups.length === 0) continue;

    const evaluatedSetups = [];
    for (const setup of setups) {
      if (setup.status === 'WATCH' || setup.status === 'RESEARCH_ONLY') {
        evaluatedSetups.push({
          symbol: sym,
          sector: inst.sector,
          sectorCode: inst.sectorCode,
          riskCluster: inst.riskCluster,
          exchange: inst.exchange,
          qualityTier: inst.qualityTier || 'TIER_A',
          action: setup.status === 'RESEARCH_ONLY' ? 'SPECIAL_WATCH' : 'WATCH',
          strategyId: setup.strategyId,
          strategyName: setup.name,
          isReversal: !!setup.isReversal,
          triggerLevel: setup.triggerLevel,
          score: 70,
          reasonCodes: setup.reasonCodes,
          priceVnd: feat.currentPrice,
          changePct: feat.changePct,
        });
        continue;
      }

      const plan = buildTradePlan({
        symbol: sym,
        exchange: inst.exchange,
        setup,
        feature: feat,
        zones,
        asOf,
      });

      if (!plan.valid) {
        evaluatedSetups.push({
          symbol: sym,
          sector: inst.sector,
          sectorCode: inst.sectorCode,
          riskCluster: inst.riskCluster,
          exchange: inst.exchange,
          qualityTier: inst.qualityTier || 'TIER_A',
          action: 'WATCH',
          strategyId: setup.strategyId,
          strategyName: setup.name,
          rejectReason: plan.rejectReason,
          score: 60,
          reasonCodes: [...setup.reasonCodes, plan.rejectReason],
          priceVnd: feat.currentPrice,
          changePct: feat.changePct,
        });
        continue;
      }

      const scored = scoreCandidate({
        setup,
        tradePlan: plan,
        marketRegime,
        sectorState,
        zones,
        supplyDemand: sd,
        smartMoney: sm,
        quote,
        feature: feat,
        inst,
      });

      const minScore = setup.isReversal ? cfg.strategies.reversalScoreMin : cfg.strategies.buyScoreMin;
      const isMacroRiskOff = (macroContext?.flags || []).includes('MACRO_RISK_OFF');
      const minCriteriaPct = isMacroRiskOff ? Math.max(80, cfg.strategies.minCriteriaPct ?? 70) : (cfg.strategies.minCriteriaPct ?? 70);
      const criteriaEval = evaluateBuyCriteria({
        setup,
        tradePlan: plan,
        marketRegime,
        sectorState,
        zones,
        supplyDemand: sd,
        smartMoney: sm,
        feature: feat,
        scoreTotal: scored.total,
      });

      if (scored.total >= minScore && criteriaEval.criteriaPct >= minCriteriaPct) {
        const action = isSessionOpenContinuous
          ? 'BUY_ZONE'
          : (currentSessionHOSE === 'ATO' || currentSessionHOSE === 'LUNCH_BREAK' ? 'WATCH' : 'NEXT_SESSION_WATCH');

        // Fix P1-08: Phân bậc confidence rõ ràng HIGH / MEDIUM / LOW
        const confidence = (criteriaEval.criteriaPct >= 90 && scored.total >= 82 && feat.m15)
          ? 'HIGH'
          : (criteriaEval.criteriaPct >= 80 && scored.total >= 74 ? 'MEDIUM' : 'LOW');

        evaluatedSetups.push({
          symbol: sym,
          sector: inst.sector,
          sectorCode: inst.sectorCode,
          riskCluster: inst.riskCluster,
          exchange: inst.exchange,
          qualityTier: inst.qualityTier || 'TIER_A',
          action,
          strategyId: setup.strategyId,
          strategyName: setup.name,
          isReversal: !!setup.isReversal,
          score: scored.total,
          scoreBreakdown: scored.breakdown,
          criteriaPct: criteriaEval.criteriaPct,
          passedCriteriaCount: criteriaEval.passedCount,
          totalCriteriaCount: criteriaEval.totalCount,
          missingCriteria: criteriaEval.missingCriteria,
          confidence,
          tradePlan: plan,
          medianVol20: feat.daily.medianVol20,
          priceVnd: feat.currentPrice,
          changePct: feat.changePct,
          rvolD: sd.rvolD,
          rvol15: sd.rvol15,
          clvD: sd.clvD,
          clv15: sd.clv15,
          smartMoney: sm ? {
            pattern: sm.pattern,
            foreignNetTodayBil: sm.foreignNetTodayBil,
            foreignNet5dBil: sm.foreignNet5dBil,
            consecutiveBuy: sm.consecutiveForeignBuyDays,
            consecutiveSell: sm.consecutiveForeignSellDays,
          } : null,
          reasonCodes: setup.reasonCodes,
          evidenceIds: sd.evidenceIds,
          cancelConditions: ['PRICE_ABOVE_MAX_ENTRY', 'SUPPORT_OR_STOP_LOST', 'REGIME_PANIC'],
        });
      } else if (scored.total >= cfg.strategies.watchScoreMin) {
        evaluatedSetups.push({
          symbol: sym,
          sector: inst.sector,
          sectorCode: inst.sectorCode,
          riskCluster: inst.riskCluster,
          exchange: inst.exchange,
          qualityTier: inst.qualityTier || 'TIER_A',
          action: 'WATCH',
          strategyId: setup.strategyId,
          strategyName: setup.name,
          score: scored.total,
          reasonCodes: [...setup.reasonCodes, `SCORE_BELOW_${minScore}`],
          priceVnd: feat.currentPrice,
          changePct: feat.changePct,
        });
      }
    }

    if (evaluatedSetups.length > 0) {
      const actionRank = { BUY_ZONE: 4, NEXT_SESSION_WATCH: 3, WATCH: 2, SPECIAL_WATCH: 1 };
      evaluatedSetups.sort((a, b) => (actionRank[b.action] - actionRank[a.action]) || (b.score - a.score));
      const primary = evaluatedSetups[0];
      if (primary.action === 'BUY_ZONE' || primary.action === 'NEXT_SESSION_WATCH') {
        buyCandidates.push(primary);
      } else if (primary.action === 'WATCH') {
        watchCandidates.push(primary);
      }
    }
  }

  // 6. Xếp hạng & Phân bổ Vốn/Rủi ro đồng thời cho Top BUY Candidates
  buyCandidates.sort((a, b) => (b.score - a.score) || ((b.tradePlan?.rrNet || 0) - (a.tradePlan?.rrNet || 0)) || a.symbol.localeCompare(b.symbol));

  const effectiveLedger = ledgerSnapshot || {
    availableCashVnd: cfg.risk.initialNavVnd,
    positionLots: [],
    navPeakVnd: cfg.risk.initialNavVnd,
  };
  const { portfolioRiskState, allocated } = allocatePortfolioCandidates(
    buyCandidates,
    effectiveLedger,
    quotesBySymbol,
    marketRegime
  );

  const approvedBuys = allocated
    .filter(c => c.allocationStatus === 'APPROVED_BUY' || c.allocationStatus === 'ADVISORY_MIN_LOT_100')
    .slice(0, cfg.notifications.topBuy);

  const capitalBlockedWatches = allocated
    .filter(c => c.allocationStatus !== 'APPROVED_BUY' && c.allocationStatus !== 'ADVISORY_MIN_LOT_100')
    .map(c => ({ ...c, action: 'WATCH', reasonCodes: [...(c.reasonCodes || []), c.allocationStatus] }));

  const topWatch = [...capitalBlockedWatches, ...watchCandidates]
    .sort((a, b) => b.score - a.score)
    .slice(0, cfg.notifications.topWatch);

  specialWatchList.sort((a, b) => {
    const order = { B5_CONFIRMED: 5, B4_RECLAIM: 4, B3_STABILIZING: 3, B2_CLIMAX_OR_SPRING: 2, B1_OVERSOLD_WATCH: 1 };
    return (order[b.state] || 0) - (order[a.state] || 0) || ((b.exhaustionScore || 0) - (a.exhaustionScore || 0));
  });

  avoidCandidates.sort((a, b) => (b.severity - a.severity) || (b.medianValue20Bil - a.medianValue20Bil));

  const overallAction = approvedBuys.length > 0
    ? (isSessionOpenContinuous ? 'BUY_OPPORTUNITIES' : 'NEXT_SESSION_PREP')
    : 'NO_TRADE';

  return {
    schemaVersion: cfg.schemaVersion,
    ruleVersion: cfg.ruleVersion,
    asOf: asOf.toISOString(),
    session: currentSessionHOSE,
    overallAction,
    marketRegime,
    sectorRotation: sectorRotation.sectors,
    portfolioRiskState,
    exitDecisions,
    buySignals: approvedBuys,
    watchList: topWatch,
    specialWatchList: specialWatchList.slice(0, cfg.notifications.topSpecialWatch),
    avoidList: avoidCandidates.slice(0, cfg.notifications.topAvoid),
    nextStateUpdates: {
      marketRegime,
      specialWatchBySymbol: nextSpecialEpisodes,
      supplyDemandBySymbol: nextSupplyDemandState,
    },
  };
}

module.exports = { runDecisionPipeline, scoreCandidate, evaluateBuyCriteria };
