/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║   🎯 VN30F v8.0 — Predictive Entry Engine                     ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  VÀO LỆNH ĐÓN ĐẦU — TRƯỚC KHI VOL NỔ, KHÔNG PHẢI SAU ĐÓ    ║
 * ║                                                               ║
 * ║  4 Signals:                                                   ║
 * ║  1. Spring Detection (Bullish) — Quét đáy + Absorption        ║
 * ║  2. Upthrust Detection (Bearish) — Quét đỉnh + Absorption    ║
 * ║  3. Quiet Accumulation — Vol cạn + Delta shift                ║
 * ║  4. Exhaustion Detection — Diminishing vol + Reversal candle  ║
 * ║                                                               ║
 * ║  Anti-Climax Chasing: CẤM vào khi vol > 2.5x MA20            ║
 * ║  Key Liquidity Pool Filter: Chỉ PP4 tại PDH/PDL/Fibo/Session ║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const flowEngine = require('./flowEngine');

// ─── SIGNAL THRESHOLDS ───────────────────────────────────────
const PREDICTIVE_THRESHOLDS = {
  // Spring/Upthrust
  springWickMin: 1.2,            // Râu dưới tối thiểu 1.2đ cho Spring
  upthrustWickMin: 1.2,          // Râu trên tối thiểu 1.2đ cho Upthrust
  sweepTolerance: 2.0,           // Giá quét qua key level tối đa 2.0đ
  confirmationCandles: 1,        // Số nến xác nhận sau signal (1 = nến kế)
  
  // Quiet Accumulation
  quietVolRatioMax: 0.70,        // Vol < 70% MA20 = "yên lặng"
  quietMinCandles: 5,            // Ít nhất 5 nến yên lặng liên tiếp
  deltaShiftThreshold: 500,      // Delta shift > 500 = tín hiệu accumulation
  
  // Exhaustion
  exhaustionConsecutive: 3,      // 3+ nến cùng màu liên tiếp
  exhaustionVolDecline: 0.75,    // Vol mỗi nến giảm ≥ 25% so với nến trước
  
  // Anti-Climax Chasing
  antiClimaxVolRatio: 2.5,       // Vol > 2.5x MA20 = CẤM vào mới
  
  // Key Liquidity Pool proximity
  keyLevelProximity: 3.5,        // Giá nằm trong vùng 3.5đ quanh key level / Fibo

  // SL/TP theo vùng cấu trúc & chống quét râu (3.5đ - 8.5đ; margin 2.0đ ngoài đỉnh/đáy quét)
  sweepMargin: 2.0,
  defaultSLPoints: 4.5,
  minSLPoints: 3.5,
  maxSLPoints: 6.8,
  tpMinRatio: 1.5,               // R:R tối thiểu 1:1.5
};

/**
 * CORE: Phân tích và sinh tín hiệu Predictive Entry
 * 
 * @param {Object} params
 * @param {Object} params.candle - Nến 1m mới nhất đã đóng
 * @param {Array} params.allCandles - Tất cả nến 1m đã đóng hôm nay
 * @param {Object} params.flowData - Output từ flowEngine (delta, cvd, absorption)
 * @param {Object} params.marketStructureData - Price map (VWAP, POC, key levels, swing points)
 * @param {Object} params.dominanceResult - Output từ dominanceClassifier
 * @param {number} params.volMA20 - Volume MA20 hiện tại
 * @returns {Object|null} Predictive signal hoặc null nếu không có
 */
function analyzePredictiveEntry({
  candle,
  allCandles,
  flowData,
  marketStructureData,
  dominanceResult,
  volMA20,
  indicators = null,
}) {
  if (!candle || !allCandles || allCandles.length < 10) return null;
  
  const safeVolMA20 = volMA20 || 2000;
  const volRatio = candle.volume / safeVolMA20;
  const ctxInfo = { vwap: marketStructureData?.vwap || null, volRatio };

  // Collect key levels (including 1M/5M swings & Fibo zones)
  const keyLevels = _extractKeyLevels(marketStructureData);
  
  // Run all 4 signal detectors (Spring, Upthrust, Quiet Accumulation, Exhaustion)
  const signals = [];
  
  const spring = _detectSpring(candle, allCandles, flowData, keyLevels, safeVolMA20, indicators, ctxInfo);
  if (spring) signals.push(spring);
  
  const upthrust = _detectUpthrust(candle, allCandles, flowData, keyLevels, safeVolMA20, indicators, ctxInfo);
  if (upthrust) signals.push(upthrust);
  
  const quietAccum = _detectQuietAccumulation(candle, allCandles, flowData, keyLevels, safeVolMA20, indicators);
  if (quietAccum) signals.push(quietAccum);
  
  const exhaustion = _detectExhaustion(candle, allCandles, flowData, safeVolMA20, indicators, ctxInfo);
  if (exhaustion) signals.push(exhaustion);

  // NẾU CÓ TÍN HIỆU ĐÓN ĐẦU (SPRING, UPTHRUST, EXHAUSTION, QUIET ACCUMULATION):
  // Đây là các thế đánh đảo chiều / gom hàng chuẩn Wyckoff & VSA tại các vùng thanh khoản cực trị.
  // Tuyệt đối KHÔNG chặn bằng Anti-Climax vì nến đảo chiều cao trào cần có volume hấp thụ!
  if (signals.length > 0) {
    signals.sort((a, b) => b.confidence - a.confidence);
    const bestSignal = signals[0];
    
    // Dominance direction check
    if (dominanceResult) {
      const dirCheck = _checkDominanceAlignment(bestSignal.direction, dominanceResult);
      if (!dirCheck.allowed) {
        return {
          signal: null,
          dominanceBlock: true,
          antiClimaxBlock: false,
          reason: dirCheck.reason,
          rejectedSignal: bestSignal,
        };
      }
      if (dirCheck.aligned) {
        bestSignal.confidence = Math.min(95, bestSignal.confidence + 10);
        bestSignal.alignmentBonus = true;
      }
    }

    return {
      signal: bestSignal,
      antiClimaxBlock: false,
      dominanceBlock: false,
      allSignals: signals,
    };
  }

  // ═══════════════════════════════════════════════════════════
  // ANTI-CLIMAX CHASING FILTER — Chặn ĐUỔI LỆNH (MOMENTUM CHASE)
  // Chỉ kích hoạt khi KHÔNG có setup đón đầu và nổ vol cực đại (>3200 HĐ hoặc >2.8x MA20)
  // ═══════════════════════════════════════════════════════════
  const isExtremeClimax = (candle.volume >= 3200 && volRatio > 2.2) || volRatio > 3.0;
  if (isExtremeClimax) {
    return {
      signal: null,
      antiClimaxBlock: true,
      dominanceBlock: false,
      reason: `🚫 ANTI-CLIMAX: Vol ${candle.volume.toLocaleString()} HĐ = ${(volRatio * 100).toFixed(0)}% MA20 (>${(PREDICTIVE_THRESHOLDS.antiClimaxVolRatio * 100)}%). CẤM đuổi lệnh theo đà — Smart Money đã ăn cỗ xong.`,
    };
  }

  return {
    signal: null,
    antiClimaxBlock: false,
    dominanceBlock: false,
    allSignals: [],
  };
}

// ═══════════════════════════════════════════════════════════════
// SIGNAL 1: SPRING DETECTION (Bullish Reversal at Support)
// Giá quét dưới PDL/Session Low → Sell Absorption → Pin bar
// ═══════════════════════════════════════════════════════════════
function _detectSpring(candle, allCandles, flowData, keyLevels, volMA20, indicators = null, ctxInfo = {}) {
  // Chỉ xét nến có râu dưới dài (pin bar bullish) & vol đủ dòng tiền (>= 0.8x MA20)
  if (candle.lowerWick < PREDICTIVE_THRESHOLDS.springWickMin) return null;
  if ((ctxInfo.volRatio || candle.volume / (volMA20 || 2000)) < 0.75) return null;
  
  // Nến phải đóng ở nửa trên body (buying pressure)
  const totalRange = candle.high - candle.low;
  if (totalRange < 1.0) return null;
  const closePosition = (candle.close - candle.low) / totalRange;
  if (closePosition < 0.45) return null; // Close phải nằm trên 45% range
  
  // Check proximity to key support levels (bỏ SESSION_LOW rơi tự do nếu ngược xu hướng)
  const nearbySupport = keyLevels.filter(l => 
    (l.type === 'SUPPORT' || l.type === 'PDL' || l.type === 'SESSION_LOW' || l.type === 'VAL' || l.type === 'FIBO_SUPPORT' || l.type === 'FIBO') &&
    l.price && Math.abs(candle.low - l.price) <= PREDICTIVE_THRESHOLDS.keyLevelProximity
  );
  
  if (nearbySupport.length === 0) return null; // Không gần key level = skip (PP4 filter)
  
  // Check Sell Absorption (optional boost)
  let absorptionBoost = 0;
  if (flowData?.absorption?.detected && (flowData.absorption.detected === 'SELL_ABSORPTION' || flowData.absorption.type === 'BOTTOM_ABSORPTION')) {
    absorptionBoost = 15;
  }
  
  // Check Delta: should be recovering (delta positive or turning positive)
  let deltaBoost = 0;
  if (flowData?.delta?.trend === 'POSITIVE' || flowData?.delta?.trend === 'BULLISH') {
    deltaBoost = 10;
  }
  
  // Check 3-5 nến trước phải có nhịp giảm (selling pressure preceding the spring)
  const preceding = allCandles.slice(-6, -1);
  const redCandles = preceding.filter(c => !c.isGreen).length;
  if (redCandles < 2) return null; // Cần ít nhất 2 nến đỏ trước đó

  // Chống bắt dao rơi giữa Downtrend khi KHÔNG có Phân kỳ dương + RSI quá bán sâu
  const rsiVal = indicators?.rsiAnalysis?.curRSI ?? indicators?.rsiAnalysis?.value ?? null;
  const macdBullDiv = Boolean(indicators?.macdAnalysis?.hasBullishDiv);
  const belowVwap = ctxInfo.vwap ? candle.close < ctxInfo.vwap - 0.5 : false;
  const emaBear = indicators?.ema9 && indicators?.ema21 ? indicators.ema9 < indicators.ema21 : indicators?.ma9_26Analysis?.isDowntrend;
  if (belowVwap && emaBear && !macdBullDiv && (rsiVal === null || rsiVal > 30)) {
    return null;
  }
  
  // SL đặt thoáng ngoài đáy quét + sweep buffer (3.5đ - 8.5đ tránh bị râu lái quét vô duyên)
  const atr = indicators?.atr || 2.0;
  const sweepMargin = Math.max(PREDICTIVE_THRESHOLDS.sweepMargin, parseFloat((atr * 1.0).toFixed(1)));
  const recentLow = Math.min(
    candle.low,
    ...preceding.slice(-2).map(c => (Number.isFinite(c.low) ? c.low : Math.min(c.open ?? candle.low, c.close ?? candle.low)))
  );
  let rawSlDistance = candle.close - (recentLow - sweepMargin);
  let slDistance = Math.min(PREDICTIVE_THRESHOLDS.maxSLPoints, Math.max(PREDICTIVE_THRESHOLDS.minSLPoints, parseFloat(rawSlDistance.toFixed(1))));
  const sl = parseFloat((candle.close - slDistance).toFixed(1));
  
  const tp1 = parseFloat((candle.close + Math.max(5.5, slDistance * PREDICTIVE_THRESHOLDS.tpMinRatio)).toFixed(1));
  const tp2 = parseFloat((candle.close + Math.max(10.0, slDistance * 2.8)).toFixed(1));
  
  let trendAdj = 0;
  if (!belowVwap && !emaBear) trendAdj = 10;
  else if (macdBullDiv || (rsiVal !== null && rsiVal <= 30)) trendAdj = 6;
  else if (emaBear) trendAdj = -15;

  const baseConfidence = 55;
  const wickBonus = Math.min(15, (candle.lowerWick - PREDICTIVE_THRESHOLDS.springWickMin) * 10);
  const levelBonus = nearbySupport.length * 5;
  
  return {
    type: 'SPRING',
    direction: 'LONG',
    confidence: Math.max(30, Math.min(92, baseConfidence + wickBonus + levelBonus + absorptionBoost + deltaBoost + trendAdj)),
    entryPrice: candle.close,
    sl,
    tp1,
    tp2,
    slDistance: parseFloat(slDistance.toFixed(1)),
    keyLevel: nearbySupport[0],
    description: `🔨 SPRING: Quét đáy ${candle.low.toFixed(1)} (râu ${candle.lowerWick.toFixed(1)}đ) gần ${nearbySupport[0].label || nearbySupport[0].type} ${nearbySupport[0].price.toFixed(1)}${absorptionBoost ? ' + Sell Absorption' : ''}`,
    reason: `Rút râu dưới ${candle.lowerWick.toFixed(1)}đ tại vùng hỗ trợ cực trị → Phe mua hấp thụ cung`,
    riskReward: parseFloat((tp1 - candle.close) / slDistance).toFixed(1) + ':1',
  };
}

// ═══════════════════════════════════════════════════════════════
// SIGNAL 2: UPTHRUST DETECTION (Bearish Reversal at Resistance)
// Giá quét trên PDH/Session High → Buy Absorption → Shooting star
// ═══════════════════════════════════════════════════════════════
function _detectUpthrust(candle, allCandles, flowData, keyLevels, volMA20, indicators = null, ctxInfo = {}) {
  // Nến phải có râu trên dài (shooting star bearish) & vol đủ dòng tiền (>= 0.8x MA20)
  if (candle.upperWick < PREDICTIVE_THRESHOLDS.upthrustWickMin) return null;
  if ((ctxInfo.volRatio || candle.volume / (volMA20 || 2000)) < 0.75) return null;
  
  // Nến phải đóng ở nửa dưới body (selling pressure)
  const totalRange = candle.high - candle.low;
  if (totalRange < 1.0) return null;
  const closePosition = (candle.close - candle.low) / totalRange;
  if (closePosition > 0.55) return null; // Close phải nằm dưới 55% range
  
  // Check proximity to key resistance levels (including Fibo & VAH)
  const nearbyResistance = keyLevels.filter(l =>
    (l.type === 'RESISTANCE' || l.type === 'PDH' || l.type === 'SESSION_HIGH' || l.type === 'VAH' || l.type === 'FIBO_RESISTANCE' || l.type === 'FIBO') &&
    l.price && Math.abs(candle.high - l.price) <= PREDICTIVE_THRESHOLDS.keyLevelProximity
  );
  
  if (nearbyResistance.length === 0) return null;
  
  // Check Buy Absorption
  let absorptionBoost = 0;
  if (flowData?.absorption?.detected && (flowData.absorption.detected === 'BUY_ABSORPTION' || flowData.absorption.type === 'TOP_ABSORPTION')) {
    absorptionBoost = 15;
  }
  
  // Check Delta: should be deteriorating
  let deltaBoost = 0;
  if (flowData?.delta?.trend === 'NEGATIVE' || flowData?.delta?.trend === 'BEARISH') {
    deltaBoost = 10;
  }
  
  // Check 3-5 nến trước phải có nhịp tăng
  const preceding = allCandles.slice(-6, -1);
  const greenCandles = preceding.filter(c => c.isGreen).length;
  if (greenCandles < 2) return null;

  // Chống bắt đỉnh mù giữa Uptrend khi KHÔNG có Phân kỳ âm + RSI quá mua sâu đảo chiều
  const rsiVal = indicators?.rsiAnalysis?.curRSI ?? indicators?.rsiAnalysis?.value ?? null;
  const rsiTurnDown = indicators?.rsiAnalysis ? !indicators.rsiAnalysis.isSlopeUp : false;
  const macdBearDiv = Boolean(indicators?.macdAnalysis?.hasBearishDiv);
  const aboveVwap = ctxInfo.vwap ? candle.close > ctxInfo.vwap + 0.5 : false;
  const emaBull = indicators?.ema9 && indicators?.ema21 ? indicators.ema9 > indicators.ema21 : indicators?.ma9_26Analysis?.isUptrend;
  if (aboveVwap && emaBull && !macdBearDiv && !(rsiVal !== null && rsiVal >= 70 && rsiTurnDown)) {
    return null;
  }
  
  // SL đặt thoáng ngoài đỉnh quét + sweep buffer (3.5đ - 8.5đ tránh quét râu)
  const atr = indicators?.atr || 2.0;
  const sweepMargin = Math.max(PREDICTIVE_THRESHOLDS.sweepMargin, parseFloat((atr * 1.0).toFixed(1)));
  const recentHigh = Math.max(
    candle.high,
    ...preceding.slice(-2).map(c => (Number.isFinite(c.high) ? c.high : Math.max(c.open ?? candle.high, c.close ?? candle.high)))
  );
  let rawSlDistance = (recentHigh + sweepMargin) - candle.close;
  let slDistance = Math.min(PREDICTIVE_THRESHOLDS.maxSLPoints, Math.max(PREDICTIVE_THRESHOLDS.minSLPoints, parseFloat(rawSlDistance.toFixed(1))));
  const sl = parseFloat((candle.close + slDistance).toFixed(1));
  
  const tp1 = parseFloat((candle.close - Math.max(5.5, slDistance * PREDICTIVE_THRESHOLDS.tpMinRatio)).toFixed(1));
  const tp2 = parseFloat((candle.close - Math.max(10.0, slDistance * 2.8)).toFixed(1));
  
  const baseConfidence = 55;
  const wickBonus = Math.min(15, (candle.upperWick - PREDICTIVE_THRESHOLDS.upthrustWickMin) * 10);
  const levelBonus = nearbyResistance.length * 5;
  const divBonus = macdBearDiv ? 10 : 0;
  const trendAdj = (!aboveVwap && !emaBull) ? 10 : (emaBull ? -15 : 0);
  
  return {
    type: 'UPTHRUST',
    direction: 'SHORT',
    confidence: Math.max(30, Math.min(92, baseConfidence + wickBonus + levelBonus + absorptionBoost + deltaBoost + divBonus + trendAdj)),
    entryPrice: candle.close,
    sl,
    tp1,
    tp2,
    slDistance: parseFloat(slDistance.toFixed(1)),
    keyLevel: nearbyResistance[0],
    description: `🌠 UPTHRUST: Quét đỉnh ${candle.high.toFixed(1)} (râu ${candle.upperWick.toFixed(1)}đ) gần ${nearbyResistance[0].label || nearbyResistance[0].type} ${nearbyResistance[0].price.toFixed(1)}${absorptionBoost ? ' + Buy Absorption' : ''}`,
    reason: `Rút râu trên ${candle.upperWick.toFixed(1)}đ tại vùng kháng cự cực trị → Phe bán chặn cầu`,
    riskReward: parseFloat((candle.close - tp1) / slDistance).toFixed(1) + ':1',
  };
}

// ═══════════════════════════════════════════════════════════════
// SIGNAL 3: QUIET ACCUMULATION (Stealth positioning before breakout)
// Vol < 70% MA20 cho 5+ nến → Sudden delta shift → Anticipatory entry
// ═══════════════════════════════════════════════════════════════
function _detectQuietAccumulation(candle, allCandles, flowData, keyLevels, volMA20) {
  if (allCandles.length < PREDICTIVE_THRESHOLDS.quietMinCandles + 2) return null;
  
  // Count quiet candles
  const recentCandles = allCandles.slice(-(PREDICTIVE_THRESHOLDS.quietMinCandles + 1), -1);
  const quietCandles = recentCandles.filter(c => c.volume < volMA20 * PREDICTIVE_THRESHOLDS.quietVolRatioMax);
  
  if (quietCandles.length < PREDICTIVE_THRESHOLDS.quietMinCandles) return null;
  
  // Check delta shift on current candle
  if (!flowData?.delta) return null;
  const deltaShift = flowData.delta.current;
  
  if (Math.abs(deltaShift) < PREDICTIVE_THRESHOLDS.deltaShiftThreshold) return null;
  
  // Direction from delta shift
  const direction = deltaShift > 0 ? 'LONG' : 'SHORT';
  
  // Check if near key level for support
  const relevantLevels = keyLevels.filter(l => {
    if (direction === 'LONG') {
      return (l.type === 'SUPPORT' || l.type === 'VAL' || l.type === 'PDL' || l.type === 'FIBO_SUPPORT') &&
             l.price && candle.close - l.price >= 0 && candle.close - l.price <= 5;
    } else {
      return (l.type === 'RESISTANCE' || l.type === 'VAH' || l.type === 'PDH' || l.type === 'FIBO_RESISTANCE') &&
             l.price && l.price - candle.close >= 0 && l.price - candle.close <= 5;
    }
  });
  
  // SL below/above quiet range + sweepMargin (3.5đ - 8.5đ)
  const quietLows = recentCandles.map(c => c.low);
  const quietHighs = recentCandles.map(c => c.high);
  const margin = PREDICTIVE_THRESHOLDS.sweepMargin;

  let sl, slDistance, rawDist;
  if (direction === 'LONG') {
    rawDist = candle.close - (Math.min(...quietLows) - margin);
    slDistance = Math.min(PREDICTIVE_THRESHOLDS.maxSLPoints, Math.max(PREDICTIVE_THRESHOLDS.minSLPoints, parseFloat(rawDist.toFixed(1))));
    sl = parseFloat((candle.close - slDistance).toFixed(1));
  } else {
    rawDist = (Math.max(...quietHighs) + margin) - candle.close;
    slDistance = Math.min(PREDICTIVE_THRESHOLDS.maxSLPoints, Math.max(PREDICTIVE_THRESHOLDS.minSLPoints, parseFloat(rawDist.toFixed(1))));
    sl = parseFloat((candle.close + slDistance).toFixed(1));
  }

  if (rawDist > 12 || rawDist < 0.3) return null;
  
  const tp1 = direction === 'LONG'
    ? parseFloat((candle.close + slDistance * 2).toFixed(1))
    : parseFloat((candle.close - slDistance * 2).toFixed(1));
  
  return {
    type: 'QUIET_ACCUMULATION',
    direction,
    confidence: Math.min(75, 45 + (quietCandles.length - PREDICTIVE_THRESHOLDS.quietMinCandles) * 5 + (relevantLevels.length > 0 ? 10 : 0)),
    entryPrice: candle.close,
    sl,
    tp1,
    tp2: null,
    slDistance: parseFloat(slDistance.toFixed(1)),
    keyLevel: relevantLevels[0] || null,
    description: `🤫 QUIET ACCUMULATION: ${quietCandles.length} nến yên lặng (Vol <70% MA20) → Delta shift ${deltaShift > 0 ? '+' : ''}${deltaShift} → ${direction}`,
    reason: `Vol cạn ${quietCandles.length} nến liên tiếp gần hỗ trợ → Smart Money đang gom/xả lặng lẽ`,
    riskReward: '2.0:1',
  };
}

// ═══════════════════════════════════════════════════════════════
// SIGNAL 4: EXHAUSTION DETECTION (Trend weakening)
// 3+ nến cùng màu với vol giảm dần → Reversal candle → Counter-entry
// ═══════════════════════════════════════════════════════════════
function _detectExhaustion(candle, allCandles, flowData, volMA20, indicators = null, ctxInfo = {}) {
  if (allCandles.length < PREDICTIVE_THRESHOLDS.exhaustionConsecutive + 2) return null;
  
  // Find consecutive same-color candles preceding current
  const precedingCandles = allCandles.slice(-(PREDICTIVE_THRESHOLDS.exhaustionConsecutive + 1), -1);
  
  // Check green consecutive (bullish exhaustion → potential SHORT)
  const allGreen = precedingCandles.every(c => c.isGreen);
  const allRed = precedingCandles.every(c => !c.isGreen);
  
  if (!allGreen && !allRed) return null;
  
  // Check diminishing volume
  let volDeclining = true;
  for (let i = 1; i < precedingCandles.length; i++) {
    if (precedingCandles[i].volume > precedingCandles[i - 1].volume * (1 / PREDICTIVE_THRESHOLDS.exhaustionVolDecline)) {
      volDeclining = false;
      break;
    }
  }
  
  if (!volDeclining) return null;
  
  // Current candle must be a REVERSAL candle (opposite color)
  if (allGreen && candle.isGreen) return null;  // No reversal yet
  if (allRed && !candle.isGreen) return null;    // No reversal yet
  
  // Current candle body must be meaningful
  if (candle.body < 0.7) return null;
  
  const direction = allGreen ? 'SHORT' : 'LONG'; // Reverse the exhausted trend

  // Chặn bắt ngược VWAP + EMA trừ khi có phân kỳ / cực trị RSI rõ rệt
  const rsiVal = indicators?.rsiAnalysis?.curRSI ?? indicators?.rsiAnalysis?.value ?? null;
  const aboveVwap = ctxInfo.vwap ? candle.close > ctxInfo.vwap + 0.5 : false;
  const belowVwap = ctxInfo.vwap ? candle.close < ctxInfo.vwap - 0.5 : false;
  const emaBull = indicators?.ema9 && indicators?.ema21 ? indicators.ema9 > indicators.ema21 : indicators?.ma9_26Analysis?.isUptrend;
  const emaBear = indicators?.ema9 && indicators?.ema21 ? indicators.ema9 < indicators.ema21 : indicators?.ma9_26Analysis?.isDowntrend;
  if (direction === 'SHORT' && (aboveVwap || emaBull || indicators?.mtfContext?.trend5m === 'BULL') && !indicators?.macdAnalysis?.hasBearishDiv && (rsiVal === null || rsiVal < 70)) {
    return null;
  }
  if (direction === 'LONG' && (belowVwap || emaBear || indicators?.mtfContext?.trend5m === 'BEAR') && !indicators?.macdAnalysis?.hasBullishDiv && (rsiVal === null || rsiVal > 30)) {
    return null;
  }
  
  // SL ngoài cực trị sóng kiệt sức + sweepMargin (tối thiểu minSLPoints = 3.5đ)
  const atr = indicators?.atr || 2.0;
  const margin = Math.max(PREDICTIVE_THRESHOLDS.sweepMargin, parseFloat((atr * 1.0).toFixed(1)));
  let rawDist, sl, slDistance;
  if (direction === 'SHORT') {
    const exhaustionHigh = Math.max(...precedingCandles.map(c => c.high), candle.high);
    rawDist = (exhaustionHigh + margin) - candle.close;
    slDistance = Math.min(PREDICTIVE_THRESHOLDS.maxSLPoints, Math.max(PREDICTIVE_THRESHOLDS.minSLPoints, parseFloat(rawDist.toFixed(1))));
    sl = parseFloat((candle.close + slDistance).toFixed(1));
  } else {
    const exhaustionLow = Math.min(...precedingCandles.map(c => c.low), candle.low);
    rawDist = candle.close - (exhaustionLow - margin);
    slDistance = Math.min(PREDICTIVE_THRESHOLDS.maxSLPoints, Math.max(PREDICTIVE_THRESHOLDS.minSLPoints, parseFloat(rawDist.toFixed(1))));
    sl = parseFloat((candle.close - slDistance).toFixed(1));
  }
  
  const tp1 = direction === 'LONG'
    ? parseFloat((candle.close + slDistance * 2).toFixed(1))
    : parseFloat((candle.close - slDistance * 2).toFixed(1));
  
  // CVD divergence bonus
  let divergenceBonus = 0;
  if (flowData?.cvd?.divergence) {
    if ((direction === 'LONG' && flowData.cvd.divergence === 'BULLISH_DIVERGENCE') ||
        (direction === 'SHORT' && flowData.cvd.divergence === 'BEARISH_DIVERGENCE')) {
      divergenceBonus = 15;
    }
  }
  
  return {
    type: 'EXHAUSTION',
    direction,
    confidence: Math.min(80, 45 + (precedingCandles.length - PREDICTIVE_THRESHOLDS.exhaustionConsecutive) * 5 + divergenceBonus),
    entryPrice: candle.close,
    sl,
    tp1,
    tp2: null,
    slDistance: parseFloat(slDistance.toFixed(1)),
    keyLevel: null,
    description: `💨 EXHAUSTION: ${precedingCandles.length} nến ${allGreen ? 'XANH' : 'ĐỎ'} liên tiếp vol giảm dần → Nến đảo chiều ${direction}${divergenceBonus ? ' + CVD Divergence' : ''}`,
    reason: `Xu hướng kiệt sức: Vol giảm ${precedingCandles.length} nến liên tiếp → Nến lật chiều xác nhận`,
    riskReward: '2.0:1',
  };
}

// ─── HELPER: Extract all key levels ──────────────────────────
function _extractKeyLevels(marketStructureData) {
  if (!marketStructureData) return [];
  
  const levels = [];
  
  // From marketStructure.levels array
  if (marketStructureData.levels && Array.isArray(marketStructureData.levels)) {
    for (const l of marketStructureData.levels) {
      if (l.price) {
        levels.push({
          price: l.price,
          type: l.type,
          label: l.label || l.source || l.type,
          source: l.source || 'marketStructure',
        });
      }
    }
  }
  
  // VWAP
  if (marketStructureData.vwap) {
    levels.push({ price: marketStructureData.vwap, type: 'VWAP', label: 'VWAP', source: 'vwap' });
  }
  
  // Volume Profile
  if (marketStructureData.volumeProfile) {
    const vp = marketStructureData.volumeProfile;
    if (vp.poc) levels.push({ price: vp.poc, type: 'POC', label: 'POC', source: 'volumeProfile' });
    if (vp.vah) levels.push({ price: vp.vah, type: 'VAH', label: 'VAH', source: 'volumeProfile' });
    if (vp.val) levels.push({ price: vp.val, type: 'VAL', label: 'VAL', source: 'volumeProfile' });
  }
  
  // Swing Points (arrays of numbers or objects)
  if (Array.isArray(marketStructureData.swingHighs5m)) {
    for (const price of marketStructureData.swingHighs5m.slice(-3)) {
      levels.push({ price, type: 'RESISTANCE', label: `SwingHigh 5M ${price.toFixed(1)}`, source: 'swing5m' });
    }
  }
  if (Array.isArray(marketStructureData.swingLows5m)) {
    for (const price of marketStructureData.swingLows5m.slice(-3)) {
      levels.push({ price, type: 'SUPPORT', label: `SwingLow 5M ${price.toFixed(1)}`, source: 'swing5m' });
    }
  }
  if (Array.isArray(marketStructureData.swingHighs)) {
    for (const price of marketStructureData.swingHighs.slice(-3)) {
      levels.push({ price, type: 'RESISTANCE', label: `SwingHigh 1M ${price.toFixed(1)}`, source: 'swing1m' });
    }
  }
  if (Array.isArray(marketStructureData.swingLows)) {
    for (const price of marketStructureData.swingLows.slice(-3)) {
      levels.push({ price, type: 'SUPPORT', label: `SwingLow 1M ${price.toFixed(1)}`, source: 'swing1m' });
    }
  }
  if (marketStructureData.swings) {
    if (marketStructureData.swings.swingHighs) {
      for (const sh of marketStructureData.swings.swingHighs.slice(-3)) {
        levels.push({ price: sh.price, type: 'RESISTANCE', label: `SwingHigh ${sh.price.toFixed(1)}`, source: 'swing' });
      }
    }
    if (marketStructureData.swings.swingLows) {
      for (const sl of marketStructureData.swings.swingLows.slice(-3)) {
        levels.push({ price: sl.price, type: 'SUPPORT', label: `SwingLow ${sl.price.toFixed(1)}`, source: 'swing' });
      }
    }
  }
  
  // Session High/Low from candles
  if (marketStructureData.sessionHigh) {
    levels.push({ price: marketStructureData.sessionHigh, type: 'SESSION_HIGH', label: 'Session High', source: 'session' });
  }
  if (marketStructureData.sessionLow) {
    levels.push({ price: marketStructureData.sessionLow, type: 'SESSION_LOW', label: 'Session Low', source: 'session' });
  }
  if (marketStructureData.todayRange) {
    if (marketStructureData.todayRange.high) {
      levels.push({ price: marketStructureData.todayRange.high, type: 'RESISTANCE', label: 'Đỉnh hôm nay', source: 'todayRange' });
    }
    if (marketStructureData.todayRange.low) {
      levels.push({ price: marketStructureData.todayRange.low, type: 'SUPPORT', label: 'Đáy hôm nay', source: 'todayRange' });
    }
  }
  
  return levels;
}

// ─── HELPER: Check dominance alignment ───────────────────────
function _checkDominanceAlignment(proposedDirection, dominanceResult) {
  if (!dominanceResult || !dominanceResult.lockDirection) {
    return { allowed: true, aligned: false };
  }
  
  const lock = dominanceResult.lockDirection;
  
  if (lock === 'NONE') {
    return { allowed: false, aligned: false, reason: '🚫 CHOPPY — Thị trường nhiễu, CẤM MỌI LỆNH.' };
  }
  
  if (lock === 'LONG_ONLY' && proposedDirection === 'SHORT') {
    return { allowed: false, aligned: false, reason: `🚫 TREND DAY BULL — CẤM SHORT (${dominanceResult.label})` };
  }
  
  if (lock === 'SHORT_ONLY' && proposedDirection === 'LONG') {
    return { allowed: false, aligned: false, reason: `🚫 TREND DAY BEAR — CẤM LONG (${dominanceResult.label})` };
  }
  
  // Check alignment bonus
  const aligned = (
    (proposedDirection === 'LONG' && dominanceResult.dominantSide === 'BULL') ||
    (proposedDirection === 'SHORT' && dominanceResult.dominantSide === 'BEAR')
  );
  
  return { allowed: true, aligned };
}

/**
 * Quick utility: Is this candle's vol in climax territory?
 */
function isClimaxVolume(candleVol, volMA20) {
  return candleVol > (volMA20 || 2000) * PREDICTIVE_THRESHOLDS.antiClimaxVolRatio;
}

module.exports = {
  analyzePredictiveEntry,
  isClimaxVolume,
  PREDICTIVE_THRESHOLDS,
};
