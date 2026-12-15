/**
 * ═══════════════════════════════════════════════════════════════
 *  AUTONOMOUS DAY MANAGER — V11 OMS & EXIT ARBITER FACADE
 * ═══════════════════════════════════════════════════════════════
 * - Single source of truth via src/entrade/oms/* (PositionStore + FillLedger + OrderCoordinator).
 * - ACK != FILL: never books position on HTTP ACK without fill confirmation (O01).
 * - Zero paper fallback when DEMO rejects or fails (O02).
 * - Boot/Morning reconciles broker orders/deals BEFORE resetting daily metrics (O09, A10).
 * - Close rejection retains exposure, books zero PnL, and latches entry halt (O07, A03).
 * - EOD flatten verifies zero broker deals before claiming flat (O12, A10).
 * - Hot path notifications are non-blocking and separate from public PS channel (O15, N07).
 */

require('dotenv').config();
const EntradeClient = require('./entradeClient');
const ProfitLockGuard = require('./profitLockGuard');
const entradeConfig = require('./entradeConfig');
const { config } = require('../config');
const { sendTradingDemoMessage } = require('../telegramService');
const { resolveActiveContracts } = require('../derivatives/data/contractResolver');
const { createOmsStack, OMS_STATES } = require('./oms');
const { ExitArbiter, EXIT_PRIORITY } = require('../derivatives/execution/exitArbiter');

class AutonomousDayManager {
  constructor(options = {}) {
    this.client = options.client || new EntradeClient({ env: options.env || entradeConfig.environment });
    this.executionMode = options.executionMode || entradeConfig.getExecutionMode();
    this.chatId = options.chatId ?? config.telegram?.chatIdTradingDemo ?? null;
    this.clock = options.clock || { now: () => Date.now() };
    this.statusReportIntervalMs = options.statusReportIntervalMs || 5 * 60 * 1000;
    this._lastStatusReportAt = 0;
    this.pendingSyncIntervalMs = options.pendingSyncIntervalMs ?? 10 * 1000;
    this._lastPendingSyncAt = 0;
    this.defaultContracts = Number.isInteger(options.defaultContracts) && options.defaultContracts > 0
      ? options.defaultContracts
      : (entradeConfig.riskRules.defaultContracts || 5);
    // Mặc định CHỈ bắn Telegram khi khớp lệnh mở & khớp đóng lệnh; mọi theo dõi/dời SL/08:59/EOD chạy ngầm!
    this.notifyFillAndCloseOnly = options.notifyFillAndCloseOnly !== undefined
      ? Boolean(options.notifyFillAndCloseOnly)
      : (String(process.env.TRADING_DEMO_NOTIFY_VERBOSE || '').toLowerCase() !== 'true');
    this.suppressMorningErrorAlerts = Boolean(options.suppressMorningErrorAlerts);

    this.morningRun = null;
    this.lastMorningDate = null;
    this.lastMorningNotiDate = null;
    this.lastMorningFailureDate = null;
    this.lastMorningError = null;
    this.lastCloseError = null;
    this.dateStr = new Date(this.clock.now()).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });

    this.initialEquity = options.initialEquity ?? null;
    this.currentEquity = options.currentEquity ?? this.initialEquity;
    this.availableCash = options.availableCash ?? this.currentEquity;

    this.oms = createOmsStack({
      client: this.client,
      adapter: options.adapter || null,
      accountId: options.accountId || 'ENTRADE_DEMO',
      clock: this.clock,
      journal: options.journal || null,
      stateFilePath: options.stateFilePath || null,
      initialState: options.initialOmsState || OMS_STATES.FLAT,
      riskRules: options.riskRules || null,
      executionMode: this.executionMode,
    });

    this.exitArbiter = new ExitArbiter({
      positionStore: this.oms.positionStore,
      coordinator: this.oms.coordinator,
      journal: this.oms.journal,
      clock: this.clock,
      singleContractScaleOutPolicy: options.singleContractScaleOutPolicy || 'HOLD',
    });

    this.profitGuard = null;
    this.learningBridge = options.learningBridge || null;
  }

  // ─── READ-ONLY PROJECTIONS FROM SINGLE OMS STORE ─────────────
  get activePosition() {
    return this.oms.positionStore.position;
  }

  get omsState() {
    return this.oms.positionStore.state;
  }

  get closedTrades() {
    return this.oms.fillLedger.closedTrades;
  }

  get consecutiveLosses() {
    return this.oms.fillLedger.consecutiveLosses;
  }

  get maxConsecutiveLosses() {
    return this.oms.riskGate.rules.maxConsecutiveLosses;
  }

  get maxDailyLossVnd() {
    return this.oms.riskGate.rules.maxDailyLossVnd;
  }

  get isHalted() {
    return this.oms.positionStore.state === OMS_STATES.HALTED || this.oms.riskGate.circuitBreakerLatched;
  }

  getOmsProjection() {
    return this.oms.positionStore.getProjection();
  }

  /**
   * Resolves broker-verified contract symbol ONLY. Never falls back to chart alias VN30F1M/VN30F2M (A13, D09).
   */
  async _resolveOrderSymbol(chartCode = 'VN30F1M') {
    if (entradeConfig.isBrokerVerifiedContractSymbol(chartCode)) {
      return chartCode.trim().toUpperCase();
    }
    try {
      const contracts = await resolveActiveContracts();
      if (contracts?.resolved) {
        const candidate = chartCode === 'VN30F2M' ? contracts.f2m?.symbol : contracts.f1m?.symbol;
        if (entradeConfig.isBrokerVerifiedContractSymbol(candidate)) {
          return candidate.trim().toUpperCase();
        }
      }
    } catch (e) { /* unresolved */ }
    return null;
  }

  /**
   * Sends private DEMO notification. Never routes to public PS group (N07).
   */
  async sendNoti(htmlText) {
    if (!config.telegram?.botToken || !this.chatId) return false;
    try {
      return await sendTradingDemoMessage(htmlText, { chatId: this.chatId });
    } catch (e) {
      console.warn('[Telegram] Lỗi gửi tin nhắn (Trading Demo):', e.response?.data?.description || e.message);
      return false;
    }
  }

  /**
   * Fires notification without blocking hot execution/risk loop (O15, N05).
   * Used ONLY for confirmed order FILL and confirmed order CLOSE when notifyFillAndCloseOnly=true.
   */
  _dispatchNotiNonBlocking(htmlText) {
    try {
      const p = this.sendNoti(htmlText);
      if (p && typeof p.catch === 'function') {
        p.catch(err => console.warn('[DayManager] Async notification error:', err.message));
      }
    } catch (err) {
      console.warn('[DayManager] Sync notification dispatch error:', err.message);
    }
  }

  /**
   * Background tracking log: runs silently in console without spamming Telegram when notifyFillAndCloseOnly=true.
   */
  _dispatchBackgroundLog(htmlText) {
    const plain = String(htmlText || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (plain) {
      console.log(`   🔇 [Entrade Background]: ${plain}`);
    }
    if (!this.notifyFillAndCloseOnly) {
      this._dispatchNotiNonBlocking(htmlText);
    }
  }

  /**
   * 08:59 / Boot — Login & Reconcile broker truth silently in background BEFORE resetting daily metrics (O09, A10, A23).
   * Kiểm tra tài khoản đầu ngày: nếu còn cầm lệnh qua đêm -> nhận làm lệnh đầu ngày và quản trị TP/SL bình thường.
   */
  async startMorningRoutine(options = {}) {
    const force = Boolean(options?.force);
    const date = new Date(this.clock.now()).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
    if (this.morningRun) return this.morningRun;
    if (!force && this.lastMorningDate === date) return true;

    this.morningRun = this.initializeMorning(date);
    try {
      return await this.morningRun;
    } finally {
      this.morningRun = null;
    }
  }

  async initializeMorning(date) {
    this.dateStr = date;
    const loginRes = await this.client.login();
    if (!loginRes.success) {
      this.lastMorningError = `${loginRes.code || 'LOGIN_FAILED'}: ${loginRes.error || 'Unknown error'}`;
      if (this.lastMorningFailureDate !== date) {
        this.lastMorningFailureDate = date;
        const errMsg = `⚠️ <b>[08:59 LỖI ĐĂNG NHẬP ENTRADE DEMO]</b>\n• Mã lỗi: <code>${loginRes.code || 'LOGIN_FAILED'}</code>\n• Chi tiết: ${loginRes.error || 'Unknown'}\n• Kiểm tra biến môi trường Render (<code>ENTRADE_USERNAME</code>, <code>ENTRADE_PASSWORD</code>, đảm bảo <code>ENTRADE_TLS_INSECURE</code> không bật true).`;
        if (this.notifyFillAndCloseOnly && this.suppressMorningErrorAlerts) {
          this._dispatchBackgroundLog(errMsg);
        } else {
          this._dispatchNotiNonBlocking(errMsg);
        }
      }
      return false;
    }

    const hardSecurityHalts = new Set(['TLS_CERT_VERIFICATION_FAILED', 'UNSAFE_TLS_DETECTED', 'LIVE_MODE_FORBIDDEN']);
    const canRecoverHalt = !hardSecurityHalts.has(this.oms.positionStore.haltReason) &&
      !hardSecurityHalts.has(this.oms.riskGate.circuitBreakerReason);

    // Reconcile broker orders/deals/balance BEFORE resetting daily ledger! (O09, A10)
    // Nếu còn cầm lệnh qua đêm -> giữ nguyên lô vị thế (entryLots), chỉ reset thống kê cũ của hôm qua.
    const recon = await this.oms.coordinator.bootReconcile({
      resetDailyIfFlat: true,
      resetDailyPreserveOpen: true,
      allowRecoveryFromHalt: canRecoverHalt,
    });
    if (recon.balance?.success && Number.isFinite(recon.balance.totalCash)) {
      this.initialEquity = recon.balance.totalCash;
      this.currentEquity = recon.balance.totalCash;
      this.availableCash = recon.balance.availableCash;
    }

    if (!recon.ok) {
      this.lastMorningError = `RECONCILE_FAILED: ${recon.reasonCode}`;
      if (this.lastMorningFailureDate !== date) {
        this.lastMorningFailureDate = date;
        this._dispatchNotiNonBlocking(
          `🛑 <b>[08:59 LỖI ĐỐI SOÁT ENTRADE DEMO]</b>\n• Lý do: <code>${recon.reasonCode}</code>\n• Bot tạm khóa mở mới và sẽ tự thử đối soát lại sau 60s (hoặc gõ <code>/demo sync</code>).`
        );
      }
      return false;
    }

    this.lastMorningError = null;

    // Đầu ngày mới đã đối soát thành công với sàn -> gỡ latch cầu dao vận hành của phiên trước (nếu không phải lỗi bảo mật TLS/LIVE)
    if (canRecoverHalt && this.oms.riskGate.circuitBreakerLatched) {
      this.oms.riskGate.manualApproveResume(`MORNING_RECONCILE_${date}`);
    }

    if (recon.state === OMS_STATES.OPEN && this.activePosition) {
      this.profitGuard = new ProfitLockGuard(this.activePosition);
      this.exitArbiter.resetEpochTracking();
    } else {
      this.profitGuard = null;
      this.exitArbiter.resetEpochTracking();
    }

    const exposureNote = this.activePosition
      ? `Khôi phục vị thế qua đêm làm lệnh đầu ngày: ${this.activePosition.side} ${this.activePosition.confirmedQty} HĐ ${this.activePosition.contractId} @ ${this.activePosition.avgEntryPrice} | SL: ${this.activePosition.hardStop} | TP1: ${this.activePosition.tp1 ?? 'N/A'} | TP2: ${this.activePosition.tp2 ?? 'N/A'}`
      : 'Sàn xác nhận FLAT (0 vị thế tồn — sẵn sàng mở lệnh mới 5 HĐ)';

    this._dispatchBackgroundLog(
      `🌅 [ENTRADE DEMO V11] Đối soát 08:59 hoàn tất (${this.dateStr} | Mode: ${this.executionMode}): ${exposureNote}`
    );

    // Bắn đúng 1 bản tin 08:59 đầu ngày về Telegram Trading Demo để trader nắm trạng thái tài khoản & lệnh qua đêm (nếu có)
    if (this.lastMorningNotiDate !== date) {
      this.lastMorningNotiDate = date;
      this._dispatchNotiNonBlocking(this._formatMorningCheckMessage());
    }

    this.lastMorningDate = date;
    return true;
  }

  _computeTpPreviewQuantities(pos) {
    const qty = Number(pos?.confirmedQty || 0);
    const initialQty = Number(pos?.initialQty || qty || 1);
    const tp1Ratio = entradeConfig.riskRules.tp1ScaleOutRatio ?? 0.6;
    const tp2Ratio = entradeConfig.riskRules.tp2ScaleOutRatio ?? 0.2;
    const tp1Qty = qty >= 2 ? Math.min(qty - 1, Math.max(1, Math.round(initialQty * tp1Ratio))) : 0;
    const remAfterTp1 = Math.max(0, qty - tp1Qty);
    const tp2Qty = remAfterTp1 >= 2 ? Math.min(remAfterTp1 - 1, Math.max(1, Math.round(initialQty * tp2Ratio))) : 0;
    const remAfterTp2 = Math.max(0, remAfterTp1 - tp2Qty);
    return { tp1Qty, remAfterTp1, tp2Qty, remAfterTp2 };
  }

  _formatMorningCheckMessage() {
    const balanceLine = Number.isFinite(this.currentEquity)
      ? `💰 <b>Số dư Demo:</b> <code>${Math.round(this.currentEquity).toLocaleString('vi-VN')} đ</code>`
      : '💰 <b>Số dư Demo:</b> Đã kết nối';

    if (this.activePosition) {
      const pos = this.activePosition;
      const isLong = pos.side === 'LONG';
      const sideBadge = isLong ? '🟢 LONG' : '🔴 SHORT';
      const entry = pos.avgEntryPrice;
      const riskPts = Math.abs(entry - pos.hardStop).toFixed(1);
      const tp1Pts = entradeConfig.riskRules.tp1Points ?? 3.0;
      const tp2Pts = entradeConfig.riskRules.tp2Points ?? 6.5;
      const tp2Lock = entradeConfig.riskRules.tp2LockOffset ?? 4.0;
      const tp1Px = Number.isFinite(pos.tp1) ? pos.tp1 : Number((isLong ? entry + tp1Pts : entry - tp1Pts).toFixed(1));
      const tp2Px = Number.isFinite(pos.tp2) ? pos.tp2 : Number((isLong ? entry + tp2Pts : entry - tp2Pts).toFixed(1));
      const tp2SlPx = Number((isLong ? entry + tp2Lock : entry - tp2Lock).toFixed(1));
      const tp3Label = Number.isFinite(pos.tp3) ? `<code>${pos.tp3.toFixed(1)}</code>` : '<i>Hold theo sóng / Đảo chiều</i>';
      const { tp1Qty, remAfterTp1, tp2Qty, remAfterTp2 } = this._computeTpPreviewQuantities(pos);

      const tp1Action = tp1Qty > 0
        ? `Chốt <b>${tp1Qty} HĐ</b>, còn <b>${remAfterTp1} HĐ</b>, dời SL về giá vốn <code>${entry.toFixed(1)}</code>`
        : `Dời SL về giá vốn <code>${entry.toFixed(1)}</code>`;
      const tp2Action = tp2Qty > 0
        ? `Chốt <b>${tp2Qty} HĐ</b>, còn <b>${remAfterTp2} HĐ</b>, dời SL về <code>${tp2SlPx.toFixed(1)}</code> (+${tp2Lock.toFixed(1)}đ)`
        : `Giữ <b>${remAfterTp2} HĐ</b> runner, dời SL về <code>${tp2SlPx.toFixed(1)}</code> (+${tp2Lock.toFixed(1)}đ)`;

      return `
🌅 <b>[08:59 ĐẦU NGÀY — ĐANG CẦM LỆNH QUA ĐÊM]</b> [ENTRADE DEMO]
━━━━━━━━━━━━━━━━━━━━━━
📅 <b>Ngày:</b> ${this.dateStr} | ${balanceLine}
📌 <b>Lệnh đầu ngày:</b> <b>${sideBadge} ${pos.confirmedQty} HĐ</b> <code>${pos.contractId}</code> @ <code>${entry.toFixed(1)}</code>
🛡️ <b>SL (Hard / Soft):</b> <code>${pos.hardStop.toFixed(1)}</code> (-${riskPts}đ) / <code>${pos.softStop.toFixed(1)}</code>
🎯 <b>Kế hoạch TP:</b>
• <b>TP1 (+${tp1Pts.toFixed(1)}đ):</b> <code>${tp1Px.toFixed(1)}</code> → ${tp1Action}
• <b>TP2 (+${tp2Pts.toFixed(1)}đ):</b> <code>${tp2Px.toFixed(1)}</code> → ${tp2Action}
• <b>TP3:</b> ${tp3Label}
✅ Xử lý như lệnh đầu ngày; sau khi đóng hết về <b>FLAT</b> sẽ tự theo dõi mở lệnh mới <b>${this.defaultContracts} HĐ</b>.
`.trim();
    }

    return `
🌅 <b>[08:59 ĐẦU NGÀY — TRỐNG LỆNH (FLAT)]</b> [ENTRADE DEMO]
━━━━━━━━━━━━━━━━━━━━━━
📅 <b>Ngày:</b> ${this.dateStr} | ${balanceLine}
✅ Tài khoản không cầm lệnh qua đêm (<b>0 HĐ</b>).
🚀 Sẵn sàng theo dõi ngầm và mở mặc định <b>${this.defaultContracts} HĐ/lệnh</b> khi có điểm vào chuẩn (TP1 +3.0đ chốt 60% → SL giá vốn | TP2 +6.5đ chốt 20% → SL +4.0đ | TP3 hold 20%).
`.trim();
  }

  _formatEntryFillMessage(pos, { partial = false, orderRef = null, isReconciled = false } = {}) {
    const isLong = pos.side === 'LONG';
    const entry = pos.avgEntryPrice;
    const riskPts = Math.abs(entry - pos.hardStop).toFixed(1);
    const tp1Pts = entradeConfig.riskRules.tp1Points ?? 3.0;
    const tp2Pts = entradeConfig.riskRules.tp2Points ?? 6.5;
    const tp2Lock = entradeConfig.riskRules.tp2LockOffset ?? 4.0;
    const tp1Px = Number.isFinite(pos.tp1) ? pos.tp1 : Number((isLong ? entry + tp1Pts : entry - tp1Pts).toFixed(1));
    const tp2Px = Number.isFinite(pos.tp2) ? pos.tp2 : Number((isLong ? entry + tp2Pts : entry - tp2Pts).toFixed(1));
    const tp2SlPx = Number((isLong ? entry + tp2Lock : entry - tp2Lock).toFixed(1));
    const tp3Label = Number.isFinite(pos.tp3) ? `<code>${pos.tp3.toFixed(1)}</code> (hoặc Đảo chiều)` : '<i>Hold theo sóng / Đảo chiều</i>';
    const { tp1Qty, remAfterTp1, tp2Qty, remAfterTp2 } = this._computeTpPreviewQuantities(pos);

    const sideBanner = isLong ? '🟢 <b>[FILLED] ĐÃ KHỚP MỞ LONG</b>' : '🔴 <b>[FILLED] ĐÃ KHỚP MỞ SHORT</b>';
    const suffix = isReconciled ? ' [ENTRADE DEMO — ĐỐI SOÁT KHỚP]' : ' [ENTRADE DEMO]';
    const refPart = (pos.brokerOrderId || orderRef) ? ` | <b>Mã:</b> <code>${pos.brokerOrderId || orderRef}</code>` : '';
    const tp1Line = tp1Qty > 0
      ? `Chốt <b>${tp1Qty} HĐ</b> (60%), còn <b>${remAfterTp1} HĐ</b>, dời SL về giá vốn <code>${entry.toFixed(1)}</code>`
      : `Dời SL về giá vốn <code>${entry.toFixed(1)}</code>`;
    const tp2Line = tp2Qty > 0
      ? `Chốt <b>${tp2Qty} HĐ</b> (20%), còn <b>${remAfterTp2} HĐ</b>, dời SL về <code>${tp2SlPx.toFixed(1)}</code> (+${tp2Lock.toFixed(1)}đ)`
      : `Giữ <b>${remAfterTp2} HĐ</b> runner, dời SL về <code>${tp2SlPx.toFixed(1)}</code> (+${tp2Lock.toFixed(1)}đ)`;

    return `
${sideBanner}${suffix}
━━━━━━━━━━━━━━━━━━━━━━
📌 <b>Hợp đồng:</b> <code>${pos.contractId}</code> | <b>Khớp:</b> <b>${pos.confirmedQty} HĐ</b>${partial ? ' <i>(Khớp một phần)</i>' : ''}${refPart}
🎯 <b>Giá khớp xác nhận:</b> <code>${entry.toFixed(1)}</code> (Signal: <code>${pos.signalPrice.toFixed(1)}</code>)
🛡️ <b>SL (Hard / Soft):</b> <code>${pos.hardStop.toFixed(1)}</code> (-${riskPts}đ) / <code>${pos.softStop.toFixed(1)}</code>
🎯 <b>Kế hoạch chốt lời (TP):</b>
• <b>TP1 (+${tp1Pts.toFixed(1)}đ):</b> <code>${tp1Px.toFixed(1)}</code> → ${tp1Line}
• <b>TP2 (+${tp2Pts.toFixed(1)}đ):</b> <code>${tp2Px.toFixed(1)}</code> → ${tp2Line}
• <b>TP3 (20%):</b> ${tp3Label} → Giữ <b>${Math.max(1, remAfterTp2)} HĐ</b> runner
💡 <b>Lý do:</b> ${pos.reason || 'V11 OMS Entry'}
`.trim();
  }

  _formatPartialCloseMessage(trade, res, closeMeta, pos, summary) {
    const milestone = String(closeMeta.tpMilestone || '').toUpperCase();
    const tpTitle = milestone === 'TP1'
      ? '🎯 <b>[CHỐT LỜI TP1]</b>'
      : (milestone === 'TP2' ? '🎯 <b>[CHỐT LỜI TP2]</b>' : '⚠️ <b>[ĐÓNG MỘT PHẦN]</b>');
    const updatedSL = pos?.hardStop;
    const slTag = milestone === 'TP1'
      ? '<i>(Giá vốn)</i>'
      : (milestone === 'TP2' ? '<i>(Giá vốn +4.0đ)</i>' : '');
    const slLine = Number.isFinite(updatedSL)
      ? `🛡️ <b>SL mới đã dời:</b> <code>${updatedSL.toFixed(1)}</code> ${slTag}`.trim()
      : '';
    let nextTargetLine = '';
    if (milestone === 'TP1' && pos) {
      const nextTp2 = Number.isFinite(pos.tp2) ? `<code>${pos.tp2.toFixed(1)}</code> (+6.5đ)` : '+6.5đ';
      nextTargetLine = `⏭️ <b>Mục tiêu kế tiếp:</b> TP2 ${nextTp2} → Chốt thêm 20%, dời SL về giá vốn +4.0đ`;
    } else if (milestone === 'TP2' && pos) {
      const tp3Str = Number.isFinite(pos.tp3) ? `<code>${pos.tp3.toFixed(1)}</code> hoặc Đảo chiều` : 'Theo sóng / Đảo chiều';
      nextTargetLine = `⏭️ <b>Mục tiêu kế tiếp (TP3):</b> Hold <b>${res.residualQty} HĐ</b> runner đến ${tp3Str}`;
    }

    return [
      `${tpTitle} [ENTRADE DEMO]`,
      '━━━━━━━━━━━━━━━━━━━━━━',
      `📌 <b>Hợp đồng:</b> <code>${trade.contractId}</code> | <b>Vị thế:</b> ${trade.side}`,
      `✅ <b>Đã chốt:</b> <b>${res.closedQty} HĐ</b> | 📦 <b>Còn giữ:</b> <b>${res.residualQty} HĐ</b>`,
      `📍 <b>Giá vào:</b> <code>${trade.entry.toFixed(1)}</code> ➔ <b>Giá chốt:</b> <code>${res.fillPrice.toFixed(1)}</code>`,
      `💰 <b>LÃI/LỖ RÒNG PHẦN CHỐT:</b> <code>${trade.netPoints >= 0 ? '+' : ''}${trade.netPoints.toFixed(2)}đ</code> (<b>${trade.netMoney >= 0 ? '+' : ''}${trade.netMoney.toLocaleString('vi-VN')} đ</b>)`,
      slLine,
      nextTargetLine,
      `📈 <b>Lũy kế ngày:</b> ${summary.totalTrades} lượt đóng (${summary.winTrades}W/${summary.lossTrades}L) | Ròng: <b>${summary.dailyRealizedNetVnd >= 0 ? '+' : ''}${summary.dailyRealizedNetVnd.toLocaleString('vi-VN')} đ</b>`,
    ].filter(Boolean).join('\n');
  }

  _formatFullCloseMessage(trade, closeMeta, summary, { isReconciled = false } = {}) {
    const code = String(closeMeta?.reasonCode || '').toUpperCase();
    const isWin = trade.netMoney > 0;
    const isStopExit = code.includes('STOP');
    let resultIcon;
    if (code === 'TP3_TARGET_HIT') {
      resultIcon = '🎉 <b>[CLOSE FILLED] CHỐT LỜI TP3 — ĐÓNG HẾT</b>';
    } else if (code === 'EOD_MANDATORY_FLATTEN') {
      resultIcon = isWin
        ? '🏁 <b>[CLOSE FILLED] CHỐT LÃI CUỐI PHIÊN</b>'
        : '🏁 <b>[CLOSE FILLED] ĐÓNG LỆNH CUỐI PHIÊN</b>';
    } else if (isStopExit) {
      if (isWin) {
        resultIcon = '🛡️ <b>[CLOSE FILLED] CHỐT LÃI TRAILING SL</b>';
      } else if (trade.grossPoints >= 0) {
        resultIcon = '🛡️ <b>[CLOSE FILLED] ĐÓNG HÒA VỐN SL</b>';
      } else {
        resultIcon = '🛑 <b>[CLOSE FILLED] CẮT LỖ SL</b>';
      }
    } else {
      resultIcon = isWin ? '🎉 <b>[CLOSE FILLED] CHỐT LÃI</b>' : '🛑 <b>[CLOSE FILLED] CẮT LỖ</b>';
    }

    const suffix = isReconciled ? ' [ENTRADE DEMO — ĐỐI SOÁT KHỚP]' : ' [ENTRADE DEMO]';
    return `
${resultIcon}${suffix}
━━━━━━━━━━━━━━━━━━━━━━
📌 <b>Hợp đồng:</b> <code>${trade.contractId}</code> | <b>Đã đóng hết:</b> <b>${trade.quantity} HĐ</b> (${trade.side})
📍 <b>Giá khớp vào:</b> <code>${trade.entry.toFixed(1)}</code> ➔ <b>Giá khớp đóng:</b> <code>${trade.exit.toFixed(1)}</code>
📊 <b>Gross:</b> <b>${trade.grossPoints >= 0 ? '+' : ''}${trade.grossPoints.toFixed(2)}đ</b> | Phí/thuế${trade.feeProvisional ? ' (tạm tính)' : ''}: <b>-${trade.feeMoney.toLocaleString('vi-VN')} đ</b>
💰 <b>LÃI/LỖ RÒNG XÁC NHẬN:</b> <code>${trade.netPoints >= 0 ? '+' : ''}${trade.netPoints.toFixed(2)}đ</code> (<b>${trade.netMoney >= 0 ? '+' : ''}${trade.netMoney.toLocaleString('vi-VN')} đ</b>)
📝 <b>Lý do:</b> ${trade.reason}
🔄 <b>Trạng thái TK:</b> Còn <b>0 HĐ (FLAT)</b> — Trống lệnh, tiếp tục theo dõi ngầm tìm điểm vào mới.
📈 <b>Lũy kế ngày:</b> ${summary.totalTrades} lượt đóng (${summary.winTrades}W/${summary.lossTrades}L) | Ròng: <b>${summary.dailyRealizedNetVnd >= 0 ? '+' : ''}${summary.dailyRealizedNetVnd.toLocaleString('vi-VN')} đ</b>
`.trim();
  }

  /**
   * Tự động đối soát khi OMS đang ở ENTRY_PENDING / EXIT_PENDING / RECONCILING để tránh treo lệnh cả phiên.
   */
  async syncPendingStateWithBroker({ force = false } = {}) {
    const pendingStates = [OMS_STATES.ENTRY_PENDING, OMS_STATES.EXIT_PENDING, OMS_STATES.RECONCILING];
    if (!pendingStates.includes(this.omsState)) {
      return { synced: false, state: this.omsState };
    }
    const now = this.clock.now();
    if (!force && (now - this._lastPendingSyncAt < this.pendingSyncIntervalMs)) {
      return { synced: false, throttled: true, state: this.omsState };
    }
    this._lastPendingSyncAt = now;

    const recon = await this.oms.coordinator.reconcilePendingIfNeeded();
    if (recon.skipped) return { synced: false, state: this.omsState };

    if (recon.ok && recon.state === OMS_STATES.OPEN && this.activePosition) {
      this.profitGuard = new ProfitLockGuard(this.activePosition);
      this.exitArbiter.resetEpochTracking();
      if (recon.reconciledPendingEntry) {
        this._dispatchNotiNonBlocking(
          this._formatEntryFillMessage(this.activePosition, { isReconciled: true })
        );
      }
      return { synced: true, state: OMS_STATES.OPEN, position: this.activePosition };
    }

    if (recon.ok && recon.state === OMS_STATES.FLAT) {
      this.profitGuard = null;
      this.exitArbiter.resetEpochTracking();
      if (recon.reconciledCloseTrade) {
        const summary = this.oms.fillLedger.getSummary();
        this._dispatchNotiNonBlocking(
          this._formatFullCloseMessage(recon.reconciledCloseTrade, { reasonCode: 'RECONCILED_CLOSE' }, summary, { isReconciled: true })
        );
      }
      return { synced: true, state: OMS_STATES.FLAT };
    }

    return { synced: false, state: this.omsState, reasonCode: recon.reasonCode };
  }

  /**
   * Submits an entry intent via V11 OMS Coordinator & RiskGate.
   * Returns confirmed position ONLY if broker fill is confirmed (ACK != FILL, zero paper fallback).
   */
  async openPosition(orderPlan = {}, execContext = {}) {
    const chartCode = orderPlan.chartCode || 'VN30F1M';
    const hasExplicitSymbol = Boolean(orderPlan.contractId || orderPlan.symbol);
    const explicitSym = orderPlan.contractId || orderPlan.symbol || null;

    if (hasExplicitSymbol && !entradeConfig.isBrokerVerifiedContractSymbol(explicitSym)) {
      this.oms.journal.logEvent('ENTRY_REJECTED', {
        reasonCode: 'INVALID_CONTRACT_SYMBOL',
        attemptedSymbol: explicitSym,
      }, this.clock.now());
      return null;
    }

    const resolvedSymbol = hasExplicitSymbol
      ? explicitSym.trim().toUpperCase()
      : await this._resolveOrderSymbol(chartCode);

    if (!resolvedSymbol || !entradeConfig.isBrokerVerifiedContractSymbol(resolvedSymbol)) {
      this.oms.journal.logEvent('ENTRY_REJECTED', {
        reasonCode: 'INVALID_CONTRACT_SYMBOL',
        attemptedSymbol: explicitSym || chartCode,
      }, this.clock.now());
      return null;
    }

    const hardStop = Number(orderPlan.hardStop ?? orderPlan.slPrice);
    const softStop = Number.isFinite(orderPlan.softStop) ? Number(orderPlan.softStop) : hardStop;
    const entryNum = Number(orderPlan.entryPrice);
    const isLongSide = String(orderPlan.side || '').toUpperCase() === 'LONG';
    const tp1Pts = entradeConfig.riskRules.tp1Points ?? 3.0;
    const tp2Pts = entradeConfig.riskRules.tp2Points ?? 6.5;
    const tp1Val = Number.isFinite(orderPlan.tp1)
      ? Number(orderPlan.tp1)
      : (Number.isFinite(entryNum) ? Number((isLongSide ? entryNum + tp1Pts : entryNum - tp1Pts).toFixed(1)) : null);
    const tp2Val = Number.isFinite(orderPlan.tp2)
      ? Number(orderPlan.tp2)
      : (Number.isFinite(entryNum) ? Number((isLongSide ? entryNum + tp2Pts : entryNum - tp2Pts).toFixed(1)) : null);
    const rawTp3 = Number.isFinite(orderPlan.tp3) ? Number(orderPlan.tp3) : null;
    const tp3Val = Number.isFinite(rawTp3) && Number.isFinite(tp2Val)
      ? ((isLongSide ? rawTp3 > tp2Val : rawTp3 < tp2Val) ? rawTp3 : null)
      : rawTp3;
    const qtyToOpen = orderPlan.quantity ?? this.defaultContracts;
    const defaultTpTargetStr = Number.isFinite(tp1Val) && Number.isFinite(tp2Val)
      ? `TP1 ${tp1Val.toFixed(1)} (+${tp1Pts}đ, 60%) | TP2 ${tp2Val.toFixed(1)} (+${tp2Pts}đ, 20%) | TP3 ${Number.isFinite(tp3Val) ? tp3Val.toFixed(1) : 'Đảo chiều'} (20%)`
      : null;
    const dataQuality = execContext.dataQuality || {
      state: 'FRESH_ESTIMATED',
      isTradable: true,
      flags: { cached: false, fallback: false },
    };

    const res = await this.oms.coordinator.submitEntry({
      contractId: resolvedSymbol,
      chartCode,
      side: orderPlan.side,
      quantity: qtyToOpen,
      orderType: orderPlan.orderType || entradeConfig.riskRules.defaultEntryOrderType || 'MTL',
      limitPrice: orderPlan.limitPrice ?? null,
      entryPrice: entryNum,
      signalPrice: Number.isFinite(orderPlan.signalPrice) ? orderPlan.signalPrice : entryNum,
      worstExecutableEntry: orderPlan.worstExecutableEntry,
      hardStop,
      softStop,
      entryBand: orderPlan.entryBand || null,
      tp1: tp1Val,
      tp2: tp2Val,
      tp3: tp3Val,
      tpTarget: orderPlan.tpTarget || defaultTpTargetStr,
      decisionQuote: orderPlan.decisionQuote || null,
      setupId: orderPlan.setupId || null,
      reason: orderPlan.reason || 'V11 OMS Entry',
      isReverse: Boolean(orderPlan.isReverse),
    }, {
      executionMode: execContext.executionMode || this.executionMode,
      equityVnd: Number.isFinite(execContext.equityVnd) ? execContext.equityVnd : this.currentEquity,
      availableCashVnd: Number.isFinite(execContext.availableCashVnd) ? execContext.availableCashVnd : this.availableCash,
      dataQuality,
      requireDataQuality: execContext.requireDataQuality ?? true,
      isSessionTradable: execContext.isSessionTradable ?? true,
      enforceReentryCooldown: Boolean(execContext.enforceReentryCooldown),
    });

    // 1. Rejected by RiskGate or Broker -> FLAT, NO paper fallback (O02, S10)
    if (!res.accepted) {
      return null;
    }

    // 2. HTTP ACK without fill or timeout -> ENTRY_PENDING / RECONCILING, NO booked position, silent background log (O01, O04)
    if (!res.filled) {
      this._dispatchBackgroundLog(
        `⏳ [OMS SUBMITTED — CHƯA KHỚP] ${String(orderPlan.side).toUpperCase()} ${resolvedSymbol} | State: ${res.state} | Mã: ${res.orderId || res.orderIntentId}`
      );
      return null;
    }

    // 3. Post-fill drift triggered immediate protective close (S03) — order actually filled & closed
    if (res.postFillClosed) {
      this.profitGuard = null;
      const closedTrade = res.emergencyCloseRes?.trade;
      if (closedTrade) {
        this._dispatchNotiNonBlocking(
          `🛑 <b>[ĐÓNG LỆNH BẢO VỆ TRƯỢT GIÁ]</b> ${closedTrade.side} ${closedTrade.quantity} HĐ <code>${closedTrade.contractId}</code> | Khớp vào <code>${closedTrade.entry.toFixed(1)}</code> ➔ Đóng <code>${closedTrade.exit.toFixed(1)}</code> | Ròng: <b>${closedTrade.netMoney.toLocaleString('vi-VN')} đ</b> (<code>${res.postFillReasonCode}</code>)`
        );
      } else {
        this._dispatchBackgroundLog(`🚨 [POST-FILL DRIFT SAFETY CLOSE] ${res.postFillReasonCode}`);
      }
      return null;
    }

    // 4. Confirmed fill -> OPEN! (BẮN NOTI KHỚP LỆNH MỞ ĐẦY ĐỦ SL / TP1 / TP2 / TP3)
    const pos = this.activePosition;
    this.profitGuard = new ProfitLockGuard(pos);
    this._lastStatusReportAt = this.clock.now();

    this._dispatchNotiNonBlocking(
      this._formatEntryFillMessage(pos, { partial: res.partial, orderRef: res.orderIntentId })
    );
    return pos;
  }

  /**
   * Đồng bộ 1 lần giá vốn vị thế qua đêm ngay tick đầu tiên lúc mở phiên 09:00:
   * - PA-A: Sàn vẫn giữ nguyên giá vốn gốc (vd 1774.6) -> tiếp tục SL/TP theo 1774.6.
   * - PA-B: Sàn reset giá vốn sang giá đóng cửa/mở cửa mới (vd 1768.8) -> tự neo lại SL/TP1/TP2 quanh giá mới, không bị sai chiều TP/SL!
   */
  async syncOvernightAnchorAfterOpen(observedAt = this.clock.now()) {
    const pos = this.activePosition;
    if (!pos || !pos.isOvernightRestored || pos.postOpenPriceSynced) {
      return { checked: false };
    }
    try {
      const dealsRes = await this.oms.adapter.fetchDeals();
      if (!dealsRes || !dealsRes.success) {
        return { checked: false, reasonCode: 'DEALS_UNAVAILABLE' };
      }

      const matchingDeal = (dealsRes.deals || []).find(
        d => d.status === 'OPEN' && d.symbol === pos.contractId && d.side === pos.side && d.openQty > 0
      ) || null;

      // PA-C: Vị thế qua đêm không còn tồn trên sàn lúc mở phiên
      if (!matchingDeal) {
        this.oms.positionStore.setReconciling('OVERNIGHT_POST_OPEN_CHECK');
        this.oms.positionStore.confirmFlat('OVERNIGHT_DEAL_NO_LONGER_OPEN');
        this.oms.fillLedger.entryLots = this.oms.fillLedger.entryLots.filter(l => l.contractId !== pos.contractId);
        this.profitGuard = null;
        this.exitArbiter.resetEpochTracking();
        this._dispatchBackgroundLog(
          `🔄 [09:00 ĐỐI SOÁT QUA ĐÊM] Không còn vị thế ${pos.contractId} trên sàn -> chuyển trạng thái về FLAT.`
        );
        return { checked: true, closedOnBroker: true };
      }

      const brokerEntry = matchingDeal.avgEntryPrice;
      // Nếu sàn có thay đổi số HĐ qua đêm (vd khớp phần nào) -> đồng bộ luôn
      if (Number.isInteger(matchingDeal.openQty) && matchingDeal.openQty > 0 && matchingDeal.openQty !== pos.confirmedQty) {
        this.oms.positionStore.position.confirmedQty = matchingDeal.openQty;
        this.oms.positionStore.position.quantity = matchingDeal.openQty;
        this.oms.fillLedger.seedOpenExposureFromReconcile({
          contractId: pos.contractId,
          side: pos.side,
          confirmedQty: matchingDeal.openQty,
          avgEntryPrice: brokerEntry || pos.avgEntryPrice,
          fillTs: pos.firstFillTs,
          dealId: matchingDeal.dealId,
        });
      }

      // PA-A: Giá vốn giữ nguyên (chênh <= 0.2đ, vd vẫn là 1774.6)
      if (!Number.isFinite(brokerEntry) || Math.abs(brokerEntry - pos.avgEntryPrice) <= 0.2) {
        this.oms.positionStore.markPostOpenPriceSynced();
        this._dispatchBackgroundLog(
          `✅ [09:00 ĐỐI SOÁT QUA ĐÊM — PA-A] Sàn giữ nguyên giá vốn ${pos.avgEntryPrice.toFixed(1)} (${pos.side} ${this.activePosition.confirmedQty} HĐ ${pos.contractId}). Tiếp tục TP1 ${pos.tp1} / TP2 ${pos.tp2} / SL ${pos.hardStop}.`
        );
        return { checked: true, mode: 'PA_A_KEPT_ORIGINAL_COST', avgEntryPrice: pos.avgEntryPrice };
      }

      // PA-B: Sàn reset giá vốn sang giá đóng cửa/mở cửa mới (vd 1774.6 -> 1768.8)
      const isLong = pos.side === 'LONG';
      const slDist = entradeConfig.riskRules.maxInitialSL || 5.8;
      const tp1Pts = entradeConfig.riskRules.tp1Points ?? 3.0;
      const tp2Pts = entradeConfig.riskRules.tp2Points ?? 6.5;
      const newHardStop = Number((isLong ? brokerEntry - slDist : brokerEntry + slDist).toFixed(1));
      const newTp1 = Number((isLong ? brokerEntry + tp1Pts : brokerEntry - tp1Pts).toFixed(1));
      const newTp2 = Number((isLong ? brokerEntry + tp2Pts : brokerEntry - tp2Pts).toFixed(1));
      const newTpTarget = `TP1 ${newTp1.toFixed(1)} (+${tp1Pts}đ, 60%) | TP2 ${newTp2.toFixed(1)} (+${tp2Pts}đ, 20%) | TP3 Đảo chiều (20%)`;

      const oldEntry = pos.avgEntryPrice;
      this.oms.positionStore.reanchorOvernightPosition({
        newAvgEntryPrice: brokerEntry,
        newHardStop,
        newSoftStop: newHardStop,
        newTp1,
        newTp2,
        newTp3: null,
        newTpTarget,
        observedAt,
      });
      this.oms.fillLedger.reanchorOpenLotPrice(pos.contractId, brokerEntry);
      this.profitGuard = new ProfitLockGuard(this.activePosition);
      this.exitArbiter.resetEpochTracking();

      this._dispatchNotiNonBlocking(`
🔄 <b>[09:00 ĐỒNG BỘ GIÁ VỐN QUA ĐÊM]</b> [ENTRADE DEMO]
━━━━━━━━━━━━━━━━━━━━━━
📌 <b>Vị thế:</b> <b>${isLong ? '🟢 LONG' : '🔴 SHORT'} ${this.activePosition.confirmedQty} HĐ</b> <code>${pos.contractId}</code>
📍 <b>Sàn reset giá vốn:</b> <code>${oldEntry.toFixed(1)}</code> ➔ <code>${brokerEntry.toFixed(1)}</code>
🛡️ <b>SL mới:</b> <code>${newHardStop.toFixed(1)}</code> (-${slDist.toFixed(1)}đ)
🎯 <b>TP1 (+${tp1Pts.toFixed(1)}đ):</b> <code>${newTp1.toFixed(1)}</code> | <b>TP2 (+${tp2Pts.toFixed(1)}đ):</b> <code>${newTp2.toFixed(1)}</code>
✅ Đã cập nhật lại mốc SL/TP theo giá vốn mới trên sàn, tránh lỗi chốt nhầm!
`.trim());

      return { checked: true, mode: 'PA_B_REANCHORED_RESET_COST', oldAvgEntryPrice: oldEntry, newAvgEntryPrice: brokerEntry };
    } catch (err) {
      console.warn('[DayManager] Overnight post-open sync warning:', err.message);
      return { checked: false, error: err.message };
    }
  }

  /**
   * Evaluates realtime tick strictly through ExitArbiter (ignores cached/fallback ticks — D01, A06).
   * Dời SL khóa lãi & theo dõi vị thế chạy ngầm 100%, KHÔNG bắn Telegram gây spam!
   */
  async onPriceTick(currentPrice, tickMeta = {}) {
    if (!this.activePosition) {
      if ([OMS_STATES.ENTRY_PENDING, OMS_STATES.EXIT_PENDING, OMS_STATES.RECONCILING].includes(this.omsState)) {
        await this.syncPendingStateWithBroker();
      }
      if (!this.activePosition) return { action: 'NO_POSITION' };
    }

    if (tickMeta.isTradable === false || tickMeta.isFallback === true || tickMeta.isCached === true) {
      this.oms.journal.logEvent('DATA_GAP', {
        reasonCode: 'NON_TRADABLE_TICK_IGNORED',
        source: tickMeta.source || 'FALLBACK',
        price: currentPrice,
      }, tickMeta.observedAt || this.clock.now());
      return { action: 'HOLD', reasonCode: 'NON_TRADABLE_TICK_IGNORED' };
    }

    const observedAt = tickMeta.observedAt ?? this.clock.now();
    // Với vị thế cầm qua đêm: kiểm tra 1 lần ngay tick đầu tiên lúc mở phiên xem sàn giữ giá vốn cũ (PA-A) hay reset sang giá mở cửa mới (PA-B)
    if (this.activePosition?.isOvernightRestored && !this.activePosition.postOpenPriceSynced) {
      const syncRes = await this.syncOvernightAnchorAfterOpen(observedAt);
      if (syncRes?.closedOnBroker || !this.activePosition) {
        return { action: 'NO_POSITION' };
      }
    }
    const decision = this.exitArbiter.arbitrateTick({
      position: this.activePosition,
      price: currentPrice,
      bid: tickMeta.bid ?? null,
      ask: tickMeta.ask ?? null,
      observedAt,
      contractId: tickMeta.contractId ?? null,
      profitGuard: this.profitGuard,
      extraProposals: tickMeta.extraProposals || [],
    });

    if (decision.action === 'TIGHTEN_STOP' && this.activePosition) {
      const pos = this.activePosition;
      const isLong = pos.side === 'LONG';
      const lockedPts = (isLong ? pos.hardStop - pos.avgEntryPrice : pos.avgEntryPrice - pos.hardStop).toFixed(1);
      this._lastStatusReportAt = this.clock.now();
      this._dispatchBackgroundLog(
        `🔒 [EXIT ARBITER NGẦM] ${pos.side} ${pos.contractId} @ ${pos.avgEntryPrice.toFixed(1)} -> Nâng HardStop v${pos.stopVersion}: ${pos.hardStop.toFixed(1)} (${Number(lockedPts) >= 0 ? '+' : ''}${lockedPts}đ | ${decision.reasonText || decision.reasonCode})`
      );
      return decision;
    }

    if (decision.action === 'REDUCE') {
      await this.closePosition(decision.triggerPrice, decision.reasonText || decision.reasonCode, {
        quantity: decision.closeQty,
        reasonCode: decision.reasonCode,
        tpMilestone: decision.tpMilestone || null,
        newHardStop: decision.newHardStop ?? null,
        newSoftStop: decision.newSoftStop ?? null,
        observedAt,
      });

      // Nếu giá nhảy gap qua cả TP1 (+3.0đ) lẫn TP2 (+6.5đ) cùng 1 nhịp -> đánh giá nối tiếp 1 lần để chốt luôn TP2 & nâng SL +4đ
      if (decision.tpMilestone === 'TP1' && this.activePosition && !this.activePosition.tp2Hit) {
        const pos = this.activePosition;
        const isLong = pos.side === 'LONG';
        const profitPts = isLong ? (currentPrice - pos.avgEntryPrice) : (pos.avgEntryPrice - currentPrice);
        const tp2Pts = entradeConfig.riskRules.tp2Points ?? 6.5;
        if (profitPts >= tp2Pts) {
          const followUp = this.exitArbiter.arbitrateTick({
            position: this.activePosition,
            price: currentPrice,
            bid: tickMeta.bid ?? null,
            ask: tickMeta.ask ?? null,
            observedAt,
            contractId: tickMeta.contractId ?? null,
            profitGuard: this.profitGuard,
          });
          if (followUp.action === 'REDUCE' || followUp.action === 'CLOSE') {
            await this.closePosition(followUp.triggerPrice, followUp.reasonText || followUp.reasonCode, {
              quantity: followUp.closeQty,
              reasonCode: followUp.reasonCode,
              tpMilestone: followUp.tpMilestone || null,
              newHardStop: followUp.newHardStop ?? null,
              newSoftStop: followUp.newSoftStop ?? null,
              observedAt,
            });
          }
        }
      }
      return decision;
    }

    if (decision.action === 'CLOSE') {
      await this.closePosition(decision.triggerPrice, decision.reasonText || decision.reasonCode, {
        quantity: decision.closeQty,
        reasonCode: decision.reasonCode,
        observedAt,
      });
      return decision;
    }

    // Theo dõi định kỳ chỉ ghi log console chạy ngầm, tuyệt đối không bắn Telegram spam!
    const now = this.clock.now();
    if (this.activePosition && (now - this._lastStatusReportAt >= this.statusReportIntervalMs)) {
      this._lastStatusReportAt = now;
      const pos = this.activePosition;
      const isLong = pos.side === 'LONG';
      const grossPts = isLong ? (currentPrice - pos.avgEntryPrice) : (pos.avgEntryPrice - currentPrice);
      const estNetPts = grossPts - entradeConfig.riskRules.taxFeePerContract;
      console.log(
        `   📊 [Theo dõi ngầm] ${pos.side} ${pos.confirmedQty} HĐ ${pos.contractId} @ ${pos.avgEntryPrice.toFixed(1)} | Giá: ${currentPrice.toFixed(1)} | HardStop: ${pos.hardStop.toFixed(1)} | Tạm tính: ${estNetPts >= 0 ? '+' : ''}${estNetPts.toFixed(1)}đ`
      );
    }

    return decision;
  }

  /**
   * Evaluates closed bar (1M/5M) strictly through ExitArbiter with pre-fill filtering (A08, S06).
   */
  async onCandleClose(barOrClosePrice, barMeta = {}) {
    if (!this.activePosition) return { action: 'NO_POSITION' };

    const now = this.clock.now();
    const bar = typeof barOrClosePrice === 'object' && barOrClosePrice !== null
      ? barOrClosePrice
      : {
          close: Number(barOrClosePrice),
          openTs: barMeta.openTs ?? (now - 60000),
          closeTs: barMeta.closeTs ?? now,
        };

    const decision = this.exitArbiter.arbitrateClosedBar({
      position: this.activePosition,
      bar,
      timeframe: barMeta.timeframe || '1M',
      observedAt: bar.closeTs || now,
      contractId: barMeta.contractId || null,
      extraProposals: barMeta.extraProposals || [],
    });

    if (decision.action === 'CLOSE' || decision.action === 'REDUCE') {
      await this.closePosition(decision.triggerPrice, decision.reasonText || decision.reasonCode, {
        quantity: decision.closeQty,
        reasonCode: decision.reasonCode,
      });
    }
    return decision;
  }

  /**
   * Entry point for external modules (1M, 5M, Climax, Flash) to submit ExitProposals without owning broker calls (A05, A15, S07).
   */
  async submitExitProposal(proposal) {
    if (!this.activePosition) return { action: 'NO_POSITION' };
    const decision = this.exitArbiter.arbitrateProposals(
      this.activePosition,
      Array.isArray(proposal) ? proposal : [proposal],
      proposal?.observedAt || this.clock.now()
    );
    if (decision.action === 'CLOSE' || decision.action === 'REDUCE') {
      await this.closePosition(decision.triggerPrice, decision.reasonText || decision.reasonCode, {
        quantity: decision.closeQty,
        reasonCode: decision.reasonCode,
      });
    }
    return decision;
  }

  /**
   * Closes confirmed exposure via OMS OrderCoordinator.
   * Never deletes exposure or books PnL if broker rejects or fails to confirm fill (A03, O07, O08, O13).
   */
  async closePosition(exitTriggerPrice, reason = '', closeMeta = {}) {
    if (!this.activePosition && this.omsState !== OMS_STATES.EXIT_PENDING) return null;

    const res = await this.oms.coordinator.submitClose({
      triggerPrice: Number(exitTriggerPrice),
      quantity: closeMeta.quantity ?? null,
      orderType: closeMeta.orderType || entradeConfig.riskRules.defaultExitOrderType || 'MTL',
      limitPrice: closeMeta.limitPrice ?? null,
      reasonCode: closeMeta.reasonCode || 'CLOSE_POSITION',
      reason,
      sourceRule: closeMeta.sourceRule || 'EXIT_ARBITER',
    });

    if (res.coalesced) {
      return null;
    }

    // Rejected or unknown -> exposure remains OPEN / RECONCILING, ZERO PnL booked, alert clearly on close error (O07)
    if (!res.closed && !res.partial) {
      this.lastCloseError = `${res.reasonCode}${res.error ? `: ${res.error}` : ''}`;
      if (this.activePosition) {
        this.exitArbiter.clearClosedEpoch(this.activePosition);
      }
      this._dispatchBackgroundLog(
        `🚨 [CẢNH BÁO ĐÓNG LỆNH CHƯA KHỚP] State: ${res.state} | Lý do: ${res.reasonCode}${res.error ? ` (${res.error})` : ''}. Giữ nguyên vị thế thực tế & khóa mở lệnh mới!`
      );
      return null;
    }
    this.lastCloseError = null;

    const trade = res.trade;
    const summary = this.oms.fillLedger.getSummary();
    if (Number.isFinite(this.initialEquity)) {
      this.currentEquity = this.initialEquity + summary.dailyRealizedNetVnd;
    }

    if (res.partial) {
      const obsTs = closeMeta.observedAt ?? this.clock.now();
      if (closeMeta.tpMilestone && this.activePosition) {
        this.oms.positionStore.markTpMilestone({
          milestone: closeMeta.tpMilestone,
          closedQty: res.closedQty,
          observedAt: obsTs,
        });
      }
      if (Number.isFinite(closeMeta.newHardStop) && this.activePosition) {
        this.oms.positionStore.updateStop({
          newHardStop: closeMeta.newHardStop,
          newSoftStop: closeMeta.newSoftStop ?? closeMeta.newHardStop,
          reason: reason || closeMeta.reasonCode || 'TP_PARTIAL_MOVE_SL',
          observedAt: obsTs,
        });
      }
      this._dispatchNotiNonBlocking(
        this._formatPartialCloseMessage(trade, res, closeMeta, this.activePosition, summary)
      );
      return trade;
    }

    // Full close confirmed -> Đưa trạng thái về FLAT trống lệnh để tiếp tục theo dõi vào lệnh mới!
    this.profitGuard = null;
    this.exitArbiter.resetEpochTracking();
    if (this.learningBridge && typeof this.learningBridge.onConfirmedTradeClosedAsync === 'function') {
      this.learningBridge.onConfirmedTradeClosedAsync(trade, {
        namespace: this.executionMode === 'SHADOW' ? 'SHADOW' : 'DEMO',
        accountScope: this.oms.positionStore.accountId,
        positionEpoch: this.oms.positionStore.epoch,
        isPartial: false,
        exitWinnerRule: closeMeta.reasonCode || 'EXIT_ARBITER',
      });
    }

    this._dispatchNotiNonBlocking(
      this._formatFullCloseMessage(trade, closeMeta, summary)
    );
    return trade;
  }

  /**
   * 14:28 EOD — Nếu còn vị thế mở sẽ đóng qua closePosition (bắn noti ĐÓNG LỆNH),
   * sau đó đối soát ngầm xác nhận deals === 0 trên sàn, không bắn banner tổng kết gây spam (A10, O12).
   */
  async endOfDayReport(lastPrice = null) {
    if (this.activePosition) {
      const exitPx = Number.isFinite(lastPrice)
        ? lastPrice
        : (this.activePosition.lastPrice || this.activePosition.avgEntryPrice);
      await this.closePosition(exitPx, 'Đóng bắt buộc cuối phiên 14h28 (Không giữ qua đêm)', {
        reasonCode: 'EOD_MANDATORY_FLATTEN',
        sourceRule: 'SESSION_EOD_CUTOFF',
      });
    }

    const eod = await this.oms.coordinator.flattenEndOfDay({ referencePrice: lastPrice });
    const summary = eod.summary;

    if (Number.isFinite(this.initialEquity)) {
      this.currentEquity = this.initialEquity + summary.dailyRealizedNetVnd;
    }

    if (!eod.verifiedFlat) {
      const escalationMsg = `
🚨 <b>[ESCALATION EOD — CHƯA XÁC NHẬN FLAT]</b>
📅 Ngày: <b>${this.dateStr}</b> | OMS State: <code>${eod.omsState}</code>
⚠️ <b>Mã cảnh báo:</b> <code>${eod.escalationCode}</code> | Vị thế còn tồn: <b>${eod.residualQty ?? 'UNKNOWN'} HĐ</b>
🛑 Yêu cầu kiểm tra thủ công trên App Entrade ngay trước phiên ATC!
`.trim();
      this._dispatchBackgroundLog(escalationMsg);
      return {
        verifiedFlat: false,
        escalationCode: eod.escalationCode,
        omsState: eod.omsState,
        residualQty: eod.residualQty,
        totalNetMoney: summary.dailyRealizedNetVnd,
        totalNetPoints: summary.dailyNetPoints,
        winRate: summary.winRate,
      };
    }

    const banner = summary.dailyRealizedNetVnd >= 0
      ? '🏆 <b>TỔNG KẾT PHIÊN DEMO — ĐÃ XÁC NHẬN FLAT</b>'
      : '⚠️ <b>TỔNG KẾT PHIÊN DEMO — ĐÃ XÁC NHẬN FLAT</b>';

    const msg = `
${banner} | Ngày: ${this.dateStr} | Ròng: ${summary.dailyRealizedNetVnd >= 0 ? '+' : ''}${summary.dailyRealizedNetVnd.toLocaleString('vi-VN')} đ (${summary.dailyNetPoints >= 0 ? '+' : ''}${summary.dailyNetPoints.toFixed(2)}đ) | ${summary.totalTrades} lệnh (${summary.winTrades}W/${summary.lossTrades}L)
`.trim();

    this._dispatchBackgroundLog(msg);
    return {
      verifiedFlat: true,
      escalationCode: null,
      omsState: eod.omsState,
      residualQty: 0,
      totalNetMoney: summary.dailyRealizedNetVnd,
      totalNetPoints: summary.dailyNetPoints,
      winRate: summary.winRate,
    };
  }
}

module.exports = AutonomousDayManager;
