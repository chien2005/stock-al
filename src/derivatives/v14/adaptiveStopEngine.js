/**
 * PROJECT 99 — V14.1 / V15 (FR-03): Adaptive Structural Stop Loss, Noise-Zone Guard & 2-Tranche Scale-In
 * Reuses V11 `stopGeometry.js` core invariants and adds:
 * - Regime-adaptive stop ceilings up to 10.5pt (RANGE_NORMAL/TRANSITION) - 12.0pt (VOLATILE_TWO_SIDED),
 *   calibrated from empirical MAE_P85 analysis while sizing down contracts to keep monetary risk constant.
 * - Noise-Zone Guard: if candidate SL lies INSIDE a recent noisy chop/sweep band, pushes invalidation
 *   strictly OUTSIDE the noise band.
 * - Dynamic Volatility Sizing:
 *     size = floor(effectiveBudgetVnd / ((stopPts + feePts + slSlippagePts) * 100_000))
 *   If size < 1 -> REJECTS trade (RISK_BUDGET_INSUFFICIENT_FOR_VALID_STOP). NEVER squeezes SL inward!
 * - Optional 2-Tranche Scale-In (`scaleInEnabled`): TRANCHE_1 (40% at reclaim/retest), TRANCHE_2 (60%
 *   limit resting 3-5pt deeper inside sweep zone), sharing one unified structural invalidation stop.
 */

const {
  computeStopGeometry,
  resolveRegimeMaxStopPoints,
  roundTickDown,
  roundTickUp,
  roundTickNearest,
} = require('../execution/stopGeometry');
const entradeConfig = require('../../entrade/entradeConfig');

function computeAdaptiveStopAndSize({
  entry,
  side,
  regimeInfo = null,
  liquidityMap = null,
  invalidationPrice = null,
  equityVnd = 500_000_000,
  maxRiskPerTradePct = entradeConfig.riskRules.maxRiskPerTradePct || 0.02,
  maxRiskPerTradeVnd = entradeConfig.riskRules.maxRiskPerTradeVnd || 5_000_000,
  desiredContracts = entradeConfig.riskRules.defaultContracts || 5,
  maxContracts = entradeConfig.riskRules.maxContracts || 5,
  maxAllowedStopPoints = null,
  feePts = entradeConfig.riskRules.taxFeePerContract || 0.6,
  estimatedSlippagePts = 0.3,
  slSlippagePts = null,
  noiseBufferOverride = null,
  scaleInEnabled = null,
  tickSize = entradeConfig.riskRules.tickSize || 0.1,
  multiplier = entradeConfig.riskRules.contractMultiplier || 100_000,
} = {}) {
  const dir = String(side || '').toUpperCase();
  const isLong = dir === 'LONG';
  if (!['LONG', 'SHORT'].includes(dir) || !Number.isFinite(entry) || entry <= 0) {
    return {
      valid: false,
      reasonCode: 'INVALID_ENTRY_OR_SIDE',
      stop_price: null,
      risk_points: null,
      position_size: 0,
    };
  }

  const entryRounded = roundTickNearest(entry, tickSize);
  const atr = Number.isFinite(regimeInfo?.atr) ? regimeInfo.atr : 2.2;
  const noiseBand = regimeInfo?.noise_band || null;
  const effectiveMaxStop = Number.isFinite(maxAllowedStopPoints)
    ? maxAllowedStopPoints
    : resolveRegimeMaxStopPoints(regimeInfo?.regime, 10.5);
  const effectiveSlSlippage = Number.isFinite(slSlippagePts) ? slSlippagePts : 0.7;

  // 1. Determine base structural invalidation anchor
  let anchor = Number.isFinite(invalidationPrice) ? invalidationPrice : null;
  let anchorSource = anchor !== null ? 'EXPLICIT_INVALIDATION' : 'NOISE_STRUCTURE';

  if (anchor === null) {
    if (isLong) {
      anchor = Number.isFinite(regimeInfo?.range_low) ? regimeInfo.range_low : (entryRounded - Math.max(2.5, atr * 1.1));
    } else {
      anchor = Number.isFinite(regimeInfo?.range_high) ? regimeInfo.range_high : (entryRounded + Math.max(2.5, atr * 1.1));
    }
  }

  // 2. Noise-Zone Guard (V14-012): ensure invalidation anchor lies STRICTLY OUTSIDE any active chop/sweep noise band!
  let pushedOutsideNoise = false;
  if (noiseBand && Number.isFinite(noiseBand.low) && Number.isFinite(noiseBand.high)) {
    if (isLong && anchor > noiseBand.low && entryRounded >= noiseBand.low) {
      anchor = noiseBand.low;
      anchorSource = 'NOISE_BAND_LOW_GUARD';
      pushedOutsideNoise = true;
    } else if (!isLong && anchor < noiseBand.high && entryRounded <= noiseBand.high) {
      anchor = noiseBand.high;
      anchorSource = 'NOISE_BAND_HIGH_GUARD';
      pushedOutsideNoise = true;
    }
  }

  // Ensure anchor is on the protective side of entry
  if ((isLong && anchor >= entryRounded) || (!isLong && anchor <= entryRounded)) {
    anchor = isLong ? (entryRounded - Math.max(2.2, atr)) : (entryRounded + Math.max(2.2, atr));
    anchorSource = 'ATR_STRUCTURAL_FALLBACK';
  }

  // 3. Adaptive noise buffer based on regime volatility & sweep risk (never fixed 2-3pt!)
  const regimeNoiseMult = regimeInfo?.regime === 'VOLATILE_TWO_SIDED'
    ? 0.75
    : (regimeInfo?.regime === 'RANGE_LOW_LIQUIDITY' ? 0.55 : 0.60);
  const noiseBuffer = Number.isFinite(noiseBufferOverride)
    ? Math.max(0, Number(noiseBufferOverride.toFixed(1)))
    : Math.max(0.8, Number((atr * regimeNoiseMult + estimatedSlippagePts).toFixed(1)));
  const rawStop = isLong
    ? roundTickDown(anchor - noiseBuffer, tickSize)
    : roundTickUp(anchor + noiseBuffer, tickSize);

  const geom = computeStopGeometry({
    entry: entryRounded,
    direction: dir,
    atr,
    sl: rawStop,
    slAnchor: anchor,
    maxStopPoints: effectiveMaxStop,
    minStopPoints: 2.0,
    enforceMinStopPoints: false,
    allowAtrFallback: false,
  });

  if (!geom.valid) {
    return {
      valid: false,
      reasonCode: geom.reasonCode || 'STOP_EXCEEDS_MAX_STRUCTURE_LIMIT',
      invalidation_price: roundTickNearest(anchor, tickSize),
      required_stop_price: rawStop,
      risk_points: Number(Math.abs(entryRounded - rawStop).toFixed(1)),
      max_allowed_stop_points: effectiveMaxStop,
      pushed_outside_noise: pushedOutsideNoise,
      position_size: 0,
    };
  }

  const stopPrice = geom.hardStop;
  const riskPoints = Number(Math.abs(entryRounded - stopPrice).toFixed(1));
  const totalCostRiskPts = Number((riskPoints + feePts + effectiveSlSlippage).toFixed(2));
  const riskPerContractVnd = Math.round(totalCostRiskPts * multiplier);

  // 4. Dynamic Volatility Risk-Budget Sizing (FR-03 / TC-09 / V14-012)
  const effectiveBudgetVnd = Math.min(
    Number.isFinite(maxRiskPerTradeVnd) ? maxRiskPerTradeVnd : Infinity,
    Number.isFinite(equityVnd) ? Math.round(equityVnd * maxRiskPerTradePct) : Infinity
  );
  const maxAffordableByRisk = riskPerContractVnd > 0
    ? Math.floor(effectiveBudgetVnd / riskPerContractVnd)
    : 0;
  const finalSize = Math.min(maxContracts, desiredContracts, maxAffordableByRisk);

  if (finalSize < 1) {
    return {
      valid: false,
      reasonCode: 'RISK_BUDGET_INSUFFICIENT_FOR_VALID_STOP',
      invalidation_price: roundTickNearest(anchor, tickSize),
      stop_price: stopPrice,
      risk_points: riskPoints,
      max_allowed_stop_points: effectiveMaxStop,
      risk_per_contract_vnd: riskPerContractVnd,
      budget_vnd: effectiveBudgetVnd,
      pushed_outside_noise: pushedOutsideNoise,
      position_size: 0,
      note: 'SL hợp lý nằm ngoài vùng nhiễu vượt ngân sách rủi ro -> Bỏ lệnh, tuyệt đối không ép SL sát!',
    };
  }

  // 4b. Optional 2-Tranche Scale-In Plan (FR-03: 40% Reclaim + 60% deep sweep Limit, unified invalidation stop)
  const useScaleIn = scaleInEnabled !== null
    ? Boolean(scaleInEnabled)
    : entradeConfig.isFlagEnabled('V14_SCALE_IN_ENABLED');
  let tranches = null;
  if (useScaleIn && finalSize >= 2 && riskPoints >= 5.0) {
    const tranche1Qty = Math.max(1, Math.min(finalSize - 1, Math.round(finalSize * 0.4)));
    const tranche2Qty = finalSize - tranche1Qty;
    const deepenPts = Number(Math.min(5.0, Math.max(3.0, riskPoints * 0.45)).toFixed(1));
    const tranche2Price = isLong
      ? roundTickNearest(Math.max(stopPrice + 1.0, entryRounded - deepenPts), tickSize)
      : roundTickNearest(Math.min(stopPrice - 1.0, entryRounded + deepenPts), tickSize);
    tranches = [
      {
        tranche: 'TRANCHE_1',
        ratio: Number((tranche1Qty / finalSize).toFixed(2)),
        quantity: tranche1Qty,
        order_type: 'MTL',
        entry_price: entryRounded,
        stop_price: stopPrice,
      },
      {
        tranche: 'TRANCHE_2',
        ratio: Number((tranche2Qty / finalSize).toFixed(2)),
        quantity: tranche2Qty,
        order_type: 'LO',
        entry_price: tranche2Price,
        stop_price: stopPrice,
      },
    ];
  }

  // 5. Compute Liquidity-Anchored Target Zones & Net R:R after costs
  const targetZones = [];
  if (liquidityMap?.zones) {
    const targetSide = isLong ? 'ABOVE_PRICE' : 'BELOW_PRICE';
    const candidates = liquidityMap.zones
      .filter(z => z.side === targetSide && z.distance_points >= Math.max(3.0, riskPoints * 1.1))
      .sort((a, b) => (b.estimated_attraction_score - a.estimated_attraction_score) || (a.distance_points - b.distance_points))
      .slice(0, 3);
    for (const z of candidates) {
      targetZones.push({
        zone_id: z.zone_id,
        price: isLong ? z.lower_price : z.upper_price,
        distance_points: z.distance_points,
        zone_type: z.zone_type,
      });
    }
  }
  if (targetZones.length === 0) {
    const fallbackDist = Number(Math.max(5.0, riskPoints * 1.65).toFixed(1));
    targetZones.push({
      zone_id: 'Z_MEASURED_FALLBACK',
      price: roundTickNearest(isLong ? entryRounded + fallbackDist : entryRounded - fallbackDist, tickSize),
      distance_points: fallbackDist,
      zone_type: 'MEASURED_MOVE',
    });
  }

  const primaryTargetDist = Math.max(...targetZones.map(z => z.distance_points));
  const netRewardPts = Math.max(0, primaryTargetDist - feePts - estimatedSlippagePts);
  const rrAfterCost = totalCostRiskPts > 0 ? Number((netRewardPts / totalCostRiskPts).toFixed(2)) : 0;

  return {
    valid: true,
    reasonCode: finalSize < desiredContracts ? 'SIZE_REDUCED_FOR_VALID_STOP' : 'ADAPTIVE_STOP_VALID',
    entry_price: entryRounded,
    invalidation_price: roundTickNearest(anchor, tickSize),
    anchor_source: anchorSource,
    pushed_outside_noise: pushedOutsideNoise,
    noise_buffer_pts: noiseBuffer,
    max_allowed_stop_points: effectiveMaxStop,
    stop_price: stopPrice,
    risk_points: riskPoints,
    estimated_slippage_points: estimatedSlippagePts,
    sl_slippage_points: effectiveSlSlippage,
    fee_points: feePts,
    risk_per_contract_vnd: riskPerContractVnd,
    budget_vnd: effectiveBudgetVnd,
    position_size: finalSize,
    size_reduced: finalSize < desiredContracts,
    scale_in_enabled: Boolean(tranches),
    tranches,
    target_zones: targetZones,
    reward_to_risk_after_cost: rrAfterCost,
  };
}

module.exports = {
  computeAdaptiveStopAndSize,
};
