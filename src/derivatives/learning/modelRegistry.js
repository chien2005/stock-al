/**
 * ╔═══════════════════════════════════════════════════════════════════╗
 * ║  🏷️ VN30F V11.2 — Model Registry & Drift Monitor (Section 15.11)  ║
 * ╠═══════════════════════════════════════════════════════════════════╣
 * ║  Lifecycle: CANDIDATE -> VALIDATED -> SHADOW -> APPROVED ->       ║
 * ║             CHAMPION -> RETIRED / REJECTED                        ║
 * ║  - Rejects challengers failing OOS/tail gate (L38)                ║
 * ║  - Degrades safely on drift without auto-promoting (L39)          ║
 * ║  - Atomic swap / rollback ONLY when OMS is FLAT (L42)             ║
 * ╚═══════════════════════════════════════════════════════════════════╝
 */

const crypto = require('crypto');
const { OMS_STATES } = require('../../entrade/oms/positionStore');

const MODEL_STATUSES = Object.freeze({
  CANDIDATE: 'CANDIDATE',
  VALIDATED: 'VALIDATED',
  SHADOW: 'SHADOW',
  APPROVED: 'APPROVED',
  CHAMPION: 'CHAMPION',
  DEGRADED: 'DEGRADED',
  RETIRED: 'RETIRED',
  REJECTED: 'REJECTED',
});

class ModelRegistry {
  constructor(options = {}) {
    this.clock = options.clock || { now: () => Date.now() };
    this.models = new Map();
    this.championId = null;
    this.previousChampionId = null;
    this.driftAlerts = [];
  }

  registerCandidate({
    modelId,
    artifactPayload = {},
    trainMetrics = {},
    oosMetrics = {},
    datasetManifest = {},
    commitHash = null,
  }) {
    const checksum = crypto
      .createHash('sha256')
      .update(JSON.stringify({ modelId, artifactPayload, datasetManifest }))
      .digest('hex')
      .slice(0, 16);

    const record = {
      modelId,
      checksum,
      status: MODEL_STATUSES.CANDIDATE,
      trainMetrics,
      oosMetrics,
      datasetManifest,
      commitHash,
      registeredAt: this.clock.now(),
      ownerApprovalNote: null,
    };
    this.models.set(modelId, record);
    return record;
  }

  /**
   * L38: Evaluates a challenger against strict OOS & tail-risk promotion gates.
   * Rejects any challenger that looks great in-sample (train) but fails OOS expectancy, PF, or tail drawdown!
   */
  evaluateChallenger(modelId, gates = {}) {
    const model = this.models.get(modelId);
    if (!model) return { passed: false, reasonCode: 'MODEL_NOT_FOUND' };

    const minOosExpectancy = gates.minOosExpectancy ?? 0;
    const minOosPf = gates.minOosPf ?? 1.2;
    const maxOosDrawdownVnd = gates.maxOosDrawdownVnd ?? 2000000;
    const minOosSamples = gates.minOosSamples ?? 50;

    const oos = model.oosMetrics || {};
    const failures = [];
    if (!Number.isFinite(oos.samples) || oos.samples < minOosSamples) failures.push('INSUFFICIENT_OOS_SAMPLES');
    if (!Number.isFinite(oos.netExpectancyVnd) || oos.netExpectancyVnd <= minOosExpectancy) failures.push('OOS_EXPECTANCY_FAIL');
    if (!Number.isFinite(oos.netProfitFactor) || oos.netProfitFactor < minOosPf) failures.push('OOS_PROFIT_FACTOR_FAIL');
    if (!Number.isFinite(oos.maxDrawdownVnd) || oos.maxDrawdownVnd > maxOosDrawdownVnd) failures.push('OOS_TAIL_DRAWDOWN_FAIL');

    if (failures.length > 0) {
      model.status = MODEL_STATUSES.REJECTED;
      model.rejectionReasons = failures;
      return { passed: false, status: model.status, reasonCodes: failures };
    }

    model.status = MODEL_STATUSES.VALIDATED;
    return { passed: true, status: model.status, reasonCodes: [] };
  }

  markShadow(modelId) {
    const m = this.models.get(modelId);
    if (!m || m.status !== MODEL_STATUSES.VALIDATED) return { ok: false, reasonCode: 'MUST_BE_VALIDATED_FIRST' };
    m.status = MODEL_STATUSES.SHADOW;
    return { ok: true, status: m.status };
  }

  approveByOwner(modelId, ownerApprovalNote) {
    const m = this.models.get(modelId);
    if (!m || ![MODEL_STATUSES.VALIDATED, MODEL_STATUSES.SHADOW].includes(m.status)) {
      return { ok: false, reasonCode: 'MODEL_NOT_ELIGIBLE_FOR_APPROVAL' };
    }
    if (!ownerApprovalNote || typeof ownerApprovalNote !== 'string' || !ownerApprovalNote.trim()) {
      return { ok: false, reasonCode: 'OWNER_APPROVAL_NOTE_REQUIRED' };
    }
    m.status = MODEL_STATUSES.APPROVED;
    m.ownerApprovalNote = ownerApprovalNote.trim();
    m.approvedAt = this.clock.now();
    return { ok: true, status: m.status };
  }

  /**
   * L42: Atomic champion swap ONLY when OMS is strictly FLAT and model is owner-APPROVED!
   */
  promoteToChampion(modelId, { omsState } = {}) {
    if (omsState !== OMS_STATES.FLAT) {
      return { promoted: false, reasonCode: 'PROMOTION_REQUIRES_OMS_FLAT' };
    }
    const m = this.models.get(modelId);
    if (!m || m.status !== MODEL_STATUSES.APPROVED) {
      return { promoted: false, reasonCode: 'MODEL_NOT_APPROVED' };
    }

    if (this.championId && this.championId !== modelId) {
      const prev = this.models.get(this.championId);
      if (prev) prev.status = MODEL_STATUSES.RETIRED;
      this.previousChampionId = this.championId;
    }

    m.status = MODEL_STATUSES.CHAMPION;
    m.promotedAt = this.clock.now();
    this.championId = modelId;
    return {
      promoted: true,
      championId: this.championId,
      previousChampionId: this.previousChampionId,
      checksum: m.checksum,
    };
  }

  /**
   * L42: Deterministic rollback to previous approved champion (only when OMS is FLAT).
   */
  rollbackToPreviousChampion({ omsState } = {}) {
    if (omsState !== OMS_STATES.FLAT) {
      return { rolledBack: false, reasonCode: 'ROLLBACK_REQUIRES_OMS_FLAT' };
    }
    if (!this.previousChampionId || !this.models.has(this.previousChampionId)) {
      return { rolledBack: false, reasonCode: 'NO_PREVIOUS_CHAMPION' };
    }
    const curr = this.models.get(this.championId);
    if (curr) curr.status = MODEL_STATUSES.RETIRED;
    const prev = this.models.get(this.previousChampionId);
    prev.status = MODEL_STATUSES.CHAMPION;
    this.championId = prev.modelId;
    return { rolledBack: true, championId: this.championId, checksum: prev.checksum };
  }

  /**
   * L39: Drift / stale model alert -> degrades active model for review, NEVER auto-promotes unverified challenger!
   */
  recordDriftAlert({ modelId = this.championId, psiScore = null, calibrationError = null, reason = 'CONCEPT_DRIFT' } = {}) {
    const ts = this.clock.now();
    const alert = { modelId, psiScore, calibrationError, reason, detectedAt: ts };
    this.driftAlerts.push(alert);

    const model = modelId ? this.models.get(modelId) : null;
    if (model && model.status === MODEL_STATUSES.CHAMPION) {
      model.status = MODEL_STATUSES.DEGRADED;
    }
    return {
      degraded: Boolean(model),
      autoPromoted: false, // Hard invariant L39: never auto-promote on drift!
      alert,
    };
  }

  getChampion() {
    return this.championId ? this.models.get(this.championId) || null : null;
  }
}

module.exports = {
  ModelRegistry,
  MODEL_STATUSES,
};
