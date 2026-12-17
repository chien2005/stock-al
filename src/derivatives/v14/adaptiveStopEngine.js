/**
 * PROJECT 99 — V14 Phase 4: Adaptive Structural Stop Loss & Noise-Zone Guard
 * Reuses V11 `stopGeometry.js` core invariants and adds V14's Noise-Zone Protection:
 * - SL is ALWAYS anchored to structural invalidation + adaptive noise buffer (never fixed 2–3 pts!).
 * - Noise-Zone Guard: if candidate SL lies INSIDE a recent noisy chop/sweep band (e.g. 1749–1753),
 *   pushes invalidation strictly OUTSIDE the noise band.
 * - If the resulting valid stop exceeds risk budget -> REDUCES SIZE or REJECTS trade (`NO_TRADE_RISK_GEOMETRY`).
 *   NEVER squeezes SL inward just to fit size! (V14-012)
 */

const { computeStopGeometry, roundTickDown, roundTickUp, roundTickNearest } = require('../execution/stopGeometry');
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
  maxAllowedStopPoints = 8.5,
  feePts = entradeConfig.riskRules.taxFeePerContract || 0.6,
  estimatedSlippagePts = 0.3,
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

  // 3. Adaptive noise buffer based on regime volatility & sweep risk (never fixed 2–3pt!)
  const regimeNoiseMult = regimeInfo?.regime === 'VOLATILE_TWO_SIDED'
    ? 0.75
    : (regimeInfo?.regime === 'RANGE_LOW_LIQUIDITY' ? 0.55 : 0.60);
  const noiseBuffer = Math.max(0.8, Number((atr * regimeNoiseMult + estimatedSlippagePts).toFixed(1)));
  const rawStop = isLong
    ? roundTickDown(anchor - noiseBuffer, tickSize)
    : roundTickUp(anchor + noiseBuffer, tickSize);

  const geom = computeStopGeometry({
    entry: entryRounded,
    direction: dir,
    atr,
    sl: rawStop,
    slAnchor: anchor,
    maxStopPoints: maxAllowedStopPoints,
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
      pushed_outside_noise: pushedOutsideNoise,
      position_size: 0,
    };
  }

  const stopPrice = geom.hardStop;
  const riskPoints = Number(Math.abs(entryRounded - stopPrice).toFixed(1));
  const totalCostRiskPts = Number((riskPoints + feePts + estimatedSlippagePts).toFixed(2));
  const riskPerContractVnd = Math.round(totalCostRiskPts * multiplier);

  // 4. Risk-Budget Sizing (V14-012): if desiredContracts exceeds risk budget, REDUCE size; if even 1 contract exceeds budget -> REJECT (size=0)!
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
      risk_per_contract_vnd: riskPerContractVnd,
      budget_vnd: effectiveBudgetVnd,
      pushed_outside_noise: pushedOutsideNoise,
      position_size: 0,
      note: 'SL hợp lý nằm ngoài vùng nhiễu vượt ngân sách rủi ro -> Bỏ lệnh, tuyệt đối không ép SL sát!',
    };
  }

  // 5. Compute Liquidity-Anchored Target Zones & Net R:R after costs
  // Pick meaningful structural liquidity targets (never let an intra-range minor cluster < 1.1x risk veto a clean pool behind it!)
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
    stop_price: stopPrice,
    risk_points: riskPoints,
    estimated_slippage_points: estimatedSlippagePts,
    fee_points: feePts,
    risk_per_contract_vnd: riskPerContractVnd,
    position_size: finalSize,
    size_reduced: finalSize < desiredContracts,
    target_zones: targetZones,
    reward_to_risk_after_cost: rrAfterCost,
  };
}

module.exports = {
  computeAdaptiveStopAndSize,
};
