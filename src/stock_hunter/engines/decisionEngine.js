/**
 * AI STOCK HUNTER V4.0 - Decision Engine & Proactive Inflection Pipeline
 * Nâng cấp V4.0:
 * - Tích hợp Weinstein Stage + Shakeout vs Real Breakdown Classifier (`shakeoutClassifier.js`)
 * - Tích hợp Orderbook Tape & Intraday VWAP (`orderbookTape.js`)
 * - Tích hợp 3 chiến lược phát hiện sớm bám MA9 (`S08`, `S09`, `S10`) + danh sách `earlyRadarList`
 * - Tích hợp Sốc bảng điện (`shockState`) & Tin nóng nội địa (`newsCatalysts`: thưởng `CONFIRMED_BULL_CATALYST`, khóa `SELL_THE_NEWS_TRAP` / `NEGATIVE_CATALYST`)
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
const { classifyDropOrShakeout } = require('./shakeoutClassifier');
const { analyzeOrderbookTape } = require('./orderbookTape');
const { computeSmartMoneyProfile } = require('../data/smartMoneyProvider');
const { evaluateSymbolCatalyst } = require('../data/vnNewsRadarService');
const { computeStockDnaProfile, scoreDnaStrategyFit } = require('../learning/stockDnaProfiler');
const { buildTop10TPlusRanking } = require('./tplusRanker');
const { evaluateMediumTermCandidates } = require('./mediumTermEngine');
const { evaluateContrarianBottomFishing } = require('./contrarianBottomEngine');

function scoreCandidate({
  setup,
  tradePlan,
  marketRegime,
  sectorState,
  zones,
  supplyDemand,
  smartMoney,
  shakeoutInfo,
  orderbook,
  catalystEval,
  agentOverlay = null,
  quote,
  feature,
  inst,
}) {
  // 1. Market Context (max 15)
  const regimePtsMap = {
    UPTREND_STRONG: 15,
    RECOVERY: 13,
    UPTREND_WEAK: 10,
    RANGE_WIDE: 10,
    RANGE_NARROW: 6,
    DOWNTREND: (setup.isReversal || setup.isEarlyProactive) ? 9 : 3,
    PANIC: setup.strategyId === 'S09' ? 6 : 0,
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
  if ((feature.rs20 || 0) > 3.0 || (feature.rs5 || 0) >= 1.5) sectorPts = Math.min(10, sectorPts + 2);

  // 3. Structure đa khung + Weinstein Stage (max 18)
  let structPts = 7;
  if (!setup.isReversal) {
    if (zones.structure === 'HH_HL' || shakeoutInfo?.stage === 'STAGE_2_ADVANCE') structPts = 13;
    else if (zones.structure === 'RANGE' || zones.structure === 'TRANSITION' || shakeoutInfo?.stage === 'STAGE_1_BASE_OR_TURN') structPts = 11;
    if (feature.weekly?.trend === 'UP') structPts += 3;
    if (feature.monthly?.context === 'ABOVE_MA12M') structPts += 2;
  } else {
    structPts = 12;
    if (feature.m15) structPts += 4;
    if ((supplyDemand?.sellingExhaustion?.score || 0) >= 6) structPts += 2;
  }
  structPts = Math.min(18, structPts);

  // 4. Supply/Demand + Proactive Inflection Confirmation (max 27)
  let sdPts = supplyDemand?.demandScore || 0;
  if (setup.strategyId === 'S08' && (shakeoutInfo?.shakeoutScore || 0) >= 65) {
    sdPts = Math.max(sdPts, 20);
  } else if (setup.strategyId === 'S09' && orderbook?.aboveVwap) {
    sdPts = Math.max(sdPts, 21);
  } else if (setup.strategyId === 'S10' && (feature.daily?.upDownVolRatio8d || 0) >= 1.35) {
    sdPts = Math.max(sdPts, 20);
  }
  sdPts = Math.min(27, sdPts);

  // 5. Smart Money Flow (max 10)
  const smartMoneyPts = Math.min(10, smartMoney?.scorePts ?? 5);

  // 6. Entry Geometry & Net R/R (max 12)
  let rrPts = 4;
  if (tradePlan && tradePlan.valid) {
    if (tradePlan.rrNet >= 2.5) rrPts = 12;
    else if (tradePlan.rrNet >= 2.0) rrPts = 10;
    else if (tradePlan.rrNet >= 1.5) rrPts = 8;
  }

  // 7. Execution Quality, VWAP & Fundamental Tier (max 8)
  let execPts = 4;
  if (feature.m15 || orderbook?.aboveVwap) execPts += 1;
  if (quote && quote.spreadPct !== null && quote.spreadPct <= 0.4) execPts += 1;
  if (inst?.qualityTier === 'TIER_A') execPts += 2;
  else if (inst?.qualityTier === 'TIER_B') execPts += 1;
  if (quote && (quote.isLimitUpLocked || quote.isLimitDownLocked)) execPts = 0;

  // 8. Catalyst Bonus (V4.0: +8 khi có Tin Tốt + Bảng điện xác nhận thật)
  const catalystBonus = catalystEval?.verdict === 'CONFIRMED_BULL_CATALYST' ? 8 : 0;

  // 9. V5.0 AI Agent Learning + Stock DNA + Multi-Day Continuity Overlay (bounded [-12, +12])
  const agentDelta = agentOverlay?.totalDelta || 0;

  const total = Math.max(0, Math.min(100, Math.round(marketPts + sectorPts + structPts + sdPts + smartMoneyPts + rrPts + execPts + catalystBonus + agentDelta)));
  return {
    total,
    breakdown: { marketPts, sectorPts, structPts, sdPts, smartMoneyPts, rrPts, execPts, catalystBonus, agentDelta },
  };
}

function evaluateBuyCriteria({ setup, tradePlan, marketRegime, sectorState, zones, supplyDemand, smartMoney, shakeoutInfo, orderbook, feature, scoreTotal }) {
  const d = feature?.daily || {};
  const curM = d.currentMetrics;
  const checks = [
    {
      passed: ['UPTREND_STRONG', 'UPTREND_WEAK', 'RECOVERY', 'RANGE_WIDE'].includes(marketRegime?.regime) || setup.isEarlyProactive,
      missingLabel: `Bối cảnh TT chưa thuận lợi (${marketRegime?.regime || 'UNKNOWN'})`,
    },
    {
      passed: (sectorState && ['LEADING', 'IMPROVING'].includes(sectorState.state)) || (feature?.rs20 || 0) > 0 || (feature?.rs5 || 0) > 0,
      missingLabel: 'Dòng tiền ngành / RS chưa vượt trội',
    },
    {
      passed: zones?.structure === 'HH_HL' ||
        (Boolean(d.ma20) && feature?.currentPrice >= d.ma20 * 0.99) ||
        (Boolean(d.ma9) && feature?.currentPrice >= d.ma9 * 0.995 && shakeoutInfo?.stage !== 'STAGE_4_MARKDOWN'),
      missingLabel: 'Chưa lấy lại vùng MA9/MA20 hoặc cấu trúc tăng',
    },
    {
      passed: feature?.weekly?.trend === 'UP' || (feature?.weekly?.trend !== 'DOWN') || shakeoutInfo?.stage === 'STAGE_2_ADVANCE',
      missingLabel: 'Xu hướng khung Tuần chưa đồng thuận tăng',
    },
    {
      passed: supplyDemand?.state === 'DEMAND_CONFIRMED' ||
        (supplyDemand?.demandScore || 0) >= 16 ||
        (setup.isEarlyProactive && (shakeoutInfo?.shakeoutScore >= 65 || (d.upDownVolRatio8d || 0) >= 1.35 || orderbook?.vwapReclaim)),
      missingLabel: 'Lực cầu chưa xác nhận rõ',
    },
    {
      passed: (supplyDemand?.rvolD ?? 0) >= 1.15 || (supplyDemand?.rvol15 ?? 0) >= 1.3 || (supplyDemand?.cues || []).includes('SUCCESSFUL_SUPPLY_TEST') || (d.maxDownVol10d > 0 && (d.projectedDayVol || 0) > d.maxDownVol10d),
      missingLabel: 'Thanh khoản chưa đạt ngưỡng xác nhận',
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

  return { criteriaPct, passedCount, totalCount, missingCriteria };
}

/**
 * Chạy toàn bộ pipeline quét & ra quyết định tại thời điểm `asOf` (V4.0)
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
  recentTapeBySymbol = new Map(),
  shockState = null,
  newsCatalystsBySymbol = {},
  activeCatalysts = [],
  agentBridge = null,
  commitAgentMemory = true,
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

  // 1. Tính Feature, SmartMoney, OrderbookTape, ShakeoutClassifier, Zones & SupplyDemand
  const featuresMap = new Map();
  const zonesMap = new Map();
  const sdMap = new Map();
  const smartMoneyMap = new Map();
  const orderbookMap = new Map();
  const shakeoutMap = new Map();
  const catalystEvalMap = new Map();
  const dnaMap = new Map();
  const priorMemoryMap = new Map();

  for (const inst of allInstruments) {
    const sym = inst.symbol;
    const dBars = dailyBarsBySymbol[sym] || [];
    if (dBars.length === 0) continue;

    const quote = quotesBySymbol instanceof Map ? quotesBySymbol.get(sym) : quotesBySymbol[sym];
    const bars15 = bars15mBySymbol instanceof Map ? (bars15mBySymbol.get(sym) || []) : (bars15mBySymbol[sym] || []);
    const tapeHist = recentTapeBySymbol instanceof Map ? (recentTapeBySymbol.get(sym) || []) : (recentTapeBySymbol[sym] || []);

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
    const ob = analyzeOrderbookTape({
      quote,
      feature: feat,
      recentSnapshots: tapeHist,
    });
    const zones = buildPriceZones(feat, inst.exchange);
    const sd = analyzeSupplyDemand({
      feature: feat,
      zones,
      bars15m: feat.m15?.closedBars || bars15,
      smartMoney: sm,
      priorState: priorState.supplyDemandBySymbol?.[sym],
    });
    const shk = classifyDropOrShakeout({
      feature: feat,
      supplyDemand: sd,
      smartMoney: sm,
      orderbook: ob,
    });
    const catEval = newsCatalystsBySymbol[sym] || (
      Array.isArray(activeCatalysts) && activeCatalysts.length > 0
        ? evaluateSymbolCatalyst({ symbol: sym, sectorCode: inst.sectorCode, activeCatalysts, feature: feat, orderbook: ob, asOf })
        : null
    );

    // V5.0: Hồ sơ DNA biến động riêng của từng mã (Zero Look-Ahead trên closedBars) & Trí nhớ đa phiên
    const agentCtx = agentBridge
      ? agentBridge.getSymbolAgentContext({ symbol: sym, closedDailyBars: feat.daily?.closedBars || [], asOf })
      : { dna: computeStockDnaProfile(sym, feat.daily?.closedBars || []), priorMemory: null };

    featuresMap.set(sym, feat);
    smartMoneyMap.set(sym, sm);
    orderbookMap.set(sym, ob);
    zonesMap.set(sym, zones);
    sdMap.set(sym, sd);
    shakeoutMap.set(sym, shk);
    if (catEval) catalystEvalMap.set(sym, catEval);
    if (agentCtx.dna) dnaMap.set(sym, agentCtx.dna);
    if (agentCtx.priorMemory) priorMemoryMap.set(sym, agentCtx.priorMemory);
  }

  const featureList = Array.from(featuresMap.values());
  const tradeableFeatures = featureList.filter(f => {
    const inst = allInstruments.find(i => i.symbol === f.symbol);
    return !inst?.trackOnly;
  });
  const expectedTradeableCount = universeResult?.tradeableSeedCount || allInstruments.filter(i => !i.trackOnly).length || allInstruments.length;

  // 2. Market Regime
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
  marketRegime.shockState = shockState || null;

  // 3. Sector Rotation
  const sectorRotation = evaluateSectorRotation(featureList, universeResult?.eligibleMap || new Map(), sdMap);

  // 4. Exit Guardian (ĐỘC LẬP với Universe/Entry)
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
    const ob = orderbookMap.get(sym) || null;
    const catEval = catalystEvalMap.get(sym) || newsCatalystsBySymbol[sym] || null;
    const dataStatus = quote && quote.quality === 'VALID' ? 'VALID' : 'STALE_OR_MISSING';

    const exitRes = evaluateExitForSymbol({
      symbol: sym,
      lots,
      quote,
      feature: feat,
      zones,
      supplyDemand: sd,
      orderbook: ob,
      catalystEval: catEval,
      marketRegime,
      dataStatus,
      asOf,
    });
    if (exitRes) exitDecisions.push(exitRes);
  }

  const priOrder = { P0: 0, P1: 1, P2: 2, P3: 3, P4: 4, P5: 5, P6: 6 };
  exitDecisions.sort((a, b) => (priOrder[a.priority] ?? 9) - (priOrder[b.priority] ?? 9));

  // 5. Quét Entry / Early Radar / Special Watch / Avoid
  const buyCandidates = [];
  const watchCandidates = [];
  const earlyRadarCandidates = [];
  const specialWatchList = [];
  const avoidCandidates = [];
  const nextSpecialEpisodes = { ...(priorState.specialWatchBySymbol || {}) };
  const nextSupplyDemandState = {};
  const funnelCounters = {
    eligibleCount: 0,
    strategyMatched: 0,
    planValid: 0,
    criteriaPassed: 0,
  };

  const currentSessionHOSE = sessionAt(asOf, 'HOSE');
  const isSessionOpenContinuous = isContinuousSession(currentSessionHOSE);
  const reqVerified = cfg.universe.requireVerifiedQualityProfile === true;

  for (const inst of allInstruments) {
    const sym = inst.symbol;
    const feat = featuresMap.get(sym);
    const zones = zonesMap.get(sym);
    const sd = sdMap.get(sym);
    const sm = smartMoneyMap.get(sym) || null;
    const ob = orderbookMap.get(sym) || null;
    const shk = shakeoutMap.get(sym) || null;
    const catEval = catalystEvalMap.get(sym) || newsCatalystsBySymbol[sym] || null;
    const dna = dnaMap.get(sym) || null;
    const priorMemory = priorMemoryMap.get(sym) || null;
    const quote = quotesBySymbol instanceof Map ? quotesBySymbol.get(sym) : quotesBySymbol[sym];
    const metaFlags = metadataBySymbol[sym] || {};
    const sectorState = sectorRotation.sectorMap.get(inst.sectorCode);

    if (sd) {
      nextSupplyDemandState[sym] = {
        state: sd.state,
        demandScore: sd.demandScore,
        exhaustionScore: sd.sellingExhaustion?.score ?? 0,
        stage: shk?.stage || 'UNKNOWN',
        updatedAt: asOf.toISOString(),
      };
    }

    // Special Watch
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
      shakeoutInfo: shk,
      catalystEval: catEval,
      marketRegime,
      quote,
      eventFlags: metaFlags,
      dataStatus: feat && quote?.quality === 'VALID' ? 'VALID' : 'STALE_OR_MISSING',
    });
    if (avoid) avoidCandidates.push({ ...avoid, sector: inst.sector });

    // Hard Gates trước khi xét BUY / EARLY_RADAR (đồng bộ minMarketCoverage = 0.90 tránh lọc trắng oan ở 90-91%)
    if ((marketRegime.breadth?.coverage ?? 0) < (cfg.market.minMarketCoverage || 0.90)) continue;
    if (!inst.eligibleForBuy || !feat || !zones || !sd) continue;
    if (quote?.quality !== 'VALID') continue;

    const qualityAllowed = reqVerified
      ? (inst.qualityState === 'QUALITY_TIER_A' || inst.qualityState === 'QUALITY_PASS')
      : ['QUALITY_TIER_A', 'QUALITY_TIER_B', 'QUALITY_PASS'].includes(inst.qualityState);
    if (!qualityAllowed) continue;

    if (metaFlags.materialRisk || metaFlags.highRiskUpcomingEvent) continue;
    if (sm?.isForeignDumpVeto) continue;
    if (catEval?.verdict === 'NEGATIVE_CATALYST' || catEval?.verdict === 'SELL_THE_NEWS_TRAP') continue;
    if (marketRegime.regime === 'UNKNOWN') continue;
    if (marketRegime.regime === 'PANIC' && shockState?.type !== 'INTRADAY_BULL_SHOCK') continue;
    if (lotsBySym.has(sym)) continue;

    funnelCounters.eligibleCount++;

    const setups = evaluateStrategies({
      symbol: sym,
      sectorCode: inst.sectorCode,
      feature: feat,
      zones,
      supplyDemand: sd,
      marketRegime,
      sectorState,
      specialWatchEpisode: ep,
      shakeoutInfo: shk,
      orderbook: ob,
      shockState,
      catalystEval: catEval,
      quote,
      asOf,
    });
    if (setups.length === 0) continue;
    funnelCounters.strategyMatched++;

    const evaluatedSetups = [];
    for (const setup of setups) {
      if (setup.status === 'EARLY_RADAR') {
        earlyRadarCandidates.push({
          symbol: sym,
          sector: inst.sector,
          sectorCode: inst.sectorCode,
          qualityTier: inst.qualityTier || 'TIER_A',
          strategyId: setup.strategyId,
          strategyName: setup.name,
          stage: shk?.stage || 'UNKNOWN',
          shakeoutScore: setup.shakeoutScore ?? shk?.shakeoutScore ?? null,
          priceVnd: feat.currentPrice,
          ma9Vnd: feat.daily?.ma9 || null,
          vwapVnd: ob?.vwapVnd || feat.daily?.vwapVnd || null,
          changePct: feat.changePct,
          rs5: feat.rs5,
          upDownVolRatio8d: feat.daily?.upDownVolRatio8d ?? null,
          reboundFromLowPct: feat.daily?.reboundFromLowPct ?? 0,
          triggerLevel: setup.triggerLevel,
          invalidationLevel: setup.invalidationLevel,
          dnaTag: dna?.dnaTag || null,
          dnaTagVi: dna?.dnaTagVi || null,
          streakSessions: priorMemory ? (priorMemory.streakSessions + 1) : 1,
          continuityNote: priorMemory?.note || null,
          reasonCodes: setup.reasonCodes,
          priorityScore: (setup.shakeoutScore || 60) + (feat.rs5 > 0 ? 10 : 0) + ((feat.daily?.upDownVolRatio8d || 1) >= 1.5 ? 10 : 0) + (priorMemory?.continuityBonus || 0),
        });
        continue;
      }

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
      funnelCounters.planValid++;

      const agentOverlay = agentBridge
        ? agentBridge.computeAgentScoreOverlay({ regime: marketRegime.regime, strategyId: setup.strategyId, dna, priorMemory })
        : (() => {
            const fit = scoreDnaStrategyFit(dna, setup.strategyId);
            return { totalDelta: fit.delta, dnaDelta: fit.delta, dnaReason: fit.reason, knowledgeDelta: 0, continuityDelta: 0, isFirstBounceAfterDowntrend: false };
          })();

      const scored = scoreCandidate({
        setup,
        tradePlan: plan,
        marketRegime,
        sectorState,
        zones,
        supplyDemand: sd,
        smartMoney: sm,
        shakeoutInfo: shk,
        orderbook: ob,
        catalystEval: catEval,
        agentOverlay,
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
        shakeoutInfo: shk,
        orderbook: ob,
        feature: feat,
        scoreTotal: scored.total,
      });

      // V5.0 Anti-Flip-Flop: Nếu vừa trải qua chuỗi >= 4 phiên Stage 4 / Yếu -> không vội hô BUY phiên hồi đầu tiên (trừ S09 có Bull Shock!)
      const firstBounceGuard = agentOverlay.isFirstBounceAfterDowntrend && !(setup.strategyId === 'S09' && shockState?.type === 'INTRADAY_BULL_SHOCK');

      if (!firstBounceGuard && scored.total >= minScore && criteriaEval.criteriaPct >= minCriteriaPct) {
        funnelCounters.criteriaPassed++;
        const action = isSessionOpenContinuous
          ? 'BUY_ZONE'
          : (currentSessionHOSE === 'ATO' || currentSessionHOSE === 'LUNCH_BREAK' ? 'WATCH' : 'NEXT_SESSION_WATCH');

        const confidence = (criteriaEval.criteriaPct >= 90 && scored.total >= 82 && (feat.m15 || ob?.aboveVwap))
          ? 'HIGH'
          : (criteriaEval.criteriaPct >= 80 && scored.total >= 74 ? 'MEDIUM' : 'LOW');

        evaluatedSetups.push({
          symbol: sym,
          sector: inst.sector,
          sectorCode: inst.sectorCode,
          riskCluster: inst.riskCluster,
          exchange: inst.exchange,
          qualityTier: inst.qualityTier || 'TIER_A',
          stage: shk?.stage || 'UNKNOWN',
          action,
          strategyId: setup.strategyId,
          strategyName: setup.name,
          isReversal: !!setup.isReversal,
          isEarlyProactive: !!setup.isEarlyProactive,
          isIntradayReversal: !!setup.isIntradayReversal,
          trancheMode: setup.trancheMode || null,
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
          catalystVerdict: catEval?.verdict || null,
          dnaTag: dna?.dnaTag || null,
          dnaTagVi: dna?.dnaTagVi || null,
          agentOverlay,
          streakSessions: priorMemory ? (priorMemory.streakSessions + 1) : 1,
          continuityNote: priorMemory?.note || null,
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
      } else if (scored.total >= cfg.strategies.watchScoreMin || firstBounceGuard) {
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
          dnaTagVi: dna?.dnaTagVi || null,
          continuityNote: priorMemory?.note || null,
          reasonCodes: [
            ...setup.reasonCodes,
            firstBounceGuard ? 'FIRST_BOUNCE_AFTER_DOWNTREND_WAIT_CONFIRM' : `SCORE_BELOW_${minScore}`,
          ],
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

  // 6. Xếp hạng & Phân bổ Vốn/Rủi ro đồng thời (có Two-Tranche Sizing V4.0)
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

  // Lọc trùng Early Radar (không lặp các mã đã vào BUY)
  const approvedSet = new Set(approvedBuys.map(b => b.symbol));
  const dedupEarlyMap = new Map();
  for (const er of earlyRadarCandidates) {
    if (approvedSet.has(er.symbol)) continue;
    const prev = dedupEarlyMap.get(er.symbol);
    if (!prev || er.priorityScore > prev.priorityScore) dedupEarlyMap.set(er.symbol, er);
  }
  const earlyRadarList = Array.from(dedupEarlyMap.values())
    .sort((a, b) => b.priorityScore - a.priorityScore)
    .slice(0, cfg.notifications.topEarlyRadar || 6);

  specialWatchList.sort((a, b) => {
    const order = { B5_CONFIRMED: 5, B4_RECLAIM: 4, B3_STABILIZING: 3, B2_CLIMAX_OR_SPRING: 2, B1_OVERSOLD_WATCH: 1 };
    return (order[b.state] || 0) - (order[a.state] || 0) || ((b.exhaustionScore || 0) - (a.exhaustionScore || 0));
  });

  avoidCandidates.sort((a, b) => (b.severity - a.severity) || (b.medianValue20Bil - a.medianValue20Bil));

  // 7. V5.1 Top 10 Xếp Hạng CP Trading T+ Theo Mức Độ (S / A / B / C / D / F) — Tách bạch hoàn toàn với buySignals
  const tplusRanking = buildTop10TPlusRanking({
    allInstruments,
    featuresMap,
    zonesMap,
    sdMap,
    smartMoneyMap,
    orderbookMap,
    shakeoutMap,
    catalystEvalMap,
    dnaMap,
    priorMemoryMap,
    sectorRotationMap: sectorRotation.sectorMap,
    specialWatchMap: nextSpecialEpisodes,
    quotesBySymbol,
    metadataBySymbol,
    marketRegime,
    approvedBuys,
    earlyRadarList,
    watchList: topWatch,
    heldSymbols: new Set(lotsBySym.keys()),
    funnelCounters,
    topN: cfg.notifications.topTPlusRanked || 10,
    maxPerSector: cfg.notifications.maxTop10PerSector || 3,
  });

  // 8. V6.0 Tri-Tier: Tầng 2 (Trung hạn Định giá rẻ) & Tầng 3A/3B (Bắt đáy sớm Buffett + List chuẩn bị bắt đáy)
  const mediumTermEval = evaluateMediumTermCandidates({
    allInstruments,
    featuresMap,
    smartMoneyMap,
    catalystEvalMap,
    quotesBySymbol,
    metadataBySymbol,
    topN: cfg.triTierMorning?.topMediumTermDisplayCount || 5,
    maxPerSector: 2,
  });

  const bottomEval = evaluateContrarianBottomFishing({
    allInstruments,
    featuresMap,
    smartMoneyMap,
    orderbookMap,
    catalystEvalMap,
    quotesBySymbol,
    metadataBySymbol,
    topActiveN: cfg.triTierMorning?.topActiveBottomDisplayCount || 6,
    topPrepareN: cfg.triTierMorning?.topPrepareBottomDisplayCount || 6,
    maxPerSector: 3,
  });

  const overallAction = approvedBuys.length > 0
    ? (isSessionOpenContinuous ? 'BUY_OPPORTUNITIES' : 'NEXT_SESSION_PREP')
    : (earlyRadarList.length > 0 ? 'EARLY_RADAR_WATCH' : 'NO_TRADE');

  const pipelineResult = {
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
    top10TPlus: tplusRanking.top10,
    tplusGradeCounts: tplusRanking.gradeCounts,
    opportunityFunnel: tplusRanking.opportunityFunnel,
    mediumTermPicks: mediumTermEval.mediumTermPicks,
    activeBottomList: bottomEval.activeBottomList,
    prepareBottomList: bottomEval.prepareBottomList,
    excludedBottomSamples: bottomEval.excludedWeakSamples,
    triTierCounts: {
      tplusCount: tplusRanking.top10.length,
      mediumTermTotal: mediumTermEval.allQualifiedCount,
      activeBottomTotal: bottomEval.allActiveCount,
      prepareBottomTotal: bottomEval.allPrepareCount,
    },
    earlyRadarList,
    watchList: topWatch,
    specialWatchList: specialWatchList.slice(0, cfg.notifications.topSpecialWatch),
    avoidList: avoidCandidates.slice(0, cfg.notifications.topAvoid),
    agentTransitions: null,
    agentMaturedToday: 0,
    nextStateUpdates: {
      marketRegime,
      specialWatchBySymbol: nextSpecialEpisodes,
      supplyDemandBySymbol: nextSupplyDemandState,
    },
  };

  // V5.0: Cập nhật Trí nhớ đa phiên, đáo hạn tự học T+5 và sinh nhật ký chuyển trạng thái AI Agent
  if (agentBridge && commitAgentMemory) {
    const agentSync = agentBridge.onPipelineCompleted({
      result: pipelineResult,
      featuresMap,
      shakeoutMap,
      dnaMap,
      quotesBySymbol,
      asOf,
    });
    pipelineResult.agentTransitions = agentSync.transitions;
    pipelineResult.agentMaturedToday = agentSync.maturedToday;
  }

  return pipelineResult;
}

module.exports = { runDecisionPipeline, scoreCandidate, evaluateBuyCriteria };
