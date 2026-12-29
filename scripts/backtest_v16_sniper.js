#!/usr/bin/env node
/**
 * V16 APEX SNIPER — Multi-Market Causal Backtest & Ablation Verifier
 * ═════════════════════════════════════════════════════════════════════════════
 * Kiểm định thực chiến module production `src/derivatives/v16/*` + `ProfitLockGuard`
 * trên bộ dữ liệu đa thị trường đồng bộ từng phút (VN30F1M 1M/5M + VN30 Spot 1M/5M + Top-12 Trụ VN30 1M):
 *  - Zero Look-Ahead (kèm kiểm định tự động đột biến dữ liệu tương lai -> kết quả quá khứ bất biến 100%).
 *  - Ma sát thực chiến khắc nghiệt: 0.70đ phí + trượt giá khớp lệnh / HĐ, cộng thêm 0.40đ phạt trượt SL,
 *    và quy tắc SL-first (nếu trong cùng 1 nến 1M chạm cả SL lẫn TP hoặc vừa khớp phục kích vừa xuyên SL -> tính THUA SL!).
 *  - So sánh trực diện:
 *      (A0) Ablation Mù Cơ Sở (chỉ nhìn F1, tắt lọc rổ trụ Top-12 & tắt Live Cash-Hold Cancel)
 *      (V16-1C) V16 APEX_SNIPER chuẩn cho tài khoản 1 HĐ
 *      (V16-5C) V16 APEX_SNIPER chuẩn 5 HĐ — Thu hoạch bất đối xứng 4+1 (Chốt 4 HĐ @ TP1 +4.0đ, nuôi 1 HĐ Runner)
 *      (V16-ACTIVE) V16 ACTIVE_SNIPER 5 HĐ — Chế độ tần suất cao hơn để đối chiếu
 *
 * Chạy:
 *   npm run backtest:v16
 *   npm run backtest:v16 -- --cache /duong/dan/market_cache_90d.json
 */

'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const axios = require('axios');

const {
  CashBasketBasisEngine,
  NewsMacroShockBridge,
  V16ApexSniperEngine,
} = require('../src/derivatives/v16');
const { TOP12_HEAVY_VN30 } = require('../src/derivatives/v16/cashBasketBasisEngine');
const ProfitLockGuard = require('../src/entrade/profitLockGuard');

const DEFAULT_CACHE_PATH = path.join(__dirname, '../data/v16_market_cache.json');
const ROUND_TURN_COST_PTS = 0.70;
const ADVERSE_SL_SLIP_PTS = 0.40;

function parseArgs(argv) {
  const opts = {
    cachePath: null,
    saveCachePath: null,
    days: 90,
    lunchMode: 'PROTECTED_RUNNER_ONLY',
    verboseTrades: true,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--cache' && argv[i + 1]) opts.cachePath = path.resolve(argv[++i]);
    else if (a === '--save-cache' && argv[i + 1]) opts.saveCachePath = path.resolve(argv[++i]);
    else if (a === '--days' && argv[i + 1]) opts.days = Math.max(15, Number(argv[++i]) || 90);
    else if (a === '--lunch-close') opts.lunchMode = 'CLOSE_ALL_1123';
    else if (a === '--quiet') opts.verboseTrades = false;
  }
  return opts;
}

async function fetchHistoryChart(symbol, resolution, days) {
  const now = Math.floor(Date.now() / 1000);
  const from = now - days * 86400;
  const endpoints = [
    `https://dchart-api.vndirect.com.vn/dchart/history?symbol=${encodeURIComponent(symbol)}&resolution=${resolution}&from=${from}&to=${now}`,
    `https://histdatafeed.vps.com.vn/tradingview/history?symbol=${encodeURIComponent(symbol)}&resolution=${resolution}&from=${from}&to=${now}`,
    `https://services.entrade.com.vn/chart-api/v2/bars-long-term?symbol=${encodeURIComponent(symbol)}&type=${symbol.startsWith('VN30F') ? 'derivative' : 'stock'}&resolution=${resolution}&from=${from}&to=${now}`,
  ];
  for (const url of endpoints) {
    try {
      const res = await axios.get(url, { timeout: 12_000 });
      if (res.data && Array.isArray(res.data.t) && res.data.t.length > 0) {
        return res.data;
      }
    } catch (_) { /* try next mirror */ }
  }
  return null;
}

async function loadMultiMarketDataset(opts) {
  const candidatePaths = [
    opts.cachePath,
    process.env.V16_MARKET_CACHE_PATH ? path.resolve(process.env.V16_MARKET_CACHE_PATH) : null,
    DEFAULT_CACHE_PATH,
  ].filter(Boolean);

  for (const p of candidatePaths) {
    if (fs.existsSync(p)) {
      return { source: `cache:${p}`, raw: JSON.parse(fs.readFileSync(p, 'utf8')) };
    }
  }

  console.log(`🌐 Không tìm thấy file cache cục bộ -> Đang tải dữ liệu lịch sử ${opts.days} ngày (F1 + VN30 + 12 trụ VN30)...`);
  const [f1_1m, vn30_1m, f1_5m, vn30_5m] = await Promise.all([
    fetchHistoryChart('VN30F1M', '1', opts.days),
    fetchHistoryChart('VN30', '1', opts.days),
    fetchHistoryChart('VN30F1M', '5', opts.days + 25),
    fetchHistoryChart('VN30', '5', opts.days + 25),
  ]);

  if (!f1_1m || !vn30_1m) {
    return { source: null, raw: null };
  }

  const pillars1m = {};
  for (const sym of TOP12_HEAVY_VN30) {
    const pData = await fetchHistoryChart(sym, '1', Math.min(opts.days, 65));
    if (pData) pillars1m[sym] = pData;
  }

  const dataset = { f1_1m, vn30_1m, f1_5m: f1_5m || { t: [], c: [] }, vn30_5m: vn30_5m || { t: [], c: [] }, pillars1m };
  if (opts.saveCachePath) {
    fs.mkdirSync(path.dirname(opts.saveCachePath), { recursive: true });
    fs.writeFileSync(opts.saveCachePath, JSON.stringify(dataset));
    console.log(`💾 Đã lưu cache đa thị trường vào: ${opts.saveCachePath}`);
  }
  return { source: 'live-api', raw: dataset };
}

function parseBarsFast(raw) {
  if (!raw || !Array.isArray(raw.t) || !Array.isArray(raw.c) || raw.c.length === 0) return [];
  const out = [];
  for (let i = 0; i < raw.t.length; i++) {
    const ts = Number(raw.t[i]);
    const o = Number(raw.o?.[i]);
    const rawH = Number(raw.h?.[i]);
    const rawL = Number(raw.l?.[i]);
    const c = Number(raw.c?.[i]);
    const v = Number(raw.v?.[i] || 0);
    if (!Number.isFinite(ts) || !Number.isFinite(c) || c <= 0) continue;

    const high = Math.max(rawH, o, c);
    const low = Math.min(rawL, o, c);
    // UTC+7 (Asia/Ho_Chi_Minh không có DST)
    const iso = new Date((ts + 7 * 3600) * 1000).toISOString();
    out.push({
      timestamp: ts,
      date: iso.slice(0, 10),
      time: iso.slice(11, 16),
      open: o,
      high,
      low,
      close: c,
      volume: v,
      isGreen: c >= o,
      body: Number(Math.abs(c - o).toFixed(2)),
      upperWick: Number((high - Math.max(o, c)).toFixed(2)),
      lowerWick: Number((Math.min(o, c) - low).toFixed(2)),
    });
  }
  return out;
}

function groupByDate(bars) {
  const m = new Map();
  for (const b of bars) {
    if (!m.has(b.date)) m.set(b.date, []);
    m.get(b.date).push(b);
  }
  return m;
}

function findClosedIdx(arr, intervalSec, closeTs) {
  if (!arr || arr.length === 0) return -1;
  let lo = 0;
  let hi = arr.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].timestamp + intervalSec <= closeTs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function buildPreparedMarket(raw) {
  const f1_1m = parseBarsFast(raw.f1_1m);
  const vn30_1m = parseBarsFast(raw.vn30_1m);
  const f1_5m = parseBarsFast(raw.f1_5m);
  const vn30_5m = parseBarsFast(raw.vn30_5m);
  const pillarByDate = {};
  let pillarCount = 0;

  for (const sym of TOP12_HEAVY_VN30) {
    const parsed = parseBarsFast(raw.pillars1m?.[sym]);
    if (parsed.length > 0) pillarCount += 1;
    pillarByDate[sym] = groupByDate(parsed);
  }

  const f1ByDate = groupByDate(f1_1m);
  const spotByDate = groupByDate(vn30_1m);

  // Lọc các phiên giao dịch đầy đủ (>= 120 nến 1M F1 & có dữ liệu VN30 Spot; nếu có rổ trụ 1M thì ưu tiên khung có rổ trụ đồng bộ)
  const allValidDates = Array.from(f1ByDate.keys())
    .filter(d => f1ByDate.get(d).length >= 120 && (spotByDate.get(d)?.length || 0) >= 90)
    .sort();

  const datesWithPillars = allValidDates.filter(d => {
    let avail = 0;
    for (const sym of TOP12_HEAVY_VN30) {
      if ((pillarByDate[sym]?.get(d)?.length || 0) >= 30) avail += 1;
    }
    return avail >= 8;
  });

  const activeDates = datesWithPillars.length >= 15 ? datesWithPillars : allValidDates;

  return {
    f1_1m,
    vn30_1m,
    f1_5m,
    vn30_5m,
    f1ByDate,
    spotByDate,
    pillarByDate,
    pillarCount,
    allValidDates,
    activeDates,
  };
}

function buildCausalCashBasketRaw(market, date, closeTs) {
  const rawList = [];
  for (const sym of TOP12_HEAVY_VN30) {
    const arr = market.pillarByDate[sym]?.get(date);
    if (!arr || arr.length === 0) continue;
    const idx = findClosedIdx(arr, 60, closeTs);
    if (idx < 0) continue;
    rawList.push({
      sym,
      r: arr[0].open,
      lastPrice: arr[idx].close,
    });
  }
  return rawList.length >= 8 ? { raw: rawList } : null;
}

/**
 * Chạy mô phỏng nhân quả 100% qua đúng các class production `V16ApexSniperEngine` + `ProfitLockGuard`.
 */
function simulateV16Dataset(market, cfg = {}) {
  const {
    selectivityMode = 'APEX_SNIPER',
    contracts = 5,
    useCashBasket = true,
    useLiveCashCancel = true,
    lunchMode = 'PROTECTED_RUNNER_ONLY',
    dates = market.activeDates,
  } = cfg;

  const splitIdx = Math.floor(dates.length / 2);
  const oosSet = new Set(dates.slice(splitIdx));
  const trades = [];

  for (const d of dates) {
    const fBars = market.f1ByDate.get(d) || [];
    const sBars = market.spotByDate.get(d) || [];
    if (fBars.length === 0 || sBars.length === 0) continue;

    const cashEngine = useCashBasket ? new CashBasketBasisEngine() : null;
    const newsBridge = new NewsMacroShockBridge({ lunchMode });
    const sniper = new V16ApexSniperEngine({
      selectivityMode,
      cashBasketEngine: cashEngine,
      newsBridge,
    });

    let openPos = null; // Trạng thái vị thế OMS mô phỏng
    let guard = null;

    const finalizeLeg = (pos, qty, exitPx, isStopLoss, reason, exitTime, exitTs) => {
      const isLong = pos.side === 'LONG';
      const grossPerC = isLong ? (exitPx - pos.avgEntryPrice) : (pos.avgEntryPrice - exitPx);
      const netPerC = grossPerC - ROUND_TURN_COST_PTS - (isStopLoss ? ADVERSE_SL_SLIP_PTS : 0);
      pos.bankedTotalNetPts += netPerC * qty;
      pos.legs.push({
        qty,
        exitPx: Number(exitPx.toFixed(2)),
        netPerC: Number(netPerC.toFixed(2)),
        totalLegNetPts: Number((netPerC * qty).toFixed(2)),
        reason,
        exitTime,
      });
      pos.confirmedQty -= qty;
      if (pos.confirmedQty <= 0) {
        const totalNetPts = Number(pos.bankedTotalNetPts.toFixed(2));
        const avgNetPtsPerContract = Number((totalNetPts / pos.initialQty).toFixed(2));
        trades.push({
          date: d,
          isOOS: oosSet.has(d),
          windowTag: pos.windowTag,
          setupType: pos.setupType,
          side: pos.side,
          entryTime: pos.entryTime,
          exitTime,
          entryTs: pos.entryTs,
          exitTs,
          entryPrice: pos.avgEntryPrice,
          initialHardStop: pos.initialHardStop,
          slDistance: pos.slDistance,
          initialQty: pos.initialQty,
          tp1Hit: pos.tp1Hit,
          tp2Hit: pos.tp2Hit,
          totalNetPts,
          avgNetPtsPerContract,
          exitReason: pos.legs.map(l => `${l.reason}(${l.qty})`).join('+'),
          legs: pos.legs,
        });
        sniper.clearActivePositionThesis();
        openPos = null;
        guard = null;
      }
    };

    for (let i = 0; i < fBars.length; i++) {
      const fb = fBars[i];
      const barOpenTs = fb.timestamp;
      const barCloseTs = fb.timestamp + 60;

      const sIdxClose = findClosedIdx(sBars, 60, barCloseTs);
      const sIdxPrev = findClosedIdx(sBars, 60, barOpenTs);
      const spotClosed1m = sIdxClose >= 0 ? sBars.slice(0, sIdxClose + 1) : [];
      const prevSpotPx = sIdxPrev >= 0 ? sBars[sIdxPrev].close : (spotClosed1m[spotClosed1m.length - 1]?.close ?? null);
      const curSpotPx = sIdxClose >= 0 ? sBars[sIdxClose].close : prevSpotPx;

      const f5Idx = findClosedIdx(market.f1_5m, 300, barCloseTs);
      const s5Idx = findClosedIdx(market.vn30_5m, 300, barCloseTs);
      const f1Closed5m = f5Idx >= 0 ? market.f1_5m.slice(Math.max(0, f5Idx - 50), f5Idx + 1) : [];
      const spotClosed5m = s5Idx >= 0 ? market.vn30_5m.slice(Math.max(0, s5Idx - 50), s5Idx + 1) : [];

      // ─── 1. NẾU ĐANG CÓ VỊ THẾ MỞ -> QUẢN TRỊ RỦI RO & THU HOẠCH 4+1 (SL-FIRST!) ───
      if (openPos) {
        if (cashEngine && useCashBasket) {
          const basketAtClose = buildCausalCashBasketRaw(market, d, barCloseTs);
          if (basketAtClose) cashEngine.ingestCashBasket(basketAtClose, barCloseTs * 1000);
          if (Number.isFinite(curSpotPx)) {
            cashEngine.ingestPrices({ f1Price: fb.close, spotPrice: curSpotPx, ts: barCloseTs * 1000 });
          }
        }
        sniper.updateEquilibriumBoxes(fBars.slice(0, i + 1), spotClosed1m, fb.time);

        const isLong = openPos.side === 'LONG';
        const hitHardStop = isLong ? (fb.low <= openPos.hardStop) : (fb.high >= openPos.hardStop);

        // Quy tắc SL-First khắc nghiệt: nếu trong nến 1M chạm HardStop hiện tại -> khớp SL trước tiên!
        if (hitHardStop) {
          const stopIsProfitLock = isLong
            ? (openPos.hardStop > openPos.avgEntryPrice)
            : (openPos.hardStop < openPos.avgEntryPrice);
          finalizeLeg(
            openPos,
            openPos.confirmedQty,
            openPos.hardStop,
            !stopIsProfitLock,
            openPos.tp1Hit ? (stopIsProfitLock ? 'RUNNER_LOCK_WIN' : 'RUNNER_GUARD_SL') : 'FULL_HARD_SL',
            fb.time,
            barCloseTs
          );
          continue;
        }

        // Xét thu hoạch đỉnh thuận lợi trong nến qua đúng ProfitLockGuard (TP1 -> TP2 -> TP3)
        const favPrice = isLong ? fb.high : fb.low;
        openPos.mfe = Math.max(openPos.mfe, isLong ? (favPrice - openPos.avgEntryPrice) : (openPos.avgEntryPrice - favPrice));

        // Cho phép tối đa 2 bước milestone trong 1 nến bùng nổ mạnh (VD: chạm TP1 rồi vọt luôn TP2/TP3)
        for (let step = 0; step < 3 && openPos; step++) {
          const prop = guard.proposePriceTick(favPrice, barCloseTs * 1000, openPos);
          if (!prop || prop.action === 'HOLD') break;

          if (prop.action === 'REDUCE') {
            const fillTpPx = prop.tpMilestone === 'TP1'
              ? openPos.tp1
              : (prop.tpMilestone === 'TP2' ? openPos.tp2 : favPrice);
            if (prop.tpMilestone === 'TP1') openPos.tp1Hit = true;
            if (prop.tpMilestone === 'TP2') openPos.tp2Hit = true;
            if (Number.isFinite(prop.newHardStop)) openPos.hardStop = prop.newHardStop;
            finalizeLeg(openPos, prop.closeQty, fillTpPx, false, prop.tpMilestone || 'PARTIAL_TP', fb.time, barCloseTs);
          } else if (prop.action === 'TIGHTEN_STOP') {
            if (prop.tpMilestone === 'TP1') openPos.tp1Hit = true;
            if (prop.tpMilestone === 'TP2') openPos.tp2Hit = true;
            if (Number.isFinite(prop.newHardStop)) {
              const improved = isLong ? prop.newHardStop > openPos.hardStop : prop.newHardStop < openPos.hardStop;
              if (improved) openPos.hardStop = prop.newHardStop;
              else break;
            } else {
              break;
            }
          } else if (prop.action === 'CLOSE') {
            const fillClosePx = prop.reasonCode === 'TP3_TARGET_HIT' && Number.isFinite(openPos.tp3)
              ? openPos.tp3
              : fb.close;
            finalizeLeg(openPos, openPos.confirmedQty, fillClosePx, false, prop.reasonCode || 'TP3', fb.time, barCloseTs);
          } else {
            break;
          }
        }
        if (!openPos) continue;

        // Xét Lá chắn nghỉ trưa 11:23–11:29 (Pre-Lunch Shield)
        const lunchCheck = newsBridge.evaluatePreLunchShield({
          timeHHMM: fb.time,
          position: openPos,
          currentPrice: fb.close,
          nowMs: barCloseTs * 1000,
          catalystsOverride: [],
        });
        if (lunchCheck.action === 'CLOSE' && lunchCheck.proposal) {
          finalizeLeg(openPos, openPos.confirmedQty, fb.close, false, 'PRE_LUNCH_1123', fb.time, barCloseTs);
          continue;
        }
        if (lunchCheck.action === 'REDUCE' && lunchCheck.proposal) {
          if (Number.isFinite(lunchCheck.proposal.newHardStop)) {
            openPos.hardStop = lunchCheck.proposal.newHardStop;
          }
          finalizeLeg(openPos, lunchCheck.proposal.closeQty, fb.close, false, 'PRE_LUNCH_TRIM', fb.time, barCloseTs);
          if (!openPos) continue;
        }

        // Xét Luận điểm V16 sau đóng nến 1M (Early Cash-Fakeout Abort & 20m Stale Scratch)
        const thesisExit = sniper.evaluateOpenPositionThesis({
          position: openPos,
          bar: fb,
          spotPrice: curSpotPx,
          nowMs: barCloseTs * 1000,
        });
        if (thesisExit && thesisExit.action === 'CLOSE') {
          finalizeLeg(openPos, openPos.confirmedQty, fb.close, false, thesisExit.reasonCode, fb.time, barCloseTs);
          continue;
        }

        // Xét Cutoff cuối phiên chiều 14:25 (không ôm qua ATC / qua đêm)
        if (fb.time >= '14:25') {
          finalizeLeg(openPos, openPos.confirmedQty, fb.close, false, 'SESSION_CUTOFF_1425', fb.time, barCloseTs);
          continue;
        }
        continue;
      }

      // ─── 2. KHI CHƯA CÓ VỊ THẾ: XÉT Ổ PHỤC KÍCH ĐANG TREO HOẶC TÌM ĐIỂM GÀI MỚI ───
      if (sniper.armedAmbush) {
        const amb = sniper.armedAmbush;
        const isLong = amb.side === 'LONG';
        const win = sniper.getWindowStatus(fb.time);

        if (!win.tradable || win.windowTag !== amb.windowTag || (barCloseTs * 1000) > amb.expiresAtTs) {
          sniper.armedAmbush = null;
          continue;
        }
        if ((isLong && fb.high >= amb.box.fHigh + 4.8) || (!isLong && fb.low <= amb.box.fLow - 4.8)) {
          sniper.armedAmbush = null;
          continue;
        }

        // Kiểm tra Live Cash-Hold Cancel NHÂN QUẢ bằng trạng thái rổ cơ sở ĐÃ ĐÓNG TRƯỚC KHI NẾN i MỞ CỬA (`barOpenTs`)
        if (useLiveCashCancel && cashEngine) {
          const prevBasket = buildCausalCashBasketRaw(market, d, barOpenTs);
          if (prevBasket) cashEngine.ingestCashBasket(prevBasket, barOpenTs * 1000);
          const cashCancel = cashEngine.shouldCancelArmedAmbush({
            side: amb.side,
            spotPrice: prevSpotPx,
            spotBoxHigh: amb.box.sHigh,
            spotBoxLow: amb.box.sLow,
            collapseTolerancePts: 1.2,
          });
          if (cashCancel.cancel) {
            sniper.armedAmbush = null;
            continue;
          }
        }

        // Xét xem trong nến i giá F1 có nhúng chạm vùng phục kích `ambushTriggerPx` không
        if (sniper.armedAmbush) {
          const activeAmb = sniper.armedAmbush;
          const touched = isLong
            ? (fb.low <= activeAmb.ambushTriggerPx)
            : (fb.high >= activeAmb.ambushTriggerPx);

          if (touched) {
            // Giá khớp thực tế của Fast-Tick / Limit Trigger (nếu mở cửa gap vượt qua trigger thì lấy giá open)
            const triggerFillPx = Number((isLong
              ? Math.min(fb.open, activeAmb.ambushTriggerPx)
              : Math.max(fb.open, activeAmb.ambushTriggerPx)).toFixed(1));
            const cand = sniper._finalizeCandidateFromAmbush(activeAmb, triggerFillPx, barCloseTs * 1000);
            sniper.armedAmbush = null;
            sniper.recordEntryFilled(cand, { firstFillTs: barOpenTs * 1000 });

            openPos = {
              positionId: cand.setupId,
              epoch: 1,
              windowTag: cand.windowTag,
              setupType: cand.setupType,
              side: cand.side,
              avgEntryPrice: cand.entryPrice,
              hardStop: cand.hardStop,
              initialHardStop: cand.hardStop,
              slDistance: cand.slDistance,
              tp1: cand.tp1,
              tp2: cand.tp2,
              tp3: cand.tp3,
              initialQty: contracts,
              confirmedQty: contracts,
              tp1Hit: false,
              tp2Hit: false,
              mfe: 0,
              firstFillTs: barOpenTs * 1000,
              entryTime: fb.time,
              entryTs: barOpenTs,
              harvestRules: cand.harvestRules,
              bankedTotalNetPts: 0,
              legs: [],
            };
            guard = new ProfitLockGuard(openPos);

            // KHẮC NGHIỆT: Nếu ngay trong cùng cây nến khớp lệnh mà giá xuyên luôn qua HardStop -> TÍNH THUA SL NGAY!
            const sameBarStopHit = isLong ? (fb.low <= openPos.hardStop) : (fb.high >= openPos.hardStop);
            if (sameBarStopHit) {
              finalizeLeg(openPos, openPos.confirmedQty, openPos.hardStop, true, 'SAME_BAR_HARD_SL', fb.time, barCloseTs);
            }
            continue;
          }
        }
      }

      // Cập nhật rổ cơ sở tại thời điểm đóng nến `barCloseTs` trước khi đánh giá nến 1M đóng cửa
      if (cashEngine && useCashBasket) {
        const curBasket = buildCausalCashBasketRaw(market, d, barCloseTs);
        if (curBasket) cashEngine.ingestCashBasket(curBasket, barCloseTs * 1000);
      }

      const evalRes = sniper.evaluateOnClosed1mBar({
        bar: fb,
        f1Closed1m: fBars.slice(0, i + 1),
        spotClosed1m,
        f1Closed5m,
        spotClosed5m,
        spotPrice: curSpotPx,
        nowMs: barCloseTs * 1000,
        catalystsOverride: [],
      });

      // Nếu không cho phép Live Cash Cancel (cấu hình Ablation A0), giữ nguyên; nếu phát sinh tín hiệu khớp ngay tại đóng nến (VD: Basis Trap Reversal)
      if (evalRes.action === 'FIRE_SNIPER_ENTRY' && evalRes.candidate) {
        const cand = evalRes.candidate;
        sniper.recordEntryFilled(cand, { firstFillTs: barCloseTs * 1000 });
        openPos = {
          positionId: cand.setupId,
          epoch: 1,
          windowTag: cand.windowTag,
          setupType: cand.setupType,
          side: cand.side,
          avgEntryPrice: cand.entryPrice,
          hardStop: cand.hardStop,
          initialHardStop: cand.hardStop,
          slDistance: cand.slDistance,
          tp1: cand.tp1,
          tp2: cand.tp2,
          tp3: cand.tp3,
          initialQty: contracts,
          confirmedQty: contracts,
          tp1Hit: false,
          tp2Hit: false,
          mfe: 0,
          firstFillTs: barCloseTs * 1000,
          entryTime: fb.time,
          entryTs: barCloseTs,
          harvestRules: cand.harvestRules,
          bankedTotalNetPts: 0,
          legs: [],
        };
        guard = new ProfitLockGuard(openPos);
      }
    }

    // Bảo hiểm cuối ngày: nếu còn vị thế chưa đóng lúc hết dữ liệu ngày -> tất toán theo giá đóng cửa cuối ngày
    if (openPos && fBars.length > 0) {
      const lastBar = fBars[fBars.length - 1];
      finalizeLeg(openPos, openPos.confirmedQty, lastBar.close, false, 'EOD_FLATTEN', lastBar.time, lastBar.timestamp + 60);
    }
  }

  return trades;
}

function summarizeSlice(label, trades, contracts = 5) {
  const n = trades.length;
  const wins = trades.filter(t => t.totalNetPts > 0);
  const losses = trades.filter(t => t.totalNetPts <= 0);
  const totalNet = trades.reduce((s, t) => s + t.totalNetPts, 0);
  const avgPerCNet = trades.reduce((s, t) => s + t.avgNetPtsPerContract, 0);
  const grossWin = wins.reduce((s, t) => s + t.totalNetPts, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.totalNetPts, 0));
  const pf = grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : (grossWin > 0 ? 'INF' : '0.00');

  let eq = 0;
  let peak = 0;
  let maxDd = 0;
  for (const t of trades) {
    eq += t.totalNetPts;
    if (eq > peak) peak = eq;
    if (peak - eq > maxDd) maxDd = peak - eq;
  }

  const wr = n > 0 ? ((wins.length / n) * 100).toFixed(1) : '0.0';
  const netStr = `${totalNet >= 0 ? '+' : ''}${totalNet.toFixed(1)}đ`;
  const perCStr = `${avgPerCNet >= 0 ? '+' : ''}${avgPerCNet.toFixed(1)}đ/1HĐ`;

  console.log(
    `  ${label.padEnd(36)} | N=${String(n).padStart(2)} (${String(wins.length).padStart(2)}W/${String(losses.length).padStart(2)}L) | ` +
    `WR=${wr.padStart(5)}% | Net(${contracts}HĐ)=${netStr.padStart(8)} (${perCStr.padStart(11)}) | PF=${String(pf).padStart(5)} | MaxDD=-${maxDd.toFixed(1)}đ`
  );
  return { n, wins: wins.length, losses: losses.length, wr: Number(wr), totalNet, avgPerCNet, pf, maxDd };
}

/**
 * Kiểm định Nhân Quả (Zero-Lookahead Proof):
 * Đột biến dữ liệu của nửa sau chuỗi thời gian (+180đ / -180đ) và chứng minh 100% lệnh ở nửa đầu không đổi dù chỉ 0.01đ!
 */
function verifyZeroLookaheadCausality(rawDataset, baseMarket) {
  if (baseMarket.activeDates.length < 6) return;
  const cutoffIdx = Math.floor(baseMarket.activeDates.length / 2);
  const cutoffDate = baseMarket.activeDates[cutoffIdx];
  const firstCutoffBar = baseMarket.f1ByDate.get(cutoffDate)?.[0];
  if (!firstCutoffBar) return;
  const cutoffTs = firstCutoffBar.timestamp;

  const baseTrades = simulateV16Dataset(baseMarket, {
    selectivityMode: 'APEX_SNIPER',
    contracts: 5,
    useCashBasket: true,
    useLiveCashCancel: true,
  }).filter(t => t.exitTs <= cutoffTs);

  const cloneSeries = (s, delta) => {
    if (!s || !Array.isArray(s.t)) return s;
    return {
      t: [...s.t],
      o: s.o.map((v, idx) => (s.t[idx] >= cutoffTs ? v + delta : v)),
      h: s.h.map((v, idx) => (s.t[idx] >= cutoffTs ? v + Math.abs(delta) + 90 : v)),
      l: s.l.map((v, idx) => (s.t[idx] >= cutoffTs ? Math.max(1, v - Math.abs(delta) - 90) : v)),
      c: s.c.map((v, idx) => (s.t[idx] >= cutoffTs ? v + delta : v)),
      v: s.v ? s.v.map((v, idx) => (s.t[idx] >= cutoffTs ? v * 25 : v)) : [],
    };
  };

  const mutatedPillars = {};
  for (const sym of TOP12_HEAVY_VN30) {
    if (rawDataset.pillars1m?.[sym]) {
      mutatedPillars[sym] = cloneSeries(rawDataset.pillars1m[sym], 18);
    }
  }
  const mutatedRaw = {
    f1_1m: cloneSeries(rawDataset.f1_1m, 180),
    vn30_1m: cloneSeries(rawDataset.vn30_1m, 120),
    f1_5m: cloneSeries(rawDataset.f1_5m, 180),
    vn30_5m: cloneSeries(rawDataset.vn30_5m, 120),
    pillars1m: mutatedPillars,
  };

  const mutatedMarket = buildPreparedMarket(mutatedRaw);
  const mutatedTrades = simulateV16Dataset(mutatedMarket, {
    selectivityMode: 'APEX_SNIPER',
    contracts: 5,
    useCashBasket: true,
    useLiveCashCancel: true,
    dates: baseMarket.activeDates,
  }).filter(t => t.exitTs <= cutoffTs);

  assert.deepStrictEqual(
    mutatedTrades,
    baseTrades,
    'PHÁT HIỆN RÒ RỈ TƯƠNG LAI (LOOK-AHEAD LEAK): Kết quả trước cutoff thay đổi khi dữ liệu tương lai bị đột biến!'
  );
  console.log(`✅ [PASS] Kiểm định Zero-Lookahead Nhân Quả 100% (Cutoff ${cutoffDate}, ${baseTrades.length} chiến dịch trước cutoff bất biến tuyệt đối).`);
}

async function main() {
  const opts = parseArgs(process.argv);
  console.log('════════════════════════════════════════════════════════════════════════════════════════════════════');
  console.log('🦅 VN30F1M V16 APEX SNIPER — BACKTEST ĐA THỊ TRƯỜNG (F1 + VN30 SPOT + TOP-12 TRỤ CƠ SỞ 1M)');
  console.log(`   Ma sát thực chiến: Phí+Trượt = ${ROUND_TURN_COST_PTS.toFixed(2)}đ/HĐ | Phạt trượt SL = +${ADVERSE_SL_SLIP_PTS.toFixed(2)}đ | Quy tắc: SL-FIRST`);
  console.log('════════════════════════════════════════════════════════════════════════════════════════════════════');

  const loaded = await loadMultiMarketDataset(opts);
  if (!loaded.raw) {
    console.log('⚠️  Không có file cache cục bộ và không thể kết nối API lịch sử trong môi trường hiện tại.');
    console.log('   Gợi ý: Truyền `--cache <duong_dan_json>` hoặc chạy nơi có mạng tới VNDirect/VPS/Entrade.');
    process.exit(0);
  }

  const market = buildPreparedMarket(loaded.raw);
  if (market.activeDates.length === 0) {
    console.log('⚠️  Bộ dữ liệu không có phiên giao dịch hợp lệ (>=120 nến 1M).');
    process.exit(0);
  }

  const dates = market.activeDates;
  const firstDate = dates[0];
  const lastDate = dates[dates.length - 1];
  const halfIdx = Math.floor(dates.length / 2);
  const last2WeeksStart = dates[Math.max(0, dates.length - 11)];

  console.log(`📊 Nguồn dữ liệu : ${loaded.source}`);
  console.log(`📅 Khung kiểm định: ${dates.length} phiên đồng bộ (${firstDate} -> ${lastDate}) | Rổ trụ 1M: ${market.pillarCount}/12 mã nặng ký`);
  console.log(`   • In-Sample (IS)     : ${dates[0]} -> ${dates[Math.max(0, halfIdx - 1)]} (${halfIdx} phiên)`);
  console.log(`   • Out-of-Sample (OOS): ${dates[halfIdx]} -> ${lastDate} (${dates.length - halfIdx} phiên)`);
  console.log(`   • 2 Tuần Gần Nhất    : ${last2WeeksStart} -> ${lastDate}`);

  verifyZeroLookaheadCausality(loaded.raw, market);

  const configs = [
    {
      title: '1️⃣  ABLATION A0 — Chỉ nhìn F1 + Spot thô (TẮT Rổ Trụ Top-12 & TẮT Live Cash-Hold Cancel | 1 HĐ)',
      selectivityMode: 'APEX_SNIPER',
      contracts: 1,
      useCashBasket: false,
      useLiveCashCancel: false,
      lunchMode: opts.lunchMode,
    },
    {
      title: '2️⃣  V16 APEX_SNIPER (1 HĐ) — Bật Rổ Trụ Free-Float + Basis Velocity + Live Cash-Hold Cancel',
      selectivityMode: 'APEX_SNIPER',
      contracts: 1,
      useCashBasket: true,
      useLiveCashCancel: true,
      lunchMode: opts.lunchMode,
    },
    {
      title: '3️⃣  V16 APEX_SNIPER (5 HĐ — THU HOẠCH BẤT ĐỐI XỨNG 4+1 PRODUCTION MẶC ĐỊNH)',
      selectivityMode: 'APEX_SNIPER',
      contracts: 5,
      useCashBasket: true,
      useLiveCashCancel: true,
      lunchMode: opts.lunchMode,
      printLog: opts.verboseTrades,
    },
    {
      title: '4️⃣  V16 ACTIVE_SNIPER (5 HĐ — Chế độ tần suất cao 4+1 để đối chiếu)',
      selectivityMode: 'ACTIVE_SNIPER',
      contracts: 5,
      useCashBasket: true,
      useLiveCashCancel: true,
      lunchMode: opts.lunchMode,
    },
  ];

  for (const c of configs) {
    console.log(`\n─── ${c.title} ───`);
    const tr = simulateV16Dataset(market, c);
    summarizeSlice(`ALL (${dates.length} phiên)`, tr, c.contracts);
    summarizeSlice(`IN-SAMPLE (${halfIdx} phiên đầu)`, tr.filter(t => !t.isOOS), c.contracts);
    summarizeSlice(`OUT-OF-SAMPLE (${dates.length - halfIdx} phiên cuối)`, tr.filter(t => t.isOOS), c.contracts);
    summarizeSlice(`LAST 2 WEEKS (>= ${last2WeeksStart})`, tr.filter(t => t.date >= last2WeeksStart), c.contracts);

    if (c.printLog && tr.length > 0) {
      console.log('  📜 Nhật ký lệnh V16 APEX_SNIPER (5 HĐ 4+1):');
      for (const t of tr) {
        const tagOos = t.isOOS ? 'OOS' : 'IS ';
        const sign = t.totalNetPts >= 0 ? '+' : '';
        console.log(
          `     [${t.date} ${tagOos}] ${t.windowTag} ${t.side.padEnd(5)} ${t.entryTime}->${t.exitTime} @ ${t.entryPrice.toFixed(1)} ` +
          `(SL ${t.initialHardStop.toFixed(1)}) | Tổng 5HĐ: ${(sign + t.totalNetPts.toFixed(2) + 'đ').padStart(8)} | ${t.exitReason}`
        );
      }
    }
  }
  console.log('════════════════════════════════════════════════════════════════════════════════════════════════════');
}

if (require.main === module) {
  main().catch((err) => {
    console.error('❌ Backtest V16 lỗi:', err);
    process.exit(1);
  });
}

module.exports = {
  parseBarsFast,
  buildPreparedMarket,
  simulateV16Dataset,
  verifyZeroLookaheadCausality,
};
