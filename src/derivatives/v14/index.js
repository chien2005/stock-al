/**
 * PROJECT 99 — V14 Adaptive Entry & Liquidity-Trap Engine (Public Exports)
 */

const { V14Journal, HORIZON_MINUTES, EVENT_LABELS, formatVnIso } = require('./v14Journal');
const { LiquidityMapEngine } = require('./liquidityMapEngine');
const { BehaviorTrapRadar, BEHAVIOR_STATES } = require('./behaviorTrapRadar');
const { RegimeEntryLocationEngine, V14_REGIMES, DEFAULT_WEIGHTS, computeAtr } = require('./regimeEntryLocationEngine');
const { computeAdaptiveStopAndSize } = require('./adaptiveStopEngine');
const { DecisionStateMachine, V14_STATES, DEFAULT_THRESHOLDS } = require('./decisionStateMachine');
const { VN30F_SESSIONS, classifyVn30fSession, evaluateV14DataQuality } = require('./v14DataQualityGate');
const { V14ShadowRunner } = require('./v14ShadowRunner');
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
  computeAdaptiveStopAndSize,
  DecisionStateMachine,
  V14_STATES,
  DEFAULT_THRESHOLDS,
  VN30F_SESSIONS,
  classifyVn30fSession,
  evaluateV14DataQuality,
  V14ShadowRunner,
  v14Evaluator,
};
