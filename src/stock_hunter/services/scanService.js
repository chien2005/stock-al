/**
 * AI STOCK HUNTER V3.0 - Scan Orchestrator & Position Guardian Runner
 * Nâng cấp V3.0:
 * - Fix P1-03: In-memory daily cache (0 lần đọc file 25MB trên mỗi 45s Guardian!)
 * - Fix P1-01: Quét 15m có chọn lọc Top 30 ứng viên + Held + SpecialWatch kết hợp Incremental 15m Cache
 * - Fix P1-05: Đồng bộ `ledgerService.syncMarkPrices()` TRƯỚC khi chạy `updateLotStop`
 * - Tích hợp Smart Money 10D, Corporate Events GDKHQ, Macro 08:00 & VN30F Basis Bridge
 * - Compact Delta Alert (tối đa 1 BUY Alert / mã / ngày) + Shadow Paper Auto-Tracker + Journal Sync
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { SEED_INSTRUMENTS, getInstrumentMeta } = require('../config/universeSeed');
const { toVnComponents, sessionAt, isTradingDay } = require('../core/calendar');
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
const { loadTodayMacroContext, getDerivativesCrossContext } = require('./contextBridge');
const { buildActiveUniverse } = require('../engines/universe');
const { runDecisionPipeline } = require('../engines/decisionEngine');
const { evaluateExitForSymbol } = require('../engines/exitEngine');
const { LedgerService } = require('./ledgerService');
const { StateStore } = require('./stateStore');
const { ShadowTrackerService } = require('./shadowTrackerService');
const { syncEodSummaryToJournalAsync } = require('./journalSyncService');
const { recordScanSnapshot } = require('./replayService');
const { formatMainScanReport, formatCompactBuyAlert, formatUrgentExitAlert } = require('./notifierService');
const { sendTelegramMessage } = require('../../telegramService');

let _ledgerService = null;
let _stateStore = null;
let _shadowTracker = null;
let _lastScanResult = null;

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

function getLastScanResult() {
  return _lastScanResult;
}

async function refreshPreMarketCache(force = true) {
  console.log('\n🌅 [StockHunter V3.0] Cập nhật Cache 1D + Smart Money 10D + Lịch GDKHQ...');
  const symbols = SEED_INSTRUMENTS.map(i => i.symbol);
  const [cache, smCache, evCache] = await Promise.all([
    refreshDailyCache(SEED_INSTRUMENTS, force),
    refreshSmartMoneyCache(symbols, force).catch(() => loadSmartMoneyCache()),
    refreshEventsCache(symbols, force).catch(() => loadEventsCache()),
  ]);
  console.log(
    `   ✅ Cache 1D: ${Object.keys(cache.barsBySymbol || {}).length} mã | ` +
    `SmartMoney: ${Object.keys(smCache?.foreignBySymbol || {}).length} mã | ` +
    `Sự kiện sắp tới: ${(evCache?.events || []).length}`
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
async function runStockHunterScan({ label = null, isMainReport = false, isEodReport = false, sendTelegram = true, forceCacheRefresh = false } = {}) {
  const asOf = new Date();
  const vn = toVnComponents(asOf);
  const ledgerService = getLedgerService();
  const stateStore = getStateStore();
  const shadowTracker = getShadowTracker();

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

  // 2. Đọc Smart Money 10D, Lịch Sự Kiện GDKHQ, Macro 08:00 & Phái sinh VN30F Basis (in-memory, 0ms blocking)
  const smCache = loadSmartMoneyCache();
  const evCache = loadEventsCache();
  const metadataBySymbol = buildEventFlagsBySymbol(evCache.events || [], asOf);
  const macroContext = loadTodayMacroContext(asOf);
  const derivContext = getDerivativesCrossContext(asOf);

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

  // 6. Chạy Decision Pipeline V3.0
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

module.exports = {
  runStockHunterScan,
  runFastPositionGuardian,
  refreshPreMarketCache,
  selectIntraday15mCandidates,
  getLedgerService,
  getStateStore,
  getShadowTracker,
  getLastScanResult,
};
