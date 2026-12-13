/**
 * AI STOCK HUNTER V5.0 - Per-Stock Behavioral & Volatility DNA Profiler
 * 100% Symbol-Agnostic & Zero Look-Ahead:
 * - Học tính cách biến động riêng của từng cổ phiếu trên cửa sổ trượt 120-240 phiên ĐÃ ĐÓNG:
 *   + Shakeout Reclaim Rate: Tỷ lệ rũ gãy >= 1.15×ATR rồi lấy lại MA9 trong 3p và có lãi T+5
 *   + Breakout Follow-Through vs Fakeout Rate: Nhận diện mã hay kéo xả fake breakout
 *   + MA9 Hold Reliability: Xác suất bám MA9 hướng lên mang lại lợi nhuận T+5
 *   + Whipsaw Index: Mức độ đánh giật cục / râu trên dài bất thường
 * - Tự cập nhật khi tính cách dòng tiền của cổ phiếu thay đổi theo thời gian.
 * - Có cache RAM theo (symbol + lastClosedDate) để quét realtime & backtest siêu nhanh.
 */

const { computeSMASeries, computeWilderATR, median } = require('../engines/features');

const _dnaMemo = new Map();

function round2(v) {
  return Number.isFinite(v) ? parseFloat(v.toFixed(2)) : null;
}

/**
 * Xây dựng Hồ sơ DNA biến động cho 1 mã từ chuỗi nến 1D ĐÃ ĐÓNG (strictly <= yesterday)
 */
function computeStockDnaProfile(symbol, closedDailyBars = [], lookback = 200) {
  if (!Array.isArray(closedDailyBars) || closedDailyBars.length < 40) {
    return {
      symbol,
      available: false,
      sampleBars: closedDailyBars?.length || 0,
      dnaTag: 'INSUFFICIENT_HISTORY',
      dnaTagVi: 'Chưa đủ lịch sử DNA',
      volRegime: 'NORMAL',
      medianAtrPct: null,
      shakeoutSamples: 0,
      shakeoutReclaimRate: null,
      shakeoutAvgT5Pct: null,
      breakoutSamples: 0,
      breakoutFollowThroughRate: null,
      fakeoutRate: null,
      ma9Samples: 0,
      ma9WinRateT5: null,
      ma9AvgT5Pct: null,
      whipsawIndex: null,
      avgT3AbsMovePct: null,
      avgT5MovePct: null,
    };
  }

  const bars = closedDailyBars.length > lookback
    ? closedDailyBars.slice(-lookback)
    : closedDailyBars;
  const lastDate = bars[bars.length - 1]?.dateStr || String(bars.length);
  const memoKey = `${symbol}|${lastDate}|${bars.length}`;
  if (_dnaMemo.has(memoKey)) return _dnaMemo.get(memoKey);

  const n = bars.length;
  const closes = bars.map(b => b.close);
  const ma9 = computeSMASeries(closes, 9);
  const ma20 = computeSMASeries(closes, 20);
  const ma50 = computeSMASeries(closes, 50);

  // Tính ATR14 rolling đơn giản O(N)
  const atrArr = new Array(n).fill(null);
  const trArr = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const b = bars[i];
    const pc = bars[i - 1].close;
    trArr[i] = Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
  }
  let atrSum = 0;
  for (let i = 1; i < n; i++) {
    atrSum += trArr[i];
    if (i >= 14) {
      if (i > 14) atrSum -= trArr[i - 14];
      atrArr[i] = atrSum / 14;
    }
  }

  const atrPcts = [];
  const t3AbsMoves = [];
  const t5Moves = [];

  let shakeoutSamples = 0;
  let shakeoutSuccess = 0;
  let shakeoutT5Sum = 0;

  let breakoutSamples = 0;
  let breakoutFollow = 0;
  let breakoutFake = 0;

  let ma9Samples = 0;
  let ma9Wins = 0;
  let ma9T5Sum = 0;

  let whipsawBars = 0;
  let totalEvalBars = 0;

  // Chừa 5 phiên cuối để đo T+5 hoàn toàn nằm trong lịch sử đã đóng (Zero Look-Ahead!)
  const endIdx = n - 6;
  let lastShakeoutIdx = -10;
  let lastBreakoutIdx = -10;
  let lastMa9Idx = -10;

  for (let i = 20; i <= endIdx; i++) {
    const b = bars[i];
    const prev = bars[i - 1];
    const atr = atrArr[i];
    if (!atr || atr <= 0 || !b.close || b.close <= 0) continue;

    totalEvalBars++;
    const atrPct = (atr / b.close) * 100;
    atrPcts.push(atrPct);

    const ret3 = ((bars[i + 3].close - b.close) / b.close) * 100;
    const ret5 = ((bars[i + 5].close - b.close) / b.close) * 100;
    t3AbsMoves.push(Math.abs(ret3));
    t5Moves.push(ret5);

    const range = Math.max(1, b.high - b.low);
    const upperWick = (b.high - Math.max(b.open, b.close)) / range;
    const clv = (b.close - b.low) / range;
    const prevDir = prev.close >= prev.open ? 1 : -1;
    const curDir = b.close >= b.open ? 1 : -1;
    if ((upperWick >= 0.42 && range >= atr * 0.9) || (prevDir !== curDir && range >= atr * 1.15 && clv < 0.35)) {
      whipsawBars++;
    }

    const m9 = ma9[i];
    const m20 = ma20[i];
    const m50 = ma50[i];
    const notDeepDowntrend = !m50 || b.close >= m50 * 0.94 || (m20 && m20 >= m50 * 0.96);

    // 1. Shakeout & Reclaim DNA (episode-clustered cách nhau >= 5 phiên)
    const dropFromPrev = Math.max(prev.close - b.low, b.open - b.low);
    if (i - lastShakeoutIdx >= 5 && m9 && notDeepDowntrend && dropFromPrev >= atr * 1.15 && b.low < m9 * 0.995) {
      lastShakeoutIdx = i;
      shakeoutSamples++;
      // Kiểm tra xem có lấy lại MA9 trong 1-3 phiên kế tiếp không
      let reclaimed = false;
      let reclaimIdx = -1;
      for (let k = i; k <= Math.min(n - 6, i + 3); k++) {
        if (ma9[k] && bars[k].close >= ma9[k]) {
          reclaimed = true;
          reclaimIdx = k;
          break;
        }
      }
      if (reclaimed && reclaimIdx > 0) {
        const postRet5 = ((bars[reclaimIdx + 5].close - bars[reclaimIdx].close) / bars[reclaimIdx].close) * 100;
        shakeoutT5Sum += postRet5;
        if (postRet5 > 0.5) shakeoutSuccess++;
      }
    }

    // 2. Breakout Follow-Through vs Fakeout DNA (vượt đỉnh 15 phiên)
    if (i - lastBreakoutIdx >= 6 && i >= 16) {
      let hi15 = 0;
      for (let k = i - 15; k < i; k++) if (bars[k].high > hi15) hi15 = bars[k].high;
      if (b.close > hi15 && b.close > b.open) {
        lastBreakoutIdx = i;
        breakoutSamples++;
        const postRet5 = ((bars[i + 5].close - b.close) / b.close) * 100;
        if (postRet5 >= 1.0) breakoutFollow++;
        else if (postRet5 <= -1.0 || bars[i + 2].close < hi15 * 0.985) breakoutFake++;
      }
    }

    // 3. MA9 Hold Reliability DNA (nến xanh bám MA9 hướng lên)
    if (i - lastMa9Idx >= 5 && m9 && ma9[i - 3] && m9 > ma9[i - 3] && b.close >= m9 && Math.abs(b.close - m9) <= atr * 0.9 && clv >= 0.60) {
      lastMa9Idx = i;
      ma9Samples++;
      ma9T5Sum += ret5;
      if (ret5 > 0.5) ma9Wins++;
    }
  }

  const medianAtrPct = round2(median(atrPcts));
  const whipsawIndex = totalEvalBars > 0 ? round2(whipsawBars / totalEvalBars) : null;
  const shakeoutReclaimRate = shakeoutSamples >= 3 ? round2((shakeoutSuccess / shakeoutSamples) * 100) : null;
  const shakeoutAvgT5Pct = shakeoutSamples >= 3 ? round2(shakeoutT5Sum / shakeoutSamples) : null;
  const breakoutFollowThroughRate = breakoutSamples >= 3 ? round2((breakoutFollow / breakoutSamples) * 100) : null;
  const fakeoutRate = breakoutSamples >= 3 ? round2((breakoutFake / breakoutSamples) * 100) : null;
  const ma9WinRateT5 = ma9Samples >= 4 ? round2((ma9Wins / ma9Samples) * 100) : null;
  const ma9AvgT5Pct = ma9Samples >= 4 ? round2(ma9T5Sum / ma9Samples) : null;
  const avgT3AbsMovePct = t3AbsMoves.length > 0 ? round2(t3AbsMoves.reduce((a, b) => a + b, 0) / t3AbsMoves.length) : null;
  const avgT5MovePct = t5Moves.length > 0 ? round2(t5Moves.reduce((a, b) => a + b, 0) / t5Moves.length) : null;

  let volRegime = 'NORMAL';
  if ((medianAtrPct ?? 2.5) <= 2.0 && (whipsawIndex ?? 0.25) <= 0.22) volRegime = 'CALM';
  else if ((medianAtrPct ?? 2.5) >= 3.8 || (whipsawIndex ?? 0.25) >= 0.36) volRegime = 'WILD_WHIPSAW';

  let dnaTag = 'BALANCED';
  let dnaTagVi = 'Cân bằng';
  if (fakeoutRate !== null && fakeoutRate >= 58 && (breakoutFollowThroughRate ?? 100) <= 35) {
    dnaTag = 'FAKEOUT_PRONE';
    dnaTagVi = 'Hay kéo xả Fake Breakout';
  } else if (shakeoutReclaimRate !== null && shakeoutReclaimRate >= 55 && shakeoutSamples >= 4) {
    dnaTag = 'SHAKEOUT_MASTER';
    dnaTagVi = 'Hay rũ giả rồi bật mạnh';
  } else if (ma9WinRateT5 !== null && ma9WinRateT5 >= 58 && (whipsawIndex ?? 0.3) <= 0.26) {
    dnaTag = 'SMOOTH_TRENDER';
    dnaTagVi = 'Đi mượt bám MA9 bài bản';
  } else if (volRegime === 'WILD_WHIPSAW') {
    dnaTag = 'WILD_WHIPSAW';
    dnaTagVi = 'Biến động giật cục mạnh';
  }

  const profile = {
    symbol,
    available: true,
    asOfClosedDate: lastDate,
    sampleBars: n,
    dnaTag,
    dnaTagVi,
    volRegime,
    medianAtrPct,
    shakeoutSamples,
    shakeoutReclaimRate,
    shakeoutAvgT5Pct,
    breakoutSamples,
    breakoutFollowThroughRate,
    fakeoutRate,
    ma9Samples,
    ma9WinRateT5,
    ma9AvgT5Pct,
    whipsawIndex,
    avgT3AbsMovePct,
    avgT5MovePct,
  };

  if (_dnaMemo.size > 2000) _dnaMemo.clear();
  _dnaMemo.set(memoKey, profile);
  return profile;
}

/**
 * Tính điểm điều chỉnh có giới hạn [-6, +6] dựa trên độ khớp giữa chiến lược và DNA thực chứng của chính cổ phiếu
 */
function scoreDnaStrategyFit(dnaProfile, strategyId) {
  if (!dnaProfile || !dnaProfile.available) return { delta: 0, reason: null };
  let delta = 0;
  let reason = null;

  if (strategyId === 'S02' && dnaProfile.dnaTag === 'FAKEOUT_PRONE') {
    delta = -5;
    reason = `DNA_FAKEOUT_PRONE (${dnaProfile.fakeoutRate}% breakout bị xả)`;
  } else if ((strategyId === 'S08' || strategyId === 'S06' || strategyId === 'S09') && dnaProfile.dnaTag === 'SHAKEOUT_MASTER') {
    delta = 4;
    reason = `DNA_SHAKEOUT_MASTER (${dnaProfile.shakeoutReclaimRate}% rũ rồi bật)`;
  } else if ((strategyId === 'S10' || strategyId === 'S01') && dnaProfile.dnaTag === 'SMOOTH_TRENDER') {
    delta = 4;
    reason = `DNA_SMOOTH_TRENDER (MA9 win T+5 ${dnaProfile.ma9WinRateT5}%)`;
  } else if (dnaProfile.dnaTag === 'WILD_WHIPSAW' && ['S01', 'S02', 'S10'].includes(strategyId)) {
    delta = -3;
    reason = `DNA_WILD_WHIPSAW (ATR ${dnaProfile.medianAtrPct}%, đánh giật cục)`;
  }

  return { delta: Math.max(-6, Math.min(6, delta)), reason };
}

function clearDnaCache() {
  _dnaMemo.clear();
}

module.exports = {
  computeStockDnaProfile,
  scoreDnaStrategyFit,
  clearDnaCache,
};
