/**
 * V11 M3 — Structural Stop Geometry & Target Barrier Calculator (Section 7.1, A01, A17, S01, S02)
 * Invariants:
 *  - LONG: hardStop = roundTickDown(invalidationLow - buffer) < invalidationLow < entry
 *  - SHORT: hardStop = roundTickUp(invalidationHigh + buffer) > invalidationHigh > entry
 *  - NEVER clamps hardStop inward across invalidation anchor to fit a point budget!
 *  - If required stop distance > maxAllowedStopPoints, returns NO_TRADE_RISK_GEOMETRY.
 */

const entradeConfig = require('../../entrade/entradeConfig');

function roundTickDown(price, tickSize = 0.1) {
  const factor = Math.round(1 / tickSize);
  return Math.floor(Number((price * factor + 1e-9).toFixed(6))) / factor;
}

function roundTickUp(price, tickSize = 0.1) {
  const factor = Math.round(1 / tickSize);
  return Math.ceil(Number((price * factor - 1e-9).toFixed(6))) / factor;
}

function roundTickNearest(price, tickSize = 0.1) {
  const factor = Math.round(1 / tickSize);
  return Math.round(price * factor) / factor;
}

/**
 * Resolves regime-adaptive max stop ceiling (V15 FR-03 / ARCH-03).
 * Allows wider stops up to 10.5–12.0pt in volatile/two-sided sessions while
 * sizing down contracts to keep monetary risk per trade constant.
 */
function resolveRegimeMaxStopPoints(regime = null, fallbackMax = 8.5) {
  const r = String(regime || '').toUpperCase();
  if (r === 'VOLATILE_TWO_SIDED' || r === 'WIDE_RANGE_TWO_SIDED') return 12.0;
  if (r === 'TRANSITION') return 10.5;
  if (r === 'TREND_UP' || r === 'TREND_DOWN') return 9.5;
  if (r === 'RANGE_NORMAL') return 8.5;
  if (r === 'RANGE_LOW_LIQUIDITY') return 8.5;
  return fallbackMax;
}

/**
 * Computes empirical/protective stop buffer outside structural invalidation.
 * buffer = max(minTick, spreadAllowance, adverseNoiseBuffer)
 */
function computeProtectiveBuffer({
  atr = 2.5,
  atr5m = null,
  tickSize = 0.1,
  spreadAllowance = 0.2,
  adverseNoiseQuantile = null,
  minNoiseBuffer = 1.6,
} = {}) {
  if (Number.isFinite(adverseNoiseQuantile) && adverseNoiseQuantile > 0) {
    return roundTickUp(Math.max(tickSize, spreadAllowance, adverseNoiseQuantile), tickSize);
  }
  const effectiveAtr = Math.max(Number(atr) || 2.5, (Number(atr5m) || Number(atr) || 2.5) * 0.5);
  const atrNoise = Math.max(minNoiseBuffer, Number((effectiveAtr * 0.95).toFixed(2)));
  return roundTickUp(Math.max(tickSize, spreadAllowance, atrNoise), tickSize);
}

/**
 * Resolves the structural invalidation anchor and computes hard/soft stop without clamping.
 */
function computeStopGeometry({
  entry,
  direction,
  atr = 2.5,
  atr5m = 3.2,
  sl = null,
  slDistance = null,
  slAnchor = null,
  swingHighs = [],
  swingLows = [],
  swingHighs5m = [],
  swingLows5m = [],
  keyLevels = [],
  tickSize = entradeConfig.riskRules.tickSize || 0.1,
  spreadAllowance = 0.2,
  adverseNoiseQuantile = null,
  minStopPoints = entradeConfig.riskRules.minInitialSL || 3.5,
  maxStopPoints = entradeConfig.riskRules.maxInitialSL || 5.8,
  enforceMinStopPoints = false,
  allowAtrFallback = true,
} = {}) {
  const side = String(direction || '').toUpperCase();
  if (!['LONG', 'SHORT'].includes(side) || !Number.isFinite(entry) || entry <= 0) {
    return {
      valid: false,
      rejected: true,
      status: 'NO_TRADE_RISK_GEOMETRY',
      reasonCode: 'INVALID_ENTRY_OR_SIDE',
      entry,
      direction: side,
    };
  }

  const isLong = side === 'LONG';
  const entryRounded = roundTickNearest(entry, tickSize);
  const buffer = computeProtectiveBuffer({
    atr,
    atr5m,
    tickSize,
    spreadAllowance,
    adverseNoiseQuantile,
  });

  let invalidationPrice = null;
  let hardStop = null;
  let anchorSource = null;
  let slReason = null;

  // Priority 1: Explicit pre-computed stop price (options.sl)
  if (Number.isFinite(sl) && sl > 0) {
    const wrongSide = isLong ? sl >= entryRounded : sl <= entryRounded;
    if (wrongSide) {
      return {
        valid: false,
        rejected: true,
        status: 'NO_TRADE_RISK_GEOMETRY',
        reasonCode: 'WRONG_SIDE_EXPLICIT_STOP',
        entry: entryRounded,
        direction: side,
        attemptedSl: sl,
      };
    }
    // If slAnchor is also supplied, explicit sl MUST still lie strictly outside slAnchor!
    if (Number.isFinite(slAnchor)) {
      const violatesAnchor = isLong ? sl >= slAnchor : sl <= slAnchor;
      if (violatesAnchor) {
        return {
          valid: false,
          rejected: true,
          status: 'NO_TRADE_RISK_GEOMETRY',
          reasonCode: 'STOP_INSIDE_INVALIDATION_ANCHOR',
          entry: entryRounded,
          direction: side,
          invalidationPrice: slAnchor,
          attemptedSl: sl,
        };
      }
      invalidationPrice = slAnchor;
    } else {
      invalidationPrice = sl;
    }
    hardStop = isLong ? roundTickDown(sl, tickSize) : roundTickUp(sl, tickSize);
    anchorSource = 'EXPLICIT_SETUP_SL';
    slReason = 'Theo điểm vô hiệu setup';
  }

  // Priority 2: Explicit setup slAnchor (must NEVER be skipped or clamped if too far!)
  if (hardStop === null && Number.isFinite(slAnchor) && slAnchor > 0) {
    const wrongSide = isLong ? slAnchor >= entryRounded : slAnchor <= entryRounded;
    if (wrongSide) {
      return {
        valid: false,
        rejected: true,
        status: 'NO_TRADE_RISK_GEOMETRY',
        reasonCode: 'WRONG_SIDE_INVALIDATION_ANCHOR',
        entry: entryRounded,
        direction: side,
        invalidationPrice: slAnchor,
      };
    }
    invalidationPrice = slAnchor;
    hardStop = isLong
      ? roundTickDown(slAnchor - buffer, tickSize)
      : roundTickUp(slAnchor + buffer, tickSize);
    anchorSource = 'SETUP_ANCHOR';
    slReason = `Ngoài mốc cấu trúc ${slAnchor.toFixed(1)} (+${buffer.toFixed(1)}đ đệm)`;
  }

  // Priority 3: Explicit slDistance (only when no slAnchor was violated)
  if (hardStop === null && Number.isFinite(slDistance) && slDistance > 0) {
    const dist = Math.abs(slDistance);
    hardStop = isLong
      ? roundTickDown(entryRounded - dist, tickSize)
      : roundTickUp(entryRounded + dist, tickSize);
    invalidationPrice = isLong
      ? roundTickNearest(hardStop + Math.min(buffer, dist * 0.5), tickSize)
      : roundTickNearest(hardStop - Math.min(buffer, dist * 0.5), tickSize);
    anchorSource = 'EXPLICIT_SL_DISTANCE';
    slReason = 'Theo khoảng cách vô hiệu setup';
  }

  // Priority 4: Confirmed 5M Swing High / Low
  if (hardStop === null) {
    if (isLong && Array.isArray(swingLows5m) && swingLows5m.length > 0) {
      const candidates = swingLows5m.filter(p => Number.isFinite(p) && p < entryRounded - 0.5).sort((a, b) => b - a);
      if (candidates.length > 0) {
        // Pick nearest structural 5M swing low; if a slightly deeper 5M swing fits [minStopPoints, maxStopPoints] while nearest is < minStopPoints, allow deeper swing (more protective), NEVER shallower than nearest!
        let chosen = candidates[0];
        for (const sw of candidates) {
          const d = isLong ? (entryRounded - roundTickDown(sw - buffer, tickSize)) : 0;
          if (d >= minStopPoints && d <= maxStopPoints) {
            chosen = sw;
            break;
          }
        }
        invalidationPrice = chosen;
        hardStop = roundTickDown(chosen - buffer, tickSize);
        anchorSource = 'SWING_5M';
        slReason = `Dưới Swing Low 5M ${chosen.toFixed(1)} (+${buffer.toFixed(1)}đ đệm)`;
      }
    } else if (!isLong && Array.isArray(swingHighs5m) && swingHighs5m.length > 0) {
      const candidates = swingHighs5m.filter(p => Number.isFinite(p) && p > entryRounded + 0.5).sort((a, b) => a - b);
      if (candidates.length > 0) {
        let chosen = candidates[0];
        for (const sw of candidates) {
          const d = roundTickUp(sw + buffer, tickSize) - entryRounded;
          if (d >= minStopPoints && d <= maxStopPoints) {
            chosen = sw;
            break;
          }
        }
        invalidationPrice = chosen;
        hardStop = roundTickUp(chosen + buffer, tickSize);
        anchorSource = 'SWING_5M';
        slReason = `Trên Swing High 5M ${chosen.toFixed(1)} (+${buffer.toFixed(1)}đ đệm)`;
      }
    }
  }

  // Priority 5: Confirmed 1M Swing High / Low
  if (hardStop === null) {
    if (isLong && Array.isArray(swingLows) && swingLows.length > 0) {
      const candidates = swingLows.filter(p => Number.isFinite(p) && p < entryRounded - 0.5).sort((a, b) => b - a);
      if (candidates.length > 0) {
        let chosen = candidates[0];
        for (const sw of candidates) {
          const d = entryRounded - roundTickDown(sw - buffer, tickSize);
          if (d >= minStopPoints && d <= maxStopPoints) {
            chosen = sw;
            break;
          }
        }
        invalidationPrice = chosen;
        hardStop = roundTickDown(chosen - buffer, tickSize);
        anchorSource = 'SWING_1M';
        slReason = `Dưới Swing Low 1M ${chosen.toFixed(1)} (+${buffer.toFixed(1)}đ đệm)`;
      }
    } else if (!isLong && Array.isArray(swingHighs) && swingHighs.length > 0) {
      const candidates = swingHighs.filter(p => Number.isFinite(p) && p > entryRounded + 0.5).sort((a, b) => a - b);
      if (candidates.length > 0) {
        let chosen = candidates[0];
        for (const sw of candidates) {
          const d = roundTickUp(sw + buffer, tickSize) - entryRounded;
          if (d >= minStopPoints && d <= maxStopPoints) {
            chosen = sw;
            break;
          }
        }
        invalidationPrice = chosen;
        hardStop = roundTickUp(chosen + buffer, tickSize);
        anchorSource = 'SWING_1M';
        slReason = `Trên Swing High 1M ${chosen.toFixed(1)} (+${buffer.toFixed(1)}đ đệm)`;
      }
    }
  }

  // Priority 6: Structural Key Levels (Support / Resistance / VAL / VAH / Fibo)
  if (hardStop === null && Array.isArray(keyLevels) && keyLevels.length > 0) {
    if (isLong) {
      const nearestSupport = keyLevels
        .filter(l => (l.type === 'SUPPORT' || l.type === 'VAL' || l.type === 'FIBO_SUPPORT') && Number.isFinite(l.price) && l.price < entryRounded - 0.5)
        .sort((a, b) => b.price - a.price)[0];
      if (nearestSupport) {
        const zoneLow = Number.isFinite(nearestSupport.lo) ? nearestSupport.lo : nearestSupport.price;
        invalidationPrice = zoneLow;
        hardStop = roundTickDown(zoneLow - buffer, tickSize);
        anchorSource = 'KEY_LEVEL_SUPPORT';
        slReason = `Dưới vùng ${nearestSupport.label || zoneLow}`;
      }
    } else {
      const nearestResist = keyLevels
        .filter(l => (l.type === 'RESISTANCE' || l.type === 'VAH' || l.type === 'FIBO_RESISTANCE') && Number.isFinite(l.price) && l.price > entryRounded + 0.5)
        .sort((a, b) => a.price - b.price)[0];
      if (nearestResist) {
        const zoneHigh = Number.isFinite(nearestResist.hi) ? nearestResist.hi : nearestResist.price;
        invalidationPrice = zoneHigh;
        hardStop = roundTickUp(zoneHigh + buffer, tickSize);
        anchorSource = 'KEY_LEVEL_RESISTANCE';
        slReason = `Trên vùng ${nearestResist.label || zoneHigh}`;
      }
    }
  }

  // Priority 7: ATR Volatility Fallback (only when allowed and no structural anchor was present)
  if (hardStop === null) {
    if (!allowAtrFallback) {
      return {
        valid: false,
        rejected: true,
        status: 'NO_TRADE_NO_STRUCTURAL_ANCHOR',
        reasonCode: 'MISSING_STRUCTURAL_ANCHOR',
        entry: entryRounded,
        direction: side,
      };
    }
    const atrDist = Math.max(minStopPoints, Number(((Number(atr) || 2.5) * 1.7).toFixed(1)));
    hardStop = isLong
      ? roundTickDown(entryRounded - atrDist, tickSize)
      : roundTickUp(entryRounded + atrDist, tickSize);
    invalidationPrice = isLong
      ? roundTickNearest(hardStop + buffer * 0.5, tickSize)
      : roundTickNearest(hardStop - buffer * 0.5, tickSize);
    anchorSource = 'ATR_FALLBACK';
    slReason = 'Theo biên độ ATR (không có anchor cấu trúc gần)';
  }

  // Optional outward floor (only moves stop FURTHER outside invalidation, never inward!)
  if (enforceMinStopPoints && Number.isFinite(minStopPoints) && minStopPoints > 0) {
    const currentDist = Number(Math.abs(entryRounded - hardStop).toFixed(2));
    if (currentDist < minStopPoints) {
      hardStop = isLong
        ? roundTickDown(entryRounded - minStopPoints, tickSize)
        : roundTickUp(entryRounded + minStopPoints, tickSize);
    }
  }

  const requiredStopPoints = Number(Math.abs(entryRounded - hardStop).toFixed(1));

  // CRITICAL INVARIANT (A01, S01, S02):
  // Verify hardStop is strictly outside invalidationPrice AND within maxStopPoints WITHOUT clamping!
  if (Number.isFinite(invalidationPrice)) {
    const insideInvalidation = isLong ? hardStop >= invalidationPrice : hardStop <= invalidationPrice;
    if (insideInvalidation) {
      return {
        valid: false,
        rejected: true,
        status: 'NO_TRADE_RISK_GEOMETRY',
        reasonCode: 'HARD_STOP_NOT_OUTSIDE_INVALIDATION',
        entry: entryRounded,
        direction: side,
        invalidationPrice,
        requiredHardStop: hardStop,
        requiredStopPoints,
        maxStopPoints,
      };
    }
  }

  if (Number.isFinite(maxStopPoints) && requiredStopPoints > maxStopPoints) {
    return {
      valid: false,
      rejected: true,
      status: 'NO_TRADE_RISK_GEOMETRY',
      reasonCode: 'STOP_EXCEEDS_RISK_BUDGET',
      entry: entryRounded,
      direction: side,
      anchorSource,
      invalidationPrice,
      requiredHardStop: hardStop,
      requiredStopPoints,
      maxStopPoints,
      buffer,
      slReason,
    };
  }

  // Soft stop sits at invalidation boundary (or inside hardStop budget), never beyond hardStop
  const softStop = Number.isFinite(invalidationPrice)
    ? (isLong
      ? Math.max(hardStop, roundTickDown(invalidationPrice, tickSize))
      : Math.min(hardStop, roundTickUp(invalidationPrice, tickSize)))
    : hardStop;

  return {
    valid: true,
    rejected: false,
    status: 'VALID_GEOMETRY',
    reasonCode: 'GEOMETRY_OK',
    entry: entryRounded,
    direction: side,
    anchorSource,
    invalidationPrice,
    softStop,
    hardStop,
    stopPoints: requiredStopPoints,
    buffer,
    slReason,
  };
}

module.exports = {
  computeStopGeometry,
  computeProtectiveBuffer,
  resolveRegimeMaxStopPoints,
  roundTickDown,
  roundTickUp,
  roundTickNearest,
};
