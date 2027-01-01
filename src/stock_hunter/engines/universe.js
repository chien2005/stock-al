/**
 * AI STOCK HUNTER V3.1 - Universe & Adaptive Liquidity / 2-Tier Quality Gate Engine
 * Nâng cấp V3.1 (Adaptive Liquidity):
 * - KHÔNG dùng ngưỡng thanh khoản cứng nhắc 20-25 tỷ mọi thời điểm!
 * - Tự động tính ngưỡng sàn thanh khoản ĐỘNG theo mặt bằng thanh khoản 20 phiên của toàn rổ (`uniMedianVal20`):
 *     + dynamicMinVal = clamp(uniMedianVal20 * 0.22, 4 tỷ, 20 tỷ)
 *     + dynamicTierBMinVal = clamp(uniMedianVal20 * 0.25, 5 tỷ, 25 tỷ)
 * - Kết hợp xu hướng thanh khoản tương đối của chính mã đó (MA9 / MA20 / MA50 GTGD):
 *     + Dù thị trường cạn khiến GTGD dưới ngưỡng động, nếu mã vẫn >= sàn an toàn 3 tỷ VÀ thanh khoản đang cải thiện
 *       (MA9 >= 1.15 * MA20 hoặc hôm nay >= dynamicMinVal) -> vẫn mở khóa để không bỏ lỡ cổ phiếu dẫn dắt sớm!
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { SEED_INSTRUMENTS } = require('../config/universeSeed');
const { getQualityProfile } = require('../config/qualityProfiles');
const { detectWashTradingBoCung } = require('./antiSharkEngine');

function computeMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function computeMean(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function computeSymbolLiquidityMetrics(dailyBars = []) {
  const validBars = Array.isArray(dailyBars) ? dailyBars : [];
  const valOf = b => b.matchedValueVnd || (b.close * b.volume);
  const vals9 = validBars.slice(-9).map(valOf);
  const vals20 = validBars.slice(-20).map(valOf);
  const vals50 = validBars.slice(-50).map(valOf);

  const medianValue20 = computeMedian(vals20);
  const maValue9 = computeMean(vals9);
  const maValue20 = computeMean(vals20);
  const maValue50 = computeMean(vals50);
  const liqRatio9vs20 = maValue20 > 0 ? parseFloat((maValue9 / maValue20).toFixed(2)) : null;
  const liqRatio20vs50 = maValue50 > 0 ? parseFloat((maValue20 / maValue50).toFixed(2)) : null;

  return {
    medianValue20,
    maValue9,
    maValue20,
    maValue50,
    liqRatio9vs20,
    liqRatio20vs50,
  };
}

/**
 * Tính mặt bằng thanh khoản động của toàn rổ tại thời điểm hiện tại
 */
function computeMarketLiquidityContext(dailyBarsBySymbol = {}, instruments = SEED_INSTRUMENTS) {
  const cfg = STOCK_HUNTER_CONFIG.universe;
  const med20List = [];
  let sumMa20 = 0;
  let sumMa50 = 0;

  for (const inst of instruments) {
    if (inst.trackOnly || !cfg.supportedExchanges.includes((inst.exchange || 'HOSE').toUpperCase())) continue;
    const bars = dailyBarsBySymbol[inst.symbol] || [];
    if (bars.length < 15) continue;
    const m = computeSymbolLiquidityMetrics(bars);
    if (m.medianValue20 > 0) {
      med20List.push(m.medianValue20);
      sumMa20 += m.maValue20;
      sumMa50 += m.maValue50;
    }
  }

  if (med20List.length < 10) {
    return {
      sampleSize: med20List.length,
      universeMedianVal20Vnd: null,
      marketLiq20vs50Ratio: null,
      dynamicMinValVnd: cfg.minMedianMatchedValue20dVnd,
      dynamicTierBMinValVnd: cfg.tierBMinMedianValue20dVnd,
    };
  }

  const universeMedianVal20Vnd = computeMedian(med20List);
  const marketLiq20vs50Ratio = sumMa50 > 0 ? parseFloat((sumMa20 / sumMa50).toFixed(2)) : null;

  const dynamicMinValVnd = Math.round(clamp(
    universeMedianVal20Vnd * (cfg.dynamicLiqRatioOfUniverseMedian || 0.22),
    cfg.dynamicLiqFloorVnd || 4_000_000_000,
    cfg.dynamicLiqCapVnd || 20_000_000_000
  ));

  const dynamicTierBMinValVnd = Math.round(clamp(
    universeMedianVal20Vnd * (cfg.tierBDynamicLiqRatio || 0.25),
    cfg.tierBDynamicLiqFloorVnd || 5_000_000_000,
    cfg.tierBDynamicLiqCapVnd || 25_000_000_000
  ));

  return {
    sampleSize: med20List.length,
    universeMedianVal20Vnd: Math.round(universeMedianVal20Vnd),
    universeMedianVal20Bil: parseFloat((universeMedianVal20Vnd / 1e9).toFixed(1)),
    marketLiq20vs50Ratio,
    dynamicMinValVnd,
    dynamicMinValBil: parseFloat((dynamicMinValVnd / 1e9).toFixed(1)),
    dynamicTierBMinValVnd,
    dynamicTierBMinValBil: parseFloat((dynamicTierBMinValVnd / 1e9).toFixed(1)),
  };
}

/**
 * Đánh giá chất lượng & thanh khoản động cho 1 mã cổ phiếu theo Hard Gates U01-U08
 */
function evaluateInstrumentGates(instrument, dailyBars = [], realtimeQuote = null, metadataOverride = {}, marketLiqContext = null) {
  const cfg = STOCK_HUNTER_CONFIG.universe;
  const failReasons = [];

  const exchange = (realtimeQuote?.exchange || instrument.exchange || 'HOSE').toUpperCase();
  const status = (metadataOverride.status || 'ACTIVE').toUpperCase();

  // U01: Exchange support (HOSE / HNX mặc định; UPCoM tách riêng trackOnly)
  if (!cfg.supportedExchanges.includes(exchange)) {
    failReasons.push(`U01_UNSUPPORTED_EXCHANGE_${exchange}`);
  }

  // U02: Trạng thái giao dịch (đình chỉ / hạn chế / cảnh báo / kiểm soát)
  if (['SUSPENDED', 'HALTED', 'RESTRICTED', 'WARNING', 'CONTROL'].includes(status)) {
    failReasons.push(`U02_TRADING_STATUS_${status}`);
  }

  // U03: Độ dài lịch sử nến Ngày
  const validBars = Array.isArray(dailyBars) ? dailyBars : [];
  if (validBars.length < cfg.minDailyBars) {
    failReasons.push(`U03_INSUFFICIENT_HISTORY_${validBars.length}_OF_${cfg.minDailyBars}`);
  }

  // U04: Thanh khoản ĐỘNG theo mặt bằng thị trường & xu hướng MA9/MA20/MA50 của chính mã đó
  const liq = computeSymbolLiquidityMetrics(validBars);
  const absFloor = cfg.absoluteMinMatchedValueVnd || 3_000_000_000;
  const effectiveMinVal = marketLiqContext?.dynamicMinValVnd || cfg.minMedianMatchedValue20dVnd;
  const effectiveTierBMinVal = marketLiqContext?.dynamicTierBMinValVnd || cfg.tierBMinMedianValue20dVnd;
  const todayVal = realtimeQuote?.matchedValueVnd || 0;

  const isLiquidityImproving =
    (liq.liqRatio9vs20 !== null && liq.liqRatio9vs20 >= 1.15) ||
    (liq.liqRatio20vs50 !== null && liq.liqRatio20vs50 >= 1.05 && liq.medianValue20 >= absFloor * 1.3) ||
    todayVal >= effectiveMinVal;

  const passesDynamicU04 =
    validBars.length < 15 ||
    liq.medianValue20 >= effectiveMinVal ||
    (liq.medianValue20 >= absFloor && isLiquidityImproving);

  if (!passesDynamicU04) {
    failReasons.push(`U04_LOW_LIQUIDITY_${(liq.medianValue20 / 1e9).toFixed(1)}B_REQ_${(effectiveMinVal / 1e9).toFixed(1)}B`);
  }

  // U05: Giá tối thiểu & vốn hóa
  const latestPrice = realtimeQuote?.priceVnd || (validBars.length > 0 ? validBars[validBars.length - 1].close : 0);
  if (latestPrice > 0 && latestPrice < cfg.minPriceVnd) {
    failReasons.push(`U05_PENNY_PRICE_${latestPrice}`);
  }
  if (Number.isFinite(metadataOverride.marketCapVnd) && metadataOverride.marketCapVnd < cfg.minMarketCapVnd) {
    failReasons.push('U05_LOW_MARKET_CAP');
  }

  // U06 / U07: Material risk event, Blacklist & 2-Tier Quality Classification
  if (metadataOverride.materialEventBlock === true) {
    failReasons.push('U07_MATERIAL_EVENT_BLOCK');
  }
  if (metadataOverride.fundamentalClass === 'PUMP_DUMP_BLACKLIST') {
    failReasons.push('U06_PUMP_DUMP_BLACKLIST');
  }

  let qualityState = 'UNKNOWN';
  let qualityTier = 'UNVERIFIED';

  if (Number.isFinite(metadataOverride.qualityScore) && Number.isFinite(metadataOverride.qualityCoverage)) {
    if (metadataOverride.qualityCoverage < cfg.minQualityCoverage) {
      qualityState = 'QUALITY_COVERAGE_LOW';
      qualityTier = 'FAIL';
      failReasons.push('U06_QUALITY_COVERAGE_LOW');
    } else if (metadataOverride.qualityScore < cfg.minQualityScore) {
      qualityState = 'QUALITY_FAIL';
      qualityTier = 'FAIL';
      failReasons.push('U06_QUALITY_SCORE_LOW');
    } else {
      qualityState = 'QUALITY_TIER_A';
      qualityTier = 'TIER_A';
    }
  } else {
    // V3.1 Tier B Auto-Screened Adaptive Liquid: linh hoạt theo thanh khoản thị trường + MA9/MA20/MA50
    const passesTierBLiq =
      liq.medianValue20 >= effectiveTierBMinVal ||
      (liq.medianValue20 >= absFloor && isLiquidityImproving);

    const passesTierB =
      cfg.supportedExchanges.includes(exchange) &&
      status === 'ACTIVE' &&
      validBars.length >= (cfg.tierBMinDailyBars || 120) &&
      passesTierBLiq &&
      latestPrice >= (cfg.tierBMinPriceVnd || 7000);

    if (passesTierB) {
      qualityState = 'QUALITY_TIER_B';
      qualityTier = 'TIER_B';
    } else if (cfg.requireVerifiedQualityProfile) {
      qualityState = 'UNKNOWN';
      qualityTier = 'UNVERIFIED';
    }
  }

  // U08: Spread quá rộng hoặc sàn mất thanh khoản
  if (realtimeQuote) {
    if (realtimeQuote.isLimitDownLocked) {
      failReasons.push('U08_LIMIT_DOWN_LOCKED');
    }
    if (realtimeQuote.spreadPct !== null && realtimeQuote.spreadPct > 2.5) {
      failReasons.push(`U08_WIDE_SPREAD_${realtimeQuote.spreadPct}%`);
    }
  }

  // U09: Bộ lọc toán học chống Bo Cung / Quay tay vẽ nến (bắt SBT, NAB, SSB, PDR...)
  const boCungCheck = detectWashTradingBoCung({
    bars: validBars,
    tv20Bil: liq.medianValue20 / 1e9,
    isVn30: Boolean(instrument.isVn30),
  });
  if (boCungCheck.isBoCung) {
    failReasons.push('U09_BO_CUNG_WASH_TRADE');
  }

  const qualityPermitted = cfg.requireVerifiedQualityProfile
    ? qualityState === 'QUALITY_TIER_A'
    : (qualityState === 'QUALITY_TIER_A' || qualityState === 'QUALITY_TIER_B');

  return {
    symbol: instrument.symbol,
    sector: instrument.sector,
    sectorCode: instrument.sectorCode,
    exchange,
    isVn30: Boolean(instrument.isVn30),
    trackOnly: Boolean(instrument.trackOnly || !cfg.supportedExchanges.includes(exchange)),
    riskCluster: instrument.riskCluster,
    eligibleForBuy: failReasons.length === 0 && qualityPermitted,
    failReasons,
    medianValue20Bil: parseFloat((liq.medianValue20 / 1e9).toFixed(2)),
    maValue9Bil: parseFloat((liq.maValue9 / 1e9).toFixed(2)),
    maValue20Bil: parseFloat((liq.maValue20 / 1e9).toFixed(2)),
    maValue50Bil: parseFloat((liq.maValue50 / 1e9).toFixed(2)),
    liqRatio9vs20: liq.liqRatio9vs20,
    liqRatio20vs50: liq.liqRatio20vs50,
    historyBarsCount: validBars.length,
    fundamentalClass: metadataOverride.fundamentalClass || null,
    isBoCung: boCungCheck.isBoCung,
    qualityState,
    qualityTier,
  };
}

/**
 * Lọc toàn bộ Seed Universe tại thời điểm hiện tại với ngưỡng thanh khoản ĐỘNG
 */
function buildActiveUniverse(dailyBarsBySymbol = {}, quotesBySymbol = new Map(), metadataBySymbol = {}, instruments = SEED_INSTRUMENTS) {
  const activeSeed = Array.isArray(instruments) && instruments.length > 0 ? instruments : SEED_INSTRUMENTS;
  const marketLiqContext = computeMarketLiquidityContext(dailyBarsBySymbol, activeSeed);
  const eligible = [];
  const rejected = [];
  let tradeableSeedCount = 0;

  for (const inst of activeSeed) {
    const bars = dailyBarsBySymbol[inst.symbol] || [];
    const quote = quotesBySymbol instanceof Map ? quotesBySymbol.get(inst.symbol) : quotesBySymbol[inst.symbol];
    const profile = getQualityProfile(inst.symbol);
    const meta = {
      ...profile,
      ...(metadataBySymbol[inst.symbol] || {}),
    };
    const evalRes = evaluateInstrumentGates(inst, bars, quote, meta, marketLiqContext);
    if (!evalRes.trackOnly) tradeableSeedCount++;
    if (evalRes.eligibleForBuy) {
      eligible.push(evalRes);
    } else {
      rejected.push(evalRes);
    }
  }

  return {
    universeVersion: STOCK_HUNTER_CONFIG.universe.version,
    totalSeed: SEED_INSTRUMENTS.length,
    tradeableSeedCount,
    eligibleCount: eligible.length,
    rejectedCount: rejected.length,
    tierACount: eligible.filter(e => e.qualityTier === 'TIER_A').length,
    tierBCount: eligible.filter(e => e.qualityTier === 'TIER_B').length,
    marketLiqContext,
    eligible,
    rejected,
    eligibleMap: new Map(eligible.map(e => [e.symbol, e])),
  };
}

module.exports = {
  computeMedian,
  computeSymbolLiquidityMetrics,
  computeMarketLiquidityContext,
  evaluateInstrumentGates,
  buildActiveUniverse,
};
