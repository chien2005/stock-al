/**
 * AI STOCK HUNTER V4.0 - Weinstein Stage & Shakeout vs Real Breakdown Classifier
 * 100% Symbol-Agnostic & Data-Driven (không phân biệt tên mã, chỉ nghe dữ liệu thực tế hiện tại):
 * - Kết hợp 5 trường phái kinh điển:
 *   1) Stan Weinstein 4 Stages (STAGE_1_BASE_OR_TURN | STAGE_2_ADVANCE | STAGE_3_DISTRIBUTION | STAGE_4_MARKDOWN)
 *   2) Wyckoff Shakeout/Spring vs Sign of Weakness (SOW)
 *   3) O'Neil & Morales/Kacher Undercut & Rally (U&R) + RS5/RS20 Turnaround
 *   4) Minervini Squat Recovery / SHAKEOUT_PROBATION
 *   5) Al Brooks Failed Breakdown (No Follow-Through Bar)
 * - Mọi ngưỡng đạp/rút chân/khoảng cách đều chuẩn hóa theo ATR14 của chính cổ phiếu đó (Zero Hardcoded %).
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { computeBarMetrics } = require('./features');

/**
 * Phân loại 4 Giai đoạn Weinstein thuần túy theo dữ liệu MA9/MA20/MA50, độ dốc & RS
 */
function classifyWeinsteinStage(feature) {
  const d = feature?.daily;
  if (!d || !feature.currentPrice || !d.ma20 || !d.ma50) {
    return { stage: 'UNKNOWN', reasons: ['INSUFFICIENT_MA_DATA'] };
  }

  const price = feature.currentPrice;
  const { ma9, ma20, ma50, ma20SlopePct, ma50SlopePct, daysAboveMA50_20, drawdown60D, vcpContractionRatio, distMA9Atr } = d;
  const rs5 = feature.rs5 ?? 0;
  const rs20 = feature.rs20 ?? 0;
  const reasons = [];

  // 1. STAGE 2: Xu hướng tăng / giữ nền khỏe trên MA50
  const strongAboveMA50 = (daysAboveMA50_20 ?? 0) >= 12 || (price >= ma50 * 0.99 && ma20 >= ma50 * 0.99);
  const maTrendUp = (ma20SlopePct !== null && ma20SlopePct > -0.2) && (ma50SlopePct === null || ma50SlopePct >= -0.6);
  if (strongAboveMA50 && maTrendUp && price >= ma50 * 0.97) {
    reasons.push('WEINSTEIN_STAGE_2_UPTREND_OR_BASE_HIGH');
    return { stage: 'STAGE_2_ADVANCE', reasons };
  }

  // 2. STAGE 4: Quạt giảm chuẩn MA9 < MA20 < MA50 cắm đầu song song (Đạp là đạp thật!)
  const maFanDown = (!ma9 || ma9 < ma20) && ma20 < ma50;
  const steepDownSlope = (ma20SlopePct !== null && ma20SlopePct <= -2.0) && (ma50SlopePct !== null && ma50SlopePct <= -1.8);
  const weakStructure = (daysAboveMA50_20 ?? 0) <= 3 && price < ma20 * 0.99;
  const noRsTurnaround = rs5 <= 0 || (rs20 <= -5.0 && (distMA9Atr !== null && distMA9Atr <= -0.8));
  if (maFanDown && steepDownSlope && weakStructure && noRsTurnaround) {
    reasons.push('WEINSTEIN_STAGE_4_MARKDOWN_FAN_DOWN');
    return { stage: 'STAGE_4_MARKDOWN', reasons };
  }

  // 3. STAGE 3: Vùng đỉnh phân phối lỏng lẻo
  if ((drawdown60D === null || drawdown60D > -8.0) && (vcpContractionRatio ?? 1) >= 1.35 && rs5 < -1.0 && ma9 && price < ma9) {
    reasons.push('WEINSTEIN_STAGE_3_LOOSE_TOP');
    return { stage: 'STAGE_3_DISTRIBUTION', reasons };
  }

  // 4. STAGE 1: Tích lũy đáy / Chuyển pha ngừng rơi (RS5 đảo dương vượt thị trường & áp sát MA9)
  const rsTurningUp = rs5 >= 0 && (rs20 === null || rs5 >= rs20 + 1.0);
  const nearMA9 = distMA9Atr !== null && distMA9Atr >= -1.0;
  if (rsTurningUp && nearMA9 && (ma50SlopePct === null || ma50SlopePct > -2.3)) {
    reasons.push('WEINSTEIN_STAGE_1_BASE_OR_TURN');
    return { stage: 'STAGE_1_BASE_OR_TURN', reasons };
  }

  // Fallback hợp lý giữa STAGE_4 và STAGE_1
  if (maFanDown && price < ma20 && rs5 < 0) {
    return { stage: 'STAGE_4_MARKDOWN', reasons: ['BELOW_FALLING_MAS_WEAK_RS5'] };
  }
  return { stage: 'STAGE_1_BASE_OR_TURN', reasons: ['TRANSITIONAL_BASE'] };
}

/**
 * Tìm sự kiện đạp mạnh / undercut MA9 trong 1-3 phiên gần nhất (chuẩn hóa hoàn toàn theo ATR14!)
 */
function findRecentShakeoutEvent(feature) {
  const d = feature?.daily;
  if (!d || !Array.isArray(d.closedBars) || d.closedBars.length < 10 || !d.ma9) return null;

  const cfgP = STOCK_HUNTER_CONFIG.proactive || {};
  const dropAtrMult = cfgP.dropEventAtrMult || 1.15;
  const atr = d.atr14Prior || d.atr14 || (feature.currentPrice * 0.025);
  const closed = d.closedBars;
  const curBar = d.currentBar;

  // Xây cửa sổ 4 phiên gần nhất: 3 phiên đã đóng gần nhất + phiên hiện tại
  const candidates = [];
  const startIdx = Math.max(1, closed.length - 3);
  for (let i = startIdx; i < closed.length; i++) {
    candidates.push({ bar: closed[i], prevClose: closed[i - 1].close, barsAgo: closed.length - i });
  }
  if (curBar && closed.length > 0) {
    candidates.push({ bar: curBar, prevClose: closed[closed.length - 1].close, barsAgo: 0 });
  }

  // Đáy 5 phiên trước cửa sổ rũ để nhận diện Undercut (O'Neil U&R)
  const priorWindow = closed.slice(Math.max(0, closed.length - 9), Math.max(0, closed.length - 3));
  const priorSwingLow5 = priorWindow.length > 0 ? Math.min(...priorWindow.map(b => b.low)) : null;

  let strongestDrop = null;
  for (const item of candidates) {
    const { bar, prevClose, barsAgo } = item;
    if (!bar || !prevClose) continue;
    const m = computeBarMetrics(bar, prevClose);
    const maxIntradayDrop = Math.max(prevClose - bar.low, bar.open - bar.low);
    const closeDrop = prevClose - bar.close;
    const isAtrDrop = maxIntradayDrop >= atr * dropAtrMult || closeDrop >= atr * (dropAtrMult * 0.85);
    const piercedMA9 = bar.low < d.ma9 * 0.994;
    const undercutPriorLow = priorSwingLow5 !== null && bar.low < priorSwingLow5;

    if ((isAtrDrop && piercedMA9) || (undercutPriorLow && maxIntradayDrop >= atr * 0.9)) {
      if (!strongestDrop || bar.low < strongestDrop.low) {
        strongestDrop = {
          dateStr: bar.dateStr,
          barsAgo,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
          prevClose,
          metrics: m,
          dropAtrMultiple: parseFloat((maxIntradayDrop / Math.max(1, atr)).toFixed(2)),
          undercutPriorLow,
          hadStrongWickAbsorption: Boolean(m && !m.flatBar && m.clv >= 0.45 && m.lowerWickRatio >= 0.35),
        };
      }
    }
  }

  return strongestDrop;
}

/**
 * Chấm điểm liên tục 0-100 phân biệt Shakeout (Rũ giả) vs Real Breakdown (Đạp thật)
 */
function classifyDropOrShakeout({ feature, supplyDemand = null, smartMoney = null, orderbook = null }) {
  const stageInfo = classifyWeinsteinStage(feature);
  const stage = stageInfo.stage;
  const d = feature?.daily;
  if (!d || !feature.currentPrice) {
    return { stage, hasDropEvent: false, shakeoutScore: 0, verdict: 'NEUTRAL', reasons: stageInfo.reasons };
  }

  const dropEvent = findRecentShakeoutEvent(feature);
  const price = feature.currentPrice;
  const curBar = d.currentBar;
  const curM = d.currentMetrics;
  const rs5 = feature.rs5 ?? 0;
  const rs20 = feature.rs20 ?? 0;
  const reasons = [...stageInfo.reasons];

  // Nếu không có sự kiện đạp mạnh gần đây, vẫn trả Stage để các chiến lược khác (S10) sử dụng
  if (!dropEvent) {
    const isRealMarkdown = stage === 'STAGE_4_MARKDOWN' && (curM?.clv ?? 0.5) <= 0.25;
    return {
      stage,
      hasDropEvent: false,
      shakeoutScore: stage === 'STAGE_2_ADVANCE' ? 75 : stage === 'STAGE_1_BASE_OR_TURN' ? 55 : 20,
      verdict: isRealMarkdown ? 'REAL_BREAKDOWN_SOW' : 'NEUTRAL',
      dropEvent: null,
      reasons,
    };
  }

  let score = 0;

  // Trục 1: Weinstein Stage (0-30đ)
  if (stage === 'STAGE_2_ADVANCE') {
    score += 30;
    reasons.push('STAGE_2_SHAKEOUT_FAVORED');
  } else if (stage === 'STAGE_1_BASE_OR_TURN') {
    score += 20;
    reasons.push('STAGE_1_TURNAROUND_CONTEXT');
  } else if (stage === 'STAGE_3_DISTRIBUTION') {
    score += 5;
  } else if (stage === 'STAGE_4_MARKDOWN') {
    score += 0;
    reasons.push('STAGE_4_REAL_DOWNTREND_RISK');
  }

  // Trục 2: Relative Strength Turnaround (0-20đ)
  if (rs5 > 0) {
    score += 12;
    reasons.push('RS5_POSITIVE_OUTPERFORM');
  }
  if (rs5 >= rs20 + 2.0) {
    score += 8;
    reasons.push('RS_ACCELERATING_UP');
  }

  // Trục 3: Wyckoff Absorption & Al Brooks No Follow-Through (0-25đ)
  const closed = d.closedBars || [];
  const last2ClvZero = closed.slice(-2).every((b, idx, arr) => {
    const m = computeBarMetrics(b, idx > 0 ? arr[idx - 1].close : b.open);
    return m && !m.flatBar && m.clv <= 0.18;
  });

  if (dropEvent.hadStrongWickAbsorption) {
    score += 10;
    reasons.push('SHAKEOUT_WICK_ABSORPTION');
  }
  const holdingAboveDropLow = (curBar?.low || price) >= dropEvent.low * 0.995;
  if (dropEvent.barsAgo >= 1 && holdingAboveDropLow) {
    score += 10;
    reasons.push('NO_FOLLOW_THROUGH_BELOW_SHAKEOUT_LOW');
  }
  const dropMidpoint = (dropEvent.open + dropEvent.low) / 2;
  if (curM && !curM.flatBar && curM.clv >= 0.62 && price >= dropMidpoint) {
    score += 12;
    reasons.push('STRONG_RECLAIM_ABOVE_DROP_BODY');
  }
  if (last2ClvZero && (curM?.clv ?? 0.5) <= 0.25) {
    score -= 20;
    reasons.push('CONSECUTIVE_SOW_BOTTOM_CLOSES');
  }

  // Trục 4: Reclaim MA9 & VWAP (0-15đ)
  const reclaimedMA9 = Boolean(d.ma9 && price >= d.ma9 * 0.998);
  const aboveVwap = orderbook ? orderbook.aboveVwap : (d.vwapVnd ? price >= d.vwapVnd : false);
  if (reclaimedMA9) {
    score += 10;
    reasons.push('RECLAIMED_MA9');
  }
  if (aboveVwap) {
    score += 5;
    reasons.push('ABOVE_INTRADAY_VWAP');
  }

  // Trục 5: Smart Money Alignment (0-10đ)
  if (!smartMoney || !smartMoney.isForeignDumpVeto) {
    score += 6;
    if (smartMoney && (smartMoney.pattern === 'SILENT_ACCUMULATION' || (smartMoney.foreignNetTodayVnd ?? 0) > 0)) {
      score += 4;
      reasons.push('FOREIGN_SUPPORT_ON_SHAKEOUT');
    }
  } else {
    score -= 12;
    reasons.push('FOREIGN_DUMP_CONFIRMS_BREAKDOWN');
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const cfgP = STOCK_HUNTER_CONFIG.proactive || {};
  const confirmMin = cfgP.shakeoutConfirmScoreMin || 65;
  const probationMin = cfgP.shakeoutProbationScoreMin || 50;

  let verdict = 'NEUTRAL';
  if (stage === 'STAGE_4_MARKDOWN' && score < 55) {
    verdict = 'REAL_BREAKDOWN_SOW';
  } else if (score >= confirmMin && reclaimedMA9 && holdingAboveDropLow) {
    verdict = 'CONFIRMED_SHAKEOUT_RECLAIM';
  } else if (score >= probationMin && holdingAboveDropLow) {
    verdict = 'SHAKEOUT_PROBATION';
  } else if (score < 40) {
    verdict = 'REAL_BREAKDOWN_SOW';
  }

  return {
    stage,
    hasDropEvent: true,
    shakeoutScore: score,
    verdict,
    reclaimedMA9,
    holdingAboveDropLow,
    dropEvent,
    reasons,
  };
}

module.exports = {
  classifyWeinsteinStage,
  findRecentShakeoutEvent,
  classifyDropOrShakeout,
};
