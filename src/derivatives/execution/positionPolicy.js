/**
 * ╔═══════════════════════════════════════════════════════════════════╗
 * ║  🛡️ VN30F V11.2 — Adaptive Position Policy (Section 15.6 & 15.7)  ║
 * ╠═══════════════════════════════════════════════════════════════════╣
 * ║  Classifies open position thesis state as-of current executable   ║
 * ║  quote and emits pure ExitProposals into single ExitArbiter:      ║
 * ║   - THESIS_INTACT / ADVERSE_TEST / SWEEP_CANDIDATE /              ║
 * ║     RECLAIM_CONFIRMED / EDGE_DECAY / TREND_EXTENSION /            ║
 * ║     EXHAUSTION_CANDIDATE / THESIS_INVALID / HARD_RISK             ║
 * ║  Never widens hardStop; never calls broker directly.              ║
 * ╚═══════════════════════════════════════════════════════════════════╝
 */

const { EXIT_PRIORITY } = require('./exitArbiter');

const THESIS_STATES = Object.freeze({
  THESIS_INTACT: 'THESIS_INTACT',
  ADVERSE_TEST: 'ADVERSE_TEST',
  SWEEP_CANDIDATE: 'SWEEP_CANDIDATE',
  RECLAIM_CONFIRMED: 'RECLAIM_CONFIRMED',
  EDGE_DECAY: 'EDGE_DECAY',
  TREND_EXTENSION: 'TREND_EXTENSION',
  EXHAUSTION_CANDIDATE: 'EXHAUSTION_CANDIDATE',
  THESIS_INVALID: 'THESIS_INVALID',
  HARD_RISK: 'HARD_RISK',
});

class PositionPolicy {
  constructor(options = {}) {
    this.clock = options.clock || { now: () => Date.now() };
  }

  /**
   * Evaluates current open position thesis and emits a pure ExitProposal for ExitArbiter (L12–L20).
   */
  evaluatePosition({
    position,
    currentPrice,
    environment = null,
    structuralSupportIntact = true,
    acceptanceBeyondInvalidation = false,
    singleOppositeCandleOnly = false,
    edgeDecayEvidence = false,
    exhaustionEvidence = false,
    newFavorableSwingStop = null,
    observedAt = null,
  } = {}) {
    const ts = Number.isFinite(observedAt) ? observedAt : this.clock.now();
    if (!position || position.confirmedQty <= 0 || !Number.isFinite(currentPrice)) {
      return { thesisState: THESIS_STATES.THESIS_INTACT, proposal: null };
    }

    const isLong = position.side === 'LONG';
    const hardStopHit = isLong ? currentPrice <= position.hardStop : currentPrice >= position.hardStop;

    // 1. L13: HARD_RISK always overrides every HOLD/soft thesis!
    if (hardStopHit || environment?.volatility === 'SHOCK') {
      return {
        thesisState: THESIS_STATES.HARD_RISK,
        proposal: {
          positionId: position.positionId,
          positionEpoch: position.epoch,
          observedAt: ts,
          ruleId: hardStopHit ? 'POLICY_HARD_STOP' : 'POLICY_SHOCK_SAFETY',
          priority: EXIT_PRIORITY.P0_HARD_RISK,
          action: 'CLOSE',
          closeQty: position.confirmedQty,
          triggerPrice: currentPrice,
          reasonCode: hardStopHit ? 'HARD_STOP_VIOLATED' : 'SHOCK_SAFETY_CLOSE',
          reasonText: hardStopHit
            ? `Hard Stop ${position.hardStop.toFixed(1)} bị chạm tại ${currentPrice.toFixed(1)}`
            : 'Biến động SHOCK vượt ngưỡng an toàn',
        },
      };
    }

    // 2. L14: Acceptance outside structural invalidation -> THESIS_INVALID (P2 CLOSE, no hindsight target!)
    if (acceptanceBeyondInvalidation) {
      return {
        thesisState: THESIS_STATES.THESIS_INVALID,
        proposal: {
          positionId: position.positionId,
          positionEpoch: position.epoch,
          observedAt: ts,
          ruleId: 'POLICY_STRUCTURAL_INVALIDATION',
          priority: EXIT_PRIORITY.P2_INVALIDATION,
          action: 'CLOSE',
          closeQty: position.confirmedQty,
          triggerPrice: currentPrice,
          reasonCode: 'STRUCTURAL_ACCEPTANCE_INVALIDATED',
          reasonText: 'Giá phá vùng cấu trúc và có acceptance ngoài mốc vô hiệu',
        },
      };
    }

    // 3. L18: Observable edge decay / exhaustion near opposing barrier -> P3 CLOSE or TIGHTEN_STOP via ExitArbiter
    if (edgeDecayEvidence || exhaustionEvidence) {
      const policy = position.exitPolicy || 'STRUCTURE';
      const shouldTighten = Number.isFinite(newFavorableSwingStop) &&
        (isLong ? newFavorableSwingStop > position.hardStop : newFavorableSwingStop < position.hardStop);

      if (shouldTighten && policy === 'TREND_RUNNER' && !edgeDecayEvidence) {
        return {
          thesisState: THESIS_STATES.EXHAUSTION_CANDIDATE,
          proposal: {
            positionId: position.positionId,
            positionEpoch: position.epoch,
            observedAt: ts,
            ruleId: 'POLICY_EXHAUSTION_TIGHTEN',
            priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
            action: 'TIGHTEN_STOP',
            newHardStop: newFavorableSwingStop,
            triggerPrice: currentPrice,
            reasonCode: 'EXHAUSTION_TIGHTEN_STOP',
            reasonText: 'Suy yếu động lượng tại cản -> thu hẹp SL bảo vệ',
          },
        };
      }

      return {
        thesisState: edgeDecayEvidence ? THESIS_STATES.EDGE_DECAY : THESIS_STATES.EXHAUSTION_CANDIDATE,
        proposal: {
          positionId: position.positionId,
          positionEpoch: position.epoch,
          observedAt: ts,
          ruleId: edgeDecayEvidence ? 'POLICY_EDGE_DECAY_EXIT' : 'POLICY_EXHAUSTION_EXIT',
          priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
          action: 'CLOSE',
          closeQty: position.confirmedQty,
          triggerPrice: currentPrice,
          reasonCode: edgeDecayEvidence ? 'EDGE_DECAY_EARLY_CLOSE' : 'EXHAUSTION_CLOSE',
          reasonText: 'Đánh mất lợi thế đường giá (Edge Decay / Exhaustion) theo policy đã duyệt',
        },
      };
    }

    // 4. L17: Big trend with single opposite candle while structure holds -> THESIS_INTACT (HOLD)
    if (singleOppositeCandleOnly && structuralSupportIntact) {
      return {
        thesisState: THESIS_STATES.THESIS_INTACT,
        proposal: {
          positionId: position.positionId,
          positionEpoch: position.epoch,
          observedAt: ts,
          ruleId: 'POLICY_TREND_HOLD_SINGLE_OPPOSITE',
          priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
          action: 'HOLD',
          triggerPrice: currentPrice,
          reasonCode: 'SINGLE_OPPOSITE_CANDLE_STRUCTURE_INTACT',
          reasonText: 'Nến ngược đơn lẻ trong trend, cấu trúc giữ nguyên -> HOLD',
        },
      };
    }

    // 5. L12 (Case 11/12/2026: LONG 1760 -> 1755.9 while hardStop & support intact): ADVERSE_TEST -> conditional HOLD (never widen hardStop!)
    const unrealizedPts = isLong ? (currentPrice - position.avgEntryPrice) : (position.avgEntryPrice - currentPrice);
    if (unrealizedPts < 0 && structuralSupportIntact) {
      return {
        thesisState: THESIS_STATES.ADVERSE_TEST,
        proposal: {
          positionId: position.positionId,
          positionEpoch: position.epoch,
          observedAt: ts,
          ruleId: 'POLICY_ADVERSE_TEST_HOLD',
          priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
          action: 'HOLD',
          triggerPrice: currentPrice,
          reasonCode: 'ADVERSE_TEST_HARD_STOP_AND_SUPPORT_INTACT',
          reasonText: 'Kiểm định bất lợi trong biên chịu rủi ro, Hard Stop & vùng hỗ trợ giữ nguyên -> HOLD',
        },
      };
    }

    // 6. L20: Optional favorable swing tighten (widening is explicitly rejected!)
    if (Number.isFinite(newFavorableSwingStop)) {
      const isWidening = isLong
        ? newFavorableSwingStop < position.hardStop
        : newFavorableSwingStop > position.hardStop;
      if (isWidening) {
        return {
          thesisState: THESIS_STATES.THESIS_INTACT,
          rejectedReasonCode: 'STOP_WIDENING_FORBIDDEN',
          proposal: {
            positionId: position.positionId,
            positionEpoch: position.epoch,
            observedAt: ts,
            ruleId: 'POLICY_HOLD_NO_WIDEN',
            priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
            action: 'HOLD',
            triggerPrice: currentPrice,
            reasonCode: 'STOP_WIDENING_FORBIDDEN',
            reasonText: 'Từ chối nới rộng Hard Stop bất lợi',
          },
        };
      }
      if (isLong ? newFavorableSwingStop > position.hardStop : newFavorableSwingStop < position.hardStop) {
        return {
          thesisState: THESIS_STATES.TREND_EXTENSION,
          proposal: {
            positionId: position.positionId,
            positionEpoch: position.epoch,
            observedAt: ts,
            ruleId: 'POLICY_SWING_TRAIL',
            priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
            action: 'TIGHTEN_STOP',
            newHardStop: newFavorableSwingStop,
            triggerPrice: currentPrice,
            reasonCode: 'TREND_EXTENSION_SWING_TRAIL',
            reasonText: `Dời SL thuận chiều theo swing mới ${newFavorableSwingStop.toFixed(1)}`,
          },
        };
      }
    }

    return {
      thesisState: THESIS_STATES.THESIS_INTACT,
      proposal: {
        positionId: position.positionId,
        positionEpoch: position.epoch,
        observedAt: ts,
        ruleId: 'POLICY_HOLD',
        priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
        action: 'HOLD',
        triggerPrice: currentPrice,
        reasonCode: 'THESIS_INTACT',
        reasonText: 'Luận điểm giữ nguyên',
      },
    };
  }
}

module.exports = {
  PositionPolicy,
  THESIS_STATES,
};
