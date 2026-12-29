/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║   🏛️ VN30F — Pillar Stock Monitor (Giám sát 7 Trụ Điều Tiết)  ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  Chuyên sâu điều tiết thị trường Phái Sinh VN30F:            ║
 * ║  Giám sát realtime 7 cổ phiếu trụ ảnh hưởng lớn nhất:        ║
 * ║  VIC, VPL, VHM, MCH, VCB, GAS, VJC                          ║
 * ║                                                               ║
 * ║  Phát hiện:                                                  ║
 * ║  • Kéo trụ ảo / Xả trụ đè chỉ số (Single pillar manipulation)║
 * ║  • Đồng thuận trụ (Consensus Long/Short)                      ║
 * ║  • Phân kỳ trụ vs F1M (Bull/Bear Trap)                       ║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const { fetchRealtimeData } = require('../stockService');

// 7 mã trụ trọng yếu chi phối VN30 và VNINDEX theo yêu cầu hệ thống
const TRACKED_PILLARS = ['VIC', 'VPL', 'VHM', 'MCH', 'VCB', 'GAS', 'VJC'];

// Cache chống spam API
let _pillarCache = {
  timestamp: 0,
  data: null,
};
const CACHE_TTL_MS = 20 * 1000; // 20 giây

/**
 * Lấy dữ liệu realtime 7 mã trụ kèm cache
 */
async function fetchPillarData(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && _pillarCache.data && (now - _pillarCache.timestamp < CACHE_TTL_MS)) {
    return _pillarCache.data;
  }

  try {
    const rawList = await fetchRealtimeData(TRACKED_PILLARS);
    if (rawList && rawList.length > 0) {
      _pillarCache = {
        timestamp: now,
        data: rawList,
      };
      return rawList;
    }
  } catch (err) {
    console.error('   ⚠️ [PillarMonitor] Lỗi fetch dữ liệu trụ:', err.message);
  }

  return _pillarCache.data || [];
}

/**
 * Phân tích trạng thái chi tiết của 7 mã trụ
 * @param {string|null} f1mDirection - Hướng F1 đang xét ('LONG' | 'SHORT' | null)
 * @param {boolean} forceRefresh - Buộc làm mới dữ liệu
 */
async function analyzePillars(f1mDirection = null, forceRefresh = false) {
  const rawList = await pillarMonitorApi.fetchPillarData(forceRefresh);

  const pillars = {};
  let totalPctChange = 0;
  let bullishCount = 0;
  let bearishCount = 0;
  let neutralCount = 0;
  let strongBullCount = 0;
  let strongBearCount = 0;

  for (const sym of TRACKED_PILLARS) {
    const item = rawList.find(d => d.sym === sym) || null;
    if (!item) {
      pillars[sym] = {
        sym,
        price: 0,
        refPrice: 0,
        changePct: 0,
        volume: 0,
        status: 'UNKNOWN',
        emoji: '⚪',
        isGreen: false,
        isRed: false,
      };
      neutralCount++;
      continue;
    }

    const price = parseFloat(item.lastPrice) || parseFloat(item.r) || 0;
    const ref = parseFloat(item.r) || price;
    const ceil = parseFloat(item.c) || (ref * 1.07);
    const floor = parseFloat(item.f) || (ref * 0.93);

    // Tính chính xác % thay đổi realtime từ giá hiện tại so với tham chiếu
    // (TUYỆT ĐỐI KHÔNG dùng item.changePc vì VPS API trả về số dương không mang dấu âm khi giảm)
    let changePct = 0;
    if (ref > 0 && price > 0) {
      changePct = parseFloat((((price - ref) / ref) * 100).toFixed(2));
    }

    const vol = parseInt(item.lot, 10) || 0;
    totalPctChange += changePct;

    let status = 'NEUTRAL';
    let emoji = '⚪';

    // Nhận diện tím trần / xanh lơ sàn
    if (price >= ceil - 0.05 && price > 0) {
      status = 'CEILING';
      emoji = '🟣';
      strongBullCount++;
      bullishCount++;
    } else if (price <= floor + 0.05 && price > 0) {
      status = 'FLOOR';
      emoji = '🔵';
      strongBearCount++;
      bearishCount++;
    } else if (changePct >= 1.5) {
      status = 'STRONG_BULL';
      emoji = '🚀';
      strongBullCount++;
      bullishCount++;
    } else if (changePct >= 0.5) {
      status = 'BULLISH';
      emoji = '🟢';
      bullishCount++;
    } else if (changePct <= -1.5) {
      status = 'STRONG_BEAR';
      emoji = '🔻';
      strongBearCount++;
      bearishCount++;
    } else if (changePct <= -0.5) {
      status = 'BEARISH';
      emoji = '🔴';
      bearishCount++;
    } else {
      neutralCount++;
    }

    pillars[sym] = {
      sym,
      price,
      refPrice: ref,
      changePct,
      volume: vol,
      status,
      emoji,
      isGreen: changePct > 0,
      isRed: changePct < 0,
    };
  }

  const validCount = TRACKED_PILLARS.length;
  const avgChangePct = validCount > 0 ? parseFloat((totalPctChange / validCount).toFixed(2)) : 0;

  // Tính điểm đồng thuận pillarScore (-100 đến +100)
  // Mỗi trụ bull +15, strong bull +20, bear -15, strong bear -20
  let rawScore = 0;
  for (const sym of TRACKED_PILLARS) {
    const p = pillars[sym];
    if (p.status === 'STRONG_BULL') rawScore += 20;
    else if (p.status === 'BULLISH') rawScore += 12;
    else if (p.status === 'STRONG_BEAR') rawScore -= 20;
    else if (p.status === 'BEARISH') rawScore -= 12;
  }
  const pillarScore = Math.max(-100, Math.min(100, rawScore));

  // Nhận diện trạng thái đồng thuận
  let consensus = 'NEUTRAL';
  let consensusLabel = 'PHÂN HÓA (Không đồng thuận)';

  if (bullishCount >= 5 && bearishCount === 0) {
    consensus = 'STRONG_LONG';
    consensusLabel = '🟢 ĐỒNG THUẬN TĂNG RẤT MẠNH';
  } else if (bullishCount >= 4 && (bearishCount <= 1 || (strongBullCount >= 2 && pillarScore >= 32 && bearishCount <= 2))) {
    consensus = 'LONG';
    consensusLabel = '🟢 ĐỒNG THUẬN TĂNG';
  } else if (bearishCount >= 5 && bullishCount === 0) {
    consensus = 'STRONG_SHORT';
    consensusLabel = '🔴 ĐỒNG THUẬN GIẢM RẤT MẠNH';
  } else if (bearishCount >= 4 && (bullishCount <= 1 || (strongBearCount >= 2 && pillarScore <= -32 && bullishCount <= 2))) {
    consensus = 'SHORT';
    consensusLabel = '🔴 ĐỒNG THUẬN GIẢM';
  } else if (bullishCount >= 3 && bearishCount >= 3) {
    consensus = 'CONFLICT';
    consensusLabel = '⚡ GIẰNG CO TRỤ (Kéo con này xả con kia)';
  }

  const bias = (consensus === 'STRONG_LONG' || consensus === 'LONG' || pillarScore >= 24)
    ? 'BULLISH'
    : ((consensus === 'STRONG_SHORT' || consensus === 'SHORT' || pillarScore <= -24) ? 'BEARISH' : 'NEUTRAL');

  // Phát hiện bẫy kéo/đạp trụ ĐƠN LẺ thực sự (Single Pillar Manipulation — chỉ 1 mã kéo/đạp thốc ngược đa số trụ còn lại):
  // - Kéo thốc 1 trụ đơn lẻ (>= +2.5%, strongBullCount === 1) trong khi >= 3 trụ khác ĐỎ -> BẪY DỤ LONG (CHỈ chặn LONG, KHÔNG chặn SHORT!)
  // - Đạp thốc 1 trụ đơn lẻ (<= -2.5%, strongBearCount === 1) trong khi >= 3 trụ khác XANH -> BẪY DỤ SHORT (CHỈ chặn SHORT, KHÔNG chặn LONG!)
  const manipulationWarnings = [];
  let manipulationTrap = null;
  const pumpingPillars = TRACKED_PILLARS.filter(s => pillars[s].changePct >= 2.5);
  const dumpingPillars = TRACKED_PILLARS.filter(s => pillars[s].changePct <= -2.5);

  if (pumpingPillars.length === 1 && strongBullCount <= 1 && bearishCount >= 3) {
    const pumpSym = pumpingPillars[0];
    const warnText = `🚨 BẪY KÉO TRỤ ĐIỀU TIẾT: Kéo thốc ${pumpSym} (+${pillars[pumpSym].changePct}%) để giữ chỉ số ảo trong khi ${bearishCount} trụ khác đỏ!`;
    manipulationTrap = {
      type: 'BULL_TRAP_SINGLE_PUMP',
      blocksDirection: 'LONG',
      favorsDirection: 'SHORT',
      pillar: pumpSym,
      changePct: pillars[pumpSym].changePct,
      opposingCount: bearishCount,
      warning: warnText,
    };
    if (!f1mDirection || f1mDirection === 'LONG') {
      manipulationWarnings.push(warnText);
    }
  } else if (dumpingPillars.length === 1 && strongBearCount <= 1 && bullishCount >= 3) {
    const dumpSym = dumpingPillars[0];
    const warnText = `🚨 BẪY ĐẠP TRỤ ÉP PHÁI SINH: Đạp thốc ${dumpSym} (${pillars[dumpSym].changePct}%) trong khi ${bullishCount} trụ khác xanh!`;
    manipulationTrap = {
      type: 'BEAR_TRAP_SINGLE_DUMP',
      blocksDirection: 'SHORT',
      favorsDirection: 'LONG',
      pillar: dumpSym,
      changePct: pillars[dumpSym].changePct,
      opposingCount: bullishCount,
      warning: warnText,
    };
    if (!f1mDirection || f1mDirection === 'SHORT') {
      manipulationWarnings.push(warnText);
    }
  }

  // Phát hiện phân kỳ F1 vs Trụ (chỉ cảnh báo đúng chiều đang định mở/giữ)
  let divergenceWithF1 = null;
  if (f1mDirection === 'LONG') {
    if (bearishCount >= 4 && bullishCount <= 2) {
      divergenceWithF1 = 'BEARISH_DIVERGENCE';
      manipulationWarnings.push(
        `🚨 PHÂN KỲ NGUY HIỂM: F1 muốn Long nhưng ${bearishCount}/7 trụ đang ĐỎ → Khả năng Bull Trap rất cao!`
      );
    }
  } else if (f1mDirection === 'SHORT') {
    if (bullishCount >= 4 && bearishCount <= 2) {
      divergenceWithF1 = 'BULLISH_DIVERGENCE';
      manipulationWarnings.push(
        `🚨 PHÂN KỲ NGUY HIỂM: F1 muốn Short nhưng ${bullishCount}/7 trụ đang XANH → Khả năng Bear Trap rất cao!`
      );
    }
  }

  return {
    pillars,
    avgChangePct,
    bullishCount,
    bearishCount,
    neutralCount,
    strongBullCount,
    strongBearCount,
    pillarScore,
    bias,
    consensus,
    consensusLabel,
    manipulationTrap,
    manipulationWarnings,
    divergenceWithF1,
    isAlignedWithLong: (consensus === 'LONG' || consensus === 'STRONG_LONG') && manipulationTrap?.blocksDirection !== 'LONG',
    isAlignedWithShort: (consensus === 'SHORT' || consensus === 'STRONG_SHORT') && manipulationTrap?.blocksDirection !== 'SHORT',
  };
}

/**
 * Format chuỗi tóm tắt 7 trụ cho thông báo Telegram
 * Súc tích, trực quan, đọc 2 giây nắm được bản chất dòng tiền trụ
 */
function formatPillarsForNotification(analysis) {
  if (!analysis || !analysis.pillars) return '';

  const { pillars, consensusLabel, manipulationWarnings } = analysis;

  const parts = TRACKED_PILLARS.map(s => {
    const p = pillars[s];
    if (!p || p.status === 'UNKNOWN') return `${s}: 0.0% ⚪`;
    const sign = p.changePct > 0 ? '+' : '';
    return `${s}: ${sign}${p.changePct.toFixed(1)}% ${p.emoji}`;
  });

  // Chia 2 dòng cho dễ đọc trên điện thoại
  const line1 = parts.slice(0, 4).join(' | ');
  const line2 = parts.slice(4).join(' | ');

  let result = `🏛️ <b>7 TRỤ ĐIỀU TIẾT (VN30/VNINDEX):</b>\n`;
  result += `• ${line1}\n`;
  result += `• ${line2}\n`;
  result += `👉 <i>Trạng thái: ${consensusLabel}</i>\n`;

  if (manipulationWarnings && manipulationWarnings.length > 0) {
    for (const w of manipulationWarnings) {
      result += `${w}\n`;
    }
  }

  return result;
}

/**
 * V16: Giám sát rổ Top-12 cổ phiếu trọng số Free-Float lớn nhất điều tiết VN30F1M
 * (FPT, TCB, HPG, VPB, ACB, MBB, MWG, STB, VCB, CTG, BID, VIC) + toàn rổ 30 mã khi có sẵn.
 */
async function analyzeWeightedVn30Basket(forceRefresh = false) {
  const { TOP12_HEAVY_VN30, VN30_FREE_FLOAT_WEIGHTS } = require('./v16/cashBasketBasisEngine');
  const now = Date.now();
  if (!forceRefresh && _weightedBasketCache.data && (now - _weightedBasketCache.timestamp < CACHE_TTL_MS)) {
    return _weightedBasketCache.data;
  }
  try {
    const rawList = await fetchRealtimeData(TOP12_HEAVY_VN30);
    if (Array.isArray(rawList) && rawList.length > 0) {
      let green = 0, red = 0, bullW = 0, bearW = 0, totalW = 0;
      for (const sym of TOP12_HEAVY_VN30) {
        const item = rawList.find(d => d.sym === sym);
        if (!item) continue;
        const price = parseFloat(item.lastPrice) || parseFloat(item.r) || 0;
        const ref = parseFloat(item.r) || price;
        const pct = (ref > 0 && price > 0) ? ((price - ref) / ref) * 100 : 0;
        const w = VN30_FREE_FLOAT_WEIGHTS[sym] || 2.0;
        totalW += w;
        if (pct > 0.10) { green++; bullW += w; }
        else if (pct < -0.10) { red++; bearW += w; }
      }
      const snap = {
        available: totalW > 0,
        top12Total: TOP12_HEAVY_VN30.length,
        top12Green: green,
        top12Red: red,
        weightedBullPct: totalW > 0 ? Number(((bullW / totalW) * 100).toFixed(1)) : 0,
        weightedBearPct: totalW > 0 ? Number(((bearW / totalW) * 100).toFixed(1)) : 0,
        raw: rawList,
      };
      _weightedBasketCache = { timestamp: now, data: snap };
      return snap;
    }
  } catch (err) {
    console.error('   ⚠️ [PillarMonitor V16] Lỗi fetch rổ Top-12 VN30:', err.message);
  }
  return _weightedBasketCache.data || { available: false, top12Total: 0, top12Green: 0, top12Red: 0, weightedBullPct: 0, weightedBearPct: 0, raw: [] };
}

let _weightedBasketCache = { timestamp: 0, data: null };

const pillarMonitorApi = {
  TRACKED_PILLARS,
  fetchPillarData,
  analyzePillars,
  analyzeWeightedVn30Basket,
  formatPillarsForNotification,
};

module.exports = pillarMonitorApi;


