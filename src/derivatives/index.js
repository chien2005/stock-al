/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║   🔮 VN30F v7.0 — Senior Trader AI Agent Orchestrator         ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  Senior Prop Trader AI + Volume Scalper + Market Context      ║
 * ║  • Volume Scalper v6.0: Trap Shield + VSA + Pro Notifier      ║
 * ║  • Market Context: 6 Khung Giờ Vàng + Basis + Supply/Demand   ║
 * ║  • Trade Decision: Confidence Scoring % + Entry/SL/TP Plans   ║
 * ║  • AI Strategic Forecast: Phán quyết 3 phiên/ngày dứt khoát  ║
 * ║  • OI Tracker: Pre-ATC, Post-ATC, Evening report              ║
 * ║  • Evening Plan v7.0: Chiến lược phiên tiếp theo (19h50)     ║
 * ║  • Intraday Signal v7.0: 15p/noti realtime trong phiên       ║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const { config, isCurrentInstanceActive } = require('../config');
const { sendDerivativesMessage } = require('../telegramService');

// ─── ENGINES ─────────────────────────────────────────────────
const dataFetcher = require('./dataFetcher');
const oiTracker = require('./oiTracker');
const volumeScalper = require('./volumeScalper');
const tapeAccelerationEngine = require('./tapeAccelerationEngine');
const eveningPlanEngine = require('./eveningPlanEngine');
const morningAnalystV2Service = require('./morningAnalystV2Service');
const intradaySignalEngine = require('./intradaySignalEngine');
const pillarMonitor = require('./pillarMonitor');
const dominanceClassifier = require('./dominanceClassifier');
const predictiveEntry = require('./predictiveEntry');

// ─── AI DERIVATIVES JOB ─────────────────────────────────────
async function runAIDerivativesJob(session) {
  if (!isCurrentInstanceActive()) return;

  const sessionLabels = {
    'morning': 'SÁNG (9h22)',
    'midmorning': 'GIỮA SÁNG (10h22)',
    'afternoon': 'CHIỀU (13h50)',
  };
  const sessionLabel = sessionLabels[session] || session;

  console.log('\n' + '═'.repeat(55));
  console.log(`🤖 AI DERIVATIVES ANALYSIS v5.0 — ${sessionLabel}`);
  console.log('═'.repeat(55));

  try {
    const apiKey = config.geminiAI4.apiKey || config.geminiAI1.apiKey;
    if (!apiKey) {
      console.log('   ⚠️ Không có API key cho AI');
      return;
    }

    // Fetch data cần thiết
    const [rawIntraday, oiData, futuresPrice, vn30Price, vnindexPrice] = await Promise.all([
      dataFetcher.fetchIntraday1m('VN30F1M'),
      dataFetcher.fetchDerivativesOIData(),
      dataFetcher.fetchRealtimeFuturesPrice(),
      dataFetcher.fetchRealtimeVN30Price(),
      dataFetcher.fetchRealtimeVNINDEXPrice(),
    ]);

    const f1mPrice = (futuresPrice && futuresPrice.isTradable !== false && Number.isFinite(futuresPrice.price))
      ? futuresPrice.price
      : ((futuresPrice && Number.isFinite(futuresPrice.price)) ? futuresPrice.price : null);
    const vn30PriceVal = (vn30Price && Number.isFinite(vn30Price.price)) ? vn30Price.price : null;
    const vnindexVal = (vnindexPrice && Number.isFinite(vnindexPrice.price)) ? vnindexPrice.price : null;
    const dataQualityTag = futuresPrice?.qualityState || (futuresPrice?.isTradable ? 'FRESH_ESTIMATED' : 'DEGRADED');

    // Volume Scalper state (advisory projection)
    const scalperState = volumeScalper.getState();
    const posInfo = scalperState.position !== 'NONE'
      ? `${scalperState.position} @ ${scalperState.entryPrice} (Entry: ${scalperState.entryTime})`
      : 'NONE (Đứng ngoài)';

    const last10Candles = scalperState.processedCandles.slice(-10);
    const candleSummary = last10Candles.map(c =>
      `${c.time}: ${c.isGreen ? '🟢' : '🔴'} Vol:${c.volume} O:${c.open.toFixed(1)} C:${c.close.toFixed(1)}`
    ).join('\n');

    const marketContext = require('./marketContext');
    const context = marketContext.buildMarketContext(f1mPrice, vn30PriceVal, oiData);
    const contextSummary = marketContext.buildContextSummary(context);

    const { GoogleGenerativeAI } = require('@google/generative-ai');
    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({ model: 'gemini-flash-latest' });

    const oiSummary = oiData
      ? `OI ${oiData.totalOI?.toLocaleString() || 'N/A'} | Vol ${oiData.totalVolume?.toLocaleString() || 'N/A'} | NN Mua ${oiData.foreignBuy?.toLocaleString() ?? 'N/A'} / Bán ${oiData.foreignSell?.toLocaleString() ?? 'N/A'}`
      : 'N/A';

    const prompt = `Tóm tắt bối cảnh VN30F1M (${dataFetcher.vnNow()} | DQ: ${dataQualityTag}):

GIÁ QUAN SÁT: F1M ${f1mPrice ?? 'N/A'} | VN30 ${vn30PriceVal ?? 'N/A'} | VNINDEX ${vnindexVal ?? 'N/A'} | Basis ${context?.basis ? `${context.basis.basis >= 0 ? '+' : ''}${context.basis.basis}đ` : 'N/A'}
BỐI CẢNH: ${contextSummary || 'N/A'}
DÒNG TIỀN: ${oiSummary}
10 NẾN 1P ĐÃ ĐÓNG:
${candleSummary || 'N/A'}

YÊU CẦU (chỉ diễn giải số liệu đã cung cấp, tuyệt đối KHÔNG tự bịa giá, KHÔNG bịa xác suất %, KHÔNG ép SL cố định 2.5-3đ):
1. Xu hướng & kịch bản tham khảo: WATCH LONG / WATCH SHORT / ĐỨNG NGOÀI (nêu điều kiện xác nhận)
2. Vùng chờ phản ứng, mốc vô hiệu cấu trúc (structural invalidation) & vùng cản mục tiêu theo dữ liệu trên
3. Điều kiện đứng ngoài (NO_TRADE) nếu room hẹp hoặc dữ liệu suy giảm
Định dạng HTML Telegram (<b>, <i>, bullet), tối đa 600 ký tự. Báo cáo tham khảo, không phải lệnh thực thi.`;

    const result = await model.generateContent(prompt);
    let aiText = result.response.text().replace(/```html/gi, '').replace(/```/g, '').trim();

    let msg = `🤖 <b>BÁO CÁO THAM KHẢO ${sessionLabel}</b> (${dataFetcher.vnNow()} | DQ: ${dataQualityTag})\n`;
    msg += `${aiText}\n`;
    msg += `<i>Lưu ý: Báo cáo chỉ tóm tắt dữ liệu quan sát; thực thi phụ thuộc trigger & RiskGate.</i>`;

    await sendDerivativesMessage(msg, { skipOrderFlow: true });
    console.log(`   ✅ AI Derivatives [${session}] hoàn thành`);
  } catch (err) {
    console.error(`   ❌ AI Derivatives [${session}] lỗi:`, err.message);
  }
}

// ─── DERIVATIVES OI & TAY TO JOB ─────────────────────────────
async function runDerivativesOIJob(session = 'evening') {
  if (!isCurrentInstanceActive()) return;

  console.log('\n' + '═'.repeat(55));
  console.log(`📊 DERIVATIVES OI & TAY TO v5.0 — ${session}`);
  console.log('═'.repeat(55));

  try {
    const msg = await oiTracker.buildOIEveningNotificationAsync(session);
    await sendDerivativesMessage(msg);
    console.log(`   ✅ Derivatives OI [${session}] hoàn thành`);
    return true;
  } catch (e) {
    console.error(`   ❌ Derivatives OI [${session}] lỗi:`, e.message);
    return false;
  }
}

// ─── DERIVATIVES MARGIN CUTOFF JOB (14h25 T2-T6) ─────────────
async function runMarginCutoffJob() {
  if (!isCurrentInstanceActive()) return;

  console.log('\n' + '═'.repeat(55));
  console.log('⚡ DERIVATIVES MARGIN CUTOFF & SMART MONEY — 14h25');
  console.log('═'.repeat(55));

  try {
    const msg = await oiTracker.buildMarginCutoffNotificationAsync();
    await sendDerivativesMessage(msg);
    console.log('   ✅ Derivatives Margin Cutoff [14h25] hoàn thành');
    return true;
  } catch (e) {
    console.error('   ❌ Derivatives Margin Cutoff [14h25] lỗi:', e.message);
    return false;
  }
}

// ─── DERIVATIVES PRE-ATC JOB (14h29 T2-T6) ───────────────────
async function runPreATCJob() {
  if (!isCurrentInstanceActive()) return;

  console.log('\n' + '═'.repeat(55));
  console.log('⚡ DERIVATIVES PRE-ATC v5.0 — 14h29');
  console.log('═'.repeat(55));

  try {
    const msg = await oiTracker.buildPreATCNotificationAsync();
    await sendDerivativesMessage(msg);
    console.log('   ✅ Derivatives Pre-ATC [14h29] hoàn thành');
    return true;
  } catch (e) {
    console.error('   ❌ Derivatives Pre-ATC [14h29] lỗi:', e.message);
    return false;
  }
}

// ─── DERIVATIVES POST-ATC / OVERNIGHT JOB (14h44 T2-T6) ──────
async function runPostATCJob() {
  if (!isCurrentInstanceActive()) return;

  console.log('\n' + '═'.repeat(55));
  console.log('🌙 DERIVATIVES POST-ATC / OVERNIGHT v5.0 — 14h44');
  console.log('═'.repeat(55));

  try {
    const msg = await oiTracker.buildPostATCNotificationAsync();
    await sendDerivativesMessage(msg);
    console.log('   ✅ Derivatives Post-ATC [14h44] hoàn thành');
    return true;
  } catch (e) {
    console.error('   ❌ Derivatives Post-ATC [14h44] lỗi:', e.message);
    return false;
  }
}

// ─── RESET DAILY ─────────────────────────────────────────────
function resetDerivativesState() {
  volumeScalper.reset();
  tapeAccelerationEngine.reset();
  dataFetcher.resetDailyCache();
  intradaySignalEngine.resetIntradayState();
  console.log('   🔄 Derivatives state reset v7.0');
}

// ─── VOLUME SCALPER CONTROLS ─────────────────────────────────
function startVolumeScalper() {
  volumeScalper.start();
}

function stopVolumeScalper() {
  volumeScalper.stop();
}

// ─── MORNING ANALYST V2.0 JOB (08h05 T2-T6) ──────────────────
async function runMorningAnalystV2Job(options = {}) {
  if (!options.force && !isCurrentInstanceActive()) return null;
  return morningAnalystV2Service.runMorningAnalystV2Job(options);
}

// ─── EVENING PLAN JOB (19h50) ────────────────────────────────
async function runEveningPlanJob() {
  if (!isCurrentInstanceActive()) return;
  return eveningPlanEngine.runEveningPlanJob();
}

// ─── INTRADAY SIGNAL JOB (chạy ngầm khi dryRun=true) ──────────────
async function runIntradaySignalJob(options = null) {
  if (!isCurrentInstanceActive()) return;
  return intradaySignalEngine.runIntradaySignal(options);
}

// ─── V10.0 ALERT RUNTIME & PPFE ──────────────────────────────
const { startDerivativeAlerts, stopDerivativeAlerts, getAlertRuntime } = require('./alertRuntime');

// ─── EXPORTS ─────────────────────────────────────────────────
module.exports = {
  // VN30F V10.0 Proactive Price Path Forecast Engine (PPFE)
  startDerivativeAlerts,
  stopDerivativeAlerts,
  getAlertRuntime,
  // Volume Scalper v5.0
  startVolumeScalper,
  stopVolumeScalper,
  resetDerivativesState,
  // AI & OI Jobs (giữ nguyên)
  runAIDerivativesJob,
  runDerivativesOIJob,
  runMarginCutoffJob,
  runPreATCJob,
  runPostATCJob,
  // Morning Analyst V2.0 (08h05 T2-T6)
  runMorningAnalystV2Job,
  // Evening Plan v7.0
  runEveningPlanJob,
  // Intraday Signal v7.0
  runIntradaySignalJob,
  generateAndSendDailyReport: intradaySignalEngine.generateAndSendDailyReport,
  resetIntradayState: intradaySignalEngine.resetIntradayState,
  // Tracker references
  oiTracker,
  buildOIEveningNotification: oiTracker.buildOIEveningNotification,
  buildOIEveningNotificationAsync: oiTracker.buildOIEveningNotificationAsync,
  buildMarginCutoffNotificationAsync: oiTracker.buildMarginCutoffNotificationAsync,
  buildPreATCNotificationAsync: oiTracker.buildPreATCNotificationAsync,
  buildPostATCNotificationAsync: oiTracker.buildPostATCNotificationAsync,
  // Compatibility
  fetchOHLCV: dataFetcher.fetchOHLCV,
  pillarMonitor,
  tapeAccelerationEngine,
  dominanceClassifier,
  predictiveEntry,
  getDayManager: volumeScalper.getDayManager,
  isV16SniperEnabled: volumeScalper.isV16SniperEnabled,
  getV16Engines: volumeScalper.getV16Engines,
  getV16Status: volumeScalper.getV16Status,
  runV16PreLunchShieldCheck: volumeScalper.runV16PreLunchShieldCheck,
  runV16MiddayMacroReAnchor: volumeScalper.runV16MiddayMacroReAnchor,
  getDerivativesState: () => ({
    scalper: volumeScalper.getState(),
    v16Sniper: volumeScalper.getV16Status(),
    intradaySignal: intradaySignalEngine.getState(),
  }),
};
