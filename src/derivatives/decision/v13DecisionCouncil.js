/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🏛️ VN30F V13 (Phase 5 + V13.1) — Multi-Playbook OR Decision Council ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  4-Class Filter Separation (V13.1 Sec 2):                             ║
 * ║   1. Global Hard Safety -> F (hard block; no agent override)          ║
 * ║   2. Playbook Eligibility -> scoped per playbook in parallel OR       ║
 * ║      (SWEEP_RECLAIM, FAILED_BREAKOUT, RANGE_REVERSION,                ║
 * ║       TREND_PULLBACK, BREAKOUT_CONTINUATION)                          ║
 * ║   3. Soft Evidence -> grouped into 4 independent buckets (structure,  ║
 * ║      microstructure, context, execution) with caps so correlated      ║
 * ║      indicators NEVER multiply confidence artificially (TC83)         ║
 * ║   4. Uncertainty / Optional feed absence -> shadow/fallback, NEVER    ║
 * ║      global veto or fabricated feature (TC85)                         ║
 * ║  Dynamic Risk Sizing: qty = floor(riskBudget / stressedLossPerC)      ║
 * ║  If qty < 1 -> WAIT/SHADOW (TC77, TC94). Net EV <= 0 -> WAIT (TC90).  ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const { TrapVetoEngine } = require('./trapVetoEngine');
const { OpportunityFunnel } = require('./opportunityFunnel');

const GRADES = Object.freeze({
  S: 'S', // Exceptional eligible edge
  A: 'A', // Strong eligible edge
  B: 'B', // Eligible weaker edge (fractional risk budget if validated)
  C: 'C', // Research / Shadow only
  D: 'D', // Reject / No net edge
  F: 'F', // Global Hard Safety violation
});

const PLAYBOOKS = Object.freeze([
  'SWEEP_RECLAIM',
  'FAILED_BREAKOUT',
  'RANGE_REVERSION',
  'TREND_PULLBACK',
  'BREAKOUT_CONTINUATION',
]);

const MODEL_VERSION = 'v13.5-council-v13.1';

/**
 * Evaluates 4 independent evidence buckets with hard per-bucket caps (prevents correlated indicator double-counting — TC83).
 */
function scoreIndependentEvidenceGroups({ side, playbook, microFeatures = {}, softIndicators = {}, radar = null, optionalFeedsMissing = [] }) {
  const isLong = side === 'LONG';
  const mf = microFeatures || {};

  // Group 1: Structure (max 25)
  let structureScore = 10;
  if (playbook === 'SWEEP_RECLAIM' && ((isLong && radar?.lowerState === 'RECLAIM') || (!isLong && radar?.upperState === 'RECLAIM'))) {
    structureScore = 24;
  } else if (playbook === 'BREAKOUT_CONTINUATION' && ((isLong && radar?.upperState === 'ACCEPTANCE') || (!isLong && radar?.lowerState === 'ACCEPTANCE'))) {
    structureScore = 23;
  } else if (playbook === 'RANGE_REVERSION' || playbook === 'TREND_PULLBACK' || playbook === 'FAILED_BREAKOUT') {
    structureScore = 18;
  }

  // Group 2: Microstructure (max 25 — OFI, CVD, Absorption)
  let microScore = 10;
  const ofi = mf.d04_ofi?.ofi60s ?? 0;
  const cvd = mf.d05_cvd?.cvd60s ?? 0;
  const abs = mf.d07_absorption?.candidate || 'NONE';
  if ((isLong && ofi > 50) || (!isLong && ofi < -50)) microScore += 6;
  if ((isLong && cvd > 100) || (!isLong && cvd < -100)) microScore += 6;
  if ((isLong && abs === 'SELL_ABSORPTION_CANDIDATE') || (!isLong && abs === 'BUY_ABSORPTION_CANDIDATE')) microScore += 6;
  microScore = Math.min(25, microScore);

  // Group 3: Context & Momentum (max 25 — correlated RSI/MACD/MA/Stoch/Fibo pooled & CAPPED!)
  // TC82: In RANGE_REVERSION / SWEEP_RECLAIM, RSI/MACD disagreeing with trend does NOT zero out score!
  let momentumAgreeCount = 0;
  let momentumTotal = 0;
  for (const key of ['rsiBullish', 'macdBullish', 'maBullish', 'stochBullish', 'rocBullish']) {
    if (typeof softIndicators[key] === 'boolean') {
      momentumTotal += 1;
      if (softIndicators[key] === isLong) momentumAgreeCount += 1;
    }
  }
  const momentumRatio = momentumTotal > 0 ? (momentumAgreeCount / momentumTotal) : 0.5;
  const isMeanReversionPb = playbook === 'RANGE_REVERSION' || playbook === 'SWEEP_RECLAIM' || playbook === 'FAILED_BREAKOUT';
  // Cap correlated momentum contribution at max 12 points even if 5 correlated indicators all agree (TC83)!
  const momentumContribution = isMeanReversionPb
    ? Math.round(6 + momentumRatio * 6)   // Mean-reversion tolerates disagreeing RSI/MACD (TC82)
    : Math.round(momentumRatio * 12);     // Trend playbook values momentum, still capped at 12!

  let spotContextContribution = 6;
  if (mf.d09_breadthPillars?.broadAgreement) spotContextContribution = 12;
  else if (mf.d09_breadthPillars?.concentrationFlag) spotContextContribution = 3;
  const contextScore = Math.min(25, momentumContribution + spotContextContribution);

  // Group 4: Execution & Liquidity (max 25)
  let execScore = 20;
  if (mf.d06_liquidityVacuum?.detected) execScore -= 10;
  if ((mf.d02_depthSpread?.spread ?? 0.1) > 0.5) execScore -= 6;
  if (mf.d12_sessionVolatility?.isWarmup) execScore -= 4;
  execScore = Math.max(0, Math.min(25, execScore));

  // Optional missing feed reduces certainty gently (never fabricates & never hard-vetoes — TC85!)
  const missingPenalty = Math.min(12, optionalFeedsMissing.length * 4);
  const rawTotal = Math.max(0, Math.min(100, structureScore + microScore + contextScore + execScore - missingPenalty));

  return {
    totalScore: rawTotal,
    scoreType: 'HEURISTIC_GROUPED_SCORE',
    calibratedProbability: null,
    groups: { structureScore, microScore, contextScore, execScore, missingPenalty },
  };
}

class V13DecisionCouncil {
  constructor(options = {}) {
    this.contractMultiplier = options.contractMultiplier ?? 100000;
    this.adverseSlippagePts = options.adverseSlippagePts ?? 0.4;
    this.feeTaxPts = options.feeTaxPts ?? 0.6;
    this.maxContracts = options.maxContracts ?? 5;
    this.gradeBSizeFactor = options.gradeBSizeFactor ?? 0.5;
    this.trapVeto = options.trapVeto || new TrapVetoEngine();
    this.funnel = options.funnel || new OpportunityFunnel();
    this._seq = 0;
  }

  /**
   * Computes conservative stressed contract size: qty = floor(availableRiskBudget / stressedLossPerContract).
   * If qty < 1 -> returns 0 (WAIT/SHADOW, never forces 1 contract — TC77, TC94!).
   */
  computeDynamicSize({ entryPrice, stopPrice, availableRiskBudgetVnd, maxExposureContracts = this.maxContracts, grade = GRADES.A }) {
    if (!Number.isFinite(entryPrice) || !Number.isFinite(stopPrice) || !Number.isFinite(availableRiskBudgetVnd) || availableRiskBudgetVnd <= 0) {
      return { qty: 0, stressedLossPerContractVnd: null, reasonCode: 'INVALID_RISK_BUDGET_OR_STOP' };
    }
    const stopDist = Math.abs(entryPrice - stopPrice);
    if (stopDist <= 0) {
      return { qty: 0, stressedLossPerContractVnd: null, reasonCode: 'ZERO_STOP_DISTANCE' };
    }
    const stressedPts = stopDist + this.adverseSlippagePts + this.feeTaxPts;
    const stressedLossPerContractVnd = Math.round(stressedPts * this.contractMultiplier);
    const effectiveBudget = grade === GRADES.B
      ? availableRiskBudgetVnd * this.gradeBSizeFactor
      : availableRiskBudgetVnd;

    const rawQty = Math.floor(effectiveBudget / stressedLossPerContractVnd);
    const cappedQty = Math.min(maxExposureContracts, rawQty);

    if (cappedQty < 1) {
      return {
        qty: 0,
        stressedLossPerContractVnd,
        effectiveBudgetVnd: effectiveBudget,
        reasonCode: 'RISK_BUDGET_INSUFFICIENT_FOR_1_CONTRACT',
      };
    }

    return {
      qty: cappedQty,
      stressedLossPerContractVnd,
      effectiveBudgetVnd: effectiveBudget,
      reasonCode: 'SIZED_WITHIN_BUDGET',
    };
  }

  /**
   * Generates eligible candidates in parallel OR across playbooks, ranks by Net EV & uncertainty,
   * challenges via TrapVeto, checks independent Risk Commander limits, and records OpportunityFunnel.
   */
  evaluateCouncil({
    instrumentId = 'UNKNOWN',
    sessionDate = null,
    price,
    asOfMs = Date.now(),
    microFeatures = null,
    radar = null,
    regime = null,
    pricePath = null,
    softIndicators = {},
    optionalFeedsMissing = [],
    candidateOverrides = null, // Optional explicit candidate proposals for replay/testing
    hardSafety = {},           // { authorized, executionFeedFresh, omsStatusKnown, killSwitchActive, withinHardRiskLimits, availableRiskBudgetVnd, maxExposureContracts }
    executionMode = 'SHADOW',
  } = {}) {
    this._seq += 1;
    const decisionId = `COUNCIL_${asOfMs}_${this._seq}`;
    const dateStr = sessionDate || new Date(asOfMs).toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });

    // ─── CLASS 1: GLOBAL HARD SAFETY (F — blocks ALL new exposure, no agent override! TC86, TC95, TC38) ───
    const hardBlockers = [];
    if (hardSafety.authorized === false) hardBlockers.push('UNAUTHORIZED');
    if (hardSafety.executionFeedFresh === false) hardBlockers.push('CRITICAL_EXECUTION_FEED_STALE');
    if (hardSafety.omsStatusKnown === false) hardBlockers.push('OMS_STATUS_UNKNOWN');
    if (hardSafety.killSwitchActive === true) hardBlockers.push('KILL_SWITCH_ACTIVE');
    if (hardSafety.withinHardRiskLimits === false) hardBlockers.push('HARD_RISK_LIMIT_EXCEEDED');
    if (microFeatures?.d12_sessionVolatility?.isAuction) hardBlockers.push('ATC_OR_AUCTION_NEW_ENTRY_BLOCKED');

    if (hardBlockers.length > 0) {
      this.funnel.recordEvaluation({
        sessionDate: dateStr,
        playbook: 'GLOBAL',
        side: 'NONE',
        regime: regime?.activeRegime || 'UNKNOWN',
        asOfMs,
        reachedStage: 'RAW_CANDIDATE',
        grade: GRADES.F,
        firstBlocker: hardBlockers[0],
        allBlockers: hardBlockers,
        modelVersion: MODEL_VERSION,
      });
      return {
        decisionId,
        asOfMs,
        instrumentId,
        action: 'WAIT',
        selectedCandidate: null,
        grade: GRADES.F,
        approvedQty: 0,
        executionMode,
        hardSafetyBlocked: true,
        reasonCodes: hardBlockers,
        evaluatedCandidates: [],
      };
    }

    // ─── CLASS 2: MULTI-PLAYBOOK PARALLEL OR CANDIDATE GENERATION ───
    const rawCandidates = Array.isArray(candidateOverrides) && candidateOverrides.length > 0
      ? candidateOverrides
      : this._generateParallelCandidates({ price, radar, regime, pricePath });

    if (rawCandidates.length === 0) {
      this.funnel.registerSession(dateStr, 'NORMAL');
      return {
        decisionId,
        asOfMs,
        instrumentId,
        action: 'WAIT',
        selectedCandidate: null,
        grade: GRADES.D,
        approvedQty: 0,
        executionMode,
        hardSafetyBlocked: false,
        reasonCodes: ['NO_ELIGIBLE_PLAYBOOK_CANDIDATE'],
        evaluatedCandidates: [],
      };
    }

    const evaluatedCandidates = [];

    for (const cand of rawCandidates) {
      const side = String(cand.side).toUpperCase();
      const pb = String(cand.playbook).toUpperCase();
      const entryPrice = Number(cand.entryPrice ?? price);
      const stopPrice = Number(cand.stopPrice);
      const targetPrice = Number(cand.targetPrice);
      const zoneId = cand.structureZoneId || 'GEN';

      // Playbook eligibility check (scoped to this playbook only!)
      const isValidGeom = Number.isFinite(entryPrice) && Number.isFinite(stopPrice) && Number.isFinite(targetPrice) &&
        (side === 'LONG' ? (stopPrice < entryPrice && targetPrice > entryPrice) : (stopPrice > entryPrice && targetPrice < entryPrice));
      if (!isValidGeom) {
        this.funnel.recordEvaluation({
          sessionDate: dateStr, playbook: pb, side, structureZoneId: zoneId,
          regime: regime?.activeRegime || 'UNKNOWN', asOfMs,
          reachedStage: 'HARD_SAFETY_PASSED', grade: GRADES.D,
          firstBlocker: 'INVALID_PLAYBOOK_GEOMETRY', allBlockers: ['INVALID_PLAYBOOK_GEOMETRY'],
        });
        continue;
      }

      // Class 3: Grouped Independent Soft Scoring (TC82, TC83, TC85)
      const scoring = scoreIndependentEvidenceGroups({
        side,
        playbook: pb,
        microFeatures,
        softIndicators,
        radar,
        optionalFeedsMissing,
      });

      // Net EV estimation in points after fees + slippage (TC90!)
      const stopPts = Math.abs(entryPrice - stopPrice);
      const rewardPts = Math.abs(targetPrice - entryPrice);
      const pWinProxy = Number.isFinite(cand.pWinOverride)
        ? cand.pWinOverride
        : Math.max(0.20, Math.min(0.70, 0.28 + (scoring.totalScore / 100) * 0.36));
      const stressedStopPts = stopPts + this.adverseSlippagePts;
      const expectedNetPts = Number(((pWinProxy * rewardPts) - ((1 - pWinProxy) * stressedStopPts) - this.feeTaxPts).toFixed(3));

      if (expectedNetPts <= 0) {
        this.funnel.recordEvaluation({
          sessionDate: dateStr, playbook: pb, side, structureZoneId: zoneId,
          regime: regime?.activeRegime || 'UNKNOWN', asOfMs,
          reachedStage: 'PLAYBOOK_ELIGIBLE', grade: GRADES.D,
          firstBlocker: 'NEGATIVE_OR_ZERO_NET_EV', allBlockers: ['NEGATIVE_OR_ZERO_NET_EV'],
        });
        evaluatedCandidates.push({
          ...cand, side, playbook: pb, scoring, expectedNetPts, grade: GRADES.D,
          allowed: false, approvedQty: 0, reasonCodes: ['NEGATIVE_OR_ZERO_NET_EV'],
        });
        continue;
      }

      // Independent Trap Veto challenge (TC93: non-critical warning doesn't blindly veto!)
      const vetoRes = this.trapVeto.challenge({
        decisionId: `${decisionId}_${pb}`,
        candidate: { side, playbook: pb, entryPrice, stopPrice, targetPrice },
        radar,
        microFeatures,
        asOfMs,
      });

      if (!vetoRes.allowed) {
        this.funnel.recordEvaluation({
          sessionDate: dateStr, playbook: pb, side, structureZoneId: zoneId,
          regime: regime?.activeRegime || 'UNKNOWN', asOfMs,
          reachedStage: 'SOFT_SCORING_PASSED', grade: GRADES.C,
          firstBlocker: vetoRes.reasonCodes[0] || 'TRAP_VETO', allBlockers: vetoRes.reasonCodes,
        });
        evaluatedCandidates.push({
          ...cand, side, playbook: pb, scoring, expectedNetPts, grade: GRADES.C,
          allowed: false, approvedQty: 0, veto: vetoRes, reasonCodes: vetoRes.reasonCodes,
        });
        continue;
      }

      // Grade assignment (S / A / B / C)
      let grade = GRADES.C;
      if (scoring.totalScore >= 82 && expectedNetPts >= 1.8 && optionalFeedsMissing.length === 0) {
        grade = GRADES.S;
      } else if (scoring.totalScore >= 68 && expectedNetPts >= 1.0) {
        grade = GRADES.A;
      } else if (scoring.totalScore >= 55 && expectedNetPts >= 0.4) {
        grade = GRADES.B;
      }

      if (grade === GRADES.C) {
        this.funnel.recordEvaluation({
          sessionDate: dateStr, playbook: pb, side, structureZoneId: zoneId,
          regime: regime?.activeRegime || 'UNKNOWN', asOfMs,
          reachedStage: 'TRAP_VETO_PASSED', grade: GRADES.C,
          firstBlocker: 'SHADOW_ONLY_GRADE_C', allBlockers: ['SHADOW_ONLY_GRADE_C'],
        });
        evaluatedCandidates.push({
          ...cand, side, playbook: pb, scoring, expectedNetPts, grade,
          allowed: false, shadowEligible: true, approvedQty: 0, veto: vetoRes,
          reasonCodes: ['SHADOW_ONLY_GRADE_C'],
        });
        continue;
      }

      // Independent Risk Commander Dynamic Sizing (TC77, TC94, TC95)
      const sizing = this.computeDynamicSize({
        entryPrice,
        stopPrice,
        availableRiskBudgetVnd: hardSafety.availableRiskBudgetVnd,
        maxExposureContracts: hardSafety.maxExposureContracts ?? this.maxContracts,
        grade,
      });

      if (sizing.qty < 1) {
        this.funnel.recordEvaluation({
          sessionDate: dateStr, playbook: pb, side, structureZoneId: zoneId,
          regime: regime?.activeRegime || 'UNKNOWN', asOfMs,
          reachedStage: 'TRAP_VETO_PASSED', grade: GRADES.C,
          firstBlocker: sizing.reasonCode, allBlockers: [sizing.reasonCode],
        });
        evaluatedCandidates.push({
          ...cand, side, playbook: pb, scoring, expectedNetPts, grade,
          allowed: false, shadowEligible: true, approvedQty: 0, sizing, veto: vetoRes,
          reasonCodes: [sizing.reasonCode],
        });
        continue;
      }

      this.funnel.recordEvaluation({
        sessionDate: dateStr, playbook: pb, side, structureZoneId: zoneId,
        regime: regime?.activeRegime || 'UNKNOWN', asOfMs,
        reachedStage: 'APPROVED', grade,
        firstBlocker: null, allBlockers: [],
      });

      evaluatedCandidates.push({
        ...cand,
        side,
        playbook: pb,
        entryPrice,
        stopPrice,
        targetPrice,
        scoring,
        expectedNetPts,
        grade,
        allowed: true,
        approvedQty: sizing.qty,
        sizing,
        veto: vetoRes,
        reasonCodes: ['APPROVED'],
      });
    }

    // Rank approved candidates by expectedNetPts * score (compare vs WAIT!)
    const approved = evaluatedCandidates
      .filter(c => c.allowed && c.approvedQty >= 1)
      .sort((a, b) => (b.expectedNetPts * b.scoring.totalScore) - (a.expectedNetPts * a.scoring.totalScore));

    if (approved.length === 0) {
      return {
        decisionId,
        asOfMs,
        instrumentId,
        action: 'WAIT',
        selectedCandidate: null,
        grade: evaluatedCandidates.some(c => c.shadowEligible) ? GRADES.C : GRADES.D,
        approvedQty: 0,
        executionMode,
        hardSafetyBlocked: false,
        reasonCodes: evaluatedCandidates.flatMap(c => c.reasonCodes).slice(0, 5),
        evaluatedCandidates,
      };
    }

    const winner = approved[0];
    return {
      decisionId,
      asOfMs,
      instrumentId,
      action: winner.side,
      selectedCandidate: winner,
      grade: winner.grade,
      approvedQty: winner.approvedQty,
      executionMode,
      hardSafetyBlocked: false,
      reasonCodes: ['APPROVED_BEST_NET_EV'],
      evaluatedCandidates,
    };
  }

  _generateParallelCandidates({ price, radar, regime, pricePath }) {
    const out = [];
    if (!Number.isFinite(price) || price <= 0) return out;

    // 1. SWEEP_RECLAIM candidate from Radar
    if (radar?.upperState === 'RECLAIM') {
      out.push({
        side: 'SHORT',
        playbook: 'SWEEP_RECLAIM',
        entryPrice: price,
        stopPrice: Number((price + 3.5).toFixed(1)),
        targetPrice: Number((price - 8.5).toFixed(1)),
        structureZoneId: radar.barriers?.nearestUpper?.id || 'UPPER',
      });
    }
    if (radar?.lowerState === 'RECLAIM') {
      out.push({
        side: 'LONG',
        playbook: 'SWEEP_RECLAIM',
        entryPrice: price,
        stopPrice: Number((price - 3.5).toFixed(1)),
        targetPrice: Number((price + 8.5).toFixed(1)),
        structureZoneId: radar.barriers?.nearestLower?.id || 'LOWER',
      });
    }

    // 2. BREAKOUT_CONTINUATION / TREND_PULLBACK candidate from Trend Regime or Radar Acceptance (TC84!)
    if (regime?.activeRegime === 'R01_BIG_TREND_LONG' || radar?.upperState === 'ACCEPTANCE') {
      out.push({
        side: 'LONG',
        playbook: radar?.upperState === 'ACCEPTANCE' ? 'BREAKOUT_CONTINUATION' : 'TREND_PULLBACK',
        entryPrice: price,
        stopPrice: Number((price - 4.0).toFixed(1)),
        targetPrice: Number((price + 10.0).toFixed(1)),
        structureZoneId: radar?.barriers?.nearestUpper?.id || 'TREND_UP',
      });
    }
    if (regime?.activeRegime === 'R02_BIG_TREND_SHORT' || radar?.lowerState === 'ACCEPTANCE') {
      out.push({
        side: 'SHORT',
        playbook: radar?.lowerState === 'ACCEPTANCE' ? 'BREAKOUT_CONTINUATION' : 'TREND_PULLBACK',
        entryPrice: price,
        stopPrice: Number((price + 4.0).toFixed(1)),
        targetPrice: Number((price - 10.0).toFixed(1)),
        structureZoneId: radar?.barriers?.nearestLower?.id || 'TREND_DN',
      });
    }

    // 3. RANGE_REVERSION candidate in Healthy Sideway near edges
    if (regime?.activeRegime === 'R05_HEALTHY_SIDEWAY' && radar?.barriers?.rangePos !== null) {
      if (radar.barriers.rangePos <= 0.25 && radar.barriers.nearestUpper) {
        out.push({
          side: 'LONG',
          playbook: 'RANGE_REVERSION',
          entryPrice: price,
          stopPrice: Number((price - 3.5).toFixed(1)),
          targetPrice: Number((radar.barriers.nearestUpper.center - 0.5).toFixed(1)),
          structureZoneId: radar.barriers.nearestLower?.id || 'RANGE_LOW',
        });
      } else if (radar.barriers.rangePos >= 0.75 && radar.barriers.nearestLower) {
        out.push({
          side: 'SHORT',
          playbook: 'RANGE_REVERSION',
          entryPrice: price,
          stopPrice: Number((price + 3.5).toFixed(1)),
          targetPrice: Number((radar.barriers.nearestLower.center + 0.5).toFixed(1)),
          structureZoneId: radar.barriers.nearestUpper?.id || 'RANGE_HIGH',
        });
      }
    }

    return out;
  }
}

module.exports = {
  V13DecisionCouncil,
  GRADES,
  PLAYBOOKS,
  scoreIndependentEvidenceGroups,
  MODEL_VERSION,
};
