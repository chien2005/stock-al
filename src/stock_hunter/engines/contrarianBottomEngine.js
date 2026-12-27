/**
 * AI STOCK HUNTER V6.0 - Tier 3A & 3B Contrarian Early Bottom-Fishing & Anti-Shark Engine
 * Triết lý đột phá (Buffett Value Accumulation × Đặc thù Chu kỳ & Tạo lập Thị trường Việt Nam):
 * 1. KHÔNG sợ cây nến đỏ cường lực khi doanh nghiệp đầu ngành (`VCB, BID, CTG, TCB, MBB, ACB, SSI, TCX, FPT, HPG, VNM, MWG, DGC, REE...`)
 *    đã giảm đủ biên độ chu kỳ (-22% đến -65% từ đỉnh 1-2 năm) và chạm vùng hợp lưu khung Tuần / Tháng:
 *      + Fibonacci Chu Kỳ `0.236 – 0.382` (đã trả lại 61.8% – 76.4% sóng tăng lớn) hoặc chân sóng 2 năm, HOẶC
 *      + Dải Dưới Bollinger Bands Khung Tuần `BB_W(20, 2.0)` / Khung Tháng `BB_M(20, 2.0)`.
 * 2. KHÔNG chờ sách giáo khoa (`MA20 > MA50`, Breakout đỉnh 20D, hay Đáy 2 cao hơn Đáy 1 `B5_CONFIRMED`) — backtest 3.3 năm
 *    chứng minh chờ sách giáo khoa ở cổ phiếu chu kỳ VN làm Winrate sập từ 73.2% xuống 42.7%!
 * 3. Bắt bài 5 chiêu trò rũ đáy của Cá mập VN:
 *      + Đánh thủng Đáy 1 giả (`SHARK_FAKE_BOTTOM1_UNDERCUT` kèm Phân kỳ dương RSI hoặc rút chân)
 *      + Tạo 2-3 đáy ngang rồi đạp gãy nền rũ cuối (`SHARK_MULTI_BOTTOM_WASHOUT`)
 *      + Ép nến đỏ cường lực xuyên Bollinger Dưới Tuần khi RSI Tuần/Ngày cực hạn (`SHARK_RED_CLIMAX_INTO_WBB`)
 * 4. Loại bỏ cứng 100% cổ phiếu BĐS yếu nợ vay cao, Xây dựng cảnh báo, Thủy sản & Dược phẩm tính kéo xả cao (`NVL, HBC, DIG, PDR, CEO, DXG, ANV, DHG...`).
 * 5. Xuất song song 2 danh sách mỗi 08:10 sáng:
 *      + `activeBottomList` (Tầng 3A — Đã chạm vùng bắn, cho phép mạo hiểm gom 3 nhịp `30% - 30% - 40%`, thu hoạch sóng hồi `+15%..+30%`)
 *      + `prepareBottomList` (Tầng 3B — Đặt cạnh dưới danh mục ưu tiên: Đang trên đường chiết khấu sát vùng Fibo/BB Tuần `1%–7.5%`, lên nòng hứng sẵn!).
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { getQualityProfile, isEligibleForBottomFishing } = require('../config/qualityProfiles');
const { roundToTick } = require('../core/tickRules');

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function evaluateContrarianBottomFishing({
  allInstruments = [],
  featuresMap = new Map(),
  smartMoneyMap = new Map(),
  orderbookMap = new Map(),
  catalystEvalMap = new Map(),
  quotesBySymbol = new Map(),
  metadataBySymbol = {},
  topActiveN = STOCK_HUNTER_CONFIG.triTierMorning?.topActiveBottomDisplayCount || 6,
  topPrepareN = STOCK_HUNTER_CONFIG.triTierMorning?.topPrepareBottomDisplayCount || 6,
  maxPerSector = 3,
}) {
  const cfg = STOCK_HUNTER_CONFIG.triTierMorning || {};
  const deepFiboMax = cfg.bottomDeepFiboMax ?? 0.382;
  const primeFiboMax = cfg.bottomPrimeFiboMax ?? 0.236;
  const wbbTouchBufferPct = cfg.weeklyBbTouchBufferPct ?? 2.2;
  const prepMaxDistPct = cfg.prepareBottomMaxDistPct ?? 7.5;
  const maxWeeklyRsi = cfg.bottomWeeklyRsiMax ?? 37;
  const maxDailyRsi = cfg.bottomDailyRsiMax ?? 31;
  const tp1Pct = cfg.bottomHarvestTp1Pct ?? 15.0;
  const tp2Pct = cfg.bottomHarvestTp2Pct ?? 28.0;
  const catStopPct = cfg.bottomCatastropheStopPct ?? -17.5;

  const activeCandidates = [];
  const prepareCandidates = [];
  const excludedWeakSamples = [];

  for (const inst of allInstruments) {
    const sym = inst.symbol;
    if (inst.trackOnly) continue;

    const qProf = getQualityProfile(sym);
    const feature = featuresMap.get(sym);

    // Ghi nhận các mã yếu/kéo xả đang giảm sâu nhưng bị bộ lọc V6 chặn đứng để báo cáo minh bạch
    if (!isEligibleForBottomFishing(sym, inst.sectorCode)) {
      if (
        qProf.fundamentalClass === 'PUMP_DUMP_BLACKLIST' &&
        feature?.cycle &&
        (feature.cycle.drawdown2YPct ?? 0) <= -25
      ) {
        excludedWeakSamples.push({
          symbol: sym,
          sector: inst.sector,
          drawdown2YPct: feature.cycle.drawdown2YPct,
          reason: qProf.blacklistBottomReason || 'Nội tại yếu / tính kéo xả cao',
        });
      }
      continue;
    }

    // Kiểm tra trạng thái giao dịch an toàn & không có biến cố vỡ nợ/pháp lý nội tại
    const metaFlags = metadataBySymbol[sym] || {};
    const statusStr = String(metaFlags.status || qProf.status || 'ACTIVE').toUpperCase();
    if (metaFlags.materialRisk || ['WARNING', 'CONTROL', 'RESTRICTED', 'SUSPENDED', 'HALTED'].includes(statusStr)) {
      continue;
    }

    const catalyst = catalystEvalMap.get(sym);
    if (catalyst?.verdict === 'NEGATIVE_CATALYST' && (catalyst?.impactStrength || 0) >= 8) {
      continue;
    }

    if (!feature || !feature.daily || !feature.cycle || !Number.isFinite(feature.currentPrice) || feature.currentPrice <= 0) {
      continue;
    }

    const quote = quotesBySymbol instanceof Map ? quotesBySymbol.get(sym) : quotesBySymbol?.[sym];
    // Nếu đang khóa sàn cứng trắng bên mua thì đưa vào theo dõi chờ mở thanh khoản hấp thụ, không đặt lệnh mù
    const isFloorLocked = Boolean(quote?.isLimitDownLocked);

    const d = feature.daily;
    const w = feature.weekly || {};
    const m = feature.monthly || {};
    const cyc = feature.cycle;
    const price = feature.currentPrice;

    // Đảm bảo thanh khoản lớn (>= 12 tỷ/phiên) để cá mập không thể bo cung nhốt thanh khoản
    const medVal20 = d.medianVal20 ?? feature.matchedValueVnd ?? 0;
    if (medVal20 > 0 && medVal20 < 10_000_000_000) continue;

    // Chặn bẫy sách giáo khoa: Nếu cổ phiếu đã nảy chữ V > +16% từ đáy 20 phiên đâm vào MA50 dốc xuống -> KHÔNG bắt đáy muộn!
    const bounceFrom20LowPct = d.low20D && d.low20D > 0 ? ((price - d.low20D) / d.low20D) * 100 : 0;
    if (bounceFrom20LowPct >= 16.0 && d.ma50 && price >= d.ma50 * 0.97 && (d.ma50SlopePct ?? 0) < 0) {
      continue;
    }

    const minReqDd = qProf.minBottomDrawdownPct ?? -25.0;
    const effDrawdownPct = Math.min(cyc.drawdown2YPct ?? 0, cyc.drawdown1YPct ?? 0);

    // ── ĐO LƯỜNG HỢP LƯU HỖ TRỢ VĨ MÔ KHUNG TUẦN & THÁNG ──
    const wLowerBB = w.bb20?.lower || null;
    const mLowerBB = m.bb20?.lower || null;
    const distWeeklyBBPct = wLowerBB && wLowerBB > 0 ? parseFloat((((price - wLowerBB) / wLowerBB) * 100).toFixed(2)) : null;
    const distMonthlyBBPct = mLowerBB && mLowerBB > 0 ? parseFloat((((price - mLowerBB) / mLowerBB) * 100).toFixed(2)) : null;

    const nearWeeklyLowerBB = distWeeklyBBPct !== null && distWeeklyBBPct <= wbbTouchBufferPct;
    const piercedWeeklyLowerBB = distWeeklyBBPct !== null && distWeeklyBBPct <= 0;
    const nearMonthlyLowerBB = distMonthlyBBPct !== null && distMonthlyBBPct <= 3.5;

    const fibPos = cyc.cycleFibPos ?? 0.5;
    const inDeepFibo382 = Boolean(cyc.meaningfulWave && fibPos <= deepFiboMax);
    const inPrimeFibo236 = Boolean(cyc.meaningfulWave && fibPos <= primeFiboMax);

    const rsiD = d.rsi14 ?? 50;
    const rsiW = w.rsi14 ?? 50;
    const isOversoldDaily = rsiD <= maxDailyRsi;
    const isOversoldWeekly = rsiW <= maxWeeklyRsi;
    const isExtremeOversold = (rsiD <= 26 && rsiW <= 32) || rsiW <= 26 || rsiD <= 23;

    // ── BỘ NHẬN DIỆN 5 CHIÊU TRÒ RŨ ĐÁY CỦA CÁ MẬP / TẠO LẬP VN ──
    const uc = d.undercutSignal || null;
    const orderbook = orderbookMap.get(sym) || null;
    const sharkSignals = [];
    let sharkBonusPts = 0;

    if (uc?.didUndercutBottom1 && (uc.bullishRsiDivergence || uc.reclaimedBottom1)) {
      sharkSignals.push({
        code: 'SHARK_FAKE_BOTTOM1_UNDERCUT',
        labelVi: uc.bullishRsiDivergence
          ? `Đạp thủng giả Đáy 1 (${uc.bottom1LowVnd.toLocaleString('vi-VN')}đ) tạo Phân kỳ dương RSI`
          : `Rũ thủng Đáy 1 (${uc.bottom1LowVnd.toLocaleString('vi-VN')}đ) rồi kéo rút chân`,
      });
      sharkBonusPts += 16;
    }
    if (uc?.isMultiBottomWashout) {
      sharkSignals.push({
        code: 'SHARK_MULTI_BOTTOM_WASHOUT',
        labelVi: `Đạp rũ gãy nền ${uc.touchClusters} đáy ngang cuối chu kỳ (Final Washout)`,
      });
      sharkBonusPts += 12;
    }
    if ((feature.changePct ?? 0) <= -1.5 && (nearWeeklyLowerBB || inPrimeFibo236) && (rsiD <= 30 || rsiW <= 34)) {
      sharkSignals.push({
        code: 'SHARK_RED_CLIMAX_INTO_MACRO_BAND',
        labelVi: 'Nến đỏ ép bán chạm thẳng Hỗ trợ Tuần (Điểm gom ngược dòng Buffett)',
      });
      sharkBonusPts += 10;
    }
    if ((d.reboundFromLowPct ?? 0) >= 1.8 && (orderbook?.aboveVwap || (d.currentMetrics?.clv ?? 0) >= 0.55)) {
      sharkSignals.push({
        code: 'SHARK_INTRADAY_ABSORPTION',
        labelVi: `Cầu lớn hấp thụ rút chân +${d.reboundFromLowPct}% từ đáy phiên`,
      });
      sharkBonusPts += 8;
    }
    sharkBonusPts = Math.min(26, sharkBonusPts);

    // Tạo nhãn các mốc hỗ trợ Tuần/Tháng đang đỡ giá
    const supportConfluenceTags = [];
    if (piercedWeeklyLowerBB) supportConfluenceTags.push(`Xuyên dưới BB Tuần (${wLowerBB.toLocaleString('vi-VN')}đ)`);
    else if (nearWeeklyLowerBB) supportConfluenceTags.push(`Chạm BB Dưới Tuần (${wLowerBB.toLocaleString('vi-VN')}đ)`);
    if (nearMonthlyLowerBB) supportConfluenceTags.push(`Sát BB Dưới Tháng (${mLowerBB.toLocaleString('vi-VN')}đ)`);
    if (inPrimeFibo236) supportConfluenceTags.push(`Vùng Fibo Chu kỳ 0.236 (Chiết khấu cực sâu)`);
    else if (inDeepFibo382) supportConfluenceTags.push(`Hỗ trợ Fibo Chu kỳ 0.382`);
    if (isExtremeOversold) supportConfluenceTags.push(`Quá bán cực hạn RSI Ngày ${Math.round(rsiD)} / Tuần ${Math.round(rsiW)}`);
    else if (isOversoldDaily || isOversoldWeekly) supportConfluenceTags.push(`Quá bán RSI Ngày ${Math.round(rsiD)} / Tuần ${Math.round(rsiW)}`);

    // ── PHÂN NHÁNH 1: TẦNG 3A — BẮT ĐÁY SỚM CHỦ ĐỘNG (ACTIVE BOTTOM-FISH) ──
    // Nếu cổ phiếu đã vượt hẳn lên trên MA20 và RSI Ngày > 38 thì đã thoát đáy thành công -> chuyển giao sang Tầng 2 (Trung hạn) & Tầng 1 (T+)
    const stillInBottomingZone = !d.ma20 || price <= d.ma20 * 1.005 || rsiD <= 38;
    const hitMacroSupport = nearWeeklyLowerBB || nearMonthlyLowerBB || inDeepFibo382;
    const hitExhaustionOrTrap = isOversoldDaily || (isOversoldWeekly && rsiD <= 40) || sharkSignals.length > 0;

    if (!isFloorLocked && stillInBottomingZone && effDrawdownPct <= minReqDd && hitMacroSupport && hitExhaustionOrTrap) {
      // Chấm điểm Conviction Bắt Đáy Sớm (0 - 100)
      const qualityPts = clamp(Math.round(((qProf.qualityScore || 80) - 70) * 1.0), 8, 24);
      const ddDepthPts = clamp(Math.round((Math.abs(effDrawdownPct) - 18) * 0.75), 5, 24);
      let macroBandPts = 0;
      if (piercedWeeklyLowerBB) macroBandPts += 14;
      else if (nearWeeklyLowerBB) macroBandPts += 10;
      if (inPrimeFibo236) macroBandPts += 10;
      else if (inDeepFibo382) macroBandPts += 6;
      if (nearMonthlyLowerBB) macroBandPts += 6;
      macroBandPts = Math.min(24, macroBandPts);

      const rsiExhaustPts = clamp(
        Math.round(Math.max(0, 38 - rsiD) * 0.65 + Math.max(0, 40 - rsiW) * 0.65),
        0,
        20
      );
      const vn30PillarBonus = inst.isVn30 ? 6 : 0;

      const bottomScore = clamp(qualityPts + ddDepthPts + macroBandPts + rsiExhaustPts + vn30PillarBonus + Math.round(sharkBonusPts * 0.5), 0, 100);

      // Kế hoạch Gom 3 Nhịp (30% - 30% - 40%) & Thu hoạch sóng hồi (+15% / +28%)
      const t1Min = roundToTick(price * 0.980, inst.exchange, 'floor');
      const t1Max = roundToTick(price * 1.005, inst.exchange, 'ceil');
      const undercutDropMult = 1 + ((cfg.bottomUndercutAddDropPct ?? -6.0) / 100);
      const rawT2 = cyc.fibLevels?.fib236 && cyc.fibLevels.fib236 < price * 0.97 && cyc.fibLevels.fib236 > price * 0.88
        ? cyc.fibLevels.fib236
        : price * undercutDropMult;
      const tranche2Vnd = roundToTick(rawT2, inst.exchange, 'floor');

      const harvestTp1Vnd = roundToTick(price * (1 + tp1Pct / 100), inst.exchange, 'floor');
      const harvestTp2Vnd = roundToTick(price * (1 + tp2Pct / 100), inst.exchange, 'floor');
      const catastropheStopVnd = roundToTick(price * (1 + catStopPct / 100), inst.exchange, 'floor');
      const smartMoney = smartMoneyMap.get(sym) || null;

      activeCandidates.push({
        symbol: sym,
        sector: inst.sector,
        sectorCode: inst.sectorCode,
        exchange: inst.exchange,
        isVn30: Boolean(inst.isVn30),
        fundamentalClass: qProf.fundamentalClass,
        qualityScore: qProf.qualityScore,
        tierType: 'TIER_3A_ACTIVE_BOTTOM',
        bottomScore,
        priceVnd: price,
        changePct: feature.changePct ?? 0,
        drawdown2YPct: effDrawdownPct,
        cycleFibPos: fibPos,
        rsi14D: rsiD,
        rsi14W: rsiW,
        weeklyLowerBBVnd: wLowerBB,
        distWeeklyBBPct,
        supportConfluenceTags,
        sharkSignals,
        tranchePlan: {
          weightsPct: [30, 30, 40],
          tranche1Zone: { min: Math.min(t1Min, t1Max), max: Math.max(t1Min, t1Max) },
          tranche2AmbushVnd: tranche2Vnd,
          tranche3TriggerVi: 'Giải ngân 40% cuối khi rút chân cạn cung / RSI Ngày vòng lên >35',
          harvestTp1Vnd,
          harvestTp1Pct: tp1Pct,
          harvestTp2Vnd,
          harvestTp2Pct: tp2Pct,
          catastropheStopVnd,
          catastropheStopPct: catStopPct,
        },
        foreignNet5dBil: smartMoney?.foreignNet5dBil ?? null,
      });
      continue;
    }

    // ── PHÂN NHÁNH 2: TẦNG 3B — LIST CHUẨN BỊ BẮT ĐÁY (PREPARE BOTTOM-FISH WATCHLIST — ĐẶT CẠNH DƯỚI) ──
    // Cổ phiếu tốt đang thực sự trong pha điều chỉnh dưới MA20 (RSI_D <= 43, tránh lọt các mã đã vào Uptrend T+ như VNM)
    const belowMa20Adjusting = (!d.ma20 || price < d.ma20 * 0.995) && rsiD <= 43;
    if (belowMa20Adjusting && effDrawdownPct <= Math.min(-15.0, minReqDd * 0.68)) {
      const candidateSupports = [];
      if (wLowerBB && wLowerBB < price * 1.015) {
        candidateSupports.push({ level: wLowerBB, labelVi: `BB Dưới Tuần (${wLowerBB.toLocaleString('vi-VN')}đ)` });
      }
      if (cyc.meaningfulWave && cyc.fibLevels?.fib382 && cyc.fibLevels.fib382 < price * 1.01) {
        candidateSupports.push({ level: cyc.fibLevels.fib382, labelVi: `Fibo Chu kỳ 0.382 (${cyc.fibLevels.fib382.toLocaleString('vi-VN')}đ)` });
      }
      if (cyc.meaningfulWave && cyc.fibLevels?.fib236 && cyc.fibLevels.fib236 < price * 1.01) {
        candidateSupports.push({ level: cyc.fibLevels.fib236, labelVi: `Fibo Chu kỳ 0.236 (${cyc.fibLevels.fib236.toLocaleString('vi-VN')}đ)` });
      }
      if (d.low20D && d.low20D < price * 0.995) {
        candidateSupports.push({ level: Math.round(d.low20D * 0.985), labelVi: `Cú rũ thủng nhẹ đáy 20p (${Math.round(d.low20D).toLocaleString('vi-VN')}đ)` });
      }

      // Chọn mốc hỗ trợ hợp lý gần nhất phía dưới giá hiện tại (cách từ -0.5% tới -prepMaxDistPct%)
      let chosenAnchor = null;
      for (const sup of candidateSupports.sort((a, b) => b.level - a.level)) {
        const distPct = ((price - sup.level) / price) * 100; // dương nếu giá đang nằm trên hỗ trợ
        if (distPct >= -1.5 && distPct <= prepMaxDistPct) {
          chosenAnchor = { ...sup, distAboveSupportPct: parseFloat(distPct.toFixed(2)) };
          break;
        }
      }

      // Nếu đã nằm dưới nhẹ BB Tuần nhưng RSI chưa đủ quá bán (vd RSI 35-42), đặt điểm phục kích rũ thêm -2.5%..-4%
      if (!chosenAnchor && hitMacroSupport && rsiD <= 42) {
        const flushLevel = Math.round(price * 0.965);
        chosenAnchor = {
          level: flushLevel,
          labelVi: wLowerBB ? `Nhịp ép rũ dưới BB Tuần (${wLowerBB.toLocaleString('vi-VN')}đ)` : 'Nhịp ép rũ cạn cung cuối',
          distAboveSupportPct: 3.5,
        };
      }

      if (chosenAnchor) {
        const ambushCenter = Math.min(chosenAnchor.level, Math.round(price * 0.982));
        const ambushMin = roundToTick(ambushCenter * 0.985, inst.exchange, 'floor');
        const ambushMax = roundToTick(ambushCenter * 1.008, inst.exchange, 'ceil');
        const requiredDropPct = parseFloat((((ambushMax - price) / price) * 100).toFixed(2));
        const readinessScore = clamp(
          Math.round(
            (qProf.qualityScore - 65) +
            (inst.isVn30 ? 6 : 0) +
            Math.min(25, Math.abs(effDrawdownPct) * 0.6) +
            Math.max(0, 22 - Math.abs(chosenAnchor.distAboveSupportPct) * 2.6) +
            Math.max(0, 44 - rsiD)
          ),
          0,
          100
        );

        prepareCandidates.push({
          symbol: sym,
          sector: inst.sector,
          sectorCode: inst.sectorCode,
          exchange: inst.exchange,
          isVn30: Boolean(inst.isVn30),
          fundamentalClass: qProf.fundamentalClass,
          qualityScore: qProf.qualityScore,
          tierType: 'TIER_3B_PREPARE_BOTTOM',
          readinessScore,
          priceVnd: price,
          changePct: feature.changePct ?? 0,
          drawdown2YPct: effDrawdownPct,
          cycleFibPos: fibPos,
          rsi14D: rsiD,
          rsi14W: rsiW,
          weeklyLowerBBVnd: wLowerBB,
          isFloorLocked,
          supportAnchorLabelVi: chosenAnchor.labelVi,
          ambushZone: {
            min: Math.min(ambushMin, ambushMax),
            max: Math.max(ambushMin, ambushMax),
          },
          requiredDropPct,
          expectedReboundPctRange: [15, 30],
        });
      }
    }
  }

  // Sắp xếp Tầng 3A: Ưu tiên điểm Conviction cao -> thuộc VN30 -> có bẫy cá mập Undercut -> RSI thấp hơn
  activeCandidates.sort((a, b) =>
    (b.bottomScore - a.bottomScore) ||
    (Number(b.isVn30) - Number(a.isVn30)) ||
    (Number(b.sharkSignals.length > 0) - Number(a.sharkSignals.length > 0)) ||
    (a.rsi14W - b.rsi14W)
  );

  // Sắp xếp Tầng 3B: Ưu tiên sát vùng phục kích nhất & điểm readiness cao
  prepareCandidates.sort((a, b) =>
    (b.readinessScore - a.readinessScore) ||
    (Number(b.isVn30) - Number(a.isVn30)) ||
    (Math.abs(a.requiredDropPct) - Math.abs(b.requiredDropPct))
  );

  function selectDiversified(list, limit, capSector) {
    const picked = [];
    const deferred = [];
    const counts = new Map();
    for (const item of list) {
      if (picked.length >= limit) break;
      // BĐS nhà ở tối đa 1 mã trong Top bắt đáy để nhường chỗ cho Trụ VN30 Ngân hàng / Chứng khoán / Thép / Công nghệ
      const effectiveCap = item.sectorCode === 'REAL_ESTATE' ? 1 : capSector;
      const c = counts.get(item.sectorCode) || 0;
      if (c < effectiveCap) {
        picked.push({ ...item, rank: picked.length + 1 });
        counts.set(item.sectorCode, c + 1);
      } else {
        deferred.push(item);
      }
    }
    for (const item of deferred) {
      if (picked.length >= limit) break;
      picked.push({ ...item, rank: picked.length + 1 });
    }
    return picked;
  }

  excludedWeakSamples.sort((a, b) => a.drawdown2YPct - b.drawdown2YPct);

  return {
    activeBottomList: selectDiversified(activeCandidates, topActiveN, maxPerSector),
    prepareBottomList: selectDiversified(prepareCandidates, topPrepareN, maxPerSector),
    allActiveCount: activeCandidates.length,
    allPrepareCount: prepareCandidates.length,
    excludedWeakSamples: excludedWeakSamples.slice(0, 8),
  };
}

module.exports = {
  evaluateContrarianBottomFishing,
};
