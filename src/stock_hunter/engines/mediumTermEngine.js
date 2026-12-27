/**
 * AI STOCK HUNTER V6.0 - Tier 2 Medium-Term Value & Turnaround Engine (Tầm nhìn 3–9 Tháng)
 * Chọn lọc các doanh nghiệp nền tảng cơ bản tốt (`CORE_COMPOUNDER` & `CORE_CYCLICAL_LEADER`)
 * đang nằm ở vùng định giá chiết khấu sâu trong chu kỳ 1–3 năm và bắt đầu xuất hiện dấu hiệu:
 * - Siết biên độ nến Tuần / Ngày (`Weekly ATR Compression` / `VCP`) ngừng rơi, HOẶC
 * - Đổi pha sớm lấy lại `MA20` / `MA9` từ vùng đáy sâu (ví dụ `FPT` nảy từ nền 45 lên 47, `VNM` giữ vững MA9/MA20).
 * Danh mục tự động thay đổi động theo thời gian: khi cổ phiếu tăng lên vùng định giá đắt sẽ tự rút khỏi list mua mới.
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { getQualityProfile, isEligibleForMediumTerm } = require('../config/qualityProfiles');
const { evaluateValuationProfile } = require('../data/fundamentalValuationProvider');
const { roundToTick } = require('../core/tickRules');

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function evaluateMediumTermCandidates({
  allInstruments = [],
  featuresMap = new Map(),
  smartMoneyMap = new Map(),
  catalystEvalMap = new Map(),
  quotesBySymbol = new Map(),
  metadataBySymbol = {},
  topN = STOCK_HUNTER_CONFIG.triTierMorning?.topMediumTermDisplayCount || 5,
  maxPerSector = 2,
}) {
  const cfg = STOCK_HUNTER_CONFIG.triTierMorning || {};
  const minDiscount2Y = cfg.mediumTermMinDiscount2YPct ?? -18.0;
  const maxPct3Y = cfg.mediumTermMaxPercentile3Y ?? 0.45;

  const candidates = [];

  for (const inst of allInstruments) {
    const sym = inst.symbol;
    if (inst.trackOnly) continue;
    if (!isEligibleForMediumTerm(sym)) continue;

    const metaFlags = metadataBySymbol[sym] || {};
    if (metaFlags.materialRisk || ['WARNING', 'CONTROL', 'RESTRICTED', 'SUSPENDED', 'HALTED'].includes(String(metaFlags.status || '').toUpperCase())) {
      continue;
    }

    const feature = featuresMap.get(sym);
    if (!feature || !feature.daily || !feature.cycle || !Number.isFinite(feature.currentPrice) || feature.currentPrice <= 0) {
      continue;
    }

    const quote = quotesBySymbol instanceof Map ? quotesBySymbol.get(sym) : quotesBySymbol?.[sym];
    if (quote?.isLimitDownLocked) continue;

    const catalyst = catalystEvalMap.get(sym);
    if (catalyst?.verdict === 'NEGATIVE_CATALYST' && (catalyst?.impactStrength || 0) >= 8) {
      continue;
    }

    // Yêu cầu thanh khoản đủ lớn cho danh mục Trung hạn (>= 10 tỷ/phiên trung vị 20D)
    const medVal20 = feature.daily.medianVal20 ?? feature.matchedValueVnd ?? 0;
    if (medVal20 > 0 && medVal20 < 8_000_000_000) continue;

    const qProf = getQualityProfile(sym);
    const valuation = evaluateValuationProfile(sym, feature, qProf);
    if (!valuation.available) continue;

    const dd2Y = feature.cycle.drawdown2YPct ?? feature.cycle.drawdown1YPct ?? 0;
    const pct3Y = feature.cycle.percentile3Y ?? 0.5;

    // Tính động: Nếu cổ phiếu đã tăng cao, không còn ở vùng chiết khấu định giá -> tự động loại khỏi list gom Trung hạn!
    const isDiscountedEnough = dd2Y <= minDiscount2Y || (pct3Y <= maxPct3Y && dd2Y <= -14.0);
    if (!isDiscountedEnough || valuation.valuationZone === 'PREMIUM_EXPENSIVE') {
      continue;
    }

    const d = feature.daily;
    const w = feature.weekly || {};
    const price = feature.currentPrice;
    const smartMoney = smartMoneyMap.get(sym) || null;

    // 1. Điểm Nền tảng Doanh nghiệp & Hào Kinh Tế (max 28)
    let qualityPts = clamp(Math.round(((qProf.qualityScore || 75) - 65) * 0.8), 8, 23);
    if (qProf.fundamentalClass === 'CORE_COMPOUNDER') qualityPts += 3;
    if (inst.isVn30) qualityPts += 2;
    qualityPts = clamp(qualityPts, 0, 28);

    // 2. Điểm Chiết khấu Định giá Chu kỳ & P/B, P/E (max 34)
    const valPts = clamp(Math.round(valuation.discountScore * 0.36), 6, 34);

    // 3. Điểm Tạo Nền Tích Lũy / Đổi Pha Sớm (max 26)
    // Khác với Tầng 3 (bắt ngay lúc hoảng loạn RSI 20-28), Tầng 2 ưu tiên mã đã ngừng rơi mạnh, siết biên Tuần hoặc chớm lấy lại MA9/MA20!
    let baseTurnPts = 4;
    let phaseTag = 'VALUE_ACCUMULATION';
    let phaseLabelVi = 'Vùng định giá chiết khấu — Tích sản từng phần';

    const aboveMa20 = Boolean(d.ma20 && price >= d.ma20 * 0.992);
    const aboveMa9 = Boolean(d.ma9 && price >= d.ma9 * 0.992);
    const nearMa20Turn = Boolean(d.ma20 && price >= d.ma20 * 0.955 && price <= d.ma20 * 1.06);
    const weeklyTight = w.atrCompressionRatio !== null && w.atrCompressionRatio <= 0.90;
    const dailyTight = d.vcpContractionRatio !== null && d.vcpContractionRatio <= 0.90;

    if (aboveMa20 && aboveMa9 && (d.ma9SlopePct ?? 0) >= 0) {
      baseTurnPts = 24;
      phaseTag = 'EARLY_TURNAROUND_MA20';
      phaseLabelVi = 'Đã lấy lại MA9 & MA20 từ đáy chiết khấu — Đổi pha trung hạn';
    } else if (nearMa20Turn && (aboveMa9 || (d.upDownVolRatio8d ?? 0) >= 1.05)) {
      baseTurnPts = 20;
      phaseTag = 'RECLAIMING_EQUILIBRIUM';
      phaseLabelVi = 'Đang kiểm định lại trục MA20 — Tạo chân sóng phục hồi';
    } else if (weeklyTight || dailyTight) {
      baseTurnPts = 16;
      phaseTag = 'WEEKLY_BASE_COMPRESSION';
      phaseLabelVi = 'Ngừng rơi & siết biên tích lũy nền Tuần';
    } else if ((d.rsi14 ?? 50) >= 34 && (d.rsi14 ?? 50) <= 56) {
      baseTurnPts = 11;
      phaseTag = 'STABILIZING_DISCOUNT';
      phaseLabelVi = 'Cân bằng vùng giá rẻ — Gom tích sản trung hạn';
    } else if ((d.rsi14 ?? 50) < 30) {
      // Đang rơi quá gắt -> Nhường ưu tiên chính sang Tầng 3A (Bắt đáy sớm), giảm điểm ở Tầng 2 để 2 danh mục bổ trợ nhau!
      baseTurnPts = 6;
      phaseTag = 'DEEP_SELL_OFF_OVERLAP';
      phaseLabelVi = 'Chiết khấu rất sâu (đang quá bán ngắn hạn)';
    }
    if ((d.upDownVolRatio8d ?? 0) >= 1.15) baseTurnPts = Math.min(26, baseTurnPts + 2);

    // 4. Dòng tiền Tổ chức / Khối ngoại (max 12)
    let flowPts = 6;
    if (smartMoney?.pattern === 'FOREIGN_ACCUMULATION' || (smartMoney?.foreignNet5dBil ?? 0) >= 15) {
      flowPts = 12;
    } else if (smartMoney?.isForeignDumpVeto) {
      flowPts = 2;
    } else if (smartMoney?.pattern === 'DOMESTIC_ABSORPTION') {
      flowPts = 9;
    }

    const mediumScore = clamp(qualityPts + valPts + baseTurnPts + flowPts, 0, 100);
    if (mediumScore < 56) continue;

    // Thiết kế Vùng Gom Trung Hạn Thông Minh (Không bao giờ đua giá xanh > 2.5%, luôn đón nhịp rũ về nền/MA20)
    const chg = feature.changePct ?? 0;
    const refAnchor = chg >= 2.5
      ? Math.min(price * 0.978, d.ma20 ? Math.max(d.ma20 * 0.99, price * 0.965) : price * 0.978)
      : price * 0.995;
    const buyZoneMin = roundToTick(refAnchor * 0.972, inst.exchange, 'floor');
    const buyZoneMax = roundToTick(Math.min(price * 1.005, refAnchor * 1.008), inst.exchange, 'ceil');

    // Mục tiêu phục hồi 3–9 tháng (+24% đến +42%, không vượt quá 95% đỉnh 2 năm để thực tế)
    const rawTargetLow = Math.min(feature.cycle.high2Y * 0.92, price * 1.24);
    const rawTargetHigh = Math.min(feature.cycle.high2Y * 0.98, price * 1.42);
    const targetMinVnd = roundToTick(Math.max(price * 1.18, rawTargetLow), inst.exchange, 'floor');
    const targetMaxVnd = roundToTick(Math.max(targetMinVnd * 1.08, rawTargetHigh), inst.exchange, 'ceil');
    const expectedGainMinPct = parseFloat((((targetMinVnd - price) / price) * 100).toFixed(1));
    const expectedGainMaxPct = parseFloat((((targetMaxVnd - price) / price) * 100).toFixed(1));
    const structuralStopVnd = roundToTick(buyZoneMin * 0.87, inst.exchange, 'floor');

    candidates.push({
      symbol: sym,
      sector: inst.sector,
      sectorCode: inst.sectorCode,
      exchange: inst.exchange,
      isVn30: Boolean(inst.isVn30),
      fundamentalClass: qProf.fundamentalClass,
      qualityScore: qProf.qualityScore,
      mediumScore,
      scoreBreakdown: { qualityPts, valPts, baseTurnPts, flowPts },
      priceVnd: price,
      changePct: chg,
      drawdown2YPct: dd2Y,
      percentile3Y: pct3Y,
      rsi14D: d.rsi14,
      rsi14W: w.rsi14,
      ma9Vnd: d.ma9,
      ma20Vnd: d.ma20,
      valuationZone: valuation.valuationZone,
      valuationLabelVi: valuation.valuationLabelVi,
      impliedMultipleLabel: valuation.impliedMultipleLabel,
      phaseTag,
      phaseLabelVi,
      accumulationZone: {
        min: Math.min(buyZoneMin, buyZoneMax),
        max: Math.max(buyZoneMin, buyZoneMax),
      },
      targetRangeVnd: {
        min: targetMinVnd,
        max: targetMaxVnd,
      },
      expectedGainRangePct: {
        min: expectedGainMinPct,
        max: expectedGainMaxPct,
      },
      structuralStopVnd,
      foreignNet5dBil: smartMoney?.foreignNet5dBil ?? null,
    });
  }

  // Ưu tiên điểm Trung hạn cao -> CORE_COMPOUNDER -> thuộc VN30 -> chiết khấu hấp dẫn
  candidates.sort((a, b) =>
    (b.mediumScore - a.mediumScore) ||
    (Number(b.fundamentalClass === 'CORE_COMPOUNDER') - Number(a.fundamentalClass === 'CORE_COMPOUNDER')) ||
    (Number(b.isVn30) - Number(a.isVn30)) ||
    (a.drawdown2YPct - b.drawdown2YPct)
  );

  // Đa dạng hóa ngành (tối đa 2 mã/ngành trong danh mục Trung hạn hiển thị)
  const selected = [];
  const deferred = [];
  const secCount = new Map();
  for (const item of candidates) {
    if (selected.length >= topN) break;
    const sc = secCount.get(item.sectorCode) || 0;
    if (sc < maxPerSector) {
      selected.push({ ...item, rank: selected.length + 1 });
      secCount.set(item.sectorCode, sc + 1);
    } else {
      deferred.push(item);
    }
  }
  for (const item of deferred) {
    if (selected.length >= topN) break;
    selected.push({ ...item, rank: selected.length + 1 });
  }

  return {
    mediumTermPicks: selected,
    allQualifiedCount: candidates.length,
    allCandidates: candidates,
  };
}

module.exports = {
  evaluateMediumTermCandidates,
};
