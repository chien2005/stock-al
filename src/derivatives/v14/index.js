/**
 * PROJECT 99 — V14 Adaptive Entry & Liquidity-Trap Engine (Public Exports)
 */

const { V14Journal, HORIZON_MINUTES, EVENT_LABELS, formatVnIso } = require('./v14Journal');
const { LiquidityMapEngine } = require('./liquidityMapEngine');
const { BehaviorTrapRadar, BEHAVIOR_STATES } = require('./behaviorTrapRadar');
const { RegimeEntryLocationEngine, V14_REGIMES, DEFAULT_WEIGHTS, computeAtr } = require('./regimeEntryLocationEngine');
const {
  SupplyDemandMomentumEngine,
  computeRsiSeries,
  computeMacdSeries,
  detectCausalDivergence,
} = require('./supplyDemandMomentumEngine');
const { computeAdaptiveStopAndSize } = require('./adaptiveStopEngine');
const { DecisionStateMachine, V14_STATES, DEFAULT_THRESHOLDS } = require('./decisionStateMachine');
const { VN30F_SESSIONS, classifyVn30fSession, evaluateV14DataQuality } = require('./v14DataQualityGate');
const { V14ShadowRunner } = require('./v14ShadowRunner');
const { V14LiveContextAdapter } = require('./v14LiveContextAdapter');
const { V14ExecutionBridge, V14_EXECUTION_MODES } = require('./v14ExecutionBridge');
const maeCalibrationAnalyzer = require('./maeCalibrationAnalyzer');
const v14Evaluator = require('./v14Evaluator');

module.exports = {
  V14Journal,
  HORIZON_MINUTES,
  EVENT_LABELS,
  formatVnIso,
  LiquidityMapEngine,
  BehaviorTrapRadar,
  BEHAVIOR_STATES,
  RegimeEntryLocationEngine,
  V14_REGIMES,
  DEFAULT_WEIGHTS,
  computeAtr,
  SupplyDemandMomentumEngine,
  computeRsiSeries,
  computeMacdSeries,
  detectCausalDivergence,
  computeAdaptiveStopAndSize,
  DecisionStateMachine,
  V14_STATES,
  DEFAULT_THRESHOLDS,
  VN30F_SESSIONS,
  classifyVn30fSession,
  evaluateV14DataQuality,
  V14ShadowRunner,
  V14LiveContextAdapter,
  V14ExecutionBridge,
  V14_EXECUTION_MODES,
  maeCalibrationAnalyzer,
  v14Evaluator,
};
