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
    // Mặc định CHỈ bắn Telegram khi khớp lệnh mở & khớp đóng lệnh; mọi theo dõi/dời SL/08:59/EOD chạy ngầm!
    this.notifyFillAndCloseOnly = options.notifyFillAndCloseOnly !== undefined
      ? Boolean(options.notifyFillAndCloseOnly)
      : (String(process.env.TRADING_DEMO_NOTIFY_VERBOSE || '').toLowerCase() !== 'true');

    this.morningRun = null;
    this.lastMorningDate = null;
    this.lastMorningFailureDate = null;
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
   */
  async startMorningRoutine() {
    const date = new Date(this.clock.now()).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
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
    const loginRes = await this.client.login();
    if (!loginRes.success) {
      if (this.lastMorningFailureDate !== date) {
        this.lastMorningFailureDate = date;
        this._dispatchBackgroundLog(`⚠️ [08:59] Không thể đăng nhập Entrade DEMO: ${loginRes.error}`);
      }
      return false;
    }

    // Reconcile broker orders/deals/balance BEFORE resetting daily ledger! (O09, A10)
    const recon = await this.oms.coordinator.bootReconcile({ resetDailyIfFlat: true });
    if (recon.balance?.success && Number.isFinite(recon.balance.totalCash)) {
      this.initialEquity = recon.balance.totalCash;
      this.currentEquity = recon.balance.totalCash;
      this.availableCash = recon.balance.availableCash;
    }

    if (!recon.ok) {
      this._dispatchBackgroundLog(
        `🛑 [OMS HALTED] Đối soát đầu ngày thất bại (${recon.reasonCode}). Đã khóa mở vị thế mới.`
      );
      return false;
    }

    if (recon.state === OMS_STATES.OPEN && this.activePosition) {
      this.profitGuard = new ProfitLockGuard(this.activePosition);
    } else {
      this.profitGuard = null;
      this.exitArbiter.resetEpochTracking();
    }

    const exposureNote = this.activePosition
      ? `Khôi phục vị thế tồn từ sàn: ${this.activePosition.side} ${this.activePosition.confirmedQty} HĐ ${this.activePosition.contractId} @ ${this.activePosition.avgEntryPrice}`
      : 'Sàn xác nhận FLAT (0 vị thế tồn)';

    this._dispatchBackgroundLog(
      `🌅 [ENTRADE DEMO V11] Đối soát ngầm hoàn tất (${this.dateStr} | Mode: ${this.executionMode}): ${exposureNote}`
    );
    this.lastMorningDate = date;
    return true;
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
    const dataQuality = execContext.dataQuality || {
      state: 'FRESH_ESTIMATED',
      isTradable: true,
      flags: { cached: false, fallback: false },
    };

    const res = await this.oms.coordinator.submitEntry({
      contractId: resolvedSymbol,
      chartCode,
      side: orderPlan.side,
      quantity: orderPlan.quantity ?? 1,
      orderType: orderPlan.orderType || 'MTL',
      limitPrice: orderPlan.limitPrice ?? null,
      entryPrice: Number(orderPlan.entryPrice),
      signalPrice: Number.isFinite(orderPlan.signalPrice) ? orderPlan.signalPrice : Number(orderPlan.entryPrice),
      worstExecutableEntry: orderPlan.worstExecutableEntry,
      hardStop,
      softStop,
      entryBand: orderPlan.entryBand || null,
      tp1: orderPlan.tp1 ?? null,
      tp2: orderPlan.tp2 ?? null,
      tpTarget: orderPlan.tpTarget || null,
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

    // 4. Confirmed fill -> OPEN! (BẮN NOTI KHỚP LỆNH MỞ)
    const pos = this.activePosition;
    this.profitGuard = new ProfitLockGuard(pos);
    this._lastStatusReportAt = this.clock.now();

    const riskPts = Math.abs(pos.avgEntryPrice - pos.hardStop).toFixed(1);
    const sideBanner = pos.side === 'LONG' ? '🟢 <b>[FILLED] ĐÃ KHỚP MỞ LONG</b>' : '🔴 <b>[FILLED] ĐÃ KHỚP MỞ SHORT</b>';
    const msg = `
${sideBanner} [ENTRADE DEMO]
━━━━━━━━━━━━━━━━━━━━━━
📌 <b>Hợp đồng:</b> <code>${pos.contractId}</code> | <b>SL khớp:</b> <b>${pos.confirmedQty} HĐ</b>${res.partial ? ' <i>(Khớp một phần)</i>' : ''} | <b>Mã lệnh:</b> <code>${pos.brokerOrderId || res.orderIntentId}</code>
🎯 <b>Giá khớp xác nhận:</b> <code>${pos.avgEntryPrice.toFixed(1)}</code> (Signal: <code>${pos.signalPrice.toFixed(1)}</code>)
🛡️ <b>Hard Stop:</b> <code>${pos.hardStop.toFixed(1)}</code> (-${riskPts}đ) | <b>Soft Stop:</b> <code>${pos.softStop.toFixed(1)}</code>
🎯 <b>Mục tiêu:</b> <code>${pos.tpTarget || 'Theo cấu trúc'}</code>
💡 <b>Lý do:</b> ${pos.reason}
`.trim();

    this._dispatchNotiNonBlocking(msg);
    return pos;
  }

  /**
   * Evaluates realtime tick strictly through ExitArbiter (ignores cached/fallback ticks — D01, A06).
   * Dời SL khóa lãi & theo dõi vị thế chạy ngầm 100%, KHÔNG bắn Telegram gây spam!
   */
  async onPriceTick(currentPrice, tickMeta = {}) {
    if (!this.activePosition) return { action: 'NO_POSITION' };

    if (tickMeta.isTradable === false || tickMeta.isFallback === true || tickMeta.isCached === true) {
      this.oms.journal.logEvent('DATA_GAP', {
        reasonCode: 'NON_TRADABLE_TICK_IGNORED',
        source: tickMeta.source || 'FALLBACK',
        price: currentPrice,
      }, tickMeta.observedAt || this.clock.now());
      return { action: 'HOLD', reasonCode: 'NON_TRADABLE_TICK_IGNORED' };
    }

    const decision = this.exitArbiter.arbitrateTick({
      position: this.activePosition,
      price: currentPrice,
      bid: tickMeta.bid ?? null,
      ask: tickMeta.ask ?? null,
      observedAt: tickMeta.observedAt ?? this.clock.now(),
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

    if (decision.action === 'CLOSE' || decision.action === 'REDUCE') {
      await this.closePosition(decision.triggerPrice, decision.reasonText || decision.reasonCode, {
        quantity: decision.closeQty,
        reasonCode: decision.reasonCode,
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
      reasonCode: closeMeta.reasonCode || 'CLOSE_POSITION',
      reason,
      sourceRule: closeMeta.sourceRule || 'EXIT_ARBITER',
    });

    if (res.coalesced) {
      return null;
    }

    // Rejected or unknown -> exposure remains OPEN / RECONCILING, ZERO PnL booked, log silently in background (O07)
    if (!res.closed && !res.partial) {
      this._dispatchBackgroundLog(
        `🚨 [CẢNH BÁO ĐÓNG LỆNH CHƯA KHỚP] State: ${res.state} | Lý do: ${res.reasonCode}${res.error ? ` (${res.error})` : ''}. Giữ nguyên vị thế thực tế & khóa mở lệnh mới!`
      );
      return null;
    }

    const trade = res.trade;
    const summary = this.oms.fillLedger.getSummary();
    if (Number.isFinite(this.initialEquity)) {
      this.currentEquity = this.initialEquity + summary.dailyRealizedNetVnd;
    }

    if (res.partial) {
      this._dispatchNotiNonBlocking(
        `⚠️ <b>[ĐÓNG MỘT PHẦN]</b> Đã khớp đóng ${res.closedQty} HĐ @ <code>${res.fillPrice.toFixed(1)}</code> | Còn giữ: <b>${res.residualQty} HĐ</b>.`
      );
      return trade;
    }

    // Full close confirmed (BẮN NOTI KHỚP ĐÓNG LỆNH + kích hoạt L1 Trade-by-Trade Learning bất đồng bộ, L40)
    this.profitGuard = null;
    if (this.learningBridge && typeof this.learningBridge.onConfirmedTradeClosedAsync === 'function') {
      this.learningBridge.onConfirmedTradeClosedAsync(trade, {
        namespace: this.executionMode === 'SHADOW' ? 'SHADOW' : 'DEMO',
        accountScope: this.oms.positionStore.accountId,
        positionEpoch: this.oms.positionStore.epoch,
        isPartial: false,
        exitWinnerRule: closeMeta.reasonCode || 'EXIT_ARBITER',
      });
    }

    const isWin = trade.netMoney > 0;
    const resultIcon = isWin ? '🎉 <b>[CLOSE FILLED] CHỐT LÃI</b>' : '🛑 <b>[CLOSE FILLED] CẮT LỖ</b>';
    const msg = `
${resultIcon} [ENTRADE DEMO]
━━━━━━━━━━━━━━━━━━━━━━
📌 <b>Hợp đồng:</b> <code>${trade.contractId}</code> | <b>Chiều đóng:</b> ${trade.side} (${trade.quantity} HĐ)
📍 <b>Giá khớp vào:</b> <code>${trade.entry.toFixed(1)}</code> ➔ <b>Giá khớp đóng:</b> <code>${trade.exit.toFixed(1)}</code>
📊 <b>Gross:</b> <b>${trade.grossPoints >= 0 ? '+' : ''}${trade.grossPoints.toFixed(2)}đ</b> | Phí/thuế${trade.feeProvisional ? ' (tạm tính)' : ''}: <b>-${trade.feeMoney.toLocaleString('vi-VN')} đ</b>
💰 <b>LÃI/LỖ RÒNG XÁC NHẬN:</b> <code>${trade.netPoints >= 0 ? '+' : ''}${trade.netPoints.toFixed(2)}đ</code> (<b>${trade.netMoney >= 0 ? '+' : ''}${trade.netMoney.toLocaleString('vi-VN')} đ</b>)
📝 <b>Lý do:</b> ${trade.reason}
📈 <b>Lũy kế ngày:</b> ${summary.totalTrades} lệnh (${summary.winTrades}W/${summary.lossTrades}L) | Ròng: <b>${summary.dailyRealizedNetVnd >= 0 ? '+' : ''}${summary.dailyRealizedNetVnd.toLocaleString('vi-VN')} đ</b>
`.trim();

    this._dispatchNotiNonBlocking(msg);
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
