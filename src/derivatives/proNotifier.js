/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║   📱 VN30F v7.0 — Pro 5-Layer Notification Formatter          ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  Chuẩn phong cách Senior Prop Trader & Playbook VN30F Hybrid: ║
 * ║  3 GIÂY ĐỂ HIỂU HÀNH ĐỘNG CẦN LÀM, KHÔNG LÝ THUYẾT SUÔNG:     ║
 * ║                                                               ║
 * ║  • Header: Khuyến nghị dứt khoát + Tên Setup + Độ tin cậy %  ║
 * ║  • Plan giao dịch: Entry, SL (MTL), TP1 (50%), TP2           ║
 * ║  • 01. Cấu Trúc Thị Trường (Thị trường đang ở đâu?)          ║
 * ║  • 02. Vùng Giá Quan Trọng (Giá đang ở vị trí nào?)          ║
 * ║  • 03. Hành Động Giá & Dòng Tiền (Điều gì đang xảy ra?)       ║
 * ║  • 04. Khối Lượng Tương Đối (Vol đạt hay bẫy thanh khoản?)   ║
 * ║  • 05. Giám Sát 7 Trụ Điều Tiết (Có bẫy kéo trụ ảo không?)   ║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const { formatPillarsForNotification, TRACKED_PILLARS } = require('./pillarMonitor');

// ─── HELPERS ─────────────────────────────────────────────────
function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getVnTimeHHMMSS() {
  const { config } = require('../config');
  const d = new Date(new Date().toLocaleString('en-US', { timeZone: config.timezone }));
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

// ─── 1. ENTRY NOTIFICATION (5-LAYER HYBRID) ──────────────────
/**
 * Notification mở vị thế chuẩn 5 lớp Hybrid Playbook
 */
function formatEntryNotification(params) {
  const {
    candle,
    direction,            // 'LONG' or 'SHORT'
    decision,             // from calculateConfidence()
    plan,                 // from generateTradePlan()
    indicators,
    context,              // from buildMarketContext()
    marketStructureData,  // from marketStructure.buildPriceMap()
    flowData,             // from flowEngine.analyzeFlow()
    pillarAnalysis,       // from pillarMonitor.analyzePillars()
    liquidityInfo,        // from intradaySignalEngine.calculateMarketLiquiditySpeed()
    volRatio,
  } = params;

  const isLong = direction === 'LONG';
  const emoji = isLong ? '🟢' : '🔴';
  const confEmoji = decision.confidence >= 80 ? '🔥' : decision.confidence >= 65 ? '⚡' : '⚠️';
  const setupLabel = decision.setupLabel || (isLong ? 'Xung lực Long' : 'Xung lực Short');
  const modeLabel = plan.liquidityMode === 'SCALP' ? 'SCALP CHỐT NHANH' : 'TREND GỒNG LÃI';

  let msg = '';

  // ─── HEADER ───────────────────────────────────────────────────
  msg += `${emoji} <b>MỞ ${direction} [${setupLabel}]</b> | Tin cậy: <b>${decision.confidence}%</b> ${confEmoji} | <b>${modeLabel}</b>\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━\n`;

  // ─── MỨC GIÁ ──────────────────────────────────────────────────
  msg += `• <b>Entry:</b> <b>${plan.entry.toFixed(1)}</b> | <b>SL:</b> <b>${plan.sl.toFixed(1)}</b> (-${plan.slDistance}đ)\n`;
  msg += `• <b>TP1:</b> <b>${plan.tp1.toFixed(1)}</b> (+${plan.tp1Distance}đ) | <b>TP2:</b> <b>${plan.tp2.toFixed(1)}</b> (+${plan.tp2Distance}đ) | R:R <b>${plan.rr1}/${plan.rr2}</b>\n`;

  // ─── CẤU TRÚC & VÙNG GIÁ ──────────────────────────────────────
  if (marketStructureData) {
    const waveTxt = marketStructureData.waveStructure === 'HIGHER_HIGHS_HIGHER_LOWS'
      ? 'Uptrend 🟢'
      : marketStructureData.waveStructure === 'LOWER_HIGHS_LOWER_LOWS'
      ? 'Downtrend 🔴'
      : 'Sideway 🟡';
    let lvlLine = `• <b>Sóng:</b> ${waveTxt} (${marketStructureData.trendBias || 'NEUTRAL'} ${marketStructureData.trendStrength || 0}%)`;
    if (marketStructureData.vwap) {
      const vwapDiff = candle.close - marketStructureData.vwap;
      lvlLine += ` | <b>VWAP:</b> ${marketStructureData.vwap.toFixed(1)} (${vwapDiff >= 0 ? '+' : ''}${vwapDiff.toFixed(1)}đ)`;
    }
    msg += `${lvlLine}\n`;
    if (marketStructureData.poc) {
      msg += `• <b>VP:</b> POC <b>${marketStructureData.poc.toFixed(1)}</b>${marketStructureData.vah && marketStructureData.val ? ` | VAH ${marketStructureData.vah.toFixed(1)} - VAL ${marketStructureData.val.toFixed(1)}` : ''}\n`;
    }
  } else if (indicators?.ma9_26Analysis) {
    msg += `• <b>MA:</b> ${indicators.ma9_26Analysis.isUptrend ? 'MA9 > MA26 🟢' : 'MA9 < MA26 🔴'} | Giá: <b>${candle.close.toFixed(1)}</b>\n`;
  }

  // ─── NẾN & VOLUME & FLOW ──────────────────────────────────────
  msg += `• <b>Nến ${candle.time}:</b> ${candle.isGreen ? '🟢' : '🔴'} Thân ${candle.body.toFixed(1)}đ (Râu ↑${candle.upperWick.toFixed(1)}đ ↓${candle.lowerWick.toFixed(1)}đ) | <b>Vol:</b> <b>${candle.volume.toLocaleString()} HĐ</b>${volRatio ? ` (${(volRatio * 100).toFixed(0)}% MA20)` : ''}\n`;

  if (flowData?.delta) {
    const deltaSign = flowData.delta.current >= 0 ? '+' : '';
    msg += `• <b>Flow:</b> Delta <b>${deltaSign}${flowData.delta.current} HĐ</b> (${flowData.delta.trend})${flowData.absorption?.detected ? ` | Hấp thụ: ${flowData.absorption.type === 'BOTTOM_ABSORPTION' ? 'Đáy 🟢' : 'Đỉnh 🔴'}` : ''}\n`;
  }

  if (liquidityInfo) {
    msg += `• <b>TT:</b> ${liquidityInfo.speed} tỷ/p | Dự phóng: <b>${liquidityInfo.projectedTotal?.toLocaleString()} tỷ</b>\n`;
  }

  // ─── 7 TRỤ ────────────────────────────────────────────────────
  if (pillarAnalysis?.pillars) {
    const p = pillarAnalysis.pillars;
    const pItems = TRACKED_PILLARS.map(s => {
      const item = p[s];
      if (!item || item.status === 'UNKNOWN') return `${s} 0%`;
      return `${s} ${item.changePct > 0 ? '+' : ''}${item.changePct.toFixed(1)}%`;
    });
    msg += `• <b>Trụ (${pillarAnalysis.consensusLabel}):</b> ${pItems.join(' | ')}\n`;
  }

  if (decision.warnings?.length > 0) {
    msg += `• ⚠️ ${decision.warnings.slice(0, 2).map(escapeHtml).join(' | ')}\n`;
  }

  if (context) {
    let ctxLine = [];
    if (context.basis) ctxLine.push(`Basis: <b>${context.basis.basis >= 0 ? '+' : ''}${context.basis.basis}đ</b>`);
    if (context.supplyDemand) ctxLine.push(`NN: <b>${context.supplyDemand.nnNet >= 0 ? '+' : ''}${context.supplyDemand.nnNet.toLocaleString()} HĐ</b>`);
    ctxLine.push(getVnTimeHHMMSS());
    msg += `• ${ctxLine.join(' | ')}`;
  } else {
    msg += `• 🕐 ${getVnTimeHHMMSS()}`;
  }

  return msg;
}

// ─── 2. EXIT NOTIFICATION ────────────────────────────────────
function formatExitNotification(params) {
  const {
    trade,          // { type, entryPrice, exitPrice, pnl, reason, maxProfit }
    candle,
    indicators,
    context,
    isReverse,
    newDirection,
    newPlan,
    decision,
    pillarAnalysis,
  } = params;

  const pnlEmoji = trade.pnl >= 0 ? '✅' : '❌';
  const pnlStr = `${trade.pnl >= 0 ? '+' : ''}${trade.pnl.toFixed(1)}đ`;

  let msg = '';

  if (isReverse) {
    const reverseEmoji = newDirection === 'LONG' ? '🟢' : '🔴';
    msg += `🔄 <b>ĐÓNG ${trade.type} ${pnlStr} ➔ ĐẢO ${newDirection}</b>\n`;
    msg += `${pnlEmoji} Đóng @ <b>${trade.exitPrice.toFixed(1)}</b> (${pnlStr}) | ${reverseEmoji} Mở @ <b>${candle.close.toFixed(1)}</b>\n`;
    if (newPlan) {
      msg += `• SL: <b>${newPlan.sl.toFixed(1)}</b> (-${newPlan.slDistance}đ) | TP1: <b>${newPlan.tp1.toFixed(1)}</b> | TP2: <b>${newPlan.tp2.toFixed(1)}</b>\n`;
    }
  } else {
    msg += `${pnlEmoji} <b>ĐÓNG ${trade.type}: ${pnlStr}</b>\n`;
    msg += `• Entry <b>${trade.entryPrice.toFixed(1)}</b> ➔ Exit <b>${trade.exitPrice.toFixed(1)}</b> | Đỉnh lãi: <b>+${trade.maxProfit.toFixed(1)}đ</b>\n`;
  }

  msg += `• Lý do: ${trade.reason}\n`;
  msg += `• Nến ${candle.time} (${candle.isGreen ? '🟢' : '🔴'}) | Vol: <b>${candle.volume.toLocaleString()} HĐ</b> | 🕐 ${getVnTimeHHMMSS()}`;

  return msg;
}

// ─── 3. TRAP SHIELD ALERT ───────────────────────────────────
function formatTrapShieldAlert(params) {
  const {
    level,
    candle,
    priceChange,
    currentPosition,
    pillarAnalysis,
  } = params;

  const isLevel1 = level === 1;
  const alertEmoji = isLevel1 ? '🚨' : '⚠️';
  const levelDesc = isLevel1 ? 'MỨC 1 — VOL KIỆT' : 'MỨC 2 — THIẾU FLOW';

  let msg = `${alertEmoji} <b>[TRAP SHIELD] ${levelDesc}</b> (${getVnTimeHHMMSS()})\n`;
  msg += `• F1M: <b>${candle.close.toFixed(1)}</b> (${priceChange >= 0 ? '+' : ''}${priceChange.toFixed(1)}đ) | Vol: <b>${candle.volume.toLocaleString()} HĐ</b>\n`;
  if (pillarAnalysis?.manipulationWarnings?.length > 0) {
    msg += `• Trụ: ${pillarAnalysis.manipulationWarnings[0]}\n`;
  }
  const posNote = currentPosition === 'LONG' ? 'Đang LONG (giữ, không bán đuổi)' : currentPosition === 'SHORT' ? 'Đang SHORT (giữ, không đu Long)' : 'Đứng ngoài';
  msg += `• Trạng thái: ${posNote} | Khóa mở mới 2p`;

  return msg;
}

// ─── 4. PILLAR MANIPULATION ALERT (Cảnh báo riêng về Trụ) ───
function formatPillarAlert(params) {
  const { pillarAnalysis } = params;

  let msg = `🏛️ <b>[7 TRỤ ĐIỀU TIẾT]</b> (${getVnTimeHHMMSS()})\n`;
  if (pillarAnalysis.manipulationWarnings?.length > 0) {
    msg += `${pillarAnalysis.manipulationWarnings.map(w => `• ${w}`).join('\n')}\n`;
  }
  msg += `${formatPillarsForNotification(pillarAnalysis)}`;

  return msg;
}

// ─── 5. CLIMAX ALERT ────────────────────────────────────────
function formatClimaxAlert(params) {
  const { candle, timeframe, volRatio, currentPosition } = params;
  const isGreen = candle.isGreen;
  const tfLabel = timeframe === '5M' ? '5M' : '1M';

  let msg = `🔥 <b>[${tfLabel} CLIMAX] ${isGreen ? 'ĐỈNH MUA 🟢' : 'ĐÁY BÁN 🔴'} — Vol ${candle.volume.toLocaleString()} HĐ</b> (${getVnTimeHHMMSS()})\n`;
  msg += `• F1M: <b>${candle.close.toFixed(1)}</b> | Vol: <b>${candle.volume.toLocaleString()}</b>${volRatio ? ` (${(volRatio * 100).toFixed(0)}% MA)` : ''}\n`;
  msg += `• Thân ${candle.body.toFixed(1)}đ | Râu ↑${candle.upperWick.toFixed(1)}đ ↓${candle.lowerWick.toFixed(1)}đ`;
  if (currentPosition !== 'NONE') {
    const isSameDir = (currentPosition === 'LONG' && isGreen) || (currentPosition === 'SHORT' && !isGreen);
    msg += `\n• Vị thế ${currentPosition}: ${isSameDir ? 'Chốt lời' : 'Giữ'}`;
  }

  return msg;
}

// ─── 6. FLASH CRASH ALERT ───────────────────────────────────
function formatFlashCrashAlert(params) {
  const { currentPrice, dropPts, dropWindow, fromPrice, isAfter14h, wasLong } = params;

  let msg = `🚨 <b>[FLASH DROP] -${dropPts.toFixed(1)}đ / ${dropWindow}</b> (${getVnTimeHHMMSS()})\n`;
  msg += `• Giá: ${fromPrice.toFixed(1)} ➔ <b>${currentPrice.toFixed(1)}</b>${isAfter14h ? ' | Sau 14h' : ''}`;
  if (wasLong) {
    msg += `\n• Đã đóng LONG @ <b>${currentPrice.toFixed(1)}</b>`;
  }

  return msg;
}

// ─── 7. 5M BREAKOUT SIGNAL ──────────────────────────────────
function format5mBreakoutSignal(params) {
  const { candle, direction, indicators, plan, decision, context, pillarAnalysis } = params;

  let msg = `🚀 <b>[5M BREAKOUT] ${direction}</b> | Tin cậy: <b>${decision?.confidence || 75}%</b> (${getVnTimeHHMMSS()})\n`;
  msg += `• Entry: <b>${plan.entry.toFixed(1)}</b> | SL: <b>${plan.sl.toFixed(1)}</b> (-${plan.slDistance}đ) | TP1: <b>${plan.tp1.toFixed(1)}</b> | TP2: <b>${plan.tp2.toFixed(1)}</b>\n`;
  msg += `• Nến 5M ${candle.time}: Vol <b>${candle.volume.toLocaleString()} HĐ</b> (${(indicators.volRatioAvg * 100).toFixed(0)}% MA) | ${direction === 'LONG' ? '> MA20 & MA50' : '< MA20 & MA50'}`;

  if (pillarAnalysis?.consensusLabel || context?.supplyDemand) {
    const parts = [];
    if (pillarAnalysis?.consensusLabel) parts.push(`Trụ: ${pillarAnalysis.consensusLabel}`);
    if (context?.supplyDemand) parts.push(`NN: <b>${context.supplyDemand.nnNet >= 0 ? '+' : ''}${context.supplyDemand.nnNet.toLocaleString()} HĐ</b>`);
    if (context?.basis) parts.push(`Basis: <b>${context.basis.basis >= 0 ? '+' : ''}${context.basis.basis}đ</b>`);
    msg += `\n• ${parts.join(' | ')}`;
  }

  return msg;
}

// ─── 8. 5M CONTINUATION ─────────────────────────────────────
function format5mContinuationSignal(params) {
  const { candle, prevCandle, direction, ratios } = params;

  let msg = `🌊 <b>[5M ĐẨY SÓNG] 2 NẾN ${direction}</b> (${getVnTimeHHMMSS()})\n`;
  msg += `• F1M: <b>${candle.close.toFixed(1)}</b>\n`;
  msg += `• Nến 1 (${prevCandle.time}): <b>${prevCandle.volume.toLocaleString()} HĐ</b> (${(ratios.prevRatio * 100).toFixed(0)}% MA) | Nến 2 (${candle.time}): <b>${candle.volume.toLocaleString()} HĐ</b> (${(ratios.volRatioAvg * 100).toFixed(0)}% MA)`;

  return msg;
}

// ─── 9. FOMO WARNING ────────────────────────────────────────
function formatFomoWarning(params) {
  const { candle, pillarAnalysis } = params;
  const body = (candle.body !== undefined ? candle.body : Math.abs(candle.close - candle.open)) || 0;
  const upperWick = (candle.upperWick !== undefined ? candle.upperWick : (candle.high - Math.max(candle.open, candle.close))) || 0;
  const lowerWick = (candle.lowerWick !== undefined ? candle.lowerWick : (Math.min(candle.open, candle.close) - candle.low)) || 0;

  let msg = `⛔ <b>[VOL ĐỘT BIẾN] Nến ${candle.time}</b> (${getVnTimeHHMMSS()})\n`;
  msg += `• F1M: <b>${candle.close.toFixed(1)}</b> | ${candle.isGreen ? '🟢' : '🔴'} Vol <b>${candle.volume.toLocaleString()} HĐ</b> | Thân ${body.toFixed(1)}đ | Râu ↑${upperWick.toFixed(1)}đ ↓${lowerWick.toFixed(1)}đ`;
  if (pillarAnalysis?.manipulationWarnings?.length > 0) {
    msg += `\n• Trụ: ${pillarAnalysis.manipulationWarnings[0]}`;
  }

  return msg;
}

// ─── 10. STAND ASIDE NOTIFICATION ───────────────────────────
function formatStandAsideNotification(params) {
  const { candle, decision, reason, marketStructureData, pillarAnalysis } = params;

  let msg = `⏸️ <b>[ĐỨNG NGOÀI]</b> ${escapeHtml(reason || decision?.standAsideReason || 'Chưa đạt điều kiện')} (${getVnTimeHHMMSS()})\n`;
  if (candle) {
    msg += `• F1M: <b>${candle.close.toFixed(1)}</b> (Nến ${candle.time})`;
  }
  if (marketStructureData) {
    const parts = [];
    if (marketStructureData.nearestSupport) parts.push(`HT: <b>${marketStructureData.nearestSupport.price.toFixed(1)}</b>`);
    if (marketStructureData.nearestResistance) parts.push(`KC: <b>${marketStructureData.nearestResistance.price.toFixed(1)}</b>`);
    if (marketStructureData.vwap) parts.push(`VWAP: <b>${marketStructureData.vwap.toFixed(1)}</b>`);
    if (parts.length > 0) msg += `\n• ${parts.join(' | ')}`;
  }
  if (decision?.warnings?.length > 0) {
    msg += `\n• ⚠️ ${decision.warnings.slice(0, 2).map(escapeHtml).join(' | ')}`;
  }
  if (pillarAnalysis?.pillars) {
    msg += `\n• Trụ: ${formatPillarsForNotification(pillarAnalysis)}`;
  }

  return msg;
}

// ─── 11. DAY PNL SUMMARY ─────────────────────────────────────
function formatDayPnL(tradeLog) {
  if (!tradeLog || tradeLog.length === 0) return '';
  const totalPnl = tradeLog.reduce((s, t) => s + t.pnl, 0);
  const wins = tradeLog.filter(t => t.pnl > 0).length;
  const losses = tradeLog.filter(t => t.pnl < 0).length;
  return `📊 Hôm nay: ${tradeLog.length} lệnh (${wins}W/${losses}L) | PnL: <b>${totalPnl >= 0 ? '+' : ''}${totalPnl.toFixed(1)}đ</b>`;
}

module.exports = {
  formatEntryNotification,
  formatExitNotification,
  formatTrapShieldAlert,
  formatStandAsideNotification,
  formatPillarAlert,
  formatClimaxAlert,
  formatFlashCrashAlert,
  format5mBreakoutSignal,
  format5mContinuationSignal,
  formatFomoWarning,
  formatDayPnL,
};
