/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║     💬 VN STOCK BOT - Interactive Bot Handler v3.0            ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  Tích hợp AI Stock Hunter T+ (Cơ sở) + VN30F (Phái sinh)      ║
 * ║                                                               ║
 * ║  Commands Cơ sở T+:                                           ║
 * ║  /quet                - Quét toàn bộ Universe ngay            ║
 * ║  /gia <MÃ>            - Xem giá realtime chuẩn hóa VPS        ║
 * ║  /mua <MÃ> <SL> <GIÁ> [SL_STOP] - Ghi nhận fill mua vào sổ    ║
 * ║  /ban <MÃ> <SL> <GIÁ> - Ghi nhận fill bán FIFO                ║
 * ║  /danhmuc             - Xem NAV, tiền mặt, lô T+2 & SL        ║
 * ║                                                               ║
 * ║  Commands Phái sinh: /oi, /atc, /overnight                    ║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const TelegramBot = require('node-telegram-bot-api');
const { config } = require('./config');
const {
  runStockHunterScan,
  runMorningStockStrategyReport,
  runV61MorningPlanJob,
  runV61IntradaySnapshotJob,
  runV61AfterMarketJob,
  runIntradayShockCheck,
  getLedgerService,
  getStateStore,
  getShadowTracker,
  getAgentMemoryBridge,
  getLastScanResult,
  marketDataProvider,
  smartMoneyProvider,
  vnNewsRadarService,
  newsDigestAgentService,
  morningTriTierService,
  features,
  zones,
  supplyDemand,
  shakeoutClassifier,
  orderbookTape,
  journalSyncService,
  notifierService,
  getInstrumentMeta,
  v61,
} = require('./stock_hunter');
const { isLotSettledAt } = require('./stock_hunter/core/calendar');
const {
  fetchGlobalIndicesSimple,
  fetchUsBigTechStocks,
  fetchGoldPrices,
  buildDailyGlobalSummaryMessage,
} = require('./globalMarketService');

let bot = null;

function canAccessPortfolio(msg) {
  if (!msg.from || msg.sender_chat) return false;
  const chatId = String(msg.chat.id);
  const userId = String(msg.from?.id);
  if (chatId !== config.telegram.chatId) return false;
  const allowedUsers = config.telegram.portfolioUserIds;
  if (allowedUsers.length > 0) return allowedUsers.includes(userId);
  return msg.chat.type === 'private' && userId === chatId;
}

function startBotHandler() {
  if (!config.telegram.botToken) {
    console.log('⚠️ Không có TELEGRAM_BOT_TOKEN, bỏ qua bot handler.');
    return null;
  }

  if (bot && bot.isPolling && bot.isPolling()) {
    return bot;
  }

  if (bot) {
    try { bot.stopPolling(); } catch (e) { /* ignore */ }
    bot = null;
  }

  try {
    bot = new TelegramBot(config.telegram.botToken, {
      polling: {
        interval: 2000,
        autoStart: true,
        params: { timeout: 10 },
      },
    });

    bot.onText(/^\/start/, handleStartCommand);
    bot.onText(/^\/help/, handleHelpCommand);
    bot.onText(/^\/gia\s+(.+)/i, handlePriceCommand);
    bot.onText(/^\/quet/i, handleScanCommand);
    bot.onText(/^\/(v61|truocphien|kehoachtplus|plan_cs)\b/i, handleV61PlanCommand);
    bot.onText(/^\/trongphien\b/i, handleV61IntradayCommand);
    bot.onText(/^\/(sauphien|sov61|backtest_cs)\b/i, handleV61AfterMarketCommand);
    bot.onText(/^\/atc_cs\b/i, handleV61AtcCommand);
    bot.onText(/^\/(tritier|batday|trunghan|list0810)\b/i, handleMorningTriTierCommand);
    bot.onText(/^\/(top10|tplus|rank)\b/i, handleTop10TPlusCommand);
    bot.onText(/^\/mua\s+(.+)/i, handleBuyFillCommand);
    bot.onText(/^\/ban\s+(.+)/i, handleSellFillCommand);
    bot.onText(/^\/sl\s+(.+)/i, handleUpdateStopCommand);
    bot.onText(/^\/xacnhanhang\s+(.+)/i, handleConfirmBrokerCommand);
    bot.onText(/^\/danhmuc/i, handlePortfolioCommand);
    bot.onText(/^\/nganh/i, handleSectorCommand);
    bot.onText(/^\/kietban/i, handleSpecialWatchCommand);
    bot.onText(/^\/(tin|tinnong|news|breaking)\b/i, handleNewsCatalystCommand);
    bot.onText(/^\/(tintonghop|newsdigest|tonghoptin)\b/i, handleNewsDigestCommand);
    bot.onText(/^\/(newsbacktest|btnews|backtesttin)\b/i, handleNewsBacktestCommand);
    bot.onText(/^\/som\b/i, handleEarlyRadarCommand);
    bot.onText(/^\/shock\b/i, handleShockCommand);
    bot.onText(/^\/hoso\s+(.+)/i, handleStockDossierCommand);
    bot.onText(/^\/hoc\b/i, handleLearningDashboardCommand);
    bot.onText(/^\/thongke/i, handleStatsCommand);
    bot.onText(/^\/global/i, handleGlobalCommand);
    bot.onText(/^\/phantich\s+(.+)/i, handleAnalyzeSymbolCommand);
    bot.onText(/^\/resetkill/i, handleResetKillCommand);
    bot.onText(/^\/(oi|vithe|ps)\b/i, handleOICommand);
    bot.onText(/^\/(atc|preatc|pre_atc)\b/i, handlePreATCCommand);
    bot.onText(/^\/(overnight|ato|postatc|post_atc|quadem)\b/i, handlePostATCCommand);

    // ─── VN30F V10 PROACTIVE FORECAST COMMANDS (SRS Sec 12.7) ────
    bot.onText(/^\/f1\b/i, handleF1Command);
    bot.onText(/^\/f1path\b/i, handleF1PathCommand);
    bot.onText(/^\/f1flow\b/i, handleF1FlowCommand);
    bot.onText(/^\/f1zones\b/i, handleF1ZonesCommand);
    bot.onText(/^\/f1stats\b/i, handleF1StatsCommand);
    bot.onText(/^\/(f1ssi|psflow|ke|f1ke)\b/i, handleF1SsiVpsCommand);
    bot.onText(/^\/(psnoti|radar)\b/i, handlePsNotiCommand);
    bot.onText(/^\/(demo|psdemo|entrade)(?:\s+(sync|reconcile))?\b/i, handleEntradeDemoCommand);
    bot.onText(/^\/(v16|v16status|sniper)(?:\s+(apex|active|lunch_runner|lunch_close))?\b/i, handleV16SniperCommand);
    bot.onText(/^\/v14status\b/i, handleV14StatusCommand);
    bot.onText(/^\/v14report\b/i, handleV14ReportCommand);
    bot.onText(/^\/(morningplan|planf1|analystv2)\b/i, handleMorningPlanV2Command);
    bot.onText(/^\/(tudanhgia|kiemdiem|hocps)\b/i, handleSelfEvalCommand);
    bot.onText(/^\/backtestf1(?:\s+(\d+|contract|hd))?/i, handleBacktestF1Command);

    bot.on('polling_error', (error) => {
      if (error.code !== 'ETELEGRAM') {
        console.error('❌ Bot polling error:', error.message);
      }
    });

    console.log('💬 Interactive Bot Handler v6.0 + VN30F V16 Apex Sniper đã khởi động (polling mode)');
    return bot;
  } catch (error) {
    console.error('❌ Không thể khởi động Bot Handler:', error.message);
    return null;
  }
}

async function handleSelfEvalCommand(msg) {
  const chatId = msg.chat.id;
  try {
    await bot.sendMessage(chatId, '🧠 Đang tự kiểm điểm phiên + học Backtest biểu đồ từ đầu kỳ hợp đồng F1M...');
    const scalper = require('./derivatives/volumeScalper');
    const evaluator = require('./derivatives/learning/dailySelfEvaluator');
    const learnRes = await evaluator.runNightlyChartLearning({
      fromContractStart: true,
      days: 15,
      dayManager: scalper.getDayManager(),
      scalperDiagnostics: scalper.getDiagnostics(),
      persist: true,
      syncSheet: false,
    });
    await sendSafeTelegramMessage(chatId, evaluator.formatSelfAuditTelegramMessage({ ...learnRes.liveAudit, chartSource: learnRes.memoryRecord?.chartSource }));
    await sendSafeTelegramMessage(chatId, evaluator.formatNightlyLearningTelegramMessage(learnRes));
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi tự đánh giá VN30F: ${e.message}`);
  }
}

async function handleBacktestF1Command(msg, match) {
  const chatId = msg.chat.id;
  try {
    const arg = String(match?.[1] || 'hd').toLowerCase();
    const evaluator = require('./derivatives/learning/dailySelfEvaluator');
    await bot.sendMessage(chatId, `📊 Đang tải chart quá khứ & replay chiến lược (${arg === 'hd' || arg === 'contract' ? 'từ đầu kỳ HĐ' : `${arg} phiên`})...`);
    let bt;
    if (/^\d+$/.test(arg)) {
      bt = await evaluator.runHistoricalSelfBacktest({ days: Number(arg) });
    } else {
      const learnRes = await evaluator.runNightlyChartLearning({ fromContractStart: true, days: 15, persist: false, syncSheet: false });
      bt = learnRes.backtest;
    }
    await sendSafeTelegramMessage(chatId, evaluator.formatBacktestTelegramMessage(bt));
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi Backtest F1: ${e.message}`);
  }
}

async function handleStartCommand(msg) {
  await handleHelpCommand(msg);
}

async function handleHelpCommand(msg) {
  const chatId = msg.chat.id;
  const help = `📖 <b>AI STOCK HUNTER v6.0 (CHIẾN LƯỢC 3 TẦNG 08:10 &amp; ANTI-SHARK) &amp; VN30F V16 APEX SNIPER</b>\n\n` +
    `<b>📌 Lệnh Cơ sở (149 mã nền V6.1 + 30/30 VN30):</b>\n` +
    `<code>/v61</code> (hoặc <code>/plan_cs</code>, <code>/truocphien</code>) - Kế hoạch T+ V6.1 (TOP 1 DAILY V6 • V1 • 8×TOP 10 • M5 • ATC)\n` +
    `<code>/trongphien</code> - Ảnh chụp trong phiên (kiểm vùng Z1 mất &amp; nhánh B M15, không sửa bản khóa sáng)\n` +
    `<code>/sauphien</code> (hoặc <code>/sov61</code>) - Sổ T+ V1 (60tr) + TOP 1 DAILY V6 + Backtest V6.1\n` +
    `<code>/atc_cs</code> - Bảng độc lập Biến động ATC (TOP 10 KÉO / ĐẠP) &amp; Hồ sơ tháng\n` +
    `<code>/tritier</code> (hoặc <code>/batday</code>) - Bản tin Chiến lược 3 Tầng V6.0 (T+ DNA | Trung hạn | Bắt đáy Buffett)\n` +
    `<code>/quet</code> - Quét toàn bộ Universe (136 mã) kèm Top 10 T+ &amp; Trí nhớ AI Agent\n` +
    `<code>/top10</code> (hoặc <code>/tplus</code>) - Bảng xếp hạng Top 10 CP Trading T+ theo mức độ (S/A/B/C)\n` +
    `<code>/som</code> - Radar phát hiện sớm bám MA9 / Rũ bỏ lấy lại nền (S08/S09/S10)\n` +
    `<code>/hoso FPT</code> - Hồ sơ AI Agent 1 mã (DNA biến động + Nhật ký đa phiên + Luận điểm)\n` +
    `<code>/hoc</code> - Bảng Kho Tri Thức &amp; Tự Học T+5 (Lợi thế / Bẫy AI đang thưởng-phạt)\n` +
    `<code>/shock</code> - Kiểm tra Sốc bảng điện 15p &amp; Top mã rút chân / bị xả\n` +
    `<code>/tin</code> - Tin nóng nội địa tác động TTCK 24h (AI Catalyst Radar)\n` +
    `<code>/gia VCB,FPT</code> - Xem giá realtime + spread\n` +
    `<code>/phantich FPT</code> - Phân tích nhanh 1 mã (Weinstein Stage + MA9 + VWAP + NN)\n` +
    `<code>/nganh</code> - Xếp hạng luân chuyển 17 nhóm ngành &amp; Độ chặt khối ngành\n` +
    `<code>/kietban</code> - Danh sách Săn đáy &amp; Kiệt bán (B1–B5)\n` +
    `<code>/global</code> - Báo cáo TTCK Quốc tế + Big Tech Mỹ + Giá Vàng\n` +
    `<code>/mua VCB 200 62.5 60.0</code> - Ghi nhận mua (MÃ SL GIÁ_NGHÌN [SL_NGHÌN])\n` +
    `<code>/ban VCB 200 66.0</code> - Ghi nhận bán FIFO (tự nạp kinh nghiệm vào AI)\n` +
    `<code>/sl VCB 63.0</code> - Nâng Stop Loss thủ công (không hạ thấp hơn SL cũ)\n` +
    `<code>/danhmuc</code> | <code>/thongke</code> | <code>/resetkill</code>\n\n` +
    `<b>📌 Lệnh Phái sinh VN30F (V16 Apex Sniper):</b>\n` +
    `<code>/v16</code> (hoặc <code>/sniper</code>) - Bảng điều hành V16 Apex Sniper (Hộp cân bằng AM/PM, Ổ phục kích, 30 mã VN30 Cơ Sở, Basis Stretch, 11:23/12:55 News Shield, Gemini Gate)\n` +
    `<code>/v16 apex</code> | <code>/v16 active</code> - Chuyển chế độ chọn lọc Bắn tỉa Cực Khắt Khe (80%+ OOS) / Linh hoạt\n` +
    `<code>/demo</code> (hoặc <code>/demo sync</code>) - Kiểm tra &amp; đối soát nhanh Entrade Demo OMS (Thu hoạch 4+1 Bất bại)\n` +
    `<code>/v14status</code> | <code>/v14report</code> - Bảng điều hành V14/V15 (Regime, FSM, watchedSetup, Good Skip, Noise SL)\n` +
    `<code>/tudanhgia</code> (hoặc <code>/hocps</code>) - AI tự kiểm điểm phiên + bài học Backtest biểu đồ từ đầu HĐ (tự chạy 22:15 mỗi tối)\n` +
    `<code>/backtestf1</code> [số_phiên|hd] - Tự backtest chart quá khứ (chống quét SL / Fake Breakout)\n` +
    `<code>/morningplan</code> (hoặc <code>/planf1</code>) - Chạy ngay Trading Analyst V2.0 (15 phần + Tin Mỹ/Thế giới + GAP ATO/ATC)\n` +
    `<code>/f1ssi</code> (hoặc <code>/ke</code>) - Số HĐ đã khớp (SSI) &amp; đang kê (VPS) + Δ\n` +
    `<code>/psnoti</code> - Bắn ngay bản tin Radar PS đầy đủ vào nhóm PS\n` +
    `<code>/f1</code> | <code>/f1flow</code> | <code>/f1zones</code> | <code>/f1path</code> | <code>/f1stats</code>\n` +
    `<code>/oi</code> | <code>/atc</code> | <code>/overnight</code>\n\n` +
    `<b>⏰ Lịch báo cáo tự động:</b>\n` +
    `• 08:00 Quốc tế + Big Tech + Vàng | 08:02 Nạp dữ liệu 3 năm | 08:05 Plan VN30F V2.0\n` +
    `• <b>08:10 Chiến lược Cơ sở 3 Tầng (T+ DNA | Trung hạn | Bắt đáy sớm + Chuẩn bị bắt đáy)</b>\n` +
    `• <b>11:23 Lá chắn nghỉ trưa V16</b> | <b>12:55 Định vị lại Vĩ mô giữa phiên V16</b>\n` +
    `• 09:30 | 11:30 | 13:30 | 14:00 | 14:20 (Pre-ATC) | 14:50 (EOD)\n` +
    `• Radar sớm MA9: 10:30 | 13:45 | 14:10\n` +
    `• Ngầm: 4s FastTick Sniper | 3p Shock | 90s News AI | 15p Scan | 45s Guardian`;

  await bot.sendMessage(chatId, help, { parse_mode: 'HTML' });
}

async function handlePriceCommand(msg, match) {
  const chatId = msg.chat.id;
  const symbols = match[1].toUpperCase().split(/[,\s]+/).filter(Boolean);
  if (symbols.length === 0) return;

  try {
    const exchangeMap = {};
    for (const s of symbols) exchangeMap[s] = getInstrumentMeta(s).exchange;
    const quotes = await marketDataProvider.fetchRealtimeBatch(symbols, exchangeMap);

    let out = `💰 <b>BẢNG GIÁ REALTIME</b>\n`;
    for (const sym of symbols) {
      const q = quotes.get(sym);
      if (!q) {
        out += `⚠️ <b>${sym}</b>: Không có dữ liệu\n`;
        continue;
      }
      const icon = q.changePct > 0 ? '🟢' : q.changePct < 0 ? '🔴' : '🟡';
      const valBil = (q.matchedValueVnd / 1e9).toFixed(1);
      out += `${icon} <b>${sym}</b>: <b>${notifierService.fmtK(q.priceVnd)}</b> (${notifierService.fmtSignedPct(q.changePct)}) | GT: ${valBil} tỷ | Spread: ${q.spreadPct ?? 'N/A'}%\n`;
    }
    await bot.sendMessage(chatId, out, { parse_mode: 'HTML' });
  } catch (error) {
    await bot.sendMessage(chatId, `❌ Lỗi lấy giá: ${error.message}`);
  }
}

async function handleScanCommand(msg) {
  const chatId = msg.chat.id;
  await bot.sendMessage(chatId, '⏳ Đang chạy AI Stock Hunter Scan toàn Universe...');
  try {
    const result = await runStockHunterScan({ isMainReport: false, sendTelegram: false });
    const report = notifierService.formatMainScanReport(result, 'QUÉT TAY');
    await sendSafeTelegramMessage(chatId, report);
  } catch (error) {
    await bot.sendMessage(chatId, `❌ Lỗi quét: ${error.message}`);
  }
}

async function handleV61PlanCommand(msg) {
  const chatId = msg.chat.id;
  await bot.sendMessage(chatId, '⏳ Đang chạy Kế hoạch T+ V6.1 (149 mã + VN30, M5 & ATC trọng số 0)...');
  try {
    const { html } = await runV61MorningPlanJob({ sendTelegram: false, dryRun: false });
    for (const chunk of v61.splitV61HtmlIntoTelegramChunks(html, 3850)) {
      await bot.sendMessage(chatId, chunk, { parse_mode: 'HTML' });
    }
  } catch (error) {
    await bot.sendMessage(chatId, `❌ Lỗi chạy V6.1: ${error.message}`);
  }
}

async function handleV61IntradayCommand(msg) {
  const chatId = msg.chat.id;
  await bot.sendMessage(chatId, '⏳ Đang chụp ảnh trong phiên V6.1 (không ghi đè bản khóa sáng)...');
  try {
    const { html } = await runV61IntradaySnapshotJob({ sendTelegram: false });
    for (const chunk of v61.splitV61HtmlIntoTelegramChunks(html, 3850)) {
      await bot.sendMessage(chatId, chunk, { parse_mode: 'HTML' });
    }
  } catch (error) {
    await bot.sendMessage(chatId, `❌ Lỗi ảnh chụp trong phiên V6.1: ${error.message}`);
  }
}

async function handleV61AfterMarketCommand(msg) {
  const chatId = msg.chat.id;
  await bot.sendMessage(chatId, '⏳ Đang đọc/đối soát Sổ T+ mô phỏng V1 + TOP 1 DAILY V6 + Backtest V6.1...');
  try {
    const { html } = await runV61AfterMarketJob({ sendTelegram: false });
    for (const chunk of v61.splitV61HtmlIntoTelegramChunks(html, 3850)) {
      await bot.sendMessage(chatId, chunk, { parse_mode: 'HTML' });
    }
  } catch (error) {
    await bot.sendMessage(chatId, `❌ Lỗi đối soát sau phiên V6.1: ${error.message}`);
  }
}

async function handleV61AtcCommand(msg) {
  const chatId = msg.chat.id;
  try {
    const { plan } = await runV61MorningPlanJob({ sendTelegram: false, dryRun: true });
    const atc = plan.atcTable;
    const prof = v61.loadAtcMonthlyProfile();
    const lines = [
      `⏱️ <b>BIẾN ĐỘNG CUỐI PHIÊN ATC — ${atc?.evalDateStr || plan.dataAnchorDateStr}</b>`,
      `<i>Độ phủ hợp lệ: ${atc?.validCount || 0}/${atc?.eligibleCount || 0} mã</i>`,
      '━━━━━━━━━━━━━━━━━━',
      '🟢 <b>Kéo tăng mạnh (tránh FOMO mua đuổi):</b>',
      ...((atc?.top10Pull || []).length > 0
        ? atc.top10Pull.map((r, i) => `${i + 1}. <b>${r.symbol}</b> (+${r.dRaw.toFixed(2)}%${Number.isFinite(r.klAtcPct) ? ` • ${r.klAtcPct.toFixed(0)}% KL` : ''})`)
        : ['• <i>Không có mã kéo đáng kể.</i>']),
      '',
      '🔴 <b>Bị bán mạnh (chờ cân bằng ổn định):</b>',
      ...((atc?.top10Dump || []).length > 0
        ? atc.top10Dump.map((r, i) => `${i + 1}. <b>${r.symbol}</b> (${r.dRaw.toFixed(2)}%${Number.isFinite(r.klAtcPct) ? ` • ${r.klAtcPct.toFixed(0)}% KL` : ''})`)
        : ['• <i>Không có mã bị bán đáng kể.</i>']),
    ];
    if (prof?.summary) {
      lines.push('', `📊 <i>Thống kê tháng ${prof.monthKey}: ${prof.summary.totalEvents} phiên • giữ sau kéo ${prof.summary.pullHeld50Pct ?? '—'}% • hồi sau đạp ${prof.summary.dumpRecovered50Pct ?? '—'}%</i>`);
    }
    await bot.sendMessage(chatId, lines.join('\n'), { parse_mode: 'HTML' });
  } catch (error) {
    await bot.sendMessage(chatId, `❌ Lỗi đọc /atc_cs: ${error.message}`);
  }
}

async function handleMorningTriTierCommand(msg) {
  const chatId = msg.chat.id;
  await bot.sendMessage(chatId, '⏳ Đang phân tích Chiến lược Cơ sở 3 Tầng (T+ DNA • Trung hạn Định giá • Bắt đáy sớm Buffett + List chuẩn bị bắt đáy) trên 100% VN30 & các ngành chủ lực...');
  try {
    const { formattedMsg } = await runMorningStockStrategyReport({
      label: 'THEO YÊU CẦU',
      sendTelegram: false,
    });
    await sendSafeTelegramMessage(chatId, formattedMsg);
  } catch (error) {
    await bot.sendMessage(chatId, `❌ Lỗi chạy Chiến lược 3 Tầng: ${error.message}`);
  }
}

async function handleTop10TPlusCommand(msg) {
  const chatId = msg.chat.id;
  try {
    let result = getLastScanResult();
    const isFresh = result?.asOf && (Date.now() - new Date(result.asOf).getTime()) < 15 * 60 * 1000 && Array.isArray(result.top10TPlus);
    if (!isFresh) {
      await bot.sendMessage(chatId, '⏳ Đang chấm điểm & xếp hạng Top 10 CP Trading T+ toàn Universe...');
      result = await runStockHunterScan({ isMainReport: false, sendTelegram: false });
    }
    const report = notifierService.formatTop10TPlusReport(result, 'TOP 10 T+');
    await sendSafeTelegramMessage(chatId, report);
  } catch (error) {
    await bot.sendMessage(chatId, `❌ Lỗi xếp hạng Top 10 T+: ${error.message}`);
  }
}

async function handleBuyFillCommand(msg, match) {
  if (!canAccessPortfolio(msg)) return;
  const chatId = msg.chat.id;
  const parts = match[1].trim().split(/\s+/);
  if (parts.length < 3) {
    await bot.sendMessage(chatId, '⚠️ Cú pháp: <code>/mua VCB 200 62.5 [60.0]</code> (giá nghìn đ)', { parse_mode: 'HTML' });
    return;
  }

  const symbol = parts[0].toUpperCase();
  const qty = parseInt(parts[1], 10);
  const rawPrice = parseFloat(parts[2]);
  const priceVnd = rawPrice < 1000 ? Math.round(rawPrice * 1000) : Math.round(rawPrice);
  const rawStop = parts[3] ? parseFloat(parts[3]) : null;
  const stopVnd = rawStop ? (rawStop < 1000 ? Math.round(rawStop * 1000) : Math.round(rawStop)) : null;

  const ledger = getLedgerService();
  const res = ledger.recordBuyFill({
    fillId: 'TG_' + chatId + '_' + msg.message_id,
    symbol,
    qty,
    priceVnd,
    stopVnd,
    strategyId: 'MANUAL',
  });

  if (!res.ok) {
    await bot.sendMessage(chatId, `❌ Không ghi nhận được lệnh mua: <code>${res.reason}</code>`, { parse_mode: 'HTML' });
    return;
  }

  journalSyncService.syncFillToJournalAsync('BUY', {
    symbol: res.lot.symbol,
    qty: res.lot.qty,
    priceVnd: res.lot.entryPriceVnd,
    stopVnd: res.lot.stopVnd,
    settleDate: res.lot.settleDate,
  });

  await bot.sendMessage(
    chatId,
    `✅ <b>ĐÃ GHI NHẬN MUA ${res.lot.symbol}</b>\n` +
    `• SL: <b>${res.lot.qty} cp</b> @ <b>${notifierService.fmtK(res.lot.entryPriceVnd)}</b>\n` +
    `• SL kế hoạch: <b>${notifierService.fmtK(res.lot.stopVnd)}</b> | Ngày T+2 về: <b>${res.lot.settleDate}</b>\n` +
    `• Tiền mặt khả dụng còn lại: <b>${(ledger.state.availableCashVnd / 1e6).toFixed(2)} tr</b>`,
    { parse_mode: 'HTML' }
  );
}

async function handleSellFillCommand(msg, match) {
  if (!canAccessPortfolio(msg)) return;
  const chatId = msg.chat.id;
  const parts = match[1].trim().split(/\s+/);
  if (parts.length < 3) {
    await bot.sendMessage(chatId, '⚠️ Cú pháp: <code>/ban VCB 200 66.0</code> (giá nghìn đ)', { parse_mode: 'HTML' });
    return;
  }

  const symbol = parts[0].toUpperCase();
  const qty = parseInt(parts[1], 10);
  const rawPrice = parseFloat(parts[2]);
  const priceVnd = rawPrice < 1000 ? Math.round(rawPrice * 1000) : Math.round(rawPrice);

  const ledger = getLedgerService();
  const res = ledger.recordSellFill({
    fillId: 'TG_' + chatId + '_' + msg.message_id,
    symbol,
    qty,
    priceVnd,
    reason: 'MANUAL_SELL',
  });

  if (!res.ok) {
    await bot.sendMessage(chatId, `❌ Không ghi nhận được lệnh bán: <code>${res.reason}</code> (Khả dụng: ${res.available ?? 0} cp)`, { parse_mode: 'HTML' });
    return;
  }

  journalSyncService.syncFillToJournalAsync('SELL', {
    symbol,
    qty: res.qtySold,
    priceVnd,
    netPnlVnd: res.totalNetPnl,
    settleDate: res.settleDate,
  });

  // V5.0: Nạp kết quả lệnh đóng thực tế vào Kho Tri Thức Tự Học AI
  try {
    const bridge = getAgentMemoryBridge();
    const closedList = res.closedTrades || [];
    for (const ct of closedList) {
      bridge.onTradeClosed({
        episodeId: `REAL_${ct.lotId}_${ct.sellFillId || msg.message_id}`,
        symbol,
        entryDate: ct.buyDate,
        exitDate: ct.sellDate,
        strategyId: ct.strategyId || 'MANUAL',
        regime: getStateStore().getState()?.marketRegime?.regime || 'UNKNOWN',
        netRetPct: ct.netPnlPct || 0,
      });
    }
  } catch (e) { /* non-blocking learning hook */ }

  await bot.sendMessage(
    chatId,
    `✅ <b>ĐÃ GHI NHẬN BÁN ${symbol}</b>\n` +
    `• SL bán: <b>${res.qtySold} cp</b> @ <b>${notifierService.fmtK(priceVnd)}</b>\n` +
    `• PnL ròng (sau phí+thuế): <b>${res.totalNetPnl >= 0 ? '+' : ''}${res.totalNetPnl.toLocaleString('vi-VN')} đ</b>\n` +
    `• Tiền về T+2 ngày: <b>${res.settleDate}</b>`,
    { parse_mode: 'HTML' }
  );
}

async function handleConfirmBrokerCommand(msg, match) {
  if (!canAccessPortfolio(msg)) return;
  const chatId = msg.chat.id;
  const symbol = match[1].trim().toUpperCase();
  const ledger = getLedgerService();
  ledger.confirmBrokerAvailable(symbol, true);
  await bot.sendMessage(chatId, `✅ Đã xác nhận hàng <b>${symbol}</b> khả dụng trên broker.`, { parse_mode: 'HTML' });
}

async function handlePortfolioCommand(msg) {
  if (!canAccessPortfolio(msg)) return;
  const chatId = msg.chat.id;
  const ledger = getLedgerService();
  const snap = ledger.reconcileAt(new Date());
  const now = new Date();

  const lines = [
    `💼 <b>SỔ DANH MỤC T+ (LEDGER)</b>`,
    `• Tiền mặt khả dụng: <b>${(snap.availableCashVnd / 1e6).toFixed(2)} tr</b>`,
    `• Tiền bán chờ T+2: <b>${((snap.pendingReceivableVnd || 0) / 1e6).toFixed(2)} tr</b>`,
    `• Đỉnh NAV: <b>${(snap.navPeakVnd / 1e6).toFixed(2)} tr</b> | Kill Switch: ${snap.killSwitchActive ? '🔴 ON' : '🟢 OFF'}`,
    '',
  ];

  if (snap.positionLots.length === 0) {
    lines.push('<i>Hiện chưa có vị thế mở nào (100% tiền mặt).</i>');
  } else {
    for (const lot of snap.positionLots) {
      const settled = isLotSettledAt(lot, now);
      lines.push(
        `• <b>${lot.symbol}</b> [${lot.strategyId}]: ${lot.qty} cp @ ${notifierService.fmtK(lot.entryPriceVnd)} | ` +
        `SL: <b>${notifierService.fmtK(lot.stopVnd)}</b> | ${settled ? `🟢 Bán được (${lot.availableQty})` : `🟠 Khóa T+2 (về ${lot.settleDate})`}`
      );
    }
  }

  await bot.sendMessage(chatId, lines.join('\n'), { parse_mode: 'HTML' });
}

async function handleUpdateStopCommand(msg, match) {
  if (!canAccessPortfolio(msg)) return;
  const chatId = msg.chat.id;
  const parts = match[1].trim().split(/\s+/);
  if (parts.length < 2) {
    await bot.sendMessage(chatId, '⚠️ Cú pháp: <code>/sl VCB 63.0</code> (giá nghìn đ)', { parse_mode: 'HTML' });
    return;
  }
  const symbol = parts[0].toUpperCase();
  const rawStop = parseFloat(parts[1]);
  const stopVnd = rawStop < 1000 ? Math.round(rawStop * 1000) : Math.round(rawStop);
  const ledger = getLedgerService();
  const res = ledger.updateSymbolStop(symbol, stopVnd);
  if (!res.ok) {
    await bot.sendMessage(chatId, `❌ Không nâng được SL cho <b>${symbol}</b>: <code>${res.reason}</code>`, { parse_mode: 'HTML' });
    return;
  }
  await bot.sendMessage(chatId, `✅ Đã nâng Stop Loss cho <b>${symbol}</b> lên <b>${notifierService.fmtK(res.newStopVnd)}</b> (${res.updatedLots} lô).`, { parse_mode: 'HTML' });
}

async function handleResetKillCommand(msg) {
  if (!canAccessPortfolio(msg)) return;
  const chatId = msg.chat.id;
  const ledger = getLedgerService();
  const res = ledger.resetKillSwitch(`TG_USER_${msg.from.id}`);
  await bot.sendMessage(
    chatId,
    `🔓 <b>ĐÃ MỞ KHÓA KILL SWITCH</b>\n• Đỉnh NAV tham chiếu mới: <b>${(res.newNavPeakVnd / 1e6).toFixed(2)} tr</b>`,
    { parse_mode: 'HTML' }
  );
}

async function handleSectorCommand(msg) {
  const chatId = msg.chat.id;
  try {
    let scanRes = getLastScanResult();
    if (!scanRes) {
      await bot.sendMessage(chatId, '⏳ Chưa có dữ liệu ngành trong phiên, đang quét nhanh...');
      scanRes = await runStockHunterScan({ isMainReport: false, sendTelegram: false });
    }
    const sectors = scanRes.sectorRotation || [];
    const lines = [`🗺️ <b>XẾP HẠNG LUÂN CHUYỂN 16 NGÀNH (V3.0)</b>`, ''];
    for (const s of sectors) {
      const icon = s.state === 'LEADING' ? '🟢' : s.state === 'IMPROVING' ? '🔵' : s.state === 'DISTRIBUTION_RISK' ? '🔴' : s.state === 'LAGGING' ? '🟠' : '🟡';
      lines.push(`${icon} <b>${s.sector}</b> (${s.score}đ | ${s.state}): RS20 ${s.avgRs20 >= 0 ? '+' : ''}${s.avgRs20} | RS5 ${s.avgRs5 >= 0 ? '+' : ''}${s.avgRs5} | &gt;MA20: ${s.breadthMA20Pct}%`);
    }
    await bot.sendMessage(chatId, lines.join('\n'), { parse_mode: 'HTML' });
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi xem ngành: ${e.message}`);
  }
}

async function handleSpecialWatchCommand(msg) {
  const chatId = msg.chat.id;
  try {
    const state = getStateStore().getState();
    const active = Object.values(state.specialWatchBySymbol || {})
      .filter(ep => ep && !['B7_FAILED', 'B7_EXPIRED'].includes(ep.state))
      .sort((a, b) => (b.exhaustionScore || 0) - (a.exhaustionScore || 0));

    if (active.length === 0) {
      await bot.sendMessage(chatId, '👀 Hiện chưa có mã nào trong danh sách Săn Đáy / Kiệt Bán (B1–B5).');
      return;
    }
    const lines = [`👀 <b>DANH SÁCH SĂN ĐÁY &amp; KIỆT BÁN (${active.length} mã)</b>`, ''];
    for (const sw of active.slice(0, 15)) {
      const stVi = notifierService.SPECIAL_WATCH_LABELS[sw.state] || sw.state;
      lines.push(`• <b>${sw.symbol}</b> — ${stVi} | Kiệt bán: <b>${sw.exhaustionScore ?? 0}/8</b> | RSI: ${sw.rsi14 ?? 'N/A'} | Đáy: ${notifierService.fmtK(sw.climaxLow)} | Vượt: ${notifierService.fmtK(sw.reclaimLevel)}`);
    }
    await bot.sendMessage(chatId, lines.join('\n'), { parse_mode: 'HTML' });
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi xem Kiệt bán: ${e.message}`);
  }
}

async function handleStatsCommand(msg) {
  const chatId = msg.chat.id;
  try {
    const ledgerStats = getLedgerService().getPerformanceStats();
    const shadowStats = getShadowTracker().getSummary();
    const lines = [
      `📈 <b>THỐNG KÊ HIỆU SUẤT T+ (V3.0)</b>`,
      '',
      `<b>💼 Sổ Lệnh Thực Tế (Ledger):</b>`,
      `• Tổng lệnh đã đóng: <b>${ledgerStats.totalTrades}</b> (${ledgerStats.winCount} thắng / ${ledgerStats.lossCount} thua)`,
      `• Winrate: <b>${ledgerStats.winratePct}%</b> | Profit Factor: <b>${ledgerStats.profitFactor ?? 'N/A'}</b>`,
      `• TB Thắng: <b>+${ledgerStats.avgWinPct}%</b> | TB Thua: <b>${ledgerStats.avgLossPct}%</b>`,
      `• Tổng PnL ròng: <b>${ledgerStats.totalNetPnlVnd >= 0 ? '+' : ''}${ledgerStats.totalNetPnlVnd.toLocaleString('vi-VN')} đ</b>`,
      '',
      `<b>🧪 Shadow Paper Auto-Tracker (Tín hiệu Bot):</b>`,
      `• Đang mở: <b>${shadowStats.openCount}</b> | Đã đóng: <b>${shadowStats.closedCount}</b>`,
      `• Winrate: <b>${shadowStats.winratePct}%</b> | PF: <b>${shadowStats.profitFactor ?? 'N/A'}</b> | TB ròng: <b>${shadowStats.avgNetPct >= 0 ? '+' : ''}${shadowStats.avgNetPct}%</b>`,
    ];
    await bot.sendMessage(chatId, lines.join('\n'), { parse_mode: 'HTML' });
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi thống kê: ${e.message}`);
  }
}

async function handleGlobalCommand(msg) {
  const chatId = msg.chat.id;
  await bot.sendMessage(chatId, '🌍 Đang cập nhật TTCK Quốc tế + Big Tech Mỹ + Giá Vàng...');
  try {
    const now = new Date().toLocaleString('vi-VN', { timeZone: config.timezone });
    const [indices, usBigTech, goldData] = await Promise.all([
      fetchGlobalIndicesSimple(),
      fetchUsBigTechStocks(),
      fetchGoldPrices(),
    ]);
    const report = buildDailyGlobalSummaryMessage(indices, goldData, now, usBigTech);
    await bot.sendMessage(chatId, report, { parse_mode: 'HTML' });
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi lấy dữ liệu quốc tế: ${e.message}`);
  }
}

async function handleAnalyzeSymbolCommand(msg, match) {
  const chatId = msg.chat.id;
  const sym = match[1].trim().toUpperCase().split(/\s+/)[0];
  if (!sym) return;
  try {
    const meta = getInstrumentMeta(sym);
    const cache = marketDataProvider.loadDailyCache();
    let dBars = cache.barsBySymbol?.[sym] || [];
    if (dBars.length < 30) {
      dBars = await marketDataProvider.fetchTvHistory(sym, 'D', 250, 'THOUSAND_VND', meta.exchange);
    }
    const quotes = await marketDataProvider.fetchRealtimeBatch([sym], { [sym]: meta.exchange });
    const quote = quotes.get(sym);
    const smCache = smartMoneyProvider.loadSmartMoneyCache();

    const feat = features.computeSymbolFeatures({
      symbol: sym,
      dailyBars: dBars,
      weeklyBars: marketDataProvider.aggregateTimeframeBars(dBars, '1W'),
      monthlyBars: marketDataProvider.aggregateTimeframeBars(dBars, '1M'),
      benchmarkDailyBars: cache.barsBySymbol?.VNINDEX || [],
      quote,
    });
    const z = zones.buildPriceZones(feat, meta.exchange);
    const sm = smartMoneyProvider.computeSmartMoneyProfile({
      symbol: sym,
      historyRows: smCache.foreignBySymbol?.[sym] || [],
      quote,
      feature: feat,
    });
    const sd = supplyDemand.analyzeSupplyDemand({ feature: feat, zones: z, smartMoney: sm });
    const ob = orderbookTape.analyzeOrderbookTape({ quote, feature: feat });
    const shk = shakeoutClassifier.classifyDropOrShakeout({ feature: feat, supplyDemand: sd, smartMoney: sm, orderbook: ob });

    const lines = [
      `🔎 <b>PHÂN TÍCH NHANH ${sym} (${meta.sector} | ${meta.exchange})</b>`,
      `• Giá: <b>${notifierService.fmtK(feat.currentPrice)}</b> (${notifierService.fmtSignedPct(feat.changePct)}) | RVOL: <b>${feat.daily.rvolPartial ?? 'N/A'}x</b> | VWAP: <b>${notifierService.fmtK(ob.vwapVnd)}</b>`,
      `• MA9: <b>${notifierService.fmtK(feat.daily.ma9)}</b> (${feat.daily.ma9SlopePct ?? 'N/A'}%) | MA20: ${notifierService.fmtK(feat.daily.ma20)} | MA50: ${notifierService.fmtK(feat.daily.ma50)} | RSI14: <b>${feat.daily.rsi14 ?? 'N/A'}</b>`,
      `• Giai đoạn (Weinstein): <b>${shk.stage}</b> | Phân loại rũ bỏ: <b>${shk.verdict}</b>${shk.shakeoutScore !== null ? ` (${shk.shakeoutScore}/100)` : ''}`,
      `• Cấu trúc: <b>${z.structure}</b> | Tuần: <b>${feat.weekly.trend}</b> | RS20: <b>${feat.rs20 ?? 'N/A'}</b> | RS5: <b>${feat.rs5 ?? 'N/A'}</b> | Cầu/Cung 8p: <b>${feat.daily.upDownVolRatio8d ?? 'N/A'}x</b>`,
      `• Hỗ trợ gần: <b>${notifierService.fmtK(z.nearestSupport?.center)}</b> | Kháng cự gần: <b>${notifierService.fmtK(z.nearestResistance?.center)}</b>`,
      `• Cung-Cầu: <b>${sd.state}</b> (Cầu ${sd.demandScore}/27 | Kiệt bán <b>${sd.sellingExhaustion?.score ?? 0}/8</b>) | Sổ lệnh: <b>${ob.state}</b>`,
      `• Smart Money: <b>${sm.pattern}</b> | NN hôm nay: ${sm.foreignNetTodayBil ?? 'N/A'} tỷ | NN 5p: ${sm.foreignNet5dBil ?? 'N/A'} tỷ${sm.isForeignDumpVeto ? ' ⚠️ <b>VETO NGOẠI XẢ</b>' : ''}`,
    ];
    await bot.sendMessage(chatId, lines.join('\n'), { parse_mode: 'HTML' });
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi phân tích ${sym}: ${e.message}`);
  }
}

async function handleNewsCatalystCommand(msg) {
  const chatId = msg.chat.id;
  try {
    const rawText = String(msg.text || '').trim().toLowerCase();
    const forceFresh = /fresh|new|now|update|quet/.test(rawText);
    let cache = vnNewsRadarService.loadNewsCatalystCache();
    let catalysts = cache.catalysts || [];
    const cacheAgeMs = cache.updatedAt ? (Date.now() - Date.parse(cache.updatedAt)) : Infinity;

    if (forceFresh || catalysts.length === 0 || cacheAgeMs > 2 * 60 * 1000) {
      await bot.sendMessage(chatId, '⚡ Đang quét trực tiếp tin nóng Thế Giới (FinancialJuice, CNBC, MarketWatch, BBC, OilPrice) & Việt Nam...');
      const res = await vnNewsRadarService.pollVietnamNewsCatalysts({ useAI: true });
      catalysts = res.activeCatalysts || [];
    }
    if (catalysts.length === 0) {
      await bot.sendMessage(chatId, '📰 Hiện chưa có tin nóng Thế Giới / Việt Nam nào đạt ngưỡng tác động (>= 6/10) trong 24h qua.');
      return;
    }
    const nowMs = Date.now();
    const esc = (s = '') => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const fmtAge = (c) => {
      const t = Number.isFinite(c.publishedMs) ? c.publishedMs : (c.publishedAt ? Date.parse(c.publishedAt) : NaN);
      if (!Number.isFinite(t)) return 'không rõ giờ';
      const mins = Math.max(0, Math.round((nowMs - t) / 60000));
      if (mins < 60) return `${mins}p trước`;
      const hrs = Math.floor(mins / 60);
      const rem = mins % 60;
      return rem > 0 ? `${hrs}h${rem}p trước` : `${hrs}h trước`;
    };

    const lines = [`📰 <b>TIN NÓNG THẾ GIỚI &amp; VN TÁC ĐỘNG TTCK (MỚI NHẤT 24H)</b>`, ''];
    for (const c of catalysts.slice(0, 10)) {
      const icon = c.sentiment === 'BULLISH' ? '🟢' : c.sentiment === 'BEARISH' ? '🔴' : '🟡';
      const regionIcon = c.region === 'GLOBAL' ? '🌍' : '🇻🇳';
      const target = (c.affectedSymbols || []).length > 0
        ? `Mã: ${esc(c.affectedSymbols.slice(0, 5).join(', '))}`
        : (c.affectedSectors || []).length > 0
          ? `Ngành: ${esc(c.affectedSectors.slice(0, 3).join(', '))}`
          : 'Toàn sàn';
      const linkPart = c.link && /^https?:\/\//i.test(c.link) ? ` | <a href="${esc(c.link)}">Nguồn</a>` : '';
      lines.push(
        `${icon}${regionIcon} <b>[${esc(c.impactScope)} ${c.impactStrength}/10]</b> ${esc(c.titleVi || c.title)}\n` +
        `  ↳ ${esc(c.oneLineTakeaway || target)}\n` +
        `  ↳ ${target} | 🕐 ${fmtAge(c)} (<code>${esc(c.source || 'RSS')}</code>)${linkPart}${c.sellTheNewsRisk ? ' | ⚠️ Bán theo tin' : ''}`
      );
    }
    await sendSafeTelegramMessage(chatId, lines.join('\n'));
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi đọc tin nóng: ${e.message}`);
  }
}

async function handleNewsDigestCommand(msg) {
  const chatId = msg.chat.id;
  try {
    const vnHour = new Date(new Date().toLocaleString('en-US', { timeZone: config.timezone })).getHours();
    const slotType = vnHour >= 15 ? 'EVENING' : 'MORNING';
    await bot.sendMessage(chatId, `🧠 Đang tổng hợp kho Note Tin Tức 24h + phân tích CP liên quan & chấm Backtest AI Agent (${slotType === 'MORNING' ? 'Sáng' : 'Tối'})...`);
    const res = await newsDigestAgentService.runScheduledNewsDigest({
      slotType,
      sendTelegram: false,
      useAI: true,
    });
    await sendSafeTelegramMessage(chatId, res.message);
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi chạy tổng hợp tin tức AI: ${e.message}`);
  }
}

async function handleNewsBacktestCommand(msg) {
  const chatId = msg.chat.id;
  try {
    const dailyCache = marketDataProvider.loadDailyCache();
    const scorecard = newsDigestAgentService.evaluatePendingBacktests({
      dailyBarsBySymbol: dailyCache?.barsBySymbol || {},
      asOf: new Date(),
    });
    const text = newsDigestAgentService.formatBacktestSummaryMessage(scorecard);
    await sendSafeTelegramMessage(chatId, text);
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi đọc bảng Backtest AI Tin tức: ${e.message}`);
  }
}

async function handleEarlyRadarCommand(msg) {
  const chatId = msg.chat.id;
  try {
    let scanRes = getLastScanResult();
    if (!scanRes) {
      await bot.sendMessage(chatId, '⏳ Đang quét Radar Sớm bám MA9 & Rũ bỏ lấy lại nền...');
      scanRes = await runStockHunterScan({ isMainReport: false, sendTelegram: false });
    }
    const proactiveBuys = (scanRes.buySignals || []).filter(s => ['S08', 'S09', 'S10'].includes(s.strategyId));
    const earlyList = scanRes.earlyRadarList || [];

    if (proactiveBuys.length === 0 && earlyList.length === 0) {
      await bot.sendMessage(chatId, '🧲 Hiện chưa có mã nào vào vùng Radar Sớm MA9 / Shakeout Reclaim (S08/S09/S10).');
      return;
    }

    const lines = [];
    if (proactiveBuys.length > 0) {
      lines.push(`⚡ <b>ĐIỂM VÀO SỚM ĐÃ XÁC NHẬN (S08/S09/S10):</b>`);
      for (const b of proactiveBuys.slice(0, 5)) {
        lines.push(
          `• <b>${b.symbol}</b> [${b.strategyId}] ${b.score}/100 | Giá ${notifierService.fmtK(b.priceVnd)} (${notifierService.fmtSignedPct(b.changePct)})` +
          `${b.trancheLabel ? ` | <b>${b.trancheLabel}</b>` : ''} | SL ${notifierService.fmtK(b.tradePlan?.stopVnd)}`
        );
      }
      lines.push('');
    }
    if (earlyList.length > 0) {
      lines.push(notifierService.formatEarlyRadarAlert(earlyList, scanRes, new Date()));
    }
    await sendSafeTelegramMessage(chatId, lines.join('\n'));
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi lấy Radar sớm: ${e.message}`);
  }
}

async function handleShockCommand(msg) {
  const chatId = msg.chat.id;
  try {
    await bot.sendMessage(chatId, '⏳ Đang kiểm tra Sốc Bảng Điện 15 phút trên toàn Universe...');
    const shockState = await runIntradayShockCheck({ sendTelegram: false, bypassSessionGuard: true });
    if (!shockState) {
      await bot.sendMessage(chatId, '⚠️ Không có dữ liệu bảng điện để đo sốc lúc này.');
      return;
    }
    const icon = shockState.type === 'INTRADAY_BULL_SHOCK' ? '⚡🟢' : shockState.type === 'INTRADAY_BEAR_SHOCK' ? '🚨🔴' : '⚖️';
    const lines = [
      `${icon} <b>TRẠNG THÁI BẢNG ĐIỆN 15 PHÚT: ${shockState.type}</b>`,
      `• Bật mạnh (≥0.5×ATR): <b>${shockState.bullFlipCount || 0}</b> mã (${Math.round((shockState.breadthFlip15mPct || 0) * 100)}%) | Tụt mạnh: <b>${shockState.bearDropCount || 0}</b> mã (${Math.round((shockState.breadthDrop15mPct || 0) * 100)}%)`,
      `• Rút chân sâu: <b>${shockState.deepReboundCount || 0}</b> mã | Đảo đỏ→xanh: <b>${shockState.redToGreenCount || 0}</b> mã | Gia tốc Vol: <b>${shockState.tapeVolAccel15m}x</b>`,
      `• Khóa mở mua sau Bear Shock: <b>${shockState.bearShockLockActive ? '🔴 ĐANG KHÓA' : '🟢 KHÔNG'}</b>`,
    ];
    if ((shockState.topReversers || []).length > 0) {
      lines.push('');
      lines.push(`🔥 <b>Top rút chân / bật mạnh:</b>`);
      for (const r of shockState.topReversers.slice(0, 5)) {
        lines.push(`• <b>${r.symbol}</b>: ${notifierService.fmtK(r.priceVnd)} (${notifierService.fmtSignedPct(r.changePct)} | Rút +${r.reboundFromLowPct}%${r.aboveVwap ? ' | >VWAP' : ''})`);
      }
    }
    if ((shockState.topDistributors || []).length > 0) {
      lines.push('');
      lines.push(`⚠️ <b>Top tụt / bị xả mạnh:</b>`);
      for (const d of shockState.topDistributors.slice(0, 5)) {
        lines.push(`• <b>${d.symbol}</b>: ${notifierService.fmtK(d.priceVnd)} (${notifierService.fmtSignedPct(d.changePct)} | Tụt đỉnh -${d.pullbackFromHighPct}%)`);
      }
    }
    await sendSafeTelegramMessage(chatId, lines.join('\n'));
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi đo Sốc bảng điện: ${e.message}`);
  }
}

async function handleStockDossierCommand(msg, match) {
  const chatId = msg.chat.id;
  const sym = match[1].trim().toUpperCase().split(/\s+/)[0];
  if (!sym) return;
  try {
    const meta = getInstrumentMeta(sym);
    const cache = marketDataProvider.loadDailyCache();
    let dBars = cache.barsBySymbol?.[sym] || [];
    if (dBars.length < 40) {
      dBars = await marketDataProvider.fetchTvHistory(sym, 'D', 250, 'THOUSAND_VND', meta.exchange);
    }
    const quotes = await marketDataProvider.fetchRealtimeBatch([sym], { [sym]: meta.exchange });
    const quote = quotes.get(sym);
    const feat = features.computeSymbolFeatures({
      symbol: sym,
      dailyBars: dBars,
      benchmarkDailyBars: cache.barsBySymbol?.VNINDEX || [],
      quote,
    });
    const ob = orderbookTape.analyzeOrderbookTape({ quote, feature: feat });
    const shk = shakeoutClassifier.classifyDropOrShakeout({ feature: feat, orderbook: ob });
    const dossier = getAgentMemoryBridge().buildFullStockDossier(sym, feat.daily?.closedBars || dBars);
    const text = notifierService.formatStockDossier(dossier, feat, shk, meta);
    await sendSafeTelegramMessage(chatId, text);
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi lấy hồ sơ ${sym}: ${e.message}`);
  }
}

async function handleLearningDashboardCommand(msg) {
  const chatId = msg.chat.id;
  try {
    const summary = getAgentMemoryBridge().getLearningDashboard();
    const text = notifierService.formatLearningDashboard(summary);
    await sendSafeTelegramMessage(chatId, text);
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi đọc Kho Tri Thức AI: ${e.message}`);
  }
}

async function handleOICommand(msg) {
  const chatId = msg.chat.id;
  try {
    const { buildOIEveningNotification } = require('./derivatives/oiTracker');
    const reply = buildOIEveningNotification();
    await bot.sendMessage(chatId, reply, { parse_mode: 'HTML', disable_web_page_preview: true });
  } catch (error) {
    await bot.sendMessage(chatId, '❌ Không thể lấy báo cáo OI & Vị thế lúc này.');
  }
}

async function handlePreATCCommand(msg) {
  const chatId = msg.chat.id;
  try {
    await bot.sendMessage(chatId, '⏳ Đang phân tích Realtime trước ATC (NN, Tay to, Đám đông)...');
    const { buildPreATCNotificationAsync } = require('./derivatives/oiTracker');
    const reply = await buildPreATCNotificationAsync();
    await bot.sendMessage(chatId, reply, { parse_mode: 'HTML', disable_web_page_preview: true });
  } catch (error) {
    await bot.sendMessage(chatId, '❌ Không thể lấy báo cáo Pre-ATC lúc này.');
  }
}

async function handlePostATCCommand(msg) {
  const chatId = msg.chat.id;
  try {
    await bot.sendMessage(chatId, '⏳ Đang phân tích Realtime chốt ATC & Vị thế qua đêm...');
    const { buildPostATCNotificationAsync } = require('./derivatives/oiTracker');
    const reply = await buildPostATCNotificationAsync();
    await bot.sendMessage(chatId, reply, { parse_mode: 'HTML', disable_web_page_preview: true });
  } catch (error) {
    await bot.sendMessage(chatId, '❌ Không thể lấy báo cáo Post-ATC lúc này.');
  }
}

// ─── VN30F V10 FORECAST HANDLERS (SRS Section 12.7) ───────────
async function handleF1Command(msg) {
  const chatId = msg.chat.id;
  try {
    const dataFetcher = require('./derivatives/dataFetcher');
    const { getAlertRuntime } = require('./derivatives/alertRuntime');
    const runtime = getAlertRuntime();
    const env = runtime.marketDataService?.getLastEnvelope();

    const price = env?.price || (await dataFetcher.fetchRealtimeFuturesPrice())?.price || 'N/A';
    const vn30 = (await dataFetcher.fetchRealtimeVN30Price())?.price || 'N/A';
    const basis = (typeof price === 'number' && typeof vn30 === 'number')
      ? `${price - vn30 >= 0 ? '+' : ''}${(price - vn30).toFixed(2)}đ`
      : 'N/A';

    const text = `🔮 <b>VN30F1M PROACTIVE AI V10 — TỔNG QUAN</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `💰 <b>Giá F1M:</b> <b>${price}</b> | <b>VN30:</b> ${vn30} | <b>Basis:</b> ${basis}\n` +
      `🛡️ <b>Chế độ bot:</b> ${runtime.config.mode} | <b>Alert-only:</b> ${runtime.config.alertOnly}\n` +
      `📡 <b>Dữ liệu:</b> ${env?.quality?.state || 'FRESH'} (${env?.source || 'VPS_SNAPSHOT'})\n\n` +
      `<i>Gõ <code>/f1path</code> để xem đường giá dự báo | <code>/f1flow</code> để xem xung lực cung cầu</i>`;

    await bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi lấy thông tin F1: ${e.message}`);
  }
}

async function handleF1PathCommand(msg) {
  const chatId = msg.chat.id;
  try {
    const text = `🛣️ <b>VN30F1M — ĐƯỜNG GIÁ DỰ BÁO ƯU TIÊN V10</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `Hệ thống Proactive Price Path Forecast Engine (PPFE) đang quét các mẫu tiền tín hiệu P01-P18.\n` +
      `Khi xuất hiện điểm bằng chứng đủ mạnh (Score >= 65/100, Margin >= 12), bot sẽ tự động phát [DỰ BÁO SỚM] về nhóm!`;
    await bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi lấy đường giá: ${e.message}`);
  }
}

async function handleF1FlowCommand(msg) {
  const chatId = msg.chat.id;
  try {
    const dataFetcher = require('./derivatives/dataFetcher');
    const flowEngine = require('./derivatives/flowEngine');
    const raw1m = await dataFetcher.fetchIntraday1m();
    const flow = raw1m ? flowEngine.analyzeFlow(raw1m) : null;

    let text = `🌊 <b>VN30F1M — DÒNG TIỀN & XUNG LỰC CUNG CẦU (FLOW)</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n`;

    if (flow) {
      const delta = flow.delta?.current || 0;
      const cvd = flow.cvd?.value || 0;
      text += `📊 <b>Proxy Delta Nến gần nhất:</b> ${delta >= 0 ? '+' : ''}${delta.toLocaleString()} HĐ\n` +
        `📈 <b>CVD Lũy kế phiên:</b> ${cvd >= 0 ? '+' : ''}${cvd.toLocaleString()} HĐ (${flow.cvd?.direction || 'FLAT'})\n` +
        `⚔️ <b>Phe áp đảo:</b> ${flow.aggression?.dominant || 'BALANCED'} (Tỷ lệ: ${flow.aggression?.ratio || 1})\n` +
        `💡 <i>Lưu ý: Dữ liệu dựa trên L0/L1 Signed-Volume Proxy.</i>`;
    } else {
      text += `Chưa đủ dữ liệu nến intraday để tính Flow.`;
    }

    await bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi lấy Flow: ${e.message}`);
  }
}

async function handleF1ZonesCommand(msg) {
  const chatId = msg.chat.id;
  try {
    const dataFetcher = require('./derivatives/dataFetcher');
    const fiboEngine = require('./derivatives/fibonacciLiquidityEngine');
    const m5 = await dataFetcher.fetchIntraday5m();
    const fibo = m5 ? fiboEngine.calculateDynamicFibonacci(m5, null, 1800) : null;

    let text = `🎯 <b>VN30F1M — BẢN ĐỒ VÙNG GIÁ TRỌNG YẾU (ZONES)</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n`;

    if (fibo && fibo.isAvailable) {
      text += `🏔️ <b>Đỉnh phiên:</b> ${fibo.sessionHigh}đ | <b>Đáy phiên:</b> ${fibo.sessionLow}đ (Biên: ${fibo.range}đ)\n` +
        `⚖️ <b>Fibo 50% Cân bằng:</b> ${fibo.f500}đ\n` +
        `🟡 <b>Golden Pocket (61.8%):</b> ${fibo.f618}đ\n` +
        `🔴 <b>Cản Fibo 78.6%:</b> ${fibo.f786}đ | <b>Fibo 100%:</b> ${fibo.f100}đ\n` +
        `🟢 <b>Hỗ trợ Fibo 38.2%:</b> ${fibo.f382}đ | <b>Fibo 23.6%:</b> ${fibo.f236}đ`;
    } else {
      text += `Đang tích lũy cấu trúc phiên mới, các mốc động đang được tính toán...`;
    }

    await bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi lấy Zones: ${e.message}`);
  }
}

async function handleF1StatsCommand(msg) {
  const chatId = msg.chat.id;
  try {
    const text = `📊 <b>VN30F1M — KIỂM TOÁN HIỆU SUẤT DỰ BÁO V10</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `• Chế độ: <b>SHADOW MODE</b> (Ghi nhận nhật ký kiểm chứng)\n` +
      `• Tiêu chuẩn: Hit-First trước Invalidation & trước Hạn (H5m/H15m)\n` +
      `• Cam kết: Minh bạch 100%, không che giấu dự báo sai hay quá hạn!`;

    await bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi lấy Stats: ${e.message}`);
  }
}

async function sendSafeTelegramMessage(chatId, message) {
  if (!message || message.length === 0) return;
  const maxLen = 4000;
  for (let i = 0; i < message.length; i += maxLen) {
    await bot.sendMessage(chatId, message.substring(i, i + maxLen), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
  }
}

function stopBotHandler() {
  if (bot) {
    try { bot.stopPolling(); } catch (e) { /* ignore */ }
    bot = null;
    console.log('💬 Bot Handler đã dừng (standby mode)');
  }
}


async function handleF1SsiVpsCommand(msg) {
  const chatId = msg.chat.id;
  try {
    const dataFetcher = require('./derivatives/dataFetcher');
    const orderFlowTracker = require('./derivatives/orderFlowTracker');

    const [futuresPrice, m1Data, oiData] = await Promise.all([
      dataFetcher.fetchRealtimeFuturesPrice().catch(() => null),
      dataFetcher.fetchIntraday1m('VN30F1M').catch(() => null),
      dataFetcher.fetchDerivativesOIData().catch(() => null),
    ]);

    const vnTime = dataFetcher.getVnTime();
    const todayStr = `${vnTime.getDate()}/${vnTime.getMonth() + 1}/${vnTime.getFullYear()}`;
    const hh = String(vnTime.getHours()).padStart(2, '0');
    const mm = String(vnTime.getMinutes()).padStart(2, '0');
    const timeLabel = `${hh}:${mm}`;

    const rawSsiFlow = await orderFlowTracker.fetchSSIMatchedFlow(futuresPrice?.symbol || 'VN30F1M').catch(() => null);
    const effectiveFlow = rawSsiFlow || orderFlowTracker.estimateMatchedFlowFromCandles(
      m1Data,
      futuresPrice?.lot || oiData?.f1mVolume || 0
    );
    let orderbook = futuresPrice?.orderbook || null;
    if ((!orderbook || !orderbook.hasTotalDepth) && rawSsiFlow && (rawSsiFlow.totalBidQty > 0 || rawSsiFlow.totalAskQty > 0)) {
      const bidVol = rawSsiFlow.totalBidQty;
      const askVol = rawSsiFlow.totalAskQty;
      const totalPending = bidVol + askVol;
      orderbook = {
        ...(orderbook || {}),
        bidVol,
        askVol,
        totalPending,
        bidPct: totalPending > 0 ? +((bidVol / totalPending) * 100).toFixed(1) : 50.0,
        askPct: totalPending > 0 ? +((askVol / totalPending) * 100).toFixed(1) : 50.0,
        hasTotalDepth: true,
      };
    }
    const ssiFlowInfo = orderFlowTracker.analyzeSSIMatchedFlow(effectiveFlow, timeLabel, todayStr);
    const vpsOrderbookInfo = orderFlowTracker.analyzeVPSOrderbook(orderbook, timeLabel, todayStr);

    const fmtC = orderFlowTracker.formatContracts;
    const fmtD = orderFlowTracker.formatDeltaContracts;

    let text = `📊 <b>VN30F1M — SSI KHỚP & VPS KÊ (${timeLabel})</b> | Giá: <b>${futuresPrice?.price?.toFixed(1) || 'N/A'}</b>\n`;

    if (ssiFlowInfo) {
      const srcTag = ssiFlowInfo.source === 'INTRADAY_TICK_FLOW' ? 'SSI/Ước Khớp' : 'SSI Khớp';
      text += `• 🔥 <b>${srcTag} (${fmtC(ssiFlowInfo.totalVol)} HĐ):</b> 🟢 <b>${fmtC(ssiFlowInfo.longVol)} L (${ssiFlowInfo.longPct}%)</b> | 🔴 <b>${fmtC(ssiFlowInfo.shortVol)} S (${ssiFlowInfo.shortPct}%)</b>`;
      if (ssiFlowInfo.hasDelta) {
        text += ` | Δ ${fmtD(ssiFlowInfo.deltaLong)} L / ${fmtD(ssiFlowInfo.deltaShort)} S`;
      }
      text += `\n`;
      if (ssiFlowInfo.topLongPrices?.length || ssiFlowInfo.topShortPrices?.length) {
        const fmtP = orderFlowTracker.formatTopPriceLevels;
        text += `  └ Top 3 khớp: 🟢 <b>${fmtP(ssiFlowInfo.topLongPrices)}</b> | 🔴 <b>${fmtP(ssiFlowInfo.topShortPrices)}</b>\n`;
      }
    } else if (futuresPrice?.lot > 0) {
      text += `• 🔥 <b>KL đã khớp (VPS):</b> <b>${fmtC(futuresPrice.lot)} HĐ</b>\n`;
    } else {
      text += `• 🔥 Chưa có KL khớp SSI/VPS.\n`;
    }

    if (vpsOrderbookInfo) {
      text += `• 📥 <b>VPS Chờ kê (Tổng sổ lệnh):</b> 🟢 <b>${fmtC(vpsOrderbookInfo.bidVol)} L (${vpsOrderbookInfo.bidPct}%)</b> | 🔴 <b>${fmtC(vpsOrderbookInfo.askVol)} S (${vpsOrderbookInfo.askPct}%)</b>`;
      if (vpsOrderbookInfo.hasDelta) {
        text += ` | Δ ${fmtD(vpsOrderbookInfo.deltaBid)} L / ${fmtD(vpsOrderbookInfo.deltaAsk)} S`;
      }
      if (futuresPrice?.lot > 0) {
        text += ` | Khớp VPS: <b>${fmtC(futuresPrice.lot)} HĐ</b>`;
      }
      text += `\n`;
    } else {
      text += `• 📥 Chưa có dữ liệu kê chờ VPS.\n`;
    }

    await bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi lấy chỉ số SSI/VPS: ${e.message}`);
  }
}

async function handlePsNotiCommand(msg) {
  const chatId = msg.chat.id;
  try {
    const intradaySignalEngine = require('./derivatives/intradaySignalEngine');
    await bot.sendMessage(chatId, '⚡ Đang tạo & bắn bản tin Radar PS mới nhất vào nhóm PS...');
    await intradaySignalEngine.runIntradaySignal({ label: 'Gọi nhanh từ Telegram' });
    await bot.sendMessage(chatId, '✅ Đã bắn xong bản tin Radar PS (có SSI & VPS)!');
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi bắn Radar PS: ${e.message}`);
  }
}

async function handleEntradeDemoCommand(msg, match) {
  const chatId = msg.chat.id;
  const action = String(match?.[2] || '').trim().toLowerCase();
  try {
    const { getDayManager, syncStateFromOms } = require('./derivatives/volumeScalper');
    const dm = getDayManager();

    if (action === 'sync' || action === 'reconcile') {
      await bot.sendMessage(chatId, '🔄 Đang đăng nhập & đối soát lại tài khoản Entrade Demo...');
      await dm.startMorningRoutine({ force: true });
      syncStateFromOms();
    }

    let liveBalanceText = 'N/A';
    let liveDealsText = 'Chưa truy vấn';
    if (dm?.client && dm.executionMode === 'DEMO') {
      try {
        if (!dm.client.token && !dm.client.isLoggedIn) {
          await dm.client.login();
        }
        if (dm.client.token || dm.client.isLoggedIn) {
          const bal = await dm.client.getAccountBalance().catch(() => null);
          const cash = bal?.totalCash ?? bal?.availableCash ?? bal?.cashBalance ?? bal?.equity ?? dm.currentEquity;
          if (Number.isFinite(Number(cash)) && Number(cash) > 0) {
            liveBalanceText = `${Math.round(Number(cash)).toLocaleString('vi-VN')}đ`;
          }
          const dealsRes = await dm.client.getDealsResult().catch(() => ({ success: false, data: [] }));
          const dealsOk = Boolean(dealsRes?.success ?? dealsRes?.ok);
          const dealsList = Array.isArray(dealsRes?.data)
            ? dealsRes.data
            : (Array.isArray(dealsRes?.deals) ? dealsRes.deals : []);
          if (dealsOk) {
            const openDeals = dealsList.filter((d) => {
              const status = String(d?.status || '').toUpperCase();
              const closed = ['CLOSED', 'DONE', 'COMPLETED', 'SETTLED', 'CANCELLED'].includes(status);
              const openQty = Math.max(0, Number(d?.openQuantity ?? (Number(d?.quantity || 0) - Number(d?.closedQuantity || 0))));
              return !closed && openQty > 0;
            });
            if (openDeals.length === 0) {
              liveDealsText = '0 HĐ (FLAT)';
            } else {
              liveDealsText = openDeals.map((d) => {
                const rawSide = String(d?.side || d?.position || '').toUpperCase();
                const side = (rawSide === 'NB' || rawSide === 'BUY' || rawSide === 'LONG') ? 'LONG' : 'SHORT';
                const qty = Math.max(0, Number(d?.openQuantity ?? (Number(d?.quantity || 0) - Number(d?.closedQuantity || 0))));
                const px = Number(d?.costPrice || d?.averageCostPrice || d?.avgPrice || d?.openPrice || 0);
                return `${side} ${qty} HĐ ${d?.symbol || 'VN30F1M'} @ ${px > 0 ? px.toFixed(1) : 'N/A'}`;
              }).join(' | ');
            }
          } else {
            liveDealsText = `⚠️ Lỗi đọc deals (${dealsRes?.code || dealsRes?.error || 'UNKNOWN'})`;
          }
        } else {
          liveDealsText = `⚠️ Chưa đăng nhập Entrade (${dm.lastMorningError || 'LOGIN_FAILED'})`;
        }
      } catch (e) {
        liveDealsText = `⚠️ ${e.message}`;
      }
    }

    const pos = dm?.activePosition || null;
    const profitTierStatus = typeof dm?.getDailyProfitTierStatus === 'function' ? dm.getDailyProfitTierStatus() : null;
    const rev = process.env.RENDER_GIT_COMMIT ? String(process.env.RENDER_GIT_COMMIT).slice(0, 7) : 'local';
    const lines = [
      `🤖 <b>TRẠNG THÁI ENTRADE DEMO OMS</b>`,
      `• <b>Chế độ:</b> ${dm?.executionMode || config.executionMode} | DemoEnabled: ${config.entradeDemoEnabled ? 'ON' : 'OFF'} | Mặc định: <b>${dm?.defaultContracts || 5} HĐ</b>`,
      `• <b>Khung giám sát:</b> <b>08:45–14:45</b> (ATO 08:45 | Cung cầu từ 09:00 | Đều tới 14:19, chậm lại sau 14:19)`,
      `• <b>OMS State:</b> <code>${dm?.omsState || 'N/A'}</code>${dm?.isHalted ? ` 🛑 HALT (${dm.haltReason || 'UNKNOWN'})` : ' ✅ Sẵn sàng'}`,
      ...(profitTierStatus ? [`• <b>Quản trị lãi ngày:</b> ${profitTierStatus.label}`] : []),
      `• <b>Đối soát đầu ngày gần nhất:</b> ${dm?.lastMorningDate || 'Chưa chạy hôm nay'}`,
      `• <b>Sàn Entrade (Live):</b> ${liveDealsText}`,
      `• <b>Số dư khả dụng:</b> ${liveBalanceText}`,
    ];

    if (pos) {
      const qty = Number(pos.confirmedQty || pos.qty || 0);
      const entry = Number(pos.avgEntryPrice || pos.entryPrice || 0);
      const sl = Number(pos.hardStop || pos.slPrice || 0);
      lines.push(
        `• <b>Vị thế Bot đang giữ:</b> <b>${pos.side} ${qty} HĐ</b> (${pos.contractId || 'VN30F1M'}) @ <b>${entry > 0 ? entry.toFixed(1) : 'N/A'}</b>`,
        `  └ SL: <b>${sl > 0 ? sl.toFixed(1) : 'N/A'}</b> | TP1: <b>${pos.tp1 ? Number(pos.tp1).toFixed(1) : 'N/A'}</b>${pos.tp1Hit ? '✅' : ''} | TP2: <b>${pos.tp2 ? Number(pos.tp2).toFixed(1) : 'N/A'}</b>${pos.tp2Hit ? '✅' : ''} | TP3: <b>${pos.tp3 ? Number(pos.tp3).toFixed(1) : 'N/A'}</b>`
      );
    } else {
      lines.push(`• <b>Vị thế Bot đang giữ:</b> Trống vị thế (FLAT) — đang rình điểm vào mới`);
    }

    if (dm?.lastMorningError) {
      lines.push(`• ⚠️ <b>Lỗi 08:59 gần nhất:</b> <code>${String(dm.lastMorningError).slice(0, 140)}</code>`);
    }
    if (dm?.lastCloseError) {
      lines.push(`• ⚠️ <b>Lỗi đóng lệnh gần nhất:</b> <code>${String(dm.lastCloseError).slice(0, 140)}</code>`);
    }
    if (dm?.lastEntryRejectReason) {
      lines.push(`• ⚠️ <b>Từ chối mở lệnh gần nhất:</b> <code>${String(dm.lastEntryRejectReason).slice(0, 140)}</code>`);
    }
    try {
      const scalperMod = require('./derivatives/volumeScalper');
      const diag = typeof scalperMod.getDiagnostics === 'function' ? scalperMod.getDiagnostics() : null;
      if (diag) {
        const retestLine = diag.pendingRetestWatch
          ? `• <b>Kiểm định 15s–2p:</b> ⏳ Đang chờ <b>${diag.pendingRetestWatch.direction} (${diag.pendingRetestWatch.timeframe})</b> @ ${diag.pendingRetestWatch.triggerPrice} (${diag.pendingRetestWatch.elapsedSec}s | ${diag.pendingRetestWatch.barsObserved}p${diag.pendingRetestWatch.isFirstTradeOfDay ? ' | Lệnh #1' : ''})`
          : `• <b>Kiểm định 15s–2p:</b> Canh <b>${diag.retestWatchesArmedToday ?? 0}</b> | Khớp <b>${diag.retestConfirmedToday ?? 0}</b> | Veto ≥90% <b>${diag.retestTrapVetoesToday ?? 0}</b> | Hết hạn <b>${diag.retestTimeoutsToday ?? 0}</b>`;
        lines.push(
          `• <b>Engine Scalper:</b> Timer ${diag.timerActive && diag.fastTimerActive ? '🟢 RUNNING' : '🔴 STOPPED'} | Nến hôm nay: <b>${diag.bars1mProcessedToday}</b> (1M: ${diag.last1mBarTime || '--:--'}) / <b>${diag.bars5mProcessedToday}</b> (5M: ${diag.last5mBarTime || '--:--'})`,
          `• <b>Tín hiệu hôm nay:</b> Ứng viên <b>${diag.candidateSignalsToday}</b> | Gửi mở <b>${diag.openAttemptsToday}</b> | Khớp mở <b>${diag.openSuccessToday}</b> | Regime: <code>${diag.dominanceDayType || 'SIDEWAY'}</code>`,
          retestLine
        );
        if (diag.v16Enabled && diag.v16Status) {
          const v16s = diag.v16Status.sniper || {};
          const v16b = diag.v16Status.cashAndBasis?.basket || null;
          const v16m = diag.v16Status.cashAndBasis?.metrics || null;
          const amBox = v16s.boxes?.AM ? `${v16s.boxes.AM.fLow}–${v16s.boxes.AM.fHigh}` : 'Đang lập';
          const pmBox = v16s.boxes?.PM ? `${v16s.boxes.PM.fLow}–${v16s.boxes.PM.fHigh}` : 'Chờ 13:15';
          const ambTxt = v16s.armedAmbush
            ? `🎯 Đang gài <b>${v16s.armedAmbush.side}</b> @ <b>${v16s.armedAmbush.limitPrice}</b> (rũ &lt;= ${v16s.armedAmbush.ambushTriggerPx})`
            : `Gài ${v16s.stats?.ambushesArmedToday ?? 0} | Khớp ${v16s.stats?.ambushesFilledToday ?? 0} | Hủy 0đ ${v16s.stats?.ambushesCancelledByCashToday ?? 0}`;
          const cashTxt = v16b?.available
            ? `Top12 🟢${v16b.top12Green}/🔴${v16b.top12Red} | Bull ${v16b.weightedBullPct}%`
            : 'Chờ bảng điện';
          const stretchTxt = v16m?.available ? `${v16m.basisStretch3m >= 0 ? '+' : ''}${v16m.basisStretch3m}đ` : 'N/A';
          lines.push(
            `• <b>🦅 V16 Apex Sniper (${v16s.selectivityMode || 'APEX_SNIPER'}):</b> Hộp AM <code>${amBox}</code> | PM <code>${pmBox}</code> | ${ambTxt}`,
            `  └ <b>Rổ VN30 Cơ Sở:</b> ${cashTxt} | BasisStretch 3p: <code>${stretchTxt}</code> | Dùng <code>/v16</code> xem chi tiết`
          );
        }
      }
    } catch (_) { /* optional diagnostics */ }
    const svcName = process.env.RENDER_SERVICE_NAME || 'local';
    lines.push(`• <i>Service: ${svcName} | Build: ${rev} | Dùng <code>/demo sync</code> để đối soát lại ngay</i>`);

    await bot.sendMessage(chatId, lines.join('\n'), { parse_mode: 'HTML' });
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi kiểm tra Entrade Demo: ${e.message}`);
  }
}

function formatV16StatusMessage(v16Status, scalperState = null) {
  const s = v16Status?.sniper || {};
  const cb = v16Status?.cashAndBasis || {};
  const m = cb.metrics || null;
  const b = cb.basket || null;
  const ns = v16Status?.newsShock || {};
  const gg = v16Status?.geminiGate || {};
  const am = s.boxes?.AM || null;
  const pm = s.boxes?.PM || null;
  const am2 = s.secondaryBoxes?.AM2 || null;
  const pm2 = s.secondaryBoxes?.PM2 || null;
  const amb = s.armedAmbush || null;
  const stats = s.stats || {};

  const amTxt = am
    ? `F1 <b>${am.fLow}–${am.fHigh}</b> (${am.fWidth}đ)${am.hasSpot ? ` | Spot <code>${am.sLow}–${am.sHigh}</code>` : ''}`
    : '⏳ Chưa hoàn tất (khóa nhiễu 09:00–09:30)';
  const pmTxt = pm
    ? `F1 <b>${pm.fLow}–${pm.fHigh}</b> (${pm.fWidth}đ)${pm.hasSpot ? ` | Spot <code>${pm.sLow}–${pm.sHigh}</code>` : ''}`
    : '⏳ Chờ dựng hộp 13:00–13:15';

  const lines = [
    `🦅 <b>VN30F1M V16 APEX SNIPER — EXECUTIVE DASHBOARD</b>`,
    `• <b>Trạng thái:</b> ${v16Status?.enabled ? '🟢 ACTIVE (4+1 Harvest Bất Bại)' : '⚪ OFF'} | Chế độ lọc: <code>${s.selectivityMode || 'APEX_SNIPER'}</code> | Nghỉ trưa 11:23: <code>${ns.lunchMode || 'PROTECTED_RUNNER_ONLY'}</code>`,
    `• <b>Hộp Cân Bằng Sáng (AM 09:00–09:30):</b> ${amTxt}`,
    ...(am2 ? [`• <b>Hộp Tái Cân Bằng Sáng (AM2 09:35–09:49):</b> F1 <b>${am2.fLow}–${am2.fHigh}</b> (${am2.fWidth}đ) ${am2.widthValid ? '✅' : '⚪'}`] : []),
    `• <b>Hộp Cân Bằng Chiều (PM 13:00–13:15):</b> ${pmTxt}`,
    ...(pm2 ? [`• <b>Hộp Tái Cân Bằng Chiều (PM2 13:27–13:40):</b> F1 <b>${pm2.fLow}–${pm2.fHigh}</b> (${pm2.fWidth}đ) ${pm2.widthValid ? '✅' : '⚪'}`] : []),
  ];

  if (amb) {
    lines.push(
      `• <b>🎯 Ổ Phục Kích Đang Gài:</b> <b>${amb.side}</b> [${amb.windowTag}] @ Limit <b>${amb.limitPrice}</b> (Kích hoạt rũ: <code>${amb.ambushTriggerPx}</code> | SL: <code>${amb.hardStop}</code> | Score: <b>${amb.sniperScore}</b>)`
    );
  } else {
    lines.push(
      `• <b>🎯 Ổ Phục Kích:</b> Đang rình phá hộp thật (${scalperState?.standAsideReason || 'Chưa gài ổ'})`
    );
  }

  if (b?.available) {
    lines.push(
      `• <b>🏦 Rổ 30 Mã VN30 (Free-Float Weighted):</b> Xanh <b>${b.greenCount}</b> / Đỏ <b>${b.redCount}</b> (${b.totalStocks} mã) | Top-12 Trụ: 🟢<b>${b.top12Green}</b> / 🔴<b>${b.top12Red}</b> | Trọng số Mua <b>${b.weightedBullPct}%</b> vs Bán <b>${b.weightedBearPct}%</b>`
    );
  } else {
    lines.push(`• <b>🏦 Rổ 30 Mã VN30:</b> Đang chờ luồng bảng điện 30 mã cơ sở...`);
  }

  if (m?.available) {
    const flagTxt = m.manipulationFlag
      ? ` 🚨 <b>${m.manipulationFlag}</b>`
      : ' ✅ Đồng pha';
    lines.push(
      `• <b>📐 Độ Căng Basis (F1 vs VN30 Spot):</b> F1 <b>${m.f1Price}</b> | Spot <b>${m.spotPrice}</b> | Basis <code>${m.basis >= 0 ? '+' : ''}${m.basis}đ</code> | Stretch 1p/3p/5p: <code>${m.basisStretch1m >= 0 ? '+' : ''}${m.basisStretch1m}đ / ${m.basisStretch3m >= 0 ? '+' : ''}${m.basisStretch3m}đ / ${m.basisStretch5m >= 0 ? '+' : ''}${m.basisStretch5m}đ</code>${flagTxt}`
    );
  }

  const shockState = ns.lastEvaluatedShock?.state || 'NEUTRAL';
  lines.push(
    `• <b>📰 Cầu Chì Tin Vĩ Mô 24/7 &amp; 12:55 Re-Anchor:</b> Shock: <code>${shockState}</code> | Re-Anchor trưa: <code>${ns.lastMiddayReAnchorDate || 'Chưa tới 12:55'}</code>`,
    `• <b>🧠 Gemini Sniper Gate (&lt;1.8s):</b> ${v16Status?.geminiGateEnabled ? '🟢 ON' : '⚪ OFF'} | Duyệt <b>${gg.approvedCount ?? 0}</b> | Chặn Trap <b>${gg.vetoedCount ?? 0}</b> | Fallback <b>${gg.fallbackCount ?? 0}</b>`,
    `• <b>📊 Kỷ Luật Phiên Hôm Nay:</b> Gài ổ <b>${stats.ambushesArmedToday ?? 0}</b> | Khớp <b>${stats.ambushesFilledToday ?? 0}</b> | Hủy bẫy 0đ nhờ Cơ sở <b>${stats.ambushesCancelledByCashToday ?? 0}</b> | Bắt Trap Basis <b>${stats.basisTrapSignalsToday ?? 0}</b>`,
    `• <i>Đổi chế độ nhanh: <code>/v16 apex</code> (Chuẩn 80%+ WR) | <code>/v16 active</code> | <code>/v16 lunch_runner</code> | <code>/v16 lunch_close</code></i>`
  );

  return lines.join('\n');
}

async function handleV16SniperCommand(msg, match) {
  const chatId = msg.chat.id;
  const subArg = String(match?.[2] || '').trim().toLowerCase();
  try {
    const volumeScalper = require('./derivatives/volumeScalper');
    const engines = volumeScalper.getV16Engines();
    let notice = '';

    if (subArg === 'apex') {
      engines.sniperEngine.setSelectivityMode('APEX_SNIPER');
      notice = '✅ Đã chuyển V16 sang chế độ <b>APEX_SNIPER</b> (Bắn tỉa cực khắt khe 1–2 lệnh/ngày, ưu tiên tỷ lệ thắng ≥ 80% + Thu hoạch 4+1).\n\n';
    } else if (subArg === 'active') {
      engines.sniperEngine.setSelectivityMode('ACTIVE_SNIPER');
      notice = '✅ Đã chuyển V16 sang chế độ <b>ACTIVE_SNIPER</b> (Linh hoạt 2–4 lệnh/ngày, vẫn giữ khóa 30 mã VN30 Cơ Sở &amp; Thu hoạch 4+1).\n\n';
    } else if (subArg === 'lunch_runner') {
      engines.newsBridge.setLunchMode('PROTECTED_RUNNER_ONLY');
      notice = '✅ Đã đặt Lá chắn 11:23: <b>PROTECTED_RUNNER_ONLY</b> (Đóng mọi vị thế chưa chốt TP1, chỉ giữ tối đa 1 HĐ Runner đệm ≥ +4.5đ).\n\n';
    } else if (subArg === 'lunch_close') {
      engines.newsBridge.setLunchMode('CLOSE_ALL_1123');
      notice = '✅ Đã đặt Lá chắn 11:23: <b>CLOSE_ALL_1123</b> (Đóng sạch 100% vị thế trước 11:25 nghỉ trưa).\n\n';
    }

    const v16Status = volumeScalper.getV16Status();
    const scalperState = volumeScalper.getState();
    await bot.sendMessage(chatId, notice + formatV16StatusMessage(v16Status, scalperState), { parse_mode: 'HTML' });
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi đọc /v16: ${e.message}`);
  }
}

function formatV14StatusMessage(summary, state) {
  const last = summary?.lastDecision || null;
  const dec = last?.decision || null;
  const reg = last?.regimeInfo || null;
  const sdm = last?.supplyDemandMomentum || null;
  const ws = summary?.watchedSetup || dec?.watchedSetup || null;
  const bridge = summary?.executionBridge || {};
  const quote = state?.lastQuote || null;
  const vpsAgeSec = quote?.receivedTs ? Math.round((Date.now() - quote.receivedTs) / 1000) : null;
  const vpsFresh = vpsAgeSec !== null && vpsAgeSec <= 15 && Boolean(quote?.orderbook);
  const ssiFresh = Boolean(last?.behaviorRadar?.aggressorUsed);

  const lines = [
    `🛰️ <b>V14 / V15 EXECUTIVE STATUS</b>`,
    `• <b>Chế độ:</b> <code>${summary?.mode || (summary?.enabled ? 'SHADOW' : 'OFF')}</code> | ExecutionBridge: <code>${bridge.enabled ? bridge.mode : 'OFF (Shadow Only)'}</code>`,
    `• <b>Hợp đồng:</b> <code>${last?.contract || quote?.contractId || 'Chưa đồng bộ'}</code> | Giá: <b>${last?.price ?? quote?.price ?? 'N/A'}</b>`,
    `• <b>Regime:</b> <code>${reg?.regime || 'CHƯA CÓ DỮ LIỆU'}</code> (Conf: ${reg?.confidence ?? 0} | Vol/Base: ${reg?.vol_vs_baseline ?? 'N/A'}x)` +
      (reg?.macro_box ? ` | MacroBox: <code>${reg.macro_box.low}-${reg.macro_box.high} (${reg.macro_box.width_pts}đ)</code>` : ''),
    `• <b>Trạng thái FSM:</b> <code>${summary?.currentState || dec?.state || 'FLAT'}</code> | Action: <code>${dec?.action || 'N/A'}</code>`,
  ];

  if (sdm) {
    lines.push(
      `• <b>Cung-Cầu &amp; Động lượng:</b> <b>${sdm.dominantSide}</b> (<code>${sdm.dominanceScore >= 0 ? '+' : ''}${sdm.dominanceScore}</code>) | RSI: <b>${sdm.rsi}</b> | MACD Hist: <b>${sdm.macd?.histogram ?? 0}</b>` +
      (sdm.divergence?.type && sdm.divergence.type !== 'NONE' ? ` | ⚡ Div: <code>${sdm.divergence.type}</code>` : '') +
      ` | Book: <code>${sdm.orderbookSummary?.available ? sdm.orderbookSummary.imbalance : 'N/A'}</code> | Flow: <code>${sdm.aggressorSummary?.available ? sdm.aggressorSummary.imbalance : 'N/A'}</code>`
    );
  }

  if (ws) {
    const ttlMin = Number.isFinite(ws.expiresAtTs) ? Math.max(0, Math.round((ws.expiresAtTs - Date.now()) / 60000)) : 'N/A';
    lines.push(
      `• <b>Vùng chờ (watchedSetup):</b> <b>${ws.side}</b> @ <code>${ws.zonePrice}</code> | Stage: <code>${ws.stage}</code>` +
      (ws.sweepExtremePrice ? ` | Sweep: <code>${ws.sweepExtremePrice}</code> (${ws.sweepDepthPts}đ)` : '') +
      ` | TTL còn: ${ttlMin}p`
    );
  } else {
    lines.push(`• <b>Vùng chờ (watchedSetup):</b> Trống (chưa khóa vùng quét)`);
  }

  lines.push(
    `• <b>Dữ liệu live:</b> VPS Orderbook ${vpsFresh ? `✅ Tươi (${vpsAgeSec}s)` : '⚠️ Stale/Chưa có'} | SSI Flow ${ssiFresh ? '✅ Aggressor Live' : '⚠️ Fallback/OHLCV'}`,
    `• <b>An toàn:</b> LiveBrokerCalls = <b>${summary?.liveBrokerCalls ?? 0}</b> | Đã chặn (Veto): <b>${bridge.vetoCount ?? 0}</b>`
  );
  return lines.join('\n');
}

function formatV14ReportMessage(summary) {
  const j = summary?.journal || {};
  const byAction = j.byAction || {};
  const bridge = summary?.executionBridge || {};
  const goodSkips = Number(summary?.goodSkips || 0);
  const missed = Number(j.missedOpportunitiesCount || 0);
  const noiseSl = Number(j.noiseStopOutsCount || 0);
  const recordedTrades = Number(j.recordedTradesCount || 0);
  const noiseRatio = recordedTrades > 0 ? `${((noiseSl / recordedTrades) * 100).toFixed(1)}%` : '0.0%';
  const topReasons = (j.topReasons || []).slice(0, 4).map(r => `${r.code} (${r.count})`).join(', ') || 'Chưa có';

  const lines = [
    `📊 <b>V14 / V15 SHADOW &amp; EXECUTION REPORT</b>`,
    `• <b>Chế độ:</b> <code>${summary?.mode || (summary?.enabled ? 'SHADOW' : 'OFF')}</code> | Execution: <code>${bridge.enabled ? bridge.mode : 'OFF'}</code>`,
    `• <b>Tổng chu kỳ phân tích:</b> <b>${j.totalCycles || 0}</b> (ENTER: ${byAction.ENTER || 0} | WAIT: ${byAction.WAIT || 0} | NO_TRADE: ${byAction.NO_TRADE || 0})`,
    `• <b>Số lệnh bị V14 chặn (Veto):</b> <b>${bridge.vetoCount || 0}</b> (Cho qua: ${bridge.allowedCount || 0})`,
    `• <b>Good Skip vs Missed Opportunity:</b> <b>${goodSkips}</b> Good Skip / <b>${missed}</b> Missed`,
    `• <b>Noise Stop-Out Ratio:</b> <b>${noiseRatio}</b> (${noiseSl} lệnh)`,
    `• <b>PnL Shadow vs Baseline:</b> <b>${(summary?.shadowNetPts || 0) >= 0 ? '+' : ''}${summary?.shadowNetPts || 0}đ</b> vs <b>${(summary?.baselineNetPts || 0) >= 0 ? '+' : ''}${summary?.baselineNetPts || 0}đ</b>`,
    `• <b>Top lý do:</b> <code>${topReasons}</code>`,
    `• <i>Dùng <code>/v14status</code> để xem trạng thái FSM realtime</i>`,
  ];
  return lines.join('\n');
}

async function handleV14StatusCommand(msg) {
  const chatId = msg.chat.id;
  try {
    const volumeScalper = require('./derivatives/volumeScalper');
    const summary = volumeScalper.getV14ShadowSummary();
    const state = volumeScalper.getState();
    await bot.sendMessage(chatId, formatV14StatusMessage(summary, state), { parse_mode: 'HTML' });
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi đọc /v14status: ${e.message}`);
  }
}

async function handleV14ReportCommand(msg) {
  const chatId = msg.chat.id;
  try {
    const volumeScalper = require('./derivatives/volumeScalper');
    const summary = volumeScalper.getV14ShadowSummary();
    await bot.sendMessage(chatId, formatV14ReportMessage(summary), { parse_mode: 'HTML' });
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi đọc /v14report: ${e.message}`);
  }
}

async function handleMorningPlanV2Command(msg) {
  const chatId = msg.chat.id;
  try {
    await bot.sendMessage(
      chatId,
      '🌅 Đang tổng hợp VN30F1M + vĩ mô thế giới & lập <b>Plan PS đầu ngày ngắn gọn (≤ 20 dòng: Fibo, S/R, điểm vào MUA/BÁN)</b>...',
      { parse_mode: 'HTML' }
    );
    const { runMorningAnalystV2Job } = require('./derivatives/morningAnalystV2Service');
    const res = await runMorningAnalystV2Job({
      sendTelegram: true,
      chatId,
      force: true,
    });
    if (!res?.delivered) {
      await bot.sendMessage(chatId, '⚠️ Đã tạo xong báo cáo nhưng một số trang gửi Telegram chưa thành công.');
    }
  } catch (e) {
    await bot.sendMessage(chatId, `❌ Lỗi chạy /morningplan: ${e.message}`);
  }
}

module.exports = {
  startBotHandler,
  stopBotHandler,
  formatV16StatusMessage,
  formatV14StatusMessage,
  formatV14ReportMessage,
};
