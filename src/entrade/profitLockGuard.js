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
    this.rules = { ...config.riskRules, ...(customRules || {}) };
    this.history = [];
  }

  _computeCandidateLock(currentPrice, positionView) {
    const isLong = positionView.side === 'LONG';
    const entryPrice = Number(positionView.avgEntryPrice ?? positionView.entryPrice);
    const currentStop = Number(positionView.hardStop ?? positionView.currentSL);
    const rawPoints = isLong ? (currentPrice - entryPrice) : (entryPrice - currentPrice);
    const peakProfit = Math.max(Number(positionView.mfe ?? positionView.maxProfitReached ?? 0), rawPoints);
    const trailingStart = this.rules.trailingTriggerPoint || 13.0;

    let candidateSL = currentStop;
    let lockReason = '';

    if (peakProfit >= this.rules.lockTriggerPoint && peakProfit < this.rules.step1_profit) {
      const lockPrice = Number((isLong
        ? entryPrice + this.rules.lockGuaranteedProfit
        : entryPrice - this.rules.lockGuaranteedProfit).toFixed(1));
      if (isLong ? lockPrice > candidateSL : lockPrice < candidateSL) {
        candidateSL = lockPrice;
        lockReason = `Lãi +${peakProfit.toFixed(1)}đ -> Dời SL khóa +${this.rules.lockGuaranteedProfit}đ`;
      }
    } else if (peakProfit >= this.rules.step1_profit && peakProfit < this.rules.step2_profit) {
      const lockPrice = Number((isLong
        ? entryPrice + this.rules.step1_lock
        : entryPrice - this.rules.step1_lock).toFixed(1));
      if (isLong ? lockPrice > candidateSL : lockPrice < candidateSL) {
        candidateSL = lockPrice;
        lockReason = `Lãi +${peakProfit.toFixed(1)}đ -> Nâng SL khóa +${this.rules.step1_lock}đ`;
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
   */
  proposePriceTick(currentPrice, observedAt = Date.now(), positionOverride = null) {
    const pos = positionOverride || this.pos;
    if (!pos || !Number.isFinite(currentPrice)) return null;
    if (Number.isFinite(pos.firstFillTs) && observedAt < pos.firstFillTs) {
      return null;
    }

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
