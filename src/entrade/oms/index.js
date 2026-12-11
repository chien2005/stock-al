const { PositionStore, OMS_STATES, LEGAL_TRANSITIONS } = require('./positionStore');
const { FillLedger } = require('./fillLedger');
const { RiskGate, FRESH_DATA_STATES } = require('./riskGate');
const {
  EntradeDemoExecutionAdapter,
  PaperExecutionAdapter,
  normalizeBrokerOrder,
  normalizeBrokerDeal,
  normalizeBrokerSide,
} = require('./executionAdapter');
const { BrokerReconciler } = require('./brokerReconciler');
const { OrderCoordinator, AsyncMutex, computeOrderIntentId } = require('./orderCoordinator');
const { EventJournal } = require('../../derivatives/services/eventJournal');

/**
 * Factory assembling a complete wired V11 OMS stack for DEMO or isolated SHADOW paper testing.
 */
function createOmsStack(options = {}) {
  const clock = options.clock || { now: () => Date.now() };
  const journal = options.journal || new EventJournal({ clock, filePath: options.journalFilePath || null });
  const adapter = options.adapter || new EntradeDemoExecutionAdapter(options.client, {
    accountId: options.accountId || 'ENTRADE_DEMO',
  });
  const positionStore = options.positionStore || new PositionStore({
    accountId: adapter.accountId,
    clock,
    journal,
    stateFilePath: options.stateFilePath || null,
    initialState: options.initialState || OMS_STATES.RECONCILING,
  });
  const fillLedger = options.fillLedger || new FillLedger({
    clock,
    journal,
    multiplier: options.multiplier,
    defaultFeePtsPerContract: options.defaultFeePtsPerContract,
  });
  const riskGate = options.riskGate || new RiskGate({
    clock,
    journal,
    rules: options.riskRules,
  });
  const reconciler = options.reconciler || new BrokerReconciler({
    adapter,
    positionStore,
    fillLedger,
    riskGate,
    journal,
    clock,
  });
  const coordinator = new OrderCoordinator({
    adapter,
    positionStore,
    fillLedger,
    riskGate,
    reconciler,
    journal,
    clock,
    executionMode: options.executionMode,
    notifyAsync: options.notifyAsync,
  });

  return {
    clock,
    journal,
    adapter,
    positionStore,
    fillLedger,
    riskGate,
    reconciler,
    coordinator,
  };
}

module.exports = {
  OMS_STATES,
  LEGAL_TRANSITIONS,
  FRESH_DATA_STATES,
  PositionStore,
  FillLedger,
  RiskGate,
  EntradeDemoExecutionAdapter,
  PaperExecutionAdapter,
  BrokerReconciler,
  OrderCoordinator,
  AsyncMutex,
  computeOrderIntentId,
  normalizeBrokerOrder,
  normalizeBrokerDeal,
  normalizeBrokerSide,
  createOmsStack,
};
