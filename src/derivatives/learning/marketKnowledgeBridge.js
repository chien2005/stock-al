/**
 * ╔═══════════════════════════════════════════════════════════════════╗
 * ║  🔗 VN30F V11.2 — Unified Market Knowledge & Learning Bridge      ║
 * ╠═══════════════════════════════════════════════════════════════════╣
 * ║  Merges ALL former PS group intelligence (OI, Evening Plan, Fibo  ║
 * ║  Radar, Flow, AI Strategy) into structured AI Trading training    ║
 * ║  data & conditional memory, and runs non-blocking trade-by-trade  ║
 * ║  L1 learning after every confirmed OMS close (L40: never blocks). ║
 * ╚═══════════════════════════════════════════════════════════════════╝
 */

const path = require('path');
const { MarketEnvironmentEngine } = require('../engines/marketEnvironmentEngine');
const { BehaviorEpisodeTracker } = require('./behaviorEpisodeTracker');
const { StrategySelector } = require('../execution/strategySelector');
const { PositionPolicy } = require('../execution/positionPolicy');
const { ExperienceLedger } = require('./experienceLedger');
const { KnowledgeStore } = require('./knowledgeStore');
const { ModelRegistry } = require('./modelRegistry');
const { registerPsTrainingSink } = require('../../telegramService');
const entradeConfig = require('../../entrade/entradeConfig');

class MarketKnowledgeBridge {
  constructor(options = {}) {
    const dataDir = options.dataDir || path.join(process.cwd(), 'data');
    this.clock = options.clock || { now: () => Date.now() };
    this.environmentEngine = options.environmentEngine || new MarketEnvironmentEngine();
    this.behaviorTracker = options.behaviorTracker || new BehaviorEpisodeTracker({ clock: this.clock });
    this.experienceLedger = options.experienceLedger || new ExperienceLedger({
      filePath: options.persist === false ? null : path.join(dataDir, 'v112_experience_ledger.jsonl'),
      clock: this.clock,
    });
    this.knowledgeStore = options.knowledgeStore || new KnowledgeStore({
      filePath: options.persist === false ? null : path.join(dataDir, 'v112_knowledge_store.json'),
      clock: this.clock,
    });
    this.strategySelector = options.strategySelector || new StrategySelector({
      knowledgeStore: this.knowledgeStore,
      enableLearningOverlay: options.enableLearningOverlay ?? entradeConfig.isFlagEnabled('V112_LEARNING_OVERLAY'),
    });
    this.positionPolicy = options.positionPolicy || new PositionPolicy({ clock: this.clock });
    this.modelRegistry = options.modelRegistry || new ModelRegistry({ clock: this.clock });

    this.latestEnvironment = null;
    this.latestBehavior = null;
    this.latestPsContext = new Map(); // source -> latest structured sample
    this._wiredToPsSink = false;
  }

  /**
   * Captures all former PS group notifications into the ExperienceLedger for AI Trading training.
   */
  attachToPsTrainingSink() {
    if (this._wiredToPsSink) return;
    registerPsTrainingSink((payload) => {
      this.ingestPsIntelligence(payload);
    });
    this._wiredToPsSink = true;
  }

  ingestPsIntelligence({ source = 'PS_INTELLIGENCE', contractId = null, snapshot = null, message = '', capturedAt = null } = {}) {
    const ts = Number.isFinite(capturedAt) ? capturedAt : this.clock.now();
    const record = this.experienceLedger.recordPsIntelligenceSample({
      source,
      contractId,
      snapshot,
      message,
      capturedAt: ts,
    });
    this.latestPsContext.set(source, { capturedAt: ts, contractId, snapshot, observationId: record.observationId });
    return record;
  }

  /**
   * L0 Real-time update: evaluates current 8-axis environment & behavior episode as-of `observedAt`.
   */
  updateMarketContext(params = {}) {
    const env = this.environmentEngine.evaluate(params);
    const behavior = this.behaviorTracker.classifyEnvironmentBehavior({
      environment: env,
      upperSweepReclaims: params.upperSweepReclaims || 0,
      lowerSweepReclaims: params.lowerSweepReclaims || 0,
      observedAt: env.observedAt,
    });
    this.latestEnvironment = env;
    this.latestBehavior = behavior;
    return { environment: env, behavior };
  }

  /**
   * L1 Trade-by-Trade Learning Hook (Section 15.8, L21–L31, L40).
   * Strictly non-blocking & error-isolated: learning failure NEVER impacts OMS/risk loop!
   */
  onConfirmedTradeClosedAsync(trade, meta = {}) {
    Promise.resolve()
      .then(() => this.onConfirmedTradeClosed(trade, meta))
      .catch(err => console.warn('   ⚠️ [V11.2 Learning Worker] isolated error (risk loop unaffected):', err.message));
  }

  onConfirmedTradeClosed(trade, meta = {}) {
    if (!trade || !Number.isFinite(trade.netMoney)) {
      return { recorded: false, reasonCode: 'INVALID_TRADE_PAYLOAD' };
    }

    const envBucket = meta.environmentBucket || this.latestEnvironment?.compositeRegime || 'UNKNOWN';
    const behaviorPattern = meta.behaviorPattern || this.latestBehavior?.behaviorPattern || 'NONE';
    const sessionDate = new Date(trade.closeTs || this.clock.now()).toLocaleDateString('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
    });

    const ledgerRes = this.experienceLedger.recordConfirmedClose({
      namespace: meta.namespace || 'DEMO',
      accountScope: meta.accountScope || 'ENTRADE_DEMO',
      contractId: trade.contractId || trade.symbol,
      positionId: trade.positionId,
      positionEpoch: meta.positionEpoch ?? 1,
      closeRevision: meta.isPartial ? `PARTIAL_${trade.fillId}` : 'FINAL',
      isPartial: Boolean(meta.isPartial),
      brokerConfirmed: true,
      setupId: meta.setupId || trade.positionId,
      episodeId: meta.episodeId || `${trade.contractId}_${meta.positionEpoch ?? 1}`,
      side: trade.side,
      quantity: trade.quantity,
      entryPrice: trade.entry,
      exitPrice: trade.exit,
      netPnlVnd: trade.netMoney,
      feeProvisional: Boolean(trade.feeProvisional),
      decisionTs: trade.openTs,
      closedConfirmedAt: trade.closeTs,
      environmentBucket: envBucket,
      behaviorPattern,
      setupFamily: meta.setupFamily || 'STANDARD',
      exitPolicy: meta.exitPolicy || 'STRUCTURE',
      exitWinnerRule: meta.exitWinnerRule || trade.reason || 'EXIT_ARBITER',
      processQuality: meta.processQuality || 'VALID',
      knowledgeVersion: `K${this.knowledgeStore.version}`,
      mfe: trade.mfe ?? null,
      mae: trade.mae ?? null,
    });

    if (!ledgerRes.recorded || ledgerRes.record.isPartial) {
      return { ledgerRes, knowledgeDiff: null };
    }

    const rec = ledgerRes.record;
    const knowledgeDiff = this.knowledgeStore.commitObservation({
      namespace: rec.namespace,
      environmentBucket: rec.environmentBucket,
      behaviorPattern: rec.behaviorPattern,
      setupFamily: rec.setupFamily,
      side: rec.side,
      episodeId: rec.episodeId,
      sessionDate,
      observedOutcome: rec.observedOutcome,
      netPnlVnd: rec.netPnl,
      processQuality: rec.processQuality,
      eligibleForPositiveReinforcement: rec.eligibleForPositiveReinforcement,
      availableAsOf: rec.closedConfirmedAt,
    });

    return { ledgerRes, knowledgeDiff };
  }

  getHealthSummary() {
    const ks = this.knowledgeStore.getSummary();
    return {
      knowledgeVersion: ks.knowledgeVersion,
      totalBuckets: ks.totalBuckets,
      validatedBuckets: ks.validatedBuckets,
      completedTradesLearned: this.experienceLedger.getCompletedTrades().length,
      psTrainingSamplesCaptured: this.experienceLedger.psIntelligenceRecords.length,
      latestRegime: this.latestEnvironment?.compositeRegime || 'UNKNOWN',
      championModel: this.modelRegistry.getChampion()?.modelId || 'baseline-v11.2',
    };
  }
}

let _defaultBridge = null;

function getMarketKnowledgeBridge(options = {}) {
  if (!_defaultBridge) {
    _defaultBridge = new MarketKnowledgeBridge(options);
  }
  return _defaultBridge;
}

function initMarketKnowledgeBridge(options = {}) {
  const bridge = getMarketKnowledgeBridge(options);
  bridge.attachToPsTrainingSink();
  return bridge;
}

module.exports = {
  MarketKnowledgeBridge,
  getMarketKnowledgeBridge,
  initMarketKnowledgeBridge,
};
