/**
 * ╔═══════════════════════════════════════════════════════════════════╗
 * ║  📓 VN30F V11.2 — Durable Experience Ledger (Section 15.8)        ║
 * ╠═══════════════════════════════════════════════════════════════════╣
 * ║  - Idempotent on accountScope:contractId:positionEpoch:closeRev   ║
 * ║  - Rejects unconfirmed ACK / unknown exposure (L21)               ║
 * ║  - Separates processQuality from outcome (lucky wins != valid L24)║
 * ║  - Delayed post-exit labels strictly causal as-of (L26–L28)       ║
 * ║  - Captures rejected candidates (L29) & PS training data          ║
 * ╚═══════════════════════════════════════════════════════════════════╝
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_HORIZONS_MS = Object.freeze([
  { labelId: 'post_1m', horizonMs: 60 * 1000 },
  { labelId: 'post_5m', horizonMs: 5 * 60 * 1000 },
  { labelId: 'post_15m', horizonMs: 15 * 60 * 1000 },
  { labelId: 'post_30m', horizonMs: 30 * 60 * 1000 },
]);

class ExperienceLedger {
  constructor(options = {}) {
    this.filePath = options.filePath || null;
    this.clock = options.clock || { now: () => Date.now() };
    this.records = [];
    this.seenIdempotencyKeys = new Set();
    this.psIntelligenceRecords = [];
    this.seq = 0;

    if (this.filePath && options.autoLoad !== false) {
      this._loadFromDisk();
    }
  }

  _nextObservationId(prefix, ts) {
    this.seq += 1;
    return `OBS_${prefix}_${this.seq}_${ts}`;
  }

  /**
   * Records a broker-confirmed trade closure (L21–L26).
   * Strictly rejects unconfirmed ACKs or unknown exposure; idempotent across restarts.
   */
  recordConfirmedClose({
    namespace = 'DEMO',
    accountScope = 'ENTRADE_DEMO',
    contractId,
    positionId,
    positionEpoch = 1,
    closeRevision = 'FINAL',
    isPartial = false,
    brokerConfirmed = true,
    setupId = null,
    episodeId = null,
    side,
    quantity,
    entryPrice,
    exitPrice,
    netPnlVnd,
    feeProvisional = false,
    decisionTs = null,
    closedConfirmedAt = null,
    environmentBucket = 'UNKNOWN',
    behaviorPattern = 'NONE',
    setupFamily = 'STANDARD',
    exitPolicy = 'STRUCTURE',
    exitWinnerRule = 'UNKNOWN',
    processQuality = 'VALID', // 'VALID' | 'INVALID' | 'UNKNOWN'
    executionQuality = 'CONFIRMED',
    planVersion = 'v11.2',
    policyVersion = 'v11.2',
    modelVersion = 'baseline-v11.2',
    knowledgeVersion = 'K0',
    mfe = null,
    mae = null,
    evidenceRefs = [],
  } = {}) {
    // L21: Close ACK without confirmed fill or unknown exposure MUST NOT enter trading edge ledger!
    if (!brokerConfirmed || !Number.isFinite(netPnlVnd) || !Number.isFinite(exitPrice)) {
      return {
        recorded: false,
        reasonCode: 'UNCONFIRMED_CLOSE_REJECTED',
      };
    }

    const idempotencyKey = `${accountScope}:${contractId}:${positionEpoch}:${closeRevision}`;
    // L22: Idempotent commit across restarts / duplicate broker events
    if (this.seenIdempotencyKeys.has(idempotencyKey)) {
      return {
        recorded: false,
        duplicate: true,
        idempotencyKey,
        reasonCode: 'DUPLICATE_CLOSE_IDEMPOTENT_SKIP',
      };
    }

    const now = Number.isFinite(closedConfirmedAt) ? closedConfirmedAt : this.clock.now();
    const observedOutcome = netPnlVnd > 0 ? 'WIN' : (netPnlVnd < 0 ? 'LOSS' : 'FLAT');

    // L24 & L25: Separate process assessment from financial outcome!
    let primaryDiagnosis = 'VALID_EXECUTION';
    let eligibleForPositiveReinforcement = false;
    if (observedOutcome === 'WIN' && processQuality === 'INVALID') {
      primaryDiagnosis = 'LUCKY_WIN_INVALID_PROCESS';
      eligibleForPositiveReinforcement = false; // Never reward unsafe/invalid entry! (L24)
    } else if (observedOutcome === 'WIN' && processQuality === 'VALID') {
      primaryDiagnosis = 'VALID_PROCESS_WIN';
      eligibleForPositiveReinforcement = true;
    } else if (observedOutcome === 'LOSS' && processQuality === 'VALID') {
      primaryDiagnosis = 'VALID_PROCESS_LOSS';
      eligibleForPositiveReinforcement = false;
    } else if (observedOutcome === 'LOSS' && processQuality === 'INVALID') {
      primaryDiagnosis = 'INVALID_PROCESS_LOSS';
      eligibleForPositiveReinforcement = false;
    }

    // L26: Delayed post-exit labels start strictly as PENDING with explicit maturityTs
    const labels = DEFAULT_HORIZONS_MS.map(h => ({
      labelId: h.labelId,
      horizonMs: h.horizonMs,
      maturityTs: now + h.horizonMs,
      availableTs: null,
      status: 'PENDING',
      value: null,
    }));

    const record = {
      schemaVersion: 'v11.2',
      recordType: isPartial ? 'POSITION_PARTIAL_CLOSE' : 'POSITION_CLOSED_CONFIRMED',
      observationId: this._nextObservationId(isPartial ? 'PART' : 'CLS', now),
      idempotencyKey,
      namespace,
      accountScope,
      contractId,
      positionId,
      positionEpoch,
      closeRevision,
      isPartial,
      countsAsCompletedTrade: !isPartial, // L23: Partial close never double-counts completed trade!
      setupId: setupId || `SETUP_${positionId || now}`,
      episodeId: episodeId || `EP_${contractId}_${positionEpoch}`,
      side,
      quantity,
      entryPrice,
      exitPrice,
      netPnl: netPnlVnd,
      costQuality: feeProvisional ? 'PROVISIONAL_FEE' : 'ACTUAL_FEE',
      processQuality,
      executionQuality,
      eligibleForPositiveReinforcement,
      decisionTs: Number.isFinite(decisionTs) ? decisionTs : now,
      closedConfirmedAt: now,
      availableTs: now,
      environmentBucket,
      behaviorPattern,
      setupFamily,
      exitPolicy,
      exitWinnerRule,
      planVersion,
      policyVersion,
      modelVersion,
      knowledgeVersion,
      mfe,
      mae,
      observedOutcome,
      diagnosis: {
        primary: primaryDiagnosis,
        secondary: [],
        confidence: processQuality === 'UNKNOWN' ? 'LOW' : 'MEDIUM',
        evidenceRefs,
      },
      labels,
      counterfactualRefs: [],
    };

    this.seenIdempotencyKeys.add(idempotencyKey);
    this.records.push(record);
    this._appendToDisk(record);

    return {
      recorded: true,
      duplicate: false,
      record,
    };
  }

  /**
   * Records a rejected or NO_TRADE candidate for counterfactual / opportunity coverage tracking (L29).
   */
  recordRejectedCandidate({
    namespace = 'DEMO',
    contractId,
    setupId,
    episodeId = null,
    side,
    signalPrice,
    reasonCode,
    environmentBucket = 'UNKNOWN',
    behaviorPattern = 'NONE',
    setupFamily = 'STANDARD',
    decisionTs = null,
  } = {}) {
    const ts = Number.isFinite(decisionTs) ? decisionTs : this.clock.now();
    const record = {
      schemaVersion: 'v11.2',
      recordType: 'CANDIDATE_REJECTED',
      observationId: this._nextObservationId('REJ', ts),
      namespace,
      contractId,
      setupId: setupId || `REJ_${ts}`,
      episodeId: episodeId || `EP_REJ_${ts}`,
      side,
      signalPrice,
      reasonCode,
      environmentBucket,
      behaviorPattern,
      setupFamily,
      decisionTs: ts,
      availableTs: ts,
      observedOutcome: 'NO_TRADE', // Never counted as actual WIN! (L29)
      countsAsCompletedTrade: false,
      labels: DEFAULT_HORIZONS_MS.map(h => ({
        labelId: h.labelId,
        horizonMs: h.horizonMs,
        maturityTs: ts + h.horizonMs,
        availableTs: null,
        status: 'PENDING',
        value: null,
      })),
    };
    this.records.push(record);
    this._appendToDisk(record);
    return record;
  }

  /**
   * Captures former PS group intelligence (OI, Evening Plan, Fibo Radar, Flow) as structured AI training data.
   */
  recordPsIntelligenceSample({ source = 'PS_INTELLIGENCE', contractId = null, snapshot = null, message = '', capturedAt = null } = {}) {
    const ts = Number.isFinite(capturedAt) ? capturedAt : this.clock.now();
    const entry = {
      schemaVersion: 'v11.2',
      recordType: 'PS_INTELLIGENCE_TRAINING_SAMPLE',
      observationId: this._nextObservationId('PSI', ts),
      source,
      contractId,
      capturedAt: ts,
      availableTs: ts,
      snapshot,
      summaryPreview: typeof message === 'string' ? message.slice(0, 500) : '',
    };
    this.psIntelligenceRecords.push(entry);
    if (this.psIntelligenceRecords.length > 500) {
      this.psIntelligenceRecords.shift();
    }
    this._appendToDisk(entry);
    return entry;
  }

  /**
   * Matures delayed post-exit horizon labels strictly when observedAt >= maturityTs (L27, L28).
   * - Crosses sessionEndTs -> CENSORED
   * - Both target & stop touched in same OHLC bar without tick data -> AMBIGUOUS
   */
  matureDelayedLabels({
    observationId,
    postExitBars = [],
    targetPrice = null,
    stopPrice = null,
    sessionEndTs = null,
    hasTickOrder = false,
    observedAt = null,
  } = {}) {
    const ts = Number.isFinite(observedAt) ? observedAt : this.clock.now();
    const record = this.records.find(r => r.observationId === observationId);
    if (!record || !Array.isArray(record.labels)) return null;

    const isLong = record.side === 'LONG';
    const refPx = record.exitPrice ?? record.signalPrice;

    for (const label of record.labels) {
      if (label.status !== 'PENDING') continue;

      // L28: Horizon crosses session end -> CENSORED (do not stitch across lunch/overnight!)
      if (Number.isFinite(sessionEndTs) && label.maturityTs > sessionEndTs) {
        label.status = 'CENSORED';
        label.availableTs = Math.min(ts, sessionEndTs);
        label.value = { reason: 'CROSSED_SESSION_BOUNDARY' };
        continue;
      }

      if (ts < label.maturityTs) {
        continue; // Still PENDING — not mature yet! (L26/L27)
      }

      const relevantBars = postExitBars.filter(b => b.closeTs > record.availableTs && b.closeTs <= label.maturityTs);
      if (relevantBars.length === 0) {
        label.status = 'AMBIGUOUS';
        label.availableTs = ts;
        label.value = { reason: 'MISSING_POST_EXIT_BARS' };
        continue;
      }

      let targetHit = false;
      let stopHit = false;
      let sameBarAmbiguous = false;
      let maxFav = 0;
      let maxAdv = 0;

      for (const b of relevantBars) {
        const fav = isLong ? (b.high - refPx) : (refPx - b.low);
        const adv = isLong ? (refPx - b.low) : (b.high - refPx);
        if (fav > maxFav) maxFav = Number(fav.toFixed(2));
        if (adv > maxAdv) maxAdv = Number(adv.toFixed(2));

        const barHitTarget = Number.isFinite(targetPrice) && (isLong ? b.high >= targetPrice : b.low <= targetPrice);
        const barHitStop = Number.isFinite(stopPrice) && (isLong ? b.low <= stopPrice : b.high >= stopPrice);
        if (barHitTarget && barHitStop && !hasTickOrder) {
          sameBarAmbiguous = true;
        }
        if (barHitTarget) targetHit = true;
        if (barHitStop) stopHit = true;
      }

      if (sameBarAmbiguous) {
        label.status = 'AMBIGUOUS';
        label.availableTs = ts;
        label.value = { maxFav, maxAdv, reason: 'INTRABAR_TARGET_AND_STOP_NO_TICK_ORDER' };
      } else {
        label.status = 'MATURED';
        label.availableTs = ts;
        label.value = {
          maxFav,
          maxAdv,
          postExitTargetHit: targetHit,
          continuedAdverse: stopHit,
        };
      }
    }

    return record;
  }

  /**
   * L27: Causal query — returns ONLY matured labels whose availableTs <= decisionTs!
   */
  getVisibleLabelsAsOf(observationId, decisionTs) {
    const record = this.records.find(r => r.observationId === observationId);
    if (!record || !Array.isArray(record.labels)) return [];
    return record.labels.filter(l => l.status === 'MATURED' && Number.isFinite(l.availableTs) && l.availableTs <= decisionTs);
  }

  getCompletedTrades(namespace = null) {
    return this.records.filter(r => r.countsAsCompletedTrade === true && (!namespace || r.namespace === namespace));
  }

  _appendToDisk(entry) {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch (err) {
      console.warn('[ExperienceLedger] Append JSONL failed:', err.message);
    }
  }

  _loadFromDisk() {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const lines = fs.readFileSync(this.filePath, 'utf8').split('\n').filter(Boolean);
      for (const line of lines) {
        const parsed = JSON.parse(line);
        if (parsed.idempotencyKey) {
          this.seenIdempotencyKeys.add(parsed.idempotencyKey);
        }
        if (parsed.recordType === 'PS_INTELLIGENCE_TRAINING_SAMPLE') {
          this.psIntelligenceRecords.push(parsed);
        } else {
          this.records.push(parsed);
        }
        this.seq += 1;
      }
    } catch (err) {
      console.warn('[ExperienceLedger] Load JSONL failed:', err.message);
    }
  }
}

module.exports = {
  ExperienceLedger,
  DEFAULT_HORIZONS_MS,
};
