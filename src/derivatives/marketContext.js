/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║   🧠 VN30F v6.0 — Market Context Engine                      ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  Phân tích bối cảnh thị trường — Trader thật luôn đọc bối   ║
 * ║  cảnh trước khi vào lệnh!                                   ║
 * ║                                                                ║
 * ║  • 6 Khung giờ vàng (Session Intelligence)                   ║
 * ║  • Basis Analysis (Premium/Discount vs VN30 Index)           ║
 * ║  • Cung cầu NN/Tự Doanh/Đám đông (Supply-Demand)            ║
 * ║  • Session Risk Level (tự động nâng cảnh giác)               ║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const { config } = require('../config');

// ─── 6 KHUNG GIỜ VÀNG TRONG PHIÊN ──────────────────────────
const SESSIONS = [
  {
    id: 'ATO',
    start: '08:45', end: '09:00',
    name: 'ATO — Giám sát khớp lệnh mở cửa (08:45-09:00)',
    riskLevel: 'EXTREME',
    strategy: 'GIÁM SÁT ATO (GAP, biên độ, lực kê khớp dự kiến). Chờ đúng 09:00 bắt đầu đọc cung cầu đi lệnh.',
    description: 'Theo dõi sát chuyển động giá ATO để nắm ý đồ mở cửa trước phiên khớp lệnh liên tục 09:00.',
    emoji: '👀',
  },
  {
    id: 'EARLY_OPEN',
    start: '09:00', end: '09:15',
    name: '09:00-09:15 — Mở cửa phiên liên tục (Đọc cung cầu từ 09:00)',
    riskLevel: 'LOW',
    strategy: '🎯 BẮT ĐẦU ĐỌC CUNG CẦU TỪ 09:00! Sau khi giám sát ATO 08:45-09:00, có điểm cung cầu xác nhận là đánh.',
    description: 'Đọc trực tiếp dòng lệnh Flow, Sổ lệnh & 7 Trụ ngay từ 09:00, không chờ trễ tới 09:12.',
    emoji: '⚡',
    isOptimal: true,
  },
  {
    id: 'MORNING_PRIME',
    start: '09:15', end: '11:30',
    name: '09:15-11:30 — SÓNG SÁNG VÀNG (TẬP TRUNG CAO ĐỘ)',
    riskLevel: 'LOW',
    strategy: '🎯 KHUNG GIỜ CẦN TẬP TRUNG NHẤT! Sóng mượt, thanh khoản tổ chức thật, bám cung cầu đi lệnh đều.',
    description: 'Xu hướng chính hình thành rõ ràng, ít bẫy nhiễu, cơ hội ăn biên lớn.',
    emoji: '🔥',
    isOptimal: true,
  },
  {
    id: 'AFTERNOON_SESSION',
    start: '13:00', end: '14:20',
    name: '13:00-14:19 — SÓNG CHIỀU CHỦ LỰC (ĐỌC CUNG CẦU ĐI LỆNH ĐỀU)',
    riskLevel: 'LOW',
    strategy: '🔥 SÓNG CHIỀU LỚN (13:00-14:19)! Đọc sát cung cầu đa khung & dòng lệnh để bắt trọn Big Short / Big Long.',
    description: 'Phiên chiều từ 13:30-14:19 thường xuất hiện sóng xu hướng rất xa; đọc cung cầu đi lệnh đều, chỉ sau 14:19 mới chậm lại.',
    emoji: '🚀',
    isOptimal: true,
  },
  {
    id: 'LATE_AFTERNOON_SLOWDOWN',
    start: '14:20', end: '14:25',
    name: '14:20-14:24 — CUỐI PHIÊN CHIỀU (CHẬM LẠI SAU 14:19)',
    riskLevel: 'HIGH',
    strategy: '⚠️ SAU 14:19 CHẬM LẠI! Chỉ mở lệnh khi xu hướng & cung cầu áp đảo cực mạnh, ưu tiên quản trị vị thế trước ATC.',
    description: 'Sát giờ khóa sổ trước ATC, chọn lọc khắt khe và hạ nhịp giao dịch.',
    emoji: '⏳',
    isLateSlowdown: true,
  },
  {
    id: 'ATC',
    start: '14:25', end: '14:45',
    name: 'ATC — Đóng cửa & Theo dõi đến hết phiên (14:25-14:45)',
    riskLevel: 'EXTREME',
    strategy: 'Không mở vị thế mới. Đóng lệnh intraday lúc 14:28 (hoặc giữ runner Big Trend), theo dõi giá đến hết phiên 14:45.',
    description: 'Giám sát khớp lệnh ATC và định hình đóng nến ngày.',
    emoji: '🌙',
  },
];

// ─── SESSION INTELLIGENCE ───────────────────────────────────
function getCurrentSession(timeHHMM) {
  if (!timeHHMM) {
    const d = new Date(new Date().toLocaleString('en-US', { timeZone: config.timezone }));
    timeHHMM = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  for (const session of SESSIONS) {
    if (timeHHMM >= session.start && timeHHMM < session.end) {
      return session;
    }
  }

  // Giữa trưa
  if (timeHHMM >= '11:30' && timeHHMM < '13:00') {
    return {
      id: 'LUNCH_BREAK',
      start: '11:30', end: '13:00',
      name: 'Nghỉ trưa',
      riskLevel: 'EXTREME',
      strategy: 'ĐỨNG NGOÀI. Không giao dịch khi không có volume.',
      description: 'Thanh khoản kiệt quệ. Lái quay tay vẽ nến.',
      emoji: '🍜',
    };
  }

  return null;
}

/**
 * Kiểm tra có đang trong vùng Call Margin nguy hiểm nhất (14h15-14h17)
 */
function isCallMarginPeak(timeHHMM) {
  return timeHHMM >= '14:15' && timeHHMM <= '14:17';
}

/**
 * Kiểm tra có đang trong khung chậm lại cuối chiều (sau 14:19 -> 14:20-14:24)
 */
function isLateAfternoonSlowdown(timeHHMM) {
  return Boolean(timeHHMM && timeHHMM > '14:19' && timeHHMM < '14:25');
}

/**
 * Kiểm tra có đang trong vùng cấm mở lệnh mới sát/trong ATC (>= 14:25)
 */
function isDeathZone(timeHHMM) {
  return Boolean(timeHHMM && timeHHMM >= '14:25' && timeHHMM <= '14:45');
}

/**
 * Lấy Risk Level adjustment cho thời điểm hiện tại
 * Trả về hệ số nhân risk: 1.0 = bình thường, 1.5 = cảnh giác, 2.0 = cực cao
 */
function getSessionRiskMultiplier(timeHHMM) {
  if (isCallMarginPeak(timeHHMM)) return 2.5;
  if (isDeathZone(timeHHMM)) return 2.0;

  const session = getCurrentSession(timeHHMM);
  if (!session) return 1.0;

  const riskMap = {
    'LOW': 0.8,
    'MEDIUM': 1.0,
    'HIGH': 1.3,
    'EXTREME': 2.0,
  };
  return riskMap[session.riskLevel] || 1.0;
}

// ─── BASIS ANALYSIS ─────────────────────────────────────────
/**
 * Phân tích độ lệch Basis giữa F1M và VN30 Index
 * 
 * Thực tế thị trường VN30F:
 * - Đa số cả ngày Basis duy trì dương (+3 đến +8đ) là trạng thái bình thường, gần như không có giá trị dự báo tăng.
 * - Chỉ CẢNH GIÁC khi Basis ÂM:
 *   + Khi VN30 tăng mà Basis chuyển âm/duy trì âm: Dấu hiệu sắp xả hàng, bull trap, lực tăng cạn kiệt.
 *   + Khi xu hướng giảm / big short: F1 âm basis xác nhận phe Short dồn lực đè bán khốc liệt.
 * - Cảnh giác khi Basis đột biến bất thường ngoài biên (+9đ trở lên).
 */
function analyzeBasis(f1mPrice, vn30Price, vn30Change = 0) {
  if (!f1mPrice || !vn30Price) return null;

  const basis = f1mPrice - vn30Price;
  const absBasis = Math.abs(basis);
  const basisPct = (basis / vn30Price * 100);

  let description = '';
  let sentiment = 'NEUTRAL';
  let warning = '';
  let isBearishAlert = false;

  if (basis < 0) {
    if (vn30Change > 0) {
      description = `Discount ${basis.toFixed(1)}đ (F1 Âm khi VN30 Tăng) ➔ ⚠️ BẪY BULL TRAP / SẮP XẢ HÀNG`;
      sentiment = 'BEARISH_DIVERGENCE';
      warning = '⚠️ CẢNH GIÁC: VN30 tăng nhưng Basis F1 chuyển âm/duy trì âm. Dấu hiệu sắp xả hàng, bull trap rủi ro cao!';
      isBearishAlert = true;
    } else {
      description = `Discount ${basis.toFixed(1)}đ (F1 chiết khấu âm) ➔ 🔴 ÁP LỰC ĐÈ BÁN / THUẬN SHORT`;
      sentiment = 'BEARISH';
      warning = '⚠️ Basis F1 ÂM trong thế giảm: Phe Short đang áp đảo, cảnh giác quán tính giảm tiếp!';
      isBearishAlert = true;
    }
  } else if (basis >= 0 && basis <= 9.0) {
    // Vùng thông thường ở TTCK VN (+3 đến +8đ): Giữ dương gần như không có ý nghĩa dự báo
    description = `Dương +${basis.toFixed(1)}đ (Biên bình thường +3~+8đ)`;
    sentiment = 'NEUTRAL';
  } else {
    // Basis dương đột biến ngoài khoảng bình thường
    description = `Premium cao đột biến +${basis.toFixed(1)}đ`;
    sentiment = 'ANOMALY_HIGH';
    warning = '⚠️ Basis dương đột biến ngoài khoảng thông thường (> +9đ) ➔ Cảnh giác kéo giật cục bộ!';
  }

  return {
    basis: Number(basis.toFixed(1)),
    basisPct: Number(basisPct.toFixed(2)),
    description,
    sentiment,
    warning,
    isBullish: false, // Giữ dương bình thường không coi là tín hiệu Bullish
    isBearish: isBearishAlert,
    isExtreme: basis < -3.0 || basis > 10.0,
    text: `Basis: ${basis >= 0 ? '+' : ''}${basis.toFixed(1)}đ — ${description}`,
  };
}

// ─── SUPPLY-DEMAND ANALYZER ─────────────────────────────────
/**
 * Phân tích cung cầu từ dữ liệu OI
 * 
 * NN Long ròng → Smart Money đặt cược LONG
 * NN Short ròng → Smart Money đặt cược SHORT
 * TD đối ứng NN → Hedging (bình thường)
 * Đám đông ngược NN → Đám đông thường sai
 */
function analyzeSupplyDemand(oiData) {
  if (!oiData) return null;

  const nnNet = (oiData.foreignBuy || 0) - (oiData.foreignSell || 0);
  const nnBuy = oiData.foreignBuy || 0;
  const nnSell = oiData.foreignSell || 0;
  const totalVol = oiData.totalVolume || 0;
  const totalOI = oiData.totalOI || 0;

  // NN Sentiment
  let nnSentiment = 'NEUTRAL';
  let nnDesc = '';
  if (nnNet > 500) {
    nnSentiment = 'STRONG_LONG';
    nnDesc = `NN Long ròng mạnh +${nnNet.toLocaleString()} HĐ — Smart Money đặt cược TĂNG`;
  } else if (nnNet > 200) {
    nnSentiment = 'LONG';
    nnDesc = `NN Long ròng +${nnNet.toLocaleString()} HĐ — Nghiêng về phe Mua`;
  } else if (nnNet < -500) {
    nnSentiment = 'STRONG_SHORT';
    nnDesc = `NN Short ròng mạnh ${nnNet.toLocaleString()} HĐ — Smart Money đặt cược GIẢM`;
  } else if (nnNet < -200) {
    nnSentiment = 'SHORT';
    nnDesc = `NN Short ròng ${nnNet.toLocaleString()} HĐ — Nghiêng về phe Bán`;
  } else {
    nnDesc = `NN cân bằng (${nnNet >= 0 ? '+' : ''}${nnNet.toLocaleString()} HĐ) — Chưa rõ ý đồ`;
  }

  // Thanh khoản mỏng hay dày
  let liquidityLevel = 'NORMAL';
  let liquidityDesc = '';
  if (totalVol > 0) {
    if (totalVol < 30000) {
      liquidityLevel = 'THIN';
      liquidityDesc = 'Thanh khoản MỎNG — Cẩn trọng bẫy lái!';
    } else if (totalVol < 60000) {
      liquidityLevel = 'NORMAL';
      liquidityDesc = 'Thanh khoản bình thường';
    } else {
      liquidityLevel = 'THICK';
      liquidityDesc = 'Thanh khoản DÀY — Sóng lớn đang hình thành';
    }
  }

  return {
    nnNet,
    nnBuy,
    nnSell,
    nnSentiment,
    nnDesc,
    totalVol,
    totalOI,
    liquidityLevel,
    liquidityDesc,
    isNNBullish: nnSentiment.includes('LONG'),
    isNNBearish: nnSentiment.includes('SHORT'),
  };
}

// ─── COMPREHENSIVE MARKET CONTEXT ───────────────────────────
/**
 * Xây dựng bối cảnh thị trường toàn diện
 * Gọi hàm này trước MỌI quyết định giao dịch
 */
function buildMarketContext(f1mPrice, vn30Price, oiData, timeHHMM) {
  // Fallback prices từ memory cache nếu thiếu dữ liệu
  if (!f1mPrice || !vn30Price) {
    try {
      const dataFetcher = require('./dataFetcher');
      const lastKnown = dataFetcher.getLastKnownPrices();
      if (!f1mPrice && lastKnown.f1m) f1mPrice = lastKnown.f1m;
      if (!vn30Price && lastKnown.vn30) vn30Price = lastKnown.vn30;
    } catch (e) {}
  }

  const session = getCurrentSession(timeHHMM);
  const basis = analyzeBasis(f1mPrice, vn30Price);
  const supplyDemand = analyzeSupplyDemand(oiData);
  const riskMultiplier = getSessionRiskMultiplier(timeHHMM);
  const isCallMargin = isCallMarginPeak(timeHHMM);
  const isLateSlowdown = isLateAfternoonSlowdown(timeHHMM);
  const isDeath = isDeathZone(timeHHMM);

  // Tổng hợp sentiment
  let overallSentiment = 'NEUTRAL';
  let sentimentScore = 0; // -100 to +100

  if (basis) {
    if (basis.isBullish) sentimentScore += basis.isExtreme ? 25 : 15;
    if (basis.isBearish) sentimentScore -= basis.isExtreme ? 25 : 15;
  }

  if (supplyDemand) {
    if (supplyDemand.isNNBullish) sentimentScore += supplyDemand.nnSentiment === 'STRONG_LONG' ? 30 : 15;
    if (supplyDemand.isNNBearish) sentimentScore -= supplyDemand.nnSentiment === 'STRONG_SHORT' ? 30 : 15;
  }

  if (sentimentScore >= 25) overallSentiment = 'BULLISH';
  else if (sentimentScore >= 10) overallSentiment = 'LEAN_BULLISH';
  else if (sentimentScore <= -25) overallSentiment = 'BEARISH';
  else if (sentimentScore <= -10) overallSentiment = 'LEAN_BEARISH';

  return {
    f1mPrice,
    vn30Price,
    session,
    basis,
    supplyDemand,
    riskMultiplier,
    isCallMargin,
    isLateSlowdown,
    isDeath,
    overallSentiment,
    sentimentScore,
    // Helper flags:
    // - ATO (08:45-08:59), Nghỉ trưa (11:30-12:59), ATC (>= 14:25): chỉ giám sát, không mở mới
    // - Từ 09:00-11:29 và 13:00-14:19: đọc cung cầu đi lệnh đều bình thường
    // - Sau 14:19 (14:20-14:24): chậm lại (isLateSlowdown = true), chỉ đánh kèo cung cầu cực rõ
    shouldBlockEntry: !session || session.riskLevel === 'EXTREME',
    shouldMaxProtection: isDeath,
    isOptimalTime: Boolean(session && session.isOptimal),
    isAfternoonTrapZone: false,
  };
}

// ─── TEXT BUILDERS ──────────────────────────────────────────
/**
 * Build context text ngắn gọn cho notification (2-3 dòng)
 */
function buildContextSummary(context) {
  if (!context) return '';

  const lines = [];

  // Session
  if (context.session) {
    lines.push(`${context.session.emoji} ${context.session.name}`);
  }

  // Basis
  if (context.basis) {
    lines.push(`📐 ${context.basis.text}`);
    if (context.basis.warning) lines.push(context.basis.warning);
  }

  // NN
  if (context.supplyDemand) {
    lines.push(`🌐 ${context.supplyDemand.nnDesc}`);
    if (context.supplyDemand.liquidityLevel === 'THIN') {
      lines.push(`⚠️ ${context.supplyDemand.liquidityDesc}`);
    }
  }

  // Afternoon & post-14:19 slowdown notes
  if (context.isLateSlowdown) {
    lines.push(`⏳ SAU 14:19 (14:20-14:24): Chậm lại, chỉ vào khi cung cầu áp đảo rõ rệt!`);
  } else if (context.isCallMargin) {
    lines.push(`⚡ Khung 14h15-14h17 (Force Sell/Call Margin): Bám sát dòng lệnh cung cầu thực, tuyệt đối không gồng ngược sóng!`);
  } else if (context.isDeath) {
    lines.push(`🌙 Sát/Trong ATC (14h25-14h45): Không mở mới, giám sát đến hết phiên.`);
  }

  return lines.join('\n');
}

module.exports = {
  SESSIONS,
  getCurrentSession,
  isCallMarginPeak,
  isLateAfternoonSlowdown,
  isDeathZone,
  getSessionRiskMultiplier,
  analyzeBasis,
  analyzeSupplyDemand,
  buildMarketContext,
  buildContextSummary,
};
