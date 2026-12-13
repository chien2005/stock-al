/**
 * AI STOCK HUNTER V4.0 - Rolling 3-Minute Tape & ATR-Normalized Market Shock Detector
 * Phát hiện sốc xoay chiều diện rộng toàn sàn TRƯỚC báo chí 3-15 phút:
 * - Lưu bộ đệm vòng 20 snapshot (60 phút gần nhất) cho 131 mã + cung cấp rolling tape cho orderbookTape.js
 * - Chuẩn hóa hoàn toàn theo ATR14 của từng mã (`return15m >= 0.50 * atrPct` / `rebound >= 1.05 * atrPct`)
 * - Phát hiện:
 *   + INTRADAY_BULL_SHOCK: >= 30% mã bật mạnh trong 15p (hoặc >= 25 mã rút chân sâu / đảo đỏ->xanh) + Vol 15p tăng >= 1.5x
 *   + INTRADAY_BEAR_SHOCK: >= 30% mã tụt mạnh trong 15p + Vol 15p tăng >= 1.5x -> tự khóa BUY mới 45 phút
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { toVnComponents } = require('../core/calendar');

class IntradayShockDetector {
  constructor(maxRingSize = 20) {
    this.maxRingSize = maxRingSize;
    this.dateStr = null;
    this.ring = []; // [{ tsMs, totalVol, quotes: Map<sym, { priceVnd, volumeShares, lowVnd, highVnd, avgVnd, changePct, refPriceVnd }> }]
    this.lastShockState = null;
    this.bearShockUntilMs = 0;
  }

  resetIfNewDay(asOf = new Date()) {
    const todayStr = toVnComponents(asOf).dateStr;
    if (this.dateStr && this.dateStr !== todayStr) {
      this.ring = [];
      this.lastShockState = null;
      this.bearShockUntilMs = 0;
    }
    this.dateStr = todayStr;
  }

  /**
   * Ghi nhận 1 snapshot bảng điện (chạy mỗi 3 phút hoặc mỗi vòng scan) và tính trạng thái sốc
   */
  recordSnapshot(quotesBySymbol = new Map(), atrPctBySymbol = {}, derivContext = null, asOf = new Date()) {
    this.resetIfNewDay(asOf);
    const tsMs = asOf.getTime();
    const compactMap = new Map();
    let totalVol = 0;

    const entries = quotesBySymbol instanceof Map ? quotesBySymbol.entries() : Object.entries(quotesBySymbol || {});
    for (const [sym, q] of entries) {
      if (!q || q.quality !== 'VALID' || !Number.isFinite(q.priceVnd) || q.priceVnd <= 0) continue;
      const vol = q.volumeShares || 0;
      totalVol += vol;
      compactMap.set(sym, {
        priceVnd: q.priceVnd,
        volumeShares: vol,
        lowVnd: q.lowVnd || q.priceVnd,
        highVnd: q.highVnd || q.priceVnd,
        avgVnd: q.avgVnd || 0,
        refPriceVnd: q.refPriceVnd || 0,
        changePct: q.changePct || 0,
      });
    }

    this.ring.push({ tsMs, totalVol, quotes: compactMap });
    if (this.ring.length > this.maxRingSize) {
      this.ring.shift();
    }

    const state = this.evaluateShock(atrPctBySymbol, derivContext, asOf);
    this.lastShockState = state;
    return state;
  }

  /**
   * Đánh giá trạng thái Sốc 15 phút (ATR-Normalized)
   */
  evaluateShock(atrPctBySymbol = {}, derivContext = null, asOf = new Date()) {
    const cfgP = STOCK_HUNTER_CONFIG.proactive || {};
    const nowMs = asOf.getTime();
    if (this.ring.length === 0) {
      return {
        asOf: asOf.toISOString(),
        type: 'NORMAL',
        bearShockLockActive: nowMs < this.bearShockUntilMs,
        sampleCount: 0,
        breadthFlip15mPct: 0,
        breadthDrop15mPct: 0,
        deepReboundCount: 0,
        redToGreenCount: 0,
        tapeVolAccel15m: 1.0,
        topReversers: [],
        topDistributors: [],
      };
    }

    const latest = this.ring[this.ring.length - 1];
    // Tìm snapshot cách đây gần 15 phút nhất (tối thiểu >= 6 phút nếu mới chạy)
    const targetRefMs = latest.tsMs - 15 * 60 * 1000;
    let refSnap = this.ring[0];
    let bestDiff = Infinity;
    for (const snap of this.ring) {
      const diff = Math.abs(snap.tsMs - targetRefMs);
      if (snap !== latest && diff < bestDiff) {
        bestDiff = diff;
        refSnap = snap;
      }
    }

    // Tìm snapshot trước refSnap để đo gia tốc khối lượng 15 phút
    let priorSnap = this.ring[0];
    const targetPriorMs = refSnap.tsMs - 15 * 60 * 1000;
    let bestPriorDiff = Infinity;
    for (const snap of this.ring) {
      if (snap.tsMs >= refSnap.tsMs) continue;
      const diff = Math.abs(snap.tsMs - targetPriorMs);
      if (diff < bestPriorDiff) {
        bestPriorDiff = diff;
        priorSnap = snap;
      }
    }

    const deltaVol15m = Math.max(0, latest.totalVol - refSnap.totalVol);
    const priorVol15m = Math.max(0, refSnap.totalVol - priorSnap.totalVol);
    const dtNow = Math.max(1, (latest.tsMs - refSnap.tsMs) / 60000);
    const dtPrior = Math.max(1, (refSnap.tsMs - priorSnap.tsMs) / 60000);
    const rateNow = deltaVol15m / dtNow;
    const ratePrior = priorVol15m > 0 ? priorVol15m / dtPrior : 0;
    const tapeVolAccel15m = ratePrior > 0 ? parseFloat((rateNow / ratePrior).toFixed(2)) : 1.0;

    let totalValid = 0;
    let bullFlipCount = 0;
    let bearDropCount = 0;
    let deepReboundCount = 0;
    let redToGreenCount = 0;
    const reversers = [];
    const distributors = [];

    for (const [sym, qNow] of latest.quotes.entries()) {
      totalValid++;
      const atrPct = Math.max(1.2, Number(atrPctBySymbol[sym]) || 2.5);
      const qRef = refSnap.quotes.get(sym);
      const ret15mPct = qRef && qRef.priceVnd > 0
        ? parseFloat((((qNow.priceVnd - qRef.priceVnd) / qRef.priceVnd) * 100).toFixed(2))
        : 0;

      const reboundFromLowPct = qNow.lowVnd > 0
        ? parseFloat((((qNow.priceVnd - qNow.lowVnd) / qNow.lowVnd) * 100).toFixed(2))
        : 0;
      const pullbackFromHighPct = qNow.highVnd > 0
        ? parseFloat((((qNow.highVnd - qNow.priceVnd) / qNow.highVnd) * 100).toFixed(2))
        : 0;
      const lowFromRefPct = qNow.refPriceVnd > 0
        ? ((qNow.lowVnd - qNow.refPriceVnd) / qNow.refPriceVnd) * 100
        : 0;

      const atrHalf = atrPct * 0.50;
      if (ret15mPct >= atrHalf) bullFlipCount++;
      if (ret15mPct <= -atrHalf) bearDropCount++;

      const isDeepRebound = reboundFromLowPct >= Math.max(1.6, atrPct * (cfgP.reboundAtrMult || 1.05));
      const isRedToGreen = lowFromRefPct <= -Math.max(1.5, atrPct * 0.75) && qNow.changePct >= 0.2;
      if (isDeepRebound) deepReboundCount++;
      if (isRedToGreen) redToGreenCount++;

      const aboveVwap = qNow.avgVnd > 0 ? qNow.priceVnd >= qNow.avgVnd : true;
      if (isDeepRebound || ret15mPct >= atrHalf) {
        reversers.push({
          symbol: sym,
          priceVnd: qNow.priceVnd,
          changePct: qNow.changePct,
          ret15mPct,
          reboundFromLowPct,
          reboundAtr: parseFloat((reboundFromLowPct / atrPct).toFixed(2)),
          redToGreen: isRedToGreen,
          aboveVwap,
          score: (reboundFromLowPct / atrPct) * 2 + (ret15mPct / atrPct) * 3 + (aboveVwap ? 1.5 : 0) + (isRedToGreen ? 2 : 0),
        });
      }
      if (ret15mPct <= -atrHalf || pullbackFromHighPct >= atrPct * 1.1) {
        distributors.push({
          symbol: sym,
          priceVnd: qNow.priceVnd,
          changePct: qNow.changePct,
          ret15mPct,
          pullbackFromHighPct,
          score: Math.abs(ret15mPct / atrPct) * 3 + (pullbackFromHighPct / atrPct) * 2,
        });
      }
    }

    const breadthFlip15mPct = totalValid > 0 ? parseFloat((bullFlipCount / totalValid).toFixed(3)) : 0;
    const breadthDrop15mPct = totalValid > 0 ? parseFloat((bearDropCount / totalValid).toFixed(3)) : 0;

    const flipMin = cfgP.shockBreadthFlipPct || 0.30;
    const rebMin = cfgP.shockReboundCountMin || 25;
    const volMin = cfgP.shockVolAccelMin || 1.50;
    const volPass = this.ring.length < 3 || tapeVolAccel15m >= volMin;

    let type = 'NORMAL';
    if ((breadthFlip15mPct >= flipMin || deepReboundCount >= rebMin || redToGreenCount >= 18) && volPass && breadthFlip15mPct > breadthDrop15mPct) {
      type = 'INTRADAY_BULL_SHOCK';
    } else if (breadthDrop15mPct >= flipMin && volPass && breadthDrop15mPct > breadthFlip15mPct) {
      type = 'INTRADAY_BEAR_SHOCK';
      const lockMin = cfgP.bearShockBuyLockMinutes || 45;
      this.bearShockUntilMs = Math.max(this.bearShockUntilMs, nowMs + lockMin * 60 * 1000);
    }

    reversers.sort((a, b) => b.score - a.score);
    distributors.sort((a, b) => b.score - a.score);

    return {
      asOf: asOf.toISOString(),
      type,
      bearShockLockActive: nowMs < this.bearShockUntilMs,
      bearShockLockUntil: this.bearShockUntilMs > nowMs ? new Date(this.bearShockUntilMs).toISOString() : null,
      sampleCount: totalValid,
      bullFlipCount,
      bearDropCount,
      breadthFlip15mPct,
      breadthDrop15mPct,
      deepReboundCount,
      redToGreenCount,
      tapeVolAccel15m,
      vn30fBasis: derivContext?.basis ?? null,
      topReversers: reversers.slice(0, 6),
      topDistributors: distributors.slice(0, 6),
    };
  }

  /**
   * Trả về rolling tape lịch sử 3-15 phút cho từng mã (để orderbookTape.js kiểm tra spoofing vs active buying)
   */
  getRecentTapeMap(lastN = 4) {
    const out = new Map();
    const slice = this.ring.slice(-lastN);
    for (const snap of slice) {
      for (const [sym, q] of snap.quotes.entries()) {
        if (!out.has(sym)) out.set(sym, []);
        out.get(sym).push({ tsMs: snap.tsMs, priceVnd: q.priceVnd, volumeShares: q.volumeShares });
      }
    }
    return out;
  }

  getLastState() {
    return this.lastShockState;
  }
}

module.exports = { IntradayShockDetector };
