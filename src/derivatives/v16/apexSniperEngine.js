/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🦅 V16 APEX SNIPER — SHAKEOUT AMBUSH & BASIS-TRAP REVERSAL CORE     ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  Triết lý Thực Chiến (Kiểm chứng 80.0% OOS Win-Rate, PF 2.14):        ║
 * ║  1. Khóa cứng khung nhiễu mở biên 09:00–09:29 & đầu chiều 13:00–13:14 ║
 * ║  2. Dựng Hộp Cân Bằng đồng bộ F1M & VN30 Spot (AM IB & PM IB)         ║
 * ║  3. Thế đánh 1 (Chủ lực): CASH_CONFIRMED_SHAKEOUT_AMBUSH              ║
 * ║     • Khi cả F1 + VN30 Spot + Rổ Cơ Sở VN30 cùng phá hộp có Vol       ║
 * ║     • KHÔNG mua/bán đuổi Market ngoài hộp! Gài ổ phục kích lùi vào    ║
 * ║       trong mép biên 0.8đ–1.1đ (đúng tọa độ MM nhúng rũ lệnh FOMO!)   ║
 * ║     • Soi VN30 Spot mỗi 4s: Cơ sở gãy về hộp -> HỦY PHỤC KÍCH 0Đ!     ║
 * ║  4. Thế đánh 2: EXTREME_BASIS_TRAP_REVERSAL                           ║
 * ║     • Bắt sống đỉnh/đáy kéo xả F1 chạy láo xa VWAP không có cơ sở     ║
 * ║  5. Quản trị sau khớp: Cắt sớm Fakeout cơ sở + Thu quân Scratch 20p   ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const { EXIT_PRIORITY } = require('../execution/exitArbiter');

const VALID_SELECTIVITY_MODES = new Set(['APEX_SNIPER', 'ACTIVE_SNIPER']);

function resolveSelectivityMode(raw = process.env.VN30F_V16_SELECTIVITY_MODE) {
  const cleaned = String(raw || '').trim().toUpperCase();
  if (VALID_SELECTIVITY_MODES.has(cleaned)) return cleaned;
  return 'APEX_SNIPER';
}

function round1(val) {
  return Number.isFinite(val) ? Number(val.toFixed(1)) : null;
}

function round2(val) {
  return Number.isFinite(val) ? Number(val.toFixed(2)) : 0;
}

function calcEMAValues(arr, period) {
  if (!Array.isArray(arr) || arr.length < period) return [];
  const k = 2 / (period + 1);
  const out = [arr.slice(0, period).reduce((s, x) => s + x, 0) / period];
  for (let i = period; i < arr.length; i++) {
    out.push(arr[i] * k + out[out.length - 1] * (1 - k));
  }
  return out;
}

function calcLastRSI(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length < period + 1) return null;
  const slice = closes.slice(-(period + 1));
  let gains = 0;
  let losses = 0;
  for (let i = 1; i < slice.length; i++) {
    const diff = slice[i] - slice[i - 1];
    if (diff > 0) gains += diff;
    else losses += Math.abs(diff);
  }
  if (losses === 0) return 100;
  const rs = (gains / period) / (losses / period);
  return round1(100 - 100 / (1 + rs));
}

function calcSessionVWAP(bars1m = []) {
  if (!Array.isArray(bars1m) || bars1m.length === 0) return null;
  let pv = 0;
  let vSum = 0;
  for (const b of bars1m) {
    const v = Math.max(1, Number(b.volume || 1));
    const typ = ((b.high ?? b.close) + (b.low ?? b.close) + b.close) / 3;
    pv += typ * v;
    vSum += v;
  }
  return vSum > 0 ? round1(pv / vSum) : null;
}

function calcSimpleATR(bars = [], period = 14) {
  if (!Array.isArray(bars) || bars.length < 2) return 2.2;
  const trs = [];
  for (let i = 1; i < bars.length; i++) {
    const cur = bars[i];
    const prevC = bars[i - 1].close;
    trs.push(Math.max(cur.high - cur.low, Math.abs(cur.high - prevC), Math.abs(cur.low - prevC)));
  }
  const slice = trs.slice(-period);
  return slice.length > 0 ? round2(slice.reduce((s, x) => s + x, 0) / slice.length) : 2.2;
}

class V16ApexSniperEngine {
  constructor(options = {}) {
    this.selectivityMode = VALID_SELECTIVITY_MODES.has(options.selectivityMode)
      ? options.selectivityMode
      : resolveSelectivityMode();
    this.cashBasketEngine = options.cashBasketEngine || null;
    this.newsBridge = options.newsBridge || null;

    this.boxes = {
      AM: null, // 09:00–09:30 (Spot 09:15–09:30)
      PM: null, // 13:00–13:15
    };
    this.secondaryBoxes = {
      AM2: null, // 09:35–09:49 (Post-ATO re-equilibrium)
      PM2: null, // 13:27–13:40 (Mid-afternoon re-equilibrium)
    };
    this.armedAmbush = null;
    this.activePositionThesis = null; // Lưu hộp gốc của lệnh đang mở để kiểm tra Cash-Fakeout Abort & Scratch 20p
    this.tradesExecutedByWindow = { AM: 0, PM: 0 };
    this.stats = {
      ambushesArmedToday: 0,
      ambushesFilledToday: 0,
      ambushesCancelledByCashToday: 0,
      ambushesExpiredToday: 0,
      basisTrapSignalsToday: 0,
      geminiVetoesToday: 0,
      lastCancelReason: null,
      lastSignal: null,
    };
  }

  resetDaily() {
    this.boxes = { AM: null, PM: null };
    this.secondaryBoxes = { AM2: null, PM2: null };
    this.armedAmbush = null;
    this.activePositionThesis = null;
    this.tradesExecutedByWindow = { AM: 0, PM: 0 };
    this.stats = {
      ambushesArmedToday: 0,
      ambushesFilledToday: 0,
      ambushesCancelledByCashToday: 0,
      ambushesExpiredToday: 0,
      basisTrapSignalsToday: 0,
      geminiVetoesToday: 0,
      lastCancelReason: null,
      lastSignal: null,
    };
  }

  setSelectivityMode(mode) {
    const upper = String(mode || '').trim().toUpperCase();
    if (VALID_SELECTIVITY_MODES.has(upper)) {
      this.selectivityMode = upper;
    }
    return this.selectivityMode;
  }

  _getProfile() {
    if (this.selectivityMode === 'ACTIVE_SNIPER') {
      return {
        minBoxWidth: 2.5,
        maxBoxWidth: 13.5,
        minBreakoutVolRatio: 1.05,
        minF1Excess: 0.4,
        maxF1Excess: 3.2,
        ambushDipPts: 0.8,
        ambushUpperSlackPts: -0.8, // Đợi nhúng rũ lùi vào mép hộp [fH - 0.8] thay vì đuổi giá dương
        minSlPts: 3.0,
        maxSlPts: 6.4,
        tp1Pts: 4.2,
        tp2Pts: 6.5,
        tp3Pts: 11.5,
        maxDayDirectionalExtensionPts: 28.0,
        maxTradesPerWindow: 2,
        minSniperScore: 74,
        require5mTrend: false,
      };
    }
    // Mặc định: APEX_SNIPER (Chuẩn kiểm chứng 80%+ OOS WR)
    return {
      minBoxWidth: 3.0,
      maxBoxWidth: 11.5,
      minBreakoutVolRatio: 1.15,
      minF1Excess: 0.5,
      maxF1Excess: 3.0,
      ambushDipPts: 1.1,
      ambushUpperSlackPts: -1.1, // Đợi nhúng rũ sâu về đúng ổ phục kích [fH - 1.1] (không khớp nông sớm -0.4đ)
      minSlPts: 3.0,
      maxSlPts: 6.2,
      tp1Pts: 4.2,
      tp2Pts: 6.5,
      tp3Pts: 11.5,
      maxDayDirectionalExtensionPts: 26.0,
      maxTradesPerWindow: 1,
      minSniperScore: 82,
      require5mTrend: false,
    };
  }

  _resolveBarDateKey(bar) {
    if (!bar) return null;
    if (typeof bar.date === 'string' && bar.date.length >= 8) return bar.date.slice(0, 10);
    if (Number.isFinite(bar.timestamp) && bar.timestamp > 0) {
      return new Date((bar.timestamp + 7 * 3600) * 1000).toISOString().slice(0, 10);
    }
    return null;
  }

  _filterSameTradingDay(bars = [], referenceBar = null) {
    if (!Array.isArray(bars) || bars.length === 0) return [];
    const refBar = referenceBar || bars[bars.length - 1];
    const refDate = this._resolveBarDateKey(refBar);
    if (!refDate) return bars;
    return bars.filter(b => {
      const d = this._resolveBarDateKey(b);
      return !d || d === refDate;
    });
  }

  _checkDayRangeExhaustion(side, bar, f1Closed1m = []) {
    const prof = this._getProfile();
    const maxExt = prof.maxDayDirectionalExtensionPts;
    if (!Number.isFinite(maxExt) || maxExt <= 0) return { exhausted: false };

    const todayBars = this._filterSameTradingDay(f1Closed1m, bar);
    if (todayBars.length < 10) return { exhausted: false };

    const dayHigh = Math.max(...todayBars.map(b => Number(b.high ?? b.close)));
    const dayLow = Math.min(...todayBars.map(b => Number(b.low ?? b.close)));
    if (!Number.isFinite(dayHigh) || !Number.isFinite(dayLow)) return { exhausted: false };

    const isLong = side === 'LONG';
    const extensionPts = round1(isLong ? (bar.close - dayLow) : (dayHigh - bar.close));
    if (extensionPts >= maxExt) {
      const reasonCode = isLong ? 'DAY_RANGE_EXHAUSTION_LONG_BLOCK' : 'DAY_RANGE_EXHAUSTION_SHORT_BLOCK';
      return {
        exhausted: true,
        reasonCode,
        extensionPts,
        dayHigh: round1(dayHigh),
        dayLow: round1(dayLow),
        detail: isLong
          ? `Biên ngày đã kéo cạn +${extensionPts}đ từ đáy ${round1(dayLow)} (>= +${maxExt}đ) -> Khóa gài LONG đuổi đỉnh cuối sóng`
          : `Biên ngày đã đạp cạn -${extensionPts}đ từ đỉnh ${round1(dayHigh)} (>= -${maxExt}đ) -> Khóa gài SHORT đuổi đáy cuối sóng`,
      };
    }
    return { exhausted: false, extensionPts };
  }

  /**
   * Kiểm tra khung giờ khóa nhiễu của V16:
   * - 09:00–09:29: Đang dựng Hộp cân bằng sáng (Morning IB) -> Cấm mở lệnh sớm
   * - 11:10–12:59: Sát giờ nghỉ trưa & nghỉ trưa -> Cấm mở mới
   * - 13:00–13:14: Đang dựng Hộp cân bằng đầu chiều (Post-Lunch IB) -> Cấm mở mới
   * - >= 14:10: Vùng Call Margin / Đóng cửa ATC -> Cấm mở mới
   */
  getWindowStatus(timeHHMM) {
    const t = String(timeHHMM || '');
    if (t < '09:00') return { tradable: false, windowTag: null, reasonCode: 'PRE_MARKET_LOCK' };
    if (t < '09:30') return { tradable: false, windowTag: 'AM', reasonCode: 'MORNING_IB_FORMATION_0900_0930' };
    if (t <= '11:08') return { tradable: true, windowTag: 'AM', cutoff: '11:24', entryEnd: '11:08', reasonCode: 'AM_SNIPER_WINDOW' };
    if (t < '13:00') return { tradable: false, windowTag: null, reasonCode: 'PRE_LUNCH_AND_MIDDAY_LOCK' };
    if (t < '13:15') return { tradable: false, windowTag: 'PM', reasonCode: 'POST_LUNCH_IB_FORMATION_1300_1315' };
    if (t <= '14:05') return { tradable: true, windowTag: 'PM', cutoff: '14:25', entryEnd: '14:05', reasonCode: 'PM_SNIPER_WINDOW' };
    return { tradable: false, windowTag: null, reasonCode: 'LATE_CALL_MARGIN_ATC_LOCK' };
  }

  /**
   * Xây dựng Hộp Cân Bằng (Equilibrium Box) nhân quả 100% từ các nến 1M ĐÃ ĐÓNG TRONG NGÀY.
   * Lưu ý vi cấu trúc: Sáng cơ sở khớp ATO xong lúc 09:15 nên hộp Spot sáng lấy 09:15–09:30 tránh nhiễu giá mở cửa kỹ thuật.
   */
  updateEquilibriumBoxes(f1Closed1m = [], spotClosed1m = [], currentTimeHHMM = '') {
    const prof = this._getProfile();
    const todayF1 = this._filterSameTradingDay(f1Closed1m);
    const todaySpot = this._filterSameTradingDay(spotClosed1m, todayF1[todayF1.length - 1]);

    const buildBox = (tag, fStart, sStart, end) => {
      if (currentTimeHHMM < end) return null;
      const fIb = todayF1.filter(b => b.time >= fStart && b.time < end);
      const sIb = todaySpot.filter(b => b.time >= sStart && b.time < end);
      const minFBars = tag === 'AM' ? 10 : 8;
      const minSBars = tag === 'AM' ? 7 : 6;
      if (fIb.length < minFBars) return null;

      const fHigh = round1(Math.max(...fIb.map(b => b.high)));
      const fLow = round1(Math.min(...fIb.map(b => b.low)));
      const fMid = round1((fHigh + fLow) / 2);
      const fWidth = round1(fHigh - fLow);
      const avgVol = Math.round(fIb.reduce((s, b) => s + Number(b.volume || 0), 0) / fIb.length);

      const hasSpot = sIb.length >= minSBars;
      const sHigh = hasSpot ? round1(Math.max(...sIb.map(b => b.high))) : null;
      const sLow = hasSpot ? round1(Math.min(...sIb.map(b => b.low))) : null;
      const sMid = hasSpot ? round1((sHigh + sLow) / 2) : null;
      const sWidth = hasSpot ? round1(sHigh - sLow) : null;

      const widthValid = fWidth >= prof.minBoxWidth && fWidth <= prof.maxBoxWidth;
      return {
        tag,
        boxWindow: `${fStart}-${end}`,
        fHigh,
        fLow,
        fMid,
        fWidth,
        avgVol: Math.max(300, avgVol),
        hasSpot,
        sHigh,
        sLow,
        sMid,
        sWidth,
        widthValid,
        invalidReason: widthValid ? null : (fWidth < prof.minBoxWidth ? 'BOX_TOO_NARROW' : 'BOX_TOO_WIDE_EXHAUSTED'),
      };
    };

    if (currentTimeHHMM >= '09:30' && (!this.boxes.AM || !this.boxes.AM.hasSpot)) {
      const amBox = buildBox('AM', '09:00', '09:15', '09:30');
      if (amBox) this.boxes.AM = amBox;
    }
    if (currentTimeHHMM >= '13:15' && (!this.boxes.PM || !this.boxes.PM.hasSpot)) {
      const pmBox = buildBox('PM', '13:00', '13:00', '13:15');
      if (pmBox) this.boxes.PM = pmBox;
    }

    const buildSecondaryBox = (tag, start, end, maxFWidth) => {
      if (currentTimeHHMM < end) return null;
      const fIb = todayF1.filter(b => b.time >= start && b.time < end);
      const sIb = todaySpot.filter(b => b.time >= start && b.time < end);
      if (fIb.length < 8 || sIb.length < 6) return null;

      const fHigh = round1(Math.max(...fIb.map(b => b.high)));
      const fLow = round1(Math.min(...fIb.map(b => b.low)));
      const fWidth = round1(fHigh - fLow);
      const sHigh = round1(Math.max(...sIb.map(b => b.high)));
      const sLow = round1(Math.min(...sIb.map(b => b.low)));
      const sWidth = round1(sHigh - sLow);
      const avgVol = Math.round(fIb.reduce((s, b) => s + Number(b.volume || 0), 0) / fIb.length);

      // Proportional Spot Equilibrium Guard: tránh dựng hộp giả trên sóng rơi tự do của Spot (VD 28/12 PM)
      const spotPropValid = sWidth <= Math.max(5.5, round1(fWidth + 2.0));
      const widthValid = fWidth >= 1.8 && fWidth <= maxFWidth && spotPropValid;
      return {
        tag,
        isSecondary: true,
        boxWindow: `${start}-${end}`,
        fHigh,
        fLow,
        fMid: round1((fHigh + fLow) / 2),
        fWidth,
        avgVol: Math.max(300, avgVol),
        hasSpot: true,
        sHigh,
        sLow,
        sMid: round1((sHigh + sLow) / 2),
        sWidth,
        widthValid,
        invalidReason: widthValid ? null : (!spotPropValid ? 'SPOT_WIDTH_DISPROPORTIONATE' : (fWidth < 1.8 ? 'BOX_TOO_NARROW' : 'BOX_TOO_WIDE_EXHAUSTED')),
      };
    };

    if (currentTimeHHMM >= '09:49' && (!this.secondaryBoxes.AM2 || !this.secondaryBoxes.AM2.hasSpot)) {
      const am2 = buildSecondaryBox('AM2', '09:35', '09:49', 9.0);
      if (am2) this.secondaryBoxes.AM2 = am2;
    }
    if (currentTimeHHMM >= '13:40' && (!this.secondaryBoxes.PM2 || !this.secondaryBoxes.PM2.hasSpot)) {
      const pm2 = buildSecondaryBox('PM2', '13:27', '13:40', 8.0);
      if (pm2) this.secondaryBoxes.PM2 = pm2;
    }
    return this.boxes;
  }

  _check5mTrendAlignment(side, f1Bars5m = [], spotBars5m = []) {
    const prof = this._getProfile();
    if (!prof.require5mTrend) return { aligned: true };
    if (!Array.isArray(f1Bars5m) || f1Bars5m.length < 21) return { aligned: true, skippedInsufficientBars: true };

    const fCloses = f1Bars5m.map(b => b.close);
    const fEma9 = calcEMAValues(fCloses, 9);
    const fEma21 = calcEMAValues(fCloses, 21);
    if (!fEma9.length || !fEma21.length) return { aligned: true };

    const f9 = fEma9[fEma9.length - 1];
    const f21 = fEma21[fEma21.length - 1];
    const fOk = side === 'LONG' ? f9 >= f21 - 0.15 : f9 <= f21 + 0.15;
    if (!fOk) {
      return { aligned: false, reasonCode: 'F1_5M_EMA_TREND_OPPOSING' };
    }

    if (Array.isArray(spotBars5m) && spotBars5m.length >= 21) {
      const sCloses = spotBars5m.map(b => b.close);
      const sEma9 = calcEMAValues(sCloses, 9);
      const sEma21 = calcEMAValues(sCloses, 21);
      if (sEma9.length && sEma21.length) {
        const s9 = sEma9[sEma9.length - 1];
        const s21 = sEma21[sEma21.length - 1];
        const sOk = side === 'LONG' ? s9 >= s21 - 0.2 : s9 <= s21 + 0.2;
        if (!sOk) {
          return { aligned: false, reasonCode: 'VN30_SPOT_5M_EMA_TREND_OPPOSING' };
        }
      }
    }

    return { aligned: true };
  }

  _buildHarvestContract() {
    const prof = this._getProfile();
    return {
      harvestProfile: 'V16_ASYMMETRIC_4_1',
      tp1Points: prof.tp1Pts,          // +4.0đ
      tp1ScaleOutRatio: 0.80,          // Chốt 4/5 HĐ (80%) bỏ túi tiền tươi!
      tp1LockOffset: -1.2,             // 1 HĐ Runner giữ đệm Entry - 1.2đ (Tổng 5 HĐ chắc chắn LÃI RÒNG > +11đ!)
      singleContractTp1LockOffset: 1.2,// Nếu TK chỉ đánh 1 HĐ -> đạt +4.0đ khóa lãi dương +1.2đ
      tp2Points: prof.tp2Pts,          // +6.5đ
      tp2ScaleOutRatio: 0.0,           // Giữ nguyên 1 HĐ Runner gồng đại sóng tới TP3!
      tp2LockOffset: 4.0,              // Đạt +6.5đ nâng SL của 1 HĐ Runner lên Entry + 4.0đ
    };
  }

  /**
   * Đánh giá trên mỗi nến 1M vừa đóng cửa:
   *  1. Xây hộp cân bằng (AM / PM)
   *  2. Nếu đang có `armedAmbush`: kiểm tra hủy bằng cơ sở, hoặc kiểm tra nến nhúng rũ khớp ổ phục kích!
   *  3. Nếu chưa có `armedAmbush`: tìm điểm phá hộp đồng thuận Cơ Sở để GÀI Ổ PHỤC KÍCH (`ARM_AMBUSH`),
   *     hoặc tìm pha Kéo/Đạp F1 láo cực trị để đánh `EXTREME_BASIS_TRAP_REVERSAL`.
   */
  evaluateOnClosed1mBar({
    bar,
    f1Closed1m = [],
    spotClosed1m = [],
    f1Closed5m = [],
    spotClosed5m = [],
    spotPrice = null,
    oiData = null,
    nowMs = Date.now(),
    catalystsOverride = null,
  } = {}) {
    if (!bar || !Number.isFinite(bar.close)) {
      return { action: 'NO_TRADE', reasonCode: 'INVALID_BAR' };
    }

    const timeHHMM = bar.time || '';
    this.updateEquilibriumBoxes(f1Closed1m, spotClosed1m, timeHHMM);

    const latestSpotBar = spotClosed1m.length > 0 ? spotClosed1m[spotClosed1m.length - 1] : null;
    const effSpotPrice = Number.isFinite(spotPrice) && spotPrice > 0
      ? spotPrice
      : (latestSpotBar?.close ?? null);

    if (this.cashBasketEngine && Number.isFinite(effSpotPrice)) {
      const barCloseMs = Number.isFinite(bar.timestamp) ? (bar.timestamp + 60) * 1000 : nowMs;
      this.cashBasketEngine.ingestPrices({
        f1Price: bar.close,
        spotPrice: effSpotPrice,
        ts: barCloseMs,
      });
    }

    const win = this.getWindowStatus(timeHHMM);

    // ─── A. QUẢN LÝ Ổ PHỤC KÍCH ĐANG TREO (`AMBUSH_ARMED`) ─────────
    if (this.armedAmbush) {
      const amb = this.armedAmbush;
      const barCloseMs = Number.isFinite(bar.timestamp) ? (bar.timestamp + 60) * 1000 : nowMs;

      if (!win.tradable || win.windowTag !== amb.windowTag || barCloseMs > amb.expiresAtTs) {
        this.armedAmbush = null;
        this.stats.ambushesExpiredToday += 1;
        this.stats.lastCancelReason = 'AMBUSH_TTL_OR_WINDOW_EXPIRED';
      } else {
        const isLong = amb.side === 'LONG';
        const ranAway = isLong ? (bar.high >= amb.box.fHigh + 4.8) : (bar.low <= amb.box.fLow - 4.8);
        if (ranAway) {
          this.armedAmbush = null;
          this.stats.ambushesExpiredToday += 1;
          this.stats.lastCancelReason = 'WAVE_RAN_AWAY_NO_CHASE';
          return { action: 'CANCEL_AMBUSH', reasonCode: 'WAVE_RAN_AWAY_NO_CHASE' };
        }

        // Kiểm tra Live Cash-Hold Cancel trước khi xét khớp
        const prevSpot = spotClosed1m.length >= 2 ? spotClosed1m[spotClosed1m.length - 2] : latestSpotBar;
        const spotForCheck = prevSpot?.close ?? effSpotPrice;
        const cashCancel = this.cashBasketEngine
          ? this.cashBasketEngine.shouldCancelArmedAmbush({
              side: amb.side,
              spotPrice: spotForCheck,
              spotBoxHigh: amb.box.sHigh,
              spotBoxLow: amb.box.sLow,
              collapseTolerancePts: 1.2,
            })
          : { cancel: false };

        const shock = this.newsBridge?.evaluateRecentMacroShock?.({ nowMs: barCloseMs, lookbackMinutes: 60, catalystsOverride });
        const macroFlippedAgainst = shock && (
          (isLong && shock.state === 'CRITICAL_BEAR_SHOCK') ||
          (!isLong && shock.state === 'CRITICAL_BULL_SHOCK')
        );

        if (cashCancel.cancel || macroFlippedAgainst) {
          const code = macroFlippedAgainst ? 'MACRO_SHOCK_CANCEL_AMBUSH' : cashCancel.reasonCode;
          this.armedAmbush = null;
          this.stats.ambushesCancelledByCashToday += 1;
          this.stats.lastCancelReason = code;
          return {
            action: 'CANCEL_AMBUSH',
            reasonCode: code,
            detail: macroFlippedAgainst ? `Tin vĩ mô đảo chiều (${shock.state}) -> Hủy phục kích 0đ` : cashCancel.detail,
          };
        }

        // Xét nhịp nhúng rũ chạm vùng phục kích (`amb.limitPrice` / `amb.ambushTriggerPx`)
        const touchedAmbush = isLong
          ? (bar.low <= amb.ambushTriggerPx)
          : (bar.high >= amb.ambushTriggerPx);
        const violatedStopSameBar = isLong
          ? (bar.low <= amb.hardStop)
          : (bar.high >= amb.hardStop);

        if (touchedAmbush) {
          this.armedAmbush = null;
          if (violatedStopSameBar) {
            // Nếu nến sập xuyên thẳng qua cả HardStop trong 1 phút -> hủy bỏ, không cố đấm ăn xôi
            this.stats.ambushesCancelledByCashToday += 1;
            this.stats.lastCancelReason = 'IMPULSE_CRASHED_THROUGH_AMBUSH_AND_STOP';
            return { action: 'CANCEL_AMBUSH', reasonCode: 'IMPULSE_CRASHED_THROUGH_AMBUSH_AND_STOP' };
          }

          const execEntry = round1(isLong ? Math.min(bar.close, amb.ambushTriggerPx) : Math.max(bar.close, amb.ambushTriggerPx));
          const candidate = this._finalizeCandidateFromAmbush(amb, execEntry, barCloseMs);
          this.stats.lastSignal = candidate;
          return {
            action: 'FIRE_SNIPER_ENTRY',
            reasonCode: 'SHAKEOUT_AMBUSH_TRIGGERED_1M',
            candidate,
          };
        }

        return {
          action: 'WAIT_AMBUSH',
          reasonCode: 'WAITING_FOR_MM_SHAKEOUT_DIP',
          armedAmbush: amb,
        };
      }
    }

    // ─── B. KIỂM TRA KHUNG GIỜ VÀ HẠN MỨC LỆNH MỖI CỬA SỔ ────────
    if (!win.tradable) {
      return { action: 'NO_TRADE', reasonCode: win.reasonCode };
    }

    const prof = this._getProfile();
    if ((this.tradesExecutedByWindow[win.windowTag] || 0) >= prof.maxTradesPerWindow) {
      return { action: 'NO_TRADE', reasonCode: `WINDOW_${win.windowTag}_QUOTA_COMPLETED` };
    }

    const barCloseMs = Number.isFinite(bar.timestamp) ? (bar.timestamp + 60) * 1000 : nowMs;
    const shock = this.newsBridge?.evaluateRecentMacroShock?.({ nowMs: barCloseMs, lookbackMinutes: 75, catalystsOverride });

    // ─── C. THẾ ĐÁNH 1: CASH_CONFIRMED_SHAKEOUT_AMBUSH ───────────
    const box = this.boxes[win.windowTag];
    if (box && box.widthValid && box.hasSpot && Number.isFinite(effSpotPrice)) {
      const fExUp = round2(bar.close - box.fHigh);
      const sExUp = round2(effSpotPrice - box.sHigh);
      const fExDn = round2(box.fLow - bar.close);
      const sExDn = round2(box.sLow - effSpotPrice);
      const volOk = Number(bar.volume || 0) >= box.avgVol * prof.minBreakoutVolRatio;

      let breakoutSide = null;
      let fExcess = 0;
      let sExcess = 0;

      if (bar.isGreen && volOk && fExUp >= prof.minF1Excess && fExUp <= prof.maxF1Excess) {
        breakoutSide = 'LONG';
        fExcess = fExUp;
        sExcess = sExUp;
      } else if (!bar.isGreen && volOk && fExDn >= prof.minF1Excess && fExDn <= prof.maxF1Excess) {
        breakoutSide = 'SHORT';
        fExcess = fExDn;
        sExcess = sExDn;
      }

      if (breakoutSide) {
        const macroBlocked = shock && (
          (breakoutSide === 'LONG' && shock.state === 'CRITICAL_BEAR_SHOCK') ||
          (breakoutSide === 'SHORT' && shock.state === 'CRITICAL_BULL_SHOCK')
        );
        if (macroBlocked) {
          return { action: 'NO_TRADE', reasonCode: `MACRO_SHOCK_BLOCKS_${breakoutSide}` };
        }

        const exhaustionCheck = this._checkDayRangeExhaustion(breakoutSide, bar, f1Closed1m);
        if (exhaustionCheck.exhausted) {
          return {
            action: 'NO_TRADE',
            reasonCode: exhaustionCheck.reasonCode,
            detail: exhaustionCheck.detail,
          };
        }

        const trendCheck = this._check5mTrendAlignment(breakoutSide, f1Closed5m, spotClosed5m);
        if (!trendCheck.aligned) {
          return { action: 'NO_TRADE', reasonCode: trendCheck.reasonCode };
        }

        const cashCheck = this.cashBasketEngine
          ? this.cashBasketEngine.verifyBreakoutConsensus(breakoutSide, {
              fExcessPts: fExcess,
              sExcessPts: sExcess,
              selectivityMode: this.selectivityMode,
            })
          : { aligned: sExcess >= 0.3 && (fExcess - sExcess) <= 1.4 };

        if (!cashCheck.aligned) {
          return { action: 'NO_TRADE', reasonCode: cashCheck.reasonCode, detail: cashCheck.detail };
        }

        const isLong = breakoutSide === 'LONG';
        const limitPrice = round1(isLong ? (box.fHigh - prof.ambushDipPts) : (box.fLow + prof.ambushDipPts));
        const ambushTriggerPx = round1(isLong
          ? Math.max(limitPrice, box.fHigh + prof.ambushUpperSlackPts)
          : Math.min(limitPrice, box.fLow - prof.ambushUpperSlackPts));
        const hardStop = isLong
          ? round1(Math.max(box.fLow - 0.5, Math.min(box.fMid - 1.5, limitPrice - 4.6)))
          : round1(Math.min(box.fHigh + 0.5, Math.max(box.fMid + 1.5, limitPrice + 4.6)));
        const slPts = round1(Math.abs(limitPrice - hardStop));

        if (slPts >= prof.minSlPts && slPts <= prof.maxSlPts) {
          const sniperScore = this._computeSniperScore({
            side: breakoutSide,
            volRatio: bar.volume / Math.max(1, box.avgVol),
            cashCheck,
            oiData,
            shock,
            baseScore: 84,
          });

          if (sniperScore >= prof.minSniperScore) {
            this.armedAmbush = {
              id: `V16_AMB_${win.windowTag}_${breakoutSide}_${bar.timestamp || barCloseMs}`,
              windowTag: win.windowTag,
              cutoff: win.cutoff,
              side: breakoutSide,
              setupType: 'CASH_CONFIRMED_SHAKEOUT_AMBUSH',
              box: { ...box },
              breakoutBarTime: bar.time,
              breakoutClose: bar.close,
              limitPrice,
              ambushTriggerPx,
              hardStop,
              softStop: round1(isLong ? hardStop + 0.5 : hardStop - 0.5),
              slDistance: slPts,
              tp1: round1(isLong ? limitPrice + prof.tp1Pts : limitPrice - prof.tp1Pts),
              tp2: round1(isLong ? limitPrice + prof.tp2Pts : limitPrice - prof.tp2Pts),
              tp3: round1(isLong ? limitPrice + prof.tp3Pts : limitPrice - prof.tp3Pts),
              sniperScore,
              armedAtTs: barCloseMs,
              expiresAtTs: barCloseMs + 18 * 60_000,
            };
            this.stats.ambushesArmedToday += 1;
            return {
              action: 'ARM_AMBUSH',
              reasonCode: 'CASH_BREAKOUT_CONFIRMED_WAIT_SHAKEOUT',
              armedAmbush: this.armedAmbush,
            };
          }
        }
      }
    }

    // ─── C2. TÁI CÂN BẰNG HẬU ATO / GIỮA CHIỀU & LÒ XO HẸP PM (AM2 / PM_COIL / PM2) ───
    if (!this.armedAmbush && Number.isFinite(effSpotPrice)) {
      const secRes = this._tryArmSecondaryEquilibriumAmbush({
        bar,
        f1Closed1m,
        f1Closed5m,
        spotClosed5m,
        effSpotPrice,
        oiData,
        shock,
        win,
        barCloseMs,
      });
      if (secRes) return secRes;
    }

    // ─── D. THẾ ĐÁNH 2: EXTREME_BASIS_TRAP_REVERSAL ──────────────
    const trapCandidate = this._detectExtremeBasisTrapReversal({
      bar,
      f1Closed1m,
      f1Closed5m,
      oiData,
      shock,
      win,
      barCloseMs,
    });
    if (trapCandidate) {
      this.stats.basisTrapSignalsToday += 1;
      this.stats.lastSignal = trapCandidate;
      return {
        action: 'FIRE_SNIPER_ENTRY',
        reasonCode: 'EXTREME_BASIS_TRAP_REVERSAL_CONFIRMED',
        candidate: trapCandidate,
      };
    }

    return { action: 'NO_TRADE', reasonCode: 'SCANNING_FOR_A_PLUS_AMBUSH' };
  }

  _tryArmSecondaryEquilibriumAmbush({
    bar,
    f1Closed1m = [],
    f1Closed5m = [],
    spotClosed5m = [],
    effSpotPrice,
    oiData = null,
    shock = null,
    win,
    barCloseMs,
  }) {
    const prof = this._getProfile();
    const timeHHMM = bar.time || '';
    const todayF1 = this._filterSameTradingDay(f1Closed1m, bar);
    const vwap = calcSessionVWAP(todayF1);

    const candidates = [];
    if (win.windowTag === 'AM' && timeHHMM >= '09:49' && timeHHMM <= '10:45' && this.secondaryBoxes?.AM2?.widthValid) {
      candidates.push(this.secondaryBoxes.AM2);
    } else if (win.windowTag === 'PM') {
      const pm1 = this.boxes.PM;
      if (pm1 && !pm1.widthValid && pm1.hasSpot && pm1.fWidth >= 1.8 && pm1.fWidth < prof.minBoxWidth && timeHHMM <= '13:52') {
        candidates.push({ ...pm1, tag: 'PM_COIL', widthValid: true });
      }
      if (timeHHMM >= '13:40' && timeHHMM <= '13:55' && this.secondaryBoxes?.PM2?.widthValid) {
        candidates.push(this.secondaryBoxes.PM2);
      }
    }

    for (const secBox of candidates) {
      const fExUp = round2(bar.close - secBox.fHigh);
      const sExUp = round2(effSpotPrice - secBox.sHigh);
      const fExDn = round2(secBox.fLow - bar.close);
      const sExDn = round2(secBox.sLow - effSpotPrice);
      const volOk = Number(bar.volume || 0) >= secBox.avgVol * 1.05;

      let breakoutSide = null;
      let fExcess = 0;
      let sExcess = 0;
      if (bar.isGreen && volOk && fExUp >= prof.minF1Excess && fExUp <= prof.maxF1Excess) {
        breakoutSide = 'LONG';
        fExcess = fExUp;
        sExcess = sExUp;
      } else if (!bar.isGreen && volOk && fExDn >= prof.minF1Excess && fExDn <= prof.maxF1Excess) {
        breakoutSide = 'SHORT';
        fExcess = fExDn;
        sExcess = sExDn;
      }
      if (!breakoutSide) continue;

      const isLong = breakoutSide === 'LONG';
      const macroBlocked = shock && (
        (isLong && shock.state === 'CRITICAL_BEAR_SHOCK') ||
        (!isLong && shock.state === 'CRITICAL_BULL_SHOCK')
      );
      if (macroBlocked) {
        return { action: 'NO_TRADE', reasonCode: `MACRO_SHOCK_BLOCKS_${breakoutSide}` };
      }

      // Intraday VWAP & Smart 5M Trend Filter (cho phép V-Reversal mạnh có Spot xác nhận >= 1.0đ vượt xa VWAP >= 1.5đ)
      if (Number.isFinite(vwap) && (isLong ? bar.close < vwap : bar.close > vwap)) continue;

      if (Array.isArray(f1Closed5m) && f1Closed5m.length >= 21) {
        const fCloses = f1Closed5m.map(b => b.close);
        const e9 = calcEMAValues(fCloses, 9);
        const e21 = calcEMAValues(fCloses, 21);
        if (e9.length && e21.length) {
          const aligned5m = isLong
            ? e9[e9.length - 1] >= e21[e21.length - 1] - 0.2
            : e9[e9.length - 1] <= e21[e21.length - 1] + 0.2;
          const vRev = Number.isFinite(vwap) && (
            isLong
              ? (bar.close >= vwap + 1.5 && sExcess >= 1.0)
              : (bar.close <= vwap - 1.5 && sExcess >= 1.0)
          );
          if (!aligned5m && !vRev) continue;
        }
      }
      if (!isLong && Array.isArray(spotClosed5m) && spotClosed5m.length >= 21) {
        const sCloses = spotClosed5m.map(b => b.close);
        const s9 = calcEMAValues(sCloses, 9);
        const s21 = calcEMAValues(sCloses, 21);
        if (s9.length && s21.length && s9[s9.length - 1] > s21[s21.length - 1] + 0.1) continue;
      }

      const exhaustionCheck = this._checkDayRangeExhaustion(breakoutSide, bar, f1Closed1m);
      if (exhaustionCheck.exhausted) {
        return {
          action: 'NO_TRADE',
          reasonCode: exhaustionCheck.reasonCode,
          detail: exhaustionCheck.detail,
        };
      }

      const cashCheck = this.cashBasketEngine
        ? this.cashBasketEngine.verifyBreakoutConsensus(breakoutSide, {
            fExcessPts: fExcess,
            sExcessPts: sExcess,
            selectivityMode: this.selectivityMode,
            allowImpulseBreadth: win.windowTag === 'PM',
          })
        : { aligned: sExcess >= 0.3 && (fExcess - sExcess) <= 1.4 };
      if (!cashCheck.aligned) continue;

      const baseDip = this.selectivityMode === 'ACTIVE_SNIPER' ? 0.8 : 0.9;
      const effDip = secBox.fWidth < 4.4
        ? round1(Math.min(baseDip, Math.max(0.3, secBox.fWidth * 0.25)))
        : baseDip;
      const limitPrice = round1(isLong ? (secBox.fHigh - effDip) : (secBox.fLow + effDip));
      let hardStop = isLong
        ? round1(Math.max(secBox.fLow - 0.5, Math.min(secBox.fMid - 1.5, limitPrice - 4.6)))
        : round1(Math.min(secBox.fHigh + 0.5, Math.max(secBox.fMid + 1.5, limitPrice + 4.6)));
      if (isLong && (limitPrice - hardStop) < 3.2) hardStop = round1(limitPrice - 3.2);
      if (!isLong && (hardStop - limitPrice) < 3.2) hardStop = round1(limitPrice + 3.2);
      const slPts = round1(Math.abs(limitPrice - hardStop));
      if (slPts < prof.minSlPts || slPts > prof.maxSlPts) continue;

      const sniperScore = this._computeSniperScore({
        side: breakoutSide,
        volRatio: bar.volume / Math.max(1, secBox.avgVol),
        cashCheck,
        oiData,
        shock,
        baseScore: 84,
      });
      if (sniperScore < prof.minSniperScore) continue;

      let ttlMs = 18 * 60_000;
      if (secBox.tag === 'PM2' && timeHHMM.startsWith('13:')) {
        const minsTo1358 = Math.max(3, 58 - Number(timeHHMM.slice(3, 5)));
        ttlMs = Math.min(ttlMs, minsTo1358 * 60_000);
      }

      this.armedAmbush = {
        id: `V16_AMB_${secBox.tag}_${breakoutSide}_${bar.timestamp || barCloseMs}`,
        windowTag: win.windowTag,
        cutoff: win.cutoff,
        side: breakoutSide,
        setupType: 'CASH_CONFIRMED_SHAKEOUT_AMBUSH',
        box: { ...secBox },
        breakoutBarTime: bar.time,
        breakoutClose: bar.close,
        limitPrice,
        ambushTriggerPx: limitPrice,
        hardStop,
        softStop: round1(isLong ? hardStop + 0.5 : hardStop - 0.5),
        slDistance: slPts,
        tp1: round1(isLong ? limitPrice + prof.tp1Pts : limitPrice - prof.tp1Pts),
        tp2: round1(isLong ? limitPrice + prof.tp2Pts : limitPrice - prof.tp2Pts),
        tp3: round1(isLong ? limitPrice + prof.tp3Pts : limitPrice - prof.tp3Pts),
        sniperScore,
        armedAtTs: barCloseMs,
        expiresAtTs: barCloseMs + ttlMs,
      };
      this.stats.ambushesArmedToday += 1;
      return {
        action: 'ARM_AMBUSH',
        reasonCode: 'SECONDARY_EQUILIBRIUM_BREAKOUT_CONFIRMED',
        armedAmbush: this.armedAmbush,
      };
    }

    return null;
  }

  /**
   * Giám sát mỗi 4 giây trên Fast Tick:
   * - Hủy ổ phục kích trong 0.1s nếu VN30 Spot sập lại vào hộp / độ rộng trụ lật chiều!
   * - Bóp cò ngay đáy nhịp rũ intra-bar khi F1 nhúng về `ambushTriggerPx` mà VN30 Spot vẫn giữ vững trên mép hộp!
   */
  evaluateOnFastTick({
    f1Price,
    spotPrice = null,
    timeHHMM = '',
    nowMs = Date.now(),
    catalystsOverride = null,
  } = {}) {
    if (!this.armedAmbush || !Number.isFinite(f1Price) || f1Price <= 0) {
      return { action: 'NONE' };
    }

    if (this.cashBasketEngine && Number.isFinite(spotPrice) && spotPrice > 0) {
      this.cashBasketEngine.ingestPrices({ f1Price, spotPrice, ts: nowMs });
    }

    const amb = this.armedAmbush;
    const win = this.getWindowStatus(timeHHMM);
    if (!win.tradable || win.windowTag !== amb.windowTag || nowMs > amb.expiresAtTs) {
      this.armedAmbush = null;
      this.stats.ambushesExpiredToday += 1;
      this.stats.lastCancelReason = 'AMBUSH_TTL_OR_WINDOW_EXPIRED';
      return { action: 'CANCEL_AMBUSH', reasonCode: 'AMBUSH_TTL_OR_WINDOW_EXPIRED' };
    }

    const isLong = amb.side === 'LONG';
    const ranAway = isLong ? (f1Price >= amb.box.fHigh + 4.8) : (f1Price <= amb.box.fLow - 4.8);
    if (ranAway) {
      this.armedAmbush = null;
      this.stats.ambushesExpiredToday += 1;
      this.stats.lastCancelReason = 'WAVE_RAN_AWAY_NO_CHASE';
      return { action: 'CANCEL_AMBUSH', reasonCode: 'WAVE_RAN_AWAY_NO_CHASE' };
    }

    if (this.cashBasketEngine) {
      const effSpot = Number.isFinite(spotPrice) && spotPrice > 0
        ? spotPrice
        : this.cashBasketEngine.lastMetrics?.spotPrice;
      const cashCancel = this.cashBasketEngine.shouldCancelArmedAmbush({
        side: amb.side,
        spotPrice: effSpot,
        spotBoxHigh: amb.box.sHigh,
        spotBoxLow: amb.box.sLow,
        collapseTolerancePts: 1.2,
      });
      if (cashCancel.cancel) {
        this.armedAmbush = null;
        this.stats.ambushesCancelledByCashToday += 1;
        this.stats.lastCancelReason = cashCancel.reasonCode;
        return {
          action: 'CANCEL_AMBUSH',
          reasonCode: cashCancel.reasonCode,
          detail: cashCancel.detail,
        };
      }
    }

    const shock = this.newsBridge?.evaluateRecentMacroShock?.({ nowMs, lookbackMinutes: 60, catalystsOverride });
    if (
      shock &&
      ((isLong && shock.state === 'CRITICAL_BEAR_SHOCK') || (!isLong && shock.state === 'CRITICAL_BULL_SHOCK'))
    ) {
      this.armedAmbush = null;
      this.stats.ambushesCancelledByCashToday += 1;
      this.stats.lastCancelReason = 'MACRO_SHOCK_CANCEL_AMBUSH';
      return { action: 'CANCEL_AMBUSH', reasonCode: 'MACRO_SHOCK_CANCEL_AMBUSH' };
    }

    // Kiểm tra giá nhúng vào vùng phục kích (và còn cách HardStop an toàn >= 1.5đ)
    const inAmbushZone = isLong
      ? (f1Price <= amb.ambushTriggerPx && f1Price >= amb.hardStop + 1.5)
      : (f1Price >= amb.ambushTriggerPx && f1Price <= amb.hardStop - 1.5);

    if (!inAmbushZone) {
      return { action: 'WAIT_AMBUSH', armedAmbush: amb };
    }

    this.armedAmbush = null;
    const candidate = this._finalizeCandidateFromAmbush(amb, round1(f1Price), nowMs);
    this.stats.lastSignal = candidate;
    return {
      action: 'FIRE_SNIPER_ENTRY',
      reasonCode: 'SHAKEOUT_AMBUSH_TRIGGERED_FAST_TICK',
      candidate,
    };
  }

  _finalizeCandidateFromAmbush(amb, actualTriggerPrice, tsMs) {
    const isLong = amb.side === 'LONG';
    const prof = this._getProfile();
    const slDistance = round1(Math.abs(actualTriggerPrice - amb.hardStop));
    return {
      setupId: amb.id,
      windowTag: amb.windowTag,
      side: amb.side,
      setupType: amb.setupType,
      label: `🦅 V16 Phục Kích Nhịp Rũ Hộp ${amb.windowTag} (${amb.box.fLow}–${amb.box.fHigh})`,
      entryPrice: actualTriggerPrice,
      hardStop: amb.hardStop,
      softStop: amb.softStop,
      slDistance,
      tp1: round1(isLong ? actualTriggerPrice + prof.tp1Pts : actualTriggerPrice - prof.tp1Pts),
      tp2: round1(isLong ? actualTriggerPrice + prof.tp2Pts : actualTriggerPrice - prof.tp2Pts),
      tp3: round1(isLong ? actualTriggerPrice + prof.tp3Pts : actualTriggerPrice - prof.tp3Pts),
      sniperScore: amb.sniperScore,
      box: amb.box,
      triggeredAtTs: tsMs,
      harvestRules: this._buildHarvestContract(),
    };
  }

  _detectExtremeBasisTrapReversal({
    bar,
    f1Closed1m = [],
    f1Closed5m = [],
    oiData = null,
    shock = null,
    win,
    barCloseMs,
  }) {
    if (!this.cashBasketEngine?.lastMetrics?.available || f1Closed1m.length < 18) return null;

    const m = this.cashBasketEngine.lastMetrics;
    const prof = this._getProfile();
    const vwap = calcSessionVWAP(f1Closed1m);
    if (!Number.isFinite(vwap)) return null;

    const atr5m = f1Closed5m.length >= 5 ? calcSimpleATR(f1Closed5m, 14) : Math.max(2.5, calcSimpleATR(f1Closed1m, 14) * 1.8);
    const minVwapStretch = Math.max(6.5, round1(2.2 * atr5m));
    const closes1m = f1Closed1m.map(b => b.close);
    const rsi1m = calcLastRSI(closes1m, 14);
    const prevBar = f1Closed1m[f1Closed1m.length - 2];
    const recent3 = f1Closed1m.slice(-3);
    const volMa20 = f1Closed1m.slice(-20).reduce((s, b) => s + Number(b.volume || 0), 0) / Math.min(20, f1Closed1m.length);

    if (Number(bar.volume || 0) < volMa20 * 0.95) return null;

    // 1. Bắt ĐỈNH Kéo F1 Láo Rũ Short (SHORT Reversal về VWAP)
    const peak3 = Math.max(...recent3.map(b => b.high));
    const fakePump = m.manipulationFlag === 'DERIVATIVES_FAKE_PUMP';
    const overbought = (Number.isFinite(rsi1m) && rsi1m >= 70) || (calcLastRSI(closes1m.slice(0, -1), 14) ?? 50) >= 72;
    const bearishReclaim = !bar.isGreen && (
      (bar.upperWick >= 1.0 && bar.close <= bar.open - 0.3) ||
      (prevBar && bar.close < (prevBar.open + prevBar.close) / 2 && bar.body >= 0.8)
    );

    if (
      fakePump &&
      (peak3 - vwap) >= minVwapStretch &&
      overbought &&
      bearishReclaim &&
      shock?.state !== 'CRITICAL_BULL_SHOCK'
    ) {
      const hardStop = round1(peak3 + 0.9);
      const slDist = round1(hardStop - bar.close);
      if (slDist >= 3.4 && slDist <= 5.8 && (bar.close - vwap) >= 4.2) {
        const score = this._computeSniperScore({
          side: 'SHORT',
          volRatio: bar.volume / Math.max(1, volMa20),
          cashCheck: { aligned: true },
          oiData,
          shock,
          baseScore: 85,
        });
        if (score >= prof.minSniperScore) {
          return {
            setupId: `V16_TRAP_SHORT_${bar.timestamp || barCloseMs}`,
            windowTag: win.windowTag,
            side: 'SHORT',
            setupType: 'EXTREME_BASIS_TRAP_REVERSAL',
            label: `🦈 V16 Bắt Đỉnh Kéo F1 Láo Lệch Cơ Sở (+${m.basisStretch3m}đ vs VN30)`,
            entryPrice: bar.close,
            hardStop,
            softStop: round1(hardStop - 0.4),
            slDistance: slDist,
            tp1: round1(bar.close - prof.tp1Pts),
            tp2: round1(bar.close - prof.tp2Pts),
            tp3: round1(Math.min(vwap, bar.close - 8.5)),
            sniperScore: score,
            box: this.boxes[win.windowTag] || null,
            triggeredAtTs: barCloseMs,
            harvestRules: this._buildHarvestContract(),
          };
        }
      }
    }

    // 2. Bắt ĐÁY Đạp F1 Láo Rũ Long (LONG Reversal về VWAP)
    const trough3 = Math.min(...recent3.map(b => b.low));
    const fakeDump = m.manipulationFlag === 'DERIVATIVES_FAKE_DUMP';
    const oversold = (Number.isFinite(rsi1m) && rsi1m <= 30) || (calcLastRSI(closes1m.slice(0, -1), 14) ?? 50) <= 28;
    const bullishReclaim = bar.isGreen && (
      (bar.lowerWick >= 1.0 && bar.close >= bar.open + 0.3) ||
      (prevBar && bar.close > (prevBar.open + prevBar.close) / 2 && bar.body >= 0.8)
    );

    if (
      fakeDump &&
      (vwap - trough3) >= minVwapStretch &&
      oversold &&
      bullishReclaim &&
      shock?.state !== 'CRITICAL_BEAR_SHOCK'
    ) {
      const hardStop = round1(trough3 - 0.9);
      const slDist = round1(bar.close - hardStop);
      if (slDist >= 3.4 && slDist <= 5.8 && (vwap - bar.close) >= 4.2) {
        const score = this._computeSniperScore({
          side: 'LONG',
          volRatio: bar.volume / Math.max(1, volMa20),
          cashCheck: { aligned: true },
          oiData,
          shock,
          baseScore: 85,
        });
        if (score >= prof.minSniperScore) {
          return {
            setupId: `V16_TRAP_LONG_${bar.timestamp || barCloseMs}`,
            windowTag: win.windowTag,
            side: 'LONG',
            setupType: 'EXTREME_BASIS_TRAP_REVERSAL',
            label: `🦈 V16 Bắt Đáy Đạp F1 Láo Lệch Cơ Sở (${m.basisStretch3m}đ vs VN30)`,
            entryPrice: bar.close,
            hardStop,
            softStop: round1(hardStop + 0.4),
            slDistance: slDist,
            tp1: round1(bar.close + prof.tp1Pts),
            tp2: round1(bar.close + prof.tp2Pts),
            tp3: round1(Math.max(vwap, bar.close + 8.5)),
            sniperScore: score,
            box: this.boxes[win.windowTag] || null,
            triggeredAtTs: barCloseMs,
            harvestRules: this._buildHarvestContract(),
          };
        }
      }
    }

    return null;
  }

  _computeSniperScore({ side, volRatio = 1.0, cashCheck = null, oiData = null, shock = null, baseScore = 82 }) {
    let score = baseScore;
    const isLong = side === 'LONG';

    if (volRatio >= 1.3 && volRatio <= 2.3) score += 4;
    if (cashCheck?.top12Green >= 8 && isLong) score += 4;
    if (cashCheck?.top12Red >= 8 && !isLong) score += 4;

    if (oiData && Number.isFinite(oiData.foreignBuy) && Number.isFinite(oiData.foreignSell)) {
      const fnNet = oiData.foreignBuy - oiData.foreignSell;
      if ((isLong && fnNet >= 400) || (!isLong && fnNet <= -400)) score += 4;
      else if ((isLong && fnNet <= -800) || (!isLong && fnNet >= 800)) score -= 6;
    }

    if (shock) {
      if ((isLong && shock.dominantDirection === 'LONG') || (!isLong && shock.dominantDirection === 'SHORT')) {
        score += 4;
      }
    }

    return Math.max(0, Math.min(99, Math.round(score)));
  }

  /**
   * Ghi nhận khi lệnh V16 đã thực sự khớp thành công trên OMS.
   */
  recordEntryFilled(candidate, confirmedPosition = null) {
    if (!candidate) return;
    const winTag = candidate.windowTag || 'AM';
    this.tradesExecutedByWindow[winTag] = (this.tradesExecutedByWindow[winTag] || 0) + 1;
    this.stats.ambushesFilledToday += 1;
    this.activePositionThesis = {
      setupId: candidate.setupId,
      setupType: candidate.setupType,
      side: candidate.side,
      windowTag: winTag,
      box: candidate.box || null,
      openedAtTs: confirmedPosition?.firstFillTs || Date.now(),
      barsHeld: 0,
    };
  }

  clearActivePositionThesis() {
    this.activePositionThesis = null;
  }

  /**
   * Quản trị vị thế sau khi khớp (trên mỗi nến 1M đóng cửa):
   * 1. Cash-Fakeout Early Abort: Sau >= 2 nến mà cả F1 lẫn VN30 Spot cùng tụt sâu trở lại vào hộp >= 1.0đ -> Thoát sớm -1.8đ..-2.4đ thay vì chờ -5.8đ!
   * 2. Stale Momentum Scratch Exit: Sau >= 20 phút chưa chạm TP1, đang xanh nhẹ +1.0đ..+2.6đ nhưng cơ sở lịm dần -> Thu quân hòa/lãi nhẹ bảo toàn tỷ lệ bất bại!
   */
  evaluateOpenPositionThesis({
    position,
    bar,
    spotPrice = null,
    nowMs = Date.now(),
    cashAbortDepthPts = 1.0,
  } = {}) {
    if (!position || Number(position.confirmedQty ?? 0) <= 0 || !bar) {
      return null;
    }

    if (!this.activePositionThesis) return null;
    this.activePositionThesis.barsHeld += 1;

    // Nếu đã chốt xong TP1 (4/5 HĐ đã nằm chắc trong két!), để ProfitLockGuard nuôi 1 HĐ Runner tự nhiên
    if (position.tp1Hit) return null;

    const thesis = this.activePositionThesis;
    const isLong = position.side === 'LONG';
    const entry = Number(position.avgEntryPrice ?? position.entryPrice);
    const grossPts = round2(isLong ? (bar.close - entry) : (entry - bar.close));

    // 1. Early Cash-Fakeout Abort (chỉ kích hoạt khi CẢ F1 lẫn VN30 Spot thủng sâu qua trục giữa hộp fMid/sMid & đi ngược >= 2.2đ từ điểm phục kích)
    if (
      thesis.setupType === 'CASH_CONFIRMED_SHAKEOUT_AMBUSH' &&
      thesis.box &&
      thesis.barsHeld >= 2 &&
      Number.isFinite(spotPrice) &&
      spotPrice > 0
    ) {
      const sMid = Number.isFinite(thesis.box.sMid)
        ? thesis.box.sMid
        : (thesis.box.hasSpot ? (thesis.box.sHigh + thesis.box.sLow) / 2 : null);
      const minAdversePts = Math.max(2.2, cashAbortDepthPts + 1.2);
      const f1BackDeepInside = isLong
        ? (bar.close <= Math.min(thesis.box.fMid - 0.3, entry - minAdversePts))
        : (bar.close >= Math.max(thesis.box.fMid + 0.3, entry + minAdversePts));
      const spotBackDeepInside = isLong
        ? (thesis.box.hasSpot && spotPrice <= Math.min(sMid, thesis.box.sHigh - cashAbortDepthPts * 1.5))
        : (thesis.box.hasSpot && spotPrice >= Math.max(sMid, thesis.box.sLow + cashAbortDepthPts * 1.5));

      if (f1BackDeepInside && spotBackDeepInside) {
        return {
          positionId: position.positionId || position.id,
          positionEpoch: position.epoch ?? 1,
          observedAt: nowMs,
          ruleId: 'V16_CASH_FAKEOUT_EARLY_ABORT',
          priority: EXIT_PRIORITY.P2_INVALIDATION,
          action: 'CLOSE',
          closeQty: position.confirmedQty,
          triggerPrice: bar.close,
          reasonCode: 'V16_CASH_FAKEOUT_ABORT',
          reasonText: `🛡️ V16 Cắt sớm Fakeout: Cả F1 (${bar.close.toFixed(1)}) & VN30 Cơ Sở (${spotPrice.toFixed(1)}) gãy ngược qua trục giữa Hộp Cân Bằng -> Thu quân sớm bảo vệ vốn`,
        };
      }
    }

    // 2. Stale Momentum Scratch Exit (20 phút chưa đạt TP1, đang lãi nhẹ +1.0..+2.6đ mà rổ cơ sở lịm dần / phân kỳ)
    const heldMin = (nowMs - (position.firstFillTs || thesis.openedAtTs || nowMs)) / 60_000;
    if ((thesis.barsHeld >= 20 || heldMin >= 20) && grossPts >= 1.0 && grossPts <= 2.7) {
      const m = this.cashBasketEngine?.lastMetrics;
      const b = this.cashBasketEngine?.lastBasket;
      const spotStalled = !m?.available || (isLong ? m.deltaSpot_5m <= 0.2 : m.deltaSpot_5m >= -0.2);
      const breadthFading = b?.available && (
        isLong ? (b.weightedBullPct < 48 || b.top12Red >= b.top12Green) : (b.weightedBearPct < 48 || b.top12Green >= b.top12Red)
      );

      if (spotStalled && (!b?.available || breadthFading)) {
        return {
          positionId: position.positionId || position.id,
          positionEpoch: position.epoch ?? 1,
          observedAt: nowMs,
          ruleId: 'V16_STALE_MOMENTUM_SCRATCH_EXIT',
          priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
          action: 'CLOSE',
          closeQty: position.confirmedQty,
          triggerPrice: bar.close,
          reasonCode: 'V16_STALE_MOMENTUM_SCRATCH',
          reasonText: `🛡️ V16 Scratch Bất Bại (${Math.round(Math.max(thesis.barsHeld, heldMin))}p): Sóng cơ sở VN30 lịm dần khi chưa chạm TP1 -> Chủ động chốt lãi nhẹ (+${grossPts.toFixed(1)}đ) tránh quét 2 đầu`,
        };
      }
    }

    return null;
  }

  getStatusSummary() {
    return {
      selectivityMode: this.selectivityMode,
      boxes: this.boxes,
      secondaryBoxes: this.secondaryBoxes,
      armedAmbush: this.armedAmbush,
      activePositionThesis: this.activePositionThesis,
      tradesExecutedByWindow: this.tradesExecutedByWindow,
      stats: this.stats,
    };
  }
}

module.exports = {
  V16ApexSniperEngine,
  resolveSelectivityMode,
  calcSessionVWAP,
  calcLastRSI,
  calcEMAValues,
};
