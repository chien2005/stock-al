/**
 * AI STOCK HUNTER V6.0 - Morning 08:10 Tri-Tier Strategy Orchestrator & Intraday Ambush Monitor
 * Chạy tự động mỗi 08:10 sáng (Thứ 2 – Thứ 6) và theo yêu cầu qua lệnh `/plan_cs` (`/tritier`, `/batday`):
 * 1. Đồng bộ rổ VN30 động realtime (`fetchLiveVN30Symbols`) + >100 mã ngành chủ lực (tổng ~136 mã, VN30 đứng đầu).
 * 2. Xử lý thông minh trạng thái Bảng điện Trước Giờ ATO (`08:10 AM`, khi `quote.noTrade = true` & `volumeShares = 0`):
 *    Tự động neo dữ liệu đánh giá vào cây nến ngày đã đóng gần nhất (`lastClosedBar`) kết hợp giá tham chiếu/trần/sàn hôm nay,
 *    tránh hoàn toàn lỗi nến phẳng `0 volume` trước 09:00 sáng!
 * 3. Xuất 4 danh sách chiến lược quyết đoán:
 *    - Tầng 1: Trading T+ (Giữ Top khỏe kép MA9 & MA20 + Phân hóa DNA Chặt rũ nông vs DNA Lỏng chờ retest nền)
 *    - Tầng 2: Trung hạn 3–9 tháng (Doanh nghiệp nền tảng tốt ở vùng định giá chiết khấu sâu)
 *    - Tầng 3A: Bắt đáy sớm chủ động (Buffett Fibo/Bollinger Tuần-Tháng + Nhận diện 5 bẫy rũ đáy cá mập + Gom 3 nhịp 30-30-40)
 *    - Tầng 3B (Đặt cạnh dưới): List chuẩn bị bắt đáy (Sẵn sàng phục kích khi cá mập đạp nốt vào vùng hứng)
 * 4. Ghi nhớ Sổ Phục Kích Đầu Ngày (`_morningAmbushWatchbook`) để tự động bắn tin Delta Alert ngắn gọn khi giá trong phiên
 *    chạm đúng vùng đón mua T+ hoặc vùng phục kích bắt đáy (đặc biệt khung chiều `13:45–14:25`).
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { mergeDynamicVn30Instruments } = require('../config/universeSeed');
const { toVnComponents, sessionAt, isContinuousSession } = require('../core/calendar');
const {
  refreshDailyCache,
  loadDailyCache,
  fetchRealtimeBatch,
  fetchMarketIndicesSnapshot,
  aggregateTimeframeBars,
} = require('../data/marketDataProvider');
const { loadSmartMoneyCache } = require('../data/smartMoneyProvider');
const { loadEventsCache, buildEventFlagsBySymbol } = require('../data/eventCalendarService');
const { loadNewsCatalystCache } = require('../data/vnNewsRadarService');
const {
  loadFundamentalsCache,
  refreshFundamentalsCache,
  buildRuntimeMetadataOverrides,
} = require('../data/fundamentalValuationProvider');
const { loadTodayMacroContext, getDerivativesCrossContext } = require('./contextBridge');
const { buildActiveUniverse } = require('../engines/universe');
const { runDecisionPipeline } = require('../engines/decisionEngine');
const {
  formatMorningTriTierReport,
  formatTriTierIntradayTriggerAlert,
} = require('./notifierService');
const { fetchLiveVN30Symbols } = require('../../vn30Resolver');
const { sendTelegramMessage } = require('../../telegramService');

let _lastMorningTriTierResult = null;
let _morningAmbushWatchbook = {
  dateStr: null,
  tier1Targets: [],
  tier3Targets: [],
};

function getLastMorningTriTierResult() {
  return _lastMorningTriTierResult;
}

function getMorningAmbushWatchbook() {
  return _morningAmbushWatchbook;
}

/**
 * Khi chạy lúc 08:10 sáng (trước ATO 09:00) hoặc cuối tuần, bảng điện VPS trả `volumeShares = 0` và `lastPrice = 0`.
 * Hàm này phục hồi quote chuẩn từ phiên đóng cửa gần nhất (`lastBar`) để tính đúng % tăng/giảm, CLV, RVOL của phiên vừa đóng,
 * đồng thời tìm ngày giao dịch gần nhất làm mốc `evalAsOf` cho `computeSymbolFeatures`.
 */
function hydratePreMarketQuotesAndAnchorDate(instruments, dailyBarsBySymbol, rawQuotesBySymbol, now = new Date()) {
  const session = sessionAt(now, 'HOSE');
  const isLiveTradingNow = isContinuousSession(session) || session === 'ATO' || session === 'ATC';
  const hydratedQuotes = new Map();

  // Xác định ngày nến đóng cửa mới nhất của VNINDEX
  const vniBars = dailyBarsBySymbol.VNINDEX || [];
  const latestVniBar = vniBars.length > 0 ? vniBars[vniBars.length - 1] : null;
  const prevVniBar = vniBars.length > 1 ? vniBars[vniBars.length - 2] : null;

  let activeTradeCount = 0;
  for (const inst of instruments) {
    const q = rawQuotesBySymbol.get(inst.symbol);
    if (q && q.volumeShares > 0) activeTradeCount++;
  }

  // Nếu đang ngoài giờ giao dịch hoặc < 10% số mã có khớp lệnh (08:10 sáng trước ATO!) -> dùng chế độ Pre-Market Anchor
  const usePreMarketBarAnchor = !isLiveTradingNow || activeTradeCount < Math.max(5, Math.floor(instruments.length * 0.10));

  for (const inst of instruments) {
    const sym = inst.symbol;
    const rawQ = rawQuotesBySymbol.get(sym) || null;
    const bars = dailyBarsBySymbol[sym] || [];
    const lastBar = bars.length > 0 ? bars[bars.length - 1] : null;
    const prevBar = bars.length > 1 ? bars[bars.length - 2] : null;

    if (!usePreMarketBarAnchor && rawQ && rawQ.quality === 'VALID' && rawQ.volumeShares > 0) {
      hydratedQuotes.set(sym, rawQ);
      continue;
    }

    if (lastBar && lastBar.close > 0) {
      const refPx = prevBar?.close || lastBar.open || lastBar.close;
      const chgPct = refPx > 0 ? parseFloat((((lastBar.close - refPx) / refPx) * 100).toFixed(2)) : 0;
      const bandPct = inst.exchange === 'HNX' ? 0.10 : inst.exchange === 'UPCOM' ? 0.15 : 0.07;
      hydratedQuotes.set(sym, {
        symbol: sym,
        exchange: rawQ?.exchange || inst.exchange || 'HOSE',
        priceVnd: lastBar.close,
        refPriceVnd: refPx,
        ceilingVnd: rawQ?.ceilingVnd > 0 ? rawQ.ceilingVnd : Math.round(lastBar.close * (1 + bandPct)),
        floorVnd: rawQ?.floorVnd > 0 ? rawQ.floorVnd : Math.round(lastBar.close * (1 - bandPct)),
        openVnd: lastBar.open,
        highVnd: lastBar.high,
        lowVnd: lastBar.low,
        avgVnd: Math.round((lastBar.high + lastBar.low + lastBar.close) / 3),
        changePct: chgPct,
        volumeShares: lastBar.volume,
        matchedValueVnd: lastBar.matchedValueVnd || Math.round(lastBar.close * lastBar.volume),
        foreignBuyShares: rawQ?.foreignBuyShares ?? null,
        foreignSellShares: rawQ?.foreignSellShares ?? null,
        foreignNetShares: rawQ?.foreignNetShares ?? null,
        foreignNetValueVnd: rawQ?.foreignNetValueVnd ?? null,
        bids: rawQ?.bids || [],
        asks: rawQ?.asks || [],
        spreadPct: rawQ?.spreadPct ?? 0.2,
        isLimitDownLocked: false,
        isLimitUpLocked: false,
        noTrade: lastBar.volume === 0,
        receivedAt: now.toISOString(),
        source: 'PREMARKET_LAST_DAILY',
        quality: 'VALID',
      });
    } else if (rawQ) {
      hydratedQuotes.set(sym, rawQ);
    }
  }

  let evalAsOf = now;
  let vnindexSnapshot = null;
  if (usePreMarketBarAnchor && latestVniBar) {
    // Neo `evalAsOf` vào 14:55 của ngày giao dịch gần nhất để `closedDaily` tách đúng nến `latestBar` làm phiên đánh giá!
    evalAsOf = new Date(`${latestVniBar.dateStr}T14:55:00+07:00`);
    const vniRef = prevVniBar?.close || latestVniBar.open;
    const vniChg = vniRef > 0 ? parseFloat((((latestVniBar.close - vniRef) / vniRef) * 100).toFixed(2)) : 0;
    vnindexSnapshot = {
      index: latestVniBar.close,
      refIndex: vniRef,
      changePct: vniChg,
      volumeShares: latestVniBar.volume,
    };
  }

  return {
    usePreMarketBarAnchor,
    evalAsOf,
    hydratedQuotes,
    vnindexSnapshot,
  };
}

/**
 * Chia tin nhắn HTML dài thành tối đa 2 phần an toàn theo ranh giới dòng nếu vượt 3,850 ký tự của Telegram
 */
async function sendLongHtmlTelegram(htmlText) {
  if (!htmlText) return;
  if (htmlText.length <= 3850) {
    await sendTelegramMessage(htmlText);
    return;
  }
  const splitMarker = '🦅 <b>3A. BẮT ĐÁY SỚM CHỦ ĐỘNG';
  const idx = htmlText.indexOf(splitMarker);
  if (idx > 400) {
    const part1 = htmlText.slice(0, idx).trim();
    const part2 = `🌅 <b>CHIẾN LƯỢC CƠ SỞ 08:10 (Phần 2/2 — Săn Đáy Sớm &amp; Phục Kích)</b>\n\n` + htmlText.slice(idx).trim();
    await sendTelegramMessage(part1);
    await sendTelegramMessage(part2);
    return;
  }
  await sendTelegramMessage(htmlText.slice(0, 3850));
}

/**
 * Ghi nhận danh sách Vùng Đón Mua từ bản tin 08:10 để theo dõi khớp điểm hứng trong phiên
 */
function buildAmbushWatchbook(result, todayDateStr) {
  const tier1Targets = [];
  for (const item of (result?.top10TPlus || []).slice(0, 8)) {
    const tactic = item.dnaPlan?.entryTactic;
    if (tactic === 'NO_BUY_LOOSE_EXTENDED') continue;
    if (item.plan?.entryZone?.min > 0 && item.plan?.entryZone?.max > 0) {
      tier1Targets.push({
        symbol: item.symbol,
        zoneMin: item.plan.entryZone.min,
        zoneMax: item.plan.entryZone.max,
        tactic,
        actionDetailVi: `${item.actionSuggestion} | SL: ${(item.plan.stopVnd / 1000).toFixed(2)}k | TP1: ${(item.plan.tp1Vnd / 1000).toFixed(2)}k`,
      });
    }
  }

  const tier3Targets = [];
  for (const b of (result?.activeBottomList || []).slice(0, 6)) {
    const z = b.tranchePlan?.tranche1Zone;
    if (z?.min > 0 && z?.max > 0) {
      tier3Targets.push({
        symbol: b.symbol,
        zoneMin: z.min,
        zoneMax: z.max,
        actionDetailVi: `Tầng 3A Bắt đáy sớm Nhịp 1 (30%) | Sóng hồi mục tiêu +${b.tranchePlan.harvestTp1Pct}%..+${b.tranchePlan.harvestTp2Pct}%`,
      });
    }
  }
  for (const p of (result?.prepareBottomList || []).slice(0, 6)) {
    if (p.ambushZone?.min > 0 && p.ambushZone?.max > 0) {
      tier3Targets.push({
        symbol: p.symbol,
        zoneMin: p.ambushZone.min,
        zoneMax: p.ambushZone.max,
        actionDetailVi: `Tầng 3B Phục kích bắt đáy (${p.supportAnchorLabelVi}) — Đã giảm chạm vùng hứng Nhịp 1 (30%)!`,
      });
    }
  }

  return {
    dateStr: todayDateStr,
    tier1Targets,
    tier3Targets,
  };
}

/**
 * Chạy toàn bộ Chu trình Chiến Lược Cơ Sở 3 Tầng Đầu Ngày (08:10 Sáng)
 */
async function runMorningTriTierReport({
  label = '08:10 SÁNG',
  sendTelegram = true,
  forceRefresh = false,
  ledgerService = null,
  stateStore = null,
  agentBridge = null,
} = {}) {
  const now = new Date();
  const todayStr = toVnComponents(now).dateStr;

  // 1. Đảm bảo 100% mã VN30 realtime từ sàn đều có mặt và đứng đầu Universe
  const liveVn30 = await fetchLiveVN30Symbols().catch(() => []);
  const activeInstruments = mergeDynamicVn30Instruments(liveVn30);
  const symbols = activeInstruments.map(i => i.symbol);
  const exchangeMap = {};
  for (const inst of activeInstruments) exchangeMap[inst.symbol] = inst.exchange;

  // 2. Nạp hoặc cập nhật Cache 1D (~3.2 năm) & Hồ sơ Trạng thái Cơ bản
  let dailyCache = loadDailyCache();
  if (forceRefresh || !dailyCache.barsBySymbol || Object.keys(dailyCache.barsBySymbol).length < 80) {
    dailyCache = await refreshDailyCache(activeInstruments, true);
  }
  let fundCache = loadFundamentalsCache();
  if (forceRefresh || !fundCache.bySymbol || Object.keys(fundCache.bySymbol).length < 30) {
    fundCache = await refreshFundamentalsCache(symbols, false).catch(() => loadFundamentalsCache());
  }

  const dailyBarsBySymbol = dailyCache.barsBySymbol || {};
  const [rawQuotes, marketSnapshot] = await Promise.all([
    fetchRealtimeBatch(symbols, exchangeMap),
    fetchMarketIndicesSnapshot().catch(() => ({ vnindex: null })),
  ]);

  const {
    usePreMarketBarAnchor,
    evalAsOf,
    hydratedQuotes,
    vnindexSnapshot,
  } = hydratePreMarketQuotesAndAnchorDate(activeInstruments, dailyBarsBySymbol, rawQuotes, now);

  // 3. Kết hợp cờ sự kiện GDKHQ & trạng thái cảnh báo sàn từ fundamentalValuationProvider
  const evCache = loadEventsCache();
  const eventFlags = buildEventFlagsBySymbol(evCache.events || [], evalAsOf);
  const runtimeStatusFlags = buildRuntimeMetadataOverrides(fundCache);
  const metadataBySymbol = { ...runtimeStatusFlags };
  for (const [sym, ev] of Object.entries(eventFlags)) {
    metadataBySymbol[sym] = { ...(metadataBySymbol[sym] || {}), ...ev };
  }

  const smCache = loadSmartMoneyCache();
  const newsCache = loadNewsCatalystCache();
  const macroContext = loadTodayMacroContext(now);
  const derivContext = getDerivativesCrossContext(now);

  // 4. Lọc cổng thanh khoản & chất lượng Universe
  const universeResult = buildActiveUniverse(dailyBarsBySymbol, hydratedQuotes, metadataBySymbol, activeInstruments);

  // 5. Tổng hợp nến Tuần (1W) & Tháng (1M) point-in-time tới đúng `evalAsOf`
  const evalDateStr = toVnComponents(evalAsOf).dateStr;
  const weeklyBarsBySymbol = {};
  const monthlyBarsBySymbol = {};
  for (const sym of Object.keys(dailyBarsBySymbol)) {
    if (sym === 'VNINDEX' || sym === 'VN30') continue;
    const dBars = dailyBarsBySymbol[sym] || [];
    weeklyBarsBySymbol[sym] = aggregateTimeframeBars(dBars, '1W', evalDateStr);
    monthlyBarsBySymbol[sym] = aggregateTimeframeBars(dBars, '1M', evalDateStr);
  }

  const ledgerSnapshot = ledgerService ? ledgerService.reconcileAt(now) : null;
  const priorState = stateStore ? stateStore.getState() : {};

  // 6. Chạy Decision Pipeline V6.0 (Tầng 1 T+ DNA + Tầng 2 Trung hạn + Tầng 3A/3B Bắt đáy sớm Buffett)
  const result = runDecisionPipeline({
    universeResult,
    dailyBarsBySymbol,
    weeklyBarsBySymbol,
    monthlyBarsBySymbol,
    bars15mBySymbol: {},
    quotesBySymbol: hydratedQuotes,
    vnindexLive: usePreMarketBarAnchor ? vnindexSnapshot : (marketSnapshot?.vnindex || vnindexSnapshot),
    metadataBySymbol,
    smartMoneyCache: smCache,
    newsCatalysts: newsCache.catalysts || [],
    shockState: null,
    recentTapeBySymbol: new Map(),
    macroContext,
    derivContext,
    ledgerSnapshot,
    priorState,
    agentBridge,
    commitAgentMemory: false,
    asOf: evalAsOf,
  });

  // Ghi nhận timestamp phát hành thực tế để hiển thị đúng ngày hôm nay lúc 08:10 sáng
  result.reportGeneratedAt = now.toISOString();
  result.preMarketAnchoredToDate = usePreMarketBarAnchor ? evalDateStr : null;
  result.asOf = now.toISOString();

  _lastMorningTriTierResult = result;
  _morningAmbushWatchbook = buildAmbushWatchbook(result, todayStr);

  const formattedMsg = formatMorningTriTierReport(result, label);
  if (sendTelegram) {
    await sendLongHtmlTelegram(formattedMsg);
  }

  return {
    result,
    formattedMsg,
    watchbook: _morningAmbushWatchbook,
  };
}

/**
 * Kiểm tra trong phiên (09:30 – 14:25) xem có mã nào trong kế hoạch 08:10 chạm đúng vùng rũ/vùng phục kích bắt đáy không
 */
async function checkAndNotifyIntradayTriTierTriggers({
  quotesBySymbol,
  stateStore,
  asOf = new Date(),
  sendTelegram = true,
}) {
  if (!STOCK_HUNTER_CONFIG.triTierMorning?.intradayTriggerAlertEnabled) return [];
  const vn = toVnComponents(asOf);
  if (vn.hhmm < 930 || vn.hhmm > 1430) return [];
  if (!_morningAmbushWatchbook || _morningAmbushWatchbook.dateStr !== vn.dateStr) return [];

  const nowMs = asOf.getTime();
  const dailyCooldownMs = 20 * 3600 * 1000; // Tối đa 1 cảnh báo khớp vùng hứng / mã / ngày
  const triggered = [];

  for (const t1 of _morningAmbushWatchbook.tier1Targets) {
    const q = quotesBySymbol instanceof Map ? quotesBySymbol.get(t1.symbol) : quotesBySymbol?.[t1.symbol];
    if (!q || q.quality !== 'VALID' || q.isLimitDownLocked || q.volumeShares <= 0) continue;
    // Khớp khi giá hiện tại hoặc giá thấp trong phiên lùi vào đúng vùng đón mua (và không thủng quá -1.8% dưới biên dưới)
    if (q.priceVnd <= t1.zoneMax * 1.002 && q.priceVnd >= t1.zoneMin * 0.985) {
      const key = `TRITIER_HIT_T1_${t1.symbol}_${vn.dateStr}`;
      if (!stateStore || stateStore.shouldSend(key, dailyCooldownMs, nowMs)) {
        triggered.push({
          triggerTier: 'TIER1_DNA',
          symbol: t1.symbol,
          livePriceVnd: q.priceVnd,
          changePct: q.changePct,
          zoneMin: t1.zoneMin,
          zoneMax: t1.zoneMax,
          actionDetailVi: t1.actionDetailVi,
          dedupeKey: key,
        });
      }
    }
  }

  for (const t3 of _morningAmbushWatchbook.tier3Targets) {
    const q = quotesBySymbol instanceof Map ? quotesBySymbol.get(t3.symbol) : quotesBySymbol?.[t3.symbol];
    if (!q || q.quality !== 'VALID' || q.isLimitDownLocked || q.volumeShares <= 0) continue;
    if (q.priceVnd <= t3.zoneMax * 1.003 && q.priceVnd >= t3.zoneMin * 0.96) {
      const key = `TRITIER_HIT_T3_${t3.symbol}_${vn.dateStr}`;
      if (!stateStore || stateStore.shouldSend(key, dailyCooldownMs, nowMs)) {
        triggered.push({
          triggerTier: 'TIER3_BOTTOM',
          symbol: t3.symbol,
          livePriceVnd: q.priceVnd,
          changePct: q.changePct,
          zoneMin: t3.zoneMin,
          zoneMax: t3.zoneMax,
          actionDetailVi: t3.actionDetailVi,
          dedupeKey: key,
        });
      }
    }
  }

  if (triggered.length > 0 && sendTelegram) {
    await sendTelegramMessage(formatTriTierIntradayTriggerAlert(triggered, asOf));
    if (stateStore) {
      for (const item of triggered) {
        stateStore.markSent(item.dedupeKey, nowMs);
      }
    }
  }

  return triggered;
}

module.exports = {
  runMorningTriTierReport,
  hydratePreMarketQuotesAndAnchorDate,
  buildAmbushWatchbook,
  checkAndNotifyIntradayTriTierTriggers,
  getLastMorningTriTierResult,
  getMorningAmbushWatchbook,
};
