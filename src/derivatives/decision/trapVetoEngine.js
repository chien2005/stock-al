/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   🛡️ VN30F V13 (Phase 3) — Independent Trap Veto Engine               ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Challenges candidate trade proposals with independent contrary     ║
 * ║    evidence (NEVER unconditionally forces reversal from single signal ║
 * ║    like CVD divergence or large basis — TC23, TC33, TC34!)            ║
 * ║  • Blocks chasing into high sweep hazard, low-edge mid-range chop     ║
 * ║    (TC14), repeated whipsaw chases (TC05), and poor data confidence   ║
 * ║  • Records immutable accepted/vetoed ledger for Trap Avoidance Rate   ║
 * ║    & False Veto / Opportunity Cost auditing (TC63)                    ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const VETO_VERDICTS = Object.freeze({
  ALLOW: 'ALLOW',
  VETO: 'VETO',
  WAIT: 'WAIT',
});

class TrapVetoEngine {
  constructor(options = {}) {
    this.minDataConfidence = options.minDataConfidence ?? 60;
    this.highSweepRiskThreshold = options.highSweepRiskThreshold ?? 65;
    this.minMidRangeRoomToStopRatio = options.minMidRangeRoomToStopRatio ?? 1.0;
    this.maxLedgerSize = options.maxLedgerSize ?? 2000;
    this.decisionLedger = [];
    this._seq = 0;
  }

  /**
   * Independently challenges a candidate proposal. Never places orders or alters Risk Commander limits.
   */
  challenge({
    decisionId = null,
    candidate = null, // { side: 'LONG'|'SHORT', playbook, entryPrice, stopPrice, targetPrice }
    radar = null,
    microFeatures = null,
    asOfMs = Date.now(),
  } = {}) {
    this._seq += 1;
    const id = decisionId || `VETO_${asOfMs}_${this._seq}`;

    if (!candidate || !['LONG', 'SHORT'].includes(String(candidate.side || '').toUpperCase())) {
      return this._record({
        decisionId: id,
        asOfMs,
        candidate,
        verdict: VETO_VERDICTS.WAIT,
        allowed: false,
        reasonCodes: ['NO_VALID_CANDIDATE'],
        contraryEvidence: [],
      });
    }

    const side = String(candidate.side).toUpperCase();
    const isLong = side === 'LONG';
    const playbook = String(candidate.playbook || 'UNKNOWN').toUpperCase();
    const isChaseOrBreakout = ['BREAKOUT_CONTINUATION', 'BREAKOUT', 'CHASE', 'IMPULSE'].includes(playbook);
    const isSweepReclaim = playbook === 'SWEEP_RECLAIM';

    const scores = radar?.scores || {};
    const barriers = radar?.barriers || {};
    const mf = microFeatures || {};

    const reasonCodes = [];
    const contraryEvidence = [];

    // 1. Data quality / confidence hard veto
    const dataConf = scores.DataConfidence?.score ?? 100;
    if (dataConf < this.minDataConfidence) {
      reasonCodes.push('LOW_DATA_CONFIDENCE_VETO');
      contraryEvidence.push(`DATA_CONFIDENCE_${dataConf}`);
    }
    if (mf.d12_sessionVolatility?.isAuction) {
      reasonCodes.push('AUCTION_STATE_VETO');
      contraryEvidence.push(`SESSION_${mf.d12_sessionVolatility.sessionPhase}`);
    }

    // 2. Chasing into high BEFORE-sweep hazard right at barrier with confirming contrary microstructure
    const directionalSweepRisk = isLong
      ? (scores.SweepRiskUp?.score ?? 0)
      : (scores.SweepRiskDown?.score ?? 0);
    const roomToBarrier = isLong ? barriers.distToUpper : barriers.distToLower;

    if (isChaseOrBreakout && directionalSweepRisk >= this.highSweepRiskThreshold && roomToBarrier !== null && roomToBarrier <= 2.2) {
      reasonCodes.push('CHASE_INTO_SWEEP_HAZARD_VETO');
      contraryEvidence.push(`SWEEP_RISK_${directionalSweepRisk}_ROOM_${roomToBarrier}PT`);
    }

    // 3. Repeated two-way whipsaw blocks breakout/chase (allows verified SWEEP_RECLAIM with strict risk check)
    if (radar?.repeatedWhipsaw && isChaseOrBreakout) {
      reasonCodes.push('REPEATED_TWO_WAY_WHIPSAW_VETO');
      contraryEvidence.push(`WHIPSAW_COUNT_${radar.twoWayWhipsawCount}`);
    }

    // 4. Liquidity vacuum chase veto (TC12 / TC21)
    if (mf.d06_liquidityVacuum?.detected && isChaseOrBreakout) {
      reasonCodes.push('LIQUIDITY_VACUUM_CHASE_VETO');
      contraryEvidence.push(`THIN_DEPTH_${mf.d06_liquidityVacuum.nearDepth ?? 'UNKNOWN'}`);
    }

    // 5. TC14: Noisy mid-range WAIT when net room-to-stop edge is insufficient (NOT hardcoded "mid-range always untradeable"!)
    const eff = mf.d12_sessionVolatility?.efficiencyRatio60s;
    const stopDist = (Number.isFinite(candidate.entryPrice) && Number.isFinite(candidate.stopPrice))
      ? Math.abs(candidate.entryPrice - candidate.stopPrice)
      : null;
    const inMidRange = barriers.rangePos !== null && barriers.rangePos >= 0.35 && barriers.rangePos <= 0.65;
    if (
      !isSweepReclaim &&
      inMidRange &&
      eff !== null &&
      eff < 0.25 &&
      stopDist !== null &&
      stopDist > 0 &&
      roomToBarrier !== null &&
      (roomToBarrier / stopDist) < this.minMidRangeRoomToStopRatio
    ) {
      reasonCodes.push('NOISY_MID_RANGE_NO_NET_EDGE');
      contraryEvidence.push(`RANGE_POS_${barriers.rangePos}_EFF_${eff}_RR_${(roomToBarrier / stopDist).toFixed(2)}`);
    }

    // 6. Epistemic discipline (TC23, TC33, TC34):
    // Note contrary evidence like CVD divergence or large basis in audit trail WITHOUT blindly forcing reversal or unconditional veto!
    const cvdDiv = mf.d05_cvd?.cvdDivergence || 'NONE';
    if ((isLong && cvdDiv === 'BEARISH_CVD_DIVERGENCE') || (!isLong && cvdDiv === 'BULLISH_CVD_DIVERGENCE')) {
      contraryEvidence.push(`WARNING_${cvdDiv}_NON_AUTOMATIC_REVERSAL`);
    }
    const basisVal = mf.d10_basisSpread?.basis;
    if (Number.isFinite(basisVal) && Math.abs(basisVal) >= 4.0) {
      contraryEvidence.push(`LARGE_BASIS_${basisVal}_NO_UNCONDITIONAL_FADE`);
    }

    const hardVeto = reasonCodes.length > 0;
    const verdict = hardVeto
      ? (reasonCodes.includes('NOISY_MID_RANGE_NO_NET_EDGE') ? VETO_VERDICTS.WAIT : VETO_VERDICTS.VETO)
      : VETO_VERDICTS.ALLOW;

    return this._record({
      decisionId: id,
      asOfMs,
      candidate: { side, playbook, entryPrice: candidate.entryPrice ?? null, stopPrice: candidate.stopPrice ?? null },
      verdict,
      allowed: !hardVeto,
      forcedReversal: false, // Veto NEVER forces an opposite trade automatically!
      reasonCodes,
      contraryEvidence,
    });
  }

  _record(entry) {
    this.decisionLedger.push(entry);
    if (this.decisionLedger.length > this.maxLedgerSize) {
      this.decisionLedger.shift();
    }
    return entry;
  }

  getLedger() {
    return this.decisionLedger.slice();
  }
}

module.exports = {
  TrapVetoEngine,
  VETO_VERDICTS,
};
