/**
 * PROJECT 99 — V14.1 / V15 (FR-07): MAE Calibration Analyzer
 * Computes empirical MAE quantiles (P50 / P75 / P85 / P90 / P95) for winning /
 * right-direction entries (MFE >= +8pt within 60m) separated by Regime group:
 *   RANGE_LOW_LIQUIDITY | RANGE_NORMAL | VOLATILE_TWO_SIDED | TREND
 *
 * Drives data-driven adaptive stop ceilings (stop_distance >= MAE_P85) rather than
 * hardcoded 5.8pt / 8.5pt guesses.
 */

function quantile(sortedAsc, p) {
  if (!sortedAsc.length) return null;
  const idx = (Math.max(0, Math.min(100, p)) / 100) * (sortedAsc.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const val = lo === hi
    ? sortedAsc[lo]
    : sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (idx - lo);
  return Number(val.toFixed(2));
}

function mapRegimeBucket(regime) {
  const r = String(regime || '').toUpperCase();
  if (r === 'RANGE_LOW_LIQUIDITY') return 'RANGE_LOW_LIQUIDITY';
  if (r === 'VOLATILE_TWO_SIDED') return 'VOLATILE_TWO_SIDED';
  if (r === 'TREND_UP' || r === 'TREND_DOWN' || r === 'TREND') return 'TREND';
  return 'RANGE_NORMAL';
}

const REGIME_BUCKETS = Object.freeze([
  'RANGE_LOW_LIQUIDITY',
  'RANGE_NORMAL',
  'VOLATILE_TWO_SIDED',
  'TREND',
]);

/**
 * Analyzes right-direction entries (or all trades whose 60m MFE >= mfeThresholdPts)
 * and outputs MAE quantile table + recommended SL bounds per Regime.
 *
 * @param {Array<{ regime: string, mfe60mPts?: number, maeBeforeMfePts?: number, mfePts?: number, maePts?: number }>} samples
 * @param {object} options
 */
function analyzeMaeByRegime(samples = [], options = {}) {
  const mfeThresholdPts = options.mfeThresholdPts ?? 8.0;
  const bufferPts = options.bufferPts ?? 0.6;
  const minRecommendedSl = options.minRecommendedSl ?? 4.5;
  const maxRecommendedSl = options.maxRecommendedSl ?? 12.0;

  const grouped = {};
  for (const bucket of REGIME_BUCKETS) {
    grouped[bucket] = [];
  }

  for (const s of samples || []) {
    const mfe = Number(s.mfe60mPts ?? s.mfePts ?? 0);
    const mae = Number(s.maeBeforeMfePts ?? s.maePts ?? 0);
    if (!Number.isFinite(mfe) || !Number.isFinite(mae) || mae < 0) continue;
    if (mfe >= mfeThresholdPts) {
      const bucket = mapRegimeBucket(s.regime);
      grouped[bucket].push(mae);
    }
  }

  const byRegime = {};
  const allRightDirMae = [];

  for (const bucket of REGIME_BUCKETS) {
    const arr = grouped[bucket].sort((a, b) => a - b);
    allRightDirMae.push(...arr);
    const p50 = quantile(arr, 50);
    const p75 = quantile(arr, 75);
    const p85 = quantile(arr, 85);
    const p90 = quantile(arr, 90);
    const p95 = quantile(arr, 95);
    const recSl = p85 !== null
      ? Number(Math.max(minRecommendedSl, Math.min(maxRecommendedSl, p85 + bufferPts)).toFixed(1))
      : null;

    byRegime[bucket] = {
      count: arr.length,
      MAE_P50: p50,
      MAE_P75: p75,
      MAE_P85: p85,
      MAE_P90: p90,
      MAE_P95: p95,
      recommendedMinStopPts: recSl,
    };
  }

  allRightDirMae.sort((a, b) => a - b);
  const overall = {
    count: allRightDirMae.length,
    MAE_P50: quantile(allRightDirMae, 50),
    MAE_P75: quantile(allRightDirMae, 75),
    MAE_P85: quantile(allRightDirMae, 85),
    MAE_P90: quantile(allRightDirMae, 90),
    MAE_P95: quantile(allRightDirMae, 95),
    recommendedMinStopPts: allRightDirMae.length
      ? Number(Math.max(minRecommendedSl, Math.min(maxRecommendedSl, quantile(allRightDirMae, 85) + bufferPts)).toFixed(1))
      : null,
  };

  return {
    mfeThresholdPts,
    byRegime,
    overall,
  };
}

function formatMaeMarkdownTable(maeResult) {
  const rows = [
    '| Regime | Right-Dir Samples (MFE >= +8đ/60m) | MAE P50 | MAE P75 | MAE P85 | MAE P90 | MAE P95 | Recommended SL (>= P85) |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
  ];
  const fmt = (v) => (v === null || v === undefined ? 'N/A' : `${Number(v).toFixed(2)}đ`);
  for (const bucket of REGIME_BUCKETS) {
    const r = maeResult.byRegime[bucket];
    rows.push(`| \`${bucket}\` | ${r.count} | ${fmt(r.MAE_P50)} | ${fmt(r.MAE_P75)} | ${fmt(r.MAE_P85)} | ${fmt(r.MAE_P90)} | ${fmt(r.MAE_P95)} | ${fmt(r.recommendedMinStopPts)} |`);
  }
  const ov = maeResult.overall;
  rows.push(`| **ALL REGIMES** | **${ov.count}** | **${fmt(ov.MAE_P50)}** | **${fmt(ov.MAE_P75)}** | **${fmt(ov.MAE_P85)}** | **${fmt(ov.MAE_P90)}** | **${fmt(ov.MAE_P95)}** | **${fmt(ov.recommendedMinStopPts)}** |`);
  return rows.join('\n');
}

module.exports = {
  REGIME_BUCKETS,
  mapRegimeBucket,
  quantile,
  analyzeMaeByRegime,
  formatMaeMarkdownTable,
};
