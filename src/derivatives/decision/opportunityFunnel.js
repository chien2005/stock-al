/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   📊 VN30F V13.1 — Opportunity Funnel & Coverage Diagnostics          ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Tracks DISTINCT candidate episodes (never raw tick inflation: TC96)║
 * ║  • Logs first blocker + all blockers per stage & per playbook         ║
 * ║  • Detects overfiltering / global-AND misuse (TC81), zero-candidate   ║
 * ║    sessions (TC87), multi-session approval droughts (TC88), and       ║
 * ║    approval-without-fill execution gaps (TC89)                        ║
 * ║  • NEVER forces trades or auto-loosens thresholds!                    ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const FUNNEL_STAGES = Object.freeze([
  'RAW_CANDIDATE',
  'HARD_SAFETY_PASSED',
  'PLAYBOOK_ELIGIBLE',
  'SOFT_SCORING_PASSED',
  'TRAP_VETO_PASSED',
  'RISK_GATE_PASSED',
  'APPROVED',
  'SUBMITTED',
  'FILLED',
]);

class OpportunityFunnel {
  constructor(options = {}) {
    this.episodeBucketMs = options.episodeBucketMs ?? (5 * 60 * 1000); // 5m dedup window per structure/direction
    this.sessions = new Map(); // sessionDate -> sessionStats
    this.episodes = new Map(); // episodeKey -> episodeRecord
  }

  _getSession(sessionDate, meta = {}) {
    let s = this.sessions.get(sessionDate);
    if (!s) {
      s = {
        sessionDate,
        sessionType: meta.sessionType || 'NORMAL', // NORMAL | MARKET_HOLIDAY | VERIFIED_OUTAGE | APPROVED_RISK_SHUTDOWN
        stages: Object.fromEntries(FUNNEL_STAGES.map(st => [st, 0])),
        byPlaybook: {},
        blockerCounts: {},
        firstBlockerCounts: {},
        episodeIds: new Set(),
      };
      this.sessions.set(sessionDate, s);
    } else if (meta.sessionType && s.sessionType === 'NORMAL') {
      s.sessionType = meta.sessionType;
    }
    return s;
  }

  _buildEpisodeKey({ sessionDate, playbook, side, structureZoneId = 'NONE', asOfMs = Date.now(), episodeId = null }) {
    if (episodeId) return `${sessionDate}:${episodeId}`;
    const bucket = Math.floor(asOfMs / this.episodeBucketMs);
    return `${sessionDate}:${String(playbook || 'ANY').toUpperCase()}:${String(side || 'NONE').toUpperCase()}:${structureZoneId}:${bucket}`;
  }

  /**
   * Records a candidate evaluation with strict episode deduplication (TC96).
   * Repeated ticks for the same (session, playbook, side, zone, timeBucket) update the same episode once!
   */
  recordEvaluation({
    sessionDate,
    sessionType = 'NORMAL',
    episodeId = null,
    playbook = 'UNKNOWN',
    side = 'NONE',
    structureZoneId = 'NONE',
    regime = 'UNKNOWN',
    asOfMs = Date.now(),
    reachedStage = 'RAW_CANDIDATE',
    grade = 'D',
    firstBlocker = null,
    allBlockers = [],
    modelVersion = 'v13.1',
    featureVersion = 'v13.2-p2',
  } = {}) {
    const dateKey = sessionDate || new Date(asOfMs).toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
    const session = this._getSession(dateKey, { sessionType });
    const pb = String(playbook || 'UNKNOWN').toUpperCase();
    const epKey = this._buildEpisodeKey({ sessionDate: dateKey, playbook: pb, side, structureZoneId, asOfMs, episodeId });

    const stageIdx = FUNNEL_STAGES.indexOf(reachedStage);
    const existing = this.episodes.get(epKey);

    if (existing) {
      existing.tickCount += 1;
      existing.lastSeenTs = asOfMs;
      // Only advance stage counters if this same episode progressed further (e.g. APPROVED -> SUBMITTED -> FILLED)
      const prevIdx = FUNNEL_STAGES.indexOf(existing.highestStage);
      if (stageIdx > prevIdx) {
        for (let i = prevIdx + 1; i <= stageIdx; i++) {
          const st = FUNNEL_STAGES[i];
          session.stages[st] += 1;
          session.byPlaybook[pb].stages[st] += 1;
        }
        existing.highestStage = reachedStage;
      }
      return { deduplicated: true, episodeKey: epKey, episode: existing };
    }

    if (!session.byPlaybook[pb]) {
      session.byPlaybook[pb] = {
        stages: Object.fromEntries(FUNNEL_STAGES.map(st => [st, 0])),
        blockerCounts: {},
      };
    }

    for (let i = 0; i <= Math.max(0, stageIdx); i++) {
      const st = FUNNEL_STAGES[i];
      session.stages[st] += 1;
      session.byPlaybook[pb].stages[st] += 1;
    }

    if (firstBlocker) {
      session.firstBlockerCounts[firstBlocker] = (session.firstBlockerCounts[firstBlocker] || 0) + 1;
    }
    const uniqueBlockers = Array.from(new Set(allBlockers.filter(Boolean)));
    for (const b of uniqueBlockers) {
      session.blockerCounts[b] = (session.blockerCounts[b] || 0) + 1;
      session.byPlaybook[pb].blockerCounts[b] = (session.byPlaybook[pb].blockerCounts[b] || 0) + 1;
    }

    const record = {
      episodeKey: epKey,
      sessionDate: dateKey,
      playbook: pb,
      side,
      structureZoneId,
      regime,
      firstSeenTs: asOfMs,
      lastSeenTs: asOfMs,
      tickCount: 1,
      highestStage: stageIdx >= 0 ? reachedStage : 'RAW_CANDIDATE',
      grade,
      firstBlocker,
      allBlockers: uniqueBlockers,
      modelVersion,
      featureVersion,
    };

    this.episodes.set(epKey, record);
    session.episodeIds.add(epKey);
    return { deduplicated: false, episodeKey: epKey, episode: record };
  }

  /**
   * Explicitly registers a normal/holiday/outage session even when 0 raw candidates occurred (TC87).
   */
  registerSession(sessionDate, sessionType = 'NORMAL') {
    return this._getSession(sessionDate, { sessionType });
  }

  /**
   * Computes per-session funnel summary + safe conversion rates (empty denominator -> null, never fake 0).
   */
  getSessionReport(sessionDate) {
    const s = this.sessions.get(sessionDate);
    if (!s) return null;

    const raw = s.stages.RAW_CANDIDATE;
    const approved = s.stages.APPROVED;
    const filled = s.stages.FILLED;
    const conversion = {
      rawToApproved: raw > 0 ? Number((approved / raw).toFixed(4)) : null,
      approvedToFilled: approved > 0 ? Number((filled / approved).toFixed(4)) : null,
      overallRawToFilled: raw > 0 ? Number((filled / raw).toFixed(4)) : null,
    };

    // TC81: Detect single-blocker dominance / potential global-AND overfiltering
    const topBlockerEntry = Object.entries(s.firstBlockerCounts).sort((a, b) => b[1] - a[1])[0] || null;
    const topBlockerShare = (raw > 0 && topBlockerEntry) ? Number((topBlockerEntry[1] / raw).toFixed(3)) : null;
    const potentialGlobalAndOverfilter = Boolean(
      raw >= 5 && approved === 0 && topBlockerShare !== null && topBlockerShare >= 0.85
    );

    return {
      sessionDate: s.sessionDate,
      sessionType: s.sessionType,
      distinctEpisodes: s.episodeIds.size,
      stages: { ...s.stages },
      conversion,
      byPlaybook: s.byPlaybook,
      firstBlockerCounts: { ...s.firstBlockerCounts },
      blockerCounts: { ...s.blockerCounts },
      topBlocker: topBlockerEntry ? { code: topBlockerEntry[0], count: topBlockerEntry[1], share: topBlockerShare } : null,
      potentialGlobalAndOverfilter,
    };
  }

  /**
   * Multi-session coverage & inactivity diagnostics (TC87, TC88, TC89).
   * Strictly diagnostic: NEVER forces trades or auto-loosens thresholds!
   */
  runCoverageDiagnostics({
    zeroCandidateThresholdSessions = 1,
    zeroApprovalThresholdSessions = 3,
    zeroFillWithApprovalsThresholdSessions = 5,
  } = {}) {
    const normalSessions = Array.from(this.sessions.values())
      .filter(s => s.sessionType === 'NORMAL')
      .sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));

    let trailingZeroCandidates = 0;
    let trailingZeroApprovals = 0;
    let trailingApprovalsNoFills = 0;

    for (let i = normalSessions.length - 1; i >= 0; i--) {
      if (normalSessions[i].stages.RAW_CANDIDATE === 0) trailingZeroCandidates += 1;
      else break;
    }
    for (let i = normalSessions.length - 1; i >= 0; i--) {
      if (normalSessions[i].stages.APPROVED === 0) trailingZeroApprovals += 1;
      else break;
    }
    for (let i = normalSessions.length - 1; i >= 0; i--) {
      if (normalSessions[i].stages.APPROVED > 0 && normalSessions[i].stages.FILLED === 0) {
        trailingApprovalsNoFills += 1;
      } else break;
    }

    const alerts = [];
    if (trailingZeroCandidates >= zeroCandidateThresholdSessions) {
      alerts.push({
        code: 'ZERO_RAW_CANDIDATES_DIAGNOSTIC',
        sessions: trailingZeroCandidates,
        action: 'INSPECT_CANDIDATE_GENERATOR_AND_DATA_FEED',
        forcedTrade: false,
        autoLoosenedThresholds: false,
      });
    }
    if (trailingZeroApprovals >= zeroApprovalThresholdSessions) {
      alerts.push({
        code: 'ZERO_APPROVALS_DROUGHT_DIAGNOSTIC',
        sessions: trailingZeroApprovals,
        action: 'AUDIT_FILTER_BOTTLENECK_AND_REGIME_MAPPING',
        forcedTrade: false,
        autoLoosenedThresholds: false,
      });
    }
    if (trailingApprovalsNoFills >= zeroFillWithApprovalsThresholdSessions) {
      alerts.push({
        code: 'APPROVALS_WITHOUT_FILLS_DIAGNOSTIC',
        sessions: trailingApprovalsNoFills,
        action: 'INSPECT_ENTRY_EXECUTION_AND_PRICE_FEASIBILITY',
        forcedTrade: false,
        autoLoosenedThresholds: false,
      });
    }

    return {
      normalSessionCount: normalSessions.length,
      excludedNonNormalSessions: this.sessions.size - normalSessions.length,
      trailingZeroCandidates,
      trailingZeroApprovals,
      trailingApprovalsNoFills,
      alerts,
      forcedTrade: false,
      autoLoosenedThresholds: false,
    };
  }
}

module.exports = {
  OpportunityFunnel,
  FUNNEL_STAGES,
};
