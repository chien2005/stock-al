/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   📡 VN30F V13 (Phase 3) — Predictive Liquidity Radar                 ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  State machine: Observe -> Approach -> Breach ->                      ║
 * ║                 (Reclaim | Acceptance | Uncertain) -> Candidate       ║
 * ║  • Distinguishes BEFORE (hazard lead time), DURING (breach), &        ║
 * ║    AFTER (reclaim vs acceptance)                                      ║
 * ║  • Covers TC01 (bull trap), TC02 (bear trap), TC03/TC04 (2-way sweep),║
 * ║    TC05 (repeated whipsaw)                                            ║
 * ║  • All uncalibrated scores explicitly labeled HEURISTIC_SCORE         ║
 * ║    (calibratedProbability: null)                                      ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const RADAR_STATES = Object.freeze({
  OBSERVE: 'OBSERVE',
  APPROACH: 'APPROACH',
  BREACH: 'BREACH',
  RECLAIM: 'RECLAIM',
  ACCEPTANCE: 'ACCEPTANCE',
  UNCERTAIN: 'UNCERTAIN',
  CANDIDATE: 'CANDIDATE',
});

const MODEL_VERSION = 'v13.3-radar-heuristic';

function clampScore(val) {
  return Math.max(0, Math.min(100, Math.round(val)));
}

class PredictiveLiquidityRadar {
  constructor(options = {}) {
    this.approachDistancePts = options.approachDistancePts ?? 2.2;
    this.reclaimBufferPts = options.reclaimBufferPts ?? 0.5;
    this.acceptanceSustainedMs = options.acceptanceSustainedMs ?? 120000; // 2m sustained beyond zone
    this.acceptanceDistancePts = options.acceptanceDistancePts ?? 1.8;
    this.sweepMemoryWindowMs = options.sweepMemoryWindowMs ?? (90 * 60 * 1000); // 90m window
    this.horizonSec = options.horizonSec ?? 900;

    this.upperTracker = { state: RADAR_STATES.OBSERVE, zone: null, breachTs: null, extremePrice: null, beforeWarningTs: null };
    this.lowerTracker = { state: RADAR_STATES.OBSERVE, zone: null, breachTs: null, extremePrice: null, beforeWarningTs: null };
    this.recentSweeps = []; // [{ side: 'UPPER'|'LOWER', zoneId, breachTs, reclaimTs, extremePrice, leadTimeMs }]
  }

  reset() {
    this.upperTracker = { state: RADAR_STATES.OBSERVE, zone: null, breachTs: null, extremePrice: null, beforeWarningTs: null };
    this.lowerTracker = { state: RADAR_STATES.OBSERVE, zone: null, breachTs: null, extremePrice: null, beforeWarningTs: null };
    this.recentSweeps = [];
  }

  _updateSideTracker(tracker, side, price, zone, microFeatures, asOfMs) {
    if (!zone) {
      tracker.state = RADAR_STATES.OBSERVE;
      tracker.zone = null;
      return { phase: 'BEFORE', state: tracker.state, event: null };
    }

    const isUpper = side === 'UPPER';
    const boundary = isUpper ? zone.high : zone.low;
    const reclaimLevel = isUpper ? (zone.center - this.reclaimBufferPts) : (zone.center + this.reclaimBufferPts);
    const distToBoundary = isUpper ? (boundary - price) : (price - boundary);
    const breachedNow = isUpper ? (price > boundary) : (price < boundary);
    const reclaimedNow = isUpper ? (price <= reclaimLevel) : (price >= reclaimLevel);

    // Track if active breach is still on the same zone or a new approach started
    if (tracker.state === RADAR_STATES.OBSERVE || tracker.state === RADAR_STATES.RECLAIM || tracker.state === RADAR_STATES.ACCEPTANCE) {
      if (breachedNow) {
        tracker.state = RADAR_STATES.BREACH;
        tracker.zone = zone;
        tracker.breachTs = asOfMs;
        tracker.extremePrice = price;
        return { phase: 'DURING', state: RADAR_STATES.BREACH, event: `${side}_BREACH_STARTED` };
      }
      if (distToBoundary >= 0 && distToBoundary <= this.approachDistancePts) {
        tracker.state = RADAR_STATES.APPROACH;
        tracker.zone = zone;
        return { phase: 'BEFORE', state: RADAR_STATES.APPROACH, event: `${side}_ZONE_APPROACH` };
      }
      tracker.state = RADAR_STATES.OBSERVE;
      tracker.zone = zone;
      return { phase: 'BEFORE', state: RADAR_STATES.OBSERVE, event: null };
    }

    if (tracker.state === RADAR_STATES.APPROACH) {
      if (breachedNow) {
        tracker.state = RADAR_STATES.BREACH;
        tracker.zone = zone;
        tracker.breachTs = asOfMs;
        tracker.extremePrice = price;
        return { phase: 'DURING', state: RADAR_STATES.BREACH, event: `${side}_BREACH_STARTED` };
      }
      if (distToBoundary > this.approachDistancePts + 1.0) {
        tracker.state = RADAR_STATES.OBSERVE;
        tracker.beforeWarningTs = null;
        return { phase: 'BEFORE', state: RADAR_STATES.OBSERVE, event: `${side}_APPROACH_RETREAT` };
      }
      return { phase: 'BEFORE', state: RADAR_STATES.APPROACH, event: null };
    }

    if (tracker.state === RADAR_STATES.BREACH) {
      // Update extreme excursion during breach
      tracker.extremePrice = isUpper
        ? Math.max(tracker.extremePrice ?? price, price)
        : Math.min(tracker.extremePrice ?? price, price);

      const activeZone = tracker.zone || zone;
      const activeBoundary = isUpper ? activeZone.high : activeZone.low;
      const activeReclaimLevel = isUpper ? (activeZone.center - this.reclaimBufferPts) : (activeZone.center + this.reclaimBufferPts);
      const isReclaimed = isUpper ? (price <= activeReclaimLevel) : (price >= activeReclaimLevel);
      const beyondDist = isUpper ? (price - activeBoundary) : (activeBoundary - price);
      const breachDuration = asOfMs - (tracker.breachTs || asOfMs);

      if (isReclaimed) {
        tracker.state = RADAR_STATES.RECLAIM;
        const leadTimeMs = tracker.beforeWarningTs ? Math.max(0, (tracker.breachTs || asOfMs) - tracker.beforeWarningTs) : null;
        this.recentSweeps.push({
          side,
          zoneId: activeZone.id,
          breachTs: tracker.breachTs,
          reclaimTs: asOfMs,
          extremePrice: tracker.extremePrice,
          leadTimeMs,
        });
        tracker.beforeWarningTs = null;
        return { phase: 'AFTER', state: RADAR_STATES.RECLAIM, event: `${side}_SWEEP_RECLAIMED` };
      }

      if (beyondDist >= this.acceptanceDistancePts && breachDuration >= this.acceptanceSustainedMs) {
        tracker.state = RADAR_STATES.ACCEPTANCE;
        tracker.beforeWarningTs = null;
        return { phase: 'AFTER', state: RADAR_STATES.ACCEPTANCE, event: `${side}_BREAKOUT_ACCEPTED` };
      }

      return { phase: 'DURING', state: RADAR_STATES.BREACH, event: `${side}_BREACH_IN_PROGRESS` };
    }

    return { phase: 'BEFORE', state: tracker.state, event: null };
  }

  /**
   * Evaluates current predictive liquidity hazards & sweep states strictly causally as of `asOfMs`.
   */
  evaluate({
    price,
    asOfMs = Date.now(),
    liquidityMap = null,
    microFeatures = null,
    dataConfidence = 100,
  } = {}) {
    if (!Number.isFinite(price) || price <= 0) {
      return { valid: false, reasonCode: 'INVALID_PRICE' };
    }

    // Prune sweeps outside rolling window
    const sweepCutoff = asOfMs - this.sweepMemoryWindowMs;
    this.recentSweeps = this.recentSweeps.filter(s => s.reclaimTs >= sweepCutoff);

    const barriers = liquidityMap
      ? liquidityMap.getNearestBarriers(price, asOfMs)
      : { nearestUpper: null, nearestLower: null, distToUpper: null, distToLower: null, rangePos: null };

    // Keep pinned zone if currently mid-breach
    const evalUpperZone = this.upperTracker.state === RADAR_STATES.BREACH && this.upperTracker.zone
      ? this.upperTracker.zone
      : barriers.nearestUpper;
    const evalLowerZone = this.lowerTracker.state === RADAR_STATES.BREACH && this.lowerTracker.zone
      ? this.lowerTracker.zone
      : barriers.nearestLower;

    const upperStep = this._updateSideTracker(this.upperTracker, 'UPPER', price, evalUpperZone, microFeatures, asOfMs);
    const lowerStep = this._updateSideTracker(this.lowerTracker, 'LOWER', price, evalLowerZone, microFeatures, asOfMs);

    const mf = microFeatures || {};
    const absCand = mf.d07_absorption?.candidate || 'NONE';
    const cvdDiv = mf.d05_cvd?.cvdDivergence || 'NONE';
    const basisDiv = mf.d10_basisSpread?.divergence || 'NONE';
    const qDyn = mf.d08_quoteDynamics || {};
    const vac = Boolean(mf.d06_liquidityVacuum?.detected);
    const conc = Boolean(mf.d09_breadthPillars?.concentrationFlag);
    const broad = Boolean(mf.d09_breadthPillars?.broadAgreement);
    const eff = mf.d12_sessionVolatility?.efficiencyRatio60s ?? null;
    const expiryWeek = Boolean(mf.d11_oiExpiry?.isExpiryWeek);

    // Compute BEFORE/DURING/AFTER heuristic risk scores (0–100, uncalibrated)
    const upperEvidence = [];
    let sweepRiskUp = 15;
    if (barriers.distToUpper !== null && barriers.distToUpper <= this.approachDistancePts) {
      sweepRiskUp += 25;
      upperEvidence.push(`NEAR_UPPER_ZONE_${barriers.distToUpper}PT`);
    }
    if (evalUpperZone?.type === 'EQUAL_HIGHS_CLUSTER') {
      sweepRiskUp += 15;
      upperEvidence.push('EQUAL_HIGHS_CLUSTER');
    }
    if (absCand === 'BUY_ABSORPTION_CANDIDATE') { sweepRiskUp += 20; upperEvidence.push('BUY_ABSORPTION_CANDIDATE'); }
    if (cvdDiv === 'BEARISH_CVD_DIVERGENCE') { sweepRiskUp += 15; upperEvidence.push('BEARISH_CVD_DIVERGENCE'); }
    if (basisDiv === 'F1_LEAD_BULLISH' && conc) { sweepRiskUp += 15; upperEvidence.push('F1_LEAD_WITH_PILLAR_CONCENTRATION'); }
    if (qDyn.bidWithdrawalCandidate) { sweepRiskUp += 10; upperEvidence.push('BID_WITHDRAWAL_CANDIDATE'); }
    if (expiryWeek) { sweepRiskUp += 8; upperEvidence.push('EXPIRY_WEEK_SWEEP_RISK'); }
    if (upperStep.state === RADAR_STATES.BREACH) { sweepRiskUp += 15; upperEvidence.push('UPPER_BREACH_ACTIVE'); }

    const lowerEvidence = [];
    let sweepRiskDown = 15;
    if (barriers.distToLower !== null && barriers.distToLower <= this.approachDistancePts) {
      sweepRiskDown += 25;
      lowerEvidence.push(`NEAR_LOWER_ZONE_${barriers.distToLower}PT`);
    }
    if (evalLowerZone?.type === 'EQUAL_LOWS_CLUSTER') {
      sweepRiskDown += 15;
      lowerEvidence.push('EQUAL_LOWS_CLUSTER');
    }
    if (absCand === 'SELL_ABSORPTION_CANDIDATE') { sweepRiskDown += 20; lowerEvidence.push('SELL_ABSORPTION_CANDIDATE'); }
    if (cvdDiv === 'BULLISH_CVD_DIVERGENCE') { sweepRiskDown += 15; lowerEvidence.push('BULLISH_CVD_DIVERGENCE'); }
    if (basisDiv === 'F1_LEAD_BEARISH' && conc) { sweepRiskDown += 15; lowerEvidence.push('F1_LEAD_BEARISH_WITH_CONCENTRATION'); }
    if (qDyn.askWithdrawalCandidate) { sweepRiskDown += 10; lowerEvidence.push('ASK_WITHDRAWAL_CANDIDATE'); }
    if (expiryWeek) { sweepRiskDown += 8; lowerEvidence.push('EXPIRY_WEEK_SWEEP_RISK'); }
    if (lowerStep.state === RADAR_STATES.BREACH) { sweepRiskDown += 15; lowerEvidence.push('LOWER_BREACH_ACTIVE'); }

    sweepRiskUp = clampScore(sweepRiskUp);
    sweepRiskDown = clampScore(sweepRiskDown);

    // Record BEFORE-breach warning timestamp to measure genuine lead time
    if (upperStep.phase === 'BEFORE' && sweepRiskUp >= 60 && !this.upperTracker.beforeWarningTs) {
      this.upperTracker.beforeWarningTs = asOfMs;
    }
    if (lowerStep.phase === 'BEFORE' && sweepRiskDown >= 60 && !this.lowerTracker.beforeWarningTs) {
      this.lowerTracker.beforeWarningTs = asOfMs;
    }

    const bullTrapRisk = clampScore(
      (upperStep.state === RADAR_STATES.RECLAIM ? 35 : 0) + sweepRiskUp * 0.7
    );
    const bearTrapRisk = clampScore(
      (lowerStep.state === RADAR_STATES.RECLAIM ? 35 : 0) + sweepRiskDown * 0.7
    );

    const breakoutStrength = clampScore(
      30 +
      (broad ? 25 : 0) +
      (eff !== null && eff >= 0.55 ? 20 : 0) +
      ((upperStep.state === RADAR_STATES.ACCEPTANCE || lowerStep.state === RADAR_STATES.ACCEPTANCE) ? 25 : 0) -
      (vac ? 20 : 0) -
      (conc ? 15 : 0)
    );

    const reversalStrength = clampScore(
      Math.max(
        upperStep.state === RADAR_STATES.RECLAIM ? bullTrapRisk : 20,
        lowerStep.state === RADAR_STATES.RECLAIM ? bearTrapRisk : 20
      )
    );

    const trendPersistence = clampScore(
      35 + (broad ? 20 : 0) + (eff !== null ? eff * 40 : 0) - (this.recentSweeps.length * 12)
    );
    const liquidityRisk = clampScore((vac ? 55 : 15) + (mf.d02_depthSpread?.spread > 0.5 ? 25 : 0));
    const executionRisk = clampScore(liquidityRisk * 0.7 + (mf.d12_sessionVolatility?.isWarmup ? 20 : 0));

    // Two-way sweep & repeated whipsaw detection (TC03, TC04, TC05)
    const upperSweeps = this.recentSweeps.filter(s => s.side === 'UPPER');
    const lowerSweeps = this.recentSweeps.filter(s => s.side === 'LOWER');
    const twoWaySweepDetected = upperSweeps.length >= 1 && lowerSweeps.length >= 1;
    const twoWayWhipsawCount = Math.min(upperSweeps.length, lowerSweeps.length);
    const repeatedWhipsaw = twoWayWhipsawCount >= 2 || this.recentSweeps.length >= 3;

    // Candidate action suggestion (always subject to TrapVeto & Risk Commander — never obligatory!)
    let suggestedAction = 'OBSERVE';
    let candidatePlaybook = null;
    if (repeatedWhipsaw) {
      suggestedAction = 'WAIT';
    } else if (upperStep.state === RADAR_STATES.RECLAIM) {
      suggestedAction = 'PROPOSE_SHORT';
      candidatePlaybook = 'SWEEP_RECLAIM';
    } else if (lowerStep.state === RADAR_STATES.RECLAIM) {
      suggestedAction = 'PROPOSE_LONG';
      candidatePlaybook = 'SWEEP_RECLAIM';
    } else if (upperStep.state === RADAR_STATES.ACCEPTANCE && breakoutStrength >= 60) {
      suggestedAction = 'PROPOSE_LONG';
      candidatePlaybook = 'BREAKOUT_CONTINUATION';
    } else if (lowerStep.state === RADAR_STATES.ACCEPTANCE && breakoutStrength >= 60) {
      suggestedAction = 'PROPOSE_SHORT';
      candidatePlaybook = 'BREAKOUT_CONTINUATION';
    }

    const wrapScore = (score, phase, evidence) => ({
      score,
      scoreType: 'HEURISTIC_SCORE',
      calibratedProbability: null, // Explicitly null until calibrated on out-of-sample data!
      horizonSec: this.horizonSec,
      phase,
      evidence,
      asOfMs,
      expiresAt: asOfMs + this.horizonSec * 1000,
      modelVersion: MODEL_VERSION,
    });

    return {
      valid: true,
      asOfMs,
      price,
      modelVersion: MODEL_VERSION,
      barriers,
      upperState: upperStep.state,
      upperPhase: upperStep.phase,
      upperEvent: upperStep.event,
      lowerState: lowerStep.state,
      lowerPhase: lowerStep.phase,
      lowerEvent: lowerStep.event,
      twoWaySweepDetected,
      twoWayWhipsawCount,
      repeatedWhipsaw,
      recentSweeps: this.recentSweeps.slice(),
      suggestedAction,
      candidatePlaybook,
      scores: {
        SweepRiskUp: wrapScore(sweepRiskUp, upperStep.phase, upperEvidence),
        SweepRiskDown: wrapScore(sweepRiskDown, lowerStep.phase, lowerEvidence),
        BullTrapRisk: wrapScore(bullTrapRisk, upperStep.phase, upperEvidence),
        BearTrapRisk: wrapScore(bearTrapRisk, lowerStep.phase, lowerEvidence),
        BreakoutStrength: wrapScore(breakoutStrength, 'DURING', []),
        ReversalStrength: wrapScore(reversalStrength, 'AFTER', []),
        TrendPersistence: wrapScore(trendPersistence, 'DURING', []),
        LiquidityRisk: wrapScore(liquidityRisk, 'BEFORE', vac ? ['LIQUIDITY_VACUUM_RISK'] : []),
        ExecutionRisk: wrapScore(executionRisk, 'BEFORE', []),
        DataConfidence: wrapScore(clampScore(dataConfidence), 'BEFORE', []),
      },
    };
  }
}

module.exports = {
  PredictiveLiquidityRadar,
  RADAR_STATES,
  MODEL_VERSION,
};
