/**
 * AI STOCK HUNTER V3.0 - Portfolio Risk & Tiered Sizing Engine
 * Nâng cấp V3.0 (Fix P0-06):
 * - Tiered Risk Sizing theo quy mô vốn (NAV <= 100tr tối ưu cho lô 100 cp VN30: risk 1.0%, 3 vị thế, cap 40%)
 * - Tier B symbol cap thận trọng hơn (25% NAV)
 * - Hỗ trợ `ADVISORY_MIN_LOT_100` cho mã điểm >= 85 khi rủi ro 1 lô <= 1.25% NAV
 * - Giảm 50% size khi Phái sinh VN30F phát cờ `DERIV_LEAD_DOWN_RISK`
 * - Tính PnL ròng chuẩn xác sau phí mua/bán + thuế bán 0.1%
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { getInstrumentMeta } = require('../config/universeSeed');

function calculateNetPnL({
  buyPriceVnd,
  sellPriceVnd,
  qty,
  buyFeeRate = STOCK_HUNTER_CONFIG.risk.buyFeeRate,
  sellFeeRate = STOCK_HUNTER_CONFIG.risk.sellFeeRate,
  sellTaxRate = STOCK_HUNTER_CONFIG.risk.sellTaxRate,
}) {
  const buyGross = qty * buyPriceVnd;
  const buyFee = Math.round(buyGross * buyFeeRate);
  const buyTotalCash = buyGross + buyFee;

  const sellGross = qty * sellPriceVnd;
  const sellFee = Math.round(sellGross * sellFeeRate);
  const sellTax = Math.round(sellGross * sellTaxRate); // Thuế bán 0.1% thu cả khi lỗ
  const sellNetCash = sellGross - sellFee - sellTax;

  const netPnlVnd = sellNetCash - buyTotalCash;
  const netPnlPct = buyTotalCash > 0 ? parseFloat(((netPnlVnd / buyTotalCash) * 100).toFixed(2)) : 0;

  return {
    buyGross,
    buyFee,
    buyTotalCash,
    sellGross,
    sellFee,
    sellTax,
    sellNetCash,
    netPnlVnd,
    netPnlPct,
  };
}

function getEffectiveRiskLimits(navVnd, riskOverrides = {}) {
  const cfg = STOCK_HUNTER_CONFIG.risk;
  const isSmallAccount = navVnd <= (cfg.smallAccountNavThresholdVnd || 100_000_000);
  return {
    isSmallAccount,
    riskPerTrade: riskOverrides.riskPerTrade ?? (isSmallAccount ? cfg.smallAccountRiskPerTrade : cfg.riskPerTrade),
    reversalRiskPerTrade: riskOverrides.reversalRiskPerTrade ?? (isSmallAccount ? cfg.smallAccountReversalRiskPerTrade : cfg.reversalRiskPerTrade),
    maxPositions: riskOverrides.maxPositions ?? (isSmallAccount ? cfg.smallAccountMaxPositions : cfg.maxPositions),
    maxSymbolExposure: riskOverrides.maxSymbolExposure ?? (isSmallAccount ? cfg.smallAccountMaxSymbolExposure : cfg.maxSymbolExposure),
    tierBMaxSymbolExposure: riskOverrides.tierBMaxSymbolExposure ?? cfg.tierBMaxSymbolExposure,
    maxClusterExposure: riskOverrides.maxClusterExposure ?? cfg.maxClusterExposure,
    maxPlannedOpenRisk: riskOverrides.maxPlannedOpenRisk ?? (isSmallAccount ? cfg.smallAccountMaxPlannedOpenRisk : cfg.maxPlannedOpenRisk),
    maxStressedLoss: riskOverrides.maxStressedLoss ?? cfg.maxStressedLoss,
  };
}

/**
 * Tính trạng thái rủi ro hiện tại của danh mục từ Ledger + Giá thị trường
 */
function computePortfolioRiskState(ledgerSnapshot, quotesBySymbol = new Map(), marketRegime = null, riskOverrides = {}) {
  const cfg = STOCK_HUNTER_CONFIG.risk;
  const openLots = (ledgerSnapshot?.positionLots || []).filter(l => l.qty > 0);
  const availableCashVnd = ledgerSnapshot?.availableCashVnd ?? cfg.initialNavVnd;
  const pendingReceivableVnd = ledgerSnapshot?.pendingReceivableVnd ?? 0;
  const payableVnd = ledgerSnapshot?.payableVnd ?? 0;

  let markedHoldingsVnd = 0;
  let plannedOpenRiskVnd = 0;
  let stressedOpenLossVnd = 0;
  const symbolExposureMap = new Map();
  const clusterExposureMap = new Map();
  const activeSymbols = new Set();

  for (const lot of openLots) {
    const q = quotesBySymbol instanceof Map ? quotesBySymbol.get(lot.symbol) : quotesBySymbol[lot.symbol];
    const markPrice = q?.priceVnd || lot.lastPriceVnd || lot.entryPriceVnd;
    const mktVal = lot.qty * markPrice;
    markedHoldingsVnd += mktVal;
    activeSymbols.add(lot.symbol);

    const stopPrice = lot.stopVnd || Math.round(lot.entryPriceVnd * 0.96);
    const riskPerShare = Math.max(0, markPrice - stopPrice + markPrice * (cfg.sellFeeRate + cfg.sellTaxRate));
    plannedOpenRiskVnd += lot.qty * riskPerShare;
    stressedOpenLossVnd += lot.qty * Math.round(markPrice * cfg.tPlus2StressShockPct);

    symbolExposureMap.set(lot.symbol, (symbolExposureMap.get(lot.symbol) || 0) + mktVal);
    const cluster = lot.riskCluster || getInstrumentMeta(lot.symbol).riskCluster;
    clusterExposureMap.set(cluster, (clusterExposureMap.get(cluster) || 0) + mktVal);
  }

  const navVnd = Math.round(availableCashVnd + markedHoldingsVnd + pendingReceivableVnd - payableVnd);
  const limits = getEffectiveRiskLimits(navVnd, riskOverrides);
  const navPeakVnd = Math.max(ledgerSnapshot?.navPeakVnd || cfg.initialNavVnd, navVnd);
  const drawdownPct = navPeakVnd > 0 ? (navPeakVnd - navVnd) / navPeakVnd : 0;

  const dailyStartNav = ledgerSnapshot?.dailyStartNavVnd || navVnd;
  const weeklyStartNav = ledgerSnapshot?.weeklyStartNavVnd || navVnd;
  const dailyLossPct = dailyStartNav > 0 ? Math.max(0, (dailyStartNav - navVnd) / dailyStartNav) : 0;
  const weeklyLossPct = weeklyStartNav > 0 ? Math.max(0, (weeklyStartNav - navVnd) / weeklyStartNav) : 0;

  const killSwitchTriggered = ledgerSnapshot?.killSwitchActive === true || drawdownPct >= cfg.drawdownKill;
  const dailyGuardHit = dailyLossPct >= cfg.dailyLossGuard;
  const weeklyGuardHit = weeklyLossPct >= cfg.weeklyLossGuard;
  const drawdownReviewHit = drawdownPct >= cfg.drawdownReview;

  const regimeExposureCap = marketRegime?.exposureCap ?? 0;
  const derivThrottle = marketRegime?.derivContext?.derivLeadDownRisk ? 0.5 : 1.0;
  const maxAllowedHoldingsVnd = navVnd * regimeExposureCap * (drawdownReviewHit ? 0.5 : 1.0) * derivThrottle;
  const remainingRegimeExposureVnd = Math.max(0, maxAllowedHoldingsVnd - markedHoldingsVnd);

  const entryBlocked =
    ledgerSnapshot?.ledgerStale === true ||
    killSwitchTriggered ||
    dailyGuardHit ||
    weeklyGuardHit ||
    regimeExposureCap <= 0 ||
    activeSymbols.size >= limits.maxPositions;

  const blockReasons = [];
  if (ledgerSnapshot?.ledgerStale) blockReasons.push('LEDGER_STALE');
  if (killSwitchTriggered) blockReasons.push(`DRAWDOWN_KILL_${(drawdownPct * 100).toFixed(2)}%`);
  if (dailyGuardHit) blockReasons.push(`DAILY_LOSS_GUARD_${(dailyLossPct * 100).toFixed(2)}%`);
  if (weeklyGuardHit) blockReasons.push(`WEEKLY_LOSS_GUARD_${(weeklyLossPct * 100).toFixed(2)}%`);
  if (regimeExposureCap <= 0) blockReasons.push(`REGIME_${marketRegime?.regime || 'UNKNOWN'}_NO_ENTRY`);
  if (activeSymbols.size >= limits.maxPositions) blockReasons.push(`MAX_POSITIONS_${limits.maxPositions}`);

  return {
    navVnd,
    navPeakVnd,
    availableCashVnd,
    pendingReceivableVnd,
    markedHoldingsVnd,
    plannedOpenRiskVnd,
    stressedOpenLossVnd,
    drawdownPct: parseFloat((drawdownPct * 100).toFixed(2)),
    dailyLossPct: parseFloat((dailyLossPct * 100).toFixed(2)),
    weeklyLossPct: parseFloat((weeklyLossPct * 100).toFixed(2)),
    killSwitchTriggered,
    drawdownReviewHit,
    derivThrottleApplied: derivThrottle < 1.0,
    effectiveLimits: limits,
    entryBlocked,
    blockReasons,
    activeSymbols,
    symbolExposureMap,
    clusterExposureMap,
    remainingRegimeExposureVnd,
    remainingPlannedRiskVnd: Math.max(0, navVnd * limits.maxPlannedOpenRisk - plannedOpenRiskVnd),
    remainingStressBudgetVnd: Math.max(0, navVnd * limits.maxStressedLoss - stressedOpenLossVnd),
  };
}

/**
 * Phân bổ size đồng thời cho danh sách ứng viên đã được sắp xếp theo ưu tiên (Joint Allocation)
 */
function allocatePortfolioCandidates(rankedCandidates, ledgerSnapshot, quotesBySymbol = new Map(), marketRegime = null, riskOverrides = {}) {
  const cfg = STOCK_HUNTER_CONFIG.risk;
  const state = computePortfolioRiskState(ledgerSnapshot, quotesBySymbol, marketRegime, riskOverrides);
  const limits = state.effectiveLimits;
  const derivThrottle = state.derivThrottleApplied ? 0.5 : 1.0;

  let remCash = state.availableCashVnd;
  let remPlannedRisk = state.remainingPlannedRiskVnd;
  let remStressBudget = state.remainingStressBudgetVnd;
  let remRegimeExp = state.remainingRegimeExposureVnd;
  let openPositionSlots = Math.max(0, limits.maxPositions - state.activeSymbols.size);

  const symExp = new Map(state.symbolExposureMap);
  const clusterExp = new Map(state.clusterExposureMap);
  const allocated = [];

  for (const cand of rankedCandidates) {
    const plan = cand.tradePlan;
    if (!plan || !plan.valid) {
      allocated.push({ ...cand, allocationStatus: 'REJECTED_PLAN', recommendedQty: 0 });
      continue;
    }

    if (state.entryBlocked) {
      allocated.push({
        ...cand,
        allocationStatus: 'WATCH_RISK_BLOCKED',
        allocationReasons: state.blockReasons,
        recommendedQty: 0,
      });
      continue;
    }

    if (state.activeSymbols.has(cand.symbol)) {
      allocated.push({
        ...cand,
        allocationStatus: 'SKIP_ALREADY_HOLDING',
        allocationReasons: ['NO_PYRAMIDING_IN_MVP'],
        recommendedQty: 0,
      });
      continue;
    }

    if (openPositionSlots <= 0) {
      allocated.push({
        ...cand,
        allocationStatus: 'WATCH_CAPITAL_SLOTS_FULL',
        allocationReasons: ['MAX_POSITIONS_REACHED'],
        recommendedQty: 0,
      });
      continue;
    }

    const cluster = cand.riskCluster || getInstrumentMeta(cand.symbol).riskCluster;
    const cfgP = STOCK_HUNTER_CONFIG.proactive || {};
    const isTwoTranche = cand.trancheMode === 'TWO_TRANCHE_50';
    const trancheMult = isTwoTranche
      ? (cand.isIntradayReversal ? (cfgP.earlyTrancheRatioReversal || 0.5) : (cfgP.earlyTrancheRatioWeakMkt || 0.5))
      : 1.0;

    const baseRiskPct = cand.isReversal ? limits.reversalRiskPerTrade : limits.riskPerTrade;
    const riskPct = baseRiskPct * (state.drawdownReviewHit ? 0.5 : 1.0) * derivThrottle * trancheMult;
    const tradeRiskBudget = Math.min(state.navVnd * riskPct, remPlannedRisk);

    const qRisk = Math.floor(tradeRiskBudget / plan.netRiskPerShare);
    const qStress = Math.floor(remStressBudget / Math.max(1, plan.stressedLossPerShare));
    const worstEntryCashPerShare = plan.entryWorst * (1 + cfg.buyFeeRate);
    const qCash = Math.floor(remCash / worstEntryCashPerShare);

    const symbolCapRate = (cand.qualityTier === 'TIER_B'
      ? Math.min(limits.maxSymbolExposure, limits.tierBMaxSymbolExposure)
      : limits.maxSymbolExposure) * (isTwoTranche ? Math.max(0.55, trancheMult) : 1.0);
    const symCapRem = Math.max(0, state.navVnd * symbolCapRate - (symExp.get(cand.symbol) || 0));
    const qSymbol = Math.floor(symCapRem / plan.entryWorst);

    const clusterCapRem = Math.max(0, state.navVnd * limits.maxClusterExposure - (clusterExp.get(cluster) || 0));
    const qCluster = Math.floor(clusterCapRem / plan.entryWorst);

    const qRegime = Math.floor(remRegimeExp / plan.entryWorst);

    const medVol20 = cand.medianVol20 || 0;
    const qLiquidity = medVol20 > 0 ? Math.floor(medVol20 * 0.02) : Number.MAX_SAFE_INTEGER;

    const rawMin = Math.min(qRisk, qStress, qCash, qSymbol, qCluster, qRegime, qLiquidity);
    let qFinal = Math.floor(Math.max(0, rawMin) / cfg.lotSize) * cfg.lotSize;
    let status = 'APPROVED_BUY';

    // V5.1: Cho phép 1 lô tối thiểu (100 cp) cho kèo chất lượng tốt (>= 72đ) nếu chỉ thiếu nhẹ qRisk nhưng rủi ro 1 lô <= 1.25% NAV (chống lỗi NAV nhỏ chỉ lọt penny!)
    if (qFinal < cfg.lotSize && qRisk < cfg.lotSize && (cand.score || 0) >= 72) {
      const nonRiskMin = Math.min(qStress, qCash, qSymbol, qCluster, qRegime, qLiquidity);
      const oneLotRiskPct = (cfg.lotSize * plan.netRiskPerShare) / Math.max(1, state.navVnd);
      if (nonRiskMin >= cfg.lotSize && oneLotRiskPct <= (cfg.advisoryMinLotMaxRiskPct || 0.0125)) {
        qFinal = cfg.lotSize;
        status = 'ADVISORY_MIN_LOT_100';
      }
    }

    if (qFinal < cfg.lotSize) {
      const capLimits = [];
      if (qSymbol < cfg.lotSize) capLimits.push(`SYMBOL_CAP_${Math.round(symbolCapRate * 100)}%_EXCEEDED`);
      if (qCluster < cfg.lotSize) capLimits.push('CLUSTER_CAP_40%_EXCEEDED');
      if (qCash < cfg.lotSize) capLimits.push('INSUFFICIENT_CASH');
      if (qRisk < cfg.lotSize) capLimits.push('INSUFFICIENT_RISK_BUDGET');
      if (qStress < cfg.lotSize) capLimits.push('INSUFFICIENT_STRESS_BUDGET');
      if (qRegime < cfg.lotSize) capLimits.push('REGIME_EXPOSURE_FULL');

      allocated.push({
        ...cand,
        allocationStatus: 'NO_TRADE_SIZE',
        allocationReasons: capLimits.length > 0 ? capLimits : ['BELOW_1_LOT_100'],
        recommendedQty: 0,
      });
      continue;
    }

    const usedCash = Math.round(qFinal * worstEntryCashPerShare);
    const usedVal = qFinal * plan.entryWorst;
    remCash -= usedCash;
    remPlannedRisk -= qFinal * plan.netRiskPerShare;
    remStressBudget -= qFinal * plan.stressedLossPerShare;
    remRegimeExp -= usedVal;
    openPositionSlots -= 1;

    symExp.set(cand.symbol, (symExp.get(cand.symbol) || 0) + usedVal);
    clusterExp.set(cluster, (clusterExp.get(cluster) || 0) + usedVal);

    allocated.push({
      ...cand,
      allocationStatus: status,
      trancheLabel: isTwoTranche ? 'Nhịp 1 (50%)' : 'Chuẩn',
      recommendedQty: qFinal,
      estimatedCashRequiredVnd: usedCash,
      plannedRiskVnd: qFinal * plan.netRiskPerShare,
      riskPctOfNav: parseFloat((((qFinal * plan.netRiskPerShare) / state.navVnd) * 100).toFixed(2)),
    });
  }

  return {
    portfolioRiskState: state,
    allocated,
  };
}

module.exports = {
  calculateNetPnL,
  getEffectiveRiskLimits,
  computePortfolioRiskState,
  allocatePortfolioCandidates,
};
