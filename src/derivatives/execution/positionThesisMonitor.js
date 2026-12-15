/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🩺 VN30F V13 (Phase 5) — Position Thesis Monitor & Early Exit       ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Continuously evaluates open position thesis integrity (TC44, TC45) ║
 * ║  • Distinguishes structural thesis invalidation (Early Exit) from     ║
 * ║    normal intra-bar adverse noise (HOLD; NEVER widens stops — TC43)   ║
 * ║  • Proposes risk-adjusted reduce/tighten when profit momentum fades   ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const THESIS_ACTIONS = Object.freeze({
  HOLD: 'HOLD',
  PROPOSE_TIGHTEN_STOP: 'PROPOSE_TIGHTEN_STOP',
  PROPOSE_REDUCE: 'PROPOSE_REDUCE',
  PROPOSE_EARLY_EXIT: 'PROPOSE_EARLY_EXIT',
});

class PositionThesisMonitor {
  constructor(options = {}) {
    this.minHoldingMsBeforeEarlyExit = options.minHoldingMsBeforeEarlyExit ?? 60000; // Avoid reacting to 1st-minute noise
    this.profitFadeMinPts = options.profitFadeMinPts ?? 3.0;
    this.maxStagnantMs = options.maxStagnantMs ?? (25 * 60 * 1000);
  }

  /**
   * Evaluates an open position's thesis causally. Never loosens stop or directly places broker orders.
   */
  evaluate({
    position, // { side, contractId, confirmedQty, avgEntryPrice, hardStop, firstFillTs, mfe }
    currentPrice,
    microFeatures = null,
    radar = null,
    regime = null,
    asOfMs = Date.now(),
  } = {}) {
    if (!position || !Number.isFinite(currentPrice) || currentPrice <= 0) {
      return { action: THESIS_ACTIONS.HOLD, thesisValid: true, reasonCodes: ['NO_POSITION_OR_PRICE'] };
    }

    const isLong = String(position.side).toUpperCase() === 'LONG';
    const entry = Number(position.avgEntryPrice ?? position.entryPrice);
    const currentPnlPts = Number((isLong ? (currentPrice - entry) : (entry - currentPrice)).toFixed(2));
    const holdingMs = Math.max(0, asOfMs - (position.firstFillTs || asOfMs));
    const mf = microFeatures || {};

    const adverseFlowSignals = [];
    const ofi60 = mf.d04_ofi?.ofi60s ?? 0;
    const cvd60 = mf.d05_cvd?.cvd60s ?? 0;
    const absCand = mf.d07_absorption?.candidate || 'NONE';
    const cvdDiv = mf.d05_cvd?.cvdDivergence || 'NONE';
    const eff = mf.d12_sessionVolatility?.efficiencyRatio60s ?? null;
    const activeRegime = regime?.activeRegime || 'UNKNOWN';

    const opposingRegime = isLong
      ? ['R02_BIG_TREND_SHORT', 'R07_BULL_TRAP'].includes(activeRegime)
      : ['R01_BIG_TREND_LONG', 'R08_BEAR_TRAP'].includes(activeRegime);
    const opposingFlow = isLong
      ? (ofi60 <= -120 && cvd60 <= -200)
      : (ofi60 >= 120 && cvd60 >= 200);
    const opposingAbsorption = isLong
      ? (absCand === 'BUY_ABSORPTION_CANDIDATE' || cvdDiv === 'BEARISH_CVD_DIVERGENCE')
      : (absCand === 'SELL_ABSORPTION_CANDIDATE' || cvdDiv === 'BULLISH_CVD_DIVERGENCE');
    const opposingRadarReclaim = isLong
      ? (radar?.upperState === 'RECLAIM')
      : (radar?.lowerState === 'RECLAIM');

    if (opposingRegime) adverseFlowSignals.push(`OPPOSING_REGIME_${activeRegime}`);
    if (opposingFlow) adverseFlowSignals.push('STRONG_OPPOSING_OFI_CVD');
    if (opposingAbsorption) adverseFlowSignals.push('OPPOSING_ABSORPTION_OR_CVD_DIV');
    if (opposingRadarReclaim) adverseFlowSignals.push('OPPOSING_SWEEP_RECLAIM');
    if (regime?.contextFlags?.R14_NEWS_SHOCK) adverseFlowSignals.push('NEWS_SHOCK_DEFENSE');

    // 1. TC44: Structural thesis invalidation while losing / flat (requires >= 2 independent adverse confirmations after warmup)
    if (holdingMs >= this.minHoldingMsBeforeEarlyExit && currentPnlPts <= 0.5) {
      if ((opposingRegime && opposingFlow) || (opposingRadarReclaim && opposingFlow) || regime?.contextFlags?.R14_NEWS_SHOCK) {
        return {
          action: THESIS_ACTIONS.PROPOSE_EARLY_EXIT,
          thesisValid: false,
          currentPnlPts,
          stopWidened: false,
          reasonCodes: ['THESIS_INVALIDATED_EARLY_EXIT', ...adverseFlowSignals],
        };
      }
    }

    // 2. TC45: Profitable position where momentum weakens -> risk-adjusted reduce or tighten stop (never loosen!)
    if (currentPnlPts >= this.profitFadeMinPts && (opposingAbsorption || opposingRadarReclaim || (eff !== null && eff < 0.22))) {
      const canReduce = Number.isInteger(position.confirmedQty) && position.confirmedQty >= 2;
      const tightenedStop = Number((isLong
        ? Math.max(position.hardStop, currentPrice - 1.5)
        : Math.min(position.hardStop, currentPrice + 1.5)).toFixed(1));
      return {
        action: canReduce ? THESIS_ACTIONS.PROPOSE_REDUCE : THESIS_ACTIONS.PROPOSE_TIGHTEN_STOP,
        thesisValid: true,
        currentPnlPts,
        suggestedReduceQty: canReduce ? Math.max(1, Math.floor(position.confirmedQty * 0.5)) : 0,
        suggestedHardStop: tightenedStop,
        stopWidened: false,
        reasonCodes: ['PROFIT_MOMENTUM_WEAKENING', ...adverseFlowSignals],
      };
    }

    // 3. Normal intra-bar adverse noise without thesis breakdown -> HOLD (TC43, never widen stop!)
    return {
      action: THESIS_ACTIONS.HOLD,
      thesisValid: true,
      currentPnlPts,
      stopWidened: false,
      reasonCodes: adverseFlowSignals.length > 0 ? ['MONITORING_MINOR_WARNINGS', ...adverseFlowSignals] : ['THESIS_INTACT'],
    };
  }
}

module.exports = {
  PositionThesisMonitor,
  THESIS_ACTIONS,
};
