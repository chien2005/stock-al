/**
 * AI STOCK HUNTER V4.0 - Scan Orchestrator, Shock Radar, News Radar & Position Guardian Runner
 * Nâng cấp V4.0:
 * - Intraday Shock Detector (3m rolling tape chuẩn hóa theo ATR14 từng mã)
 * - Vietnam Realtime News & AI Catalyst Radar (5m RSS + AI Classifier + News×Tape)
 * - Early Inflection Radar alerts (10:30, 13:45, 14:10) cho nhóm bám MA9 / Shakeout Probation
 * - Kế thừa toàn bộ V3.1: In-memory daily cache, Adaptive Liquidity Gate, Smart Money 10D, GDKHQ, Compact Delta Alert
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { SEED_INSTRUMENTS, getInstrumentMeta, mergeDynamicVn30Instruments } = require('../config/universeSeed');
const { toVnComponents, sessionAt, isTradingDay, isContinuousSession } = require('../core/calendar');
const {
  refreshDailyCache,
  loadDailyCache,
  fetchRealtimeBatch,
  fetchIntraday15mBatch,
  fetchMarketIndicesSnapshot,
  aggregateTimeframeBars,
} = require('../data/marketDataProvider');
const { loadSmartMoneyCache, refreshSmartMoneyCache } = require('../data/smartMoneyProvider');
const { loadEventsCache, refreshEventsCache, buildEventFlagsBySymbol } = require('../data/eventCalendarService');
const {
  loadFundamentalsCache,
  refreshFundamentalsCache,
  buildRuntimeMetadataOverrides,
} = require('../data/fundamentalValuationProvider');
const {
  loadNewsCatalystCache,
  pollVietnamNewsCatalysts,
  recordPushedBreakingNews,
} = require('../data/vnNewsRadarService');
const { loadTodayMacroContext, getDerivativesCrossContext } = require('./contextBridge');
const { buildActiveUniverse } = require('../engines/universe');
const { IntradayShockDetector } = require('../engines/intradayShockDetector');
const { runDecisionPipeline } = require('../engines/decisionEngine');
const {
  runMorningTriTierReport,
  checkAndNotifyIntradayTriTierTriggers,
} = require('./morningTriTierService');
const v61 = require('../v61');
const { fetchLiveVN30Symbols } = require('../../vn30Resolver');
const { evaluateExitForSymbol } = require('../engines/exitEngine');
const { LedgerService } = require('./ledgerService');
const { StateStore } = require('./stateStore');
const { ShadowTrackerService } = require('./shadowTrackerService');
const { StockAgentMemoryBridge } = require('../learning/stockAgentMemoryBridge');
const { syncEodSummaryToJournalAsync } = require('./journalSyncService');
const { recordScanSnapshot } = require('./replayService');
const {
  formatMainScanReport,
  formatCompactBuyAlert,
  formatShockAlert,
  formatBreakingNewsAlert,
  formatEarlyRadarAlert,
  formatUrgentExitAlert,
} = require('./notifierService');
const { sendTelegramMessage } = require('../../telegramService');

let _ledgerService = null;
let _stateStore = null;
let _shadowTracker = null;
let _shockDetector = null;
let _agentBridge = null;
let _lastScanResult = null;
let _newsPollInFlight = false;

function getLedgerService() {
  if (!_ledgerService) _ledgerService = new LedgerService();
  return _ledgerService;
}

function getStateStore() {
  if (!_stateStore) _stateStore = new StateStore();
  return _stateStore;
}

function getShadowTracker() {
  if (!_shadowTracker) _shadowTracker = new ShadowTrackerService();
  return _shadowTracker;
}

function getShockDetector() {
  if (!_shockDetector) _shockDetector = new IntradayShockDetector(20);
  return _shockDetector;
}

function getAgentMemoryBridge() {
  if (!_agentBridge) _agentBridge = new StockAgentMemoryBridge();
  return _agentBridge;
}

function getLastScanResult() {
  return _lastScanResult;
}

/**
 * Tính nhanh ATR14% từ RAM daily cache (0 disk I/O, < 3ms cho 131 mã) để chuẩn hóa Shock Detector
 */
function buildAtrPctMap(dailyBarsBySymbol = {}) {
  const out = {};
  for (const [sym, bars] of Object.entries(dailyBarsBySymbol)) {
    if (!Array.isArray(bars) || bars.length < 15) continue;
    const len = bars.length;
    const start = Math.max(1, len - 14);
    let trSum = 0;
    let cnt = 0;
    for (let i = start; i < len; i++) {
      const b = bars[i];
      const prevC = bars[i - 1]?.close || b.open || b.close;
      const tr = Math.max(b.high - b.low, Math.abs(b.high - prevC), Math.abs(b.low - prevC));
      if (Number.isFinite(tr) && tr > 0) {
        trSum += tr;
        cnt++;
      }
    }
    const lastClose = bars[len - 1]?.close || 0;
    if (cnt > 0 && lastClose > 0) {
      out[sym] = parseFloat((((trSum / cnt) / lastClose) * 100).toFixed(2));
    }
  }
  return out;
}

async function refreshPreMarketCache(force = true) {
  console.log('\n🌅 [StockHunter V6.0] Cập nhật Cache 1D (~3.2 năm) + VN30 Động + Cơ bản/Định giá + Smart Money 10D + GDKHQ + Tin Nóng...');
  const liveVn30 = await fetchLiveVN30Symbols().catch(() => []);
  const activeInstruments = mergeDynamicVn30Instruments(liveVn30);
  const symbols = activeInstruments.map(i => i.symbol);
  const [cache, fundCache, smCache, evCache, newsRes] = await Promise.all([
    refreshDailyCache(activeInstruments, force),
    refreshFundamentalsCache(symbols, force).catch(() => loadFundamentalsCache()),
    refreshSmartMoneyCache(symbols, force).catch(() => loadSmartMoneyCache()),
    refreshEventsCache(symbols, force).catch(() => loadEventsCache()),
    pollVietnamNewsCatalysts({ useAI: true }).catch(() => ({ activeCatalysts: loadNewsCatalystCache().catalysts || [] })),
  ]);
  console.log(
    `   ✅ Cache 1D: ${Object.keys(cache.barsBySymbol || {}).length} mã | ` +
    `Cơ bản/Sàn: ${Object.keys(fundCache?.bySymbol || {}).length} mã | ` +
    `SmartMoney: ${Object.keys(smCache?.foreignBySymbol || {}).length} mã | ` +
    `Sự kiện: ${(evCache?.events || []).length} | ` +
    `Tin nóng 24h: ${(newsRes?.activeCatalysts || []).length}`
  );
  return cache;
}

/**
 * Sơ loại ứng viên cần lấy nến 15m (Top 30 + Held + Active SpecialWatch)
 */
function selectIntraday15mCandidates(universeResult, quotesBySymbol, ledgerSnapshot, stateData, maxCandidates = 30) {
  const mustInclude = new Set();

  for (const lot of ledgerSnapshot.positionLots || []) {
    if (lot.qty > 0) mustInclude.add(lot.symbol);
  }
  for (const [sym, ep] of Object.entries(stateData.specialWatchBySymbol || {})) {
    if (ep && !['B7_FAILED', 'B7_EXPIRED'].includes(ep.state)) {
      mustInclude.add(sym);
    }
  }

  const scored = [];
  for (const inst of universeResult.eligible) {
    if (mustInclude.has(inst.symbol)) continue;
    const q = quotesBySymbol.get(inst.symbol);
    if (!q || q.quality !== 'VALID') continue;
    const absChg = Math.abs(q.changePct || 0);
    const valBil = (q.matchedValueVnd || 0) / 1e9;
    const liqBoost = inst.medianValue20Bil > 0 ? valBil / inst.medianValue20Bil : 0;
    const tierBoost = inst.qualityTier === 'TIER_A' ? 1.0 : 0.5;
    const priority = absChg * 2 + liqBoost * 5 + tierBoost;
    scored.push({ symbol: inst.symbol, priority });
  }

  scored.sort((a, b) => b.priority - a.priority);
  const selected = Array.from(mustInclude);
  const extraSlots = Math.max(0, maxCandidates - selected.length);
  for (const s of scored.slice(0, extraSlots)) {
    selected.push(s.symbol);
  }
  return selected;
}

/**
 * Thực thi 1 chu kỳ quét đầy đủ (Main Report hoặc 15m Delta Scan)
 */
async function runStockHunterScan({ label = null, isMainReport = false, isEarlyRadarSlot = false, isEodReport = false, sendTelegram = true, forceCacheRefresh = false } = {}) {
  const asOf = new Date();
  const vn = toVnComponents(asOf);
  const ledgerService = getLedgerService();
  const stateStore = getStateStore();
  const shadowTracker = getShadowTracker();
  const shockDetector = getShockDetector();

  let dailyCache = loadDailyCache();
  if (forceCacheRefresh || !dailyCache.barsBySymbol || Object.keys(dailyCache.barsBySymbol).length < 50) {
    dailyCache = await refreshDailyCache(SEED_INSTRUMENTS, forceCacheRefresh);
  }

  const dailyBarsBySymbol = dailyCache.barsBySymbol || {};
  const exchangeMap = {};
  const symbols = SEED_INSTRUMENTS.map((i) => {
    exchangeMap[i.symbol] = i.exchange;
    return i.symbol;
  });

  // 1. Fetch Realtime Batch (4 chunks) + Index Detail song song
  const [quotesBySymbol, marketLiquidity] = await Promise.all([
    fetchRealtimeBatch(symbols, exchangeMap),
    fetchMarketIndicesSnapshot(),
  ]);

  // V3.0 (Fix P1-05): Đồng bộ giá thị trường & highWatermark vào Ledger TRƯỚC khi tính toán & nâng SL!
  ledgerService.syncMarkPrices(quotesBySymbol);
  const ledgerSnapshot = ledgerService.reconcileAt(asOf);

  // 2. Đọc Smart Money 10D, Lịch Sự Kiện GDKHQ, Tin Nóng 24h, Macro 08:00 & Phái sinh VN30F Basis (in-memory, 0ms blocking)
  const smCache = loadSmartMoneyCache();
  const evCache = loadEventsCache();
  const newsCache = loadNewsCatalystCache();
  const fundCache = loadFundamentalsCache();
  const eventFlags = buildEventFlagsBySymbol(evCache.events || [], asOf);
  const runtimeStatusFlags = buildRuntimeMetadataOverrides(fundCache);
  const metadataBySymbol = { ...runtimeStatusFlags };
  for (const [sym, ev] of Object.entries(eventFlags)) {
    metadataBySymbol[sym] = { ...(metadataBySymbol[sym] || {}), ...ev };
  }
  const macroContext = loadTodayMacroContext(asOf);
  const derivContext = getDerivativesCrossContext(asOf);

  // Cập nhật snapshot vào rolling 3m tape để orderbookTape & shockState luôn nóng
  const atrPctMap = buildAtrPctMap(dailyBarsBySymbol);
  const shockState = shockDetector.recordSnapshot(quotesBySymbol, atrPctMap, derivContext, asOf);
  const recentTapeBySymbol = shockDetector.getRecentTapeMap(4);

  // 3. Build Universe Gates (2-Tier: Tier A Verified + Tier B Auto-Screened)
  const universeResult = buildActiveUniverse(dailyBarsBySymbol, quotesBySymbol, metadataBySymbol);

  // 4. V3.0: Fetch 15m có chọn lọc Top 30 + Held + SpecialWatch bằng Incremental Cache
  const stateData = stateStore.getState();
  const maxCand = STOCK_HUNTER_CONFIG.market.max15mCandidates || 30;
  const m15Targets = STOCK_HUNTER_CONFIG.market.scanAll15mUniverse
    ? symbols
    : selectIntraday15mCandidates(universeResult, quotesBySymbol, ledgerSnapshot, stateData, maxCand);
  const bars15mBySymbol = await fetchIntraday15mBatch(m15Targets, exchangeMap, { asOfMs: asOf.getTime() });

  // 5. Tổng hợp 1W / 1M point-in-time từ 1D
  const weeklyBarsBySymbol = {};
  const monthlyBarsBySymbol = {};
  for (const sym of Object.keys(dailyBarsBySymbol)) {
    if (sym === 'VNINDEX' || sym === 'VN30') continue;
    weeklyBarsBySymbol[sym] = aggregateTimeframeBars(dailyBarsBySymbol[sym], '1W', vn.dateStr);
    monthlyBarsBySymbol[sym] = aggregateTimeframeBars(dailyBarsBySymbol[sym], '1M', vn.dateStr);
  }

  // 6. Chạy Decision Pipeline V5.0 (Tích hợp Trí nhớ đa phiên, Stock DNA & Kho tri thức tự học)
  const agentBridge = getAgentMemoryBridge();
  const result = runDecisionPipeline({
    universeResult,
    dailyBarsBySymbol,
    weeklyBarsBySymbol,
    monthlyBarsBySymbol,
    bars15mBySymbol,
    quotesBySymbol,
    vnindexBars: dailyBarsBySymbol['VNINDEX'] || [],
    vnindexLive: marketLiquidity?.vnindex || null,
    marketLiquidity,
    smartMoneyHistoryBySymbol: smCache?.foreignBySymbol || {},
    recentTapeBySymbol,
    shockState,
    activeCatalysts: newsCache?.catalysts || [],
    agentBridge,
    commitAgentMemory: true,
    macroContext,
    derivContext,
    ledgerSnapshot,
    priorState: stateData,
    metadataBySymbol,
    asOf,
  });
  _lastScanResult = result;

  // 7. Cập nhật NAV đỉnh, tuần, SL bị xuyên & Trailing Stop vào Ledger
  if (result.portfolioRiskState?.navVnd) {
    ledgerService.updateNavTracking(result.portfolioRiskState.navVnd, asOf);
  }
  for (const exitRes of result.exitDecisions || []) {
    if (exitRes.priority === 'P1' && exitRes.reasonCodes?.includes('HARD_STOP_HIT')) {
      // Chỉ khóa cứng stopBreached khi GIÁ THỰC TẾ <= SL (tránh râu nhúng nhẹ khi hàng T+1 còn khóa ép bán oan ở T+2 dù giá đã hồi xanh)
      if (exitRes.observedPriceVnd <= exitRes.plannedStopVnd || exitRes.availableQty > 0) {
        ledgerService.markSymbolStopBreached(exitRes.symbol, exitRes.observedPriceVnd, asOf);
      }
    }
    if (exitRes.proposedTrailStopVnd) {
      const lots = ledgerService.state.positionLots.filter(l => l.symbol === exitRes.symbol && l.qty > 0);
      for (const lot of lots) {
        ledgerService.updateLotStop(lot.lotId, exitRes.proposedTrailStopVnd);
      }
    }
  }

  // 8. Cập nhật StateStore, Shadow Auto-Tracker & Replay Log
  stateStore.updateFromPipeline(result);
  shadowTracker.updateOpenTrades(quotesBySymbol, asOf);
  shadowTracker.recordBuySignals(result.buySignals, result.marketRegime, asOf);
  recordScanSnapshot(result, quotesBySymbol);

  if (isEodReport) {
    syncEodSummaryToJournalAsync(result, ledgerService.getPerformanceStats());
  }

  // 9. Routing Thông Báo Telegram
  if (sendTelegram) {
    const cfgN = STOCK_HUNTER_CONFIG.notifications;
    const nowMs = Date.now();

    // 9a. Urgent Exit / SL / Partial TP1 / Data Alert
    for (const exitRes of result.exitDecisions || []) {
      if (['P0', 'P1', 'P2', 'P3', 'P4'].includes(exitRes.priority) && exitRes.action !== 'HOLD') {
        const dedupeKey = `EXIT_${exitRes.symbol}_${exitRes.action}_${vn.dateStr}`;
        const cooldownMs = exitRes.action === 'PARTIAL_TP1' ? 4 * 60 * 60 * 1000 : cfgN.alertReminderMinutes * 60 * 1000;
        if (stateStore.shouldSend(dedupeKey, cooldownMs, nowMs)) {
          await sendTelegramMessage(formatUrgentExitAlert(exitRes, asOf));
          stateStore.markSent(dedupeKey, nowMs);
        }
      }
    }

    // 9b. Báo cáo chính hoặc Compact Delta Alert (tối đa 1 BUY/mã/chiến lược/ngày!)
    if (isMainReport) {
      const reportMsg = formatMainScanReport(result, label);
      await sendTelegramMessage(reportMsg);
      // Đánh dấu đã gửi cho các mã BUY trong báo cáo chính để tránh Delta Alert bắn trùng sau đó 15p
      for (const sig of result.buySignals || []) {
        stateStore.markSent(`BUY_${sig.symbol}_${sig.strategyId}_${vn.dateStr}`, nowMs);
      }
    } else if (result.buySignals && result.buySignals.length > 0) {
      const dailyCooldownMs = (cfgN.buyDuplicateCooldownMinutes || 1440) * 60 * 1000;
      const newBuys = result.buySignals.filter((sig) => {
        if (sig.action !== 'BUY_ZONE') return false;
        const key = `BUY_${sig.symbol}_${sig.strategyId}_${vn.dateStr}`;
        return stateStore.shouldSend(key, dailyCooldownMs, nowMs);
      });
      if (newBuys.length > 0) {
        await sendTelegramMessage(formatCompactBuyAlert(newBuys, result, asOf));
        for (const sig of newBuys) {
          stateStore.markSent(`BUY_${sig.symbol}_${sig.strategyId}_${vn.dateStr}`, nowMs);
        }
      }
    }

    // 9c. V4.0: Early Inflection Radar (10:30, 13:45, 14:10) cho nhóm bám MA9 / Shakeout Probation
    if (!isMainReport && isEarlyRadarSlot && result.earlyRadarList && result.earlyRadarList.length > 0) {
      const radarKey = `EARLY_RADAR_${label || vn.timeLabel}_${vn.dateStr}`;
      if (stateStore.shouldSend(radarKey, 60 * 60 * 1000, nowMs)) {
        await sendTelegramMessage(formatEarlyRadarAlert(result.earlyRadarList, result, asOf));
        stateStore.markSent(radarKey, nowMs);
      }
    }

    // 9d. V6.0: Cảnh báo Tinh gọn khi cổ phiếu chạm đúng Vùng Rũ DNA (Tầng 1) hoặc Vùng Phục Kích Bắt Đáy (Tầng 3) từ kế hoạch 08:10 sáng
    await checkAndNotifyIntradayTriTierTriggers({
      quotesBySymbol,
      stateStore,
      asOf,
      sendTelegram: true,
    }).catch((e) => console.warn('⚠️ [TriTier Intraday Trigger]:', e.message));
  }

  return result;
}

/**
 * Luồng nhanh Position Guardian (45s): CHỈ đọc in-memory cache (0 disk I/O), tôn trọng buyTimestamp T+0
 */
async function runFastPositionGuardian() {
  const asOf = new Date();
  if (!isTradingDay(asOf)) return;
  const session = sessionAt(asOf, 'HOSE');
  if (session === 'CLOSED' || session === 'CLOSED_HOLIDAY' || session === 'LUNCH_BREAK') return;

  const ledgerService = getLedgerService();
  const stateStore = getStateStore();
  const ledger = ledgerService.reconcileAt(asOf);
  const openLots = (ledger.positionLots || []).filter(l => l.qty > 0);
  if (openLots.length === 0) return;

  const heldSymbols = Array.from(new Set(openLots.map(l => l.symbol)));
  const exchangeMap = {};
  for (const s of heldSymbols) exchangeMap[s] = getInstrumentMeta(s).exchange;

  const quotes = await fetchRealtimeBatch(heldSymbols, exchangeMap);
  ledgerService.syncMarkPrices(quotes);

  // V3.0: loadDailyCache() đọc trực tiếp từ RAM singleton (< 0.1ms, không đọc file 25MB!)
  const dailyCache = loadDailyCache();
  const dailyBarsBySymbol = dailyCache.barsBySymbol || {};
  const vn = toVnComponents(asOf);
  const nowMs = Date.now();
  const reminderMs = STOCK_HUNTER_CONFIG.notifications.alertReminderMinutes * 60 * 1000;

  for (const sym of heldSymbols) {
    const lots = ledgerService.state.positionLots.filter(l => l.symbol === sym && l.qty > 0);
    const quote = quotes.get(sym);
    const dataStatus = quote && quote.quality === 'VALID' ? 'VALID' : 'STALE_OR_MISSING';

    const res = evaluateExitForSymbol({
      symbol: sym,
      lots,
      quote,
      feature: dailyBarsBySymbol[sym] ? { currentPrice: quote?.priceVnd, daily: { closedBars: dailyBarsBySymbol[sym] } } : null,
      dataStatus,
      asOf,
    });

    if (res && (res.priority === 'P0' || res.priority === 'P1')) {
      if (res.priority === 'P1' && res.reasonCodes?.includes('HARD_STOP_HIT')) {
        ledgerService.markSymbolStopBreached(sym, res.observedPriceVnd, asOf);
      }
      const key = `FAST_EXIT_${sym}_${res.action}_${vn.dateStr}`;
      if (stateStore.shouldSend(key, reminderMs, nowMs)) {
        await sendTelegramMessage(formatUrgentExitAlert(res, asOf));
        stateStore.markSent(key, nowMs);
      }
    }
  }
}

/**
 * V4.0: Luồng quét Sốc Bảng Điện 3 phút/lần (chỉ 4 chunk VPS realtime < 0.6s)
 * Phát hiện đảo chiều diện rộng / bán tháo diện rộng TRƯỚC báo chí 3-15 phút
 */
async function runIntradayShockCheck({ sendTelegram = true, bypassSessionGuard = false } = {}) {
  const asOf = new Date();
  if (!bypassSessionGuard) {
    if (!isTradingDay(asOf)) return null;
    const session = sessionAt(asOf, 'HOSE');
    if (!isContinuousSession(session)) return null;
  }

  const dailyCache = loadDailyCache();
  const dailyBarsBySymbol = dailyCache.barsBySymbol || {};
  const exchangeMap = {};
  const symbols = SEED_INSTRUMENTS.map((i) => {
    exchangeMap[i.symbol] = i.exchange;
    return i.symbol;
  });

  const quotesBySymbol = await fetchRealtimeBatch(symbols, exchangeMap);
  const atrPctMap = buildAtrPctMap(dailyBarsBySymbol);
  const derivContext = getDerivativesCrossContext(asOf);
  const shockDetector = getShockDetector();
  const shockState = shockDetector.recordSnapshot(quotesBySymbol, atrPctMap, derivContext, asOf);

  if (sendTelegram && (shockState.type === 'INTRADAY_BULL_SHOCK' || shockState.type === 'INTRADAY_BEAR_SHOCK')) {
    const stateStore = getStateStore();
    const vn = toVnComponents(asOf);
    const cooldownMs = (STOCK_HUNTER_CONFIG.notifications.shockCooldownMinutes || 45) * 60 * 1000;
    const key = `SHOCK_${shockState.type}_${vn.dateStr}`;
    const nowMs = Date.now();

    if (stateStore.shouldSend(key, cooldownMs, nowMs)) {
      // Kéo tin nóng ngay lập tức để xem nguyên nhân vĩ mô/ngành đi kèm
      const newsRes = await pollVietnamNewsCatalysts({ useAI: true }).catch(() => ({
        activeCatalysts: loadNewsCatalystCache().catalysts || [],
      }));
      const topCatalysts = (newsRes.activeCatalysts || []).filter(c => c.impactStrength >= 7).slice(0, 2);
      await sendTelegramMessage(formatShockAlert(shockState, topCatalysts, asOf));
      stateStore.markSent(key, nowMs);
    }
  }

  return shockState;
}

/**
 * V5.3: Luồng thu thập Tin Nóng Thế Giới & Nội Địa 24/24 lưu ngầm vào hệ thống (System News Notes)
 * - Mặc định (newsSilentCollectOnly=true): KHÔNG bắn lẻ tẻ từng tin vài phút 1 lần -> lưu ngầm để AI Agent tổng hợp lúc 07:55 & 20:00!
 * - Chỉ bắn lẻ ngay khi operator chủ động tắt NEWS_SILENT_COLLECT_ONLY=false.
 */
async function runNewsCatalystPoll({ sendTelegram = false } = {}) {
  if (_newsPollInFlight) {
    return { skipped: true, reason: 'IN_FLIGHT', breakingToPush: [], activeCatalysts: loadNewsCatalystCache().catalysts || [] };
  }
  _newsPollInFlight = true;
  try {
    const res = await pollVietnamNewsCatalysts({ useAI: true });
    const silentOnly = STOCK_HUNTER_CONFIG.notifications.newsSilentCollectOnly !== false;
    const allowPush = Boolean(sendTelegram) && !silentOnly;
    const breaking = Array.isArray(res.breakingToPush) ? res.breakingToPush : [];

    if (allowPush && breaking.length > 0) {
      const stateStore = getStateStore();
      const nowMs = Date.now();
      const toNotify = breaking.filter(c => stateStore.shouldSend(`NEWS_${c.newsId}`, 24 * 3600 * 1000, nowMs));

      if (toNotify.length > 0) {
        const msg = formatBreakingNewsAlert(toNotify.slice(0, 3), new Date(nowMs));
        await sendTelegramMessage(msg);
        recordPushedBreakingNews(toNotify.slice(0, 3), nowMs);
        for (const c of toNotify) {
          stateStore.markSent(`NEWS_${c.newsId}`, nowMs);
        }
        console.log(`🚨 [NewsRadar 24/7] Đã bắn ${Math.min(3, toNotify.length)} tin nóng tới group Cơ sở.`);
      }
    }

    return { ...res, silentCollected: silentOnly };
  } finally {
    _newsPollInFlight = false;
  }
}

async function runMorningStockStrategyReport({ label = '08:10 SÁNG', sendTelegram = true, forceRefresh = false } = {}) {
  return runMorningTriTierReport({
    label,
    sendTelegram,
    forceRefresh,
    ledgerService: getLedgerService(),
    stateStore: getStateStore(),
    agentBridge: getAgentMemoryBridge(),
  });
}

async function runV61MorningPlanJob({ sendTelegram = true, forceRefresh = false, dryRun = false } = {}) {
  const plan = await v61.runV61Plan({ dryRun, forceRefresh, fetchM5: true });
  const html = v61.formatV61PreOrIntraReport(plan);
  if (sendTelegram) {
    for (const chunk of v61.splitV61HtmlIntoTelegramChunks(html, 3850)) {
      await sendTelegramMessage(chunk);
    }
  }
  return { plan, html };
}

async function runV61IntradaySnapshotJob({ sendTelegram = false } = {}) {
  const plan = await v61.runV61Plan({ explicitMode: 'INTRADAY', dryRun: true, fetchM5: true });
  const html = v61.formatV61PreOrIntraReport(plan);
  if (sendTelegram) {
    for (const chunk of v61.splitV61HtmlIntoTelegramChunks(html, 3850)) {
      await sendTelegramMessage(chunk);
    }
  }
  return { plan, html };
}

async function runV61AfterMarketJob({ sendTelegram = true, sessionDateStr = null } = {}) {
  const res = v61.runV61AfterMarketReconcile({ sessionDateStr });
  const html = v61.formatV61AfterMarketReport(res);
  if (sendTelegram) {
    for (const chunk of v61.splitV61HtmlIntoTelegramChunks(html, 3850)) {
      await sendTelegramMessage(chunk);
    }
  }
  return { res, html };
}

module.exports = {
  runStockHunterScan,
  runMorningStockStrategyReport,
  runV61MorningPlanJob,
  runV61IntradaySnapshotJob,
  runV61AfterMarketJob,
  runFastPositionGuardian,
  runIntradayShockCheck,
  runNewsCatalystPoll,
  refreshPreMarketCache,
  selectIntraday15mCandidates,
  buildAtrPctMap,
  getLedgerService,
  getStateStore,
  getShadowTracker,
  getShockDetector,
  getAgentMemoryBridge,
  getLastScanResult,
};
