/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🕶️ VN30F V13 (Phase 8) — Unified Live Shadow Orchestrator           ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • End-to-end shadow pipeline connecting Phase 1–7 modules:           ║
 * ║    MarketDataHub -> MicrostructureRecorder -> MicrostructureEngine -> ║
 * ║    DynamicLiquidityMap -> PredictiveLiquidityRadar ->                 ║
 * ║    RegimeTransitionEngine -> PricePathEngine -> V13DecisionCouncil -> ║
 * ║    PositionThesisMonitor                                              ║
 * ║  • Enforces TC76 (Feed-loss protection while holding position)        ║
 * ║  • Enforces TC80 (Strict shadow isolation: zero live broker orders    ║
 * ║    when V13_EXECUTION_ENABLED is false — default OFF)                 ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const entradeConfig = require('../entrade/entradeConfig');
const { V13MarketDataHub } = require('./data/v13MarketDataHub');
const { MicrostructureRecorder } = require('./data/microstructureRecorder');
const { MicrostructureEngine } = require('./intelligence/microstructureEngine');
const { DynamicLiquidityMap } = require('./intelligence/dynamicLiquidityMap');
const { PredictiveLiquidityRadar } = require('./intelligence/predictiveLiquidityRadar');
const { RegimeTransitionEngine } = require('./intelligence/regimeTransitionEngine');
const { PricePathEngine } = require('./intelligence/pricePathEngine');
const { ConceptDriftDetector } = require('./intelligence/conceptDriftDetector');
const { V13DecisionCouncil } = require('./decision/v13DecisionCouncil');
const { PositionThesisMonitor } = require('./execution/positionThesisMonitor');

class V13ShadowOrchestrator {
  constructor(options = {}) {
    this.clock = options.clock || { now: () => Date.now() };
    this.executionEnabled = options.executionEnabled !== undefined
      ? Boolean(options.executionEnabled)
      : entradeConfig.isFlagEnabled('V13_EXECUTION_ENABLED');

    if (this.executionEnabled && options.allowLiveInTests !== true) {
      // Safety latch: V13 Phase 8 operates in SHADOW by default
      this.executionMode = 'SHADOW';
    } else {
      this.executionMode = 'SHADOW';
    }

    this.hub = options.hub || new V13MarketDataHub({ clock: this.clock });
    this.recorder = options.recorder || new MicrostructureRecorder({ enabled: Boolean(options.recordEvents), clock: this.clock });
    this.microEngine = options.microEngine || new MicrostructureEngine(options.microOptions);
    this.liquidityMap = options.liquidityMap || new DynamicLiquidityMap(options.zoneOptions);
    this.radar = options.radar || new PredictiveLiquidityRadar(options.radarOptions);
    this.regimeEngine = options.regimeEngine || new RegimeTransitionEngine(options.regimeOptions);
    this.pathEngine = options.pathEngine || new PricePathEngine(options.pathOptions);
    this.driftDetector = options.driftDetector || new ConceptDriftDetector(options.driftOptions);
    this.council = options.council || new V13DecisionCouncil(options.councilOptions);
    this.thesisMonitor = options.thesisMonitor || new PositionThesisMonitor(options.thesisOptions);

    this.liveOrderCallsAttempted = 0;
    this.feedLossAlerts = [];
    this.latestState = null;
  }

  /**
   * Processes a single raw market event through the complete V13 Fast Brain in SHADOW mode.
   * Zero live broker order calls are ever permitted (TC80).
   */
  onMarketEvent(rawEvent, {
    activePosition = null,
    hardSafety = {},
    softIndicators = {},
    optionalFeedsMissing = [],
    pillars = null,
    newsShock = false,
    asOfMs = null,
  } = {}) {
    const ts = Number.isFinite(asOfMs) ? asOfMs : (rawEvent?.receivedTs ?? this.clock.now());

    // 1. Validate & Normalize + Record (if enabled)
    const event = this.hub.ingest(rawEvent, { asOfMs: ts });
    this.recorder.record(event);

    // 2. TC76: Critical feed loss / stale quote while holding an open position -> immediate protective mode!
    const feedLost = !event.isValid || !event.isTradable || event.qualityFlags.includes('STALE_QUOTE');
    if (feedLost) {
      const feedLossAlert = activePosition
        ? {
            asOfMs: ts,
            code: 'FEED_LOSS_PROTECTIVE_MODE',
            contractId: activePosition.contractId || event.instrumentId,
            blockNewEntries: true,
            reconcileRequired: true,
            preserveExistingHardStop: true,
            qualityFlags: event.qualityFlags,
          }
        : null;
      if (feedLossAlert) {
        this.feedLossAlerts.push(feedLossAlert);
      }

      const councilBlocked = this.council.evaluateCouncil({
        instrumentId: event.instrumentId,
        price: event.payload?.lastPrice ?? 0,
        asOfMs: ts,
        hardSafety: { ...hardSafety, executionFeedFresh: false },
        executionMode: 'SHADOW',
      });

      this.latestState = {
        asOfMs: ts,
        event,
        feedLost: true,
        feedLossAlert,
        council: councilBlocked,
        thesis: activePosition ? { action: 'PROTECTIVE_RECONCILE_ONLY', blockNewEntries: true } : null,
        liveOrderCallsAttempted: this.liveOrderCallsAttempted,
      };
      return this.latestState;
    }

    // 3. Microstructure Sensors D01–D12
    const micro = this.microEngine.ingestEvent(event, {
      pillars,
      openPositionContractId: activePosition?.contractId || null,
    });

    const price = event.payload?.lastPrice ?? event.payload?.price ?? null;
    const dataConfidence = event.qualityFlags.includes('SAMPLED_SNAPSHOT_LIMITATION') ? 85 : 98;

    // 4. Predictive Liquidity Radar
    const radar = Number.isFinite(price)
      ? this.radar.evaluate({
          price,
          asOfMs: ts,
          liquidityMap: this.liquidityMap,
          microFeatures: micro,
          dataConfidence,
        })
      : null;

    // 5. Multi-Dimensional Regime & Transition Engine
    const regime = this.regimeEngine.evaluate({
      microFeatures: micro,
      radar,
      newsShock,
      dataConfidence,
      asOfMs: ts,
    });

    // 6. First-Passage Price Path Forecast (when upper & lower barriers exist)
    let pricePath = null;
    if (
      Number.isFinite(price) &&
      radar?.barriers?.nearestUpper &&
      radar?.barriers?.nearestLower &&
      radar.barriers.nearestUpper.center > price &&
      radar.barriers.nearestLower.center < price
    ) {
      pricePath = this.pathEngine.forecastBarrierPath({
        instrumentId: event.instrumentId,
        price,
        upperBarrier: radar.barriers.nearestUpper.center,
        lowerBarrier: radar.barriers.nearestLower.center,
        horizonSec: 900,
        microFeatures: micro,
        radar,
        regime,
        dataConfidence,
        asOfMs: ts,
      });
    }

    // 7. Position Thesis Monitor (if holding position) OR Decision Council (if flat)
    const thesis = activePosition && Number.isFinite(price)
      ? this.thesisMonitor.evaluate({
          position: activePosition,
          currentPrice: price,
          microFeatures: micro,
          radar,
          regime,
          asOfMs: ts,
        })
      : null;

    const council = !activePosition && Number.isFinite(price)
      ? this.council.evaluateCouncil({
          instrumentId: event.instrumentId,
          price,
          asOfMs: ts,
          microFeatures: micro,
          radar,
          regime,
          pricePath,
          softIndicators,
          optionalFeedsMissing,
          hardSafety: {
            authorized: true,
            executionFeedFresh: true,
            omsStatusKnown: true,
            killSwitchActive: false,
            withinHardRiskLimits: true,
            ...hardSafety,
          },
          executionMode: 'SHADOW',
        })
      : null;

    this.latestState = {
      asOfMs: ts,
      event,
      feedLost: false,
      feedLossAlert: null,
      micro,
      radar,
      regime,
      pricePath,
      thesis,
      council,
      liveOrderCallsAttempted: this.liveOrderCallsAttempted,
    };

    return this.latestState;
  }

  getShadowDiagnosticSummary(sessionDate = null) {
    const dateKey = sessionDate || new Date(this.clock.now()).toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
    return {
      executionMode: this.executionMode,
      liveOrderCallsAttempted: this.liveOrderCallsAttempted,
      sessionDate: dateKey,
      funnelReport: this.council.funnel.getSessionReport(dateKey),
      coverageDiagnostics: this.council.funnel.runCoverageDiagnostics(),
      activeRegime: this.regimeEngine.activeRegime,
      regimeTransitionsCount: this.regimeEngine.transitions.length,
      forecastCount: this.pathEngine.getLedger().length,
      vetoLedgerCount: this.council.trapVeto.getLedger().length,
      feedLossAlertsCount: this.feedLossAlerts.length,
    };
  }
}

module.exports = {
  V13ShadowOrchestrator,
};
