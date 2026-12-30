/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║   🔮 VN30F v6.0 — Senior Trader AI Agent                      ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  NÂNG CẤP TỪ CHATBOT → AUTO TRADER CHUYÊN NGHIỆP             ║
 * ║                                                                ║
 * ║  • Market Context Engine: Basis, NN, Session Intelligence      ║
 * ║  • Trap Shield v6.0: Phục hồi bộ lọc bẫy lái (Dụ Long/Short) ║
 * ║  • VSA Pattern Detector: Engulfing, Hammer, Star patterns      ║
 * ║  • Trade Decision Engine: Multi-factor scoring (Confidence %)  ║
 * ║  • Pro Notification: Senior Trader style, 3 giây để hiểu       ║
 * ║  • Session-Aware: 6 khung giờ vàng, Call Margin 14h15 warning  ║
 * ║  • Volume Scalper 1M/5M + Fast Tick 5s + All v5.x features    ║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const path = require('path');
const dataFetcher = require('./dataFetcher');
const oiEstimator = require('./oiEstimator');
const marketContext = require('./marketContext');
const tradeDecision = require('./tradeDecision');
const proNotifier = require('./proNotifier');
const marketStructure = require('./marketStructure');
const flowEngine = require('./flowEngine');
const pillarMonitor = require('./pillarMonitor');
const intradaySignalEngine = require('./intradaySignalEngine');
const tapeAccelerationEngine = require('./tapeAccelerationEngine');
const dominanceClassifier = require('./dominanceClassifier');
const predictiveEntry = require('./predictiveEntry');
const breakoutAuthenticityEngine = require('./breakoutAuthenticityEngine');
const AutonomousDayManager = require('../entrade/autonomousDayManager');
const entradeConfig = require('../entrade/entradeConfig');
const { partitionBarsByFinality } = require('./data/dataQualityGate');
const { V13MarketDataHub } = require('./data/v13MarketDataHub');
const { MicrostructureRecorder } = require('./data/microstructureRecorder');
const orderFlowTracker = require('./orderFlowTracker');
const googleSheetService = require('./googleSheetService');
const { V14ShadowRunner, V14LiveContextAdapter, V14ExecutionBridge } = require('./v14');
const {
  CashBasketBasisEngine,
  V16ApexSniperEngine,
  GeminiSniperGate,
  NewsMacroShockBridge,
} = require('./v16');
const { EXIT_PRIORITY } = require('./execution/exitArbiter');
const { resolveRegimeMaxStopPoints } = require('./execution/stopGeometry');
const { sendDerivativesMessage: _rawSendDerivativesMessage, defaultOutbox } = require('../telegramService');
const { config, isCurrentInstanceActive } = require('../config');
const { isTradingDay } = require('../stock_hunter/core/calendar');

// Tắt toàn bộ noti theo dõi thị trường liên tục của Scalper để chạy ngầm (chỉ bắn khi khớp mở lệnh & đóng lệnh trên OMS)
async function sendDerivativesMessage(msg, opts) {
  if (config.aiTradingNotifyFillCloseOnly) return false;
  return _rawSendDerivativesMessage(msg, opts);
}

// ─── ENTRADE AUTONOMOUS MANAGER SINGLETON & ASYNC LOCKS (A04, A09, A12) ──
let _dayManager = null;
let _pollInFlight = false;
let _v13Hub = null;
let _v13Recorder = null;
let _v14ShadowRunner = null;
let _v14ContextAdapter = null;
let _v14ExecutionBridge = null;
let _v14LastWarnAt = 0;
let _v14LastFlushDate = null;
let _v14CyclesSinceFlush = 0;
let _v16CashEngine = null;
let _v16NewsBridge = null;
let _v16GeminiGate = null;
let _v16SniperEngine = null;

function isV16SniperEnabled() {
  return entradeConfig.isFlagEnabled('V16_APEX_SNIPER_ENABLED');
}

function getV16Engines() {
  if (!_v16CashEngine) _v16CashEngine = new CashBasketBasisEngine();
  if (!_v16NewsBridge) _v16NewsBridge = new NewsMacroShockBridge();
  if (!_v16GeminiGate) {
    _v16GeminiGate = new GeminiSniperGate({
      enabled: entradeConfig.isFlagEnabled('V16_GEMINI_GATE_ENABLED'),
    });
  }
  if (!_v16SniperEngine) {
    _v16SniperEngine = new V16ApexSniperEngine({
      cashBasketEngine: _v16CashEngine,
      newsBridge: _v16NewsBridge,
    });
  }
  return {
    cashEngine: _v16CashEngine,
    newsBridge: _v16NewsBridge,
    geminiGate: _v16GeminiGate,
    sniperEngine: _v16SniperEngine,
  };
}

function getV16Status() {
  const engines = getV16Engines();
  return {
    enabled: isV16SniperEnabled(),
    geminiGateEnabled: entradeConfig.isFlagEnabled('V16_GEMINI_GATE_ENABLED'),
    sniper: engines.sniperEngine.getStatusSummary(),
    cashAndBasis: engines.cashEngine.getSnapshotSummary(),
    newsShock: engines.newsBridge.getStatusSummary(),
    geminiGate: engines.geminiGate.stats,
  };
}

const V14_SHADOW_JOURNAL_PATH = path.join(__dirname, '../../data/v14_shadow_journal.jsonl');

function _getV14ContextAdapter() {
  if (!_v14ContextAdapter) {
    _v14ContextAdapter = new V14LiveContextAdapter();
  }
  return _v14ContextAdapter;
}

function getV14ExecutionBridge() {
  if (!_v14ExecutionBridge) {
    _v14ExecutionBridge = new V14ExecutionBridge();
  }
  return _v14ExecutionBridge;
}

function getV14ShadowRunner() {
  return _v14ShadowRunner;
}

function getV14ShadowSummary() {
  const bridgeStats = getV14ExecutionBridge().getStats();
  if (!_v14ShadowRunner) {
    return {
      enabled: entradeConfig.isFlagEnabled('V14_SHADOW_ENABLED') || entradeConfig.isFlagEnabled('V14_JOURNAL_ONLY') || entradeConfig.isFlagEnabled('V14_EXECUTION_ENABLED'),
      initialized: false,
      liveBrokerCalls: 0,
      lastDecision: null,
      watchedSetup: null,
      executionBridge: bridgeStats,
    };
  }
  const summary = _v14ShadowRunner.getSummary();
  const entries = _v14ShadowRunner.journal?.entries || [];
  const goodSkips = entries.filter(e => e.post_hoc_label === 'GOOD_SKIP').length;
  const shadowNetPts = Number(((_v14ShadowRunner.journal?.tradeOutcomes || []).reduce((s, t) => s + (t.netPts || 0), 0)).toFixed(2));
  const baselineNetPts = Number(((_state.tradeLog || []).reduce((s, t) => s + (t.pnl || 0), 0)).toFixed(2));
  return {
    enabled: true,
    initialized: true,
    lastDecision: _v14ShadowRunner.lastDecision || null,
    watchedSetup: _v14ShadowRunner.stateMachine?.getWatchedSetup?.() || null,
    goodSkips,
    shadowNetPts,
    baselineNetPts,
    executionBridge: bridgeStats,
    ...summary,
  };
}

/**
 * FR-08 / ARCH-05 / TC-12: Persists V14 Shadow summary externally (Google Sheets Webhook + optional Telegram daily digest)
 * so Render Free ephemeral disk restarts NEVER erase 20-session shadow audit telemetry.
 */
async function flushV14ShadowDigest({
  sheetService = googleSheetService,
  telegramSender = null,
  syncFn = null,
  backupFilePath = null,
  force = false,
} = {}) {
  const summary = getV14ShadowSummary();
  if (!force && !summary.enabled) {
    return { flushed: false, reasonCode: 'V14_NOT_ENABLED' };
  }
  const sheetRes = await sheetService.syncV14ShadowSummary(summary, {
    ...(syncFn ? { syncFn } : {}),
    ...(backupFilePath ? { backupFilePath } : {}),
  });

  let telegramSent = false;
  if (typeof telegramSender === 'function') {
    const j = summary.journal || {};
    const byAction = j.byAction || {};
    const msg = [
      `📊 <b>[V14 SHADOW DAILY DIGEST]</b>`,
      `• Mode: <code>${summary.mode || 'SHADOW'}</code> | Regime: <code>${summary.lastDecision?.regimeInfo?.regime || 'N/A'}</code> | State: <code>${summary.currentState || 'FLAT'}</code>`,
      `• Chu kỳ: <b>${j.totalCycles || 0}</b> (ENTER: ${byAction.ENTER || 0} | WAIT: ${byAction.WAIT || 0} | NO_TRADE: ${byAction.NO_TRADE || 0})`,
      `• Vetoed: <b>${summary.executionBridge?.vetoCount || 0}</b> | Good Skip: <b>${summary.goodSkips || 0}</b> | Missed Opp: <b>${j.missedOpportunitiesCount || 0}</b> | Noise SL: <b>${j.noiseStopOutsCount || 0}</b>`,
      `• PnL Shadow vs Baseline: <b>${summary.shadowNetPts >= 0 ? '+' : ''}${summary.shadowNetPts || 0}đ</b> vs <b>${summary.baselineNetPts >= 0 ? '+' : ''}${summary.baselineNetPts || 0}đ</b> | LiveBrokerCalls: <b>${summary.liveBrokerCalls || 0}</b>`,
    ].join('\n');
    try {
      await telegramSender(msg);
      telegramSent = true;
    } catch (e) {
      console.warn('   ⚠️ [V14 Shadow Digest] Telegram send warning:', e.message);
    }
  }

  _v14CyclesSinceFlush = 0;
  return {
    flushed: Boolean(sheetRes?.success || telegramSent),
    syncedToSheet: Boolean(sheetRes?.syncedToSheet),
    localBackedUp: Boolean(sheetRes?.localBackedUp),
    telegramSent,
    record: sheetRes?.record || null,
  };
}

function _evaluateV14ShadowNonBlocking(target1m, closed1m, pillarAnalysis, dayMgr, extraCtx = {}) {
  const shadowOn = entradeConfig.isFlagEnabled('V14_SHADOW_ENABLED');
  const journalOnly = entradeConfig.isFlagEnabled('V14_JOURNAL_ONLY');
  const execOn = entradeConfig.isFlagEnabled('V14_EXECUTION_ENABLED');
  if (!shadowOn && !journalOnly && !execOn) return null;
  try {
    if (!_v14ShadowRunner) {
      const flags = entradeConfig.resolveFeatureFlags();
      _v14ShadowRunner = new V14ShadowRunner({
        mode: execOn ? 'EXECUTION' : (shadowOn ? 'SHADOW' : 'JOURNAL_ONLY'),
        enableLiquidityMap: (shadowOn || execOn) ? (flags.V14_LIQUIDITY_MAP_ENABLED !== false) : true,
        enableBehaviorRadar: (shadowOn || execOn) ? (flags.V14_BEHAVIOR_RADAR_ENABLED !== false) : true,
        enableAdaptiveEntry: (shadowOn || execOn) ? (flags.V14_ADAPTIVE_ENTRY_ENABLED !== false) : true,
        journalConfig: { filePath: extraCtx.journalFilePath || V14_SHADOW_JOURNAL_PATH },
      });
    }
    const adapter = _getV14ContextAdapter();
    const input = adapter.buildShadowInput({
      ts: Number.isFinite(extraCtx.ts) ? extraCtx.ts : Date.now(),
      target1m,
      closed1m,
      quote: extraCtx.quote ?? _state.lastQuote ?? null,
      ssiFlow: extraCtx.ssiFlow ?? _state.lastSsiFlow ?? null,
      pillarAnalysis,
      marketStructureData: extraCtx.marketStructureData ?? _state.lastMarketStructure ?? null,
      dayMgr,
      priorSession: extraCtx.priorSession ?? null,
      historicalSlotVols: extraCtx.historicalSlotVols ?? null,
      baselineAction: extraCtx.baselineAction ?? null,
      enforceSessionCalendar: extraCtx.enforceSessionCalendar !== undefined ? extraCtx.enforceSessionCalendar : true,
      explicitContract: extraCtx.contract ?? null,
    });
    return _v14ShadowRunner.evaluateBar(input);
  } catch (e) {
    // Strictly isolated: V14 shadow error NEVER affects Champion V11.2 execution, but NEVER fails silently (FR-01)
    const now = Date.now();
    if (now - _v14LastWarnAt >= 30_000) {
      _v14LastWarnAt = now;
      console.warn(`   ⚠️ [V14 Shadow] Evaluation warning: ${e.message}`);
    }
    return null;
  }
}

function _recordV13LiveSnapshotNonBlocking(futuresPrice, observedAt) {
  if (!entradeConfig.isFlagEnabled('V13_RECORD_ONLY')) return;
  try {
    if (!_v13Hub) _v13Hub = new V13MarketDataHub();
    if (!_v13Recorder) _v13Recorder = new MicrostructureRecorder({ enabled: true });
    const rawSnap = futuresPrice.rawSnapshot || {
      lastPrice: futuresPrice.price,
      lot: futuresPrice.lot,
      lastVolume: futuresPrice.lastVolume,
      highPrice: futuresPrice.high,
      lowPrice: futuresPrice.low,
      r: futuresPrice.referencePrice,
      g1: futuresPrice.orderbook?.bids?.[0] ? `${futuresPrice.orderbook.bids[0].price}|${futuresPrice.orderbook.bids[0].vol}` : null,
      g2: futuresPrice.orderbook?.bids?.[1] ? `${futuresPrice.orderbook.bids[1].price}|${futuresPrice.orderbook.bids[1].vol}` : null,
      g3: futuresPrice.orderbook?.bids?.[2] ? `${futuresPrice.orderbook.bids[2].price}|${futuresPrice.orderbook.bids[2].vol}` : null,
      g4: futuresPrice.orderbook?.asks?.[0] ? `${futuresPrice.orderbook.asks[0].price}|${futuresPrice.orderbook.asks[0].vol}` : null,
      g5: futuresPrice.orderbook?.asks?.[1] ? `${futuresPrice.orderbook.asks[1].price}|${futuresPrice.orderbook.asks[1].vol}` : null,
      g6: futuresPrice.orderbook?.asks?.[2] ? `${futuresPrice.orderbook.asks[2].price}|${futuresPrice.orderbook.asks[2].vol}` : null,
      g7: Number.isFinite(futuresPrice.orderbook?.bidVol) && Number.isFinite(futuresPrice.orderbook?.askVol)
        ? `${futuresPrice.orderbook.bidVol}|${futuresPrice.orderbook.askVol}|e`
        : null,
    };
    const ev = _v13Hub.normalizeVpsFuturesSnapshot(rawSnap, {
      instrumentId: futuresPrice.contractId || futuresPrice.symbol || 'UNKNOWN',
      chartAlias: 'VN30F1M',
      receivedTs: futuresPrice.receivedTs || observedAt,
      isCached: Boolean(futuresPrice.isCached),
      isFallback: Boolean(futuresPrice.isFallback),
      includeRaw: false,
    });
    _v13Recorder.record(ev);
  } catch (e) {
    // Strictly isolated: V13 recording error NEVER affects Champion execution
  }
}
let _fastTickInFlight = false;
let _lastMorningRetryAt = 0;
const MORNING_RETRY_COOLDOWN_MS = 60 * 1000;

const OMS_STATE_FILE_PATH = path.join(__dirname, '../../data/entrade_oms_state.json');
const FAST_TICK_V16_AMBUSH_ARMED_MS = 1500;
let _lastBroadcastedAmbushId = null;
let _lastBroadcastedAmbushSide = null;

function formatV16PublicAmbushArmedMsg(amb, cashSummary = null) {
  if (!amb) return '';
  const isLong = amb.side === 'LONG';
  const b = cashSummary?.basket || null;
  const m = cashSummary?.metrics || null;
  const box = amb.box || {};
  const cashLine = b?.available
    ? `🏦 <b>Rổ Cơ Sở VN30:</b> Top12 ${isLong ? `Xanh <b>${b.top12Green}/${b.top12Total}</b>` : `Đỏ <b>${b.top12Red}/${b.top12Total}</b>`} | Tỷ trọng ${isLong ? `Mua <b>${b.weightedBullPct}%</b>` : `Bán <b>${b.weightedBearPct}%</b>`}${Number.isFinite(m?.basis) ? ` | Basis <code>${m.basis >= 0 ? '+' : ''}${m.basis}đ</code>` : ''}`
    : null;
  return [
    `🎯 <b>[V16 PHỤC KÍCH — CHỜ NHỊP RŨ ${isLong ? '🟢 LONG' : '🔴 SHORT'}]</b>`,
    '━━━━━━━━━━━━━━━━━━━━━━',
    `📦 <b>Hộp Cân Bằng ${box.tag || ''}:</b> F1 <code>${box.fLow}–${box.fHigh}</code>${box.hasSpot ? ` | VN30 Spot <code>${box.sLow}–${box.sHigh}</code>` : ''}`,
    `🪤 <b>Vùng đặt ổ Limit:</b> <b><code>${amb.limitPrice.toFixed(1)}</code></b> (${isLong ? 'Bắt khi nhúng &lt;=' : 'Bắt khi hồi &gt;='} <code>${amb.ambushTriggerPx.toFixed(1)}</code> &amp; Spot giữ biên)`,
    `🛡️ <b>HardStop cấu trúc:</b> <code>${amb.hardStop.toFixed(1)}</code> (-${amb.slDistance.toFixed(1)}đ)`,
    `💰 <b>Thu hoạch 4+1:</b> <b>TP1 <code>${amb.tp1.toFixed(1)}</code></b> (chốt 80%) | <b>TP2 <code>${amb.tp2.toFixed(1)}</code></b> (khóa +4đ) | <b>TP3 <code>${amb.tp3.toFixed(1)}</code></b> (Runner 20%)`,
    cashLine,
    `⚡ <i>Radar Fast-Tick 1.5s đang rình đáy nhịp rũ (Tự hủy 0đ nếu VN30 Cơ Sở sập ngược vào hộp).</i>`,
  ].filter(Boolean).join('\n');
}

function formatV16PublicAmbushCancelMsg(ambSide, reasonText) {
  const sideLabel = ambSide === 'LONG' ? '🟢 LONG' : (ambSide === 'SHORT' ? '🔴 SHORT' : '');
  return [
    `🛡️ <b>[V16 HỦY Ổ PHỤC KÍCH ${sideLabel} — CHI PHÍ 0đ]</b>`,
    `📌 <b>Lý do:</b> ${reasonText || 'Cơ sở VN30 mất đồng thuận / Hết cửa sổ phục kích'}`,
    `✅ <i>Rút lệnh chờ an toàn, đứng ngoài quan sát tránh bẫy quét 2 đầu.</i>`,
  ].join('\n');
}

function formatV16PublicEntryFillMsg(candidate, actualEntryPrice, cashSummary = null) {
  if (!candidate) return '';
  const isLong = candidate.side === 'LONG';
  const entry = Number(actualEntryPrice ?? candidate.entryPrice);
  const slDist = Number(Math.abs(entry - candidate.hardStop).toFixed(1));
  const harvest = candidate.harvestRules || entradeConfig.v16SniperRules;
  const tp1Pct = Math.round((harvest.tp1ScaleOutRatio ?? 0.8) * 100);
  const runnerPct = Math.max(0, 100 - tp1Pct);
  const tp1Px = Number((isLong ? entry + (harvest.tp1Points ?? 4.2) : entry - (harvest.tp1Points ?? 4.2)).toFixed(1));
  const tp2Px = Number((isLong ? entry + (harvest.tp2Points ?? 6.5) : entry - (harvest.tp2Points ?? 6.5)).toFixed(1));
  const tp3Px = Number.isFinite(candidate.tp3) ? Number(candidate.tp3) : Number((isLong ? entry + 11.5 : entry - 11.5).toFixed(1));
  const b = cashSummary?.basket || null;
  const m = cashSummary?.metrics || null;
  const cashLine = b?.available
    ? `🏦 <b>Đồng thuận Cơ Sở:</b> Top12 ${isLong ? `Xanh ${b.top12Green}/${b.top12Total} (${b.weightedBullPct}%)` : `Đỏ ${b.top12Red}/${b.top12Total} (${b.weightedBearPct}%)`}${Number.isFinite(m?.basis) ? ` | Basis ${m.basis >= 0 ? '+' : ''}${m.basis}đ` : ''}`
    : null;
  return [
    `🦅 <b>[V16 APEX SNIPER — KHỚP MỞ ${isLong ? '🟢 LONG' : '🔴 SHORT'}]</b>`,
    '━━━━━━━━━━━━━━━━━━━━━━',
    `📍 <b>Giá khớp vào:</b> <b><code>${entry.toFixed(1)}</code></b> | <b>Điểm định lượng:</b> <b>${candidate.sniperScore}/100</b>`,
    `🛡️ <b>HardStop bảo vệ:</b> <code>${Number(candidate.hardStop).toFixed(1)}</code> (-${slDist.toFixed(1)}đ)`,
    `💰 <b>TP1 (Chốt ${tp1Pct}% bỏ két):</b> <code>${tp1Px.toFixed(1)}</code> (+${(harvest.tp1Points ?? 4.2).toFixed(1)}đ)`,
    `🔒 <b>TP2 (Nâng SL Runner +4.0đ):</b> <code>${tp2Px.toFixed(1)}</code> (+${(harvest.tp2Points ?? 6.5).toFixed(1)}đ)`,
    `🚀 <b>TP3 (Mục tiêu ${runnerPct}% Runner):</b> <code>${tp3Px.toFixed(1)}</code>`,
    cashLine,
    `📝 <b>Chiến thuật:</b> ${candidate.label || candidate.setupType}`,
  ].filter(Boolean).join('\n');
}

function formatV16PublicExitMsg({ eventType, trade, closeMeta = {}, remainingPosition = null } = {}) {
  if (!trade) return '';
  const isLong = trade.side === 'LONG';
  const entry = Number(trade.entry ?? trade.entryPrice ?? 0);
  const exit = Number(trade.exit ?? trade.exitPrice ?? 0);
  const pts = Number.isFinite(trade.grossPoints)
    ? Number(trade.grossPoints)
    : Number((isLong ? (exit - entry) : (entry - exit)).toFixed(2));
  const ptsStr = `${pts >= 0 ? '+' : ''}${pts.toFixed(1)}đ`;
  const reasonLabel = closeMeta?.reasonText || trade.reason || closeMeta?.reasonCode || 'Quản trị vị thế V16';

  if (eventType === 'PARTIAL_CLOSE' && remainingPosition) {
    const initQ = Number(remainingPosition.initialQty || (Number(trade.quantity || 4) + Number(remainingPosition.confirmedQty || 1)));
    const closedPct = initQ > 0 ? Math.round((Number(trade.quantity || 1) / initQ) * 100) : 80;
    const remPct = Math.max(0, 100 - closedPct);
    return [
      `💰 <b>[V16 THU HOẠCH ${closeMeta?.tpMilestone || 'TP1'} — CHỐT ${closedPct}% BỎ KÉT]</b>`,
      '━━━━━━━━━━━━━━━━━━━━━━',
      `📌 <b>Vị thế:</b> ${isLong ? '🟢 LONG' : '🔴 SHORT'} | <b>Vào:</b> <code>${entry.toFixed(1)}</code> ➔ <b>Chốt:</b> <b><code>${exit.toFixed(1)}</code> (${ptsStr})</b>`,
      `🏃 <b>Giữ ${remPct}% Runner gồng sóng:</b> SL bảo vệ tại <code>${Number(remainingPosition.hardStop).toFixed(1)}</code>${Number.isFinite(remainingPosition.tp3) ? ` | Hướng tới TP3 <code>${Number(remainingPosition.tp3).toFixed(1)}</code>` : ''}`,
      `📝 <b>Chi tiết:</b> ${reasonLabel}`,
    ].join('\n');
  }

  const isWin = pts >= 0;
  return [
    `${isWin ? '🏆' : '🛑'} <b>[V16 TẤT TOÁN VỊ THẾ ${isLong ? '🟢 LONG' : '🔴 SHORT'} — TRỐNG LỆNH]</b>`,
    '━━━━━━━━━━━━━━━━━━━━━━',
    `📍 <b>Giá vào:</b> <code>${entry.toFixed(1)}</code> ➔ <b>Giá đóng:</b> <b><code>${exit.toFixed(1)}</code> (${ptsStr})</b>`,
    `📝 <b>Lý do:</b> ${reasonLabel}`,
  ].join('\n');
}

function _broadcastV16PublicPsSignal(htmlMsg) {
  if (!htmlMsg || !entradeConfig.isFlagEnabled('V16_PS_GROUP_BROADCAST_ENABLED')) return false;
  if (!config.telegram?.botToken || !config.telegram?.chatIdDerivatives) return false;
  Promise.resolve()
    .then(() => sendDerivativesMessage(htmlMsg, { forceSendToPs: true, source: 'V16_APEX_SNIPER' }))
    .catch(err => console.warn('   ⚠️ [V16 Group PS Broadcast] warning:', err.message));
  return true;
}

function getDayManager() {
  if (!_dayManager) {
    _dayManager = new AutonomousDayManager({
      env: 'DEMO',
      executionMode: config.executionMode,
      chatId: config.telegram?.chatIdTradingDemo || null,
      stateFilePath: OMS_STATE_FILE_PATH,
      initialOmsState: 'RECONCILING', // Không bao giờ tự coi là FLAT trước khi đối soát thực tế từ sàn Entrade!
      defaultContracts: entradeConfig.riskRules.defaultContracts || 5,
      enforceTradingDayGuard: true, // Chỉ hoạt động T2-T6 (khóa cứng T7, CN & ngày lễ VN)
      onPublicSignalBroadcast: (evt) => {
        if (isV16SniperEnabled()) {
          _broadcastV16PublicPsSignal(formatV16PublicExitMsg(evt));
        }
      },
    });
  }
  return _dayManager;
}

async function _ensureMorningReconciledForToday() {
  if (!config.entradeDemoEnabled) return;
  if (!isTradingDay()) return;
  const dayMgr = getDayManager();
  const todayStr = new Date().toLocaleDateString('vi-VN', { timeZone: config.timezone || 'Asia/Ho_Chi_Minh' });
  const needsMorning = dayMgr.lastMorningDate !== todayStr || dayMgr.omsState === 'RECONCILING';
  if (!needsMorning) return;
  const now = Date.now();
  if (_lastMorningRetryAt > 0 && (now - _lastMorningRetryAt) < MORNING_RETRY_COOLDOWN_MS && dayMgr.lastMorningError) {
    return;
  }
  _lastMorningRetryAt = now;
  const ok = await dayMgr.startMorningRoutine();
  if (ok) _lastMorningRetryAt = 0;
  _syncStateFromOms();
}

function _syncStateFromOms() {
  if (!config.entradeDemoEnabled) return;
  const dayMgr = getDayManager();
  const proj = dayMgr.getOmsProjection();
  if (proj.hasOpenExposure && proj.position) {
    const pos = proj.position;
    _state.pendingEntryWatch = null;
    _state.position = pos.side;
    _state.marketState = pos.side === 'LONG' ? 'HOLD_LONG' : 'HOLD_SHORT';
    _state.entryPrice = pos.avgEntryPrice;
    if (!_state.entryTime) {
      _state.entryTime = pos.isOvernightRestored ? 'OVERNIGHT' : 'RESTORED';
    }
    _state.breakevenActive = Boolean(pos.tp1Hit || pos.isLocked);
    if (!_state.currentPlan || _state.currentPlan.entry !== pos.avgEntryPrice) {
      const entryPx = pos.avgEntryPrice;
      const slPx = pos.hardStop;
      const tp3Px = Number.isFinite(pos.tp3) ? pos.tp3 : null;
      _state.currentPlan = {
        valid: true,
        entry: entryPx,
        sl: slPx,
        hardStop: pos.hardStop,
        softStop: pos.softStop ?? pos.hardStop,
        tp1: Number.isFinite(pos.tp1) ? pos.tp1 : null,
        tp2: Number.isFinite(pos.tp2) ? pos.tp2 : null,
        tp3: tp3Px,
        slDistance: Number(Math.abs(entryPx - slPx).toFixed(1)),
        tp2Distance: Number.isFinite(tp3Px) ? Number(Math.abs(tp3Px - entryPx).toFixed(1)) : null,
      };
    } else {
      _state.currentPlan.sl = pos.hardStop;
      _state.currentPlan.hardStop = pos.hardStop;
      _state.currentPlan.softStop = pos.softStop ?? pos.hardStop;
      if (Number.isFinite(pos.tp1)) _state.currentPlan.tp1 = pos.tp1;
      if (Number.isFinite(pos.tp2)) _state.currentPlan.tp2 = pos.tp2;
      if (Number.isFinite(pos.tp3)) _state.currentPlan.tp3 = pos.tp3;
    }
  } else if (proj.state === 'FLAT') {
    _state.position = 'NONE';
    _state.marketState = 'STAND_ASIDE';
    _state.currentPlan = null;
    _state.entryPrice = 0;
    _state.entryTime = '';
    _state.maxProfit = 0;
    _state.breakevenActive = false;
  }
}

// ─── CONSTANTS ───────────────────────────────────────────────
const POLL_INTERVAL_MS = 60 * 1000;       // 60 giây (Nến 1p)
const FAST_TICK_INTERVAL_MS = 5 * 1000;   // 5 giây khi trống lệnh (FLAT)
const FAST_TICK_OPEN_POS_MS = 4 * 1000;   // 4 giây (nhịp 3-5s) khi đang cầm vị thế / pending
const MONITOR_START_TIME = '08:45';       // Giám sát toàn phiên từ 08:45 (theo dõi giá hoạt động trong ATO)
const START_TIME = '09:00';               // Bắt đầu đọc cung cầu & cho phép đi lệnh từ 09:00
const SLOWDOWN_AFTER_TIME = '14:19';      // Đọc cung cầu đi lệnh đều đến hết 14:19; sau 14:19 mới chậm lại
const STOP_ENTRY_TIME = '14:24';          // Sau 14:19 chậm lại chọn lọc tới 14:24; từ 14:25 dừng mở mới cho ATC
const END_TIME = '14:45';                 // Giám sát toàn thời gian đến hết phiên 14:45

// Base Volume thresholds (Fallback khi chưa có data thanh khoản realtime)
const VOL_ENTRY_MIN = 2000;               // Vol tối thiểu cơ sở
const VOL_ENTRY_MAX = 2800;               // Vol tối đa cơ sở
const VOL_FOMO = 2800;                    // Cấm FOMO trên mức này
const VOL_CLIMAX = 3200;                  // Nổ vol Climax chốt lời
const VOL_EXIT_OPPOSITE_MIN = 2000;       // Vol đối ứng tối thiểu để exit/đảo
const VOL_EXIT_OPPOSITE_MAX = 3200;       // Vol đối ứng tối đa để đảo (trên = chỉ chốt)
const VOL_HOLD_MAX = 1800;                // Xanh đỏ đan xen dưới mức này = giữ lệnh
const VOL_QUIET_THRESHOLD = 1000;         // Dưới 1.000 HĐ và không có biến động = Im lặng
const VOL_ANOMALY_LOW = 1300;             // Cảnh báo "bơm đểu" nếu dưới mức này
const VOL_ANOMALY_MED = 1500;             // Cảnh báo "cân nhắc quan sát"
const VOL_CONSECUTIVE_EXIT_RATIO = 0.9;   // 2-3 cây đối ứng cộng lại >= 90%

// Dynamic Volume Thresholds theo môi trường thanh khoản & Vol MA20
function getDynamicVolThresholds(liquidityInfo, volMA20 = 2000) {
  const isLow = liquidityInfo ? liquidityInfo.isLowLiquidity : true;
  const safeMA = Math.max(1200, volMA20 || 2000);

  if (isLow) {
    // Môi trường thanh khoản thấp (< 16k tỷ): Ưu tiên biên chuẩn nhỏ, chống bẫy vol ảo
    return {
      min: Math.max(1500, Math.round(safeMA * 1.10)),
      max: Math.max(2500, Math.round(safeMA * 1.85)),
      fomo: Math.max(2500, Math.round(safeMA * 2.05)),
      climax: Math.max(2800, Math.round(safeMA * 2.35)),
      trap: Math.max(900, Math.round(safeMA * 0.65)),
      exitOppositeMin: Math.max(1500, Math.round(safeMA * 1.10)),
      exitOppositeMax: Math.max(2700, Math.round(safeMA * 1.95)),
    };
  } else {
    // Môi trường thanh khoản cao (>= 16k tỷ): Biên độ dòng tiền dồi dào
    return {
      min: Math.max(2200, Math.round(safeMA * 1.18)),
      max: Math.max(3400, Math.round(safeMA * 1.90)),
      fomo: Math.max(3400, Math.round(safeMA * 2.10)),
      climax: Math.max(3900, Math.round(safeMA * 2.45)),
      trap: Math.max(1300, Math.round(safeMA * 0.70)),
      exitOppositeMin: Math.max(2200, Math.round(safeMA * 1.18)),
      exitOppositeMax: Math.max(3600, Math.round(safeMA * 2.10)),
    };
  }
}

// Tính Average True Range (ATR)
function calcATR(candles, period = 14) {
  if (!candles || candles.length < 2) return 2.0;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i];
    const prev = candles[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    trs.push(tr);
  }
  const slice = trs.slice(-period);
  return slice.length > 0 ? parseFloat((slice.reduce((s, v) => s + v, 0) / slice.length).toFixed(1)) : 2.0;
}

// Volume thresholds (5-Minute — v5.2)
const START_5M_TIME = '09:00';             // Đọc cung cầu nến 5p ngay từ 09:00 (sau giám sát ATO 08:45-09:00)
const VOL_5M_BREAKOUT_MIN = 4800;          // Vol tối thiểu nến 5p bùng nổ (vùng 5k-8k HĐ)
const VOL_5M_BREAKOUT_RATIO_MIN = 1.15;    // 115% MA20/MA50 Vol
const VOL_5M_BREAKOUT_RATIO_MAX = 1.45;    // 145% MA20/MA50 Vol
const VOL_5M_CONT_RATIO_MIN = 0.90;        // 90% MA20/MA50 Vol cho 2 cây liên tiếp
const VOL_5M_CONT_RATIO_MAX = 1.15;        // 110-115% MA20/MA50 Vol cho 2 cây liên tiếp
const VOL_5M_CONT_MIN_BAR_VOL = 3800;      // Vol tối thiểu mỗi cây trong 2 cây liên tiếp
const VOL_5M_CLIMAX_RATIO = 1.90;          // > 190% MA20/MA50 Vol (Chốt lời đỉnh/đáy, FOMO cao trào)
const VOL_5M_EXIT_OPPOSITE_MIN = 5000;     // Nến 5M đối ứng nổ vol >= 5.000 HĐ
const WICK_5M_TRAP_MIN = 2.0;              // Râu nến 5p >= 2.0đ = Trap râu

// Wick thresholds
const WICK_TRAP_MIN = 1.5;                // Râu >= 1.5đ = Trap
const WICK_ANOMALY_MIN = 2.0;             // Râu >= 2.0đ + vol thấp = Anomaly warning

// Trap Shield v6.0 — PHỤC HỒI bộ lọc bẫy lái (đã bị tắt từ v5.x)
const TRAP_PRICE_CHANGE_MIN = 1.5;        // Giá giật >= 1.5đ
const TRAP_VOL_LEVEL1 = 1300;             // Mức 1: Vol < 1.300 = Bơm/Đạp đểu CỰC NGUY HIỂM
const TRAP_VOL_LEVEL2 = 1500;             // Mức 2: Vol < 1.500 = Kéo/Xả ảo CẢNH GIÁC CAO
const TRAP_LOCK_DURATION_MS = 2 * 60 * 1000; // Khóa mở lệnh 2 phút sau khi phát hiện bẫy

// Flash Crash thresholds (Cá mập úp bô / Force Sell)
const FLASH_DROP_FAST_PTS = 5.0;          // Tụt >= 5 điểm trong vòng 15 giây
const FLASH_DROP_1M_PTS = 7.0;            // Tụt >= 7 điểm trong vòng 60 giây

// Triple Top Tolerance
const TRIPLE_TOP_TOLERANCE = 3.0;         // Đỉnh 3 chớm vượt đỉnh 1 & 2 từ 1-3đ

// Breakeven (đồng bộ TP1 +3.0đ -> dời SL về giá vốn)
const BREAKEVEN_THRESHOLD = 3.0;

// Technical Indicator Periods
const MA9_PERIOD = 9;
const MA26_PERIOD = 26;
const MA20_PERIOD = 20;
const MA50_PERIOD = 50;
const BB_PERIOD = 20;
const BB_STDDEV = 2;

// Cooldowns
const NOTI_COOLDOWN_MS = 30 * 1000;       // 30s giữa 2 noti thông thường
const ANOMALY_COOLDOWN_MS = 3 * 60 * 1000; // 3 phút giữa 2 cảnh báo anomaly
const FLASH_COOLDOWN_MS = 90 * 1000;      // 90s giữa 2 cảnh báo Flash Crash
const TRIPLE_TOP_COOLDOWN_MS = 15 * 60 * 1000; // 15 phút giữa 2 cảnh báo Triple Top
const SWING_COOLDOWN_MS = 5 * 60 * 1000;  // 5 phút giữa 2 cảnh báo Swing High
const ALERT_5M_COOLDOWN_MS = 4 * 60 * 1000; // 4 phút cooldown cho alert 5M tương tự
const TRAP_SHIELD_COOLDOWN_MS = 2 * 60 * 1000; // 2 phút cooldown giữa 2 Trap Shield alert

// ─── STATE ───────────────────────────────────────────────────
const _state = {
  timer: null,
  fastTimer: null,
  position: 'NONE',              // 'LONG', 'SHORT', 'NONE'
  entryPrice: 0,
  entryTime: '',
  entryIdx: -1,
  entryVol: 0,
  maxProfit: 0,
  breakevenActive: false,
  lastProcessedTimestamp: 0,     // Timestamp nến 1p cuối cùng đã xử lý
  processedCandles: [],          // Lịch sử nến 1p đã xử lý trong ngày
  lastProcessed5mTimestamp: 0,   // Timestamp nến 5p cuối cùng đã xử lý
  processed5mCandles: [],        // Lịch sử nến 5p đã xử lý
  tradeLog: [],                  // Lịch sử lệnh trong ngày
  priceTicks: [],                // [{ time: ms, price: number }] lưu 70s gần nhất
  lastNotiTime: 0,
  lastAnomalyNotiTime: 0,
  lastMA50AlertTime: 0,
  lastMA20AlertTime: 0,
  lastFlashAlertTime: 0,
  lastTripleTopAlertTime: 0,
  lastSwingAlertTime: 0,
  lastConfirmedPeak: null,       // { time, high, close }
  lastSwingLowAlertTime: 0,      // Cooldown cảnh báo Swing Low
  lastConfirmedTrough: null,     // { time, low, close }
  last5mClimaxAlertTime: 0,      // Cooldown cảnh báo 5M Climax
  last5mContAlertTime: 0,        // Cooldown cảnh báo 5M Continuation
  last5mBreakoutAlertTime: 0,    // Cooldown cảnh báo 5M Breakout
  last5mOppositeAlertTime: 0,    // Cooldown cảnh báo 5M Opposite Exit
  // Trap Shield v6.0
  trapLockUntil: 0,              // Timestamp hết khóa entry sau trap
  lastTrapAlertTime: 0,          // Cooldown trap alert
  // Market Context v6.0  
  lastMarketContext: null,       // Cache bối cảnh thị trường gần nhất
  // Hybrid v7.0
  marketState: 'STAND_ASIDE',     // 'STAND_ASIDE' | 'HOLD_LONG' | 'HOLD_SHORT'
  standAsideReason: 'Hệ thống đang quan sát chờ setup...',
  lastStandAsideAlertTime: 0,
  currentPlan: null,             // Kế hoạch giao dịch hiện tại { entry, sl, tp1, tp2, rr1, rr2 }
  lastPillarAlertTime: 0,        // Cooldown cảnh báo thao túng trụ
  lastPillarAnalysis: null,      // Cache trạng thái 7 trụ gần nhất
  lastMarketStructure: null,     // Cache Price Map (VWAP/POC/VAH/VAL)
  lastLiquidityInfo: null,       // Cache tốc độ & dự phóng thanh khoản
  lastLiveOrderFlow: null,       // Cache SSI Delta trượt 1p/3p/5p + VPS Kê chờ
  lastLiveFlowUpdatedAt: 0,      // Throttle fastTick cập nhật liveOrderFlow mỗi 12s
  // Quant v8.0 Predictive & Dominance
  lastDominanceResult: null,     // Phân loại Dominance (STRONG_BULL, STRONG_BEAR, SIDEWAY...)
  lastPredictiveAnalysis: null,  // Tín hiệu đón đầu thanh khoản (Spring, Upthrust, Quiet Accumulation...)
  consecutiveLosses: 0,          // Số lệnh lỗ liên tiếp
  circuitBreakerUntil: 0,        // Timestamp hết cúp cầu dao 30p
  pendingEntryWatch: null,       // Chờ kiểm định 15s–60s–2p (hoặc 10p khi gãy gắt dễ kéo giật)
  atoObservation: null,          // Giám sát hoạt động giá ATO 08:45–09:00
  lastBreakoutAuth: null,        // Kết quả thẩm định Fake Breakout vs Real Breakout & Ổ SL Đỉnh 1-2 / Đáy 1-2
  sweepHunterWatch: null,        // Gài bẫy chờ lái quét qua Đỉnh 1-2 / Đáy 1-2 rồi chui ngược vào trong mới đánh (TTL 20p)
  // Runtime Watchdog & Funnel Diagnostics (chống lỗi ngầm tịt lệnh cả phiên)
  diagnostics: {
    lastPollAt: 0,
    lastFastTickAt: 0,
    lastPollError: null,
    bars1mProcessedToday: 0,
    bars5mProcessedToday: 0,
    last1mBarTime: null,
    last5mBarTime: null,
    candidateSignalsToday: 0,
    openAttemptsToday: 0,
    openSuccessToday: 0,
    lastOpenRejectReason: null,
    retestWatchesArmedToday: 0,
    retestConfirmedToday: 0,
    retestTrapVetoesToday: 0,
    retestTimeoutsToday: 0,
    lastRetestScenario: null,
    blockCounts: {},
  },
};

let _watchExecLock = false;

function _recordDiagBlock(code) {
  if (!code) return;
  const key = String(code).slice(0, 64);
  _state.diagnostics.blockCounts[key] = (_state.diagnostics.blockCounts[key] || 0) + 1;
}

function _recordAtoTickObservation({ price, referencePrice = null, lot = null, orderbook = null, timeStr = null } = {}) {
  if (!Number.isFinite(price) || price <= 0) return;
  const todayKey = new Date().toLocaleDateString('vi-VN', { timeZone: config.timezone || 'Asia/Ho_Chi_Minh' });
  if (!_state.atoObservation || _state.atoObservation.date !== todayKey) {
    _state.atoObservation = {
      date: todayKey,
      refPrice: Number.isFinite(referencePrice) && referencePrice > 0 ? referencePrice : null,
      firstPrice: price,
      highPrice: price,
      lowPrice: price,
      lastPrice: price,
      gapPts: Number.isFinite(referencePrice) && referencePrice > 0 ? Number((price - referencePrice).toFixed(1)) : 0,
      rangePts: 0,
      ticksCount: 1,
      bidVol: Number(orderbook?.bidVol || 0),
      askVol: Number(orderbook?.askVol || 0),
      lot: Number(lot || 0),
      firstObservedTime: timeStr || getVnTimeHHMMSS(),
      lastUpdatedTime: timeStr || getVnTimeHHMMSS(),
    };
    return;
  }
  const ato = _state.atoObservation;
  if (Number.isFinite(referencePrice) && referencePrice > 0 && !ato.refPrice) {
    ato.refPrice = referencePrice;
  }
  ato.highPrice = Math.max(ato.highPrice, price);
  ato.lowPrice = Math.min(ato.lowPrice, price);
  ato.lastPrice = price;
  ato.rangePts = Number((ato.highPrice - ato.lowPrice).toFixed(1));
  ato.gapPts = ato.refPrice ? Number((price - ato.refPrice).toFixed(1)) : Number((price - ato.firstPrice).toFixed(1));
  ato.ticksCount += 1;
  if (orderbook) {
    ato.bidVol = Number(orderbook.bidVol || ato.bidVol || 0);
    ato.askVol = Number(orderbook.askVol || ato.askVol || 0);
  }
  if (Number.isFinite(Number(lot)) && Number(lot) > 0) ato.lot = Number(lot);
  ato.lastUpdatedTime = timeStr || getVnTimeHHMMSS();
}

function _isPillarAlignedForDirection(pillarAnalysis, direction) {
  if (!pillarAnalysis) return false;
  return direction === 'LONG'
    ? (!pillarAnalysis.isAlignedWithShort && (pillarAnalysis.bullishCount || 0) >= 3 && (pillarAnalysis.bullishCount || 0) >= (pillarAnalysis.bearishCount || 0))
    : (!pillarAnalysis.isAlignedWithLong && (pillarAnalysis.bearishCount || 0) >= 3 && (pillarAnalysis.bearishCount || 0) >= (pillarAnalysis.bullishCount || 0));
}

function _isFirstTradeOfDay() {
  if (config.entradeDemoEnabled) {
    try {
      const dm = getDayManager();
      if (dm && typeof dm.hasTradedToday === 'function') {
        return !dm.hasTradedToday();
      }
    } catch (_) { /* fallback */ }
  }
  return (_state.tradeLog?.length || 0) === 0;
}

async function _executeConfirmedEntry({
  direction,
  timeframe = '1M',
  entryPrice,
  candle,
  allCandles = [],
  setupInfo = null,
  decision = null,
  extraContext = {},
  slAnchorOverride = null,
  retestTag = null,
  retestScenario = null,
  now = Date.now(),
}) {
  if (_watchExecLock) return false;
  if (_state.position !== 'NONE') return false;
  if (_state.preventRetroactiveEntry) return false;
  _watchExecLock = true;

  try {
    const msData = extraContext.marketStructureData ?? _state.lastMarketStructure ?? null;
    const domRes = extraContext.dominanceResult ?? _state.lastDominanceResult ?? null;
    const liqInfo = extraContext.liquidityInfo ?? _state.lastLiquidityInfo ?? null;
    const atrVal = extraContext.atr ?? (timeframe === '5M' ? 2.5 : calcATR(allCandles, 14));
    const atr5mVal = extraContext.atr5m ?? null;

    const swingAnchor = msData?.swingPattern?.direction === direction
      ? msData.swingPattern.slAnchor
      : null;
    const rawAnchor = slAnchorOverride ?? setupInfo?.slAnchor ?? swingAnchor;
    const validSlAnchor = _resolveValidSlAnchor(direction, entryPrice, rawAnchor);
    const adaptiveMaxSl = _resolveAdaptiveLiveMaxSl(domRes, timeframe);

    const plan = tradeDecision.generateTradePlan(entryPrice, direction, timeframe, {
      atr: atrVal,
      atr5m: atr5mVal,
      keyLevels: msData?.levels,
      swingHighs: msData?.swingHighs,
      swingLows: msData?.swingLows,
      swingHighs5m: msData?.swingHighs5m,
      swingLows5m: msData?.swingLows5m,
      fiboZones: msData?.fiboZones,
      slAnchor: validSlAnchor,
      maxSlPoints: adaptiveMaxSl,
      liquidityMode: liqInfo?.mode,
      setupType: setupInfo?.type,
      slDistance: extraContext.predictiveSlDistance || null,
      sl: extraContext.predictiveSl || null,
    });

    if (!plan || plan.valid === false) {
      _recordDiagBlock(`${timeframe === '5M' ? '5M_' : ''}GEOM_${plan?.reasonCode || 'INVALID'}`);
      _state.position = 'NONE';
      _state.marketState = 'STAND_ASIDE';
      _state.standAsideReason = plan?.status || 'NO_TRADE_RISK_GEOMETRY';
      console.log(`   🚫 [Scalper ${timeframe}] Bỏ qua lệnh ${direction} @ ${entryPrice}: ${plan?.status} (${plan?.reasonCode || ''})`);
      return false;
    }

    const v14Gate = getV14ExecutionBridge().evaluateLegacyEntry({
      source: timeframe === '5M' ? '5M_BREAKOUT' : '1M',
      side: direction,
      entryPrice,
      isReverse: false,
      bars: allCandles.length >= 3 ? allCandles : (candle ? [candle] : []),
      candle,
    }, _v14ShadowRunner?.lastDecision || null);
    if (!v14Gate.allowed) {
      _recordDiagBlock(`${timeframe === '5M' ? '5M_' : ''}V14_VETO_${v14Gate.reasonCode}`);
      _state.position = 'NONE';
      _state.marketState = 'STAND_ASIDE';
      _state.standAsideReason = v14Gate.reasonCode;
      console.log(`   🛡️ [V14 ExecutionBridge] Blocked ${timeframe} ${direction} @ ${entryPrice}: ${v14Gate.reasonCode}`);
      return false;
    }

    let entryOpened = !config.entradeDemoEnabled;
    let actualEntryPrice = entryPrice;
    const isLongEntry = direction === 'LONG';
    const tp1Pts = entradeConfig.riskRules.tp1Points ?? 3.0;
    const tp2Pts = entradeConfig.riskRules.tp2Points ?? 6.5;
    const tp1Price = Number((isLongEntry ? entryPrice + tp1Pts : entryPrice - tp1Pts).toFixed(1));
    const tp2Price = Number((isLongEntry ? entryPrice + tp2Pts : entryPrice - tp2Pts).toFixed(1));
    const tp3Price = plan.tp2;
    const baseReason = extraContext.reasonLabel
      || (timeframe === '5M'
        ? `Breakout 5M bùng nổ (Conf: ${decision?.confidence ?? 0}%)`
        : `${setupInfo?.label || 'Tín hiệu 5 lớp'} (Conf: ${decision?.confidence ?? 0}%)`);
    const finalReason = retestTag ? `${baseReason} [${retestTag}]` : baseReason;

    if (config.entradeDemoEnabled) {
      try {
        const dayMgr = getDayManager();
        const profitTier = typeof dayMgr.getDailyProfitTierStatus === 'function' ? dayMgr.getDailyProfitTierStatus() : null;
        if (profitTier && !profitTier.canOpenNewTrade) {
          _recordDiagBlock('OMS_DAILY_PROFIT_TARGET_REACHED');
          _state.position = 'NONE';
          _state.marketState = 'STAND_ASIDE';
          _state.standAsideReason = profitTier.label;
          return false;
        }
        const orderTimeStr = candle?.time || getVnTimeHHMM();
        let adaptiveQty = _computeAdaptiveContractQty(plan.slDistance, dayMgr);
        if (orderTimeStr > SLOWDOWN_AFTER_TIME && adaptiveQty >= 2) {
          adaptiveQty = Math.max(1, Math.floor(adaptiveQty * 0.5));
        }
        const freshQuote = (_state.lastQuote && (Date.now() - _state.lastQuote.ts) <= 15000)
          ? { bid: _state.lastQuote.bid, ask: _state.lastQuote.ask }
          : null;
        _state.diagnostics.openAttemptsToday += 1;
        const confirmedPos = await dayMgr.openPosition({
          side: direction,
          quantity: adaptiveQty,
          entryPrice,
          signalPrice: entryPrice,
          decisionQuote: freshQuote,
          slPrice: plan.hardStop ?? plan.sl,
          hardStop: plan.hardStop ?? plan.sl,
          softStop: plan.softStop ?? plan.sl,
          tp1: tp1Price,
          tp2: tp2Price,
          tp3: tp3Price,
          tpTarget: `TP1 ${tp1Price} (+${tp1Pts}đ, 40%) | TP2 ${tp2Price} (+${tp2Pts}đ, 20%) | TP3 ${tp3Price} (20%)`,
          reason: finalReason,
          confidence: decision?.confidence ?? 0,
          timeframe,
          orderTime: orderTimeStr,
          allowPostStopReclaimOverride: Boolean(setupInfo?.allowPostStopReclaimOverride),
        }, { enforceReentryCooldown: true });
        entryOpened = Boolean(confirmedPos);
        if (confirmedPos) {
          actualEntryPrice = confirmedPos.avgEntryPrice;
          _state.diagnostics.openSuccessToday += 1;
        } else {
          _state.diagnostics.lastOpenRejectReason = dayMgr.lastEntryRejectReason || 'OMS_OR_BROKER_REJECTED';
          _recordDiagBlock(`OMS_${_state.diagnostics.lastOpenRejectReason}`);
        }
      } catch (err) {
        entryOpened = false;
        _state.diagnostics.lastOpenRejectReason = err.message;
        console.error(`   ⚠️ [Scalper Entrade] Lỗi mở lệnh ${timeframe}:`, err.message);
      }
    }

    if (entryOpened) {
      _state.position = direction;
      _state.marketState = direction === 'LONG' ? 'HOLD_LONG' : 'HOLD_SHORT';
      _state.standAsideReason = null;
      _state.entryPrice = actualEntryPrice;
      _state.entryTime = candle?.time || getVnTimeHHMM();
      _state.entryIdx = timeframe === '1M' && allCandles.length ? allCandles.length - 1 : _state.entryIdx;
      _state.entryVol = candle?.volume || 0;
      _state.maxProfit = 0;
      _state.breakevenActive = false;
      _state.currentPlan = { ...plan, tp1: tp1Price, tp2: tp2Price, tp3: tp3Price };
      if (retestScenario) {
        _state.diagnostics.retestConfirmedToday += 1;
        _state.diagnostics.lastRetestScenario = retestScenario;
      }
    } else {
      _syncStateFromOms();
    }

    if (timeframe === '1M') {
      intradaySignalEngine.runIntradaySignal({
        dryRun: Boolean(config.aiTradingNotifyFillCloseOnly),
        label: `🔥 XÁC NHẬN ${direction} @ ${entryPrice.toFixed(1)}${retestTag ? ` [${retestTag}]` : ''}!`,
      }).catch(err => console.warn('   ⚠️ [Scalper Radar Noti] error:', err.message));
      _state.lastNotiTime = now;
    }
    console.log(`   ✅ [Scalper ${timeframe}] ${entryOpened ? 'MỞ' : 'KHÔNG MỞ'} ${direction} @ ${entryPrice} [Setup: ${setupInfo?.label || timeframe}${retestTag ? ` | ${retestTag}` : ''}] Conf: ${decision?.confidence ?? 0}%`);
    return entryOpened;
  } finally {
    _watchExecLock = false;
  }
}

async function _applyV16ExitProposal(proposal, candleOrTime = null) {
  if (!proposal) return false;
  const { sniperEngine } = getV16Engines();
  if (config.entradeDemoEnabled) {
    const dayMgr = getDayManager();
    if (dayMgr && dayMgr.activePosition) {
      await dayMgr.submitExitProposal(proposal);
      _syncStateFromOms();
      if (!dayMgr.activePosition) {
        sniperEngine.clearActivePositionThesis();
      }
      return true;
    }
    return false;
  }

  // Standalone (non-OMS) mode
  if (_state.position !== 'NONE' && proposal.action === 'CLOSE') {
    const closedSide = _state.position;
    const prevEntryPx = _state.entryPrice;
    const exitPx = Number(proposal.triggerPrice || _state.entryPrice);
    const pnl = closedSide === 'LONG' ? (exitPx - prevEntryPx) : (prevEntryPx - exitPx);
    const closeReason = proposal.reasonText || proposal.reasonCode;
    _state.tradeLog.push({
      type: closedSide,
      entryTime: _state.entryTime,
      entryPrice: prevEntryPx,
      exitTime: typeof candleOrTime === 'string' ? candleOrTime : (candleOrTime?.time || getVnTimeHHMM()),
      exitPrice: exitPx,
      pnl: Number(pnl.toFixed(2)),
      reason: closeReason,
      maxProfit: Number(_state.maxProfit.toFixed(2)),
    });
    _state.position = 'NONE';
    _state.marketState = 'STAND_ASIDE';
    _state.standAsideReason = closeReason;
    _state.currentPlan = null;
    sniperEngine.clearActivePositionThesis();
    _broadcastV16PublicPsSignal(formatV16PublicExitMsg({
      eventType: 'FULL_CLOSE',
      trade: { side: closedSide, entry: prevEntryPx, exit: exitPx, grossPoints: pnl, reason: closeReason },
      closeMeta: proposal,
    }));
    return true;
  }
  return false;
}

async function _executeV16SniperCandidate(candidate, {
  candle = null,
  oiData = null,
  now = Date.now(),
  rearmAmbushOnDrift = null,
} = {}) {
  if (!candidate || _watchExecLock || _state.position !== 'NONE' || _state.preventRetroactiveEntry) {
    return false;
  }
  _watchExecLock = true;
  try {
    const { cashEngine, newsBridge, geminiGate, sniperEngine } = getV16Engines();
    _state.diagnostics.candidateSignalsToday += 1;

    // Tầng kiểm duyệt cuối bằng Gemini 2.5 Flash (Timeout cứng 1800ms, lỗi mạng tự fallback về điểm định lượng)
    if (entradeConfig.isFlagEnabled('V16_GEMINI_GATE_ENABLED')) {
      geminiGate.enabled = true;
      const gateRes = await geminiGate.evaluateSniperCandidate({
        candidate,
        cashSummary: cashEngine.getSnapshotSummary(),
        oiData,
        macroShock: newsBridge.lastEvaluatedShock || newsBridge.evaluateRecentMacroShock({ nowMs: now, lookbackMinutes: 120 }),
        morningPlan: newsBridge.readMorningPlanContext(),
        orderbook: _state.lastQuote?.orderbook || null,
      });
      if (!gateRes.allowed) {
        sniperEngine.stats.geminiVetoesToday += 1;
        _recordDiagBlock('V16_GEMINI_VETO_TRAP');
        _state.standAsideReason = `🧠 [Gemini Sniper Gate VETO] Chặn ${candidate.side} @ ${candidate.entryPrice}: ${gateRes.reason}`;
        console.log(`   🧠 [V16 Gemini Gate] VETO_TRAP ${candidate.side} @ ${candidate.entryPrice} (${gateRes.latencyMs}ms): ${gateRes.reason}`);
        if (_lastBroadcastedAmbushId) {
          _broadcastV16PublicPsSignal(formatV16PublicAmbushCancelMsg(_lastBroadcastedAmbushSide || candidate.side, `Gemini AI Veto: ${gateRes.reason}`));
          _lastBroadcastedAmbushId = null;
          _lastBroadcastedAmbushSide = null;
        }
        return false;
      }
    }

    const direction = candidate.side;
    const entryPrice = candidate.entryPrice;
    let entryOpened = !config.entradeDemoEnabled;
    let actualEntryPrice = entryPrice;
    let confirmedPos = null;
    const harvest = candidate.harvestRules || entradeConfig.v16SniperRules;
    const tp1Pct = Math.round((harvest.tp1ScaleOutRatio ?? 0.8) * 100);
    const runnerPct = Math.max(0, 100 - tp1Pct);
    const reasonText = `${candidate.label} (Score: ${candidate.sniperScore}/100 | Khóa Lãi 4+1)`;

    if (config.entradeDemoEnabled) {
      try {
        const dayMgr = getDayManager();
        if (dayMgr.activePosition || dayMgr.omsState !== 'FLAT') {
          _syncStateFromOms();
          return false;
        }
        const freshQuote = (_state.lastQuote && (Date.now() - _state.lastQuote.ts) <= 15000)
          ? { bid: _state.lastQuote.bid, ask: _state.lastQuote.ask }
          : null;
        const liveBookSidePx = direction === 'LONG' ? freshQuote?.ask : freshQuote?.bid;
        const adverseDriftPts = (Number.isFinite(liveBookSidePx) && liveBookSidePx > 0)
          ? (direction === 'LONG' ? (liveBookSidePx - entryPrice) : (entryPrice - liveBookSidePx))
          : 0;

        if (adverseDriftPts > 0.8) {
          // Nến vừa rút chân bật xa > 0.8đ khỏi vùng phục kích: giữ lại ổ phục kích cho Fast-Tick 1.5s đón nhịp test tiếp theo, không đuổi giá cao!
          if (rearmAmbushOnDrift && !sniperEngine.armedAmbush) {
            sniperEngine.armedAmbush = rearmAmbushOnDrift;
          }
          _recordDiagBlock('V16_QUOTE_BOUNCED_WAIT_RETEST');
          _state.standAsideReason = `⏳ [V16 CHỜ RŨ LẠI] Giá bảng điện đã rút chân lên ${liveBookSidePx} (+${adverseDriftPts.toFixed(1)}đ so với ổ ${entryPrice}) -> Giữ phục kích chờ nhúng lại`;
          console.log(`   ${_state.standAsideReason}`);
          return false;
        }

        const execEntryPx = Number(((adverseDriftPts > 0 && Number.isFinite(liveBookSidePx)) ? liveBookSidePx : entryPrice).toFixed(1));
        const effectiveSlDist = Number(Math.abs(execEntryPx - candidate.hardStop).toFixed(1));
        if (effectiveSlDist <= 0 || effectiveSlDist > (entradeConfig.v16SniperRules.maxInitialSL || 6.2) + 0.6) {
          _recordDiagBlock('V16_EFFECTIVE_SL_OUT_OF_BOUNDS');
          return false;
        }

        // Đồng bộ 100% khối lượng HĐ với worstExecutableEntry thực tế để RiskGate không bao giờ từ chối lệch biên ngân sách rủi ro
        const adaptiveQty = _computeAdaptiveContractQty(effectiveSlDist, dayMgr);
        _state.diagnostics.openAttemptsToday += 1;
        confirmedPos = await dayMgr.openPosition({
          side: direction,
          quantity: adaptiveQty,
          entryPrice: execEntryPx,
          signalPrice: execEntryPx,
          worstExecutableEntry: execEntryPx,
          decisionQuote: freshQuote,
          slPrice: candidate.hardStop,
          hardStop: candidate.hardStop,
          softStop: candidate.softStop ?? candidate.hardStop,
          tp1: candidate.tp1,
          tp2: candidate.tp2,
          tp3: candidate.tp3,
          harvestRules: harvest,
          setupId: candidate.setupId,
          tpTarget: `TP1 ${candidate.tp1} (+${harvest.tp1Points}đ, chốt ${tp1Pct}%) | TP2 ${candidate.tp2} (+${harvest.tp2Points}đ, khóa +4đ) | TP3 ${candidate.tp3} (Runner ${runnerPct}%)`,
          reason: reasonText,
          confidence: candidate.sniperScore,
          timeframe: '1M',
          orderTime: candle?.time || getVnTimeHHMM(),
        }, { enforceReentryCooldown: true });
        entryOpened = Boolean(confirmedPos);
        if (confirmedPos) {
          actualEntryPrice = confirmedPos.avgEntryPrice;
          _state.diagnostics.openSuccessToday += 1;
        } else {
          _state.diagnostics.lastOpenRejectReason = dayMgr.lastEntryRejectReason || 'OMS_OR_BROKER_REJECTED';
          _recordDiagBlock(`OMS_${_state.diagnostics.lastOpenRejectReason}`);
        }
      } catch (err) {
        entryOpened = false;
        _state.diagnostics.lastOpenRejectReason = err.message;
        console.error('   ⚠️ [V16 Sniper Entrade] Lỗi mở lệnh:', err.message);
      }
    }

    if (entryOpened) {
      _lastBroadcastedAmbushId = null;
      _lastBroadcastedAmbushSide = null;
      sniperEngine.recordEntryFilled(candidate, confirmedPos);
      _state.position = direction;
      _state.marketState = direction === 'LONG' ? 'HOLD_LONG' : 'HOLD_SHORT';
      _state.standAsideReason = null;
      _state.entryPrice = actualEntryPrice;
      _state.entryTime = candle?.time || getVnTimeHHMM();
      _state.maxProfit = 0;
      _state.breakevenActive = false;
      _state.currentPlan = {
        valid: true,
        entry: actualEntryPrice,
        sl: candidate.hardStop,
        hardStop: candidate.hardStop,
        softStop: candidate.softStop ?? candidate.hardStop,
        tp1: candidate.tp1,
        tp2: candidate.tp2,
        tp3: candidate.tp3,
        slDistance: candidate.slDistance,
      };
      _broadcastV16PublicPsSignal(
        formatV16PublicEntryFillMsg(candidate, actualEntryPrice, cashEngine.getSnapshotSummary())
      );
      console.log(`   🦅 [V16 APEX SNIPER] KHỚP MỞ ${direction} @ ${actualEntryPrice} | SL ${candidate.hardStop} (-${candidate.slDistance}đ) | TP1 ${candidate.tp1} (80%) | TP3 ${candidate.tp3} (Score ${candidate.sniperScore})`);
    } else {
      _syncStateFromOms();
    }
    return entryOpened;
  } finally {
    _watchExecLock = false;
  }
}

async function runV16PreLunchShieldCheck({ currentPrice = null, timeHHMM = null, nowMs = Date.now(), catalystsOverride = null } = {}) {
  if (!isV16SniperEnabled()) return { executed: false, reasonCode: 'V16_DISABLED' };
  const { newsBridge } = getV16Engines();
  const dayMgr = config.entradeDemoEnabled ? getDayManager() : null;
  const pos = dayMgr?.activePosition || (_state.position !== 'NONE' ? {
    id: 'STANDALONE_POS',
    side: _state.position,
    confirmedQty: 1,
    avgEntryPrice: _state.entryPrice,
    hardStop: _state.currentPlan?.hardStop ?? _state.entryPrice,
    tp1Hit: _state.breakevenActive,
  } : null);
  const px = Number.isFinite(currentPrice) ? currentPrice : (_state.lastQuote?.price ?? _state.processedCandles[_state.processedCandles.length - 1]?.close ?? pos?.avgEntryPrice ?? null);
  const hhmm = timeHHMM || getVnTimeHHMM();
  const shield = newsBridge.evaluatePreLunchShield({
    timeHHMM: hhmm,
    position: pos,
    currentPrice: px,
    nowMs,
    catalystsOverride,
  });
  if (shield.proposal) {
    const applied = await _applyV16ExitProposal(shield.proposal, hhmm);
    return { executed: applied, action: shield.action, proposal: shield.proposal };
  }
  return { executed: false, action: shield.action, blockNewEntries: shield.blockNewEntries };
}

async function runV16MiddayMacroReAnchor({ nowMs = Date.now(), catalystsOverride = null, asiaMarketShiftPct = null } = {}) {
  if (!isV16SniperEnabled()) return { executed: false, reasonCode: 'V16_DISABLED' };
  const { newsBridge, sniperEngine } = getV16Engines();
  const dayMgr = config.entradeDemoEnabled ? getDayManager() : null;
  const pos = dayMgr?.activePosition || (_state.position !== 'NONE' ? { side: _state.position, confirmedQty: 1 } : null);
  // Xóa mọi ổ phục kích buổi sáng còn sót trước phiên chiều
  sniperEngine.armedAmbush = null;
  return newsBridge.runMiddayMacroReAnchor({
    nowMs,
    activePosition: pos,
    catalystsOverride,
    asiaMarketShiftPct,
  });
}

function _resolveValidSlAnchor(direction, entryPrice, rawAnchor) {
  if (!Number.isFinite(rawAnchor) || rawAnchor <= 0 || !Number.isFinite(entryPrice)) return null;
  return direction === 'LONG'
    ? (rawAnchor < entryPrice ? rawAnchor : null)
    : (rawAnchor > entryPrice ? rawAnchor : null);
}

function _resolveAdaptiveLiveMaxSl(dominanceResult = null, timeframe = '1M') {
  const dayType = dominanceResult?.dayType || _state.lastDominanceResult?.dayType || null;
  if (dayType === 'STRONG_BULL' || dayType === 'STRONG_BEAR') {
    return resolveRegimeMaxStopPoints('VOLATILE_TWO_SIDED', 11.5);
  }
  if (timeframe === '5M' || dayType === 'MILD_BULL' || dayType === 'MILD_BEAR') {
    return resolveRegimeMaxStopPoints('TRANSITION', 10.5);
  }
  return resolveRegimeMaxStopPoints('TREND_DOWN', 9.5);
}

function _computeAdaptiveContractQty(stopPoints, dayMgr = null) {
  const defaultQty = dayMgr?.defaultContracts || entradeConfig.riskRules.defaultContracts || 5;
  const maxQty = entradeConfig.riskRules.maxContracts || defaultQty;
  const baseMaxSl = entradeConfig.riskRules.maxInitialSL || 5.8;
  if (!Number.isFinite(stopPoints) || stopPoints <= baseMaxSl || defaultQty <= 1) {
    return Math.min(defaultQty, maxQty);
  }
  const feeAndSlip = (entradeConfig.riskRules.expectedAdverseSlippagePts ?? 0.3) + (entradeConfig.riskRules.taxFeePerContract ?? 0.6);
  const targetRiskPtsTotal = defaultQty * (baseMaxSl + feeAndSlip);
  const scaledQty = Math.floor(targetRiskPtsTotal / (stopPoints + feeAndSlip));
  return Math.max(1, Math.min(maxQty, scaledQty));
}

// ─── HELPERS ─────────────────────────────────────────────────
function getVnTimeStr() {
  return new Date().toLocaleString('vi-VN', { timeZone: config.timezone });
}

function getVnTimeHHMM() {
  const d = new Date(new Date().toLocaleString('en-US', { timeZone: config.timezone }));
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function getVnTimeHHMMSS() {
  const d = new Date(new Date().toLocaleString('en-US', { timeZone: config.timezone }));
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function candleTimeStr(timestamp) {
  const d = new Date(timestamp * 1000);
  const vn = new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
  return `${String(vn.getHours()).padStart(2, '0')}:${String(vn.getMinutes()).padStart(2, '0')}`;
}

function isTodayCandle(timestamp) {
  const d = new Date(timestamp * 1000);
  const vn = new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
  return vn.getDate() === now.getDate() && vn.getMonth() === now.getMonth();
}

// ─── INDICATOR CALCULATIONS ──────────────────────────────────
function calcSMA(closes, period) {
  if (closes.length < period) return null;
  const slice = closes.slice(-period);
  return slice.reduce((s, v) => s + v, 0) / period;
}

function calcBollingerBands(closes, period = BB_PERIOD, stddev = BB_STDDEV) {
  if (closes.length < period) return null;
  const slice = closes.slice(-period);
  const sma = slice.reduce((s, v) => s + v, 0) / period;
  const variance = slice.reduce((s, v) => s + Math.pow(v - sma, 2), 0) / period;
  const sd = Math.sqrt(variance);
  return {
    upper: Number((sma + stddev * sd).toFixed(1)),
    middle: Number(sma.toFixed(1)),
    lower: Number((sma - stddev * sd).toFixed(1)),
  };
}

/**
 * Phân tích xu hướng MA9 & MA26
 * - MA9 > MA26: Xu hướng Tăng. Giá >= MA9 (sát dải trên) -> Ưu tiên LONG.
 * - MA9 < MA26: Xu hướng Giảm. Giá <= MA9 (sát dải dưới) -> Ưu tiên SHORT.
 */
function getMA9_26Analysis(candle, ma9, ma26) {
  if (!ma9 || !ma26) return null;
  const isUptrend = ma9 > ma26;
  const isDowntrend = ma9 < ma26;
  let bandPos = 'middle';
  let desc = '';

  if (isUptrend) {
    if (candle.close >= ma9) {
      bandPos = 'upper_sat';
      desc = 'Sát dải trên (Ủng hộ LONG)';
    } else if (candle.close >= ma26) {
      bandPos = 'middle';
      desc = 'Nằm giữa MA9 & MA26';
    } else {
      bandPos = 'below';
      desc = 'Dưới MA26 (Suy yếu trend tăng)';
    }
  } else if (isDowntrend) {
    if (candle.close <= ma9) {
      bandPos = 'lower_sat';
      desc = 'Sát dải dưới (Ủng hộ SHORT)';
    } else if (candle.close <= ma26) {
      bandPos = 'middle';
      desc = 'Nằm giữa MA9 & MA26';
    } else {
      bandPos = 'above';
      desc = 'Trên MA26 (Hồi phục trend giảm)';
    }
  }

  return {
    isUptrend,
    isDowntrend,
    bandPos,
    desc,
    text: `${isUptrend ? '🟢 TĂNG (MA9 > MA26)' : '🔴 GIẢM (MA9 < MA26)'} — ${desc}`,
  };
}

// ─── MACD & RSI CALCULATIONS ─────────────────────────────────
function calcEMA(data, period) {
  if (!data || data.length < period) return [];
  const k = 2 / (period + 1);
  const ema = [data.slice(0, period).reduce((s, v) => s + v, 0) / period];
  for (let i = period; i < data.length; i++) {
    ema.push(data[i] * k + ema[ema.length - 1] * (1 - k));
  }
  return ema;
}

function calcMACDSeries(closes, fast = 12, slow = 26, signalPeriod = 9) {
  if (!closes || closes.length < slow + signalPeriod) return [];
  const emaFast = calcEMA(closes, fast);
  const emaSlow = calcEMA(closes, slow);
  const macdLine = [];
  for (let i = 0; i < emaSlow.length; i++) {
    macdLine.push(emaFast[i + (slow - fast)] - emaSlow[i]);
  }
  if (macdLine.length < signalPeriod) return [];
  const signalLine = calcEMA(macdLine, signalPeriod);
  const result = [];
  for (let i = 0; i < signalLine.length; i++) {
    const m = macdLine[i + (signalPeriod - 1)];
    const s = signalLine[i];
    result.push({
      macd: Number(m.toFixed(2)),
      signal: Number(s.toFixed(2)),
      hist: Number((m - s).toFixed(2)),
    });
  }
  return result;
}

function calcRSISeries(closes, period = 14) {
  if (!closes || closes.length < period + 1) return [];
  const rsi = [];
  for (let i = period + 1; i <= closes.length; i++) {
    const slice = closes.slice(i - (period + 1), i);
    let gains = 0, losses = 0;
    for (let j = 1; j < slice.length; j++) {
      const d = slice[j] - slice[j - 1];
      if (d > 0) gains += d;
      else losses += Math.abs(d);
    }
    const avgGain = gains / period;
    const avgLoss = losses / period;
    const val = avgLoss === 0 ? 100 : Number((100 - (100 / (1 + avgGain / avgLoss))).toFixed(1));
    rsi.push(val);
  }
  return rsi;
}

/**
 * Phân tích chuyên sâu MACD:
 * - Hướng lên / hướng xuống
 * - Vùng: Dương dốc lên, Dương dốc xuống, Âm dốc xuống, Âm dốc lên
 * - Phân kỳ âm / dương
 */
function analyzeMACD(closes) {
  const macdList = calcMACDSeries(closes);
  if (!macdList || macdList.length < 2) return null;

  const curM = macdList[macdList.length - 1];
  const prevM = macdList[macdList.length - 2];

  const isSlopeUp = curM.macd > prevM.macd;
  const isPositive = curM.macd >= 0;

  let zoneDesc = '';
  if (isPositive) {
    zoneDesc = isSlopeUp ? '🟢 Dương dốc lên ↗' : '⚠️ Dương dốc xuống ↘';
  } else {
    zoneDesc = isSlopeUp ? '⚡ Âm dốc lên ↗' : '🔴 Âm dốc xuống ↘';
  }

  const directionStr = isSlopeUp ? 'Hướng lên ↗' : (curM.macd < prevM.macd ? 'Hướng xuống ↘' : 'Đi ngang →');

  // Phân kỳ MACD trong 25 nến gần nhất
  let divDesc = 'Không phân kỳ';
  let hasBearishDiv = false;
  let hasBullishDiv = false;

  if (closes.length >= 25 && macdList.length >= 25) {
    const cSlice = closes.slice(-25);
    const mSlice = macdList.slice(-25);
    let maxI1 = 0, maxI2 = 13;
    for (let i = 1; i < 12; i++) if (cSlice[i] > cSlice[maxI1]) maxI1 = i;
    for (let i = 14; i < 25; i++) if (cSlice[i] > cSlice[maxI2]) maxI2 = i;

    if (cSlice[maxI2] >= cSlice[maxI1] + 0.3 && mSlice[maxI2].macd < mSlice[maxI1].macd - 0.1) {
      divDesc = '⚠️ Phân kỳ âm (Đỉnh MACD hạ)';
      hasBearishDiv = true;
    } else {
      let minI1 = 0, minI2 = 13;
      for (let i = 1; i < 12; i++) if (cSlice[i] < cSlice[minI1]) minI1 = i;
      for (let i = 14; i < 25; i++) if (cSlice[i] < cSlice[minI2]) minI2 = i;

      if (cSlice[minI2] <= cSlice[minI1] - 0.3 && mSlice[minI2].macd > mSlice[minI1].macd + 0.1) {
        divDesc = '⚡ Phân kỳ dương (Đáy MACD nâng)';
        hasBullishDiv = true;
      }
    }
  }

  const text = `${zoneDesc} (MACD: <b>${curM.macd >= 0 ? '+' : ''}${curM.macd.toFixed(2)}</b> | Sig: <b>${curM.signal >= 0 ? '+' : ''}${curM.signal.toFixed(2)}</b>) | ${directionStr} | ${divDesc}`;

  return {
    curM,
    prevM,
    isPositive,
    isSlopeUp,
    directionStr,
    zoneDesc,
    divDesc,
    hasBearishDiv,
    hasBullishDiv,
    text,
  };
}

/**
 * Phân tích chuyên sâu RSI:
 * - Hướng lên / hướng xuống
 * - Xung lực: Mạnh / Yếu / Quá mua / Quá bán / Cân bằng
 */
function analyzeRSI(closes) {
  const rsiList = calcRSISeries(closes);
  if (!rsiList || rsiList.length < 2) return null;

  const curRSI = rsiList[rsiList.length - 1];
  const prevRSI = rsiList[rsiList.length - 2];

  const isSlopeUp = curRSI > prevRSI;
  const directionStr = isSlopeUp ? 'Hướng lên ↗' : (curRSI < prevRSI ? 'Hướng xuống ↘' : 'Đi ngang →');

  let momentum = '';
  let isStrong = false;
  let isWeak = false;

  if (curRSI >= 70) {
    momentum = 'Quá Mua (Xung lực Cực Mạnh / Đỉnh cao trào ⚠️)';
    isStrong = true;
  } else if (curRSI >= 60) {
    momentum = isSlopeUp ? 'Xung lực MẠNH (Phe Mua áp đảo 🟢)' : 'Xung lực Khá (Hạ nhiệt ↘)';
    isStrong = isSlopeUp;
  } else if (curRSI > 45) {
    momentum = isSlopeUp ? 'Xung lực Trung bình (Nghiêng Tăng ↗)' : 'Xung lực Trung bình (Nghiêng Giảm ↘)';
  } else if (curRSI > 30) {
    momentum = !isSlopeUp ? 'Xung lực YẾU (Phe Bán áp đảo 🔴)' : 'Xung lực Yếu (Hồi phục nhẹ ↗)';
    isWeak = !isSlopeUp;
  } else {
    momentum = 'Quá Bán (Xung lực Cực Yếu / Đáy cao trào ⚡)';
    isWeak = true;
  }

  const text = `<b>${curRSI.toFixed(1)}</b> | ${directionStr} | ${momentum}`;

  return {
    curRSI,
    prevRSI,
    val: curRSI.toFixed(1),
    isSlopeUp,
    directionStr,
    momentum,
    isStrong,
    isWeak,
    text,
  };
}

// ─── PARSE RAW OHLCV → CANDLE OBJECTS ────────────────────────
function parseCandles(rawData) {
  if (!rawData || !rawData.t || !rawData.c) return [];
  const candles = [];
  for (let i = 0; i < rawData.t.length; i++) {
    if (!isTodayCandle(rawData.t[i])) continue;
    const timeStr = candleTimeStr(rawData.t[i]);
    if (timeStr < '09:00' || timeStr > '14:45') continue;

    const o = rawData.o[i];
    const h = rawData.h[i];
    const l = rawData.l[i];
    const c = rawData.c[i];
    const v = rawData.v[i];
    const isGreen = c >= o;
    const body = Math.abs(c - o);
    const upperWick = h - Math.max(o, c);
    const lowerWick = Math.min(o, c) - l;

    candles.push({
      timestamp: rawData.t[i],
      time: timeStr,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: v,
      isGreen,
      body: Number(body.toFixed(2)),
      upperWick: Number(upperWick.toFixed(2)),
      lowerWick: Number(lowerWick.toFixed(2)),
    });
  }
  return candles;
}

// ─── PARSE RAW OHLCV 5M → CANDLE OBJECTS ─────────────────────
function parse5mCandles(rawData) {
  if (!rawData || !rawData.t || !rawData.c) return [];
  const candles = [];
  for (let i = 0; i < rawData.t.length; i++) {
    const t = rawData.t[i];
    const timeStr = candleTimeStr(t);
    const isToday = isTodayCandle(t);

    const o = rawData.o[i];
    const h = rawData.h[i];
    const l = rawData.l[i];
    const c = rawData.c[i];
    const v = rawData.v[i];
    const isGreen = c >= o;
    const body = Math.abs(c - o);
    const upperWick = h - Math.max(o, c);
    const lowerWick = Math.min(o, c) - l;

    candles.push({
      idx: i,
      timestamp: t,
      time: timeStr,
      isToday,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: v,
      isGreen,
      body: Number(body.toFixed(2)),
      upperWick: Number(upperWick.toFixed(2)),
      lowerWick: Number(lowerWick.toFixed(2)),
    });
  }
  return candles;
}

// ─── CORE: XỬ LÝ NẾN MỚI (HYBRID 5-LAYER DECISION ENGINE) ───
async function processNewCandle(candle, allCandles, oiData, extraData = {}) {
  const now = Date.now();
  const closes = allCandles.map(c => c.close);

  // 1. Tính các chỉ báo kỹ thuật cơ bản (1M + Multi-timeframe 5M)
  const ma9 = calcSMA(closes, MA9_PERIOD);
  const ma26 = calcSMA(closes, MA26_PERIOD);
  const ma20 = calcSMA(closes, MA20_PERIOD);
  const ma50 = calcSMA(closes, MA50_PERIOD);
  const bb = calcBollingerBands(closes);
  const ma9_26Analysis = getMA9_26Analysis(candle, ma9, ma26);
  const macdAnalysis = analyzeMACD(closes);
  const rsiAnalysis = analyzeRSI(closes);
  const atr = calcATR(allCandles, 14);

  const bars5m = extraData.bars5m || _state.processed5mCandles || [];
  let mtfContext = null;
  if (bars5m.length >= 15) {
    const c5m = bars5m.map(b => b.close);
    const ema5_5m = calcEMA(c5m, 5);
    const ema13_5m = calcEMA(c5m, 13);
    const macd5m = analyzeMACD(c5m);
    const rsi5m = analyzeRSI(c5m);
    const atr5m = calcATR(bars5m, 14);
    mtfContext = {
      trend5m: ema5_5m.length && ema13_5m.length
        ? (ema5_5m[ema5_5m.length - 1] >= ema13_5m[ema13_5m.length - 1] ? 'BULL' : 'BEAR')
        : 'NEUTRAL',
      macd5m,
      rsi5m,
      atr5m,
      bars5m: bars5m.slice(-30),
    };
  }
  const ema9_1m = calcEMA(closes, 9);
  const ema21_1m = calcEMA(closes, 21);
  const ema50_1m = calcEMA(closes, 50);
  const ema9Val = ema9_1m.length ? Number(ema9_1m[ema9_1m.length - 1].toFixed(2)) : null;
  const ema21Val = ema21_1m.length ? Number(ema21_1m[ema21_1m.length - 1].toFixed(2)) : null;
  const ema50Val = ema50_1m.length ? Number(ema50_1m[ema50_1m.length - 1].toFixed(2)) : null;
  const indicators = { ma9, ma26, ma20, ma50, ema9: ema9Val, ema21: ema21Val, ema50: ema50Val, bb, ma9_26Analysis, macdAnalysis, rsiAnalysis, atr, mtfContext };

  // 2. Tính Vol tương đối vs MA20 (áp sàn baseline 550 HĐ để cuối phiên sáng thanh khoản cạn không phóng đại nhầm nến 150 HĐ thành vol chuẩn!)
  const rawVolMA20 = calcSMA(allCandles.map(c => c.volume), 20) || 2000;
  const volMA20 = Math.max(550, rawVolMA20);
  const volRatio = volMA20 > 0 ? parseFloat((candle.volume / volMA20).toFixed(2)) : 1.0;

  // 3. Lấy thông tin thanh khoản thị trường & ngưỡng Dynamic Vol
  const liquidityInfo = extraData.liquidityInfo || _state.lastLiquidityInfo || (await intradaySignalEngine.calculateMarketLiquiditySpeed().catch(() => null));
  if (liquidityInfo) _state.lastLiquidityInfo = liquidityInfo;
  const dynamicThresholds = getDynamicVolThresholds(liquidityInfo, volMA20);

  // 4. Lớp 1 & Lớp 2: Xây dựng Market Structure & Key Levels (Price Map 1M + 5M)
  const rawIntraday1m = extraData.rawIntraday1m || null;
  const rawIntraday5m = extraData.rawIntraday5m || null;
  const rawVN301m = extraData.rawVN30Intraday1m || null;
  let marketStructureData = _state.lastMarketStructure;
  if (rawIntraday1m && rawIntraday1m.c && rawIntraday1m.c.length > 5) {
    try {
      marketStructureData = marketStructure.buildPriceMap({
        intradayF1M: rawIntraday1m,
        intraday5m: rawIntraday5m,
        dailyVN30: rawVN301m,
      });
      _state.lastMarketStructure = marketStructureData;
    } catch (e) {
      console.error('   ⚠️ [Scalper] Lỗi buildPriceMap:', e.message);
    }
  }

  // 5. Lớp 3: Flow Engine (Delta, CVD, Absorption & Cung cầu đa khung 1p-3p-5p-15p)
  let flowCombined = null;
  if (rawIntraday1m && rawIntraday1m.c && rawIntraday1m.c.length > 5) {
    try {
      const flowData = flowEngine.analyzeFlow(rawIntraday1m);
      const absorption = flowEngine.detectAbsorption(rawIntraday1m);
      const liquiditySweep = marketStructureData?.levels ? flowEngine.detectLiquiditySweep(rawIntraday1m, marketStructureData.levels) : null;
      const supplyDemandMTF = flowEngine.analyzeMultiTFSupplyDemand(rawIntraday1m);
      const efficiency = flowEngine.calculateEfficiency(rawIntraday1m);
      const liveOrderFlow = extraData.liveOrderFlow || _state.lastLiveOrderFlow || null;
      const rollingWave = flowEngine.analyzeRollingWaveAndThrust(rawIntraday1m, liveOrderFlow);
      flowCombined = { ...flowData, absorption, liquiditySweep, supplyDemandMTF, efficiency, liveOrderFlow, rollingWave };
      _state.lastFlow = flowCombined;
    } catch (e) {
      console.error('   ⚠️ [Scalper] Lỗi analyzeFlow:', e.message);
    }
  }

  // 6. Lớp 5: Giám sát 7 Trụ Điều Tiết (VIC, VPL, VHM, MCH, VCB, GAS, VJC)
  let pillarAnalysis = extraData.pillarAnalysis || _state.lastPillarAnalysis;
  try {
    pillarAnalysis = await pillarMonitor.analyzePillars(_state.position !== 'NONE' ? _state.position : null);
    _state.lastPillarAnalysis = pillarAnalysis;
  } catch (e) {
    console.error('   ⚠️ [Scalper] Lỗi analyzePillars:', e.message);
  }

  // Cảnh báo riêng khi phát hiện Lái kéo/đạp trụ ảo lộ liễu
  if (pillarAnalysis && pillarAnalysis.manipulationWarnings && pillarAnalysis.manipulationWarnings.length > 0) {
    if (now - _state.lastPillarAlertTime > 15 * 60 * 1000) {
      _state.lastPillarAlertTime = now;
      const pAlert = proNotifier.formatPillarAlert({
        pillarAnalysis,
        currentPrice: candle.close,
        currentPosition: _state.position,
      });
      await sendDerivativesMessage(pAlert);
    }
  }

  // 7. Market Context Engine (Bối cảnh phiên, Basis, NN)
  let vn30Price = Number.isFinite(extraData.vn30Price) ? extraData.vn30Price : null;
  if (!Number.isFinite(vn30Price)) {
    try {
      const vn30Obj = await dataFetcher.fetchRealtimeVN30Price();
      vn30Price = vn30Obj?.price || null;
    } catch (e) {}
  }
  const barCloseMs = Number.isFinite(candle.timestamp) ? (candle.timestamp + 60) * 1000 : now;
  const v16 = getV16Engines();
  if (extraData.realtimeVN30) {
    v16.cashEngine.ingestCashBasket(extraData.realtimeVN30, barCloseMs);
  }
  if (Number.isFinite(vn30Price) && vn30Price > 0) {
    v16.cashEngine.ingestPrices({
      f1Price: candle.close,
      spotPrice: vn30Price,
      ts: barCloseMs,
    });
  }

  const context = marketContext.buildMarketContext(candle.close, vn30Price, oiData, candle.time);
  _state.lastMarketContext = context;

  // 7b. Dominance Classifier (Phân loại Xu hướng: Trend Day vs Sideway / Choppy)
  let dominanceResult = null;
  try {
    dominanceResult = dominanceClassifier.classifyDominance({
      flowData: flowCombined,
      pillarAnalysis,
      oiData,
      marketStructureData,
      currentPrice: candle.close,
      allCandles,
    });
    _state.lastDominanceResult = dominanceResult;
  } catch (e) {
    console.error('   ⚠️ [Scalper] Lỗi classifyDominance:', e.message);
  }

  // 7c. Predictive Entry Engine (Đón đầu thanh khoản trước khi nổ Vol)
  let predictiveAnalysis = null;
  try {
    predictiveAnalysis = predictiveEntry.analyzePredictiveEntry({
      candle,
      allCandles,
      flowData: flowCombined,
      marketStructureData,
      dominanceResult,
      volMA20,
      indicators,
    });
    _state.lastPredictiveAnalysis = predictiveAnalysis;
  } catch (e) {
    console.error('   ⚠️ [Scalper] Lỗi analyzePredictiveEntry:', e.message);
  }

  // 7d. Breakout Authenticity & Anti-Stop-Hunt Engine (Phân biệt Fake Breakout quét SL Đỉnh 1-2/Đáy 1-2 vs Real Breakout)
  let breakoutAuth = null;
  try {
    breakoutAuth = breakoutAuthenticityEngine.evaluateBreakoutAuthenticity({
      candle,
      allCandles,
      marketStructureData,
      flowData: flowCombined,
      ssiFlow: _state.lastSsiFlow || null,
      orderbook: _state.lastQuote?.orderbook || null,
      pillarAnalysis,
      rawVN30Intraday1m: rawVN301m,
      indicators,
      dominanceResult,
    });
    _state.lastBreakoutAuth = breakoutAuth;

    // Cập nhật / Gài bẫy SweepHunterWatch (TTL 20p) khi thấy ổ SL Đỉnh 1-2 / Đáy 1-2 dễ bị lái kéo rướn quét
    if (_state.sweepHunterWatch && now > _state.sweepHunterWatch.expiresAtMs) {
      _state.sweepHunterWatch = null;
    }
    if (breakoutAuth?.counterStrikeSignal) {
      _state.sweepHunterWatch = null;
    } else if (_state.position === 'NONE' && (breakoutAuth?.watchForSweepReclaim || breakoutAuth?.inducementAlert?.shouldWaitSweepFirst)) {
      const targetSide = breakoutAuth.watchForSweepReclaim?.side || breakoutAuth.inducementAlert?.forDirection;
      const targetZone = breakoutAuth.watchForSweepReclaim?.zonePrice ?? breakoutAuth.inducementAlert?.safeSlAnchor;
      if (targetSide && Number.isFinite(targetZone)) {
        _state.sweepHunterWatch = {
          side: targetSide,
          zonePrice: targetZone,
          armedAtMs: now,
          expiresAtMs: now + 20 * 60 * 1000,
          reason: breakoutAuth.watchForSweepReclaim?.reason || breakoutAuth.inducementAlert?.reason || 'Canh quét SL xong mới đánh',
        };
      }
    }
  } catch (e) {
    console.error('   ⚠️ [Scalper] Lỗi evaluateBreakoutAuthenticity:', e.message);
  }

  // 8. VSA Pattern Detection (theo ngưỡng Dynamic)
  const vsaPatterns = tradeDecision.detectVSAPatterns(allCandles, dynamicThresholds, volRatio);

  // 9. TRAP SHIELD CHECK (Phát hiện bẫy giá giật không kèm volume)
  const prevClose = allCandles.length >= 2 ? allCandles[allCandles.length - 2].close : candle.open;
  const priceMove = Math.abs(candle.close - candle.open);
  const jumpMove = Math.abs(candle.close - prevClose);
  const maxMove = Math.max(priceMove, jumpMove);

  if (maxMove >= TRAP_PRICE_CHANGE_MIN) {
    const isTrapVol = candle.volume < dynamicThresholds.trap || candle.volume < VOL_ANOMALY_MED;
    if (isTrapVol) {
      _state.trapLockUntil = now + TRAP_LOCK_DURATION_MS;
      if (now - _state.lastTrapAlertTime > TRAP_SHIELD_COOLDOWN_MS) {
        _state.lastTrapAlertTime = now;
        const priceDelta = +(candle.close - prevClose).toFixed(1);
        const signStr = priceDelta >= 0 ? `+${priceDelta}` : `${priceDelta}`;
        await intradaySignalEngine.runIntradaySignal({
          dryRun: Boolean(config.aiTradingNotifyFillCloseOnly),
          label: `⚡ GIÁ GIẬT ${signStr}đ về ${candle.close.toFixed(1)} (Vol chỉ ${candle.volume.toLocaleString('vi-VN')} HĐ) ➔ BẪY ĐẠP/KÉO THIẾU VOL!`,
        });
      }
    }
  }

  // Cập nhật floating profit & breakeven
  if (_state.position === 'LONG') {
    const p = candle.high - _state.entryPrice;
    if (p > _state.maxProfit) _state.maxProfit = p;
    if (p >= BREAKEVEN_THRESHOLD) _state.breakevenActive = true;
  } else if (_state.position === 'SHORT') {
    const p = _state.entryPrice - candle.low;
    if (p > _state.maxProfit) _state.maxProfit = p;
    if (p >= BREAKEVEN_THRESHOLD) _state.breakevenActive = true;
  }

  // 10. Check Vượt đỉnh 3 lần thất bại (Triple Top Fakeout)
  const tripleTop = checkTripleTopFakeout(candle, allCandles);
  if (tripleTop) {
    _state.lastTripleTopAlertTime = now;
    if (_state.position === 'LONG') {
      const pnl = candle.close - _state.entryPrice;
      const trade = {
        type: 'LONG',
        entryTime: _state.entryTime,
        entryPrice: _state.entryPrice,
        exitTime: candle.time,
        exitPrice: candle.close,
        pnl: Number(pnl.toFixed(2)),
        reason: `⚠️ Chốt lời: Vượt đỉnh 3 lần thất bại (Triple Top @ ${tripleTop.resistanceLevel.toFixed(1)})`,
        maxProfit: Number(_state.maxProfit.toFixed(2)),
      };
      _state.tradeLog.push(trade);
      let closedConfirmed = !config.entradeDemoEnabled;
      try {
        const dayMgr = config.entradeDemoEnabled ? getDayManager() : null;
        if (dayMgr && dayMgr.activePosition) {
          const closed = await dayMgr.closePosition(candle.close, trade.reason);
          closedConfirmed = Boolean(closed && !dayMgr.activePosition);
        }
      } catch (e) {
        closedConfirmed = false;
        console.error('   ⚠️ [Scalper Entrade] Lỗi đóng vị thế Triple Top:', e.message);
      }
      if (closedConfirmed) {
        _state.position = 'NONE';
        _state.marketState = 'STAND_ASIDE';
        _state.standAsideReason = 'Chốt lời Triple Top, tạm đứng ngoài quan sát';
        _state.currentPlan = null;
        v16.sniperEngine.clearActivePositionThesis();
      }
    }
    await sendTripleTopWarning(candle, tripleTop, indicators, oiData);
    return;
  }

  // 11. Check cấu trúc Đỉnh Sau vs Đỉnh Trước (Swing Highs)
  await checkSwingHighStructure(candle, allCandles);

  // 11b. Check cấu trúc Đáy Sau vs Đáy Trước (Swing Lows)
  await checkSwingLowStructure(candle, allCandles);

  // 12. Check MA Crossover
  await checkMACrossover(allCandles, indicators, oiData);

  // ═════════════════════════════════════════════════════════════
  // 12b. V16 APEX SNIPER POSITION SHIELDS (11:23 Lunch Shield, 13:00 Macro Flip, News+Cash Surge, Cash-Fakeout Abort & Scratch 20p)
  // ═════════════════════════════════════════════════════════════
  if (isV16SniperEnabled() && _state.position !== 'NONE') {
    const dayMgr = config.entradeDemoEnabled ? getDayManager() : null;
    const activePosObj = dayMgr?.activePosition || {
      id: 'STANDALONE_POS',
      side: _state.position,
      confirmedQty: 1,
      avgEntryPrice: _state.entryPrice,
      hardStop: _state.currentPlan?.hardStop ?? _state.entryPrice,
      tp1Hit: _state.breakevenActive,
    };

    const postLunchProp = candle.time >= '13:00'
      ? v16.newsBridge.consumePostLunchOpeningExit(activePosObj, candle.close, barCloseMs)
      : null;
    const lunchShield = v16.newsBridge.evaluatePreLunchShield({
      timeHHMM: candle.time,
      position: activePosObj,
      currentPrice: candle.close,
      nowMs: barCloseMs,
      catalystsOverride: extraData.catalystsOverride || null,
    });
    const emergencyFlipProp = v16.newsBridge.evaluateIntradayEmergencyFlip({
      position: activePosObj,
      currentPrice: candle.close,
      cashBasketEngine: v16.cashEngine,
      nowMs: barCloseMs,
      catalystsOverride: extraData.catalystsOverride || null,
    });
    const thesisProp = v16.sniperEngine.evaluateOpenPositionThesis({
      position: activePosObj,
      bar: candle,
      spotPrice: vn30Price,
      nowMs: barCloseMs,
    });

    const winningV16Exit = postLunchProp || emergencyFlipProp || lunchShield.proposal || thesisProp;
    if (winningV16Exit) {
      const applied = await _applyV16ExitProposal(winningV16Exit, candle);
      if (applied && _state.position === 'NONE') {
        return;
      }
    }
  }

  // ═════════════════════════════════════════════════════════════
  // 13. KIỂM TRA EXIT KHI ĐANG CÓ VỊ THẾ
  // ═════════════════════════════════════════════════════════════
  if (_state.position === 'LONG') {
    const exitResult = checkLongExit(candle, allCandles, _state.currentPlan, pillarAnalysis, dynamicThresholds);
    if (exitResult) {
      const pnl = exitResult.exitPrice - _state.entryPrice;
      const trade = {
        type: 'LONG',
        entryTime: _state.entryTime,
        entryPrice: _state.entryPrice,
        exitTime: candle.time,
        exitPrice: exitResult.exitPrice,
        pnl: Number(pnl.toFixed(2)),
        reason: exitResult.reason,
        maxProfit: Number(_state.maxProfit.toFixed(2)),
      };
      // Đóng lệnh trên sàn Entrade Demo qua DayManager (chỉ giải phóng state khi sàn xác nhận đóng — A03/O07)
      let longClosedConfirmed = !config.entradeDemoEnabled;
      try {
        const dayMgr = config.entradeDemoEnabled ? getDayManager() : null;
        if (dayMgr && dayMgr.activePosition) {
          const closed = await dayMgr.closePosition(exitResult.exitPrice, exitResult.reason);
          longClosedConfirmed = Boolean(closed && !dayMgr.activePosition);
        }
      } catch (e) {
        longClosedConfirmed = false;
        console.error('   ⚠️ [Scalper Entrade] Lỗi đóng vị thế LONG:', e.message);
      }
      if (!longClosedConfirmed) {
        _syncStateFromOms();
        return;
      }
      v16.sniperEngine.clearActivePositionThesis();
      _state.tradeLog.push(trade);

      if (pnl <= 0) {
        _state.consecutiveLosses = (_state.consecutiveLosses || 0) + 1;
      } else {
        _state.consecutiveLosses = 0;
      }
      _state.circuitBreakerUntil = 0;

      const isBBLowerBlocked = bb && candle.close < bb.lower;
      const isMAUptrendBlocked = ma9_26Analysis && ma9_26Analysis.isUptrend && ma26 && candle.close > ma26;
      const v11DisableDirectReverse = isV16SniperEnabled() || entradeConfig.isFlagEnabled('V11_EXIT') || entradeConfig.isFlagEnabled('V11_OMS');

      let canReverseToShort = !v11DisableDirectReverse && exitResult.shouldReverse && candle.time <= STOP_ENTRY_TIME;
      if (canReverseToShort && isBBLowerBlocked) {
        trade.reason += ` (🚫 BB Lower ${bb.lower} chặn đảo Short — Cấm đuổi đáy)`;
        canReverseToShort = false;
      }
      if (canReverseToShort && isMAUptrendBlocked) {
        trade.reason += ` (🚫 MA9/26 Uptrend chặn đảo Short)`;
        canReverseToShort = false;
      }

      if (canReverseToShort) {
        const newPlan = tradeDecision.generateTradePlan(candle.close, 'SHORT', '1M', {
          atr,
          atr5m: mtfContext?.atr5m,
          keyLevels: marketStructureData?.levels,
          swingHighs: marketStructureData?.swingHighs,
          swingLows: marketStructureData?.swingLows,
          swingHighs5m: marketStructureData?.swingHighs5m,
          swingLows5m: marketStructureData?.swingLows5m,
          fiboZones: marketStructureData?.fiboZones,
          liquidityMode: liquidityInfo?.mode,
        });
        const exitMsg = proNotifier.formatExitNotification({
          trade,
          candle,
          indicators,
          context,
          isReverse: true,
          newDirection: 'SHORT',
          newPlan,
          pillarAnalysis,
        });
        await sendDerivativesMessage(exitMsg);

        _state.position = 'SHORT';
        _state.entryPrice = candle.close;
        _state.entryTime = candle.time;
        _state.entryIdx = allCandles.length - 1;
        _state.entryVol = candle.volume;
        _state.maxProfit = 0;
        _state.breakevenActive = false;
        _state.currentPlan = newPlan;

        const v14RevShortCheck = getV14ExecutionBridge().evaluateLegacyEntry({
          source: 'AUTO_REVERSE',
          side: 'SHORT',
          entryPrice: candle.close,
          isReverse: true,
          bars: allCandles,
          candle,
        }, _v14ShadowRunner?.lastDecision || null);
        if (!v14RevShortCheck.allowed) {
          console.log(`   🛡️ [V14 ExecutionBridge] Blocked AUTO_REVERSE SHORT: ${v14RevShortCheck.reasonCode}`);
        } else {
          try {
            const dayMgr = config.entradeDemoEnabled ? getDayManager() : null;
            const tp1Rev = Number((candle.close - (entradeConfig.riskRules.tp1Points ?? 4.5)).toFixed(1));
            const tp2Rev = Number((candle.close - (entradeConfig.riskRules.tp2Points ?? 6.5)).toFixed(1));
            await dayMgr?.openPosition({
              side: 'SHORT',
              quantity: entradeConfig.riskRules.defaultContracts || 5,
              entryPrice: candle.close,
              slPrice: newPlan.hardStop ?? newPlan.sl,
              hardStop: newPlan.hardStop ?? newPlan.sl,
              softStop: newPlan.softStop ?? newPlan.sl,
              tp1: tp1Rev,
              tp2: tp2Rev,
              tp3: newPlan.tp2,
              tpTarget: `TP1 ${tp1Rev} (+${entradeConfig.riskRules.tp1Points ?? 4.5}đ, 40%) | TP2 ${tp2Rev} (+6.5đ, 20%) | TP3 ${newPlan.tp2} (20%)`,
              reason: `Đảo chiều SHORT sau đóng LONG: ${exitResult.reason}`,
              timeframe: '1M',
              orderTime: candle.time,
              isReverse: true,
            });
          } catch (err) {
            console.error('   ⚠️ [Scalper Entrade] Lỗi đảo chiều SHORT:', err.message);
          }
        }
      } else {
        const exitMsg = proNotifier.formatExitNotification({
          trade,
          candle,
          indicators,
          context,
          isReverse: false,
          pillarAnalysis,
        });
        await sendDerivativesMessage(exitMsg);
        _state.position = 'NONE';
        _state.marketState = 'STAND_ASIDE';
        _state.standAsideReason = `Vừa đóng Long (${trade.reason}), tạm đứng ngoài quan sát!`;
        _state.currentPlan = null;
      }
      return;
    }
  } else if (_state.position === 'SHORT') {
    const exitResult = checkShortExit(candle, allCandles, _state.currentPlan, pillarAnalysis, dynamicThresholds);
    if (exitResult) {
      const pnl = _state.entryPrice - exitResult.exitPrice;
      const trade = {
        type: 'SHORT',
        entryTime: _state.entryTime,
        entryPrice: _state.entryPrice,
        exitTime: candle.time,
        exitPrice: exitResult.exitPrice,
        pnl: Number(pnl.toFixed(2)),
        reason: exitResult.reason,
        maxProfit: Number(_state.maxProfit.toFixed(2)),
      };
      // Đóng lệnh trên sàn Entrade Demo qua DayManager (chỉ giải phóng state khi sàn xác nhận đóng — A03/O07)
      let shortClosedConfirmed = !config.entradeDemoEnabled;
      try {
        const dayMgr = config.entradeDemoEnabled ? getDayManager() : null;
        if (dayMgr && dayMgr.activePosition) {
          const closed = await dayMgr.closePosition(exitResult.exitPrice, exitResult.reason);
          shortClosedConfirmed = Boolean(closed && !dayMgr.activePosition);
        }
      } catch (e) {
        shortClosedConfirmed = false;
        console.error('   ⚠️ [Scalper Entrade] Lỗi đóng vị thế SHORT:', e.message);
      }
      if (!shortClosedConfirmed) {
        _syncStateFromOms();
        return;
      }
      v16.sniperEngine.clearActivePositionThesis();
      _state.tradeLog.push(trade);

      if (pnl <= 0) {
        _state.consecutiveLosses = (_state.consecutiveLosses || 0) + 1;
      } else {
        _state.consecutiveLosses = 0;
      }
      _state.circuitBreakerUntil = 0;

      const isBBUpperBlocked = bb && candle.close > bb.upper;
      const isMADowntrendBlocked = ma9_26Analysis && ma9_26Analysis.isDowntrend && ma26 && candle.close < ma26;
      const v11DisableDirectReverse = isV16SniperEnabled() || entradeConfig.isFlagEnabled('V11_EXIT') || entradeConfig.isFlagEnabled('V11_OMS');

      let canReverseToLong = !v11DisableDirectReverse && exitResult.shouldReverse && candle.time <= STOP_ENTRY_TIME;
      if (canReverseToLong && isBBUpperBlocked) {
        trade.reason += ` (🚫 BB Upper ${bb.upper} chặn đảo Long — Cấm đuổi đỉnh)`;
        canReverseToLong = false;
      }
      if (canReverseToLong && isMADowntrendBlocked) {
        trade.reason += ` (🚫 MA9/26 Downtrend chặn đảo Long)`;
        canReverseToLong = false;
      }

      if (canReverseToLong) {
        const newPlan = tradeDecision.generateTradePlan(candle.close, 'LONG', '1M', {
          atr,
          atr5m: mtfContext?.atr5m,
          keyLevels: marketStructureData?.levels,
          swingHighs: marketStructureData?.swingHighs,
          swingLows: marketStructureData?.swingLows,
          swingHighs5m: marketStructureData?.swingHighs5m,
          swingLows5m: marketStructureData?.swingLows5m,
          fiboZones: marketStructureData?.fiboZones,
          liquidityMode: liquidityInfo?.mode,
        });
        const exitMsg = proNotifier.formatExitNotification({
          trade,
          candle,
          indicators,
          context,
          isReverse: true,
          newDirection: 'LONG',
          newPlan,
          pillarAnalysis,
        });
        await sendDerivativesMessage(exitMsg);

        _state.position = 'LONG';
        _state.entryPrice = candle.close;
        _state.entryTime = candle.time;
        _state.entryIdx = allCandles.length - 1;
        _state.entryVol = candle.volume;
        _state.maxProfit = 0;
        _state.breakevenActive = false;
        _state.currentPlan = newPlan;

        const v14RevLongCheck = getV14ExecutionBridge().evaluateLegacyEntry({
          source: 'AUTO_REVERSE',
          side: 'LONG',
          entryPrice: candle.close,
          isReverse: true,
          bars: allCandles,
          candle,
        }, _v14ShadowRunner?.lastDecision || null);
        if (!v14RevLongCheck.allowed) {
          console.log(`   🛡️ [V14 ExecutionBridge] Blocked AUTO_REVERSE LONG: ${v14RevLongCheck.reasonCode}`);
        } else {
          try {
            const dayMgr = config.entradeDemoEnabled ? getDayManager() : null;
            const tp1Rev = Number((candle.close + (entradeConfig.riskRules.tp1Points ?? 4.5)).toFixed(1));
            const tp2Rev = Number((candle.close + (entradeConfig.riskRules.tp2Points ?? 6.5)).toFixed(1));
            await dayMgr?.openPosition({
              side: 'LONG',
              quantity: entradeConfig.riskRules.defaultContracts || 5,
              entryPrice: candle.close,
              slPrice: newPlan.hardStop ?? newPlan.sl,
              hardStop: newPlan.hardStop ?? newPlan.sl,
              softStop: newPlan.softStop ?? newPlan.sl,
              tp1: tp1Rev,
              tp2: tp2Rev,
              tp3: newPlan.tp2,
              tpTarget: `TP1 ${tp1Rev} (+${entradeConfig.riskRules.tp1Points ?? 4.5}đ, 40%) | TP2 ${tp2Rev} (+6.5đ, 20%) | TP3 ${newPlan.tp2} (20%)`,
              reason: `Đảo chiều LONG sau đóng SHORT: ${exitResult.reason}`,
              timeframe: '1M',
              orderTime: candle.time,
              isReverse: true,
            });
          } catch (err) {
            console.error('   ⚠️ [Scalper Entrade] Lỗi đảo chiều LONG:', err.message);
          }
        }
      } else {
        const exitMsg = proNotifier.formatExitNotification({
          trade,
          candle,
          indicators,
          context,
          isReverse: false,
          pillarAnalysis,
        });
        await sendDerivativesMessage(exitMsg);
        _state.position = 'NONE';
        _state.marketState = 'STAND_ASIDE';
        _state.standAsideReason = `Vừa đóng Short (${trade.reason}), tạm đứng ngoài quan sát!`;
        _state.currentPlan = null;
      }
      return;
    }
  }

  // ═════════════════════════════════════════════════════════════
  // 14. KIỂM TRA MỞ VỊ THẾ MỚI — V16 APEX SNIPER (PHỤC KÍCH HẬU RŨ BỎ & ĐỒNG THUẬN RỔ CƠ SỞ VN30) + NGHỈ KHI ĐẠT MỤC TIÊU LÃI NGÀY
  // ═════════════════════════════════════════════════════════════
  if (_state.position === 'NONE' && candle.time >= START_TIME && candle.time <= STOP_ENTRY_TIME) {
    if (config.entradeDemoEnabled) {
      const profitTier = getDayManager()?.getDailyProfitTierStatus?.();
      if (profitTier && !profitTier.canOpenNewTrade) {
        _state.pendingEntryWatch = null;
        if (isV16SniperEnabled()) v16.sniperEngine.armedAmbush = null;
        _state.marketState = 'STAND_ASIDE';
        _state.standAsideReason = profitTier.label;
        _recordDiagBlock('DAILY_PROFIT_TARGET_REACHED');
        return;
      }
    }

    if (isV16SniperEnabled()) {
      const prevArmedSnapshot = v16.sniperEngine.armedAmbush ? { ...v16.sniperEngine.armedAmbush } : null;
      const spotClosed1m = Array.isArray(extraData.spotClosed1m) ? extraData.spotClosed1m : [];
      const spotClosed5m = Array.isArray(extraData.spotClosed5m) ? extraData.spotClosed5m : [];
      const v16Eval = v16.sniperEngine.evaluateOnClosed1mBar({
        bar: candle,
        f1Closed1m: allCandles,
        spotClosed1m,
        f1Closed5m: bars5m,
        spotClosed5m,
        spotPrice: vn30Price,
        oiData,
        nowMs: barCloseMs,
        catalystsOverride: extraData.catalystsOverride || null,
      });

      if (v16Eval.action === 'ARM_AMBUSH' && v16Eval.armedAmbush) {
        const amb = v16Eval.armedAmbush;
        _state.marketState = 'STAND_ASIDE';
        _state.standAsideReason = `🦅 [V16 AMBUSH ARMED] Gài phục kích ${amb.side} @ ${amb.limitPrice} (Mép rũ <= ${amb.ambushTriggerPx} | Hộp ${amb.box.tag}: ${amb.box.fLow}–${amb.box.fHigh} | Score ${amb.sniperScore})`;
        if (!_state.preventRetroactiveEntry && _lastBroadcastedAmbushId !== amb.id) {
          _lastBroadcastedAmbushId = amb.id;
          _lastBroadcastedAmbushSide = amb.side;
          _broadcastV16PublicPsSignal(formatV16PublicAmbushArmedMsg(amb, v16.cashEngine.getSnapshotSummary()));
        }
        console.log(`   ${_state.standAsideReason}`);
        return;
      }

      if (v16Eval.action === 'WAIT_AMBUSH' && v16Eval.armedAmbush) {
        const amb = v16Eval.armedAmbush;
        _state.marketState = 'STAND_ASIDE';
        _state.standAsideReason = `⏳ [V16 ĐANG RÌNH NHỊP RŨ] Chờ F1 nhúng về ${amb.ambushTriggerPx} để bắt ${amb.side} (VN30 Cơ Sở đang giữ biên vững)`;
        return;
      }

      if (v16Eval.action === 'CANCEL_AMBUSH') {
        _recordDiagBlock(`V16_${v16Eval.reasonCode}`);
        _state.marketState = 'STAND_ASIDE';
        _state.standAsideReason = `🛡️ [V16 HỦY PHỤC KÍCH 0đ] ${v16Eval.detail || v16Eval.reasonCode}`;
        if (_lastBroadcastedAmbushId) {
          _broadcastV16PublicPsSignal(formatV16PublicAmbushCancelMsg(_lastBroadcastedAmbushSide || prevArmedSnapshot?.side, v16Eval.detail || v16Eval.reasonCode));
          _lastBroadcastedAmbushId = null;
          _lastBroadcastedAmbushSide = null;
        }
        console.log(`   ${_state.standAsideReason}`);
        return;
      }

      if (v16Eval.action === 'FIRE_SNIPER_ENTRY' && v16Eval.candidate) {
        await _executeV16SniperCandidate(v16Eval.candidate, {
          candle,
          oiData,
          now: barCloseMs,
          rearmAmbushOnDrift: prevArmedSnapshot,
        });
        return;
      }

      _recordDiagBlock(`V16_${v16Eval.reasonCode || 'WAIT'}`);
      _state.marketState = 'STAND_ASIDE';
      _state.standAsideReason = `🦅 [V16 Apex Sniper] ${v16Eval.detail || v16Eval.reasonCode}`;
      return;
    }

    // 14.0. Nếu đang theo dõi kiểm định 15s–60s–2p từ nến trước: cập nhật bằng nến 1M vừa đóng trước!
    // • ENTER -> mở lệnh ngay theo giá đóng cửa + SL anchor cập nhật
    // • CANCEL (>=90% trap veto / timeout) -> xóa watch và CHO PHÉP đánh giá lại nến hiện tại (kể cả đảo chiều ngược lại!)
    // • WAIT -> giữ nguyên watch, không ghi đè tín hiệu mới
    if (_state.pendingEntryWatch && _state.pendingEntryWatch.triggerBarTimestamp < candle.timestamp) {
      const watch = _state.pendingEntryWatch;
      tradeDecision.updateRetestWatchOnBar(watch, candle, { nowMs: now });
      const evalBar = tradeDecision.evaluatePendingRetestWatch(watch, {
        currentPrice: candle.close,
        nowMs: now,
        orderbook: _state.lastQuote?.orderbook || null,
        latestBar: candle,
        dominanceDayType: dominanceResult?.dayType || null,
        pillarAligned: _isPillarAlignedForDirection(pillarAnalysis, watch.direction),
      });
      if (evalBar.action === 'ENTER') {
        _state.pendingEntryWatch = null;
        console.log(`   🎯 [RetestWatch 1M] CONFIRM ${watch.direction} @ ${candle.close} -> ${evalBar.scenario} (retrace=${evalBar.stats?.priceRetraceRatio}, vol=${evalBar.stats?.volRecoveryRatio})`);
        await _executeConfirmedEntry({
          direction: watch.direction,
          timeframe: watch.timeframe || '1M',
          entryPrice: candle.close,
          candle,
          allCandles,
          setupInfo: watch.setupInfo,
          decision: watch.decision,
          extraContext: {
            ...(watch.extraContext || {}),
            marketStructureData: marketStructureData ?? watch.extraContext?.marketStructureData,
            dominanceResult: dominanceResult ?? watch.extraContext?.dominanceResult,
            liquidityInfo: liquidityInfo ?? watch.extraContext?.liquidityInfo,
          },
          slAnchorOverride: evalBar.updatedSlAnchor ?? watch.anchorExtreme,
          retestTag: `${evalBar.reasonLabel} (${evalBar.stats?.barsObserved || 1}p)`,
          retestScenario: evalBar.scenario,
          now,
        });
        return;
      }
      if (evalBar.action === 'CANCEL') {
        _state.pendingEntryWatch = null;
        if (evalBar.scenario === 'SCENARIO_D_TRAP_VETO') {
          _state.diagnostics.retestTrapVetoesToday += 1;
        } else {
          _state.diagnostics.retestTimeoutsToday += 1;
        }
        _state.diagnostics.lastRetestScenario = evalBar.scenario;
        _recordDiagBlock(`RETEST_${evalBar.reasonCode || 'CANCEL'}`);
        console.log(`   🛡️ [RetestWatch 1M] CANCEL ${watch.direction} @ ${candle.close} -> ${evalBar.reasonCode} (đánh giá lại ngay nến hiện tại)`);
        // Fall through so opposite-direction setups on this very candle can evaluate cleanly!
      } else {
        _state.standAsideReason = `⏳ [${watch.direction}] Đang kiểm định lực hồi (${Math.round((evalBar.stats?.priceRetraceRatio || 0) * 100)}% giá / ${Math.round((evalBar.stats?.volRecoveryRatio || 0) * 100)}% vol, ${evalBar.stats?.barsObserved || 0}p)`;
        return;
      }
    }

    // Khóa lệnh bởi Trap Shield
    if (now < _state.trapLockUntil) {
      console.log(`   🛡️ [Trap Shield] Entry LOCKED cho đến ${new Date(_state.trapLockUntil).toLocaleTimeString('vi-VN', { timeZone: config.timezone })}`);
      return;
    }

    // Cấm mở giờ tử thần, ATO hoặc sát giờ nghỉ trưa thanh khoản kiệt (< 600 HĐ lúc 11:18-11:30 tránh kẹt bẫy qua trưa)
    if (context && context.shouldBlockEntry) {
      _recordDiagBlock('SESSION_BLOCK');
      console.log(`   🚧 [Session] Khung giờ ${context.session?.id || 'UNKNOWN'} — Cấm mở vị thế`);
      return;
    }
    if (candle.time >= '11:05' && candle.time <= '11:30' && candle.volume < 650) {
      _recordDiagBlock('PRE_LUNCH_THIN_VOL');
      return;
    }
    if (candle.volume < 260) {
      _recordDiagBlock('ULTRA_THIN_BAR_VOL');
      return;
    }

    // Cấm FOMO nổ vol cao trào (> dynamicThresholds.fomo)
    if (candle.volume > dynamicThresholds.fomo) {
      if (now - _state.lastNotiTime > NOTI_COOLDOWN_MS) {
        const fomoMsg = proNotifier.formatFomoWarning({
          candle,
          indicators,
          context,
          liquidityInfo,
          pillarAnalysis,
        });
        await sendDerivativesMessage(fomoMsg);
        _state.lastNotiTime = now;
      }
      return;
    }

    // Chặn Anti-Climax Chasing khi không có tín hiệu đón đầu đảo chiều (Smart Money đã ăn cỗ xong)
    if (predictiveAnalysis?.antiClimaxBlock && !predictiveAnalysis?.signal) {
      console.log(`   🚫 [Scalper] ${predictiveAnalysis.reason}`);
      return;
    }

    // Hướng đề xuất:
    //   ƯU TIÊN 0: Săn Hậu Quét SL (Fake Breakout Reclaim)
    //   ƯU TIÊN 1: Đón đầu (Predictive)
    //   ƯU TIÊN 2: Xung lực đẩy >= 1,800 HĐ / Bật lại sau nhịp nghỉ sóng cầu-cung mạnh (User Rule #3, #5, #6)
    //   Chặn đề xuất ngược sóng khi đang nghỉ chỉnh vol thấp trong sóng cầu/cung mạnh!
    //   ƯU TIÊN 3: Momentum nến
    let proposedDirection = null;
    let isPredictiveTrigger = false;
    const rwNow = flowCombined?.rollingWave || null;

    if (breakoutAuth?.counterStrikeSignal) {
      proposedDirection = breakoutAuth.counterStrikeSignal.direction;
      isPredictiveTrigger = true;
      console.log(`   🎯 [Scalper 1M] SĂN HẬU QUÉT SL (SFP): ${breakoutAuth.counterStrikeSignal.type} -> ${proposedDirection} (Conf: ${breakoutAuth.counterStrikeSignal.confidence}%)`);
    } else if (predictiveAnalysis?.signal) {
      proposedDirection = predictiveAnalysis.signal.direction;
      isPredictiveTrigger = true;
      console.log(`   🎯 [Scalper 1M] TÍN HIỆU ĐÓN ĐẦU: ${predictiveAnalysis.signal.type} -> ${proposedDirection} (Conf: ${predictiveAnalysis.signal.confidence}%)`);
    } else if (rwNow?.demandThrust1800Now || rwNow?.bullishPullbackResumeNow) {
      proposedDirection = 'LONG';
      console.log(`   🚀 [Scalper 1M] ĐỊNH HƯỚNG CẦU MẠNH -> LONG (${rwNow.summaryText})`);
    } else if (rwNow?.supplyThrust1800Now || rwNow?.bearishPullbackResumeNow) {
      proposedDirection = 'SHORT';
      console.log(`   🚀 [Scalper 1M] ĐỊNH HƯỚNG CUNG MẠNH -> SHORT (${rwNow.summaryText})`);
    } else if (rwNow?.isBullishRestPullback && !candle.isGreen) {
      _recordDiagBlock('BULL_WAVE_REST_WAIT_LONG');
      _state.position = 'NONE';
      _state.marketState = 'STAND_ASIDE';
      _state.standAsideReason = '🟡 Đang nghỉ chỉnh vol thấp trong sóng cầu mạnh — Chờ cây xanh bật lại Long, CẤM Short ngược!';
      return;
    } else if (rwNow?.isBearishRestPullback && candle.isGreen) {
      _recordDiagBlock('BEAR_WAVE_REST_WAIT_SHORT');
      _state.position = 'NONE';
      _state.marketState = 'STAND_ASIDE';
      _state.standAsideReason = '🟡 Đang hồi nhẹ vol thấp trong sóng cung mạnh — Chờ cây đỏ đạp lại Short, CẤM Long ngược!';
      return;
    } else {
      proposedDirection = candle.isGreen ? 'LONG' : 'SHORT';
    }

    // Kiểm tra Dominance Lock (Trend Day Lock — Khóa Short nếu Trend Bull, Khóa Long nếu Trend Bear)
    if (dominanceResult) {
      const dirAllowed = dominanceClassifier.isDirectionAllowed(proposedDirection);
      if (!dirAllowed.allowed) {
        console.log(`   🚫 [DominanceLock] ${dirAllowed.reason}`);
        return;
      }
    }

    // Nhận diện Setup Playbook (V15.2: tích hợp breakoutAuth để săn hậu quét SL & neo SL ngoài cụm Đỉnh 1-2 / Đáy 1-2)
    const setupInfo = tradeDecision.detectPlaybookSetup({
      candle,
      allCandles,
      direction: proposedDirection,
      marketStructureData,
      flowData: flowCombined,
      vsaPatterns,
      predictiveSignal: predictiveAnalysis?.signal || null,
      breakoutAuth,
      indicators,
      pillarAnalysis,
    });
    const isEarlyDominance = setupInfo?.type === 'EARLY_DOMINANCE' || Boolean(setupInfo?.skipRetestStaging);

    // Chấm điểm tin cậy 5 lớp toàn diện + Thẩm định Fake vs Real Breakout
    const decision = tradeDecision.calculateConfidence({
      candle,
      allCandles,
      direction: proposedDirection,
      indicators,
      vsaPatterns,
      marketContext: context,
      volumeThresholds: dynamicThresholds,
      volRatio,
      marketStructureData,
      flowData: flowCombined,
      pillarAnalysis,
      setupInfo,
      dominanceResult,
      predictiveSignal: predictiveAnalysis?.signal || null,
      breakoutAuth,
    });

    // Kiểm tra các bộ lọc an toàn bổ sung
    // A. Lọc trap râu nến
    if (candle.isGreen && candle.upperWick >= WICK_TRAP_MIN && candle.upperWick > candle.body) {
      console.log(`   🚫 [Scalper] Lọc Bull Trap ${candle.time}: UpWick ${candle.upperWick}đ > Body ${candle.body}đ`);
      return;
    }
    if (!candle.isGreen && candle.lowerWick >= WICK_TRAP_MIN && candle.lowerWick > candle.body) {
      console.log(`   🚫 [Scalper] Lọc Bear Trap ${candle.time}: LowWick ${candle.lowerWick}đ > Body ${candle.body}đ`);
      return;
    }

    // B. Lọc Bollinger Bands (Cấm đuổi đỉnh/đáy cho lệnh Momentum, KHÔNG chặn Tín hiệu đón đầu Spring/Upthrust)
    if (bb && !isPredictiveTrigger) {
      if (candle.isGreen && candle.close > bb.upper) {
        console.log(`   🚫 [Scalper] Chặn LONG ${candle.time}: Giá ${candle.close} > BB Upper ${bb.upper}`);
        if (now - _state.lastNotiTime > NOTI_COOLDOWN_MS) {
          await sendBBBlockWarning(candle, indicators, oiData, 'LONG');
          _state.lastNotiTime = now;
        }
        return;
      }
      if (!candle.isGreen && candle.close < bb.lower) {
        console.log(`   🚫 [Scalper] Chặn SHORT ${candle.time}: Giá ${candle.close} < BB Lower ${bb.lower}`);
        if (now - _state.lastNotiTime > NOTI_COOLDOWN_MS) {
          await sendBBBlockWarning(candle, indicators, oiData, 'SHORT');
          _state.lastNotiTime = now;
        }
        return;
      }
    }

    // C. Lọc MA9 & MA26 / EMA9 & EMA21 Trend (KHÔNG chặn Tín hiệu Đón đầu & Chủ động gốc sóng EARLY_DOMINANCE)
    const emaTrendDown = indicators?.ema9 && indicators?.ema21 ? (indicators.ema9 < indicators.ema21) : (ma9_26Analysis?.isDowntrend);
    const emaTrendUp = indicators?.ema9 && indicators?.ema21 ? (indicators.ema9 > indicators.ema21) : (ma9_26Analysis?.isUptrend);
    if (ma9_26Analysis && !isPredictiveTrigger && !isEarlyDominance) {
      if (candle.isGreen && emaTrendDown && ma26 && candle.close < ma26) {
        console.log(`   🚫 [Scalper] Chặn LONG ${candle.time}: Ngược xu hướng EMA/MA (Downtrend)`);
        return;
      }
      if (!candle.isGreen && emaTrendUp && ma26 && candle.close > ma26) {
        console.log(`   🚫 [Scalper] Chặn SHORT ${candle.time}: Ngược xu hướng EMA/MA (Uptrend)`);
        return;
      }
    }

    // D. Lọc Đồng thuận Trụ & Bẫy kéo/đạp trụ ĐÚNG CHIỀU:
    // - Không vào LONG khi trụ đồng thuận SHORT hoặc đang kéo thốc 1 trụ ảo (BULL_TRAP_SINGLE_PUMP)
    // - Không vào SHORT khi trụ đồng thuận LONG hoặc đang đạp thốc 1 trụ ảo (BEAR_TRAP_SINGLE_DUMP)
    if (pillarAnalysis) {
      if (proposedDirection === 'LONG' && (pillarAnalysis.isAlignedWithShort || pillarAnalysis.manipulationTrap?.blocksDirection === 'LONG')) {
        _recordDiagBlock('PILLAR_BLOCK_LONG');
        console.log(`   🚫 [Scalper] Chặn LONG ${candle.time}: Trụ VN30 ngược chiều / Bẫy kéo trụ đơn lẻ (${pillarAnalysis.bearishCount}/7 mã đỏ)`);
        return;
      }
      if (proposedDirection === 'SHORT' && (pillarAnalysis.isAlignedWithLong || pillarAnalysis.manipulationTrap?.blocksDirection === 'SHORT')) {
        _recordDiagBlock('PILLAR_BLOCK_SHORT');
        console.log(`   🚫 [Scalper] Chặn SHORT ${candle.time}: Trụ VN30 ngược chiều / Bẫy đạp trụ đơn lẻ (${pillarAnalysis.bullishCount}/7 mã xanh)`);
        return;
      }
    }

    // E. ĐIỀU KIỆN QUYẾT ĐỊNH: ĐỦ ĐỘ TIN CẬY + STOP GEOMETRY + KIỂM ĐỊNH 15s–60s–2p (CHỐNG DÍNH SL ĐẦU NGÀY & BẪY ĐỈNH 2 / ĐÁY 2)
    if (decision.shouldTrade && !decision.hardBlock && !_state.preventRetroactiveEntry) {
      _state.diagnostics.candidateSignalsToday += 1;
      const isFirst = _isFirstTradeOfDay();
      const stageCheck1m = tradeDecision.shouldStageRetestConfirmation({
        candle,
        allCandles,
        direction: proposedDirection,
        setupInfo,
        isFirstTradeOfDay: isFirst,
      });
      const safeTwinAnchor = breakoutAuth?.inducementAlert?.forDirection === proposedDirection
        ? breakoutAuth.inducementAlert.safeSlAnchor
        : null;
      const extraCtx1m = {
        marketStructureData,
        dominanceResult,
        liquidityInfo,
        atr,
        atr5m: mtfContext?.atr5m,
        predictiveSlDistance: predictiveAnalysis?.signal?.slDistance || null,
        predictiveSl: predictiveAnalysis?.signal?.sl || null,
        reasonLabel: `${setupInfo.label || 'Tín hiệu 5 lớp'} (Conf: ${decision.confidence}%)`,
      };

      if (stageCheck1m.shouldStage) {
        _state.pendingEntryWatch = tradeDecision.createPendingRetestWatch({
          direction: proposedDirection,
          timeframe: '1M',
          candle,
          allCandles,
          setupInfo,
          decision,
          isFirstTradeOfDay: isFirst,
          nowMs: now,
          currentLot: _state.lastQuote?.lot ?? null,
          extraContext: extraCtx1m,
        });
        if (safeTwinAnchor !== null) {
          _state.pendingEntryWatch.anchorExtreme = proposedDirection === 'SHORT'
            ? Math.max(_state.pendingEntryWatch.anchorExtreme, safeTwinAnchor)
            : Math.min(_state.pendingEntryWatch.anchorExtreme, safeTwinAnchor);
        }
        _state.diagnostics.retestWatchesArmedToday += 1;
        _state.position = 'NONE';
        _state.marketState = 'STAND_ASIDE';
        _state.standAsideReason = `⏳ [1M ${proposedDirection}${isFirst ? ' — Lệnh #1' : ''}] Chờ 15s–2p kiểm định lực hồi/cầu sau điểm gãy @ ${candle.close.toFixed(1)} (biên ${stageCheck1m.impulse.breakExtreme}–${_state.pendingEntryWatch.anchorExtreme})`;
        console.log(`   ⏳ [RetestWatch 1M] Armed ${proposedDirection} @ ${candle.close} | anchor=${_state.pendingEntryWatch.anchorExtreme} | break=${stageCheck1m.impulse.breakExtreme} | firstTrade=${isFirst}`);
        return;
      }

      const resolvedSlAnchor = (() => {
        const baseAnc = stageCheck1m.anchorExtreme ?? setupInfo?.slAnchor ?? null;
        if (safeTwinAnchor === null) return baseAnc;
        if (baseAnc === null) return safeTwinAnchor;
        return proposedDirection === 'SHORT' ? Math.max(baseAnc, safeTwinAnchor) : Math.min(baseAnc, safeTwinAnchor);
      })();

      await _executeConfirmedEntry({
        direction: proposedDirection,
        timeframe: '1M',
        entryPrice: candle.close,
        candle,
        allCandles,
        setupInfo,
        decision,
        extraContext: extraCtx1m,
        slAnchorOverride: resolvedSlAnchor,
        retestTag: stageCheck1m.reason === 'STOP_HUNT_SWEEP_ALREADY_RECLAIMED'
          ? 'Săn hậu quét SL'
          : (stageCheck1m.reason === 'ALREADY_RETESTED_MULTI_BAR' ? 'Đã retest đa nến' : 'Sweep/Reclaim xác nhận'),
        now,
      });
    } else {
      // VỊ THẾ RÕ RÀNG: ĐỨNG NGOÀI QUAN SÁT (STAND ASIDE)
      _state.position = 'NONE';
      _state.marketState = 'STAND_ASIDE';
      _state.standAsideReason = decision.standAsideReason || 'Chưa đủ điều kiện 5 lớp xác nhận';
      console.log(`   ⏸️ [Scalper 1M] Nến ${candle.time}: VỊ THẾ ĐỨNG NGOÀI QUAN SÁT (Confidence: ${decision.confidence}% | Lý do: ${_state.standAsideReason})`);

      // Nếu phát hiện HARD BLOCK sát Hỗ trợ / Kháng cự: Gửi alert Stand Aside Trap Shield để trader kiên nhẫn
      if (decision.hardBlock && (now - _state.lastStandAsideAlertTime > TRAP_SHIELD_COOLDOWN_MS)) {
        _state.lastStandAsideAlertTime = now;
        const standAsideMsg = proNotifier.formatStandAsideNotification({
          candle,
          direction: proposedDirection,
          decision,
          reason: decision.hardBlockReason,
          marketStructureData,
          indicators,
          context,
          pillarAnalysis,
          liquidityInfo,
        });
        await sendDerivativesMessage(standAsideMsg);
        console.log(`   🛡️ [Scalper 1M] Đã gửi thông báo ĐỨNG NGOÀI QUAN SÁT & CHẶN BẪY S/R!`);
      }
    }
  }
}

// ─── EXIT CHECK: LONG ────────────────────────────────────────
function checkLongExit(candle, allCandles, currentPlan = null, pillarAnalysis = null, dynamicThresholds = null) {
  const idx = allCandles.length - 1;
  const vt = dynamicThresholds || { exitOppositeMin: 2000, exitOppositeMax: 3200, climax: 3200 };
  const hardBuf = 1.2;

  // 1. Cắt lỗ MTL theo kế hoạch (khi V11_EXIT bật trên OMS, ExitArbiter chịu trách nhiệm 100% Hard/Soft Stop với kiểm tra nhân quả thời gian S06/A08, tránh dùng high/low đầu nến quét nhầm SL vừa mới dời ở TP2!)
  const omsOwnsStops = Boolean(config.entradeDemoEnabled && entradeConfig.isFlagEnabled('V11_EXIT') && getDayManager()?.activePosition);
  if (!omsOwnsStops && currentPlan && currentPlan.sl) {
    if (candle.low <= currentPlan.sl - hardBuf) {
      const hardExit = parseFloat((currentPlan.sl - hardBuf).toFixed(1));
      return { exitPrice: hardExit, reason: `🚨 Hard Stop khẩn cấp (vượt SL ${currentPlan.sl.toFixed(1)} -> ${hardExit.toFixed(1)})`, shouldReverse: false };
    }
    if (candle.close <= currentPlan.sl) {
      return { exitPrice: candle.close, reason: `🛑 Đóng nến phá cấu trúc SL ${currentPlan.sl.toFixed(1)} (Close ${candle.close.toFixed(1)})`, shouldReverse: false };
    }
  }

  // 2. Chốt lời TP3 hoàn tất (1 HĐ runner đạt mục tiêu sóng — TP1/TP2 chốt từng phần đã xử lý ở ExitArbiter)
  const longFinalTp = currentPlan?.tp3 ?? null;
  if (longFinalTp && candle.high >= longFinalTp) {
    return { exitPrice: longFinalTp, reason: `🎯 Chốt lời hoàn tất TP3 (${longFinalTp.toFixed(1)}) — Đạt mục tiêu sóng`, shouldReverse: false };
  }

  // 3. Breakeven bảo toàn vốn (chỉ khi chạy standalone không có OMS; khi có OMS, ExitArbiter tự xử lý SL giá vốn / +4đ)
  if (!config.entradeDemoEnabled && _state.breakevenActive && candle.close <= _state.entryPrice) {
    return { exitPrice: _state.entryPrice, reason: `🛡️ Hòa vốn sau khi đạt mốc +${_state.maxProfit.toFixed(1)}đ`, shouldReverse: false };
  }

  // 4. Kích hoạt Breakeven khi chạm TP1
  if (currentPlan && currentPlan.tp1 && candle.high >= currentPlan.tp1 && !_state.breakevenActive) {
    _state.breakevenActive = true;
  }

  // Khi chạy kèm OMS: chỉ để 1M Climax / nến đối ứng chốt phần runner sau khi đã đạt TP2 (tránh cắt non 5 HĐ trước TP1/TP2!)
  const omsActivePos = config.entradeDemoEnabled ? getDayManager()?.activePosition : null;
  const isRunnerStage = !omsActivePos || Boolean(omsActivePos.tp2Hit);

  // 5. Climax Long cực mạnh (> climax threshold) -> chốt lời vùng cực trị cho 1 HĐ runner (hoặc standalone)
  if (isRunnerStage && candle.isGreen && candle.volume > vt.climax) {
    const hasLongWick = candle.upperWick >= 1.2;
    return {
      exitPrice: candle.close,
      reason: `🔥 Nổ vol Long Climax ${candle.volume.toLocaleString()} HĐ${hasLongWick ? ` + Rút râu ${candle.upperWick}đ` : ' → Chốt lời đảo chiều'}`,
      shouldReverse: hasLongWick,
    };
  }

  // 6. Đảo chiều cấu trúc mạnh: 5/7 trụ đồng loạt xả ĐỎ + cây đối ứng ĐỎ nổ vol lớn
  if (pillarAnalysis && pillarAnalysis.bearishCount >= 5 && !candle.isGreen && candle.volume >= vt.exitOppositeMin) {
    return {
      exitPrice: candle.close,
      reason: `🏛️ 5/7 trụ xả ĐỎ kèm nến bán ${candle.volume.toLocaleString()} HĐ`,
      shouldReverse: false,
    };
  }

  // 7. Cây đối ứng ĐỎ nổ vol cực mạnh vượt ngưỡng exitOppositeMax (gãy nền cấu trúc / đảo chiều runner)
  if (isRunnerStage && !candle.isGreen && candle.volume >= vt.exitOppositeMax && (candle.close < (_state.entryPrice - 2.0) || _state.maxProfit >= 5.0)) {
    const isBearTrap = candle.lowerWick >= WICK_TRAP_MIN && candle.lowerWick > candle.body;
    return {
      exitPrice: candle.close,
      reason: `🔴 Gãy nền ĐỎ nổ vol ${candle.volume.toLocaleString()} HĐ`,
      shouldReverse: !isBearTrap,
    };
  }

  // 8. Hết phiên
  if (candle.time >= '14:28') {
    return { exitPrice: candle.close, reason: `⏰ Hết phiên giao dịch`, shouldReverse: false };
  }

  return null; // Giữ lệnh theo Plan SL/TP
}

// ─── EXIT CHECK: SHORT ───────────────────────────────────────
function checkShortExit(candle, allCandles, currentPlan = null, pillarAnalysis = null, dynamicThresholds = null) {
  const idx = allCandles.length - 1;
  const vt = dynamicThresholds || { exitOppositeMin: 2000, exitOppositeMax: 3200, climax: 3200 };
  const hardBuf = 1.2;

  // 1. Cắt lỗ MTL theo kế hoạch (khi V11_EXIT bật trên OMS, ExitArbiter chịu trách nhiệm 100% Hard/Soft Stop với kiểm tra nhân quả thời gian S06/A08, tránh dùng high/low đầu nến quét nhầm SL vừa mới dời ở TP2!)
  const omsOwnsShortStops = Boolean(config.entradeDemoEnabled && entradeConfig.isFlagEnabled('V11_EXIT') && getDayManager()?.activePosition);
  if (!omsOwnsShortStops && currentPlan && currentPlan.sl) {
    if (candle.high >= currentPlan.sl + hardBuf) {
      const hardExit = parseFloat((currentPlan.sl + hardBuf).toFixed(1));
      return { exitPrice: hardExit, reason: `🚨 Hard Stop khẩn cấp (vượt SL ${currentPlan.sl.toFixed(1)} -> ${hardExit.toFixed(1)})`, shouldReverse: false };
    }
    if (candle.close >= currentPlan.sl) {
      return { exitPrice: candle.close, reason: `🛑 Đóng nến phá cấu trúc SL ${currentPlan.sl.toFixed(1)} (Close ${candle.close.toFixed(1)})`, shouldReverse: false };
    }
  }

  // 2. Chốt lời TP3 hoàn tất (1 HĐ runner đạt mục tiêu sóng — TP1/TP2 chốt từng phần đã xử lý ở ExitArbiter)
  const shortFinalTp = currentPlan?.tp3 ?? null;
  if (shortFinalTp && candle.low <= shortFinalTp) {
    return { exitPrice: shortFinalTp, reason: `🎯 Chốt lời hoàn tất TP3 (${shortFinalTp.toFixed(1)}) — Đạt mục tiêu sóng`, shouldReverse: false };
  }

  // 3. Breakeven bảo toàn vốn (chỉ khi chạy standalone không có OMS; khi có OMS, ExitArbiter tự xử lý SL giá vốn / +4đ)
  if (!config.entradeDemoEnabled && _state.breakevenActive && candle.close >= _state.entryPrice) {
    return { exitPrice: _state.entryPrice, reason: `🛡️ Hòa vốn sau khi đạt mốc +${_state.maxProfit.toFixed(1)}đ`, shouldReverse: false };
  }

  // 4. Kích hoạt Breakeven khi chạm TP1
  if (currentPlan && currentPlan.tp1 && candle.low <= currentPlan.tp1 && !_state.breakevenActive) {
    _state.breakevenActive = true;
  }

  // Khi chạy kèm OMS: chỉ để 1M Climax / nến đối ứng chốt phần runner sau khi đã đạt TP2 (tránh cắt non 5 HĐ trước TP1/TP2!)
  const omsActivePosShort = config.entradeDemoEnabled ? getDayManager()?.activePosition : null;
  const isShortRunnerStage = !omsActivePosShort || Boolean(omsActivePosShort.tp2Hit);

  // 5. Climax Short cực mạnh (> climax threshold) -> chốt lời vùng cực trị cho 1 HĐ runner (hoặc standalone)
  if (isShortRunnerStage && !candle.isGreen && candle.volume > vt.climax) {
    const hasLongWick = candle.lowerWick >= 1.2;
    return {
      exitPrice: candle.close,
      reason: `🔥 Nổ vol Short Climax ${candle.volume.toLocaleString()} HĐ${hasLongWick ? ` + Rút chân ${candle.lowerWick}đ` : ' → Chốt lời đảo chiều'}`,
      shouldReverse: hasLongWick,
    };
  }

  // 6. Đảo chiều cấu trúc mạnh: 5/7 trụ kéo XANH + cây đối ứng XANH nổ vol lớn
  if (pillarAnalysis && pillarAnalysis.bullishCount >= 5 && candle.isGreen && candle.volume >= vt.exitOppositeMin) {
    return {
      exitPrice: candle.close,
      reason: `🏛️ 5/7 trụ kéo XANH kèm nến mua ${candle.volume.toLocaleString()} HĐ`,
      shouldReverse: false,
    };
  }

  // 7. Cây đối ứng XANH nổ vol cực mạnh vượt ngưỡng exitOppositeMax (phá cấu trúc / đảo chiều runner)
  if (isShortRunnerStage && candle.isGreen && candle.volume >= vt.exitOppositeMax && (candle.close > (_state.entryPrice + 2.0) || _state.maxProfit >= 5.0)) {
    const isBullTrap = candle.upperWick >= WICK_TRAP_MIN && candle.upperWick > candle.body;
    return {
      exitPrice: candle.close,
      reason: `🟢 Đảo chiều XANH nổ vol ${candle.volume.toLocaleString()} HĐ`,
      shouldReverse: !isBullTrap,
    };
  }

  // 8. Hết phiên
  if (candle.time >= '14:28') {
    return { exitPrice: candle.close, reason: `⏰ Hết phiên giao dịch`, shouldReverse: false };
  }

  return null;
}

// ─── CHECK VƯỢT ĐỈNH 3 LẦN THẤT BẠI (TRIPLE TOP FAKEOUT) ─────
function checkTripleTopFakeout(candle, allCandles) {
  if (allCandles.length < 15) return null;
  const now = Date.now();
  if (now - _state.lastTripleTopAlertTime < TRIPLE_TOP_COOLDOWN_MS) return null;

  // Tìm các đỉnh swing trước đó trong ngày
  const peaks = [];
  for (let i = 2; i < allCandles.length - 1; i++) {
    const c = allCandles[i];
    if (c.high >= allCandles[i - 1].high && c.high >= allCandles[i - 2].high &&
        c.high >= allCandles[i + 1].high && c.volume >= 600) {
      peaks.push({ idx: i, time: c.time, high: c.high, close: c.close });
    }
  }

  if (peaks.length < 2) return null;

  const p1 = peaks[peaks.length - 2];
  const p2 = peaks[peaks.length - 1];

  // 2 đỉnh trước phải cách nhau ít nhất 5 phút và cùng vùng giá (chênh <= 2.5đ)
  if (Math.abs(p1.high - p2.high) > 2.5 || (p2.idx - p1.idx < 5)) return null;

  const resistanceLevel = Math.max(p1.high, p2.high);

  // Đỉnh 3 là nến hiện tại: test vùng kháng cự (chênh lệch trong khoảng -0.5đ đến +3.0đ)
  const diffFromRes = candle.high - resistanceLevel;
  if (diffFromRes >= -0.5 && diffFromRes <= TRIPLE_TOP_TOLERANCE) {
    const hasLongWick = candle.upperWick >= 1.5 || (candle.upperWick >= 1.0 && candle.upperWick > candle.body);
    const closedBelow = candle.close <= resistanceLevel + 0.5;

    if (hasLongWick && closedBelow) {
      return {
        p1,
        p2,
        p3: { time: candle.time, high: candle.high, close: candle.close, upperWick: candle.upperWick },
        resistanceLevel,
      };
    }
  }
  return null;
}

// ─── CHECK CẤU TRÚC ĐỈNH SAU VS ĐỈNH TRƯỚC (HIGHER / LOWER HIGH) ──
async function checkSwingHighStructure(candle, allCandles) {
  if (allCandles.length < 5) return;
  const idx = allCandles.length - 1;

  // Kiểm tra nến áp chót (idx - 1) có phải đỉnh swing cục bộ được xác nhận không
  const prevC = allCandles[idx - 1];
  const prePrevC = allCandles[idx - 2];

  if (prevC.high > prePrevC.high && prevC.high > candle.high && prevC.volume >= 800) {
    const newPeak = { time: prevC.time, high: prevC.high, close: prevC.close };

    if (_state.lastConfirmedPeak && _state.lastConfirmedPeak.time !== newPeak.time) {
      const diff = newPeak.high - _state.lastConfirmedPeak.high;
      const now = Date.now();

      if (diff <= -0.5 && now - _state.lastSwingAlertTime > SWING_COOLDOWN_MS) {
        // Đỉnh sau THẤP HƠN đỉnh trước (Lower High)
        _state.lastSwingAlertTime = now;
        let msg = `📉 <b>[LOWER HIGH] F1M: ${candle.close.toFixed(1)}</b> (${getVnTimeHHMMSS()})\n`;
        msg += `• Đỉnh mới <b>${newPeak.high.toFixed(1)}</b> (${newPeak.time}) &lt; Đỉnh cũ <b>${_state.lastConfirmedPeak.high.toFixed(1)}</b> (${_state.lastConfirmedPeak.time}) [${diff.toFixed(1)}đ]`;
        await sendDerivativesMessage(msg);
      } else if (diff >= 0.5 && _state.position === 'LONG' && now - _state.lastSwingAlertTime > SWING_COOLDOWN_MS) {
        // Đỉnh sau CAO HƠN đỉnh trước (Higher High) -> GIỮ LONG
        _state.lastSwingAlertTime = now;
        let msg = `📈 <b>[HIGHER HIGH] F1M: ${candle.close.toFixed(1)}</b> (${getVnTimeHHMMSS()})\n`;
        msg += `• Đỉnh mới <b>${newPeak.high.toFixed(1)}</b> (${newPeak.time}) &gt; Đỉnh cũ <b>${_state.lastConfirmedPeak.high.toFixed(1)}</b> (${_state.lastConfirmedPeak.time}) [+${diff.toFixed(1)}đ]`;
        await sendDerivativesMessage(msg);
      }
    }
    _state.lastConfirmedPeak = newPeak;
  }
}

// ─── CHECK CẤU TRÚC ĐÁY SAU VS ĐÁY TRƯỚC (HIGHER / LOWER LOW) ──
async function checkSwingLowStructure(candle, allCandles) {
  if (allCandles.length < 5) return;
  const idx = allCandles.length - 1;

  // Kiểm tra nến áp chót (idx - 1) có phải đáy swing cục bộ được xác nhận không
  const prevC = allCandles[idx - 1];
  const prePrevC = allCandles[idx - 2];

  if (prevC.low < prePrevC.low && prevC.low < candle.low && prevC.volume >= 800) {
    const newTrough = { time: prevC.time, low: prevC.low, close: prevC.close };

    if (_state.lastConfirmedTrough && _state.lastConfirmedTrough.time !== newTrough.time) {
      const diff = newTrough.low - _state.lastConfirmedTrough.low;
      const now = Date.now();

      if (diff <= -0.5 && _state.position === 'SHORT' && now - (_state.lastSwingLowAlertTime || 0) > SWING_COOLDOWN_MS) {
        // Đáy sau THẤP HƠN đáy trước (Lower Low) -> TIẾP TỤC GIỮ SHORT
        _state.lastSwingLowAlertTime = now;
        let msg = `📉 <b>[LOWER LOW] F1M: ${candle.close.toFixed(1)}</b> (${getVnTimeHHMMSS()})\n`;
        msg += `• Đáy mới <b>${newTrough.low.toFixed(1)}</b> (${newTrough.time}) &lt; Đáy cũ <b>${_state.lastConfirmedTrough.low.toFixed(1)}</b> (${_state.lastConfirmedTrough.time}) [${diff.toFixed(1)}đ]`;
        await sendDerivativesMessage(msg);
      } else if (diff >= 0.5 && now - (_state.lastSwingLowAlertTime || 0) > SWING_COOLDOWN_MS) {
        // Đáy sau CAO HƠN đáy trước (Higher Low) -> Cảnh báo đảo chiều / Phe Mua nâng đáy
        _state.lastSwingLowAlertTime = now;
        let msg = `📈 <b>[HIGHER LOW] F1M: ${candle.close.toFixed(1)}</b> (${getVnTimeHHMMSS()})\n`;
        msg += `• Đáy mới <b>${newTrough.low.toFixed(1)}</b> (${newTrough.time}) &gt; Đáy cũ <b>${_state.lastConfirmedTrough.low.toFixed(1)}</b> (${_state.lastConfirmedTrough.time}) [+${diff.toFixed(1)}đ]`;
        await sendDerivativesMessage(msg);
      }
    }
    _state.lastConfirmedTrough = newTrough;
  }
}

// ─── CHECK MA CROSSOVER (3 CÂY LIÊN TIẾP) ───────────────────
async function checkMACrossover(allCandles, indicators, oiData) {
  if (allCandles.length < 3) return;
  const now = Date.now();
  const last3 = allCandles.slice(-3);

  const allGreen = last3.every(c => c.isGreen);
  const allRed = last3.every(c => !c.isGreen);
  if (!allGreen && !allRed) return;

  const direction = allGreen ? 'LONG' : 'SHORT';
  const avgVol = last3.reduce((s, c) => s + c.volume, 0) / 3;
  if (avgVol < 800) return;

  const latestClose = last3[last3.length - 1].close;

  // MA50 crossover
  if (indicators.ma50 && now - _state.lastMA50AlertTime > 10 * 60 * 1000) {
    const prevClose = allCandles[allCandles.length - 4] ? allCandles[allCandles.length - 4].close : null;
    if (prevClose) {
      const crossedAbove = prevClose <= indicators.ma50 && latestClose > indicators.ma50;
      const crossedBelow = prevClose >= indicators.ma50 && latestClose < indicators.ma50;
      if (crossedAbove || crossedBelow) {
        const crossDir = crossedAbove ? '📈 Cắt lên' : '📉 Cắt xuống';
        let msg = `📊 <b>[3 NẾN ${direction} — ${crossDir} MA50]</b> (${getVnTimeHHMMSS()})\n`;
        msg += `• F1M: <b>${latestClose.toFixed(1)}</b> | MA50: <b>${indicators.ma50.toFixed(1)}</b> | Avg Vol: <b>${Math.round(avgVol).toLocaleString()} HĐ</b>`;
        await sendDerivativesMessage(msg);
        _state.lastMA50AlertTime = now;
      }
    }
  }

  // MA20 crossover
  if (indicators.ma20 && now - _state.lastMA20AlertTime > 10 * 60 * 1000) {
    const prevClose = allCandles[allCandles.length - 4] ? allCandles[allCandles.length - 4].close : null;
    if (prevClose) {
      const crossedAbove = prevClose <= indicators.ma20 && latestClose > indicators.ma20;
      const crossedBelow = prevClose >= indicators.ma20 && latestClose < indicators.ma20;
      if (crossedAbove || crossedBelow) {
        const crossDir = crossedAbove ? '📈 Cắt lên' : '📉 Cắt xuống';
        let msg = `📊 <b>[3 NẾN ${direction} — ${crossDir} MA20]</b> (${getVnTimeHHMMSS()})\n`;
        msg += `• F1M: <b>${latestClose.toFixed(1)}</b> | MA20: <b>${indicators.ma20.toFixed(1)}</b> | Avg Vol: <b>${Math.round(avgVol).toLocaleString()} HĐ</b>`;
        await sendDerivativesMessage(msg);
        _state.lastMA20AlertTime = now;
      }
    }
  }
}

// ─── FAST TICK CYCLE: BẮT FLASH CRASH / CÁ MẬP ÚP BÔ (MỖI 5 GIÂY, SERIALIZED — A06, A09, D01) ──
async function fastTickCycle() {
  if (_fastTickInFlight) return;
  if (!isCurrentInstanceActive()) return;
  if (!isTradingDay() || !dataFetcher.isMarketHours()) return;

  const currentTime = getVnTimeHHMM();
  if (currentTime < MONITOR_START_TIME || currentTime > END_TIME) return;

  _fastTickInFlight = true;
  try {
    _state.diagnostics.lastFastTickAt = Date.now();
    // Luôn bảo đảm đã đối soát đầu ngày / đồng bộ lệnh tồn trước khi đọc tick (tránh bỏ sót 08:59 khi VPS snapshot tạm lỗi!)
    if (config.entradeDemoEnabled) {
      try {
        await _ensureMorningReconciledForToday();
      } catch (e) {
        console.error('   ⚠️ [DayManager MorningSync] error:', e.message);
      }
    }

    const futuresPrice = await dataFetcher.fetchRealtimeFuturesPrice();
    if (!futuresPrice || !futuresPrice.price) return;

    const isTradableTick = futuresPrice.isTradable !== false && !futuresPrice.isFallback && !futuresPrice.isCached;
    // Fallback / cached prices are display-only and MUST NOT enter tick execution guard or trigger synthetic stops (A06, D01)
    if (!isTradableTick) {
      return;
    }

    const currentPrice = futuresPrice.price;
    const now = Date.now();
    const bestBid = Number(futuresPrice.orderbook?.bestBid) > 0 ? Number(futuresPrice.orderbook.bestBid) : null;
    const bestAsk = Number(futuresPrice.orderbook?.bestAsk) > 0 ? Number(futuresPrice.orderbook.bestAsk) : null;
    _state.lastQuote = {
      price: currentPrice,
      bid: bestBid,
      ask: bestAsk,
      lot: Number(futuresPrice.lot || 0),
      lastVolume: Number(futuresPrice.lastVolume || 0),
      ts: now,
      receivedTs: futuresPrice.receivedTs || now,
      contractId: futuresPrice.contractId || futuresPrice.symbol || null,
      symbol: futuresPrice.symbol || futuresPrice.contractId || null,
      orderbook: futuresPrice.orderbook || null,
      source: futuresPrice.source || null,
      isFallback: Boolean(futuresPrice.isFallback),
      isCached: Boolean(futuresPrice.isCached),
    };

    _state.priceTicks.push({ time: now, price: currentPrice });
    if (currentTime >= MONITOR_START_TIME && currentTime < START_TIME) {
      _recordAtoTickObservation({
        price: currentPrice,
        referencePrice: futuresPrice.referencePrice || null,
        lot: futuresPrice.lot || null,
        orderbook: futuresPrice.orderbook || null,
        timeStr: getVnTimeHHMMSS(),
      });
    }

    // V13 Phase 1 (default OFF via V13_RECORD_ONLY): ghi hộp đen microstructure chạy ngầm, tuyệt đối không ảnh hưởng Champion
    _recordV13LiveSnapshotNonBlocking(futuresPrice, now);

    // Gọi Tape Reading & Volume Acceleration Engine xử lý gia tốc dồn dập & bẫy lật màu
    tapeAccelerationEngine.onFastTick({ ...futuresPrice, time: now }).catch(e => console.error('   ⚠️ [TapeEngine] tick error:', e.message));

    // Cập nhật bộ nhớ trượt SSI 1p/3p/5p + VPS Kê chờ (throttle 12s để bám sát tốc độ đổi % khớp & tường kê)
    if (now - (_state.lastLiveFlowUpdatedAt || 0) >= 12000) {
      _state.lastLiveFlowUpdatedAt = now;
      try {
        _state.lastLiveOrderFlow = orderFlowTracker.recordAndAnalyzeRealtimeFlow({
          rawSsiFlow: _state.lastSsiFlow || null,
          orderbook: futuresPrice.orderbook || null,
          totalLot: Number(futuresPrice.lot || 0),
          nowMs: now,
          timeLabel: getVnTimeHHMMSS(),
          tradingDate: new Date().toLocaleDateString('vi-VN', { timeZone: config.timezone || 'Asia/Ho_Chi_Minh' }),
        });
      } catch (_) { /* non-blocking */ }
    }

    // Đồng bộ giám sát PnL, TP1/TP2/TP3 & ExitArbiter theo thời gian thực trên Entrade Demo + tự động giải cứu lệnh pending
    try {
      const dayMgr = config.entradeDemoEnabled ? getDayManager() : null;
      if (dayMgr) {
        if (['ENTRY_PENDING', 'EXIT_PENDING', 'RECONCILING'].includes(dayMgr.omsState)) {
          await dayMgr.syncPendingStateWithBroker();
          _syncStateFromOms();
        } else if (!dayMgr.activePosition && dayMgr.omsState === 'FLAT') {
          await dayMgr.keepBrokerSessionAlive({ observedAt: now });
        }
        if (dayMgr.activePosition) {
          await dayMgr.onPriceTick(currentPrice, {
            bid: bestBid,
            ask: bestAsk,
            observedAt: futuresPrice.receivedTs || now,
            contractId: futuresPrice.contractId || futuresPrice.symbol || null,
            source: futuresPrice.source,
            isTradable: isTradableTick,
            isFallback: Boolean(futuresPrice.isFallback),
            isCached: Boolean(futuresPrice.isCached),
          });
          const wasOpenInScalper = _state.position !== 'NONE';
          _syncStateFromOms();
          if (!dayMgr.activePosition && wasOpenInScalper) {
            console.log(`   🔒 [ExitArbiterSync] Lệnh đã xác nhận đóng trên Entrade -> Đưa tài khoản về FLAT, tiếp tục theo dõi lệnh mới`);
            _state.standAsideReason = 'Đã xác nhận đóng qua OMS / ExitArbiter — Trống vị thế, chờ điểm vào mới';
          }
        }
      }
    } catch (e) {
      console.error('   ⚠️ [DayManager Tick] error:', e.message);
    }

    // V16 Live Cash Basket + Basis Velocity + 0.1s Ambush Cancel / Trigger + P0 News+Cash Flip Shield
    if (isV16SniperEnabled()) {
      try {
        const v16 = getV16Engines();
        const [vn30SpotObj, realtimeVN30] = await Promise.all([
          dataFetcher.fetchRealtimeVN30Price().catch(() => null),
          dataFetcher.fetchRealtimeVN30().catch(() => null),
        ]);
        const liveSpotPx = Number.isFinite(vn30SpotObj?.price) && vn30SpotObj.price > 0 ? vn30SpotObj.price : null;
        if (realtimeVN30) {
          v16.cashEngine.ingestCashBasket(realtimeVN30, now);
        }
        if (liveSpotPx) {
          v16.cashEngine.ingestPrices({ f1Price: currentPrice, spotPrice: liveSpotPx, ts: now });
        }

        const dayMgrV16 = config.entradeDemoEnabled ? getDayManager() : null;
        const openPosV16 = dayMgrV16?.activePosition || (_state.position !== 'NONE' ? {
          id: 'STANDALONE_POS',
          side: _state.position,
          confirmedQty: 1,
          avgEntryPrice: _state.entryPrice,
          hardStop: _state.currentPlan?.hardStop ?? _state.entryPrice,
          tp1Hit: _state.breakevenActive,
        } : null);

        if (openPosV16) {
          const postLunchOpenExit = currentTime >= '13:00'
            ? v16.newsBridge.consumePostLunchOpeningExit(openPosV16, currentPrice, now)
            : null;
          const lunchShieldTick = v16.newsBridge.evaluatePreLunchShield({
            timeHHMM: currentTime,
            position: openPosV16,
            currentPrice,
            nowMs: now,
          });
          const newsCashFlipExit = v16.newsBridge.evaluateIntradayEmergencyFlip({
            position: openPosV16,
            currentPrice,
            cashBasketEngine: v16.cashEngine,
            nowMs: now,
          });
          const urgentV16Prop = postLunchOpenExit || newsCashFlipExit || lunchShieldTick.proposal;
          if (urgentV16Prop) {
            await _applyV16ExitProposal(urgentV16Prop, currentTime);
          }
        } else if (_state.position === 'NONE' && v16.sniperEngine.armedAmbush && currentTime <= STOP_ENTRY_TIME) {
          const omsFlat = !dayMgrV16 || (!dayMgrV16.activePosition && dayMgrV16.omsState === 'FLAT');
          if (omsFlat) {
            const prevTickSide = v16.sniperEngine.armedAmbush?.side || _lastBroadcastedAmbushSide;
            const tickAmb = v16.sniperEngine.evaluateOnFastTick({
              f1Price: currentPrice,
              spotPrice: liveSpotPx,
              timeHHMM: currentTime,
              nowMs: now,
            });
            if (tickAmb.action === 'CANCEL_AMBUSH') {
              _recordDiagBlock(`V16_TICK_${tickAmb.reasonCode}`);
              _state.standAsideReason = `🛡️ [V16 HỦY PHỤC KÍCH 1.5s — 0đ] ${tickAmb.detail || tickAmb.reasonCode}`;
              if (_lastBroadcastedAmbushId) {
                _broadcastV16PublicPsSignal(formatV16PublicAmbushCancelMsg(prevTickSide, tickAmb.detail || tickAmb.reasonCode));
                _lastBroadcastedAmbushId = null;
                _lastBroadcastedAmbushSide = null;
              }
              console.log(`   ${_state.standAsideReason}`);
            } else if (tickAmb.action === 'FIRE_SNIPER_ENTRY' && tickAmb.candidate) {
              await _executeV16SniperCandidate(tickAmb.candidate, {
                candle: _state.processedCandles[_state.processedCandles.length - 1] || { time: currentTime, close: currentPrice, volume: 0 },
                oiData: _state.lastMarketContext ? null : null,
                now,
              });
            }
          }
        }
      } catch (v16TickErr) {
        console.warn('   ⚠️ [V16 FastTick] warning:', v16TickErr.message);
      }
    }

    // Kiểm định lệnh đang chờ 15s–60s–2p trên tick 5s thực tế (chỉ cho chế độ legacy khi V16 tắt)
    if (!isV16SniperEnabled() && _state.pendingEntryWatch && _state.position === 'NONE' && currentTime <= STOP_ENTRY_TIME && now >= _state.trapLockUntil) {
      const dmCheck = config.entradeDemoEnabled ? getDayManager() : null;
      const omsFlat = !dmCheck || (!dmCheck.activePosition && dmCheck.omsState === 'FLAT');
      if (omsFlat) {
        const watch = _state.pendingEntryWatch;
        tradeDecision.updateRetestWatchOnTick(watch, {
          price: currentPrice,
          lot: Number(futuresPrice.lot || 0) || null,
          orderbook: futuresPrice.orderbook || null,
          nowMs: now,
        });
        const evalRes = tradeDecision.evaluatePendingRetestWatch(watch, {
          currentPrice,
          nowMs: now,
          orderbook: futuresPrice.orderbook || null,
          latestBar: null,
          dominanceDayType: _state.lastDominanceResult?.dayType || null,
          pillarAligned: _isPillarAlignedForDirection(_state.lastPillarAnalysis, watch.direction),
        });
        if (evalRes.action === 'CANCEL') {
          _state.pendingEntryWatch = null;
          if (evalRes.scenario === 'SCENARIO_D_TRAP_VETO') {
            _state.diagnostics.retestTrapVetoesToday += 1;
          } else {
            _state.diagnostics.retestTimeoutsToday += 1;
          }
          _state.diagnostics.lastRetestScenario = evalRes.scenario;
          _recordDiagBlock(`RETEST_${evalRes.reasonCode || 'CANCEL'}`);
          _state.standAsideReason = `🛡️ Hủy chờ ${watch.direction}: ${evalRes.reasonLabel || evalRes.reasonCode} (hồi ${Math.round((evalRes.stats?.priceRetraceRatio || 0) * 100)}% giá / ${Math.round((evalRes.stats?.volRecoveryRatio || 0) * 100)}% vol)`;
          console.log(`   🛡️ [RetestWatch 5s] CANCEL ${watch.direction} @ ${currentPrice} -> ${evalRes.reasonCode} | retrace=${evalRes.stats?.priceRetraceRatio} vol=${evalRes.stats?.volRecoveryRatio}`);
        } else if (evalRes.action === 'ENTER') {
          _state.pendingEntryWatch = null;
          console.log(`   🎯 [RetestWatch 5s] CONFIRM ${watch.direction} @ ${currentPrice} -> ${evalRes.scenario} (retrace=${evalRes.stats?.priceRetraceRatio}, vol=${evalRes.stats?.volRecoveryRatio})`);
          await _executeConfirmedEntry({
            direction: watch.direction,
            timeframe: watch.timeframe || '1M',
            entryPrice: currentPrice,
            candle: _state.processedCandles[_state.processedCandles.length - 1] || { time: currentTime, close: currentPrice, volume: 0 },
            allCandles: _state.processedCandles,
            setupInfo: watch.setupInfo,
            decision: watch.decision,
            extraContext: watch.extraContext || {},
            slAnchorOverride: evalRes.updatedSlAnchor ?? watch.anchorExtreme,
            retestTag: `${evalRes.reasonLabel} (${evalRes.stats?.elapsedSec || 0}s)`,
            retestScenario: evalRes.scenario,
            now,
          });
        }
      }
    }

    // Giữ tick trong vòng 70 giây gần nhất
    const cutoff = now - 70 * 1000;
    _state.priceTicks = _state.priceTicks.filter(t => t.time >= cutoff);

    if (_state.priceTicks.length < 2) return;

    // Tìm giá cao nhất trong 15s và 60s
    const ticks15s = _state.priceTicks.filter(t => t.time >= now - 15 * 1000);
    const ticks60s = _state.priceTicks;

    const maxPrice15s = Math.max(...ticks15s.map(t => t.price));
    const maxPrice60s = Math.max(...ticks60s.map(t => t.price));

    const drop15s = maxPrice15s - currentPrice;
    const drop60s = maxPrice60s - currentPrice;

    const isFastDrop = drop15s >= FLASH_DROP_FAST_PTS;
    const is1mDrop = drop60s >= FLASH_DROP_1M_PTS;

    if ((isFastDrop || is1mDrop) && (now - _state.lastFlashAlertTime > FLASH_COOLDOWN_MS)) {
      _state.lastFlashAlertTime = now;
      const dropPts = isFastDrop ? drop15s : drop60s;
      const dropWindow = isFastDrop ? '15 giây' : '60 giây';
      const fromPrice = isFastDrop ? maxPrice15s : maxPrice60s;
      const isAfter14h = currentTime >= '14:00';

      const wasLong = _state.position === 'LONG';
      if (wasLong) {
        // TỰ ĐỘNG THOÁT KHẨN CẤP VỊ THẾ LONG QUA EXIT ARBITER (P0_HARD_RISK — A05)
        const pnl = currentPrice - _state.entryPrice;
        const trade = {
          type: 'LONG',
          entryTime: _state.entryTime,
          entryPrice: _state.entryPrice,
          exitTime: getVnTimeHHMMSS(),
          exitPrice: currentPrice,
          pnl: Number(pnl.toFixed(2)),
          reason: `🚨 THOÁT KHẨN CẤP: Flash Crash / Cá mập úp bô đạp -${dropPts.toFixed(1)}đ`,
          maxProfit: Number(_state.maxProfit.toFixed(2)),
        };
        let flashClosed = !config.entradeDemoEnabled;
        try {
          const dayMgr = config.entradeDemoEnabled ? getDayManager() : null;
          if (dayMgr && dayMgr.activePosition) {
            await dayMgr.submitExitProposal({
              ruleId: 'FLASH_CRASH_SHOCK_STOP',
              priority: EXIT_PRIORITY.P0_HARD_RISK,
              action: 'CLOSE',
              triggerPrice: currentPrice,
              observedAt: now,
              reasonCode: 'FLASH_CRASH_EMERGENCY',
              reasonText: trade.reason,
            });
            flashClosed = !dayMgr.activePosition;
          }
        } catch (e) {
          flashClosed = false;
          console.error('   ⚠️ [Scalper Entrade] Lỗi thoát khẩn cấp Flash Crash:', e.message);
        }
        if (flashClosed) {
          _state.tradeLog.push(trade);
          _state.position = 'NONE';
        } else {
          _syncStateFromOms();
        }
      }

      // Đính kèm chỉ báo MACD & RSI nếu có dữ liệu
      let indicators = null;
      if (_state.processedCandles && _state.processedCandles.length >= 26) {
        const cArr = _state.processedCandles.map(c => c.close);
        const macdAnalysis = analyzeMACD(cArr);
        const rsiAnalysis = analyzeRSI(cArr);
        indicators = { macdAnalysis, rsiAnalysis };
      }

      await sendFlashCrashWarning(currentPrice, dropPts, dropWindow, fromPrice, isAfter14h, wasLong, indicators);
    }


  } catch (e) {
    // Fast tick error silently
  } finally {
    _fastTickInFlight = false;
  }
}

// ─── BUILD NOTIFICATION BLOCKS ──────────────────────────────
function buildIndicatorBlock(indicators) {
  if (!indicators) return '';
  let block = '';
  if (indicators.ma9 && indicators.ma26) {
    block += `MA9: ${indicators.ma9.toFixed(1)} | MA26: ${indicators.ma26.toFixed(1)}`;
  }
  if (indicators.ma20) block += ` | MA20: ${indicators.ma20.toFixed(1)}`;
  if (indicators.ma50) block += ` | MA50: ${indicators.ma50.toFixed(1)}`;
  if (indicators.ma9_26Analysis) {
    block += `\n   Xu hướng MA9/26: <b>${indicators.ma9_26Analysis.text}</b>`;
  }
  if (indicators.bb) {
    block += `\n   BB: ↑${indicators.bb.upper} | Mid ${indicators.bb.middle} | ↓${indicators.bb.lower}`;
  }
  if (indicators.macdAnalysis) {
    block += `\n   🌊 <b>MACD:</b> ${indicators.macdAnalysis.text}`;
  }
  if (indicators.rsiAnalysis) {
    block += `\n   ⚡ <b>RSI(14):</b> ${indicators.rsiAnalysis.text}`;
  }
  return block;
}

function buildOIBlock(oiData) {
  if (!oiData) return '';
  let block = '';
  if (Number.isFinite(oiData.foreignBuy) && Number.isFinite(oiData.foreignSell)) {
    const fnNet = oiData.foreignBuy - oiData.foreignSell;
    block += `NN Mua: ${oiData.foreignBuy.toLocaleString()} | NN Bán: ${oiData.foreignSell.toLocaleString()} | Net: <b>${fnNet >= 0 ? '+' : ''}${fnNet.toLocaleString()} HĐ</b> (${fnNet > 0 ? 'Long ròng' : 'Short ròng'})`;

    const tdEst = oiEstimator.estimateTuDoanh(fnNet, oiData.tuDoanhNet || 0);
    const tdNet = tdEst.value;
    const crowdNet = -(fnNet + tdNet);
    block += `\n   Tự doanh${tdEst.isEstimated ? ' (ước tính)' : ''}: <b>${tdNet >= 0 ? '+' : ''}${tdNet.toLocaleString()} HĐ</b> | Đám đông: <b>${crowdNet >= 0 ? '+' : ''}${crowdNet.toLocaleString()} HĐ</b>`;
  }
  if (Number.isFinite(oiData.totalVolume) && oiData.totalVolume > 0) {
    block += `\n   Tổng Vol PS: ${oiData.totalVolume.toLocaleString()} HĐ`;
  }
  if (Number.isFinite(oiData.totalOI) && oiData.totalOI > 0) {
    block += ` | OI: ${oiData.totalOI.toLocaleString()} HĐ`;
  }
  return block;
}

function buildPositionBlock() {
  if (_state.position === 'NONE') {
    const reason = _state.standAsideReason ? `\n   Lý do: ${_state.standAsideReason}` : '';
    return `⏸️ <b>ĐỨNG NGOÀI QUAN SÁT (Trống vị thế)</b>${reason}`;
  }
  const dir = _state.position === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
  const lastC = _state.processedCandles.length > 0 ? _state.processedCandles[_state.processedCandles.length - 1] : null;
  const floatingPnl = _state.position === 'LONG'
    ? (lastC ? lastC.close - _state.entryPrice : 0)
    : (lastC ? _state.entryPrice - lastC.close : 0);
  let block = `${dir} @ ${_state.entryPrice.toFixed(1)} (Entry: ${_state.entryTime})`;
  block += `\n   Floating: ${floatingPnl >= 0 ? '+' : ''}${floatingPnl.toFixed(1)}đ | Max: +${_state.maxProfit.toFixed(1)}đ`;
  block += `\n   Breakeven: ${_state.breakevenActive ? '✅ Kích hoạt' : '❌ Chưa'}`;
  return block;
}

function buildDayPnL() {
  if (_state.tradeLog.length === 0) return '';
  const totalPnl = _state.tradeLog.reduce((s, t) => s + t.pnl, 0);
  const wins = _state.tradeLog.filter(t => t.pnl > 0).length;
  const losses = _state.tradeLog.filter(t => t.pnl < 0).length;
  return `📊 Hôm nay: ${_state.tradeLog.length} lệnh (${wins}W/${losses}L) | PnL: <b>${totalPnl >= 0 ? '+' : ''}${totalPnl.toFixed(1)}đ</b>`;
}

// ─── SEND NOTIFICATIONS ──────────────────────────────────────
async function sendSignalNoti(signalType, candle, trade, indicators, oiData) {
  const isEntry = signalType === 'ENTRY';
  const isReverse = signalType.includes('REVERSE');

  let emoji = '🔮';
  let action = '';
  if (isEntry) {
    emoji = _state.position === 'LONG' ? '🟢' : '🔴';
    action = `MỞ ${_state.position} @ ${_state.entryPrice.toFixed(1)}`;
  } else if (isReverse) {
    emoji = '🔄';
    const newPos = signalType.includes('REVERSE_LONG') ? 'LONG' : 'SHORT';
    action = `ĐÓNG ${trade.type} (${trade.pnl >= 0 ? '+' : ''}${trade.pnl}đ) → ĐẢO ${newPos} @ ${candle.close.toFixed(1)}`;
  } else {
    emoji = trade && trade.pnl >= 0 ? '✅' : '❌';
    action = `ĐÓNG ${trade.type} @ ${trade.exitPrice.toFixed(1)} (${trade.pnl >= 0 ? '+' : ''}${trade.pnl}đ)`;
  }

  let msg = `${emoji} <b>[${action}]</b> | F1M: <b>${candle.close.toFixed(1)}</b> (${getVnTimeHHMMSS()})\n`;
  msg += `• Nến ${candle.time}: ${candle.isGreen ? '🟢' : '🔴'} Vol <b>${candle.volume.toLocaleString()} HĐ</b> | O:${candle.open.toFixed(1)} C:${candle.close.toFixed(1)} | Râu ↑${candle.upperWick}đ ↓${candle.lowerWick}đ\n`;

  const oiBlock = buildOIBlock(oiData);
  if (oiBlock) msg += `• ${oiBlock.replace(/\n\s+/g, ' | ')}\n`;

  msg += `• ${buildIndicatorBlock(indicators).replace(/\n\s+/g, ' | ')}\n`;
  msg += `• Vị thế: ${buildPositionBlock().replace(/\n\s+/g, ' | ')}`;
  if (trade?.reason) msg += `\n• Lý do: ${trade.reason}`;
  const dayPnl = buildDayPnL();
  if (dayPnl) msg += `\n${dayPnl}`;

  await sendDerivativesMessage(msg);
}

async function sendFomoWarning(candle, indicators, oiData) {
  let msg = `⛔ <b>[VOL ĐỘT BIẾN] Nến ${candle.time}</b> | F1M: <b>${candle.close.toFixed(1)}</b> (${getVnTimeHHMMSS()})\n`;
  msg += `• ${candle.isGreen ? '🟢' : '🔴'} Vol: <b>${candle.volume.toLocaleString()} HĐ</b> | Body ${candle.body}đ | Râu ↑${candle.upperWick}đ ↓${candle.lowerWick}đ\n`;
  msg += `• ${buildIndicatorBlock(indicators).replace(/\n\s+/g, ' | ')}\n`;
  msg += `• Vị thế: ${buildPositionBlock().replace(/\n\s+/g, ' | ')}`;
  await sendDerivativesMessage(msg);
}

async function sendBBBlockWarning(candle, indicators, oiData, blockedDir) {
  const bb = indicators ? indicators.bb : null;
  let msg = `🚧 <b>[CHẶN ${blockedDir} — BB] F1M: ${candle.close.toFixed(1)}</b> (${getVnTimeHHMMSS()})\n`;
  msg += `• Nến ${candle.time} | Vol: <b>${candle.volume.toLocaleString()} HĐ</b>${bb ? ` | BB ↑${bb.upper} / ↓${bb.lower}` : ''}`;
  await sendDerivativesMessage(msg);
}

async function sendMA9_26BlockWarning(candle, indicators, oiData, blockedDir) {
  let msg = `⚠️ <b>[CHẶN ${blockedDir} — MA9/26] F1M: ${candle.close.toFixed(1)}</b> (${getVnTimeHHMMSS()})\n`;
  msg += `• ${buildIndicatorBlock(indicators).replace(/\n\s+/g, ' | ')}`;
  await sendDerivativesMessage(msg);
}

async function sendFlashCrashWarning(currentPrice, dropPts, dropWindow, fromPrice, isAfter14h, wasLong, indicators) {
  const flashMsg = proNotifier.formatFlashCrashAlert({
    currentPrice,
    dropPts,
    dropWindow,
    fromPrice,
    isAfter14h,
    wasLong,
    indicators,
  });
  await sendDerivativesMessage(flashMsg);
}

async function sendTripleTopWarning(candle, tripleTop, indicators, oiData) {
  let msg = `⚠️ <b>[TRIPLE TOP FAKEOUT] F1M: ${candle.close.toFixed(1)}</b> (${getVnTimeHHMMSS()})\n`;
  msg += `• Đ1: <b>${tripleTop.p1.high.toFixed(1)}</b> (${tripleTop.p1.time}) | Đ2: <b>${tripleTop.p2.high.toFixed(1)}</b> (${tripleTop.p2.time}) | Đ3: <b>${candle.high.toFixed(1)}</b> (Râu ↑${candle.upperWick}đ)\n`;
  msg += `• Mốc cản: <b>${tripleTop.resistanceLevel.toFixed(1)}</b> | ${buildIndicatorBlock(indicators)}`;
  await sendDerivativesMessage(msg);
}

// ─── 5-MINUTE INDICATOR BLOCK ────────────────────────────────
function build5mIndicatorBlock(indicators) {
  if (!indicators) return '';
  let block = '';
  if (indicators.ma20Price && indicators.ma50Price) {
    block += `MA20 Giá: <b>${indicators.ma20Price.toFixed(1)}</b> | MA50 Giá: <b>${indicators.ma50Price.toFixed(1)}</b>`;
  }
  if (indicators.bb) {
    block += `\n   BB 5M: ↑<b>${indicators.bb.upper}</b> | Mid <b>${indicators.bb.middle}</b> | ↓<b>${indicators.bb.lower}</b>`;
  }
  if (indicators.macdAnalysis) {
    block += `\n   🌊 <b>MACD 5M:</b> ${indicators.macdAnalysis.text}`;
  }
  if (indicators.rsiAnalysis) {
    block += `\n   ⚡ <b>RSI 5M(14):</b> ${indicators.rsiAnalysis.text}`;
  }
  return block;
}

// ─── 5-MINUTE NOTIFICATION FUNCTIONS ─────────────────────────
async function send5mBreakoutSignal(candle, dir, indicators, oiData, plan) {
  const isLong = dir === 'LONG';
  let msg = `🚀 <b>[5M BREAKOUT] ${dir}</b> | F1M: <b>${candle.close.toFixed(1)}</b> (${getVnTimeHHMMSS()})\n`;
  msg += `• Nến 5M ${candle.time}: ${isLong ? '🟢' : '🔴'} Vol <b>${candle.volume.toLocaleString()} HĐ</b> (${(indicators.volRatioAvg * 100).toFixed(0)}% MA) | ${isLong ? '> MA20 & MA50' : '< MA20 & MA50'}\n`;
  msg += `• Entry: <b>${plan.entry.toFixed(1)}</b> | SL: <b>${plan.sl.toFixed(1)}</b> | TP1: <b>${plan.tp1.toFixed(1)}</b> | TP2: <b>${plan.tp2.toFixed(1)}</b>`;
  const oiBlock = buildOIBlock(oiData);
  if (oiBlock) msg += `\n• ${oiBlock.replace(/\n\s+/g, ' | ')}`;
  await sendDerivativesMessage(msg);
}

async function send5mContinuationSignal(candle, prevCandle, dir, indicators, oiData, ratios) {
  let msg = `🌊 <b>[5M ĐẨY SÓNG] 2 NẾN ${dir}</b> | F1M: <b>${candle.close.toFixed(1)}</b> (${getVnTimeHHMMSS()})\n`;
  msg += `• N1 (${prevCandle.time}): <b>${prevCandle.volume.toLocaleString()} HĐ</b> (${(ratios.prevRatio * 100).toFixed(0)}% MA) | N2 (${candle.time}): <b>${candle.volume.toLocaleString()} HĐ</b> (${(ratios.volRatioAvg * 100).toFixed(0)}% MA)\n`;
  msg += `• ${build5mIndicatorBlock(indicators).replace(/\n\s+/g, ' | ')}`;
  await sendDerivativesMessage(msg);
}

async function send5mClimaxWarning(candle, dir, indicators, oiData) {
  const isGreen = candle.isGreen;
  let msg = `🔥 <b>[5M CLIMAX] ${isGreen ? 'ĐỈNH MUA 🟢' : 'ĐÁY BÁN 🔴'} — Vol ${candle.volume.toLocaleString()} HĐ</b> (${getVnTimeHHMMSS()})\n`;
  msg += `• F1M: <b>${candle.close.toFixed(1)}</b> | ${(indicators.volRatioAvg * 100).toFixed(0)}% MA | Thân ${candle.body}đ | Râu ↑${candle.upperWick}đ ↓${candle.lowerWick}đ`;
  await sendDerivativesMessage(msg);
}

async function send5mOppositeExit(candle, closedPos, trade, indicators, oiData) {
  const isGreen = candle.isGreen;
  let msg = `⚠️ <b>[5M ĐÓNG ${closedPos}]</b> (${trade.pnl >= 0 ? '+' : ''}${trade.pnl}đ) | F1M: <b>${candle.close.toFixed(1)}</b> (${getVnTimeHHMMSS()})\n`;
  msg += `• Nến đối ứng ${candle.time}: ${isGreen ? '🟢' : '🔴'} Vol <b>${candle.volume.toLocaleString()} HĐ</b> (${(indicators.volRatioAvg * 100).toFixed(0)}% MA)`;
  await sendDerivativesMessage(msg);
}

// ─── 5-MINUTE CORE ENGINE ────────────────────────────────────
async function processNew5mCandle(candle5m, all5mCandles, oiData) {
  const now = Date.now();
  const idx = candle5m.idx !== undefined ? candle5m.idx : all5mCandles.findIndex(c => c.timestamp === candle5m.timestamp);
  if (idx < 20) return;

  // Lịch sử volume & price để tính MA
  const vSlice = all5mCandles.slice(Math.max(0, idx - 49), idx + 1).map(c => c.volume);
  const cSlice = all5mCandles.slice(0, idx + 1).map(c => c.close);

  const ma20Vol = vSlice.slice(-20).reduce((s, x) => s + x, 0) / Math.min(20, vSlice.length);
  const ma50Vol = vSlice.reduce((s, x) => s + x, 0) / vSlice.length;
  const avgMAVol = (ma20Vol + ma50Vol) / 2;

  const volRatioAvg = avgMAVol > 0 ? candle5m.volume / avgMAVol : 1.0;
  const volRatio20 = ma20Vol > 0 ? candle5m.volume / ma20Vol : 1.0;
  const volRatio50 = ma50Vol > 0 ? candle5m.volume / ma50Vol : 1.0;

  const ma20Price = calcSMA(cSlice, MA20_PERIOD);
  const ma50Price = calcSMA(cSlice, MA50_PERIOD);
  const bb5m = calcBollingerBands(cSlice, BB_PERIOD, BB_STDDEV);
  const macdAnalysis5m = analyzeMACD(cSlice);
  const rsiAnalysis5m = analyzeRSI(cSlice);

  const indicators5m = {
    ma20Vol,
    ma50Vol,
    avgMAVol,
    volRatioAvg,
    volRatio20,
    volRatio50,
    ma20Price,
    ma50Price,
    bb: bb5m,
    macdAnalysis: macdAnalysis5m,
    rsiAnalysis: rsiAnalysis5m,
  };

  const isGreen = candle5m.isGreen;
  const dir = isGreen ? 'LONG' : 'SHORT';

  console.log(`   ⏱️ [5M Engine] Nến ${candle5m.time} | ${isGreen ? '🟢 XANH' : '🔴 ĐỎ'} | Vol: ${candle5m.volume} (${(volRatioAvg * 100).toFixed(0)}% MA) | C: ${candle5m.close} | MA20P: ${ma20Price?.toFixed(1)} | MA50P: ${ma50Price?.toFixed(1)}`);

  // ─── RULE 3: CẢNH BÁO CLIMAX CAO TRÀO / FOMO (> 190% MA20 & MA50) ──
  const isClimax = volRatioAvg >= VOL_5M_CLIMAX_RATIO || (volRatio20 >= VOL_5M_CLIMAX_RATIO && volRatio50 >= VOL_5M_CLIMAX_RATIO);
  if (isClimax) {
    console.log(`   🔥 [5M Engine] CLIMAX CAO TRÀO: ${candle5m.time} | Vol ${candle5m.volume} (${(volRatioAvg * 100).toFixed(0)}% MA) > 190%!`);

    // V11 M3 (A15, S07): Climax volume là P4_ADVISORY evidence cho ExitArbiter, không tự động đóng lệnh vô điều kiện
    if (_state.position === dir) {
      if (entradeConfig.isFlagEnabled('V11_EXIT')) {
        try {
          const dayMgr = config.entradeDemoEnabled ? getDayManager() : null;
          if (dayMgr && dayMgr.activePosition) {
            const isRunnerAfterTp2 = Boolean(dayMgr.activePosition.tp2Hit);
            await dayMgr.submitExitProposal({
              ruleId: isRunnerAfterTp2 ? 'RUNNER_CLIMAX_5M_REVERSAL' : 'CLIMAX_5M_ADVISORY',
              priority: isRunnerAfterTp2 ? EXIT_PRIORITY.P3_PROFIT_MGMT : EXIT_PRIORITY.P4_ADVISORY,
              action: 'CLOSE',
              triggerPrice: candle5m.close,
              observedAt: candle5m.closeTs || now,
              reasonCode: isRunnerAfterTp2 ? 'RUNNER_5M_CLIMAX_REVERSAL_EXIT' : 'CLIMAX_5M_VOLUME_EVIDENCE',
              reasonText: `5M Climax > 190% MA (${(volRatioAvg * 100).toFixed(0)}% MA)${isRunnerAfterTp2 ? ' -> Chốt 1 HĐ runner đảo chiều' : ''}`,
            });
            _syncStateFromOms();
          }
        } catch (e) {
          console.error('   ⚠️ [Scalper Entrade] Lỗi gửi proposal 5M Climax:', e.message);
        }
      } else {
        const pnl = dir === 'LONG' ? (candle5m.close - _state.entryPrice) : (_state.entryPrice - candle5m.close);
        const trade = {
          type: _state.position,
          entryTime: _state.entryTime,
          entryPrice: _state.entryPrice,
          exitTime: candle5m.time,
          exitPrice: candle5m.close,
          pnl: Number(pnl.toFixed(2)),
          reason: `🔥 Chốt lời bảo toàn lợi nhuận: Nến 5M Climax > 190% MA (${(volRatioAvg * 100).toFixed(0)}% MA)`,
          maxProfit: Number(_state.maxProfit.toFixed(2)),
        };
        _state.tradeLog.push(trade);
        try {
          const dayMgr = config.entradeDemoEnabled ? getDayManager() : null;
          if (dayMgr && dayMgr.activePosition) {
            await dayMgr.closePosition(candle5m.close, trade.reason);
          }
        } catch (e) {
          console.error('   ⚠️ [Scalper Entrade] Lỗi đóng vị thế 5M Climax:', e.message);
        }
        _state.position = 'NONE';
      }
    }

    if (now - _state.last5mClimaxAlertTime > ALERT_5M_COOLDOWN_MS) {
      _state.last5mClimaxAlertTime = now;
      const climaxMsg = proNotifier.formatClimaxAlert({
        candle: candle5m,
        timeframe: '5M',
        volRatio: volRatioAvg,
        currentPosition: _state.position,
        indicators: indicators5m,
      });
      await sendDerivativesMessage(climaxMsg);
    }
    return; // Cấm tuyệt đối đu bám/bồi vào theo yêu cầu user!
  }

  // ─── CÂY ĐỐI ỨNG 5M (EXIT KHI ĐANG CÓ VỊ THẾ) ──────────────
  if (_state.position !== 'NONE') {
    const isOpposite = (_state.position === 'LONG' && !isGreen) || (_state.position === 'SHORT' && isGreen);
    const isOppositeVolStrong = candle5m.volume >= VOL_5M_EXIT_OPPOSITE_MIN || volRatioAvg >= VOL_5M_BREAKOUT_RATIO_MIN;

    if (isOpposite && isOppositeVolStrong) {
      if (entradeConfig.isFlagEnabled('V11_EXIT')) {
        // V11 M3 (A15, S07): Nến 5M đối ứng nổ vol gửi proposal P4_ADVISORY qua ExitArbiter thay vì tự đóng trực tiếp
        try {
          const dayMgr = config.entradeDemoEnabled ? getDayManager() : null;
          if (dayMgr && dayMgr.activePosition) {
            const isRunnerAfterTp2 = Boolean(dayMgr.activePosition.tp2Hit);
            await dayMgr.submitExitProposal({
              ruleId: isRunnerAfterTp2 ? 'RUNNER_OPPOSITE_5M_REVERSAL' : 'OPPOSITE_5M_VOL_ADVISORY',
              priority: isRunnerAfterTp2 ? EXIT_PRIORITY.P3_PROFIT_MGMT : EXIT_PRIORITY.P4_ADVISORY,
              action: 'CLOSE',
              triggerPrice: candle5m.close,
              observedAt: candle5m.closeTs || now,
              reasonCode: isRunnerAfterTp2 ? 'RUNNER_5M_REVERSAL_EXIT' : 'OPPOSITE_5M_HIGH_VOLUME_EVIDENCE',
              reasonText: `5M đối ứng vol ${candle5m.volume} HĐ (${(volRatioAvg * 100).toFixed(0)}% MA)${isRunnerAfterTp2 ? ' -> Chốt 1 HĐ runner đảo chiều' : ''}`,
            });
            _syncStateFromOms();
          }
        } catch (e) {
          console.error('   ⚠️ [Scalper Entrade] Lỗi gửi proposal 5M đối ứng:', e.message);
        }
        return;
      }

      const pnl = _state.position === 'LONG' ? (candle5m.close - _state.entryPrice) : (_state.entryPrice - candle5m.close);
      const trade = {
        type: _state.position,
        entryTime: _state.entryTime,
        entryPrice: _state.entryPrice,
        exitTime: candle5m.time,
        exitPrice: candle5m.close,
        pnl: Number(pnl.toFixed(2)),
        reason: `🛑 Cây 5M ${isGreen ? 'XANH' : 'ĐỎ'} đối ứng nổ vol ${candle5m.volume.toLocaleString()} HĐ (${(volRatioAvg * 100).toFixed(0)}% MA) → Đóng ${_state.position} ngay!`,
        maxProfit: Number(_state.maxProfit.toFixed(2)),
      };
      _state.tradeLog.push(trade);
      try {
        const dayMgr = config.entradeDemoEnabled ? getDayManager() : null;
        if (dayMgr && dayMgr.activePosition) {
          await dayMgr.closePosition(candle5m.close, trade.reason);
        }
      } catch (e) {
        console.error('   ⚠️ [Scalper Entrade] Lỗi đóng vị thế 5M đối ứng:', e.message);
      }
      const closedPos = _state.position;
      _state.position = 'NONE';

      if (now - _state.last5mOppositeAlertTime > NOTI_COOLDOWN_MS) {
        _state.last5mOppositeAlertTime = now;
        const exitMsg = proNotifier.formatExitNotification({
          trade,
          candle: candle5m,
          indicators: indicators5m,
          context: _state.lastMarketContext,
          isReverse: false,
        });
        await sendDerivativesMessage(exitMsg);
      }
      return;
    }
  }

  // Khi V16 Apex Sniper đang bật, quyền mở lệnh mới thuộc độc quyền V16 Shakeout Ambush & Basis-Trap (không mua đuổi nến 5M FOMO)
  if (isV16SniperEnabled()) {
    return;
  }

  // ─── RULE 1: 1 CÂY LONG/SHORT 5M BÙNG NỔ (BREAKOUT 115% - 145% MA) ──
  const isVol115_145 = (volRatioAvg >= VOL_5M_BREAKOUT_RATIO_MIN && volRatioAvg <= VOL_5M_BREAKOUT_RATIO_MAX) ||
                       (volRatio20 >= VOL_5M_BREAKOUT_RATIO_MIN && volRatio20 <= VOL_5M_BREAKOUT_RATIO_MAX && volRatio50 >= 1.10);
  const isVolMinQualified = candle5m.volume >= VOL_5M_BREAKOUT_MIN;

  // Nằm trên/dưới MA20 và MA50
  const isPriceMAQualified = ma20Price && ma50Price && (
    isGreen ? (candle5m.close > ma20Price && candle5m.close > ma50Price)
            : (candle5m.close < ma20Price && candle5m.close < ma50Price)
  );

  // Lọc Trap râu nến (tiêu chuẩn 1p áp vào 5p)
  const isWickTrap = isGreen
    ? (candle5m.upperWick >= WICK_5M_TRAP_MIN && candle5m.upperWick > candle5m.body)
    : (candle5m.lowerWick >= WICK_5M_TRAP_MIN && candle5m.lowerWick > candle5m.body);

  // Lọc Bollinger Bands 5M (cấm đuổi đỉnh/đáy ngoài BB)
  const isBBBlocked = bb5m && (
    isGreen ? (candle5m.close > bb5m.upper) : (candle5m.close < bb5m.lower)
  );

  const isTimeValid = candle5m.time >= START_5M_TIME && candle5m.time <= STOP_ENTRY_TIME;

  if (isVol115_145 && isVolMinQualified && isPriceMAQualified && !isWickTrap && !isBBBlocked && isTimeValid) {
    console.log(`   🚀 [5M Engine] RULE 1 BREAKOUT 5M: ${candle5m.time} | ${dir} | Vol ${candle5m.volume} (${(volRatioAvg * 100).toFixed(0)}% MA)`);

    const entry = candle5m.close;
    const raw5mAnchor = _state.lastMarketStructure?.swingPattern?.direction === dir
      ? _state.lastMarketStructure.swingPattern.slAnchor
      : null;
    const validSlAnchor5m = _resolveValidSlAnchor(dir, entry, raw5mAnchor);
    const adaptiveMaxSl5m = _resolveAdaptiveLiveMaxSl(_state.lastDominanceResult, '5M');
    const plan = tradeDecision.generateTradePlan(entry, dir, '5M', {
      atr: 2.5,
      keyLevels: _state.lastMarketStructure?.levels,
      swingHighs: _state.lastMarketStructure?.swingHighs,
      swingLows: _state.lastMarketStructure?.swingLows,
      swingHighs5m: _state.lastMarketStructure?.swingHighs5m,
      swingLows5m: _state.lastMarketStructure?.swingLows5m,
      fiboZones: _state.lastMarketStructure?.fiboZones,
      slAnchor: validSlAnchor5m,
      maxSlPoints: adaptiveMaxSl5m,
      liquidityMode: _state.lastLiquidityInfo?.mode,
    });

    if (!plan || plan.valid === false) {
      _recordDiagBlock(`5M_GEOM_${plan?.reasonCode || 'INVALID'}`);
      console.log(`   🚫 [5M Engine] Bỏ qua Breakout 5M ${dir}: ${plan?.status} (${plan?.reasonCode || ''})`);
      return;
    }

    // User Rule #4: Chặn Breakout 5M đuổi đỉnh cao trào mua (vd 1678.9, 5M nổ 11,652 HĐ) hoặc đáy cao trào bán!
    const climax5mCheck = tradeDecision.evaluateClimaxAndExtensionGuard({
      candle: candle5m,
      allCandles: _state.processedCandles.length >= 6 ? _state.processedCandles : all5mCandles,
      direction: dir,
      marketStructureData: _state.lastMarketStructure,
      indicators: indicators5m,
      timeframe: '5M',
    });
    if (!climax5mCheck.allowed) {
      _recordDiagBlock(`5M_${climax5mCheck.reasonCode}`);
      console.log(`   🚫 [5M Engine] ${climax5mCheck.reason}`);
      return;
    }

    const decision = tradeDecision.calculateConfidence({
      candle: candle5m,
      allCandles: _state.processedCandles.length >= 6 ? _state.processedCandles : all5mCandles,
      direction: dir,
      indicators: indicators5m,
      marketContext: _state.lastMarketContext,
      marketStructureData: _state.lastMarketStructure,
      flowData: _state.lastFlow || null,
      pillarAnalysis: _state.lastPillarAnalysis,
      dominanceResult: _state.lastDominanceResult,
      liquidityInfo: _state.lastLiquidityInfo,
    });

    if (decision.shouldTrade && decision.confidence >= 60 && !decision.hardBlock && !_state.preventRetroactiveEntry) {
      _state.diagnostics.candidateSignalsToday += 1;
      if (_state.position === 'NONE' && !_state.pendingEntryWatch) {
        const isFirst = _isFirstTradeOfDay();
        const barsForRetest = _state.processedCandles.length >= 3 ? _state.processedCandles : all5mCandles;
        const stageCheck5m = tradeDecision.shouldStageRetestConfirmation({
          candle: candle5m,
          allCandles: barsForRetest,
          direction: dir,
          setupInfo: { type: '5M_BREAKOUT', label: 'Breakout 5M bùng nổ' },
          isFirstTradeOfDay: isFirst,
        });
        const extraCtx5m = {
          marketStructureData: _state.lastMarketStructure,
          dominanceResult: _state.lastDominanceResult,
          liquidityInfo: _state.lastLiquidityInfo,
          atr: 2.5,
          reasonLabel: `Breakout 5M bùng nổ (${(volRatioAvg * 100).toFixed(0)}% MA Vol, Conf: ${decision.confidence}%)`,
        };
        if (stageCheck5m.shouldStage) {
          _state.pendingEntryWatch = tradeDecision.createPendingRetestWatch({
            direction: dir,
            timeframe: '5M',
            candle: candle5m,
            allCandles: barsForRetest,
            setupInfo: { type: '5M_BREAKOUT', label: `Breakout 5M bùng nổ` },
            decision,
            isFirstTradeOfDay: isFirst,
            nowMs: now,
            currentLot: _state.lastQuote?.lot ?? null,
            extraContext: extraCtx5m,
          });
          _state.diagnostics.retestWatchesArmedToday += 1;
          _state.marketState = 'STAND_ASIDE';
          _state.standAsideReason = `⏳ [5M ${dir}] Chờ 15s–2p kiểm định lực hồi/cầu sau nến phá vỡ @ ${entry.toFixed(1)} (biên ${stageCheck5m.impulse.breakExtreme}–${stageCheck5m.impulse.anchorExtreme})`;
          console.log(`   ⏳ [RetestWatch 5M] Armed ${dir} @ ${entry} | anchor=${stageCheck5m.impulse.anchorExtreme} | break=${stageCheck5m.impulse.breakExtreme} | firstTrade=${isFirst}`);
          return;
        }
        await _executeConfirmedEntry({
          direction: dir,
          timeframe: '5M',
          entryPrice: entry,
          candle: candle5m,
          allCandles: barsForRetest,
          setupInfo: { type: '5M_BREAKOUT', label: 'Breakout 5M bùng nổ' },
          decision,
          extraContext: extraCtx5m,
          slAnchorOverride: stageCheck5m.anchorExtreme ?? null,
          retestTag: 'Đã retest đa nến',
          now,
        });
      }

      if (now - _state.last5mBreakoutAlertTime > ALERT_5M_COOLDOWN_MS) {
        _state.last5mBreakoutAlertTime = now;
        const breakoutMsg = proNotifier.format5mBreakoutSignal({
          candle: candle5m,
          direction: dir,
          indicators: indicators5m,
          oiData,
          plan,
          decision,
          context: _state.lastMarketContext,
        });
        await sendDerivativesMessage(breakoutMsg);
      }
    } else {
      _state.marketState = 'STAND_ASIDE';
      _state.standAsideReason = decision.standAsideReason || 'Chưa đủ điều kiện 5 lớp xác nhận';
      console.log(`   ⏸️ [5M Engine] VỊ THẾ: ĐỨNG NGOÀI QUAN SÁT (Confidence: ${decision.confidence}% | Lý do: ${_state.standAsideReason})`);
    }
    return;
  }

  // ─── RULE 2: 2 CÂY LONG/SHORT 5M LIÊN TIẾP (CONTINUATION 90% - 110% MA) ──
  if (idx > 0) {
    const prevCandle5m = all5mCandles[idx - 1];
    const sameColor = isGreen === prevCandle5m.isGreen;

    if (sameColor) {
      const prevVSlice = all5mCandles.slice(Math.max(0, idx - 50), idx).map(c => c.volume);
      const prevMa20V = prevVSlice.slice(-20).reduce((s, x) => s + x, 0) / Math.min(20, prevVSlice.length);
      const prevMa50V = prevVSlice.reduce((s, x) => s + x, 0) / prevVSlice.length;
      const prevAvgMA = (prevMa20V + prevMa50V) / 2;
      const prevRatio = prevAvgMA > 0 ? prevCandle5m.volume / prevAvgMA : 1.0;

      const isContVol1 = volRatioAvg >= VOL_5M_CONT_RATIO_MIN && volRatioAvg <= VOL_5M_CONT_RATIO_MAX;
      const isContVol2 = prevRatio >= VOL_5M_CONT_RATIO_MIN && prevRatio <= VOL_5M_CONT_RATIO_MAX;
      const isContMinVol = candle5m.volume >= VOL_5M_CONT_MIN_BAR_VOL && prevCandle5m.volume >= VOL_5M_CONT_MIN_BAR_VOL;

      const isPrevWickTrap = isGreen
        ? (prevCandle5m.upperWick >= WICK_5M_TRAP_MIN && prevCandle5m.upperWick > prevCandle5m.body)
        : (prevCandle5m.lowerWick >= WICK_5M_TRAP_MIN && prevCandle5m.lowerWick > prevCandle5m.body);

      if (isContVol1 && isContVol2 && isContMinVol && !isWickTrap && !isPrevWickTrap && isTimeValid) {
        console.log(`   🌊 [5M Engine] RULE 2 SÓNG ĐẨY 5M: ${candle5m.time} | 2 cây ${dir} liên tiếp (${(prevRatio * 100).toFixed(0)}% & ${(volRatioAvg * 100).toFixed(0)}% MA)`);

        if (now - _state.last5mContAlertTime > ALERT_5M_COOLDOWN_MS) {
          _state.last5mContAlertTime = now;
          const contMsg = proNotifier.format5mContinuationSignal({
            candle: candle5m,
            prevCandle: prevCandle5m,
            direction: dir,
            indicators: indicators5m,
            ratios: { volRatioAvg, prevRatio },
            context: _state.lastMarketContext,
          });
          await sendDerivativesMessage(contMsg);
        }
      }
    }
  }
}

// ─── MAIN POLL CYCLE (NẾN 1 PHÚT & NẾN 5 PHÚT — SERIALIZED & BAR-FINALITY GATED: A07, A08, A09, D03, D04, D08) ──
async function pollCycle() {
  if (_pollInFlight) return;
  if (!isCurrentInstanceActive()) return;
  if (!isTradingDay() || !dataFetcher.isMarketHours()) return;

  const currentTime = getVnTimeHHMM();
  if (currentTime < MONITOR_START_TIME || currentTime > END_TIME) return;

  _pollInFlight = true;
  try {
    _state.diagnostics.lastPollAt = Date.now();
    await _ensureMorningReconciledForToday();
    _syncStateFromOms();

    // Khung 08:45–08:59 (ATO): giám sát hoạt động giá ATO, lực kê sổ lệnh & nhóm 7 trụ để chuẩn bị đọc cung cầu đúng 09:00!
    if (currentTime < START_TIME) {
      const [atoSnap, atoPillars, atoOi] = await Promise.all([
        dataFetcher.fetchRealtimeFuturesPrice().catch(() => null),
        pillarMonitor.analyzePillars(_state.position !== 'NONE' ? _state.position : null).catch(() => null),
        dataFetcher.fetchDerivativesOIData().catch(() => null),
      ]);
      if (atoPillars) _state.lastPillarAnalysis = atoPillars;
      if (atoSnap && Number.isFinite(atoSnap.price) && atoSnap.price > 0) {
        _recordAtoTickObservation({
          price: atoSnap.price,
          referencePrice: atoSnap.referencePrice || null,
          lot: atoSnap.lot || null,
          orderbook: atoSnap.orderbook || null,
          timeStr: getVnTimeHHMMSS(),
        });
        _state.standAsideReason = `👀 [ATO ${currentTime}] Giám sát giá ATO ${atoSnap.price.toFixed(1)} (GAP ${_state.atoObservation?.gapPts >= 0 ? '+' : ''}${_state.atoObservation?.gapPts ?? 0}đ | Biên ${_state.atoObservation?.lowPrice?.toFixed(1)}–${_state.atoObservation?.highPrice?.toFixed(1)}) — 09:00 bắt đầu đọc cung cầu`;
      }
      if (atoOi) _state.lastMarketContext = marketContext.buildMarketContext(atoSnap?.price || null, null, atoOi, currentTime);
      return;
    }

    const v14Active = entradeConfig.isFlagEnabled('V14_SHADOW_ENABLED') ||
      entradeConfig.isFlagEnabled('V14_JOURNAL_ONLY') ||
      entradeConfig.isFlagEnabled('V14_EXECUTION_ENABLED');
    const v16Active = isV16SniperEnabled();

    const [rawIntraday1m, rawIntraday5m, oiData, rawVN301m, rawVN305m, realtimeVN30, vn30PriceObj, pillarAnalysis, liquidityInfo, ssiFlow] = await Promise.all([
      dataFetcher.fetchIntraday1m('VN30F1M'),
      dataFetcher.fetchIntraday5m('VN30F1M'),
      dataFetcher.fetchDerivativesOIData(),
      dataFetcher.fetchVN30Intraday1m().catch(() => null),
      v16Active ? dataFetcher.fetchIntraday5m('VN30').catch(() => null) : Promise.resolve(null),
      v16Active ? dataFetcher.fetchRealtimeVN30().catch(() => null) : Promise.resolve(null),
      v16Active ? dataFetcher.fetchRealtimeVN30Price().catch(() => null) : Promise.resolve(null),
      pillarMonitor.analyzePillars(_state.position !== 'NONE' ? _state.position : null).catch(() => null),
      intradaySignalEngine.calculateMarketLiquiditySpeed().catch(() => null),
      orderFlowTracker.fetchSSIMatchedFlow('VN30F1M').catch(() => null),
    ]);
    if (ssiFlow) {
      _state.lastSsiFlow = ssiFlow;
    }
    try {
      _state.lastLiveOrderFlow = orderFlowTracker.recordAndAnalyzeRealtimeFlow({
        rawSsiFlow: ssiFlow || _state.lastSsiFlow || null,
        orderbook: _state.lastQuote?.orderbook || null,
        m1Data: rawIntraday1m || null,
        totalLot: Number(_state.lastQuote?.lot || 0),
        nowMs: Date.now(),
        timeLabel: getVnTimeHHMMSS(),
        tradingDate: new Date().toLocaleDateString('vi-VN', { timeZone: config.timezone || 'Asia/Ho_Chi_Minh' }),
      });
      _state.lastLiveFlowUpdatedAt = Date.now();
    } catch (_) { /* non-blocking */ }

    // Tự động đảm bảo Midday Re-Anchor đã chạy nếu bước sang phiên chiều 13:00 mà cron 12:55 bị trễ (VD Render cold wake)
    if (v16Active && currentTime >= '13:00' && currentTime <= '13:10') {
      const todayIso = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
      const { newsBridge } = getV16Engines();
      if (newsBridge.lastMiddayReAnchorDate !== todayIso) {
        await runV16MiddayMacroReAnchor({ nowMs: Date.now() });
      }
    }

    const nowSec = Math.floor(Date.now() / 1000);

    // Pre-partition strictly closed 5M bars (nowSec >= openTs + 300s) so 1M features NEVER see partial forming 5M bar (D03, D04)
    const parsedAll5m = rawIntraday5m && rawIntraday5m.t ? parse5mCandles(rawIntraday5m) : [];
    const { closedBars: closed5m } = partitionBarsByFinality(parsedAll5m, 300, nowSec);
    const parsedSpot1m = rawVN301m && rawVN301m.t ? parseCandles(rawVN301m) : [];
    const { closedBars: spotClosed1m } = partitionBarsByFinality(parsedSpot1m, 60, nowSec);
    const parsedSpot5m = rawVN305m && rawVN305m.t ? parse5mCandles(rawVN305m) : [];
    const { closedBars: spotClosed5m } = partitionBarsByFinality(parsedSpot5m, 300, nowSec);
    const closed5mRaw = (rawIntraday5m && Array.isArray(rawIntraday5m.t))
      ? (() => {
          const validIdx = [];
          for (let i = 0; i < rawIntraday5m.t.length; i++) {
            if (nowSec >= rawIntraday5m.t[i] + 300) validIdx.push(i);
          }
          return {
            t: validIdx.map(i => rawIntraday5m.t[i]),
            o: validIdx.map(i => rawIntraday5m.o[i]),
            h: validIdx.map(i => rawIntraday5m.h[i]),
            l: validIdx.map(i => rawIntraday5m.l[i]),
            c: validIdx.map(i => rawIntraday5m.c[i]),
            v: validIdx.map(i => rawIntraday5m.v[i]),
          };
        })()
      : null;

    // ─── 1. XỬ LÝ NẾN 1 PHÚT (chỉ BAR_CLOSED khi nowSec >= openTs + 60s — D03) ───
    if (rawIntraday1m && rawIntraday1m.t && rawIntraday1m.t.length > 0) {
      const candles1m = parseCandles(rawIntraday1m);
      if (candles1m.length > 0) {
        const { closedBars: closed1m } = partitionBarsByFinality(candles1m, 60, nowSec);
        const closed1mRaw = {
          t: closed1m.map(c => c.timestamp),
          o: closed1m.map(c => c.open),
          h: closed1m.map(c => c.high),
          l: closed1m.map(c => c.low),
          c: closed1m.map(c => c.close),
          v: closed1m.map(c => c.volume),
        };

        if (closed1m.length > 0) {
          const target1m = closed1m[closed1m.length - 1];
          if (target1m.timestamp > _state.lastProcessedTimestamp) {
            // D08: If bar closed more than 75s ago (poll missed bars), update features deterministically without retroactive entry!
            const barCloseAgeSec = nowSec - (target1m.timestamp + 60);
            _state.preventRetroactiveEntry = barCloseAgeSec > 75;

            const dayMgr = config.entradeDemoEnabled ? getDayManager() : null;
            const epochBeforeBar = dayMgr?.oms?.positionStore?.epoch ?? null;
            const hadOpenBeforeBar = Boolean(dayMgr?.activePosition);

            console.log(`   🔮 [Scalper 1M] Nến đóng: ${target1m.time} (${getVnTimeHHMMSS()}) | ${target1m.isGreen ? 'XANH' : 'ĐỎ'} | Vol:${target1m.volume} | C:${target1m.close.toFixed(1)}`);
            _state.processedCandles = closed1m;
            _state.lastProcessedTimestamp = target1m.timestamp;
            _state.diagnostics.bars1mProcessedToday += 1;
            _state.diagnostics.last1mBarTime = target1m.time;
            _state.diagnostics.lastPollError = null;

            await processNewCandle(target1m, closed1m, oiData, {
              rawIntraday1m: closed1mRaw,
              rawIntraday5m: closed5mRaw,
              bars5m: closed5m.length > 0 ? closed5m : _state.processed5mCandles,
              rawVN30Intraday1m: rawVN301m,
              spotClosed1m,
              spotClosed5m,
              realtimeVN30,
              vn30Price: vn30PriceObj?.price ?? null,
              pillarAnalysis,
              liquidityInfo,
            });
            _state.preventRetroactiveEntry = false;

            // A08 / S06: Only evaluate 1M candle-close soft stop if position was ALREADY open BEFORE this bar was processed!
            try {
              if (
                dayMgr &&
                hadOpenBeforeBar &&
                dayMgr.activePosition &&
                dayMgr.oms.positionStore.epoch === epochBeforeBar &&
                typeof dayMgr.onCandleClose === 'function'
              ) {
                await dayMgr.onCandleClose(target1m, { timeframe: '1M' });
                _syncStateFromOms();
              }
            } catch (e) { /* safe sync */ }

            await tapeAccelerationEngine.onCandleClosed(target1m, closed1m, oiData).catch(e => console.error('   ⚠️ [TapeEngine] candle error:', e.message));
            const v14Eval = _evaluateV14ShadowNonBlocking(target1m, closed1m, pillarAnalysis, dayMgr);

            // V14 PRIMARY Execution Mode (FR-05: only fires when V14_EXECUTION_ENABLED=true & V14_EXECUTION_MODE=PRIMARY)
            if (v14Eval && v14Eval.decision?.action === 'ENTER' && dayMgr && !dayMgr.activePosition && dayMgr.omsState === 'FLAT') {
              const bridge = getV14ExecutionBridge();
              if (bridge.isExecutionEnabled() && bridge.getExecutionMode() === 'PRIMARY') {
                const execRes = await bridge.executePrimaryEntry(v14Eval, dayMgr, { orderTime: target1m.time });
                if (execRes.executed) _syncStateFromOms();
              }
            }

            // FR-08 / ARCH-05: Periodic batch & EOD Shadow Journal flush to Google Sheets (protects against Render Free disk wipes)
            if (v14Eval) {
              _v14CyclesSinceFlush += 1;
              const todayKey = new Date().toLocaleDateString('vi-VN', { timeZone: config.timezone || 'Asia/Ho_Chi_Minh' });
              const isEodFlush = currentTime >= '14:29' && _v14LastFlushDate !== todayKey;
              if (_v14CyclesSinceFlush >= 30 || isEodFlush) {
                if (isEodFlush) _v14LastFlushDate = todayKey;
                flushV14ShadowDigest().catch(err => console.warn('   ⚠️ [V14 Shadow Flush] warning:', err.message));
              }
            }
          }
        }
      }
    }

    // ─── 2. XỬ LÝ NẾN 5 PHÚT (chỉ BAR_CLOSED khi nowSec >= openTs + 300s — D03, D04) ───
    if (closed5m.length > 0) {
      const target5m = closed5m[closed5m.length - 1];
      if (target5m.isToday && target5m.timestamp > _state.lastProcessed5mTimestamp) {
        console.log(`   ⏱️ [Scalper 5M] Nến mới đóng: ${target5m.time} (${getVnTimeHHMMSS()}) | ${target5m.isGreen ? 'XANH' : 'ĐỎ'} | Vol:${target5m.volume} | C:${target5m.close.toFixed(1)}`);
        _state.processed5mCandles = closed5m;
        _state.lastProcessed5mTimestamp = target5m.timestamp;
        _state.diagnostics.bars5mProcessedToday += 1;
        _state.diagnostics.last5mBarTime = target5m.time;
        await processNew5mCandle(target5m, closed5m, oiData);
      }
    }

    // ─── 3. DEMO DAILY PROBE (13:45–14:15): Đảm bảo mỗi phiên DEMO có >=1 lệnh làm data thống kê/backtest ───
    if (config.entradeDemoEnabled && !_state.preventRetroactiveEntry) {
      const dayMgr = getDayManager();
      if (dayMgr && dayMgr.omsState === 'FLAT' && !dayMgr.hasTradedToday()) {
        const probePrice = _state.lastQuote?.price || _state.processedCandles[_state.processedCandles.length - 1]?.close || null;
        if (Number.isFinite(probePrice) && probePrice > 0) {
          const probed = await dayMgr.maybeOpenDemoDailyProbe({
            currentPrice: probePrice,
            currentTimeHHMM: currentTime,
            candles1m: _state.processedCandles,
            candles5m: _state.processed5mCandles,
            pillarAnalysis,
          });
          if (probed) {
            _syncStateFromOms();
          }
        }
      }
    }
  } catch (e) {
    _state.diagnostics.lastPollError = `${new Date().toISOString()}: ${e.message}`;
    console.error(`   ⚠️ [Scalper] Poll error: ${e.message}`);
  } finally {
    _state.preventRetroactiveEntry = false;
    _pollInFlight = false;
  }
}

// ─── START / STOP / RESET ────────────────────────────────────
function start() {
  stop();
  console.log(`   🦅 VN30F V16 Apex Sniper Agent: Started (Shakeout Ambush, Full 30-Stock Cash Basket, 4+1 Harvest Guard, News Shock Bridge, Entrade Demo OMS)`);

  // Chỉ đối soát & quét vào ngày giao dịch T2-T6 (khóa tuyệt đối T7, CN & ngày lễ VN!)
  const currentHM = getVnTimeHHMM();
  const isTodayTrading = isTradingDay();
  if (config.entradeDemoEnabled && isTodayTrading) {
    _syncStateFromOms();
  }
  if (config.entradeDemoEnabled && isTodayTrading && currentHM >= '08:45' && currentHM <= '14:45') {
    try {
      getDayManager().startMorningRoutine()
        .then(() => _syncStateFromOms())
        .catch(e => console.error('   ⚠️ [Scalper] Boot reconcile error:', e.message));
    } catch (e) {
      console.error('   ⚠️ [Scalper] DayManager init error:', e.message);
    }
  } else if (!isTodayTrading) {
    console.log('   🛌 [Scalper] Cuối tuần / Ngày nghỉ lễ VN — Trading Demo tạm nghỉ (không quét, không đối soát, không mở lệnh).');
  }

  // Poll nến 1p & 5p mỗi 60s (tự bỏ qua hoàn toàn ngoài T2-T6 & ngoài giờ phiên)
  _state.timer = setInterval(() => {
    if (!isTradingDay() || !dataFetcher.isMarketHours()) return;
    pollCycle().catch(e => console.error('   ⚠️ [Scalper] cycle error:', e.message));
  }, POLL_INTERVAL_MS);

  // Adaptive Fast Tick: 4s/5s trong giờ phiên T2-T6; ngủ sâu 60s khi T7/CN/ngoài giờ
  const scheduleNextFastTick = () => {
    const inTradingHours = isTradingDay() && dataFetcher.isMarketHours();
    const dayMgr = (config.entradeDemoEnabled && inTradingHours) ? getDayManager() : null;
    const v16AmbushArmed = Boolean(_v16SniperEngine?.armedAmbush);
    const hasActiveOrPending = Boolean(
      dayMgr?.activePosition ||
      (dayMgr && ['ENTRY_PENDING', 'EXIT_PENDING', 'RECONCILING'].includes(dayMgr.omsState)) ||
      _state.position !== 'NONE' ||
      v16AmbushArmed
    );
    // User Rule #2 (Fast-Proximity SL Guard 1.2s) & V16 Ambush Sniper Radar (1.5s):
    let delayMs = !inTradingHours ? 60 * 1000 : (hasActiveOrPending ? FAST_TICK_OPEN_POS_MS : FAST_TICK_INTERVAL_MS);
    if (inTradingHours && v16AmbushArmed) {
      delayMs = Math.min(delayMs, FAST_TICK_V16_AMBUSH_ARMED_MS);
    }
    if (inTradingHours && dayMgr?.activePosition && Number.isFinite(_state.lastQuote?.price) && Number.isFinite(dayMgr.activePosition.hardStop)) {
      const distToSl = Math.abs(_state.lastQuote.price - dayMgr.activePosition.hardStop);
      const proxDist = entradeConfig.riskRules.fastProximityStopDistPts ?? 2.0;
      if (distToSl <= proxDist) {
        delayMs = entradeConfig.riskRules.fastProximityTickMs ?? 1200;
      }
    }
    _state.fastTimer = setTimeout(async () => {
      try {
        if (isTradingDay() && dataFetcher.isMarketHours()) {
          await fastTickCycle();
        }
      } catch (e) {
        console.error('   ⚠️ [Scalper] fast tick error:', e.message);
      }
      if (_state.timer) {
        scheduleNextFastTick();
      }
    }, delayMs);
  };
  scheduleNextFastTick();

  // Chạy ngay lần đầu sau 3s (CHỈ vào ngày giao dịch T2-T6 trong giờ phiên)
  setTimeout(() => {
    if (!isTradingDay() || !dataFetcher.isMarketHours()) return;
    pollCycle().catch(e => console.error('   ⚠️ [Scalper] initial cycle error:', e.message));
    fastTickCycle().catch(e => console.error('   ⚠️ [Scalper] initial tick error:', e.message));
  }, 3000);
}

function stop() {
  if (_state.timer) {
    clearInterval(_state.timer);
    _state.timer = null;
  }
  if (_state.fastTimer) {
    clearTimeout(_state.fastTimer);
    clearInterval(_state.fastTimer);
    _state.fastTimer = null;
  }
}

function reset() {
  stop();
  _state.position = 'NONE';
  _state.marketState = 'STAND_ASIDE';
  _state.standAsideReason = 'Hệ thống đã reset, chờ nến mới...';
  _state.lastStandAsideAlertTime = 0;
  _state.entryPrice = 0;
  _state.entryTime = '';
  _state.entryIdx = -1;
  _state.entryVol = 0;
  _state.maxProfit = 0;
  _state.breakevenActive = false;
  _state.lastProcessedTimestamp = 0;
  _state.processedCandles = [];
  _state.lastProcessed5mTimestamp = 0;
  _state.processed5mCandles = [];
  _state.tradeLog = [];
  _state.lastNotiTime = 0;
  _state.lastAnomalyNotiTime = 0;
  _state.lastMA50AlertTime = 0;
  _state.lastMA20AlertTime = 0;
  _state.priceTicks = [];
  _state.lastFlashAlertTime = 0;
  _state.lastTripleTopAlertTime = 0;
  _state.lastSwingAlertTime = 0;
  _state.lastConfirmedPeak = null;
  _state.lastSwingLowAlertTime = 0;
  _state.lastConfirmedTrough = null;
  _state.last5mClimaxAlertTime = 0;
  _state.last5mContAlertTime = 0;
  _state.last5mBreakoutAlertTime = 0;
  _state.last5mOppositeAlertTime = 0;
  _state.currentPlan = null;
  _state.lastPillarAlertTime = 0;
  _state.lastPillarAnalysis = null;
  _state.lastMarketStructure = null;
  _state.lastLiquidityInfo = null;
  _state.lastLiveOrderFlow = null;
  _state.lastLiveFlowUpdatedAt = 0;
  _state.lastSsiFlow = null;
  _state.lastQuote = null;
  _state.pendingEntryWatch = null;
  _state.atoObservation = null;
  _state.lastBreakoutAuth = null;
  _state.sweepHunterWatch = null;
  _watchExecLock = false;
  _v14ShadowRunner = null;
  _v14ContextAdapter = null;
  _v14ExecutionBridge = null;
  _v14CyclesSinceFlush = 0;
  if (_v16CashEngine) _v16CashEngine.reset();
  if (_v16NewsBridge) _v16NewsBridge.resetDaily();
  if (_v16SniperEngine) _v16SniperEngine.resetDaily();
  if (_v16GeminiGate) _v16GeminiGate.resetStats();
  // Reset v8.0 Predictive & Dominance state
  dominanceClassifier.resetClassification();
  _state.lastDominanceResult = null;
  _state.lastPredictiveAnalysis = null;
  _state.consecutiveLosses = 0;
  _state.circuitBreakerUntil = 0;
  _state.diagnostics = {
    lastPollAt: 0,
    lastFastTickAt: 0,
    lastPollError: null,
    bars1mProcessedToday: 0,
    bars5mProcessedToday: 0,
    last1mBarTime: null,
    last5mBarTime: null,
    candidateSignalsToday: 0,
    openAttemptsToday: 0,
    openSuccessToday: 0,
    lastOpenRejectReason: null,
    retestWatchesArmedToday: 0,
    retestConfirmedToday: 0,
    retestTrapVetoesToday: 0,
    retestTimeoutsToday: 0,
    lastRetestScenario: null,
    blockCounts: {},
  };
  tapeAccelerationEngine.reset();
  console.log('   🔄 Volume Scalper V16 Apex Sniper: State reset');
}

function getDiagnostics() {
  const topBlocks = Object.entries(_state.diagnostics.blockCounts || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([code, count]) => ({ code, count }));
  const watch = _state.pendingEntryWatch;
  const v16Status = isV16SniperEnabled() ? getV16Status() : null;
  return {
    timerActive: Boolean(_state.timer),
    fastTimerActive: Boolean(_state.fastTimer),
    v16Enabled: isV16SniperEnabled(),
    v16Status,
    marketState: _state.marketState,
    standAsideReason: _state.standAsideReason || null,
    dominanceDayType: _state.lastDominanceResult?.dayType || null,
    pillarBias: _state.lastPillarAnalysis?.bias || null,
    pillarTrapBlocks: _state.lastPillarAnalysis?.manipulationTrap?.blocksDirection || null,
    lastPollAt: _state.diagnostics.lastPollAt ? new Date(_state.diagnostics.lastPollAt).toISOString() : null,
    lastFastTickAt: _state.diagnostics.lastFastTickAt ? new Date(_state.diagnostics.lastFastTickAt).toISOString() : null,
    lastPollAgeSec: _state.diagnostics.lastPollAt ? Math.round((Date.now() - _state.diagnostics.lastPollAt) / 1000) : null,
    lastPollError: _state.diagnostics.lastPollError || null,
    bars1mProcessedToday: _state.diagnostics.bars1mProcessedToday,
    bars5mProcessedToday: _state.diagnostics.bars5mProcessedToday,
    last1mBarTime: _state.diagnostics.last1mBarTime,
    last5mBarTime: _state.diagnostics.last5mBarTime,
    candidateSignalsToday: _state.diagnostics.candidateSignalsToday,
    openAttemptsToday: _state.diagnostics.openAttemptsToday,
    openSuccessToday: _state.diagnostics.openSuccessToday,
    lastOpenRejectReason: _state.diagnostics.lastOpenRejectReason,
    retestWatchesArmedToday: _state.diagnostics.retestWatchesArmedToday,
    retestConfirmedToday: _state.diagnostics.retestConfirmedToday,
    retestTrapVetoesToday: _state.diagnostics.retestTrapVetoesToday,
    retestTimeoutsToday: _state.diagnostics.retestTimeoutsToday,
    lastRetestScenario: _state.diagnostics.lastRetestScenario,
    atoObservation: _state.atoObservation || null,
    lastBreakoutVerdict: _state.lastBreakoutAuth?.verdict || null,
    sweepHunterWatch: _state.sweepHunterWatch || null,
    pendingRetestWatch: watch ? {
      direction: watch.direction,
      timeframe: watch.timeframe,
      triggerPrice: watch.triggerPrice,
      anchorExtreme: watch.anchorExtreme,
      breakExtreme: watch.breakExtreme,
      reboundExtreme: watch.reboundExtreme,
      isFirstTradeOfDay: watch.isFirstTradeOfDay,
      barsObserved: watch.barsObserved,
      elapsedSec: Math.round(Math.max(0, Date.now() - watch.armedAtMs) / 1000),
    } : null,
    topBlocks,
  };
}

function getState() {
  return { ..._state };
}

function _setTestState(patch = {}) {
  Object.assign(_state, patch);
}

module.exports = {
  start,
  stop,
  reset,
  getState,
  getDiagnostics,
  getDayManager,
  isV16SniperEnabled,
  getV16Engines,
  getV16Status,
  runV16PreLunchShieldCheck,
  runV16MiddayMacroReAnchor,
  formatV16PublicAmbushArmedMsg,
  formatV16PublicAmbushCancelMsg,
  formatV16PublicEntryFillMsg,
  formatV16PublicExitMsg,
  getV14ShadowRunner,
  getV14ShadowSummary,
  getV14ExecutionBridge,
  flushV14ShadowDigest,
  _evaluateV14ShadowNonBlocking,
  _setTestState,
  syncStateFromOms: _syncStateFromOms,
  pollCycle,
  fastTickCycle,
  processNewCandle,
  processNew5mCandle,
  parse5mCandles,
};
