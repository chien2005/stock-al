/**
 * Profit Lock Guard Engine (V11 M3 Refactored)
 * - Pure proposal API (proposePriceTick / proposeCandleClose) for ExitArbiter (no side effects).
 * - Preserves evaluatePriceTick / evaluateCandleCloseSL compatibility with strict monotonic SL invariant.
 * - Never claims guaranteed max loss or "100% no loss" (gap/slippage can exceed trigger).
 */

const config = require('./entradeConfig');
const { EXIT_PRIORITY } = require('../derivatives/execution/exitArbiter');

class ProfitLockGuard {
  constructor(position, customRules = null) {
    this.pos = position;
    this.rules = {
      ...config.riskRules,
      ...(customRules || {}),
      ...(position?.harvestRules || {}),
    };
    this.history = [];
  }

  /**
   * Computes integer partial take-profit quantity (e.g. V16 Asymmetric 4+1: TP1 80% -> 4/5 HĐ, leaving 1/5 HĐ Runner).
   * Always leaves at least 1 runner contract open until TP3 target or reversal.
   */
  computeScaleOutQty(positionView, stage) {
    const confirmedQty = Number(positionView.confirmedQty ?? positionView.quantity ?? 1);
    if (!Number.isInteger(confirmedQty) || confirmedQty < 2) return 0;

    if (stage === 'HALF_SL') {
      const ratio = this.rules.halfSlCutRatio ?? 0.6;
      if (ratio <= 0) return 0;
      const rawQty = Math.round(confirmedQty * ratio);
      return Math.min(confirmedQty - 1, Math.max(1, rawQty));
    }

    const initialQty = Number.isInteger(positionView.initialQty) && positionView.initialQty >= confirmedQty
      ? positionView.initialQty
      : confirmedQty;

    // Nếu trước TP1 vị thế bị hạ bớt (do 50% SL hoặc trader/margin chốt tay còn 2,3,4 HĐ) -> tính theo số HĐ thực tế đang cầm
    const baseQty = (stage === 'TP1' && !positionView.tp1Hit && confirmedQty < initialQty)
      ? confirmedQty
      : initialQty;

    const ratio = stage === 'TP1'
      ? (this.rules.tp1ScaleOutRatio ?? 0.6)
      : (this.rules.tp2ScaleOutRatio ?? 0.2);

    if (!Number.isFinite(ratio) || ratio <= 0) return 0;

    const rawQty = Math.round(baseQty * ratio);
    if (rawQty <= 0) return 0;
    return Math.min(confirmedQty - 1, Math.max(1, rawQty));
  }

  _resolveTp1LockPrice(positionView, entryPrice, currentStop) {
    const isLong = positionView.side === 'LONG';
    const initialQty = Number(positionView.initialQty ?? positionView.confirmedQty ?? positionView.quantity ?? 1);

    // V16 1-Contract Sniper Account: khi đi đúng 1 HĐ duy nhất, đạt TP1 khóa lãi dương +1.2đ thay vì để âm
    if (initialQty === 1 && Number.isFinite(this.rules.singleContractTp1LockOffset)) {
      const oneC = this.rules.singleContractTp1LockOffset;
      return {
        lockPrice: Number((isLong ? entryPrice + oneC : entryPrice - oneC).toFixed(1)),
        offsetPts: oneC,
      };
    }

    const explicitOffset = Number.isFinite(this.rules.tp1LockOffset)
      ? this.rules.tp1LockOffset
      : (Number.isFinite(this.rules.lockGuaranteedProfit) ? this.rules.lockGuaranteedProfit : null);

    if (explicitOffset !== null) {
      return {
        lockPrice: Number((isLong ? entryPrice + explicitOffset : entryPrice - explicitOffset).toFixed(1)),
        offsetPts: explicitOffset,
      };
    }

    // FR-04: Move SL to entry - 0.3R (LONG) / entry + 0.3R (SHORT) instead of tight BE 0.0đ
    const initialStop = Number(positionView.initialHardStop ?? positionView.initialSL ?? currentStop);
    const initialRisk = Number.isFinite(initialStop) ? Math.abs(entryPrice - initialStop) : 4.0;
    const riskFraction = Number.isFinite(this.rules.tp1LockRiskFraction) ? this.rules.tp1LockRiskFraction : 0.3;
    const bufferR = Number((Math.max(0.5, initialRisk) * riskFraction).toFixed(1));
    const lockPrice = Number((isLong ? entryPrice - bufferR : entryPrice + bufferR).toFixed(1));
    return {
      lockPrice,
      offsetPts: -bufferR,
    };
  }

  _computeCandidateLock(currentPrice, positionView) {
    const isLong = positionView.side === 'LONG';
    const entryPrice = Number(positionView.avgEntryPrice ?? positionView.entryPrice);
    const currentStop = Number(positionView.hardStop ?? positionView.currentSL);
    const rawPoints = isLong ? (currentPrice - entryPrice) : (entryPrice - currentPrice);
    const peakProfit = Math.max(Number(positionView.mfe ?? positionView.maxProfitReached ?? 0), rawPoints);
    const trailingStart = this.rules.trailingTriggerPoint || 13.0;
    const tp1Trigger = this.rules.tp1Points ?? this.rules.lockTriggerPoint ?? 4.5;
    const tp2Trigger = this.rules.tp2Points ?? this.rules.step1_profit ?? 6.5;
    const tp2Lock = this.rules.tp2LockOffset ?? this.rules.step1_lock ?? 4.0;

    let candidateSL = currentStop;
    let lockReason = '';

    if (peakProfit >= tp1Trigger && peakProfit < tp2Trigger) {
      const { lockPrice, offsetPts } = this._resolveTp1LockPrice(positionView, entryPrice, currentStop);
      if (isLong ? lockPrice > candidateSL : lockPrice < candidateSL) {
        candidateSL = lockPrice;
        lockReason = offsetPts === 0
          ? `Lãi +${peakProfit.toFixed(1)}đ (TP1) -> Dời SL về giá vốn ${lockPrice.toFixed(1)}`
          : (offsetPts < 0
            ? `Lãi +${peakProfit.toFixed(1)}đ (TP1) -> Dời SL giảm rủi ro về ${lockPrice.toFixed(1)} (${offsetPts.toFixed(1)}đ / -0.3R)`
            : `Lãi +${peakProfit.toFixed(1)}đ -> Dời SL khóa +${offsetPts}đ`);
      }
    } else if (peakProfit >= tp2Trigger && peakProfit < this.rules.step2_profit) {
      const lockPrice = Number((isLong
        ? entryPrice + tp2Lock
        : entryPrice - tp2Lock).toFixed(1));
      if (isLong ? lockPrice > candidateSL : lockPrice < candidateSL) {
        candidateSL = lockPrice;
        lockReason = `Lãi +${peakProfit.toFixed(1)}đ (TP2) -> Nâng SL về giá vốn +${tp2Lock}đ (${lockPrice.toFixed(1)})`;
      }
    } else if (peakProfit >= this.rules.step2_profit && peakProfit < this.rules.step3_profit) {
      const lockPrice = Number((isLong
        ? entryPrice + this.rules.step2_lock
        : entryPrice - this.rules.step2_lock).toFixed(1));
      if (isLong ? lockPrice > candidateSL : lockPrice < candidateSL) {
        candidateSL = lockPrice;
        lockReason = `Lãi +${peakProfit.toFixed(1)}đ -> Nâng SL khóa +${this.rules.step2_lock}đ`;
      }
    } else if (peakProfit >= this.rules.step3_profit && peakProfit < trailingStart) {
      const lockPrice = Number((isLong
        ? entryPrice + this.rules.step3_lock
        : entryPrice - this.rules.step3_lock).toFixed(1));
      if (isLong ? lockPrice > candidateSL : lockPrice < candidateSL) {
        candidateSL = lockPrice;
        lockReason = `Lãi +${peakProfit.toFixed(1)}đ -> Nâng SL khóa +${this.rules.step3_lock}đ`;
      }
    } else if (peakProfit >= trailingStart) {
      // Anchor trailing from peak favorable excursion price so retracement never loosens candidateSL
      const peakPrice = isLong ? (entryPrice + peakProfit) : (entryPrice - peakProfit);
      const trailingSL = Number((isLong
        ? peakPrice - this.rules.trailingDistance
        : peakPrice + this.rules.trailingDistance).toFixed(1));
      if (isLong ? trailingSL > candidateSL : trailingSL < candidateSL) {
        candidateSL = trailingSL;
        lockReason = `Sóng lớn +${peakProfit.toFixed(1)}đ -> Trailing SL ${candidateSL.toFixed(1)}`;
      }
    }

    return {
      rawPoints,
      peakProfit,
      currentStop,
      candidateSL,
      isImproved: candidateSL !== currentStop && (isLong ? candidateSL > currentStop : candidateSL < currentStop),
      lockReason,
    };
  }

  /**
   * Pure V11 proposal generator for ExitArbiter (zero direct state mutation).
   * Handles 3-tier TP1 (+3.0đ: 60% & BE SL), TP2 (+6.5đ: 20% & BE+4.0đ SL),
   * TP3 (final runner target), and monotonic trailing stop above TP2.
   */
  proposePriceTick(currentPrice, observedAt = Date.now(), positionOverride = null) {
    const pos = positionOverride || this.pos;
    if (!pos || !Number.isFinite(currentPrice)) return null;
    if (Number.isFinite(pos.firstFillTs) && observedAt < pos.firstFillTs) {
      return null;
    }

    const isLong = pos.side === 'LONG';
    const entryPrice = Number(pos.avgEntryPrice ?? pos.entryPrice);
    const hardStop = Number(pos.hardStop ?? pos.currentSL);
    const rawPoints = Number((isLong ? (currentPrice - entryPrice) : (entryPrice - currentPrice)).toFixed(4));
    const tp1Pts = this.rules.tp1Points ?? 4.5;
    const tp2Pts = this.rules.tp2Points ?? 6.5;
    const tp2Lock = this.rules.tp2LockOffset ?? 4.0;
    const zoneTol = Number.isFinite(this.rules.milestoneTolerancePts) ? Math.max(0, this.rules.milestoneTolerancePts) : 0.2;

    // 0. Quản trị rủi ro 50% SL (mặc định OFF theo FR-04; chỉ chạy khi halfSlCutEnabled === true)
    const confirmedQty = Number(pos.confirmedQty ?? pos.quantity ?? 1);
    const isLosingStop = Number.isFinite(hardStop) && (isLong ? hardStop < entryPrice : hardStop > entryPrice);
    if (
      this.rules.halfSlCutEnabled === true &&
      !pos.halfSlCutDone &&
      !pos.tp1Hit &&
      !pos.isLocked &&
      isLosingStop &&
      Number.isInteger(confirmedQty) &&
      confirmedQty >= 2
    ) {
      const slDistance = Number((isLong ? (entryPrice - hardStop) : (hardStop - entryPrice)).toFixed(4));
      const minSlForHalfCut = Number.isFinite(this.rules.halfSlMinSlPts) ? this.rules.halfSlMinSlPts : 1.5;
      const adversePts = Number((-rawPoints).toFixed(4));
      const halfThreshold = Number(Math.max(1.0, (slDistance * (this.rules.halfSlThresholdRatio ?? 0.5)) - zoneTol).toFixed(4));
      if (slDistance >= minSlForHalfCut && adversePts >= halfThreshold && adversePts < slDistance) {
        const cutQty = this.computeScaleOutQty(pos, 'HALF_SL');
        if (cutQty > 0) {
          return {
            positionId: pos.positionId || pos.id,
            positionEpoch: pos.epoch ?? 1,
            observedAt,
            ruleId: 'HALF_SL_RISK_REDUCE_60',
            priority: EXIT_PRIORITY.P2_INVALIDATION,
            action: 'REDUCE',
            closeQty: cutQty,
            tpMilestone: 'HALF_SL',
            triggerPrice: currentPrice,
            reasonCode: 'HALF_SL_PARTIAL_CUT',
            reasonText: `Giá đi ngược đạt 50% SL (${currentPrice.toFixed(1)} | -${adversePts.toFixed(1)}đ / -${slDistance.toFixed(1)}đ) -> Tự động hạ 60% (${cutQty} HĐ), giữ ${confirmedQty - cutQty} HĐ tới SL ${hardStop.toFixed(1)}`,
          };
        }
      }
    }

    // 1. TP1 (mặc định +4.5đ, chốt 40% & dời SL lên entry - 0.3R; hoặc theo custom rules)
    if (!pos.tp1Hit && rawPoints >= (tp1Pts - zoneTol)) {
      const tp1Qty = this.computeScaleOutQty(pos, 'TP1');
      const { lockPrice: tp1StopPrice, offsetPts } = this._resolveTp1LockPrice(pos, entryPrice, hardStop);
      const safeTp1Stop = (isLong ? tp1StopPrice > hardStop : tp1StopPrice < hardStop) ? tp1StopPrice : hardStop;
      const pctLabel = Math.round((this.rules.tp1ScaleOutRatio ?? 0.4) * 100);
      if (tp1Qty > 0) {
        return {
          positionId: pos.positionId || pos.id,
          positionEpoch: pos.epoch ?? 1,
          observedAt,
          ruleId: 'TP1_SCALE_OUT_60',
          priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
          action: 'REDUCE',
          closeQty: tp1Qty,
          newHardStop: safeTp1Stop,
          newSoftStop: safeTp1Stop,
          tpMilestone: 'TP1',
          triggerPrice: currentPrice,
          reasonCode: 'TP1_PARTIAL_TAKE_PROFIT',
          reasonText: offsetPts === 0
            ? `Đạt TP1 (+${rawPoints.toFixed(1)}đ >= +${tp1Pts}đ) -> Chốt ${pctLabel}% (${tp1Qty} HĐ) & dời SL về giá vốn ${safeTp1Stop.toFixed(1)}`
            : `Đạt TP1 (+${rawPoints.toFixed(1)}đ >= +${tp1Pts}đ) -> Chốt ${pctLabel}% (${tp1Qty} HĐ) & dời SL về ${safeTp1Stop.toFixed(1)}`,
        };
      }
      // 1 HĐ duy nhất: không chia lẻ, dời SL theo mức tối ưu (kể cả khi nằm trong dải dung sai ±0.2đ của TP1)
      const calc = this._computeCandidateLock(currentPrice, pos);
      const milestone = rawPoints >= (tp2Pts - zoneTol) ? 'TP2' : 'TP1';
      const targetSL = calc.isImproved
        ? calc.candidateSL
        : (safeTp1Stop !== hardStop ? safeTp1Stop : hardStop);
      const slImproved = targetSL !== hardStop && (isLong ? targetSL > hardStop : targetSL < hardStop);
      if (slImproved) {
        return {
          positionId: pos.positionId || pos.id,
          positionEpoch: pos.epoch ?? 1,
          observedAt,
          ruleId: milestone === 'TP2' ? 'TP2_PROFIT_LOCK_4PTS' : 'TP1_BREAKEVEN_LOCK',
          priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
          action: 'TIGHTEN_STOP',
          newHardStop: targetSL,
          newSoftStop: targetSL,
          tpMilestone: milestone,
          triggerPrice: currentPrice,
          reasonCode: milestone === 'TP2' ? 'TP2_PROFIT_LOCK_4PTS' : 'TP1_BREAKEVEN_LOCK',
          reasonText: calc.lockReason || `Đạt TP1 (+${rawPoints.toFixed(1)}đ) -> Nâng SL khóa về ${targetSL.toFixed(1)}`,
        };
      }
    }

    // 2. TP2 (+6.5đ, vùng kích hoạt >= +6.3đ theo sai số ±0.2đ): Chốt 20% (1/5 HĐ) và dời SL về giá vốn + 4.0đ (gần sát TP1)
    if (!pos.tp2Hit && rawPoints >= (tp2Pts - zoneTol)) {
      const tp2Qty = this.computeScaleOutQty(pos, 'TP2');
      const tp2LockStop = Number((isLong ? entryPrice + tp2Lock : entryPrice - tp2Lock).toFixed(1));
      if (tp2Qty > 0) {
        return {
          positionId: pos.positionId || pos.id,
          positionEpoch: pos.epoch ?? 1,
          observedAt,
          ruleId: 'TP2_SCALE_OUT_20',
          priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
          action: 'REDUCE',
          closeQty: tp2Qty,
          newHardStop: tp2LockStop,
          newSoftStop: tp2LockStop,
          tpMilestone: 'TP2',
          triggerPrice: currentPrice,
          reasonCode: 'TP2_PARTIAL_TAKE_PROFIT',
          reasonText: `Đạt TP2 (+${rawPoints.toFixed(1)}đ >= +${tp2Pts}đ) -> Chốt 20% (${tp2Qty} HĐ) & dời SL về giá vốn +${tp2Lock}đ (${tp2LockStop.toFixed(1)})`,
        };
      }
      // Chỉ còn 1 HĐ runner: giữ 1 HĐ runner & nâng SL về giá vốn +4đ (bao gồm dải dung sai ±0.2đ của TP2)
      const calc = this._computeCandidateLock(currentPrice, pos);
      const targetTp2SL = calc.isImproved ? calc.candidateSL : tp2LockStop;
      const tp2Improved = targetTp2SL !== hardStop && (isLong ? targetTp2SL > hardStop : targetTp2SL < hardStop);
      if (tp2Improved) {
        return {
          positionId: pos.positionId || pos.id,
          positionEpoch: pos.epoch ?? 1,
          observedAt,
          ruleId: 'TP2_PROFIT_LOCK_4PTS',
          priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
          action: 'TIGHTEN_STOP',
          newHardStop: targetTp2SL,
          newSoftStop: targetTp2SL,
          tpMilestone: 'TP2',
          triggerPrice: currentPrice,
          reasonCode: 'TP2_PROFIT_LOCK_4PTS',
          reasonText: calc.lockReason || `Đạt TP2 (+${rawPoints.toFixed(1)}đ) -> Nâng SL Runner lên ${targetTp2SL.toFixed(1)}`,
        };
      }
    }

    // 3. TP3 (1 HĐ runner đạt vùng TP target theo plan, cho phép sai số ±0.2đ): Chốt hết vị thế còn lại -> đưa TK về FLAT
    if (pos.tp2Hit && Number.isFinite(pos.tp3)) {
      const tp3Reached = isLong ? currentPrice >= (pos.tp3 - zoneTol) : currentPrice <= (pos.tp3 + zoneTol);
      if (tp3Reached) {
        return {
          positionId: pos.positionId || pos.id,
          positionEpoch: pos.epoch ?? 1,
          observedAt,
          ruleId: 'TP3_TARGET_EXIT',
          priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
          action: 'CLOSE',
          closeQty: pos.confirmedQty,
          triggerPrice: currentPrice,
          reasonCode: 'TP3_TARGET_HIT',
          reasonText: `Đạt mục tiêu TP3 (${pos.tp3.toFixed(1)} | +${rawPoints.toFixed(1)}đ) -> Chốt toàn bộ ${pos.confirmedQty} HĐ còn lại`,
        };
      }
    }

    // 4. Monotonic trailing stop sau TP2 (+9.5đ / +12.0đ / +13.0đ+)
    const calc = this._computeCandidateLock(currentPrice, pos);
    if (calc.isImproved) {
      return {
        positionId: pos.positionId || pos.id,
        positionEpoch: pos.epoch ?? 1,
        observedAt,
        ruleId: 'PROFIT_LOCK_STEP_TRAIL',
        priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
        action: 'TIGHTEN_STOP',
        newHardStop: calc.candidateSL,
        newSoftStop: calc.candidateSL,
        triggerPrice: currentPrice,
        reasonCode: 'PROFIT_LOCK_TIGHTEN_STOP',
        reasonText: calc.lockReason,
      };
    }

    return {
      positionId: pos.positionId || pos.id,
      positionEpoch: pos.epoch ?? 1,
      observedAt,
      ruleId: 'PROFIT_LOCK_HOLD',
      priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
      action: 'HOLD',
      triggerPrice: currentPrice,
      reasonCode: 'PROFIT_LOCK_HOLD',
      reasonText: '',
    };
  }

  /**
   * Backwards-compatible evaluator (used by baseline repro S11 & legacy tests).
   */
  evaluatePriceTick(currentPrice) {
    const isLong = this.pos.side === 'LONG';
    const rawPoints = isLong
      ? (currentPrice - this.pos.entryPrice)
      : (this.pos.entryPrice - currentPrice);

    if (rawPoints > (this.pos.maxProfitReached || 0)) {
      this.pos.maxProfitReached = rawPoints;
    }

    const hardBuffer = this.rules.emergencyHardSLBuffer || 1.2;
    const useCloseConfirm = Boolean(this.rules.closeConfirmInitialSL) && !this.pos.isLocked;

    if (useCloseConfirm) {
      const emergencySL = isLong
        ? Number((this.pos.initialSL - hardBuffer).toFixed(1))
        : Number((this.pos.initialSL + hardBuffer).toFixed(1));
      const isEmergencyHit = isLong ? (currentPrice <= emergencySL) : (currentPrice >= emergencySL);
      if (isEmergencyHit) {
        const netPoints = isLong ? (currentPrice - this.pos.entryPrice) : (this.pos.entryPrice - currentPrice);
        const netAfterFee = netPoints - this.rules.taxFeePerContract;
        return {
          action: 'STOP_OUT',
          exitPrice: currentPrice,
          netPoints,
          netAfterFee,
          reason: `🚨 Cắt khẩn cấp (vượt SL cấu trúc ${this.pos.currentSL.toFixed(1)} -> chạm HardStop ${emergencySL.toFixed(1)})`,
        };
      }
    } else {
      const isStopHit = isLong
        ? (currentPrice <= this.pos.currentSL)
        : (currentPrice >= this.pos.currentSL);

      if (isStopHit) {
        const netPoints = isLong ? (currentPrice - this.pos.entryPrice) : (this.pos.entryPrice - currentPrice);
        const netAfterFee = netPoints - this.rules.taxFeePerContract;
        return {
          action: 'STOP_OUT',
          exitPrice: currentPrice,
          netPoints,
          netAfterFee,
          reason: `Chạm SL tại ${this.pos.currentSL.toFixed(1)} (Khớp ước tính: ${currentPrice.toFixed(1)} | Ròng tạm tính: ${netAfterFee > 0 ? '+' : ''}${netAfterFee.toFixed(1)}đ)`,
        };
      }
    }

    const calc = this._computeCandidateLock(currentPrice, this.pos);
    if (calc.isImproved) {
      const oldSL = this.pos.currentSL;
      this.pos.currentSL = calc.candidateSL;
      this.pos.isLocked = true;
      this.history.push({ time: new Date(), oldSL, newSL: calc.candidateSL, reason: calc.lockReason });

      return {
        action: 'UPDATE_SL',
        newSL: calc.candidateSL,
        reason: calc.lockReason,
      };
    }

    return { action: 'HOLD', currentProfit: rawPoints };
  }

  evaluateCandleCloseSL(closePrice) {
    if (!Number.isFinite(closePrice)) return { action: 'HOLD' };
    const isLong = this.pos.side === 'LONG';
    const isCloseBreach = isLong
      ? (closePrice <= this.pos.currentSL)
      : (closePrice >= this.pos.currentSL);

    if (!isCloseBreach) return { action: 'HOLD' };

    const netPoints = isLong ? (closePrice - this.pos.entryPrice) : (this.pos.entryPrice - closePrice);
    const netAfterFee = netPoints - this.rules.taxFeePerContract;
    return {
      action: 'STOP_OUT',
      exitPrice: closePrice,
      netPoints,
      netAfterFee,
      reason: `🛑 Đóng nến 1M xác nhận phá SL ${this.pos.currentSL.toFixed(1)} (Close ${closePrice.toFixed(1)} | Ròng tạm tính: ${netAfterFee > 0 ? '+' : ''}${netAfterFee.toFixed(1)}đ)`,
    };
  }
}

module.exports = ProfitLockGuard;
