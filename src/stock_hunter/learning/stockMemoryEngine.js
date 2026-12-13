/**
 * AI STOCK HUNTER V5.0 - Multi-Day Stock Episodic Memory & Anti-Flip-Flop Engine
 * Giải quyết triệt để vấn đề "mỗi ngày bắn 1 noti độc lập, nay mạnh mai yếu không liên quan nhau":
 * - Lưu trí nhớ đa phiên (tối đa 20 phiên gần nhất) & luận điểm hiện tại (`activeThesis`) cho toàn bộ 131 mã
 * - Áp dụng Anti-Flip-Flop Hysteresis:
 *   + Mã đang giữ luận điểm Radar/Setup nếu chỉ rung lắc nhẹ 1 phiên trong biên chịu đựng -> HOLD_THESIS_PULLBACK (không xóa sổ vô cớ)
 *   + Mã đã nằm Stage 4 nhiều phiên (>= 4p) hồi xanh 1 phiên đơn lẻ -> TURNAROUND_WATCH (chống fomo bull-trap, ghi rõ chuỗi ngày yếu trước đó)
 * - Tự động tổng hợp Diễn biến Đa Phiên (`transitions`): Thăng cấp, Duy trì luận điểm phiên thứ N, Chuyển pha từ yếu sang mạnh, Hủy kịch bản.
 */

const fs = require('fs');
const path = require('path');
const { toVnComponents } = require('../core/calendar');

const DATA_DIR = path.join(__dirname, '..', '..', '..', 'data');
const MEMORY_FILE = path.join(DATA_DIR, 'sh_stock_memory.json');

const THESIS_STATES = Object.freeze({
  ACTIVE_BUY: 'ACTIVE_BUY',
  ACTIVE_WATCH: 'ACTIVE_WATCH',
  EARLY_RADAR: 'EARLY_RADAR',
  HOLD_THESIS_PULLBACK: 'HOLD_THESIS_PULLBACK',
  TURNAROUND_WATCH: 'TURNAROUND_WATCH',
  AVOID_DOWNTREND: 'AVOID_DOWNTREND',
  NEUTRAL: 'NEUTRAL',
});

const POSITIVE_STATES = new Set([
  THESIS_STATES.ACTIVE_BUY,
  THESIS_STATES.ACTIVE_WATCH,
  THESIS_STATES.EARLY_RADAR,
  THESIS_STATES.HOLD_THESIS_PULLBACK,
]);

class StockMemoryEngine {
  constructor(filePath = MEMORY_FILE) {
    this.filePath = filePath;
    this.state = this.load();
  }

  load() {
    try {
      if (this.filePath && fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.bySymbol) {
          return parsed;
        }
      }
    } catch (e) { /* fallback */ }
    return {
      schemaVersion: '5.0',
      updatedAt: null,
      lastSessionDate: null,
      bySymbol: {},
      lastTransitions: null,
    };
  }

  save() {
    if (!this.filePath) return;
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      this.state.updatedAt = new Date().toISOString();
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (e) {
      console.error('⚠️ StockMemoryEngine.save error:', e.message);
    }
  }

  getSymbolMemory(symbol) {
    return this.state.bySymbol[symbol] || null;
  }

  /**
   * Trả về ngữ cảnh trí nhớ ĐÃ CÓ TRƯỚC phiên hiện tại (Zero Look-Ahead!) để decisionEngine chấm điểm liên tục
   */
  getPriorContextForSymbol(symbol, currentDateStr) {
    const rec = this.state.bySymbol[symbol];
    if (!rec) {
      return {
        hasHistory: false,
        priorState: THESIS_STATES.NEUTRAL,
        streakSessions: 0,
        avoidStreakSessions: 0,
        flipCount5d: 0,
        continuityBonus: 0,
        isFirstBounceAfterDowntrend: false,
        thesisOriginDate: null,
        thesisOriginPrice: null,
        note: null,
      };
    }

    // Lọc bỏ bản ghi cùng ngày hiện tại (nếu đang chạy lại scan lần 2 trong cùng ngày)
    const pastTimeline = (rec.timeline || []).filter(t => t.dateStr < currentDateStr);
    if (pastTimeline.length === 0) {
      return {
        hasHistory: false,
        priorState: THESIS_STATES.NEUTRAL,
        streakSessions: 0,
        avoidStreakSessions: 0,
        flipCount5d: 0,
        continuityBonus: 0,
        isFirstBounceAfterDowntrend: false,
        thesisOriginDate: null,
        thesisOriginPrice: null,
        note: null,
      };
    }

    const lastPast = pastTimeline[pastTimeline.length - 1];
    const priorState = lastPast.thesisState || THESIS_STATES.NEUTRAL;

    // Đếm chuỗi phiên liên tiếp ở trạng thái tích cực hoặc AVOID_DOWNTREND
    let positiveStreak = 0;
    let avoidStreak = 0;
    for (let i = pastTimeline.length - 1; i >= 0; i--) {
      const st = pastTimeline[i].thesisState;
      if (POSITIVE_STATES.has(st)) {
        if (avoidStreak === 0) positiveStreak++;
        else break;
      } else if (st === THESIS_STATES.AVOID_DOWNTREND) {
        if (positiveStreak === 0) avoidStreak++;
        else break;
      } else {
        break;
      }
    }

    // Đếm số lần đổi cực (Mạnh <-> Yếu) trong 5 phiên gần nhất (chống nhiễu flip-flop!)
    const last5 = pastTimeline.slice(-5);
    let flipCount5d = 0;
    let prevPol = 0;
    for (const row of last5) {
      const pol = POSITIVE_STATES.has(row.thesisState) ? 1 : (row.thesisState === THESIS_STATES.AVOID_DOWNTREND ? -1 : 0);
      if (pol !== 0 && prevPol !== 0 && pol !== prevPol) flipCount5d++;
      if (pol !== 0) prevPol = pol;
    }

    // Tính điểm liên tục (bounded [-5, +6])
    let continuityBonus = 0;
    if (positiveStreak >= 2 && flipCount5d === 0) {
      continuityBonus = Math.min(6, 2 + positiveStreak);
    } else if (positiveStreak === 1 && flipCount5d === 0) {
      continuityBonus = 2;
    } else if (flipCount5d >= 2) {
      continuityBonus = -4;
    }

    // Nếu vừa trải qua chuỗi >= 4 phiên Stage 4 / Avoid -> cảnh báo không vội fomo phiên hồi đầu tiên
    const isFirstBounceAfterDowntrend = avoidStreak >= 4;
    if (isFirstBounceAfterDowntrend) {
      continuityBonus = Math.min(continuityBonus, -3);
    }

    const originRow = positiveStreak > 0 ? pastTimeline[pastTimeline.length - positiveStreak] : null;
    const note = positiveStreak >= 1
      ? `Duy trì luận điểm phiên thứ ${positiveStreak + 1} (từ ${originRow?.dateStr} @ ${((originRow?.priceVnd || 0) / 1000).toFixed(2)})`
      : (isFirstBounceAfterDowntrend ? `Vừa thoát chuỗi ${avoidStreak} phiên yếu/Stage 4 — cần giữ nền thêm` : null);

    return {
      hasHistory: true,
      priorState,
      priorStage: lastPast.stage || 'UNKNOWN',
      priorRs5: lastPast.rs5 ?? null,
      priorPriceVnd: lastPast.priceVnd ?? null,
      priorInvalidationLevel: rec.activeThesis?.invalidationLevel || null,
      streakSessions: positiveStreak,
      avoidStreakSessions: avoidStreak,
      flipCount5d,
      continuityBonus,
      isFirstBounceAfterDowntrend,
      thesisOriginDate: originRow?.dateStr || null,
      thesisOriginPrice: originRow?.priceVnd || null,
      note,
    };
  }

  /**
   * Cập nhật trí nhớ đa phiên từ kết quả pipeline hiện tại & sinh bản tóm tắt chuyển trạng thái (`transitions`)
   */
  observePipelineResult({
    asOf = new Date(),
    featuresMap = new Map(),
    shakeoutMap = new Map(),
    dnaMap = new Map(),
    buySignals = [],
    earlyRadarList = [],
    watchList = [],
    avoidList = [],
  }) {
    const dateStr = toVnComponents(asOf).dateStr;
    const buyMap = new Map((buySignals || []).map(b => [b.symbol, b]));
    const earlyMap = new Map((earlyRadarList || []).map(e => [e.symbol, e]));
    const watchMap = new Map((watchList || []).map(w => [w.symbol, w]));
    const avoidMap = new Map((avoidList || []).map(a => [a.symbol, a]));

    const upgraded = [];
    const continuing = [];
    const turnarounds = [];
    const invalidated = [];
    const thesisPullbacks = [];

    for (const [sym, feat] of featuresMap.entries()) {
      const prior = this.getPriorContextForSymbol(sym, dateStr);
      const shk = shakeoutMap.get(sym) || null;
      const dna = dnaMap.get(sym) || null;
      const buy = buyMap.get(sym);
      const early = earlyMap.get(sym);
      const watch = watchMap.get(sym);
      const avoid = avoidMap.get(sym);

      const stage = shk?.stage || 'UNKNOWN';
      const price = feat.currentPrice;
      const ma9 = feat.daily?.ma9 || null;
      const atr = feat.daily?.atr14 || (price * 0.025);
      const rs5 = feat.rs5 ?? null;

      // Xác định rawState hôm nay
      let nextState = THESIS_STATES.NEUTRAL;
      let strategyId = null;
      let invalidationLevel = prior.priorInvalidationLevel;

      if (buy) {
        nextState = THESIS_STATES.ACTIVE_BUY;
        strategyId = buy.strategyId;
        invalidationLevel = buy.tradePlan?.stopVnd || invalidationLevel;
      } else if (early) {
        nextState = THESIS_STATES.EARLY_RADAR;
        strategyId = early.strategyId;
        invalidationLevel = early.invalidationLevel || invalidationLevel;
      } else if (watch) {
        nextState = THESIS_STATES.ACTIVE_WATCH;
        strategyId = watch.strategyId;
        invalidationLevel = watch.invalidationLevel || invalidationLevel;
      } else if (stage === 'STAGE_4_MARKDOWN' || (avoid && ['A04_STRUCTURAL_DOWN', 'A12_FOREIGN_DUMP', 'A13_NEGATIVE_CATALYST', 'A05_SELLING_PRESSURE'].includes(avoid.primaryCode))) {
        nextState = THESIS_STATES.AVOID_DOWNTREND;
      }

      // ── LUẬT ANTI-FLIP-FLOP HYSTERESIS ──
      // 1) Nếu đang trong chuỗi tích cực (Radar/Watch/Buy) nhưng hôm nay chỉ rung lắc nhẹ chưa gãy mốc vô hiệu hóa & chưa rơi Stage 4:
      //    Giữ luận điểm ở trạng thái HOLD_THESIS_PULLBACK tối đa 1 phiên (không xóa sổ vô cớ!)
      if (
        nextState === THESIS_STATES.NEUTRAL &&
        [THESIS_STATES.EARLY_RADAR, THESIS_STATES.ACTIVE_WATCH, THESIS_STATES.ACTIVE_BUY].includes(prior.priorState) &&
        stage !== 'STAGE_4_MARKDOWN' &&
        (!invalidationLevel || price >= invalidationLevel) &&
        (!ma9 || price >= ma9 - atr * 0.65)
      ) {
        nextState = THESIS_STATES.HOLD_THESIS_PULLBACK;
      }

      // 2) Nếu vừa thoát chuỗi >= 4 phiên Stage 4 / Avoid mà hôm nay lấy lại MA9 + RS5 dương -> TURNAROUND_WATCH!
      if (
        prior.avoidStreakSessions >= 4 &&
        nextState !== THESIS_STATES.AVOID_DOWNTREND &&
        stage !== 'STAGE_4_MARKDOWN' &&
        ma9 && price >= ma9 && (rs5 ?? -1) > 0
      ) {
        if (nextState === THESIS_STATES.NEUTRAL) {
          nextState = THESIS_STATES.TURNAROUND_WATCH;
        }
        turnarounds.push({
          symbol: sym,
          priorAvoidDays: prior.avoidStreakSessions,
          priceVnd: price,
          ma9Vnd: ma9,
          rs5,
          stage,
          dnaTagVi: dna?.dnaTagVi || null,
          summary: `Thoát chuỗi ${prior.avoidStreakSessions} phiên yếu/Stage 4, lấy lại MA9 (${(ma9 / 1000).toFixed(2)}) & RS5 ${rs5 >= 0 ? '+' : ''}${rs5}`,
        });
      }

      // 3) Phân loại chuyển trạng thái so với phiên trước (chỉ xét khi thực sự có lịch sử trước đó)
      if (prior.hasHistory) {
        const gainFromOriginPct = prior.thesisOriginPrice > 0
          ? parseFloat((((price - prior.thesisOriginPrice) / prior.thesisOriginPrice) * 100).toFixed(2))
          : null;

        if (nextState === THESIS_STATES.ACTIVE_BUY && prior.priorState !== THESIS_STATES.ACTIVE_BUY) {
          upgraded.push({
            symbol: sym,
            fromState: prior.priorState,
            toState: nextState,
            strategyId,
            streakSessions: prior.streakSessions + 1,
            priceVnd: price,
            gainFromOriginPct,
            summary: prior.streakSessions > 0
              ? `THĂNG CẤP từ ${prior.priorState} (${prior.streakSessions}p, ${gainFromOriginPct >= 0 ? '+' : ''}${gainFromOriginPct}%) → ĐIỂM MUA ${strategyId}`
              : `Mở mới ĐIỂM MUA ${strategyId}`,
          });
        } else if (
          (nextState === THESIS_STATES.EARLY_RADAR || nextState === THESIS_STATES.ACTIVE_WATCH) &&
          POSITIVE_STATES.has(prior.priorState)
        ) {
          continuing.push({
            symbol: sym,
            state: nextState,
            strategyId,
            streakSessions: prior.streakSessions + 1,
            priceVnd: price,
            priorRs5: prior.priorRs5,
            rs5,
            gainFromOriginPct,
            dnaTagVi: dna?.dnaTagVi || null,
            summary: `Giữ vững luận điểm phiên thứ ${prior.streakSessions + 1}${gainFromOriginPct !== null ? ` (${gainFromOriginPct >= 0 ? '+' : ''}${gainFromOriginPct}%)` : ''} | RS5: ${prior.priorRs5 ?? 'N/A'} → ${rs5 ?? 'N/A'}`,
          });
        } else if (nextState === THESIS_STATES.HOLD_THESIS_PULLBACK) {
          thesisPullbacks.push({
            symbol: sym,
            priorState: prior.priorState,
            streakSessions: prior.streakSessions + 1,
            priceVnd: price,
            invalidationLevel,
            summary: `Rung lắc nhẹ phiên thứ ${prior.streakSessions + 1}, vẫn giữ trên mốc bảo vệ ${invalidationLevel ? (invalidationLevel / 1000).toFixed(2) : 'MA9'}`,
          });
        } else if (
          POSITIVE_STATES.has(prior.priorState) &&
          (nextState === THESIS_STATES.AVOID_DOWNTREND || (nextState === THESIS_STATES.NEUTRAL && prior.priorState === THESIS_STATES.HOLD_THESIS_PULLBACK))
        ) {
          invalidated.push({
            symbol: sym,
            fromState: prior.priorState,
            toState: nextState,
            priceVnd: price,
            summary: nextState === THESIS_STATES.AVOID_DOWNTREND
              ? `HỦY KỊCH BẢN (${prior.priorState} → Yếu/Stage 4)`
              : `Hết hiệu lực theo dõi sau 2 phiên suy yếu`,
          });
        }
      }

      // Cập nhật timeline cho mã (ghi đè cùng dateStr nếu quét nhiều lần trong ngày)
      if (!this.state.bySymbol[sym]) {
        this.state.bySymbol[sym] = { symbol: sym, activeThesis: null, timeline: [] };
      }
      const rec = this.state.bySymbol[sym];
      const entry = {
        dateStr,
        thesisState: nextState,
        stage,
        strategyId,
        priceVnd: price,
        changePct: feat.changePct ?? 0,
        ma9Vnd: ma9,
        rs5,
        rs20: feat.rs20 ?? null,
        rvolD: feat.daily?.rvolPartial ?? null,
        dnaTag: dna?.dnaTag || null,
      };

      const existingIdx = rec.timeline.findIndex(t => t.dateStr === dateStr);
      if (existingIdx >= 0) rec.timeline[existingIdx] = entry;
      else rec.timeline.push(entry);
      if (rec.timeline.length > 20) rec.timeline = rec.timeline.slice(-20);

      rec.activeThesis = POSITIVE_STATES.has(nextState) || nextState === THESIS_STATES.TURNAROUND_WATCH
        ? {
            state: nextState,
            strategyId,
            sinceDate: prior.thesisOriginDate || dateStr,
            originPriceVnd: prior.thesisOriginPrice || price,
            invalidationLevel,
            streakSessions: POSITIVE_STATES.has(nextState) ? prior.streakSessions + 1 : 1,
            updatedAt: dateStr,
          }
        : null;
    }

    upgraded.sort((a, b) => b.streakSessions - a.streakSessions);
    continuing.sort((a, b) => (b.streakSessions - a.streakSessions) || ((b.rs5 || 0) - (a.rs5 || 0)));
    turnarounds.sort((a, b) => b.priorAvoidDays - a.priorAvoidDays);

    const transitions = {
      dateStr,
      upgraded: upgraded.slice(0, 6),
      continuing: continuing.slice(0, 8),
      thesisPullbacks: thesisPullbacks.slice(0, 5),
      turnarounds: turnarounds.slice(0, 6),
      invalidated: invalidated.slice(0, 6),
    };

    this.state.lastSessionDate = dateStr;
    this.state.lastTransitions = transitions;
    this.save();
    return transitions;
  }

  /**
   * Trả về Hồ sơ lịch sử 7-10 phiên gần nhất cho lệnh `/hoso <MÃ>`
   */
  getSymbolDossier(symbol) {
    const rec = this.state.bySymbol[symbol];
    if (!rec) return null;
    return {
      symbol,
      activeThesis: rec.activeThesis,
      recentTimeline: (rec.timeline || []).slice(-8),
    };
  }
}

module.exports = {
  StockMemoryEngine,
  THESIS_STATES,
  POSITIVE_STATES,
};
