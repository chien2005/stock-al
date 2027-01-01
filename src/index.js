/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║     🇻🇳  VN STOCK BOT v3.0 — AI STOCK HUNTER T+ & VN30F       ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  CƠ SỞ T+:                                                    ║
 * ║   • 08:45: Refresh Cache D/W/M (131 mã Universe)              ║
 * ║   • 09:30, 11:30, 13:30, 14:00, 14:46: Báo cáo chính T+       ║
 * ║   • Mỗi 15p trong phiên: Quét Delta & Bắt đáy / Tránh xa      ║
 * ║   • Mỗi 45s trong phiên: Fast Position Guardian (SL/T+2)      ║
 * ║   • 15:05: Reconcile EOD & Cập nhật nến Đóng cửa              ║
 * ║   • 08:00: TTCK Quốc tế + Giá Vàng (hàng ngày)                ║
 * ║  PHÁI SINH VN30F: Giữ nguyên toàn bộ engine & Entrade Demo    ║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const cron = require('node-cron');
const http = require('http');
const { config, validateConfig, isCurrentInstanceActive } = require('./config');
const { sendTelegramMessage, sendDerivativesMessage } = require('./telegramService');
const { runDailyGlobalSummaryReport } = require('./globalMarketService');
const { startBotHandler, stopBotHandler } = require('./botHandler');
const {
  runStockHunterScan,
  runMorningStockStrategyReport,
  runV61MorningPlanJob,
  runV61AfterMarketJob,
  runFastPositionGuardian,
  runIntradayShockCheck,
  runNewsCatalystPoll,
  runScheduledNewsDigest,
  refreshPreMarketCache,
  STOCK_HUNTER_CONFIG,
  SEED_INSTRUMENTS,
  vnNewsRadarService,
} = require('./stock_hunter');
const {
  runAIDerivativesJob,
  runDerivativesOIJob,
  runMarginCutoffJob,
  runPreATCJob,
  runPostATCJob,
  resetDerivativesState,
  startVolumeScalper,
  stopVolumeScalper,
  runMorningAnalystV2Job,
  runEveningPlanJob,
  runIntradaySignalJob,
  resetIntradayState,
  startDerivativeAlerts,
  stopDerivativeAlerts,
} = require('./derivatives');
const { initMarketKnowledgeBridge, getMarketKnowledgeBridge } = require('./derivatives/learning');
const { sendRenderDeploySuccessNotification } = require('./entrade/deployNotifier');

const startedAt = new Date();
const lastJobRun = {};
const DEDUP_WINDOW = 2 * 60 * 1000;
const jobLastSuccess = {};
const jobLastError = {};
let guardianTimer = null;
let newsRadarTimer = null;

function isDuplicate(jobName) {
  const now = Date.now();
  const lastRun = lastJobRun[jobName] || 0;
  if (now - lastRun < DEDUP_WINDOW) return true;
  lastJobRun[jobName] = now;
  return false;
}

function isWeekday() {
  const vnTime = new Date(new Date().toLocaleString('en-US', { timeZone: config.timezone }));
  const day = vnTime.getDay();
  return day >= 1 && day <= 5;
}

async function runDailyGlobalSummaryJob() {
  if (!isCurrentInstanceActive()) return;
  if (isDuplicate('dailyGlobalSummaryJob')) return;
  try {
    await runDailyGlobalSummaryReport();
    jobLastSuccess['dailyGlobalSummaryJob'] = Date.now();
  } catch (error) {
    jobLastError['dailyGlobalSummaryJob'] = { time: Date.now(), message: error.message };
  }
}

async function main() {
  // ─── 0. NGẮT HOÀN TOÀN SERVICE CŨ TRÙNG LẶP (vn-stock-bot-1) ──
  // Đảm bảo chỉ duy nhất dự án stock-al chạy Telegram/Cron/Entrade; không tranh polling hay bắn tin lỗi.
  const renderSvcName = String(process.env.RENDER_SERVICE_NAME || '').trim().toLowerCase();
  const renderExtUrl = String(process.env.RENDER_EXTERNAL_URL || '').trim().toLowerCase();
  if (renderSvcName === 'vn-stock-bot-1' || renderExtUrl.includes('vn-stock-bot-1')) {
    const PORT = process.env.PORT || 3000;
    const retiredServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'retired',
        service: renderSvcName || 'vn-stock-bot-1',
        active: false,
        message: 'Service disabled permanently — migrated exclusively to stock-al-2wki',
      }));
    });
    retiredServer.listen(PORT, '0.0.0.0', () => {
      console.log(`🛑 [RETIRED] Service ${renderSvcName || 'vn-stock-bot-1'} đã được ngắt hoàn toàn (0 Telegram, 0 Cron, 0 Entrade).`);
    });
    return;
  }

  console.log(`
  ╔═══════════════════════════════════════════════════════════╗
  ║   🇻🇳  VN STOCK BOT — AI STOCK HUNTER T+ v5.1 & VN30F      ║
  ╠═══════════════════════════════════════════════════════════╣
  ║   🧠 Cơ sở AI Agent: DNA | Multi-Day Memory | T+5 Learn   ║
  ║   📊 Realtime: 3m Shock | 24/7 News Notes | 15m | 45s    ║
  ║   📰 AI Tổng hợp Tin+CP & Backtest: 07:55 & 20:00 (2x)   ║
  ║   📋 Báo cáo: 09:30 | 11:30 | 13:30 | 14:00 | 14:20 | 14:50║
  ║   🧲 Radar sớm MA9: 10:30 | 13:45 | 14:10                 ║
  ║   🌍 TTCK+BigTech+Vàng: 08:00 (Mỗi ngày)                  ║
  ║   🌅 VN30F Morning Plan V2.0 (Gemini): 08:05 (T2–T6)      ║
  ║   🦅 Phái sinh VN30F V16 Apex Sniper: 4+1 Harvest Active  ║
  ╚═══════════════════════════════════════════════════════════╝
  `);

  validateConfig();

  const startupTime = new Date().toLocaleString('vi-VN', { timeZone: config.timezone });
  if (isCurrentInstanceActive()) {
    try {
      await sendTelegramMessage(
        `🟢 <b>AI Stock Hunter V${STOCK_HUNTER_CONFIG.schemaVersion} (Trước phiên 08:10 • Trong phiên • Sau phiên 15:10) đã khởi động!</b>\n` +
        `🕐 ${startupTime}\n` +
        `📊 Universe: ${SEED_INSTRUMENTS.length} mã (149 mã nền V6.1 + 30/30 VN30) | Chế độ: <b>${STOCK_HUNTER_CONFIG.mode.toUpperCase()}</b>\n` +
        `🌅 <b>08:10 sáng:</b> Khóa TPlus_AM V6.1 (TOP 1 DAILY V6 • V1 • 8×TOP 10 • M5 • ATC)\n` +
        `🌙 <b>15:10 chiều:</b> Đối soát Sổ V1 + V6 + Backtest 5 yếu tố &amp; A/B + Hồ sơ ATC\n` +
        `⏰ Báo cáo phiên: ${STOCK_HUNTER_CONFIG.market.reports.join(' | ')}\n` +
        `📰 Tin tức 24/24 lưu ngầm → AI Tổng hợp CP & Backtest: <b>07:55 sáng &amp; 20:00 tối</b> (tự xóa cache sau 24h)\n` +
        `🛡️ Fast Position Guardian: mỗi 45s trong phiên`
      );
      if (
        !config.aiTradingNotifyFillCloseOnly &&
        config.telegram.chatIdDerivatives &&
        config.telegram.chatIdDerivatives !== config.telegram.chatId
      ) {
        await sendDerivativesMessage(`🔮 <b>VN30F Derivatives Engine đã kết nối!</b> (${startupTime})`);
      }
    } catch (e) {
      console.error('⚠️ Lỗi gửi thông báo khởi động:', e.message);
    }
  }

  // ─── 1. PRE-MARKET CACHE (08:02), CHIẾN LƯỢC 3 TẦNG ĐẦU NGÀY (08:10) & EOD RECONCILE (15:05) ─────────
  const preMarketCron = STOCK_HUNTER_CONFIG.triTierMorning?.preMarketRefreshCron || '2 8 * * 1-5';
  cron.schedule(preMarketCron, async () => {
    if (!isCurrentInstanceActive() || !isWeekday()) return;
    if (isDuplicate('shPreMarketCache')) return;
    try {
      await refreshPreMarketCache(true);
      jobLastSuccess['shPreMarketCache'] = Date.now();
    } catch (err) {
      jobLastError['shPreMarketCache'] = { time: Date.now(), message: err.message };
      console.error('❌ [StockHunter 08:02 Cache]:', err.message);
    }
  }, { scheduled: true, timezone: config.timezone });

  const morningTriTierCron = STOCK_HUNTER_CONFIG.triTierMorning?.morningReportCron || '10 8 * * 1-5';
  cron.schedule(morningTriTierCron, async () => {
    if (!isCurrentInstanceActive() || !isWeekday()) return;
    if (STOCK_HUNTER_CONFIG.triTierMorning?.enabled === false) return;
    if (isDuplicate('shMorningV61_0810')) return;
    console.log('\n🌅 [StockHunter V6.1 08:10] Xuất & khóa bản sáng TPlus_AM V6.1...');
    try {
      if (STOCK_HUNTER_CONFIG.v61?.enabled !== false) {
        await runV61MorningPlanJob({ sendTelegram: true });
      } else {
        await runMorningStockStrategyReport({ label: '08:10 SÁNG', sendTelegram: true });
      }
      jobLastSuccess['shMorningV61_0810'] = Date.now();
    } catch (err) {
      jobLastError['shMorningV61_0810'] = { time: Date.now(), message: err.message };
      console.error('❌ [StockHunter V6.1 08:10]:', err.message);
    }
  }, { scheduled: true, timezone: config.timezone });

  cron.schedule('5 15 * * 1-5', async () => {
    if (!isCurrentInstanceActive() || !isWeekday()) return;
    if (isDuplicate('shEodReconcile')) return;
    try {
      await refreshPreMarketCache(true);
      await runStockHunterScan({ label: '15:05 EOD', isMainReport: false, sendTelegram: false });
      jobLastSuccess['shEodReconcile'] = Date.now();
    } catch (err) {
      jobLastError['shEodReconcile'] = { time: Date.now(), message: err.message };
      console.error('❌ [StockHunter 15:05 EOD]:', err.message);
    }
  }, { scheduled: true, timezone: config.timezone });

  const v61AfterMarketCron = STOCK_HUNTER_CONFIG.v61?.afterMarketCron || '10 15 * * 1-5';
  cron.schedule(v61AfterMarketCron, async () => {
    if (!isCurrentInstanceActive() || !isWeekday()) return;
    if (STOCK_HUNTER_CONFIG.v61?.enabled === false) return;
    if (isDuplicate('shV61AfterMarket1510')) return;
    console.log('\n🌙 [StockHunter V6.1 15:10] Đối soát Sổ V1 + TOP 1 DAILY V6 + Backtest hôm nay...');
    try {
      await runV61AfterMarketJob({ sendTelegram: true });
      jobLastSuccess['shV61AfterMarket1510'] = Date.now();
    } catch (err) {
      jobLastError['shV61AfterMarket1510'] = { time: Date.now(), message: err.message };
      console.error('❌ [StockHunter V6.1 15:10]:', err.message);
    }
  }, { scheduled: true, timezone: config.timezone });

  // ─── 2. LỊCH QUÉT 15 PHÚT, 6 BÁO CÁO CHÍNH & RADAR SỚM MA9 (V4.0) ──
  // 09:30 (Morning Pulse No-Chase) | 11:30 | 13:30 (T+2.5 Check) | 14:00 & 14:20 (Giờ vàng trước ATC) | 14:50 (EOD)
  // Radar sớm MA9: 10:30 | 13:45 | 14:10
  const stockHunterSlots = [
    { cron: '30 9 * * 1-5',  label: '09:30', main: true,  earlyRadar: false, eod: false },
    { cron: '45 9 * * 1-5',  label: '09:45', main: false, earlyRadar: false, eod: false },
    { cron: '0 10 * * 1-5',  label: '10:00', main: false, earlyRadar: false, eod: false },
    { cron: '15 10 * * 1-5', label: '10:15', main: false, earlyRadar: false, eod: false },
    { cron: '30 10 * * 1-5', label: '10:30', main: false, earlyRadar: true,  eod: false },
    { cron: '45 10 * * 1-5', label: '10:45', main: false, earlyRadar: false, eod: false },
    { cron: '0 11 * * 1-5',  label: '11:00', main: false, earlyRadar: false, eod: false },
    { cron: '15 11 * * 1-5', label: '11:15', main: false, earlyRadar: false, eod: false },
    { cron: '30 11 * * 1-5', label: '11:30', main: true,  earlyRadar: false, eod: false },
    { cron: '15 13 * * 1-5', label: '13:15', main: false, earlyRadar: false, eod: false },
    { cron: '30 13 * * 1-5', label: '13:30', main: true,  earlyRadar: false, eod: false },
    { cron: '45 13 * * 1-5', label: '13:45', main: false, earlyRadar: true,  eod: false },
    { cron: '0 14 * * 1-5',  label: '14:00', main: true,  earlyRadar: false, eod: false },
    { cron: '10 14 * * 1-5', label: '14:10', main: false, earlyRadar: true,  eod: false },
    { cron: '15 14 * * 1-5', label: '14:15', main: false, earlyRadar: false, eod: false },
    { cron: '20 14 * * 1-5', label: '14:20', main: true,  earlyRadar: false, eod: false },
    { cron: '50 14 * * 1-5', label: '14:50', main: true,  earlyRadar: false, eod: true  },
  ];

  for (const slot of stockHunterSlots) {
    cron.schedule(slot.cron, async () => {
      if (!isCurrentInstanceActive() || !isWeekday()) return;
      const key = `shScan_${slot.label}`;
      if (isDuplicate(key)) return;
      console.log(`\n📊 [StockHunter V4.0 ${slot.label}] Bắt đầu quét...`);
      try {
        await runStockHunterScan({
          label: slot.label,
          isMainReport: slot.main,
          isEarlyRadarSlot: slot.earlyRadar,
          isEodReport: slot.eod,
          sendTelegram: true,
        });
        jobLastSuccess[key] = Date.now();
      } catch (err) {
        jobLastError[key] = { time: Date.now(), message: err.message };
        console.error(`❌ [StockHunter ${slot.label}]:`, err.message);
      }
    }, { scheduled: true, timezone: config.timezone });
  }

  // ─── 2B. V5.2 INTRADAY SHOCK (3p) & 24/7 GLOBAL+VN BREAKING NEWS RADAR (90s) ──
  cron.schedule('*/3 9-14 * * 1-5', async () => {
    if (!isCurrentInstanceActive() || !isWeekday()) return;
    try {
      await runIntradayShockCheck({ sendTelegram: true });
      jobLastSuccess['shShock3m'] = Date.now();
    } catch (err) {
      jobLastError['shShock3m'] = { time: Date.now(), message: err.message };
    }
  }, { scheduled: true, timezone: config.timezone });

  // Thu thập Tin Tức Thế Giới + VN 24/24 LƯU NGẦM vào hệ thống (KHÔNG bắn lẻ tẻ từng phút)
  // Chỉ bắn 2 bản tin tổng hợp AI Agent + CP liên quan + Backtest hằng ngày lúc 07:55 sáng & 20:00 tối, sau đó tự dọn cache >24h!
  const newsPollSeconds = Math.max(30, STOCK_HUNTER_CONFIG.proactive.newsPollSeconds || 120);
  const silentCollectOnly = STOCK_HUNTER_CONFIG.notifications.newsSilentCollectOnly !== false;
  const runBreakingNews247 = async () => {
    if (!isCurrentInstanceActive()) return;
    try {
      await runNewsCatalystPoll({ sendTelegram: !silentCollectOnly });
      jobLastSuccess['shNews247'] = Date.now();
    } catch (err) {
      jobLastError['shNews247'] = { time: Date.now(), message: err.message };
      console.error('⚠️ [NewsRadar 24/7]:', err.message);
    }
  };
  setTimeout(runBreakingNews247, 12 * 1000);
  newsRadarTimer = setInterval(runBreakingNews247, newsPollSeconds * 1000);
  console.log(`📰 [NewsRadar 24/7] Thu thập ngầm 24/24 (mỗi ${newsPollSeconds}s, silent=${silentCollectOnly}) -> AI Digest: 07:55 & 20:00 (auto-clean >24h)`);

  // ─── 2C. AI AGENT TỔNG HỢP TIN TỨC + CP LIÊN QUAN + BACKTEST (07:55 SÁNG & 20:00 TỐI) ──
  cron.schedule(config.cronNewsDigestMorning, async () => {
    if (!isCurrentInstanceActive()) return;
    if (isDuplicate('shNewsDigestMorning')) return;
    try {
      await runScheduledNewsDigest({ slotType: 'MORNING', sendTelegram: true, useAI: true });
      jobLastSuccess['shNewsDigestMorning'] = Date.now();
    } catch (err) {
      jobLastError['shNewsDigestMorning'] = { time: Date.now(), message: err.message };
      console.error('❌ [NewsDigest 07:55]:', err.message);
    }
  }, { scheduled: true, timezone: config.timezone });

  cron.schedule(config.cronNewsDigestEvening, async () => {
    if (!isCurrentInstanceActive()) return;
    if (isDuplicate('shNewsDigestEvening')) return;
    try {
      await runScheduledNewsDigest({ slotType: 'EVENING', sendTelegram: true, useAI: true });
      jobLastSuccess['shNewsDigestEvening'] = Date.now();
    } catch (err) {
      jobLastError['shNewsDigestEvening'] = { time: Date.now(), message: err.message };
      console.error('❌ [NewsDigest 20:00]:', err.message);
    }
  }, { scheduled: true, timezone: config.timezone });

  // ─── 3. FAST POSITION GUARDIAN (45s/lần trong phiên) ────────
  guardianTimer = setInterval(async () => {
    if (!isCurrentInstanceActive() || !isWeekday()) return;
    try {
      await runFastPositionGuardian();
    } catch (e) {
      console.error('⚠️ [FastGuardian]:', e.message);
    }
  }, 45 * 1000);

  // ─── 4. TTCK QUỐC TẾ + VÀNG (08:00 MỖI NGÀY) ─────────────────
  cron.schedule(config.cronGlobalSchedule, runDailyGlobalSummaryJob, {
    scheduled: true,
    timezone: config.timezone,
  });

  // ─── 4B. VN30F MORNING ANALYST V2.0 (08:05 SÁNG T2–T6) ──────
  cron.schedule(config.cronMorningPlanSchedule, async () => {
    if (!isCurrentInstanceActive() || !isWeekday()) return;
    if (!require('./stock_hunter/core/calendar').isTradingDay()) return;
    if (isDuplicate('vn30fMorningPlanV2')) return;
    try {
      await runMorningAnalystV2Job({ sendTelegram: true });
      jobLastSuccess['vn30fMorningPlanV2'] = Date.now();
    } catch (err) {
      jobLastError['vn30fMorningPlanV2'] = { time: Date.now(), message: err.message };
      console.error('❌ [MorningAnalystV2 08:05]:', err.message);
    }
  }, {
    scheduled: true,
    timezone: config.timezone,
  });

  // ─── 5. INTERACTIVE TELEGRAM BOT SYNC ────────────────────────
  let lastActiveState = null;
  function syncActiveState() {
    const active = isCurrentInstanceActive();
    if (active === lastActiveState) return;
    lastActiveState = active;
    if (config.enableInteractiveBot) {
      if (active) startBotHandler();
      else stopBotHandler();
    }
  }
  syncActiveState();
  setInterval(syncActiveState, 5 * 60 * 1000);

  // ─── 6. DERIVATIVES VN30F ENGINE (V11.2 AI TRADING + KNOWLEDGE BRIDGE) ──
  // Gộp toàn bộ nguồn dữ liệu PS (OI, Evening Plan, Radar Fibo, Flow) vào ExperienceLedger & KnowledgeStore, không bắn noti group PS
  const knowledgeBridge = initMarketKnowledgeBridge();
  const { getDayManager, syncStateFromOms } = require('./derivatives/volumeScalper');
  getDayManager().learningBridge = knowledgeBridge;
  startVolumeScalper();
  startDerivativeAlerts();

  // Nếu bot khởi động/wake-up trong khung giờ giao dịch (08:45-14:45), tự đối soát Entrade ngay
  if (config.entradeDemoEnabled && isCurrentInstanceActive() && isWeekday() && require('./stock_hunter/core/calendar').isTradingDay()) {
    const vnBoot = new Date(new Date().toLocaleString('en-US', { timeZone: config.timezone }));
    const bootMin = vnBoot.getHours() * 60 + vnBoot.getMinutes();
    if (bootMin >= 8 * 60 + 45 && bootMin <= 14 * 60 + 45) {
      Promise.resolve()
        .then(() => getDayManager().startMorningRoutine({ force: false }))
        .then(() => syncStateFromOms())
        .catch((err) => console.error('🌅 [Entrade Boot Reconcile] Lỗi:', err.message));
    }
  }

  // Đối soát sớm ngay từ 08:45 đầu phiên ATO để giám sát toàn thời gian 08:45 -> hết phiên 14:45
  cron.schedule('45 8 * * 1-5', async () => {
    if (!config.entradeDemoEnabled || !isCurrentInstanceActive() || !isWeekday()) return;
    if (!require('./stock_hunter/core/calendar').isTradingDay()) return;
    try {
      const { getDayManager, syncStateFromOms } = require('./derivatives/volumeScalper');
      await getDayManager().startMorningRoutine({ force: false });
      syncStateFromOms();
    } catch (err) {
      console.error('🌅 [Entrade Demo 08:45 ATO] Lỗi:', err.message);
    }
  }, { scheduled: true, timezone: config.timezone });

  cron.schedule('59 8 * * 1-5', async () => {
    if (!config.entradeDemoEnabled || !isCurrentInstanceActive() || !isWeekday()) return;
    if (!require('./stock_hunter/core/calendar').isTradingDay()) return;
    try {
      const { getDayManager, syncStateFromOms } = require('./derivatives/volumeScalper');
      await getDayManager().startMorningRoutine({ force: false });
      syncStateFromOms();
    } catch (err) {
      console.error('🌅 [Entrade Demo 08:59] Lỗi:', err.message);
    }
  }, { scheduled: true, timezone: config.timezone });

  // 11:23 Pre-Lunch Shield (V16 Apex Sniper): Không bao giờ giữ 5 HĐ lửng lơ / chưa chốt TP1 qua giờ nghỉ trưa 11:30–13:00
  cron.schedule('23 11 * * 1-5', async () => {
    if (!isCurrentInstanceActive() || !isWeekday()) return;
    if (!require('./stock_hunter/core/calendar').isTradingDay()) return;
    try {
      const { runV16PreLunchShieldCheck, syncStateFromOms } = require('./derivatives/volumeScalper');
      const res = await runV16PreLunchShieldCheck();
      syncStateFromOms();
      jobLastSuccess['v16PreLunchShield1123'] = Date.now();
      if (res?.action && res.action !== 'NONE') {
        console.log(`🛡️ [V16 11:23 Pre-Lunch Shield] Action=${res.action}`);
      }
    } catch (err) {
      jobLastError['v16PreLunchShield1123'] = { time: Date.now(), message: err.message };
      console.error('🛡️ [V16 11:23 Pre-Lunch Shield] Lỗi:', err.message);
    }
  }, { scheduled: true, timezone: config.timezone });

  // 12:55 Midday Macro Re-Anchor (V16 Apex Sniper): Quét tin tức 11:20–12:55 & xóa độ trễ 10 phút mở cửa chiều 13:00
  cron.schedule('55 12 * * 1-5', async () => {
    if (!isCurrentInstanceActive() || !isWeekday()) return;
    if (!require('./stock_hunter/core/calendar').isTradingDay()) return;
    try {
      const { runV16MiddayMacroReAnchor } = require('./derivatives/volumeScalper');
      const res = await runV16MiddayMacroReAnchor();
      jobLastSuccess['v16MiddayReAnchor1255'] = Date.now();
      console.log(`🧭 [V16 12:55 Midday Macro Re-Anchor] Shock=${res?.shock?.state || 'NEUTRAL'} | Override=${Boolean(res?.dominanceOverridden)}`);
    } catch (err) {
      jobLastError['v16MiddayReAnchor1255'] = { time: Date.now(), message: err.message };
      console.error('🧭 [V16 12:55 Midday Re-Anchor] Lỗi:', err.message);
    }
  }, { scheduled: true, timezone: config.timezone });

  cron.schedule('28 14 * * 1-5', async () => {
    if (!config.entradeDemoEnabled || !isCurrentInstanceActive() || !isWeekday()) return;
    if (!require('./stock_hunter/core/calendar').isTradingDay()) return;
    try {
      const { getDayManager, syncStateFromOms, flushV14ShadowDigest } = require('./derivatives/volumeScalper');
      const dataFetcher = require('./derivatives/dataFetcher');
      const latest = await dataFetcher.fetchRealtimeFuturesPrice().catch(() => null);
      await getDayManager().endOfDayReport(latest?.price || null);
      syncStateFromOms();
      await flushV14ShadowDigest().catch((e) => console.warn('⚠️ [14:28 V14 Shadow Flush]:', e.message));
    } catch (err) {
      jobLastError['entradeEod1428'] = { time: Date.now(), message: err.message };
      console.error('🏁 [Entrade Demo 14:28] Lỗi:', err.message);
    }
  }, { scheduled: true, timezone: config.timezone });

  // ─── 6A. VN30F TỰ KIỂM ĐIỂM CUỐI PHIÊN (14:46) & AI HỌC BACKTEST BIỂU ĐỒ MỖI TỐI (22:15) ──
  // Chạy NGẦM (không spam nhóm AI Trading Demo). Xem báo cáo qua /tudanhgia, /hocps, /backtestf1.
  cron.schedule('46 14 * * 1-5', async () => {
    if (!isCurrentInstanceActive() || !isWeekday()) return;
    if (!require('./stock_hunter/core/calendar').isTradingDay()) return;
    if (isDuplicate('vn30fEodSelfAudit1446')) return;
    try {
      const scalper = require('./derivatives/volumeScalper');
      const { runLiveEodSelfEvaluation } = require('./derivatives/learning/dailySelfEvaluator');
      const audit = await runLiveEodSelfEvaluation({
        dayManager: scalper.getDayManager(),
        scalperDiagnostics: scalper.getDiagnostics(),
        persist: true,
        syncSheet: true,
      });
      jobLastSuccess['vn30fEodSelfAudit1446'] = Date.now();
      console.log(`🧠 [VN30F Self-Audit 14:46] ${audit.sessionDate}: ${audit.totalTrades} lệnh | ${audit.totalNetPts}đ | Quét oan: ${audit.stopHuntVictimCount}`);
    } catch (err) {
      jobLastError['vn30fEodSelfAudit1446'] = { time: Date.now(), message: err.message };
      console.error('❌ [VN30F Self-Audit 14:46]:', err.message);
    }
  }, { scheduled: true, timezone: config.timezone });

  cron.schedule('15 22 * * *', async () => {
    if (!isCurrentInstanceActive()) return;
    if (isDuplicate('vn30fNightlyLearn2215')) return;
    try {
      const scalper = require('./derivatives/volumeScalper');
      const { runNightlyChartLearning, formatCompactDailyBacktestReport } = require('./derivatives/learning/dailySelfEvaluator');
      const res = await runNightlyChartLearning({
        fromContractStart: true,
        days: 15,
        dayManager: scalper.getDayManager(),
        scalperDiagnostics: scalper.getDiagnostics(),
        persist: true,
        syncSheet: true,
      });
      jobLastSuccess['vn30fNightlyLearn2215'] = Date.now();
      const bt = res.memoryRecord?.backtestSummary;
      // Bắn 1 bản tin ngắn gọn tổng hợp backtest cuối ngày (chỉ ngày giao dịch) lên Telegram AI Trading Demo
      if (config.vn30fNightlyBacktestReport !== false && require('./stock_hunter/core/calendar').isTradingDay()) {
        const { sendTradingDemoMessage } = require('./telegramService');
        await sendTradingDemoMessage(formatCompactDailyBacktestReport(res)).catch((e) => console.warn('⚠️ [Nightly Report Tele]:', e.message));
      }
      console.log(`🌙 [VN30F Nightly Learn 22:15] ${res.memoryRecord?.contractStartDate} -> ${res.memoryRecord?.latestSessionDate} | ${bt?.totalTrades ?? 0} lệnh | ${bt?.totalNetPts ?? 0}đ`);
    } catch (err) {
      jobLastError['vn30fNightlyLearn2215'] = { time: Date.now(), message: err.message };
      console.error('❌ [VN30F Nightly Learn 22:15]:', err.message);
    }
  }, { scheduled: true, timezone: config.timezone });

  // ─── 6B. SELF-HEALING WATCHDOG (MỖI 5 PHÚT TỪ 08:45 ĐẾN HẾT PHIÊN 14:45 T2–T6) — CHỐNG HỆ THỐNG TỊT NGẦM ──
  let lastWatchdogAlertDate = null;
  cron.schedule('*/5 8-14 * * 1-5', async () => {
    if (!isCurrentInstanceActive() || !isWeekday()) return;
    const calendar = require('./stock_hunter/core/calendar');
    if (!calendar.isTradingDay()) return;
    const vnNow = calendar.toVnComponents(new Date());
    const hhmm = vnNow.hhmm;
    const inMonitoredSession = (hhmm >= 845 && hhmm <= 1130) || (hhmm >= 1300 && hhmm <= 1445);
    if (!inMonitoredSession) return;

    try {
      const scalper = require('./derivatives/volumeScalper');
      const dataFetcher = require('./derivatives/dataFetcher');
      const diag = scalper.getDiagnostics();
      const dm = scalper.getDayManager();

      // 1. Tự hồi sinh timer nếu bị dừng bất ngờ sau 09:00 reset hoặc lỗi ngoại lệ
      if (!diag.timerActive || !diag.fastTimerActive) {
        console.warn('🛠️ [Watchdog] Phát hiện VolumeScalper timer bị ngắt trong giờ phiên -> Tự động khởi động lại ngay!');
        scalper.start();
        scalper.syncStateFromOms();
      }

      // 2. Tự đối soát bù nếu 08:59 chưa hoàn tất hoặc OMS kẹt RECONCILING
      if (config.entradeDemoEnabled && dm) {
        const todayVi = new Date().toLocaleDateString('vi-VN', { timeZone: config.timezone });
        if (dm.lastMorningDate !== todayVi || dm.omsState === 'RECONCILING') {
          await dm.startMorningRoutine({ force: false });
          scalper.syncStateFromOms();
        }
      }

      // 3. Tự dọn cache & ép pollCycle nếu sau 09:20 vẫn chưa đọc được nến 1M nào hoặc luồng poll treo > 180s
      const pollStale = diag.lastPollAgeSec === null || diag.lastPollAgeSec > 180;
      const zeroBarsAfterOpen = hhmm >= 920 && diag.bars1mProcessedToday === 0;
      if (pollStale || zeroBarsAfterOpen) {
        console.warn(`🛠️ [Watchdog] Data/Poll chậm (pollAge=${diag.lastPollAgeSec}s, bars1m=${diag.bars1mProcessedToday}) -> Flush cache & ép pollCycle!`);
        dataFetcher.resetDailyCache();
        await scalper.pollCycle();
        const afterDiag = scalper.getDiagnostics();
        if (hhmm >= 925 && afterDiag.bars1mProcessedToday === 0 && lastWatchdogAlertDate !== vnNow.dateStr && dm) {
          lastWatchdogAlertDate = vnNow.dateStr;
          dm._dispatchNotiNonBlocking(
            `🚨 <b>[WATCHDOG CẢNH BÁO — LUỒNG NẾN VN30F1M ĐANG TRỐNG]</b>\n` +
            `• Thời gian: <b>${vnNow.timeLabel} (${vnNow.dateStr})</b>\n` +
            `• Số nến 1M xử lý: <b>0</b> | Lỗi gần nhất: <code>${afterDiag.lastPollError || 'Không nhận được nến mới từ nguồn VPS/VNDirect/Entrade'}</code>\n` +
            `• Hệ thống đang tiếp tục tự phục hồi mỗi 60s. Gõ <code>/demo</code> để kiểm tra trạng thái.`
          );
        }
      }
      jobLastSuccess['tradingDemoWatchdog'] = Date.now();
    } catch (err) {
      jobLastError['tradingDemoWatchdog'] = { time: Date.now(), message: err.message };
      console.error('⚠️ [TradingDemo Watchdog]:', err.message);
    }
  }, { scheduled: true, timezone: config.timezone });

  cron.schedule('0 9 * * 1-5', () => {
    if (!isCurrentInstanceActive() || !isWeekday()) return;
    try {
      const { syncStateFromOms } = require('./derivatives/volumeScalper');
      resetDerivativesState();
      resetIntradayState();
      startVolumeScalper();
      // Giữ nguyên vị thế cầm qua đêm đã đối soát lúc 08:59 làm lệnh đầu ngày!
      syncStateFromOms();
    } catch (err) { console.error('🔮 [Derivatives Reset] Lỗi:', err.message); }
  }, { scheduled: true, timezone: config.timezone });

  const derivSchedules = [
    { cron: '22 9 * * 1-5', fn: () => runAIDerivativesJob('morning'), key: 'aiDerivMorning' },
    { cron: '22 10 * * 1-5', fn: () => runAIDerivativesJob('midmorning'), key: 'aiDerivMid' },
    { cron: '50 13 * * 1-5', fn: () => runAIDerivativesJob('afternoon'), key: 'aiDerivAfter' },
    { cron: '25 14 * * 1-5', fn: runMarginCutoffJob, key: 'derivMargin1425' },
    { cron: '29 14 * * 1-5', fn: runPreATCJob, key: 'derivPreATC' },
    { cron: '44 14 * * 1-5', fn: runPostATCJob, key: 'derivPostATC' },
    { cron: '47 14 * * 1-5', fn: () => runDerivativesOIJob('afternoon'), key: 'derivOIAfter' },
    { cron: '35 19 * * 1-5', fn: () => runDerivativesOIJob('evening'), key: 'derivOIEve' },
    { cron: '50 19 * * 0-4', fn: runEveningPlanJob, key: 'eveningPlan1950', skipWeekdayCheck: true },
  ];
  for (const job of derivSchedules) {
    cron.schedule(job.cron, async () => {
      if (!isCurrentInstanceActive()) return;
      if (!job.skipWeekdayCheck && !isWeekday()) return;
      if (isDuplicate(job.key)) return;
      try {
        await job.fn();
        jobLastSuccess[job.key] = Date.now();
      } catch (err) {
        jobLastError[job.key] = { time: Date.now(), message: err.message };
      }
    }, { scheduled: true, timezone: config.timezone });
  }

  // Intraday VN30F 5p/lần
  const intradaySlots = [];
  for (let m = 10; m <= 55; m += 5) intradaySlots.push(`${m} 9 * * 1-5`);
  for (let m = 0; m <= 55; m += 5) intradaySlots.push(`${m} 10 * * 1-5`);
  for (let m = 0; m <= 30; m += 5) intradaySlots.push(`${m} 11 * * 1-5`);
  for (let m = 5; m <= 55; m += 5) intradaySlots.push(`${m} 13 * * 1-5`);
  for (let m = 0; m <= 20; m += 5) intradaySlots.push(`${m} 14 * * 1-5`);

  for (const expr of intradaySlots) {
    cron.schedule(expr, async () => {
      if (!isCurrentInstanceActive() || !isWeekday()) return;
      try {
        await runIntradaySignalJob({ dryRun: Boolean(config.aiTradingNotifyFillCloseOnly) });
      } catch (e) { /* ignore */ }
    }, { scheduled: true, timezone: config.timezone });
  }

  // ─── 7. HTTP HEALTH SERVER ───────────────────────────────────
  const PORT = process.env.PORT || 3000;
  const server = http.createServer((req, res) => {
    const uptime = Math.floor((Date.now() - startedAt.getTime()) / 1000);
    if (req.url === '/health') {
      let entradeDemo = null;
      let scalperRuntime = null;
      try {
        const scalperMod = require('./derivatives/volumeScalper');
        scalperRuntime = typeof scalperMod.getDiagnostics === 'function' ? scalperMod.getDiagnostics() : null;
        const dm = getDayManager();
        const activePos = dm?.activePosition || null;
        entradeDemo = {
          omsState: dm?.omsState || null,
          isHalted: Boolean(dm?.isHalted),
          haltReason: dm?.haltReason || null,
          defaultContracts: dm?.defaultContracts || null,
          dailyOpenedCount: dm?.dailyOpenedCount ?? 0,
          closedTradesToday: Array.isArray(dm?.closedTrades) ? dm.closedTrades.length : 0,
          entryRejectCountToday: dm?.entryRejectCountToday ?? 0,
          lastEntryRejectReason: dm?.lastEntryRejectReason || null,
          lastMorningDate: dm?.lastMorningDate || null,
          lastMorningError: dm?.lastMorningError || null,
          lastCloseError: dm?.lastCloseError || null,
          investorIdResolved: Number.isSafeInteger(dm?.client?.investorId),
          activePosition: activePos ? {
            contractId: activePos.contractId || null,
            side: activePos.side || null,
            confirmedQty: Number(activePos.confirmedQty || activePos.qty || 0),
            avgEntryPrice: activePos.avgEntryPrice ?? activePos.entryPrice ?? null,
            hardStop: activePos.hardStop ?? activePos.slPrice ?? null,
            tp1: activePos.tp1 ?? null,
            tp2: activePos.tp2 ?? null,
            tp3: activePos.tp3 ?? null,
            tp1Hit: Boolean(activePos.tp1Hit),
            tp2Hit: Boolean(activePos.tp2Hit),
          } : null,
        };
      } catch (e) {
        entradeDemo = { error: e.message };
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        revision: process.env.RENDER_GIT_COMMIT || null,
        bot: `AI Stock Hunter T+ v${STOCK_HUNTER_CONFIG.schemaVersion} & VN30F V16 Apex Sniper`,
        mode: STOCK_HUNTER_CONFIG.mode,
        v11ExecutionMode: config.executionMode,
        entradeDemoEnabled: config.entradeDemoEnabled,
        aiTradingNotifyFillCloseOnly: config.aiTradingNotifyFillCloseOnly,
        disablePsGroupNotifications: config.telegram.disablePsGroupNotifications,
        entradeDemo,
        scalperRuntime,
        v16Sniper: scalperRuntime?.v16Status || null,
        breakingNews247: vnNewsRadarService.getNewsRadarStats(),
        v112Knowledge: getMarketKnowledgeBridge().getHealthSummary(),
        active: isCurrentInstanceActive(),
        uptimeSeconds: uptime,
        universeSize: SEED_INSTRUMENTS.length,
        lastSuccessCount: Object.keys(jobLastSuccess).length,
        lastErrorCount: Object.keys(jobLastError).length,
        recentJobErrors: jobLastError,
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<h3>VN Stock Bot — AI Stock Hunter T+ v${STOCK_HUNTER_CONFIG.schemaVersion}</h3><p>Mode: ${STOCK_HUNTER_CONFIG.mode} | Uptime: ${uptime}s</p>`);
  });

  // ─── 8. KEEP-ALIVE 24/24 (Chống Render Free Tier ngủ đông sau 15p) ──
  const explicitRenderUrl = process.env.RENDER_EXTERNAL_URL || process.env.RENDER_SERVICE_URL || process.env.PING_URL || '';
  const RENDER_URL = explicitRenderUrl || 'https://stock-al-2wki.onrender.com';
  const pingUrl = `${RENDER_URL.replace(/\/+$/, '')}/health`;
  if (process.env.RENDER || process.env.NODE_ENV === 'production' || explicitRenderUrl) {
    if (!explicitRenderUrl) {
      console.warn('⚠️ [Keep-Alive] Chưa có RENDER_EXTERNAL_URL / PING_URL! Đang fallback về https://stock-al-2wki.onrender.com/health');
    }
    const axios = require('axios');
    setInterval(() => {
      axios.get(pingUrl, { timeout: 15000 }).then((res) => {
        console.log(`🏓 Keep-alive 24/24: ${res.status} OK (${new Date().toLocaleTimeString('vi-VN', { timeZone: config.timezone })})`);
      }).catch((err) => {
        console.log(`🏓 Keep-alive ping failed (${pingUrl}): ${err.message}`);
      });
    }, 4 * 60 * 1000);
    console.log(`🏓 Keep-alive 24/24 active: ${pingUrl} (mỗi 4 phút)`);
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 Health server listening on port ${PORT}`);
    // ─── 9. BẮN NOTI BUILD & DEPLOY RENDER THÀNH CÔNG SANG AI TRADING DEMO ──
    setTimeout(() => {
      sendRenderDeploySuccessNotification({
        dayManager: getDayManager(),
        pingUrl,
        hasExplicitPingUrl: Boolean(explicitRenderUrl),
      }).catch((err) => console.warn('⚠️ [Deploy Noti]:', err.message));
    }, 1500);
  });
}

process.on('unhandledRejection', (reason) => {
  console.error('💥 Unhandled rejection (prevented crash):', reason);
});

process.on('uncaughtException', (err) => {
  console.error('💥 Uncaught exception (prevented crash):', err?.stack || err?.message || err);
});

function shutdown() {
  if (guardianTimer) clearInterval(guardianTimer);
  if (newsRadarTimer) clearInterval(newsRadarTimer);
  stopBotHandler();
  stopVolumeScalper();
  stopDerivativeAlerts();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch((err) => {
  console.error('💥 Fatal startup error:', err);
  process.exit(1);
});
