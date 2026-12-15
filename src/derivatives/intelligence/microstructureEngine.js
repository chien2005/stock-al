/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🔬 VN30F V13 (Phase 2) — Microstructure Intelligence Engine D01–D12 ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  Causal multi-window feature computation over canonical v13.0 events: ║
 * ║   D01 Matched Tape         D02 Depth/Spread       D03 Book Imbalance  ║
 * ║   D04 Order Flow Imbalance D05 CVD & Divergence   D06 Liquidity Vacuum║
 * ║   D07 Absorption Candidate D08 Withdrawal/Replenish                   ║
 * ║   D09 VN30 Breadth/Pillars D10 Basis/Spread       D11 OI/Rollover     ║
 * ║   D12 Session/Volatility/Time-of-Day Baseline                         ║
 * ║  Strict epistemic discipline: withdrawal != proven spoofing,          ║
 * ║  absorption != guaranteed reversal, unknown stays UNKNOWN.            ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const { EVENT_TYPES } = require('../data/v13MarketDataHub');
const { BasisVelocityEngine } = require('../engines/basisVelocityEngine');
const { EffortResultEngine } = require('../engines/effortResultEngine');
const { ExpiryRolloverEngine, classifySessionMicroPhase } = require('./expiryRolloverEngine');

const FEATURE_VERSION = 'v13.2-p2';
const DEFAULT_WINDOWS_MS = Object.freeze([5000, 15000, 60000, 300000]);

function computeEfficiencyRatio(prices = []) {
  if (!Array.isArray(prices) || prices.length < 2) return null;
  let pathLen = 0;
  for (let i = 1; i < prices.length; i++) {
    pathLen += Math.abs(prices[i] - prices[i - 1]);
  }
  const net = Math.abs(prices[prices.length - 1] - prices[0]);
  if (pathLen <= 0) return 0;
  return Number((net / pathLen).toFixed(3));
}

function computeRealizedVol(prices = []) {
  if (!Array.isArray(prices) || prices.length < 3) return null;
  const diffs = [];
  for (let i = 1; i < prices.length; i++) {
    diffs.push(prices[i] - prices[i - 1]);
  }
  const mean = diffs.reduce((s, x) => s + x, 0) / diffs.length;
  const variance = diffs.reduce((s, x) => s + ((x - mean) ** 2), 0) / diffs.length;
  return Number(Math.sqrt(variance).toFixed(3));
}

class MicrostructureEngine {
  constructor(options = {}) {
    this.featureVersion = FEATURE_VERSION;
    this.windowsMs = options.windowsMs || DEFAULT_WINDOWS_MS;
    this.maxHistoryMs = options.maxHistoryMs ?? (15 * 60 * 1000);
    this.withdrawalMinSize = options.withdrawalMinSize ?? 200;
    this.withdrawalDropRatio = options.withdrawalDropRatio ?? 0.6;
    this.vacuumMinPriceMove = options.vacuumMinPriceMove ?? 1.2;
    this.vacuumMaxVolRatio = options.vacuumMaxVolRatio ?? 0.45;
    this.absorptionMinVolRatio = options.absorptionMinVolRatio ?? 1.5;
    this.absorptionMaxPriceMove = options.absorptionMaxPriceMove ?? 0.8;

    this.basisEngine = new BasisVelocityEngine(options.maxBasisDiffMs ?? 10000);
    this.effortEngine = new EffortResultEngine();
    this.expiryEngine = new ExpiryRolloverEngine(options.expiryOptions || {});

    // Time-of-day baseline volume per 15-min bucket (contracts/minute), optional external seeding
    this.todVolumeBaseline = options.todVolumeBaseline || {}; // { "09:00": 1800, "10:00": 1100, ... }

    this.activeContractId = null;
    this._resetContractBuffers();
  }

  _resetContractBuffers() {
    this.bookSamples = [];    // [{ ts, price, bestBid, bestAsk, bestBidVol, bestAskVol, top3BidVol, top3AskVol, totalBidVol, totalAskVol, cumVol, ofi, sampled }]
    this.tradeSamples = [];   // [{ ts, price, size, aggressorSide, signedVol, unknownVol }]
    this.ssiFlowSamples = []; // [{ ts, buyVol, sellVol, totalVol, deltaBuy, deltaSell }]
    this.indexSamples = [];   // [{ ts, indexValue }]
    this.pillarLatest = null;
    this.oiLatest = null;
    this.f2Latest = null;
    this.basisEngine.reset();
    this._prevBook = null;
    this._lastCumulativeVol = null;
    this._lastFeatures = null;
  }

  /**
   * Computes 15-minute time-of-day bucket key (e.g. "09:15", "13:30") for TC35 relative baseline.
   */
  _todBucketKey(epochMs) {
    const d = new Date(epochMs);
    const hm = d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false }).slice(0, 5);
    const [h, m] = hm.split(':').map(Number);
    const bucketMin = Math.floor(m / 15) * 15;
    return `${String(h).padStart(2, '0')}:${String(bucketMin).padStart(2, '0')}`;
  }

  _pruneBefore(arr, cutoffTs) {
    while (arr.length > 0 && arr[0].ts < cutoffTs) {
      arr.shift();
    }
  }

  /**
   * Ingests a single validated canonical v13.0 MarketEvent and returns updated D01–D12 feature snapshot.
   * Automatically resets buffers cleanly if active F1M contract rolls over (TC41).
   */
  ingestEvent(event, context = {}) {
    if (!event || event.isValid === false || event.isDuplicate === true) {
      return this._lastFeatures;
    }

    const ts = event.availableTs ?? event.receivedTs ?? Date.now();
    const cutoff = ts - this.maxHistoryMs;

    // Rollover contract guard: isolate F2 events if tracking F1, or cleanly reset when F1 rolls over!
    if (event.chartAlias === 'VN30F2M') {
      this.f2Latest = {
        ts,
        symbol: event.instrumentId,
        price: event.payload?.lastPrice ?? event.payload?.price ?? null,
        volume: event.payload?.cumulativeVolume ?? null,
      };
      return this.computeFeatures(ts, context);
    }

    if (
      (event.eventType === EVENT_TYPES.BOOK_SNAPSHOT || event.eventType === EVENT_TYPES.BOOK_DELTA || event.eventType === EVENT_TYPES.TRADE) &&
      event.instrumentId &&
      event.instrumentId !== 'UNKNOWN' &&
      event.chartAlias !== 'VN30'
    ) {
      if (this.activeContractId && this.activeContractId !== event.instrumentId) {
        this._resetContractBuffers();
      }
      this.activeContractId = event.instrumentId;
    }

    if (event.eventType === EVENT_TYPES.BOOK_SNAPSHOT || event.eventType === EVENT_TYPES.BOOK_DELTA) {
      this._ingestBookEvent(event, ts, cutoff);
    } else if (event.eventType === EVENT_TYPES.TRADE) {
      this._ingestTradeEvent(event, ts, cutoff);
    } else if (event.eventType === EVENT_TYPES.INDEX) {
      const val = Number(event.payload?.indexValue ?? event.payload?.price);
      if (Number.isFinite(val) && val > 0) {
        this.indexSamples.push({ ts, indexValue: val });
        this._pruneBefore(this.indexSamples, cutoff);
      }
    } else if (event.eventType === EVENT_TYPES.OI) {
      this.oiLatest = {
        ts,
        openInterest: event.payload?.openInterest ?? null,
        foreignNetVol: event.payload?.foreignNetVol ?? null,
        publishedAt: event.payload?.publishedAt ?? ts,
      };
    }

    if (context.pillars) {
      this.pillarLatest = { ts, ...context.pillars };
    }

    return this.computeFeatures(ts, context);
  }

  _ingestBookEvent(event, ts, cutoff) {
    const p = event.payload || {};
    const bids = Array.isArray(p.bids) ? p.bids : [];
    const asks = Array.isArray(p.asks) ? p.asks : [];
    const bestBid = Number(p.bestBid ?? bids[0]?.price ?? NaN);
    const bestAsk = Number(p.bestAsk ?? asks[0]?.price ?? NaN);
    const bestBidVol = Number(p.bestBidVol ?? bids[0]?.vol ?? NaN);
    const bestAskVol = Number(p.bestAskVol ?? asks[0]?.vol ?? NaN);
    const top3BidVol = bids.length > 0 ? bids.reduce((s, l) => s + (Number(l.vol) || 0), 0) : (Number.isFinite(bestBidVol) ? bestBidVol : null);
    const top3AskVol = asks.length > 0 ? asks.reduce((s, l) => s + (Number(l.vol) || 0), 0) : (Number.isFinite(bestAskVol) ? bestAskVol : null);
    const totalBidVol = Number.isFinite(Number(p.totalBidVol)) ? Number(p.totalBidVol) : top3BidVol;
    const totalAskVol = Number.isFinite(Number(p.totalAskVol)) ? Number(p.totalAskVol) : top3AskVol;
    const price = Number(p.lastPrice ?? p.price ?? (Number.isFinite(bestBid) && Number.isFinite(bestAsk) ? (bestBid + bestAsk) / 2 : NaN));
    const cumVol = Number.isFinite(Number(p.cumulativeVolume)) ? Number(p.cumulativeVolume) : null;

    let volDelta = 0;
    if (cumVol !== null) {
      if (this._lastCumulativeVol !== null && cumVol >= this._lastCumulativeVol) {
        volDelta = cumVol - this._lastCumulativeVol;
      }
      this._lastCumulativeVol = cumVol;
    }

    // D04: Cont/Kukanov/Stoikov Order Flow Imbalance (OFI)
    let ofi = null;
    let bidWithdrawalCandidate = false;
    let askWithdrawalCandidate = false;
    let bidReplenishmentCandidate = false;
    let askReplenishmentCandidate = false;

    if (
      this._prevBook &&
      Number.isFinite(bestBid) && Number.isFinite(bestAsk) &&
      Number.isFinite(bestBidVol) && Number.isFinite(bestAskVol) &&
      Number.isFinite(this._prevBook.bestBid) && Number.isFinite(this._prevBook.bestAsk) &&
      Number.isFinite(this._prevBook.bestBidVol) && Number.isFinite(this._prevBook.bestAskVol)
    ) {
      const prev = this._prevBook;
      const eBid = (bestBid >= prev.bestBid ? bestBidVol : 0) - (bestBid <= prev.bestBid ? prev.bestBidVol : 0);
      const eAsk = (bestAsk <= prev.bestAsk ? bestAskVol : 0) - (bestAsk >= prev.bestAsk ? prev.bestAskVol : 0);
      ofi = Number((eBid - eAsk).toFixed(2));

      // D08 (TC16/TC17): Large resting size disappears BEFORE touch with minimal trade volume -> withdrawal candidate (NOT proof of spoofing!)
      if (
        bestBid === prev.bestBid &&
        prev.bestBidVol >= this.withdrawalMinSize &&
        bestBidVol <= prev.bestBidVol * (1 - this.withdrawalDropRatio) &&
        volDelta < (prev.bestBidVol - bestBidVol) * 0.25
      ) {
        bidWithdrawalCandidate = true;
      }
      if (
        bestAsk === prev.bestAsk &&
        prev.bestAskVol >= this.withdrawalMinSize &&
        bestAskVol <= prev.bestAskVol * (1 - this.withdrawalDropRatio) &&
        volDelta < (prev.bestAskVol - bestAskVol) * 0.25
      ) {
        askWithdrawalCandidate = true;
      }

      // D08 (TC20): Trades hit level yet resting size refills/stays high -> replenishment candidate (subject to sampling limitation)
      if (bestBid === prev.bestBid && volDelta >= 80 && bestBidVol >= prev.bestBidVol * 0.85 && bestBidVol >= 100) {
        bidReplenishmentCandidate = true;
      }
      if (bestAsk === prev.bestAsk && volDelta >= 80 && bestAskVol >= prev.bestAskVol * 0.85 && bestAskVol >= 100) {
        askReplenishmentCandidate = true;
      }
    }

    const sample = {
      ts,
      price: Number.isFinite(price) ? price : null,
      bestBid: Number.isFinite(bestBid) ? bestBid : null,
      bestAsk: Number.isFinite(bestAsk) ? bestAsk : null,
      bestBidVol: Number.isFinite(bestBidVol) ? bestBidVol : null,
      bestAskVol: Number.isFinite(bestAskVol) ? bestAskVol : null,
      top3BidVol,
      top3AskVol,
      totalBidVol,
      totalAskVol,
      cumVol,
      volDelta,
      ofi,
      bidWithdrawalCandidate,
      askWithdrawalCandidate,
      bidReplenishmentCandidate,
      askReplenishmentCandidate,
      sampled: Boolean(event.qualityFlags?.includes('SAMPLED_SNAPSHOT_LIMITATION')),
    };

    this.bookSamples.push(sample);
    this._prevBook = sample;
    this._pruneBefore(this.bookSamples, cutoff);
  }

  _ingestTradeEvent(event, ts, cutoff) {
    const p = event.payload || {};
    // SSI aggregate stream vs individual trade stream
    if (event.source === 'SSI_MATCHED_FLOW') {
      const buyVol = Number(p.activeBuyVol);
      const sellVol = Number(p.activeSellVol);
      const totalVol = Number(p.totalMatchedVol);
      if (Number.isFinite(buyVol) && Number.isFinite(sellVol)) {
        const prev = this.ssiFlowSamples[this.ssiFlowSamples.length - 1] || null;
        const deltaBuy = Number.isFinite(Number(p.deltaBuyVol))
          ? Number(p.deltaBuyVol)
          : (prev && buyVol >= prev.buyVol ? buyVol - prev.buyVol : 0);
        const deltaSell = Number.isFinite(Number(p.deltaSellVol))
          ? Number(p.deltaSellVol)
          : (prev && sellVol >= prev.sellVol ? sellVol - prev.sellVol : 0);
        this.ssiFlowSamples.push({ ts, buyVol, sellVol, totalVol, deltaBuy, deltaSell });
        this._pruneBefore(this.ssiFlowSamples, cutoff);
      }
      return;
    }

    const size = Number(p.size ?? p.volume ?? 0);
    const price = Number(p.price ?? p.lastPrice ?? NaN);
    const side = String(p.aggressorSide || 'UNKNOWN').toUpperCase();
    if (!Number.isFinite(size) || size <= 0) return;

    const signedVol = side === 'BUY' ? size : (side === 'SELL' ? -size : 0);
    const unknownVol = (side === 'BUY' || side === 'SELL') ? 0 : size;

    this.tradeSamples.push({
      ts,
      price: Number.isFinite(price) ? price : null,
      size,
      aggressorSide: side,
      signedVol,
      unknownVol,
    });
    this._pruneBefore(this.tradeSamples, cutoff);
  }

  /**
   * Computes full causal D01–D12 microstructure feature snapshot as of `asOfMs`.
   */
  computeFeatures(asOfMs = Date.now(), context = {}) {
    const latestBook = this.bookSamples[this.bookSamples.length - 1] || null;
    const latestIndex = this.indexSamples[this.indexSamples.length - 1] || null;
    const session = classifySessionMicroPhase(asOfMs);

    // D11: Expiry & Rollover state
    const expiry = this.expiryEngine.evaluate({
      asOfMs,
      f1Symbol: this.activeContractId || context.f1Symbol || null,
      f2Symbol: this.f2Latest?.symbol || context.f2Symbol || null,
      f1MatureDate: context.f1MatureDate || null,
      f1Volume: latestBook?.cumVol ?? context.f1Volume ?? null,
      f2Volume: this.f2Latest?.volume ?? context.f2Volume ?? null,
      f1Price: latestBook?.price ?? null,
      f2Price: this.f2Latest?.price ?? null,
      openPositionContractId: context.openPositionContractId || null,
    });

    // Multi-window price, volume, OFI, CVD, efficiency
    const windows = {};
    for (const winMs of this.windowsMs) {
      const startTs = asOfMs - winMs;
      const bWin = this.bookSamples.filter(s => s.ts >= startTs && s.ts <= asOfMs);
      const tWin = this.tradeSamples.filter(s => s.ts >= startTs && s.ts <= asOfMs);
      const ssiWin = this.ssiFlowSamples.filter(s => s.ts >= startTs && s.ts <= asOfMs);

      const prices = bWin.map(s => s.price).filter(Number.isFinite);
      const priceDelta = prices.length >= 2 ? Number((prices[prices.length - 1] - prices[0]).toFixed(2)) : 0;
      const bookVolDelta = bWin.reduce((sum, s) => sum + (s.volDelta || 0), 0);
      const tradeTotalVol = tWin.reduce((sum, s) => sum + s.size, 0);
      const tradeSignedVol = tWin.reduce((sum, s) => sum + s.signedVol, 0);
      const tradeUnknownVol = tWin.reduce((sum, s) => sum + s.unknownVol, 0);
      const ssiDeltaCvd = ssiWin.reduce((sum, s) => sum + (s.deltaBuy - s.deltaSell), 0);

      const effectiveVol = tradeTotalVol > 0 ? tradeTotalVol : bookVolDelta;
      const ofiSum = bWin.reduce((sum, s) => sum + (Number.isFinite(s.ofi) ? s.ofi : 0), 0);
      const hasOfi = bWin.some(s => Number.isFinite(s.ofi));

      windows[`${Math.round(winMs / 1000)}s`] = {
        sampleCount: bWin.length + tWin.length,
        isWarmedUp: bWin.length >= 2 || tWin.length >= 2,
        priceDelta,
        efficiencyRatio: computeEfficiencyRatio(prices),
        realizedVol: computeRealizedVol(prices),
        volume: effectiveVol,
        tradeRatePerSec: Number((effectiveVol / Math.max(1, winMs / 1000)).toFixed(2)),
        ofi: hasOfi ? Number(ofiSum.toFixed(2)) : null,
        cvd: tradeTotalVol > 0 ? tradeSignedVol : (ssiWin.length > 0 ? ssiDeltaCvd : null),
        unknownAggressorFraction: tradeTotalVol > 0 ? Number((tradeUnknownVol / tradeTotalVol).toFixed(3)) : null,
      };
    }

    // D02 & D03: Depth, Spread & Book Imbalance
    const spread = (latestBook && Number.isFinite(latestBook.bestBid) && Number.isFinite(latestBook.bestAsk))
      ? Number((latestBook.bestAsk - latestBook.bestBid).toFixed(2))
      : null;
    const topImbalance = (latestBook && Number.isFinite(latestBook.top3BidVol) && Number.isFinite(latestBook.top3AskVol) && (latestBook.top3BidVol + latestBook.top3AskVol) > 0)
      ? Number(((latestBook.top3BidVol - latestBook.top3AskVol) / (latestBook.top3BidVol + latestBook.top3AskVol)).toFixed(3))
      : null;
    const totalImbalance = (latestBook && Number.isFinite(latestBook.totalBidVol) && Number.isFinite(latestBook.totalAskVol) && (latestBook.totalBidVol + latestBook.totalAskVol) > 0)
      ? Number(((latestBook.totalBidVol - latestBook.totalAskVol) / (latestBook.totalBidVol + latestBook.totalAskVol)).toFixed(3))
      : null;

    // D12 (TC35): Time-of-day relative volume baseline
    const todKey = this._todBucketKey(asOfMs);
    const baselinePerMin = this.todVolumeBaseline[todKey] ?? context.baselineVolPerMin ?? 1200;
    const w60 = windows['60s'] || { volume: 0, priceDelta: 0, cvd: null, efficiencyRatio: null, isWarmedUp: false };
    const relativeVolRatio = baselinePerMin > 0 ? Number((w60.volume / baselinePerMin).toFixed(2)) : null;

    // D06 (TC21): Liquidity Vacuum detection (fast price move on thin volume & shallow depth)
    const nearDepth = (latestBook && Number.isFinite(latestBook.top3BidVol) && Number.isFinite(latestBook.top3AskVol))
      ? (latestBook.top3BidVol + latestBook.top3AskVol)
      : null;
    const impactPer100Contracts = (w60.volume > 0)
      ? Number(((Math.abs(w60.priceDelta) / w60.volume) * 100).toFixed(3))
      : null;
    const liquidityVacuumDetected = Boolean(
      w60.isWarmedUp &&
      Math.abs(w60.priceDelta) >= this.vacuumMinPriceMove &&
      relativeVolRatio !== null &&
      relativeVolRatio <= this.vacuumMaxVolRatio &&
      (nearDepth === null || nearDepth < 600)
    );

    // D07 (TC18, TC19): Absorption Candidate (high aggressive effort with stalled price progress — hypothesis only)
    const effortEval = this.effortEngine.evaluate({
      priceDelta: w60.priceDelta,
      volumeDelta: w60.volume,
      baselineVolume: baselinePerMin,
      priceEfficiency: w60.efficiencyRatio ?? 0.5,
    });
    let absorptionCandidate = 'NONE';
    if (w60.isWarmedUp && Math.abs(w60.priceDelta) <= this.absorptionMaxPriceMove) {
      if (w60.cvd !== null && w60.cvd >= baselinePerMin * 0.45) {
        absorptionCandidate = 'BUY_ABSORPTION_CANDIDATE';
      } else if (w60.cvd !== null && w60.cvd <= -baselinePerMin * 0.45) {
        absorptionCandidate = 'SELL_ABSORPTION_CANDIDATE';
      } else if (relativeVolRatio !== null && relativeVolRatio >= this.absorptionMinVolRatio) {
        absorptionCandidate = effortEval.state;
      }
    }

    // D05 (TC22): CVD Divergence (raises uncertainty; NEVER triggers unconditional reversal — TC23!)
    let cvdDivergence = 'NONE';
    if (w60.isWarmedUp && w60.cvd !== null) {
      if (w60.priceDelta >= 1.0 && w60.cvd < -100) {
        cvdDivergence = 'BEARISH_CVD_DIVERGENCE';
      } else if (w60.priceDelta <= -1.0 && w60.cvd > 100) {
        cvdDivergence = 'BULLISH_CVD_DIVERGENCE';
      }
    }

    // D08 (TC16, TC17, TC20): Quote withdrawal & replenishment candidates (epistemically honest: intentInferred = false)
    const recentBooks = this.bookSamples.filter(s => s.ts >= asOfMs - 15000);
    const quoteDynamics = {
      bidWithdrawalCandidate: recentBooks.some(s => s.bidWithdrawalCandidate),
      askWithdrawalCandidate: recentBooks.some(s => s.askWithdrawalCandidate),
      bidReplenishmentCandidate: recentBooks.some(s => s.bidReplenishmentCandidate),
      askReplenishmentCandidate: recentBooks.some(s => s.askReplenishmentCandidate),
      intentInferred: false, // Never claims proven spoofing
      samplingLimitation: Boolean(latestBook?.sampled),
    };

    // D09 (TC30, TC31): VN30 Spot Breadth & Pillar Concentration
    const pillarInfo = this.pillarLatest && (asOfMs - this.pillarLatest.ts <= 30000) ? this.pillarLatest : null;
    let breadth = {
      available: false,
      advancing: null,
      declining: null,
      total: null,
      advancingRatio: null,
      top3Concentration: null,
      concentrationFlag: false,
      broadAgreement: false,
    };
    if (pillarInfo) {
      const adv = Number(pillarInfo.advancing ?? 0);
      const dec = Number(pillarInfo.declining ?? 0);
      const tot = Number(pillarInfo.total ?? (adv + dec));
      const top3Share = Number.isFinite(Number(pillarInfo.top3ContributionShare))
        ? Number(pillarInfo.top3ContributionShare)
        : null;
      const advRatio = tot > 0 ? Number((adv / tot).toFixed(3)) : null;
      breadth = {
        available: true,
        advancing: adv,
        declining: dec,
        total: tot,
        advancingRatio: advRatio,
        top3Concentration: top3Share,
        concentrationFlag: Boolean(top3Share !== null && top3Share >= 0.65 && advRatio !== null && advRatio < 0.45),
        broadAgreement: Boolean(advRatio !== null && (advRatio >= 0.70 || advRatio <= 0.30)),
      };
    }

    // D10 (TC29, TC33, TC34): Synchronized Basis & Calendar Spread (only when spot is open!)
    let basis = { isBasisValid: false, basis: null, basisVelocity: 0, divergence: 'SPOT_UNAVAILABLE' };
    if (session.canUseSpotBasis && latestBook?.price && latestIndex?.indexValue) {
      basis = this.basisEngine.ingest(latestBook.price, latestBook.ts, latestIndex.indexValue, latestIndex.ts);
    }

    // Aggregate epistemic uncertainty flags
    const uncertaintyReasons = [];
    if (cvdDivergence !== 'NONE') uncertaintyReasons.push(cvdDivergence);
    if (liquidityVacuumDetected) uncertaintyReasons.push('LIQUIDITY_VACUUM_RISK');
    if (breadth.concentrationFlag) uncertaintyReasons.push('PILLAR_CONCENTRATION_HIGH');
    if (quoteDynamics.bidWithdrawalCandidate) uncertaintyReasons.push('BID_WITHDRAWAL_CANDIDATE');
    if (quoteDynamics.askWithdrawalCandidate) uncertaintyReasons.push('ASK_WITHDRAWAL_CANDIDATE');
    if (!session.canUseSpotBasis) uncertaintyReasons.push('SPOT_BASIS_UNAVAILABLE_SESSION');
    if (session.isWarmup) uncertaintyReasons.push('SESSION_WARMUP_ACTIVE');
    if (expiry.isExpiryWeek) uncertaintyReasons.push(`EXPIRY_PHASE_${expiry.expiryPhase}`);

    const snapshot = {
      featureVersion: this.featureVersion,
      asOfMs,
      instrumentId: this.activeContractId || 'UNKNOWN',
      windows,
      d01_tape: {
        tradeRatePerSec60s: w60.tradeRatePerSec ?? 0,
        unknownAggressorFraction60s: w60.unknownAggressorFraction,
      },
      d02_depthSpread: {
        bestBid: latestBook?.bestBid ?? null,
        bestAsk: latestBook?.bestAsk ?? null,
        spread,
        top3BidVol: latestBook?.top3BidVol ?? null,
        top3AskVol: latestBook?.top3AskVol ?? null,
        totalBidVol: latestBook?.totalBidVol ?? null,
        totalAskVol: latestBook?.totalAskVol ?? null,
      },
      d03_bookImbalance: {
        top3Imbalance: topImbalance,
        totalBookImbalance: totalImbalance,
      },
      d04_ofi: {
        ofi5s: windows['5s']?.ofi ?? null,
        ofi15s: windows['15s']?.ofi ?? null,
        ofi60s: windows['60s']?.ofi ?? null,
      },
      d05_cvd: {
        cvd15s: windows['15s']?.cvd ?? null,
        cvd60s: w60.cvd,
        cvdDivergence,
      },
      d06_liquidityVacuum: {
        detected: liquidityVacuumDetected,
        impactPer100Contracts,
        nearDepth,
      },
      d07_absorption: {
        candidate: absorptionCandidate,
        effortState: effortEval.state,
        isHypothesisOnly: true,
      },
      d08_quoteDynamics: quoteDynamics,
      d09_breadthPillars: breadth,
      d10_basisSpread: {
        ...basis,
        calendarSpreadF2MinusF1: expiry.calendarSpread,
      },
      d11_oiExpiry: {
        openInterest: this.oiLatest?.openInterest ?? null,
        foreignNetVol: this.oiLatest?.foreignNetVol ?? null,
        oiPublishedAt: this.oiLatest?.publishedAt ?? null,
        ...expiry,
      },
      d12_sessionVolatility: {
        sessionPhase: session.phase,
        spotOpen: session.spotOpen,
        isWarmup: session.isWarmup,
        isAuction: session.isAuction,
        todBucket: todKey,
        baselineVolPerMin: baselinePerMin,
        relativeVolRatio,
        efficiencyRatio60s: w60.efficiencyRatio,
        realizedVol60s: w60.realizedVol,
      },
      uncertaintyReasons,
      uncertaintyScore: Math.min(100, uncertaintyReasons.length * 18),
    };

    this._lastFeatures = snapshot;
    return snapshot;
  }
}

module.exports = {
  MicrostructureEngine,
  FEATURE_VERSION,
  computeEfficiencyRatio,
  computeRealizedVol,
};
