/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🛰️ VN30F V13 (Phase 1) — Canonical Market Data Hub & Quality Engine ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Normalizes multi-source feeds into canonical v13.0 MarketEvent     ║
 * ║  • Enforces availableTs causality, per-feed dedup (TC26),             ║
 * ║    out-of-order rejection (TC27), stale quote veto (TC28),            ║
 * ║    crossed-book validation, sequence gap + resync tracking (TC72),    ║
 * ║    cross-provider separation / no double counting (TC24, TC71),       ║
 * ║    contract rollover verification (TC73), and honest missing/sampled  ║
 * ║    capability labeling (TC25, TC70).                                  ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const crypto = require('crypto');
const entradeConfig = require('../../entrade/entradeConfig');
const { computeSynchronizedBasis } = require('./dataQualityGate');

const SCHEMA_VERSION = 'v13.0';

const EVENT_TYPES = Object.freeze({
  TRADE: 'TRADE',
  BOOK_SNAPSHOT: 'BOOK_SNAPSHOT',
  BOOK_DELTA: 'BOOK_DELTA',
  INDEX: 'INDEX',
  OI: 'OI',
  STATUS: 'STATUS',
  NEWS: 'NEWS',
});

const DERIVATIVE_EVENT_TYPES = new Set([
  EVENT_TYPES.TRADE,
  EVENT_TYPES.BOOK_SNAPSHOT,
  EVENT_TYPES.BOOK_DELTA,
  EVENT_TYPES.OI,
]);

const SOURCE_CAPABILITIES = Object.freeze({
  VPS_SNAPSHOT: Object.freeze({
    hasExchangeTs: false,
    hasSequence: false,
    hasOrderIds: false,
    hasAggressorSide: false,
    depthLevels: 3,
    hasTotalBookAggregate: true,
    samplingMode: 'POLLING_SNAPSHOT',
  }),
  SSI_MATCHED_FLOW: Object.freeze({
    hasExchangeTs: false,
    hasSequence: false,
    hasOrderIds: false,
    hasAggressorSide: true,
    depthLevels: 0,
    hasTotalBookAggregate: false,
    samplingMode: 'POLLING_AGGREGATE',
  }),
  VPS_VN30_INDEX: Object.freeze({
    hasExchangeTs: false,
    hasSequence: false,
    hasOrderIds: false,
    hasAggressorSide: false,
    depthLevels: 0,
    hasTotalBookAggregate: false,
    samplingMode: 'POLLING_SNAPSHOT',
  }),
  VPS_PILLARS: Object.freeze({
    hasExchangeTs: false,
    hasSequence: false,
    hasOrderIds: false,
    hasAggressorSide: false,
    depthLevels: 0,
    hasTotalBookAggregate: false,
    samplingMode: 'POLLING_SNAPSHOT',
  }),
  OI_FEED: Object.freeze({
    hasExchangeTs: false,
    hasSequence: false,
    hasOrderIds: false,
    hasAggressorSide: false,
    depthLevels: 0,
    hasTotalBookAggregate: false,
    samplingMode: 'DELAYED_PUBLICATION',
  }),
  ENTRADE_OMS: Object.freeze({
    hasExchangeTs: true,
    hasSequence: false,
    hasOrderIds: true,
    hasAggressorSide: true,
    depthLevels: 0,
    hasTotalBookAggregate: false,
    samplingMode: 'EVENT_STREAM',
  }),
  SYNTHETIC_FIXTURE: Object.freeze({
    hasExchangeTs: true,
    hasSequence: true,
    hasOrderIds: false,
    hasAggressorSide: true,
    depthLevels: 3,
    hasTotalBookAggregate: true,
    samplingMode: 'EVENT_STREAM',
    synthetic: true,
  }),
});

function computeSessionId(epochMs) {
  const ts = Number.isFinite(epochMs) ? epochMs : Date.now();
  const d = new Date(ts);
  const datePart = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
  const hh = Number(d.toLocaleTimeString('en-US', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false, hour: '2-digit' }));
  const period = hh < 12 ? 'AM' : 'PM';
  return `${datePart}-${period}`;
}

function parseBookLevel(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && Number.isFinite(Number(raw.price))) {
    return { price: Number(raw.price), vol: Number(raw.vol || raw.size || 0) };
  }
  if (typeof raw === 'string') {
    const parts = raw.split('|');
    const price = parseFloat(parts[0]);
    const vol = parseInt(parts[1] || '0', 10);
    if (Number.isFinite(price) && price > 0) {
      return { price, vol: Number.isFinite(vol) && vol >= 0 ? vol : 0 };
    }
  }
  return null;
}

class V13MarketDataHub {
  constructor(options = {}) {
    this.clock = options.clock || { now: () => Date.now() };
    this.staleThresholdMs = options.staleThresholdMs ?? 15000;
    this.maxFutureSkewMs = options.maxFutureSkewMs ?? 2000;
    this.maxDedupCacheSize = options.maxDedupCacheSize ?? 5000;
    this.providerMismatchPriceTol = options.providerMismatchPriceTol ?? 1.5;

    this._seqCounter = 0;
    this._dedupKeys = new Set();
    this._dedupQueue = [];
    this._streamState = new Map(); // `${source}:${instrumentId}:${eventType}` -> { lastExchangeTs, lastSequence, bookInvalidated, lastEvent }
    this._latestBySourceInstrument = new Map(); // `${source}:${instrumentId}` -> event
  }

  _rememberDedupKey(key) {
    if (this._dedupKeys.has(key)) return false;
    this._dedupKeys.add(key);
    this._dedupQueue.push(key);
    if (this._dedupQueue.length > this.maxDedupCacheSize) {
      const oldest = this._dedupQueue.shift();
      this._dedupKeys.delete(oldest);
    }
    return true;
  }

  _buildFingerprint(event) {
    const core = {
      s: event.source,
      i: event.instrumentId,
      t: event.eventType,
      ex: event.exchangeTs,
      seq: event.sequence,
      p: event.payload,
    };
    return crypto.createHash('sha1').update(JSON.stringify(core)).digest('hex').slice(0, 16);
  }

  /**
   * Normalizes and validates any raw market event into canonical v13.0 MarketEvent.
   */
  ingest(input = {}, options = {}) {
    const now = Number.isFinite(options.asOfMs) ? options.asOfMs : this.clock.now();
    this._seqCounter += 1;

    const source = String(input.source || 'UNKNOWN_SOURCE').trim().toUpperCase();
    const eventType = String(input.eventType || EVENT_TYPES.BOOK_SNAPSHOT).trim().toUpperCase();
    const capabilities = {
      ...(SOURCE_CAPABILITIES[source] || {
        hasExchangeTs: false,
        hasSequence: false,
        hasOrderIds: false,
        hasAggressorSide: false,
        depthLevels: 0,
        hasTotalBookAggregate: false,
        samplingMode: 'UNKNOWN',
      }),
      ...(input.capabilities || {}),
    };

    const rawInstrument = String(input.instrumentId || 'UNKNOWN').trim().toUpperCase();
    const chartAlias = input.chartAlias ? String(input.chartAlias).trim().toUpperCase() : null;
    const receivedTs = Number.isFinite(input.receivedTs) ? input.receivedTs : now;
    const exchangeTs = Number.isFinite(input.exchangeTs) ? input.exchangeTs : null;
    const publishedAt = Number.isFinite(input.publishedAt)
      ? input.publishedAt
      : (Number.isFinite(input.payload?.publishedAt) ? input.payload.publishedAt : null);

    // Causal availability timestamp: never earlier than receipt or publication time (TC62, TC68)
    const availableTs = Number.isFinite(input.availableTs)
      ? Math.max(input.availableTs, publishedAt ?? -Infinity)
      : Math.max(receivedTs, publishedAt ?? -Infinity);
    const processedTs = now;

    const sequence = input.sequence !== undefined && input.sequence !== null ? String(input.sequence) : null;
    const payload = input.payload && typeof input.payload === 'object' ? { ...input.payload } : {};
    const qualityFlags = new Set(Array.isArray(input.qualityFlags) ? input.qualityFlags : []);

    let isValid = true;
    let isTradable = true;
    let isDuplicate = false;

    if (capabilities.synthetic || input.synthetic === true) {
      qualityFlags.add('SYNTHETIC_FIXTURE');
    }
    if (exchangeTs === null) {
      qualityFlags.add('ESTIMATED_EXCHANGE_TS');
    }
    if (capabilities.samplingMode === 'POLLING_SNAPSHOT' || capabilities.samplingMode === 'POLLING_AGGREGATE') {
      qualityFlags.add('SAMPLED_SNAPSHOT_LIMITATION');
    }
    if (input.isCached === true) {
      qualityFlags.add('CACHED_DATA');
      isTradable = false;
    }
    if (input.isFallback === true) {
      qualityFlags.add('FALLBACK_DATA');
      isTradable = false;
    }

    // TC73: Contract verification for derivative events (reject unresolved or chart-alias-only instruments)
    if (DERIVATIVE_EVENT_TYPES.has(eventType)) {
      if (!entradeConfig.isBrokerVerifiedContractSymbol(rawInstrument)) {
        qualityFlags.add('UNRESOLVED_CONTRACT_MAPPING');
        isValid = false;
        isTradable = false;
      }
    }

    // TC25: Aggressor side epistemic honesty on TRADE events
    if (eventType === EVENT_TYPES.TRADE) {
      const rawSide = payload.aggressorSide ? String(payload.aggressorSide).trim().toUpperCase() : '';
      if (!['BUY', 'SELL', 'BOTH', 'UNKNOWN'].includes(rawSide)) {
        payload.aggressorSide = 'UNKNOWN';
        qualityFlags.add('AGGRESSOR_SIDE_UNKNOWN');
      } else {
        payload.aggressorSide = rawSide;
        if (rawSide === 'UNKNOWN') qualityFlags.add('AGGRESSOR_SIDE_UNKNOWN');
      }
      if (payload.inferredAggressor === true) {
        qualityFlags.add('INFERRED_AGGRESSOR_SIDE');
      }
    }

    // Book integrity check: crossed book invalid outside auction
    if (eventType === EVENT_TYPES.BOOK_SNAPSHOT || eventType === EVENT_TYPES.BOOK_DELTA) {
      const bestBid = Number(payload.bestBid ?? payload.bids?.[0]?.price ?? NaN);
      const bestAsk = Number(payload.bestAsk ?? payload.asks?.[0]?.price ?? NaN);
      const isAuction = Boolean(payload.isAuction || input.isAuction);
      if (!isAuction && Number.isFinite(bestBid) && Number.isFinite(bestAsk) && bestBid > 0 && bestAsk > 0 && bestBid > bestAsk) {
        qualityFlags.add('CROSSED_BOOK_INVALID');
        isValid = false;
        isTradable = false;
      }
    }

    // Timestamp freshness & future skew checks (TC28)
    if (exchangeTs !== null && exchangeTs > now + this.maxFutureSkewMs) {
      qualityFlags.add('FUTURE_EXCHANGE_TS');
      isValid = false;
      isTradable = false;
    }
    const referenceTs = exchangeTs !== null ? exchangeTs : receivedTs;
    const ageMs = now - referenceTs;
    if (ageMs > this.staleThresholdMs) {
      qualityFlags.add('STALE_QUOTE');
      isTradable = false;
    }

    const eventId = input.eventId || `${source}:${rawInstrument}:${receivedTs}:${this._seqCounter}`;
    const candidateEvent = {
      schemaVersion: SCHEMA_VERSION,
      source,
      instrumentId: rawInstrument,
      chartAlias,
      sessionId: input.sessionId || computeSessionId(receivedTs),
      eventType,
      exchangeTs,
      receivedTs,
      availableTs,
      processedTs,
      sequence,
      eventId,
      capabilities,
      payload,
      raw: input.raw ?? null,
    };

    // TC26: Per-source deduplication (never dedup across different sources — TC71 keeps providers separate)
    const dedupToken = input.eventId
      ? `${source}:${rawInstrument}:${eventType}:ID:${input.eventId}`
      : (sequence !== null
        ? `${source}:${rawInstrument}:${eventType}:SEQ:${sequence}`
        : `${source}:${rawInstrument}:${eventType}:FP:${this._buildFingerprint(candidateEvent)}`);

    if (!this._rememberDedupKey(dedupToken)) {
      isDuplicate = true;
      isTradable = false;
      qualityFlags.add('DUPLICATE_EVENT');
    }

    // Stream ordering (TC27) & Sequence Gap + Resync state (TC72)
    const streamKey = `${source}:${rawInstrument}:${eventType}`;
    const bookStreamKey = `${source}:${rawInstrument}:BOOK`;
    const prevState = this._streamState.get(streamKey) || { lastExchangeTs: null, lastSequence: null };
    const bookState = this._streamState.get(bookStreamKey) || { lastSequence: null, bookInvalidated: false };

    if (!isDuplicate) {
      if (exchangeTs !== null && Number.isFinite(prevState.lastExchangeTs) && exchangeTs < prevState.lastExchangeTs) {
        qualityFlags.add('OUT_OF_ORDER_EVENT');
        isValid = false;
        isTradable = false;
      }

      const parsedSeq = sequence !== null && /^\d+$/.test(sequence) ? Number(sequence) : null;
      const isBookEvent = eventType === EVENT_TYPES.BOOK_SNAPSHOT || eventType === EVENT_TYPES.BOOK_DELTA;

      if (isBookEvent) {
        if (eventType === EVENT_TYPES.BOOK_SNAPSHOT && isValid) {
          if (bookState.bookInvalidated) {
            qualityFlags.add('BOOK_RESYNCED');
          }
          bookState.bookInvalidated = false;
          if (parsedSeq !== null) bookState.lastSequence = parsedSeq;
        } else if (eventType === EVENT_TYPES.BOOK_DELTA) {
          if (bookState.bookInvalidated) {
            qualityFlags.add('BOOK_INVALID_PENDING_RESYNC');
            isValid = false;
            isTradable = false;
          } else if (parsedSeq !== null && bookState.lastSequence !== null && parsedSeq > bookState.lastSequence + 1) {
            bookState.bookInvalidated = true;
            qualityFlags.add('SEQUENCE_GAP_DETECTED');
            qualityFlags.add('BOOK_RESYNC_REQUIRED');
            isValid = false;
            isTradable = false;
          } else if (parsedSeq !== null) {
            bookState.lastSequence = parsedSeq;
          }
        }
        this._streamState.set(bookStreamKey, bookState);
      } else if (parsedSeq !== null) {
        if (prevState.lastSequence !== null && parsedSeq > prevState.lastSequence + 1) {
          qualityFlags.add('SEQUENCE_GAP_DETECTED');
        }
        prevState.lastSequence = Math.max(prevState.lastSequence ?? parsedSeq, parsedSeq);
      }

      if (isValid && exchangeTs !== null) {
        prevState.lastExchangeTs = Math.max(prevState.lastExchangeTs ?? exchangeTs, exchangeTs);
      }
      this._streamState.set(streamKey, prevState);
    }

    const finalEvent = {
      ...candidateEvent,
      ageMs,
      isDuplicate,
      isValid,
      isTradable: Boolean(isValid && isTradable && !isDuplicate),
      qualityFlags: Array.from(qualityFlags),
    };

    if (finalEvent.isValid && !finalEvent.isDuplicate) {
      this._latestBySourceInstrument.set(`${source}:${rawInstrument}`, finalEvent);
    }

    return finalEvent;
  }

  /**
   * Adapts a raw VPS futures snapshot (`getpsalldatalsnapshot`) into canonical MarketEvent.
   */
  normalizeVpsFuturesSnapshot(rawSnapshot = {}, meta = {}) {
    const bids = [rawSnapshot.g1, rawSnapshot.g2, rawSnapshot.g3].map(parseBookLevel).filter(Boolean);
    const asks = [rawSnapshot.g4, rawSnapshot.g5, rawSnapshot.g6].map(parseBookLevel).filter(Boolean);
    let totalBidVol = null;
    let totalAskVol = null;
    if (typeof rawSnapshot.g7 === 'string' && rawSnapshot.g7.includes('|')) {
      const [bStr, aStr] = rawSnapshot.g7.split('|');
      const b = parseInt(bStr, 10);
      const a = parseInt(aStr, 10);
      if (Number.isFinite(b)) totalBidVol = b;
      if (Number.isFinite(a)) totalAskVol = a;
    }

    const price = parseFloat(rawSnapshot.lastPrice ?? rawSnapshot.price ?? 0);
    return this.ingest({
      source: 'VPS_SNAPSHOT',
      instrumentId: meta.instrumentId || rawSnapshot.sym || rawSnapshot.symbol || 'UNKNOWN',
      chartAlias: meta.chartAlias || 'VN30F1M',
      eventType: EVENT_TYPES.BOOK_SNAPSHOT,
      exchangeTs: null,
      receivedTs: meta.receivedTs ?? this.clock.now(),
      isCached: Boolean(meta.isCached),
      isFallback: Boolean(meta.isFallback),
      payload: {
        lastPrice: Number.isFinite(price) && price > 0 ? price : null,
        referencePrice: Number.isFinite(parseFloat(rawSnapshot.r)) ? parseFloat(rawSnapshot.r) : null,
        high: Number.isFinite(parseFloat(rawSnapshot.highPrice)) ? parseFloat(rawSnapshot.highPrice) : null,
        low: Number.isFinite(parseFloat(rawSnapshot.lowPrice)) ? parseFloat(rawSnapshot.lowPrice) : null,
        cumulativeVolume: Number.isFinite(parseInt(rawSnapshot.lot, 10)) ? parseInt(rawSnapshot.lot, 10) : null,
        lastTradeVolume: Number.isFinite(parseInt(rawSnapshot.lastVolume, 10)) ? parseInt(rawSnapshot.lastVolume, 10) : null,
        bestBid: bids[0]?.price ?? null,
        bestAsk: asks[0]?.price ?? null,
        bids,
        asks,
        totalBidVol,
        totalAskVol,
      },
      raw: meta.includeRaw === false ? null : rawSnapshot,
    }, { asOfMs: meta.asOfMs });
  }

  /**
   * Adapts SSI matched flow summary (`orderFlowTracker.js`) into canonical MarketEvent (separate from VPS — TC71).
   */
  normalizeSsiMatchedFlow(ssiFlow = {}, meta = {}) {
    const inferred = ssiFlow.source === 'INTRADAY_TICK_FLOW';
    return this.ingest({
      source: 'SSI_MATCHED_FLOW',
      instrumentId: meta.instrumentId || ssiFlow.symbol || 'UNKNOWN',
      chartAlias: meta.chartAlias || 'VN30F1M',
      eventType: EVENT_TYPES.TRADE,
      exchangeTs: null,
      receivedTs: meta.receivedTs ?? this.clock.now(),
      capabilities: {
        hasAggressorSide: !inferred,
      },
      payload: {
        aggressorSide: 'BOTH',
        inferredAggressor: inferred,
        activeBuyVol: Number.isFinite(Number(ssiFlow.longVol)) ? Number(ssiFlow.longVol) : null,
        activeSellVol: Number.isFinite(Number(ssiFlow.shortVol)) ? Number(ssiFlow.shortVol) : null,
        totalMatchedVol: Number.isFinite(Number(ssiFlow.totalVol)) ? Number(ssiFlow.totalVol) : null,
        deltaBuyVol: ssiFlow.hasDelta ? Number(ssiFlow.deltaLong || 0) : null,
        deltaSellVol: ssiFlow.hasDelta ? Number(ssiFlow.deltaShort || 0) : null,
        topLongPrices: Array.isArray(ssiFlow.topLongPrices) ? ssiFlow.topLongPrices : [],
        topShortPrices: Array.isArray(ssiFlow.topShortPrices) ? ssiFlow.topShortPrices : [],
      },
      raw: meta.includeRaw === false ? null : ssiFlow,
    }, { asOfMs: meta.asOfMs });
  }

  /**
   * Adapts VN30 spot index snapshot.
   */
  normalizeVn30IndexSnapshot(indexData = {}, meta = {}) {
    return this.ingest({
      source: 'VPS_VN30_INDEX',
      instrumentId: 'VN30',
      chartAlias: 'VN30',
      eventType: EVENT_TYPES.INDEX,
      exchangeTs: null,
      receivedTs: meta.receivedTs ?? this.clock.now(),
      payload: {
        indexValue: Number.isFinite(Number(indexData.price ?? indexData.cIndex)) ? Number(indexData.price ?? indexData.cIndex) : null,
        openValue: Number.isFinite(Number(indexData.prevPrice ?? indexData.oIndex)) ? Number(indexData.prevPrice ?? indexData.oIndex) : null,
        volume: Number.isFinite(Number(indexData.volume ?? indexData.vol)) ? Number(indexData.volume ?? indexData.vol) : null,
      },
      raw: meta.includeRaw === false ? null : indexData,
    }, { asOfMs: meta.asOfMs });
  }

  /**
   * Adapts OI / Foreign flow event with strict publication timestamp causality (TC68).
   */
  normalizeOiEvent(oiData = {}, meta = {}) {
    const receivedTs = meta.receivedTs ?? this.clock.now();
    const publishedAt = Number.isFinite(oiData.publishedAt) ? oiData.publishedAt : receivedTs;
    return this.ingest({
      source: 'OI_FEED',
      instrumentId: meta.instrumentId || oiData.symbol || 'UNKNOWN',
      chartAlias: meta.chartAlias || 'VN30F1M',
      eventType: EVENT_TYPES.OI,
      exchangeTs: null,
      receivedTs,
      publishedAt,
      availableTs: Math.max(receivedTs, publishedAt),
      payload: {
        openInterest: Number.isFinite(Number(oiData.oi)) ? Number(oiData.oi) : null,
        foreignNetVol: Number.isFinite(Number(oiData.foreignNet)) ? Number(oiData.foreignNet) : null,
        publishedAt,
      },
      raw: meta.includeRaw === false ? null : oiData,
    }, { asOfMs: meta.asOfMs });
  }

  /**
   * Compares two providers for the same instrument WITHOUT double-counting volumes (TC24, TC71).
   */
  compareProviders(instrumentId, sourceA, sourceB, { maxTimeDiffMs = 10000 } = {}) {
    const evA = this._latestBySourceInstrument.get(`${String(sourceA).toUpperCase()}:${String(instrumentId).toUpperCase()}`) || null;
    const evB = this._latestBySourceInstrument.get(`${String(sourceB).toUpperCase()}:${String(instrumentId).toUpperCase()}`) || null;
    if (!evA || !evB) {
      return { aligned: false, status: 'MISSING_PROVIDER', timeDiffMs: null, priceDiff: null, doubleCountProtected: true };
    }
    const tsA = evA.exchangeTs ?? evA.receivedTs;
    const tsB = evB.exchangeTs ?? evB.receivedTs;
    const timeDiffMs = Math.abs(tsA - tsB);
    const priceA = evA.payload?.lastPrice ?? evA.payload?.price ?? null;
    const priceB = evB.payload?.lastPrice ?? evB.payload?.price ?? null;
    const priceDiff = (Number.isFinite(priceA) && Number.isFinite(priceB))
      ? Number(Math.abs(priceA - priceB).toFixed(2))
      : null;

    const timeAligned = timeDiffMs <= maxTimeDiffMs;
    const priceAgreed = priceDiff === null || priceDiff <= this.providerMismatchPriceTol;

    return {
      aligned: timeAligned && priceAgreed,
      status: !timeAligned ? 'TIMESTAMP_MISALIGNED' : (!priceAgreed ? 'PROVIDER_PRICE_DISAGREEMENT' : 'ALIGNED'),
      timeDiffMs,
      priceDiff,
      sourcesKeptSeparate: true,
      doubleCountProtected: true,
      volumeA: evA.payload?.cumulativeVolume ?? evA.payload?.totalMatchedVol ?? null,
      volumeB: evB.payload?.cumulativeVolume ?? evB.payload?.totalMatchedVol ?? null,
    };
  }

  /**
   * Computes synchronized basis between latest F1M and VN30 index events (reuses DataQualityGate D07).
   */
  computeLatestBasis(instrumentId, { futuresSource = 'VPS_SNAPSHOT', indexSource = 'VPS_VN30_INDEX', maxDiffMs = 10000 } = {}) {
    const f1 = this._latestBySourceInstrument.get(`${futuresSource}:${String(instrumentId).toUpperCase()}`);
    const idx = this._latestBySourceInstrument.get(`${indexSource}:VN30`);
    if (!f1 || !idx) {
      return { valid: false, status: 'UNKNOWN', basis: null, reasonCode: 'MISSING_STREAM' };
    }
    return computeSynchronizedBasis({
      f1Price: f1.payload?.lastPrice,
      f1Ts: f1.exchangeTs ?? f1.receivedTs,
      vn30Price: idx.payload?.indexValue,
      vn30Ts: idx.exchangeTs ?? idx.receivedTs,
      maxDiffMs,
    });
  }
}

module.exports = {
  V13MarketDataHub,
  SOURCE_CAPABILITIES,
  EVENT_TYPES,
  SCHEMA_VERSION,
  computeSessionId,
};
