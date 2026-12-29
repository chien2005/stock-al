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
const { ExpiryRolloverEngine } = require('../derivatives/intelligence/expiryRolloverEngine');
const { isTradingDay } = require('../stock_hunter/core/calendar');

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
    this.liveBrokerSyncIntervalMs = options.liveBrokerSyncIntervalMs ?? 20 * 1000;
    this._lastLiveBrokerSyncAt = 0;
    this.sessionKeepAliveIntervalMs = options.sessionKeepAliveIntervalMs ?? 90 * 1000;
    this._lastSessionKeepAliveAt = 0;
    this.defaultContracts = Number.isInteger(options.defaultContracts) && options.defaultContracts > 0
      ? options.defaultContracts
      : (entradeConfig.riskRules.defaultContracts || 5);
    // Mặc định CHỈ bắn Telegram khi khớp lệnh mở & khớp đóng lệnh; mọi theo dõi/dời SL/08:59/EOD chạy ngầm!
    this.notifyFillAndCloseOnly = options.notifyFillAndCloseOnly !== undefined
      ? Boolean(options.notifyFillAndCloseOnly)
      : (String(process.env.TRADING_DEMO_NOTIFY_VERBOSE || '').toLowerCase() !== 'true');
    this.suppressMorningErrorAlerts = Boolean(options.suppressMorningErrorAlerts);
    // Bật ở production (volumeScalper): khóa cứng T7/CN & ngày lễ VN không quét, không login đối soát, không mở lệnh
    this.enforceTradingDayGuard = Boolean(options.enforceTradingDayGuard);
    this.onPublicSignalBroadcast = typeof options.onPublicSignalBroadcast === 'function'
      ? options.onPublicSignalBroadcast
      : null;

    this.morningRun = null;
    this.lastMorningDate = null;
    this.lastMorningNotiDate = null;
    this.lastMorningFailureDate = null;
    this.lastMorningError = null;
    this.lastCloseError = null;
    this.lastEntryRejectReason = null;
    this.entryRejectCountToday = 0;
    this.dailyOpenedCount = 0;
    this.dailyProbeDate = null;
    this.dailyProbeAttempts = 0;
    this._lastStopOutMeta = null; // Lưu thông tin cú quét SL gần nhất để cho phép đúng 1 quyền phản công Post-Sweep Reclaim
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
      riskRules: {
        defaultContracts: this.defaultContracts,
        ...(options.riskRules || {}),
      },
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
    this.expiryEngine = options.expiryEngine || new ExpiryRolloverEngine();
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
   * Trả về trạng thái bậc quản trị lãi ngày hiện tại:
   * - > 3tr3: Nghỉ mở lệnh mới (PROFIT_STOP_ABOVE_TARGET)
   * - 2tr -> 3tr3: Đi 50% NAV/số HĐ chuẩn sao cho SL xong vẫn dương vốn (PROFIT_HALF_SIZE_PROTECT)
   * - < 2tr (kể cả âm hay vừa gỡ về hòa/dương nhẹ): Đi lệnh bình thường, không giới hạn số lệnh (NORMAL_UNLIMITED)
   */
  getDailyProfitTierStatus() {
    const summary = this.oms.fillLedger.getSummary();
    const netVnd = Number(summary.dailyRealizedNetVnd || 0);
    const rules = this.oms?.riskGate?.rules || entradeConfig.riskRules;
    const stopVnd = rules.dailyProfitStopVnd;
    const halfMinVnd = rules.dailyProfitHalfSizeMinVnd;

    if (Number.isFinite(stopVnd) && stopVnd > 0 && netVnd > stopVnd) {
      return {
        tier: 'PROFIT_STOP_ABOVE_TARGET',
        canOpenNewTrade: false,
        dailyRealizedNetVnd: netVnd,
        label: `🏆 Đã đạt lãi > ${(stopVnd / 1e6).toFixed(1)}tr (+${netVnd.toLocaleString('vi-VN')}đ) — Nghỉ mở lệnh mới bảo toàn lãi`,
      };
    }
    if (Number.isFinite(halfMinVnd) && halfMinVnd > 0 && netVnd >= halfMinVnd) {
      return {
        tier: 'PROFIT_HALF_SIZE_PROTECT',
        canOpenNewTrade: true,
        dailyRealizedNetVnd: netVnd,
        label: `🛡️ Đang lãi +${netVnd.toLocaleString('vi-VN')}đ (vùng 2tr–3tr3) — Đi 50% khối lượng & khóa dương vốn sau SL`,
      };
    }
    return {
      tier: 'NORMAL_UNLIMITED',
      canOpenNewTrade: true,
      dailyRealizedNetVnd: netVnd,
      label: `🚀 Đang ${netVnd >= 0 ? `lãi +${netVnd.toLocaleString('vi-VN')}đ` : `âm ${netVnd.toLocaleString('vi-VN')}đ`} (< 2tr) — Đi 100% khối lượng chuẩn, không giới hạn số lệnh`,
    };
  }

  evaluateDailyProfitPolicy({ baseQty, entryPrice, worstExecutableEntry = null, hardStop, execContext = {} } = {}) {
    const summary = this.oms.fillLedger.getSummary();
    const equityVnd = Number.isFinite(execContext.equityVnd) ? execContext.equityVnd : this.currentEquity;
    const availableCashVnd = Number.isFinite(execContext.availableCashVnd) ? execContext.availableCashVnd : this.availableCash;
    return this.oms.riskGate.computeProfitTierSizing({
      baseQty,
      entryPrice,
      worstExecutableEntry,
      hardStop,
      dailyRealizedNetVnd: summary.dailyRealizedNetVnd,
      equityVnd,
      availableCashVnd,
    });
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

  _isTradingDayAllowed(nowMs = this.clock.now()) {
    if (!this.enforceTradingDayGuard) return true;
    return isTradingDay(new Date(nowMs));
  }

  /**
   * 08:59 / Boot — Login & Reconcile broker truth silently in background BEFORE resetting daily metrics (O09, A10, A23).
   * Kiểm tra tài khoản đầu ngày: nếu còn cầm lệnh qua đêm -> nhận làm lệnh đầu ngày và quản trị TP/SL bình thường.
   */
  async startMorningRoutine(options = {}) {
    if (!options?.bypassTradingDayGuard && !this._isTradingDayAllowed()) {
      return false;
    }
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
    if (this.dateStr !== date) {
      this.dailyOpenedCount = 0;
      this.dailyProbeAttempts = 0;
      this.entryRejectCountToday = 0;
      this.lastEntryRejectReason = null;
    }
    this.dateStr = date;
    // Làm mới bảng hợp đồng F1M/F2M đầu ngày (đặc biệt quan trọng sau ngày đáo hạn Thứ 5 tuần thứ 3 để chuyển pha F1 mới trơn tru)
    resolveActiveContracts(true).catch(() => null);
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
      this.profitGuard = new ProfitLockGuard(this.activePosition, this.oms.riskGate.rules);
      this.exitArbiter.resetEpochTracking();
      await this.oms.coordinator.syncServerHardStop?.({ force: true }).catch(() => null);
    } else {
      this.profitGuard = null;
      this.exitArbiter.resetEpochTracking();
      await this.oms.coordinator.cleanupAllServerStopOrders?.().catch(() => null);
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

  _resolveEffectivePositionRules(pos = null) {
    const base = this.oms?.riskGate?.rules || entradeConfig.riskRules;
    return pos?.harvestRules ? { ...base, ...pos.harvestRules } : base;
  }

  _computeTpPreviewQuantities(pos) {
    const qty = Number(pos?.confirmedQty || 0);
    const initialQty = Number(pos?.initialQty || qty || 1);
    const rules = this._resolveEffectivePositionRules(pos);
    const tp1Ratio = rules.tp1ScaleOutRatio ?? 0.4;
    const tp2Ratio = rules.tp2ScaleOutRatio ?? 0.2;
    const tp1Qty = (qty >= 2 && tp1Ratio > 0) ? Math.min(qty - 1, Math.max(1, Math.round(initialQty * tp1Ratio))) : 0;
    const remAfterTp1 = Math.max(0, qty - tp1Qty);
    const tp2Qty = (remAfterTp1 >= 2 && tp2Ratio > 0) ? Math.min(remAfterTp1 - 1, Math.max(1, Math.round(initialQty * tp2Ratio))) : 0;
    const remAfterTp2 = Math.max(0, remAfterTp1 - tp2Qty);
    return { tp1Qty, remAfterTp1, tp2Qty, remAfterTp2, rules };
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
      const { tp1Qty, remAfterTp1, tp2Qty, remAfterTp2, rules } = this._computeTpPreviewQuantities(pos);
      const tp1Pts = rules.tp1Points ?? 4.5;
      const tp2Pts = rules.tp2Points ?? 6.5;
      const tp2Lock = rules.tp2LockOffset ?? 4.0;
      const tp1Px = Number.isFinite(pos.tp1) ? pos.tp1 : Number((isLong ? entry + tp1Pts : entry - tp1Pts).toFixed(1));
      const tp2Px = Number.isFinite(pos.tp2) ? pos.tp2 : Number((isLong ? entry + tp2Pts : entry - tp2Pts).toFixed(1));
      const tp2SlPx = Number((isLong ? entry + tp2Lock : entry - tp2Lock).toFixed(1));
      const tp3Label = Number.isFinite(pos.tp3) ? `<code>${pos.tp3.toFixed(1)}</code>` : '<i>Hold theo sóng / Đảo chiều</i>';

      const tp1Action = tp1Qty > 0
        ? `Chốt <b>${tp1Qty} HĐ</b>, còn <b>${remAfterTp1} HĐ</b>`
        : `Khóa SL bảo vệ`;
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
🚀 Sẵn sàng theo dõi ngầm <b>V16 Apex Sniper</b> và mở mặc định <b>${this.defaultContracts} HĐ/lệnh</b> khi có điểm phục kích chuẩn (Khóa Lãi Bất Bại 4+1: TP1 chốt 80% thu tiền chắc thắng + Nuôi 20% Runner ăn đại sóng).
`.trim();
  }

  _formatEntryFillMessage(pos, { partial = false, orderRef = null, isReconciled = false } = {}) {
    const isLong = pos.side === 'LONG';
    const entry = pos.avgEntryPrice;
    const riskPts = Math.abs(entry - pos.hardStop).toFixed(1);
    const { tp1Qty, remAfterTp1, tp2Qty, remAfterTp2, rules } = this._computeTpPreviewQuantities(pos);
    const tp1Pts = rules.tp1Points ?? 4.5;
    const tp2Pts = rules.tp2Points ?? 6.5;
    const tp2Lock = rules.tp2LockOffset ?? 4.0;
    const tp1Pct = Math.round((rules.tp1ScaleOutRatio ?? 0.4) * 100);
    const tp2Pct = Math.round((rules.tp2ScaleOutRatio ?? 0.2) * 100);
    const tp1Px = Number.isFinite(pos.tp1) ? pos.tp1 : Number((isLong ? entry + tp1Pts : entry - tp1Pts).toFixed(1));
    const tp2Px = Number.isFinite(pos.tp2) ? pos.tp2 : Number((isLong ? entry + tp2Pts : entry - tp2Pts).toFixed(1));
    const tp2SlPx = Number((isLong ? entry + tp2Lock : entry - tp2Lock).toFixed(1));
    const tp3Label = Number.isFinite(pos.tp3) ? `<code>${pos.tp3.toFixed(1)}</code> (hoặc Đảo chiều)` : '<i>Hold theo sóng / Đảo chiều</i>';
    const runnerOffset = Number.isFinite(rules.tp1LockOffset) ? rules.tp1LockOffset : null;
    const runnerSlDesc = runnerOffset !== null
      ? (runnerOffset === 0
        ? `dời SL về giá vốn <code>${entry.toFixed(1)}</code>`
        : `giữ đệm SL <code>${(isLong ? entry + runnerOffset : entry - runnerOffset).toFixed(1)}</code> (${runnerOffset > 0 ? '+' : ''}${runnerOffset.toFixed(1)}đ — Tổng lô chắc thắng 100%)`)
      : `dời SL giảm rủi ro -0.3R`;

    const sideBanner = isLong ? '🟢 <b>[FILLED] ĐÃ KHỚP MỞ LONG</b>' : '🔴 <b>[FILLED] ĐÃ KHỚP MỞ SHORT</b>';
    const suffix = isReconciled ? ' [ENTRADE DEMO — ĐỐI SOÁT KHỚP]' : ' [ENTRADE DEMO]';
    const refPart = (pos.brokerOrderId || orderRef) ? ` | <b>Mã:</b> <code>${pos.brokerOrderId || orderRef}</code>` : '';
    const tp1Line = tp1Qty > 0
      ? `Chốt <b>${tp1Qty} HĐ</b> (${tp1Pct}%), còn <b>${remAfterTp1} HĐ</b>, ${runnerSlDesc}`
      : `Khóa SL bảo vệ lợi nhuận`;
    const tp2Line = tp2Qty > 0
      ? `Chốt <b>${tp2Qty} HĐ</b> (${tp2Pct}%), còn <b>${remAfterTp2} HĐ</b>, dời SL về <code>${tp2SlPx.toFixed(1)}</code> (+${tp2Lock.toFixed(1)}đ)`
      : `Giữ <b>${remAfterTp2} HĐ</b> runner, dời SL khóa lãi về <code>${tp2SlPx.toFixed(1)}</code> (+${tp2Lock.toFixed(1)}đ)`;

    return `
${sideBanner}${suffix}
━━━━━━━━━━━━━━━━━━━━━━
📌 <b>Hợp đồng:</b> <code>${pos.contractId}</code> | <b>Khớp:</b> <b>${pos.confirmedQty} HĐ</b>${partial ? ' <i>(Khớp một phần)</i>' : ''}${refPart}
🎯 <b>Giá khớp xác nhận:</b> <code>${entry.toFixed(1)}</code> (Signal: <code>${pos.signalPrice.toFixed(1)}</code>)
🛡️ <b>SL (Hard / Soft):</b> <code>${pos.hardStop.toFixed(1)}</code> (-${riskPts}đ) / <code>${pos.softStop.toFixed(1)}</code>
${pos.brokerHardStopArmed ? `🔒 <b>SL Cứng sàn Entrade:</b> <code>${pos.brokerHardStopNote || `Đã gài STOP #${pos.brokerStopOrderId}`}</code>` : `⚡ <b>Bảo vệ SL:</b> <code>Fast-Guard 1.2s${pos.brokerHardStopNote ? ` (${pos.brokerHardStopNote})` : ''}</code>`}
🎯 <b>Kế hoạch chốt lời (TP):</b>
• <b>TP1 (+${tp1Pts.toFixed(1)}đ):</b> <code>${tp1Px.toFixed(1)}</code> → ${tp1Line}
• <b>TP2 (+${tp2Pts.toFixed(1)}đ):</b> <code>${tp2Px.toFixed(1)}</code> → ${tp2Line}
• <b>TP3 (Runner):</b> ${tp3Label} → Giữ <b>${Math.max(1, remAfterTp2)} HĐ</b> runner
💡 <b>Lý do:</b> ${pos.reason || 'V11 OMS Entry'}
`.trim();
  }

  _formatPartialCloseMessage(trade, res, closeMeta, pos, summary) {
    const milestone = String(closeMeta.tpMilestone || '').toUpperCase();
    const tpTitle = milestone === 'TP1'
      ? '🎯 <b>[CHỐT LỜI TP1]</b>'
      : (milestone === 'TP2'
        ? '🎯 <b>[CHỐT LỜI TP2]</b>'
        : (milestone === 'HALF_SL'
          ? '⚠️ <b>[HẠ 60% VỊ THẾ TẠI 50% SL]</b>'
          : (milestone === 'PRE_LUNCH_TRIM'
            ? '🍜 <b>[LÁ CHẮN NGHỈ TRƯA 11:23 — THU HOẠCH TRƯỚC TRƯA]</b>'
            : (milestone === 'PRE_ATC_TRIM' ? '🏁 <b>[HẠ BỚT TRƯỚC ATC — GIỮ RUNNER BIG TREND]</b>' : '⚠️ <b>[ĐÓNG MỘT PHẦN]</b>'))));
    const updatedSL = pos?.hardStop;
    const slOffset = (pos && Number.isFinite(updatedSL))
      ? Number((pos.side === 'LONG' ? updatedSL - pos.avgEntryPrice : pos.avgEntryPrice - updatedSL).toFixed(1))
      : null;
    const slTag = slOffset !== null
      ? `<i>(${slOffset === 0 ? 'Giá vốn' : `Giá vốn ${slOffset > 0 ? '+' : ''}${slOffset}đ`})</i>`
      : '';
    const slLine = Number.isFinite(updatedSL)
      ? `🛡️ <b>SL ${milestone === 'HALF_SL' ? 'hiện tại' : 'mới đã dời'}:</b> <code>${updatedSL.toFixed(1)}</code> ${slTag}`.trim()
      : '';
    let nextTargetLine = '';
    if (milestone === 'HALF_SL' && pos) {
      nextTargetLine = `⏭️ <b>Quản trị tiếp:</b> Giữ <b>${res.residualQty} HĐ</b> còn lại tới SL <code>${pos.hardStop.toFixed(1)}</code> (hoặc quay đầu đạt TP1 <code>${Number.isFinite(pos.tp1) ? pos.tp1.toFixed(1) : 'N/A'}</code>)`;
    } else if (milestone === 'TP1' && pos) {
      const nextTp2 = Number.isFinite(pos.tp2) ? `<code>${pos.tp2.toFixed(1)}</code> (+6.5đ)` : '+6.5đ';
      nextTargetLine = `⏭️ <b>Mục tiêu kế tiếp:</b> TP2 ${nextTp2} → Chốt thêm 20%, dời SL về giá vốn +4.0đ`;
    } else if (milestone === 'TP2' && pos) {
      const tp3Str = Number.isFinite(pos.tp3) ? `<code>${pos.tp3.toFixed(1)}</code> hoặc Đảo chiều / Big Trend qua đêm` : 'Theo sóng / Đảo chiều / Big Trend qua đêm';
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
    const tierAfterClose = this.getDailyProfitTierStatus();
    const nextActionLine = !tierAfterClose.canOpenNewTrade
      ? `🏆 <b>Trạng thái TK:</b> Còn <b>0 HĐ (FLAT)</b> — Đã lãi &gt; 3tr3 (<b>+${summary.dailyRealizedNetVnd.toLocaleString('vi-VN')} đ</b>), nghỉ mở lệnh mới trong ngày!`
      : (tierAfterClose.tier === 'PROFIT_HALF_SIZE_PROTECT'
        ? `🛡️ <b>Trạng thái TK:</b> Còn <b>0 HĐ (FLAT)</b> — Lãi vùng 2tr–3tr3, lệnh sau có điểm đi 50% khối lượng (khóa dương vốn sau SL).`
        : `🔄 <b>Trạng thái TK:</b> Còn <b>0 HĐ (FLAT)</b> — Trống lệnh, tiếp tục đọc cung cầu tìm điểm vào mới (không giới hạn số lệnh).`);
    return `
${resultIcon}${suffix}
━━━━━━━━━━━━━━━━━━━━━━
📌 <b>Hợp đồng:</b> <code>${trade.contractId}</code> | <b>Đã đóng hết:</b> <b>${trade.quantity} HĐ</b> (${trade.side})
📍 <b>Giá khớp vào:</b> <code>${trade.entry.toFixed(1)}</code> ➔ <b>Giá khớp đóng:</b> <code>${trade.exit.toFixed(1)}</code>
📊 <b>Gross:</b> <b>${trade.grossPoints >= 0 ? '+' : ''}${trade.grossPoints.toFixed(2)}đ</b> | Phí/thuế${trade.feeProvisional ? ' (tạm tính)' : ''}: <b>-${trade.feeMoney.toLocaleString('vi-VN')} đ</b>
💰 <b>LÃI/LỖ RÒNG XÁC NHẬN:</b> <code>${trade.netPoints >= 0 ? '+' : ''}${trade.netPoints.toFixed(2)}đ</code> (<b>${trade.netMoney >= 0 ? '+' : ''}${trade.netMoney.toLocaleString('vi-VN')} đ</b>)
📝 <b>Lý do:</b> ${trade.reason}
${nextActionLine}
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
      this.profitGuard = new ProfitLockGuard(this.activePosition, this.oms.riskGate.rules);
      this.exitArbiter.resetEpochTracking();
      this.lastCloseError = null;
      if (recon.reconciledPendingEntry) {
        this._dispatchNotiNonBlocking(
          this._formatEntryFillMessage(this.activePosition, { isReconciled: true })
        );
      } else if (recon.reconciledPartialClose) {
        const pc = recon.reconciledPartialClose;
        const summary = this.oms.fillLedger.getSummary();
        if (Number.isFinite(this.initialEquity)) {
          this.currentEquity = this.initialEquity + summary.dailyRealizedNetVnd;
        }
        if (pc.trade) {
          this._dispatchNotiNonBlocking(
            this._formatPartialCloseMessage(
              pc.trade,
              { closedQty: pc.closedQty, residualQty: pc.residualQty, fillPrice: pc.fillPrice },
              { tpMilestone: pc.tpMilestone, reasonCode: pc.reasonCode },
              this.activePosition,
              summary
            )
          );
        }
      }
      return { synced: true, state: OMS_STATES.OPEN, position: this.activePosition, reconciledPartialClose: recon.reconciledPartialClose || null };
    }

    if (recon.ok && recon.state === OMS_STATES.FLAT) {
      this.profitGuard = null;
      this.exitArbiter.resetEpochTracking();
      this.lastCloseError = null;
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
    if (!execContext?.bypassTradingDayGuard && !this._isTradingDayAllowed()) {
      this.oms.journal.logEvent('ENTRY_REJECTED', {
        reasonCode: 'NON_TRADING_DAY_WEEKEND_OR_HOLIDAY',
        side: orderPlan.side || null,
      }, this.clock.now());
      return null;
    }
    const chartCode = orderPlan.chartCode || 'VN30F1M';
    const hasExplicitSymbol = Boolean(orderPlan.contractId || orderPlan.symbol);
    const explicitSym = orderPlan.contractId || orderPlan.symbol || null;

    if (hasExplicitSymbol && !entradeConfig.isBrokerVerifiedContractSymbol(explicitSym)) {
      this.entryRejectCountToday += 1;
      this.lastEntryRejectReason = `INVALID_CONTRACT_SYMBOL:${explicitSym}`;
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
      this.entryRejectCountToday += 1;
      this.lastEntryRejectReason = `INVALID_CONTRACT_SYMBOL:${explicitSym || chartCode}`;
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
    const baseRules = this.oms?.riskGate?.rules || entradeConfig.riskRules;
    const rules = orderPlan.harvestRules ? { ...baseRules, ...orderPlan.harvestRules } : baseRules;
    const tp1Pts = rules.tp1Points ?? 4.5;
    const tp2Pts = rules.tp2Points ?? 6.5;
    const tp1PctLabel = Math.round((rules.tp1ScaleOutRatio ?? 0.4) * 100);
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
    const requestedQty = orderPlan.quantity ?? this.defaultContracts;
    const worstEntryEst = Number.isFinite(orderPlan.worstExecutableEntry)
      ? orderPlan.worstExecutableEntry
      : Number(orderPlan.decisionQuote?.ask && isLongSide
        ? orderPlan.decisionQuote.ask
        : (orderPlan.decisionQuote?.bid && !isLongSide ? orderPlan.decisionQuote.bid : entryNum));
    const profitPolicy = this.evaluateDailyProfitPolicy({
      baseQty: requestedQty,
      entryPrice: entryNum,
      worstExecutableEntry: worstEntryEst,
      hardStop,
      execContext,
    });
    if (!profitPolicy.allowed) {
      this.entryRejectCountToday += 1;
      this.lastEntryRejectReason = profitPolicy.reasonCode;
      this.oms.journal.logEvent('ENTRY_REJECTED', {
        reasonCode: profitPolicy.reasonCode,
        dailyRealizedNetVnd: profitPolicy.dailyRealizedNetVnd,
        side: orderPlan.side || null,
      }, this.clock.now());
      return null;
    }
    const qtyToOpen = profitPolicy.adjustedQty ?? requestedQty;
    const profitTierNote = profitPolicy.tier === 'PROFIT_HALF_SIZE_PROTECT'
      ? ` [Lãi +${(profitPolicy.dailyRealizedNetVnd / 1e6).toFixed(2)}tr -> Đi 50% (${qtyToOpen} HĐ), SL xong vẫn dương +${(profitPolicy.projectedNetAfterSlVnd / 1e6).toFixed(2)}tr]`
      : '';
    const defaultTpTargetStr = Number.isFinite(tp1Val) && Number.isFinite(tp2Val)
      ? `TP1 ${tp1Val.toFixed(1)} (+${tp1Pts}đ, ${tp1PctLabel}%) | TP2 ${tp2Val.toFixed(1)} (+${tp2Pts}đ, 20%) | TP3 ${Number.isFinite(tp3Val) ? tp3Val.toFixed(1) : 'Đảo chiều'} (20%)`
      : null;
    const dataQuality = execContext.dataQuality || {
      state: 'FRESH_ESTIMATED',
      isTradable: true,
      flags: { cached: false, fallback: false },
    };

    // Quyền phản công Post-Sweep Reclaim (đúng 1 lần duy nhất trong 5 phút sau khi bị quét SL giả rồi xác nhận Fake Breakout Reclaim 100%)
    const nowTs = this.clock.now();
    let effectiveEnforceCooldown = Boolean(execContext.enforceReentryCooldown);
    if (
      effectiveEnforceCooldown &&
      orderPlan.allowPostStopReclaimOverride === true &&
      this._lastStopOutMeta &&
      this._lastStopOutMeta.reclaimUsed === false &&
      (nowTs - this._lastStopOutMeta.closeTs) <= 5 * 60 * 1000
    ) {
      this._lastStopOutMeta.reclaimUsed = true;
      effectiveEnforceCooldown = false;
      this.oms.journal.logEvent('POST_SWEEP_RECLAIM_COOLDOWN_OVERRIDE', {
        priorSide: this._lastStopOutMeta.side,
        newSide: orderPlan.side,
        elapsedMs: nowTs - this._lastStopOutMeta.closeTs,
      }, nowTs);
    }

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
      harvestRules: orderPlan.harvestRules || null,
      reason: `${orderPlan.reason || 'V11 OMS Entry'}${profitTierNote}`,
      isReverse: Boolean(orderPlan.isReverse),
    }, {
      executionMode: execContext.executionMode || this.executionMode,
      equityVnd: Number.isFinite(execContext.equityVnd) ? execContext.equityVnd : this.currentEquity,
      availableCashVnd: Number.isFinite(execContext.availableCashVnd) ? execContext.availableCashVnd : this.availableCash,
      dataQuality,
      requireDataQuality: execContext.requireDataQuality ?? true,
      isSessionTradable: execContext.isSessionTradable ?? true,
      enforceReentryCooldown: effectiveEnforceCooldown,
    });

    // 1. Rejected by RiskGate or Broker -> FLAT, NO paper fallback (O02, S10)
    if (!res.accepted) {
      this.entryRejectCountToday += 1;
      this.lastEntryRejectReason = `${res.reasonCode || 'ENTRY_REJECTED'}${res.error ? ` (${res.error})` : ''}`;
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
    this.dailyOpenedCount += 1;
    this.profitGuard = new ProfitLockGuard(pos, this._resolveEffectivePositionRules(pos));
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
      const rules = this.oms?.riskGate?.rules || entradeConfig.riskRules;
      const slDist = rules.maxInitialSL || 5.8;
      const tp1Pts = rules.tp1Points ?? 4.5;
      const tp2Pts = rules.tp2Points ?? 6.5;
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
      this.profitGuard = new ProfitLockGuard(this.activePosition, this.oms.riskGate.rules);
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
    if (!tickMeta?.bypassTradingDayGuard && !this._isTradingDayAllowed(tickMeta?.observedAt ?? this.clock.now())) {
      return { action: 'NO_ACTION', reasonCode: 'NON_TRADING_DAY_WEEKEND_OR_HOLIDAY' };
    }
    // CRITICAL FIX (EXIT_PENDING Deadlock): Phải LUÔN tự đối soát khi OMS đang ở ENTRY_PENDING / EXIT_PENDING / RECONCILING
    // NGAY CẢ KHI this.activePosition != null (trong EXIT_PENDING, activePosition vẫn còn giữ giá trị!).
    // Nếu giá đang vi phạm HardStop trong lúc bị EXIT_PENDING -> ép force=true đối soát tức thì để cắt lỗ phần còn lại ngay!
    if ([OMS_STATES.ENTRY_PENDING, OMS_STATES.EXIT_PENDING, OMS_STATES.RECONCILING].includes(this.omsState)) {
      const posCheck = this.activePosition;
      const urgentHardStopBreach = Boolean(
        posCheck &&
        Number.isFinite(currentPrice) &&
        Number.isFinite(posCheck.hardStop) &&
        (posCheck.side === 'LONG' ? currentPrice <= posCheck.hardStop : currentPrice >= posCheck.hardStop)
      );
      await this.syncPendingStateWithBroker({ force: urgentHardStopBreach });
    }
    if (!this.activePosition) return { action: 'NO_POSITION' };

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

    // Đồng bộ định kỳ với sàn trong phiên: tự bắt tình huống trader chốt/cắt tay, call margin giảm HĐ (1,2,3,4 HĐ -> tiếp tục quản trị) hoặc đóng hết (0 HĐ -> về FLAT), đồng thời giữ token luôn sống nếu trader đăng nhập App!
    if (this.activePosition && (observedAt - this._lastLiveBrokerSyncAt >= this.liveBrokerSyncIntervalMs)) {
      const liveSync = await this.syncOpenPositionWithBroker({ observedAt });
      if (liveSync?.closedExternally || !this.activePosition) {
        return { action: 'NO_POSITION', reasonCode: 'EXTERNAL_FULL_CLOSE_SYNCED' };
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
      await this.oms.coordinator.syncServerHardStop?.().catch(() => null);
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

    // CRITICAL FIX: Nếu OMS đang kẹt ở EXIT_PENDING / RECONCILING (không phải mutex đang bận chạy song song),
    // tự động đối soát tức thì với sàn trước khi submitClose để KHÔNG BAO GIỜ dính lỗi CANNOT_CLOSE_IN_STATE_EXIT_PENDING!
    if (
      [OMS_STATES.EXIT_PENDING, OMS_STATES.RECONCILING].includes(this.omsState) &&
      !this.oms.coordinator._mutex.isLocked()
    ) {
      await this.syncPendingStateWithBroker({ force: true });
      if (!this.activePosition || this.omsState === OMS_STATES.FLAT) {
        return null;
      }
    }

    // Sau khi tự giải cứu EXIT_PENDING (VD 5 HĐ -> còn 2 HĐ), nếu closeMeta.quantity vượt quá số HĐ còn lại -> tự điều chỉnh đúng số HĐ còn lại!
    let effectiveQty = closeMeta.quantity ?? null;
    if (
      effectiveQty !== null &&
      this.activePosition &&
      Number.isInteger(this.activePosition.confirmedQty) &&
      effectiveQty > this.activePosition.confirmedQty
    ) {
      effectiveQty = this.activePosition.confirmedQty;
    }

    const res = await this.oms.coordinator.submitClose({
      triggerPrice: Number(exitTriggerPrice),
      quantity: effectiveQty,
      orderType: closeMeta.orderType || entradeConfig.riskRules.defaultExitOrderType || 'MTL',
      limitPrice: closeMeta.limitPrice ?? null,
      reasonCode: closeMeta.reasonCode || 'CLOSE_POSITION',
      reason,
      sourceRule: closeMeta.sourceRule || 'EXIT_ARBITER',
      tpMilestone: closeMeta.tpMilestone || null,
      newHardStop: closeMeta.newHardStop ?? null,
      newSoftStop: closeMeta.newSoftStop ?? null,
    });

    if (res.coalesced) {
      return null;
    }

    // Rejected or unknown -> kiểm tra nhanh xem trader/margin call có vừa đóng hết hoặc hạ bớt HĐ trên sàn hay không trước khi cảnh báo!
    if (!res.closed && !res.partial) {
      if (this.activePosition && res.reasonCode === 'BROKER_CLOSE_REJECTED') {
        const extSync = await this.syncOpenPositionWithBroker({ force: true, observedAt: closeMeta.observedAt ?? this.clock.now() });
        if (extSync?.closedExternally) {
          this.lastCloseError = null;
          return null;
        }
      }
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
        await this.oms.coordinator.syncServerHardStop?.({ force: true }).catch(() => null);
      }
      this._dispatchNotiNonBlocking(
        this._formatPartialCloseMessage(trade, res, closeMeta, this.activePosition, summary)
      );
      if (this.onPublicSignalBroadcast) {
        Promise.resolve()
          .then(() => this.onPublicSignalBroadcast({
            eventType: 'PARTIAL_CLOSE',
            trade,
            closeMeta,
            remainingPosition: this.activePosition ? {
              side: this.activePosition.side,
              confirmedQty: this.activePosition.confirmedQty,
              initialQty: this.activePosition.initialQty,
              avgEntryPrice: this.activePosition.avgEntryPrice,
              hardStop: this.activePosition.hardStop,
              tp2: this.activePosition.tp2,
              tp3: this.activePosition.tp3,
            } : null,
          }))
          .catch(() => null);
      }
      return trade;
    }

    // Full close confirmed -> Đưa trạng thái về FLAT trống lệnh để tiếp tục theo dõi vào lệnh mới!
    this.profitGuard = null;
    this.exitArbiter.resetEpochTracking();
    const closeCodeUpper = String(closeMeta?.reasonCode || '').toUpperCase();
    if (trade && trade.netMoney < 0 && (closeCodeUpper.includes('STOP') || /SL|STOP/i.test(String(trade.reason || '')))) {
      this._lastStopOutMeta = {
        side: trade.side,
        contractId: trade.contractId,
        closeTs: trade.closeTs || this.clock.now(),
        exitPrice: trade.exit,
        reclaimUsed: false,
      };
    } else {
      this._lastStopOutMeta = null;
    }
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
    if (this.onPublicSignalBroadcast) {
      Promise.resolve()
        .then(() => this.onPublicSignalBroadcast({
          eventType: 'FULL_CLOSE',
          trade,
          closeMeta,
          remainingPosition: null,
        }))
        .catch(() => null);
    }
    return trade;
  }

  /**
   * Kiểm tra xem hôm nay bot đã có ít nhất 1 lệnh mở/đóng hay đang giữ vị thế chưa.
   */
  hasTradedToday() {
    return this.dailyOpenedCount > 0 || this.closedTrades.length > 0 || Boolean(this.activePosition);
  }

  /**
   * DEMO-ONLY Daily Minimum 1-Trade Probe (13:45–14:15 VN):
   * Nếu suốt sáng đến 13:45 bot quá chặt chưa đi lệnh nào (0 mở, 0 đóng, đang FLAT),
   * tự chọn chiều có ưu thế dòng tiền cao nhất trong ngày và mở 1 lệnh kỷ luật (đủ SL 4.5đ, 50% SL, TP1/TP2/TP3)
   * gắn tag [DEMO DAILY PROBE] để đảm bảo mỗi phiên đều có data thống kê & backtest liên tục!
   * Tuyệt đối KHÔNG chạy ngoài chế độ DEMO và KHÔNG vi phạm RiskGate.
   */
  async maybeOpenDemoDailyProbe({
    currentPrice,
    currentTimeHHMM = null,
    candles1m = [],
    candles5m = [],
    pillarAnalysis = null,
    contractId = null,
  } = {}) {
    if (this.executionMode !== 'DEMO') return null;
    if (!this._isTradingDayAllowed()) return null;
    const activeRules = this.oms?.riskGate?.rules || entradeConfig.riskRules;
    if (activeRules.demoMinDailyTradesEnabled !== true) return null;
    if (this.omsState !== OMS_STATES.FLAT || this.activePosition || this.isHalted) return null;
    if (this.hasTradedToday()) return null;
    if (!Number.isFinite(currentPrice) || currentPrice <= 0) return null;

    const nowDate = new Date(this.clock.now());
    const todayStr = nowDate.toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
    const hhmm = currentTimeHHMM || nowDate.toLocaleTimeString('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false }).slice(0, 5);
    const winStart = entradeConfig.riskRules.demoMinDailyTradeWindowStart || '13:45';
    const winEnd = entradeConfig.riskRules.demoMinDailyTradeWindowEnd || '14:15';
    if (hhmm < winStart || hhmm > winEnd) return null;

    if (this.dailyProbeDate === todayStr && this.dailyProbeAttempts >= 2) {
      return null;
    }
    if (this.dailyProbeDate !== todayStr) {
      this.dailyProbeDate = todayStr;
      this.dailyProbeAttempts = 0;
    }

    // Chọn chiều ưu thế nhất theo dòng tiền & cấu trúc trong phiên (không tung đồng xu)
    let biasScore = 0;
    const reasons = [];

    if (Array.isArray(candles1m) && candles1m.length >= 5) {
      let num = 0;
      let den = 0;
      for (const c of candles1m) {
        const v = Number(c.volume || 1);
        const typ = ((c.high ?? c.close) + (c.low ?? c.close) + c.close) / 3;
        num += typ * v;
        den += v;
      }
      const vwap = den > 0 ? num / den : candles1m[candles1m.length - 1].close;
      if (currentPrice >= vwap) {
        biasScore += 2;
        reasons.push(`Giá >= VWAP (${vwap.toFixed(1)})`);
      } else {
        biasScore -= 2;
        reasons.push(`Giá < VWAP (${vwap.toFixed(1)})`);
      }

      const last3 = candles1m.slice(-3);
      const slope3 = last3[last3.length - 1].close - last3[0].open;
      if (slope3 >= 0) biasScore += 1;
      else biasScore -= 1;
    }

    if (Array.isArray(candles5m) && candles5m.length >= 1) {
      const last5m = candles5m[candles5m.length - 1];
      if (last5m.close >= last5m.open) {
        biasScore += 2;
        reasons.push('Nến 5M gần nhất XANH');
      } else {
        biasScore -= 2;
        reasons.push('Nến 5M gần nhất ĐỎ');
      }
    }

    if (pillarAnalysis) {
      const pScore = Number(pillarAnalysis.pillarScore ?? pillarAnalysis.score ?? pillarAnalysis.netScore ?? 0);
      if (pScore > 0) { biasScore += 2; reasons.push('Trụ VN30 nghiêng kéo'); }
      else if (pScore < 0) { biasScore -= 2; reasons.push('Trụ VN30 nghiêng xả'); }
    }

    const side = biasScore >= 0 ? 'LONG' : 'SHORT';
    const isLong = side === 'LONG';
    const slPts = activeRules.demoMinDailyTradeSlPts || 4.5;
    const hardStop = Number((isLong ? currentPrice - slPts : currentPrice + slPts).toFixed(1));
    const tp1Pts = activeRules.tp1Points ?? 4.5;
    const tp2Pts = activeRules.tp2Points ?? 6.5;
    const tp1 = Number((isLong ? currentPrice + tp1Pts : currentPrice - tp1Pts).toFixed(1));
    const tp2 = Number((isLong ? currentPrice + tp2Pts : currentPrice - tp2Pts).toFixed(1));
    const qty = entradeConfig.riskRules.demoMinDailyTradeContracts || this.defaultContracts || 5;

    this.dailyProbeAttempts += 1;
    const biasSummary = reasons.length > 0 ? reasons.join(', ') : `BiasScore ${biasScore}`;

    return this.openPosition({
      contractId: contractId || undefined,
      side,
      quantity: qty,
      entryPrice: currentPrice,
      signalPrice: currentPrice,
      slPrice: hardStop,
      hardStop,
      softStop: hardStop,
      tp1,
      tp2,
      tp3: null,
      setupId: 'DEMO_DAILY_PROBE',
      reason: `[DEMO DAILY PROBE] Đảm bảo >=1 lệnh/ngày làm data thống kê (${biasSummary})`,
    }, {
      enforceReentryCooldown: false,
    });
  }

  /**
   * Giữ phiên token Entrade luôn sống khi đang trống lệnh (FLAT):
   * nếu trader đăng nhập bất chợt vào App Entrade khiến token cũ bị đá (401), lệnh GET nhẹ này sẽ tự relogin & cập nhật token mới ngay!
   */
  async keepBrokerSessionAlive({ force = false, observedAt = this.clock.now() } = {}) {
    if (!this.client || this.executionMode !== 'DEMO') return { checked: false, skipped: true };
    if (!force && (observedAt - this._lastSessionKeepAliveAt < this.sessionKeepAliveIntervalMs)) {
      return { checked: false, throttled: true };
    }
    this._lastSessionKeepAliveAt = observedAt;
    try {
      const bal = await this.client.getAccountBalance();
      if (bal?.success && Number.isFinite(bal.totalCash)) {
        this.currentEquity = bal.totalCash;
        this.availableCash = bal.availableCash;
        return { checked: true, ok: true, equity: bal.totalCash };
      }
      return { checked: true, ok: false, code: bal?.code || 'KEEPALIVE_FAILED' };
    } catch (err) {
      return { checked: true, ok: false, error: err.message };
    }
  }

  /**
   * Đồng bộ vị thế đang mở với sàn trong phiên (tự thích nghi khi con người chốt/SL tay, call margin giảm HĐ 1,2,3,4 hoặc đóng hết về 0 HĐ).
   * Đồng thời mỗi lần poll GET /derivative/deals cũng giữ phiên token luôn tươi (tự relogin nếu trader vừa đăng nhập App).
   */
  async syncOpenPositionWithBroker({ force = false, observedAt = this.clock.now() } = {}) {
    const pos = this.activePosition;
    if (!pos || this.omsState !== OMS_STATES.OPEN) {
      return { synced: false, skipped: true };
    }
    if (!force && (observedAt - this._lastLiveBrokerSyncAt < this.liveBrokerSyncIntervalMs)) {
      return { synced: false, throttled: true };
    }
    this._lastLiveBrokerSyncAt = observedAt;

    try {
      const dealsRes = await this.oms.adapter.fetchDeals();
      if (!dealsRes || !dealsRes.success) {
        return { synced: false, reasonCode: 'DEALS_FETCH_FAILED' };
      }

      const matchingDeal = (dealsRes.deals || []).find(
        d => d.status === 'OPEN' && d.symbol === pos.contractId && d.side === pos.side && d.openQty > 0
      ) || null;

      // 1. Không còn deal mở trên sàn -> chỉ kết luận đã đóng hết nếu deal này ĐÃ TỪNG được xác nhận trên sàn (tránh false flat do độ trễ sàn hoặc mock tĩnh)
      if (!matchingDeal) {
        if (!pos.brokerDealVerified) {
          return { synced: false, waitingBrokerMaterialize: true };
        }
        const prevQty = pos.confirmedQty;
        const prevSide = pos.side;
        const prevContract = pos.contractId;
        this.oms.positionStore.setReconciling('EXTERNAL_FULL_CLOSE_DETECTED');
        this.oms.positionStore.confirmFlat('EXTERNAL_FULL_CLOSE_CONFIRMED');
        this.oms.fillLedger.entryLots = this.oms.fillLedger.entryLots.filter(l => l.contractId !== prevContract);
        this.profitGuard = null;
        this.exitArbiter.resetEpochTracking();
        this._dispatchNotiNonBlocking(`
🔄 <b>[ĐỒNG BỘ SÀN — ĐÃ ĐÓNG HẾT VỊ THẾ]</b> [ENTRADE DEMO]
━━━━━━━━━━━━━━━━━━━━━━
📌 <b>Vị thế trước đó:</b> <b>${prevSide === 'LONG' ? '🟢 LONG' : '🔴 SHORT'} ${prevQty} HĐ</b> <code>${prevContract}</code>
✅ <b>Trạng thái sàn hiện tại:</b> <b>0 HĐ (FLAT)</b> <i>(Đã đóng tay trên App hoặc Call Margin)</i>
🚀 Bot đã đưa trạng thái về <b>trống lệnh (FLAT)</b> và tiếp tục theo dõi tìm điểm vào lệnh mới!
`.trim());
        return { synced: true, closedExternally: true, prevQty };
      }

      // Đánh dấu deal đã thực sự hiện diện trên sàn
      if (!pos.brokerDealVerified) {
        this.oms.positionStore.position.brokerDealVerified = true;
      }

      // 2. Số lượng HĐ thực tế trên sàn khác với local (VD: 5 -> 4, 3, 2, 1 do chốt tay / call margin, hoặc trader bồi thêm HĐ)
      if (Number.isInteger(matchingDeal.openQty) && matchingDeal.openQty > 0 && matchingDeal.openQty !== pos.confirmedQty) {
        const prevQty = pos.confirmedQty;
        const nextQty = matchingDeal.openQty;
        const nextEntry = Number.isFinite(matchingDeal.avgEntryPrice) && matchingDeal.avgEntryPrice > 0
          ? matchingDeal.avgEntryPrice
          : pos.avgEntryPrice;

        this.oms.positionStore.syncExternalQuantityChange({
          newConfirmedQty: nextQty,
          newAvgEntryPrice: nextEntry,
          reason: nextQty < prevQty ? 'EXTERNAL_REDUCE_OR_MARGIN_CALL' : 'EXTERNAL_ADD_QTY',
          observedAt,
        });
        this.oms.fillLedger.seedOpenExposureFromReconcile({
          contractId: pos.contractId,
          side: pos.side,
          confirmedQty: nextQty,
          avgEntryPrice: nextEntry,
          fillTs: pos.firstFillTs,
          dealId: matchingDeal.dealId,
        });
        this.profitGuard = new ProfitLockGuard(this.activePosition, this.oms.riskGate.rules);

        const changeVerb = nextQty < prevQty ? 'giảm' : 'tăng';
        this._dispatchNotiNonBlocking(`
🔄 <b>[ĐỒNG BỘ SÀN — CẬP NHẬT KHỐI LƯỢNG]</b> [ENTRADE DEMO]
━━━━━━━━━━━━━━━━━━━━━━
📌 <b>Hợp đồng:</b> <code>${pos.contractId}</code> | <b>Vị thế:</b> ${pos.side === 'LONG' ? '🟢 LONG' : '🔴 SHORT'}
📦 <b>Khối lượng ${changeVerb}:</b> <b>${prevQty} HĐ</b> ➔ <b>${nextQty} HĐ</b> <i>(Chốt/chỉnh tay hoặc Call Margin)</i>
🛡️ <b>SL hiện tại:</b> <code>${this.activePosition.hardStop.toFixed(1)}</code> | <b>TP1:</b> <code>${Number.isFinite(this.activePosition.tp1) ? this.activePosition.tp1.toFixed(1) : 'N/A'}</code> | <b>TP2:</b> <code>${Number.isFinite(this.activePosition.tp2) ? this.activePosition.tp2.toFixed(1) : 'N/A'}</code>
✅ Bot tiếp tục theo dõi &amp; quản trị <b>${nextQty} HĐ</b> còn lại bình thường!
`.trim());
        return { synced: true, quantityChanged: true, prevQty, newQty: nextQty };
      }

      return { synced: true, unchanged: true, openQty: matchingDeal.openQty };
    } catch (err) {
      console.warn('[DayManager] Live broker sync warning:', err.message);
      return { synced: false, error: err.message };
    }
  }

  /**
   * Đánh giá Big Trend Runner lúc 14:28 (trước ATC):
   * Được quyền hold runner vào ATC / qua đêm khi đã đạt vùng TP2/TP3, lãi đang mở rộng tốt & chưa bị kéo ngược từ đỉnh sóng!
   */
  evaluateBigTrendHoldOvernight(pos, lastPrice, trendContext = null) {
    if (!pos || !Number.isFinite(lastPrice) || lastPrice <= 0) {
      return { shouldHold: false, reason: 'NO_POSITION_OR_PRICE' };
    }
    const rules = this.oms?.riskGate?.rules || entradeConfig.riskRules;
    if (rules.overnightBigTrendHoldEnabled === false) {
      return { shouldHold: false, reason: 'BIG_TREND_HOLD_DISABLED' };
    }
    if (trendContext?.isReversing === true || trendContext?.forceFlatten === true) {
      return { shouldHold: false, reason: 'REVERSAL_OR_FORCE_FLATTEN' };
    }

    // Tuyệt đối KHÔNG giữ hợp đồng đang đáo hạn (Expiry Day — Thứ 5 tuần thứ 3) qua đêm vào thanh toán tiền mặt!
    const expiryCheck = trendContext?.isExpiryDay === true
      ? { isExpiryDay: true }
      : this.expiryEngine.evaluate({
          asOfMs: this.clock.now(),
          f1Symbol: pos.contractId,
          f1MatureDate: trendContext?.f1MatureDate || null,
        });
    if (expiryCheck.isExpiryDay) {
      return { shouldHold: false, reason: 'EXPIRY_DAY_NO_OVERNIGHT_HOLD' };
    }

    const isLong = pos.side === 'LONG';
    const entry = Number(pos.avgEntryPrice ?? pos.entryPrice);
    const hardStop = Number(pos.hardStop ?? pos.currentSL);
    const currentProfitPts = Number((isLong ? (lastPrice - entry) : (entry - lastPrice)).toFixed(2));
    const lockedProfitPts = Number((isLong ? (hardStop - entry) : (entry - hardStop)).toFixed(2));
    const peakPts = Math.max(Number(pos.mfe || 0), currentProfitPts);
    const pullbackFromPeak = Number((peakPts - currentProfitPts).toFixed(2));

    const minProfitPts = rules.overnightHoldMinProfitPts ?? 8.0;
    const minLockedPts = rules.overnightHoldMinLockedPts ?? 4.0;
    const maxPullbackPts = rules.overnightHoldMaxPullbackPts ?? 2.5;
    const maxOvernightContracts = rules.overnightHoldMaxContracts ?? 2;

    const inTp2Tp3Zone = Boolean(pos.tp2Hit) || currentProfitPts >= minProfitPts;
    const strongProfit = currentProfitPts >= minProfitPts;
    const safeLockedStop = lockedProfitPts >= minLockedPts;
    const trendStillExpanding = pullbackFromPeak <= maxPullbackPts;

    if (inTp2Tp3Zone && strongProfit && safeLockedStop && trendStillExpanding) {
      return {
        shouldHold: true,
        trimToQty: pos.confirmedQty > maxOvernightContracts ? 1 : null,
        currentProfitPts,
        lockedProfitPts,
        peakPts,
        pullbackFromPeak,
        reason: `Big ${pos.side} đang mở rộng lãi TP3 (+${currentProfitPts.toFixed(1)}đ | Đỉnh +${peakPts.toFixed(1)}đ | Lùi ${pullbackFromPeak.toFixed(1)}đ | SL khóa +${lockedProfitPts.toFixed(1)}đ)`,
      };
    }

    return {
      shouldHold: false,
      currentProfitPts,
      lockedProfitPts,
      peakPts,
      pullbackFromPeak,
      reason: 'BELOW_BIG_TREND_HOLD_CRITERIA',
    };
  }

  /**
   * 14:28 EOD — Nếu có Big Trend (TP2/TP3 lãi mở rộng hợp lý & chưa suy yếu) -> được quyền giữ runner qua ATC / qua đêm;
   * ngược lại đóng bắt buộc trước ATC & đối soát xác nhận deals === 0 trên sàn (A10, O12).
   */
  async endOfDayReport(lastPrice = null, options = {}) {
    if (this.activePosition) {
      const exitPx = Number.isFinite(lastPrice)
        ? lastPrice
        : (this.activePosition.lastPrice || this.activePosition.avgEntryPrice);

      const bigTrendEval = options.forceFlatten
        ? { shouldHold: false, reason: 'FORCE_FLATTEN' }
        : this.evaluateBigTrendHoldOvernight(this.activePosition, exitPx, options.trendContext || null);

      if (bigTrendEval.shouldHold) {
        // Nếu đang cầm quá nhiều HĐ (>2 HĐ) thì chốt bớt trước ATC, chỉ giữ lại 1 HĐ runner để kiểm soát rủi ro gap qua đêm
        if (Number.isInteger(bigTrendEval.trimToQty) && this.activePosition.confirmedQty > bigTrendEval.trimToQty) {
          const trimQty = this.activePosition.confirmedQty - bigTrendEval.trimToQty;
          await this.closePosition(exitPx, `Big Trend trước ATC: chốt bớt ${trimQty} HĐ, giữ ${bigTrendEval.trimToQty} HĐ runner qua đêm`, {
            quantity: trimQty,
            reasonCode: 'PRE_ATC_BIG_TREND_TRIM',
            tpMilestone: 'PRE_ATC_TRIM',
            sourceRule: 'BIG_TREND_OVERNIGHT_POLICY',
          });
        }

        if (this.activePosition) {
          const pos = this.activePosition;
          const isLong = pos.side === 'LONG';
          const trailDist = entradeConfig.riskRules.trailingDistance ?? 2.8;
          const tightStop = Number((isLong ? exitPx - trailDist : exitPx + trailDist).toFixed(1));
          const isBetterStop = isLong ? tightStop > pos.hardStop : tightStop < pos.hardStop;
          if (isBetterStop) {
            this.oms.positionStore.updateStop({
              newHardStop: tightStop,
              newSoftStop: tightStop,
              reason: 'BIG_TREND_OVERNIGHT_STOP_LOCK',
              observedAt: this.clock.now(),
            });
          }
          this.oms.positionStore.markOvernightBigTrendHold({
            reason: bigTrendEval.reason,
            observedAt: this.clock.now(),
          });

          const summary = this.oms.fillLedger.getSummary();
          const finalPos = this.activePosition;
          const finalLockedPts = (isLong ? (finalPos.hardStop - finalPos.avgEntryPrice) : (finalPos.avgEntryPrice - finalPos.hardStop)).toFixed(1);
          this._dispatchNotiNonBlocking(`
🚀 <b>[14:28 BIG TREND — GIỮ RUNNER QUA ATC / QUA ĐÊM]</b> [ENTRADE DEMO]
━━━━━━━━━━━━━━━━━━━━━━
📌 <b>Hợp đồng:</b> <code>${finalPos.contractId}</code> | <b>Giữ tiếp:</b> <b>${finalPos.confirmedQty} HĐ</b> (${isLong ? '🟢 BIG LONG' : '🔴 BIG SHORT'})
📍 <b>Giá vốn:</b> <code>${finalPos.avgEntryPrice.toFixed(1)}</code> | <b>Giá 14:28:</b> <code>${exitPx.toFixed(1)}</code> (<b>+${bigTrendEval.currentProfitPts.toFixed(1)}đ</b> | Đỉnh: +${bigTrendEval.peakPts.toFixed(1)}đ)
🛡️ <b>SL khóa lãi:</b> <code>${finalPos.hardStop.toFixed(1)}</code> (<b>+${finalLockedPts}đ</b>)
🔥 <b>Quyết định:</b> ${bigTrendEval.reason} → Giữ runner qua ATC/qua đêm, sáng mai 08:59 tự đối soát &amp; quản trị tiếp!
📈 <b>Lãi đã chốt trong phiên:</b> <b>${summary.dailyRealizedNetVnd >= 0 ? '+' : ''}${summary.dailyRealizedNetVnd.toLocaleString('vi-VN')} đ</b>
`.trim());

          return {
            verifiedFlat: false,
            heldOvernightBigTrend: true,
            escalationCode: null,
            omsState: this.omsState,
            residualQty: finalPos.confirmedQty,
            totalNetMoney: summary.dailyRealizedNetVnd,
            totalNetPoints: summary.dailyNetPoints,
            winRate: summary.winRate,
            bigTrendReason: bigTrendEval.reason,
          };
        }
      }

      await this.closePosition(exitPx, 'Đóng bắt buộc cuối phiên 14h28 (Không giữ qua đêm)', {
        reasonCode: 'EOD_MANDATORY_FLATTEN',
        sourceRule: 'SESSION_EOD_CUTOFF',
      });
    }

    const eod = await this.oms.coordinator.flattenEndOfDay({ referencePrice: lastPrice });
    if (eod.verifiedFlat) {
      await this.oms.coordinator.cleanupAllServerStopOrders?.().catch(() => null);
    }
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
