/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🧠 VN30F V13 (Phase 7) — Causal Counterfactual & Experience Engine  ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Separates decision quality from outcome (8-way failure taxonomy)   ║
 * ║  • Detects LUCKY_WINNER (TC55 -> no unconditional weight boost)       ║
 * ║  • Diagnoses losing streaks without loosening risk limits (TC56)      ║
 * ║  • Preserves rare-regime memory across quiet periods (TC58)           ║
 * ║  • Evaluates vetoed profitable setups causally with realistic costs   ║
 * ║    and explicit uncertainty (TC97 -> zero hindsight auto-promotion)   ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const OUTCOME_TAXONOMY = Object.freeze({
  CORRECT_WINNER: 'CORRECT_WINNER',
  LUCKY_WINNER: 'LUCKY_WINNER',
  WRONG_DIRECTION_LOSS: 'WRONG_DIRECTION_LOSS',
  POOR_TIMING_LOSS: 'POOR_TIMING_LOSS',
  STOP_VULNERABILITY: 'STOP_VULNERABILITY',
  EXECUTION_ERROR: 'EXECUTION_ERROR',
  AVOIDED_TRAP: 'AVOIDED_TRAP',
  MISSED_PROFITABLE_TREND: 'MISSED_PROFITABLE_TREND',
  NEUTRAL_WAIT: 'NEUTRAL_WAIT',
});

const RARE_REGIMES = new Set([
  'R06_TWO_WAY_SWEEP',
  'R07_BULL_TRAP',
  'R08_BEAR_TRAP',
  'R14_NEWS_SHOCK',
  'R15_EXPIRY_ROLLOVER',
]);

class CounterfactualEngine {
  constructor(options = {}) {
    this.adverseSlippagePts = options.adverseSlippagePts ?? 0.4;
    this.feeTaxPts = options.feeTaxPts ?? 0.6;
    this.losingStreakAlertThreshold = options.losingStreakAlertThreshold ?? 3;
    this.maxRegularMemory = options.maxRegularMemory ?? 1000;
    this.maxRareMemory = options.maxRareMemory ?? 500;

    this.experienceRecords = [];
    this.rareRegimeMemory = []; // Protected memory bucket so rare regimes never get evicted by quiet weeks (TC58)
    this.consecutiveLosses = 0;
  }

  /**
   * Classifies a matured executed trade into outcome taxonomy (separates LUCKY_WINNER from CORRECT_WINNER — TC55).
   */
  classifyExecutedTrade({
    decisionId,
    regime = 'UNKNOWN',
    playbook = 'UNKNOWN',
    side,
    entryPrice,
    exitPrice,
    stopPrice,
    netPoints,
    mfePts = 0,
    maePts = 0,
    slippagePts = 0,
    thesisScore = 70,
    asOfMs = Date.now(),
  }) {
    const stopDist = Number.isFinite(entryPrice) && Number.isFinite(stopPrice)
      ? Math.max(0.5, Math.abs(entryPrice - stopPrice))
      : 4.5;
    const isWin = netPoints > 0;

    let taxonomy = OUTCOME_TAXONOMY.WRONG_DIRECTION_LOSS;
    let allowWeightIncrease = false;

    if (isWin) {
      // TC55: Lucky winner if MAE nearly breached stop (>= 85% of stopDist) or thesis quality was weak (< 55)
      const survivedNearStop = Math.abs(maePts) >= stopDist * 0.85;
      const weakThesis = thesisScore < 55;
      if (survivedNearStop || weakThesis) {
        taxonomy = OUTCOME_TAXONOMY.LUCKY_WINNER;
        allowWeightIncrease = false; // Strict V13 rule: NEVER unconditionally boost lucky winners!
      } else {
        taxonomy = OUTCOME_TAXONOMY.CORRECT_WINNER;
        allowWeightIncrease = true;
      }
      this.consecutiveLosses = 0;
    } else {
      this.consecutiveLosses += 1;
      if (slippagePts >= 1.5) {
        taxonomy = OUTCOME_TAXONOMY.EXECUTION_ERROR;
      } else if (mfePts >= 2.5) {
        taxonomy = OUTCOME_TAXONOMY.POOR_TIMING_LOSS;
      } else if (Math.abs(maePts) <= stopDist * 1.15 && mfePts >= 1.0) {
        taxonomy = OUTCOME_TAXONOMY.STOP_VULNERABILITY;
      } else {
        taxonomy = OUTCOME_TAXONOMY.WRONG_DIRECTION_LOSS;
      }
    }

    const losingStreakDiagnostic = this.consecutiveLosses >= this.losingStreakAlertThreshold
      ? {
          triggered: true,
          consecutiveLosses: this.consecutiveLosses,
          recommendedDefense: 'DIAGNOSE_REGIME_FIT_AND_REDUCE_SHADOW_CONFIDENCE',
          riskLimitsRelaxed: false,
        }
      : { triggered: false, consecutiveLosses: this.consecutiveLosses, riskLimitsRelaxed: false };

    const record = {
      type: 'EXECUTED_TRADE',
      decisionId,
      regime,
      playbook,
      side,
      netPoints: Number(netPoints.toFixed(2)),
      mfePts,
      maePts,
      taxonomy,
      allowWeightIncrease,
      losingStreakDiagnostic,
      asOfMs,
    };

    this._storeRecord(record);
    return record;
  }

  /**
   * Evaluates a vetoed or waited candidate strictly causally after its horizon matures (TC97).
   * Uses conservative executable fills + slippage + fees (never ideal top/bottom fills) and NEVER promotes in hindsight!
   */
  evaluateVetoedCandidate({
    decisionId,
    regime = 'UNKNOWN',
    playbook = 'UNKNOWN',
    side,
    entryPrice,
    stopPrice,
    targetPrice,
    decisionTs,
    horizonMs = 900000,
    futureEvents = [],
    vetoReasonCodes = [],
  }) {
    const isLong = String(side).toUpperCase() === 'LONG';
    const causalEvents = (Array.isArray(futureEvents) ? futureEvents : [])
      .filter(ev => {
        const ts = ev?.availableTs ?? ev?.receivedTs;
        return Number.isFinite(ts) && ts > decisionTs && ts <= (decisionTs + horizonMs) && ev.isValid !== false;
      })
      .sort((a, b) => (a.availableTs ?? a.receivedTs) - (b.availableTs ?? b.receivedTs));

    if (causalEvents.length === 0) {
      return {
        type: 'COUNTERFACTUAL_VETO',
        decisionId,
        matured: false,
        taxonomy: OUTCOME_TAXONOMY.NEUTRAL_WAIT,
        counterfactualUncertainty: true,
        hindsightPromotionAllowed: false,
      };
    }

    // Conservative execution simulation: entry suffers slippage; stop hit checked BEFORE target on same step
    const simEntry = isLong ? (entryPrice + this.adverseSlippagePts) : (entryPrice - this.adverseSlippagePts);
    let exitPx = null;
    let exitReason = 'HORIZON_TIMEOUT';
    let mfe = 0;
    let mae = 0;

    for (const ev of causalEvents) {
      const px = Number(ev.payload?.lastPrice ?? ev.payload?.price ?? ev.payload?.close ?? NaN);
      if (!Number.isFinite(px) || px <= 0) continue;

      const fav = isLong ? (px - simEntry) : (simEntry - px);
      if (fav > mfe) mfe = fav;
      if (fav < mae) mae = fav;

      const hitStop = isLong ? (px <= stopPrice) : (px >= stopPrice);
      const hitTarget = isLong ? (px >= targetPrice) : (px <= targetPrice);

      if (hitStop) {
        exitPx = isLong ? (Math.min(px, stopPrice) - this.adverseSlippagePts) : (Math.max(px, stopPrice) + this.adverseSlippagePts);
        exitReason = 'COUNTERFACTUAL_STOP';
        break;
      }
      if (hitTarget) {
        exitPx = targetPrice;
        exitReason = 'COUNTERFACTUAL_TARGET';
        break;
      }
    }

    if (exitPx === null) {
      const lastEv = causalEvents[causalEvents.length - 1];
      exitPx = Number(lastEv.payload?.lastPrice ?? lastEv.payload?.price ?? simEntry);
    }

    const grossPts = isLong ? (exitPx - simEntry) : (simEntry - exitPx);
    const netPts = Number((grossPts - this.feeTaxPts).toFixed(2));
    const taxonomy = netPts > 0.5
      ? OUTCOME_TAXONOMY.MISSED_PROFITABLE_TREND
      : (netPts < -0.5 ? OUTCOME_TAXONOMY.AVOIDED_TRAP : OUTCOME_TAXONOMY.NEUTRAL_WAIT);

    const record = {
      type: 'COUNTERFACTUAL_VETO',
      decisionId,
      regime,
      playbook,
      side,
      matured: true,
      simEntry: Number(simEntry.toFixed(2)),
      simExit: Number(exitPx.toFixed(2)),
      exitReason,
      counterfactualNetPts: netPts,
      mfePts: Number(mfe.toFixed(2)),
      maePts: Number(mae.toFixed(2)),
      taxonomy,
      isFalseVeto: taxonomy === OUTCOME_TAXONOMY.MISSED_PROFITABLE_TREND,
      isTrapAvoided: taxonomy === OUTCOME_TAXONOMY.AVOIDED_TRAP,
      vetoReasonCodes,
      counterfactualUncertainty: true,
      hindsightPromotionAllowed: false, // TC97: Never promote in hindsight without offline walk-forward validation!
      asOfMs: decisionTs + horizonMs,
    };

    this._storeRecord(record);
    return record;
  }

  _storeRecord(record) {
    this.experienceRecords.push(record);
    if (this.experienceRecords.length > this.maxRegularMemory) {
      this.experienceRecords.shift();
    }
    if (RARE_REGIMES.has(record.regime)) {
      this.rareRegimeMemory.push(record);
      if (this.rareRegimeMemory.length > this.maxRareMemory) {
        this.rareRegimeMemory.shift();
      }
    }
  }

  /**
   * Retrieves relevant historical memory including preserved rare-regime episodes (TC58).
   */
  getRegimeMemory(regime) {
    const regular = this.experienceRecords.filter(r => r.regime === regime);
    if (regular.length > 0) return regular;
    return this.rareRegimeMemory.filter(r => r.regime === regime);
  }
}

module.exports = {
  CounterfactualEngine,
  OUTCOME_TAXONOMY,
  RARE_REGIMES,
};
