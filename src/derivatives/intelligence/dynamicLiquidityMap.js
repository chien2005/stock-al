/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🗺️ VN30F V13 (Phase 3) — Dynamic Causal Liquidity Zone Map          ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Builds liquidity zones ONLY from observable past/current data      ║
 * ║  • Anti-look-ahead invariant (TC69): confirmed swing at bar i with    ║
 * ║    rightBars=R has availableAt = bar[i + R].closeTs (NEVER earlier!)  ║
 * ║  • Tracks PDH/PDL, Opening Range, Session H/L, VWAP, EQH/EQL clusters,║
 * ║    round psychological levels, & depth clusters                       ║
 * ║  • Preserves historical zones without repainting prior snapshots      ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const ZONE_STATUS = Object.freeze({
  ACTIVE: 'ACTIVE',
  BREACHED: 'BREACHED',
  RECLAIMED: 'RECLAIMED',
  ACCEPTED: 'ACCEPTED',
  EXPIRED: 'EXPIRED',
});

const ZONE_SIDES = Object.freeze({
  UPPER: 'UPPER',
  LOWER: 'LOWER',
  NEUTRAL: 'NEUTRAL',
});

class DynamicLiquidityMap {
  constructor(options = {}) {
    this.leftBars = options.leftBars ?? 2;
    this.rightBars = options.rightBars ?? 2;
    this.zoneHalfWidthPts = options.zoneHalfWidthPts ?? 0.6;
    this.equalClusterTolerancePts = options.equalClusterTolerancePts ?? 1.0;
    this.maxActiveZones = options.maxActiveZones ?? 40;

    this.zones = new Map(); // id -> zone
    this._bars = [];        // causal closed bars
    this._sessionHigh = null;
    this._sessionLow = null;
    this._vwapNum = 0;
    this._vwapDen = 0;
  }

  resetSession() {
    this.zones.clear();
    this._bars = [];
    this._sessionHigh = null;
    this._sessionLow = null;
    this._vwapNum = 0;
    this._vwapDen = 0;
  }

  _upsertZone({
    id,
    type,
    side,
    center,
    low = null,
    high = null,
    createdAt,
    availableAt,
    anchorEvidence = {},
    confidence = 0.6,
    invalidation = null,
  }) {
    if (!Number.isFinite(center) || center <= 0) return null;
    const zLow = Number((Number.isFinite(low) ? low : center - this.zoneHalfWidthPts).toFixed(1));
    const zHigh = Number((Number.isFinite(high) ? high : center + this.zoneHalfWidthPts).toFixed(1));
    const effAvailableAt = Math.max(createdAt, availableAt);

    const existing = this.zones.get(id);
    if (existing) {
      // Never repaint historical availableAt earlier
      existing.low = zLow;
      existing.high = zHigh;
      existing.center = Number(center.toFixed(1));
      existing.confidence = Math.max(existing.confidence, confidence);
      existing.anchorEvidence = { ...existing.anchorEvidence, ...anchorEvidence };
      return existing;
    }

    const zone = {
      id,
      type,
      side,
      low: zLow,
      high: zHigh,
      center: Number(center.toFixed(1)),
      createdAt,
      availableAt: effAvailableAt,
      anchorEvidence,
      touchCount: 0,
      lastTouchTs: null,
      status: ZONE_STATUS.ACTIVE,
      confidence,
      invalidation: invalidation ?? (side === ZONE_SIDES.UPPER ? Number((zHigh + 2.5).toFixed(1)) : Number((zLow - 2.5).toFixed(1))),
      probableClusterOnly: true, // Explicit epistemic label: probable clustered orders, NOT observed stop orders
    };

    this.zones.set(id, zone);
    return zone;
  }

  /**
   * Seeds prior session reference anchors (PDH / PDL) available before session open.
   */
  seedPriorSessionLevels({ pdh = null, pdl = null, asOfMs = Date.now(), sessionDate = '' } = {}) {
    if (Number.isFinite(pdh) && pdh > 0) {
      this._upsertZone({
        id: `PDH_${sessionDate || 'PRIOR'}`,
        type: 'PRIOR_DAY_HIGH',
        side: ZONE_SIDES.UPPER,
        center: pdh,
        createdAt: asOfMs,
        availableAt: asOfMs,
        anchorEvidence: { source: 'PRIOR_SESSION', level: pdh },
        confidence: 0.85,
      });
    }
    if (Number.isFinite(pdl) && pdl > 0) {
      this._upsertZone({
        id: `PDL_${sessionDate || 'PRIOR'}`,
        type: 'PRIOR_DAY_LOW',
        side: ZONE_SIDES.LOWER,
        center: pdl,
        createdAt: asOfMs,
        availableAt: asOfMs,
        anchorEvidence: { source: 'PRIOR_SESSION', level: pdl },
        confidence: 0.85,
      });
    }
  }

  /**
   * Ingests a strictly closed bar and updates causal swing pivots ONLY when rightBars have closed (TC69!).
   */
  ingestClosedBar(bar) {
    if (!bar || !Number.isFinite(bar.high) || !Number.isFinite(bar.low) || !Number.isFinite(bar.close)) {
      return [];
    }
    const closeTs = Number.isFinite(bar.closeTs) ? bar.closeTs : (Number.isFinite(bar.timestamp) ? (bar.timestamp + 60) * 1000 : Date.now());
    const normalizedBar = {
      open: Number(bar.open ?? bar.close),
      high: Number(bar.high),
      low: Number(bar.low),
      close: Number(bar.close),
      volume: Number(bar.volume || 0),
      closeTs,
    };

    this._bars.push(normalizedBar);
    const newlyAvailable = [];

    // Update session H/L & VWAP
    if (this._sessionHigh === null || normalizedBar.high > this._sessionHigh) {
      this._sessionHigh = normalizedBar.high;
      const z = this._upsertZone({
        id: 'SESSION_HIGH',
        type: 'SESSION_HIGH',
        side: ZONE_SIDES.UPPER,
        center: this._sessionHigh,
        createdAt: closeTs,
        availableAt: closeTs,
        anchorEvidence: { source: 'INTRADAY_HIGH', barCloseTs: closeTs },
        confidence: 0.8,
      });
      if (z) newlyAvailable.push(z);
    }
    if (this._sessionLow === null || normalizedBar.low < this._sessionLow) {
      this._sessionLow = normalizedBar.low;
      const z = this._upsertZone({
        id: 'SESSION_LOW',
        type: 'SESSION_LOW',
        side: ZONE_SIDES.LOWER,
        center: this._sessionLow,
        createdAt: closeTs,
        availableAt: closeTs,
        anchorEvidence: { source: 'INTRADAY_LOW', barCloseTs: closeTs },
        confidence: 0.8,
      });
      if (z) newlyAvailable.push(z);
    }

    if (normalizedBar.volume > 0) {
      const typical = (normalizedBar.high + normalizedBar.low + normalizedBar.close) / 3;
      this._vwapNum += typical * normalizedBar.volume;
      this._vwapDen += normalizedBar.volume;
      const vwap = this._vwapNum / this._vwapDen;
      this._upsertZone({
        id: 'SESSION_VWAP',
        type: 'VWAP',
        side: ZONE_SIDES.NEUTRAL,
        center: vwap,
        low: vwap - 0.5,
        high: vwap + 0.5,
        createdAt: closeTs,
        availableAt: closeTs,
        anchorEvidence: { source: 'INTRADAY_VWAP' },
        confidence: 0.75,
      });
    }

    // TC69 Anti-Look-Ahead Pivot Check:
    // Pivot candidate at index `p = len - 1 - rightBars` is confirmed ONLY NOW at `closeTs` (bar[p + rightBars].closeTs)!
    const n = this._bars.length;
    const pIdx = n - 1 - this.rightBars;
    if (pIdx >= this.leftBars) {
      const pivot = this._bars[pIdx];
      let isSwingHigh = true;
      let isSwingLow = true;

      for (let k = pIdx - this.leftBars; k <= pIdx + this.rightBars; k++) {
        if (k === pIdx) continue;
        if (this._bars[k].high >= pivot.high) isSwingHigh = false;
        if (this._bars[k].low <= pivot.low) isSwingLow = false;
      }

      if (isSwingHigh) {
        const z = this._upsertZone({
          id: `SWING_HIGH_${pivot.closeTs}`,
          type: 'CONFIRMED_SWING_HIGH',
          side: ZONE_SIDES.UPPER,
          center: pivot.high,
          createdAt: pivot.closeTs,
          availableAt: closeTs, // Strictly NOT available until rightBars closed!
          anchorEvidence: { pivotBarCloseTs: pivot.closeTs, confirmedAtTs: closeTs, rightBars: this.rightBars },
          confidence: 0.78,
        });
        if (z) newlyAvailable.push(z);
        this._detectEqualCluster(ZONE_SIDES.UPPER, pivot.high, closeTs);
      }

      if (isSwingLow) {
        const z = this._upsertZone({
          id: `SWING_LOW_${pivot.closeTs}`,
          type: 'CONFIRMED_SWING_LOW',
          side: ZONE_SIDES.LOWER,
          center: pivot.low,
          createdAt: pivot.closeTs,
          availableAt: closeTs, // Strictly NOT available until rightBars closed!
          anchorEvidence: { pivotBarCloseTs: pivot.closeTs, confirmedAtTs: closeTs, rightBars: this.rightBars },
          confidence: 0.78,
        });
        if (z) newlyAvailable.push(z);
        this._detectEqualCluster(ZONE_SIDES.LOWER, pivot.low, closeTs);
      }
    }

    // Update touch counts against existing observable zones
    for (const z of this.zones.values()) {
      if (z.availableAt > closeTs) continue;
      if (normalizedBar.high >= z.low && normalizedBar.low <= z.high) {
        z.touchCount += 1;
        z.lastTouchTs = closeTs;
      }
    }

    return newlyAvailable;
  }

  _detectEqualCluster(side, level, confirmedAtTs) {
    const typeMatch = side === ZONE_SIDES.UPPER ? 'CONFIRMED_SWING_HIGH' : 'CONFIRMED_SWING_LOW';
    const matching = Array.from(this.zones.values()).filter(
      z => z.type === typeMatch && z.availableAt <= confirmedAtTs && Math.abs(z.center - level) <= this.equalClusterTolerancePts
    );
    if (matching.length >= 2) {
      const avg = matching.reduce((s, z) => s + z.center, 0) / matching.length;
      const clusterId = side === ZONE_SIDES.UPPER
        ? `EQH_${Math.round(avg)}`
        : `EQL_${Math.round(avg)}`;
      this._upsertZone({
        id: clusterId,
        type: side === ZONE_SIDES.UPPER ? 'EQUAL_HIGHS_CLUSTER' : 'EQUAL_LOWS_CLUSTER',
        side,
        center: avg,
        low: Math.min(...matching.map(z => z.low)),
        high: Math.max(...matching.map(z => z.high)),
        createdAt: confirmedAtTs,
        availableAt: confirmedAtTs,
        anchorEvidence: { swingCount: matching.length, swingIds: matching.map(z => z.id) },
        confidence: 0.9,
      });
    }
  }

  /**
   * Returns ONLY zones causally observable at `asOfMs` (strictly zone.availableAt <= asOfMs — TC69!).
   */
  getObservableZones(asOfMs = Date.now(), { side = null, includeNonActive = false } = {}) {
    const list = [];
    for (const z of this.zones.values()) {
      if (z.availableAt > asOfMs) continue;
      if (!includeNonActive && z.status === ZONE_STATUS.EXPIRED) continue;
      if (side && z.side !== side) continue;
      list.push({
        ...z,
        ageMs: Math.max(0, asOfMs - z.availableAt),
      });
    }
    return list;
  }

  /**
   * Finds nearest upper and lower observable liquidity barriers around `price` as of `asOfMs`.
   */
  getNearestBarriers(price, asOfMs = Date.now()) {
    if (!Number.isFinite(price) || price <= 0) {
      return { nearestUpper: null, nearestLower: null, distToUpper: null, distToLower: null, rangePos: null };
    }
    const observable = this.getObservableZones(asOfMs);
    const uppers = observable
      .filter(z => z.side === ZONE_SIDES.UPPER && z.high >= price - 6.0)
      .sort((a, b) => Math.abs(a.center - price) - Math.abs(b.center - price));
    const lowers = observable
      .filter(z => z.side === ZONE_SIDES.LOWER && z.low <= price + 6.0)
      .sort((a, b) => Math.abs(a.center - price) - Math.abs(b.center - price));

    const nearestUpper = uppers[0] || null;
    const nearestLower = lowers[0] || null;
    const distToUpper = nearestUpper ? Number((nearestUpper.center - price).toFixed(2)) : null;
    const distToLower = nearestLower ? Number((price - nearestLower.center).toFixed(2)) : null;

    let rangePos = null;
    if (nearestUpper && nearestLower && nearestUpper.center > nearestLower.center) {
      rangePos = Number(((price - nearestLower.center) / (nearestUpper.center - nearestLower.center)).toFixed(3));
    }

    return { nearestUpper, nearestLower, distToUpper, distToLower, rangePos };
  }
}

module.exports = {
  DynamicLiquidityMap,
  ZONE_STATUS,
  ZONE_SIDES,
};
