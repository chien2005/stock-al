/**
 * AI STOCK HUNTER V5.0 - Closed-Loop Conditional Knowledge Store & Delayed Outcome Ledger
 * Kế thừa chuẩn lượng hóa của VN30F V11.2 (Beta-Binomial Shrinkage + Episode Clustering + Bounded Overlay):
 * - Ghi nhận mọi tín hiệu đã phát (BUY, EARLY_RADAR, WATCH) vào Experience Ledger (idempotent theo symbol:date:strategyId)
 * - Đáo hạn tự động sau T+2 (hàng về) & T+5 (đích đánh T+) hoàn toàn nhân quả (Zero Look-Ahead)
 * - Tổng hợp tri thức theo bucket `regime | strategyId` và `regime | strategyId | dnaTag`:
 *   + Ít mẫu (< 8 episodes): OBSERVED -> learningOverlay = 0 (không học vẹt!)
 *   + Đủ mẫu (>= 8 PROVISIONAL, >= 15 trên >= 5 phiên VALIDATED): tính Bounded Learning Overlay [-10đ, +10đ]
 *     cộng/trừ trực tiếp vào điểm chấm AI dựa trên Winrate & Expectancy thực chứng!
 */

const fs = require('fs');
const path = require('path');
const { toVnComponents, countTradingSessionsBetween } = require('../core/calendar');

const DATA_DIR = path.join(__dirname, '..', '..', '..', 'data');
const KNOWLEDGE_FILE = path.join(DATA_DIR, 'sh_knowledge_store.json');

class StockKnowledgeStore {
  constructor(options = {}) {
    this.filePath = options.filePath !== undefined ? options.filePath : KNOWLEDGE_FILE;
    this.alpha0 = options.alpha0 ?? 6;
    this.beta0 = options.beta0 ?? 6;
    this.minProvisionalEpisodes = options.minProvisionalEpisodes ?? 8;
    this.minValidatedEpisodes = options.minValidatedEpisodes ?? 15;
    this.minDistinctSessions = options.minDistinctSessions ?? 5;
    this.maxOverlayAbs = options.maxOverlayAbs ?? 10;

    this.state = this.load();
  }

  load() {
    try {
      if (this.filePath && fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.bins) {
          return parsed;
        }
      }
    } catch (e) { /* fallback */ }
    return {
      schemaVersion: '5.0',
      updatedAt: null,
      totalMatured: 0,
      pendingObservations: [], // Chờ đáo hạn T+2 / T+5
      maturedHistory: [],      // Tối đa 400 quan sát gần nhất đã đáo hạn
      seenKeys: [],            // Idempotency keys
      bins: {},                // bucketKey -> stats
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
      console.error('⚠️ StockKnowledgeStore.save error:', e.message);
    }
  }

  _makeKey(regime, strategyId, dnaTag = 'ALL') {
    return `${regime || 'UNKNOWN'}|${strategyId || 'NONE'}|${dnaTag || 'ALL'}`;
  }

  /**
   * Ghi nhận 1 tín hiệu mới vào hàng đợi theo dõi T+2 / T+5 (idempotent theo symbol:dateStr:strategyId:signalType)
   */
  recordPendingSignal({
    symbol,
    dateStr,
    signalType = 'BUY', // 'BUY' | 'EARLY_RADAR' | 'WATCH'
    strategyId,
    regime = 'UNKNOWN',
    stage = 'UNKNOWN',
    dnaTag = 'BALANCED',
    entryPriceVnd,
    stopVnd = null,
    tpRef1 = null,
    score = 0,
  }) {
    if (!symbol || !dateStr || !strategyId || !Number.isFinite(entryPriceVnd) || entryPriceVnd <= 0) {
      return { recorded: false, reason: 'INVALID_INPUT' };
    }
    const idKey = `${symbol}:${dateStr}:${strategyId}:${signalType}`;
    if (this.state.seenKeys.includes(idKey)) {
      return { recorded: false, duplicate: true };
    }

    this.state.seenKeys.push(idKey);
    if (this.state.seenKeys.length > 2000) {
      this.state.seenKeys = this.state.seenKeys.slice(-2000);
    }

    this.state.pendingObservations.push({
      idKey,
      symbol,
      entryDate: dateStr,
      signalType,
      strategyId,
      regime,
      stage,
      dnaTag,
      entryPriceVnd,
      stopVnd: stopVnd || Math.round(entryPriceVnd * 0.955),
      tpRef1: tpRef1 || Math.round(entryPriceVnd * 1.06),
      score,
      maxHighVnd: entryPriceVnd,
      minLowVnd: entryPriceVnd,
      hitStopFirst: false,
      hitTpFirst: false,
      retT2Pct: null,
      sessionsElapsed: 0,
    });

    this.save();
    return { recorded: true, idKey };
  }

  /**
   * Cập nhật giá phiên hiện tại cho toàn bộ tín hiệu pending và tự động đáo hạn khi đủ T+5 phiên giao dịch!
   * Strictly causal: chỉ dùng giá <= currentDateStr.
   */
  evaluatePendingOutcomes(quotesBySymbol = new Map(), asOf = new Date()) {
    if (!Array.isArray(this.state.pendingObservations) || this.state.pendingObservations.length === 0) {
      return { maturedCount: 0 };
    }

    const currentDateStr = toVnComponents(asOf).dateStr;
    const stillPending = [];
    let maturedCount = 0;

    for (const obs of this.state.pendingObservations) {
      const q = quotesBySymbol instanceof Map ? quotesBySymbol.get(obs.symbol) : quotesBySymbol[obs.symbol];
      const sessions = countTradingSessionsBetween(obs.entryDate, currentDateStr);
      obs.sessionsElapsed = sessions;

      if (q && q.quality === 'VALID' && q.priceVnd > 0 && sessions > 0) {
        const hi = q.highVnd > 0 ? Math.max(q.highVnd, q.priceVnd) : q.priceVnd;
        const lo = q.lowVnd > 0 ? Math.min(q.lowVnd, q.priceVnd) : q.priceVnd;
        obs.maxHighVnd = Math.max(obs.maxHighVnd || obs.entryPriceVnd, hi);
        obs.minLowVnd = Math.min(obs.minLowVnd || obs.entryPriceVnd, lo);

        if (!obs.hitStopFirst && !obs.hitTpFirst) {
          if (lo <= obs.stopVnd) obs.hitStopFirst = true;
          else if (hi >= obs.tpRef1) obs.hitTpFirst = true;
        }
        if (sessions === 2 && obs.retT2Pct === null) {
          obs.retT2Pct = parseFloat((((q.priceVnd - obs.entryPriceVnd) / obs.entryPriceVnd) * 100).toFixed(2));
        }

        // Đáo hạn sau T+5 phiên (chuẩn đánh T+ Việt Nam)
        if (sessions >= 5) {
          const retT5Pct = parseFloat((((q.priceVnd - obs.entryPriceVnd) / obs.entryPriceVnd) * 100).toFixed(2));
          // Phí + thuế + slippage T+ chuẩn ~0.65%
          const netRetPct = parseFloat((retT5Pct - 0.65).toFixed(2));
          const mfePct = parseFloat((((obs.maxHighVnd - obs.entryPriceVnd) / obs.entryPriceVnd) * 100).toFixed(2));
          const maePct = parseFloat((((obs.minLowVnd - obs.entryPriceVnd) / obs.entryPriceVnd) * 100).toFixed(2));

          const outcome = (obs.hitTpFirst || (!obs.hitStopFirst && netRetPct > 0.3)) ? 'WIN' : 'LOSS';
          this.commitMaturedObservation({
            episodeId: obs.idKey,
            symbol: obs.symbol,
            entryDate: obs.entryDate,
            maturedDate: currentDateStr,
            signalType: obs.signalType,
            strategyId: obs.strategyId,
            regime: obs.regime,
            stage: obs.stage,
            dnaTag: obs.dnaTag,
            outcome,
            netRetPct,
            retT2Pct: obs.retT2Pct,
            retT5Pct,
            mfePct,
            maePct,
            hitStopFirst: obs.hitStopFirst,
            hitTpFirst: obs.hitTpFirst,
          });
          maturedCount++;
          continue;
        }
      }

      // Quá hạn 12 phiên (do mã tạm ngừng giao dịch) -> loại bỏ gọn
      if (sessions <= 12) {
        stillPending.push(obs);
      }
    }

    this.state.pendingObservations = stillPending;
    if (maturedCount > 0) this.save();
    return { maturedCount };
  }

  /**
   * Nạp 1 quan sát đã đáo hạn (từ T+5 pending, từ Ledger bán thật, hoặc từ Walk-Forward Backtest)
   */
  commitMaturedObservation({
    episodeId,
    symbol,
    entryDate,
    maturedDate = null,
    signalType = 'BUY',
    strategyId,
    regime = 'UNKNOWN',
    stage = 'UNKNOWN',
    dnaTag = 'BALANCED',
    outcome, // 'WIN' | 'LOSS'
    netRetPct = 0,
    retT2Pct = null,
    retT5Pct = null,
    mfePct = null,
    maePct = null,
    hitStopFirst = false,
    hitTpFirst = false,
  }) {
    if (!strategyId || !outcome) return { committed: false };
    const epId = String(episodeId || `${symbol}:${entryDate}:${strategyId}:${Date.now()}`);

    // Cập nhật 2 cấp bucket: (1) Tổng hợp regime|strategyId|ALL và (2) Cụ thể regime|strategyId|dnaTag
    const keys = [
      this._makeKey(regime, strategyId, 'ALL'),
      this._makeKey(regime, strategyId, dnaTag),
    ];

    for (const key of keys) {
      if (!this.state.bins[key]) {
        this.state.bins[key] = {
          key,
          regime,
          strategyId,
          dnaTag: key.endsWith('|ALL') ? 'ALL' : dnaTag,
          episodeIds: [],
          sessionDates: [],
          wins: 0,
          losses: 0,
          sumNetRetPct: 0,
          sumWinPct: 0,
          sumLossPct: 0,
          status: 'OBSERVED',
          shrunkWinProb: 0.5,
          expectancyPct: 0,
          overlayPts: 0,
        };
      }

      const bin = this.state.bins[key];
      if (bin.episodeIds.includes(epId)) continue; // Episode clustering idempotent!
      bin.episodeIds.push(epId);
      if (bin.episodeIds.length > 500) bin.episodeIds = bin.episodeIds.slice(-500);
      if (entryDate && !bin.sessionDates.includes(entryDate)) {
        bin.sessionDates.push(entryDate);
      }

      if (outcome === 'WIN') {
        bin.wins += 1;
        bin.sumWinPct += Math.max(0, netRetPct);
      } else {
        bin.losses += 1;
        bin.sumLossPct += Math.abs(Math.min(0, netRetPct));
      }
      bin.sumNetRetPct += netRetPct;

      const eff = bin.wins + bin.losses;
      const distSess = bin.sessionDates.length;
      bin.shrunkWinProb = parseFloat(((this.alpha0 + bin.wins) / (this.alpha0 + this.beta0 + eff)).toFixed(4));
      bin.expectancyPct = eff > 0 ? parseFloat((bin.sumNetRetPct / eff).toFixed(2)) : 0;

      if (eff >= this.minValidatedEpisodes && distSess >= this.minDistinctSessions) {
        bin.status = 'VALIDATED';
      } else if (eff >= this.minProvisionalEpisodes && distSess >= 3) {
        bin.status = 'PROVISIONAL';
      } else {
        bin.status = 'OBSERVED';
      }

      // Tính Bounded Learning Overlay [-maxOverlayAbs, +maxOverlayAbs]
      if (bin.status === 'OBSERVED') {
        bin.overlayPts = 0;
      } else {
        const weight = bin.status === 'VALIDATED' ? 1.0 : 0.6;
        // Dựa trên cả shrunkWinProb (tâm 0.45) & expectancyPct (tâm 0%)
        const winComponent = (bin.shrunkWinProb - 0.42) * 28;
        const expComponent = bin.expectancyPct * 2.2;
        const rawOverlay = (winComponent * 0.45 + expComponent * 0.55) * weight;
        bin.overlayPts = Math.max(-this.maxOverlayAbs, Math.min(this.maxOverlayAbs, Math.round(rawOverlay)));
      }
    }

    this.state.totalMatured += 1;
    this.state.maturedHistory.unshift({
      episodeId: epId,
      symbol,
      entryDate,
      maturedDate,
      signalType,
      strategyId,
      regime,
      stage,
      dnaTag,
      outcome,
      netRetPct,
      retT2Pct,
      retT5Pct,
      mfePct,
      maePct,
      hitStopFirst,
      hitTpFirst,
    });
    if (this.state.maturedHistory.length > 400) {
      this.state.maturedHistory = this.state.maturedHistory.slice(0, 400);
    }

    return { committed: true };
  }

  /**
   * Tra cứu Learning Overlay (đã co giãn Bayesian & chặn trần [-10, +10]) cho quyết định hiện tại
   */
  getLearningOverlay({ regime, strategyId, dnaTag = 'ALL' }) {
    const specific = this.state.bins[this._makeKey(regime, strategyId, dnaTag)];
    if (specific && specific.status === 'VALIDATED') {
      return {
        overlayPts: specific.overlayPts,
        status: specific.status,
        samples: specific.wins + specific.losses,
        shrunkWinProb: specific.shrunkWinProb,
        expectancyPct: specific.expectancyPct,
        sourceKey: specific.key,
      };
    }

    const general = this.state.bins[this._makeKey(regime, strategyId, 'ALL')];
    if (general && general.status !== 'OBSERVED') {
      return {
        overlayPts: general.overlayPts,
        status: general.status,
        samples: general.wins + general.losses,
        shrunkWinProb: general.shrunkWinProb,
        expectancyPct: general.expectancyPct,
        sourceKey: general.key,
      };
    }

    return {
      overlayPts: 0,
      status: 'OBSERVED',
      samples: general ? (general.wins + general.losses) : 0,
      shrunkWinProb: general?.shrunkWinProb ?? 0.5,
      expectancyPct: general?.expectancyPct ?? 0,
      sourceKey: null,
    };
  }

  /**
   * Thống kê tổng quan Kho Tri Thức cho lệnh `/hoc`
   */
  getDashboardSummary() {
    const allGeneralBins = Object.values(this.state.bins || {})
      .filter(b => b.dnaTag === 'ALL' && (b.wins + b.losses) > 0)
      .sort((a, b) => (b.overlayPts - a.overlayPts) || (b.expectancyPct - a.expectancyPct));

    const matured = this.state.maturedHistory || [];
    const earlyRadarMatured = matured.filter(m => m.signalType === 'EARLY_RADAR');
    const earlyRadarWins = earlyRadarMatured.filter(m => m.outcome === 'WIN').length;

    const buyMatured = matured.filter(m => m.signalType === 'BUY');
    const buyWins = buyMatured.filter(m => m.outcome === 'WIN').length;

    return {
      totalMatured: this.state.totalMatured || 0,
      pendingCount: (this.state.pendingObservations || []).length,
      validatedBins: allGeneralBins.filter(b => b.status === 'VALIDATED').length,
      provisionalBins: allGeneralBins.filter(b => b.status === 'PROVISIONAL').length,
      buyAccuracyPct: buyMatured.length > 0 ? parseFloat(((buyWins / buyMatured.length) * 100).toFixed(1)) : null,
      buySamples: buyMatured.length,
      earlyRadarAccuracyPct: earlyRadarMatured.length > 0 ? parseFloat(((earlyRadarWins / earlyRadarMatured.length) * 100).toFixed(1)) : null,
      earlyRadarSamples: earlyRadarMatured.length,
      topPositiveEdges: allGeneralBins.filter(b => b.overlayPts > 0).slice(0, 5),
      topNegativeTraps: [...allGeneralBins].reverse().filter(b => b.overlayPts < 0).slice(0, 5),
      allGeneralBins: allGeneralBins.slice(0, 12),
    };
  }
}

module.exports = { StockKnowledgeStore };
