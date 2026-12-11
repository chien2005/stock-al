/**
 * ╔═══════════════════════════════════════════════════════════════════╗
 * ║  🧠 VN30F V11.2 — Behavior Episode Tracker (Section 15.4)         ║
 * ╠═══════════════════════════════════════════════════════════════════╣
 * ║  Causal lifecycle: WATCH -> CANDIDATE -> CONFIRMED/FAILED/EXPIRED ║
 * ║  -> OUTCOME_MATURED. Taxonomy B01–B15 strictly from observable    ║
 * ║  evidence (never claims "market maker intent" or hindsight).      ║
 * ╚═══════════════════════════════════════════════════════════════════╝
 */

const EPISODE_STATES = Object.freeze({
  WATCH: 'WATCH',
  CANDIDATE: 'CANDIDATE',
  CONFIRMED: 'CONFIRMED',
  FAILED: 'FAILED',
  EXPIRED: 'EXPIRED',
  OUTCOME_MATURED: 'OUTCOME_MATURED',
});

const BEHAVIOR_TAXONOMY = Object.freeze({
  B01: 'LOW_LIQ_TWO_SIDED_SWEEP',
  B02: 'ONE_SIDED_SWEEP_RECLAIM',
  B03: 'FAILED_IMPULSE',
  B04: 'BIG_TREND_UP',
  B05: 'BIG_TREND_DOWN',
  B06: 'STEADY_PARTICIPATION_TREND',
  B07: 'THIN_LIQ_DIRECTIONAL_DRIFT',
  B08: 'EFFORT_WITHOUT_RESULT',
  B09: 'BREAKOUT_ACCEPTANCE_NO_RETEST',
  B10: 'FAILED_BREAKOUT_TO_OTHER_SIDE',
  B15: 'UNKNOWN_OR_CONFLICTING',
});

class BehaviorEpisodeTracker {
  constructor(options = {}) {
    this.clock = options.clock || { now: () => Date.now() };
    this.episodes = new Map(); // episodeId -> BehaviorEpisode
    this.seq = 0;
  }

  _nextId(code, ts) {
    this.seq += 1;
    return `EP_${code}_${this.seq}_${ts}`;
  }

  /**
   * Tracks zone breach / sweep / reclaim / acceptance causally (L01, L05, L09, L10, L11).
   * - Wick piercing zone WITHOUT reclaim -> CANDIDATE (SWEEP_CANDIDATE), NEVER CONFIRMED! (L09)
   * - Reclaim failure + acceptance outside zone -> FAILED (INVALIDATED) (L10)
   * - Breakout acceptance continuing without retest -> B09 CONFIRMED (L11)
   */
  observeZoneInteraction({
    zoneId,
    zoneLo,
    zoneHi,
    zoneSide, // 'SUPPORT' | 'RESISTANCE'
    bar,      // { open, high, low, close, volume }
    relativeVolume = null,
    consecutiveClosesOutside = 0,
    reclaimedInside = false,
    retestHeld = false,
    observedAt = null,
  } = {}) {
    const ts = Number.isFinite(observedAt) ? observedAt : this.clock.now();
    const isSupport = zoneSide === 'SUPPORT';
    const piercedOutside = isSupport
      ? (Number.isFinite(bar?.low) && bar.low < zoneLo)
      : (Number.isFinite(bar?.high) && bar.high > zoneHi);
    const closedOutside = isSupport
      ? (Number.isFinite(bar?.close) && bar.close < zoneLo)
      : (Number.isFinite(bar?.close) && bar.close > zoneHi);
    const closedBackInside = isSupport
      ? (Number.isFinite(bar?.close) && bar.close >= zoneLo)
      : (Number.isFinite(bar?.close) && bar.close <= zoneHi);

    const existingKey = `ZONE_${zoneId}_${zoneSide}`;
    let ep = this.episodes.get(existingKey) || null;

    // Case 1: Acceptance outside zone (2+ closes outside or strong close outside after failed reclaim) -> L10 / L11
    if (closedOutside && consecutiveClosesOutside >= 2) {
      if (ep && ep.patternCode === 'B02' && ep.state !== EPISODE_STATES.FAILED) {
        // L10: Previously a sweep/reclaim candidate, now accepted outside -> INVALIDATE / FAILED!
        ep.state = EPISODE_STATES.FAILED;
        ep.invalidatedAt = ts;
        ep.evidenceRefs.push('RECLAIM_FAILED_ACCEPTED_OUTSIDE');
      }
      // L11: Breakout acceptance without retest -> separate B09 continuation episode
      const breakEp = {
        episodeId: this._nextId('B09', ts),
        patternCode: 'B09',
        behaviorPattern: BEHAVIOR_TAXONOMY.B09,
        state: EPISODE_STATES.CONFIRMED,
        zoneId,
        zoneLo,
        zoneHi,
        side: isSupport ? 'SHORT' : 'LONG',
        firstObservableTs: ep?.firstObservableTs || ts,
        confirmedAt: ts,
        evidenceRefs: ['ACCEPTED_OUTSIDE_NO_RETEST', `CLOSES_OUTSIDE_${consecutiveClosesOutside}`],
      };
      this.episodes.set(`BREAK_${zoneId}_${ts}`, breakEp);
      return {
        episode: breakEp,
        invalidatedSweepEpisode: ep && ep.state === EPISODE_STATES.FAILED ? ep : null,
      };
    }

    // Case 2: Wick pierced outside zone, closed back inside or reclaimed -> check reclaim vs candidate (L09)
    if (piercedOutside && !closedOutside) {
      if (!ep || ep.state === EPISODE_STATES.FAILED || ep.state === EPISODE_STATES.EXPIRED) {
        ep = {
          episodeId: this._nextId('B02', ts),
          patternCode: 'B02',
          behaviorPattern: BEHAVIOR_TAXONOMY.B02,
          // L09: Single wick without confirmed reclaim/retest hold is strictly CANDIDATE, NOT CONFIRMED!
          state: (reclaimedInside && retestHeld) ? EPISODE_STATES.CONFIRMED : EPISODE_STATES.CANDIDATE,
          zoneId,
          zoneLo,
          zoneHi,
          side: isSupport ? 'LONG' : 'SHORT',
          firstObservableTs: ts,
          confirmedAt: (reclaimedInside && retestHeld) ? ts : null,
          evidenceRefs: ['WICK_PIERCED_ZONE'],
        };
        if (reclaimedInside) ep.evidenceRefs.push('RECLAIMED_INSIDE');
        if (retestHeld) ep.evidenceRefs.push('RETEST_HELD');
        this.episodes.set(existingKey, ep);
        return { episode: ep, invalidatedSweepEpisode: null };
      }

      if (ep.state === EPISODE_STATES.CANDIDATE && reclaimedInside && (retestHeld || closedBackInside)) {
        ep.state = EPISODE_STATES.CONFIRMED;
        ep.confirmedAt = ts;
        ep.evidenceRefs.push('RECLAIM_CONFIRMED');
        return { episode: ep, invalidatedSweepEpisode: null };
      }
      return { episode: ep, invalidatedSweepEpisode: null };
    }

    // Case 3: Volume burst with tiny net progress at opposing barrier -> B08 EFFORT_WITHOUT_RESULT (L05)
    const body = Math.abs((bar?.close ?? 0) - (bar?.open ?? 0));
    const range = Math.max(0.1, Math.abs((bar?.high ?? 0) - (bar?.low ?? 0)));
    if (Number.isFinite(relativeVolume) && relativeVolume >= 1.8 && (body / range) < 0.3) {
      const absEp = {
        episodeId: this._nextId('B08', ts),
        patternCode: 'B08',
        behaviorPattern: BEHAVIOR_TAXONOMY.B08,
        state: EPISODE_STATES.CANDIDATE, // Absorption/exhaustion candidate — NEVER auto-reverse alone! (L05)
        zoneId,
        zoneLo,
        zoneHi,
        side: isSupport ? 'LONG' : 'SHORT',
        firstObservableTs: ts,
        confirmedAt: null,
        evidenceRefs: [`RVOL_BURST_${relativeVolume.toFixed(2)}`, `LOW_BODY_RATIO_${(body / range).toFixed(2)}`],
      };
      this.episodes.set(`ABS_${zoneId}_${ts}`, absEp);
      return { episode: absEp, invalidatedSweepEpisode: null };
    }

    return { episode: ep, invalidatedSweepEpisode: null };
  }

  /**
   * Classifies high-level session behavior from multi-axis environment + recent breach counts (L01–L04).
   */
  classifyEnvironmentBehavior({
    environment,
    upperSweepReclaims = 0,
    lowerSweepReclaims = 0,
    observedAt = null,
  } = {}) {
    const ts = Number.isFinite(observedAt) ? observedAt : this.clock.now();
    if (!environment) {
      return { patternCode: 'B15', behaviorPattern: BEHAVIOR_TAXONOMY.B15, state: EPISODE_STATES.WATCH };
    }

    // L01: Low liquidity + confirmed sweep/reclaim on BOTH sides -> B01 LOW_LIQ_TWO_SIDED_SWEEP
    if (upperSweepReclaims >= 1 && lowerSweepReclaims >= 1 && environment.trendQuality !== 'PERSISTENT') {
      return {
        episodeId: this._nextId('B01', ts),
        patternCode: 'B01',
        behaviorPattern: BEHAVIOR_TAXONOMY.B01,
        state: EPISODE_STATES.CONFIRMED,
        firstObservableTs: ts,
        confirmedAt: ts,
        evidenceRefs: [`UPPER_SWEEPS_${upperSweepReclaims}`, `LOWER_SWEEPS_${lowerSweepReclaims}`],
      };
    }

    // L02: Low liquidity + persistent directional acceptance -> B07 THIN_LIQ_DIRECTIONAL_DRIFT (NOT range!)
    if (
      environment.liquidityLevel === 'LOW' &&
      environment.trendQuality === 'PERSISTENT' &&
      (environment.direction?.active === 'UP' || environment.direction?.active === 'DOWN')
    ) {
      return {
        episodeId: this._nextId('B07', ts),
        patternCode: 'B07',
        behaviorPattern: BEHAVIOR_TAXONOMY.B07,
        state: EPISODE_STATES.CONFIRMED,
        side: environment.direction.active === 'UP' ? 'LONG' : 'SHORT',
        firstObservableTs: ts,
        confirmedAt: ts,
        evidenceRefs: ['LOW_LIQ_PERSISTENT_DIRECTIONAL_ACCEPTANCE'],
      };
    }

    // L04: Rising steady liquidity + broad participation + persistent trend -> B06 STEADY_PARTICIPATION_TREND
    if (
      environment.liquidityTrajectory === 'RISING_STEADY' &&
      environment.marketParticipation === 'BROAD' &&
      environment.trendQuality === 'PERSISTENT'
    ) {
      return {
        episodeId: this._nextId('B06', ts),
        patternCode: 'B06',
        behaviorPattern: BEHAVIOR_TAXONOMY.B06,
        state: EPISODE_STATES.CONFIRMED,
        side: environment.direction?.active === 'UP' ? 'LONG' : 'SHORT',
        firstObservableTs: ts,
        confirmedAt: ts,
        evidenceRefs: ['RISING_STEADY_LIQUIDITY', 'BROAD_PARTICIPATION'],
      };
    }

    // B04 / B05: Big trend UP/DOWN
    if (environment.trendQuality === 'PERSISTENT' && environment.direction?.active === 'UP') {
      return {
        episodeId: this._nextId('B04', ts),
        patternCode: 'B04',
        behaviorPattern: BEHAVIOR_TAXONOMY.B04,
        state: EPISODE_STATES.CONFIRMED,
        side: 'LONG',
        firstObservableTs: ts,
        confirmedAt: ts,
        evidenceRefs: ['PERSISTENT_TREND_UP'],
      };
    }
    if (environment.trendQuality === 'PERSISTENT' && environment.direction?.active === 'DOWN') {
      return {
        episodeId: this._nextId('B05', ts),
        patternCode: 'B05',
        behaviorPattern: BEHAVIOR_TAXONOMY.B05,
        state: EPISODE_STATES.CONFIRMED,
        side: 'SHORT',
        firstObservableTs: ts,
        confirmedAt: ts,
        evidenceRefs: ['PERSISTENT_TREND_DOWN'],
      };
    }

    return {
      episodeId: this._nextId('B15', ts),
      patternCode: 'B15',
      behaviorPattern: BEHAVIOR_TAXONOMY.B15,
      state: EPISODE_STATES.WATCH,
      firstObservableTs: ts,
      confirmedAt: null,
      evidenceRefs: [],
    };
  }

  getActiveEpisodes() {
    return Array.from(this.episodes.values()).filter(
      e => e.state === EPISODE_STATES.WATCH || e.state === EPISODE_STATES.CANDIDATE || e.state === EPISODE_STATES.CONFIRMED
    );
  }

  reset() {
    this.episodes.clear();
  }
}

module.exports = {
  BehaviorEpisodeTracker,
  EPISODE_STATES,
  BEHAVIOR_TAXONOMY,
};
