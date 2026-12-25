/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║   🎯 VN30F v7.0 — Hybrid 5-Layer Trade Decision Engine        ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  Theo triết lý Trading Playbook VN30F1M Hybrid:              ║
 * ║  "Không có tín hiệu nào được phép đứng riêng lẻ"              ║
 * ║                                                               ║
 * ║  5 Lớp Xác Nhận Toàn Diện:                                   ║
 * ║  Lớp 1: Cấu Trúc Thị Trường (Market Structure) — 25%          ║
 * ║  Lớp 2: Vùng Giá Quan Trọng (Key Levels)       — 15%          ║
 * ║  Lớp 3: Hành Động Giá & Dòng Lệnh (PA + Flow)  — 25%          ║
 * ║  Lớp 4: Khối Lượng Tương Đối (Relative Vol)    — 15%          ║
 * ║  Lớp 5: Bối Cảnh Phiên & 7 Trụ Điều Tiết       — 20%          ║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const fs = require('fs');
const path = require('path');
const dominanceClassifier = require('./dominanceClassifier');

const NIGHTLY_MEMORY_PATH = path.join(__dirname, '../../data/vn30f_nightly_chart_memory.json');
let _cachedNightlyMemory = { loadedAt: 0, data: null };

function _getNightlyChartMemory() {
  const now = Date.now();
  if (_cachedNightlyMemory.data && (now - _cachedNightlyMemory.loadedAt) < 5 * 60 * 1000) {
    return _cachedNightlyMemory.data;
  }
  try {
    if (fs.existsSync(NIGHTLY_MEMORY_PATH)) {
      _cachedNightlyMemory = {
        loadedAt: now,
        data: JSON.parse(fs.readFileSync(NIGHTLY_MEMORY_PATH, 'utf8')),
      };
      return _cachedNightlyMemory.data;
    }
  } catch (_) { /* optional nightly memory */ }
  return null;
}

// ─── VSA PATTERN DETECTION (Hỗ trợ Dynamic & Tương đối) ───────
/**
 * Nhận diện mẫu hình nến kết hợp Volume Spread Analysis
 * Hỗ trợ so sánh Volume tương đối (vs MA20 hoặc volThresholds linh hoạt)
 */
function detectVSAPatterns(candles, volumeThresholds = { min: 2000, max: 3200, trap: 1200 }, volRatio = null) {
  if (!candles || candles.length < 3) return [];

  const patterns = [];
  const latest = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  const prevPrev = candles.length >= 3 ? candles[candles.length - 3] : null;

  // Đánh giá chất lượng Vol linh hoạt
  const isOptimalVol = volRatio ? (volRatio >= 1.15 && volRatio <= 2.2) : (latest.volume >= volumeThresholds.min && latest.volume <= volumeThresholds.max);
  const isTrapVol = volRatio ? (volRatio < 0.75) : (latest.volume < volumeThresholds.trap);
  const volQuality = isTrapVol ? 'TRAP' : (isOptimalVol ? 'OPTIMAL' : (latest.volume >= volumeThresholds.min ? 'STRONG' : 'WEAK'));

  // 1. BULLISH ENGULFING (Nhấn chìm tăng)
  if (latest.isGreen && !prev.isGreen) {
    const engulfs = latest.body > prev.body && latest.close > prev.open && latest.open < prev.close;
    if (engulfs) {
      patterns.push({
        name: 'Bullish Engulfing',
        direction: 'LONG',
        emoji: '🟢',
        reliability: volQuality === 'TRAP' ? 'BẪY DỤ LONG' : (volQuality === 'WEAK' ? 'YẾU' : 'RẤT CAO'),
        isTrap: volQuality === 'TRAP',
        volQuality,
        description: volQuality === 'TRAP'
          ? `Nến xanh nhấn chìm nhưng Vol kiệt (${latest.volume} HĐ) — Cảnh báo BẪY DỤ LONG!`
          : `Nến xanh nhấn chìm kèm Vol tốt ${latest.volume.toLocaleString()} HĐ — Cầu áp đảo nuốt trọn cung`,
      });
    }
  }

  // 2. BEARISH ENGULFING (Nhấn chìm giảm)
  if (!latest.isGreen && prev.isGreen) {
    const engulfs = latest.body > prev.body && latest.open > prev.close && latest.close < prev.open;
    if (engulfs) {
      patterns.push({
        name: 'Bearish Engulfing',
        direction: 'SHORT',
        emoji: '🔴',
        reliability: volQuality === 'TRAP' ? 'BẪY DỤ SHORT' : (volQuality === 'WEAK' ? 'YẾU' : 'RẤT CAO'),
        isTrap: volQuality === 'TRAP',
        volQuality,
        description: volQuality === 'TRAP'
          ? `Nến đỏ nhấn chìm nhưng Vol kiệt (${latest.volume} HĐ) — Cảnh báo BẪY DỤ SHORT!`
          : `Nến đỏ nhấn chìm kèm Vol ${latest.volume.toLocaleString()} HĐ — Lực bán áp đảo`,
      });
    }
  }

  // 3. HAMMER (Nến búa rút chân ở hỗ trợ / đáy)
  if (latest.lowerWick >= latest.body * 1.8 && latest.upperWick <= latest.body * 0.6 && latest.body > 0) {
    const recentDown = candles.slice(-5, -1).filter(c => !c.isGreen).length >= 2;
    if (recentDown) {
      patterns.push({
        name: 'Hammer',
        direction: 'LONG',
        emoji: '🔨',
        reliability: volQuality === 'TRAP' ? 'BẪY RÚT CHÂN ẢO' : (volQuality === 'STRONG' || volQuality === 'OPTIMAL' ? 'CAO' : 'TRUNG BÌNH'),
        isTrap: volQuality === 'TRAP',
        volQuality,
        description: volQuality === 'TRAP'
          ? `Nến búa rút chân nhưng Vol teo tóp (${latest.volume} HĐ) — Dễ là kê lệnh ảo đỡ giá!`
          : `Nến búa rút chân ${latest.lowerWick.toFixed(1)}đ + Vol ${latest.volume.toLocaleString()} HĐ — Smart Money quét cạn cung đáy`,
      });
    }
  }

  // 4. SHOOTING STAR (Bắn sao râu trên ở cản / đỉnh)
  if (latest.upperWick >= latest.body * 1.8 && latest.lowerWick <= latest.body * 0.6 && latest.body > 0) {
    const recentUp = candles.slice(-5, -1).filter(c => c.isGreen).length >= 2;
    if (recentUp) {
      patterns.push({
        name: 'Shooting Star',
        direction: 'SHORT',
        emoji: '🌠',
        reliability: volQuality === 'TRAP' ? 'BẪY TIẾT CUNG' : 'CAO',
        isTrap: volQuality === 'TRAP',
        volQuality,
        description: `Bắn sao râu trên ${latest.upperWick.toFixed(1)}đ — Cung đè ép đỉnh mạnh, phe mua kiệt sức`,
      });
    }
  }

  // 5. MORNING STAR (Sao Mai — Đáy 3 nến)
  if (prevPrev && !prevPrev.isGreen && prevPrev.body >= 1.2) {
    const isDoji = prev.body <= 0.6;
    const isBullClose = latest.isGreen && latest.body >= 1.2 && latest.close > (prevPrev.open + prevPrev.close) / 2;
    if (isDoji && isBullClose) {
      patterns.push({
        name: 'Morning Star',
        direction: 'LONG',
        emoji: '⭐',
        reliability: volQuality === 'STRONG' || volQuality === 'OPTIMAL' ? 'RẤT CAO' : 'TRUNG BÌNH',
        isTrap: false,
        volQuality,
        description: `Bộ 3 nến Sao Mai đảo chiều đáy vững chắc kèm Vol ${latest.volume.toLocaleString()} HĐ`,
      });
    }
  }

  // 6. EVENING STAR (Sao Hôm — Đỉnh 3 nến)
  if (prevPrev && prevPrev.isGreen && prevPrev.body >= 1.2) {
    const isDoji = prev.body <= 0.6;
    const isBearClose = !latest.isGreen && latest.body >= 1.2 && latest.close < (prevPrev.open + prevPrev.close) / 2;
    if (isDoji && isBearClose) {
      patterns.push({
        name: 'Evening Star',
        direction: 'SHORT',
        emoji: '🌑',
        reliability: volQuality === 'STRONG' || volQuality === 'OPTIMAL' ? 'RẤT CAO' : 'TRUNG BÌNH',
        isTrap: false,
        volQuality,
        description: `Bộ 3 nến Sao Hôm gãy nền đỉnh kèm Vol ${latest.volume.toLocaleString()} HĐ`,
      });
    }
  }

  return patterns;
}

// ─── NHẬN DIỆN THIẾT LẬP VÀO LỆNH CHUẨN PLAYBOOK ───────────────
/**
 * Xác định mẫu thiết lập giao dịch theo Playbook VN30F:
 * 1. TREND_CONTINUATION: Thuận xu hướng khi giá pullback về VWAP/EMA
 * 2. BREAKOUT_RETEST: Phá cản/hỗ trợ và test thành công
 * 3. FAILED_BREAKOUT: Bẫy breakout giả, đảo chiều
 * 4. RANGE_REVERSAL: Bật từ biên hộp Sideway
 */
function detectPlaybookSetup(params) {
  const {
    candle,
    allCandles = [],
    direction,
    marketStructureData,
    flowData,
    vsaPatterns = [],
    predictiveSignal = null,
    breakoutAuth = null,
    indicators = null,
    pillarAnalysis = null,
  } = params;

  // 0.0. CẤM tuyệt đối tạo setup ngược sóng trong nhịp nghỉ cầu/cung mạnh (User Rule #3 & #6)
  const rwSetup = flowData?.rollingWave || null;
  const isBullRestBlock = direction === 'SHORT' && Boolean(rwSetup?.isBullishRestPullback);
  const isBearRestBlock = direction === 'LONG' && Boolean(rwSetup?.isBearishRestPullback);

  // 0.0a. XUNG LỰC ĐẨY >= 1,800 HĐ (User Rule #5 — Bắt sóng cầu vào / cung ra sớm ngay từ gốc sóng)
  if (candle && Array.isArray(allCandles) && allCandles.length >= 4) {
    const climaxChk = evaluateClimaxAndExtensionGuard({
      candle,
      allCandles,
      direction,
      marketStructureData,
      indicators,
      timeframe: '1M',
    });
    const ema20Chk = marketStructureData?.ema20 ?? indicators?.ma20 ?? null;
    const withinSafeEma = !ema20Chk || Math.abs(candle.close - ema20Chk) < 4.2;

    const rightSideOfEma = direction === 'LONG'
      ? (!ema20Chk || candle.close >= ema20Chk - 0.3)
      : (!ema20Chk || candle.close <= ema20Chk + 0.3);
    const waveNotOpposing = direction === 'LONG'
      ? rwSetup?.activeWave !== 'STRONG_SUPPLY_WAVE'
      : rwSetup?.activeWave !== 'STRONG_DEMAND_WAVE';

    if (climaxChk.allowed && withinSafeEma) {
      if (direction === 'LONG' && rwSetup?.demandThrust1800Now && rightSideOfEma && waveNotOpposing) {
        return {
          type: 'IMPULSE_THRUST_1800',
          label: `🚀 XUNG LỰC CẦU ≥1.8k HĐ (${rwSetup.demandThrustNowObj?.thrustVol || candle.volume} HĐ)`,
          quality: 'EXCELLENT',
          slAnchor: rwSetup.demandThrustNowObj?.originPrice ?? _barLow(candle),
          skipRetestStaging: false,
          description: 'Nến/cụm nến 1p đẩy xanh liên tiếp với dòng tiền cầu ≥1.800 HĐ dứt khoát từ nền.',
        };
      }
      if (direction === 'SHORT' && rwSetup?.supplyThrust1800Now && rightSideOfEma && waveNotOpposing) {
        return {
          type: 'IMPULSE_THRUST_1800',
          label: `🚀 XUNG LỰC CUNG ≥1.8k HĐ (${rwSetup.supplyThrustNowObj?.thrustVol || candle.volume} HĐ)`,
          quality: 'EXCELLENT',
          slAnchor: rwSetup.supplyThrustNowObj?.originPrice ?? _barHigh(candle),
          skipRetestStaging: false,
          description: 'Nến/cụm nến 1p đẩy đỏ liên tiếp với áp lực cung ≥1.800 HĐ dứt khoát.',
        };
      }
      // 0.0b. BẬT LẠI SAU NHỊP NGHỈ CẦU/CUNG MẠNH (User Rule #3 & #6)
      if (direction === 'LONG' && rwSetup?.bullishPullbackResumeNow) {
        return {
          type: 'TREND_PULLBACK',
          label: `🌊 CẦU TIẾP DIỄN SAU NHỊP NGHỈ (Cầu/Cung 15p: ${rwSetup.ratio15}x)`,
          quality: 'EXCELLENT',
          slAnchor: Math.min(...allCandles.slice(-4).map(_barLow)),
          skipRetestStaging: true,
          description: 'Đã có lực cầu tích lũy 15–25p mạnh, giá nghỉ vol thấp rồi bật xanh trở lại.',
        };
      }
      if (direction === 'SHORT' && rwSetup?.bearishPullbackResumeNow) {
        return {
          type: 'TREND_PULLBACK',
          label: `🌊 CUNG TIẾP DIỄN SAU NHỊP HỒI (Cầu/Cung 15p: ${rwSetup.ratio15}x)`,
          quality: 'EXCELLENT',
          slAnchor: Math.max(...allCandles.slice(-4).map(_barHigh)),
          skipRetestStaging: true,
          description: 'Đã có áp lực cung tích lũy 15–25p mạnh, giá hồi vol thấp rồi đạp đỏ trở lại.',
        };
      }
    }
  }

  // 0.0c. ƯU TIÊN SỐ 1: SĂN HẬU QUÉT SL GIẢ (STOP-HUNT RECLAIM / SWING FAILURE PATTERN ĐỈNH 1-2 / ĐÁY 1-2)
  if (!isBullRestBlock && !isBearRestBlock && breakoutAuth?.counterStrikeSignal && breakoutAuth.counterStrikeSignal.direction === direction) {
    const cs = breakoutAuth.counterStrikeSignal;
    return {
      type: cs.type,
      label: cs.label,
      quality: 'EXCELLENT',
      slAnchor: cs.slAnchor,
      allowPostStopReclaimOverride: Boolean(cs.allowPostStopReclaimOverride),
      skipRetestStaging: true,
      description: cs.reason,
    };
  }

  // 0. ƯU TIÊN CAO NHẤT: SETUP ĐÓN ĐẦU THANH KHOẢN (PREDICTIVE ENTRY)
  if (predictiveSignal && predictiveSignal.direction === direction) {
    return {
      type: predictiveSignal.type,
      label: `🎯 ĐÓN ĐẦU: ${predictiveSignal.description}`,
      quality: 'EXCELLENT',
      description: predictiveSignal.reason,
      sl: predictiveSignal.sl,
      tp1: predictiveSignal.tp1,
      tp2: predictiveSignal.tp2,
      slDistance: predictiveSignal.slDistance,
    };
  }

  // 0.5. CHỦ ĐỘNG ĐÁNH SỚM KHI 1 BÊN CHIẾM ƯU THẾ CÓ CƠ SỞ KỸ THUẬT RÕ RÀNG (EARLY DOMINANCE SHIFT — V11.2.2)
  // Nguyên tắc:
  // - CHỈ vào khi còn sát gốc sóng (0.8đ - 4.2đ từ cực trị 12p), KHÔNG đuổi lưng chừng 6-8đ.
  // - BẮT BUỘC có lý do kỹ thuật thật (Phản ứng S/R-Fibo + Absorption/VSA, HOẶC gãy/lấy VWAP+EMA21+BOS 5p kèm Flow, HOẶC thuận sóng sau pullback).
  // - CẤM TUYỆT ĐỐI nhảy vào Short chỉ vì trend tăng vừa chỉnh 3-4đ, hoặc nhảy vào Long chỉ vì trend giảm vừa hồi 3-4đ!
  if (candle && Array.isArray(allCandles) && allCandles.length >= 6) {
    const isLongDir = direction === 'LONG';
    const recent12 = allCandles.slice(-12);
    const recentHigh12 = Math.max(...recent12.map(c => Number.isFinite(c.high) ? c.high : c.close));
    const recentLow12 = Math.min(...recent12.map(c => Number.isFinite(c.low) ? c.low : c.close));
    const waveOffset = isLongDir ? (candle.close - recentLow12) : (recentHigh12 - candle.close);

    if (waveOffset >= 0.8 && waveOffset <= 4.2) {
      const range = Math.max(0.1, (candle.high ?? candle.close) - (candle.low ?? candle.close));
      const closePos = (candle.close - (candle.low ?? candle.close)) / range;
      const body = Number.isFinite(candle.body) ? candle.body : Math.abs(candle.close - (candle.open ?? candle.close));
      const prev1 = allCandles[allCandles.length - 2];
      const prev5 = allCandles.slice(-6, -1);

      const strongBar = isLongDir
        ? (candle.isGreen && body >= 0.7 && closePos >= 0.65)
        : (!candle.isGreen && body >= 0.7 && closePos <= 0.35);
      const twoBarShift = prev1 && (
        isLongDir
          ? (candle.isGreen && prev1.isGreen && (candle.close - (prev1.open ?? prev1.close)) >= 1.2)
          : (!candle.isGreen && !prev1.isGreen && ((prev1.open ?? prev1.close) - candle.close) >= 1.2)
      );
      const hasAlignedVsa = vsaPatterns.some(p => p.direction === direction && !p.isTrap);

      if (strongBar || twoBarShift || hasAlignedVsa) {
        const ema9 = indicators?.ema9 ?? indicators?.ma9 ?? null;
        const ema21 = indicators?.ema21 ?? indicators?.ma26 ?? marketStructureData?.ema20 ?? null;
        const vwapPx = marketStructureData?.vwap ?? null;
        const trend5m = indicators?.mtfContext?.trend5m ?? null;
        const waveStruct = marketStructureData?.waveStructure ?? 'NEUTRAL';
        const trendBias = marketStructureData?.trendBias ?? 'NEUTRAL';

        // 1. Kiểm tra vùng kỹ thuật (S/R, VAH/VAL, Đỉnh/Đáy ngày, Fibo)
        const resistRef = marketStructureData?.nearestResistance?.price ?? marketStructureData?.vah ?? marketStructureData?.todayRange?.high ?? null;
        const supportRef = marketStructureData?.nearestSupport?.price ?? marketStructureData?.val ?? marketStructureData?.todayRange?.low ?? null;
        const fiboArr = marketStructureData?.fiboZones
          ? [marketStructureData.fiboZones.f382, marketStructureData.fiboZones.f500, marketStructureData.fiboZones.f618].filter(Number.isFinite)
          : [];
        const atKeyResistance = !isLongDir && (
          marketStructureData?.currentZone === 'AT_RESISTANCE' ||
          (Number.isFinite(resistRef) && Math.abs(recentHigh12 - resistRef) <= 1.8) ||
          fiboArr.some(f => Math.abs(recentHigh12 - f) <= 1.5)
        );
        const atKeySupport = isLongDir && (
          marketStructureData?.currentZone === 'AT_SUPPORT' ||
          (Number.isFinite(supportRef) && Math.abs(recentLow12 - supportRef) <= 1.8) ||
          fiboArr.some(f => Math.abs(recentLow12 - f) <= 1.5)
        );
        const atKeyZone = isLongDir ? atKeySupport : atKeyResistance;

        // 2. Bằng chứng đảo chiều / hấp thụ / phân kỳ thật
        const hasAbsorption = isLongDir
          ? Boolean(flowData?.absorption?.detected && (flowData.absorption.type === 'BOTTOM_ABSORPTION' || flowData.absorption.detected === 'SELL_ABSORPTION' || flowData.absorption.detected === 'SELL_ABSORPTION_CANDIDATE'))
          : Boolean(flowData?.absorption?.detected && (flowData.absorption.type === 'TOP_ABSORPTION' || flowData.absorption.detected === 'BUY_ABSORPTION' || flowData.absorption.detected === 'BUY_ABSORPTION_CANDIDATE'));
        const hasDiv = isLongDir
          ? Boolean(indicators?.macdAnalysis?.hasBullishDiv)
          : Boolean(indicators?.macdAnalysis?.hasBearishDiv);
        const hasFailedBreak = !isLongDir && marketStructureData?.structuralBreak === 'FAILED_BREAKOUT_BEARISH';
        const peakRejectionWick = recent12.slice(-4).some(c => isLongDir ? ((c.lowerWick || 0) >= 0.8) : ((c.upperWick || 0) >= 0.8));
        const hasReversalEvidence = hasAbsorption || hasDiv || hasFailedBreak || hasAlignedVsa;

        // 3. Dòng lệnh Flow/Delta & Cung cầu đa khung + Phá cấu trúc thực (VWAP + BOS 5p)
        const sdConsensus = flowData?.supplyDemandMTF?.consensus || null;
        const flowAligned = isLongDir
          ? (flowData?.delta?.trend === 'BULLISH' || flowData?.delta?.trend === 'POSITIVE' || sdConsensus === 'BULLISH' || hasAbsorption)
          : (flowData?.delta?.trend === 'BEARISH' || flowData?.delta?.trend === 'NEGATIVE' || sdConsensus === 'BEARISH' || hasAbsorption);

        const prev5High = prev5.length ? Math.max(...prev5.map(c => c.high ?? c.close)) : null;
        const prev5Low = prev5.length ? Math.min(...prev5.map(c => c.low ?? c.close)) : null;
        const onRightSideOfVwap = vwapPx !== null ? (isLongDir ? candle.close >= vwapPx : candle.close <= vwapPx) : false;
        const brokeEma21 = ema21 !== null ? (isLongDir ? candle.close > ema21 : candle.close < ema21) : false;
        const brokeEma9 = ema9 !== null ? (isLongDir ? candle.close > ema9 : candle.close < ema9) : false;
        const brokeMicro5 = isLongDir
          ? (prev5High !== null && candle.close > prev5High)
          : (prev5Low !== null && candle.close < prev5Low);
        const structuralShift = (onRightSideOfVwap || brokeEma21) && (brokeEma9 || brokeMicro5);

        // 4. Phân biệt THUẬN SÓNG vs NGƯỢC SÓNG (Chặn tuyệt đối fade nhịp chỉnh 3-4đ của trend mạnh!)
        const isStrongBullTrend = trend5m === 'BULL' || waveStruct === 'HIGHER_HIGHS_HIGHER_LOWS' || trendBias === 'BULLISH';
        const isStrongBearTrend = trend5m === 'BEAR' || waveStruct === 'LOWER_HIGHS_LOWER_LOWS' || trendBias === 'BEARISH';
        const isTrendAligned = isLongDir ? (isStrongBullTrend && !isStrongBearTrend) : (isStrongBearTrend && !isStrongBullTrend);
        const isCounterTrend = isLongDir ? isStrongBearTrend : isStrongBullTrend;
        const stillInsideTrendSide = isCounterTrend && (
          isLongDir
            ? ((vwapPx !== null && candle.close < vwapPx) || (ema21 !== null && candle.close < ema21))
            : ((vwapPx !== null && candle.close > vwapPx) || (ema21 !== null && candle.close > ema21))
        );

        // 5. 3 Lý do kỹ thuật hợp lệ (bắt buộc đạt ít nhất 1 catalyst thật sự!)
        const techCatalyst1_KeyZoneReversal = atKeyZone && (hasReversalEvidence || (peakRejectionWick && flowAligned));
        const techCatalyst2_StructuralBosVwap = structuralShift && brokeMicro5 && flowAligned;
        const techCatalyst3_TrendAlignedOrigin = isTrendAligned && (onRightSideOfVwap || brokeEma9) && flowAligned;

        // Khóa chống đánh ngược nhịp chỉnh 3-4đ: nếu đang ngược trend mà GIÁ VẪN NẰM PHÍA TREND (chưa phá VWAP/EMA21)
        // thì CHỈ được phép đảo chiều khi có ĐỦ: Vùng S/R cực trị + Hấp thụ/Phân kỳ/FailedBreakout + Flow đảo chiều!
        const counterTrendAllowed = !stillInsideTrendSide || (atKeyZone && hasReversalEvidence && flowAligned);

        // Đếm số lớp kỹ thuật xác nhận độc lập (tối thiểu 2 lớp thực chất + không ngược 7 Trụ + vol >= 650)
        const cueLabels = [];
        let technicalCues = 0;
        if (flowAligned) { technicalCues++; cueLabels.push(hasAbsorption ? 'Hấp thụ + Flow đảo chiều' : 'Flow/Delta chiếm ưu thế'); }
        if (structuralShift) { technicalCues++; cueLabels.push(isLongDir ? 'Lấy lại VWAP/EMA + BOS 5p' : 'Gãy VWAP/EMA + BOS 5p'); }
        if (atKeyZone && (hasReversalEvidence || peakRejectionWick)) { technicalCues++; cueLabels.push(isLongDir ? 'Từ chối hỗ trợ/Fibo' : 'Từ chối kháng cự/Fibo'); }
        const pillarAligned = pillarAnalysis && (isLongDir
          ? (!pillarAnalysis.isAlignedWithShort && (pillarAnalysis.bullishCount || 0) >= 3 && (pillarAnalysis.bullishCount || 0) >= (pillarAnalysis.bearishCount || 0))
          : (!pillarAnalysis.isAlignedWithLong && (pillarAnalysis.bearishCount || 0) >= 3 && (pillarAnalysis.bearishCount || 0) >= (pillarAnalysis.bullishCount || 0)));
        if (pillarAligned) { technicalCues++; cueLabels.push(`Trụ VN30 ủng hộ ${direction}`); }

        const volActive = (candle.volume || 0) >= 650;
        const notAgainstPillars = !pillarAnalysis || (isLongDir ? !pillarAnalysis.isAlignedWithShort : !pillarAnalysis.isAlignedWithLong);
        const hasValidTechReason = techCatalyst1_KeyZoneReversal || techCatalyst2_StructuralBosVwap || techCatalyst3_TrendAlignedOrigin;

        if (!isBullRestBlock && !isBearRestBlock && hasValidTechReason && counterTrendAllowed && technicalCues >= 2 && volActive && notAgainstPillars) {
          return {
            type: 'EARLY_DOMINANCE',
            label: `⚡ CHỦ ĐỘNG GỐC SÓNG ${direction} (${cueLabels.slice(0, 2).join(' + ')})`,
            quality: 'HIGH',
            slAnchor: isLongDir ? recentLow12 : recentHigh12,
            waveOffset: Number(waveOffset.toFixed(1)),
            description: `Có lý do kỹ thuật rõ tại gốc sóng (${waveOffset.toFixed(1)}đ): ${cueLabels.join(', ')}`,
          };
        }
      }
    }
  }

  if (!marketStructureData || !candle) {
    return { type: 'STANDARD_MOMENTUM', label: 'Xung lực thông thường', quality: 'NORMAL' };
  }

  const { vwap, ema20, currentZone, waveStructure, structuralBreak, fiboZones, swingPattern } = marketStructureData;
  const isLong = direction === 'LONG';
  const mtf5m = indicators?.mtfContext?.trend5m;
  const macdInd = indicators?.macdAnalysis;

  // 0a. TREND PULLBACK & FIBO CONFLUENCE (Hồi về EMA20 / VWAP / Fibo thuận xu hướng EMA9/21/50 + MACD + RSI)
  if (ema20 && vwap) {
    const distEMA = Math.abs(candle.close - ema20);
    const distVWAP = Math.abs(candle.close - vwap);
    const emaBull = indicators?.ema9 && indicators?.ema21
      ? (indicators.ema9 > indicators.ema21 && (!indicators.ema50 || candle.close > indicators.ema50))
      : (!indicators?.ma9_26Analysis || indicators.ma9_26Analysis.isUptrend);
    const emaBear = indicators?.ema9 && indicators?.ema21
      ? (indicators.ema9 < indicators.ema21 && (!indicators.ema50 || candle.close < indicators.ema50))
      : (!indicators?.ma9_26Analysis || indicators.ma9_26Analysis.isDowntrend);
    const nearFibo = fiboZones && [fiboZones.f382, fiboZones.f500, fiboZones.f618].some(f => f && Math.abs(candle.close - f) <= 1.6);
    const nearPullback = (candle.low <= ema20 + 1.6 && isLong) || (candle.high >= ema20 - 1.6 && !isLong) || distEMA <= 1.8 || distVWAP <= 1.8 || nearFibo;
    const rsiInd = indicators?.rsiAnalysis;
    const rsiVal = rsiInd?.curRSI ?? rsiInd?.value ?? 50;
    const rsiSlopeUp = rsiInd ? (rsiInd.isSlopeUp ?? rsiInd.slope > 0) : null;
    const macdBull = !macdInd || (macdInd.curM ? (macdInd.curM.macd > macdInd.curM.signal && macdInd.isSlopeUp) : macdInd.isSlopeUp);
    const macdBear = !macdInd || (macdInd.curM ? (macdInd.curM.macd < macdInd.curM.signal && !macdInd.isSlopeUp) : !macdInd.isSlopeUp);

    if (isLong && nearPullback && emaBull && macdBull && candle.close > vwap && candle.isGreen && rsiVal >= 45 && rsiVal <= 67 && rsiSlopeUp === true) {
      return {
        type: 'TREND_PULLBACK',
        label: `🌊 PULLBACK THUẬN XU HƯỚNG (EMA9/21/50 + VWAP + RSI/MACD)`,
        quality: 'HIGH',
        description: `Giá hồi kiểm định EMA20/VWAP/Fibo bật tăng, đồng thuận EMA50 + RSI/MACD`,
      };
    }
    if (!isLong && nearPullback && emaBear && macdBear && candle.close < vwap && !candle.isGreen && rsiVal <= 55 && rsiVal >= 33 && rsiSlopeUp === false) {
      return {
        type: 'TREND_PULLBACK',
        label: `🌊 PULLBACK THUẬN XU HƯỚNG (EMA9/21/50 + VWAP + RSI/MACD)`,
        quality: 'HIGH',
        description: `Giá hồi kiểm định EMA20/VWAP/Fibo suy yếu, đồng thuận EMA50 + RSI/MACD`,
      };
    }
  }

  // 0b. SWING PATTERN (Đỉnh sau thấp hơn / Đáy sau cao hơn / 2 Đỉnh / 2 Đáy) — tránh mua/bán rượt khi quá xa EMA20
  if (!isBullRestBlock && !isBearRestBlock && swingPattern && swingPattern.direction === direction) {
    const extDist = ema20 ? Math.abs(candle.close - ema20) : 0;
    if (extDist <= 3.5) {
      return {
        type: `SWING_${swingPattern.type}`,
        label: `📐 MẪU HÌNH: ${swingPattern.label}`,
        quality: 'HIGH',
        slAnchor: swingPattern.slAnchor,
        description: swingPattern.label,
      };
    }
  }

  // 0c. FIBO ZONE RETRACEMENT (Hồi về Fibo 38.2% - 50% - 61.8% quanh S/R ngay từ 09:00 khi có fiboZones)
  if (fiboZones && (!candle.time || candle.time >= '09:00')) {
    const fiboEntries = [
      { ratio: 'Fibo 61.8%', price: fiboZones.f618 },
      { ratio: 'Fibo 50.0%', price: fiboZones.f500 },
      { ratio: 'Fibo 38.2%', price: fiboZones.f382 },
    ];
    const nearFibo = fiboEntries.find(f => f.price && Math.abs(candle.close - f.price) <= 1.8);
    const dirOk = isLong
      ? (waveStructure !== 'LOWER_HIGHS_LOWER_LOWS' && mtf5m !== 'BEAR')
      : (waveStructure !== 'HIGHER_HIGHS_HIGHER_LOWS' && mtf5m !== 'BULL');
    if (nearFibo && dirOk) {
      return {
        type: 'FIBO_ZONE',
        label: `🌀 VÙNG ${nearFibo.ratio} (${nearFibo.price})`,
        quality: 'HIGH',
        description: `Giá phản ứng tại ${nearFibo.ratio} (${nearFibo.price})`,
      };
    }
  }

  // 0d. SUPPLY-DEMAND BREAKDOWN / BREAKOUT & CONTINUATION (Đọc cung cầu đa khung 1p-3p-5p-15p bắt sóng chiều & sóng xu hướng)
  const sdMtfSetup = flowData?.supplyDemandMTF || null;
  const flowDeltaTrend = flowData?.delta?.trend || null;
  const isSupplyDominant = !isLong && (
    sdMtfSetup?.consensus === 'BEARISH' ||
    ((flowDeltaTrend === 'NEGATIVE' || flowDeltaTrend === 'BEARISH') && (sdMtfSetup?.bearishCount || 0) >= 2)
  );
  const isDemandDominant = isLong && (
    sdMtfSetup?.consensus === 'BULLISH' ||
    ((flowDeltaTrend === 'POSITIVE' || flowDeltaTrend === 'BULLISH') && (sdMtfSetup?.bullishCount || 0) >= 2)
  );
  const ema9Ref = indicators?.ema9 ?? indicators?.ma9 ?? ema20;
  const nearEma9OrVwap = (ema9Ref && Math.abs(candle.close - ema9Ref) <= 1.8) || (vwap && Math.abs(candle.close - vwap) <= 2.0);
  if (isSupplyDominant && vwap && candle.close < vwap && (!ema20 || candle.close <= ema20 + 0.5) && (structuralBreak === 'CONFIRMED_BREAKDOWN' || (nearEma9OrVwap && !candle.isGreen))) {
    return {
      type: 'BREAKOUT_RETEST',
      label: '🔥 CUNG ĐÈ PHÁ NỀN / TIẾP DIỄN (Flow + Cung cầu đa khung)',
      quality: 'HIGH',
      description: sdMtfSetup?.summaryText || 'Cung chủ động đè giá dưới VWAP/EMA, xác nhận nối sóng giảm',
    };
  }
  if (isDemandDominant && vwap && candle.close > vwap && (!ema20 || candle.close >= ema20 - 0.5) && (structuralBreak === 'CONFIRMED_BREAKOUT' || (nearEma9OrVwap && candle.isGreen))) {
    return {
      type: 'BREAKOUT_RETEST',
      label: '🔥 CẦU ĐẨY PHÁ CẢN / TIẾP DIỄN (Flow + Cung cầu đa khung)',
      quality: 'HIGH',
      description: sdMtfSetup?.summaryText || 'Cầu chủ động đẩy giá trên VWAP/EMA, xác nhận nối sóng tăng',
    };
  }

  // 1. FAILED BREAKOUT (Cực kỳ giá trị trên VN30F do lái hay vẽ bẫy quét SL)
  if (structuralBreak === 'FAILED_BREAKOUT_BEARISH' && !isLong) {
    return {
      type: 'FAILED_BREAKOUT',
      label: '⚡ FAILED BREAKOUT (Bẫy vượt đỉnh xả ngược)',
      quality: 'HIGH',
      description: 'Giá vượt đỉnh/VAH ảo nhưng bị đạp ngược ngay lập tức, khối ngoại hoặc lái xả hàng',
    };
  }

  if (flowData && flowData.absorption && flowData.absorption.detected) {
    const isBottomAbs = flowData.absorption.type === 'BOTTOM_ABSORPTION' || flowData.absorption.detected === 'SELL_ABSORPTION' || flowData.absorption.detected === 'SELL_ABSORPTION_CANDIDATE';
    const isTopAbs = flowData.absorption.type === 'TOP_ABSORPTION' || flowData.absorption.detected === 'BUY_ABSORPTION' || flowData.absorption.detected === 'BUY_ABSORPTION_CANDIDATE';
    if (isLong && isBottomAbs) {
      return {
        type: 'FAILED_BREAKOUT',
        label: '⚡ SPRING / FAILED BREAKDOWN (Quét đáy gom hàng)',
        quality: 'HIGH',
        description: 'Giá nhúng thủng hỗ trợ nhưng bị tay to hấp thụ toàn bộ cung và rút chân',
      };
    }
    if (!isLong && isTopAbs) {
      return {
        type: 'FAILED_BREAKOUT',
        label: '⚡ UPTHRUST / FAILED BREAKOUT (Quét đỉnh xả hàng)',
        quality: 'HIGH',
        description: 'Giá rướn vượt đỉnh nhưng gặp lệnh bán đối ứng chặn đứng hoàn toàn',
      };
    }
  }

  // 2. BREAKOUT & RETEST
  if (currentZone === 'AT_SUPPORT' && isLong && waveStructure === 'HIGHER_HIGHS_HIGHER_LOWS') {
    return {
      type: 'BREAKOUT_RETEST',
      label: '🎯 BREAKOUT & RETEST (Test thành công hỗ trợ mới)',
      quality: 'HIGH',
      description: 'Giá vượt kháng cự cũ, quay lại kiểm định thành công và bật tăng tiếp',
    };
  }
  if (currentZone === 'AT_RESISTANCE' && !isLong && waveStructure === 'LOWER_HIGHS_LOWER_LOWS') {
    return {
      type: 'BREAKOUT_RETEST',
      label: '🎯 BREAKDOWN & RETEST (Test thành công cản mới)',
      quality: 'HIGH',
      description: 'Giá thủng hỗ trợ cũ, hồi lên test lại cản và bị ép bán tiếp',
    };
  }

  // 3. TREND CONTINUATION (Hồi về VWAP / EMA20 trong xu hướng mạnh)
  if (vwap && ema20) {
    const nearVWAP = Math.abs(candle.close - vwap) <= 1.5;
    const nearEMA20 = Math.abs(candle.close - ema20) <= 1.2;

    if (isLong && waveStructure === 'HIGHER_HIGHS_HIGHER_LOWS' && (nearVWAP || nearEMA20) && candle.close >= vwap) {
      return {
        type: 'TREND_CONTINUATION',
        label: '🌊 TREND CONTINUATION (Hồi về VWAP/EMA20 bật tiếp)',
        quality: 'HIGH',
        description: 'Xu hướng tăng rõ ràng (Nâng đỉnh nâng đáy), giá retest VWAP/EMA20 an toàn',
      };
    }
    if (!isLong && waveStructure === 'LOWER_HIGHS_LOWER_LOWS' && (nearVWAP || nearEMA20) && candle.close <= vwap) {
      return {
        type: 'TREND_CONTINUATION',
        label: '🌊 TREND CONTINUATION (Hồi về VWAP/EMA20 dội xuống)',
        quality: 'HIGH',
        description: 'Xu hướng giảm rõ ràng (Hạ đỉnh hạ đáy), giá hồi chạm cản VWAP/EMA20 bị ép bán',
      };
    }
  }

  // 4. RANGE REVERSAL (Đánh trong biên đi ngang — đọc cung cầu ngay từ 09:05 khi có đồng thuận RSI/VWAP)
  const rsiRev = indicators?.rsiAnalysis?.curRSI ?? indicators?.rsiAnalysis?.value ?? 50;
  const matureTime = !candle.time || candle.time >= '09:05';
  if (matureTime && currentZone === 'AT_SUPPORT' && isLong && (rsiRev <= 42 || (vwap && candle.close >= vwap - 1.5))) {
    return {
      type: 'RANGE_REVERSAL',
      label: '↔️ RANGE REVERSAL (Bật lại từ biên dưới hộp)',
      quality: 'NORMAL',
      description: 'Thị trường sideway, giá chạm cận dưới hỗ trợ/VAL có phản ứng gom',
    };
  }
  if (matureTime && currentZone === 'AT_RESISTANCE' && !isLong && (rsiRev >= 58 || (vwap && candle.close <= vwap + 1.5))) {
    return {
      type: 'RANGE_REVERSAL',
      label: '↔️ RANGE REVERSAL (Dội lại từ biên trên hộp)',
      quality: 'NORMAL',
      description: 'Thị trường sideway, giá chạm cận trên kháng cự/VAH có phản ứng bán',
    };
  }

  return {
    type: 'TREND_FOLLOWING',
    label: '📈 BÁM THEO XUNG LỰC (Trend Following)',
    quality: 'NORMAL',
  };
}

// ─── HYBRID 5-LAYER CONFIDENCE SCORING (0 - 100) ──────────────
/**
 * Chấm điểm toàn diện 5 lớp theo chuẩn Playbook VN30F:
 * Layer 1 (25%): Market Structure (Trend bias, Wave structure, Multi-TF alignment)
 * Layer 2 (15%): Key Levels (VWAP, POC, VAH, VAL, Support/Resistance distance)
 * Layer 3 (25%): Price Action & Order Flow (VSA patterns, Delta/CVD, Absorption, Sweep)
 * Layer 4 (15%): Relative Volume Quality (Dynamic thresholds, Vol MA ratio)
 * Layer 5 (20%): Context & 7 Pillar Stocks (Session gold hours, Basis, Foreign, 7 Trụ)
 */
function calculateConfidence(params) {
  const {
    candle,
    allCandles = [],
    direction,            // 'LONG' or 'SHORT'
    indicators,           // { ma9, ma26, ma20, ma50, bb, ma9_26Analysis, macdAnalysis, rsiAnalysis }
    vsaPatterns = [],
    marketContext,
    volumeThresholds,
    volRatio = null,      // Tỷ lệ Vol nến so với Vol MA20
    marketStructureData,  // Từ marketStructure.buildPriceMap()
    flowData,             // Từ flowEngine.analyzeFlow() + detectAbsorption()
    pillarAnalysis,       // Từ pillarMonitor.analyzePillars()
    setupInfo,            // Từ detectPlaybookSetup()
    dominanceResult = null, // MỚI: Từ dominanceClassifier.classifyDominance()
    predictiveSignal = null,// MỚI: Từ predictiveEntry.analyzePredictiveEntry()
    breakoutAuth = null,    // MỚI: Từ breakoutAuthenticityEngine.evaluateBreakoutAuthenticity()
  } = params;

  let score = 0;
  const reasons = [];
  const warnings = [];
  const isLong = direction === 'LONG';
  const isStopHuntReclaim = Boolean(breakoutAuth?.counterStrikeSignal && breakoutAuth.counterStrikeSignal.direction === direction);

  // ═════════════════════════════════════════════════════════════
  // LỚP 0: ĐỘ ĐỒNG THUẬN THỊ TRƯỜNG, LINH ĐỘNG CỤM ĐỈNH/ĐÁY & CHỐNG ĐU CAO TRÀO
  // (Thị trường VN đặc trưng đánh lỏng vol: KHÔNG cấm cứng gây trống lệnh;
  //  chỉ điều chỉnh điểm mềm linh động + neo SL ngoài cụm Đỉnh 1-2 / Đáy 1-2 + thưởng lớn khi Săn Hậu Quét SL!)
  // ═════════════════════════════════════════════════════════════
  let layer0HardBlock = null;
  const rwScore = flowData?.rollingWave || null;
  const liveFlowScore = flowData?.liveOrderFlow || null;
  const isImpulseThrust = setupInfo?.type === 'IMPULSE_THRUST_1800';
  const isPredictiveReversalSetup = Boolean(
    predictiveSignal &&
    predictiveSignal.direction === direction &&
    ['SPRING', 'UPTHRUST', 'EXHAUSTION'].includes(predictiveSignal.type)
  );

  // User Rule #3 & #6: Cấm đánh ngược sóng khi lực cầu/cung tích lũy 15–25p đang áp đảo & đây chỉ là nhịp nghỉ vol thấp!
  if (!isLong && rwScore?.isBullishRestPullback) {
    layer0HardBlock = `🚫 CẤM SHORT NHỊP NGHỈ CẦU MẠNH: Lực cầu tích lũy 15–25p (${rwScore.ratio15}x, +${rwScore.netMove15}đ) & khớp lệnh vẫn áp đảo — cây giảm chỉ là nhịp nghỉ vol thấp!`;
  } else if (isLong && rwScore?.isBearishRestPullback) {
    layer0HardBlock = `🚫 CẤM LONG NHỊP HỒI YẾU TRONG SÓNG XẢ: Lực cung tích lũy 15–25p (${rwScore.ratio15}x, ${rwScore.netMove15}đ) đang đè mạnh — nhịp hồi chưa có cầu thật!`;
  }

  // User Rule #1: Chặn mở lệnh / phá biên Sideway khi Vol nến 1p < 800 HĐ (áp dụng cho cả STOP_HUNT_RECLAIM trong vùng nhiễu Sideway!)
  if (!layer0HardBlock && !isPredictiveReversalSetup) {
    const swGate = evaluateSidewayVolumeGate({
      candle,
      allCandles,
      direction,
      marketStructureData,
      dominanceResult,
      flowData,
      setupInfo,
    });
    if (!swGate.allowed) {
      layer0HardBlock = swGate.reason;
    }
  }

  // User Rule #4: Chặn Long đỉnh cao trào mua (1678) / Short đáy cao trào bán (1654) & đuổi quá xa EMA20/VWAP
  if (!layer0HardBlock && !isPredictiveReversalSetup) {
    const climaxGate = evaluateClimaxAndExtensionGuard({
      candle,
      allCandles,
      direction,
      marketStructureData,
      indicators,
      timeframe: '1M',
    });
    if (!climaxGate.allowed) {
      layer0HardBlock = climaxGate.reason;
    }
  }

  if (isStopHuntReclaim) {
    score += 18;
    reasons.push(`🎯 ${breakoutAuth.counterStrikeSignal.label}`);
  } else if (breakoutAuth?.trapDirectionBlocked === direction) {
    // Điều chỉnh mềm (-8đ) thay vì cấm cứng, để nếu toàn bộ cấu trúc & cung cầu cực mạnh vẫn vào được lệnh linh động
    const evText = (breakoutAuth.evidence || []).slice(0, 1).join('; ');
    score -= 8;
    warnings.push(`⚠️ Cảnh giác phá vỡ thiếu đồng thuận (${breakoutAuth.verdict}): ${evText || 'Kiểm tra lực cung cầu'}`);
  } else if (breakoutAuth?.inducementAlert && breakoutAuth.inducementAlert.forDirection === direction) {
    // KHÔNG cấm mở lệnh ở Đỉnh 2 / Đáy 2! Vẫn cho vào lệnh khi đủ điểm và tự động neo SL an toàn ngoài Đỉnh 1 / Đáy 1
    reasons.push(`🛡️ Đã neo SL an toàn ngoài cực trị cụm (${breakoutAuth.inducementAlert.safeSlAnchor}) chống quét râu`);
  }

  // Cộng hưởng mềm từ bộ nhớ AI Học Backtest Biểu Đồ mỗi tối 22h-23h (tối đa -3đ đến +5đ, OI/SmartMoney chỉ tham khảo ±2đ, tuyệt đối không cấm lệnh!)
  const nightlyMem = _getNightlyChartMemory();
  if (nightlyMem && setupInfo?.type) {
    const setupDelta = Number(nightlyMem.setupConfidenceOverlay?.[setupInfo.type] || 0);
    if (setupDelta !== 0) {
      const clampedDelta = Math.max(-3, Math.min(5, setupDelta));
      score += clampedDelta;
      if (clampedDelta > 0) {
        reasons.push(`🧠 AI Backtest Memory: Setup ${setupInfo.type} đang hiệu quả tốt (+${clampedDelta}đ)`);
      }
    }
    const smBias = nightlyMem.smartMoneyReference?.referenceBias;
    if ((isLong && smBias === 'LEAN_LONG') || (!isLong && smBias === 'LEAN_SHORT')) {
      score += 2; // Chỉ tham khảo nhẹ +2đ khi cùng chiều biểu đồ, không bao giờ trừ/chặn khi ngược chiều!
    }
  }

  // 1. Dominance Classifier (Trend Day Lock)
  if (dominanceResult) {
    const dirCheck = dominanceClassifier.isDirectionAllowed ? dominanceClassifier.isDirectionAllowed(direction) : null;
    if (dirCheck && !dirCheck.allowed) {
      layer0HardBlock = dirCheck.reason;
    }
  }

  // 2. Chống đu lệnh cao trào (Anti-Climax Chasing)
  if (volRatio && volRatio > 2.5) {
    layer0HardBlock = `🚫 ANTI-CLIMAX: Vol nến ${(volRatio * 100).toFixed(0)}% MA20 (>250%) — CẤM ĐU LỆNH CAO TRÀO! Smart Money đã phân phối/gom xong, đu theo làm thanh khoản!`;
  }

  // Thưởng điểm nếu có tín hiệu Đón đầu (Predictive Signal) cùng chiều (CHỈ thưởng mạnh khi thuận xu hướng 5M hoặc có phân kỳ)
  if (predictiveSignal && predictiveSignal.direction === direction) {
    const mtf5 = indicators?.mtfContext?.trend5m;
    const isPredAligned = !mtf5 || mtf5 === 'NEUTRAL' || (isLong && mtf5 === 'BULL') || (!isLong && mtf5 === 'BEAR');
    score += isPredAligned ? 12 : 4;
    reasons.push(`🎯 Tín hiệu ĐÓN ĐẦU: ${predictiveSignal.description}`);
  }

  // ═════════════════════════════════════════════════════════════
  // LỚP 1: CẤU TRÚC THỊ TRƯỜNG (MARKET STRUCTURE) — TỐI ĐA 30 ĐIỂM
  // ═════════════════════════════════════════════════════════════
  let layer1Score = 0;
  const isEarlyDominance = setupInfo?.type === 'EARLY_DOMINANCE';
  const isPredictiveReversal = predictiveSignal && (predictiveSignal.type === 'SPRING' || predictiveSignal.type === 'UPTHRUST' || predictiveSignal.type === 'EXHAUSTION');

  if (isEarlyDominance) {
    layer1Score += 14;
    reasons.push(`⚡ ${setupInfo.label}`);
  }

  if (marketStructureData) {
    const { waveStructure, trendBias, swingPattern } = marketStructureData;

    // A. Sóng & Mẫu hình Đỉnh/Đáy (HH/HL, LH/LL, 2 Đỉnh/2 Đáy, Đỉnh sau thấp hơn, Đáy sau cao hơn)
    if (swingPattern && swingPattern.direction === direction) {
      layer1Score += 15;
      reasons.push(`Mẫu hình: ${swingPattern.label}`);
    } else if (isLong && waveStructure === 'HIGHER_HIGHS_HIGHER_LOWS') {
      layer1Score += 13;
      reasons.push('Cấu trúc sóng: HH/HL (Nâng đỉnh - Nâng đáy)');
    } else if (!isLong && waveStructure === 'LOWER_HIGHS_LOWER_LOWS') {
      layer1Score += 13;
      reasons.push('Cấu trúc sóng: LH/LL (Hạ đỉnh - Hạ đáy)');
    } else if (waveStructure === 'NEUTRAL') {
      layer1Score += 7;
      reasons.push('Cấu trúc tích lũy biên (Sideway)');
    } else if (isPredictiveReversal && predictiveSignal.direction === direction) {
      layer1Score += 9;
      reasons.push(`Đón đầu đảo chiều (${predictiveSignal.type})`);
    } else {
      layer1Score -= (setupInfo?.type === 'FIBO_ZONE' || setupInfo?.type?.startsWith('SWING_')) ? 2 : 6;
      warnings.push(`Ngược cấu trúc sóng (${waveStructure})`);
    }

    // B. Setup Pullback / Fibo thuận xu hướng (đã qua kiểm định EMA/VWAP/RSI/MACD)
    if (setupInfo?.type === 'TREND_PULLBACK' || setupInfo?.type === 'FIBO_ZONE') {
      layer1Score += (setupInfo.type === 'TREND_PULLBACK' ? 12 : 6);
    }

    // C. Xu hướng tổng thể (trendBias)
    if (isLong && (trendBias === 'BULLISH' || trendBias === 'MILD_BULLISH')) {
      layer1Score += 10;
      reasons.push(`Trend Bias: Thuận chiều TĂNG (${trendBias})`);
    } else if (!isLong && (trendBias === 'BEARISH' || trendBias === 'MILD_BEARISH')) {
      layer1Score += 10;
      reasons.push(`Trend Bias: Thuận chiều GIẢM (${trendBias})`);
    } else if (trendBias === 'NEUTRAL') {
      layer1Score += 5;
    } else {
      layer1Score -= 7;
      warnings.push(`⚠️ Ngược Trend Bias tổng thể (${trendBias})`);
    }
  } else if (indicators && indicators.ma9_26Analysis) {
    const ma = indicators.ma9_26Analysis;
    if (isLong && ma.isUptrend) {
      layer1Score += 18;
      reasons.push('MA9 > MA26 — Cấu trúc Uptrend');
    } else if (!isLong && ma.isDowntrend) {
      layer1Score += 18;
      reasons.push('MA9 < MA26 — Cấu trúc Downtrend');
    } else {
      layer1Score -= 8;
      warnings.push('⚠️ Ngược xu hướng MA ngắn hạn');
    }
  }

  // C. Đồng thuận Đa khung 5M/15M, MACD & RSI (cốt lõi lọc ngược sóng)
  const mtf5m = indicators?.mtfContext?.trend5m;
  const macdInd = indicators?.macdAnalysis;
  const rsiInd = indicators?.rsiAnalysis;
  const rsiScoreVal = rsiInd?.curRSI ?? rsiInd?.value ?? (rsiInd?.val !== undefined ? Number(rsiInd.val) : null);
  const rsiSlopeUp = rsiInd ? (rsiInd.isSlopeUp !== undefined ? rsiInd.isSlopeUp : (rsiInd.slope > 0)) : null;

  if (mtf5m && mtf5m !== 'NEUTRAL') {
    if ((isLong && mtf5m === 'BULL') || (!isLong && mtf5m === 'BEAR')) {
      layer1Score += 7;
      reasons.push(`Đa khung 5M đồng thuận ${mtf5m}`);
    } else {
      const hasDivConfirm = isLong
        ? (macdInd?.hasBullishDiv || (rsiScoreVal !== null && rsiScoreVal <= 34 && rsiSlopeUp))
        : (macdInd?.hasBearishDiv || (rsiScoreVal !== null && rsiScoreVal >= 66 && rsiSlopeUp === false));
      if (hasDivConfirm || isEarlyDominance) {
        layer1Score += isEarlyDominance ? 1 : 2;
        reasons.push(isEarlyDominance ? `Đánh sớm gốc sóng trước khi 5M (${mtf5m}) kịp đảo` : `Phân kỳ đảo chiều xác nhận ngược 5M`);
      } else {
        layer1Score -= (isPredictiveReversal ? 8 : 9);
        warnings.push(`⚠️ Ngược xu hướng 5M (${mtf5m}) chưa có phân kỳ`);
      }
    }
  }

  if (macdInd) {
    const macdCur = macdInd.curM?.macd ?? macdInd.macd;
    const macdSig = macdInd.curM?.signal ?? macdInd.signal;
    const macdRising = macdInd.isSlopeUp ?? macdInd.histGrowing;
    if (Number.isFinite(macdCur) && Number.isFinite(macdSig)) {
      if ((isLong && macdCur >= macdSig && macdRising) || (!isLong && macdCur <= macdSig && !macdRising)) {
        layer1Score += 5;
        reasons.push(`MACD đồng thuận ${direction}`);
      } else if ((isLong && macdCur >= macdSig) || (!isLong && macdCur <= macdSig)) {
        layer1Score += 3;
      } else if ((isLong && macdCur < macdSig && !macdRising && !macdInd.hasBullishDiv) ||
                 (!isLong && macdCur > macdSig && macdRising && !macdInd.hasBearishDiv)) {
        layer1Score -= 5;
      }
    }
  }

  if (rsiScoreVal !== null && !Number.isNaN(rsiScoreVal)) {
    if (isLong && rsiScoreVal >= 45 && rsiScoreVal <= 69 && rsiSlopeUp !== false) {
      layer1Score += 4;
    } else if (!isLong && rsiScoreVal <= 55 && rsiScoreVal >= 31 && rsiSlopeUp !== true) {
      layer1Score += 4;
    }
  }

  score += Math.max(0, Math.min(32, layer1Score));

  // ═════════════════════════════════════════════════════════════
  // LỚP 2: VÙNG GIÁ QUAN TRỌNG (KEY LEVELS & VWAP) — TỐI ĐA 15 ĐIỂM
  // ═════════════════════════════════════════════════════════════
  let layer2Score = 0;
  if (marketStructureData) {
    const { vwap, poc, vah, val, currentZone } = marketStructureData;
    const price = candle.close;

    // A. Vị trí so với VWAP (Neo giá tổ chức)
    if (vwap) {
      if (isLong && price >= vwap) {
        layer2Score += 9;
        reasons.push(`Giá ${price.toFixed(1)} nằm TRÊN VWAP (${vwap.toFixed(1)}) — Phe Mua kiểm soát sân chơi`);
      } else if (!isLong && price <= vwap) {
        layer2Score += 9;
        reasons.push(`Giá ${price.toFixed(1)} nằm DƯỚI VWAP (${vwap.toFixed(1)}) — Phe Bán kiểm soát sân chơi`);
      } else if (isPredictiveReversal && predictiveSignal.direction === direction) {
        layer2Score += 4;
      } else {
        layer2Score -= 5;
        warnings.push(`⚠️ Mở lệnh ngược phía VWAP (${vwap.toFixed(1)})`);
      }
    }

  // B. Vị trí so với Volume Profile, Fibo & Key Levels
  if (marketStructureData) {
    const supportPrice = marketStructureData.nearestSupport?.price ?? marketStructureData.val ?? marketStructureData.todayRange?.low;
    const resistPrice = marketStructureData.nearestResistance?.price ?? marketStructureData.vah ?? marketStructureData.todayRange?.high;
    const isConfirmedBreakdown = marketStructureData.structuralBreak === 'CONFIRMED_BREAKDOWN';
    const isConfirmedBreakout = marketStructureData.structuralBreak === 'CONFIRMED_BREAKOUT';
    const distSup = supportPrice ? Math.abs(candle.close - supportPrice) : 999;
    const distRes = resistPrice ? Math.abs(candle.close - resistPrice) : 999;
    const isStructuredContinuation = ['TREND_PULLBACK', 'EARLY_DOMINANCE', 'TREND_CONTINUATION', 'BREAKOUT_RETEST', 'IMPULSE_THRUST_1800'].includes(setupInfo?.type) ||
      Boolean(setupInfo?.type?.startsWith('SWING_'));

    if (isLong && (currentZone === 'AT_SUPPORT' || isConfirmedBreakout || setupInfo?.type === 'FIBO_ZONE' || setupInfo?.type === 'TREND_CONTINUATION' || (isPredictiveReversal && predictiveSignal.type === 'SPRING'))) {
      layer2Score += 8;
      reasons.push(isConfirmedBreakout
        ? `Phá cản cấu trúc xác nhận (Breakout @ ${candle.close.toFixed(1)})`
        : `Vị thế thuận vùng cấu trúc/Fibo/Hỗ trợ (${supportPrice ? supportPrice.toFixed(1) : 'VAL'})`);
    } else if (!isLong && (currentZone === 'AT_RESISTANCE' || isConfirmedBreakdown || setupInfo?.type === 'FIBO_ZONE' || setupInfo?.type === 'TREND_CONTINUATION' || (isPredictiveReversal && predictiveSignal.type === 'UPTHRUST'))) {
      layer2Score += 8;
      reasons.push(isConfirmedBreakdown
        ? `Phá đáy/nền cấu trúc xác nhận (Breakdown @ ${candle.close.toFixed(1)})`
        : `Vị thế thuận vùng cấu trúc/Fibo/Kháng cự (${resistPrice ? resistPrice.toFixed(1) : 'VAH'})`);
    } else if (isLong && !isConfirmedBreakout && (currentZone === 'AT_RESISTANCE' || distRes <= 1.5)) {
      if (distRes <= 1.3 && !isStructuredContinuation) {
        layer2Score -= 8;
        warnings.push(`🚨 Mở LONG ngay sát Cản (${resistPrice ? resistPrice.toFixed(1) : 'Đỉnh'}) — Dễ dính cản dội lại!`);
      } else {
        layer2Score -= 4;
        warnings.push(`⚠️ Gần vùng cản ngắn hạn (${resistPrice ? resistPrice.toFixed(1) : 'Đỉnh'})`);
      }
    } else if (!isLong && !isConfirmedBreakdown && (currentZone === 'AT_SUPPORT' || distSup <= 1.5)) {
      if (distSup <= 1.3 && !isStructuredContinuation) {
        layer2Score -= 8;
        warnings.push(`🚨 Mở SHORT ngay sát Hỗ trợ (${supportPrice ? supportPrice.toFixed(1) : 'Đáy'}) — Dễ dính hỗ trợ bật lên!`);
      } else {
        layer2Score -= 4;
        warnings.push(`⚠️ Gần vùng hỗ trợ ngắn hạn (${supportPrice ? supportPrice.toFixed(1) : 'Đáy'})`);
      }
    } else {
      layer2Score += 5;
    }
  }
  }
  score += Math.max(0, Math.min(18, layer2Score));

  // ═════════════════════════════════════════════════════════════
  // LỚP 3: HÀNH ĐỘNG GIÁ & DÒNG LỆNH (PA & FLOW) — TỐI ĐA 25 ĐIỂM
  // ═════════════════════════════════════════════════════════════
  let layer3Score = 0;

  // A. VSA Candlestick Patterns
  if (vsaPatterns && vsaPatterns.length > 0) {
    const matching = vsaPatterns.filter(p => p.direction === direction);
    const trap = vsaPatterns.filter(p => p.direction === direction && p.isTrap);
    const opposite = vsaPatterns.filter(p => p.direction !== direction && !p.isTrap);

    for (const p of matching) {
      if (p.isTrap) {
        layer3Score -= 12;
        warnings.push(`🚨 ${p.name}: ${p.description}`);
      } else if (p.volQuality === 'OPTIMAL' || p.volQuality === 'STRONG') {
        layer3Score += 10;
        reasons.push(`${p.emoji} ${p.name}: ${p.description}`);
      } else {
        layer3Score += 5;
        reasons.push(`${p.emoji} ${p.name}: ${p.description}`);
      }
    }

    for (const p of opposite) {
      layer3Score -= 8;
      warnings.push(`⚠️ Mẫu hình nến ngược chiều: ${p.name}`);
    }
  }

  // B. Flow Engine (Delta / CVD / Absorption / Multi-TF Supply-Demand 1p-3p-5p-15p)
  const isFlowDeltaBull = Boolean(flowData?.delta && (flowData.delta.trend === 'BULLISH' || flowData.delta.trend === 'POSITIVE'));
  const isFlowDeltaBear = Boolean(flowData?.delta && (flowData.delta.trend === 'BEARISH' || flowData.delta.trend === 'NEGATIVE'));
  const isFlowBottomAbs = Boolean(flowData?.absorption?.detected && (
    flowData.absorption.type === 'BOTTOM_ABSORPTION' ||
    flowData.absorption.detected === 'SELL_ABSORPTION' ||
    flowData.absorption.detected === 'SELL_ABSORPTION_CANDIDATE'
  ));
  const isFlowTopAbs = Boolean(flowData?.absorption?.detected && (
    flowData.absorption.type === 'TOP_ABSORPTION' ||
    flowData.absorption.detected === 'BUY_ABSORPTION' ||
    flowData.absorption.detected === 'BUY_ABSORPTION_CANDIDATE'
  ));
  const sdMtf = flowData?.supplyDemandMTF || null;
  const isMtfDemand = Boolean(sdMtf && (sdMtf.consensus === 'BULLISH' || ((sdMtf.bullishCount || 0) >= 2 && (sdMtf.bearishCount || 0) === 0)));
  const isMtfSupply = Boolean(sdMtf && (sdMtf.consensus === 'BEARISH' || ((sdMtf.bearishCount || 0) >= 2 && (sdMtf.bullishCount || 0) === 0)));

  if (flowData) {
    const { delta } = flowData;

    // Delta & CVD (hỗ trợ cả POSITIVE/NEGATIVE từ flowEngine lẫn BULLISH/BEARISH)
    if (delta) {
      if (isLong && isFlowDeltaBull) {
        layer3Score += 8;
        reasons.push('Dòng lệnh Flow: Cầu mua chủ động áp đảo');
      } else if (!isLong && isFlowDeltaBear) {
        layer3Score += 8;
        reasons.push('Dòng lệnh Flow: Cung bán chủ động áp đảo');
      } else if ((isLong && isFlowDeltaBear) || (!isLong && isFlowDeltaBull)) {
        layer3Score -= 5;
        warnings.push(`⚠️ Delta dòng lệnh đang đi ngược chiều tín hiệu (${delta.trend})`);
      }
    }

    // Multi-timeframe Supply & Demand (1p, 3p, 5p, 15p)
    if (isLong && isMtfDemand) {
      layer3Score += 5;
      reasons.push(sdMtf.summaryText || 'Cung cầu đa khung (1p-15p): Cầu đỡ & đẩy giá');
    } else if (!isLong && isMtfSupply) {
      layer3Score += 5;
      reasons.push(sdMtf.summaryText || 'Cung cầu đa khung (1p-15p): Cung đè & ép giá');
    } else if ((isLong && sdMtf?.consensus === 'BEARISH') || (!isLong && sdMtf?.consensus === 'BULLISH')) {
      layer3Score -= 4;
      warnings.push(`⚠️ Cung cầu đa khung đang nghiêng ngược chiều (${sdMtf.consensus})`);
    }

    // Absorption (Hấp thụ đáy / đỉnh)
    if (isLong && isFlowBottomAbs) {
      layer3Score += 7;
      reasons.push('⚡ Tín hiệu HẤP THỤ ĐÁY: Tay to nuốt sạch lệnh bán hoảng loạn');
    } else if (!isLong && isFlowTopAbs) {
      layer3Score += 7;
      reasons.push('⚡ Tín hiệu HẤP THỤ ĐỈNH: Tay to chặn xả dập tắt lực mua');
    }
  }

  // B2. Xung lực đẩy >= 1,800 HĐ & Biến thiên khớp lệnh SSI trượt 1p/3p + VPS Kê chờ (User Rule #5 & #6)
  if (isImpulseThrust) {
    layer3Score += 12;
    reasons.push(`🚀 ${setupInfo.label}`);
  } else if (
    (isLong && rwScore?.bullishPullbackResumeNow) ||
    (!isLong && rwScore?.bearishPullbackResumeNow)
  ) {
    layer3Score += 10;
    reasons.push(`🌊 Nhịp nghỉ vol thấp hoàn tất — ${direction} tiếp diễn theo sóng tích lũy 15–25p`);
  }

  if (liveFlowScore?.ssiMetrics) {
    const ssiImp = liveFlowScore.ssiMetrics.ssiImpulse;
    if ((isLong && ssiImp === 'DEMAND_SURGING') || (!isLong && ssiImp === 'SUPPLY_SURGING')) {
      layer3Score += 8;
      reasons.push(`🔥 SSI Delta 1p/3p tăng tốc cùng chiều (${liveFlowScore.ssiMetrics.longPct}%L / ${liveFlowScore.ssiMetrics.shortPct}%S | Δ1p: ${liveFlowScore.ssiMetrics.longPctShift1m >= 0 ? '+' : ''}${liveFlowScore.ssiMetrics.longPctShift1m}%L)`);
    } else if ((isLong && ssiImp === 'SUPPLY_SURGING') || (!isLong && ssiImp === 'DEMAND_SURGING')) {
      layer3Score -= 10;
      warnings.push(`⚠️ SSI Delta 1p/3p đang đi ngược chiều (${liveFlowScore.ssiMetrics.longPct}%L / ${liveFlowScore.ssiMetrics.shortPct}%S | Δ1p: ${liveFlowScore.ssiMetrics.longPctShift1m >= 0 ? '+' : ''}${liveFlowScore.ssiMetrics.longPctShift1m}%L)`);
      if (!layer0HardBlock && !isPredictiveReversalSetup) {
        layer0HardBlock = `🚫 SSI Delta 1p–3p đang ${isLong ? 'xả cung' : 'kéo cầu'} ngược chiều tín hiệu (${liveFlowScore.ssiMetrics.longPct}%L / ${liveFlowScore.ssiMetrics.shortPct}%S | Δ1p: ${liveFlowScore.ssiMetrics.longPctShift1m >= 0 ? '+' : ''}${liveFlowScore.ssiMetrics.longPctShift1m}%L) — Đứng ngoài!`;
      }
    }
  }

  if (liveFlowScore?.vpsMetrics) {
    const qBias = liveFlowScore.vpsMetrics.queueBias;
    if ((isLong && qBias === 'BID_SUPPORT_QUEUED') || (!isLong && qBias === 'ASK_PRESSURE_QUEUED')) {
      layer3Score += 4;
      reasons.push(`📥 VPS Kê chờ ủng hộ ${direction} (${liveFlowScore.vpsMetrics.bidPct}%L / ${liveFlowScore.vpsMetrics.askPct}%S)`);
    } else if (
      (!isLong && liveFlowScore.vpsMetrics.bidPct >= 62) ||
      (isLong && liveFlowScore.vpsMetrics.askPct >= 62)
    ) {
      layer3Score -= 6;
      warnings.push(`⚠️ VPS Tường kê ngược chiều rất dày (${liveFlowScore.vpsMetrics.bidPct}%L / ${liveFlowScore.vpsMetrics.askPct}%S)`);
    }
  }

  // C. Lịch sử hồi phục / thân nến đẩy
  if (candle.body >= 0.5) {
    if (candle.isGreen && candle.upperWick <= candle.body * 0.65 && isLong) {
      layer3Score += candle.body >= 1.2 ? 8 : 6;
      reasons.push(`Nến đẩy tăng ${candle.body.toFixed(1)}đ, lực cầu dứt khoát`);
    } else if (!candle.isGreen && candle.lowerWick <= candle.body * 0.65 && !isLong) {
      layer3Score += candle.body >= 1.2 ? 8 : 6;
      reasons.push(`Nến đẩy giảm ${candle.body.toFixed(1)}đ, lực bán dứt khoát`);
    }
  }
  score += Math.max(0, Math.min(25, layer3Score));

  // ═════════════════════════════════════════════════════════════
  // LỚP 4: KHỐI LƯỢNG TƯƠNG ĐỐI (RELATIVE VOLUME) — TỐI ĐA 15 ĐIỂM
  // ═════════════════════════════════════════════════════════════
  let layer4Score = 0;
  const vol = candle.volume;
  const vt = volumeThresholds || { min: 2000, max: 2800, fomo: 2800, climax: 3200, trap: 1200 };

  // Ưu tiên tỷ lệ Vol Ratio nếu có (V11.2.1: hiệu chỉnh cho VN30F1M thanh khoản thực tế lỏng hơn)
  if (volRatio !== null && volRatio !== undefined) {
    if (volRatio >= 0.95 && volRatio <= 2.3) {
      layer4Score += 15;
      reasons.push(`Vol tương đối đạt chuẩn: ${(volRatio * 100).toFixed(0)}% MA20 Vol — Dòng tiền đẩy thực`);
    } else if (volRatio >= 0.65 && volRatio < 0.95) {
      layer4Score += 11;
      reasons.push(`Vol ổn định (${(volRatio * 100).toFixed(0)}% MA20 Vol)`);
    } else if (volRatio > 2.3 && volRatio <= 3.0) {
      layer4Score += 9;
      warnings.push(`Vol tăng đột biến ${(volRatio * 100).toFixed(0)}% MA20 Vol — Cẩn trọng FOMO`);
    } else if (volRatio > 3.0) {
      layer4Score -= 5;
      warnings.push('🚨 Vol Climax quá mức (>300% MA20) — Dễ tạo đỉnh/đáy cao trào!');
    } else if (volRatio < 0.45) {
      layer4Score -= 8;
      warnings.push(`⚠️ Vol quá cạn chỉ ${(volRatio * 100).toFixed(0)}% MA20 — Tránh bẫy thanh khoản thấp`);
    } else {
      layer4Score += 7;
    }
  } else {
    // Ngưỡng dynamic thresholds (linh hoạt cho phiên VN30F vol lỏng)
    if (vol >= vt.min && vol <= vt.max) {
      layer4Score += 15;
      reasons.push(`Vol ${vol.toLocaleString()} HĐ — Vùng chuẩn đẩy giá`);
    } else if (vol > vt.max && vol <= vt.climax) {
      layer4Score += 9;
      warnings.push(`Vol ${vol.toLocaleString()} HĐ — Biên độ lớn, cẩn trọng đuổi giá`);
    } else if (vol >= Math.min(800, vt.trap)) {
      layer4Score += 10;
    } else if (vol < Math.min(500, vt.trap * 0.5)) {
      layer4Score -= 10;
      warnings.push(`🚨 Vol chỉ ${vol.toLocaleString()} HĐ — THANH KHOẢN RẤT THẤP, NGUY CƠ BẪY LÁI!`);
    } else {
      layer4Score += 6;
    }
  }
  score += Math.max(0, Math.min(15, layer4Score));

  // ═════════════════════════════════════════════════════════════
  // LỚP 5: BỐI CẢNH & 7 TRỤ ĐIỀU TIẾT — TỐI ĐA 20 ĐIỂM
  // (10đ Bối cảnh + 10đ Đồng thuận Trụ & Chống Kéo Trụ Ảo)
  // ═════════════════════════════════════════════════════════════
  let layer5Score = 0;

  // A. Khung Giờ & Bối Cảnh Phiên (10đ)
  if (marketContext) {
    if (marketContext.isOptimalTime) {
      layer5Score += 6;
      reasons.push('Khung giờ giao dịch chủ lực (09:00-11:29 / 13:00-14:19) — Đọc cung cầu đi lệnh đều');
    } else if (marketContext.isLateSlowdown) {
      layer5Score -= 3;
      warnings.push('⏳ Sau 14:19 (14:20-14:24): Chậm lại cuối phiên — Chỉ đánh khi cung cầu áp đảo rõ rệt');
    } else if (marketContext.isAfternoonTrapZone) {
      layer5Score -= 2;
      warnings.push('⚠️ Phiên chiều nhạy cảm — Ưu tiên đồng thuận cung cầu');
    } else if (marketContext.shouldMaxProtection) {
      layer5Score -= 15;
      warnings.push('💀 SÁT/TRONG ATC (14h25-14h45): Không mở vị thế mới, ưu tiên quản trị vốn');
    }

    // Basis F1 vs VN30
    if (marketContext.basis) {
      if (isLong && marketContext.basis.isBullish) {
        layer5Score += 4;
        reasons.push(`Basis thuận Long: ${marketContext.basis.text}`);
      } else if (!isLong && marketContext.basis.isBearish) {
        layer5Score += 4;
        reasons.push(`Basis thuận Short: ${marketContext.basis.text}`);
      }
    }
  }

  // B. Giám Sát 7 Mã Trụ: VIC, VPL, VHM, MCH, VCB, GAS, VJC (10đ) — Đánh giá ĐÚNG CHIỀU vị thế (LONG vs SHORT)!
  if (pillarAnalysis) {
    const { consensus, manipulationTrap, manipulationWarnings, divergenceWithF1 } = pillarAnalysis;
    const bCount = Number(pillarAnalysis.bullishCount || 0);
    const rCount = Number(pillarAnalysis.bearishCount || 0);
    const pScore = Number(pillarAnalysis.pillarScore || 0);

    if (isLong && (consensus === 'LONG' || consensus === 'STRONG_LONG')) {
      layer5Score += 10;
      reasons.push(`🏛️ 7 Trụ đồng thuận XANH (${bCount}/7 mã) — Hậu thuẫn Long vững`);
    } else if (!isLong && (consensus === 'SHORT' || consensus === 'STRONG_SHORT')) {
      layer5Score += 10;
      reasons.push(`🏛️ 7 Trụ đồng thuận ĐỎ (${rCount}/7 mã) — Hậu thuẫn Short vững`);
    } else if (isLong && bCount >= 4 && pScore >= 20) {
      layer5Score += 7;
      reasons.push(`🏛️ Đa số trụ nghiêng XANH (${bCount}/7 mã, score +${pScore})`);
    } else if (!isLong && rCount >= 4 && pScore <= -20) {
      layer5Score += 7;
      reasons.push(`🏛️ Đa số trụ nghiêng ĐỎ (${rCount}/7 mã, score ${pScore}) — Hỗ trợ phe Short`);
    } else if (consensus === 'CONFLICT') {
      layer5Score -= 3;
      warnings.push('⚡ Nhóm trụ điều tiết giằng co — Thị trường có hiện tượng giữ con này đạp con kia');
    }

    // Phạt ĐÚNG CHIỀU khi phát hiện bẫy kéo/đạp trụ đơn lẻ:
    // - Kéo thốc 1 trụ xanh giữ chỉ số ảo trong khi đa số trụ đỏ = BẪY DỤ LONG -> CHỈ chặn/phạt LONG, KHÔNG chặn SHORT!
    // - Đạp thốc 1 trụ đỏ ép chỉ số ảo trong khi đa số trụ xanh = BẪY DỤ SHORT -> CHỈ chặn/phạt SHORT, KHÔNG chặn LONG!
    if (manipulationTrap && manipulationTrap.blocksDirection) {
      const blocksThisSide = (isLong && manipulationTrap.blocksDirection === 'LONG') ||
        (!isLong && manipulationTrap.blocksDirection === 'SHORT');
      if (blocksThisSide) {
        layer5Score -= 12;
        if (manipulationTrap.warning) warnings.push(manipulationTrap.warning);
      }
    } else if (Array.isArray(manipulationWarnings) && manipulationWarnings.length > 0) {
      for (const mw of manipulationWarnings.slice(0, 2)) {
        const isLongTrapOnly = /BẪY KÉO TRỤ|F1 muốn Long/i.test(mw);
        const isShortTrapOnly = /BẪY ĐẠP TRỤ|F1 muốn Short/i.test(mw);
        const appliesToSide = isLongTrapOnly ? isLong : (isShortTrapOnly ? !isLong : true);
        if (appliesToSide) {
          layer5Score -= 12;
          warnings.push(mw);
        }
      }
    }

    // Phân kỳ F1 vs 7 mã trụ (kiểm tra chuẩn theo chiều đang xét ngay cả khi pillarAnalysis được gọi ở trạng thái FLAT)
    const effectiveDivergence = (
      (isLong && (divergenceWithF1 === 'BEARISH_DIVERGENCE' || (rCount >= 5 && bCount <= 1))) ||
      (!isLong && (divergenceWithF1 === 'BULLISH_DIVERGENCE' || (bCount >= 5 && rCount <= 1)))
    );
    if (effectiveDivergence) {
      layer5Score -= 15;
      warnings.push(`🚨 CẢNH BÁO BẪY: F1 định ${direction} nhưng ${isLong ? `${rCount}/7 trụ đang ĐỎ` : `${bCount}/7 trụ đang XANH`} ngược chiều!`);
    }
  }

  score += Math.max(0, Math.min(20, layer5Score));

  // ═════════════════════════════════════════════════════════════
  // BỘ LỌC CỨNG (HARD FILTERS) — ĐỦ CƠ SỞ MỚI VÀO LỆNH
  // 1. CẤM BÁN VÀO HỖ TRỢ (Selling into Support) nếu chưa thủng
  // 2. CẤM MUA VÀO KHÁNG CỰ (Buying into Resistance) nếu chưa vượt
  // 3. CẤM SHORT KHI RSI QUÁ BÁN (< 32) HOẶC RƠI QUÁ XA VWAP
  // 4. CẤM LONG KHI RSI QUÁ MUA (> 68) HOẶC RƯỚN QUÁ XA VWAP
  // 5. CẤM MỞ MỚI KHUNG GIỜ NGUY HIỂM 14h00 - 14h25
  // ═════════════════════════════════════════════════════════════
  let hardBlockReason = layer0HardBlock || null;
  const price = candle.close;

  // Trích xuất RSI (tương thích cả curRSI, value, val)
  const rsiVal = indicators?.rsiAnalysis?.curRSI !== undefined
    ? Number(indicators.rsiAnalysis.curRSI)
    : (indicators?.rsiAnalysis?.value !== undefined
      ? Number(indicators.rsiAnalysis.value)
      : (indicators?.rsiAnalysis?.val !== undefined
        ? Number(indicators.rsiAnalysis.val)
        : (indicators?.rsi ? Number(indicators.rsi) : null)));

  // HARD BLOCK 1: HỖ TRỢ / KHÁNG CỰ & CẤU TRÚC PHÁ VỠ
  if (marketStructureData) {
    const supportPrice = marketStructureData.nearestSupport?.price ?? marketStructureData.val ?? marketStructureData.todayRange?.low;
    const resistPrice = marketStructureData.nearestResistance?.price ?? marketStructureData.vah ?? marketStructureData.todayRange?.high;
    const isBreakdown = marketStructureData.structuralBreak === 'CONFIRMED_BREAKDOWN';
    const isBreakout = marketStructureData.structuralBreak === 'CONFIRMED_BREAKOUT';
    const isStructuredTrendSetup = [
      'TREND_PULLBACK',
      'EARLY_DOMINANCE',
      'TREND_CONTINUATION',
      'BREAKOUT_RETEST',
      'FAILED_BREAKOUT',
    ].includes(setupInfo?.type) || Boolean(setupInfo?.type?.startsWith('SWING_'));
    const isAlignedBearDominance = !isLong && (
      dominanceResult?.dayType === 'STRONG_BEAR' ||
      (indicators?.mtfContext?.trend5m === 'BEAR' && marketStructureData.vwap && price <= marketStructureData.vwap - 1.5)
    );
    const isAlignedBullDominance = isLong && (
      dominanceResult?.dayType === 'STRONG_BULL' ||
      (indicators?.mtfContext?.trend5m === 'BULL' && marketStructureData.vwap && price >= marketStructureData.vwap + 1.5)
    );

    // A. Chặn SHORT ngay sát hỗ trợ tĩnh khi CHƯA thủng nền; nhưng KHÔNG khóa nhầm pha Big Short cung đang đè phá đáy ngày!
    const activeBearSupplyBreak = !isLong &&
      isAlignedBearDominance &&
      (isFlowDeltaBear || isMtfSupply) &&
      !isFlowBottomAbs &&
      (!marketStructureData.ema20 || price <= marketStructureData.ema20) &&
      (rsiVal === null || rsiVal > 30);
    if (!isLong && supportPrice) {
      const distToSupport = price - supportPrice;
      const dayLow = marketStructureData.todayRange?.low;
      const dayLowDist = dayLow ? (price - dayLow) : 99;
      const supportIsJustTodayLow = Number.isFinite(dayLow) && Math.abs(supportPrice - dayLow) <= 0.6;
      const minSupportClearance = (isStructuredTrendSetup && isAlignedBearDominance) ? 1.4 : 2.2;
      const minDayLowClearance = (isStructuredTrendSetup && isAlignedBearDominance)
        ? 1.5
        : (setupInfo?.type === 'TREND_FOLLOWING' ? 2.5 : 2.2);
      const blockedByStaticSupport = distToSupport >= -0.3 && distToSupport <= minSupportClearance && !isBreakdown && !(supportIsJustTodayLow && activeBearSupplyBreak);
      const blockedByDayLow = dayLowDist >= 0 && dayLowDist <= minDayLowClearance && !isBreakdown && !activeBearSupplyBreak;
      if (blockedByStaticSupport || blockedByDayLow) {
        hardBlockReason = `🚨 CẤM MỞ SHORT NGAY SÁT HỖ TRỢ/ĐÁY NGÀY (${Math.min(supportPrice, dayLow || supportPrice).toFixed(1)}) — Giá ${price.toFixed(1)} thiếu dư địa giảm! Vị thế: ĐỨNG NGOÀI QUAN SÁT.`;
      }
    }

    // B. Chặn LONG ngay sát kháng cự tĩnh khi CHƯA vượt cản; nhưng KHÔNG khóa nhầm pha Big Long cầu đang đẩy phá đỉnh ngày!
    const activeBullDemandBreak = isLong &&
      isAlignedBullDominance &&
      (isFlowDeltaBull || isMtfDemand) &&
      !isFlowTopAbs &&
      (!marketStructureData.ema20 || price >= marketStructureData.ema20) &&
      (rsiVal === null || rsiVal < 70);
    if (isLong && resistPrice) {
      const distToResist = resistPrice - price;
      const dayHigh = marketStructureData.todayRange?.high;
      const dayHighDist = dayHigh ? (dayHigh - price) : 99;
      const resistIsJustTodayHigh = Number.isFinite(dayHigh) && Math.abs(resistPrice - dayHigh) <= 0.6;
      const minResistClearance = (isStructuredTrendSetup && isAlignedBullDominance) ? 1.4 : 2.2;
      const minDayHighClearance = (isStructuredTrendSetup && isAlignedBullDominance)
        ? 1.5
        : (setupInfo?.type === 'TREND_FOLLOWING' ? 2.5 : 2.2);
      const blockedByStaticResist = distToResist >= -0.3 && distToResist <= minResistClearance && !isBreakout && !(resistIsJustTodayHigh && activeBullDemandBreak);
      const blockedByDayHigh = dayHighDist >= 0 && dayHighDist <= minDayHighClearance && !isBreakout && !activeBullDemandBreak;
      if (blockedByStaticResist || blockedByDayHigh) {
        hardBlockReason = `🚨 CẤM MỞ LONG NGAY SÁT KHÁNG CỰ/ĐỈNH NGÀY (${Math.max(resistPrice, dayHigh || resistPrice).toFixed(1)}) — Giá ${price.toFixed(1)} thiếu dư địa tăng! Vị thế: ĐỨNG NGOÀI QUAN SÁT.`;
      }
    }

    // C. Vùng dãn quá xa VWAP & Đuổi sóng quá đà khỏi EMA20 (User Rule #4 — chặn Long đỉnh 1678 / Short đáy 1654 không phụ thuộc RSI!)
    if (marketStructureData.ema20 && !isPredictiveReversal) {
      const emaDist = price - marketStructureData.ema20;
      if (isLong && emaDist >= 4.5) {
        hardBlockReason = `⚠️ Giá đã chạy quá xa EMA20 (+${emaDist.toFixed(1)}đ, RSI ${rsiVal?.toFixed(1) || 'N/A'}) — Chờ nhịp hồi về EMA20/Fibo mới LONG!`;
      } else if (!isLong && emaDist <= -4.5) {
        hardBlockReason = `⚠️ Giá đã rơi quá xa EMA20 (-${Math.abs(emaDist).toFixed(1)}đ, RSI ${rsiVal?.toFixed(1) || 'N/A'}) — Chờ nhịp hồi về EMA20/Fibo mới SHORT!`;
      }
    }

    if (marketStructureData.vwap) {
      const vwapDiff = price - marketStructureData.vwap;
      const vwapCap = 8.5;
      if (!isLong && vwapDiff <= -vwapCap && !hardBlockReason && !isPredictiveReversal) {
        hardBlockReason = `⚠️ Giá đã rơi quá xa VWAP (-${Math.abs(vwapDiff).toFixed(1)}đ) — Chờ nhịp hồi mới xét SHORT.`;
      } else if (isLong && vwapDiff >= vwapCap && !hardBlockReason && !isPredictiveReversal) {
        hardBlockReason = `⚠️ Giá đã rướn quá xa VWAP (+${vwapDiff.toFixed(1)}đ) — Chờ nhịp nghỉ mới xét LONG.`;
      }
    }
  }

  // HARD BLOCK 1A: CHẶN ĐUỔI LỆNH LƯNG CHỪNG SÓNG (LATE MID-WAVE CHASE GUARD — V11.2.1 + V14.1 Marubozu Fix)
  // Chặn kịch bản giá đã rơi 6-8đ từ đỉnh 15p (VD 1781 -> 1774.6 hoặc 1756 -> 1747 -> 1750) rồi mới Short giữa lưng chừng!
  if (!hardBlockReason && !isEarlyDominance && !isPredictiveReversal && setupInfo?.type !== 'TREND_PULLBACK' && Array.isArray(allCandles) && allCandles.length >= 6) {
    const recent15 = allCandles.slice(-15);
    const swingHigh15 = Math.max(...recent15.map(c => Number.isFinite(c.high) ? c.high : c.close));
    const swingLow15 = Math.min(...recent15.map(c => Number.isFinite(c.low) ? c.low : c.close));
    const ema9Px = indicators?.ema9 ?? indicators?.ma9 ?? null;
    // Fix BUG-05(c): Không cho phép EMA9 kéo tụt sau nến Marubozu dài vô hiệu hóa LATE_MIDWAVE_CHASE_GUARD!
    const recent3 = recent15.slice(-3);
    const hadRecentMarubozu = recent3.some(c => {
      const openPx = Number.isFinite(c.open) ? c.open : c.close;
      const body = Math.abs(c.close - openPx);
      const sameDir = isLong ? (c.close > openPx) : (c.close < openPx);
      return sameDir && body >= 3.0;
    });
    const pulledBackNearEma9 = !hadRecentMarubozu && ema9Px !== null && Math.abs(price - ema9Px) <= 1.5;

    if (!isLong && (swingHigh15 - price) >= 5.5 && !pulledBackNearEma9) {
      hardBlockReason = `🚫 CHẶN ĐUỔI SHORT LƯNG CHỪNG: Giá ${price.toFixed(1)} đã rơi ${(swingHigh15 - price).toFixed(1)}đ từ đỉnh 15p (${swingHigh15.toFixed(1)}) — Chờ hồi về EMA9/VWAP hoặc pha mới!`;
    } else if (isLong && (price - swingLow15) >= 5.5 && !pulledBackNearEma9) {
      hardBlockReason = `🚫 CHẶN ĐUỔI LONG LƯNG CHỪNG: Giá ${price.toFixed(1)} đã tăng ${(price - swingLow15).toFixed(1)}đ từ đáy 15p (${swingLow15.toFixed(1)}) — Chờ chỉnh về EMA9/VWAP hoặc pha mới!`;
    }
  }

  // HARD BLOCK 1B: CHẶN ĐÁNH NGƯỢC VWAP / EMA TREND / MACD KHI THIẾU PHÂN KỲ XÁC NHẬN
  // V11.2.1: KHÔNG áp đặt chặn trễ EMA50 / 5M lên EARLY_DOMINANCE, PREDICTIVE_REVERSAL và STOP_HUNT_RECLAIM (bắt ngay chân cú sập hậu quét SL!)
  if (marketStructureData?.vwap && indicators?.macdAnalysis && !isEarlyDominance && !isPredictiveReversal && !isStopHuntReclaim) {
    const vwapPx = marketStructureData.vwap;
    const macdCur = indicators.macdAnalysis.curM?.macd ?? indicators.macdAnalysis.macd;
    const macdSig = indicators.macdAnalysis.curM?.signal ?? indicators.macdAnalysis.signal;
    const hasBullDiv = Boolean(indicators.macdAnalysis.hasBullishDiv);
    const hasBearDiv = Boolean(indicators.macdAnalysis.hasBearishDiv);
    const emaDown = indicators?.ema9 && indicators?.ema21 ? (indicators.ema9 < indicators.ema21) : Boolean(indicators?.ma9_26Analysis?.isDowntrend);
    const emaUp = indicators?.ema9 && indicators?.ema21 ? (indicators.ema9 > indicators.ema21) : Boolean(indicators?.ma9_26Analysis?.isUptrend);

    if (isLong && ((price < vwapPx) || emaDown) && Number.isFinite(macdCur) && macdCur < macdSig && !hasBullDiv && (rsiVal === null || rsiVal > 30)) {
      hardBlockReason = `🚫 Ngược cấu trúc tăng (Giá/EMA dưới VWAP hoặc MACD âm) — Chờ đồng thuận mới LONG.`;
    } else if (!isLong && ((price > vwapPx) || emaUp) && Number.isFinite(macdCur) && macdCur > macdSig && !hasBearDiv && (rsiVal === null || rsiVal < 70)) {
      hardBlockReason = `🚫 Ngược cấu trúc giảm (Giá/EMA trên VWAP hoặc MACD dương) — Chờ đồng thuận mới SHORT.`;
    }

    // Chỉ dùng 5M làm hard-block với setup bám sóng thông thường (không khóa cứng EMA50 vì EMA50 chạy quá trễ trên VN30F)
    const trend5m = indicators?.mtfContext?.trend5m;
    const macdDiv = isLong ? indicators?.macdAnalysis?.hasBullishDiv : indicators?.macdAnalysis?.hasBearishDiv;
    if (!hardBlockReason) {
      if (trend5m && ((isLong && trend5m === 'BEAR') || (!isLong && trend5m === 'BULL')) && !macdDiv) {
        hardBlockReason = `🚫 Ngược xu hướng 5M (${trend5m}) — Chờ đồng thuận 5M mới vào ${direction}.`;
      }
    }
  }

  // HARD BLOCK 1C: CHẶN BẮT ĐỈNH/ĐÁY RỦI RO CHỈ KHI KHÔNG CÓ FLOW/ABSORPTION HẬU THUẪN
  if (!hardBlockReason && (setupInfo?.type === 'RANGE_REVERSAL' || setupInfo?.type === 'SWING_DOUBLE_TOP' || setupInfo?.type === 'SWING_DOUBLE_BOTTOM' || setupInfo?.type === 'EXHAUSTION' || setupInfo?.type === 'UPTHRUST')) {
    const trend5m = indicators?.mtfContext?.trend5m;
    const flowBacks = isLong
      ? (isFlowDeltaBull || isMtfDemand || isFlowBottomAbs)
      : (isFlowDeltaBear || isMtfSupply || isFlowTopAbs);
    const divBacks = isLong ? Boolean(indicators?.macdAnalysis?.hasBullishDiv) : Boolean(indicators?.macdAnalysis?.hasBearishDiv);
    const opposite5m = (isLong && trend5m === 'BEAR') || (!isLong && trend5m === 'BULL');
    if (opposite5m && !flowBacks && !divBacks) {
      hardBlockReason = `🚫 Setup ${setupInfo.type} ngược 5M (${trend5m}) và chưa có Flow/Absorption/Phân kỳ xác nhận — Đứng ngoài quan sát.`;
    }
  }

  // HARD BLOCK 2: CHỈ CHẶN MỞ LỆNH TRONG ATO (< 09:00); TỪ 09:00 BẮT ĐẦU ĐỌC CUNG CẦU ĐI LỆNH LUÔN!
  if (!hardBlockReason && candle.time && candle.time < '09:00') {
    hardBlockReason = `👀 Khung ATO ${candle.time} (< 09:00): Chỉ giám sát hoạt động giá ATO, bắt đầu đọc cung cầu đi lệnh từ 09:00.`;
  }
  if (rsiVal !== null && !isNaN(rsiVal)) {
    if (!isLong && rsiVal <= 26 && !hardBlockReason) {
      hardBlockReason = `🚨 CẤM MỞ SHORT KHI RSI QUÁ BÁN CỰC ĐOAN (${rsiVal.toFixed(1)}) — Dễ dính Short Squeeze bật ngược!`;
    } else if (isLong && rsiVal >= 74 && !hardBlockReason) {
      hardBlockReason = `🚨 CẤM MỞ LONG KHI RSI QUÁ MUA CỰC ĐOAN (${rsiVal.toFixed(1)}) — Dễ dính chốt lời cao trào!`;
    }
  }

  // HARD BLOCK 3: SAU 14:19 CHẬM LẠI (14:20-14:24 CHỈ VÀO KHI CUNG CẦU ÁP ĐẢO) & CẤM MỞ MỚI SÁT/TRONG ATC (>= 14:25)
  if (marketContext && marketContext.shouldMaxProtection && !hardBlockReason) {
    hardBlockReason = '💀 SÁT/TRONG ATC (14h25-14h45): Không mở mới vị thế — Ưu tiên quản trị vị thế và theo dõi hết phiên!';
  } else if (marketContext && marketContext.isLateSlowdown && !hardBlockReason) {
    const strongSupplyDemand = isLong ? (isFlowDeltaBull || isMtfDemand) : (isFlowDeltaBear || isMtfSupply);
    if (!strongSupplyDemand) {
      hardBlockReason = `⏳ Sau 14:19 (${candle.time || '14:20-14:24'}): Chậm lại cuối phiên — Chỉ mở lệnh khi dòng lệnh & cung cầu áp đảo rõ rệt!`;
    }
  }

  // Nếu vi phạm Hard Block -> Phạt điểm tin cậy rớt dưới ngưỡng vào lệnh
  if (hardBlockReason) {
    warnings.unshift(hardBlockReason);
    score = Math.min(score, 35);
  }

  // ═════════════════════════════════════════════════════════════
  // CHUẨN HÓA ĐIỂM TIN CẬY & QUYẾT ĐỊNH
  // ═════════════════════════════════════════════════════════════
  const confidence = Math.max(0, Math.min(100, Math.round(score)));

  let level = 'LOW';
  let levelEmoji = '⚪';
  if (confidence >= 80) { level = 'HIGH'; levelEmoji = '🔥'; }
  else if (confidence >= 65) { level = 'MEDIUM'; levelEmoji = '⚡'; }
  else if (confidence >= 45) { level = 'LOW'; levelEmoji = '⚠️'; }
  else { level = 'VERY_LOW'; levelEmoji = '🚫'; }

  const criticalWarnings = warnings.filter(w => w.includes('🚨') || w.includes('💀'));
  const baseMinConfReq = (isStopHuntReclaim || isImpulseThrust || setupInfo?.type === 'EARLY_DOMINANCE' || setupInfo?.type === 'SPRING' || setupInfo?.type === 'UPTHRUST')
    ? 56
    : ((setupInfo?.type === 'TREND_FOLLOWING' || setupInfo?.type === 'SWING_DOUBLE_TOP' || setupInfo?.type === 'SWING_DOUBLE_BOTTOM' || setupInfo?.type === 'FAILED_BREAKOUT') ? 68 : 60);
  // Sau 14:19 (14:20-14:24): chậm lại, nâng chuẩn tin cậy tối thiểu lên 72%
  const minConfReq = marketContext?.isLateSlowdown ? Math.max(baseMinConfReq, 72) : baseMinConfReq;
  const shouldTrade = confidence >= minConfReq && criticalWarnings.length === 0 && !hardBlockReason;
  const shouldAvoid = confidence < 50 || criticalWarnings.length > 0 || !!hardBlockReason;

  // Xác định rõ lý do đứng ngoài quan sát
  const standAsideReason = !shouldTrade
    ? (hardBlockReason || (criticalWarnings.length > 0 ? criticalWarnings[0] : (confidence < minConfReq ? `Độ tin cậy ${confidence}% chưa đạt ngưỡng chuẩn ${minConfReq}% — Kiên nhẫn chờ setup rõ ràng` : 'Chưa đủ điều kiện xác nhận 5 lớp')))
    : null;

  return {
    confidence,
    level,
    levelEmoji,
    direction,
    setupType: setupInfo ? setupInfo.type : 'STANDARD',
    setupLabel: setupInfo ? setupInfo.label : 'Xung lực chuẩn',
    reasons: reasons.slice(0, 5),
    warnings: warnings.slice(0, 4),
    shouldTrade,
    shouldAvoid,
    criticalWarnings,
    hardBlock: !!hardBlockReason,
    hardBlockReason,
    actionRecommendation: shouldTrade ? `MỞ ${direction}` : 'ĐỨNG NGOÀI QUAN SÁT',
    standAsideReason,
  };
}

// ─── ZONE & PLAN-BASED TRADE PLAN GENERATOR (S/R, Fibo & Swing Structure) ──────────
const { computeStopGeometry } = require('./execution/stopGeometry');

/**
 * Lập Plan giao dịch theo Vùng Hỗ trợ/Kháng cự, Fibo và Cấu trúc Đỉnh/Đáy (V11 M3 Hardened).
 * - Tuyệt đối KHÔNG clamp SL vào bên trong vùng invalidation để vừa budget (A01, S01, S02).
 * - Nếu khoảng cách tới خارج invalidation vượt maxSlPoints -> trả về NO_TRADE_RISK_GEOMETRY.
 * - Dùng barrier mục tiêu thật, không cắt cụt TP2 bằng min(8.5, dist) (A17).
 */
function generateTradePlan(entry, direction, timeframe = '1M', options = {}) {
  const {
    atr = 2.5,
    atr5m = 3.2,
    keyLevels = [],
    swingHighs = [],
    swingLows = [],
    swingHighs5m = [],
    swingLows5m = [],
    fiboZones = null,
    slAnchor = null,
    liquidityMode = 'SCALP',
    minSlPoints = 3.5,
    maxSlPoints = 5.8,
    enforceMinStopPoints = true,
    allowAtrFallback = true,
    enforceBarrierRoom = false,
    minRoomPts = 2.5,
    minRoomToRiskRatio = 0.8,
    quantity = 1,
  } = options;

  const isLong = direction === 'LONG';
  const geom = computeStopGeometry({
    entry,
    direction,
    atr,
    atr5m,
    sl: options.sl ?? null,
    slDistance: options.slDistance ?? null,
    slAnchor,
    swingHighs,
    swingLows,
    swingHighs5m,
    swingLows5m,
    keyLevels,
    minStopPoints: minSlPoints,
    maxStopPoints: maxSlPoints,
    enforceMinStopPoints,
    allowAtrFallback,
  });

  if (!geom.valid) {
    return {
      valid: false,
      rejected: true,
      status: geom.status || 'NO_TRADE_RISK_GEOMETRY',
      reasonCode: geom.reasonCode,
      entry: Number.isFinite(entry) ? parseFloat(entry.toFixed(1)) : entry,
      direction,
      invalidationPrice: geom.invalidationPrice ?? null,
      requiredHardStop: geom.requiredHardStop ?? null,
      requiredStopPoints: geom.requiredStopPoints ?? null,
      maxStopPoints: geom.maxStopPoints ?? maxSlPoints,
      sl: null,
      softStop: null,
      hardStop: null,
      tp1: null,
      tp2: null,
      slDistance: null,
      tp1Distance: null,
      tp2Distance: null,
      slReason: geom.slReason || geom.reasonCode,
    };
  }

  const entryRounded = geom.entry;
  const sl = geom.hardStop;
  const slDistance = geom.stopPoints;
  const slReason = geom.slReason;

  // 2. Thu thập các cản cấu trúc đối diện thật sự (A17, E01)
  const targetPool = [];
  const opposingBarriers = [];
  if (Array.isArray(keyLevels)) {
    for (const l of keyLevels) {
      if (!Number.isFinite(l?.price)) continue;
      if (isLong && (l.type === 'RESISTANCE' || l.type === 'VAH' || l.type === 'FIBO_RESISTANCE') && l.price > entryRounded) {
        targetPool.push(l.price);
        opposingBarriers.push(Number.isFinite(l.lo) ? l.lo : l.price);
      } else if (!isLong && (l.type === 'SUPPORT' || l.type === 'VAL' || l.type === 'FIBO_SUPPORT') && l.price < entryRounded) {
        targetPool.push(l.price);
        opposingBarriers.push(Number.isFinite(l.hi) ? l.hi : l.price);
      }
    }
  }
  if (fiboZones) {
    for (const fp of [
      fiboZones.low, fiboZones.f618, fiboZones.f500, fiboZones.f382, fiboZones.high,
      fiboZones.ext1272Up, fiboZones.ext1618Up, fiboZones.ext1272Down, fiboZones.ext1618Down,
    ]) {
      if (Number.isFinite(fp) && ((isLong && fp > entryRounded) || (!isLong && fp < entryRounded))) {
        targetPool.push(fp);
      }
    }
  }

  const sortedOpposing = [...new Set(opposingBarriers.map(p => Number(p.toFixed(1))))]
    .sort((a, b) => (isLong ? a - b : b - a));
  const nearestOpposingBarrier = sortedOpposing.length > 0 ? sortedOpposing[0] : null;
  const roomToFirstBarrier = nearestOpposingBarrier !== null
    ? parseFloat(Math.abs(nearestOpposingBarrier - entryRounded).toFixed(1))
    : null;

  if (
    enforceBarrierRoom &&
    roomToFirstBarrier !== null &&
    (roomToFirstBarrier < minRoomPts || (roomToFirstBarrier / slDistance) < minRoomToRiskRatio)
  ) {
    return {
      valid: false,
      rejected: true,
      status: 'NO_TRADE_INSUFFICIENT_ROOM',
      reasonCode: 'INSUFFICIENT_ROOM_TO_OPPOSING_BARRIER',
      entry: entryRounded,
      direction,
      sl,
      softStop: geom.softStop,
      hardStop: geom.hardStop,
      slDistance,
      nearestOpposingBarrier,
      roomToFirstBarrier,
      tp1: null,
      tp2: null,
      tp1Distance: null,
      tp2Distance: null,
      slReason,
    };
  }

  const sortedTargets = [...new Set(targetPool.map(p => Number(p.toFixed(1))))]
    .sort((a, b) => (isLong ? a - b : b - a));

  const minTP1Dist = parseFloat(Math.max(4.5, slDistance * 1.1).toFixed(1));
  const minTP2Dist = parseFloat(Math.max(8.5, slDistance * 1.6).toFixed(1));

  let tp1Distance = minTP1Dist;
  let tp2Distance = minTP2Dist;

  // Use real target barrier price rather than arbitrary truncation (A17)
  const t1Cand = sortedTargets.find(p => Math.abs(p - entryRounded) >= minTP1Dist);
  if (t1Cand !== undefined) {
    tp1Distance = parseFloat(Math.abs(t1Cand - entryRounded).toFixed(1));
  }
  const t2Cand = sortedTargets.find(p => Math.abs(p - entryRounded) >= Math.max(minTP2Dist, tp1Distance + 1.5));
  if (t2Cand !== undefined) {
    tp2Distance = parseFloat(Math.abs(t2Cand - entryRounded).toFixed(1));
  } else if (tp2Distance <= tp1Distance) {
    tp2Distance = parseFloat((tp1Distance + 2.5).toFixed(1));
  }

  const tp1 = isLong ? parseFloat((entryRounded + tp1Distance).toFixed(1)) : parseFloat((entryRounded - tp1Distance).toFixed(1));
  const tp2 = isLong ? parseFloat((entryRounded + tp2Distance).toFixed(1)) : parseFloat((entryRounded - tp2Distance).toFixed(1));

  return {
    valid: true,
    rejected: false,
    status: 'OK',
    entry: entryRounded,
    sl,
    softStop: geom.softStop,
    hardStop: geom.hardStop,
    invalidationPrice: geom.invalidationPrice,
    anchorSource: geom.anchorSource,
    tp1,
    tp2,
    slDistance,
    tp1Distance,
    tp2Distance,
    nearestOpposingBarrier,
    roomToFirstBarrier,
    realTargetBarriers: sortedTargets,
    slReason,
    rr1: `1:${(tp1Distance / slDistance).toFixed(1)}`,
    rr2: `1:${(tp2Distance / slDistance).toFixed(1)}`,
    liquidityMode,
    scaleOutPct: Number.isInteger(quantity) && quantity >= 2 ? 50 : 0,
    note: `Đánh theo vùng S/R & Fibo (${slReason}); dời SL khi đạt +4.5đ`,
  };
}

// ─── SENIOR TRADER REASONING ────────────────────────────────
function buildSeniorReasoning(decision, candle, indicators, marketStructureData) {
  const reasons = [];

  if (marketStructureData && marketStructureData.trendBias) {
    reasons.push(`Cấu trúc thị trường: ${marketStructureData.trendBias} | Nến bám sát dải biên`);
  }

  if (decision && decision.reasons && decision.reasons.length > 0) {
    for (const r of decision.reasons) {
      if (!reasons.includes(r)) reasons.push(r);
    }
  }

  return reasons.slice(0, 3);
}

// ═══════════════════════════════════════════════════════════════════════
// FLEXIBLE RETEST / PULLBACK CONFIRMATION ENGINE (15s–60s–2p)
// Chống dính SL lệnh đầu ngày & bẫy giật đỉnh 2 / đáy 2 (Lower High / Higher Low)
// Mô phỏng linh động 4 kịch bản thực chiến (cả SHORT và LONG đối xứng):
//   A (~30%): Tiếp diễn ngay (hồi rất nông <=28%, vol đối ứng <=38%)
//   B (~25%): Hồi yếu (15%–65%, vol <=65%) rồi quay đầu theo sóng
//   C (~25%): Hồi lên đỉnh 2 thấp hơn / đáy 2 cao hơn (50%–88%) rồi từ chối quay đầu
//   D (~20%): Hồi mạnh >=90% giá hoặc khối lượng (85%–86% lệnh đầu ngày) -> HỦY/THEO DÕI TIẾP
// ═══════════════════════════════════════════════════════════════════════

const RETEST_SCENARIO_LABELS = Object.freeze({
  SCENARIO_A_IMMEDIATE_CONTINUATION: 'Tiếp diễn xác nhận',
  SCENARIO_B_WEAK_PULLBACK_ROLLOVER: 'Retest hồi yếu quay đầu',
  SCENARIO_C_SECOND_PEAK_RETEST: 'Đỉnh 2 LH / Đáy 2 HL quay đầu',
  SCENARIO_D_TRAP_VETO: 'Veto bẫy hồi mạnh ≥90%',
  WATCH_TIMEOUT_REASSESS: 'Hết hạn theo dõi 2p — đánh giá lại',
});

function _round1(n) {
  return Number.isFinite(n) ? Number(Number(n).toFixed(1)) : null;
}

function _round2(n) {
  return Number.isFinite(n) ? Number(Number(n).toFixed(2)) : null;
}

function _barHigh(bar) {
  return Number.isFinite(Number(bar?.high)) ? Number(bar.high) : Number(bar?.close ?? 0);
}

function _barLow(bar) {
  return Number.isFinite(Number(bar?.low)) ? Number(bar.low) : Number(bar?.close ?? 0);
}

function _barOpen(bar) {
  return Number.isFinite(Number(bar?.open)) ? Number(bar.open) : Number(bar?.close ?? 0);
}

function _barClose(bar) {
  return Number(bar?.close ?? 0);
}

function _barIsGreen(bar) {
  if (typeof bar?.isGreen === 'boolean') return bar.isGreen;
  return _barClose(bar) >= _barOpen(bar);
}

/**
 * Measures the breakdown (SHORT) or breakout (LONG) impulse leg over the last 3-5 bars ending at `candle`.
 */
function measureBreakImpulseLeg({ candle, allCandles = [], direction }) {
  const isShort = direction === 'SHORT';
  const cur = candle || (Array.isArray(allCandles) && allCandles.length ? allCandles[allCandles.length - 1] : null);
  const tail = Array.isArray(allCandles) && allCandles.length > 0
    ? allCandles.slice(-5)
    : (cur ? [cur] : []);
  if (cur && tail[tail.length - 1] !== cur) {
    const last = tail[tail.length - 1];
    if (!last || last.timestamp !== cur.timestamp || last.close !== cur.close) {
      tail.push(cur);
      if (tail.length > 5) tail.shift();
    }
  }

  const curClose = _barClose(cur);
  const curHigh = _barHigh(cur);
  const curLow = _barLow(cur);
  const curOpen = _barOpen(cur);
  const curVol = Math.max(0, Number(cur?.volume || 0));

  let anchorExtreme;
  let breakExtreme;
  if (isShort) {
    anchorExtreme = Math.max(curOpen, curHigh, ...tail.map(b => Math.max(_barOpen(b), _barHigh(b))));
    breakExtreme = Math.min(curLow, curClose);
  } else {
    anchorExtreme = Math.min(curOpen, curLow, ...tail.map(b => Math.min(_barOpen(b), _barLow(b))));
    breakExtreme = Math.max(curHigh, curClose);
  }

  const impulseRangePts = Math.max(1.0, Number(Math.abs(isShort ? (anchorExtreme - breakExtreme) : (breakExtreme - anchorExtreme)).toFixed(2)));

  // Include 0.6x previous bar volume if contiguous same-color impulse bar
  const prevBar = tail.length >= 2 ? tail[tail.length - 2] : null;
  const prevContiguous = prevBar && (_barIsGreen(prevBar) === !isShort);
  const impulseVolume = Math.max(
    300,
    Math.round(curVol + (prevContiguous ? Math.max(0, Number(prevBar.volume || 0)) * 0.6 : 0))
  );

  return {
    direction,
    anchorExtreme: _round1(anchorExtreme),
    breakExtreme: _round1(breakExtreme),
    triggerPrice: _round1(curClose),
    impulseRangePts,
    impulseVolume,
    barsUsed: tail.length,
  };
}

/**
 * Checks whether a fresh signal should be staged into a 15s-2p retest watch instead of entering immediately.
 * Avoids double-waiting when recent candles already completed [Impulse -> Weak Counter-Bounce -> Turn-Back].
 */
function shouldStageRetestConfirmation({
  candle,
  allCandles = [],
  direction,
  setupInfo = null,
  isFirstTradeOfDay = false,
} = {}) {
  const isShort = direction === 'SHORT';
  const impulse = measureBreakImpulseLeg({ candle, allCandles, direction });
  const cur = candle || (Array.isArray(allCandles) && allCandles.length ? allCandles[allCandles.length - 1] : null);

  // Post-Sweep Reclaim (SFP): ổ thanh khoản SL vừa bị lái quét xong và giá đã đóng nến đâm ngược xác nhận -> đánh ngay không chờ lại!
  if (setupInfo?.skipRetestStaging === true) {
    return {
      shouldStage: false,
      reason: 'STOP_HUNT_SWEEP_ALREADY_RECLAIMED',
      anchorExtreme: setupInfo.slAnchor ?? impulse.anchorExtreme,
      impulse,
    };
  }

  // Always stage the 15s-60s-2p observation window on Trade #1 of the day to avoid opening-range SL traps
  if (isFirstTradeOfDay) {
    return {
      shouldStage: true,
      reason: 'STAGE_FIRST_TRADE_RETEST',
      impulse,
    };
  }

  // Detect already-completed multi-bar retest across the last 3-5 closed candles (Trade #2+)
  const tail = Array.isArray(allCandles) ? allCandles.slice(-6) : [];
  if (cur && tail.length >= 3 && Number(cur.volume || 0) >= 500) {
    const curClose = _barClose(cur);
    const curHigh = _barHigh(cur);
    const curLow = _barLow(cur);
    const curUpperWick = Number.isFinite(Number(cur.upperWick)) ? Number(cur.upperWick) : (curHigh - Math.max(_barOpen(cur), curClose));
    const curLowerWick = Number.isFinite(Number(cur.lowerWick)) ? Number(cur.lowerWick) : (Math.min(_barOpen(cur), curClose) - curLow);
    const priorBars = tail.slice(0, -1); // bars strictly before current candle

    for (let k = 0; k < priorBars.length - 1; k++) {
      const impBar = priorBars[k];
      const impVol = Math.max(1, Number(impBar.volume || 0));
      const midSlice = priorBars.slice(k + 1);
      if (midSlice.length === 0) continue;

      if (isShort) {
        const peak1 = Math.max(_barOpen(impBar), _barHigh(impBar));
        const dropLow = Math.min(_barLow(impBar), _barClose(impBar));
        const legPts = peak1 - dropLow;
        if (legPts < 1.5 || _barIsGreen(impBar)) continue;

        const peak2 = Math.max(...midSlice.map(_barHigh));
        const bouncePts = peak2 - dropLow;
        const retraceRatio = bouncePts / Math.max(0.1, legPts);
        const bounceVol = Math.max(...midSlice.map(b => Number(b.volume || 0)));
        const turnedDown = (!_barIsGreen(cur) || curUpperWick >= 0.8) && curClose <= peak2 - 0.4 && curClose >= dropLow - 0.3;

        if (peak2 < peak1 - 0.1 && retraceRatio >= 0.20 && retraceRatio <= 0.85 && bounceVol < impVol * 0.80 && turnedDown) {
          return {
            shouldStage: false,
            reason: 'ALREADY_RETESTED_MULTI_BAR',
            anchorExtreme: _round1(peak1),
            retestExtreme: _round1(peak2),
            impulse,
          };
        }
      } else {
        const trough1 = Math.min(_barOpen(impBar), _barLow(impBar));
        const surgeHigh = Math.max(_barHigh(impBar), _barClose(impBar));
        const legPts = surgeHigh - trough1;
        if (legPts < 1.5 || !_barIsGreen(impBar)) continue;

        const trough2 = Math.min(...midSlice.map(_barLow));
        const dipPts = surgeHigh - trough2;
        const retraceRatio = dipPts / Math.max(0.1, legPts);
        const dipVol = Math.max(...midSlice.map(b => Number(b.volume || 0)));
        const turnedUp = (_barIsGreen(cur) || curLowerWick >= 0.8) && curClose >= trough2 + 0.4 && curClose <= surgeHigh + 0.3;

        if (trough2 > trough1 + 0.1 && retraceRatio >= 0.20 && retraceRatio <= 0.85 && dipVol < impVol * 0.80 && turnedUp) {
          return {
            shouldStage: false,
            reason: 'ALREADY_RETESTED_MULTI_BAR',
            anchorExtreme: _round1(trough1),
            retestExtreme: _round1(trough2),
            impulse,
          };
        }
      }
    }
  }

  // Non-first-trade Wyckoff sweep wicks already absorbed & reclaimed do not need another wait
  const setupType = String(setupInfo?.type || '').toUpperCase();
  if (!isFirstTradeOfDay && (setupType === 'SPRING' || setupType === 'UPTHRUST') && cur) {
    const body = Math.max(0.1, Number.isFinite(Number(cur.body)) ? Number(cur.body) : Math.abs(_barClose(cur) - _barOpen(cur)));
    const sweepWick = isShort
      ? (Number.isFinite(Number(cur.upperWick)) ? Number(cur.upperWick) : (_barHigh(cur) - Math.max(_barOpen(cur), _barClose(cur))))
      : (Number.isFinite(Number(cur.lowerWick)) ? Number(cur.lowerWick) : (Math.min(_barOpen(cur), _barClose(cur)) - _barLow(cur)));
    if (sweepWick >= body * 1.8 && sweepWick >= 1.2) {
      return {
        shouldStage: false,
        reason: 'WYCKOFF_SWEEP_ALREADY_RECLAIMED',
        anchorExtreme: impulse.anchorExtreme,
        impulse,
      };
    }
  }

  return {
    shouldStage: true,
    reason: isFirstTradeOfDay ? 'STAGE_FIRST_TRADE_RETEST' : 'STAGE_BREAK_RETEST',
    impulse,
  };
}

/**
 * Creates a pending retest confirmation watch (15s - 60s - 2p) with non-double-counted tick/bar volume tracking.
 */
function createPendingRetestWatch({
  direction,
  timeframe = '1M',
  candle,
  allCandles = [],
  setupInfo = null,
  decision = null,
  isFirstTradeOfDay = false,
  nowMs = Date.now(),
  currentLot = null,
  extraContext = {},
} = {}) {
  const impulse = measureBreakImpulseLeg({ candle, allCandles, direction });
  const triggerPrice = _round1(_barClose(candle) || impulse.triggerPrice);
  const startLot = Number.isFinite(Number(currentLot)) && Number(currentLot) > 0 ? Number(currentLot) : null;

  return {
    id: `RETEST_${direction}_${nowMs}`,
    direction,
    timeframe,
    armedAtMs: nowMs,
    lastUpdatedAtMs: nowMs,
    triggerBarTimestamp: Number(candle?.timestamp || 0),
    triggerBarTime: candle?.time || null,
    triggerPrice,
    anchorExtreme: impulse.anchorExtreme,
    breakExtreme: impulse.breakExtreme,
    reboundExtreme: triggerPrice,
    favorableExtreme: impulse.breakExtreme,
    impulseRangePts: impulse.impulseRangePts,
    impulseVolume: impulse.impulseVolume,
    isFirstTradeOfDay: Boolean(isFirstTradeOfDay),
    minPullbackWaitMs: 15_000,
    minContinuationWaitMs: isFirstTradeOfDay ? 45_000 : 25_000,
    maxWaitMs: Number.isFinite(Number(extraContext?.customMaxWaitMs)) && Number(extraContext.customMaxWaitMs) > 125_000
      ? Number(extraContext.customMaxWaitMs)
      : 125_000,
    maxBarsObserved: Number.isInteger(extraContext?.customMaxBarsObserved) && extraContext.customMaxBarsObserved > 2
      ? extraContext.customMaxBarsObserved
      : 2,
    barsObserved: 0,
    lastObservedBarTs: Number(candle?.timestamp || 0),
    lastTickPrice: triggerPrice,
    lastTickLot: startLot,
    tickReboundVol: 0,
    tickContinuationVol: 0,
    barReboundVol: 0,
    barContinuationVol: 0,
    setupInfo: setupInfo || null,
    decision: decision || null,
    extraContext: extraContext || {},
  };
}

/**
 * Updates a pending retest watch using a 5s live snapshot tick (price + cumulative lot delta + orderbook).
 */
function updateRetestWatchOnTick(watch, { price, lot = null, orderbook = null, nowMs = Date.now() } = {}) {
  if (!watch || !Number.isFinite(Number(price)) || Number(price) <= 0) return watch;
  const px = Number(price);
  const isShort = watch.direction === 'SHORT';

  if (isShort) {
    if (px > watch.reboundExtreme) watch.reboundExtreme = _round1(px);
    if (px < watch.favorableExtreme) watch.favorableExtreme = _round1(px);
  } else {
    if (px < watch.reboundExtreme) watch.reboundExtreme = _round1(px);
    if (px > watch.favorableExtreme) watch.favorableExtreme = _round1(px);
  }

  const parsedLot = Number.isFinite(Number(lot)) && Number(lot) > 0 ? Number(lot) : null;
  if (parsedLot !== null) {
    if (watch.lastTickLot !== null && parsedLot >= watch.lastTickLot) {
      const deltaLot = parsedLot - watch.lastTickLot;
      if (deltaLot > 0) {
        const deltaPx = px - Number(watch.lastTickPrice ?? watch.triggerPrice);
        if (deltaPx > 0) {
          if (isShort) watch.tickReboundVol += deltaLot;
          else watch.tickContinuationVol += deltaLot;
        } else if (deltaPx < 0) {
          if (isShort) watch.tickContinuationVol += deltaLot;
          else watch.tickReboundVol += deltaLot;
        } else if (orderbook) {
          const bestAsk = Number(orderbook.bestAsk || 0);
          const bestBid = Number(orderbook.bestBid || 0);
          if (bestAsk > 0 && px >= bestAsk) {
            if (isShort) watch.tickReboundVol += deltaLot;
            else watch.tickContinuationVol += deltaLot;
          } else if (bestBid > 0 && px <= bestBid) {
            if (isShort) watch.tickContinuationVol += deltaLot;
            else watch.tickReboundVol += deltaLot;
          }
        }
      }
    }
    watch.lastTickLot = parsedLot;
  }

  watch.lastTickPrice = _round1(px);
  watch.lastUpdatedAtMs = nowMs;
  return watch;
}

/**
 * Updates a pending retest watch using a newly closed 1M bar (OHLC path volume decomposition).
 * Stored separately from tick volume so ticks & bars never double-count.
 */
function updateRetestWatchOnBar(watch, bar, { nowMs = Date.now() } = {}) {
  if (!watch || !bar) return watch;
  const ts = Number(bar.timestamp || 0);
  if (ts > 0 && ts <= Number(watch.lastObservedBarTs || 0)) return watch;

  const isShort = watch.direction === 'SHORT';
  const o = _barOpen(bar);
  const h = _barHigh(bar);
  const l = _barLow(bar);
  const c = _barClose(bar);
  const v = Math.max(0, Number(bar.volume || 0));

  if (isShort) {
    if (h > watch.reboundExtreme) watch.reboundExtreme = _round1(h);
    if (l < watch.favorableExtreme) watch.favorableExtreme = _round1(l);
  } else {
    if (l < watch.reboundExtreme) watch.reboundExtreme = _round1(l);
    if (h > watch.favorableExtreme) watch.favorableExtreme = _round1(h);
  }

  // Decompose bar volume along OHLC path (green: O->L->H->C; red: O->H->L->C)
  let upMove;
  let downMove;
  if (_barIsGreen(bar)) {
    upMove = Math.max(0, h - l);
    downMove = Math.max(0, o - l) + Math.max(0, h - c);
  } else {
    downMove = Math.max(0, h - l);
    upMove = Math.max(0, h - o) + Math.max(0, c - l);
  }
  const pathSum = upMove + downMove;
  const upShare = pathSum > 0 ? (upMove / pathSum) : (_barIsGreen(bar) ? 0.8 : 0.2);
  const upVol = Math.round(v * upShare);
  const downVol = Math.max(0, Math.round(v - upVol));

  if (isShort) {
    watch.barReboundVol += upVol;
    watch.barContinuationVol += downVol;
  } else {
    watch.barReboundVol += downVol;
    watch.barContinuationVol += upVol;
  }

  watch.barsObserved += 1;
  if (ts > 0) watch.lastObservedBarTs = ts;
  watch.lastTickPrice = _round1(c);
  watch.lastUpdatedAtMs = nowMs;
  return watch;
}

/**
 * Evaluates a pending retest watch against all 4 empirical trader scenarios symmetrically for SHORT and LONG.
 */
function evaluatePendingRetestWatch(watch, {
  currentPrice,
  nowMs = Date.now(),
  orderbook = null,
  latestBar = null,
  dominanceDayType = null,
  pillarAligned = false,
} = {}) {
  if (!watch || !Number.isFinite(Number(currentPrice))) {
    return { action: 'CANCEL', scenario: 'WATCH_TIMEOUT_REASSESS', reasonCode: 'INVALID_WATCH' };
  }

  const px = Number(currentPrice);
  const isShort = watch.direction === 'SHORT';
  const elapsedMs = Math.max(0, nowMs - Number(watch.armedAtMs || nowMs));
  const impulseRangePts = Math.max(1.0, Number(watch.impulseRangePts || 1.0));
  const impulseVol = Math.max(300, Number(watch.impulseVolume || 300));

  const effectiveReboundVol = Math.max(Number(watch.tickReboundVol || 0), Number(watch.barReboundVol || 0));
  const effectiveContVol = Math.max(Number(watch.tickContinuationVol || 0), Number(watch.barContinuationVol || 0));
  const volRecoveryRatio = Number((effectiveReboundVol / impulseVol).toFixed(3));

  const reboundFromBreak = isShort
    ? Math.max(0, Number(watch.reboundExtreme) - Number(watch.breakExtreme))
    : Math.max(0, Number(watch.breakExtreme) - Number(watch.reboundExtreme));
  const priceRetraceRatio = Number((reboundFromBreak / impulseRangePts).toFixed(3));

  const turnBackPts = isShort
    ? Number((Number(watch.reboundExtreme) - px).toFixed(2))
    : Number((px - Number(watch.reboundExtreme)).toFixed(2));

  const maxPriceRetrace = watch.isFirstTradeOfDay ? 0.86 : 0.90;
  const maxVolRecovery = watch.isFirstTradeOfDay ? 0.85 : 0.90;

  const stats = {
    elapsedSec: Math.round(elapsedMs / 1000),
    barsObserved: watch.barsObserved,
    priceRetraceRatio,
    volRecoveryRatio,
    turnBackPts,
    reboundExtreme: watch.reboundExtreme,
    anchorExtreme: watch.anchorExtreme,
    breakExtreme: watch.breakExtreme,
    effectiveReboundVol,
    effectiveContVol,
  };

  // Scenario D (~20%): Strong V-recovery trap veto (>=90%, or >=85-86% on Trade #1)
  const breachedAnchor = isShort ? (px >= watch.anchorExtreme) : (px <= watch.anchorExtreme);
  const priceTrapVeto = priceRetraceRatio >= maxPriceRetrace || breachedAnchor;
  const volTrapVeto = volRecoveryRatio >= maxVolRecovery && (
    priceRetraceRatio >= 0.45 ||
    (isShort ? (px - watch.triggerPrice) >= 0.5 : (watch.triggerPrice - px) >= 0.5)
  );
  if (priceTrapVeto || volTrapVeto) {
    return {
      action: 'CANCEL',
      scenario: 'SCENARIO_D_TRAP_VETO',
      reasonCode: priceTrapVeto ? 'TRAP_VETO_PRICE_RECOVERY_90' : 'TRAP_VETO_VOL_RECOVERY_90',
      reasonLabel: RETEST_SCENARIO_LABELS.SCENARIO_D_TRAP_VETO,
      stats,
    };
  }

  // Minimum wait gate (15s on live ticks or >=1 closed bar in backtest)
  if (elapsedMs < watch.minPullbackWaitMs && watch.barsObserved === 0) {
    return { action: 'WAIT', reasonCode: 'WAITING_15S_CONFIRMATION', stats };
  }

  // Orderbook opposing wall veto check (live only; null in backtest)
  const opposingBookHeavy = orderbook && (
    isShort
      ? Number(orderbook.bidPct || 0) > 64 && Number(orderbook.totalPending || 0) > 0
      : Number(orderbook.askPct || 0) > 64 && Number(orderbook.totalPending || 0) > 0
  );

  // Closed bar turn confirmation helper (chặn lỗi 09:20 mở LONG ngay trên cây ĐỎ Shooting Star râu trên 2.0đ!)
  const barConfirmsTurn = (minWick) => {
    if (!latestBar) return true;
    const isGreen = _barIsGreen(latestBar);
    const barO = _barOpen(latestBar);
    const barC = _barClose(latestBar);
    const barH = _barHigh(latestBar);
    const barL = _barLow(latestBar);
    const barBody = Math.abs(barC - barO);
    const upperWick = Number.isFinite(Number(latestBar.upperWick)) ? Number(latestBar.upperWick) : (barH - Math.max(barO, barC));
    const lowerWick = Number.isFinite(Number(latestBar.lowerWick)) ? Number(latestBar.lowerWick) : (Math.min(barO, barC) - barL);
    if (!isShort) {
      if (isGreen) return upperWick <= Math.max(1.2, barBody * 1.6);
      return lowerWick >= Math.max(minWick, 1.0) && lowerWick > upperWick * 1.3 && barBody <= 0.6;
    }
    if (!isGreen) return lowerWick <= Math.max(1.2, barBody * 1.6);
    return upperWick >= Math.max(minWick, 1.0) && upperWick > lowerWick * 1.3 && barBody <= 0.6;
  };

  // Chặn xác nhận Retest trên nến Sideway vol mỏng < 800 HĐ (trừ khi đã quá hạn timeout thì CANCEL bên dưới)
  const sidewayRetestLowVol = Boolean(
    dominanceDayType === 'SIDEWAY' &&
    latestBar &&
    Number(latestBar.volume || 0) < 800
  );
  const maxBarsCapEarly = Number.isInteger(watch.maxBarsObserved) && watch.maxBarsObserved > 0 ? watch.maxBarsObserved : 2;
  if (sidewayRetestLowVol) {
    if (elapsedMs > watch.maxWaitMs || watch.barsObserved >= maxBarsCapEarly) {
      return {
        action: 'CANCEL',
        scenario: 'WATCH_TIMEOUT_REASSESS',
        reasonCode: 'RETEST_TIMEOUT_NO_ROLLOVER',
        reasonLabel: RETEST_SCENARIO_LABELS.WATCH_TIMEOUT_REASSESS,
        stats,
      };
    }
    return { action: 'WAIT', reasonCode: 'SIDEWAY_RETEST_BAR_VOL_UNDER_800', stats };
  }

  // Scenario B (~25%): Weak pullback (15%-65% price, <=65% vol) + roll-over turn
  const reqTurnB = Math.max(0.35, Math.min(0.85, Number((impulseRangePts * 0.18).toFixed(2))));
  const reboundFromTrigger = isShort
    ? Number((Number(watch.reboundExtreme) - Number(watch.triggerPrice)).toFixed(2))
    : Number((Number(watch.triggerPrice) - Number(watch.reboundExtreme)).toFixed(2));
  const minPullbackFromTrigger = Math.max(0.35, Number((impulseRangePts * 0.12).toFixed(2)));
  const notChasingPastTrigger = isShort
    ? (px >= Number(watch.triggerPrice) - 0.4)
    : (px <= Number(watch.triggerPrice) + 0.4);
  if (
    priceRetraceRatio >= 0.15 &&
    priceRetraceRatio <= 0.65 &&
    reboundFromTrigger >= minPullbackFromTrigger &&
    notChasingPastTrigger &&
    volRecoveryRatio <= 0.65 &&
    turnBackPts >= reqTurnB &&
    barConfirmsTurn(0.5) &&
    !opposingBookHeavy
  ) {
    const slAnchor = isShort
      ? Math.max(watch.reboundExtreme, watch.anchorExtreme - 0.5 <= watch.reboundExtreme ? watch.anchorExtreme : watch.reboundExtreme)
      : Math.min(watch.reboundExtreme, watch.anchorExtreme + 0.5 >= watch.reboundExtreme ? watch.anchorExtreme : watch.reboundExtreme);
    return {
      action: 'ENTER',
      scenario: 'SCENARIO_B_WEAK_PULLBACK_ROLLOVER',
      reasonCode: 'RETEST_WEAK_PULLBACK_CONFIRMED',
      reasonLabel: RETEST_SCENARIO_LABELS.SCENARIO_B_WEAK_PULLBACK_ROLLOVER,
      entryPrice: _round1(px),
      updatedSlAnchor: _round1(slAnchor),
      stats,
    };
  }

  // Scenario C (~25%): Peak-2 Lower High / Trough-2 Higher Low (50%-88/90%) + rejection turn
  const reqTurnC = Math.max(0.45, Math.min(1.0, Number((impulseRangePts * 0.22).toFixed(2))));
  const strictLowerHighOrHigherLow = isShort
    ? (watch.reboundExtreme < watch.anchorExtreme - 0.1)
    : (watch.reboundExtreme > watch.anchorExtreme + 0.1);
  if (
    (elapsedMs >= 20_000 || watch.barsObserved >= 1) &&
    priceRetraceRatio > 0.50 &&
    priceRetraceRatio < maxPriceRetrace &&
    strictLowerHighOrHigherLow &&
    volRecoveryRatio < maxVolRecovery &&
    turnBackPts >= reqTurnC &&
    barConfirmsTurn(0.6) &&
    !opposingBookHeavy
  ) {
    return {
      action: 'ENTER',
      scenario: 'SCENARIO_C_SECOND_PEAK_RETEST',
      reasonCode: 'RETEST_SECOND_PEAK_CONFIRMED',
      reasonLabel: RETEST_SCENARIO_LABELS.SCENARIO_C_SECOND_PEAK_RETEST,
      entryPrice: _round1(px),
      updatedSlAnchor: watch.anchorExtreme,
      stats,
    };
  }

  // Scenario A (~30%): Immediate trend continuation / no-bounce cascade
  const extendedBeyondBreak = isShort
    ? (px <= watch.breakExtreme - 0.25)
    : (px >= watch.breakExtreme + 0.25);
  const notOverChased = Math.abs(px - watch.triggerPrice) <= 2.8;
  const hhmm = latestBar?.time || watch.triggerBarTime || '';
  const isEarlySidewayFirst = watch.isFirstTradeOfDay && hhmm && hhmm < '09:45' && dominanceDayType === 'SIDEWAY' && !pillarAligned;
  const earlyFirstOk = !isEarlySidewayFirst || (watch.barsObserved >= 1 && Number(watch.decision?.confidence || 0) >= 65);

  if (
    (elapsedMs >= watch.minContinuationWaitMs || watch.barsObserved >= 1) &&
    priceRetraceRatio <= 0.28 &&
    volRecoveryRatio <= 0.38 &&
    extendedBeyondBreak &&
    notOverChased &&
    earlyFirstOk &&
    !opposingBookHeavy
  ) {
    return {
      action: 'ENTER',
      scenario: 'SCENARIO_A_IMMEDIATE_CONTINUATION',
      reasonCode: 'RETEST_CONTINUATION_CONFIRMED',
      reasonLabel: RETEST_SCENARIO_LABELS.SCENARIO_A_IMMEDIATE_CONTINUATION,
      entryPrice: _round1(px),
      updatedSlAnchor: watch.anchorExtreme,
      stats,
    };
  }

  // Timeout (~2m default, or up to 10m / customMaxBarsObserved on steep first-break snapback watches)
  const maxBarsCap = Number.isInteger(watch.maxBarsObserved) && watch.maxBarsObserved > 0 ? watch.maxBarsObserved : 2;
  if (elapsedMs > watch.maxWaitMs || watch.barsObserved >= maxBarsCap) {
    return {
      action: 'CANCEL',
      scenario: 'WATCH_TIMEOUT_REASSESS',
      reasonCode: 'RETEST_TIMEOUT_NO_ROLLOVER',
      reasonLabel: RETEST_SCENARIO_LABELS.WATCH_TIMEOUT_REASSESS,
      stats,
    };
  }

  return { action: 'WAIT', reasonCode: 'WAITING_RETEST_CONFIRMATION', stats };
}

/**
 * User Rule #1: Bộ lọc Volume vùng Sideway & Phá biên Sideway (chống dính SL liên tục khi vol mỏng <800 HĐ).
 * - Không mở lệnh vùng Sideway khi nến 1p < 800 HĐ (trừ 3 nến cùng màu liên tiếp cộng lại >= 2.000 HĐ).
 * - Khi phá biên hộp Sideway hoặc ngay tâm POC: bắt buộc 1 nến cùng màu >= 1.000 HĐ HOẶC 3 nến cùng màu >= 2.000 HĐ.
 * - KHÔNG khóa các điểm vào Pullback trong sóng Trend đã có xung lực >= 1.800 HĐ trước đó!
 */
function evaluateSidewayVolumeGate({
  candle,
  allCandles = [],
  direction,
  marketStructureData = null,
  dominanceResult = null,
  flowData = null,
  setupInfo = null,
} = {}) {
  if (!candle) return { allowed: true, singleBarOver1k: false, threeConsecutiveOver2k: false };
  const isLong = direction === 'LONG';
  const rw = flowData?.rollingWave || null;

  // Không bóp chết điểm vào Pullback thuận sóng lớn đã có lực đẩy >= 1,800 HĐ trước đó
  if (
    (isLong && rw?.bullishPullbackResumeNow) ||
    (!isLong && rw?.bearishPullbackResumeNow) ||
    setupInfo?.type === 'IMPULSE_THRUST_1800'
  ) {
    return { allowed: true, singleBarOver1k: Number(candle.volume || 0) >= 1000, threeConsecutiveOver2k: false, trendPullbackBypass: true };
  }

  const tailWithCur = Array.isArray(allCandles) ? allCandles.slice() : [];
  if (tailWithCur.length === 0 || tailWithCur[tailWithCur.length - 1] !== candle) {
    const last = tailWithCur[tailWithCur.length - 1];
    if (!last || last.timestamp !== candle.timestamp || last.close !== candle.close) {
      tailWithCur.push(candle);
    }
  }

  const prior15 = tailWithCur.slice(-16, -1);
  const priorBoxHigh = prior15.length >= 8 ? Math.max(...prior15.map(_barHigh)) : null;
  const priorBoxLow = prior15.length >= 8 ? Math.min(...prior15.map(_barLow)) : null;
  const priorBoxSpan = (priorBoxHigh !== null && priorBoxLow !== null) ? (priorBoxHigh - priorBoxLow) : 99;

  const isSidewayRegime = (
    dominanceResult?.dayType === 'SIDEWAY' ||
    priorBoxSpan <= 4.8 ||
    (Number.isFinite(flowData?.efficiency?.value) && flowData.efficiency.value < 0.36)
  );
  const isBreakingSidewayBox = Boolean(
    priorBoxSpan <= 5.5 &&
    ((isLong && candle.close >= priorBoxHigh - 0.2) || (!isLong && candle.close <= priorBoxLow + 0.2))
  );
  const pocPx = marketStructureData?.volumeProfile?.poc;
  const nearPocChop = Boolean(isSidewayRegime && Number.isFinite(pocPx) && Math.abs(candle.close - pocPx) <= 1.2);

  const curVol = Math.max(0, Number(candle.volume || 0));
  const sameColorNow = isLong ? _barIsGreen(candle) : !_barIsGreen(candle);
  const singleBarOver1k = sameColorNow && curVol >= 1000;

  const last3 = tailWithCur.slice(-3);
  const threeConsecutiveOver2k = Boolean(
    last3.length === 3 &&
    last3.every(b => (isLong ? _barIsGreen(b) : !_barIsGreen(b))) &&
    last3.reduce((s, b) => s + Math.max(0, Number(b.volume || 0)), 0) >= 2000
  );

  if (isSidewayRegime || isBreakingSidewayBox) {
    if (curVol < 800 && !threeConsecutiveOver2k) {
      return {
        allowed: false,
        reasonCode: 'SIDEWAY_VOL_BELOW_800',
        reason: `🚫 Vùng Sideway Vol nến 1p chỉ ${Math.round(curVol)} HĐ (< 800 HĐ, chưa có 3 nến cùng màu ≥ 2.000 HĐ) — Không mở lệnh tránh nhiễu SL!`,
        singleBarOver1k,
        threeConsecutiveOver2k,
      };
    }
    if ((isBreakingSidewayBox || nearPocChop) && !singleBarOver1k && !threeConsecutiveOver2k) {
      return {
        allowed: false,
        reasonCode: 'SIDEWAY_BREAK_NEEDS_1K_OR_3BAR_2K',
        reason: `🚫 Phá biên/giữa tâm Sideway chưa đủ lực (${Math.round(curVol)} HĐ — cần 1 nến ≥ 1.000 HĐ hoặc 3 nến cùng màu ≥ 2.000 HĐ)!`,
        singleBarOver1k,
        threeConsecutiveOver2k,
      };
    }
  }

  return {
    allowed: true,
    isSidewayRegime,
    isBreakingSidewayBox,
    singleBarOver1k,
    threeConsecutiveOver2k,
  };
}

/**
 * User Rule #4: Chặn Long đỉnh cao trào mua (1678) / Short đáy cao trào bán (1654) & đuổi quá xa EMA20/VWAP.
 */
function evaluateClimaxAndExtensionGuard({
  candle,
  allCandles = [],
  direction,
  marketStructureData = null,
  indicators = null,
  timeframe = '1M',
} = {}) {
  if (!candle) return { allowed: true };
  const isLong = direction === 'LONG';
  const bars = Array.isArray(allCandles) && allCandles.length > 0 ? allCandles : [candle];
  const tail30 = bars.slice(-30);
  const low30 = Math.min(...tail30.map(_barLow));
  const high30 = Math.max(...tail30.map(_barHigh));
  const runUp30 = candle.close - low30;
  const runDown30 = high30 - candle.close;

  const vwap = marketStructureData?.vwap ?? null;
  const ema20 = marketStructureData?.ema20 ?? indicators?.ma20 ?? null;
  const ema9 = indicators?.ema9 ?? marketStructureData?.ema9 ?? null;

  const recent4 = bars.slice(-4);
  const priorForBase = bars.slice(-24, -4);
  const volBase20 = priorForBase.length >= 5
    ? Math.max(1000, priorForBase.reduce((s, b) => s + Math.max(0, Number(b.volume || 0)), 0) / priorForBase.length)
    : 1200;
  const climaxVolThreshold = Math.max(2600, volBase20 * 2.15);

  if (isLong) {
    const hasRecentBuyingClimax = recent4.some(b => (
      _barIsGreen(b) &&
      Number(b.volume || 0) >= climaxVolThreshold &&
      (
        (_barHigh(b) - low30) >= 8.0 ||
        (ema20 !== null && (_barHigh(b) - ema20) >= 3.8) ||
        (vwap !== null && (_barHigh(b) - vwap) >= 6.5)
      )
    )) || (timeframe === '5M' && Number(candle.volume || 0) >= 9500 && runUp30 >= 9.0);

    if (hasRecentBuyingClimax) {
      return {
        allowed: false,
        reasonCode: 'ANTI_BUYING_CLIMAX_TOP',
        reason: `🚫 CẤM LONG ĐỈNH CAO TRÀO MUA (Buying Climax sau nhịp kéo +${runUp30.toFixed(1)}đ) — Tránh đu đỉnh thanh khoản!`,
      };
    }

    if (
      (ema20 !== null && (candle.close - ema20) >= 4.5) ||
      (vwap !== null && (candle.close - vwap) >= 8.5) ||
      (runUp30 >= 12.5 && (ema9 === null || (candle.close - ema9) >= 2.2))
    ) {
      return {
        allowed: false,
        reasonCode: 'OVEREXTENDED_LONG_CHASE',
        reason: `🚫 Giá đã kéo quá xa nền/EMA20/VWAP (+${runUp30.toFixed(1)}đ) — Chờ nhịp nghỉ hồi về hỗ trợ mới xét LONG!`,
      };
    }
  } else {
    const hasRecentSellingClimax = recent4.some(b => (
      !_barIsGreen(b) &&
      Number(b.volume || 0) >= climaxVolThreshold &&
      (
        (high30 - _barLow(b)) >= 8.0 ||
        (ema20 !== null && (ema20 - _barLow(b)) >= 3.8) ||
        (vwap !== null && (vwap - _barLow(b)) >= 6.5)
      )
    )) || (timeframe === '5M' && Number(candle.volume || 0) >= 9500 && runDown30 >= 9.0);

    if (hasRecentSellingClimax) {
      return {
        allowed: false,
        reasonCode: 'ANTI_SELLING_CLIMAX_BOTTOM',
        reason: `🚫 CẤM SHORT ĐÁY CAO TRÀO BÁN (Selling Climax sau nhịp đạp -${runDown30.toFixed(1)}đ) — Tránh bán đáy thanh khoản!`,
      };
    }

    if (
      (ema20 !== null && (ema20 - candle.close) >= 4.5) ||
      (vwap !== null && (vwap - candle.close) >= 8.5) ||
      (runDown30 >= 12.5 && (ema9 === null || (ema9 - candle.close) >= 2.2))
    ) {
      return {
        allowed: false,
        reasonCode: 'OVEREXTENDED_SHORT_CHASE',
        reason: `🚫 Giá đã rơi quá xa nền/EMA20/VWAP (-${runDown30.toFixed(1)}đ) — Chờ nhịp hồi mới xét SHORT!`,
      };
    }
  }

  return { allowed: true };
}

module.exports = {
  detectVSAPatterns,
  detectPlaybookSetup,
  calculateConfidence,
  evaluateSidewayVolumeGate,
  evaluateClimaxAndExtensionGuard,
  generateTradePlan,
  buildSeniorReasoning,
  RETEST_SCENARIO_LABELS,
  measureBreakImpulseLeg,
  shouldStageRetestConfirmation,
  createPendingRetestWatch,
  updateRetestWatchOnTick,
  updateRetestWatchOnBar,
  evaluatePendingRetestWatch,
};
