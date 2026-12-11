/**
 * ╔═══════════════════════════════════════════════════════════════════╗
 * ║  🧠 VN30F V11.2 — Conditional Market Knowledge Store (15.9)       ║
 * ╠═══════════════════════════════════════════════════════════════════╣
 * ║  - Empirical conditional bins with Beta-Binomial shrinkage        ║
 * ║  - Episode-clustered support: 100 ticks of 1 episode = 1 (L30)    ║
 * ║  - Low support stays OBSERVED / policyChanged=false (L31)         ║
 * ║  - Bounded LearningOverlay with strict max delta cap (L32, L33)   ║
 * ║  - Append-only versioned history & namespace separation (L34)     ║
 * ╚═══════════════════════════════════════════════════════════════════╝
 */

const fs = require('fs');
const path = require('path');

class KnowledgeStore {
  constructor(options = {}) {
    this.filePath = options.filePath || null;
    this.clock = options.clock || { now: () => Date.now() };
    this.alpha0 = options.alpha0 ?? 5;
    this.beta0 = options.beta0 ?? 5;
    this.minEffectiveEpisodes = options.minEffectiveEpisodes ?? 15;
    this.minDistinctSessions = options.minDistinctSessions ?? 5;

    this.version = 0;
    this.bins = new Map(); // bucketKey -> KnowledgeEntry
    this.versionHistory = []; // append-only snapshots for causal replay & L34

    if (this.filePath && options.autoLoad !== false) {
      this._loadFromDisk();
    }
  }

  _bucketKey({ namespace = 'DEMO', environmentBucket = 'UNKNOWN', behaviorPattern = 'NONE', setupFamily = 'STANDARD', side = 'ALL' }) {
    return `${namespace}|${environmentBucket}|${behaviorPattern}|${setupFamily}|${side}`;
  }

  /**
   * Commits a mature trade/episode observation into conditional memory (L24, L25, L30, L31, L34).
   */
  commitObservation({
    namespace = 'DEMO',
    environmentBucket = 'UNKNOWN',
    behaviorPattern = 'NONE',
    setupFamily = 'STANDARD',
    side = 'ALL',
    episodeId,
    sessionDate,
    observedOutcome, // 'WIN' | 'LOSS' | 'FLAT'
    netPnlVnd = 0,
    processQuality = 'VALID',
    eligibleForPositiveReinforcement = true,
    availableAsOf = null,
    isCorrection = false,
  } = {}) {
    const ts = Number.isFinite(availableAsOf) ? availableAsOf : this.clock.now();
    const key = this._bucketKey({ namespace, environmentBucket, behaviorPattern, setupFamily, side });

    let bin = this.bins.get(key);
    if (!bin) {
      bin = {
        knowledgeId: key,
        namespace,
        environmentBucket,
        behaviorPattern,
        setupFamily,
        side,
        rawSamples: 0,
        episodeIds: [],
        sessionDates: [],
        validWins: 0,
        validLosses: 0,
        invalidProcessCount: 0,
        netPnlSumVnd: 0,
        status: 'OBSERVED',
        firstSeenAsOf: ts,
        lastSeenAsOf: ts,
        availableAsOf: ts,
      };
      this.bins.set(key, bin);
    }

    bin.rawSamples += 1;
    bin.lastSeenAsOf = Math.max(bin.lastSeenAsOf, ts);
    if (!isCorrection) {
      bin.availableAsOf = Math.max(bin.availableAsOf, ts);
    }

    // L30: Episode clustering — repeated snapshots from the SAME episodeId never inflate effective support!
    const epId = String(episodeId || `EP_${bin.rawSamples}`);
    const isNewEpisode = !bin.episodeIds.includes(epId);
    if (isNewEpisode) {
      bin.episodeIds.push(epId);
      if (sessionDate && !bin.sessionDates.includes(sessionDate)) {
        bin.sessionDates.push(sessionDate);
      }

      // L24: Invalid process wins are logged as invalidProcessCount and NEVER positively reinforced!
      if (processQuality === 'INVALID') {
        bin.invalidProcessCount += 1;
      } else if (observedOutcome === 'WIN' && eligibleForPositiveReinforcement) {
        bin.validWins += 1;
        bin.netPnlSumVnd += Number(netPnlVnd) || 0;
      } else if (observedOutcome === 'LOSS') {
        bin.validLosses += 1;
        bin.netPnlSumVnd += Number(netPnlVnd) || 0;
      }
    }

    const effectiveEpisodes = bin.validWins + bin.validLosses;
    const distinctSessions = bin.sessionDates.length;
    const shrunkWinProb = Number(
      ((this.alpha0 + bin.validWins) / (this.alpha0 + this.beta0 + effectiveEpisodes)).toFixed(4)
    );

    const prevStatus = bin.status;
    if (effectiveEpisodes >= this.minEffectiveEpisodes && distinctSessions >= this.minDistinctSessions) {
      bin.status = 'VALIDATED';
    } else if (effectiveEpisodes >= 5) {
      bin.status = 'PROVISIONAL';
    } else {
      bin.status = 'OBSERVED';
    }

    bin.effectiveEpisodes = effectiveEpisodes;
    bin.distinctSessions = distinctSessions;
    bin.shrunkWinProb = shrunkWinProb;

    this.version += 1;
    const knowledgeVersion = `K${this.version}`;
    const policyChanged = bin.status === 'VALIDATED' && (prevStatus !== 'VALIDATED' || isNewEpisode);

    const diffRecord = {
      knowledgeVersion,
      bucketKey: key,
      availableAsOf: ts,
      isCorrection,
      isNewEpisode,
      effectiveEpisodes,
      distinctSessions,
      shrunkWinProb,
      status: bin.status,
      policyChanged,
    };
    this.versionHistory.push(diffRecord);
    this._persistToDisk();

    return diffRecord;
  }

  /**
   * Returns a strictly bounded LearningOverlay score adjustment for StrategySelector (L31, L32).
   * - Low support (< minEffectiveEpisodes or < minDistinctSessions) -> scoreDelta = 0 (fallback prior).
   * - Never exceeds [-maxScoreDelta, +maxScoreDelta].
   * - Never returns stop/risk overrides.
   */
  getBoundedOverlay({
    namespace = 'DEMO',
    environmentBucket = 'UNKNOWN',
    behaviorPattern = 'NONE',
    setupFamily = 'STANDARD',
    side = 'ALL',
    asOfTs = null,
    maxScoreDelta = 8,
  } = {}) {
    const key = this._bucketKey({ namespace, environmentBucket, behaviorPattern, setupFamily, side });
    const bin = this.bins.get(key);
    const currentVersion = `K${this.version}`;

    if (!bin || bin.status !== 'VALIDATED' || (Number.isFinite(asOfTs) && bin.firstSeenAsOf > asOfTs)) {
      return {
        applied: false,
        scoreDelta: 0,
        knowledgeVersion: currentVersion,
        status: bin?.status || 'UNKNOWN',
        effectiveEpisodes: bin?.effectiveEpisodes || 0,
        reasonCode: 'INSUFFICIENT_SUPPORT_FALLBACK_PRIOR',
      };
    }

    // Center around 0.50 prior; map [-0.25, +0.25] proportionally into [-maxScoreDelta, +maxScoreDelta]
    const rawShift = (bin.shrunkWinProb - 0.5) * 32;
    const clampedDelta = Number(Math.max(-maxScoreDelta, Math.min(maxScoreDelta, rawShift)).toFixed(2));

    return {
      applied: true,
      scoreDelta: clampedDelta,
      knowledgeVersion: currentVersion,
      status: bin.status,
      effectiveEpisodes: bin.effectiveEpisodes,
      shrunkWinProb: bin.shrunkWinProb,
      reasonCode: 'BOUNDED_OVERLAY_APPLIED',
    };
  }

  /**
   * L32: Validates an external overlay proposal against strict safety bounds.
   */
  validateOverlayProposal(proposal = {}, { maxScoreDelta = 8 } = {}) {
    if (proposal.widenHardStop || proposal.overrideRiskGate || proposal.increaseQty) {
      return { approved: false, reasonCode: 'OVERLAY_RISK_INVARIANT_VIOLATION' };
    }
    if (Math.abs(Number(proposal.scoreDelta || 0)) > maxScoreDelta) {
      return { approved: false, reasonCode: 'OVERLAY_DELTA_EXCEEDS_CAP' };
    }
    return { approved: true, reasonCode: 'OVERLAY_VALID' };
  }

  /**
   * L33: Pins knowledge & policy contract at entry fill so open positions are immune to mid-trade overlay changes.
   */
  createPinnedPositionContract(policyVersion = 'v11.2') {
    return Object.freeze({
      pinnedKnowledgeVersion: `K${this.version}`,
      pinnedPolicyVersion: policyVersion,
      pinnedAt: this.clock.now(),
    });
  }

  getSummary() {
    const entries = Array.from(this.bins.values());
    return {
      knowledgeVersion: `K${this.version}`,
      totalBuckets: entries.length,
      validatedBuckets: entries.filter(b => b.status === 'VALIDATED').length,
      totalRawSamples: entries.reduce((s, b) => s + b.rawSamples, 0),
      totalEffectiveEpisodes: entries.reduce((s, b) => s + (b.effectiveEpisodes || 0), 0),
    };
  }

  _persistToDisk() {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const payload = {
        schemaVersion: 'v11.2',
        version: this.version,
        bins: Array.from(this.bins.entries()),
        versionHistory: this.versionHistory.slice(-500),
      };
      fs.writeFileSync(this.filePath, JSON.stringify(payload, null, 2), 'utf8');
    } catch (err) {
      console.warn('[KnowledgeStore] Persist failed:', err.message);
    }
  }

  _loadFromDisk() {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      this.version = Number(raw.version) || 0;
      this.bins = new Map(Array.isArray(raw.bins) ? raw.bins : []);
      this.versionHistory = Array.isArray(raw.versionHistory) ? raw.versionHistory : [];
    } catch (err) {
      console.warn('[KnowledgeStore] Load failed:', err.message);
    }
  }
}

module.exports = {
  KnowledgeStore,
};
