/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║   📊 VN30F v4.0 — LỚP 3: Flow Engine                       ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  Delta/CVD, Aggression, Absorption, Liquidity Sweep,         ║
 * ║  Price Velocity, Directional Efficiency                      ║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const { config } = require('../config');

/**
 * Phân tích Flow (Delta/CVD proxy) từ data intraday 1 phút
 * [FIX-05]: L0/L1 Signed-Volume Proxy (ước tính từ Close vs Open), không phải L2 aggressive order tape.
 */
function analyzeFlow(intradayData) {
  if (!intradayData || !intradayData.c || intradayData.c.length < 5) {
    return _emptyFlow();
  }

  const { o, c, v, t } = intradayData;
  const todayStart = _getTodayStartTs(t);

  let totalBuy = 0;
  let totalSell = 0;
  let totalNeutral = 0;
  const deltaPerBar = [];
  let cvd = 0;
  const cvdHistory = [];

  for (let i = 0; i < c.length; i++) {
    if (t && t[i] < todayStart) continue;
    const vol = v ? v[i] : 0;
    const barOpen = o ? o[i] : c[i];
    const barClose = c[i];

    let buyVol = 0, sellVol = 0;

    if (barClose > barOpen) {
      buyVol = vol;
    } else if (barClose < barOpen) {
      sellVol = vol;
    } else {
      // Doji: dùng so với bar trước
      const prev = i > 0 ? c[i - 1] : barOpen;
      if (barClose > prev) buyVol = vol;
      else if (barClose < prev) sellVol = vol;
      else totalNeutral += vol;
    }

    totalBuy += buyVol;
    totalSell += sellVol;

    const barDelta = buyVol - sellVol;
    deltaPerBar.push(barDelta);
    cvd += barDelta;
    cvdHistory.push(cvd);
  }

  const totalVol = totalBuy + totalSell + totalNeutral;

  // Delta analysis
  const recentDelta = deltaPerBar.slice(-10);
  const deltaTrend = recentDelta.length >= 3
    ? (recentDelta.slice(-3).reduce((s, d) => s + d, 0) > 0 ? 'POSITIVE' : 'NEGATIVE')
    : 'NEUTRAL';

  // CVD direction
  const cvdRecent = cvdHistory.slice(-10);
  let cvdDirection = 'FLAT';
  if (cvdRecent.length >= 5) {
    const cvdStart = cvdRecent[0];
    const cvdEnd = cvdRecent[cvdRecent.length - 1];
    if (cvdEnd > cvdStart + 200) cvdDirection = 'RISING';
    else if (cvdEnd < cvdStart - 200) cvdDirection = 'FALLING';
  }

  // Divergence: Price tăng nhưng CVD giảm (hoặc ngược lại)
  let divergence = null;
  if (intradayData.c.length >= 20) {
    const priceStart = intradayData.c[intradayData.c.length - 20];
    const priceEnd = intradayData.c[intradayData.c.length - 1];
    const priceUp = priceEnd > priceStart + 1;
    const priceDown = priceEnd < priceStart - 1;
    const cvdUp = cvdDirection === 'RISING';
    const cvdDown = cvdDirection === 'FALLING';

    if (priceUp && cvdDown) divergence = 'BEARISH_DIVERGENCE';
    else if (priceDown && cvdUp) divergence = 'BULLISH_DIVERGENCE';
  }

  return {
    isProxy: true, // [FIX-05] Marked as signed-volume proxy
    delta: {
      current: deltaPerBar.length > 0 ? deltaPerBar[deltaPerBar.length - 1] : 0,
      cumulative: cvd,
      trend: deltaTrend,
      recentSum: recentDelta.reduce((s, d) => s + d, 0),
    },
    cvd: {
      value: cvd,
      direction: cvdDirection,
      divergence,
    },
    aggression: {
      buyVol: totalBuy,
      sellVol: totalSell,
      neutralVol: totalNeutral,
      totalVol,
      ratio: totalSell > 0 ? parseFloat((totalBuy / totalSell).toFixed(2)) : 999,
      dominant: totalBuy > totalSell * 1.15 ? 'BUYERS' : totalSell > totalBuy * 1.15 ? 'SELLERS' : 'BALANCED',
    },
    totalBars: deltaPerBar.length,
  };
}

/**
 * [FIX-06]: Phát hiện Sell/Buy Absorption Candidate
 * So sánh 3-bar sum volume vs baseline trung bình 3 bar (không bao gồm cluster kiểm tra).
 * Kiểm tra đầy đủ nến trong cụm.
 */
function detectAbsorption(intradayData) {
  if (!intradayData || !intradayData.c || intradayData.c.length < 15) {
    return { detected: null, level: null, confidence: 0 };
  }

  const { o, c, v, h, l } = intradayData;
  const start = Math.max(0, c.length - 15);
  const recentCloses = c.slice(start);
  const recentVols = v ? v.slice(start) : [];
  const recentOpens = o ? o.slice(start) : recentCloses;
  const recentLows = l ? l.slice(start) : recentCloses;
  const recentHighs = h ? h.slice(start) : recentCloses;

  // Check các nhóm 3 bar gần đây
  for (let i = recentCloses.length - 3; i >= recentCloses.length - 9 && i >= 0; i -= 3) {
    if (i + 2 >= recentCloses.length) continue;

    // Baseline tính từ các bar trước cụm 3 bar này
    const priorVols = recentVols.slice(0, i);
    const baselineAvg = priorVols.length > 0
      ? priorVols.reduce((s, x) => s + x, 0) / priorVols.length
      : (recentVols.reduce((s, x) => s + x, 0) / recentVols.length);

    const clusterVols = recentVols.slice(i, i + 3);
    const totalClusterVol = clusterVols.reduce((s, x) => s + x, 0);
    const expectedClusterVol = baselineAvg * 3;
    const volRatio = expectedClusterVol > 0 ? totalClusterVol / expectedClusterVol : 1;

    const priceMove = recentCloses[i + 2] - recentCloses[i];

    // Sell Absorption: Cụm 3 nến áp lực bán (tất cả c <= o), vol cao (>= 1.5x baseline) nhưng giá không giảm sâu (> -1.5đ)
    const isSellBars = [0, 1, 2].every(j => recentCloses[i + j] <= recentOpens[i + j]);
    if (isSellBars && volRatio >= 1.5 && priceMove > -1.5) {
      const absorptionLevel = Math.min(...recentLows.slice(i, i + 3));
      return {
        detected: 'SELL_ABSORPTION_CANDIDATE',
        level: parseFloat(absorptionLevel.toFixed(1)),
        confidence: Math.min(85, Math.round(50 + volRatio * 15)),
        volRatio: parseFloat(volRatio.toFixed(2)),
        description: `Lực bán lớn tại ${absorptionLevel.toFixed(1)} nhưng giá không giảm sâu (${priceMove.toFixed(1)}đ, Vol x${volRatio.toFixed(2)}) → CẦU hấp thụ tiềm năng`,
        actionTip: `Có lực đỡ gom hàng quanh ${absorptionLevel.toFixed(1)} → Không Short đuổi ở vùng này`,
      };
    }

    // Buy Absorption: Cụm 3 nến nỗ lực mua (tất cả c >= o), vol cao (>= 1.5x baseline) nhưng giá không bứt phá (< 1.5đ)
    const isBuyBars = [0, 1, 2].every(j => recentCloses[i + j] >= recentOpens[i + j]);
    if (isBuyBars && volRatio >= 1.5 && priceMove < 1.5) {
      const absorptionLevel = Math.max(...recentHighs.slice(i, i + 3));
      return {
        detected: 'BUY_ABSORPTION_CANDIDATE',
        level: parseFloat(absorptionLevel.toFixed(1)),
        confidence: Math.min(85, Math.round(50 + volRatio * 15)),
        volRatio: parseFloat(volRatio.toFixed(2)),
        description: `Lực mua lớn tại ${absorptionLevel.toFixed(1)} nhưng giá không bứt phá (${priceMove.toFixed(1)}đ, Vol x${volRatio.toFixed(2)}) → CUNG đè tiềm năng`,
        actionTip: `Có lực đè bán chặn quanh ${absorptionLevel.toFixed(1)} → Không Long đuổi ở vùng này`,
      };
    }
  }

  return { detected: null, level: null, confidence: 0 };
}

/**
 * Phát hiện Liquidity Sweep
 * Giá phá qua S/R → ngay lập tức reverse mạnh = stop hunt / sweep
 */
function detectLiquiditySweep(intradayData, keyLevels) {
  if (!intradayData || !intradayData.c || intradayData.c.length < 10 || !keyLevels) {
    return { detected: false };
  }

  const { h, l, c, t } = intradayData;
  const highs = h || c;
  const lows = l || c;

  // Check 10 bars gần nhất
  const start = Math.max(0, c.length - 10);

  for (let i = start; i < c.length - 2; i++) {
    for (const level of keyLevels) {
      if (!level.price) continue;

      // Sweep down: Giá phá dưới support → reverse lên
      if (level.type === 'SUPPORT' || level.type === 'VAL') {
        if (lows[i] < level.price - 1 && lows[i + 1] > level.price - 2) {
          const sweepDepth = level.price - lows[i];
          const recovery = c[Math.min(i + 2, c.length - 1)] - lows[i];
          if (recovery >= sweepDepth * 1.5 && recovery >= 3) {
            return {
              detected: true,
              direction: 'DOWN_THEN_UP',
              level: level.price,
              sweepLow: parseFloat(lows[i].toFixed(1)),
              recoveryPts: parseFloat(recovery.toFixed(1)),
              description: `Quét thanh khoản dưới ${level.price.toFixed(1)} → bật ngược ${recovery.toFixed(1)} điểm`,
              actionTip: `Đã có bẫy rũ bỏ đáy dưới ${level.price.toFixed(1)} → Ưu tiên canh Long khi giá test lại hỗ trợ`,
              signal: 'BULLISH',
            };
          }
        }
      }

      // Sweep up: Giá phá trên resistance → reverse xuống
      if (level.type === 'RESISTANCE' || level.type === 'VAH') {
        if (highs[i] > level.price + 1 && highs[i + 1] < level.price + 2) {
          const sweepHeight = highs[i] - level.price;
          const decline = highs[i] - c[Math.min(i + 2, c.length - 1)];
          if (decline >= sweepHeight * 1.5 && decline >= 3) {
            return {
              detected: true,
              direction: 'UP_THEN_DOWN',
              level: level.price,
              sweepHigh: parseFloat(highs[i].toFixed(1)),
              declinePts: parseFloat(decline.toFixed(1)),
              description: `Quét thanh khoản trên ${level.price.toFixed(1)} → rơi ngược ${decline.toFixed(1)} điểm`,
              actionTip: `Đã có bẫy kéo vượt đỉnh ${level.price.toFixed(1)} rồi xả → Ưu tiên canh Short khi giá hồi lên gần cản`,
              signal: 'BEARISH',
            };
          }
        }
      }
    }
  }

  return { detected: false };
}

/**
 * Tính Price Velocity (tốc độ biến động giá)
 */
function calculateVelocity(intradayData) {
  if (!intradayData || !intradayData.c || intradayData.c.length < 5) {
    return { current: 0, avg: 0, isImpulse: false, label: 'Bình thường', actionAdvice: 'Biến động ổn định → Thích hợp đi lệnh theo kế hoạch' };
  }

  const { c, t } = intradayData;

  const recentLen = Math.min(10, c.length);
  const velocities = [];

  for (let i = c.length - recentLen; i < c.length - 1; i++) {
    const move = Math.abs(c[i + 1] - c[i]);
    velocities.push(move);
  }

  const current = velocities.length > 0 ? velocities[velocities.length - 1] : 0;
  const avg = velocities.length > 0 ? velocities.reduce((s, v) => s + v, 0) / velocities.length : 0;

  const move5 = Math.abs(c[c.length - 1] - c[Math.max(0, c.length - 6)]);
  const velocity5 = move5 / 5;

  const isImpulse = velocity5 >= 1.5;
  let label = 'Bình thường';
  let actionAdvice = 'Biến động ổn định → Thích hợp đi lệnh theo kế hoạch';

  if (velocity5 >= 3) {
    label = 'Cực nhanh (Giật mạnh)';
    actionAdvice = '⚠️ Dễ bị quét Stoploss, tuyệt đối không mua/bán đuổi';
  } else if (velocity5 >= 1.5) {
    label = 'Rất nhanh';
    actionAdvice = '⚠️ Đợi giá test lại vùng cân bằng, tránh fomo';
  } else if (velocity5 >= 0.8) {
    label = 'Nhanh';
    actionAdvice = 'Đi lệnh dứt khoát khi chạm điểm vào';
  } else if (velocity5 < 0.3) {
    label = 'Chậm / Tích lũy';
    actionAdvice = 'Thị trường đi ngang, kiên nhẫn chờ sóng';
  }

  return {
    current: parseFloat(velocity5.toFixed(2)),
    avg: parseFloat(avg.toFixed(2)),
    isImpulse,
    label,
    actionAdvice,
    move5Pts: parseFloat(move5.toFixed(1)),
    direction: c[c.length - 1] > c[Math.max(0, c.length - 6)] ? 'UP' : 'DOWN',
  };
}

/**
 * Tính Directional Efficiency
 * Efficiency = Net Price Movement / Total Absolute Movement
 */
function calculateEfficiency(intradayData, lookback = 20) {
  if (!intradayData || !intradayData.c || intradayData.c.length < lookback) {
    return { value: 0.5, label: 'Đang theo dõi', actionAdvice: 'Chưa đủ dữ liệu sóng' };
  }

  const c = intradayData.c;
  const start = c.length - lookback;
  const netMove = Math.abs(c[c.length - 1] - c[start]);

  let totalMove = 0;
  for (let i = start + 1; i < c.length; i++) {
    totalMove += Math.abs(c[i] - c[i - 1]);
  }

  const efficiency = totalMove > 0 ? netMove / totalMove : 0;

  let label = 'Bình thường';
  let actionAdvice = 'Giao dịch tỷ trọng vừa phải';

  if (efficiency >= 0.7) {
    label = 'Sóng rất sạch (Dứt khoát)';
    actionAdvice = '✅ Tự tin bám theo xu hướng chính';
  } else if (efficiency >= 0.5) {
    label = 'Sóng khá dứt khoát';
    actionAdvice = '✅ Bám theo sóng, giữ vị thế theo target';
  } else if (efficiency >= 0.35) {
    label = 'Bình thường';
    actionAdvice = 'Giao dịch theo các mốc hỗ trợ / kháng cự';
  } else if (efficiency >= 0.2) {
    label = 'Nhiễu nhiều (Giằng co)';
    actionAdvice = '⚠️ Đứng ngoài hoặc đánh ngắn, chốt lời nhanh';
  } else {
    label = 'Đấu giá 2 chiều (Chop)';
    actionAdvice = '⚠️ Hạn chế giao dịch, chờ bứt phá khỏi vùng hộp';
  }

  return {
    value: parseFloat(efficiency.toFixed(2)),
    label,
    actionAdvice,
    netMove: parseFloat(netMove.toFixed(1)),
    totalMove: parseFloat(totalMove.toFixed(1)),
  };
}

// ─── MULTI-TIMEFRAME SUPPLY & DEMAND ANALYSIS (1m, 3m, 5m, 15m) ───
/**
 * Phân tích Cung Cầu F1 đa khung thời gian (1p, 3p, 5p, 15p)
 * Xác định Cung đè, Cầu đỡ, Kiệt bán ở đáy, Kiệt mua ở đỉnh
 */
function analyzeMultiTFSupplyDemand(intradayData) {
  if (!intradayData || !intradayData.c || intradayData.c.length < 5) {
    return {
      consensus: 'NEUTRAL',
      summaryText: '⚪ Cung cầu cân bằng / Chưa đủ dữ liệu nến',
      exhaustion: null,
      rejection: null,
      tf1m: null, tf3m: null, tf5m: null, tf15m: null,
    };
  }

  const { o, h, l, c, v, t } = intradayData;
  const todayStart = _getTodayStartTs(t);

  // Lọc nến của ngày hôm nay
  const todayBars = [];
  for (let i = 0; i < c.length; i++) {
    if (t && t[i] < todayStart) continue;
    todayBars.push({
      o: o ? o[i] : c[i],
      h: h ? h[i] : c[i],
      l: l ? l[i] : c[i],
      c: c[i],
      v: v ? v[i] : 1,
      t: t ? t[i] : 0,
    });
  }

  if (todayBars.length < 3) {
    return {
      consensus: 'NEUTRAL',
      summaryText: '⚪ Đầu phiên: Đang thiết lập cấu trúc cung cầu F1',
      exhaustion: null,
      rejection: null,
      tf1m: null, tf3m: null, tf5m: null, tf15m: null,
    };
  }

  // [FIX-07]: Helper tạo nến đa khung từ mảng 1p theo timestamp calendar, không cross ranh giới phiên
  function resampleCandles(bars, periodMinutes) {
    if (periodMinutes === 1) return bars;
    const periodSeconds = periodMinutes * 60;
    const buckets = new Map();

    for (const b of bars) {
      const t = b.t || 0;
      // Key theo mốc thời gian chẵn của period
      const bucketTs = Math.floor(t / periodSeconds) * periodSeconds;

      if (!buckets.has(bucketTs)) {
        buckets.set(bucketTs, []);
      }
      buckets.get(bucketTs).push(b);
    }

    const candles = [];
    for (const [bucketTs, chunk] of buckets.entries()) {
      if (chunk.length === 0) continue;
      candles.push({
        o: chunk[0].o,
        h: Math.max(...chunk.map(b => b.h)),
        l: Math.min(...chunk.map(b => b.l)),
        c: chunk[chunk.length - 1].c,
        v: chunk.reduce((s, b) => s + b.v, 0),
        delta: chunk.reduce((s, b) => s + (b.c > b.o ? b.v : (b.c < b.o ? -b.v : 0)), 0),
        t: chunk[chunk.length - 1].t,
        bucketTs,
        barCount: chunk.length,
      });
    }
    return candles;
  }

  function evaluateCandleTF(candles, tfLabel) {
    if (!candles || candles.length === 0) return null;
    const last = candles[candles.length - 1];
    const prev = candles.length > 1 ? candles[candles.length - 2] : last;

    const range = Math.max(0.1, last.h - last.l);
    const upperWick = last.h - Math.max(last.o, last.c);
    const lowerWick = Math.min(last.o, last.c) - last.l;
    const body = Math.abs(last.c - last.o);

    const upperWickPct = (upperWick / range) * 100;
    const lowerWickPct = (lowerWick / range) * 100;
    const bodyPct = (body / range) * 100;

    // Tính volume trung bình 10 nến gần nhất
    const recent = candles.slice(-10);
    const avgVol = recent.reduce((s, c) => s + c.v, 0) / recent.length;
    const volRatio = avgVol > 0 ? last.v / avgVol : 1;

    let signal = 'BALANCED';
    let label = 'Cân bằng';

    if (upperWickPct >= 42 && last.c <= last.o + 0.3) {
      signal = 'UPPER_REJECTION';
      label = `Cung đè đỉnh (râu trên ${Math.round(upperWickPct)}%)`;
    } else if (lowerWickPct >= 42 && last.c >= last.o - 0.3) {
      signal = 'LOWER_ABSORPTION';
      label = `Cầu đỡ đáy (rút chân ${Math.round(lowerWickPct)}%)`;
    } else if (volRatio < 0.55 && last.h >= prev.h - 0.5) {
      signal = 'DEMAND_EXHAUSTION';
      label = 'Kiệt cầu ở vùng cao';
    } else if (volRatio < 0.55 && last.l <= prev.l + 0.5) {
      signal = 'SUPPLY_EXHAUSTION';
      label = 'Kiệt bán ở vùng thấp';
    } else if (last.c > last.o && bodyPct >= 50 && (last.delta || 0) >= 0) {
      signal = 'BULLISH_EXPANSION';
      label = 'Cầu chủ động đẩy giá';
    } else if (last.c < last.o && bodyPct >= 50 && (last.delta || 0) <= 0) {
      signal = 'BEARISH_EXPANSION';
      label = 'Cung chủ động ép giá';
    }

    return {
      tf: tfLabel,
      signal,
      label,
      upperWickPct: Math.round(upperWickPct),
      lowerWickPct: Math.round(lowerWickPct),
      bodyPct: Math.round(bodyPct),
      volRatio: parseFloat(volRatio.toFixed(2)),
      delta: last.delta || 0,
      close: last.c,
      high: last.h,
      low: last.l,
    };
  }

  const tf1 = evaluateCandleTF(todayBars.map(b => ({ ...b, delta: b.c > b.o ? b.v : (b.c < b.o ? -b.v : 0) })), '1p');
  const tf3 = evaluateCandleTF(resampleCandles(todayBars, 3), '3p');
  const tf5 = evaluateCandleTF(resampleCandles(todayBars, 5), '5p');
  const tf15 = evaluateCandleTF(resampleCandles(todayBars, 15), '15p');

  // Đánh giá đồng thuận đa khung (Consensus)
  let bullishCount = 0;
  let bearishCount = 0;

  const tfs = [tf1, tf3, tf5, tf15].filter(Boolean);
  for (const t of tfs) {
    if (t.signal === 'LOWER_ABSORPTION' || t.signal === 'SUPPLY_EXHAUSTION' || t.signal === 'BULLISH_EXPANSION') {
      bullishCount++;
    } else if (t.signal === 'UPPER_REJECTION' || t.signal === 'DEMAND_EXHAUSTION' || t.signal === 'BEARISH_EXPANSION') {
      bearishCount++;
    }
  }

  let consensus = 'NEUTRAL';
  let summaryText = '⚪ Cung cầu cân bằng, chưa có phe áp đảo';
  let exhaustion = null;
  let rejection = null;

  if (bearishCount >= 3 || (tf5?.signal === 'UPPER_REJECTION' && tf15?.signal === 'DEMAND_EXHAUSTION') || (tf3?.signal === 'UPPER_REJECTION' && tf5?.signal === 'BEARISH_EXPANSION')) {
    consensus = 'BEARISH';
    rejection = 'UPPER_REJECTION';
    summaryText = `🔴 Cung đè chiếm ưu thế (${tf5?.label || tf3?.label || 'Râu trên xả hàng'}), áp lực bán đè`;
  } else if (bullishCount >= 3 || (tf5?.signal === 'LOWER_ABSORPTION' && tf15?.signal === 'SUPPLY_EXHAUSTION') || (tf3?.signal === 'LOWER_ABSORPTION' && tf5?.signal === 'BULLISH_EXPANSION')) {
    consensus = 'BULLISH';
    rejection = 'LOWER_ABSORPTION';
    summaryText = `🟢 Cầu đỡ chiếm ưu thế (${tf5?.label || tf3?.label || 'Rút chân gom hàng'}), lực hấp thụ tốt`;
  } else if (tf15?.signal === 'DEMAND_EXHAUSTION' || tf5?.signal === 'DEMAND_EXHAUSTION') {
    exhaustion = 'DEMAND_EXHAUSTION';
    summaryText = `⚠️ Kiệt cầu vùng giá cao (${tf5?.label || 'Volume teo tóp khi vượt đỉnh'}) → Cẩn trọng bẫy Long`;
  } else if (tf15?.signal === 'SUPPLY_EXHAUSTION' || tf5?.signal === 'SUPPLY_EXHAUSTION') {
    exhaustion = 'SUPPLY_EXHAUSTION';
    summaryText = `⚡ Kiệt cung vùng hỗ trợ (${tf5?.label || 'Volume bán cạn kiệt'}) → Cẩn trọng bẫy Short`;
  } else if (tf1?.signal === 'UPPER_REJECTION' || tf3?.signal === 'UPPER_REJECTION') {
    summaryText = `🔴 Ngắn hạn 1p-3p có nến râu trên xả hàng, cản trên đang đè`;
  } else if (tf1?.signal === 'LOWER_ABSORPTION' || tf3?.signal === 'LOWER_ABSORPTION') {
    summaryText = `🟢 Ngắn hạn 1p-3p có nến rút chân đỡ giá, hỗ trợ dưới đang hấp thụ`;
  }

  return {
    consensus,
    summaryText,
    exhaustion,
    rejection,
    bullishCount,
    bearishCount,
    tf1m: tf1,
    tf3m: tf3,
    tf5m: tf5,
    tf15m: tf15,
  };
}

/**
 * Bộ nhớ lực Cầu / Cung tích lũy cửa sổ trượt 15p & 25p (không bị nhiễu CVD sáng),
 * Xung lực đẩy 1M >= 1,800 HĐ (User Rule #5), và Nhận diện nhịp nghỉ sau kéo mạnh
 * (User Rule #6: chặn lỗi thấy giá giảm >60% cây kéo gần nhất mà Short ngược sóng cầu!).
 */
function analyzeRollingWaveAndThrust(intradayData, liveOrderFlow = null) {
  const empty = {
    activeWave: 'NEUTRAL',
    netMove15: 0,
    ratio15: 1,
    netDelta15: 0,
    netMove25: 0,
    ratio25: 1,
    netDelta25: 0,
    demandThrust1800Now: false,
    supplyThrust1800Now: false,
    recentDemandThrust: null,
    recentSupplyThrust: null,
    isBullishRestPullback: false,
    isBearishRestPullback: false,
    bullishPullbackResumeNow: false,
    bearishPullbackResumeNow: false,
    pullbackInfo: null,
    summaryText: '⚪ Chưa đủ nến đọc sóng trượt 15–25p',
  };

  if (!intradayData || !Array.isArray(intradayData.c) || intradayData.c.length < 4) {
    return empty;
  }

  const { o, h, l, c, v, t } = intradayData;
  const todayStart = _getTodayStartTs(t);
  const todayBars = [];

  for (let i = 0; i < c.length; i++) {
    if (t && t[i] < todayStart) continue;
    const open = Number(o ? o[i] : c[i]);
    const close = Number(c[i]);
    const high = Number(h ? Math.max(h[i], open, close) : Math.max(open, close));
    const low = Number(l ? Math.min(l[i], open, close) : Math.min(open, close));
    const vol = Math.max(0, Number(v ? v[i] : 0));
    const range = Math.max(0.1, high - low);
    const body = Math.abs(close - open);
    const upperWick = high - Math.max(open, close);
    const lowerWick = Math.min(open, close) - low;
    const closePos = (close - low) / range;

    // Phân bổ lực Mua/Bán mượt theo vị trí đóng cửa & hấp thụ râu nến (độ phân tách rõ để không nén sóng mạnh về ~1.08)
    let buyShare = 0.5;
    if (range > 0.1) {
      const bodyBias = close > open
        ? (body >= range * 0.45 ? 0.22 : 0.14)
        : (close < open ? (body >= range * 0.45 ? -0.22 : -0.14) : 0);
      const wickAdj = ((lowerWick - upperWick) / range) * 0.12;
      buyShare = Math.max(0.08, Math.min(0.92, 0.5 + (closePos - 0.5) * 0.62 + bodyBias + wickAdj));
    } else if (close > open) {
      buyShare = 0.72;
    } else if (close < open) {
      buyShare = 0.28;
    }
    const buyVol = vol * buyShare;
    const sellVol = Math.max(0, vol - buyVol);

    todayBars.push({
      o: open,
      h: high,
      l: low,
      c: close,
      v: vol,
      t: t ? t[i] : 0,
      isGreen: close >= open,
      isStrictGreen: close > open,
      isStrictRed: close < open,
      body,
      upperWick,
      lowerWick,
      buyVol,
      sellVol,
    });
  }

  if (todayBars.length < 4) {
    return empty;
  }

  const last = todayBars[todayBars.length - 1];
  const calcWindow = (bars) => {
    const buyVol = bars.reduce((s, b) => s + b.buyVol, 0);
    const sellVol = bars.reduce((s, b) => s + b.sellVol, 0);
    const high = Math.max(...bars.map(b => b.h));
    const low = Math.min(...bars.map(b => b.l));
    return {
      netMove: Number((bars[bars.length - 1].c - bars[0].o).toFixed(2)),
      high: Number(high.toFixed(1)),
      low: Number(low.toFixed(1)),
      buyVol: Math.round(buyVol),
      sellVol: Math.round(sellVol),
      ratio: Number((buyVol / Math.max(1, sellVol)).toFixed(2)),
      netDelta: Math.round(buyVol - sellVol),
    };
  };

  const w15 = calcWindow(todayBars.slice(-15));
  const w25 = calcWindow(todayBars.slice(-25));
  const w30 = calcWindow(todayBars.slice(-30));
  const w20 = calcWindow(todayBars.slice(-20));
  const w10 = calcWindow(todayBars.slice(-10));
  const flowRegime = liveOrderFlow?.flowRegime || 'NEUTRAL';

  let activeWave = 'NEUTRAL';
  const strongDemandWave = (
    (w15.netMove >= 3.0 && w15.ratio >= 1.25) ||
    (w25.netMove >= 4.5 && w25.ratio >= 1.22) ||
    (w30.netMove >= 6.0 && w30.ratio >= 1.18 && last.c >= w30.low + (w30.high - w30.low) * 0.45) ||
    (w15.netMove >= 2.2 && flowRegime === 'STRONG_DEMAND_INFLOW' && w15.ratio >= 1.12)
  );
  const strongSupplyWave = (
    (w15.netMove <= -3.0 && w15.ratio <= 0.80) ||
    (w25.netMove <= -4.5 && w25.ratio <= 0.82) ||
    (w30.netMove <= -6.0 && w30.ratio <= 0.85 && last.c <= w30.high - (w30.high - w30.low) * 0.45) ||
    (w15.netMove <= -2.2 && flowRegime === 'STRONG_SUPPLY_OUTFLOW' && w15.ratio <= 0.89)
  );
  if (strongDemandWave && !strongSupplyWave) activeWave = 'STRONG_DEMAND_WAVE';
  else if (strongSupplyWave && !strongDemandWave) activeWave = 'STRONG_SUPPLY_WAVE';

  // Helper kiểm tra xung lực đẩy 1M >= 1,800 HĐ (1 cây hoặc cụm 2-3 cây cùng màu đẩy liên tiếp)
  const detectThrustAt = (endIdx, isLong) => {
    if (endIdx < 0 || endIdx >= todayBars.length) return null;
    const cur = todayBars[endIdx];
    const dirOk = isLong ? cur.isStrictGreen : cur.isStrictRed;
    if (!dirOk) return null;

    const opposingWick = isLong ? cur.upperWick : cur.lowerWick;
    // TH1: 1 cây 1p đẩy rõ >= 1,800 HĐ
    if (cur.v >= 1800 && cur.body >= 0.9 && opposingWick <= Math.max(0.6, cur.body * 0.65)) {
      return {
        kind: 'SINGLE_BAR_1800',
        originPrice: Number((isLong ? cur.l : cur.h).toFixed(1)),
        peakPrice: Number((isLong ? cur.h : cur.l).toFixed(1)),
        thrustVol: Math.round(cur.v),
        barsCount: 1,
        endIdx,
      };
    }

    // TH2: 2 cây cùng màu đẩy liên tiếp (>= +1.8đ, có cây >= 1800 hoặc tổng >= 3000)
    if (endIdx >= 1) {
      const b1 = todayBars[endIdx - 1];
      const same2 = isLong ? b1.isStrictGreen : b1.isStrictRed;
      if (same2) {
        const move2 = isLong ? (cur.c - b1.o) : (b1.o - cur.c);
        const vol2 = b1.v + cur.v;
        const maxBar2 = Math.max(b1.v, cur.v);
        if (move2 >= 1.8 && opposingWick <= 0.7 && (maxBar2 >= 1800 || vol2 >= 3000)) {
          return {
            kind: 'CLUSTER_2BAR_THRUST',
            originPrice: Number((isLong ? Math.min(b1.l, cur.l) : Math.max(b1.h, cur.h)).toFixed(1)),
            peakPrice: Number((isLong ? Math.max(b1.h, cur.h) : Math.min(b1.l, cur.l)).toFixed(1)),
            thrustVol: Math.round(vol2),
            barsCount: 2,
            endIdx,
          };
        }
      }
    }

    // TH3: 3 cây cùng màu đẩy liên tiếp (>= +1.8đ, có cây >= 1800 hoặc tổng >= 3600)
    if (endIdx >= 2) {
      const b1 = todayBars[endIdx - 2];
      const b2 = todayBars[endIdx - 1];
      const same3 = isLong ? (b1.isStrictGreen && b2.isStrictGreen) : (b1.isStrictRed && b2.isStrictRed);
      if (same3) {
        const move3 = isLong ? (cur.c - b1.o) : (b1.o - cur.c);
        const vol3 = b1.v + b2.v + cur.v;
        const maxBar3 = Math.max(b1.v, b2.v, cur.v);
        if (move3 >= 1.8 && opposingWick <= 0.7 && (maxBar3 >= 1800 || vol3 >= 3600)) {
          return {
            kind: 'CLUSTER_3BAR_THRUST',
            originPrice: Number((isLong ? Math.min(b1.l, b2.l, cur.l) : Math.max(b1.h, b2.h, cur.h)).toFixed(1)),
            peakPrice: Number((isLong ? Math.max(b1.h, b2.h, cur.h) : Math.min(b1.l, b2.l, cur.l)).toFixed(1)),
            thrustVol: Math.round(vol3),
            barsCount: 3,
            endIdx,
          };
        }
      }
    }

    return null;
  };

  const demandThrustNowObj = detectThrustAt(todayBars.length - 1, true);
  const supplyThrustNowObj = detectThrustAt(todayBars.length - 1, false);
  const demandThrust1800Now = Boolean(demandThrustNowObj);
  const supplyThrust1800Now = Boolean(supplyThrustNowObj);

  // Ghi nhận cụm đẩy >= 1,800 HĐ gần nhất trong 8 nến vừa qua — CHỈ còn hiệu lực nếu MỌI nến sau đó không phá originPrice!
  let recentDemandThrust = null;
  let recentSupplyThrust = null;
  const minScanIdx = Math.max(0, todayBars.length - 8);
  for (let i = todayBars.length - 1; i >= minScanIdx; i--) {
    if (!recentDemandThrust) {
      const dt = detectThrustAt(i, true);
      if (dt) {
        let intact = true;
        for (let k = i + 1; k < todayBars.length; k++) {
          if (todayBars[k].l < dt.originPrice - 0.2 || todayBars[k].c < dt.originPrice) {
            intact = false;
            break;
          }
        }
        if (intact) {
          recentDemandThrust = {
            originPrice: dt.originPrice,
            peakPrice: dt.peakPrice,
            thrustVol: dt.thrustVol,
            barsAgo: (todayBars.length - 1) - i,
            kind: dt.kind,
          };
        }
      }
    }
    if (!recentSupplyThrust) {
      const st = detectThrustAt(i, false);
      if (st) {
        let intact = true;
        for (let k = i + 1; k < todayBars.length; k++) {
          if (todayBars[k].h > st.originPrice + 0.2 || todayBars[k].c > st.originPrice) {
            intact = false;
            break;
          }
        }
        if (intact) {
          recentSupplyThrust = {
            originPrice: st.originPrice,
            peakPrice: st.peakPrice,
            thrustVol: st.thrustVol,
            barsAgo: (todayBars.length - 1) - i,
            kind: st.kind,
          };
        }
      }
    }
    if (recentDemandThrust && recentSupplyThrust) break;
  }

  // Phát hiện nhịp nghỉ sau kéo mạnh (User Rule #6) — đo đúng các nến SAU đỉnh/đáy cục bộ gần nhất
  const waveLeg20 = Number((w20.high - w20.low).toFixed(2));
  const slice12 = todayBars.slice(-12);
  // Tìm đỉnh/đáy cục bộ trong các nến TRƯỚC nến hiện tại để khi nến hiện tại bật xanh vượt đỉnh (resume), vẫn nhận diện đúng nhịp nghỉ đỏ ngay trước đó!
  const searchEnd12 = Math.max(1, slice12.length - 1);
  let peakIdx12 = 0;
  let troughIdx12 = 0;
  for (let i = 1; i < searchEnd12; i++) {
    if (slice12[i].h > slice12[peakIdx12].h) peakIdx12 = i;
    if (slice12[i].l < slice12[troughIdx12].l) troughIdx12 = i;
  }
  const afterPeakBars = slice12.slice(peakIdx12 + 1);
  const afterTroughBars = slice12.slice(troughIdx12 + 1);
  const prior6BeforeHigh = slice12.slice(Math.max(0, peakIdx12 - 5), peakIdx12 + 1).filter(b => b.isGreen);
  const prior6BeforeLow = slice12.slice(Math.max(0, troughIdx12 - 5), troughIdx12 + 1).filter(b => !b.isGreen);

  let isBullishRestPullback = false;
  let bullishPullbackResumeNow = false;
  let isBearishRestPullback = false;
  let bearishPullbackResumeNow = false;
  let pullbackInfo = null;

  // Chiều TĂNG: đang có sóng cầu mạnh (activeWave === STRONG_DEMAND_WAVE hoặc recentDemandThrust còn hiệu lực)
  const bullContextActive = (activeWave === 'STRONG_DEMAND_WAVE' || (recentDemandThrust && recentDemandThrust.barsAgo >= 1));
  if (bullContextActive && waveLeg20 >= 4.0) {
    const pullbackFromHigh = Number((w10.high - last.c).toFixed(2));
    const redPullbackBars = afterPeakBars.filter(b => b.isStrictRed);
    const pullbackAvgVol = redPullbackBars.length > 0
      ? redPullbackBars.reduce((s, b) => s + b.v, 0) / redPullbackBars.length
      : last.v;
    const priorGreenAvgVol = prior6BeforeHigh.length > 0
      ? prior6BeforeHigh.reduce((s, b) => s + b.v, 0) / prior6BeforeHigh.length
      : (recentDemandThrust?.thrustVol || 1500);
    const ssiStillNotDumping = flowRegime !== 'STRONG_SUPPLY_OUTFLOW';
    const hasPullbackAction = redPullbackBars.length >= 1 && pullbackFromHigh >= 0.4;
    const structureIntact = pullbackFromHigh <= waveLeg20 * 0.62;
    const volConfirmsRest = pullbackAvgVol <= priorGreenAvgVol * 0.85 || w15.ratio >= 1.25;

    if (hasPullbackAction && structureIntact && volConfirmsRest && ssiStillNotDumping) {
      isBullishRestPullback = true;
      pullbackInfo = {
        side: 'BULL_REST',
        pullbackFromExtreme: pullbackFromHigh,
        waveLeg20,
        retraceRatio: Number((pullbackFromHigh / Math.max(0.1, waveLeg20)).toFixed(2)),
        pullbackAvgVol: Math.round(pullbackAvgVol),
        priorImpulseAvgVol: Math.round(priorGreenAvgVol),
      };
      const greenResume = last.isStrictGreen && (last.v >= 800 || flowRegime === 'STRONG_DEMAND_INFLOW') && last.lowerWick >= 0.1;
      const hadPriorRed = todayBars.slice(-4, -1).some(b => b.isStrictRed);
      if (greenResume && hadPriorRed) {
        bullishPullbackResumeNow = true;
      }
    }
  }

  // Chiều GIẢM đối xứng 100%: đang có sóng cung mạnh & giá hồi xanh vol yếu
  const bearContextActive = (activeWave === 'STRONG_SUPPLY_WAVE' || (recentSupplyThrust && recentSupplyThrust.barsAgo >= 1));
  if (!isBullishRestPullback && bearContextActive && waveLeg20 >= 4.0) {
    const bounceFromLow = Number((last.c - w10.low).toFixed(2));
    const greenBounceBars = afterTroughBars.filter(b => b.isStrictGreen);
    const bounceAvgVol = greenBounceBars.length > 0
      ? greenBounceBars.reduce((s, b) => s + b.v, 0) / greenBounceBars.length
      : last.v;
    const priorRedAvgVol = prior6BeforeLow.length > 0
      ? prior6BeforeLow.reduce((s, b) => s + b.v, 0) / prior6BeforeLow.length
      : (recentSupplyThrust?.thrustVol || 1500);
    const ssiStillNotPumping = flowRegime !== 'STRONG_DEMAND_INFLOW';
    const hasBounceAction = greenBounceBars.length >= 1 && bounceFromLow >= 0.4;
    const structureIntact = bounceFromLow <= waveLeg20 * 0.62;
    const volConfirmsRest = bounceAvgVol <= priorRedAvgVol * 0.85 || w15.ratio <= 0.80;

    if (hasBounceAction && structureIntact && volConfirmsRest && ssiStillNotPumping) {
      isBearishRestPullback = true;
      pullbackInfo = {
        side: 'BEAR_REST',
        pullbackFromExtreme: bounceFromLow,
        waveLeg20,
        retraceRatio: Number((bounceFromLow / Math.max(0.1, waveLeg20)).toFixed(2)),
        pullbackAvgVol: Math.round(bounceAvgVol),
        priorImpulseAvgVol: Math.round(priorRedAvgVol),
      };
      const redResume = last.isStrictRed && (last.v >= 800 || flowRegime === 'STRONG_SUPPLY_OUTFLOW') && last.upperWick >= 0.1;
      const hadPriorGreen = todayBars.slice(-4, -1).some(b => b.isStrictGreen);
      if (redResume && hadPriorGreen) {
        bearishPullbackResumeNow = true;
      }
    }
  }

  let summaryText = `⚪ Sóng trượt 15p: ${w15.netMove >= 0 ? '+' : ''}${w15.netMove}đ (Cầu/Cung ${w15.ratio}x)`;
  if (demandThrust1800Now) summaryText = `🟢 XUNG LỰC CẦU ≥1.8k HĐ đẩy mạnh (${demandThrustNowObj.thrustVol} HĐ)`;
  else if (supplyThrust1800Now) summaryText = `🔴 XUNG LỰC CUNG ≥1.8k HĐ ép mạnh (${supplyThrustNowObj.thrustVol} HĐ)`;
  else if (bullishPullbackResumeNow) summaryText = `🟢 Nhịp nghỉ cầu mạnh hoàn tất → Bật xanh tiếp diễn (Cầu/Cung 15p: ${w15.ratio}x)`;
  else if (bearishPullbackResumeNow) summaryText = `🔴 Nhịp nghỉ cung mạnh hoàn tất → Đạp đỏ tiếp diễn (Cầu/Cung 15p: ${w15.ratio}x)`;
  else if (isBullishRestPullback) summaryText = `🟡 Đang nghỉ chỉnh vol thấp trong sóng cầu mạnh (CẤM Short ngược!)`;
  else if (isBearishRestPullback) summaryText = `🟡 Đang hồi nhẹ vol thấp trong sóng cung mạnh (CẤM Long ngược!)`;

  return {
    activeWave,
    netMove15: w15.netMove,
    ratio15: w15.ratio,
    netDelta15: w15.netDelta,
    high15: w15.high,
    low15: w15.low,
    netMove25: w25.netMove,
    ratio25: w25.ratio,
    netDelta25: w25.netDelta,
    demandThrust1800Now,
    supplyThrust1800Now,
    demandThrustNowObj,
    supplyThrustNowObj,
    recentDemandThrust,
    recentSupplyThrust,
    isBullishRestPullback,
    isBearishRestPullback,
    bullishPullbackResumeNow,
    bearishPullbackResumeNow,
    pullbackInfo,
    summaryText,
  };
}

// ─── HELPERS ─────────────────────────────────────────────────
function _getTodayStartTs(timestamps) {
  if (!timestamps || timestamps.length === 0) return 0;
  const lastTs = Number(timestamps[timestamps.length - 1]);
  const refDate = Number.isFinite(lastTs) && lastTs > 0 ? new Date(lastTs * 1000) : new Date();
  // Tính 00:00:00 theo đúng ngày giao dịch Asia/Ho_Chi_Minh (UTC+7) của cây nến cuối cùng (hỗ trợ chuẩn cả Live & Historical Backtest!)
  const vnShifted = new Date(refDate.getTime() + 7 * 3600 * 1000);
  vnShifted.setUTCHours(0, 0, 0, 0);
  return Math.floor((vnShifted.getTime() - 7 * 3600 * 1000) / 1000);
}

function _emptyFlow() {
  return {
    delta: { current: 0, cumulative: 0, trend: 'NEUTRAL', recentSum: 0 },
    cvd: { value: 0, direction: 'FLAT', divergence: null },
    aggression: { buyVol: 0, sellVol: 0, neutralVol: 0, totalVol: 0, ratio: 1, dominant: 'BALANCED' },
    totalBars: 0,
  };
}

module.exports = {
  analyzeFlow,
  detectAbsorption,
  detectLiquiditySweep,
  calculateVelocity,
  calculateEfficiency,
  analyzeMultiTFSupplyDemand,
  analyzeRollingWaveAndThrust,
};

