/**
 * PROJECT 99 — V14 Phase 5: Shadow Orchestrator (Zero Live Broker Calls)
 * - Runs Modules A (Liquidity Map) + B (Behavior & Trap Radar) + C (Regime & Entry Location)
 *   + DecisionStateMachine + AdaptiveStop + V14Journal in parallel with Baseline V11.2.
 * - Supports deterministic replay & modular ablation toggles (`enableLiquidityMap`, `enableBehaviorRadar`, `enableAdaptiveEntry`).
 * - STRICTLY SHADOW / JOURNAL ONLY: NEVER calls broker order placement or modifies live OMS state!
 */

const { LiquidityMapEngine } = require('./liquidityMapEngine');
const { BehaviorTrapRadar } = require('./behaviorTrapRadar');
const { RegimeEntryLocationEngine } = require('./regimeEntryLocationEngine');
const { SupplyDemandMomentumEngine } = require('./supplyDemandMomentumEngine');
const { DecisionStateMachine } = require('./decisionStateMachine');
const { V14Journal } = require('./v14Journal');
const { evaluateV14DataQuality } = require('./v14DataQualityGate');

class V14ShadowRunner {
  constructor(options = {}) {
    this.mode = options.mode || 'SHADOW'; // 'JOURNAL_ONLY' | 'SHADOW' | 'REPLAY'
    this.ablation = {
      enableLiquidityMap: options.enableLiquidityMap !== false,
      enableBehaviorRadar: options.enableBehaviorRadar !== false,
      enableAdaptiveEntry: options.enableAdaptiveEntry !== false,
    };
    this.liquidityEngine = new LiquidityMapEngine(options.liquidityConfig || {});
    this.behaviorRadar = new BehaviorTrapRadar(options.behaviorConfig || {});
    this.regimeEntryEngine = new RegimeEntryLocationEngine(options.regimeEntryConfig || {});
    this.supplyDemandEngine = new SupplyDemandMomentumEngine(options.supplyDemandConfig || {});
    this.stateMachine = new DecisionStateMachine(options.stateMachineConfig || {});
    this.journal = options.journal || new V14Journal(options.journalConfig || {});
    this.shadowOnly = true;
    this.liveBrokerCalls = 0; // Invariant: MUST ALWAYS BE 0 in Shadow/Replay!
    this.lastDecision = null;
  }

  /**
   * Executes ONE deterministic shadow evaluation cycle on closed causal bars.
   * Guaranteed zero side-effects on production OMS or Entrade client.
   */
  evaluateBar({
    ts = Date.now(),
    contract = null,
    currentPrice = null,
    bars = [],
    priorSession = null,
    flow = null,
    orderbook = null,
    baselineVolPerBar = null,
    dataQuality = { healthy: true, hasOrderBook: false, hasAggressor: false, depthStale: false },
    higherTfBias = null,
    riskContext = {},
    brokerState = {},
    activePosition = null,
    recentSweeps = [],
    baselineAction = null,
    enforceSessionCalendar = false,
    serverTs = null,
  } = {}) {
    const price = Number.isFinite(currentPrice) && currentPrice > 0
      ? Number(currentPrice)
      : (bars.length > 0 ? Number(bars[bars.length - 1].close) : null);

    // 0. V14 Section 9.2 Data Quality & Session Gate (merges caller flags with structural bar/session checks)
    const gate = evaluateV14DataQuality({
      ts,
      serverTs,
      bars,
      orderbook,
      flow,
      contract,
      feedDisconnected: dataQuality?.feedDisconnected === true,
      enforceSessionCalendar,
    });
    const mergedDataQuality = {
      ...gate,
      ...dataQuality,
      healthy: gate.healthy && dataQuality?.healthy !== false,
      feedStale: gate.feedStale || dataQuality?.feedStale === true,
      timestampConflict: gate.timestampConflict || dataQuality?.timestampConflict === true,
      depthStale: gate.depthStale || dataQuality?.depthStale === true,
      hasOrderBook: dataQuality?.hasOrderBook !== undefined ? dataQuality.hasOrderBook : gate.hasOrderBook,
      hasAggressor: dataQuality?.hasAggressor !== undefined ? dataQuality.hasAggressor : gate.hasAggressor,
    };
    const effectiveRiskContext = {
      ...riskContext,
      marketClosed: riskContext?.marketClosed === true || (enforceSessionCalendar && !gate.canOpenNewEntry),
    };

    // 1. Module A — Liquidity Map (disabled during ablation if enableLiquidityMap === false)
    const liquidityMap = this.ablation.enableLiquidityMap
      ? this.liquidityEngine.buildMap({
          bars,
          currentPrice: price,
          asOfMs: ts,
          priorSession,
          orderbook,
          dataQuality: mergedDataQuality,
          recentSweeps,
        })
      : {
          as_of: null,
          price,
          zones: [],
          nearestAbove: null,
          nearestBelow: null,
          containingZones: [],
          next_liquidity_candidates: [],
          path_bias: 'UNCLEAR',
          path_confidence: 0,
          what_would_change_my_view: ['LIQUIDITY_MAP_DISABLED_IN_ABLATION'],
        };

    // 2. Preliminary regime range for Behavior Radar
    const prelimRegime = this.regimeEntryEngine.classifyRegime({
      bars,
      baselineVolPerBar,
      dataQuality: mergedDataQuality,
      orderbook,
    });

    // 3. Module B — Behavior & Trap Radar
    const behavior = this.ablation.enableBehaviorRadar
      ? this.behaviorRadar.analyze({
          bars,
          flow,
          orderbook,
          range: { range_high: prelimRegime.range_high, range_low: prelimRegime.range_low },
          liquidityMap,
          dataQuality: mergedDataQuality,
        })
      : {
          states: [],
          evidence: ['BEHAVIOR_RADAR_DISABLED_IN_ABLATION'],
          short_trap_risk: 0,
          long_trap_risk: 0,
          two_sided_sweep_risk: 0,
          short_trap_stage: 'NONE',
          long_trap_stage: 'NONE',
          confidence: 0.5,
          depthUsed: false,
          invalidation: [],
        };

    // 4. Module C — Final Behavioral Regime (incorporating Behavior Radar states)
    const regimeInfo = this.regimeEntryEngine.classifyRegime({
      bars,
      baselineVolPerBar,
      behaviorRadar: behavior,
      dataQuality: mergedDataQuality,
      orderbook,
    });

    // 4b. Module D — Supply/Demand, Resting Book, Active Flow & RSI/MACD Fusion (V15.1)
    const supplyDemandMomentum = this.supplyDemandEngine.analyze({
      bars,
      flow,
      orderbook,
      behaviorRadar: behavior,
      dataQuality: mergedDataQuality,
    });

    // 5. Decision State Machine (when enableAdaptiveEntry === false, record observational shadow state only)
    let smResult;
    if (this.ablation.enableAdaptiveEntry) {
      smResult = this.stateMachine.step({
        ts,
        contract,
        currentPrice: price,
        bars,
        liquidityMap,
        behaviorRadar: behavior,
        regimeInfo,
        supplyDemandMomentum,
        entryEngine: this.regimeEntryEngine,
        orderbook,
        dataQuality: mergedDataQuality,
        higherTfBias,
        riskContext: effectiveRiskContext,
        brokerState,
        activePosition,
      });
    } else {
      smResult = {
        state: 'FLAT',
        prevState: 'FLAT',
        halted: false,
        action: 'WAIT',
        side: higherTfBias === 'DOWN' ? 'SHORT' : (higherTfBias === 'UP' ? 'LONG' : null),
        reasonCodes: ['ADAPTIVE_ENTRY_DISABLED_IN_ABLATION'],
        entryLocation: null,
        stopPlan: null,
        entryContract: null,
      };
    }

    // 6. Always journal EVERY decision cycle (ENTER, WAIT, NO_TRADE, REDUCE, EXIT)
    const journalEntry = this.journal.recordDecisionCycle({
      ts,
      contract,
      price,
      regime: regimeInfo,
      liquidityMap,
      behaviorRadar: behavior,
      entryLocation: smResult.entryLocation,
      stateMachine: smResult,
      entryContract: smResult.entryContract,
      action: smResult.action,
      side: smResult.side,
      reasonCodes: smResult.reasonCodes,
      expectedWaitZone: smResult.expectedWaitZone,
      dataQuality: mergedDataQuality,
      extra: {
        ...(baselineAction ? { baseline_action: baselineAction } : {}),
        supply_demand_momentum: {
          dominant_side: supplyDemandMomentum.dominantSide,
          dominance_score: supplyDemandMomentum.dominanceScore,
          momentum_state: supplyDemandMomentum.momentumState,
          rsi: supplyDemandMomentum.rsi,
          macd_hist: supplyDemandMomentum.macd.histogram,
          divergence: supplyDemandMomentum.divergence.type,
          data_coverage: supplyDemandMomentum.dataCoverage,
        },
      },
    });

    this.lastDecision = {
      ts,
      contract,
      price,
      liquidityMap,
      behaviorRadar: behavior,
      regimeInfo,
      supplyDemandMomentum,
      decision: smResult,
      journalEntry,
    };
    return this.lastDecision;
  }

  getSummary() {
    return {
      mode: this.mode,
      shadowOnly: this.shadowOnly,
      liveBrokerCalls: this.liveBrokerCalls,
      currentState: this.stateMachine.state,
      ablation: { ...this.ablation },
      journal: this.journal.getAuditSummary(),
    };
  }
}

module.exports = {
  V14ShadowRunner,
};
