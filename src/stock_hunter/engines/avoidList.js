/**
 * AI STOCK HUNTER V4.0 - Avoid List Engine (A01-A13)
 * Nâng cấp V4.0:
 * - Bổ sung A13_NEGATIVE_CATALYST (Tin xấu trọng yếu / Bẫy ra tin xả hàng SELL_THE_NEWS_TRAP)
 * - Tích hợp `shakeoutInfo`: Khi cổ phiếu đã xác nhận `CONFIRMED_SHAKEOUT_RECLAIM` (lấy lại MA9 + VWAP),
 *   KHÔNG máy móc gắn nhãn xấu A05_SELLING_PRESSURE chỉ vì cây đạp rũ hàng trước đó!
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');

function evaluateAvoidReasons({
  symbol,
  universeGate,
  feature,
  zones,
  supplyDemand,
  smartMoney = null,
  shakeoutInfo = null,
  catalystEval = null,
  marketRegime,
  quote = null,
  eventFlags = {},
  dataStatus = 'VALID',
}) {
  const reasons = [];

  // A01 DATA_STALE
  if (dataStatus !== 'VALID' || !feature || !feature.currentPrice) {
    reasons.push({ code: 'A01_DATA_STALE', severity: 100, detail: 'Thiếu dữ liệu hoặc dữ liệu cũ' });
  }

  // A02 TRADING_STATUS
  if (universeGate?.failReasons?.some(r => r.startsWith('U02'))) {
    reasons.push({ code: 'A02_TRADING_STATUS', severity: 95, detail: 'Cổ phiếu diện cảnh báo/kiểm soát/hạn chế GD' });
  }

  // A03 MATERIAL_EVENT
  if (eventFlags.materialRisk || universeGate?.failReasons?.some(r => r.startsWith('U07'))) {
    reasons.push({ code: 'A03_MATERIAL_EVENT', severity: 95, detail: eventFlags.materialDetail || 'Sự kiện rủi ro trọng yếu chưa xử lý' });
  }

  // A13 NEGATIVE_CATALYST / SELL_THE_NEWS_TRAP (V4.0)
  if (catalystEval?.verdict === 'NEGATIVE_CATALYST' || catalystEval?.verdict === 'SELL_THE_NEWS_TRAP') {
    reasons.push({
      code: 'A13_NEGATIVE_CATALYST',
      severity: 88,
      detail: catalystEval.verdict === 'SELL_THE_NEWS_TRAP'
        ? `Bẫy ra tin xả hàng (Sell the News): ${catalystEval.summary || 'Giá tụt dưới VWAP kèm râu trên lớn'}`
        : `Tin xấu trọng yếu (${catalystEval.impactStrength || 8}/10): ${catalystEval.summary || 'Tác động tiêu cực ngắn hạn'}`,
    });
  }

  // A08 NO_LIQUIDITY
  if (quote?.isLimitDownLocked || universeGate?.failReasons?.some(r => r.startsWith('U04') || r.startsWith('U08'))) {
    reasons.push({
      code: 'A08_NO_LIQUIDITY',
      severity: quote?.isLimitDownLocked ? 90 : 60,
      detail: quote?.isLimitDownLocked ? 'Giảm sàn mất thanh khoản bên mua' : 'Thanh khoản thấp / Spread rộng',
    });
  }

  // A12 FOREIGN_DUMP
  if (smartMoney?.isForeignDumpVeto) {
    const detail = smartMoney.persistentForeignDump
      ? `Khối ngoại bán ròng ${smartMoney.consecutiveForeignSellDays} phiên liên tiếp (5p: ${smartMoney.foreignNet5dBil} tỷ)`
      : `Khối ngoại xả mạnh trong phiên (${smartMoney.foreignNetTodayBil} tỷ | ${smartMoney.foreignTodaySharePct ?? 'N/A'}% GTGD)`;
    reasons.push({
      code: 'A12_FOREIGN_DUMP',
      severity: 85,
      detail,
    });
  }

  // A04 STRUCTURAL_DOWN (Weinstein Stage 4 hoặc cấu trúc LH-LL dưới MA20/MA50)
  const isStage4RealDown = shakeoutInfo?.stage === 'STAGE_4_MARKDOWN' && shakeoutInfo?.verdict === 'REAL_BREAKDOWN_SOW';
  if (
    isStage4RealDown ||
    (
      feature?.daily &&
      zones?.structure === 'LH_LL' &&
      feature.daily.ma20 && feature.currentPrice < feature.daily.ma20 &&
      (feature.daily.ma50 === null || feature.currentPrice < feature.daily.ma50) &&
      (feature.rs20 === null || feature.rs20 < -2.0) &&
      shakeoutInfo?.verdict !== 'CONFIRMED_SHAKEOUT_RECLAIM'
    )
  ) {
    reasons.push({
      code: 'A04_STRUCTURAL_DOWN',
      severity: isStage4RealDown ? 82 : 75,
      detail: isStage4RealDown
        ? `Stage 4 Đạp Thật (MA9 dưới MA20/MA50 dốc xuống, RS20 ${feature?.rs20 ?? 'N/A'})`
        : `Cấu trúc LH-LL dưới MA20/MA50, RS20 ${feature.rs20 ?? 'N/A'}`,
    });
  }

  // A05 SELLING_PRESSURE (V4.0: Tự động gỡ nếu đã xác nhận Shakeout Reclaim lấy lại MA9!)
  const isReclaimedShakeout = shakeoutInfo?.verdict === 'CONFIRMED_SHAKEOUT_RECLAIM';
  if (!isReclaimedShakeout && (supplyDemand?.state === 'SUPPLY_PRESSURE' || supplyDemand?.cues?.includes('SUPPLY_PRESSURE_D'))) {
    reasons.push({
      code: 'A05_SELLING_PRESSURE',
      severity: 80,
      detail: `Áp lực bán lớn (vị trí đóng nến ${supplyDemand.clvD ?? 'N/A'}, KL gấp ${supplyDemand.rvolD ?? 'N/A'}x TB)`,
    });
  }

  // A06 FAILED_BREAKOUT
  if (supplyDemand?.cues?.includes('FAILED_BREAKOUT')) {
    reasons.push({
      code: 'A06_FAILED_BREAKOUT',
      severity: 78,
      detail: 'Vượt cản thất bại, rút râu trên bị bán ngược',
    });
  }

  // A07 OVEREXTENDED
  if (feature?.daily?.distMA20Atr !== null && feature?.daily?.distMA20Atr >= 2.5) {
    reasons.push({
      code: 'A07_OVEREXTENDED',
      severity: 45,
      detail: `Giá kéo xa MA20 (+${feature.daily.distMA20Atr} ATR), tránh mua đuổi`,
    });
  }

  // A10 EVENT_WINDOW
  if (eventFlags.highRiskUpcomingEvent) {
    reasons.push({
      code: 'A10_EVENT_WINDOW',
      severity: 70,
      detail: eventFlags.materialDetail || 'Sát ngày sự kiện trọng yếu trong cửa sổ T+2',
    });
  }

  // A11 QUALITY_UNKNOWN
  const reqVerified = STOCK_HUNTER_CONFIG.universe.requireVerifiedQualityProfile;
  const hasU06Fail = universeGate?.failReasons?.some(r => r.startsWith('U06'));
  if (hasU06Fail || (reqVerified && universeGate?.qualityState === 'UNKNOWN')) {
    reasons.push({
      code: 'A11_QUALITY_UNKNOWN',
      severity: 55,
      detail: hasU06Fail ? 'Điểm chất lượng doanh nghiệp dưới chuẩn' : 'Chưa có hồ sơ chất lượng BCTC thẩm định',
    });
  }

  if (reasons.length === 0) return null;

  reasons.sort((a, b) => b.severity - a.severity);
  const topReason = reasons[0];
  return {
    symbol,
    primaryCode: topReason.code,
    severity: topReason.severity,
    detail: topReason.detail,
    allReasons: reasons,
    medianValue20Bil: universeGate?.medianValue20Bil || 0,
    priceVnd: feature?.currentPrice || null,
    changePct: feature?.changePct ?? null,
    regime: marketRegime?.regime || 'UNKNOWN',
  };
}

module.exports = { evaluateAvoidReasons };
