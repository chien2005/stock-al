/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🛡️ VN30F — Breakout Authenticity & Anti-Stop-Hunt Engine (V15.2)   ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  Phân biệt FAKE BREAKOUT (Quét ổ thanh khoản SL / Bẫy Lái) vs        ║
 * ║  REAL BREAKOUT (Phá vỡ cấu trúc thật) — Đối xứng 100% 2 chiều:       ║
 * ║                                                                       ║
 * ║  1. Twin-Peak / Twin-Trough Stop-Cluster Map (Ổ SL Đỉnh 1-2 / Đáy 1-2)║
 * ║  2. Multi-Bar Swing Failure Pattern (SFP: kéo vượt 1-4 nến rồi sập)  ║
 * ║  3. SSI Active Aggressor + VPS Orderbook Vacuum & Absorption          ║
 * ║  4. Spot VN30 & 7-Pillar Divergence (F1 vượt đỉnh nhưng cơ sở đứng im)║
 * ║  5. First-Break Snapback Filter (Chống bán đuổi cây gãy bị giật 7-10đ)║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const BREAKOUT_VERDICTS = Object.freeze({
  NEUTRAL: 'NEUTRAL',
  CONFIRMED_FAKE_BREAKOUT_BEARISH: 'CONFIRMED_FAKE_BREAKOUT_BEARISH',   // Quét SL trên Đỉnh 1-2 xong đâm ngược xuống -> SĂN SHORT!
  CONFIRMED_FAKE_BREAKDOWN_BULLISH: 'CONFIRMED_FAKE_BREAKDOWN_BULLISH', // Quét SL dưới Đáy 1-2 xong rút ngược lên -> SĂN LONG!
  SUSPECTED_BULL_TRAP_IN_PROGRESS: 'SUSPECTED_BULL_TRAP_IN_PROGRESS',   // Đang kéo vượt đỉnh ảo (thiếu cầu/trụ/cơ sở) -> CẤM LONG ĐUỔI, GÀI BẪY CHỜ SHORT
  SUSPECTED_BEAR_TRAP_IN_PROGRESS: 'SUSPECTED_BEAR_TRAP_IN_PROGRESS',   // Đang đạp thủng đáy ảo (thiếu cung/trụ/cơ sở) -> CẤM SHORT ĐUỔI, GÀI BẪY CHỜ LONG
  CONFIRMED_REAL_BREAKOUT_UP: 'CONFIRMED_REAL_BREAKOUT_UP',             // Vượt cản thật (Acceptance >=2 nến + Vol + Flow + Trụ)
  CONFIRMED_REAL_BREAKDOWN_DOWN: 'CONFIRMED_REAL_BREAKDOWN_DOWN',       // Thủng nền thật (Acceptance >=2 nến + Vol + Flow + Trụ)
});

function _round1(n) {
  return Number.isFinite(Number(n)) ? Number(Number(n).toFixed(1)) : null;
}

function _barHigh(b) {
  return Number.isFinite(Number(b?.high)) ? Number(b.high) : Number(b?.close ?? 0);
}

function _barLow(b) {
  return Number.isFinite(Number(b?.low)) ? Number(b.low) : Number(b?.close ?? 0);
}

function _barOpen(b) {
  return Number.isFinite(Number(b?.open)) ? Number(b.open) : Number(b?.close ?? 0);
}

function _barClose(b) {
  return Number(b?.close ?? 0);
}

function _barIsGreen(b) {
  if (typeof b?.isGreen === 'boolean') return b.isGreen;
  return _barClose(b) >= _barOpen(b);
}

/**
 * Quét các đỉnh/đáy cục bộ trên chuỗi nến 1M (trước cụm 1-3 nến hiện tại đang xét quét)
 * để lập Bản Đồ Ổ Thanh Khoản SL Đám Đông (Đỉnh 1 - Đỉnh 2 / Đáy 1 - Đáy 2).
 */
function buildStopClusterMap({ allCandles = [], marketStructureData = null, maxClusterSpanPts = 4.2 } = {}) {
  const bars = Array.isArray(allCandles) ? allCandles : [];
  if (bars.length < 8) {
    return {
      twinPeakCluster: null,
      twinTroughCluster: null,
      overheadPoolPrice: marketStructureData?.nearestResistance?.price ?? null,
      underneathPoolPrice: marketStructureData?.nearestSupport?.price ?? null,
    };
  }

  // Không tính 2 nến cuối vào cấu trúc nền cũ để phát hiện trọn vẹn cú quét 1-3 nến vượt qua Đỉnh 1-2 / Đáy 1-2!
  const structEnd = Math.max(5, bars.length - 2);
  const localPeaks = [];
  const localTroughs = [];

  for (let i = 2; i < structEnd - 1; i++) {
    const h = _barHigh(bars[i]);
    const l = _barLow(bars[i]);
    if (
      h >= _barHigh(bars[i - 1]) &&
      h >= _barHigh(bars[i - 2]) &&
      h >= _barHigh(bars[i + 1])
    ) {
      if (localPeaks.length === 0 || i - localPeaks[localPeaks.length - 1].idx >= 3) {
        localPeaks.push({ idx: i, price: _round1(h), close: _barClose(bars[i]), time: bars[i].time || null });
      } else if (h > localPeaks[localPeaks.length - 1].price) {
        localPeaks[localPeaks.length - 1] = { idx: i, price: _round1(h), close: _barClose(bars[i]), time: bars[i].time || null };
      }
    }
    if (
      l <= _barLow(bars[i - 1]) &&
      l <= _barLow(bars[i - 2]) &&
      l <= _barLow(bars[i + 1])
    ) {
      if (localTroughs.length === 0 || i - localTroughs[localTroughs.length - 1].idx >= 3) {
        localTroughs.push({ idx: i, price: _round1(l), close: _barClose(bars[i]), time: bars[i].time || null });
      } else if (l < localTroughs[localTroughs.length - 1].price) {
        localTroughs[localTroughs.length - 1] = { idx: i, price: _round1(l), close: _barClose(bars[i]), time: bars[i].time || null };
      }
    }
  }

  let twinPeakCluster = null;
  if (localPeaks.length >= 2) {
    const p1 = localPeaks[localPeaks.length - 2];
    const p2 = localPeaks[localPeaks.length - 1];
    const diff = Number((p1.price - p2.price).toFixed(2)); // >0 means Peak 2 < Peak 1 (Lower High textbook retail short!)
    if (Math.abs(diff) <= maxClusterSpanPts && (p2.idx - p1.idx) >= 3) {
      const outerPeak = Math.max(p1.price, p2.price);
      const innerPeak = Math.min(p1.price, p2.price);
      twinPeakCluster = {
        type: p2.price < p1.price - 0.1 ? 'LOWER_HIGH_INDUCEMENT' : 'EQUAL_DOUBLE_TOP_POOL',
        peak1: p1,
        peak2: p2,
        innerPeak: _round1(innerPeak),
        outerPeak: _round1(outerPeak),
        spanPts: _round1(outerPeak - innerPeak),
        safeShortSlAnchor: _round1(outerPeak),
        sweepZoneLow: _round1(innerPeak + 0.2),
        sweepZoneHigh: _round1(outerPeak + 4.0),
      };
    }
  }

  let twinTroughCluster = null;
  if (localTroughs.length >= 2) {
    const t1 = localTroughs[localTroughs.length - 2];
    const t2 = localTroughs[localTroughs.length - 1];
    const diff = Number((t2.price - t1.price).toFixed(2)); // >0 means Trough 2 > Trough 1 (Higher Low textbook retail long!)
    if (Math.abs(diff) <= maxClusterSpanPts && (t2.idx - t1.idx) >= 3) {
      const outerTrough = Math.min(t1.price, t2.price);
      const innerTrough = Math.max(t1.price, t2.price);
      twinTroughCluster = {
        type: t2.price > t1.price + 0.1 ? 'HIGHER_LOW_INDUCEMENT' : 'EQUAL_DOUBLE_BOTTOM_POOL',
        trough1: t1,
        trough2: t2,
        innerTrough: _round1(innerTrough),
        outerTrough: _round1(outerTrough),
        spanPts: _round1(innerTrough - outerTrough),
        safeLongSlAnchor: _round1(outerTrough),
        sweepZoneHigh: _round1(innerTrough - 0.2),
        sweepZoneLow: _round1(outerTrough - 4.0),
      };
    }
  }

  const structPriorBars = bars.slice(Math.max(0, bars.length - 30), Math.max(1, bars.length - 3));
  const priorBoxHigh = structPriorBars.length >= 4 ? _round1(Math.max(...structPriorBars.map(_barHigh))) : null;
  const priorBoxLow = structPriorBars.length >= 4 ? _round1(Math.min(...structPriorBars.map(_barLow))) : null;

  const overheadPoolPrice = twinPeakCluster?.outerPeak
    ?? (Number.isFinite(priorBoxHigh) ? priorBoxHigh : (marketStructureData?.nearestResistance?.price ?? null));
  const underneathPoolPrice = twinTroughCluster?.outerTrough
    ?? (Number.isFinite(priorBoxLow) ? priorBoxLow : (marketStructureData?.nearestSupport?.price ?? null));

  return {
    twinPeakCluster,
    twinTroughCluster,
    localPeaks: localPeaks.slice(-4),
    localTroughs: localTroughs.slice(-4),
    priorBoxHigh,
    priorBoxLow,
    overheadPoolPrice,
    underneathPoolPrice,
  };
}

/**
 * Đánh giá toàn diện 5 chiều để phân biệt Fake Breakout (Quét SL) vs Real Breakout (Phá vỡ thật).
 */
function evaluateBreakoutAuthenticity({
  candle,
  allCandles = [],
  marketStructureData = null,
  flowData = null,
  ssiFlow = null,
  orderbook = null,
  pillarAnalysis = null,
  rawVN30Intraday1m = null,
  indicators = null,
  dominanceResult = null,
} = {}) {
  const cur = candle || (Array.isArray(allCandles) && allCandles.length ? allCandles[allCandles.length - 1] : null);
  if (!cur || !Array.isArray(allCandles) || allCandles.length < 8) {
    return {
      verdict: BREAKOUT_VERDICTS.NEUTRAL,
      trapDirectionBlocked: null,
      counterStrikeSignal: null,
      stopClusterMap: null,
      inducementAlert: null,
      firstBreakSnapback: null,
      evidence: [],
    };
  }

  const evidence = [];
  const clusterMap = buildStopClusterMap({ allCandles, marketStructureData });
  const { twinPeakCluster, twinTroughCluster, overheadPoolPrice, underneathPoolPrice } = clusterMap;

  const curClose = _barClose(cur);
  const curOpen = _barOpen(cur);
  const curHigh = _barHigh(cur);
  const curLow = _barLow(cur);
  const curVol = Math.max(0, Number(cur.volume || 0));
  const curBody = Math.abs(curClose - curOpen);
  const curUpperWick = Number.isFinite(Number(cur.upperWick)) ? Number(cur.upperWick) : (curHigh - Math.max(curOpen, curClose));
  const curLowerWick = Number.isFinite(Number(cur.lowerWick)) ? Number(cur.lowerWick) : (Math.min(curOpen, curClose) - curLow);

  const volSlice = allCandles.slice(-21, -1).map(b => Number(b.volume || 0)).filter(v => v > 0);
  const avgVol20 = volSlice.length >= 5
    ? volSlice.reduce((s, v) => s + v, 0) / volSlice.length
    : 1200;
  const volRatio = avgVol20 > 0 ? Number((curVol / avgVol20).toFixed(2)) : 1.0;

  // ── Tín hiệu dòng tiền SSI Khớp chủ động & VPS Sổ lệnh ──
  const ssiLong = Number(ssiFlow?.longVol ?? ssiFlow?.aggressiveBuyVol ?? 0);
  const ssiShort = Number(ssiFlow?.shortVol ?? ssiFlow?.aggressiveSellVol ?? 0);
  const hasSsi = (ssiLong + ssiShort) > 0;
  const ssiSellDominant = hasSsi && ssiShort > ssiLong * 1.10;
  const ssiBuyDominant = hasSsi && ssiLong > ssiShort * 1.10;

  const flowBear = Boolean(
    flowData?.delta?.trend === 'NEGATIVE' ||
    flowData?.delta?.trend === 'BEARISH' ||
    flowData?.supplyDemandMTF?.consensus === 'BEARISH' ||
    ssiSellDominant
  );
  const flowBull = Boolean(
    flowData?.delta?.trend === 'POSITIVE' ||
    flowData?.delta?.trend === 'BULLISH' ||
    flowData?.supplyDemandMTF?.consensus === 'BULLISH' ||
    ssiBuyDominant
  );

  const totalBook = Number(orderbook?.totalPending || 0) || (Number(orderbook?.bidVol || 0) + Number(orderbook?.askVol || 0));
  const spreadPts = (Number(orderbook?.bestAsk) > 0 && Number(orderbook?.bestBid) > 0)
    ? Number((Number(orderbook.bestAsk) - Number(orderbook.bestBid)).toFixed(2))
    : null;
  // Thị trường VN30F đặc trưng đánh lỏng vol: KHÔNG coi vol thấp đơn thuần là bẫy cấm lệnh; chỉ ghi nhận sổ lệnh rỗng khi spread dãn rộng bất thường
  const isThinBookVacuum = Boolean(
    (spreadPts !== null && spreadPts >= 0.7) ||
    (totalBook > 0 && totalBook <= 110 && curBody >= 2.2)
  );
  const askWallHeavy = Number(orderbook?.askPct || 0) >= 62 && totalBook > 250;
  const bidWallHeavy = Number(orderbook?.bidPct || 0) >= 62 && totalBook > 250;

  // ── Kiểm tra VN30 Spot & 7 Trụ (Phân kỳ Cơ sở – Phái sinh) ──
  let vn30ConfirmedNewHigh = null;
  let vn30ConfirmedNewLow = null;
  if (rawVN30Intraday1m && Array.isArray(rawVN30Intraday1m.c) && rawVN30Intraday1m.c.length >= 10) {
    const vc = rawVN30Intraday1m.c;
    const vh = rawVN30Intraday1m.h || vc;
    const vl = rawVN30Intraday1m.l || vc;
    const priorVn30Slice = vc.slice(Math.max(0, vc.length - 20), vc.length - 2);
    if (priorVn30Slice.length >= 5) {
      const priorVn30High = Math.max(...vh.slice(Math.max(0, vh.length - 20), vh.length - 2));
      const priorVn30Low = Math.min(...vl.slice(Math.max(0, vl.length - 20), vl.length - 2));
      const latestVn30High = Math.max(vh[vh.length - 1], vh[vh.length - 2] ?? vh[vh.length - 1]);
      const latestVn30Low = Math.min(vl[vl.length - 1], vl[vl.length - 2] ?? vl[vl.length - 1]);
      vn30ConfirmedNewHigh = latestVn30High >= priorVn30High - 0.1;
      vn30ConfirmedNewLow = latestVn30Low <= priorVn30Low + 0.1;
    }
  }

  const pillarsRejectLong = Boolean(
    pillarAnalysis &&
    ((pillarAnalysis.bearishCount || 0) >= 4 || pillarAnalysis.manipulationTrap?.blocksDirection === 'LONG')
  );
  const pillarsRejectShort = Boolean(
    pillarAnalysis &&
    ((pillarAnalysis.bullishCount || 0) >= 4 || pillarAnalysis.manipulationTrap?.blocksDirection === 'SHORT')
  );

  // ═══════════════════════════════════════════════════════════════════════
  // 1. PHÁT HIỆN MULTI-BAR SWING FAILURE PATTERN (SFP 1–4 NẾN) — QUÉT SL XONG ĐẢO CHIỀU!
  // Kịch bản kinh điển user mô tả:
  //   Đỉnh 1 -> Đỉnh 2 thấp hơn Đỉnh 1 -> Lái kéo vọt lên vượt cả Đỉnh 1 (0.2đ - 4.2đ) trong 1-4 nến
  //   quét sạch SL Short, rồi đóng nến đâm ngược trở lại dưới Đỉnh 1 -> BẪY FAKE BREAKOUT XÁC NHẬN!
  // ═══════════════════════════════════════════════════════════════════════
  const recent4 = allCandles.slice(-4);
  const refHigh = twinPeakCluster?.outerPeak ?? overheadPoolPrice;
  const refLow = twinTroughCluster?.outerTrough ?? underneathPoolPrice;

  if (Number.isFinite(refHigh)) {
    const maxRecent4High = Math.max(...recent4.map(_barHigh));
    const sweepAbovePts = Number((maxRecent4High - refHigh).toFixed(2));
    // Có ít nhất 1 nến trong 4 nến gần nhất đã nhú vượt qua Đỉnh 1 / cản trên từ 0.5đ -> 4.5đ (hốt ổ SL thật, lọc nhiễu 2 tick)
    const sweptAbove = sweepAbovePts >= 0.5 && sweepAbovePts <= 4.5;
    // Và nến hiện tại ĐÃ ĐÓNG CỬA CHUI NGƯỢC XUỐNG DƯỚI ĐỈNH 1 (Reclaim Inside) kèm dòng tiền & từ chối rõ!
    const hasReclaimVolBear = curVol >= 900 || volRatio >= 0.85;
    const reclaimedBelowPeak = curClose <= refHigh - 0.15 && hasReclaimVolBear && ((!_barIsGreen(cur) && curBody >= 0.4) || curUpperWick >= 1.1);
    const notStrongBullAcceptance = !(dominanceResult?.dayType === 'STRONG_BULL' && flowBull && !pillarsRejectLong && curUpperWick < 0.8);

    if (sweptAbove && reclaimedBelowPeak && notStrongBullAcceptance) {
      let sweepConf = 72;
      if (twinPeakCluster) {
        sweepConf += 10;
        evidence.push(`Quét sạch ổ SL cụm Đỉnh 1–2 (${twinPeakCluster.innerPeak}–${twinPeakCluster.outerPeak}) lên ${maxRecent4High.toFixed(1)} (+${sweepAbovePts}đ) rồi sập lại dưới ${refHigh}`);
      } else {
        evidence.push(`Fake Breakout cản ${refHigh}: nhú lên ${maxRecent4High.toFixed(1)} (+${sweepAbovePts}đ) rồi đóng nến chui ngược xuống ${curClose.toFixed(1)}`);
      }
      if (flowBear || askWallHeavy) { sweepConf += 8; evidence.push('Cung chủ động / Tường Ask đè xác nhận bẫy Bull Trap'); }
      if (pillarsRejectLong || vn30ConfirmedNewHigh === false) { sweepConf += 6; evidence.push('VN30 cơ sở / 7 Trụ KHÔNG vượt đỉnh theo F1 (Phân kỳ quét SL)'); }
      if (indicators?.macdAnalysis?.hasBearishDiv) { sweepConf += 5; evidence.push('Phân kỳ âm MACD tại đỉnh quét'); }

      return {
        verdict: BREAKOUT_VERDICTS.CONFIRMED_FAKE_BREAKOUT_BEARISH,
        trapDirectionBlocked: 'LONG',
        counterStrikeSignal: {
          type: 'STOP_HUNT_RECLAIM_SHORT',
          direction: 'SHORT',
          confidence: Math.min(95, sweepConf),
          sweptLevel: refHigh,
          sweepExtreme: _round1(maxRecent4High),
          slAnchor: _round1(maxRecent4High), // Đặt SL ngay trên đỉnh râu vừa quét sạch ổ thanh khoản!
          sweepDepthPts: sweepAbovePts,
          allowPostStopReclaimOverride: true,
          label: twinPeakCluster
            ? `🎯 SĂN HẬU QUÉT SL ĐỈNH 1-2: Vượt giả ${refHigh} lên ${maxRecent4High.toFixed(1)} rồi sập lại`
            : `🎯 FAKE BREAKOUT RECLAIM SHORT: Vượt giả ${refHigh} lên ${maxRecent4High.toFixed(1)} rồi sập lại`,
          reason: evidence.join(' | '),
        },
        stopClusterMap: clusterMap,
        inducementAlert: null,
        firstBreakSnapback: null,
        evidence,
      };
    }
  }

  // Chiều ngược lại đối xứng 100%: Đáy 1 -> Đáy 2 cao hơn Đáy 1 -> Đạp thủng cả Đáy 1 quét SL Long rồi rút lên đóng trên Đáy 1!
  if (Number.isFinite(refLow)) {
    const minRecent4Low = Math.min(...recent4.map(_barLow));
    const sweepBelowPts = Number((refLow - minRecent4Low).toFixed(2));
    const sweptBelow = sweepBelowPts >= 0.5 && sweepBelowPts <= 4.5;
    const hasReclaimVolBull = curVol >= 900 || volRatio >= 0.85;
    const reclaimedAboveTrough = curClose >= refLow + 0.15 && hasReclaimVolBull && ((_barIsGreen(cur) && curBody >= 0.4) || curLowerWick >= 1.1);
    const notStrongBearAcceptance = !(dominanceResult?.dayType === 'STRONG_BEAR' && flowBear && !pillarsRejectShort && curLowerWick < 0.8);

    if (sweptBelow && reclaimedAboveTrough && notStrongBearAcceptance) {
      let sweepConf = 72;
      if (twinTroughCluster) {
        sweepConf += 10;
        evidence.push(`Quét sạch ổ SL cụm Đáy 1–2 (${twinTroughCluster.outerTrough}–${twinTroughCluster.innerTrough}) xuống ${minRecent4Low.toFixed(1)} (-${sweepBelowPts}đ) rồi rút ngược lên trên ${refLow}`);
      } else {
        evidence.push(`Fake Breakdown hỗ trợ ${refLow}: nhúng xuống ${minRecent4Low.toFixed(1)} (-${sweepBelowPts}đ) rồi đóng nến vượt lại ${curClose.toFixed(1)}`);
      }
      if (flowBull || bidWallHeavy) { sweepConf += 8; evidence.push('Cầu chủ động / Tường Bid hấp thụ xác nhận bẫy Bear Trap'); }
      if (pillarsRejectShort || vn30ConfirmedNewLow === false) { sweepConf += 6; evidence.push('VN30 cơ sở / 7 Trụ KHÔNG thủng đáy theo F1 (Phân kỳ quét SL)'); }
      if (indicators?.macdAnalysis?.hasBullishDiv) { sweepConf += 5; evidence.push('Phân kỳ dương MACD tại đáy quét'); }

      return {
        verdict: BREAKOUT_VERDICTS.CONFIRMED_FAKE_BREAKDOWN_BULLISH,
        trapDirectionBlocked: 'SHORT',
        counterStrikeSignal: {
          type: 'STOP_HUNT_RECLAIM_LONG',
          direction: 'LONG',
          confidence: Math.min(95, sweepConf),
          sweptLevel: refLow,
          sweepExtreme: _round1(minRecent4Low),
          slAnchor: _round1(minRecent4Low), // Đặt SL ngay dưới đáy râu vừa quét sạch ổ thanh khoản!
          sweepDepthPts: sweepBelowPts,
          allowPostStopReclaimOverride: true,
          label: twinTroughCluster
            ? `🎯 SĂN HẬU QUÉT SL ĐÁY 1-2: Thủng giả ${refLow} xuống ${minRecent4Low.toFixed(1)} rồi kéo lại`
            : `🎯 FAKE BREAKDOWN RECLAIM LONG: Thủng giả ${refLow} xuống ${minRecent4Low.toFixed(1)} rồi kéo lại`,
          reason: evidence.join(' | '),
        },
        stopClusterMap: clusterMap,
        inducementAlert: null,
        firstBreakSnapback: null,
        evidence,
      };
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 2. KHI GIÁ ĐANG NẰM NGOÀI ĐỈNH / ĐÁY: PHÂN BIỆT "ĐANG KÉO QUÉT ẢO" VS "BREAKOUT THẬT"
  // ═══════════════════════════════════════════════════════════════════════
  const prev1 = allCandles[allCandles.length - 2];

  if (Number.isFinite(refHigh) && curClose > refHigh + 0.15) {
    let fakeScore = 0;
    let realScore = 0;

    const twoBarsHeldAbove = prev1 && _barClose(prev1) > refHigh + 0.2 && curClose >= _barClose(prev1) - 0.2;
    if (twoBarsHeldAbove) realScore += 35;
    if (volRatio >= 1.10 && !isThinBookVacuum) realScore += 25;
    if (flowBull && !askWallHeavy) realScore += 25;
    if (!pillarsRejectLong && vn30ConfirmedNewHigh !== false) realScore += 20;

    if (isThinBookVacuum) { fakeScore += 35; evidence.push(`Kéo vượt ${refHigh} trong trạng thái rỗng sổ lệnh / thiếu Vol (${volRatio}x MA20)`); }
    if (flowBear || askWallHeavy) { fakeScore += 28; evidence.push('Vượt đỉnh nhưng Cung chủ động / Tường Ask đè ngược'); }
    if (pillarsRejectLong || vn30ConfirmedNewHigh === false) { fakeScore += 28; evidence.push('F1 vượt đỉnh đơn độc, VN30 cơ sở / 7 Trụ không đồng thuận'); }
    if (indicators?.macdAnalysis?.hasBearishDiv || curUpperWick >= Math.max(1.0, curBody)) {
      fakeScore += 20;
      evidence.push('Râu trên bị ép hoặc phân kỳ âm động lượng tại vùng vượt đỉnh');
    }

    // Linh động cho thị trường VN lỏng vol: chỉ cảnh báo SUSPECTED_BULL_TRAP khi có XUNG ĐỘT THẬT SỰ (cả Cung đè/Tường Ask LẪN Trụ/VN30 phân kỳ), không báo bẫy chỉ vì vol lỏng!
    if (fakeScore >= 56 && fakeScore > realScore + 15) {
      return {
        verdict: BREAKOUT_VERDICTS.SUSPECTED_BULL_TRAP_IN_PROGRESS,
        trapDirectionBlocked: 'LONG',
        isSoftTrapWarning: true,
        counterStrikeSignal: null,
        watchForSweepReclaim: {
          side: 'SHORT',
          zonePrice: refHigh,
          sweepExtreme: curHigh,
          reason: evidence.join(' | '),
        },
        stopClusterMap: clusterMap,
        inducementAlert: null,
        firstBreakSnapback: null,
        evidence,
      };
    }

    if (realScore >= 70 && fakeScore < 30) {
      return {
        verdict: BREAKOUT_VERDICTS.CONFIRMED_REAL_BREAKOUT_UP,
        trapDirectionBlocked: 'SHORT',
        counterStrikeSignal: null,
        stopClusterMap: clusterMap,
        inducementAlert: null,
        firstBreakSnapback: null,
        evidence: [`Breakout tăng thật vượt ${refHigh} (Giữ giá + Vol ${volRatio}x + Cung cầu & Trụ đồng thuận)`],
      };
    }
  }

  if (Number.isFinite(refLow) && curClose < refLow - 0.15) {
    let fakeScore = 0;
    let realScore = 0;

    const twoBarsHeldBelow = prev1 && _barClose(prev1) < refLow - 0.2 && curClose <= _barClose(prev1) + 0.2;
    if (twoBarsHeldBelow) realScore += 35;
    if (volRatio >= 1.10 && !isThinBookVacuum) realScore += 25;
    if (flowBear && !bidWallHeavy) realScore += 25;
    if (!pillarsRejectShort && vn30ConfirmedNewLow !== false) realScore += 20;

    if (isThinBookVacuum) { fakeScore += 35; evidence.push(`Đạp thủng ${refLow} trong trạng thái rỗng sổ lệnh / thiếu Vol (${volRatio}x MA20)`); }
    if (flowBull || bidWallHeavy) { fakeScore += 28; evidence.push('Thủng đáy nhưng Cầu chủ động / Tường Bid đỡ gom ngược'); }
    if (pillarsRejectShort || vn30ConfirmedNewLow === false) { fakeScore += 28; evidence.push('F1 thủng đáy đơn độc, VN30 cơ sở / 7 Trụ không gãy theo'); }
    if (indicators?.macdAnalysis?.hasBullishDiv || curLowerWick >= Math.max(1.0, curBody)) {
      fakeScore += 20;
      evidence.push('Rút chân dưới hoặc phân kỳ dương động lượng tại vùng thủng đáy');
    }

    // Linh động cho thị trường VN lỏng vol: chỉ cảnh báo SUSPECTED_BEAR_TRAP khi có XUNG ĐỘT THẬT SỰ (cả Cầu gom/Tường Bid LẪN Trụ/VN30 phân kỳ)
    if (fakeScore >= 56 && fakeScore > realScore + 15) {
      return {
        verdict: BREAKOUT_VERDICTS.SUSPECTED_BEAR_TRAP_IN_PROGRESS,
        trapDirectionBlocked: 'SHORT',
        isSoftTrapWarning: true,
        counterStrikeSignal: null,
        watchForSweepReclaim: {
          side: 'LONG',
          zonePrice: refLow,
          sweepExtreme: curLow,
          reason: evidence.join(' | '),
        },
        stopClusterMap: clusterMap,
        inducementAlert: null,
        firstBreakSnapback: null,
        evidence,
      };
    }

    if (realScore >= 70 && fakeScore < 30) {
      return {
        verdict: BREAKOUT_VERDICTS.CONFIRMED_REAL_BREAKDOWN_DOWN,
        trapDirectionBlocked: 'LONG',
        counterStrikeSignal: null,
        stopClusterMap: clusterMap,
        inducementAlert: null,
        firstBreakSnapback: null,
        evidence: [`Breakdown giảm thật thủng ${refLow} (Giữ giá + Vol ${volRatio}x + Cung cầu & Trụ đồng thuận)`],
      };
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 3. CẢNH BÁO MỒI NHỬ ĐỈNH 2 < ĐỈNH 1 (INDUCEMENT) & GÃY NỀN KÉO GIẬT (SNAPBACK)
  // ═══════════════════════════════════════════════════════════════════════
  let inducementAlert = null;
  if (twinPeakCluster && curClose >= twinPeakCluster.innerPeak - 2.5 && curClose <= twinPeakCluster.outerPeak) {
    // Giá đang lởn vởn dưới cụm Đỉnh 1-2: nếu chưa có xu hướng giảm mạnh 5M + Flow bán rõ rệt,
    // cảnh báo nguy cơ lái kéo rướn vượt Đỉnh 1 để quét ổ SL trước khi rơi!
    const trend5m = indicators?.mtfContext?.trend5m || null;
    const vwapPx = marketStructureData?.vwap || null;
    const highSweepLikelihood = Boolean(
      trend5m !== 'BEAR' ||
      !flowBear ||
      (vwapPx && curClose > vwapPx) ||
      dominanceResult?.dayType === 'SIDEWAY'
    );
    inducementAlert = {
      forDirection: 'SHORT',
      cluster: twinPeakCluster,
      safeSlAnchor: twinPeakCluster.safeShortSlAnchor, // Bắt buộc đặt SL ngoài Đỉnh 1, CẤM đặt ở Đỉnh 2!
      shouldWaitSweepFirst: highSweepLikelihood,
      reason: `Ổ thanh khoản SL Đỉnh 1–2 (${twinPeakCluster.innerPeak}–${twinPeakCluster.outerPeak}) rất gần (${twinPeakCluster.spanPts}đ) — ${highSweepLikelihood ? 'Dễ kéo vượt Đỉnh 1 quét SL rồi mới sập, chờ quét xong hoặc xác nhận cung mạnh' : `Bắt buộc neo SL ngoài Đỉnh 1 (${twinPeakCluster.outerPeak})`}`,
    };
  } else if (twinTroughCluster && curClose <= twinTroughCluster.innerTrough + 2.5 && curClose >= twinTroughCluster.outerTrough) {
    const trend5m = indicators?.mtfContext?.trend5m || null;
    const vwapPx = marketStructureData?.vwap || null;
    const highSweepLikelihood = Boolean(
      trend5m !== 'BULL' ||
      !flowBull ||
      (vwapPx && curClose < vwapPx) ||
      dominanceResult?.dayType === 'SIDEWAY'
    );
    inducementAlert = {
      forDirection: 'LONG',
      cluster: twinTroughCluster,
      safeSlAnchor: twinTroughCluster.safeLongSlAnchor, // Bắt buộc đặt SL ngoài Đáy 1, CẤM đặt ở Đáy 2!
      shouldWaitSweepFirst: highSweepLikelihood,
      reason: `Ổ thanh khoản SL Đáy 1–2 (${twinTroughCluster.outerTrough}–${twinTroughCluster.innerTrough}) rất gần (${twinTroughCluster.spanPts}đ) — ${highSweepLikelihood ? 'Dễ đạp thủng Đáy 1 quét SL rồi mới kéo, chờ quét xong hoặc xác nhận cầu mạnh' : `Bắt buộc neo SL ngoài Đáy 1 (${twinTroughCluster.outerTrough})`}`,
    };
  }

  // 4. First-Break Snapback Risk (Vừa đâm gãy nền với nến dãn xa EMA9 + Vacuum / Bid đỡ -> dễ bị kéo giật ngược 5-10đ!)
  let firstBreakSnapback = null;
  const ema9Px = indicators?.ema9 ?? indicators?.ma9 ?? null;
  const distFromEma9 = ema9Px !== null ? Number((curClose - ema9Px).toFixed(2)) : 0;
  const last3 = allCandles.slice(-3);
  const drop3Pts = last3.length >= 2 ? Number((_barOpen(last3[0]) - curClose).toFixed(2)) : 0;
  const surge3Pts = last3.length >= 2 ? Number((curClose - _barOpen(last3[0])).toFixed(2)) : 0;

  if (!_barIsGreen(cur) && drop3Pts >= 3.8 && (distFromEma9 <= -2.6 || isThinBookVacuum || bidWallHeavy)) {
    firstBreakSnapback = {
      blockedChaseDirection: 'SHORT',
      drop3Pts,
      distFromEma9,
      recommendedRetestWaitMs: 10 * 60 * 1000, // Mở rộng cửa sổ canh hồi test lại nền gãy lên 10 phút!
      reason: `Giá vừa gãy gắt -${drop3Pts}đ (cách EMA9 ${distFromEma9}đ${isThinBookVacuum ? ', rỗng sổ lệnh' : ''}) — Nguy cơ bị kéo giật ngược 5–9đ quét SL, chờ nhịp hồi test nền suy yếu mới SHORT!`,
    };
  } else if (_barIsGreen(cur) && surge3Pts >= 3.8 && (distFromEma9 >= 2.6 || isThinBookVacuum || askWallHeavy)) {
    firstBreakSnapback = {
      blockedChaseDirection: 'LONG',
      surge3Pts,
      distFromEma9,
      recommendedRetestWaitMs: 10 * 60 * 1000,
      reason: `Giá vừa kéo thốc +${surge3Pts}đ (cách EMA9 +${distFromEma9}đ${isThinBookVacuum ? ', rỗng sổ lệnh' : ''}) — Nguy cơ bị giật rũ 5–9đ quét SL, chờ nhịp chỉnh test nền mới LONG!`,
    };
  }

  return {
    verdict: BREAKOUT_VERDICTS.NEUTRAL,
    trapDirectionBlocked: null,
    counterStrikeSignal: null,
    stopClusterMap: clusterMap,
    inducementAlert,
    firstBreakSnapback,
    evidence,
  };
}

module.exports = {
  BREAKOUT_VERDICTS,
  buildStopClusterMap,
  evaluateBreakoutAuthenticity,
};
