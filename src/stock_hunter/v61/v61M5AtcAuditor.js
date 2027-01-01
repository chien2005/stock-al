/**
 * AI STOCK HUNTER V6.1 - M5 Whole-Session, End-of-Session 2-Way, ATC Zero-Weight Auditor & Monthly ATC Profile
 * TUYỆT ĐỐI TRỌNG SỐ 0 (WEIGHT = 0):
 * Không dùng bất kỳ kết quả M5/ATC nào để lọc, chấm điểm, phá hòa, đổi hạng, thay Z1/Z2, TOP 1 hay lệnh V1/V6.
 */

const fs = require('fs');
const path = require('path');
const { getTickSize } = require('../core/tickRules');

const DATA_DIR = path.join(__dirname, '..', '..', '..', 'data');
const ATC_PROFILE_FILE = path.join(DATA_DIR, 'sh_v61_atc_profile.json');

function getExpectedContinuousSlots(exchange = 'HOSE') {
  const ex = (exchange || 'HOSE').toUpperCase();
  if (ex === 'UPCOM') {
    // 09:00..11:25 (30 slots) + 13:00..14:55 (24 slots) = 54
    return { am: 30, pm: 24, total: 54, endPmHhmm: 1455, pre5Hhmm: 1450, lastContHhmm: 1455, hasAtc: false };
  }
  if (ex === 'HNX') {
    // 09:00..11:25 (30 slots) + 13:00..14:25 (18 slots) = 48 (HOSE 09:15..11:25 = 27 + 18 = 45)
    return { am: 27, pm: 18, total: 45, endPmHhmm: 1425, pre5Hhmm: 1420, lastContHhmm: 1425, hasAtc: true };
  }
  // HOSE: 09:15..11:25 (27 slots) + 13:00..14:25 (18 slots) = 45
  return { am: 27, pm: 18, total: 45, endPmHhmm: 1425, pre5Hhmm: 1420, lastContHhmm: 1425, hasAtc: true };
}

function buildExpectedHhmmList(exchange = 'HOSE') {
  const ex = (exchange || 'HOSE').toUpperCase();
  const am = [];
  const pm = [];
  const amStart = ex === 'UPCOM' ? 9 * 60 : 9 * 60 + 15;
  for (let m = amStart; m <= 11 * 60 + 25; m += 5) {
    am.push(Math.floor(m / 60) * 100 + (m % 60));
  }
  const pmEnd = ex === 'UPCOM' ? 14 * 60 + 55 : 14 * 60 + 25;
  for (let m = 13 * 60; m <= pmEnd; m += 5) {
    pm.push(Math.floor(m / 60) * 100 + (m % 60));
  }
  return { am, pm, all: [...am, ...pm] };
}

function longestEmptyRun(expectedHhmm = [], tradedSet = new Set()) {
  let maxRun = 0;
  let cur = 0;
  for (const h of expectedHhmm) {
    if (!tradedSet.has(h)) {
      cur++;
      if (cur > maxRun) maxRun = cur;
    } else {
      cur = 0;
    }
  }
  return maxRun;
}

function buildAtcContextNote({ symbol, sectorCode, dRaw, ret1dPct, klAtcPct, clv, exchange }) {
  if (!Number.isFinite(dRaw)) return '';
  if (dRaw === 0) return '';
  const dir = dRaw > 0 ? 'kéo' : 'đạp';
  const absD = Math.abs(dRaw);
  const bigVol = Number.isFinite(klAtcPct) && klAtcPct >= 12;

  let sectorHint = '';
  if (['VIC', 'VHM', 'VRE', 'VPL'].includes(symbol)) sectorHint = 'trụ chỉ số/hệ sinh thái';
  else if (symbol === 'VJC') sectorHint = 'kiểm giá vé/nhiên liệu';
  else if (sectorCode === 'BANK') sectorHint = ['VCB', 'BID', 'CTG'].includes(symbol) ? 'bank quốc doanh' : 'bank tư nhân';
  else if (sectorCode === 'SECURITIES') sectorHint = 'nhạy thanh khoản TT';
  else if (sectorCode === 'OIL_GAS') sectorHint = symbol === 'BSR' ? 'biên lọc dầu' : 'theo giá dầu';
  else if (symbol === 'NVL') sectorHint = 'kiểm pháp lý/nợ';

  let ctx = '';
  let caution = '';
  if (dir === 'kéo') {
    if ((ret1dPct ?? 0) >= 3.5 && absD >= 1.2) {
      ctx = bigVol ? 'kéo tiếp tăng nóng' : 'kéo cuối ít đối chứng';
      caution = 'không mua đuổi';
    } else if ((clv ?? 0.5) >= 0.7 && (ret1dPct ?? 0) >= 0) {
      ctx = bigVol ? 'kéo tiếp có cầu' : 'đỡ giá cuối phiên';
      caution = 'chờ kiểm giữ giá sáng mai';
    } else {
      ctx = 'rút chân/đỡ cuối phiên';
      caution = 'cân nhắc khi giữ ≥C';
    }
  } else {
    if ((ret1dPct ?? 0) <= -3.0 && absD >= 1.2) {
      ctx = bigVol ? 'xả/bán lan rộng' : 'đạp cuối mất hỗ trợ';
      caution = 'né nếu gãy nền';
    } else if ((ret1dPct ?? 0) >= 0.5) {
      ctx = 'bị trả lại cuối phiên';
      caution = 'chờ ổn định đầu phiên';
    } else {
      ctx = bigVol ? 'đạp mạnh cần kiểm hấp thụ' : 'đạp nhất thời cuối phiên';
      caution = 'chờ cầu hấp thụ';
    }
  }
  const extra = sectorHint ? ` · ${sectorHint}` : '';
  return `ATC ${dRaw > 0 ? '+' : ''}${dRaw.toFixed(2)}% · ${ctx}${extra} · ${caution}`;
}

/**
 * Kiểm tra M5 toàn phiên + M5 2 chiều cuối phiên + ATC cho 1 mã.
 * Trọng số = 0 đối với xếp hạng & lệnh gốc.
 */
function analyzeSymbolM5AndAtc({
  symbol,
  sectorCode = '',
  exchange = 'HOSE',
  d1Bar = null,
  prevClose = null,
  m5Bars = [],
  m5SecondaryBars = [],
  m15Bars = [],
  m5Source = null,
  m15Source = null,
  isNonVn30Thin = false,
}) {
  const ex = (exchange || 'HOSE').toUpperCase();
  const cfg = getExpectedContinuousSlots(ex);
  const expLists = buildExpectedHhmmList(ex);
  const R0 = Number.isFinite(prevClose) && prevClose > 0 ? prevClose : (d1Bar?.open || null);
  const O = d1Bar?.open ?? null;
  const C = d1Bar?.close ?? null;
  const d1Vol = d1Bar?.volume ?? null;
  const ret1dPct = (R0 && C) ? ((C - R0) / R0) * 100 : null;
  const clv = (d1Bar && d1Bar.high > d1Bar.low) ? (d1Bar.close - d1Bar.low) / (d1Bar.high - d1Bar.low) : 0.5;

  const hasM5 = Array.isArray(m5Bars) && m5Bars.length > 0;
  const hasM15 = Array.isArray(m15Bars) && m15Bars.length > 0;

  // Dual-source conflict check (if secondary provided)
  let sourceConflict = false;
  if (hasM5 && Array.isArray(m5SecondaryBars) && m5SecondaryBars.length > 0) {
    const pVol = m5Bars.reduce((s, b) => s + (b.volume || 0), 0);
    const sVol = m5SecondaryBars.reduce((s, b) => s + (b.volume || 0), 0);
    const pLast = m5Bars[m5Bars.length - 1]?.close || 0;
    const sLast = m5SecondaryBars[m5SecondaryBars.length - 1]?.close || 0;
    if (pLast > 0 && sLast > 0 && Math.abs(pLast - sLast) / pLast > 0.015) sourceConflict = true;
    if (pVol > 0 && sVol > 0 && Math.abs(pVol - sVol) / Math.max(pVol, sVol) > 0.25) sourceConflict = true;
  }

  let m5CoverageStatus = 'MISSING'; // 'FULL' | 'M15_ONLY' | 'MISSING'
  let m5Label = '(thiếu M5)';
  let wholeSessionFlags = [];
  let endSessionFlag = null;
  let coverageRatio = 0;
  let maxGapSlots = 0;
  let top3VolPct = null;
  let P5 = null;
  let P = null;
  let klAtc = null;
  let klAtcPct = null;
  let dRaw = null;
  let atcStatus = ex === 'UPCOM' ? 'NOT_APPLICABLE' : 'MISSING'; // 'VALID' | 'NO_MATCH' | 'NOT_APPLICABLE' | 'MISSING'
  let atcSource = null;

  if (hasM5 && !sourceConflict) {
    // Separate continuous AM/PM bars from ATC 14:45 bar
    const contBars = m5Bars.filter(b => b.barKind === 'CONTINUOUS_AM' || b.barKind === 'CONTINUOUS_PM');
    const atcBar = ex !== 'UPCOM' ? m5Bars.find(b => b.barKind === 'ATC' || b.hhmm === 1445) : null;
    const tradedCont = contBars.filter(b => b.volume > 0);
    const tradedSet = new Set(tradedCont.map(b => b.hhmm));

    coverageRatio = cfg.total > 0 ? tradedSet.size / cfg.total : 0;
    const amGap = longestEmptyRun(expLists.am, tradedSet);
    const pmGap = longestEmptyRun(expLists.pm, tradedSet);
    maxGapSlots = Math.max(amGap, pmGap);

    const contVol = tradedCont.reduce((s, b) => s + b.volume, 0);
    const totalM5Vol = m5Bars.reduce((s, b) => s + (b.volume || 0), 0);
    const top3Vol = [...tradedCont].sort((a, b) => b.volume - a.volume).slice(0, 3).reduce((s, b) => s + b.volume, 0);
    top3VolPct = contVol > 0 ? (top3Vol / contVol) * 100 : null;

    const hasAm = tradedCont.some(b => b.barKind === 'CONTINUOUS_AM');
    const hasPm = tradedCont.some(b => b.barKind === 'CONTINUOUS_PM');

    // Whole-session warning flags
    if (coverageRatio < 0.80 || maxGapSlots >= 3) wholeSessionFlags.push('khớp thưa');

    // Intraday jerk: 2 consecutive continuous M5 bars move >=2% then retrace >=50% within next 2 bars
    let intradayJerk = false;
    const orderedCont = [...tradedCont].sort((a, b) => a.timestamp - b.timestamp);
    for (let i = 1; i < orderedCont.length - 2; i++) {
      if (orderedCont[i].barKind !== orderedCont[i - 1].barKind) continue;
      const move = (orderedCont[i].close - orderedCont[i - 1].close) / orderedCont[i - 1].close;
      if (Math.abs(move) >= 0.02) {
        const moveAmt = orderedCont[i].close - orderedCont[i - 1].close;
        const n1 = orderedCont[i + 1];
        const n2 = orderedCont[i + 2];
        const ret1 = n1 && n1.barKind === orderedCont[i].barKind ? (orderedCont[i].close - n1.close) / moveAmt : 0;
        const ret2 = n2 && n2.barKind === orderedCont[i].barKind ? (orderedCont[i].close - n2.close) / moveAmt : 0;
        if (ret1 >= 0.5 || ret2 >= 0.5) { intradayJerk = true; break; }
      }
    }
    if (intradayJerk) wholeSessionFlags.push('giá giật trong phiên');
    if (top3VolPct !== null && top3VolPct >= 50) wholeSessionFlags.push('KL dồn');

    // Locate P5 (14:20 close on HOSE/HNX; 14:50 on UPCoM) and P (14:25 close on HOSE/HNX; 14:55 on UPCoM)
    const p5Bar = contBars.find(b => b.hhmm === cfg.pre5Hhmm && b.volume > 0);
    const pBar = contBars.find(b => b.hhmm === cfg.lastContHhmm && b.volume > 0)
      || [...tradedCont].filter(b => b.barKind === 'CONTINUOUS_PM' && b.hhmm >= cfg.lastContHhmm - 5).pop()
      || null;
    P5 = p5Bar?.close ?? null;
    P = pBar?.close ?? null;
    const cEff = C ?? atcBar?.close ?? P;

    // ATC metrics (exact P & C from verified matched trades)
    if (ex !== 'UPCOM') {
      const pFresh = Boolean(pBar && pBar.hhmm >= cfg.lastContHhmm - 5);
      if (atcBar && atcBar.volume > 0 && pFresh && Number.isFinite(P) && P > 0 && Number.isFinite(atcBar.close) && atcBar.close > 0) {
        const candidateD = 100 * (atcBar.close / P - 1);
        const maxAtcMovePct = ex === 'HNX' ? 10.5 : 7.5;
        if (Math.abs(candidateD) <= maxAtcMovePct) {
          atcStatus = 'VALID';
          klAtc = atcBar.volume;
          const denomVol = (d1Vol && d1Vol > 0) ? d1Vol : totalM5Vol;
          klAtcPct = denomVol > 0 ? (klAtc / denomVol) * 100 : null;
          dRaw = candidateD;
          atcSource = m5Source || 'VPS';
        } else {
          // Biên độ vượt trần/sàn thực tế của sàn -> nghi lệch điều chỉnh quyền/nguồn, đánh dấu thiếu
          atcStatus = 'MISSING';
          klAtc = null;
          klAtcPct = null;
          dRaw = null;
        }
      } else if (!atcBar || atcBar.volume === 0) {
        atcStatus = pFresh ? 'NO_MATCH' : 'MISSING';
      } else {
        atcStatus = 'MISSING';
      }
    }

    // End-of-session 2-way jerk check (only when coverage sufficient & both AM/PM present)
    const eligibleForEndCheck = hasAm && hasPm && coverageRatio >= 0.80 && Number.isFinite(cEff);
    if (eligibleForEndCheck) {
      m5CoverageStatus = 'FULL';
      const preEndBars = tradedCont.filter(b => b.hhmm < cfg.lastContHhmm);
      const preBarCount = preEndBars.length || 1;
      const tick = getTickSize(cEff, ex);

      let pullHit = false;
      let dumpHit = false;
      let seqOrder = null;

      // Helper for segment start -> end check
      const checkSegPull = (startPx, endPx) => {
        if (!Number.isFinite(startPx) || startPx <= 0 || !Number.isFinite(endPx)) return false;
        const pct = ((endPx - startPx) / startPx) * 100;
        const regainedOR = ((O && startPx < O && endPx >= O) || (R0 && startPx < R0 && endPx >= R0));
        const below25Pct = preEndBars.filter(b => b.close >= endPx - tick).length / preBarCount < 0.25;
        if (pct >= 2.0) return true;
        if ((pct >= 1.0 || (endPx - startPx >= 2 * tick && regainedOR)) && below25Pct) return true;
        return false;
      };
      const checkSegDump = (startPx, endPx) => {
        if (!Number.isFinite(startPx) || startPx <= 0 || !Number.isFinite(endPx)) return false;
        const pct = ((endPx - startPx) / startPx) * 100;
        const crossedMinus2 = R0 && (((startPx - R0) / R0) * 100 > -2.0) && (((endPx - R0) / R0) * 100 <= -2.0);
        const below25Low = preEndBars.filter(b => b.close <= endPx + tick).length / preBarCount < 0.25;
        if (pct <= -2.0) return true;
        if (pct <= -1.0 && (crossedMinus2 || below25Low)) return true;
        return false;
      };

      const p5ToP_pull = checkSegPull(P5, P);
      const p5ToP_dump = checkSegDump(P5, P);
      const pToC_pull = ex !== 'UPCOM' ? checkSegPull(P, cEff) : false;
      const pToC_dump = ex !== 'UPCOM' ? checkSegDump(P, cEff) : false;
      const p5ToC_pull = checkSegPull(P5, cEff);
      const p5ToC_dump = checkSegDump(P5, cEff);

      pullHit = p5ToP_pull || pToC_pull || p5ToC_pull;
      dumpHit = p5ToP_dump || pToC_dump || p5ToC_dump;

      if (pullHit && dumpHit) {
        if (p5ToP_pull && pToC_dump) seqOrder = 'kéo rồi đạp';
        else if (p5ToP_dump && pToC_pull) seqOrder = 'đạp rồi kéo';
        else seqOrder = 'giật hai chiều';
        endSessionFlag = seqOrder;
      } else if (pullHit) {
        endSessionFlag = 'kéo giật';
      } else if (dumpHit) {
        endSessionFlag = 'đạp giật';
      }

      // Single M5 label priority: end-of-session > khớp thưa > giá giật > KL dồn
      if (endSessionFlag) m5Label = `(${endSessionFlag})`;
      else if (wholeSessionFlags.includes('khớp thưa')) m5Label = '(khớp thưa)';
      else if (wholeSessionFlags.includes('giá giật trong phiên')) m5Label = '(giá giật trong phiên)';
      else if (wholeSessionFlags.includes('KL dồn')) m5Label = '(KL dồn)';
      else m5Label = ''; // Full M5 & normal -> do not append extra text
    } else {
      m5CoverageStatus = 'MISSING';
      if (wholeSessionFlags.includes('khớp thưa')) m5Label = '(khớp thưa)';
      else m5Label = '(thiếu M5)';
    }
  } else if (hasM15 && !sourceConflict) {
    m5CoverageStatus = 'M15_ONLY';
    // Fallback M15: only tag (kéo giật · M15) or (đạp giật · M15) if ATC >= 2% verified cleanly
    const atc15 = ex !== 'UPCOM' ? m15Bars.find(b => b.barKind === 'ATC' || b.hhmm === 1445) : null;
    const prev15 = [...m15Bars].filter(b => b.hhmm < 1430 && b.volume > 0).pop();
    if (ex !== 'UPCOM' && atc15 && atc15.volume > 0 && prev15 && prev15.close > 0) {
      const candidateD15 = 100 * (atc15.close / prev15.close - 1);
      const maxAtcMovePct = ex === 'HNX' ? 10.5 : 7.5;
      if (Math.abs(candidateD15) <= maxAtcMovePct) {
        P = prev15.close;
        klAtc = atc15.volume;
        const tot = (d1Vol && d1Vol > 0) ? d1Vol : m15Bars.reduce((s, b) => s + (b.volume || 0), 0);
        klAtcPct = tot > 0 ? (klAtc / tot) * 100 : null;
        dRaw = candidateD15;
        atcStatus = 'VALID';
        atcSource = `M15:${m15Source || 'VPS'}`;
        if (dRaw >= 2.0) m5Label = '(kéo giật · M15)';
        else if (dRaw <= -2.0) m5Label = '(đạp giật · M15)';
        else m5Label = '(chỉ M15)';
      } else {
        atcStatus = 'MISSING';
        m5Label = '(chỉ M15)';
      }
    } else {
      m5Label = '(chỉ M15)';
      if (ex !== 'UPCOM' && !atc15) atcStatus = 'MISSING';
    }
  } else {
    m5CoverageStatus = 'MISSING';
    m5Label = sourceConflict ? '(thiếu M5 · xung đột nguồn)' : '(thiếu M5)';
  }

  // Merge single parenthesis combining M5 tag + ATC note (identical everywhere)
  let atcShortTag = '';
  let atcContext = '';
  if (atcStatus === 'NOT_APPLICABLE') {
    atcShortTag = 'ATC không áp dụng';
  } else if (atcStatus === 'NO_MATCH') {
    atcShortTag = 'không có khớp ATC';
  } else if (atcStatus === 'MISSING') {
    atcShortTag = 'ATC thiếu';
  } else if (atcStatus === 'VALID') {
    if (dRaw === 0) {
      atcShortTag = 'ATC 0%';
    } else {
      atcContext = buildAtcContextNote({ symbol, sectorCode, dRaw, ret1dPct, klAtcPct, clv, exchange: ex });
      atcShortTag = atcContext;
    }
  }

  const m5Inner = m5Label ? m5Label.replace(/^\(|\)$/g, '') : '';
  const mergedParts = [];
  if (m5Inner) mergedParts.push(m5Inner);
  if (atcShortTag) mergedParts.push(atcShortTag);
  const mergedTag = mergedParts.length > 0 ? `(${mergedParts.join(' · ')})` : '';

  return {
    symbol,
    exchange: ex,
    isNonVn30Thin,
    m5CoverageStatus, // 'FULL' | 'M15_ONLY' | 'MISSING'
    m5Label,
    wholeSessionFlags,
    endSessionFlag,
    coverageRatio,
    maxGapSlots,
    top3VolPct,
    sourceConflict,
    m5Source: m5Source || m15Source || null,
    P5,
    P,
    C,
    klAtc,
    klAtcPct,
    dRaw,
    atcStatus, // 'VALID' | 'NO_MATCH' | 'NOT_APPLICABLE' | 'MISSING'
    atcSource,
    atcContext,
    atcShortTag,
    mergedTag,
  };
}

/**
 * Xây dựng bảng độc lập "Biến động ATC [ngày]" — TOP 10 KÉO (d>0 desc) & TOP 10 ĐẠP (d<0 asc).
 * Loại d=0, thiếu, không áp dụng. Không phát sinh lệnh.
 */
function buildStandaloneAtcTable(auditsMap = new Map(), metaMap = new Map(), evalDateStr = '') {
  const all = Array.from(auditsMap.values());
  const atcEligible = all.filter(a => a.exchange !== 'UPCOM');
  const validPairs = atcEligible.filter(a => a.atcStatus === 'VALID' && Number.isFinite(a.dRaw));
  const missingList = atcEligible.filter(a => a.atcStatus === 'MISSING');
  const noMatchCount = atcEligible.filter(a => a.atcStatus === 'NO_MATCH').length;
  const zeroCount = validPairs.filter(a => a.dRaw === 0).length;

  const mapRow = (a, idx) => {
    const meta = metaMap.get(a.symbol) || {};
    return {
      rank: idx + 1,
      symbol: a.symbol,
      sector: meta.sector || '',
      P: a.P,
      C: a.C,
      dRaw: a.dRaw,
      klAtcPct: a.klAtcPct,
      contextNote: a.atcContext || (a.dRaw > 0 ? 'kéo cuối phiên' : 'đạp cuối phiên'),
      source: a.atcSource || 'VPS',
    };
  };

  const pulls = validPairs
    .filter(a => a.dRaw > 0)
    .sort((a, b) => (b.dRaw - a.dRaw) || a.symbol.localeCompare(b.symbol))
    .slice(0, 10)
    .map(mapRow);

  const dumps = validPairs
    .filter(a => a.dRaw < 0)
    .sort((a, b) => (a.dRaw - b.dRaw) || a.symbol.localeCompare(b.symbol))
    .slice(0, 10)
    .map(mapRow);

  return {
    evalDateStr,
    eligibleCount: atcEligible.length,
    validCount: validPairs.length,
    missingCount: missingList.length,
    noMatchCount,
    zeroCount,
    notApplicableCount: all.length - atcEligible.length,
    sourcesUsed: Array.from(new Set(validPairs.map(a => a.atcSource).filter(Boolean))).join(', ') || 'VPS',
    top10Pull: pulls,
    top10Dump: dumps,
  };
}

/**
 * Công thức hồi/trả ATC: r(X) = 100 * (C - X) / (C - P).
 * 0 giữ C, 100 về P, >100 vượt P, <0 đi tiếp theo chiều ATC.
 */
function calcAtcRetracePct(P, C, X) {
  if (![P, C, X].every(Number.isFinite) || Math.abs(C - P) < 1e-9) return null;
  return 100 * (C - X) / (C - P);
}

function loadAtcMonthlyProfile(filePath = ATC_PROFILE_FILE) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (e) { /* fallback */ }
  return { monthKey: null, updatedAt: null, periodLabel: null, bySymbol: {}, summary: null };
}

function saveAtcMonthlyProfile(profile, filePath = ATC_PROFILE_FILE) {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(profile, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (e) { /* ignore */ }
}

/**
 * Tổng hợp hồ sơ ATC lịch sử từ các nến D1/M5 đã có cho tháng trước đó (cửa sổ 60–120 phiên).
 */
function buildAtcMonthlyProfileFromEvents(events = [], monthKey = '', periodLabel = '', sourceLabel = 'VNDIRECT M5+D1') {
  const bySymbol = {};
  let pullTotal = 0;
  let pullHeld50 = 0;
  let dumpTotal = 0;
  let dumpRecovered50 = 0;

  for (const ev of events) {
    if (!ev || !Number.isFinite(ev.P) || !Number.isFinite(ev.C) || ev.P === ev.C) continue;
    const dir = ev.C > ev.P ? 'PULL' : 'DUMP';
    const rClose1 = Number.isFinite(ev.d1Close) ? calcAtcRetracePct(ev.P, ev.C, ev.d1Close) : null;
    if (rClose1 === null) continue;

    if (!bySymbol[ev.symbol]) {
      bySymbol[ev.symbol] = { symbol: ev.symbol, pullN: 0, pullHeld50: 0, pullR1Sum: 0, dumpN: 0, dumpRec50: 0, dumpR1Sum: 0 };
    }
    const rec = bySymbol[ev.symbol];
    if (dir === 'PULL') {
      pullTotal++;
      rec.pullN++;
      rec.pullR1Sum += rClose1;
      if (rClose1 <= 50) { pullHeld50++; rec.pullHeld50++; }
    } else {
      dumpTotal++;
      rec.dumpN++;
      rec.dumpR1Sum += rClose1;
      if (rClose1 >= 50) { dumpRecovered50++; rec.dumpRec50++; }
    }
  }

  for (const rec of Object.values(bySymbol)) {
    rec.pullHeld50Pct = rec.pullN > 0 ? parseFloat(((rec.pullHeld50 / rec.pullN) * 100).toFixed(1)) : null;
    rec.dumpRec50Pct = rec.dumpN > 0 ? parseFloat(((rec.dumpRec50 / rec.dumpN) * 100).toFixed(1)) : null;
    rec.thinSample = (rec.pullN + rec.dumpN) < 5;
  }

  return {
    monthKey,
    updatedAt: new Date().toISOString(),
    periodLabel,
    sourceLabel,
    bySymbol,
    summary: {
      totalEvents: pullTotal + dumpTotal,
      pullTotal,
      pullHeld50Pct: pullTotal > 0 ? parseFloat(((pullHeld50 / pullTotal) * 100).toFixed(1)) : null,
      dumpTotal,
      dumpRecovered50Pct: dumpTotal > 0 ? parseFloat(((dumpRecovered50 / dumpTotal) * 100).toFixed(1)) : null,
      thinSample: (pullTotal + dumpTotal) < 10,
    },
  };
}

/**
 * Kiểm bất biến trọng số 0: sau khi ghép nhãn M5/ATC, mọi mã, điểm, thứ tự, trạng thái, Z1/Z2, V1 & TOP 1 V6 phải trùng khít 100%.
 */
function assertZeroWeightInvariance(coreSnapshot, decision) {
  if (!coreSnapshot || !decision) return true;
  if ((decision.top1DailyV6?.id || null) !== coreSnapshot.top1Id) {
    throw new Error(`ZERO_WEIGHT_VIOLATION: TOP1 ID changed ${coreSnapshot.top1Id} -> ${decision.top1DailyV6?.id}`);
  }
  const v1Now = (decision.v1Inputs || []).map(r => `${r.symbol}:${r.scoreTDisplay}:${r.entryCeilVnd}:${r.slVnd}`);
  if (JSON.stringify(v1Now) !== JSON.stringify(coreSnapshot.v1Symbols)) {
    throw new Error('ZERO_WEIGHT_VIOLATION: V1 input table changed after M5/ATC labeling');
  }
  for (let i = 0; i < coreSnapshot.tableSignatures.length; i++) {
    const exp = coreSnapshot.tableSignatures[i];
    const got = decision.tables[i];
    const gotRows = (got?.rows || []).map(r => `${r.rank}:${r.symbol}:${r.scoreDisplay}:${r.statusText}:${r.z1?.min || ''}-${r.z1?.max || ''}:${r.z2?.min || ''}-${r.z2?.max || ''}`);
    if (exp.key !== got?.key || JSON.stringify(gotRows) !== JSON.stringify(exp.rows)) {
      throw new Error(`ZERO_WEIGHT_VIOLATION: Table ${exp.key} mutated after M5/ATC labeling`);
    }
  }
  return true;
}

/**
 * Ghép một ngoặc nhãn `(M5 · ATC)` vào từng dòng bảng & TOP 1 / V1 (không sửa bất kỳ trường tính toán/mã gốc nào).
 */
function attachZeroWeightAnnotations(decision, auditsMap = new Map()) {
  const getTag = (sym) => auditsMap.get(sym)?.mergedTag || '';
  if (decision.top1DailyV6) {
    decision.top1DailyV6.displayTag = getTag(decision.top1DailyV6.symbol);
  }
  for (const r of decision.v1Inputs || []) {
    r.displayTag = getTag(r.symbol);
  }
  for (const tbl of decision.tables || []) {
    for (const r of tbl.rows || []) {
      r.displayTag = getTag(r.symbol);
    }
  }
  assertZeroWeightInvariance(decision.coreSnapshot, decision);
  return decision;
}

function summarizeM5Coverage(auditsMap = new Map(), baseSymbolSet = new Set()) {
  const base = { full: 0, m15Only: 0, missing: 0, total: 0 };
  const oos = { full: 0, m15Only: 0, missing: 0, total: 0 };
  for (const a of auditsMap.values()) {
    const bucket = baseSymbolSet.has(a.symbol) ? base : oos;
    bucket.total++;
    if (a.m5CoverageStatus === 'FULL') bucket.full++;
    else if (a.m5CoverageStatus === 'M15_ONLY') bucket.m15Only++;
    else bucket.missing++;
  }
  return { base, oos };
}

module.exports = {
  getExpectedContinuousSlots,
  analyzeSymbolM5AndAtc,
  buildStandaloneAtcTable,
  calcAtcRetracePct,
  loadAtcMonthlyProfile,
  saveAtcMonthlyProfile,
  buildAtcMonthlyProfileFromEvents,
  assertZeroWeightInvariance,
  attachZeroWeightAnnotations,
  summarizeM5Coverage,
};
