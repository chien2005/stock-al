/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🏛️ V16 APEX SNIPER — FULL VN30 CASH BASKET & BASIS STRETCH ENGINE   ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Theo dõi trọn bộ 30 mã VN30 theo trọng số Free-Float Capped thực   ║
 * ║    (cụm Ngân hàng TCB/VPB/ACB/MBB/STB/VCB/CTG/BID/HDB + FPT/HPG/MWG)  ║
 * ║  • Đo vận tốc lệch Basis 1p / 3p / 5p (ΔF1 - ΔVN30_Spot) mỗi 4 giây   ║
 * ║  • Bắt sống pha "Kéo F1 láo rũ Short" (DERIVATIVES_FAKE_PUMP) và      ║
 * ║    "Đạp F1 láo rũ Long" (DERIVATIVES_FAKE_DUMP) khi cơ sở đứng im     ║
 * ║  • Xác nhận Phá Biên Thật & Hủy Lệnh Phục Kích trong 0.1s khi CS yếu  ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const VN30_FREE_FLOAT_WEIGHTS = Object.freeze({
  FPT: 10.0,
  TCB: 8.2,
  HPG: 7.6,
  VPB: 6.4,
  ACB: 6.2,
  MBB: 5.5,
  MWG: 5.2,
  STB: 5.0,
  VIC: 4.5,
  HDB: 4.2,
  VHM: 4.2,
  VCB: 4.2,
  CTG: 3.2,
  MSN: 3.0,
  SSI: 2.8,
  LPB: 2.8,
  VNM: 2.6,
  VIB: 2.2,
  SHB: 2.2,
  SSB: 2.0,
  BID: 1.8,
  TCX: 1.8,
  VJC: 1.6,
  MCH: 1.5,
  VRE: 1.2,
  VPL: 1.2,
  SAB: 1.1,
  GAS: 1.0,
  BSR: 1.0,
  POW: 0.8,
  GVR: 0.8,
  BCM: 0.7,
  PLX: 0.6,
  BVH: 0.5,
});

// 12 mã trọng số & thanh khoản ảnh hưởng mạnh nhất lên nhịp giật chỉ số VN30 trong phiên
const TOP12_HEAVY_VN30 = Object.freeze([
  'FPT', 'TCB', 'HPG', 'VPB', 'ACB', 'MBB',
  'MWG', 'STB', 'VCB', 'CTG', 'BID', 'VIC',
]);

const BANK_BASKET_VN30 = Object.freeze([
  'TCB', 'VPB', 'ACB', 'MBB', 'STB', 'HDB', 'VCB', 'CTG', 'BID', 'LPB', 'VIB', 'SHB', 'SSB',
]);

function round2(val) {
  return Number.isFinite(val) ? Number(val.toFixed(2)) : 0;
}

class CashBasketBasisEngine {
  constructor(options = {}) {
    this.maxHistoryMs = options.maxHistoryMs || 35 * 60 * 1000;
    this.fakeMoveF1MinPts = options.fakeMoveF1MinPts ?? 2.2;
    this.fakeMoveSpotMaxPts = options.fakeMoveSpotMaxPts ?? 0.6;
    this.fakeBasisStretchMinPts = options.fakeBasisStretchMinPts ?? 1.6;
    this.maxBreakoutBasisStretchPts = options.maxBreakoutBasisStretchPts ?? 2.4;

    this.priceHistory = [];      // [{ ts, f1Price, spotPrice, basis }]
    this.breadthHistory = [];    // [{ ts, greenCount, redCount, weightedBullPct, weightedBearPct, top12Green, top12Red }]
    this.stockPriceHistory = []; // [{ ts, map: { [sym]: price } }]
    this.lastBasket = null;
    this.lastMetrics = null;
  }

  reset() {
    this.priceHistory = [];
    this.breadthHistory = [];
    this.stockPriceHistory = [];
    this.lastBasket = null;
    this.lastMetrics = null;
  }

  /**
   * Chuẩn hóa bảng giá 30 mã VN30 từ VPS realtime (`{ raw, components }`) hoặc mảng quotes/bars.
   */
  ingestCashBasket(realtimeVN30, observedAt = Date.now()) {
    if (!realtimeVN30) return this.lastBasket;

    // Cho phép truyền trực tiếp snapshot đã tính sẵn (từ backtest 1M hoặc unit test)
    if (typeof realtimeVN30.top12Green === 'number' && !Array.isArray(realtimeVN30.raw)) {
      const total = Number(realtimeVN30.totalStocks ?? realtimeVN30.n ?? 12);
      const greenCount = Number(realtimeVN30.greenCount ?? realtimeVN30.green ?? realtimeVN30.top12Green ?? 0);
      const redCount = Number(realtimeVN30.redCount ?? realtimeVN30.red ?? realtimeVN30.top12Red ?? 0);
      const neutralCount = Math.max(0, total - greenCount - redCount);
      const wBull = Number.isFinite(realtimeVN30.weightedBullPct)
        ? realtimeVN30.weightedBullPct
        : (total > 0 ? round2((greenCount / total) * 100) : 0);
      const wBear = Number.isFinite(realtimeVN30.weightedBearPct)
        ? realtimeVN30.weightedBearPct
        : (total > 0 ? round2((redCount / total) * 100) : 0);

      const snap = {
        available: total >= 8,
        ts: observedAt,
        totalStocks: total,
        greenCount,
        redCount,
        neutralCount,
        top12Total: Number(realtimeVN30.top12Total ?? Math.min(12, total)),
        top12Green: Number(realtimeVN30.top12Green ?? greenCount),
        top12Red: Number(realtimeVN30.top12Red ?? redCount),
        bankTotal: Number(realtimeVN30.bankTotal ?? 0),
        bankGreen: Number(realtimeVN30.bankGreen ?? 0),
        bankRed: Number(realtimeVN30.bankRed ?? 0),
        weightedBullPct: wBull,
        weightedBearPct: wBear,
        weightedNetPct: round2(wBull - wBear),
        weightedAvgChangePct: Number(realtimeVN30.weightedAvgChangePct ?? 0),
        topMoversUp: realtimeVN30.topMoversUp || [],
        topMoversDown: realtimeVN30.topMoversDown || [],
      };
      this._recordBreadthHistory(snap, observedAt);
      this.lastBasket = snap;
      return snap;
    }

    const rawList = Array.isArray(realtimeVN30.raw)
      ? realtimeVN30.raw
      : (Array.isArray(realtimeVN30) ? realtimeVN30 : []);
    if (rawList.length === 0) return this.lastBasket;

    const top12Set = new Set(TOP12_HEAVY_VN30);
    const bankSet = new Set(BANK_BASKET_VN30);

    let totalStocks = 0;
    let greenCount = 0;
    let redCount = 0;
    let neutralCount = 0;
    let top12Total = 0;
    let top12Green = 0;
    let top12Red = 0;
    let bankTotal = 0;
    let bankGreen = 0;
    let bankRed = 0;

    let totalWeight = 0;
    let bullWeight = 0;
    let bearWeight = 0;
    let weightedPctNumerator = 0;
    const stocks = [];

    const seenSyms = new Set();
    const stockPriceMap = {};
    for (const item of rawList) {
      const sym = String(item?.sym || item?.symbol || '').trim().toUpperCase();
      if (!sym || seenSyms.has(sym)) continue;
      seenSyms.add(sym);

      const rawPrice = Number(item.lastPrice ?? item.price ?? item.c ?? 0);
      const rawRef = Number(item.r ?? item.refPrice ?? item.referencePrice ?? item.open ?? 0);
      let changePct = Number.isFinite(item.explicitChangePct) ? Number(item.explicitChangePct) : null;

      const px = rawPrice > 0 ? rawPrice : rawRef;
      if (px > 0) stockPriceMap[sym] = px;

      if (changePct === null) {
        if (rawRef <= 0) continue;
        // TUYỆT ĐỐI tự tính từ (px - ref)/ref, KHÔNG dùng item.changePc không dấu của VPS
        changePct = ((px - rawRef) / rawRef) * 100;
      }

      const weight = VN30_FREE_FLOAT_WEIGHTS[sym] ?? Number(item.weight || 1.2);
      const roundedPct = round2(changePct);
      totalStocks += 1;
      totalWeight += weight;
      weightedPctNumerator += roundedPct * weight;

      const isGreen = roundedPct > 0.15;
      const isRed = roundedPct < -0.15;

      if (isGreen) {
        greenCount += 1;
        bullWeight += weight;
      } else if (isRed) {
        redCount += 1;
        bearWeight += weight;
      } else {
        neutralCount += 1;
      }

      if (top12Set.has(sym)) {
        top12Total += 1;
        if (isGreen) top12Green += 1;
        else if (isRed) top12Red += 1;
      }

      if (bankSet.has(sym)) {
        bankTotal += 1;
        if (isGreen) bankGreen += 1;
        else if (isRed) bankRed += 1;
      }

      stocks.push({ sym, changePct: roundedPct, weight, impact: round2((roundedPct * weight) / 100) });
    }

    if (totalStocks === 0) return this.lastBasket;

    const weightedBullPct = totalWeight > 0 ? round2((bullWeight / totalWeight) * 100) : 0;
    const weightedBearPct = totalWeight > 0 ? round2((bearWeight / totalWeight) * 100) : 0;
    const weightedAvgChangePct = totalWeight > 0 ? round2(weightedPctNumerator / totalWeight) : 0;

    const sortedByImpact = [...stocks].sort((a, b) => b.impact - a.impact);
    const topMoversUp = sortedByImpact.filter(s => s.changePct > 0).slice(0, 4);
    const topMoversDown = [...sortedByImpact].reverse().filter(s => s.changePct < 0).slice(0, 4);

    const snap = {
      available: totalStocks >= 8,
      ts: observedAt,
      totalStocks,
      greenCount,
      redCount,
      neutralCount,
      top12Total,
      top12Green,
      top12Red,
      bankTotal,
      bankGreen,
      bankRed,
      weightedBullPct,
      weightedBearPct,
      weightedNetPct: round2(weightedBullPct - weightedBearPct),
      weightedAvgChangePct,
      topMoversUp,
      topMoversDown,
      stocks,
    };

    if (Object.keys(stockPriceMap).length >= 8) {
      if (this.stockPriceHistory.length > 0 && this.stockPriceHistory[this.stockPriceHistory.length - 1].ts === observedAt) {
        this.stockPriceHistory[this.stockPriceHistory.length - 1].map = stockPriceMap;
      } else if (this.stockPriceHistory.length === 0 || observedAt > this.stockPriceHistory[this.stockPriceHistory.length - 1].ts) {
        this.stockPriceHistory.push({ ts: observedAt, map: stockPriceMap });
      }
      const stockCutoff = observedAt - this.maxHistoryMs;
      while (this.stockPriceHistory.length > 0 && this.stockPriceHistory[0].ts < stockCutoff) {
        this.stockPriceHistory.shift();
      }
    }

    this._recordBreadthHistory(snap, observedAt);
    this.lastBasket = snap;
    return snap;
  }

  _recordBreadthHistory(snap, ts) {
    this.breadthHistory.push({
      ts,
      greenCount: snap.greenCount,
      redCount: snap.redCount,
      weightedBullPct: snap.weightedBullPct,
      weightedBearPct: snap.weightedBearPct,
      top12Green: snap.top12Green,
      top12Red: snap.top12Red,
    });
    const cutoff = ts - this.maxHistoryMs;
    while (this.breadthHistory.length > 0 && this.breadthHistory[0].ts < cutoff) {
      this.breadthHistory.shift();
    }
  }

  _findSampleBefore(history, targetTs, minAgeMs = 15_000) {
    if (!history || history.length < 2) return null;
    const latestTs = history[history.length - 1].ts;
    let candidate = null;
    for (let i = history.length - 2; i >= 0; i--) {
      const item = history[i];
      if (item.ts <= targetTs) {
        candidate = item;
        break;
      }
    }
    if (!candidate && (latestTs - history[0].ts) >= minAgeMs) {
      candidate = history[0];
    }
    return candidate;
  }

  /**
   * Nạp cặp giá F1 & VN30 Spot đồng bộ (từ Fast Tick 4s hoặc Nến 1M đóng cửa) và tính độ giật Basis 1p/3p/5p.
   */
  ingestPrices({ f1Price, spotPrice, ts = Date.now(), realtimeVN30 = null } = {}) {
    if (realtimeVN30) {
      this.ingestCashBasket(realtimeVN30, ts);
    }

    if (!Number.isFinite(f1Price) || f1Price <= 0 || !Number.isFinite(spotPrice) || spotPrice <= 0) {
      return this.lastMetrics || {
        available: false,
        basis: null,
        basisStretch1m: 0,
        basisStretch3m: 0,
        basisStretch5m: 0,
        manipulationFlag: 'NONE',
      };
    }

    const basis = round2(f1Price - spotPrice);
    // Tránh ghi trùng cùng 1 timestamp ms
    if (this.priceHistory.length > 0 && this.priceHistory[this.priceHistory.length - 1].ts === ts) {
      this.priceHistory[this.priceHistory.length - 1] = { ts, f1Price, spotPrice, basis };
    } else if (this.priceHistory.length === 0 || ts > this.priceHistory[this.priceHistory.length - 1].ts) {
      this.priceHistory.push({ ts, f1Price, spotPrice, basis });
    }

    const cutoff = ts - this.maxHistoryMs;
    while (this.priceHistory.length > 0 && this.priceHistory[0].ts < cutoff) {
      this.priceHistory.shift();
    }

    const calcWindow = (windowMs) => {
      const ref = this._findSampleBefore(this.priceHistory, ts - windowMs, Math.min(20_000, windowMs * 0.4));
      if (!ref) return { dF1: 0, dSpot: 0, stretch: 0, dtSec: 0 };
      const dF1 = round2(f1Price - ref.f1Price);
      const dSpot = round2(spotPrice - ref.spotPrice);
      return {
        dF1,
        dSpot,
        stretch: round2(dF1 - dSpot),
        dtSec: Math.round(Math.max(1, (ts - ref.ts) / 1000)),
      };
    };

    const w1m = calcWindow(60_000);
    const w3m = calcWindow(180_000);
    const w5m = calcWindow(300_000);

    const basket = this.lastBasket;
    const prevBreadth3m = this._findSampleBefore(this.breadthHistory, ts - 180_000, 30_000);
    const breadthDelta3m = (basket && prevBreadth3m)
      ? round2(basket.weightedNetPct - ((prevBreadth3m.weightedBullPct || 0) - (prevBreadth3m.weightedBearPct || 0)))
      : 0;

    // Nhận diện KÉO F1 LÁO RŨ SHORT / ĐẠP F1 LÁO RŨ LONG
    let manipulationFlag = 'NONE';
    let blocksLongChase = false;
    let blocksShortChase = false;
    let primesReversalSide = null;

    const weakBullBreadth = !basket?.available || basket.weightedBullPct < 46 || basket.top12Green < 5;
    const weakBearBreadth = !basket?.available || basket.weightedBearPct < 46 || basket.top12Red < 5;

    if (
      (w3m.dF1 >= this.fakeMoveF1MinPts && w3m.dSpot <= this.fakeMoveSpotMaxPts && w3m.stretch >= this.fakeBasisStretchMinPts && weakBullBreadth) ||
      (w1m.dF1 >= 2.0 && w1m.dSpot <= 0.3 && w1m.stretch >= 1.7 && weakBullBreadth)
    ) {
      manipulationFlag = 'DERIVATIVES_FAKE_PUMP';
      blocksLongChase = true;
      primesReversalSide = 'SHORT';
    } else if (
      (w3m.dF1 <= -this.fakeMoveF1MinPts && w3m.dSpot >= -this.fakeMoveSpotMaxPts && w3m.stretch <= -this.fakeBasisStretchMinPts && weakBearBreadth) ||
      (w1m.dF1 <= -2.0 && w1m.dSpot >= -0.3 && w1m.stretch <= -1.7 && weakBearBreadth)
    ) {
      manipulationFlag = 'DERIVATIVES_FAKE_DUMP';
      blocksShortChase = true;
      primesReversalSide = 'LONG';
    }

    const metrics = {
      available: true,
      ts,
      f1Price,
      spotPrice,
      basis,
      deltaF1_1m: w1m.dF1,
      deltaSpot_1m: w1m.dSpot,
      basisStretch1m: w1m.stretch,
      deltaF1_3m: w3m.dF1,
      deltaSpot_3m: w3m.dSpot,
      basisStretch3m: w3m.stretch,
      deltaF1_5m: w5m.dF1,
      deltaSpot_5m: w5m.dSpot,
      basisStretch5m: w5m.stretch,
      breadthDelta3m,
      manipulationFlag,
      blocksLongChase,
      blocksShortChase,
      primesReversalSide,
      basket,
    };

    this.lastMetrics = metrics;
    return metrics;
  }

  /**
   * Đo xung lực đồng thuận nội phiên (5p / 15p / 30p) của Top-12 trụ VN30 + độ dịch chuyển VN30 Spot.
   * Khắc phục điểm mù chiều khi tham chiếu sáng 09:00 vẫn đỏ nhưng rổ trụ đang kéo phục hồi đồng loạt.
   */
  evaluateRollingImpulseBreadth(side, nowTs = null) {
    const isLong = side === 'LONG';
    const hist = this.stockPriceHistory;
    const pHist = this.priceHistory;
    if (!Array.isArray(hist) || hist.length < 2 || !Array.isArray(pHist) || pHist.length < 2) {
      return { aligned: false };
    }
    const effTs = Number.isFinite(nowTs) ? nowTs : hist[hist.length - 1].ts;
    let curStock = hist[hist.length - 1];
    for (let i = hist.length - 1; i >= 0; i--) {
      if (hist[i].ts <= effTs) { curStock = hist[i]; break; }
    }
    let curPrice = pHist[pHist.length - 1];
    for (let i = pHist.length - 1; i >= 0; i--) {
      if (pHist[i].ts <= effTs) { curPrice = pHist[i]; break; }
    }

    for (const winMs of [300_000, 900_000, 1_800_000]) {
      let refStock = null;
      for (let i = hist.length - 2; i >= 0; i--) {
        if (hist[i].ts <= effTs - winMs) { refStock = hist[i]; break; }
      }
      if (!refStock) continue;
      let refPrice = null;
      for (let i = pHist.length - 2; i >= 0; i--) {
        if (pHist[i].ts <= effTs - winMs) { refPrice = pHist[i]; break; }
      }
      const spotMove = (curPrice && refPrice) ? round2(curPrice.spotPrice - refPrice.spotPrice) : 0;
      let up = 0;
      let dn = 0;
      let total = 0;
      for (const sym of TOP12_HEAVY_VN30) {
        const p0 = refStock.map[sym];
        const p1 = curStock.map[sym];
        if (p0 > 0 && p1 > 0) {
          total += 1;
          const pct = ((p1 - p0) / p0) * 100;
          if (pct > 0.06) up += 1;
          else if (pct < -0.06) dn += 1;
        }
      }
      if (total < 8) continue;
      if (isLong && up >= 7 && up >= dn + 3 && spotMove >= 1.2) {
        return { aligned: true, windowMin: Math.round(winMs / 60_000), top12Up: up, top12Down: dn, spotMove };
      }
      if (!isLong && dn >= 7 && dn >= up + 3 && spotMove <= -1.2) {
        return { aligned: true, windowMin: Math.round(winMs / 60_000), top12Up: up, top12Down: dn, spotMove };
      }
    }
    return { aligned: false };
  }

  /**
   * Kiểm định Phá Biên Thật (Cả F1 + VN30 Spot + Rổ Cơ Sở VN30 cùng đồng thuận, không bị F1 chạy láo 1 mình).
   */
  verifyBreakoutConsensus(side, {
    fExcessPts = 0,
    sExcessPts = 0,
    selectivityMode = 'APEX_SNIPER',
    basketOverride = null,
    allowImpulseBreadth = false,
  } = {}) {
    const isLong = side === 'LONG';
    const basket = basketOverride || this.lastBasket;
    const m = this.lastMetrics;
    const minSpotExcess = selectivityMode === 'ACTIVE_SNIPER' ? 0.25 : 0.30;
    const maxExcessStretch = selectivityMode === 'ACTIVE_SNIPER' ? 1.6 : this.maxBreakoutBasisStretchPts;
    const minTop12 = selectivityMode === 'ACTIVE_SNIPER' ? 5 : 6;
    const minWeightedPct = selectivityMode === 'ACTIVE_SNIPER' ? 48 : 52;

    if (isLong && m?.blocksLongChase) {
      return { aligned: false, reasonCode: 'DERIVATIVES_FAKE_PUMP_VETO', detail: `F1 kéo láo +${m.deltaF1_3m}đ nhưng VN30 chỉ +${m.deltaSpot_3m}đ` };
    }
    if (!isLong && m?.blocksShortChase) {
      return { aligned: false, reasonCode: 'DERIVATIVES_FAKE_DUMP_VETO', detail: `F1 đạp láo ${m.deltaF1_3m}đ nhưng VN30 chỉ ${m.deltaSpot_3m}đ` };
    }

    if (!Number.isFinite(sExcessPts) || sExcessPts < minSpotExcess) {
      return { aligned: false, reasonCode: 'CASH_SPOT_NOT_BROKEN', detail: `VN30 Spot chưa phá hộp xác nhận (${round2(sExcessPts)}đ < ${minSpotExcess}đ)` };
    }

    const excessStretch = round2(fExcessPts - sExcessPts);
    if (excessStretch > maxExcessStretch) {
      return { aligned: false, reasonCode: 'BASIS_STRETCH_TOO_WIDE', detail: `F1 vượt quá xa VN30 Spot (+${excessStretch}đ > ${maxExcessStretch}đ)` };
    }

    if (m?.available) {
      if (isLong && m.basisStretch3m > maxExcessStretch + 0.3) {
        return { aligned: false, reasonCode: 'BASIS_VELOCITY_OVERSTRETCHED_LONG', detail: `BasisStretch 3p quá nóng (+${m.basisStretch3m}đ)` };
      }
      if (!isLong && m.basisStretch3m < -(maxExcessStretch + 0.3)) {
        return { aligned: false, reasonCode: 'BASIS_VELOCITY_OVERSTRETCHED_SHORT', detail: `BasisStretch 3p chiết khấu ảo (${m.basisStretch3m}đ)` };
      }
    }

    if (basket && basket.available) {
      if (isLong) {
        const hasTop12 = basket.top12Total >= 8;
        const top12Ok = hasTop12
          ? (basket.top12Green >= minTop12 && basket.top12Green > basket.top12Red)
          : false;
        const weightedOk = basket.weightedBullPct >= minWeightedPct && basket.weightedBullPct > basket.weightedBearPct + 6;
        if (hasTop12 ? !top12Ok : !weightedOk) {
          if (allowImpulseBreadth && !basketOverride) {
            const impulse = this.evaluateRollingImpulseBreadth(side, basket.ts);
            if (impulse.aligned) {
              return {
                aligned: true,
                reasonCode: 'INTRADAY_IMPULSE_BREADTH_CONFIRMED',
                excessStretch,
                impulseBreadth: impulse,
                weightedBullPct: basket.weightedBullPct ?? null,
                weightedBearPct: basket.weightedBearPct ?? null,
                top12Green: Math.max(basket.top12Green || 0, impulse.top12Up),
                top12Red: basket.top12Red ?? null,
              };
            }
          }
          return {
            aligned: false,
            reasonCode: 'VN30_CASH_BREADTH_WEAK_FOR_LONG',
            detail: `Rổ VN30 thiếu đồng thuận mua (Top12 xanh ${basket.top12Green}/${basket.top12Total}, WeightedBull ${basket.weightedBullPct}%)`,
          };
        }
      } else {
        const hasTop12 = basket.top12Total >= 8;
        const top12Ok = hasTop12
          ? (basket.top12Red >= minTop12 && basket.top12Red > basket.top12Green)
          : false;
        const weightedOk = basket.weightedBearPct >= minWeightedPct && basket.weightedBearPct > basket.weightedBullPct + 6;
        if (hasTop12 ? !top12Ok : !weightedOk) {
          if (allowImpulseBreadth && !basketOverride) {
            const impulse = this.evaluateRollingImpulseBreadth(side, basket.ts);
            if (impulse.aligned) {
              return {
                aligned: true,
                reasonCode: 'INTRADAY_IMPULSE_BREADTH_CONFIRMED',
                excessStretch,
                impulseBreadth: impulse,
                weightedBullPct: basket.weightedBullPct ?? null,
                weightedBearPct: basket.weightedBearPct ?? null,
                top12Green: basket.top12Green ?? null,
                top12Red: Math.max(basket.top12Red || 0, impulse.top12Down),
              };
            }
          }
          return {
            aligned: false,
            reasonCode: 'VN30_CASH_BREADTH_WEAK_FOR_SHORT',
            detail: `Rổ VN30 thiếu đồng thuận bán (Top12 đỏ ${basket.top12Red}/${basket.top12Total}, WeightedBear ${basket.weightedBearPct}%)`,
          };
        }
      }
    }

    return {
      aligned: true,
      reasonCode: 'CASH_AND_BASIS_CONFIRMED',
      excessStretch,
      weightedBullPct: basket?.weightedBullPct ?? null,
      weightedBearPct: basket?.weightedBearPct ?? null,
      top12Green: basket?.top12Green ?? null,
      top12Red: basket?.top12Red ?? null,
    };
  }

  /**
   * Kiểm tra "Live Cash-Hold Cancel" mỗi 4s khi đang treo ổ phục kích `AMBUSH_ARMED`:
   * Nếu VN30 Spot sập sâu vào lại hộp hoặc độ rộng rổ cơ sở VN30 lật sang phe đối diện -> HỦY PHỤC KÍCH TRONG 0.1s!
   */
  shouldCancelArmedAmbush({
    side,
    spotPrice,
    spotBoxHigh,
    spotBoxLow,
    collapseTolerancePts = 1.2,
    basketOverride = null,
  } = {}) {
    const isLong = side === 'LONG';
    const basket = basketOverride || this.lastBasket;

    if (Number.isFinite(spotPrice)) {
      if (isLong && Number.isFinite(spotBoxHigh) && spotPrice < (spotBoxHigh - collapseTolerancePts)) {
        return {
          cancel: true,
          reasonCode: 'CASH_SPOT_COLLAPSED_INSIDE_BOX',
          detail: `VN30 Spot tụt sâu vào lại hộp (${spotPrice.toFixed(1)} < ${(spotBoxHigh - collapseTolerancePts).toFixed(1)}) -> Hủy ổ phục kích LONG 0đ!`,
        };
      }
      if (!isLong && Number.isFinite(spotBoxLow) && spotPrice > (spotBoxLow + collapseTolerancePts)) {
        return {
          cancel: true,
          reasonCode: 'CASH_SPOT_RECLAIMED_INSIDE_BOX',
          detail: `VN30 Spot bật sâu vào lại hộp (${spotPrice.toFixed(1)} > ${(spotBoxLow + collapseTolerancePts).toFixed(1)}) -> Hủy ổ phục kích SHORT 0đ!`,
        };
      }
    }

    if (basket && basket.available) {
      if (isLong && ((basket.top12Total >= 8 && basket.top12Red > basket.top12Green) || basket.weightedBearPct > basket.weightedBullPct + 8)) {
        if (!basketOverride && this.evaluateRollingImpulseBreadth(side, basket.ts).aligned) {
          return { cancel: false, reasonCode: null, preservedByImpulse: true };
        }
        return {
          cancel: true,
          reasonCode: 'CASH_BREADTH_FLIPPED_BEARISH',
          detail: `Rổ trụ VN30 lật sang ĐỎ (${basket.top12Red}/${basket.top12Total} đỏ | BearWeight ${basket.weightedBearPct}%) -> Hủy phục kích LONG!`,
        };
      }
      if (!isLong && ((basket.top12Total >= 8 && basket.top12Green > basket.top12Red) || basket.weightedBullPct > basket.weightedBearPct + 8)) {
        if (!basketOverride && this.evaluateRollingImpulseBreadth(side, basket.ts).aligned) {
          return { cancel: false, reasonCode: null, preservedByImpulse: true };
        }
        return {
          cancel: true,
          reasonCode: 'CASH_BREADTH_FLIPPED_BULLISH',
          detail: `Rổ trụ VN30 lật sang XANH (${basket.top12Green}/${basket.top12Total} xanh | BullWeight ${basket.weightedBullPct}%) -> Hủy phục kích SHORT!`,
        };
      }
    }

    return { cancel: false, reasonCode: null };
  }

  /**
   * Nhận diện sóng thần cơ sở VN30 quét ngược vị thế đang cầm (kết hợp cùng Breaking News để thoát khẩn cấp P0).
   */
  detectCashSurgeAgainstPosition(openSide, { minSpotJump3m = 2.8 } = {}) {
    const m = this.lastMetrics;
    const b = this.lastBasket;
    if (!m?.available) return { surgingAgainst: false };

    if (openSide === 'SHORT') {
      const spotSurgingUp = m.deltaSpot_3m >= minSpotJump3m || m.deltaSpot_1m >= 2.2;
      const broadBuying = !b?.available || b.greenCount >= 18 || b.top12Green >= 8 || b.weightedBullPct >= 65;
      if (spotSurgingUp && broadBuying) {
        return {
          surgingAgainst: true,
          direction: 'BULL_SURGE',
          deltaSpot3m: m.deltaSpot_3m,
          greenCount: b?.greenCount ?? null,
          weightedBullPct: b?.weightedBullPct ?? null,
          detail: `VN30 Spot dựng đứng +${m.deltaSpot_3m}đ/3p (${b?.greenCount ?? '?'}/${b?.totalStocks ?? 30} mã xanh, BullWeight ${b?.weightedBullPct ?? '?'}%)`,
        };
      }
    } else if (openSide === 'LONG') {
      const spotPlunging = m.deltaSpot_3m <= -minSpotJump3m || m.deltaSpot_1m <= -2.2;
      const broadSelling = !b?.available || b.redCount >= 18 || b.top12Red >= 8 || b.weightedBearPct >= 65;
      if (spotPlunging && broadSelling) {
        return {
          surgingAgainst: true,
          direction: 'BEAR_SURGE',
          deltaSpot3m: m.deltaSpot_3m,
          redCount: b?.redCount ?? null,
          weightedBearPct: b?.weightedBearPct ?? null,
          detail: `VN30 Spot lao dốc ${m.deltaSpot_3m}đ/3p (${b?.redCount ?? '?'}/${b?.totalStocks ?? 30} mã đỏ, BearWeight ${b?.weightedBearPct ?? '?'}%)`,
        };
      }
    }

    return { surgingAgainst: false };
  }

  getSnapshotSummary() {
    return {
      metrics: this.lastMetrics,
      basket: this.lastBasket ? {
        available: this.lastBasket.available,
        totalStocks: this.lastBasket.totalStocks,
        greenCount: this.lastBasket.greenCount,
        redCount: this.lastBasket.redCount,
        top12Green: this.lastBasket.top12Green,
        top12Red: this.lastBasket.top12Red,
        top12Total: this.lastBasket.top12Total,
        bankGreen: this.lastBasket.bankGreen,
        bankTotal: this.lastBasket.bankTotal,
        weightedBullPct: this.lastBasket.weightedBullPct,
        weightedBearPct: this.lastBasket.weightedBearPct,
        weightedNetPct: this.lastBasket.weightedNetPct,
      } : null,
    };
  }
}

module.exports = {
  CashBasketBasisEngine,
  VN30_FREE_FLOAT_WEIGHTS,
  TOP12_HEAVY_VN30,
  BANK_BASKET_VN30,
};
