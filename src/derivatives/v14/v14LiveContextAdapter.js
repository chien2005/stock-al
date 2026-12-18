/**
 * PROJECT 99 — V14.1 / V15 (FR-01): Live Context Adapter
 * Bridges volumeScalper.js, VPS orderbook top-3, SSI matched flow, contractResolver,
 * and AutonomousDayManager OMS state into the exact schema expected by V14ShadowRunner
 * and DecisionStateMachine.
 *
 * Fixes:
 * - BUG-01: Resolves verified HNX contract symbol cleanly without missing config method or silent crash.
 * - BUG-02: Feeds real VPS orderbook (with bid/ask replenishment tracking), SSI matched flow,
 *           dynamic rolling median baselineVolPerBar, priorSession (PDH/PDL/Open/VWAP),
 *           recentSweeps, and riskContext so RANGE_LOW_LIQUIDITY and BehaviorTrapRadar work live.
 * - BUG-03: Normalizes brokerState & activePosition (qty/hardStop/tp1 -> size/stopPrice/targetPrice).
 */

const entradeConfig = require('../../entrade/entradeConfig');
const { getResolvedContracts } = require('../data/contractResolver');

const WARN_RATE_LIMIT_MS = 60_000;

function median(values) {
  const nums = (values || []).filter(v => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function round1(n) {
  return Number(Number(n).toFixed(1));
}

class V14LiveContextAdapter {
  constructor(options = {}) {
    this.maxDepthStaleMs = options.maxDepthStaleMs ?? 15_000;
    this.warnRateLimitMs = options.warnRateLimitMs ?? WARN_RATE_LIMIT_MS;
    this._prevOrderbook = null;
    this._prevFlow = null;
    this._warnTimestamps = new Map();
    this._logger = options.logger || console;
  }

  warnRateLimited(key, message) {
    const now = Date.now();
    const last = this._warnTimestamps.get(key) || 0;
    if (now - last >= this.warnRateLimitMs) {
      this._warnTimestamps.set(key, now);
      if (this._logger && typeof this._logger.warn === 'function') {
        this._logger.warn(`[V14LiveContextAdapter] ${message}`);
      }
    }
  }

  /**
   * Resolves a verified HNX contract symbol (41I1... / VN30FyyMM). Never returns chart aliases.
   */
  resolveContractSymbol({ quote = null, dayMgr = null, explicitContract = null } = {}) {
    const candidates = [
      explicitContract,
      quote?.contractId,
      quote?.symbol,
      dayMgr?.activePosition?.contractId,
      getResolvedContracts()?.f1m?.symbol,
      typeof entradeConfig.getActiveContractSymbol === 'function' ? entradeConfig.getActiveContractSymbol() : null,
      process.env.ENTRADE_ACTIVE_CONTRACT,
    ];
    for (const c of candidates) {
      if (typeof c === 'string' && entradeConfig.isBrokerVerifiedContractSymbol(c)) {
        return c.trim().toUpperCase();
      }
    }
    return null;
  }

  /**
   * Normalizes VPS orderbook snapshot (top-3 bids/asks + total depth + replenishment flags).
   */
  normalizeOrderbook(quote = null, nowMs = Date.now()) {
    if (!quote) return null;
    const rawBook = quote.orderbook || null;
    const observedAtMs = Number.isFinite(quote.receivedTs)
      ? quote.receivedTs
      : (Number.isFinite(quote.ts) ? quote.ts : null);
    const ageMs = observedAtMs !== null ? Math.max(0, nowMs - observedAtMs) : Infinity;

    const rawBids = Array.isArray(rawBook?.bids) ? rawBook.bids.filter(l => Number.isFinite(l?.price) && l.price > 0) : [];
    const rawAsks = Array.isArray(rawBook?.asks) ? rawBook.asks.filter(l => Number.isFinite(l?.price) && l.price > 0) : [];

    const bestBid = Number(rawBook?.bestBid || rawBids[0]?.price || quote.bid || 0) || null;
    const bestAsk = Number(rawBook?.bestAsk || rawAsks[0]?.price || quote.ask || 0) || null;

    const hasDepthLevels = rawBids.length > 0 || rawAsks.length > 0 ||
      Number.isFinite(rawBook?.totalBidDepth) || Number.isFinite(rawBook?.totalAskDepth) ||
      Number.isFinite(rawBook?.bidVol) || Number.isFinite(rawBook?.askVol);

    if (!hasDepthLevels && !bestBid && !bestAsk) {
      return null;
    }

    const top3BidDepth = rawBids.reduce((s, l) => s + Math.max(0, Number(l.vol || 0)), 0);
    const top3AskDepth = rawAsks.reduce((s, l) => s + Math.max(0, Number(l.vol || 0)), 0);
    const totalBidDepth = Number.isFinite(rawBook?.totalBidDepth)
      ? Number(rawBook.totalBidDepth)
      : (Number.isFinite(rawBook?.top3BidVol) && rawBook.top3BidVol > 0
        ? Number(rawBook.top3BidVol)
        : (Number.isFinite(rawBook?.bidVol) && rawBook.bidVol > 0 ? Number(rawBook.bidVol) : top3BidDepth));
    const totalAskDepth = Number.isFinite(rawBook?.totalAskDepth)
      ? Number(rawBook.totalAskDepth)
      : (Number.isFinite(rawBook?.top3AskVol) && rawBook.top3AskVol > 0
        ? Number(rawBook.top3AskVol)
        : (Number.isFinite(rawBook?.askVol) && rawBook.askVol > 0 ? Number(rawBook.askVol) : top3AskDepth));

    const spreadPts = (bestBid && bestAsk && bestAsk >= bestBid)
      ? round1(bestAsk - bestBid)
      : (Number.isFinite(rawBook?.spreadPts) ? Number(rawBook.spreadPts) : null);

    // Detect top-of-book replenishment compared to previous fresh snapshot
    let bidReplenished = Boolean(rawBook?.bidReplenished);
    let askReplenished = Boolean(rawBook?.askReplenished);
    if (this._prevOrderbook && hasDepthLevels) {
      const sameOrHigherBid = bestBid !== null && this._prevOrderbook.bestBid !== null && bestBid >= this._prevOrderbook.bestBid - 0.1;
      const sameOrLowerAsk = bestAsk !== null && this._prevOrderbook.bestAsk !== null && bestAsk <= this._prevOrderbook.bestAsk + 0.1;
      if (!bidReplenished && sameOrHigherBid && totalBidDepth > (this._prevOrderbook.totalBidDepth || 0) * 1.08 && totalBidDepth >= 30) {
        bidReplenished = true;
      }
      if (!askReplenished && sameOrLowerAsk && totalAskDepth > (this._prevOrderbook.totalAskDepth || 0) * 1.08 && totalAskDepth >= 30) {
        askReplenished = true;
      }
    }

    const fresh = hasDepthLevels && ageMs <= this.maxDepthStaleMs && quote.isFallback !== true && quote.isCached !== true;
    const normalized = {
      bids: rawBids.slice(0, 3),
      asks: rawAsks.slice(0, 3),
      bestBid,
      bestAsk,
      totalBidDepth,
      totalAskDepth,
      spreadPts,
      observedAtMs: observedAtMs ?? nowMs,
      fresh,
      bidReplenished,
      askReplenished,
      hasDepthLevels,
    };

    if (hasDepthLevels) {
      this._prevOrderbook = normalized;
    }
    return normalized;
  }

  /**
   * Normalizes SSI matched aggressor flow into BehaviorTrapRadar contract.
   * Marks aggressorKnown=false honestly when SSI feed is missing or fallback-estimated.
   */
  normalizeFlow(rawFlow = null) {
    if (!rawFlow || rawFlow.isFallback === true || rawFlow.aggressorKnown === false) {
      return {
        aggressiveBuyVol: 0,
        aggressiveSellVol: 0,
        delta: 0,
        prevSellVol: this._prevFlow?.aggressiveSellVol ?? 0,
        prevBuyVol: this._prevFlow?.aggressiveBuyVol ?? 0,
        aggressorKnown: false,
      };
    }

    // Supports both direct V14 flow shape and orderFlowTracker ssiFlowInfo shape
    const isDirect = Number.isFinite(rawFlow.aggressiveBuyVol) || Number.isFinite(rawFlow.aggressiveSellVol);
    const hasSsiDelta = Number.isFinite(rawFlow.deltaLong) || Number.isFinite(rawFlow.deltaShort);
    const hasSsiTotals = Number.isFinite(rawFlow.longVol) || Number.isFinite(rawFlow.shortVol);

    let aggressiveBuyVol = 0;
    let aggressiveSellVol = 0;
    if (isDirect) {
      aggressiveBuyVol = Math.max(0, Number(rawFlow.aggressiveBuyVol || 0));
      aggressiveSellVol = Math.max(0, Number(rawFlow.aggressiveSellVol || 0));
    } else if (hasSsiDelta && (rawFlow.deltaLong > 0 || rawFlow.deltaShort > 0)) {
      aggressiveBuyVol = Math.max(0, Number(rawFlow.deltaLong || 0));
      aggressiveSellVol = Math.max(0, Number(rawFlow.deltaShort || 0));
    } else if (hasSsiTotals && (rawFlow.longVol > 0 || rawFlow.shortVol > 0)) {
      if (this._prevFlow && Number.isFinite(this._prevFlow._cumBuy) && rawFlow.longVol >= this._prevFlow._cumBuy) {
        aggressiveBuyVol = Math.max(0, rawFlow.longVol - this._prevFlow._cumBuy);
        aggressiveSellVol = Math.max(0, rawFlow.shortVol - this._prevFlow._cumSell);
      } else {
        aggressiveBuyVol = Math.max(0, Number(rawFlow.longVol || 0));
        aggressiveSellVol = Math.max(0, Number(rawFlow.shortVol || 0));
      }
    } else {
      return {
        aggressiveBuyVol: 0,
        aggressiveSellVol: 0,
        delta: 0,
        prevSellVol: this._prevFlow?.aggressiveSellVol ?? 0,
        prevBuyVol: this._prevFlow?.aggressiveBuyVol ?? 0,
        aggressorKnown: false,
      };
    }

    const prevSellVol = Number.isFinite(rawFlow.prevSellVol)
      ? Number(rawFlow.prevSellVol)
      : (this._prevFlow?.aggressiveSellVol ?? 0);
    const prevBuyVol = Number.isFinite(rawFlow.prevBuyVol)
      ? Number(rawFlow.prevBuyVol)
      : (this._prevFlow?.aggressiveBuyVol ?? 0);
    const delta = Number.isFinite(rawFlow.delta)
      ? Number(rawFlow.delta)
      : (aggressiveBuyVol - aggressiveSellVol);

    const sellRateTrend = rawFlow.sellRateTrend || (
      prevSellVol > 0 && aggressiveSellVol <= prevSellVol * 0.68 ? 'DECLINING'
        : (prevSellVol > 0 && aggressiveSellVol >= prevSellVol * 1.25 ? 'RISING' : 'FLAT')
    );
    const buyRateTrend = rawFlow.buyRateTrend || (
      prevBuyVol > 0 && aggressiveBuyVol <= prevBuyVol * 0.68 ? 'DECLINING'
        : (prevBuyVol > 0 && aggressiveBuyVol >= prevBuyVol * 1.25 ? 'RISING' : 'FLAT')
    );

    const normalized = {
      aggressiveBuyVol,
      aggressiveSellVol,
      delta,
      prevSellVol,
      prevBuyVol,
      sellRateTrend,
      buyRateTrend,
      aggressorKnown: true,
      _cumBuy: hasSsiTotals ? Number(rawFlow.longVol || 0) : undefined,
      _cumSell: hasSsiTotals ? Number(rawFlow.shortVol || 0) : undefined,
    };
    this._prevFlow = normalized;
    return normalized;
  }

  /**
   * Computes dynamic rolling median baseline volume per 1M bar (60 bars or historical slot median).
   */
  computeBaselineVolPerBar(bars = [], historicalSlotVols = null) {
    if (Array.isArray(historicalSlotVols) && historicalSlotVols.length >= 5) {
      const m = median(historicalSlotVols);
      if (m && m > 0) return Math.round(m);
    }
    const windowBars = (bars || []).slice(-60);
    const vols = windowBars.map(b => Number(b?.volume || 0)).filter(v => v > 0);
    if (vols.length < 5) return null;
    const med = median(vols);
    return med ? Math.round(med) : null;
  }

  /**
   * Extracts strictly causal priorSession / intraday anchor context (PDH, PDL, Open, VWAP).
   */
  extractPriorSession(bars = [], marketStructureData = null, explicitPriorSession = null) {
    const out = {};
    if (explicitPriorSession && typeof explicitPriorSession === 'object') {
      Object.assign(out, explicitPriorSession);
    }
    if (marketStructureData) {
      if (!Number.isFinite(out.pdh) && Number.isFinite(marketStructureData.prevDayHigh)) out.pdh = marketStructureData.prevDayHigh;
      if (!Number.isFinite(out.pdl) && Number.isFinite(marketStructureData.prevDayLow)) out.pdl = marketStructureData.prevDayLow;
      if (!Number.isFinite(out.vwap) && Number.isFinite(marketStructureData.vwap)) out.vwap = marketStructureData.vwap;
      if (!Number.isFinite(out.open) && Number.isFinite(marketStructureData.todayRange?.open)) out.open = marketStructureData.todayRange.open;
    }

    // Causal intraday Open & VWAP fallback from closed bars
    if (Array.isArray(bars) && bars.length > 0) {
      const todayBars = bars.filter(b => b.isToday !== false);
      const src = todayBars.length > 0 ? todayBars : bars;
      if (!Number.isFinite(out.open) && Number.isFinite(src[0]?.open)) {
        out.open = round1(src[0].open);
      }
      if (!Number.isFinite(out.vwap)) {
        let num = 0;
        let den = 0;
        for (const b of src) {
          const v = Math.max(0, Number(b.volume || 0));
          const typ = ((b.high ?? b.close) + (b.low ?? b.close) + b.close) / 3;
          if (v > 0 && Number.isFinite(typ)) {
            num += typ * v;
            den += v;
          }
        }
        if (den > 0) out.vwap = round1(num / den);
      }
    }

    return Object.keys(out).length > 0 ? out : null;
  }

  /**
   * Detects recent causal sweeps across closed bars for LiquidityMapEngine.
   */
  extractRecentSweeps(bars = []) {
    if (!Array.isArray(bars) || bars.length < 8) return [];
    const win = bars.slice(-20);
    const sweeps = [];
    for (let i = 5; i < win.length; i++) {
      const prior = win.slice(Math.max(0, i - 6), i);
      const priorHigh = Math.max(...prior.map(b => b.high ?? b.close));
      const priorLow = Math.min(...prior.map(b => b.low ?? b.close));
      const cur = win[i];
      const ts = Number.isFinite(cur.closeTs) ? cur.closeTs : (Number.isFinite(cur.timestamp) ? cur.timestamp * 1000 : Date.now());
      if ((cur.low ?? cur.close) < priorLow - 0.3 && cur.close >= priorLow) {
        sweeps.push({
          side: 'DOWN',
          price: round1(cur.low ?? cur.close),
          reclaimedLevel: round1(priorLow),
          ts,
        });
      }
      if ((cur.high ?? cur.close) > priorHigh + 0.3 && cur.close <= priorHigh) {
        sweeps.push({
          side: 'UP',
          price: round1(cur.high ?? cur.close),
          reclaimedLevel: round1(priorHigh),
          ts,
        });
      }
    }
    return sweeps.slice(-4);
  }

  /**
   * Normalizes AutonomousDayManager OMS broker state into DecisionStateMachine schema (FIX BUG-03).
   */
  normalizeBrokerState(dayMgr = null) {
    if (!dayMgr) {
      return {
        omsState: 'FLAT',
        unknownOrderState: false,
        adapterError: false,
        positionUnknown: false,
        exitPending: false,
      };
    }
    const omsState = String(dayMgr.omsState || 'FLAT').toUpperCase();
    const positionUnknown = omsState === 'UNKNOWN' || omsState === 'RECONCILING';
    const exitPending = omsState === 'EXIT_PENDING';
    const adapterError = Boolean(dayMgr.lastCloseError || dayMgr.oms?.positionStore?.state === 'HALTED');
    return {
      omsState,
      unknownOrderState: positionUnknown || omsState === 'HALTED',
      adapterError,
      positionUnknown,
      exitPending,
    };
  }

  /**
   * Normalizes AutonomousDayManager.activePosition into DecisionStateMachine schema (FIX BUG-03 / TC-04).
   */
  normalizeActivePosition(rawPos = null) {
    if (!rawPos) return null;
    const size = Number(rawPos.confirmedQty ?? rawPos.qty ?? rawPos.quantity ?? rawPos.size ?? 0);
    if (!Number.isFinite(size) || size <= 0) return null;
    const entryPrice = Number(rawPos.avgEntryPrice ?? rawPos.entryPrice);
    const stopPrice = Number(rawPos.hardStop ?? rawPos.stopPrice ?? rawPos.slPrice);
    const targetPrice = Number.isFinite(Number(rawPos.targetPrice))
      ? Number(rawPos.targetPrice)
      : (Number.isFinite(Number(rawPos.tp1))
        ? Number(rawPos.tp1)
        : (Number.isFinite(Number(rawPos.tp2)) ? Number(rawPos.tp2) : null));
    const thesisInvalidation = Number.isFinite(Number(rawPos.thesisInvalidation))
      ? Number(rawPos.thesisInvalidation)
      : (Number.isFinite(Number(rawPos.softStop)) ? Number(rawPos.softStop) : (Number.isFinite(stopPrice) ? stopPrice : null));

    return {
      side: String(rawPos.side || '').toUpperCase(),
      entryPrice: Number.isFinite(entryPrice) ? entryPrice : null,
      stopPrice: Number.isFinite(stopPrice) ? stopPrice : null,
      targetPrice,
      size,
      thesisInvalidation,
      contractId: rawPos.contractId || null,
      tp1: Number.isFinite(Number(rawPos.tp1)) ? Number(rawPos.tp1) : null,
      tp2: Number.isFinite(Number(rawPos.tp2)) ? Number(rawPos.tp2) : null,
      tp3: Number.isFinite(Number(rawPos.tp3)) ? Number(rawPos.tp3) : null,
      tp1Hit: Boolean(rawPos.tp1Hit),
      tp2Hit: Boolean(rawPos.tp2Hit),
    };
  }

  /**
   * Normalizes risk budget & circuit breaker state from AutonomousDayManager / entradeConfig.
   */
  normalizeRiskContext(dayMgr = null, overrides = {}) {
    const rules = dayMgr?.oms?.riskGate?.rules || entradeConfig.riskRules;
    const equityVnd = Number.isFinite(dayMgr?.currentEquity)
      ? dayMgr.currentEquity
      : (Number.isFinite(dayMgr?.initialEquity) ? dayMgr.initialEquity : 500_000_000);
    const dailyRealizedNetVnd = Number(dayMgr?.oms?.fillLedger?.getDailySummary?.()?.netPnlVnd ?? 0);
    const maxDailyLossVnd = Number.isFinite(rules.maxDailyLossVnd) ? rules.maxDailyLossVnd : Infinity;
    const maxDailyLossPctVnd = Number.isFinite(rules.maxDailyLossPct) ? Math.round(equityVnd * rules.maxDailyLossPct) : Infinity;
    const effectiveDailyCap = Math.min(maxDailyLossVnd, maxDailyLossPctVnd);
    const dailyLossHit = Boolean(
      dayMgr?.isHalted ||
      (Number.isFinite(effectiveDailyCap) && dailyRealizedNetVnd <= -effectiveDailyCap) ||
      (Number.isFinite(rules.maxConsecutiveLosses) && Number(dayMgr?.consecutiveLosses || 0) >= rules.maxConsecutiveLosses)
    );

    return {
      killSwitch: Boolean(dayMgr?.oms?.riskGate?.circuitBreakerLatched),
      dailyLossHit,
      maxPositionHit: Boolean(dayMgr?.activePosition && (dayMgr.activePosition.confirmedQty >= (rules.maxContracts || 5))),
      equityVnd,
      maxRiskPerTradePct: rules.maxRiskPerTradePct || 0.02,
      maxRiskPerTradeVnd: rules.maxRiskPerTradeVnd || 5_000_000,
      desiredContracts: dayMgr?.defaultContracts || rules.defaultContracts || 5,
      maxContracts: rules.maxContracts || 5,
      expiryBlocked: Boolean(overrides.expiryBlocked),
      ...overrides,
    };
  }

  /**
   * Builds a complete, validated input object for V14ShadowRunner.evaluateBar().
   */
  buildShadowInput({
    ts = Date.now(),
    target1m = null,
    closed1m = [],
    quote = null,
    ssiFlow = null,
    pillarAnalysis = null,
    marketStructureData = null,
    dayMgr = null,
    priorSession = null,
    historicalSlotVols = null,
    baselineAction = null,
    enforceSessionCalendar = true,
    explicitContract = null,
    riskOverrides = {},
  } = {}) {
    const bars = Array.isArray(closed1m) ? closed1m.slice(-120) : [];
    const currentPrice = Number.isFinite(target1m?.close)
      ? Number(target1m.close)
      : (Number.isFinite(quote?.price) ? Number(quote.price) : (bars.length ? Number(bars[bars.length - 1].close) : null));

    const contract = this.resolveContractSymbol({ quote, dayMgr, explicitContract });
    const orderbook = this.normalizeOrderbook(quote, ts);
    const flow = this.normalizeFlow(ssiFlow);
    const baselineVolPerBar = this.computeBaselineVolPerBar(bars, historicalSlotVols);
    const resolvedPriorSession = this.extractPriorSession(bars, marketStructureData, priorSession);
    const recentSweeps = this.extractRecentSweeps(bars);
    const brokerState = this.normalizeBrokerState(dayMgr);
    const activePosition = this.normalizeActivePosition(dayMgr?.activePosition || null);
    const riskContext = this.normalizeRiskContext(dayMgr, riskOverrides);

    const hasOrderBook = Boolean(orderbook && orderbook.hasDepthLevels);
    const depthStale = !hasOrderBook || orderbook.fresh === false;
    const hasAggressor = Boolean(flow && flow.aggressorKnown === true);

    const higherTfBias = pillarAnalysis?.bias === 'BULLISH'
      ? 'UP'
      : (pillarAnalysis?.bias === 'BEARISH' ? 'DOWN' : null);

    return {
      ts,
      contract,
      currentPrice,
      bars,
      priorSession: resolvedPriorSession,
      flow,
      orderbook,
      baselineVolPerBar,
      recentSweeps,
      dataQuality: {
        healthy: Boolean(Number.isFinite(currentPrice) && currentPrice > 0),
        hasOrderBook,
        hasAggressor,
        depthStale,
      },
      higherTfBias,
      riskContext,
      brokerState,
      activePosition,
      baselineAction,
      enforceSessionCalendar,
    };
  }
}

module.exports = {
  V14LiveContextAdapter,
  median,
};
