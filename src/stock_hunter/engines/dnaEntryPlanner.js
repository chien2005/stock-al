/**
 * AI STOCK HUNTER V6.0 - DNA-Adaptive T+ Entry Planner & Dual-MA Leader Persistence Engine
 * Phá bỏ quy tắc phạt cứng nhắc `changePct > 5.5%` cho mọi cổ phiếu:
 * 1. Khiên Giữ Top (`isTrueTrendLeader`): Cổ phiếu khỏe trong ngắn hạn PHẢI khỏe đồng thời trên cả `MA9` và `MA20`
 *    (`Giá >= MA9 >= MA20`, `MA20` hướng lên). Những mã này luôn được neo giữ ở Top đầu khuyến nghị kể cả khi đang nghỉ đỏ nhẹ vol cạn!
 * 2. Phân hóa Điểm Mua T+ theo DNA Cổ Phiếu × Độ Chặt Khối Ngành × Nền Tích Lũy Trước Nổ:
 *    - `TIGHT_DNA` (FPT biên chặt, VNM, ACB, VCB, MBB, REE...): Tăng +4%..+5.5% không sợ -> Cho phép CANH RŨ NÔNG (-1.0%..-2.2%) mua ngay.
 *    - `LOOSE_DNA` (BSI, FTS, CTS, VIX, HSG, NKG... hoặc ngành `LOOSE_VOLATILE`): Khi tăng trần +5.5%..+7%:
 *        + Bắt buộc kiểm tra quá trình tích lũy 15 phiên trước nổ (`isTightPriorBase`: biên nền <= 15%, không kéo rướn xa MA20 > 6.5%).
 *        + Nếu KHÔNG có nền chặt -> Gắn `NO_BUY_LOOSE_EXTENDED` (Cấm mua đuổi & cấm bắt rũ nhẹ T+1, rủi ro sập >6% lên tới 33.3%!).
 *        + Nếu CÓ nền tích lũy chặt -> Gắn `WAIT_DEEP_BASE_RETEST`, chờ T+2..T+6 retest cạn cung (<0.90x Vol20) về vùng `max(MA9, 50% thân nến trần, đỉnh nền cũ)` mới kích hoạt `LOOSE_BASE_RETEST_READY` (Winrate backtest 64.7%).
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { roundToTick } = require('../core/tickRules');
const { analyzeOverheadSupplyAndWall, detectDistributionAndWhipsaw } = require('./antiSharkEngine');

// Các ngành bản chất có hệ số Beta cao, khi tăng trần cần kiểm định nền tích lũy kỹ
const INHERENT_HIGH_BETA_SECTORS = new Set(['SECURITIES', 'STEEL_MAT', 'REAL_ESTATE']);

function evaluateDnaEntryPlan({
  symbol,
  exchange = 'HOSE',
  sectorCode = '',
  feature,
  dna = null,
  sectorState = null,
  quote = null,
  marketRegime = null,
}) {
  const cfg = STOCK_HUNTER_CONFIG.triTierMorning || {};
  const tightAtrMax = cfg.tightDnaMaxAtrPct ?? 2.35;
  const looseAtrMin = cfg.looseDnaMinAtrPct ?? 3.00;
  const d = feature?.daily || {};
  const price = feature?.currentPrice || 0;
  const ma9 = d.ma9 || null;
  const ma20 = d.ma20 || null;
  const changePct = feature?.changePct ?? 0;

  if (!price || price <= 0) {
    return {
      dnaClass: 'UNKNOWN',
      dnaLabelVi: 'Chưa rõ DNA',
      isTrueTrendLeader: false,
      leaderPersistenceBonus: 0,
      entryTactic: 'WATCH_ONLY',
      tacticLabelVi: 'Quan sát',
      tacticActionVi: 'Chưa đủ dữ liệu giá',
      chasePenaltyPts: 0,
      retestBonusPts: 0,
      capMaxGrade: null,
      customEntryZone: null,
    };
  }

  // 1. Phân loại DNA Biên Chặt vs Biên Lỏng (kết hợp DNA 200 phiên & ATR14% hiện tại + tính chất ngành)
  const medAtrPct = Number.isFinite(dna?.medianAtrPct) ? dna.medianAtrPct : (Number.isFinite(d.atr14Pct) ? d.atr14Pct : 2.5);
  const curAtrPct = Number.isFinite(d.atr14Pct) ? d.atr14Pct : medAtrPct;
  const effAtrPct = parseFloat(((medAtrPct * 0.65) + (curAtrPct * 0.35)).toFixed(2));
  const whipsaw = Number.isFinite(dna?.whipsawIndex) ? dna.whipsawIndex : null;
  const fakeoutRate = Number.isFinite(dna?.fakeoutRate) ? dna.fakeoutRate : null;
  const sectorLoose = sectorState?.tightnessState === 'LOOSE_VOLATILE';

  let dnaClass = 'BALANCED_DNA';
  let dnaLabelVi = `Biên cân bằng (${effAtrPct}%)`;

  if (
    effAtrPct >= looseAtrMin ||
    (whipsaw !== null && whipsaw >= (cfg.looseDnaMinWhipsaw ?? 0.28)) ||
    (INHERENT_HIGH_BETA_SECTORS.has(sectorCode) && effAtrPct >= 2.75) ||
    (sectorLoose && effAtrPct >= 2.80)
  ) {
    dnaClass = 'LOOSE_DNA';
    dnaLabelVi = `Biên lỏng (${effAtrPct}%)`;
  } else if (
    effAtrPct <= tightAtrMax &&
    (whipsaw === null || whipsaw <= (cfg.tightDnaMaxWhipsaw ?? 0.24)) &&
    (fakeoutRate === null || fakeoutRate <= 0.42)
  ) {
    dnaClass = 'TIGHT_DNA';
    dnaLabelVi = `Biên chặt (${effAtrPct}%)`;
  }

  // 2. Kiểm định Cổ Phiếu Khỏe Kép Trên MA9 & MA20 (True Dual-MA Trend Leader)
  const aboveMa9 = Boolean(ma9 && price >= ma9 * 0.992);
  const ma9AboveMa20 = Boolean(ma9 && ma20 && ma9 >= ma20 * 0.995);
  const slopesHealthy = (d.ma9SlopePct === null || d.ma9SlopePct >= -0.10) && (d.ma20SlopePct === null || d.ma20SlopePct >= -0.05);
  const rsHealthy = (feature?.rs20 === null && feature?.rs5 === null) || ((feature?.rs20 ?? 0) >= -0.5 || (feature?.rs5 ?? 0) >= 0.5);
  const isTrueTrendLeader = aboveMa9 && ma9AboveMa20 && slopesHealthy && rsHealthy;

  const rvolD = d.rvolPartial ?? null;
  const isHealthyRestingDip = isTrueTrendLeader && changePct <= 0.8 && changePct >= -2.6 && (rvolD === null || rvolD <= 0.98);

  let leaderPersistenceBonus = 0;
  if (isTrueTrendLeader) {
    leaderPersistenceBonus = isHealthyRestingDip
      ? Math.min(10, (cfg.leaderPersistenceBonusPts ?? 10))
      : 6;
  }

  // 3. Anti-Shark V7: Kiểm tra vùng cản kẹp hàng & nến xả phân phối trên dữ liệu thật (closedBars >= 25)
  const sb = d.surgeBase || null;
  const hasRealClosedBars = Array.isArray(d.closedBars) && d.closedBars.length >= 25;
  let overheadWall = null;
  let distInfo = null;
  if (hasRealClosedBars) {
    overheadWall = analyzeOverheadSupplyAndWall({ bars: d.closedBars, refPriceVnd: price });
    distInfo = detectDistributionAndWhipsaw(d.closedBars);
    const hasRecentSurge = Boolean(sb?.hasRecentSurge && sb.daysSinceSurge <= 5);
    const nearWallTrap = Boolean(!overheadWall.isBlueSkyCleanAir && overheadWall.roomToResistancePct < 4.2);
    const heavyOverheadTrap = Boolean((overheadWall.overheadSupplyRatio ?? 0) > 1.35 && (changePct >= 2.5 || hasRecentSurge));
    const distributionWhipsawTrap = Boolean(distInfo.hasFailedBreakoutDump || distInfo.hasChurningStall);

    if (nearWallTrap || heavyOverheadTrap || distributionWhipsawTrap) {
      const reasons = [];
      if (distInfo.detailVi) reasons.push(distInfo.detailVi);
      if (overheadWall.trueResistanceVnd && !overheadWall.isBlueSkyCleanAir) {
        reasons.push(`sát cản kẹp hàng ${(overheadWall.trueResistanceVnd / 1000).toFixed(2)}k (dư địa +${overheadWall.roomToResistancePct.toFixed(1)}%)`);
      }
      return {
        dnaClass,
        dnaLabelVi,
        effAtrPct,
        sectorTightnessState: sectorState?.tightnessState || 'BALANCED',
        sectorTightnessLabelVi: sectorState?.tightnessLabelVi || 'Cân bằng',
        isTrueTrendLeader,
        isHealthyRestingDip,
        leaderPersistenceBonus: 0,
        entryTactic: 'NO_BUY_OVERHEAD_WALL_OR_DISTRIBUTION',
        tacticLabelVi: 'Sát cản kẹp hàng / Có nến phân phối — Ngừng mua',
        tacticActionVi: `CẤM kê mua retest! ${reasons.length ? reasons.join(', ') : 'Áp lực xả cuối sóng'} — đứng ngoài tránh bẫy trần sàn`,
        chasePenaltyPts: 16,
        retestBonusPts: 0,
        capMaxGrade: 'C',
        customEntryZone: null,
        priorBaseWidth15dPct: sb?.baseWidth15dPct ?? null,
        isTightPriorBase: sb?.isTightPriorBase ?? null,
        overheadWall,
        distInfo,
      };
    }
  }

  // 4. Quy tắc Chọn Điểm Mua T+ Theo DNA & Kiểm Định Quá Trình Tích Lũy Trước Nổ
  const nearCeiling = Boolean(quote?.ceilingVnd && price >= quote.ceilingVnd * 0.992);
  const surgeToday = nearCeiling || changePct >= 4.2;
  const bigCeilingSurgeToday = nearCeiling || changePct >= 5.2;
  const weakMarketRegime = ['DOWNTREND', 'PANIC', 'RANGE_NARROW'].includes(marketRegime?.regime);

  let entryTactic = isTrueTrendLeader ? 'BUY_MA9_PULLBACK' : 'WAIT_TREND_TRIGGER';
  let tacticLabelVi = isTrueTrendLeader ? 'Khỏe kép MA9>MA20 — Canh nhúng mua' : 'Theo dõi chờ lấy lại MA9/MA20';
  let tacticActionVi = isTrueTrendLeader
    ? 'Giữ Top ưu tiên: Canh nhịp rung lắc đỏ nhẹ quanh MA9 giải ngân'
    : 'Chờ giá vượt đồng thuận lên trên MA9 & MA20';
  let chasePenaltyPts = 0;
  let retestBonusPts = 0;
  let capMaxGrade = null;
  let customEntryZone = null;

  if (dnaClass === 'TIGHT_DNA') {
    if (surgeToday) {
      const overextendedFar = (d.distMA20Atr ?? 0) >= 2.7;
      const overheadBlocksShallow = hasRealClosedBars && ((overheadWall?.overheadSupplyRatio ?? 0) > 0.8 || weakMarketRegime);
      if (overheadBlocksShallow) {
        entryTactic = 'WAIT_TIGHT_PULLBACK';
        tacticLabelVi = 'Vừa tăng mạnh — Chờ hàng T+2.5 kiểm định cung';
        tacticActionVi = 'Không mua đuổi hay kê retest vội sau phiên tăng mạnh; chờ T+2.5 về giữ nền cạn vol';
        chasePenaltyPts = 10;
        capMaxGrade = 'C';
      } else if (!overextendedFar && isTrueTrendLeader) {
        // Ví dụ FPT tăng 5% từ 45 -> 47 trong cấu trúc biên chặt: KHÔNG phạt nặng, hướng dẫn canh rũ nông mua!
        entryTactic = 'BUY_SHALLOW_SHAKEOUT';
        tacticLabelVi = 'DNA Chặt vừa bứt nền — Canh rũ nông';
        const dipMin = roundToTick(Math.max(ma9 ? ma9 * 0.995 : price * 0.975, price * 0.978), exchange, 'floor');
        const dipMax = roundToTick(price * 0.990, exchange, 'ceil');
        customEntryZone = { min: Math.min(dipMin, dipMax), max: Math.max(dipMin, dipMax) };
        tacticActionVi = `DNA Biên chặt: Không đua giá trần, CANH RŨ NÔNG -1%..-2.2% (${customEntryZone.min.toLocaleString('vi-VN')}–${customEntryZone.max.toLocaleString('vi-VN')}đ) mua ngay`;
        chasePenaltyPts = nearCeiling ? 4 : 1;
      } else {
        entryTactic = 'WAIT_TIGHT_PULLBACK';
        tacticLabelVi = 'DNA Chặt đã chạy xa nền — Chờ tích lũy';
        chasePenaltyPts = 8;
        capMaxGrade = 'B';
      }
    } else if (isTrueTrendLeader) {
      entryTactic = 'BUY_SHALLOW_SHAKEOUT';
      tacticLabelVi = isHealthyRestingDip ? 'DNA Chặt đang rũ nhẹ cạn vol trên MA9' : 'DNA Chặt giữ đỉnh trên MA9 & MA20';
      const zMin = roundToTick(Math.max(ma9 ? ma9 * 0.995 : price * 0.985, price * 0.985), exchange, 'floor');
      const zMax = roundToTick(price * 1.003, exchange, 'ceil');
      customEntryZone = { min: Math.min(zMin, zMax), max: Math.max(zMin, zMax) };
      tacticActionVi = `Top ưu tiên T+: Mua gom vùng rũ nông ${customEntryZone.min.toLocaleString('vi-VN')}–${customEntryZone.max.toLocaleString('vi-VN')}đ`;
    }
  } else if (dnaClass === 'LOOSE_DNA') {
    // Kiểm tra xem hôm nay hoặc 1-6 phiên vừa qua mã biên lỏng (vd BSI, FTS) có cây nổ >= +4.8..+6% không
    const recentBigSurge = bigCeilingSurgeToday || (sb && sb.hasRecentSurge && sb.surgePct >= 5.0 && sb.daysSinceSurge <= 6);
    if (recentBigSurge) {
      const hasTightBase = sb ? Boolean(sb.isTightPriorBase) : false;
      const baseWidthTxt = sb ? `${sb.baseWidth15dPct}%` : 'rộng';
      const retestAnchorRaw = Math.max(
        ma9 || 0,
        sb?.surgeMidpointVnd || Math.round(price * 0.96),
        sb?.baseHighVnd ? Math.round(sb.baseHighVnd * 0.992) : 0
      ) || Math.round(price * 0.955);
      const retestMin = roundToTick(retestAnchorRaw * 0.990, exchange, 'floor');
      const retestMax = roundToTick(retestAnchorRaw * 1.012, exchange, 'ceil');

      if (!hasTightBase) {
        // Bẫy kinh điển: Cổ phiếu biên lỏng kéo trần không có nền tích lũy chặt trước đó!
        entryTactic = 'NO_BUY_LOOSE_EXTENDED';
        tacticLabelVi = `DNA Lỏng nổ KHÔNG nền chặt (biên nền ${baseWidthTxt})`;
        tacticActionVi = `CẤM mua đuổi & CẤM bắt rũ nhẹ! Nền trước nổ lỏng (${baseWidthTxt}) — đứng ngoài chờ tích lũy lại nền mới`;
        chasePenaltyPts = 12;
        capMaxGrade = 'C';
      } else {
        // Có nền tích lũy 3 tuần chặt trước cây nổ trần!
        const daysAfter = bigCeilingSurgeToday ? 0 : (sb?.daysSinceSurge ?? 0);
        const pulledBackToZone = daysAfter >= 2 && price <= retestMax * 1.015 && (!ma20 || price >= ma20 * 0.992);
        const isVolDry = rvolD === null || rvolD <= 0.92;

        if (pulledBackToZone && isVolDry) {
          // Đã chờ đủ T+2..T+6 và test lại vùng cân bằng cạn cung -> ĐIỂM MUA VÀNG!
          entryTactic = 'LOOSE_BASE_RETEST_READY';
          tacticLabelVi = 'DNA Lỏng đã Retest cạn cung sau nổ nền chặt';
          customEntryZone = { min: Math.min(retestMin, price), max: Math.max(retestMax, roundToTick(price * 1.004, exchange, 'ceil')) };
          tacticActionVi = `ĐẠT ĐIỂM MUA LẠI HỢP LÝ (T+${daysAfter} sau nổ nền chặt ${baseWidthTxt}): Giải ngân vùng ${customEntryZone.min.toLocaleString('vi-VN')}–${customEntryZone.max.toLocaleString('vi-VN')}đ`;
          retestBonusPts = 7;
        } else {
          // Mới nổ T+0 hoặc T+1 rũ nhẹ -> CẤM mua vội nhịp rũ nông đầu tiên!
          entryTactic = 'WAIT_DEEP_BASE_RETEST';
          tacticLabelVi = `DNA Lỏng mới nổ nền chặt (${baseWidthTxt}) — Chờ Retest`;
          customEntryZone = { min: Math.min(retestMin, retestMax), max: Math.max(retestMin, retestMax) };
          tacticActionVi = `KHÔNG mua đuổi / rũ nhẹ T+1! Chờ T+2..T+6 retest cạn vol (<0.9x) về MA9/50% nến nổ (${customEntryZone.min.toLocaleString('vi-VN')}–${customEntryZone.max.toLocaleString('vi-VN')}đ)`;
          chasePenaltyPts = bigCeilingSurgeToday ? 9 : 5;
          capMaxGrade = 'B';
        }
      }
    } else if (isTrueTrendLeader) {
      // Đang bò lên êm trên MA9 > MA20 mà chưa có cây kéo trần đột biến
      entryTactic = 'BUY_LOOSE_AT_MA9_BASE';
      tacticLabelVi = 'DNA Lỏng đang tích lũy trên MA9 & MA20';
      const zMin = roundToTick((ma9 || price * 0.97) * 0.992, exchange, 'floor');
      const zMax = roundToTick(Math.min(price, (ma9 || price) * 1.015), exchange, 'ceil');
      customEntryZone = { min: Math.min(zMin, zMax), max: Math.max(zMin, zMax) };
      tacticActionVi = `Chỉ canh nhặt sát nền MA9 (${customEntryZone.min.toLocaleString('vi-VN')}–${customEntryZone.max.toLocaleString('vi-VN')}đ) khi Vol cạn, tuyệt đối không đua xanh >3%`;
      if (changePct > 3.8) chasePenaltyPts = 6;
    }
  } else {
    // BALANCED_DNA
    if (nearCeiling || changePct > (STOCK_HUNTER_CONFIG.strategies.maxSingleDayGainChase || 5.5)) {
      entryTactic = 'WAIT_EQUILIBRIUM_PULLBACK';
      tacticLabelVi = 'Tăng mạnh trong phiên — Chờ chỉnh cân bằng';
      const zMin = roundToTick(Math.max(ma9 || price * 0.965, price * 0.968), exchange, 'floor');
      const zMax = roundToTick(price * 0.985, exchange, 'ceil');
      customEntryZone = { min: Math.min(zMin, zMax), max: Math.max(zMin, zMax) };
      tacticActionVi = `Chờ nhịp rũ cân bằng -2%..-3% về ${customEntryZone.min.toLocaleString('vi-VN')}–${customEntryZone.max.toLocaleString('vi-VN')}đ`;
      chasePenaltyPts = 8;
      capMaxGrade = 'B';
    } else if (isTrueTrendLeader) {
      const zMin = roundToTick(Math.max(ma9 || price * 0.98, price * 0.982), exchange, 'floor');
      const zMax = roundToTick(price * 1.003, exchange, 'ceil');
      customEntryZone = { min: Math.min(zMin, zMax), max: Math.max(zMin, zMax) };
      tacticActionVi = `Khỏe trên MA9 & MA20: Canh mua nhịp chỉnh ${customEntryZone.min.toLocaleString('vi-VN')}–${customEntryZone.max.toLocaleString('vi-VN')}đ`;
    }
  }

  return {
    dnaClass,
    dnaLabelVi,
    effAtrPct,
    sectorTightnessState: sectorState?.tightnessState || 'BALANCED',
    sectorTightnessLabelVi: sectorState?.tightnessLabelVi || 'Cân bằng',
    isTrueTrendLeader,
    isHealthyRestingDip,
    leaderPersistenceBonus,
    entryTactic,
    tacticLabelVi,
    tacticActionVi,
    chasePenaltyPts,
    retestBonusPts,
    capMaxGrade,
    customEntryZone,
    priorBaseWidth15dPct: sb?.baseWidth15dPct ?? null,
    isTightPriorBase: sb?.isTightPriorBase ?? null,
    overheadWall,
    distInfo,
  };
}

module.exports = {
  INHERENT_HIGH_BETA_SECTORS,
  evaluateDnaEntryPlan,
};
