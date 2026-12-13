/**
 * AI STOCK HUNTER V5.0 - Unified Stock Agent Memory & Learning Bridge
 * Kết nối đồng bộ 3 trụ cột AI Agent cho TTCK Cơ sở T+:
 * 1) StockDnaProfiler (Tính cách & độ mượt/giật của từng cổ phiếu - Zero Look-Ahead)
 * 2) StockMemoryEngine (Trí nhớ đa phiên, Anti-Flip-Flop Hysteresis & Chuyển trạng thái)
 * 3) StockKnowledgeStore (Kho tri thức tự học vòng kín T+2/T+5 với Beta-Binomial Shrinkage)
 */

const { computeStockDnaProfile, scoreDnaStrategyFit, clearDnaCache } = require('./stockDnaProfiler');
const { StockMemoryEngine, THESIS_STATES } = require('./stockMemoryEngine');
const { StockKnowledgeStore } = require('./stockKnowledgeStore');
const { toVnComponents } = require('../core/calendar');

class StockAgentMemoryBridge {
  constructor(options = {}) {
    this.memoryEngine = options.memoryEngine || new StockMemoryEngine(options.memoryFilePath);
    this.knowledgeStore = options.knowledgeStore || new StockKnowledgeStore({
      filePath: options.knowledgeFilePath,
    });
  }

  /**
   * Đánh giá DNA + Trí nhớ trước phiên cho 1 mã (Zero Look-Ahead, gọi trước khi chấm điểm)
   */
  getSymbolAgentContext({ symbol, closedDailyBars = [], asOf = new Date() }) {
    const dateStr = toVnComponents(asOf).dateStr;
    const dna = computeStockDnaProfile(symbol, closedDailyBars);
    const priorMemory = this.memoryEngine.getPriorContextForSymbol(symbol, dateStr);
    return { dna, priorMemory };
  }

  /**
   * Tính tổng điểm Learning + DNA + Continuity Overlay (chặn trần [-12, +12]) cho 1 setup
   */
  computeAgentScoreOverlay({ regime, strategyId, dna, priorMemory }) {
    const dnaFit = scoreDnaStrategyFit(dna, strategyId);
    const knowledge = this.knowledgeStore.getLearningOverlay({
      regime,
      strategyId,
      dnaTag: dna?.dnaTag || 'ALL',
    });
    const continuityDelta = priorMemory?.continuityBonus || 0;

    const totalDelta = Math.max(-12, Math.min(12, Math.round(dnaFit.delta + knowledge.overlayPts + continuityDelta)));
    return {
      totalDelta,
      dnaDelta: dnaFit.delta,
      dnaReason: dnaFit.reason,
      knowledgeDelta: knowledge.overlayPts,
      knowledgeStatus: knowledge.status,
      knowledgeSamples: knowledge.samples,
      knowledgeExpectancyPct: knowledge.expectancyPct,
      continuityDelta,
      continuityNote: priorMemory?.note || null,
      isFirstBounceAfterDowntrend: Boolean(priorMemory?.isFirstBounceAfterDowntrend),
    };
  }

  /**
   * Sau mỗi vòng quét:
   * 1) Cập nhật Trí nhớ đa phiên & sinh bản tin diễn biến (`transitions`)
   * 2) Đáo hạn các tín hiệu T+5 pending & ghi nhận tín hiệu mới vào Experience Ledger
   */
  onPipelineCompleted({
    result,
    featuresMap,
    shakeoutMap,
    dnaMap,
    quotesBySymbol,
    asOf = new Date(),
  }) {
    const dateStr = toVnComponents(asOf).dateStr;

    // 1. Đáo hạn các tín hiệu T+2/T+5 đã đến hạn (strictly causal)
    const evalRes = this.knowledgeStore.evaluatePendingOutcomes(quotesBySymbol, asOf);

    // 2. Cập nhật Trí nhớ đa phiên & sinh diễn biến chuyển trạng thái
    const transitions = this.memoryEngine.observePipelineResult({
      asOf,
      featuresMap,
      shakeoutMap,
      dnaMap,
      buySignals: result.buySignals,
      earlyRadarList: result.earlyRadarList,
      watchList: result.watchList,
      avoidList: result.avoidList,
    });

    // 3. Ghi nhận các tín hiệu BUY & EARLY_RADAR hôm nay để tự kiểm chứng sau T+5
    const regime = result.marketRegime?.regime || 'UNKNOWN';
    for (const sig of result.buySignals || []) {
      const dna = dnaMap.get(sig.symbol);
      this.knowledgeStore.recordPendingSignal({
        symbol: sig.symbol,
        dateStr,
        signalType: 'BUY',
        strategyId: sig.strategyId,
        regime,
        stage: sig.stage || 'UNKNOWN',
        dnaTag: dna?.dnaTag || 'BALANCED',
        entryPriceVnd: sig.priceVnd,
        stopVnd: sig.tradePlan?.stopVnd,
        tpRef1: sig.tradePlan?.tpRef1,
        score: sig.score,
      });
    }
    for (const er of result.earlyRadarList || []) {
      const dna = dnaMap.get(er.symbol);
      this.knowledgeStore.recordPendingSignal({
        symbol: er.symbol,
        dateStr,
        signalType: 'EARLY_RADAR',
        strategyId: er.strategyId,
        regime,
        stage: er.stage || 'UNKNOWN',
        dnaTag: dna?.dnaTag || 'BALANCED',
        entryPriceVnd: er.priceVnd,
        stopVnd: er.invalidationLevel,
        tpRef1: Math.round(er.priceVnd * 1.05),
        score: er.priorityScore || 65,
      });
    }

    return {
      transitions,
      maturedToday: evalRes.maturedCount,
    };
  }

  /**
   * Hook học trực tiếp từ lệnh đóng thật (Ledger / Shadow / Backtest)
   */
  onTradeClosed({
    episodeId,
    symbol,
    entryDate,
    exitDate,
    strategyId,
    regime = 'UNKNOWN',
    stage = 'UNKNOWN',
    dnaTag = 'BALANCED',
    netRetPct = 0,
    mfePct = null,
    maePct = null,
  }) {
    const outcome = netRetPct > 0 ? 'WIN' : 'LOSS';
    const res = this.knowledgeStore.commitMaturedObservation({
      episodeId,
      symbol,
      entryDate,
      maturedDate: exitDate,
      signalType: 'BUY',
      strategyId,
      regime,
      stage,
      dnaTag,
      outcome,
      netRetPct,
      retT5Pct: netRetPct,
      mfePct,
      maePct,
    });
    this.knowledgeStore.save();
    return res;
  }

  /**
   * Tạo Hồ sơ đầy đủ của 1 cổ phiếu (DNA + Timeline đa phiên + Luận điểm) cho `/hoso <MÃ>`
   */
  buildFullStockDossier(symbol, closedDailyBars = []) {
    const dna = computeStockDnaProfile(symbol, closedDailyBars);
    const memory = this.memoryEngine.getSymbolDossier(symbol);
    return { symbol, dna, memory };
  }

  getLearningDashboard() {
    return this.knowledgeStore.getDashboardSummary();
  }
}

module.exports = {
  StockAgentMemoryBridge,
  computeStockDnaProfile,
  scoreDnaStrategyFit,
  clearDnaCache,
  StockMemoryEngine,
  StockKnowledgeStore,
  THESIS_STATES,
};
