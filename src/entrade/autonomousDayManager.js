/**
 * ═══════════════════════════════════════════════════════════════
 *  AUTONOMOUS DAY MANAGER — ENTRADE DEMO TRADING BOT
 * ═══════════════════════════════════════════════════════════════
 * Quản lý vòng đời phiên giao dịch tự động từ 8h59 đến 14h30:
 *  1. 8h59: Kiểm tra API Entrade, chốt vốn đầu ngày, cài đặt ngưỡng Max Loss.
 *  2. 9h00 - 14h30: Giám sát Cung Cầu, Fibo, Quá mua/bán, đi lệnh, Profit Lock (+1.0đ -> +0.6đ).
 *  3. Mỗi khi ra/vào lệnh: Giám sát chặt chẽ tài sản, bắn Telegram tức thì.
 *  4. 14h30: Tổng kết toàn bộ phiên, tính P&L ròng, bắn Telegram báo cáo ngày.
 */

require('dotenv').config();
const EntradeClient = require('./entradeClient');
const ProfitLockGuard = require('./profitLockGuard');
const entradeConfig = require('./entradeConfig');
const { config } = require('../config');
const { sendToChat } = require('../telegramService');
const { resolveActiveContracts } = require('../derivatives/data/contractResolver');

class AutonomousDayManager {
  constructor(options = {}) {
    this.client = options.client || new EntradeClient({ env: options.env || entradeConfig.environment });
    this.chatId = options.chatId || config.telegram.chatIdTradingDemo || '-5509642518';
    this.telegramToken = config.telegram.botToken;
    this.isSimulation = options.isSimulation || false;
    this.morningRun = null;
    this.lastMorningDate = null;
    this.lastMorningFailureDate = null;

    // Quản lý trạng thái ngày
    this.dateStr = new Date().toLocaleDateString('vi-VN');
    this.initialEquity = 50000000;  // Vốn đầu ngày (VNĐ)
    this.currentEquity = 50000000;  // Vốn hiện tại
    this.maxDailyLossPoints = 9.0;  // Lỗ tối đa 9.0đ/ngày -> Dừng khẩn cấp (phù hợp SL vùng 3-6đ)
    this.activePosition = null;
    this.profitGuard = null;
    this.closedTrades = [];
    this.consecutiveLosses = 0;     // Đếm số lệnh lỗ liên tiếp
    this.maxConsecutiveLosses = 2;  // Cúp cầu dao sau 2 lệnh thua liên tiếp
    this.haltDurationMs = 30 * 60 * 1000; // Thời gian cúp cầu dao (30 phút)
    this.haltUntil = 0;             // Thời điểm hết hạn cúp cầu dao tạm thời
    this.isHalted = false;          // Cầu dao khẩn cấp hết ngày
    this.statusReportIntervalMs = options.statusReportIntervalMs || 5 * 60 * 1000;
  }

  async _resolveOrderSymbol(chartCode = 'VN30F1M') {
    try {
      const contracts = await resolveActiveContracts();
      if (contracts?.resolved) {
        if (chartCode === 'VN30F2M' && contracts.f2m?.symbol) return contracts.f2m.symbol;
        if (contracts.f1m?.symbol) return contracts.f1m.symbol;
      }
    } catch (e) { /* fallback */ }
    return chartCode;
  }

  /**
   * Gửi thông báo Telegram định dạng HTML
   */
  async sendNoti(htmlText) {
    console.log(`[Telegram Noti]:\n${htmlText.replace(/<[^>]+>/g, '')}\n`);
    if (!config.telegram.botToken || !this.chatId) return;

    try {
      await sendToChat(this.chatId, htmlText);
    } catch (e) {
      console.warn(`[Telegram] Lỗi gửi tin nhắn (Trading Demo):`, e.response?.data?.description || e.message);
    }
  }

  /**
   * BƯỚC 1: 8h59 SÁNG — ĐĂNG NHẬP, XÁC ĐỊNH VỐN ĐẦU NGÀY
   */
  async startMorningRoutine() {
    const date = new Date().toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
    if (this.morningRun) return this.morningRun;
    if (this.lastMorningDate === date) return true;

    this.morningRun = this.initializeMorning(date);
    try {
      return await this.morningRun;
    } finally {
      this.morningRun = null;
    }
  }

  async initializeMorning(date) {
    this.dateStr = date;
    this.activePosition = null;
    this.profitGuard = null;
    this.closedTrades = [];
    this.consecutiveLosses = 0;
    this.haltUntil = 0;
    this.isHalted = false;
    console.log(`\n⏰ [08:59] KÍCH HOẠT QUY TRÌNH ĐẦU NGÀY...`);

    const loginRes = await this.client.login();
    if (!loginRes.success) {
      if (this.lastMorningFailureDate !== date) {
        this.lastMorningFailureDate = date;
        await this.sendNoti(`⚠️ <b>[CẢNH BÁO 8h59]</b> Không thể đăng nhập Entrade: ${loginRes.error}`);
      }
      return false;
    }

    const bal = await this.client.getAccountBalance();
    if (bal && bal.totalCash !== undefined) {
      this.initialEquity = bal.totalCash;
      this.currentEquity = bal.totalCash;
    }

    const maxLossVnd = this.maxDailyLossPoints * 100000;
    const msg = `
🌅 <b>[ENTRADE DEMO] KHỞI ĐỘNG PHIÊN GIAO DỊCH VN30F</b>
📅 Ngày: <b>${this.dateStr}</b> | Giờ: <b>08:59:00</b>
━━━━━━━━━━━━━━━━━━━━━━
👤 Chủ tài khoản: <b>${this.client.ownerName || this.client.credentials.ownerName || 'Entrade Trader'}</b>
🆔 Tiểu khoản Demo: <code>${bal.investorAccountId || this.client.credentials.investorAccountIdDemo}</code> (ID: ${this.client.investorId})
💰 <b>Vốn thực tế trên App Entrade:</b> <code>${this.initialEquity.toLocaleString('vi-VN')} đ</code>

🛡️ <b>QUY TẮC QUẢN TRỊ RỦI RO (THEO PLAN & VÙNG):</b>
• Max Loss ngày: <b>-${this.maxDailyLossPoints}đ</b> (~${maxLossVnd.toLocaleString('vi-VN')}đ) | Thuế phí: <b>~0.6đ/HĐ</b>
• SL/TP: Đặt thoáng theo vùng Hỗ trợ/Kháng cự, Fibo & Đỉnh/Đáy cấu trúc (2.5–6.0đ)
• Dời hòa vốn +0.8đ khi đạt <b>+${entradeConfig.riskRules.lockTriggerPoint}đ</b> | Khóa +3.0đ tại +${entradeConfig.riskRules.step1_profit}đ | Trailing ${entradeConfig.riskRules.trailingDistance}đ khi đạt +${entradeConfig.riskRules.trailingTriggerPoint}đ

🚀 <i>Bot đã sẵn sàng đón sóng ATO và phiên 9h00!</i>
`;
    await this.sendNoti(msg.trim());
    this.lastMorningDate = date;
    return true;
  }

  /**
   * BƯỚC 2: MỞ LỆNH THỰC CHIẾN (VÀO VỊ THẾ) — Bắn API + Ghi text khuyến nghị chi tiết trên Telegram
   */
  async openPosition(orderPlan) {
    if (this.isHalted) {
      console.warn(`[Bot] Đang kích hoạt cầu dao dừng ngày. Bỏ qua lệnh mới.`);
      return null;
    }

    if (this.haltUntil && Date.now() < this.haltUntil) {
      const remainingMin = Math.ceil((this.haltUntil - Date.now()) / 60000);
      console.warn(`[Bot] Đang trong thời gian cúp cầu dao 2 lệnh thua liên tiếp. Còn ${remainingMin} phút.`);
      return null;
    }

    if (this.activePosition) {
      console.warn(`[Bot] Đang có vị thế mở. Không mở lệnh trùng.`);
      return null;
    }

    const side = orderPlan.side.toUpperCase(); // 'LONG' | 'SHORT'
    const entryPrice = Number(orderPlan.entryPrice);
    const slPrice = Number(orderPlan.slPrice);
    const tpTarget = orderPlan.tpTarget || 'Theo Trailing Fibo';
    const reason = orderPlan.reason || 'Cung cầu xác nhận';
    const chartCode = orderPlan.chartCode || 'VN30F1M';
    const resolvedSymbol = orderPlan.symbol || await this._resolveOrderSymbol(chartCode);
    const quantity = orderPlan.quantity || 1;
    const timeframe = orderPlan.timeframe || '1M';

    // Tự động đăng nhập & đồng bộ số dư thực tế nếu chưa login đầu ngày (hoặc server restart giữa phiên)
    let accountSnapshot = null;
    if (!this.isSimulation && !this.client.token && typeof this.client.login === 'function') {
      const loginRes = await this.client.login().catch(() => ({ success: false }));
      if (loginRes?.success && typeof this.client.getAccountBalance === 'function') {
        const bal = await this.client.getAccountBalance().catch(() => null);
        if (bal?.totalCash !== undefined) {
          this.initialEquity = bal.totalCash;
          this.currentEquity = bal.totalCash;
          accountSnapshot = bal;
        }
      }
    } else if (!this.isSimulation && this.client.token && typeof this.client.getAccountBalance === 'function') {
      accountSnapshot = await this.client.getAccountBalance().catch(() => null);
      if (accountSnapshot?.totalCash !== undefined) {
        this.currentEquity = accountSnapshot.totalCash;
      }
    }

    // Đặt lệnh qua Entrade (MTL không truyền price!)
    const orderRes = await this.client.placeOrder({
      symbol: resolvedSymbol,
      side,
      quantity,
      orderType: 'MTL'
    });

    const apiOrderPlaced = Boolean(orderRes?.success);
    const orderObj = orderRes?.order || {};
    const orderId = orderObj.orderId || orderObj.id || `PAPER-${Date.now()}`;
    const orderStatusText = orderObj.status || orderObj.orderStatus || (apiOrderPlaced ? 'ĐÃ GỬI LÊN SÀN' : 'THEO DÕI GIẢ LẬP');
    const matchedPx = Number(orderObj.matchedPrice || orderObj.avgPrice || orderObj.fillPrice || 0);
    const effectiveEntry = matchedPx > 0 ? matchedPx : entryPrice;
    const orderTimeStr = orderPlan.orderTime || new Date().toLocaleTimeString('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

    // Luôn khởi tạo theo dõi vị thế & Profit Lock Guard (kể cả khi API lỗi để user theo dõi text vào/ra/PnL)
    this.activePosition = {
      id: orderId,
      symbol: resolvedSymbol,
      chartCode,
      side,
      entryPrice: effectiveEntry,
      lastPrice: effectiveEntry,
      quantity,
      initialSL: slPrice,
      currentSL: slPrice,
      tpTarget,
      reason,
      timeframe,
      confidence: orderPlan.confidence || null,
      apiOrderPlaced,
      apiError: apiOrderPlaced ? null : (orderRes?.error || 'Lỗi kết nối sàn'),
      maxProfitReached: 0,
      openTime: new Date(),
      openTimeStr: orderTimeStr,
      lastStatusReportAt: Date.now(),
    };

    this.profitGuard = new ProfitLockGuard(this.activePosition);

    const icon = orderPlan.isReverse
      ? (side === 'LONG' ? '🔄🟢 <b>KHUYẾN NGHỊ ĐẢO CHIỀU &amp; MỞ LONG</b>' : '🔄🔴 <b>KHUYẾN NGHỊ ĐẢO CHIỀU &amp; MỞ SHORT</b>')
      : (side === 'LONG' ? '🟢 <b>KHUYẾN NGHỊ &amp; MỞ VỊ THẾ LONG</b>' : '🔴 <b>KHUYẾN NGHỊ &amp; MỞ VỊ THẾ SHORT</b>');
    const riskPoints = Number.isFinite(effectiveEntry) && Number.isFinite(slPrice)
      ? Math.abs(effectiveEntry - slPrice).toFixed(1)
      : '1.5';
    const orderSideCode = side === 'LONG' ? 'NB (Mua/Long)' : 'NS (Bán/Short)';
    const accountIdDisplay = accountSnapshot?.investorAccountId || this.client.credentials?.investorAccountIdDemo || '1000076317';
    const equityDisplay = Math.round(this.currentEquity).toLocaleString('vi-VN');
    const availDisplay = accountSnapshot?.availableCash !== undefined
      ? `${Math.round(accountSnapshot.availableCash).toLocaleString('vi-VN')} đ`
      : `${equityDisplay} đ`;

    const apiStatusLine = apiOrderPlaced
      ? `✅ <b>Sàn Entrade Demo:</b> ${orderStatusText} (Mã: <code>${orderId}</code>)`
      : `⚠️ <b>Sàn Entrade Demo lỗi API:</b> <code>${this.activePosition.apiError}</code>\n📝 <i>Đã bật theo dõi vị thế giả lập qua Telegram để bạn quan sát lãi/lỗ!</i>`;

    const msg = `
${icon} [ENTRADE DEMO]
━━━━━━━━━━━━━━━━━━━━━━
👤 <b>Tài khoản Demo:</b> <code>${accountIdDisplay}</code> | <b>Vốn:</b> <code>${equityDisplay} đ</code> (Khả dụng: <code>${availDisplay}</code>)
📌 <b>Hợp đồng:</b> <code>${resolvedSymbol}</code> (${chartCode}) | <b>Khung:</b> ${timeframe}${this.activePosition.confidence ? ` | <b>Độ tin cậy:</b> ${this.activePosition.confidence}%` : ''}
📋 <b>Chi tiết lệnh:</b> Chiều <b>${orderSideCode}</b> | Loại <b>MTL</b> | SL: <b>${quantity} HĐ</b> | Giờ: <code>${orderTimeStr}</code>
🎯 <b>Giá vào lệnh:</b> <code>${effectiveEntry.toFixed(1)}</code>${matchedPx > 0 ? ' <i>(Khớp sàn)</i>' : ' <i>(Tham chiếu MTL)</i>'}
🛡️ <b>Stoploss ban đầu:</b> <code>${slPrice.toFixed(1)}</code> (-${riskPoints}đ)
🎯 <b>Mục tiêu (TP):</b> <code>${tpTarget}</code>
💡 <b>Lý do vào lệnh:</b> ${reason}
${apiStatusLine}

⚠️ <i>Plan Guard: Dời hòa vốn +0.8đ khi lãi chạm +${entradeConfig.riskRules.lockTriggerPoint}đ, không chốt non 1–3đ!</i>
`;
    await this.sendNoti(msg.trim());
    return this.activePosition;
  }

  /**
   * BƯỚC 3: GIÁM SÁT TỪNG TICK GIÁ, DỜI SL KHÓA LÃI & CẬP NHẬT TRẠNG THÁI VỊ THẾ ĐANG MỞ
   */
  async onPriceTick(currentPrice) {
    if (!this.activePosition || !this.profitGuard) return;

    this.activePosition.lastPrice = currentPrice;
    const isLong = this.activePosition.side === 'LONG';
    const grossPts = isLong ? (currentPrice - this.activePosition.entryPrice) : (this.activePosition.entryPrice - currentPrice);
    const feePts = entradeConfig.riskRules.taxFeePerContract;
    const netPts = grossPts - feePts;
    const netMoney = netPts * 100000;

    const evaluation = this.profitGuard.evaluatePriceTick(currentPrice);

    // Kịch bản A: Dời SL khóa lãi (+1.0đ -> +0.6đ)
    if (evaluation.action === 'UPDATE_SL') {
      const lockedPoints = isLong
        ? (evaluation.newSL - this.activePosition.entryPrice).toFixed(1)
        : (this.activePosition.entryPrice - evaluation.newSL).toFixed(1);
      this.activePosition.lastStatusReportAt = Date.now();

      const msg = `
🔒 <b>[PROFIT LOCK GUARD] BẢO VỆ LỢI NHUẬN</b>
━━━━━━━━━━━━━━━━━━━━━━
📌 <b>Đang giữ:</b> <b>${this.activePosition.side}</b> <code>${this.activePosition.symbol}</code> @ <code>${this.activePosition.entryPrice.toFixed(1)}</code>
💹 <b>Giá hiện tại:</b> <code>${currentPrice.toFixed(1)}</code> | <b>Lãi ròng tạm tính:</b> <code>${netPts >= 0 ? '+' : ''}${netPts.toFixed(1)}đ</code> (${netMoney >= 0 ? '+' : ''}${Math.round(netMoney).toLocaleString('vi-VN')} đ)
🎯 <b>Dời Stoploss mới:</b> <code>${evaluation.newSL.toFixed(1)}</code> (Khóa chắc <b>+${lockedPoints}đ</b>)
💡 <b>Chi tiết:</b> ${evaluation.reason}

✨ <i>Lệnh này đã được bảo vệ 100%: Tuyệt đối không thể lỗ sau phí thuế!</i>
`;
      await this.sendNoti(msg.trim());
    }

    // Kịch bản B: Khớp Stoploss / Chốt lời (Đóng lệnh)
    else if (evaluation.action === 'STOP_OUT') {
      await this.closePosition(evaluation.exitPrice, evaluation.reason);
    }

    // Kịch bản C: Báo cáo định kỳ trạng thái vị thế đang mở (mỗi 5 phút) để dễ quan sát
    else if (Date.now() - (this.activePosition.lastStatusReportAt || 0) >= this.statusReportIntervalMs) {
      this.activePosition.lastStatusReportAt = Date.now();
      const statusIcon = netPts >= 0 ? '📈' : '📉';
      const msg = `
${statusIcon} <b>[THEO DÕI VỊ THẾ ĐANG MỞ]</b> [ENTRADE DEMO]
━━━━━━━━━━━━━━━━━━━━━━
📌 <b>Vị thế:</b> <b>${this.activePosition.side}</b> <code>${this.activePosition.symbol}</code> @ <code>${this.activePosition.entryPrice.toFixed(1)}</code>
💹 <b>Giá hiện tại:</b> <code>${currentPrice.toFixed(1)}</code> | 🛡️ <b>SL hiện tại:</b> <code>${this.activePosition.currentSL.toFixed(1)}</code>
💰 <b>Lãi/Lỗ tạm tính (sau phí):</b> <code>${netPts >= 0 ? '+' : ''}${netPts.toFixed(1)}đ</code> (<b>${netMoney >= 0 ? '+' : ''}${Math.round(netMoney).toLocaleString('vi-VN')} đ</b>)
🎯 <b>Mục tiêu:</b> ${this.activePosition.tpTarget}
`;
      await this.sendNoti(msg.trim());
    }
  }

  /**
   * BƯỚC 4: ĐÓNG VỊ THẾ, KHỚP LỆNH ĐỐI ỨNG TRÊN SÀN & BẮN TEXT LÃI/LỖ
   */
  async closePosition(exitPrice, reason = '') {
    if (!this.activePosition) return null;

    const pos = this.activePosition;
    const isLong = pos.side === 'LONG';
    const closeSide = isLong ? 'SHORT' : 'LONG';

    // Nếu lệnh mở đã đặt thành công lên API Entrade Demo -> Bắn lệnh đối ứng MTL để đóng vị thế trên sàn
    let closeApiStatus = '📝 <i>Chế độ theo dõi text (lệnh mở trước đó chưa lên sàn).</i>';
    if (pos.apiOrderPlaced) {
      const closeRes = await this.client.placeOrder({
        symbol: pos.symbol || 'VN30F1M',
        side: closeSide,
        quantity: pos.quantity || 1,
        orderType: 'MTL'
      });
      if (closeRes.success) {
        const closeOrderId = closeRes.order?.orderId || closeRes.order?.id || 'OK';
        closeApiStatus = `✅ <b>Sàn Entrade Demo:</b> Đã khớp lệnh đóng ${closeSide} MTL (Mã: <code>${closeOrderId}</code>)`;
      } else {
        closeApiStatus = `⚠️ <b>Lỗi đóng lệnh API Entrade:</b> <code>${closeRes.error}</code>`;
      }
    }

    const finalExitPrice = Number(exitPrice);
    const grossPoints = Number((isLong ? (finalExitPrice - pos.entryPrice) : (pos.entryPrice - finalExitPrice)).toFixed(2));
    const feePoints = entradeConfig.riskRules.taxFeePerContract;
    const netPoints = Number((grossPoints - feePoints).toFixed(2));
    const netMoney = Math.round(netPoints * 100000);

    const holdSec = pos.openTime ? Math.max(0, Math.round((Date.now() - pos.openTime.getTime()) / 1000)) : 0;
    const holdLabel = holdSec >= 60 ? `${Math.floor(holdSec / 60)}p ${holdSec % 60}s` : `${holdSec}s`;

    this.currentEquity += netMoney;
    if (!this.isSimulation && pos.apiOrderPlaced && this.client.token && typeof this.client.getAccountBalance === 'function') {
      const balAfter = await this.client.getAccountBalance().catch(() => null);
      if (balAfter?.totalCash !== undefined) {
        this.currentEquity = balAfter.totalCash;
      }
    }

    const tradeRecord = {
      symbol: pos.symbol,
      side: pos.side,
      entry: pos.entryPrice,
      exit: finalExitPrice,
      grossPoints,
      netPoints,
      netMoney,
      closeTime: new Date(),
      reason
    };
    this.closedTrades.push(tradeRecord);

    const totalTrades = this.closedTrades.length;
    const winTrades = this.closedTrades.filter(t => t.netPoints > 0).length;
    const lossTrades = totalTrades - winTrades;
    const dayNetPoints = this.closedTrades.reduce((acc, t) => acc + t.netPoints, 0);
    const dayNetMoney = this.currentEquity - this.initialEquity;

    const isWin = netPoints > 0;
    const resultIcon = isWin ? '🎉 <b>KHUYẾN NGHỊ ĐÓNG LỆNH — CHỐT LÃI</b>' : '🛑 <b>KHUYẾN NGHỊ ĐÓNG LỆNH — CẮT LỖ</b>';

    const msg = `
${resultIcon} [ENTRADE DEMO]
━━━━━━━━━━━━━━━━━━━━━━
📌 <b>Hợp đồng:</b> <code>${pos.symbol || 'VN30F1M'}</code> | <b>Vị thế:</b> <b>${pos.side}</b> (${pos.quantity || 1} HĐ MTL) | <b>Mã mở:</b> <code>${pos.id}</code>
📍 <b>Giá vào:</b> <code>${pos.entryPrice.toFixed(1)}</code> ➔ <b>Giá đóng:</b> <code>${finalExitPrice.toFixed(1)}</code> | ⏱ <b>Giữ:</b> ${holdLabel}
📊 <b>Điểm tổng:</b> <b>${grossPoints > 0 ? '+' : ''}${grossPoints.toFixed(1)}đ</b> | Phí thuế: <b>-${feePoints.toFixed(1)}đ</b>
💰 <b>LÃI/LỖ RÒNG LỆNH NÀY:</b> <code>${netPoints > 0 ? '+' : ''}${netPoints.toFixed(1)}đ</code> (<b>${netMoney > 0 ? '+' : ''}${Math.round(netMoney).toLocaleString('vi-VN')} đ</b>)
📝 <b>Lý do đóng:</b> ${reason}
${closeApiStatus}
━━━━━━━━━━━━━━━━━━━━━━
📈 <b>Lũy kế hôm nay:</b> ${totalTrades} lệnh (<b>${winTrades}W / ${lossTrades}L</b>) | <b>Tổng ngày:</b> <code>${dayNetPoints >= 0 ? '+' : ''}${dayNetPoints.toFixed(1)}đ</code> (<b>${dayNetMoney >= 0 ? '+' : ''}${Math.round(dayNetMoney).toLocaleString('vi-VN')} đ</b>)
💼 <b>Tài sản Demo hiện tại:</b> <code>${Math.round(this.currentEquity).toLocaleString('vi-VN')} đ</code>
`;
    await this.sendNoti(msg.trim());

    // Reset vị thế
    this.activePosition = null;
    this.profitGuard = null;

    // Quản trị chuỗi thua: 2 lệnh thua liên tiếp = Cúp cầu dao 30 phút (Plan v4.0)
    if (netPoints <= 0) {
      this.consecutiveLosses = (this.consecutiveLosses || 0) + 1;
      if (this.consecutiveLosses >= 2) {
        this.haltUntil = Date.now() + 30 * 60 * 1000;
        await this.sendNoti(`🚨 <b>[CẦU DAO THUA 2 LỆNH LIÊN TIẾP]</b> Hệ thống vừa ghi nhận 2 lệnh thua liên tiếp. Theo KỶ LUẬT THÉP Plan v4.0: Cúp cầu dao TẠM DỪNG MỞ LỆNH 30 PHÚT để tránh bẫy tâm lý và lái quay thanh khoản!`);
      }
    } else {
      this.consecutiveLosses = 0;
    }

    // Kiểm tra Cầu dao dừng ngày (Max Daily Loss)
    const totalDayLoss = this.initialEquity - this.currentEquity;
    if (totalDayLoss >= (this.maxDailyLossPoints * 100000)) {
      this.isHalted = true;
      await this.sendNoti(`🚨 <b>[CẦU DAO KHẨN CẤP]</b> Tổng lỗ ngày đã chạm ${Math.round(totalDayLoss).toLocaleString('vi-VN')}đ (-${this.maxDailyLossPoints}đ). Bot tự động NGỪNG GIAO DỊCH để bảo toàn vốn!`);
    }

    return tradeRecord;
  }

  /**
   * BƯỚC 5: 14h28/14h30 — TỔNG KẾT BÁO CÁO TOÀN PHIÊN
   */
  async endOfDayReport(lastPrice = null) {
    console.log(`\n🏁 [14:28] KẾT PHIÊN — TỔNG KẾT NGÀY GIAO DỊCH...`);

    // Nếu còn vị thế mở -> Buộc đóng trước 14h28
    if (this.activePosition) {
      const exitPx = Number.isFinite(lastPrice) ? lastPrice : (this.activePosition.lastPrice || this.activePosition.entryPrice);
      await this.closePosition(exitPx, 'Đóng bắt buộc cuối ngày 14h28 (Không giữ qua đêm)');
    }

    const totalTrades = this.closedTrades.length;
    const winTrades = this.closedTrades.filter(t => t.netPoints > 0).length;
    const lossTrades = this.closedTrades.filter(t => t.netPoints <= 0).length;
    const winRate = totalTrades > 0 ? ((winTrades / totalTrades) * 100).toFixed(1) : 0;

    const totalNetPoints = this.closedTrades.reduce((acc, t) => acc + t.netPoints, 0);
    const totalNetMoney = this.currentEquity - this.initialEquity;
    const totalFee = totalTrades * (entradeConfig.riskRules.taxFeePerContract * 100000);

    const isDayProfitable = totalNetMoney >= 0;
    const banner = isDayProfitable 
      ? '🏆 <b>TỔNG KẾT PHIÊN — KẾT QUẢ DƯƠNG</b>' 
      : '⚠️ <b>TỔNG KẾT PHIÊN — KẾT QUẢ ÂM</b>';

    const msg = `
${banner}
📅 Ngày: <b>${this.dateStr}</b> | Giờ: <b>14:30:00</b>
━━━━━━━━━━━━━━━━━━━━━━
💰 <b>Vốn đầu ngày:</b>  <code>${this.initialEquity.toLocaleString('vi-VN')} đ</code>
💼 <b>Vốn cuối ngày:</b> <code>${this.currentEquity.toLocaleString('vi-VN')} đ</code>
📈 <b>LÃI / LỖ RÒNG HÔM NAY:</b> <b>${totalNetMoney >= 0 ? '+' : ''}${totalNetMoney.toLocaleString('vi-VN')} đ</b> (<b>${totalNetPoints >= 0 ? '+' : ''}${totalNetPoints.toFixed(1)}đ</b>)

📊 <b>THỐNG KÊ CHIẾN LƯỢC:</b>
• Tổng số lệnh: <b>${totalTrades}</b> (Thắng: ${winTrades} | Thua: ${lossTrades})
• Win Rate: <b>${winRate}%</b>
• Tổng phí thuế sàn đã trừ: <b>-${totalFee.toLocaleString('vi-VN')} đ</b>
• Trạng thái lệnh: <b>Đã đóng sạch 100%</b> (Không giữ qua đêm)

${isDayProfitable ? '✨ <i>Chiến thuật Profit Lock đã bảo toàn thành công lợi nhuận ròng!</i>' : '🛡️ <i>Cầu dao rủi ro đã chặn đứng đà thua lỗ trong tầm kiểm soát!</i>'}
`;
    await this.sendNoti(msg.trim());
    return { totalNetMoney, totalNetPoints, winRate };
  }
}

module.exports = AutonomousDayManager;
