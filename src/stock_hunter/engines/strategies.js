/**
 * AI STOCK HUNTER V4.0 - Strategy Library (S01 - S10)
 * Giữ nguyên S01-S07 (V3.1) và bổ sung Bộ 3 Chiến Lược Phát Hiện Sớm Bám MA9 (ATR-Normalized, Zero Hardcoded %):
 * - S08: Undercut & Rally / Bear-Trap Fast Reclaim (Weinstein Stage 2/1 + Wyckoff Shakeout + O'Neil U&R)
 * - S09: Intraday Reversal Surge (Rút chân >= 1.05*ATR + VWAP Reclaim + 15m Hold + Shock/Catalyst Confluence)
 * - S10: MA9 Quiet Accumulation / Pocket Pivot Pre-Breakout (Cầu mạnh / Cung ít bám MA9 hướng lên + EARLY_RADAR)
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { toVnComponents, sessionAt } = require('../core/calendar');

function evaluateStrategies({
  symbol,
  sectorCode = null,
  feature,
  zones,
  supplyDemand,
  marketRegime,
  sectorState,
  specialWatchEpisode = null,
  shakeoutInfo = null,
  orderbook = null,
  shockState = null,
  catalystEval = null,
  quote = null,
  asOf = new Date(),
}) {
  const candidates = [];
  if (!feature || !feature.daily || !zones || !supplyDemand || !marketRegime) {
    return candidates;
  }

  const cfg = STOCK_HUNTER_CONFIG;
  const cfgP = cfg.proactive || {};
  const d = feature.daily;
  const price = feature.currentPrice;
  const curBar = d.currentBar;
  const curM = d.currentMetrics;
  const ma9 = d.ma9;
  const ma20 = d.ma20;
  const ma50 = d.ma50;
  const atrD = d.atr14Prior || d.atr14 || (price * 0.025);
  const atrPct = d.atr14Pct || (price > 0 ? (atrD / price) * 100 : 2.5);
  const cues = supplyDemand.cues || [];
  const regime = marketRegime.regime;
  const liqLabel = marketRegime.liquidityLabel;
  const stage = shakeoutInfo?.stage || 'UNKNOWN';

  const vn = toVnComponents(asOf);
  const currentSession = sessionAt(asOf, 'HOSE');
  const isEarlyMorningNoise = currentSession === 'CONTINUOUS_AM' && vn.hhmm < (cfg.market.earlyNoChaseBeforeHhmm || 945);
  const isMorningSession = currentSession === 'CONTINUOUS_AM' || currentSession === 'ATO';
  const macroFlags = marketRegime.macroContext?.flags || [];
  const isMacroRiskOff = macroFlags.includes('MACRO_RISK_OFF');
  const isTechHeadwind = macroFlags.includes('TECH_HEADWIND') && sectorCode === 'TECH';

  const nearCeiling = Boolean(quote?.ceilingVnd && price >= quote.ceilingVnd * 0.992);
  const overextendedFromOpen = Boolean(curBar?.open && (price - curBar.open) > atrD * (cfgP.maxChaseAtrFromOpen || 1.9));
  const aboveVwap = orderbook?.available ? orderbook.aboveVwap : (d.vwapVnd ? price >= d.vwapVnd * 0.998 : true);
  const isSellTheNews = catalystEval?.verdict === 'SELL_THE_NEWS_TRAP';
  const isBearShockLocked = shockState?.bearShockLockActive === true;

  const isUptrendDaily =
    zones.structure === 'HH_HL' &&
    ma20 && price >= ma20 * 0.985 &&
    (d.ma20SlopePct === null || d.ma20SlopePct > 0);

  const isDowntrendDaily = zones.structure === 'LH_LL' || (ma20 && ma50 && price < ma20 && ma20 < ma50);

  // ── S01: TREND PULLBACK / TEST CUNG TRONG XU HƯỚNG TĂNG ──
  const s01RangeGuard = regime !== 'RANGE_WIDE' || (stage === 'STAGE_2_ADVANCE' && (feature.rs5 ?? 0) > 0 && aboveVwap);
  if (
    isUptrendDaily &&
    !isDowntrendDaily &&
    ['UPTREND_STRONG', 'UPTREND_WEAK', 'RECOVERY', 'RANGE_WIDE'].includes(regime) &&
    s01RangeGuard &&
    ma20
  ) {
    const distToSupport = zones.nearestSupport
      ? Math.abs(price - zones.nearestSupport.center) / price
      : Math.abs(price - ma20) / price;
    const nearSupportOrMA20 = distToSupport <= 0.035 || (curBar && curBar.low <= ma20 * 1.015);
    const hasSupplyTest = cues.includes('SUCCESSFUL_SUPPLY_TEST') || cues.includes('HEALTHY_PULLBACK_LOW_VOL');
    const hasDemandTrigger = supplyDemand.state === 'DEMAND_CONFIRMED' || supplyDemand.state === 'DEMAND_CANDIDATE';
    const goodClv = (curM?.clv ?? 0) >= 0.58;
    const s01Count = [nearSupportOrMA20, hasSupplyTest, hasDemandTrigger, goodClv].filter(Boolean).length;

    if (nearSupportOrMA20 && (s01Count >= 3 || (hasSupplyTest && hasDemandTrigger && goodClv))) {
      const invalidationLevel = Math.min(
        zones.nearestSupport?.low || ma20 * 0.98,
        curBar?.low || price * 0.97
      );
      candidates.push({
        strategyId: 'S01',
        name: 'Trend Pullback (Test Cung)',
        status: 'CONFIRMED',
        triggerLevel: price,
        invalidationLevel,
        reasonCodes: ['DAILY_HH_HL', 'NEAR_SUPPORT_OR_MA20', ...cues.filter(c => c.includes('SUPPLY_TEST') || c.includes('DEMAND') || c.includes('PULLBACK'))],
      });
    } else if (nearSupportOrMA20 && cues.includes('HEALTHY_PULLBACK_LOW_VOL')) {
      candidates.push({
        strategyId: 'S01',
        name: 'Trend Pullback (Chờ xác nhận)',
        status: 'WATCH',
        triggerLevel: curBar?.high || price,
        invalidationLevel: ma20 * 0.97,
        reasonCodes: ['PULLBACK_LOW_VOL_WAIT_RECLAIM'],
      });
    }
  }

  // ── S02: BREAKOUT CÓ CẦU XÁC NHẬN ──
  const priorHigh15 = d.closedBars.length >= 15
    ? Math.max(...d.closedBars.slice(-15).map(b => b.high))
    : d.high20D;
  const isLeaderInWideRange = regime === 'RANGE_WIDE' && (feature.rs20 ?? 0) >= 3.0 && ma20 && ma50 && price > ma20 && ma20 >= ma50;
  if (
    priorHigh15 &&
    (['UPTREND_STRONG', 'UPTREND_WEAK', 'RECOVERY'].includes(regime) || isLeaderInWideRange) &&
    sectorState?.state !== 'DISTRIBUTION_RISK' &&
    !isDowntrendDaily
  ) {
    const brokeOut = price > priorHigh15;
    const goodClose = (curM?.clv ?? 0) >= 0.68 && (curM?.upperWickRatio ?? 1) <= 0.32;
    const acceptableClose = (curM?.clv ?? 0) >= 0.55 && (curM?.upperWickRatio ?? 1) <= 0.40;
    const volConfirmed = (d.rvolPartial ?? 0) >= 1.4 || (feature.m15?.rvol15 ?? 0) >= 1.5;
    const volModerate = (d.rvolPartial ?? 0) >= 1.15 || (feature.m15?.rvol15 ?? 0) >= 1.25;
    const tooFarFromBase = (price - priorHigh15) > atrD * cfg.strategies.maxEntryChaseAtr;

    if (brokeOut && volConfirmed && acceptableClose) {
      if (liqLabel === 'LOW' || liqLabel === 'DRY' || regime === 'UPTREND_WEAK' || regime === 'RANGE_WIDE') {
        candidates.push({
          strategyId: 'S02',
          name: 'Breakout (Chờ Retest do TT thanh khoản yếu / sideway)',
          status: 'WATCH',
          triggerLevel: priorHigh15,
          invalidationLevel: priorHigh15 * 0.97,
          reasonCodes: ['BREAKOUT_WEAK_LIQ_WAIT_RETEST'],
        });
      } else if (isMacroRiskOff && isMorningSession) {
        candidates.push({
          strategyId: 'S02',
          name: 'Breakout (Thận trọng Macro Risk-Off sáng)',
          status: 'WATCH',
          triggerLevel: priorHigh15,
          invalidationLevel: priorHigh15 * 0.97,
          reasonCodes: ['MACRO_RISK_OFF_MORNING_GUARD'],
        });
      } else if (tooFarFromBase) {
        candidates.push({
          strategyId: 'S02',
          name: 'Breakout (Đã chạy xa nền - Không đuổi)',
          status: 'WATCH',
          triggerLevel: priorHigh15,
          invalidationLevel: priorHigh15 * 0.97,
          reasonCodes: ['BREAKOUT_OVEREXTENDED_NO_CHASE'],
        });
      } else if (goodClose) {
        candidates.push({
          strategyId: 'S02',
          name: 'Breakout Xác Nhận Cầu',
          status: 'CONFIRMED',
          triggerLevel: priorHigh15,
          invalidationLevel: Math.min(priorHigh15 - atrD * 0.6, curBar?.low || priorHigh15 * 0.97),
          reasonCodes: ['BREAK_15D_HIGH', 'CLV_STRONG', 'RVOL_CONFIRMED'],
        });
      } else {
        candidates.push({
          strategyId: 'S02',
          name: 'Breakout (Chờ đóng nến khỏe hơn)',
          status: 'WATCH',
          triggerLevel: priorHigh15,
          invalidationLevel: priorHigh15 * 0.97,
          reasonCodes: ['BREAK_15D_HIGH', 'RVOL_CONFIRMED'],
        });
      }
    } else if (brokeOut && goodClose && volModerate && !volConfirmed) {
      candidates.push({
        strategyId: 'S02',
        name: 'Breakout (Thiếu Volume xác nhận)',
        status: 'WATCH',
        triggerLevel: priorHigh15,
        invalidationLevel: priorHigh15 * 0.97,
        reasonCodes: ['BREAK_15D_HIGH', 'WAIT_VOLUME_CONFIRM'],
      });
    }
  }

  // ── S03: BREAKOUT RETEST ──
  if (d.closedBars.length >= 20 && !isDowntrendDaily && ['UPTREND_STRONG', 'UPTREND_WEAK', 'RECOVERY', 'RANGE_WIDE'].includes(regime)) {
    const baseWindow = d.closedBars.slice(-20, -5);
    const recent5 = d.closedBars.slice(-5);
    if (baseWindow.length >= 10) {
      const oldResistance = Math.max(...baseWindow.map(b => b.high));
      const didBreakRecently = recent5.some(b => b.close > oldResistance * 1.005);
      const isRetestingZone =
        curBar &&
        curBar.low <= oldResistance * 1.015 &&
        price >= oldResistance * 0.992 &&
        (price - oldResistance) <= atrD * 0.6;
      const demandBack = supplyDemand.state === 'DEMAND_CONFIRMED' || supplyDemand.state === 'DEMAND_CANDIDATE';

      if (didBreakRecently && isRetestingZone && demandBack && (curM?.clv ?? 0) >= 0.60) {
        candidates.push({
          strategyId: 'S03',
          name: 'Breakout Retest',
          status: 'CONFIRMED',
          triggerLevel: oldResistance,
          invalidationLevel: Math.min(oldResistance * 0.98, curBar.low),
          reasonCodes: ['RETEST_OLD_RESISTANCE', 'DEMAND_RECLAIM'],
        });
      }
    }
  }

  // ── S04: WIDE RANGE REBOUND (MUA BIÊN DƯỚI — LỌC STAGE 4 & RS5) ──
  if (
    ['RANGE_WIDE', 'UPTREND_WEAK', 'UPTREND_STRONG'].includes(regime) &&
    stage !== 'STAGE_4_MARKDOWN' &&
    (feature.rs5 ?? 0) >= 0 &&
    aboveVwap &&
    (d.rvolPartial ?? 0) >= 1.15 &&
    (zones.structure === 'RANGE' || zones.structure === 'TRANSITION') &&
    zones.nearestSupport && zones.nearestResistance &&
    (feature.rs20 === null || feature.rs20 >= 0) &&
    (!ma50 || price >= ma50 * 0.98)
  ) {
    const rangeLow = zones.nearestSupport.center;
    const rangeHigh = zones.nearestResistance.center;
    const rangeWidthPct = rangeLow > 0 ? (rangeHigh - rangeLow) / rangeLow : 0;
    const posInRange = rangeHigh > rangeLow ? (price - rangeLow) / (rangeHigh - rangeLow) : 0.5;
    const hasDemand = supplyDemand.state === 'DEMAND_CONFIRMED' || supplyDemand.state === 'DEMAND_CANDIDATE';

    if (rangeWidthPct >= 0.06 && posInRange >= -0.05 && posInRange <= 0.35 && hasDemand && (curM?.clv ?? 0) >= 0.60) {
      candidates.push({
        strategyId: 'S04',
        name: 'Wide Range Rebound (Biên Dưới)',
        status: 'CONFIRMED',
        triggerLevel: rangeLow,
        invalidationLevel: Math.min(zones.nearestSupport.low, curBar?.low || rangeLow * 0.97),
        reasonCodes: ['LOWER_RANGE_ZONE', 'DEMAND_CONFIRMATION'],
      });
    }
  }

  // ── S05: CONFIRMED REVERSAL (SĂN ĐÁY ĐÃ XÁC NHẬN B5) ──
  if (
    specialWatchEpisode &&
    specialWatchEpisode.state === 'B5_CONFIRMED' &&
    regime !== 'PANIC' &&
    regime !== 'UNKNOWN' &&
    sectorState?.state !== 'DISTRIBUTION_RISK'
  ) {
    candidates.push({
      strategyId: 'S05',
      name: 'Confirmed Reversal (Đáy 2 B5)',
      status: cfg.strategies.reversalLiveEnabled ? 'CONFIRMED' : 'RESEARCH_ONLY',
      isReversal: true,
      triggerLevel: specialWatchEpisode.reclaimLevel || price,
      invalidationLevel: specialWatchEpisode.climaxLow || (price * 0.96),
      reasonCodes: ['SPECIAL_WATCH_B5_CONFIRMED', 'HIGHER_LOW_RECLAIM'],
    });
  }

  // ── S06: SPRING / FAILED BREAKDOWN RECLAIM ──
  const s06RangeOk = regime !== 'RANGE_WIDE' || (stage !== 'STAGE_4_MARKDOWN' && (feature.rs5 ?? 0) > 0 && aboveVwap && (d.rvolPartial ?? 0) >= 1.15);
  if (
    cues.includes('FAILED_BREAKDOWN_SPRING') &&
    zones.nearestSupport &&
    regime !== 'PANIC' &&
    regime !== 'UNKNOWN' &&
    s06RangeOk &&
    (specialWatchEpisode?.state === 'B5_CONFIRMED' || !isDowntrendDaily)
  ) {
    const isBottomSpring = isDowntrendDaily || (d.rsi14 !== null && d.rsi14 <= 38);
    const allowed = !isBottomSpring || specialWatchEpisode?.state === 'B5_CONFIRMED';
    if (allowed) {
      const s06Status = isBottomSpring
        ? (cfg.strategies.reversalLiveEnabled ? 'CONFIRMED' : 'RESEARCH_ONLY')
        : 'CONFIRMED';
      candidates.push({
        strategyId: 'S06',
        name: isBottomSpring ? 'Spring Reclaim (Đáy)' : 'Spring Reclaim (Rũ Nền Uptrend)',
        status: s06Status,
        isReversal: isBottomSpring,
        triggerLevel: zones.nearestSupport.low,
        invalidationLevel: curBar?.low || zones.nearestSupport.low * 0.97,
        reasonCodes: ['FAILED_BREAKDOWN_SPRING', 'RECLAIM_SUPPORT'],
      });
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // V4.0 PROACTIVE STRATEGIES: S08, S09, S10 (MA9 & ATR-NORMALIZED)
  // ═══════════════════════════════════════════════════════════════

  // ── S08: UNDERCUT & RALLY / BEAR-TRAP FAST RECLAIM (Weinstein + Wyckoff + O'Neil U&R) ──
  // 100% theo data hiện tại (Stage 2 / Stage 1 turnaround, KHÔNG chạy trên Stage 4 Markdown cắm đầu)
  if (
    shakeoutInfo &&
    shakeoutInfo.hasDropEvent &&
    stage !== 'STAGE_4_MARKDOWN' &&
    regime !== 'UNKNOWN' &&
    !isSellTheNews &&
    !isBearShockLocked &&
    ma9
  ) {
    const dropEv = shakeoutInfo.dropEvent;
    const goodBar = (curM?.clv ?? 0) >= 0.65 && (curM?.upperWickRatio ?? 1) <= 0.25;
    const volOk = (d.rvolPartial ?? 0) >= 0.90 || (feature.m15?.rvol15 ?? 0) >= 1.30 || dropEv.hadStrongWickAbsorption;
    const rsOk = (feature.rs5 ?? 0) >= -0.3;

    if (
      shakeoutInfo.verdict === 'CONFIRMED_SHAKEOUT_RECLAIM' &&
      goodBar &&
      aboveVwap &&
      volOk &&
      rsOk &&
      !nearCeiling &&
      !overextendedFromOpen &&
      (regime !== 'PANIC' || shockState?.type === 'INTRADAY_BULL_SHOCK')
    ) {
      // O'Neil / Minervini U&R Stop: bám đáy nến reclaim hoặc MA9 - 0.85*ATR (không đặt quá xa tận râu rũ -10%)
      const reclaimStopAnchor = Math.min(curBar?.low || price * 0.97, ma9 - atrD * 0.85);
      const invalidationLevel = Math.max(dropEv.low, reclaimStopAnchor);
      candidates.push({
        strategyId: 'S08',
        name: 'Undercut & Rally (Rũ Gãy Lấy Lại MA9)',
        status: 'CONFIRMED',
        isEarlyProactive: true,
        trancheMode: ['RANGE_WIDE', 'UPTREND_WEAK', 'DOWNTREND'].includes(regime) ? 'TWO_TRANCHE_50' : 'FULL_OR_TRANCHE',
        triggerLevel: ma9,
        invalidationLevel,
        shakeoutScore: shakeoutInfo.shakeoutScore,
        reasonCodes: ['UNDERCUT_RALLY_MA9_RECLAIM', 'SHAKEOUT_ABSORPTION', ...(dropEv.undercutPriorLow ? ['ONEIL_UNDERCUT_LOW'] : []), 'ABOVE_VWAP'],
      });
    } else if (shakeoutInfo.verdict === 'SHAKEOUT_PROBATION' && shakeoutInfo.holdingAboveDropLow) {
      candidates.push({
        strategyId: 'S08',
        name: 'Theo Dõi Lấy Lại MA9 Sau Cú Rũ (Squat Watch)',
        status: 'EARLY_RADAR',
        isEarlyProactive: true,
        triggerLevel: ma9,
        invalidationLevel: dropEv.low,
        shakeoutScore: shakeoutInfo.shakeoutScore,
        reasonCodes: ['SHAKEOUT_PROBATION_WAIT_MA9', ...(dropEv.hadStrongWickAbsorption ? ['SHAKEOUT_WICK_ABSORPTION'] : [])],
      });
    }
  }

  // ── S09: INTRADAY REVERSAL SURGE (Rút chân đảo chiều mạnh trong ngày / Sốc tin tức) ──
  if (
    !isSellTheNews &&
    !isBearShockLocked &&
    !orderbook?.isFakeBidSpoof &&
    !nearCeiling &&
    !overextendedFromOpen &&
    regime !== 'UNKNOWN'
  ) {
    const minReboundPct = Math.max(1.6, atrPct * (cfgP.reboundAtrMult || 1.05));
    const hasStrongRebound = (d.reboundFromLowPct ?? 0) >= minReboundPct || (d.reboundAtrMultiple ?? 0) >= (cfgP.reboundAtrMult || 1.05);
    const strongClose = (curM?.clv ?? 0) >= 0.72 && (curM?.upperWickRatio ?? 1) <= 0.22;
    const volSurge = (d.rvolPartial ?? 0) >= 1.30 || (feature.m15?.rvol15 ?? 0) >= 1.45;
    const vwapConfirmed = orderbook?.available ? (orderbook.aboveVwap && (orderbook.vwapReclaim || (d.priceVsVwapPct ?? 0) >= 0.15)) : aboveVwap;

    // Kiểm tra 15m (nếu có) không phải giật 1 nến ảo: giữ trên EMA5_15m hoặc 2 nến gần giữ trên đáy rút chân
    let m15HoldOk = true;
    if (feature.m15 && Array.isArray(feature.m15.closedBars) && feature.m15.closedBars.length >= 2) {
      const bLast = feature.m15.closedBars[feature.m15.closedBars.length - 1];
      const bPrev = feature.m15.closedBars[feature.m15.closedBars.length - 2];
      const midRebound = ((curBar?.low || price) + price) / 2;
      m15HoldOk = bLast.close >= (feature.m15.ema5 || midRebound) && bLast.low >= Math.min(bPrev.low, midRebound) * 0.995;
    }

    const hasBullShock = shockState?.type === 'INTRADAY_BULL_SHOCK';
    const hasBullCatalyst = catalystEval?.verdict === 'CONFIRMED_BULL_CATALYST';
    const hasTrendReclaim = ['STAGE_2_ADVANCE', 'STAGE_1_BASE_OR_TURN'].includes(stage) && ma9 && price >= ma9 && (feature.rs5 ?? 0) > 0;
    const hasConfluence = hasBullShock || hasBullCatalyst || hasTrendReclaim;
    const allowedOnStage = stage !== 'STAGE_4_MARKDOWN' || (hasBullShock && ma9 && price >= ma9);

    if (hasStrongRebound && strongClose && volSurge && vwapConfirmed && m15HoldOk && hasConfluence && allowedOnStage) {
      const invalidationLevel = Math.max(
        curBar?.low || price * 0.96,
        (d.vwapVnd ? d.vwapVnd - atrD * 0.65 : price * 0.96)
      );
      candidates.push({
        strategyId: 'S09',
        name: 'Intraday Reversal Surge (Rút Chân Đảo Chiều Thật)',
        status: 'CONFIRMED',
        isEarlyProactive: true,
        isIntradayReversal: true,
        trancheMode: 'TWO_TRANCHE_50',
        triggerLevel: d.vwapVnd || price,
        invalidationLevel,
        reasonCodes: [
          'INTRADAY_ATR_REBOUND',
          'VWAP_RECLAIM_CONFIRMED',
          ...(hasBullShock ? ['MARKET_INTRADAY_BULL_SHOCK'] : []),
          ...(hasBullCatalyst ? ['CONFIRMED_BULL_CATALYST'] : []),
          ...(d.redToGreenFlip ? ['RED_TO_GREEN_FLIP'] : []),
        ],
      });
    } else if (hasStrongRebound && vwapConfirmed && strongClose && allowedOnStage && !hasConfluence) {
      candidates.push({
        strategyId: 'S09',
        name: 'Đang Rút Chân Vượt VWAP (Chờ Xác Nhận)',
        status: 'EARLY_RADAR',
        isEarlyProactive: true,
        triggerLevel: d.vwapVnd || price,
        invalidationLevel: curBar?.low || price * 0.96,
        reasonCodes: ['INTRADAY_ATR_REBOUND', 'VWAP_RECLAIM_CONFIRMED'],
      });
    }
  }

  // ── S10: MA9 QUIET ACCUMULATION / POCKET PIVOT PRE-BREAKOUT (Cầu mạnh, Cung ít bám MA9) ──
  if (
    ['STAGE_2_ADVANCE', 'STAGE_1_BASE_OR_TURN'].includes(stage) &&
    ma9 && ma20 &&
    regime !== 'PANIC' &&
    regime !== 'UNKNOWN' &&
    !isSellTheNews &&
    !isBearShockLocked &&
    !nearCeiling &&
    !overextendedFromOpen
  ) {
    const ma9Up = (d.ma9SlopePct ?? 0) > 0.03 && ma9 >= ma20 * 0.985;
    const inMa9Band = d.distMA9Atr !== null &&
      d.distMA9Atr >= (cfgP.ma9BandLowerAtr ?? -0.35) &&
      d.distMA9Atr <= (cfgP.ma9BandUpperAtr ?? 1.0);

    const last3Closed = d.closedBars.slice(-3);
    const prior5Closed = d.closedBars.slice(-8, -3);
    const raisingLows = last3Closed.length >= 2 && prior5Closed.length >= 3
      ? Math.min(...last3Closed.map(b => b.low)) >= Math.min(...prior5Closed.map(b => b.low)) * 0.992
      : true;

    const strongUpDownVol = (d.upDownVolRatio8d ?? 0) >= (cfgP.upDownVolRatioMin || 1.35);
    const tightVcp = (d.vcpContractionRatio !== null && d.vcpContractionRatio <= (cfgP.vcpContractionMaxRatio || 0.85)) ||
      (d.rangeContractionRatio !== null && d.rangeContractionRatio <= 0.82);
    const hasDryPullback = d.medianVol20 > 0 && d.closedBars.slice(-5).some(b => b.volume <= d.medianVol20 * 0.80);
    const rs5Positive = (feature.rs5 ?? 0) >= 0;

    if (ma9Up && inMa9Band && raisingLows && strongUpDownVol && (tightVcp || hasDryPullback) && rs5Positive) {
      const pocketPivotVol = (d.maxDownVol10d > 0 && (d.projectedDayVol || 0) > d.maxDownVol10d) ||
        (feature.m15?.rvol15 ?? 0) >= 1.45 ||
        (d.rvolPartial ?? 0) >= 1.25;
      const greenConfirm = (curM?.returnPct ?? 0) >= 0.6 && (curM?.clv ?? 0) >= 0.65 && (curM?.upperWickRatio ?? 1) <= 0.28;

      if (pocketPivotVol && greenConfirm && aboveVwap) {
        const recentBaseLow = Math.min(...last3Closed.map(b => b.low), curBar?.low || price);
        candidates.push({
          strategyId: 'S10',
          name: 'MA9 Quiet Accumulation (Pocket Pivot Sớm)',
          status: 'CONFIRMED',
          isEarlyProactive: true,
          trancheMode: ['RANGE_WIDE', 'UPTREND_WEAK', 'DOWNTREND'].includes(regime) ? 'TWO_TRANCHE_50' : 'FULL_OR_TRANCHE',
          triggerLevel: ma9,
          invalidationLevel: Math.min(recentBaseLow, ma9 - atrD * 0.5),
          reasonCodes: ['MA9_SLOPE_UP_BASE', 'UP_DOWN_VOL_STRONG', 'POCKET_PIVOT_PRE_BREAKOUT', ...(tightVcp ? ['VCP_MINI_CONTRACTION'] : [])],
        });
      } else {
        candidates.push({
          strategyId: 'S10',
          name: 'Tích Lũy Bám MA9 — Cầu Mạnh Cung Ít (Sắp Nổ)',
          status: 'EARLY_RADAR',
          isEarlyProactive: true,
          triggerLevel: ma9,
          invalidationLevel: ma9 - atrD * 0.6,
          reasonCodes: ['MA9_QUIET_BASE_READY', 'UP_DOWN_VOL_STRONG', ...(tightVcp ? ['VCP_MINI_CONTRACTION'] : [])],
        });
      }
    }
  }

  // ── S07: COMPRESSION (NỀN HẸP - CHỈ WATCH) ──
  if (candidates.length === 0 && d.closedBars.length >= 10 && !isDowntrendDaily && atrD > 0) {
    const last5 = d.closedBars.slice(-5);
    const avgRange5 = last5.reduce((s, b) => s + (b.high - b.low), 0) / last5.length;
    const avgVol5 = last5.reduce((s, b) => s + b.volume, 0) / last5.length;
    if (avgRange5 <= atrD * 0.72 && (!d.medianVol20 || avgVol5 <= d.medianVol20 * 0.85)) {
      candidates.push({
        strategyId: 'S07',
        name: 'Compression (Nền Siết Chặt - Chờ Break)',
        status: 'WATCH',
        triggerLevel: Math.max(...last5.map(b => b.high)),
        invalidationLevel: Math.min(...last5.map(b => b.low)),
        reasonCodes: ['VOLATILITY_COMPRESSION', 'LOW_VOLUME_BASE'],
      });
    }
  }

  // ── GUARDS: 09:30 Early-Session No-Chase (ngoại lệ duy nhất: S09 khi có Shock toàn sàn!) & US Big Tech Headwind ──
  for (const c of candidates) {
    const exemptShockReversal = c.strategyId === 'S09' && shockState?.type === 'INTRADAY_BULL_SHOCK';
    if (c.status === 'CONFIRMED' && isEarlyMorningNoise && !exemptShockReversal) {
      c.status = 'WATCH';
      c.reasonCodes = [...(c.reasonCodes || []), 'EARLY_SESSION_NOISE_GUARD'];
    } else if (c.status === 'CONFIRMED' && isTechHeadwind && isMorningSession && !exemptShockReversal) {
      c.status = 'WATCH';
      c.reasonCodes = [...(c.reasonCodes || []), 'US_BIG_TECH_HEADWIND'];
    }
  }

  return candidates;
}

module.exports = { evaluateStrategies };
