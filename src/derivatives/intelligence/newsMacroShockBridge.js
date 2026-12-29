/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   📰 V16 APEX SNIPER — 24/7 NEWS-DERIVATIVES MACRO SHOCK BRIDGE       ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Nối trực tiếp luồng tin 90s từ vnNewsRadarService (23 nguồn)       ║
 * ║    + Báo cáo Morning Analyst 08:05 vào Bot Phái Sinh VN30F1M          ║
 * ║  • 11:23 Pre-Lunch Shield: Chặn kẹt 5 HĐ qua giờ nghỉ trưa 11:30–13:00║
 * ║  • 12:55 Midday Macro Re-Anchor: Phá khóa hướng buổi sáng tức thì     ║
 * ║    khi có tin Chính phủ / Thủ tướng / NHNN / Thuế quan / Fed buổi trưa║
 * ║  • Intraday News + Cash Surge Flip: Thoát khẩn P0 trong < 4 giây      ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const fs = require('fs');
const path = require('path');
const { EXIT_PRIORITY } = require('../execution/exitArbiter');
const dominanceClassifier = require('../dominanceClassifier');
const vnNewsRadarService = require('../../stock_hunter/data/vnNewsRadarService');

const MORNING_PLAN_SNAPSHOT_PATH = path.join(__dirname, '../../../data/vn30f_morning_analyst_v2_last.json');

const HIGH_VELOCITY_POLICY_RX = /(thủ tướng|chính phủ|ngân hàng nhà nước|\bnhnn\b|lãi suất|room tín dụng|tỷ giá|thuế quan|tariff|nâng hạng|ftse|msci|krx|\bfed\b|\bfomc\b|emergency|khẩn cấp|ngừng bắn|ceasefire|không kích|missile|khởi tố|bắt tạm giam|s&p 500|nasdaq|dow jones|nikkei|hang seng)/i;

const VALID_LUNCH_MODES = new Set(['PROTECTED_RUNNER_ONLY', 'CLOSE_ALL_1123']);

function resolveLunchShieldMode(rawMode = process.env.VN30F_V16_LUNCH_MODE) {
  const cleaned = String(rawMode || '').trim().toUpperCase();
  if (VALID_LUNCH_MODES.has(cleaned)) return cleaned;
  return 'PROTECTED_RUNNER_ONLY';
}

class NewsMacroShockBridge {
  constructor(options = {}) {
    this.lunchMode = VALID_LUNCH_MODES.has(options.lunchMode)
      ? options.lunchMode
      : resolveLunchShieldMode();
    this.runnerMinLunchProfitPts = options.runnerMinLunchProfitPts ?? 4.5;
    this.criticalImpactThreshold = options.criticalImpactThreshold ?? 8;
    this.lastMiddayReAnchorDate = null;
    this.lastMiddayResult = null;
    this.pendingPostLunchExit = null; // { targetSide, reason, createdAt }
    this.lastEvaluatedShock = null;
  }

  resetDaily() {
    this.lastMiddayReAnchorDate = null;
    this.lastMiddayResult = null;
    this.pendingPostLunchExit = null;
    this.lastEvaluatedShock = null;
  }

  setLunchMode(mode) {
    const upper = String(mode || '').trim().toUpperCase();
    if (VALID_LUNCH_MODES.has(upper)) {
      this.lunchMode = upper;
    }
    return this.lunchMode;
  }

  /**
   * Đọc danh sách catalyst nóng từ vnNewsRadarService (cache RAM/disk, 0ms network I/O).
   */
  _readLiveCatalysts(catalystsOverride = null) {
    if (Array.isArray(catalystsOverride)) return catalystsOverride;
    const merged = [];
    const seen = new Set();
    try {
      const catStore = vnNewsRadarService.loadNewsCatalystCache?.();
      for (const item of (catStore?.catalysts || [])) {
        if (!item) continue;
        const id = item.newsId || item.title;
        if (id && !seen.has(id)) {
          seen.add(id);
          merged.push(item);
        }
      }
    } catch (_) { /* optional */ }

    try {
      const noteStore = vnNewsRadarService.loadNewsNotesStore?.();
      for (const item of (noteStore?.notes || [])) {
        if (!item) continue;
        const id = item.newsId || item.title;
        if (id && !seen.has(id)) {
          seen.add(id);
          merged.push(item);
        }
      }
    } catch (_) { /* optional */ }

    return merged;
  }

  /**
   * Đọc mốc ngữ cảnh từ báo cáo Morning Analyst 08:05 (nếu đã chạy sáng nay).
   */
  readMorningPlanContext() {
    try {
      if (!fs.existsSync(MORNING_PLAN_SNAPSHOT_PATH)) return null;
      const parsed = JSON.parse(fs.readFileSync(MORNING_PLAN_SNAPSHOT_PATH, 'utf8'));
      return {
        dateStr: parsed.dateStr || null,
        contract: parsed.contract || null,
        modelUsed: parsed.modelUsed || null,
        summarySnippet: String(parsed.rawMarkdown || '').slice(0, 650),
      };
    } catch (_) {
      return null;
    }
  }

  /**
   * Phân tích xung lực tin tức vĩ mô / chính sách / hệ thống trong cửa sổ thời gian gần nhất.
   */
  evaluateRecentMacroShock({
    nowMs = Date.now(),
    lookbackMinutes = 90,
    sinceMs = null,
    catalystsOverride = null,
    asiaMarketShiftPct = null, // VD: Nikkei/HangSeng biến động mạnh giờ trưa (+2.0% / -2.0%)
  } = {}) {
    const cutoffMs = Number.isFinite(sinceMs) ? sinceMs : (nowMs - lookbackMinutes * 60 * 1000);
    const items = this._readLiveCatalysts(catalystsOverride);

    let bullScore = 0;
    let bearScore = 0;
    const matchedCatalysts = [];

    for (const c of items) {
      if (!c || c.horizon === 'NOISE') continue;
      const pubMs = Number.isFinite(c.publishedMs)
        ? c.publishedMs
        : (c.publishedAt ? Date.parse(c.publishedAt) : (Number.isFinite(c.notedAtMs) ? c.notedAtMs : NaN));
      if (!Number.isFinite(pubMs) || pubMs < cutoffMs || pubMs > nowMs + 5 * 60_000) continue;

      const strength = Number(c.impactStrength || 0);
      if (strength < 7) continue;

      const text = `${c.titleVi || ''} ${c.title || ''} ${c.oneLineTakeaway || ''}`;
      const isPolicyOrSystemic = HIGH_VELOCITY_POLICY_RX.test(text);
      const affectsVn30Core = c.impactScope === 'MACRO' ||
        (Array.isArray(c.affectedSectors) && (c.affectedSectors.includes('BANK') || c.affectedSectors.includes('SECURITIES')));

      if (!affectsVn30Core && !isPolicyOrSystemic) continue;

      const weight = (strength >= 9 ? 10 : (strength >= 8 ? 7 : 4)) + (isPolicyOrSystemic ? 3 : 0);
      if (c.sentiment === 'BULLISH') {
        bullScore += weight;
      } else if (c.sentiment === 'BEARISH') {
        bearScore += weight;
      } else {
        continue;
      }

      matchedCatalysts.push({
        newsId: c.newsId || null,
        title: c.titleVi || c.title || 'Tin vĩ mô',
        sentiment: c.sentiment,
        impactStrength: strength,
        isPolicyOrSystemic,
        publishedMs: pubMs,
        weight,
      });
    }

    if (Number.isFinite(asiaMarketShiftPct)) {
      if (asiaMarketShiftPct >= 1.8) bullScore += 7;
      else if (asiaMarketShiftPct <= -1.8) bearScore += 7;
    }

    const netShockScore = bullScore - bearScore;
    let state = 'NEUTRAL';
    let dominantDirection = null;

    if (netShockScore >= 9 && bullScore >= 9) {
      state = 'CRITICAL_BULL_SHOCK';
      dominantDirection = 'LONG';
    } else if (netShockScore <= -9 && bearScore >= 9) {
      state = 'CRITICAL_BEAR_SHOCK';
      dominantDirection = 'SHORT';
    } else if (netShockScore >= 5) {
      state = 'MILD_BULL_CATALYST';
      dominantDirection = 'LONG';
    } else if (netShockScore <= -5) {
      state = 'MILD_BEAR_CATALYST';
      dominantDirection = 'SHORT';
    }

    matchedCatalysts.sort((a, b) => (b.weight - a.weight) || (b.publishedMs - a.publishedMs));
    const result = {
      state,
      isCriticalShock: state === 'CRITICAL_BULL_SHOCK' || state === 'CRITICAL_BEAR_SHOCK',
      dominantDirection,
      bullScore,
      bearScore,
      netShockScore,
      topHeadlines: matchedCatalysts.slice(0, 3),
      evaluatedAtMs: nowMs,
    };
    this.lastEvaluatedShock = result;
    return result;
  }

  /**
   * 11:23 Pre-Lunch Shield:
   * - Cấm mở lệnh mới trong vùng 11:18–11:30.
   * - Từ 11:23–11:29: Không bao giờ giữ 5 HĐ lửng lơ hoặc đang lỗ qua giờ nghỉ trưa 11:30–13:00!
   *   Chỉ giữ tối đa 1 HĐ Runner nếu đã chốt TP1, đang có đệm lãi >= +4.5đ và không có tin vĩ mô ngược chiều.
   */
  evaluatePreLunchShield({
    timeHHMM,
    position = null,
    currentPrice = null,
    nowMs = Date.now(),
    catalystsOverride = null,
  } = {}) {
    const hhmm = String(timeHHMM || '');
    const blockNewEntries = hhmm >= '11:18' && hhmm < '13:00';
    const inShieldWindow = hhmm >= '11:23' && hhmm <= '11:29';

    if (!inShieldWindow || !position || Number(position.confirmedQty ?? position.quantity ?? 0) <= 0) {
      return {
        blockNewEntries,
        inShieldWindow,
        action: 'NONE',
        proposal: null,
      };
    }

    const qty = Number(position.confirmedQty ?? position.quantity ?? 1);
    const entry = Number(position.avgEntryPrice ?? position.entryPrice);
    const px = Number.isFinite(currentPrice) ? currentPrice : Number(position.lastPrice ?? entry);
    const isLong = position.side === 'LONG';
    const floatingPts = Number((isLong ? (px - entry) : (entry - px)).toFixed(2));
    const shock = this.evaluateRecentMacroShock({ nowMs, lookbackMinutes: 90, catalystsOverride });
    const opposingShock = (isLong && shock.dominantDirection === 'SHORT') || (!isLong && shock.dominantDirection === 'LONG');

    if (this.lunchMode === 'CLOSE_ALL_1123' || opposingShock) {
      const why = opposingShock
        ? `Lá chắn nghỉ trưa 11:23 + Tin vĩ mô ngược chiều (${shock.state}) -> Đóng toàn bộ ${qty} HĐ trước 11:30`
        : `Lá chắn nghỉ trưa 11:23 (CLOSE_ALL) -> Đóng toàn bộ ${qty} HĐ bảo toàn vốn qua trưa`;
      return {
        blockNewEntries: true,
        inShieldWindow: true,
        action: 'CLOSE',
        proposal: {
          positionId: position.positionId || position.id,
          positionEpoch: position.epoch ?? 1,
          observedAt: nowMs,
          ruleId: 'V16_PRE_LUNCH_SHIELD_CLOSE',
          priority: EXIT_PRIORITY.P1_OPERATIONAL,
          action: 'CLOSE',
          closeQty: qty,
          triggerPrice: px,
          reasonCode: 'PRE_LUNCH_SHIELD_FLATTEN',
          reasonText: why,
        },
      };
    }

    // Chế độ mặc định PROTECTED_RUNNER_ONLY: chỉ cho phép giữ lại tối đa 1 HĐ Runner đã chốt TP1 với đệm >= +4.5đ
    const runnerQualified = Boolean(position.tp1Hit) && floatingPts >= this.runnerMinLunchProfitPts;
    if (!runnerQualified) {
      return {
        blockNewEntries: true,
        inShieldWindow: true,
        action: 'CLOSE',
        proposal: {
          positionId: position.positionId || position.id,
          positionEpoch: position.epoch ?? 1,
          observedAt: nowMs,
          ruleId: 'V16_PRE_LUNCH_UNPROTECTED_EXIT',
          priority: EXIT_PRIORITY.P1_OPERATIONAL,
          action: 'CLOSE',
          closeQty: qty,
          triggerPrice: px,
          reasonCode: 'PRE_LUNCH_UNPROTECTED_FLATTEN',
          reasonText: `Lá chắn nghỉ trưa 11:23: Vị thế chưa đủ đệm Runner (TP1=${Boolean(position.tp1Hit)}, Lãi=${floatingPts >= 0 ? '+' : ''}${floatingPts}đ < +${this.runnerMinLunchProfitPts}đ) -> Đóng 100% tránh bẫy tin trưa`,
        },
      };
    }

    if (qty > 1) {
      const trimQty = qty - 1;
      const safeLockStop = Number((isLong ? entry + 1.5 : entry - 1.5).toFixed(1));
      const improvedStop = isLong
        ? (safeLockStop > position.hardStop ? safeLockStop : position.hardStop)
        : (safeLockStop < position.hardStop ? safeLockStop : position.hardStop);
      return {
        blockNewEntries: true,
        inShieldWindow: true,
        action: 'REDUCE',
        proposal: {
          positionId: position.positionId || position.id,
          positionEpoch: position.epoch ?? 1,
          observedAt: nowMs,
          ruleId: 'V16_PRE_LUNCH_TRIM_RUNNER',
          priority: EXIT_PRIORITY.P1_OPERATIONAL,
          action: 'REDUCE',
          closeQty: trimQty,
          newHardStop: improvedStop,
          newSoftStop: improvedStop,
          tpMilestone: 'PRE_LUNCH_TRIM',
          triggerPrice: px,
          reasonCode: 'PRE_LUNCH_TRIM_TO_1_RUNNER',
          reasonText: `Lá chắn nghỉ trưa 11:23: Thu hoạch ${trimQty} HĐ, chỉ giữ 1 HĐ Runner (đệm +${floatingPts}đ) qua trưa`,
        },
      };
    }

    return {
      blockNewEntries: true,
      inShieldWindow: true,
      action: 'HOLD_PROTECTED_RUNNER',
      proposal: null,
    };
  }

  /**
   * 12:55 Midday Macro Re-Anchor:
   * Quét toàn bộ tin tức phát sinh trong khung nghỉ trưa 11:20–12:59.
   * Nếu có CRITICAL_BULL_SHOCK / CRITICAL_BEAR_SHOCK:
   *  1. Phá khóa hướng buổi sáng trong dominanceClassifier ngay lập tức (0 độ trễ 10 phút!).
   *  2. Nếu còn giữ 1 HĐ Runner ngược hướng tin trưa -> đặt cờ thoát ngay tick đầu 13:00!
   */
  runMiddayMacroReAnchor({
    dateKey = null,
    nowMs = Date.now(),
    activePosition = null,
    catalystsOverride = null,
    asiaMarketShiftPct = null,
  } = {}) {
    const resolvedDate = dateKey || new Date(nowMs + 7 * 3600_000).toISOString().slice(0, 10);
    const shock = this.evaluateRecentMacroShock({
      nowMs,
      lookbackMinutes: 105, // Trọn khung 11:15 -> 13:00
      catalystsOverride,
      asiaMarketShiftPct,
    });

    let dominanceOverridden = false;
    this.pendingPostLunchExit = null;

    if (shock.isCriticalShock) {
      const topTitle = shock.topHeadlines[0]?.title || shock.state;
      dominanceClassifier.applyMacroShockOverride({
        shockState: shock.state,
        allowedDirection: shock.dominantDirection,
        reason: `12:55 Midday Re-Anchor: ${topTitle}`,
        timestampMs: nowMs,
      });
      dominanceOverridden = true;

      if (activePosition && activePosition.side && activePosition.side !== shock.dominantDirection) {
        this.pendingPostLunchExit = {
          targetSide: activePosition.side,
          shockState: shock.state,
          reason: `🚨 Tin vĩ mô giờ nghỉ trưa đảo chiều (${topTitle}) -> Đóng ngay vị thế ${activePosition.side} mở phiên chiều 13:00`,
          createdAt: nowMs,
        };
      }
    } else {
      // Dù không có tin cực sốc, vẫn reset cooldown 10p lúc 12:55 để phiên chiều 13:00 phân loại tươi theo dòng tiền mới
      dominanceClassifier.forceReclassify();
    }

    const summary = {
      dateKey: resolvedDate,
      evaluatedAtMs: nowMs,
      shock,
      dominanceOverridden,
      pendingPostLunchExit: this.pendingPostLunchExit,
    };
    this.lastMiddayReAnchorDate = resolvedDate;
    this.lastMiddayResult = summary;
    return summary;
  }

  /**
   * Kiểm tra thoát lệnh Runner ngay giây đầu mở phiên chiều 13:00 nếu trưa vừa có tin đảo chiều.
   */
  consumePostLunchOpeningExit(position, currentPrice, nowMs = Date.now()) {
    if (!this.pendingPostLunchExit || !position || Number(position.confirmedQty ?? 0) <= 0) {
      return null;
    }
    if (position.side !== this.pendingPostLunchExit.targetSide) {
      this.pendingPostLunchExit = null;
      return null;
    }
    const pending = this.pendingPostLunchExit;
    this.pendingPostLunchExit = null;
    return {
      positionId: position.positionId || position.id,
      positionEpoch: position.epoch ?? 1,
      observedAt: nowMs,
      ruleId: 'V16_POST_LUNCH_MACRO_FLIP_EXIT',
      priority: EXIT_PRIORITY.P0_HARD_RISK,
      action: 'CLOSE',
      closeQty: position.confirmedQty,
      triggerPrice: currentPrice,
      reasonCode: 'MIDDAY_MACRO_FLIP_EMERGENCY',
      reasonText: pending.reason,
    };
  }

  /**
   * Cầu chì trong phiên (Intraday Breaking News + Cash Surge Flip):
   * Đang cầm Short mà nổ tin tốt + >=18/30 mã VN30 dựng đứng (hoặc ngược lại) -> bắn P0_HARD_RISK thoát ngay trong < 4s!
   */
  evaluateIntradayEmergencyFlip({
    position,
    currentPrice,
    cashBasketEngine,
    nowMs = Date.now(),
    catalystsOverride = null,
  } = {}) {
    if (!position || Number(position.confirmedQty ?? 0) <= 0 || !cashBasketEngine) {
      return null;
    }

    const cashSurge = cashBasketEngine.detectCashSurgeAgainstPosition(position.side);
    if (!cashSurge.surgingAgainst) return null;

    const shock = this.evaluateRecentMacroShock({
      nowMs,
      lookbackMinutes: 60,
      catalystsOverride,
    });

    const isLong = position.side === 'LONG';
    const newsOpposes = isLong
      ? (shock.state === 'CRITICAL_BEAR_SHOCK' || shock.state === 'MILD_BEAR_CATALYST')
      : (shock.state === 'CRITICAL_BULL_SHOCK' || shock.state === 'MILD_BULL_CATALYST');

    if (!newsOpposes) return null;

    const headline = shock.topHeadlines[0]?.title || shock.state;
    return {
      positionId: position.positionId || position.id,
      positionEpoch: position.epoch ?? 1,
      observedAt: nowMs,
      ruleId: 'V16_NEWS_AND_CASH_FLIP_CIRCUIT_BREAKER',
      priority: EXIT_PRIORITY.P0_HARD_RISK,
      action: 'CLOSE',
      closeQty: position.confirmedQty,
      triggerPrice: currentPrice,
      reasonCode: 'NEWS_CASH_SURGE_FLIP_EMERGENCY',
      reasonText: `🚨 CẦU CHÌ VĨ MÔ + CƠ SỞ ĐẢO CHIỀU: Tin nóng (${headline}) + ${cashSurge.detail} -> Thoát khẩn ${position.side} bảo vệ vốn!`,
    };
  }

  getStatusSummary() {
    return {
      lunchMode: this.lunchMode,
      lastMiddayReAnchorDate: this.lastMiddayReAnchorDate,
      lastEvaluatedShock: this.lastEvaluatedShock,
      pendingPostLunchExit: this.pendingPostLunchExit,
    };
  }
}

module.exports = {
  NewsMacroShockBridge,
  resolveLunchShieldMode,
  HIGH_VELOCITY_POLICY_RX,
};
