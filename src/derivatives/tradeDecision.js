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

const dominanceClassifier = require('./dominanceClassifier');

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
    direction,
    marketStructureData,
    flowData,
    vsaPatterns = [],
    predictiveSignal = null,
    indicators = null,
  } = params;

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
  if (swingPattern && swingPattern.direction === direction) {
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

  // 0c. FIBO ZONE RETRACEMENT (Hồi về Fibo 38.2% - 50% - 61.8% quanh S/R khi thuận sóng sau 09:35)
  if (fiboZones && (!candle.time || candle.time >= '09:35')) {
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
    if (isLong && flowData.absorption.type === 'BOTTOM_ABSORPTION') {
      return {
        type: 'FAILED_BREAKOUT',
        label: '⚡ SPRING / FAILED BREAKDOWN (Quét đáy gom hàng)',
        quality: 'HIGH',
        description: 'Giá nhúng thủng hỗ trợ nhưng bị tay to hấp thụ toàn bộ cung và rút chân',
      };
    }
    if (!isLong && flowData.absorption.type === 'TOP_ABSORPTION') {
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

  // 4. RANGE REVERSAL (Đánh trong biên đi ngang — chỉ sau 09:30 và có đồng thuận RSI cực trị/VWAP, tránh bắt dao rơi đầu phiên)
  const rsiRev = indicators?.rsiAnalysis?.curRSI ?? indicators?.rsiAnalysis?.value ?? 50;
  const matureTime = !candle.time || candle.time >= '09:30';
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
  } = params;

  let score = 0;
  const reasons = [];
  const warnings = [];
  const isLong = direction === 'LONG';

  // ═════════════════════════════════════════════════════════════
  // LỚP 0: ĐỘ ĐỒNG THUẬN THỊ TRƯỜNG & CHỐNG ĐU CAO TRÀO (PRE-FILTER)
  // ═════════════════════════════════════════════════════════════
  let layer0HardBlock = null;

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
  const isPredictiveReversal = predictiveSignal && (predictiveSignal.type === 'SPRING' || predictiveSignal.type === 'UPTHRUST' || predictiveSignal.type === 'EXHAUSTION');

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
      if (hasDivConfirm) {
        layer1Score += 2;
        reasons.push(`Phân kỳ đảo chiều xác nhận ngược 5M`);
      } else {
        layer1Score -= (isPredictiveReversal ? 14 : 9);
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

    if (isLong && (currentZone === 'AT_SUPPORT' || setupInfo?.type === 'FIBO_ZONE' || setupInfo?.type === 'TREND_CONTINUATION' || (isPredictiveReversal && predictiveSignal.type === 'SPRING'))) {
      layer2Score += 8;
      reasons.push(`Vị thế thuận vùng cấu trúc/Fibo/Hỗ trợ (${supportPrice ? supportPrice.toFixed(1) : 'VAL'})`);
    } else if (!isLong && (currentZone === 'AT_RESISTANCE' || setupInfo?.type === 'FIBO_ZONE' || setupInfo?.type === 'TREND_CONTINUATION' || (isPredictiveReversal && predictiveSignal.type === 'UPTHRUST'))) {
      layer2Score += 8;
      reasons.push(`Vị thế thuận vùng cấu trúc/Fibo/Kháng cự (${resistPrice ? resistPrice.toFixed(1) : 'VAH'})`);
    } else if (isLong && (currentZone === 'AT_RESISTANCE' || (resistPrice && Math.abs(candle.close - resistPrice) <= 1.5))) {
      layer2Score -= 8;
      warnings.push(`🚨 Mở LONG ngay sát Cản (${resistPrice ? resistPrice.toFixed(1) : 'Đỉnh'}) — Dễ dính cản dội lại!`);
    } else if (!isLong && (currentZone === 'AT_SUPPORT' || (supportPrice && Math.abs(candle.close - supportPrice) <= 1.5))) {
      layer2Score -= 8;
      warnings.push(`🚨 Mở SHORT ngay sát Hỗ trợ (${supportPrice ? supportPrice.toFixed(1) : 'Đáy'}) — Dễ dính hỗ trợ bật lên!`);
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

  // B. Flow Engine (Delta / CVD / Absorption)
  if (flowData) {
    const { delta, cvd, absorption } = flowData;

    // Delta & CVD
    if (delta) {
      if (isLong && delta.trend === 'BULLISH') {
        layer3Score += 8;
        reasons.push('Dòng lệnh Flow: Delta mua chủ động áp đảo');
      } else if (!isLong && delta.trend === 'BEARISH') {
        layer3Score += 8;
        reasons.push('Dòng lệnh Flow: Delta bán chủ động áp đảo');
      } else if ((isLong && delta.trend === 'BEARISH') || (!isLong && delta.trend === 'BULLISH')) {
        layer3Score -= 5;
        warnings.push(`⚠️ Delta dòng lệnh đang đi ngược chiều tín hiệu (${delta.trend})`);
      }
    }

    // Absorption (Hấp thụ)
    if (absorption && absorption.detected) {
      if (isLong && absorption.type === 'BOTTOM_ABSORPTION') {
        layer3Score += 7;
        reasons.push('⚡ Tín hiệu HẤP THỤ ĐÁY: Tay to nuốt sạch lệnh bán hoảng loạn');
      } else if (!isLong && absorption.type === 'TOP_ABSORPTION') {
        layer3Score += 7;
        reasons.push('⚡ Tín hiệu HẤP THỤ ĐỈNH: Tay to chặn gom/xả trần dập tắt lực mua');
      }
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

  // Ưu tiên tỷ lệ Vol Ratio nếu có
  if (volRatio !== null && volRatio !== undefined) {
    if (volRatio >= 1.05 && volRatio <= 2.3) {
      layer4Score += 15;
      reasons.push(`Vol tương đối đạt chuẩn: ${(volRatio * 100).toFixed(0)}% MA20 Vol — Dòng tiền đẩy thực`);
    } else if (volRatio >= 0.8 && volRatio < 1.05) {
      layer4Score += 10;
      reasons.push(`Vol ổn định (${(volRatio * 100).toFixed(0)}% MA20 Vol)`);
    } else if (volRatio > 2.3 && volRatio <= 3.0) {
      layer4Score += 9;
      warnings.push(`Vol tăng đột biến ${(volRatio * 100).toFixed(0)}% MA20 Vol — Cẩn trọng FOMO`);
    } else if (volRatio > 3.0) {
      layer4Score -= 5;
      warnings.push('🚨 Vol Climax quá mức (>300% MA20) — Dễ tạo đỉnh/đáy cao trào!');
    } else if (volRatio < 0.7) {
      layer4Score -= 8;
      warnings.push(`⚠️ Vol cạn chỉ ${(volRatio * 100).toFixed(0)}% MA20 — Tránh bẫy kéo/xả thanh khoản thấp`);
    } else {
      layer4Score += 7;
    }
  } else {
    // Ngưỡng dynamic thresholds
    if (vol >= vt.min && vol <= vt.max) {
      layer4Score += 15;
      reasons.push(`Vol ${vol.toLocaleString()} HĐ — Vùng chuẩn đẩy giá`);
    } else if (vol > vt.max && vol <= vt.climax) {
      layer4Score += 9;
      warnings.push(`Vol ${vol.toLocaleString()} HĐ — Biên độ lớn, cẩn trọng đuổi giá`);
    } else if (vol < vt.trap) {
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
      reasons.push('Khung giờ vàng thanh thoát (09:15-11:30) — Sóng mượt, biên chuẩn');
    } else if (marketContext.isAfternoonTrapZone) {
      layer5Score -= 4;
      warnings.push('⚠️ Phiên chiều nhạy cảm bẫy giật hai đầu — Đòi hỏi xác nhận đa khung');
    } else if (marketContext.shouldMaxProtection) {
      layer5Score -= 15;
      warnings.push('💀 VÙNG NGUY HIỂM (14h-14h25): Tránh vị thế mới, ưu tiên quản trị vốn');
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

  // B. Giám Sát 7 Mã Trụ: VIC, VPL, VHM, MCH, VCB, GAS, VJC (10đ)
  if (pillarAnalysis) {
    const { consensus, manipulationWarnings, divergenceWithF1 } = pillarAnalysis;

    if (isLong && (consensus === 'LONG' || consensus === 'STRONG_LONG')) {
      layer5Score += 10;
      reasons.push(`🏛️ 7 Trụ đồng thuận XANH (${pillarAnalysis.bullishCount}/7 mã) — Hậu thuẫn Long vững`);
    } else if (!isLong && (consensus === 'SHORT' || consensus === 'STRONG_SHORT')) {
      layer5Score += 10;
      reasons.push(`🏛️ 7 Trụ đồng thuận ĐỎ (${pillarAnalysis.bearishCount}/7 mã) — Hậu thuẫn Short vững`);
    } else if (consensus === 'CONFLICT') {
      layer5Score -= 3;
      warnings.push('⚡ Nhóm trụ điều tiết giằng co — Thị trường có hiện tượng giữ con này đạp con kia');
    }

    // Phạt nặng nếu phát hiện bẫy kéo trụ ảo hoặc phân kỳ với F1
    if (manipulationWarnings && manipulationWarnings.length > 0) {
      layer5Score -= 12;
      for (const mw of manipulationWarnings.slice(0, 2)) {
        warnings.push(mw);
      }
    }

    if (divergenceWithF1) {
      layer5Score -= 15;
      warnings.push('🚨 CẢNH BÁO BẪY: F1 đang chạy ngược chiều với phần lớn 7 mã trụ!');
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

    // A. Chặn SHORT ngay sát hỗ trợ / Đáy ngày (tránh bán đúng đáy rút chân)
    if (!isLong && supportPrice) {
      const distToSupport = price - supportPrice;
      const dayLowDist = marketStructureData.todayRange?.low ? (price - marketStructureData.todayRange.low) : 99;
      const minClearance = (setupInfo?.type === 'TREND_PULLBACK' || setupInfo?.type === 'TREND_FOLLOWING') ? 3.5 : 2.2;
      if ((distToSupport >= -0.3 && distToSupport <= 2.2 && !isBreakdown) || (dayLowDist >= 0 && dayLowDist <= minClearance && !isBreakdown)) {
        hardBlockReason = `🚨 CẤM MỞ SHORT NGAY SÁT HỖ TRỢ/ĐÁY NGÀY (${Math.min(supportPrice, marketStructureData.todayRange?.low || supportPrice).toFixed(1)}) — Giá ${price.toFixed(1)} thiếu dư địa giảm! Vị thế: ĐỨNG NGOÀI QUAN SÁT.`;
      }
    }

    // B. Chặn LONG ngay sát kháng cự / Đỉnh ngày
    if (isLong && resistPrice) {
      const distToResist = resistPrice - price;
      const dayHighDist = marketStructureData.todayRange?.high ? (marketStructureData.todayRange.high - price) : 99;
      const minClearance = (setupInfo?.type === 'TREND_PULLBACK' || setupInfo?.type === 'TREND_FOLLOWING') ? 3.5 : 2.2;
      if ((distToResist >= -0.3 && distToResist <= 2.2 && !isBreakout) || (dayHighDist >= 0 && dayHighDist <= minClearance && !isBreakout)) {
        hardBlockReason = `🚨 CẤM MỞ LONG NGAY SÁT KHÁNG CỰ/ĐỈNH NGÀY (${Math.max(resistPrice, marketStructureData.todayRange?.high || resistPrice).toFixed(1)}) — Giá ${price.toFixed(1)} thiếu dư địa tăng! Vị thế: ĐỨNG NGOÀI QUAN SÁT.`;
      }
    }

    // C. Vùng dãn quá xa VWAP & Đuổi sóng quá đà khỏi EMA20 (tránh mua đỉnh HH/HL, bán đáy LH/LL)
    if (marketStructureData.ema20 && !isPredictiveReversal) {
      const emaDist = price - marketStructureData.ema20;
      if (isLong && emaDist >= 4.5 && (rsiVal === null || rsiVal >= 63)) {
        hardBlockReason = `⚠️ Giá đã chạy quá xa EMA20 (+${emaDist.toFixed(1)}đ, RSI ${rsiVal?.toFixed(1) || 'N/A'}) — Chờ nhịp hồi về EMA20/Fibo mới LONG!`;
      } else if (!isLong && emaDist <= -4.5 && (rsiVal === null || rsiVal <= 37)) {
        hardBlockReason = `⚠️ Giá đã rơi quá xa EMA20 (-${Math.abs(emaDist).toFixed(1)}đ, RSI ${rsiVal?.toFixed(1) || 'N/A'}) — Chờ nhịp hồi về EMA20/Fibo mới SHORT!`;
      }
    }

    if (marketStructureData.vwap) {
      const vwapDiff = price - marketStructureData.vwap;
      const trend5mAlign = (isLong && indicators?.mtfContext?.trend5m === 'BULL') || (!isLong && indicators?.mtfContext?.trend5m === 'BEAR');
      const vwapCap = trend5mAlign ? 14.0 : 9.0;
      if (!isLong && vwapDiff <= -vwapCap && !hardBlockReason && (rsiVal === null || rsiVal <= 28)) {
        hardBlockReason = `⚠️ Giá đã rơi quá xa VWAP (-${Math.abs(vwapDiff).toFixed(1)}đ) & RSI quá bán — ĐỨNG NGOÀI.`;
      } else if (isLong && vwapDiff >= vwapCap && !hardBlockReason && (rsiVal === null || rsiVal >= 72)) {
        hardBlockReason = `⚠️ Giá đã rướn quá xa VWAP (+${vwapDiff.toFixed(1)}đ) & RSI quá mua — ĐỨNG NGOÀI.`;
      }
    }
  }

  // HARD BLOCK 1B: CHẶN ĐÁNH NGƯỢC VWAP / EMA TREND / MACD KHI THIẾU PHÂN KỲ XÁC NHẬN
  if (marketStructureData?.vwap && indicators?.macdAnalysis) {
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

    // Yêu cầu đồng thuận 5M (EMA5/13) & EMA50 cho mọi setup trừ khi có phân kỳ đảo chiều cực mạnh
    const trend5m = indicators?.mtfContext?.trend5m;
    const macdDiv = isLong ? indicators?.macdAnalysis?.hasBullishDiv : indicators?.macdAnalysis?.hasBearishDiv;
    if (!hardBlockReason && !isPredictiveReversal) {
      if (trend5m && ((isLong && trend5m === 'BEAR') || (!isLong && trend5m === 'BULL')) && !macdDiv) {
        hardBlockReason = `🚫 Ngược xu hướng 5M (${trend5m}) — Chờ đồng thuận 5M mới vào ${direction}.`;
      } else if (indicators?.ema50) {
        if (isLong && price < indicators.ema50) {
          hardBlockReason = `🚫 Giá ${price.toFixed(1)} vẫn dưới EMA50 (${indicators.ema50}) — Chờ vượt EMA50 mới LONG.`;
        } else if (!isLong && price > indicators.ema50) {
          hardBlockReason = `🚫 Giá ${price.toFixed(1)} vẫn trên EMA50 (${indicators.ema50}) — Chờ gãy EMA50 mới SHORT.`;
        }
      }
    }
  }

  // HARD BLOCK 1C: CHẶN BẮT ĐỈNH/ĐÁY RỦI RO (UPTHRUST/EXHAUSTION/RANGE_REVERSAL) KHI NGƯỢC XU HƯỚNG 5M HOẶC THIẾU ĐỒNG THUẬN
  if (!hardBlockReason && (setupInfo?.type === 'RANGE_REVERSAL' || setupInfo?.type === 'SWING_DOUBLE_TOP' || setupInfo?.type === 'SWING_DOUBLE_BOTTOM' || setupInfo?.type === 'EXHAUSTION' || setupInfo?.type === 'UPTHRUST')) {
    const trend5m = indicators?.mtfContext?.trend5m;
    if ((isLong && trend5m === 'BEAR') || (!isLong && trend5m === 'BULL') || (setupInfo?.type === 'UPTHRUST' && !indicators?.macdAnalysis?.hasBearishDiv)) {
      hardBlockReason = `🚫 Setup ${setupInfo.type} chưa đủ phân kỳ/đồng thuận 5M (${trend5m || 'N/A'}) — Đứng ngoài quan sát.`;
    }
  }

  // HARD BLOCK 2: RSI CỰC TRỊ & LỌC NHIỄU ĐẦU PHIÊN (< 09:20)
  if (!hardBlockReason && candle.time && candle.time >= '09:00' && candle.time < '09:20') {
    hardBlockReason = `⏳ Đầu phiên ${candle.time} (< 09:20): Chờ ổn định cung cầu sau mở cửa.`;
  }
  if (rsiVal !== null && !isNaN(rsiVal)) {
    if (!isLong && rsiVal <= 26 && !hardBlockReason) {
      hardBlockReason = `🚨 CẤM MỞ SHORT KHI RSI QUÁ BÁN CỰC ĐOAN (${rsiVal.toFixed(1)}) — Dễ dính Short Squeeze bật ngược!`;
    } else if (isLong && rsiVal >= 74 && !hardBlockReason) {
      hardBlockReason = `🚨 CẤM MỞ LONG KHI RSI QUÁ MUA CỰC ĐOAN (${rsiVal.toFixed(1)}) — Dễ dính chốt lời cao trào!`;
    }
  }

  // HARD BLOCK 3: KHUNG GIỜ TỬ THẦN 14h00 - 14h25
  if (marketContext && marketContext.shouldMaxProtection && !hardBlockReason) {
    hardBlockReason = '💀 VÙNG NGUY HIỂM (14h00-14h25): Cấm mở mới vị thế — Ưu tiên bảo toàn vốn và quản trị rủi ro!';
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
  const minConfReq = (setupInfo?.type === 'TREND_FOLLOWING' || setupInfo?.type === 'SWING_DOUBLE_TOP' || setupInfo?.type === 'SWING_DOUBLE_BOTTOM' || setupInfo?.type === 'FAILED_BREAKOUT') ? 70 : 60;
  const shouldTrade = confidence >= minConfReq && criticalWarnings.length === 0 && !hardBlockReason;
  const shouldAvoid = confidence < 50 || criticalWarnings.length > 0 || !!hardBlockReason;

  // Xác định rõ lý do đứng ngoài quan sát
  const standAsideReason = !shouldTrade
    ? (hardBlockReason || (criticalWarnings.length > 0 ? criticalWarnings[0] : (confidence < 60 ? `Độ tin cậy ${confidence}% chưa đạt ngưỡng chuẩn 60% — Kiên nhẫn chờ setup rõ ràng` : 'Chưa đủ điều kiện xác nhận 5 lớp')))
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
/**
 * Lập Plan giao dịch thoáng theo Vùng Hỗ trợ/Kháng cự, Fibo và Cấu trúc Đỉnh/Đáy.
 * Bỏ kiểu SL 1.2-1.8đ & TP ngắn 2-3đ dễ bị râu nến quét oan.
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
    setupType = 'STANDARD',
  } = options;

  const isLong = direction === 'LONG';
  const MIN_ZONE_SL = 3.5;
  const MAX_ZONE_SL = 5.8;
  const buffer = Math.max(1.6, parseFloat((Math.max(atr, (atr5m || atr) * 0.5) * 0.95).toFixed(1)));

  // 1. Xác định điểm đặt Stoploss theo vùng cấu trúc (Ưu tiên Swing 5M -> Anchor mẫu hình -> Swing 1M -> Fibo/S-R + sweep buffer)
  let slDistance = options.slDistance ? parseFloat(Math.abs(options.slDistance).toFixed(1)) : null;
  let slReason = 'Theo biên độ ATR/vùng cấu trúc';

  if (!slDistance && options.sl) {
    slDistance = parseFloat(Math.abs(entry - options.sl).toFixed(1));
    slReason = 'Theo điểm vô hiệu setup';
  }

  // Ưu tiên đỉnh/đáy 5M để né quét râu 1M
  if (!slDistance) {
    if (isLong && Array.isArray(swingLows5m) && swingLows5m.length > 0) {
      const sw5 = swingLows5m.filter(p => p < entry - 0.8).sort((a, b) => b - a);
      for (const sw of sw5) {
        const dist = parseFloat((entry - sw + buffer).toFixed(1));
        if (dist >= MIN_ZONE_SL && dist <= MAX_ZONE_SL) {
          slDistance = dist;
          slReason = `Dưới Swing Low 5M ${sw.toFixed(1)} (+${buffer}đ đệm quét râu)`;
          break;
        }
      }
    } else if (!isLong && Array.isArray(swingHighs5m) && swingHighs5m.length > 0) {
      const sh5 = swingHighs5m.filter(p => p > entry + 0.8).sort((a, b) => a - b);
      for (const sw of sh5) {
        const dist = parseFloat((sw - entry + buffer).toFixed(1));
        if (dist >= MIN_ZONE_SL && dist <= MAX_ZONE_SL) {
          slDistance = dist;
          slReason = `Trên Swing High 5M ${sw.toFixed(1)} (+${buffer}đ đệm quét râu)`;
          break;
        }
      }
    }
  }

  if (!slDistance && Number.isFinite(slAnchor)) {
    const rawAnchorDist = isLong ? (entry - slAnchor + buffer) : (slAnchor - entry + buffer);
    if (rawAnchorDist >= MIN_ZONE_SL && rawAnchorDist <= MAX_ZONE_SL) {
      slDistance = parseFloat(rawAnchorDist.toFixed(1));
      slReason = `Ngoài mốc cấu trúc ${slAnchor.toFixed(1)} (+${buffer}đ)`;
    }
  }

  if (!slDistance) {
    if (isLong && Array.isArray(swingLows) && swingLows.length > 0) {
      const belowSwings = swingLows.filter(p => p < entry - 0.5).sort((a, b) => b - a);
      for (const sw of belowSwings) {
        const dist = parseFloat((entry - sw + buffer).toFixed(1));
        if (dist >= MIN_ZONE_SL && dist <= MAX_ZONE_SL) {
          slDistance = dist;
          slReason = `Dưới Swing Low 1M ${sw.toFixed(1)} (+${buffer}đ)`;
          break;
        }
      }
    } else if (!isLong && Array.isArray(swingHighs) && swingHighs.length > 0) {
      const aboveSwings = swingHighs.filter(p => p > entry + 0.5).sort((a, b) => a - b);
      for (const sw of aboveSwings) {
        const dist = parseFloat((sw - entry + buffer).toFixed(1));
        if (dist >= MIN_ZONE_SL && dist <= MAX_ZONE_SL) {
          slDistance = dist;
          slReason = `Trên Swing High 1M ${sw.toFixed(1)} (+${buffer}đ)`;
          break;
        }
      }
    }
  }

  if (!slDistance && Array.isArray(keyLevels) && keyLevels.length > 0) {
    if (isLong) {
      const nearestSupport = keyLevels
        .filter(l => (l.type === 'SUPPORT' || l.type === 'VAL' || l.type === 'FIBO_SUPPORT') && l.price < entry - 0.8)
        .sort((a, b) => b.price - a.price)[0];
      if (nearestSupport) {
        slDistance = parseFloat((entry - nearestSupport.price + buffer).toFixed(1));
        slReason = `Dưới vùng ${nearestSupport.label || nearestSupport.price}`;
      }
    } else {
      const nearestResist = keyLevels
        .filter(l => (l.type === 'RESISTANCE' || l.type === 'VAH' || l.type === 'FIBO_RESISTANCE') && l.price > entry + 0.8)
        .sort((a, b) => a.price - b.price)[0];
      if (nearestResist) {
        slDistance = parseFloat((nearestResist.price - entry + buffer).toFixed(1));
        slReason = `Trên vùng ${nearestResist.label || nearestResist.price}`;
      }
    }
  }

  if (!slDistance) {
    slDistance = parseFloat(Math.min(5.5, Math.max(3.6, atr * 1.7)).toFixed(1));
  }
  slDistance = parseFloat(Math.max(MIN_ZONE_SL, Math.min(MAX_ZONE_SL, slDistance)).toFixed(1));

  // 2. Xác định TP1 & TP2 theo vùng Hỗ trợ / Kháng cự / Fibo / Fibo Extension (khớp biên sóng thực chiến 5–9.5đ)
  const minTP1Dist = parseFloat(Math.max(4.5, slDistance * 1.2).toFixed(1));
  const minTP2Dist = parseFloat(Math.max(8.5, Math.min(9.5, slDistance * 1.6)).toFixed(1));

  let tp1Distance = minTP1Dist;
  let tp2Distance = minTP2Dist;

  // Chỉnh sửa khoảng SL/TP khi setup pullback có độ rủi ro rõ ràng
  if (setupType === 'TREND_PULLBACK' && slDistance > 5.8) {
    slDistance = 5.5;
  }

  const targetPool = [];
  if (Array.isArray(keyLevels)) {
    for (const l of keyLevels) {
      if (isLong && (l.type === 'RESISTANCE' || l.type === 'VAH' || l.type === 'FIBO_RESISTANCE') && l.price > entry) {
        targetPool.push(l.price);
      } else if (!isLong && (l.type === 'SUPPORT' || l.type === 'VAL' || l.type === 'FIBO_SUPPORT') && l.price < entry) {
        targetPool.push(l.price);
      }
    }
  }
  if (fiboZones) {
    for (const fp of [
      fiboZones.low, fiboZones.f618, fiboZones.f500, fiboZones.f382, fiboZones.high,
      fiboZones.ext1272Up, fiboZones.ext1618Up, fiboZones.ext1272Down, fiboZones.ext1618Down,
    ]) {
      if (fp && ((isLong && fp > entry) || (!isLong && fp < entry))) targetPool.push(fp);
    }
  }

  const sortedTargets = [...new Set(targetPool.map(p => Number(p.toFixed(1))))]
    .sort((a, b) => (isLong ? a - b : b - a));

  const t1Cand = sortedTargets.find(p => Math.abs(p - entry) >= minTP1Dist);
  if (t1Cand !== undefined) {
    tp1Distance = parseFloat(Math.min(minTP1Dist + 1.5, Math.abs(t1Cand - entry)).toFixed(1));
  }
  const t2Cand = sortedTargets.find(p => Math.abs(p - entry) >= Math.max(minTP2Dist, tp1Distance + 2.0));
  if (t2Cand !== undefined) {
    tp2Distance = parseFloat(Math.min(8.5, Math.abs(t2Cand - entry)).toFixed(1));
  }

  const sl = isLong ? parseFloat((entry - slDistance).toFixed(1)) : parseFloat((entry + slDistance).toFixed(1));
  const tp1 = isLong ? parseFloat((entry + tp1Distance).toFixed(1)) : parseFloat((entry - tp1Distance).toFixed(1));
  const tp2 = isLong ? parseFloat((entry + tp2Distance).toFixed(1)) : parseFloat((entry - tp2Distance).toFixed(1));

  return {
    entry: parseFloat(entry.toFixed(1)),
    sl,
    tp1,
    tp2,
    slDistance,
    tp1Distance,
    tp2Distance,
    slReason,
    rr1: `1:${(tp1Distance / slDistance).toFixed(1)}`,
    rr2: `1:${(tp2Distance / slDistance).toFixed(1)}`,
    liquidityMode,
    scaleOutPct: 50,
    note: `Đánh theo vùng S/R & Fibo (${slReason}); dời hòa vốn khi chạm TP1 (+${tp1Distance}đ) hoặc +4.5đ`,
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

module.exports = {
  detectVSAPatterns,
  detectPlaybookSetup,
  calculateConfidence,
  generateTradePlan,
  buildSeniorReasoning,
};
