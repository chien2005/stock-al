/**
 * AI STOCK HUNTER V3.0 - Exit & Position Guardian Engine
 * Nâng cấp V3.0:
 * - Fix P0-02: Trên ngày mua T+0, KHÔNG lấy `quote.lowVnd` cả phiên (trước giờ mua) làm trigger cắt lỗ oan!
 *   Chỉ dùng `price` và các nến 15m đóng cửa SAU `buyTimestamp`!
 * - Bổ sung kiểm tra `maxHoldCalendarDays` (29 ngày lịch) bên cạnh `maxHoldSessions` (19 phiên)
 * - Bổ sung Chốt Lời Từng Phần (`PARTIAL_TP1` 50% khối lượng khả dụng cho vị thế >= 200 cp) + nâng SL về +0.8%
 * - Tinh chỉnh P2 Thesis Invalidation tránh bị rung lắc đầu sáng 09:30 quét non
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { countTradingSessionsBetween, calendarDaysBetween, isLotSettledAt, toVnComponents } = require('../core/calendar');
const { roundToTick, getTickSize } = require('../core/tickRules');

function computeEffectivePostBuyLow(activeLots, quote, feature, currentVnDate) {
  const price = quote.priceVnd;
  const fullDayLow = quote.lowVnd > 0 ? Math.min(quote.lowVnd, price) : price;
  const allBoughtToday = activeLots.every(l => l.buyDate === currentVnDate);
  if (!allBoughtToday) {
    return fullDayLow;
  }

  // Ngày mua T+0: chỉ xét giá hiện tại và đáy của các nến 15m đóng sau buyTimestamp
  let postBuyLow = price;
  const buyMsList = activeLots
    .map(l => (l.buyTimestamp ? new Date(l.buyTimestamp).getTime() : NaN))
    .filter(Number.isFinite);

  if (buyMsList.length > 0 && Array.isArray(feature?.m15?.closedBars)) {
    const earliestBuyMs = Math.min(...buyMsList);
    for (const b of feature.m15.closedBars) {
      if (b.dateStr === currentVnDate && (b.timestamp * 1000) >= earliestBuyMs && b.low > 0) {
        postBuyLow = Math.min(postBuyLow, b.low);
      }
    }
  }
  return postBuyLow;
}

function evaluateExitForSymbol({
  symbol,
  lots = [],
  quote = null,
  feature = null,
  zones = null,
  supplyDemand = null,
  orderbook = null,
  catalystEval = null,
  marketRegime = null,
  dataStatus = 'VALID',
  asOf = new Date(),
}) {
  if (!Array.isArray(lots) || lots.length === 0) return null;

  const activeLots = lots.filter(l => l.qty > 0);
  if (activeLots.length === 0) return null;

  const totalQty = activeLots.reduce((s, l) => s + l.qty, 0);
  const availableQty = activeLots.reduce((s, l) => (
    isLotSettledAt(l, asOf) ? s + Math.max(0, l.qty - (l.reservedSellQty || 0)) : s
  ), 0);
  const lockedQty = totalQty - availableQty;

  // P0: Mất dữ liệu vị thế hoặc dữ liệu cũ
  if (dataStatus !== 'VALID' || !quote || !Number.isFinite(quote.priceVnd) || quote.priceVnd <= 0) {
    return {
      symbol,
      priority: 'P0',
      action: 'DATA_RISK_ALERT',
      totalQty,
      availableQty,
      lockedQty,
      reasonCodes: ['POSITION_DATA_UNAVAILABLE'],
      note: 'Thiếu dữ liệu giá realtime hợp lệ cho vị thế đang giữ — kiểm tra trực tiếp trên bảng điện/broker.',
    };
  }

  const cfgR = STOCK_HUNTER_CONFIG.risk;
  const vnNow = toVnComponents(asOf);
  const currentVnDate = vnNow.dateStr;
  const price = quote.priceVnd;
  const effectiveLow = computeEffectivePostBuyLow(activeLots, quote, feature, currentVnDate);
  const avgEntry = activeLots.reduce((s, l) => s + l.entryPriceVnd * l.qty, 0) / totalQty;
  const grossPnlPct = parseFloat((((price - avgEntry) / avgEntry) * 100).toFixed(2));
  const highestStop = Math.max(...activeLots.map(l => l.stopVnd || 0));

  // P1: Hard Stop Hit (Fix P0-02: dùng effectiveLow thay vì full-day low trên ngày mua T+0!)
  const alreadyBreached = activeLots.some(l => l.stopBreached === true);
  const isHardStopHit = alreadyBreached || price <= highestStop || effectiveLow <= highestStop;
  if (isHardStopHit) {
    if (quote.isLimitDownLocked) {
      return {
        symbol,
        priority: 'P1',
        action: 'EXIT_UNFILLED_LIMIT_DOWN',
        totalQty,
        availableQty,
        lockedQty,
        avgEntryVnd: Math.round(avgEntry),
        observedPriceVnd: price,
        plannedStopVnd: highestStop,
        grossPnlPct,
        reasonCodes: ['HARD_STOP_HIT', 'LIMIT_DOWN_NO_BID'],
        note: `Chạm SL ${highestStop.toLocaleString('vi-VN')}đ nhưng đang giảm sàn mất thanh khoản bên mua.`,
      };
    }

    if (availableQty <= 0) {
      return {
        symbol,
        priority: 'P1',
        action: 'EXIT_PENDING_LOCKED',
        totalQty,
        availableQty,
        lockedQty,
        avgEntryVnd: Math.round(avgEntry),
        observedPriceVnd: price,
        plannedStopVnd: highestStop,
        grossPnlPct,
        reasonCodes: ['HARD_STOP_HIT', 'TPLUS2_LOCKED'],
        note: `Giá ${price.toLocaleString('vi-VN')}đ chạm/thủng SL ${highestStop.toLocaleString('vi-VN')}đ (${grossPnlPct}%), hàng T+2 chưa về (${lockedQty} cp). Chờ phiên chiều hàng về xử lý ngay!`,
      };
    }

    return {
      symbol,
      priority: 'P1',
      action: 'EXIT',
      totalQty,
      availableQty,
      lockedQty,
      avgEntryVnd: Math.round(avgEntry),
      observedPriceVnd: price,
      plannedStopVnd: highestStop,
      grossPnlPct,
      reasonCodes: ['HARD_STOP_HIT'],
      note: `CẮT LỖ KỶ LUẬT: Giá chạm/thủng SL ${highestStop.toLocaleString('vi-VN')}đ (${grossPnlPct}%). Thoát ${availableQty} cp khả dụng.`,
    };
  }

  // P2: Thesis Invalidation & V4.0 Fake-Breakout / MA9 Profit Lock (khi đã có đệm lãi >= +2% từ mua sớm!)
  const cues = supplyDemand?.cues || [];
  const isEarlyNoise = vnNow.hhmm >= 915 && vnNow.hhmm < 945;
  const isWeakOrChoppyMarket = ['RANGE_WIDE', 'RANGE_NARROW', 'UPTREND_WEAK', 'DOWNTREND'].includes(marketRegime?.regime);
  const ma9BrokenWithVol = Boolean(
    isWeakOrChoppyMarket &&
    grossPnlPct >= 2.0 &&
    availableQty > 0 &&
    feature?.daily?.ma9 &&
    price < feature.daily.ma9 * 0.992 &&
    (feature.daily.rvolPartial ?? 0) >= 1.30 &&
    (feature.daily.currentMetrics?.clv ?? 0.5) <= 0.35
  );
  const sellTheNewsProfitLock = grossPnlPct >= 1.5 && availableQty > 0 && catalystEval?.verdict === 'SELL_THE_NEWS_TRAP';
  const vwapBreakdownProfitLock = Boolean(
    isWeakOrChoppyMarket &&
    grossPnlPct >= 2.0 &&
    availableQty > 0 &&
    orderbook?.available &&
    !orderbook.aboveVwap &&
    cues.includes('SUPPLY_PRESSURE_15M') &&
    (feature?.daily?.currentMetrics?.upperWickRatio ?? 0) >= 0.38
  );

  const thesisBroken =
    cues.includes('FAILED_BREAKOUT') ||
    sellTheNewsProfitLock ||
    ma9BrokenWithVol ||
    vwapBreakdownProfitLock ||
    (!isEarlyNoise && supplyDemand?.state === 'SUPPLY_PRESSURE' && cues.includes('SUPPLY_PRESSURE_15M') && cues.includes('SUPPLY_PRESSURE_D')) ||
    (feature?.daily?.ma20 && price < feature.daily.ma20 * 0.985 && supplyDemand?.state === 'SUPPLY_PRESSURE') ||
    (marketRegime?.regime === 'PANIC' && supplyDemand?.state === 'SUPPLY_PRESSURE');

  if (thesisBroken) {
    const isProfitLock = grossPnlPct >= 2.0 && (cues.includes('FAILED_BREAKOUT') || sellTheNewsProfitLock || ma9BrokenWithVol || vwapBreakdownProfitLock);
    return {
      symbol,
      priority: 'P2',
      action: availableQty > 0 ? 'EXIT' : 'EXIT_PENDING_LOCKED',
      totalQty,
      availableQty,
      lockedQty,
      avgEntryVnd: Math.round(avgEntry),
      observedPriceVnd: price,
      plannedStopVnd: highestStop,
      grossPnlPct,
      reasonCodes: [
        isProfitLock ? 'P2_FAKE_BREAKOUT_LOCK_PROFIT' : 'THESIS_INVALIDATION',
        ...(ma9BrokenWithVol ? ['MA9_BREAK_WITH_VOLUME'] : []),
        ...(sellTheNewsProfitLock ? ['SELL_THE_NEWS_TRAP'] : []),
        ...(cues.length ? cues : ['SUPPLY_PRESSURE']),
      ],
      note: isProfitLock
        ? `KHÓA LÃI SỚM (+${grossPnlPct}%): Phát hiện fake breakout / gãy MA9 kèm Vol lớn trong TT yếu. Thoát ${availableQty} cp bảo toàn lợi nhuận.`
        : `Luận điểm mua bị phá vỡ (${cues.join(', ') || 'Áp lực bán lớn'}). ${availableQty > 0 ? `Thoát ${availableQty} cp` : 'Chờ hàng T+2 về để thoát'}.`,
    };
  }

  // P3: Time-Stop (19 phiên HOẶC 29 ngày lịch, Test E09)
  const oldestBuyDate = activeLots.map(l => l.buyDate).sort()[0];
  const sessionsHeld = oldestBuyDate ? countTradingSessionsBetween(oldestBuyDate, currentVnDate) : 0;
  const calendarDaysHeld = oldestBuyDate ? calendarDaysBetween(oldestBuyDate, currentVnDate) : 0;
  const maxSessions = cfgR.maxHoldSessions;
  const maxCalDays = cfgR.maxHoldCalendarDays || 29;
  const isReversalTimeout = activeLots.some(l => l.strategyId === 'S05' || l.strategyId === 'S06') && sessionsHeld >= 5 && grossPnlPct < 1.5;

  if (sessionsHeld >= maxSessions || calendarDaysHeld >= maxCalDays || isReversalTimeout) {
    if (quote.isLimitDownLocked) {
      return {
        symbol,
        priority: 'P3',
        action: 'TIME_STOP_BLOCKED',
        totalQty,
        availableQty,
        lockedQty,
        avgEntryVnd: Math.round(avgEntry),
        observedPriceVnd: price,
        plannedStopVnd: highestStop,
        grossPnlPct,
        sessionsHeld,
        calendarDaysHeld,
        reasonCodes: ['TIME_STOP_REACHED', 'LIMIT_DOWN_BLOCKED'],
        note: `Đã giữ ${sessionsHeld} phiên / ${calendarDaysHeld} ngày (chạm giới hạn T+), đang kẹt sàn chưa thoát được.`,
      };
    }
    return {
      symbol,
      priority: 'P3',
      action: availableQty > 0 ? 'EXIT' : 'EXIT_PENDING_LOCKED',
      totalQty,
      availableQty,
      lockedQty,
      avgEntryVnd: Math.round(avgEntry),
      observedPriceVnd: price,
      plannedStopVnd: highestStop,
      grossPnlPct,
      sessionsHeld,
      calendarDaysHeld,
      reasonCodes: [
        sessionsHeld >= maxSessions ? 'MAX_HOLD_19_SESSIONS'
          : calendarDaysHeld >= maxCalDays ? 'MAX_HOLD_29_CALENDAR_DAYS'
            : 'REVERSAL_STAGNATION_TIMEOUT',
      ],
      note: `Chạm Time-Stop (${sessionsHeld} phiên / ${calendarDaysHeld} ngày, lãi/lỗ ${grossPnlPct}%). Đóng vị thế, không biến T+ thành kẹp dài hạn.`,
    };
  }

  // Tính Trailing Stop đề xuất (CHỈ TĂNG HOẶC GIỮ, KHÔNG BAO GIỜ GIẢM)
  const atrD = feature?.daily?.atr14 || (price * 0.025);
  const exchange = activeLots[0].exchange || 'HOSE';
  const tick = getTickSize(price, exchange);
  let proposedTrailStop = highestStop;

  if (zones?.latestSwingLow?.price && zones.latestSwingLow.price > avgEntry) {
    const hlTrail = roundToTick(zones.latestSwingLow.price - 2 * tick, exchange, 'floor');
    if (hlTrail < price && hlTrail > proposedTrailStop) proposedTrailStop = hlTrail;
  }
  if (grossPnlPct >= 4.5) {
    const beLock = roundToTick(avgEntry * 1.005, exchange, 'ceil');
    if (beLock < price && beLock > proposedTrailStop) proposedTrailStop = beLock;
  }
  const highestHigh = Math.max(price, ...activeLots.map(l => l.highWatermarkVnd || price));
  if (grossPnlPct >= 8.0) {
    const atrTrail = roundToTick(highestHigh - 2.2 * atrD, exchange, 'floor');
    if (atrTrail < price && atrTrail > proposedTrailStop) proposedTrailStop = atrTrail;
  }

  // V4.0: Dynamic MA9 Trailing trong thị trường thanh khoản yếu / sideway khi đã lãi >= +3.5%
  if (isWeakOrChoppyMarket && grossPnlPct >= 3.5 && feature?.daily?.ma9 && feature.daily.ma9 > avgEntry) {
    const ma9Trail = roundToTick(feature.daily.ma9 - 2 * tick, exchange, 'floor');
    if (ma9Trail < price && ma9Trail > proposedTrailStop) proposedTrailStop = ma9Trail;
  }

  // V3.0/V4.0 P4a: Partial Take-Profit TP1 (Chốt 50% — ATR-normalized trong TT yếu!)
  const tpRef1List = activeLots.map(l => l.tpRef1).filter(v => Number.isFinite(v) && v > avgEntry);
  const targetTp1 = tpRef1List.length > 0 ? Math.min(...tpRef1List) : null;
  const anyPartialTaken = activeLots.some(l => l.partialTp1Taken === true);
  const atrPctLocal = feature?.daily?.atr14Pct || (price > 0 ? (atrD / price) * 100 : 2.5);
  const dynamicTp1Pct = isWeakOrChoppyMarket
    ? Math.max(4.5, Math.min(6.0, atrPctLocal * 1.8))
    : (cfgR.partialTp1MinGrossPct || 6.0);
  const hitTp1 = (targetTp1 && price >= targetTp1) || grossPnlPct >= dynamicTp1Pct;

  if (hitTp1 && !anyPartialTaken && availableQty >= cfgR.lotSize * 2) {
    const partialSellQty = Math.max(
      cfgR.lotSize,
      Math.floor((availableQty * (cfgR.partialTp1SellRatio || 0.5)) / cfgR.lotSize) * cfgR.lotSize
    );
    const tp1StopLock = roundToTick(avgEntry * 1.008, exchange, 'ceil');
    const finalTrail = tp1StopLock < price ? Math.max(proposedTrailStop, tp1StopLock) : proposedTrailStop;

    return {
      symbol,
      priority: 'P4',
      action: 'PARTIAL_TP1',
      totalQty,
      availableQty,
      lockedQty,
      partialSellQty,
      avgEntryVnd: Math.round(avgEntry),
      observedPriceVnd: price,
      plannedStopVnd: highestStop,
      proposedTrailStopVnd: finalTrail > highestStop ? finalTrail : null,
      grossPnlPct,
      sessionsHeld,
      reasonCodes: ['TP1_PARTIAL_TAKE_PROFIT'],
      note: `Đạt mục tiêu TP1 (+${grossPnlPct}%): Đề xuất chốt trước 50% (${partialSellQty} cp) bỏ túi, nâng SL phần còn lại lên ${finalTrail.toLocaleString('vi-VN')}đ để gồng sóng.`,
    };
  }

  // P4b: Supply Warning tại vùng cản -> PROTECT
  if (
    supplyDemand?.state === 'SUPPLY_WARNING' ||
    cues.includes('SUPPLY_AT_RESISTANCE') ||
    cues.includes('EFFORT_NO_RESULT_STALL') ||
    cues.includes('SUPPLY_PRESSURE_15M')
  ) {
    return {
      symbol,
      priority: 'P4',
      action: 'PROTECT',
      totalQty,
      availableQty,
      lockedQty,
      avgEntryVnd: Math.round(avgEntry),
      observedPriceVnd: price,
      plannedStopVnd: highestStop,
      proposedTrailStopVnd: proposedTrailStop > highestStop ? proposedTrailStop : null,
      grossPnlPct,
      sessionsHeld,
      reasonCodes: ['SUPPLY_WARNING_PROTECT', ...cues.filter(c => c.includes('SUPPLY') || c.includes('STALL'))],
      note: `Xuất hiện áp lực cung (${cues.join(', ')}) khi đang ${grossPnlPct >= 0 ? '+' : ''}${grossPnlPct}%. Siết chặn lãi tại ${proposedTrailStop.toLocaleString('vi-VN')}đ, không mua thêm.`,
    };
  }

  // P6: HOLD gồng lãi
  return {
    symbol,
    priority: 'P6',
    action: 'HOLD',
    totalQty,
    availableQty,
    lockedQty,
    avgEntryVnd: Math.round(avgEntry),
    observedPriceVnd: price,
    plannedStopVnd: highestStop,
    proposedTrailStopVnd: proposedTrailStop > highestStop ? proposedTrailStop : null,
    grossPnlPct,
    sessionsHeld,
    reasonCodes: ['STRUCTURE_INTACT_HOLD'],
    note: `Giữ vị thế (${grossPnlPct >= 0 ? '+' : ''}${grossPnlPct}%, ${sessionsHeld} phiên). SL/Trail hiện tại: ${proposedTrailStop.toLocaleString('vi-VN')}đ.`,
  };
}

module.exports = { evaluateExitForSymbol, computeEffectivePostBuyLow };
