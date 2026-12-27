/**
 * AI STOCK HUNTER V3.0 - Sector Rotation & Relative Strength Engine
 * - Equal-weight & median return theo ngành (tránh 1-2 mã trụ kéo lệch toàn ngành, Test M05)
 * - V3.0 (Fix P1-08): Luôn tra metadata ngành từ SEED_MAP (không gom mã rejected thành nhóm rác 'OTHER')
 * - Gắn cờ `lowSample` với ngành <= 3 mã, đếm riêng `eligibleCount`
 */

const { median } = require('./features');
const { SEED_MAP } = require('../config/universeSeed');

function evaluateSectorRotation(featureList = [], universeMap = new Map(), supplyDemandMap = new Map()) {
  const buckets = new Map();

  for (const feat of featureList) {
    if (!feat || !Number.isFinite(feat.currentPrice)) continue;
    const meta = SEED_MAP.get(feat.symbol) || universeMap.get(feat.symbol);
    if (!meta) continue;
    const sector = meta.sector || 'Khác';
    const sectorCode = meta.sectorCode || 'OTHER';
    if (!buckets.has(sectorCode)) {
      buckets.set(sectorCode, { sector, sectorCode, items: [], eligibleCount: 0 });
    }
    const bucket = buckets.get(sectorCode);
    bucket.items.push(feat);
    if (universeMap.has(feat.symbol)) bucket.eligibleCount++;
  }

  const sectorStates = [];
  for (const bucket of buckets.values()) {
    const items = bucket.items;
    const count = items.length;
    const lowSample = count <= 3;

    const rs20Vals = items.map(i => i.rs20).filter(Number.isFinite);
    const rs5Vals = items.map(i => i.rs5).filter(Number.isFinite);
    const retVals = items.map(i => i.changePct).filter(Number.isFinite);

    const avgRs20 = rs20Vals.length > 0 ? rs20Vals.reduce((a, b) => a + b, 0) / rs20Vals.length : 0;
    const avgRs5 = rs5Vals.length > 0 ? rs5Vals.reduce((a, b) => a + b, 0) / rs5Vals.length : 0;
    const medReturn = median(retVals) || 0;
    const maxReturn = retVals.length > 0 ? Math.max(...retVals) : 0;
    const avgReturn = retVals.length > 0 ? retVals.reduce((a, b) => a + b, 0) / retVals.length : 0;

    let aboveMA20 = 0;
    let ma20Count = 0;
    let demandCount = 0;
    let supplyWarnCount = 0;
    let greenCount = 0;

    for (const item of items) {
      if ((item.changePct || 0) > 0) greenCount++;
      if (item.daily?.ma20) {
        ma20Count++;
        if (item.currentPrice >= item.daily.ma20) aboveMA20++;
      }
      const sd = supplyDemandMap.get(item.symbol);
      if (sd) {
        if (sd.state === 'DEMAND_CONFIRMED' || sd.state === 'DEMAND_CANDIDATE') demandCount++;
        if (sd.state === 'SUPPLY_PRESSURE' || sd.state === 'SUPPLY_WARNING') supplyWarnCount++;
      }
    }

    const breadthMA20 = ma20Count > 0 ? (aboveMA20 / ma20Count) * 100 : 50;
    const concentrationRisk = count >= 3 && (maxReturn - medReturn) >= 2.5 && greenCount < count * 0.5;

    let state = 'MIXED';
    if (supplyWarnCount >= Math.max(2, Math.ceil(count * 0.45)) && avgRs5 < 0) {
      state = 'DISTRIBUTION_RISK';
    } else if (concentrationRisk) {
      state = 'MIXED';
    } else if (avgRs20 > 1.0 && breadthMA20 >= 60) {
      state = 'LEADING';
    } else if (avgRs5 > 0.8 && avgRs20 <= 1.0 && breadthMA20 >= 40) {
      state = 'IMPROVING';
    } else if (avgRs20 < -1.5 && breadthMA20 < 40) {
      state = 'LAGGING';
    }

    const rs20Score = Math.max(0, Math.min(30, 15 + avgRs20 * 1.5));
    const rs5Score = Math.max(0, Math.min(20, 10 + avgRs5 * 2.0));
    const breadthScore = Math.max(0, Math.min(25, (breadthMA20 / 100) * 25));
    const demandScore = Math.max(0, Math.min(15, count > 0 ? (demandCount / count) * 25 : 0));
    const stabilityScore = concentrationRisk ? 3 : lowSample ? 5 : 10;
    const score = Math.round(rs20Score + rs5Score + breadthScore + demandScore + stabilityScore);

    // V6.0: Đánh giá Độ Chặt / Biên Lỏng của cả Khối Ngành (Sector Tightness & Cohesion)
    const atrPctVals = items.map(i => i.daily?.atr14Pct).filter(Number.isFinite);
    const medianSectorAtrPct = atrPctVals.length > 0 ? parseFloat(median(atrPctVals).toFixed(2)) : null;
    let dispersion5dPct = 0;
    if (rs5Vals.length >= 2) {
      const mean5 = avgRs5;
      const variance5 = rs5Vals.reduce((s, v) => s + (v - mean5) ** 2, 0) / rs5Vals.length;
      dispersion5dPct = parseFloat(Math.sqrt(variance5).toFixed(2));
    }

    let tightnessState = 'BALANCED';
    let tightnessLabelVi = 'Cân bằng';
    if (
      (medianSectorAtrPct !== null && medianSectorAtrPct >= 3.05) ||
      dispersion5dPct >= 4.2 ||
      concentrationRisk
    ) {
      tightnessState = 'LOOSE_VOLATILE';
      tightnessLabelVi = 'Biên lỏng / Phân hóa';
    } else if (
      (medianSectorAtrPct === null || medianSectorAtrPct <= 2.50) &&
      breadthMA20 >= 50 &&
      dispersion5dPct <= 2.8
    ) {
      tightnessState = 'TIGHT_COHESIVE';
      tightnessLabelVi = 'Chặt & Đồng thuận';
    }

    sectorStates.push({
      sector: bucket.sector,
      sectorCode: bucket.sectorCode,
      symbolCount: count,
      eligibleCount: bucket.eligibleCount,
      lowSample,
      concentrationRisk,
      avgRs20: parseFloat(avgRs20.toFixed(2)),
      avgRs5: parseFloat(avgRs5.toFixed(2)),
      avgReturnPct: parseFloat(avgReturn.toFixed(2)),
      medianReturnPct: parseFloat(medReturn.toFixed(2)),
      breadthMA20Pct: parseFloat(breadthMA20.toFixed(1)),
      medianSectorAtrPct,
      dispersion5dPct,
      tightnessState,
      tightnessLabelVi,
      demandCount,
      supplyWarnCount,
      state,
      score,
    });
  }

  sectorStates.sort((a, b) => b.score - a.score);
  return {
    sectors: sectorStates,
    sectorMap: new Map(sectorStates.map(s => [s.sectorCode, s])),
  };
}

module.exports = { evaluateSectorRotation };
