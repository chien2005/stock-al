/**
 * AI STOCK HUNTER V6.0 - Hồ sơ Chất lượng Doanh nghiệp, Phân hạng Hào Kinh Tế & Blacklist Chống Kéo Xả
 * Phân loại rạch ròi cho Hệ thống 3 Tầng (08:10 Morning Tri-Tier Engine):
 * 1. `CORE_COMPOUNDER`: Doanh nghiệp tăng trưởng bền vững / đầu ngành tài chính sạch, cổ tức đều (FPT, VNM, VCB, ACB, MBB, REE, DGC, GAS, PNJ, CTR, GMD, MCH...)
 *    -> Mở khóa cả 3 Tầng: T+ (Tầng 1) + Trung hạn Định giá rẻ (Tầng 2) + Bắt đáy sớm Buffett (Tầng 3).
 * 2. `CORE_CYCLICAL_LEADER`: Đầu ngành chu kỳ số 1-2 Việt Nam, nền tảng tài sản & thị phần thật (BID, CTG, TCB, HPG, SSI, TCX, VCI, HCM, MWG, STB, HDB, VPB, BSR, PVS, KDH, NLG, BCM...)
 *    -> Mở khóa cả 3 Tầng khi đạt đủ biên độ chiết khấu chu kỳ từng ngành (`minBottomDrawdownPct`).
 * 3. `VN30_SPEC_OR_ECOSYSTEM`: Thành viên VN30 có tính hệ sinh thái / biến động riêng (VIC, VPL, SHB, SSB, POW, VJC)
 *    -> Có mặt đầy đủ trong rổ quét & Tầng 1 T+, nhưng cẩn trọng không bắt đáy mù quáng ở Tầng 3 nếu qualityScore < 78.
 * 4. `TRADING_BETA_ONLY`: Cổ phiếu Midcap High-Beta nhạy sóng (BSI, FTS, CTS, VIX, HSG, NKG, FRT, DGW, HAH, DPM, DCM...)
 *    -> Chỉ đánh Tầng 1 T+ theo quy tắc DNA Biên Lỏng (kiểm tra nền 3 tuần + chờ retest cạn cung); KHÔNG bắt dao rơi Tầng 3.
 * 5. `PUMP_DUMP_BLACKLIST`: Cổ phiếu BĐS yếu nợ vay lớn, Xây dựng diện cảnh báo, Thủy sản & Dược phẩm tính kéo xả cao
 *    -> CẤM TUYỆT ĐỐI đưa vào Tầng 2 (Trung hạn) và Tầng 3A/3B (Bắt đáy sớm / Chuẩn bị bắt đáy)!
 */

function coreCompounder(qualityScore, valuationModel = 'PE_GROWTH', minBottomDrawdownPct = -22, extra = {}) {
  return {
    verified: true,
    status: 'ACTIVE',
    qualityScore,
    qualityCoverage: 1.0,
    materialEventBlock: false,
    fundamentalClass: 'CORE_COMPOUNDER',
    valuationModel, // 'PE_GROWTH' | 'PB_CYCLICAL' | 'DIVIDEND_CASHFLOW'
    allowMediumTerm: true,
    allowEarlyBottomFish: true,
    minBottomDrawdownPct,
    ...extra,
  };
}

function coreCyclical(qualityScore, valuationModel = 'PB_CYCLICAL', minBottomDrawdownPct = -26, extra = {}) {
  return {
    verified: true,
    status: 'ACTIVE',
    qualityScore,
    qualityCoverage: 1.0,
    materialEventBlock: false,
    fundamentalClass: 'CORE_CYCLICAL_LEADER',
    valuationModel,
    allowMediumTerm: qualityScore >= 76,
    allowEarlyBottomFish: qualityScore >= 78,
    minBottomDrawdownPct,
    ...extra,
  };
}

function tradingBetaOnly(qualityScore = 73, extra = {}) {
  return {
    verified: true,
    status: 'ACTIVE',
    qualityScore,
    qualityCoverage: 0.9,
    materialEventBlock: false,
    fundamentalClass: 'TRADING_BETA_ONLY',
    valuationModel: 'MOMENTUM_CYCLE',
    allowMediumTerm: false,
    allowEarlyBottomFish: false,
    minBottomDrawdownPct: -45,
    ...extra,
  };
}

function pumpDumpBlacklist(qualityScore, reasonVi, status = 'ACTIVE', materialEventBlock = false) {
  return {
    verified: true,
    status,
    qualityScore,
    qualityCoverage: 1.0,
    materialEventBlock,
    fundamentalClass: 'PUMP_DUMP_BLACKLIST',
    valuationModel: 'AVOID_VALUE_TRAP',
    allowMediumTerm: false,
    allowEarlyBottomFish: false,
    blacklistBottomReason: reasonVi,
  };
}

const QUALITY_PROFILES = {
  // ── 1. NGÂN HÀNG (Đầy đủ VN30 Banks + Top Commercial Banks) ──
  VCB: coreCompounder(94, 'PB_CYCLICAL', -20, { refPbMedian3Y: 2.6, cheapPbThreshold: 2.1 }),
  BID: coreCyclical(85, 'PB_CYCLICAL', -24, { refPbMedian3Y: 2.0, cheapPbThreshold: 1.65 }),
  CTG: coreCyclical(85, 'PB_CYCLICAL', -24, { refPbMedian3Y: 1.45, cheapPbThreshold: 1.20 }),
  TCB: coreCyclical(89, 'PB_CYCLICAL', -24, { refPbMedian3Y: 1.35, cheapPbThreshold: 1.10 }),
  MBB: coreCompounder(87, 'PB_CYCLICAL', -22, { refPbMedian3Y: 1.35, cheapPbThreshold: 1.10 }),
  ACB: coreCompounder(88, 'PB_CYCLICAL', -20, { refPbMedian3Y: 1.45, cheapPbThreshold: 1.20 }),
  HDB: coreCyclical(81, 'PB_CYCLICAL', -25, { refPbMedian3Y: 1.45, cheapPbThreshold: 1.15 }),
  VPB: coreCyclical(78, 'PB_CYCLICAL', -26, { refPbMedian3Y: 1.25, cheapPbThreshold: 1.05 }),
  STB: coreCyclical(79, 'PB_CYCLICAL', -26, { refPbMedian3Y: 1.35, cheapPbThreshold: 1.10 }),
  VIB: coreCyclical(80, 'PB_CYCLICAL', -25, { refPbMedian3Y: 1.40, cheapPbThreshold: 1.15 }),
  LPB: coreCyclical(76, 'PB_CYCLICAL', -30, { allowEarlyBottomFish: false }), // Tăng nóng chu kỳ -> chỉ đánh T+ / Trung hạn chọn lọc
  TPB: coreCyclical(77, 'PB_CYCLICAL', -28, { allowEarlyBottomFish: false }),
  SHB: coreCyclical(72, 'PB_CYCLICAL', -32, { fundamentalClass: 'VN30_SPEC_OR_ECOSYSTEM', allowMediumTerm: false, allowEarlyBottomFish: false }),
  SSB: coreCyclical(71, 'PB_CYCLICAL', -35, { fundamentalClass: 'VN30_SPEC_OR_ECOSYSTEM', allowMediumTerm: false, allowEarlyBottomFish: false }),
  MSB: tradingBetaOnly(75),
  OCB: tradingBetaOnly(74),
  NAB: tradingBetaOnly(74),
  EIB: tradingBetaOnly(70),

  // ── 2. CHỨNG KHOÁN (Đầu ngành nền tảng lớn vs Nhóm Biên lỏng High-Beta) ──
  SSI: coreCyclical(84, 'PB_CYCLICAL', -30, { refPbMedian3Y: 1.95, cheapPbThreshold: 1.50 }),
  TCX: coreCyclical(86, 'PB_CYCLICAL', -28, { refPbMedian3Y: 2.10, cheapPbThreshold: 1.65 }), // TCBS (VN30)
  VCI: coreCyclical(81, 'PB_CYCLICAL', -32, { refPbMedian3Y: 2.05, cheapPbThreshold: 1.55 }),
  HCM: coreCyclical(80, 'PB_CYCLICAL', -32, { refPbMedian3Y: 1.95, cheapPbThreshold: 1.50 }),
  VND: tradingBetaOnly(72), // Có rủi ro trái phiếu doanh nghiệp lịch sử -> chỉ đánh T+ khi có nền, không gom bắt đáy sớm
  BSI: tradingBetaOnly(76), // Biên lỏng high-beta -> đánh T+ retest nền
  FTS: tradingBetaOnly(76),
  CTS: tradingBetaOnly(74),
  MBS: tradingBetaOnly(76),
  SHS: tradingBetaOnly(73),
  VIX: tradingBetaOnly(70),
  VDS: tradingBetaOnly(72),
  ORS: tradingBetaOnly(70),

  // ── 3. CÔNG NGHỆ, VIỄN THÔNG & LOGISTICS HIỆN ĐẠI ──
  FPT: coreCompounder(95, 'PE_GROWTH', -22, { refPeMedian3Y: 21.0, cheapPeThreshold: 16.5 }),
  CTR: coreCompounder(84, 'PE_GROWTH', -26, { refPeMedian3Y: 22.0, cheapPeThreshold: 17.0 }),
  GMD: coreCompounder(85, 'PE_GROWTH', -24, { refPeMedian3Y: 16.5, cheapPeThreshold: 13.0 }),
  VTP: coreCompounder(80, 'PE_GROWTH', -30),
  SCS: coreCompounder(82, 'DIVIDEND_CASHFLOW', -22),
  CMG: tradingBetaOnly(74),
  ELC: tradingBetaOnly(72),
  HAH: tradingBetaOnly(79),
  VSC: tradingBetaOnly(74),

  // ── 4. TIÊU DÙNG THIẾT YẾU & BÁN LẺ (Loại trừ Thủy sản kéo xả khỏi Bắt đáy) ──
  VNM: coreCompounder(87, 'DIVIDEND_CASHFLOW', -18, { refPeMedian3Y: 16.5, cheapPeThreshold: 13.8 }),
  MCH: coreCompounder(88, 'DIVIDEND_CASHFLOW', -22, { refPeMedian3Y: 18.0, cheapPeThreshold: 14.5 }), // VN30 HOSE
  SAB: coreCompounder(83, 'DIVIDEND_CASHFLOW', -20, { refPeMedian3Y: 17.0, cheapPeThreshold: 13.5 }),
  MSN: coreCyclical(78, 'PB_CYCLICAL', -28),
  MWG: coreCyclical(84, 'PE_GROWTH', -25, { refPeMedian3Y: 20.0, cheapPeThreshold: 15.0 }),
  PNJ: coreCompounder(85, 'PE_GROWTH', -24, { refPeMedian3Y: 16.0, cheapPeThreshold: 12.5 }),
  FRT: tradingBetaOnly(76),
  DGW: tradingBetaOnly(75),

  // ── 5. THÉP, HÓA CHẤT, DẦU KHÍ, ĐIỆN NƯỚC & BẢO HIỂM ──
  HPG: coreCyclical(87, 'PB_CYCLICAL', -25, { refPbMedian3Y: 1.55, cheapPbThreshold: 1.25 }),
  BMP: coreCompounder(84, 'DIVIDEND_CASHFLOW', -22),
  HSG: tradingBetaOnly(74),
  NKG: tradingBetaOnly(73),
  DGC: coreCompounder(90, 'PE_GROWTH', -25, { refPeMedian3Y: 14.5, cheapPeThreshold: 11.0 }),
  GVR: coreCyclical(79, 'PB_CYCLICAL', -30), // VN30
  PHR: coreCyclical(79, 'DIVIDEND_CASHFLOW', -25),
  DPM: tradingBetaOnly(78),
  DCM: tradingBetaOnly(79),
  CSV: tradingBetaOnly(76),
  GAS: coreCompounder(87, 'DIVIDEND_CASHFLOW', -20, { refPeMedian3Y: 15.5, cheapPeThreshold: 12.8 }),
  PLX: coreCyclical(79, 'PB_CYCLICAL', -25),
  BSR: coreCyclical(80, 'PB_CYCLICAL', -26), // VN30 HOSE
  PVS: coreCyclical(81, 'PE_GROWTH', -26),
  PVT: coreCyclical(80, 'PE_GROWTH', -25),
  PVD: tradingBetaOnly(74),
  REE: coreCompounder(86, 'PE_GROWTH', -22, { refPeMedian3Y: 13.5, cheapPeThreshold: 10.8 }),
  BWE: coreCompounder(81, 'DIVIDEND_CASHFLOW', -22),
  POW: coreCyclical(75, 'PB_CYCLICAL', -28, { fundamentalClass: 'VN30_SPEC_OR_ECOSYSTEM', allowEarlyBottomFish: false }),
  NT2: tradingBetaOnly(75),
  PVI: coreCompounder(82, 'DIVIDEND_CASHFLOW', -20),
  BVH: coreCyclical(76, 'PB_CYCLICAL', -26, { allowEarlyBottomFish: false }),

  // ── 6. BĐS ĐẦU NGÀNH SẠCH, KHU CÔNG NGHIỆP, HẠ TẦNG & HÀNG KHÔNG (VN30) ──
  VHM: coreCyclical(79, 'PB_CYCLICAL', -28, { refPbMedian3Y: 1.15, cheapPbThreshold: 0.90 }),
  VRE: coreCyclical(78, 'PB_CYCLICAL', -28),
  VIC: coreCyclical(73, 'PB_CYCLICAL', -35, { fundamentalClass: 'VN30_SPEC_OR_ECOSYSTEM', allowMediumTerm: false, allowEarlyBottomFish: false }),
  VPL: coreCyclical(74, 'PB_CYCLICAL', -35, { fundamentalClass: 'VN30_SPEC_OR_ECOSYSTEM', allowMediumTerm: false, allowEarlyBottomFish: false }),
  VJC: coreCyclical(75, 'PE_GROWTH', -30, { fundamentalClass: 'VN30_SPEC_OR_ECOSYSTEM', allowMediumTerm: false, allowEarlyBottomFish: false }),
  HVN: tradingBetaOnly(73),
  KDH: coreCyclical(81, 'PB_CYCLICAL', -25),
  NLG: coreCyclical(80, 'PB_CYCLICAL', -26),
  BCM: coreCyclical(80, 'PB_CYCLICAL', -26), // VN30
  IDC: coreCyclical(81, 'DIVIDEND_CASHFLOW', -25),
  KBC: coreCyclical(77, 'PB_CYCLICAL', -30, { allowEarlyBottomFish: false }),
  SZC: tradingBetaOnly(77),
  VGC: tradingBetaOnly(76),
  CTD: coreCyclical(78, 'PB_CYCLICAL', -28),
  HHV: tradingBetaOnly(73),
  VCG: tradingBetaOnly(73),
  PC1: tradingBetaOnly(74),
  MSH: tradingBetaOnly(77),
  TNG: tradingBetaOnly(74),

  // ── 7. V6.1 BỔ SUNG CHO ĐỦ 149 MÃ NỀN ──
  BIC: coreCompounder(80, 'DIVIDEND_CASHFLOW', -22),
  BMI: tradingBetaOnly(74),
  DPR: coreCyclical(78, 'DIVIDEND_CASHFLOW', -24),
  SIP: tradingBetaOnly(76),
  ACV: coreCompounder(85, 'PE_GROWTH', -22),
  AST: coreCyclical(79, 'PE_GROWTH', -24),
  PHP: coreCyclical(79, 'DIVIDEND_CASHFLOW', -24),
  PTB: coreCyclical(78, 'PE_GROWTH', -24),
  NTP: tradingBetaOnly(77),
  KSB: tradingBetaOnly(73),
  HT1: tradingBetaOnly(72),
  LCG: tradingBetaOnly(72),
  GEX: tradingBetaOnly(75),
  GEE: tradingBetaOnly(74),
  VTK: tradingBetaOnly(75),
  VGI: tradingBetaOnly(75),
  FOX: coreCompounder(81, 'DIVIDEND_CASHFLOW', -22),
  OIL: tradingBetaOnly(72),
  PVB: tradingBetaOnly(71),
  PVC: tradingBetaOnly(71),
  GEG: tradingBetaOnly(73),
  HDG: tradingBetaOnly(74),
  TDM: coreCompounder(80, 'DIVIDEND_CASHFLOW', -20),
  PPC: tradingBetaOnly(72),
  PET: tradingBetaOnly(74),
  BAF: tradingBetaOnly(73),
  QNS: coreCompounder(82, 'DIVIDEND_CASHFLOW', -20),
  LAS: tradingBetaOnly(72),
  DDV: tradingBetaOnly(72),
  AGR: tradingBetaOnly(72),
  TVS: tradingBetaOnly(73),
  VOS: tradingBetaOnly(72),
  TCM: tradingBetaOnly(73),
  VGT: tradingBetaOnly(72),
  GIL: tradingBetaOnly(71),
  C4G: tradingBetaOnly(70),
  KHG: pumpDumpBlacklist(56, 'BĐS vốn hóa vừa đầu cơ, thanh khoản/biên dao động lớn'),
  HAG: pumpDumpBlacklist(58, 'Lịch sử nợ vay & biến động đầu cơ cao — không gom bắt đáy sớm'),
  VNA: pumpDumpBlacklist(60, 'Vận tải biển thanh khoản mỏng UPCoM, khó thoát khi giảm'),
  DCL: pumpDumpBlacklist(58, 'Dược phẩm tính đầu cơ cao, thanh khoản mỏng'),
  TNH: pumpDumpBlacklist(62, 'Y tế thanh khoản hẹp, không phù hợp bắt đáy sớm'),

  // ── 8. BLACKLIST CẤM BẮT ĐÁY & TRUNG HẠN (BĐS YẾU, XÂY DỰNG NỢ XẤU, THỦY SẢN & DƯỢC KÉO XẢ) ──
  HBC: pumpDumpBlacklist(35, 'Xây dựng diện cảnh báo / rủi ro nợ xấu', 'WARNING', true),
  NVL: pumpDumpBlacklist(45, 'BĐS đòn bẩy nợ trái phiếu cao, rủi ro pha loãng/tái cơ cấu'),
  PDR: pumpDumpBlacklist(56, 'BĐS tính đầu cơ cao, lịch sử biến động sàn liên tiếp'),
  DIG: pumpDumpBlacklist(58, 'BĐS đầu cơ kéo xả mạnh, nội tại dòng tiền cốt lõi yếu'),
  CEO: pumpDumpBlacklist(55, 'BĐS đầu cơ biên rộng HNX, tính kéo xả rất cao'),
  DXG: pumpDumpBlacklist(60, 'BĐS chu kỳ pha loãng, tính kéo xả cao — không bắt dao rơi'),
  HDC: pumpDumpBlacklist(60, 'BĐS vốn hóa vừa đòn bẩy cao'),
  TCH: pumpDumpBlacklist(62, 'Biên đầu cơ kéo xả cao'),
  CII: pumpDumpBlacklist(58, 'Đòn bẩy tài chính cao, chuyên đánh kéo xả'),
  FCN: pumpDumpBlacklist(57, 'Xây dựng biên lợi nhuận mỏng, dòng tiền yếu'),
  // Thủy sản & Nông nghiệp chu kỳ hẹp kéo xả
  ANV: pumpDumpBlacklist(60, 'Thủy sản chu kỳ hàng hóa hẹp, tính kéo xả cao'),
  FMC: pumpDumpBlacklist(63, 'Thủy sản thanh khoản mỏng, không phù hợp bắt đáy sớm'),
  VHC: tradingBetaOnly(73, { blacklistBottomReason: 'Thủy sản phụ thuộc chu kỳ xuất khẩu ngắn — chỉ đánh khi vào sóng T+' }),
  DBC: tradingBetaOnly(72, { blacklistBottomReason: 'Nông nghiệp chu kỳ thịt heo kéo xả gắt — chỉ đánh T+' }),
  PAN: pumpDumpBlacklist(62, 'Nông nghiệp đa ngành biên mỏng'),
  SBT: pumpDumpBlacklist(58, 'Mía đường tính bo cung / kéo xả cao'),
  // Dược phẩm thanh khoản mỏng / bo cung kéo xả
  DHG: pumpDumpBlacklist(64, 'Dược phẩm thanh khoản mỏng, hay kéo giật cục rồi xả'),
  IMP: pumpDumpBlacklist(64, 'Dược phẩm biên thanh khoản hẹp, không phù hợp bắt đáy chu kỳ'),
  DBD: pumpDumpBlacklist(64, 'Dược phẩm thanh khoản mỏng, tính bo cung cao'),
};

// Nhóm ngành bị loại mặc định khỏi Tầng 3 Bắt Đáy Sớm nếu chưa được whitelist đích danh
const BOTTOM_FISH_EXCLUDED_SECTOR_CODES = new Set([
  'HEALTHCARE',
  'TEXTILE_EXPORT',
]);

function getQualityProfile(symbol) {
  return QUALITY_PROFILES[symbol] || {
    verified: false,
    status: 'ACTIVE',
    qualityScore: null,
    qualityCoverage: 0,
    materialEventBlock: false,
    fundamentalClass: 'UNCLASSIFIED_MIDCAP',
    valuationModel: 'PRICE_CYCLE_ONLY',
    allowMediumTerm: false,
    allowEarlyBottomFish: false,
    minBottomDrawdownPct: -35,
  };
}

function isEligibleForBottomFishing(symbol, sectorCode = '') {
  const prof = getQualityProfile(symbol);
  if (!prof || !prof.verified) return false;
  if (prof.status !== 'ACTIVE' || prof.materialEventBlock) return false;
  if (prof.fundamentalClass === 'PUMP_DUMP_BLACKLIST') return false;
  if (BOTTOM_FISH_EXCLUDED_SECTOR_CODES.has(sectorCode) && !prof.allowEarlyBottomFish) return false;
  return Boolean(prof.allowEarlyBottomFish && (prof.qualityScore || 0) >= 78);
}

function isEligibleForMediumTerm(symbol) {
  const prof = getQualityProfile(symbol);
  if (!prof || !prof.verified) return false;
  if (prof.status !== 'ACTIVE' || prof.materialEventBlock) return false;
  if (prof.fundamentalClass === 'PUMP_DUMP_BLACKLIST') return false;
  return Boolean(prof.allowMediumTerm && (prof.qualityScore || 0) >= 76);
}

module.exports = {
  QUALITY_PROFILES,
  BOTTOM_FISH_EXCLUDED_SECTOR_CODES,
  getQualityProfile,
  isEligibleForBottomFishing,
  isEligibleForMediumTerm,
};
