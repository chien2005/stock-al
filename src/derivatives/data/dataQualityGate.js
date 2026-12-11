/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║   🛡️ VN30F V11.1 — Data Quality Gate & Bar Finality (Section 4.1) ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  Validates incoming market events, distinguishes verified vs  ║
 * ║  estimated freshness, blocks cached/fallback execution (D01), ║
 * ║  rejects future/out-of-order exchangeTs (D02), enforces bar   ║
 * ║  open+interval finality (D03/D04), and basis sync (D07).      ║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

const QUALITY_STATES = {
  FRESH: 'FRESH',                         // V10 compatibility state
  FRESH_VERIFIED: 'FRESH_VERIFIED',       // V11 verified exchange timestamp
  FRESH_ESTIMATED: 'FRESH_ESTIMATED',     // V11 snapshot polling (receiveTs estimated)
  DEGRADED: 'DEGRADED',
  STALE: 'STALE',
  DISCONNECTED: 'DISCONNECTED',
  INVALID: 'INVALID',
  CONTRACT_MISMATCH: 'CONTRACT_MISMATCH',
};

const PROFILES = {
  L0_OHLCV: 'L0_OHLCV',
  L1_SNAPSHOT: 'L1_SNAPSHOT',
  L2_TAPE: 'L2_TAPE',
  L3_BOOK: 'L3_BOOK',
};

const NON_TRADABLE_SOURCES = new Set([
  'INTRADAY_CACHE',
  'IN_MEMORY_FALLBACK',
  'VPS_HISTORY',
  'VPS_SNAPSHOT_TIMEOUT',
  'CONTRACT_UNRESOLVED',
]);

/**
 * Splits parsed bars (where bar.timestamp is bar OPEN timestamp in seconds) into
 * strictly finalized BAR_CLOSED (nowSec >= openSec + intervalSec) vs BAR_PARTIAL (D03, D04).
 */
function partitionBarsByFinality(bars = [], intervalSeconds = 60, nowSec = Math.floor(Date.now() / 1000)) {
  const closedBars = [];
  const partialBars = [];
  if (!Array.isArray(bars)) return { closedBars, partialBars };

  for (const bar of bars) {
    if (!bar || !Number.isFinite(bar.timestamp)) continue;
    const openSec = bar.timestamp;
    const closeSec = openSec + intervalSeconds;
    const isFinal = nowSec >= closeSec;
    const enriched = {
      ...bar,
      openTs: openSec * 1000,
      closeTs: closeSec * 1000,
      isFinal,
      kind: isFinal ? 'BAR_CLOSED' : 'BAR_PARTIAL',
    };
    if (isFinal) {
      closedBars.push(enriched);
    } else {
      partialBars.push(enriched);
    }
  }

  return { closedBars, partialBars };
}

/**
 * Computes basis strictly when F1 and VN30 timestamps are paired within tolerance (D07).
 */
function computeSynchronizedBasis({ f1Price, f1Ts, vn30Price, vn30Ts, maxDiffMs = 10000 } = {}) {
  if (
    !Number.isFinite(f1Price) || f1Price <= 0 ||
    !Number.isFinite(vn30Price) || vn30Price <= 0 ||
    !Number.isFinite(f1Ts) || !Number.isFinite(vn30Ts)
  ) {
    return { valid: false, status: 'UNKNOWN', basis: null, reasonCode: 'MISSING_PAIRED_PRICE_OR_TIMESTAMP' };
  }
  const diffMs = Math.abs(f1Ts - vn30Ts);
  if (diffMs > maxDiffMs) {
    return {
      valid: false,
      status: 'UNKNOWN',
      basis: null,
      diffMs,
      reasonCode: 'BASIS_TIMESTAMP_OUT_OF_TOLERANCE',
    };
  }
  return {
    valid: true,
    status: 'SYNCHRONIZED',
    basis: Number((f1Price - vn30Price).toFixed(2)),
    diffMs,
    reasonCode: null,
  };
}

class DataQualityGate {
  constructor(config = {}) {
    this.staleThresholdMs = config.staleThresholdMs || 15000;       // > 15s = STALE
    this.degradedThresholdMs = config.degradedThresholdMs || 8000;  // > 8s = DEGRADED
    this.maxBasisTimestampDiffMs = config.maxBasisDiffMs || 10000;  // > 10s = basis unavailable
    this.maxFutureSkewMs = config.maxFutureSkewMs || 2000;          // > 2s ahead of clock = INVALID (D02)
    this.entryQuoteMaxAgeVerifiedMs = config.entryQuoteMaxAgeVerifiedMs || 2000;
    this.entryQuoteMaxAgeSnapshotMs = config.entryQuoteMaxAgeSnapshotMs || 5000;
    this.lastValidEvent = null;
    this.consecutiveErrors = 0;
  }

  /**
   * V10-compatible validateEvent() + V11 D01/D02/D05/A22 provenance enrichment.
   */
  validateEvent(event, previousEvent = this.lastValidEvent, asOfMs = Date.now()) {
    const reasons = [];
    let state = QUALITY_STATES.FRESH;

    if (!event || typeof event !== 'object') {
      return {
        isValid: false,
        isTradable: false,
        state: QUALITY_STATES.INVALID,
        freshnessClass: QUALITY_STATES.INVALID,
        reasons: ['EVENT_NULL_OR_INVALID'],
        profile: PROFILES.L1_SNAPSHOT,
      };
    }

    const price = Number.isFinite(event.price) ? event.price : event.last;
    if (typeof price !== 'number' || Number.isNaN(price) || !Number.isFinite(price) || price <= 0) {
      reasons.push('PRICE_INVALID');
      state = QUALITY_STATES.INVALID;
    }

    if (!Number.isFinite(event.cumulativeVolume) || event.cumulativeVolume < 0) {
      reasons.push('VOLUME_NEGATIVE_OR_NAN');
      state = QUALITY_STATES.INVALID;
    }

    // D02: Exchange/event timestamp sanity (future or out-of-order rejection)
    const exTs = event.exchangeTs ?? event.eventTs ?? null;
    const prevExTs = previousEvent ? (previousEvent.exchangeTs ?? previousEvent.eventTs ?? null) : null;
    if (state !== QUALITY_STATES.INVALID && exTs !== null && exTs !== undefined) {
      if (!Number.isFinite(exTs) || exTs <= 0) {
        reasons.push('EXCHANGE_TIMESTAMP_INVALID');
        state = QUALITY_STATES.INVALID;
      } else if (exTs > asOfMs + this.maxFutureSkewMs) {
        reasons.push('FUTURE_EXCHANGE_TIMESTAMP');
        state = QUALITY_STATES.INVALID;
      } else if (Number.isFinite(prevExTs) && exTs < prevExTs) {
        reasons.push('OUT_OF_ORDER_EXCHANGE_TIMESTAMP');
        state = QUALITY_STATES.INVALID;
      } else if (asOfMs - exTs > this.staleThresholdMs) {
        reasons.push(`STALE_EXCHANGE_TS_AGE_${asOfMs - exTs}MS`);
        state = QUALITY_STATES.STALE;
      }
    }

    // D01 / DQ-01 / DQ-03: Receive freshness & cached/fallback non-tradability
    const receivedAge = asOfMs - (event.receivedTs || asOfMs);
    if (receivedAge < -this.maxFutureSkewMs && state !== QUALITY_STATES.INVALID) {
      reasons.push('FUTURE_RECEIVED_TIMESTAMP');
      state = QUALITY_STATES.INVALID;
    }

    const isCachedOrFallback = Boolean(
      event.flags?.cached ||
      event.flags?.fallback ||
      event.isCached ||
      event.isFallback ||
      NON_TRADABLE_SOURCES.has(String(event.source || '').toUpperCase())
    );

    if (state !== QUALITY_STATES.INVALID) {
      if (receivedAge > this.staleThresholdMs) {
        state = QUALITY_STATES.STALE;
        reasons.push(`STALE_DATA_AGE_${receivedAge}MS`);
      } else if (state !== QUALITY_STATES.STALE && (receivedAge > this.degradedThresholdMs || isCachedOrFallback)) {
        state = QUALITY_STATES.DEGRADED;
        if (event.flags?.cached || event.isCached) reasons.push('USING_IN_MEMORY_CACHE');
        if (event.flags?.fallback || event.isFallback || NON_TRADABLE_SOURCES.has(String(event.source || '').toUpperCase())) {
          reasons.push('USING_FALLBACK_SOURCE');
        }
      }
    }

    // DQ-05: Cumulative volume drop check
    let deltaVolume = null;
    if (Number.isFinite(previousEvent?.cumulativeVolume) && Number.isFinite(event.cumulativeVolume)) {
      if (event.cumulativeVolume < previousEvent.cumulativeVolume) {
        if (state === QUALITY_STATES.FRESH) {
          reasons.push('VOLUME_CUMULATIVE_DECREASE_RESET_REQUIRED');
          state = QUALITY_STATES.DEGRADED;
        }
        deltaVolume = 0;
      } else {
        // D05: Repeated cumulative volume produces 0 deltaVolume without error
        deltaVolume = event.cumulativeVolume - previousEvent.cumulativeVolume;
      }
    }

    // DQ-04 / D05: Quiet market check (legitimate 0 new trades, NOT an error)
    const prevPrice = previousEvent ? (previousEvent.price ?? previousEvent.last) : null;
    const isRepetitive = previousEvent &&
      prevPrice === price &&
      previousEvent.cumulativeVolume === event.cumulativeVolume;
    if (isRepetitive) {
      event.flags = event.flags || {};
      event.flags.noTradeSinceLast = true;
    }

    const isValid = state !== QUALITY_STATES.INVALID;
    if (isValid) {
      this.lastValidEvent = event;
      this.consecutiveErrors = 0;
    } else {
      this.consecutiveErrors++;
      if (this.consecutiveErrors >= 3) {
        state = QUALITY_STATES.DISCONNECTED;
      }
    }

    const timestampVerified = Boolean(event.flags?.timestampVerified || (Number.isFinite(exTs) && event.timestampVerified));
    const freshnessClass = state === QUALITY_STATES.FRESH
      ? (timestampVerified ? QUALITY_STATES.FRESH_VERIFIED : QUALITY_STATES.FRESH_ESTIMATED)
      : state;

    const maxEntryAge = timestampVerified ? this.entryQuoteMaxAgeVerifiedMs : this.entryQuoteMaxAgeSnapshotMs;
    const effectiveAge = timestampVerified && Number.isFinite(exTs) ? (asOfMs - exTs) : receivedAge;
    const isTradable = Boolean(
      isValid &&
      state === QUALITY_STATES.FRESH &&
      !isCachedOrFallback &&
      effectiveAge <= Math.max(maxEntryAge, this.degradedThresholdMs)
    );

    return {
      isValid,
      isTradable,
      state,
      freshnessClass,
      timestampVerified,
      deltaVolume,
      reasons,
      profile: event.quality?.mode || PROFILES.L1_SNAPSHOT,
      ageMs: effectiveAge,
    };
  }

  /**
   * Normalizes and validates a V11 MarketEvent (Section 4.1), returning exact V11 state
   * (FRESH_VERIFIED | FRESH_ESTIMATED | DEGRADED | STALE | DISCONNECTED | INVALID).
   */
  validateV11MarketEvent(rawEvent, previousEvent = this.lastValidEvent, asOfMs = Date.now()) {
    const res = this.validateEvent(rawEvent, previousEvent, asOfMs);
    return {
      ...res,
      state: res.freshnessClass,
    };
  }

  isBasisValid(f1Ts, vn30Ts) {
    if (!f1Ts || !vn30Ts) return false;
    const diff = Math.abs(f1Ts - vn30Ts);
    return diff <= this.maxBasisTimestampDiffMs;
  }
}

module.exports = {
  DataQualityGate,
  QUALITY_STATES,
  PROFILES,
  NON_TRADABLE_SOURCES,
  partitionBarsByFinality,
  computeSynchronizedBasis,
};
