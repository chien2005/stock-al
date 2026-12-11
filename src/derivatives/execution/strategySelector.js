/**
 * ╔═══════════════════════════════════════════════════════════════════╗
 * ║  🎯 VN30F V11.2 — Adaptive Strategy Selector (Section 15.5)       ║
 * ╠═══════════════════════════════════════════════════════════════════╣
 * ║  Ranks ONLY pre-approved playbooks for current environment &      ║
 * ║  behavior episode. Never calls broker, never widens risk,         ║
 * ║  labels uncalibrated scores explicitly as HEURISTIC (prob=null).  ║
 * ╚═══════════════════════════════════════════════════════════════════╝
 */

const APPROVED_PLAYBOOKS = Object.freeze({
  SWEEP_RECLAIM: { id: 'SWEEP_RECLAIM', defaultExitPolicy: 'STRUCTURE', entryModes: ['WAIT_RECLAIM', 'BOUNDED_LIMIT'] },
  TREND_PULLBACK: { id: 'TREND_PULLBACK', defaultExitPolicy: 'TREND_RUNNER', entryModes: ['WAIT_RETEST', 'BOUNDED_LIMIT'] },
  BREAKOUT_CONTINUATION: { id: 'BREAKOUT_CONTINUATION', defaultExitPolicy: 'TREND_RUNNER', entryModes: ['CONTINUATION', 'ENTER_NOW'] },
  RANGE_FADE: { id: 'RANGE_FADE', defaultExitPolicy: 'RANGE_EXIT', entryModes: ['WAIT_RECLAIM', 'BOUNDED_LIMIT'] },
  NO_TRADE: { id: 'NO_TRADE', defaultExitPolicy: 'NONE', entryModes: ['NO_TRADE'] },
});

class StrategySelector {
  constructor(options = {}) {
    this.knowledgeStore = options.knowledgeStore || null;
    this.enableLearningOverlay = Boolean(options.enableLearningOverlay);
    this.maxOverlayScoreDelta = options.maxOverlayScoreDelta ?? 8; // Bounded adaptation cap (L32)
  }

  /**
   * Ranks approved playbooks for the current causal environment & setup context (L01, L02, L04, L05, L11, L15, L16).
   */
  selectPlaybook({
    environment,
    behaviorEpisode = null,
    roomToBarrierPts = null,
    requiredStopPts = null,
    isChasingExtension = false,
    dataQuality = null,
    riskBudgetAvailable = true,
    isReentry = false,
    reclaimConfirmed = false,
    observedAt = Date.now(),
  } = {}) {
    // Hard P0 safety vetoes always take precedence -> NO_TRADE
    if (
      !riskBudgetAvailable ||
      !environment ||
      environment.compositeRegime === 'SHOCK' ||
      environment.volatility === 'SHOCK' ||
      (dataQuality && dataQuality.isTradable === false)
    ) {
      return {
        selectedPlaybook: 'NO_TRADE',
        entryAction: 'NO_TRADE',
        exitPolicy: 'NONE',
        scoreType: 'HEURISTIC',
        calibratedProbability: null,
        rankedCandidates: [{ playbook: 'NO_TRADE', score: 100, reason: 'P0_SAFETY_OR_SHOCK_VETO' }],
        reasonCodes: [
          !riskBudgetAvailable ? 'RISK_BUDGET_EXHAUSTED' : null,
          environment?.volatility === 'SHOCK' ? 'VOLATILITY_SHOCK' : null,
          dataQuality?.isTradable === false ? 'DATA_QUALITY_VETO' : null,
        ].filter(Boolean),
        observedAt,
      };
    }

    // Re-entry gate (L15 / L16): requires fresh confirmed reclaim + room + not chasing
    if (isReentry) {
      if (!reclaimConfirmed) {
        return this._noTrade('REENTRY_WAIT_RECLAIM', observedAt);
      }
      if (isChasingExtension || (Number.isFinite(roomToBarrierPts) && roomToBarrierPts < 3.0)) {
        return this._noTrade('REENTRY_INSUFFICIENT_ROOM_OR_CHASE', observedAt);
      }
    }

    // Room vs stop geometry check
    if (
      Number.isFinite(roomToBarrierPts) &&
      Number.isFinite(requiredStopPts) &&
      requiredStopPts > 0 &&
      (roomToBarrierPts < 2.5 || (roomToBarrierPts / requiredStopPts) < 0.8)
    ) {
      return this._noTrade('INSUFFICIENT_ROOM_TO_BARRIER', observedAt);
    }

    const candidates = [];
    const pat = behaviorEpisode?.patternCode || null;
    const regime = environment.compositeRegime;

    // 1. L01: Low-liq two-sided sweep / chop -> RANGE_FADE or WAIT; NEVER chase breakout!
    if (pat === 'B01' || regime === 'LOW_LIQ_CHOP' || regime === 'RANGE') {
      candidates.push({
        playbook: 'RANGE_FADE',
        entryAction: reclaimConfirmed ? 'BOUNDED_LIMIT' : 'WAIT_RECLAIM',
        exitPolicy: 'RANGE_EXIT',
        baseScore: 72,
        reason: 'LOW_LIQ_CHOP_RANGE_BOUNDARY_ONLY',
      });
      candidates.push({
        playbook: 'NO_TRADE',
        entryAction: 'NO_TRADE',
        exitPolicy: 'NONE',
        baseScore: isChasingExtension ? 85 : 55,
        reason: isChasingExtension ? 'VETO_BREAKOUT_CHASE_IN_CHOP' : 'OPTIONAL_STAND_ASIDE',
      });
    }
    // 2. L02: Low-liq persistent directional trend (B07) -> continuation/pullback allowed, NOT assumed RANGE!
    else if (pat === 'B07' || regime === 'THIN_LIQ_TREND_UP' || regime === 'THIN_LIQ_TREND_DOWN') {
      candidates.push({
        playbook: isChasingExtension ? 'TREND_PULLBACK' : 'BREAKOUT_CONTINUATION',
        entryAction: isChasingExtension ? 'WAIT_RETEST' : 'CONTINUATION',
        exitPolicy: 'STRUCTURE',
        baseScore: isChasingExtension ? 74 : 76,
        reason: 'THIN_LIQ_PERSISTENT_DIRECTIONAL_ACCEPTANCE',
      });
    }
    // 3. L04 / B04 / B05 / B06: Big trend or steady participation trend -> TREND_PULLBACK / CONTINUATION (TREND_RUNNER)
    else if (pat === 'B04' || pat === 'B05' || pat === 'B06' || regime === 'TREND_UP' || regime === 'TREND_DOWN') {
      candidates.push({
        playbook: 'TREND_PULLBACK',
        entryAction: 'WAIT_RETEST',
        exitPolicy: 'TREND_RUNNER',
        baseScore: 78,
        reason: pat === 'B06' ? 'STEADY_PARTICIPATION_TREND' : 'PERSISTENT_TREND_PULLBACK',
      });
      if (!isChasingExtension) {
        candidates.push({
          playbook: 'BREAKOUT_CONTINUATION',
          entryAction: 'CONTINUATION',
          exitPolicy: 'TREND_RUNNER',
          baseScore: pat === 'B09' ? 82 : 74,
          reason: 'ACCEPTED_TREND_CONTINUATION',
        });
      }
    }
    // 4. L11 / B09: Breakout acceptance without retest -> separate continuation branch if not chasing, else WAIT
    else if (pat === 'B09') {
      if (isChasingExtension) {
        return this._noTrade('BREAKOUT_ALREADY_EXTENDED_NO_CHASE', observedAt);
      }
      candidates.push({
        playbook: 'BREAKOUT_CONTINUATION',
        entryAction: 'CONTINUATION',
        exitPolicy: 'TREND_RUNNER',
        baseScore: 76,
        reason: 'BREAKOUT_ACCEPTANCE_NO_RETEST_VALID_ROOM',
      });
    }
    // 5. L05 / B08: Volume burst + low progress at barrier -> absorption candidate, NO blind auto-reverse!
    else if (pat === 'B08') {
      return this._noTrade('ABSORPTION_CANDIDATE_WAIT_INDEPENDENT_TRIGGER', observedAt);
    }
    // 6. B02: One-sided sweep/reclaim
    else if (pat === 'B02') {
      candidates.push({
        playbook: 'SWEEP_RECLAIM',
        entryAction: behaviorEpisode?.state === 'CONFIRMED' ? 'BOUNDED_LIMIT' : 'WAIT_RECLAIM',
        exitPolicy: 'STRUCTURE',
        baseScore: behaviorEpisode?.state === 'CONFIRMED' ? 77 : 58,
        reason: behaviorEpisode?.state === 'CONFIRMED' ? 'SWEEP_RECLAIM_CONFIRMED' : 'SWEEP_CANDIDATE_WAIT_RECLAIM',
      });
    } else {
      return this._noTrade('ENVIRONMENT_UNKNOWN_OR_TRANSITION', observedAt);
    }

    // Apply optional bounded LearningOverlay from KnowledgeStore (L32: capped delta, never breaks safety)
    const ranked = candidates.map(c => {
      let overlayDelta = 0;
      let knowledgeRef = null;
      if (this.enableLearningOverlay && this.knowledgeStore && c.playbook !== 'NO_TRADE') {
        const overlay = this.knowledgeStore.getBoundedOverlay({
          environmentBucket: regime,
          behaviorPattern: pat || 'NONE',
          setupFamily: c.playbook,
          asOfTs: observedAt,
          maxScoreDelta: this.maxOverlayScoreDelta,
        });
        overlayDelta = overlay.scoreDelta;
        knowledgeRef = overlay.knowledgeVersion;
      }
      return {
        ...c,
        overlayDelta,
        knowledgeRef,
        score: Number((c.baseScore + overlayDelta).toFixed(2)),
      };
    }).sort((a, b) => b.score - a.score);

    const top = ranked[0];
    return {
      selectedPlaybook: top.playbook,
      entryAction: top.entryAction,
      exitPolicy: top.exitPolicy,
      score: top.score,
      scoreType: 'HEURISTIC',
      calibratedProbability: null,
      knowledgeRef: top.knowledgeRef || null,
      rankedCandidates: ranked,
      reasonCodes: [top.reason],
      observedAt,
    };
  }

  _noTrade(reasonCode, observedAt) {
    return {
      selectedPlaybook: 'NO_TRADE',
      entryAction: 'NO_TRADE',
      exitPolicy: 'NONE',
      score: 0,
      scoreType: 'HEURISTIC',
      calibratedProbability: null,
      rankedCandidates: [{ playbook: 'NO_TRADE', score: 100, reason: reasonCode }],
      reasonCodes: [reasonCode],
      observedAt,
    };
  }
}

module.exports = {
  StrategySelector,
  APPROVED_PLAYBOOKS,
};
