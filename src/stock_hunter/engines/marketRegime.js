/**
 * AI STOCK HUNTER V3.0 - Market Regime & Breadth Engine
 * - Tách rạch ròi Market Regime (8 trạng thái) và Liquidity Label (DRY/LOW/NORMAL/HIGH)
 * - Fail-closed -> UNKNOWN khi thiếu benchmark hoặc coverage < 90% (Test D07, M06)
 * - V3.0 (Fix P1-04):
 *   + Lọc nến VNINDEX đã đóng (< hôm nay) trước khi tính MA20/MA50/ATR/MedianVol
 *   + Cấm fallback sang volume cả ngày hôm qua chia elapsedWeight khi `vnindexLive` lỗi lúc sáng!
 *   + Bổ sung thanh khoản khớp lệnh sạch từ tổng 131 mã Universe & tổng khối ngoại toàn sàn
 *   + Gắn Macro 08:00 & VN30F Cross-Market Context vào snapshot Market Regime
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { getSessionElapsedWeight, toVnComponents, sessionAt, isMarketOpenForOrder } = require('../core/calendar');
const { computeSMASeries, computeMASlopePct, computeWilderATR, median } = require('./features');

const REGIME_EXPOSURE_CAPS = {
  UPTREND_STRONG: 1.0,
  UPTREND_WEAK: 0.60,
  RANGE_WIDE: 0.60,
  RANGE_NARROW: 0.30,
  DOWNTREND: 0.20,
  RECOVERY: 0.40,
  PANIC: 0.0,
  UNKNOWN: 0.0,
};

function classifyLiquidityLabel(liquidityRatio) {
  if (!Number.isFinite(liquidityRatio)) return 'UNKNOWN';
  if (liquidityRatio < 0.75) return 'DRY';
  if (liquidityRatio < 0.90) return 'LOW';
  if (liquidityRatio <= 1.20) return 'NORMAL';
  return 'HIGH';
}

/**
 * Tính độ rộng (Breadth), thanh khoản khớp lệnh sạch & tổng khối ngoại trên tập Universe
 */
function computeUniverseBreadth(featureList = [], expectedUniverseCount = 0) {
  const valid = featureList.filter(f => f && Number.isFinite(f.currentPrice) && f.currentPrice > 0);
  const validCount = valid.length;
  const expected = expectedUniverseCount > 0 ? expectedUniverseCount : validCount;
  const coverage = expected > 0 ? validCount / expected : 0;

  let advancing = 0;
  let declining = 0;
  let unchanged = 0;
  let aboveMA20 = 0;
  let ma20ValidCount = 0;
  let aboveMA50 = 0;
  let ma50ValidCount = 0;
  let limitDownCount = 0;
  let universeMatchedValueVnd = 0;
  let universeMedianVal20Vnd = 0;
  let marketForeignNetVnd = 0;
  let foreignCount = 0;
  const returns = [];

  for (const f of valid) {
    const chg = f.changePct || 0;
    returns.push(chg);
    if (chg > 0.05) advancing++;
    else if (chg < -0.05) declining++;
    else unchanged++;

    if (f.daily?.ma20) {
      ma20ValidCount++;
      if (f.currentPrice >= f.daily.ma20) aboveMA20++;
    }
    if (f.daily?.ma50) {
      ma50ValidCount++;
      if (f.currentPrice >= f.daily.ma50) aboveMA50++;
    }
    if (chg <= -6.5) limitDownCount++;

    if (Number.isFinite(f.matchedValueVnd) && f.matchedValueVnd > 0) {
      universeMatchedValueVnd += f.matchedValueVnd;
    }
    if (Number.isFinite(f.daily?.medianVal20) && f.daily.medianVal20 > 0) {
      universeMedianVal20Vnd += f.daily.medianVal20;
    }
    if (Number.isFinite(f.foreignNetValueVnd)) {
      marketForeignNetVnd += f.foreignNetValueVnd;
      foreignCount++;
    }
  }

  const decPlusAdv = advancing + declining;
  const advanceRatio = decPlusAdv > 0 ? parseFloat((advancing / decPlusAdv).toFixed(3)) : null;
  const pctAboveMA20 = ma20ValidCount > 0 ? parseFloat(((aboveMA20 / ma20ValidCount) * 100).toFixed(1)) : null;
  const pctAboveMA50 = ma50ValidCount > 0 ? parseFloat(((aboveMA50 / ma50ValidCount) * 100).toFixed(1)) : null;
  const medianReturnPct = returns.length > 0 ? parseFloat((median(returns) || 0).toFixed(2)) : null;

  return {
    validCount,
    expectedCount: expected,
    coverage: parseFloat(coverage.toFixed(3)),
    advancing,
    declining,
    unchanged,
    advanceRatio,
    pctAboveMA20,
    pctAboveMA50,
    limitDownCount,
    medianReturnPct,
    universeMatchedValueVnd: Math.round(universeMatchedValueVnd),
    universeMedianVal20Vnd: Math.round(universeMedianVal20Vnd),
    marketForeignNetBil: foreignCount > 0 ? parseFloat((marketForeignNetVnd / 1e9).toFixed(1)) : null,
  };
}

/**
 * Phân loại Market Regime với rule resolution rõ ràng + Hysteresis
 */
function classifyMarketRegime({
  vnindexBars = [],
  vnindexLive = null,
  marketLiquidity = null,
  featureList = [],
  expectedUniverseCount = 0,
  priorRegimeState = null,
  macroContext = null,
  derivContext = null,
  asOf = new Date(),
}) {
  const cfg = STOCK_HUNTER_CONFIG.market;
  const breadth = computeUniverseBreadth(featureList, expectedUniverseCount);

  if (!Array.isArray(vnindexBars) || vnindexBars.length < 50 || breadth.coverage < cfg.minMarketCoverage) {
    return {
      asOf: asOf.toISOString(),
      regime: 'UNKNOWN',
      baseRegime: 'UNKNOWN',
      liquidityLabel: 'UNKNOWN',
      exposureCap: 0,
      confidence: 'LOW',
      concentrationFlag: false,
      breadth,
      vnindex: vnindexLive || null,
      liquidityRatio: null,
      macroContext,
      derivContext,
      reasonCodes: [
        !Array.isArray(vnindexBars) || vnindexBars.length < 50 ? 'BENCHMARK_HISTORY_INSUFFICIENT' : null,
        breadth.coverage < cfg.minMarketCoverage ? `BREADTH_COVERAGE_LOW_${(breadth.coverage * 100).toFixed(1)}%` : null,
      ].filter(Boolean),
      pendingTransition: null,
    };
  }

  const vnNow = toVnComponents(asOf);
  const session = sessionAt(asOf, 'HOSE');
  const isIntradayOpen = isMarketOpenForOrder(session) || session === 'LUNCH_BREAK';

  // V3.0 (Fix P1-04): Lọc nến VNINDEX đã đóng (< hôm nay) nếu đủ 50 nến
  const strictlyClosedVni = vnindexBars.filter(b => !b.dateStr || b.dateStr < vnNow.dateStr);
  const closedVniBars = strictlyClosedVni.length >= 50 ? strictlyClosedVni : vnindexBars;

  const closes = closedVniBars.map(b => b.close);
  const ma20Series = computeSMASeries(closes, 20);
  const ma50Series = computeSMASeries(closes, 50);
  const ma20 = ma20Series[ma20Series.length - 1];
  const ma50 = ma50Series[ma50Series.length - 1];
  const slopeMA20 = computeMASlopePct(ma20Series, 5);
  const atrVni = computeWilderATR(closedVniBars, 14);

  const lastClosedVni = closedVniBars[closedVniBars.length - 1];
  const currentIndex = vnindexLive?.index > 0 ? vnindexLive.index : lastClosedVni.close;
  const indexChangePct = vnindexLive?.changePct ?? (
    closedVniBars.length >= 2
      ? parseFloat((((currentIndex - closedVniBars[closedVniBars.length - 2].close) / closedVniBars[closedVniBars.length - 2].close) * 100).toFixed(2))
      : 0
  );

  // V3.0 (Fix P1-04): Tính Liquidity Ratio chuẩn theo cùng giờ — KHÔNG lấy volume cả ngày hôm qua chia elapsedWeight lúc sáng!
  const histVols = closedVniBars.slice(-20).map(b => b.volume).filter(v => v > 0);
  const medVniVol = median(histVols);
  const elapsedWeight = getSessionElapsedWeight(asOf);
  let liquidityRatio = null;

  if (medVniVol && medVniVol > 0) {
    if (vnindexLive && Number.isFinite(vnindexLive.volumeShares) && vnindexLive.volumeShares > 0) {
      const expectedAtTime = medVniVol * Math.max(0.05, elapsedWeight);
      liquidityRatio = parseFloat((vnindexLive.volumeShares / expectedAtTime).toFixed(2));
    } else if (!isIntradayOpen && lastClosedVni.volume > 0) {
      // Sau đóng cửa hoặc cuối tuần/backtest EOD: so sánh full-day với full-day median
      liquidityRatio = parseFloat((lastClosedVni.volume / medVniVol).toFixed(2));
    } else if (isIntradayOpen && breadth.universeMatchedValueVnd > 0 && breadth.universeMedianVal20Vnd > 0) {
      // Fallback sạch trong phiên từ tổng GT khớp lệnh 131 mã (loại trừ thỏa thuận!)
      const expectedUniVal = breadth.universeMedianVal20Vnd * Math.max(0.05, elapsedWeight);
      liquidityRatio = parseFloat((breadth.universeMatchedValueVnd / expectedUniVal).toFixed(2));
    }
  }
  const liquidityLabel = classifyLiquidityLabel(liquidityRatio);

  // Phát hiện Index Concentration (trụ kéo xanh nhưng đa số mã đỏ, Test M01)
  const concentrationFlag = indexChangePct >= 0.25 && breadth.advanceRatio !== null && breadth.advanceRatio < 0.42;

  const last20 = closedVniBars.slice(-20);
  const max20 = Math.max(...last20.map(b => b.high));
  const min20 = Math.min(...last20.map(b => b.low));
  const range20Pct = min20 > 0 ? ((max20 - min20) / min20) * 100 : 0;

  // ── RULE RESOLUTION ORDER ──
  const reasonCodes = [];
  let candidateRegime = 'RANGE_NARROW';

  const isPanic =
    (indexChangePct <= -2.0 && breadth.advanceRatio !== null && breadth.advanceRatio <= 0.20) ||
    (breadth.limitDownCount >= Math.max(8, Math.round(breadth.validCount * 0.08))) ||
    (indexChangePct <= -2.5 && liquidityLabel === 'HIGH');

  if (isPanic) {
    candidateRegime = 'PANIC';
    reasonCodes.push('SYSTEMIC_SELLOFF_PANIC');
  } else if (
    (priorRegimeState?.baseRegime === 'DOWNTREND' || priorRegimeState?.baseRegime === 'PANIC') &&
    currentIndex > ma20 &&
    breadth.advanceRatio !== null && breadth.advanceRatio >= 0.58 &&
    indexChangePct >= 0.8
  ) {
    candidateRegime = 'RECOVERY';
    reasonCodes.push('RECLAIM_AFTER_DOWNTREND');
  } else if (
    currentIndex > ma20 &&
    ma20 > ma50 &&
    slopeMA20 !== null && slopeMA20 > 0.15 &&
    breadth.pctAboveMA20 !== null && breadth.pctAboveMA20 >= 58 &&
    !concentrationFlag &&
    (liquidityRatio === null || liquidityRatio >= 0.95)
  ) {
    candidateRegime = 'UPTREND_STRONG';
    reasonCodes.push('TREND_AND_BREADTH_ALIGNED');
  } else if (
    currentIndex > ma20 &&
    (ma20 >= ma50 * 0.99) &&
    (breadth.pctAboveMA20 === null || breadth.pctAboveMA20 >= 42)
  ) {
    candidateRegime = 'UPTREND_WEAK';
    if (concentrationFlag) reasonCodes.push('INDEX_CONCENTRATION_PILLARS_PULL');
    if (liquidityLabel === 'DRY' || liquidityLabel === 'LOW') reasonCodes.push(`LIQUIDITY_${liquidityLabel}`);
  } else if (
    currentIndex < ma20 &&
    (slopeMA20 !== null && slopeMA20 < -0.25) &&
    (breadth.pctAboveMA20 === null || breadth.pctAboveMA20 < 45)
  ) {
    candidateRegime = 'DOWNTREND';
    reasonCodes.push('INDEX_BELOW_FALLING_MA20');
  } else {
    candidateRegime = range20Pct >= 4.0 ? 'RANGE_WIDE' : 'RANGE_NARROW';
    reasonCodes.push(range20Pct >= 4.0 ? 'SIDEWAY_WIDE_BAND' : 'SIDEWAY_COMPRESSED');
  }

  // Cảnh báo thêm từ Smart Money / Macro / VN30F
  if (breadth.marketForeignNetBil !== null && breadth.marketForeignNetBil <= -800) {
    reasonCodes.push(`FOREIGN_MARKET_HEAVY_SELL_${breadth.marketForeignNetBil}B`);
  }
  if (macroContext?.flags?.length) {
    reasonCodes.push(...macroContext.flags);
  }
  if (derivContext?.derivLeadDownRisk) {
    reasonCodes.push('DERIV_LEAD_DOWN_RISK');
  }

  // ── HYSTERESIS (Test M04) — chỉ áp dụng trong cùng phiên/ngày gần nhất, không giữ trạng thái cũ qua ngày khác! ──
  let finalRegime = candidateRegime;
  let pendingTransition = null;

  const priorAsOfDate = priorRegimeState?.asOf ? toVnComponents(new Date(priorRegimeState.asOf)).dateStr : null;
  const isSameDayPrior = !priorAsOfDate || priorAsOfDate === vnNow.dateStr;

  if (priorRegimeState && isSameDayPrior && priorRegimeState.baseRegime && priorRegimeState.baseRegime !== 'UNKNOWN') {
    const prev = priorRegimeState.baseRegime;
    if (candidateRegime !== prev && candidateRegime !== 'PANIC') {
      const prevPending = priorRegimeState.pendingTransition;
      if (prevPending && prevPending.target === candidateRegime && prevPending.count >= 1) {
        finalRegime = candidateRegime;
      } else {
        finalRegime = prev;
        pendingTransition = { target: candidateRegime, count: 1 };
        reasonCodes.push(`HYSTERESIS_HOLD_${prev}_PENDING_${candidateRegime}`);
      }
    }
  }

  const confidence = breadth.coverage >= 0.95 && liquidityRatio !== null
    ? (concentrationFlag ? 'MEDIUM' : 'HIGH')
    : 'MEDIUM';

  return {
    asOf: asOf.toISOString(),
    regime: finalRegime,
    baseRegime: finalRegime,
    candidateRegime,
    liquidityLabel,
    liquidityRatio,
    exposureCap: REGIME_EXPOSURE_CAPS[finalRegime] ?? 0,
    confidence,
    concentrationFlag,
    breadth,
    vnindex: {
      index: currentIndex,
      changePct: indexChangePct,
      ma20: Math.round(ma20 * 100) / 100,
      ma50: Math.round(ma50 * 100) / 100,
      slopeMA20: slopeMA20 !== null ? parseFloat(slopeMA20.toFixed(2)) : null,
      atr14: atrVni.atr ? parseFloat(atrVni.atr.toFixed(2)) : null,
      range20Pct: parseFloat(range20Pct.toFixed(2)),
    },
    marketLiquidity,
    macroContext,
    derivContext,
    reasonCodes,
    pendingTransition,
  };
}

module.exports = {
  REGIME_EXPOSURE_CAPS,
  classifyLiquidityLabel,
  computeUniverseBreadth,
  classifyMarketRegime,
};
