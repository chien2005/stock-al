/**
 * PROJECT 99 — V14 Phase 2: Module A — Causal Liquidity Map Engine
 * Answers ONE question: "Which liquidity candidate zones above/below price could attract or reject price next?"
 *
 * Strict Invariants:
 * - Zero look-ahead / zero repaint: swing pivots confirmed ONLY after `rightBars` closed candles.
 * - Never calls zones "guaranteed stop-loss clusters" — strictly `liquidity_candidates`.
 * - Auto-degrades `source_quality` and `confidence` when depth is missing/stale or OHLCV-only.
 * - Supports TWO_SIDED path scenarios without forcing a single directional forecast.
 */

const { formatVnIso } = require('./v14Journal');

const DEFAULT_CONFIG = Object.freeze({
  rightBars: 2,
  leftBars: 2,
  equalTolerancePts: 0.6,
  clusterMergePts: 0.7,
  volumeBinSizePts: 0.5,
  zoneTtlMs: 90 * 60 * 1000, // 90 minutes intraday expiry
  maxZonesReturned: 12,
});

function round1(n) {
  return Number(Number(n).toFixed(1));
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function barTsMs(bar, fallbackMs) {
  if (Number.isFinite(bar?.closeTs)) return bar.closeTs;
  if (Number.isFinite(bar?.timestamp)) return bar.timestamp * 1000;
  if (Number.isFinite(bar?.ts)) return bar.ts;
  return fallbackMs;
}

class LiquidityMapEngine {
  constructor(options = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...(options.config || {}) };
    this._cachedZones = [];
  }

  /**
   * Builds strictly causal liquidity candidate zones from bars closed at or before `asOfMs`.
   */
  buildMap({
    bars = [],
    currentPrice = null,
    asOfMs = Date.now(),
    priorSession = null, // { high, low, open, close, vwap }
    orderbook = null,    // { bids: [{price, qty}], asks: [{price, qty}], fresh: boolean }
    dataQuality = {},    // { hasOrderBook, depthStale, hasAggressor }
    regime = null,
    recentSweeps = [],   // [{ price, side, count }]
  } = {}) {
    // Strictly causal bar filtering: exclude any bar closing after asOfMs
    const causalBars = (bars || []).filter(b => {
      if (!b || !Number.isFinite(b.close)) return false;
      const t = barTsMs(b, asOfMs);
      return t <= asOfMs;
    });

    const price = Number.isFinite(currentPrice) && currentPrice > 0
      ? Number(currentPrice)
      : (causalBars.length > 0 ? Number(causalBars[causalBars.length - 1].close) : null);

    if (!Number.isFinite(price) || price <= 0) {
      return {
        as_of: formatVnIso(asOfMs),
        price: null,
        zones: [],
        nearestAbove: null,
        nearestBelow: null,
        containingZones: [],
        next_liquidity_candidates: [],
        path_bias: 'UNCLEAR',
        path_confidence: 0,
        what_would_change_my_view: ['WAIT_FOR_VALID_PRICE_DATA'],
      };
    }

    const hasFreshDepth = Boolean(
      orderbook &&
      orderbook.fresh !== false &&
      dataQuality.hasOrderBook !== false &&
      dataQuality.depthStale !== true
    );
    const baseSourceQuality = hasFreshDepth ? 'HIGH' : (causalBars.length >= 15 ? 'MEDIUM' : 'LOW');
    const qualityMult = baseSourceQuality === 'HIGH' ? 1.0 : (baseSourceQuality === 'MEDIUM' ? 0.85 : 0.65);

    const rawZones = [];
    const createdAtIso = formatVnIso(asOfMs);
    const expiresAtIso = formatVnIso(asOfMs + this.cfg.zoneTtlMs);

    // 1. Strictly Causal Swing Highs & Swing Lows (requires `rightBars` strictly closed after pivot!)
    const L = this.cfg.leftBars;
    const R = this.cfg.rightBars;
    const swingHighs = [];
    const swingLows = [];

    for (let i = L; i < causalBars.length - R; i++) {
      const b = causalBars[i];
      let isHigh = true;
      let isLow = true;
      for (let j = i - L; j <= i + R; j++) {
        if (j === i) continue;
        if ((causalBars[j].high ?? causalBars[j].close) > (b.high ?? b.close)) isHigh = false;
        if ((causalBars[j].low ?? causalBars[j].close) < (b.low ?? b.close)) isLow = false;
      }
      const confirmBar = causalBars[i + R];
      const confirmTs = barTsMs(confirmBar, asOfMs);
      if (isHigh) swingHighs.push({ price: b.high ?? b.close, ts: confirmTs, idx: i });
      if (isLow) swingLows.push({ price: b.low ?? b.close, ts: confirmTs, idx: i });
    }

    // Group swings into Equal Highs / Equal Lows or single Swing zones
    this._addSwingZones(rawZones, swingHighs, 'HIGH', asOfMs, expiresAtIso, qualityMult);
    this._addSwingZones(rawZones, swingLows, 'LOW', asOfMs, expiresAtIso, qualityMult);

    // 2. Volume-at-Price Concentration (executed volume clusters from causal bars only)
    if (causalBars.length >= 8) {
      const binSize = this.cfg.volumeBinSizePts;
      const binVol = new Map();
      let totalVol = 0;
      for (const b of causalBars.slice(-60)) {
        const vol = Math.max(0, Number(b.volume || 0));
        if (vol <= 0) continue;
        const typical = ((b.high ?? b.close) + (b.low ?? b.close) + b.close) / 3;
        const bin = Math.round(typical / binSize) * binSize;
        binVol.set(bin, (binVol.get(bin) || 0) + vol);
        totalVol += vol;
      }
      if (totalVol > 0 && binVol.size > 0) {
        const sortedBins = Array.from(binVol.entries()).sort((a, b) => b[1] - a[1]).slice(0, 3);
        const avgBinVol = totalVol / binVol.size;
        for (const [binPx, vol] of sortedBins) {
          if (vol >= avgBinVol * 1.45) {
            rawZones.push({
              lower_price: round1(binPx - binSize / 2),
              upper_price: round1(binPx + binSize / 2),
              zone_type: 'VOLUME_CLUSTER',
              evidence: [`HIGH_EXECUTED_VOL_CLUSTER_${Math.round(vol)}`],
              source_quality: baseSourceQuality,
              raw_weight: clamp((vol / avgBinVol) * 0.28, 0.35, 0.85) * qualityMult,
              created_at: createdAtIso,
              expires_at: expiresAtIso,
            });
          }
        }
      }
    }

    // 3. Prior Session / VWAP Reference Zones
    if (priorSession) {
      const refs = [
        { key: 'PRIOR_HIGH', px: priorSession.high, w: 0.72 },
        { key: 'PRIOR_LOW', px: priorSession.low, w: 0.72 },
        { key: 'SESSION_OPEN', px: priorSession.open, w: 0.50 },
        { key: 'VWAP', px: priorSession.vwap, w: 0.65 },
      ];
      for (const ref of refs) {
        if (!Number.isFinite(ref.px) || ref.px <= 0) continue;
        rawZones.push({
          lower_price: round1(ref.px - 0.3),
          upper_price: round1(ref.px + 0.3),
          zone_type: 'PRIOR_SESSION',
          evidence: [`REF_${ref.key}`],
          source_quality: 'MEDIUM',
          raw_weight: ref.w * qualityMult,
          created_at: createdAtIso,
          expires_at: expiresAtIso,
        });
      }
    }

    // 4. Multi-Touch Break/Retest & Repeated Rejection Zones (e.g. 1752–1753 swept twice)
    if (Array.isArray(recentSweeps)) {
      for (const sw of recentSweeps) {
        if (!Number.isFinite(sw?.price)) continue;
        rawZones.push({
          lower_price: round1(sw.price - 0.4),
          upper_price: round1(sw.price + 0.4),
          zone_type: 'BREAK_RETEST',
          evidence: [`REPEATED_REJECTION_OR_SWEEP_${sw.count || 1}X`],
          source_quality: baseSourceQuality,
          raw_weight: clamp(0.55 + (sw.count || 1) * 0.12, 0.55, 0.92) * qualityMult,
          created_at: createdAtIso,
          expires_at: expiresAtIso,
        });
      }
    }

    // 5. Order Book Depth Clusters (ONLY when fresh & available; never fabricated!)
    if (hasFreshDepth) {
      const addBookClusters = (levels, tag) => {
        if (!Array.isArray(levels) || levels.length === 0) return;
        const avgQty = levels.reduce((s, l) => s + (Number(l.qty) || 0), 0) / levels.length;
        for (const lvl of levels) {
          if (!Number.isFinite(lvl?.price) || !Number.isFinite(lvl?.qty)) continue;
          if (lvl.qty >= Math.max(80, avgQty * 1.6)) {
            rawZones.push({
              lower_price: round1(lvl.price - 0.2),
              upper_price: round1(lvl.price + 0.2),
              zone_type: 'ORDER_BOOK',
              evidence: [`RESTING_${tag}_CLUSTER_${Math.round(lvl.qty)}`],
              source_quality: 'HIGH',
              raw_weight: clamp(0.55 + (lvl.qty / Math.max(1, avgQty)) * 0.12, 0.55, 0.9),
              created_at: createdAtIso,
              expires_at: expiresAtIso,
            });
          }
        }
      };
      addBookClusters(orderbook.bids, 'BID');
      addBookClusters(orderbook.asks, 'ASK');
    }

    // Merge overlapping/adjacent candidate zones and score relative attraction
    const merged = this._mergeZones(rawZones, price, baseSourceQuality);

    const aboveZones = merged
      .filter(z => z.side === 'ABOVE_PRICE')
      .sort((a, b) => a.distance_points - b.distance_points);
    const belowZones = merged
      .filter(z => z.side === 'BELOW_PRICE')
      .sort((a, b) => a.distance_points - b.distance_points);
    const containingZones = merged.filter(z => z.side === 'CONTAINING_PRICE');

    const nearestAbove = aboveZones[0] || null;
    const nearestBelow = belowZones[0] || null;

    // Rank next liquidity candidates (relative attraction vs distance & independent evidence)
    const rankedCandidates = [...aboveZones.slice(0, 3), ...belowZones.slice(0, 3)]
      .sort((a, b) => b.estimated_attraction_score - a.estimated_attraction_score)
      .slice(0, 4)
      .map((z, idx) => ({
        zone_id: z.zone_id,
        side: z.side,
        lower_price: z.lower_price,
        upper_price: z.upper_price,
        distance_points: z.distance_points,
        relative_priority: idx + 1,
        estimated_attraction_score: z.estimated_attraction_score,
        supporting_evidence: z.evidence,
      }));

    // Determine path_bias without forcing a single direction (allows TWO_SIDED / UNCLEAR)
    const topAboveScore = aboveZones[0]?.estimated_attraction_score ?? 0;
    const topBelowScore = belowZones[0]?.estimated_attraction_score ?? 0;
    const scoreDiff = Math.abs(topAboveScore - topBelowScore);

    let pathBias = 'UNCLEAR';
    let pathConfidence = 0.25;
    const whatWouldChange = [];

    if (aboveZones.length > 0 && belowZones.length > 0) {
      if (scoreDiff <= 0.12 || regime === 'RANGE_LOW_LIQUIDITY' || regime === 'VOLATILE_TWO_SIDED') {
        pathBias = 'TWO_SIDED';
        pathConfidence = round1(clamp((topAboveScore + topBelowScore) * 0.45 * qualityMult, 0.2, 0.75));
        whatWouldChange.push(
          `ACCEPTANCE_ABOVE_${aboveZones[0].upper_price}`,
          `ACCEPTANCE_BELOW_${belowZones[0].lower_price}`
        );
      } else if (topAboveScore > topBelowScore) {
        pathBias = 'UP';
        pathConfidence = Number(clamp((topAboveScore - topBelowScore * 0.4) * qualityMult, 0.25, 0.85).toFixed(2));
        whatWouldChange.push(`REJECTION_AT_${aboveZones[0].lower_price}`, `BREAK_BELOW_${belowZones[0].lower_price}`);
      } else {
        pathBias = 'DOWN';
        pathConfidence = Number(clamp((topBelowScore - topAboveScore * 0.4) * qualityMult, 0.25, 0.85).toFixed(2));
        whatWouldChange.push(`REJECTION_AT_${belowZones[0].upper_price}`, `RECLAIM_ABOVE_${aboveZones[0].upper_price}`);
      }
    } else if (aboveZones.length > 0) {
      pathBias = 'UP';
      pathConfidence = Number(clamp(topAboveScore * 0.7 * qualityMult, 0.2, 0.75).toFixed(2));
      whatWouldChange.push(`REJECTION_AT_${aboveZones[0].lower_price}`);
    } else if (belowZones.length > 0) {
      pathBias = 'DOWN';
      pathConfidence = Number(clamp(topBelowScore * 0.7 * qualityMult, 0.2, 0.75).toFixed(2));
      whatWouldChange.push(`REJECTION_AT_${belowZones[0].upper_price}`);
    } else {
      whatWouldChange.push('NEED_MORE_CLOSED_BARS_FOR_LIQUIDITY_MAP');
    }

    const result = {
      as_of: createdAtIso,
      price: round1(price),
      source_quality: baseSourceQuality,
      zones: merged.slice(0, this.cfg.maxZonesReturned),
      nearestAbove,
      nearestBelow,
      containingZones,
      next_liquidity_candidates: rankedCandidates,
      path_bias: pathBias,
      path_confidence: pathConfidence,
      what_would_change_my_view: whatWouldChange,
    };
    this._cachedZones = result.zones;
    return result;
  }

  _addSwingZones(out, swings, kind, asOfMs, expiresAtIso, qualityMult) {
    if (!swings || swings.length === 0) return;
    const recent = swings.slice(-12);
    const clusters = [];

    for (const sw of recent) {
      const existing = clusters.find(c => Math.abs(c.avgPrice - sw.price) <= this.cfg.equalTolerancePts);
      if (existing) {
        existing.prices.push(sw.price);
        existing.avgPrice = existing.prices.reduce((s, p) => s + p, 0) / existing.prices.length;
        existing.latestTs = Math.max(existing.latestTs, sw.ts);
      } else {
        clusters.push({ prices: [sw.price], avgPrice: sw.price, latestTs: sw.ts });
      }
    }

    for (const cl of clusters) {
      const touches = cl.prices.length;
      const isEqual = touches >= 2;
      const lo = round1(Math.min(...cl.prices) - 0.2);
      const hi = round1(Math.max(...cl.prices) + 0.2);
      out.push({
        lower_price: lo,
        upper_price: hi,
        zone_type: isEqual ? 'EQUAL_HIGH_LOW' : 'SWING',
        evidence: [isEqual ? `EQUAL_${kind}_${touches}_TOUCHES` : `CONFIRMED_SWING_${kind}`],
        source_quality: isEqual ? 'HIGH' : 'MEDIUM',
        raw_weight: clamp((isEqual ? 0.68 + touches * 0.08 : 0.48) * qualityMult, 0.3, 0.92),
        created_at: formatVnIso(cl.latestTs || asOfMs),
        expires_at: expiresAtIso,
      });
    }
  }

  _mergeZones(rawZones, currentPrice, defaultQuality) {
    const sorted = [...rawZones].sort((a, b) => a.lower_price - b.lower_price);
    const merged = [];

    for (const z of sorted) {
      const prev = merged[merged.length - 1];
      if (prev && z.lower_price <= prev.upper_price + this.cfg.clusterMergePts) {
        prev.lower_price = round1(Math.min(prev.lower_price, z.lower_price));
        prev.upper_price = round1(Math.max(prev.upper_price, z.upper_price));
        prev.evidence = Array.from(new Set([...prev.evidence, ...z.evidence]));
        prev.zone_types.add(z.zone_type);
        prev.raw_weight = clamp(Math.max(prev.raw_weight, z.raw_weight) + 0.08, 0.1, 0.96);
        if (z.source_quality === 'HIGH') prev.source_quality = 'HIGH';
      } else {
        merged.push({
          ...z,
          zone_types: new Set([z.zone_type]),
          evidence: [...z.evidence],
        });
      }
    }

    return merged.map((z, idx) => {
      let side = 'CONTAINING_PRICE';
      let dist = 0;
      if (z.lower_price > currentPrice) {
        side = 'ABOVE_PRICE';
        dist = round1(z.lower_price - currentPrice);
      } else if (z.upper_price < currentPrice) {
        side = 'BELOW_PRICE';
        dist = round1(currentPrice - z.upper_price);
      }

      // Relative attraction: stronger evidence & moderate reachable distance (1–8 pts) rank higher
      const distanceFactor = side === 'CONTAINING_PRICE'
        ? 0.65
        : clamp(1.0 - Math.max(0, dist - 1.0) / 18.0, 0.25, 1.0);
      const multiEvidenceBonus = Math.min(0.15, Math.max(0, (z.zone_types.size - 1) * 0.08));
      const attractionScore = Number(clamp((z.raw_weight + multiEvidenceBonus) * distanceFactor, 0.1, 0.98).toFixed(2));
      const confidence = Number(clamp(
        (z.source_quality === 'HIGH' ? 0.82 : (z.source_quality === 'MEDIUM' ? 0.65 : 0.45)) + multiEvidenceBonus * 0.5,
        0.2,
        0.92
      ).toFixed(2));

      const midTag = Math.round(((z.lower_price + z.upper_price) / 2) * 10);
      return {
        zone_id: `Z_${z.zone_type}_${midTag}_${idx}`,
        side,
        lower_price: z.lower_price,
        upper_price: z.upper_price,
        zone_type: z.zone_type,
        distance_points: dist,
        evidence: z.evidence,
        source_quality: z.source_quality || defaultQuality,
        estimated_attraction_score: attractionScore,
        confidence,
        created_at: z.created_at,
        expires_at: z.expires_at,
      };
    });
  }
}

module.exports = {
  LiquidityMapEngine,
  DEFAULT_CONFIG,
};
