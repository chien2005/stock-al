/**
 * PROJECT 99 — V14.1 / V15 (FR-05): V14 Execution Bridge
 * Safely wires `V14_EXECUTION_ENABLED` into volumeScalper.js with two guarded modes:
 *   1. VETO_GATE (default when enabled): V14 acts as a protective filter vetoing chase/trap/
 *      mid-range/blind-reverse entries from V11.2 1M/5M engines.
 *   2. PRIMARY: V14 EntryContract is the sole entry signal generator forwarded to
 *      AutonomousDayManager.openPosition -> RiskGate -> OrderCoordinator; legacy 5M breakout
 *      and blind auto-reverse paths are locked.
 *
 * Zero-Regression Invariant (FR-09):
 *   When `V14_EXECUTION_ENABLED=false` (default), this bridge is a transparent pass-through.
 */

const entradeConfig = require('../../entrade/entradeConfig');
const { BEHAVIOR_STATES } = require('./behaviorTrapRadar');

const V14_EXECUTION_MODES = Object.freeze({
  VETO_GATE: 'VETO_GATE',
  PRIMARY: 'PRIMARY',
});

class V14ExecutionBridge {
  constructor(options = {}) {
    this.env = options.env || null;
    this.vetoCount = 0;
    this.allowedCount = 0;
    this.primaryExecutedCount = 0;
    this.vetoHistory = [];
  }

  isExecutionEnabled() {
    return entradeConfig.isFlagEnabled('V14_EXECUTION_ENABLED', this.env || process.env);
  }

  getExecutionMode() {
    return entradeConfig.getV14ExecutionMode(this.env || process.env);
  }

  _recordVeto(source, side, reasonCode, detail = null) {
    this.vetoCount += 1;
    const entry = {
      ts: Date.now(),
      source,
      side,
      reasonCode,
      detail,
    };
    this.vetoHistory.push(entry);
    if (this.vetoHistory.length > 200) this.vetoHistory.shift();
    return {
      allowed: false,
      vetoed: true,
      mode: this.getExecutionMode(),
      reasonCode,
      detail,
    };
  }

  /**
   * Evaluates whether a legacy V11.2 entry (1M / 5M Breakout / Auto-Reverse) is allowed to proceed.
   *
   * @param {object} candidate - { source: '1M'|'5M_BREAKOUT'|'AUTO_REVERSE', side: 'LONG'|'SHORT', entryPrice, isReverse, bars, candle }
   * @param {object|null} v14Eval - latest output from V14ShadowRunner.evaluateBar()
   */
  evaluateLegacyEntry(candidate = {}, v14Eval = null) {
    if (!this.isExecutionEnabled()) {
      return {
        allowed: true,
        vetoed: false,
        mode: 'OFF',
        reasonCode: 'V14_EXECUTION_DISABLED_PASSTHROUGH',
      };
    }

    const mode = this.getExecutionMode();
    const source = String(candidate.source || '1M').toUpperCase();
    const side = String(candidate.side || '').toUpperCase();
    const isLong = side === 'LONG';

    // 1. In PRIMARY mode, ALL legacy V11.2 1M/5M/Reverse entries are locked (V14 is sole entry producer)
    if (mode === V14_EXECUTION_MODES.PRIMARY) {
      return this._recordVeto(source, side, 'V14_PRIMARY_MODE_LEGACY_LOCKED', 'Only V14 EntryContract may open entries');
    }

    // 2. Always block blind Auto-Reverse when V14 Execution is enabled (FR-05)
    if (candidate.isReverse === true || source === 'AUTO_REVERSE') {
      return this._recordVeto(source, side, 'V14_VETO_BLIND_REVERSE_BLOCKED', 'Auto-reverse disabled under V14 Execution');
    }

    // 3. Direct Marubozu / Late Impulse chase check (protects 5M Breakout even before V14 shadow snapshot refreshes — TC-10)
    const bars = Array.isArray(candidate.bars) ? candidate.bars : [];
    const recent3 = bars.slice(-3);
    const hasMarubozuChase = recent3.some(b => {
      const openPx = Number(b.open ?? b.close);
      const body = Math.abs(Number(b.close) - openPx);
      const sameDir = isLong ? (Number(b.close) > openPx) : (Number(b.close) < openPx);
      return sameDir && body >= 5.0;
    });
    if (candidate.candle) {
      const cOpen = Number(candidate.candle.open ?? candidate.candle.close);
      const cBody = Math.abs(Number(candidate.candle.close) - cOpen);
      const cSameDir = isLong ? (Number(candidate.candle.close) > cOpen) : (Number(candidate.candle.close) < cOpen);
      if (cSameDir && cBody >= 5.0) {
        return this._recordVeto(source, side, 'V14_VETO_LATE_IMPULSE', `Marubozu body ${cBody.toFixed(1)}pt chase blocked`);
      }
    }
    if (hasMarubozuChase) {
      return this._recordVeto(source, side, 'V14_VETO_LATE_IMPULSE', 'Recent >=5pt Marubozu impulse chase blocked');
    }

    // 4. Inspect latest V14 decision / behavior / regime context
    if (v14Eval) {
      const dec = v14Eval.decision || {};
      const entryLoc = dec.entryLocation || {};
      const radar = v14Eval.behaviorRadar || {};
      const regime = v14Eval.regimeInfo || {};
      const states = Array.isArray(radar.states) ? radar.states : [];
      const reasonCodes = Array.isArray(dec.reasonCodes) ? dec.reasonCodes : [];

      if (dec.halted === true || dec.state === 'DATA_HALT') {
        return this._recordVeto(source, side, 'V14_VETO_DATA_HALT', reasonCodes.join(','));
      }

      if (entryLoc.is_late_entry === true || reasonCodes.some(r => r.includes('LATE_IMPULSE') || r.includes('LATE_ENTRY'))) {
        return this._recordVeto(source, side, 'V14_VETO_LATE_IMPULSE', 'V14 flagged late impulse extension');
      }

      if (entryLoc.is_mid_range === true || regime.range_too_narrow === true || reasonCodes.includes('NO_TRADE_MID_RANGE')) {
        return this._recordVeto(source, side, 'V14_VETO_MID_RANGE_CHOP', 'Mid-range or narrow chop box');
      }

      if (states.includes(BEHAVIOR_STATES.LIQUIDITY_VACUUM)) {
        return this._recordVeto(source, side, 'V14_VETO_LIQUIDITY_VACUUM', 'Thin book liquidity vacuum');
      }

      const relevantTrapRisk = isLong ? Number(radar.long_trap_risk || 0) : Number(radar.short_trap_risk || 0);
      if (relevantTrapRisk >= 0.45) {
        return this._recordVeto(source, side, 'V14_VETO_TRAP_RISK', `Trap risk=${relevantTrapRisk}`);
      }

      const opposingAcceptance = isLong
        ? states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_DOWN)
        : states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_UP);
      if (opposingAcceptance) {
        return this._recordVeto(source, side, 'V14_VETO_COUNTER_ACCEPTANCE', 'Opposing directional acceptance active');
      }

      // 5M Breakout specifically blocked in range/two-sided regimes unless directional acceptance aligns
      if (source === '5M_BREAKOUT') {
        const alignedAcceptance = isLong
          ? states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_UP)
          : states.includes(BEHAVIOR_STATES.DIRECTIONAL_ACCEPTANCE_DOWN);
        const isRangeRegime = ['RANGE_LOW_LIQUIDITY', 'RANGE_NORMAL', 'VOLATILE_TWO_SIDED'].includes(regime.regime);
        if (isRangeRegime && !alignedAcceptance) {
          return this._recordVeto(source, side, 'V14_VETO_5M_BREAKOUT_IN_RANGE', `Regime=${regime.regime} without acceptance`);
        }
      }
    }

    this.allowedCount += 1;
    return {
      allowed: true,
      vetoed: false,
      mode,
      reasonCode: 'V14_VETO_GATE_PASSED',
    };
  }

  /**
   * Builds an AutonomousDayManager-compatible orderPlan from a confirmed V14 EntryContract
   * and executes it ONLY when `V14_EXECUTION_ENABLED=true` and `V14_EXECUTION_MODE=PRIMARY`.
   */
  buildOrderPlanFromContract(v14Eval, { orderTime = null } = {}) {
    const ec = v14Eval?.decision?.entryContract;
    if (!ec || v14Eval?.decision?.action !== 'ENTER') return null;

    const isLong = ec.side === 'LONG';
    const entryPrice = Number(v14Eval.price);
    const stopPrice = Number(ec.stop_price);
    const riskPts = Number(ec.risk_points || Math.abs(entryPrice - stopPrice));
    const tp1Pts = Math.max(entradeConfig.riskRules.tp1Points ?? 4.5, Number(riskPts.toFixed(1)));
    const tp2Pts = Math.max(entradeConfig.riskRules.tp2Points ?? 6.5, Number((riskPts * 1.5).toFixed(1)));
    const tp1 = Number((isLong ? entryPrice + tp1Pts : entryPrice - tp1Pts).toFixed(1));
    const tp2 = Number((isLong ? entryPrice + tp2Pts : entryPrice - tp2Pts).toFixed(1));
    const tp3 = ec.target_zones?.[0]?.price ?? null;

    // If 2-tranche scale-in is enabled on EntryContract, submit TRANCHE_1 quantity first
    const qty = (ec.scale_in_enabled && Array.isArray(ec.tranches) && ec.tranches[0]?.quantity)
      ? ec.tranches[0].quantity
      : ec.position_size;

    return {
      contractId: v14Eval.contract || undefined,
      side: ec.side,
      quantity: qty,
      entryPrice,
      signalPrice: entryPrice,
      slPrice: stopPrice,
      hardStop: stopPrice,
      softStop: Number(ec.invalidation_price_or_zone ?? stopPrice),
      tp1,
      tp2,
      tp3,
      setupId: `V14_${ec.entry_type}`,
      reason: `[V14 PRIMARY] ${ec.trigger} (R:R=${ec.reward_to_risk_after_cost}, SL=${riskPts}đ)`,
      timeframe: '1M',
      orderTime,
      tranches: ec.tranches || null,
    };
  }

  async executePrimaryEntry(v14Eval, dayMgr, execContext = {}) {
    if (!this.isExecutionEnabled() || this.getExecutionMode() !== V14_EXECUTION_MODES.PRIMARY) {
      return { executed: false, reasonCode: 'V14_PRIMARY_MODE_NOT_ACTIVE' };
    }
    if (!dayMgr || typeof dayMgr.openPosition !== 'function') {
      return { executed: false, reasonCode: 'DAY_MANAGER_UNAVAILABLE' };
    }
    const orderPlan = this.buildOrderPlanFromContract(v14Eval, { orderTime: execContext.orderTime });
    if (!orderPlan) {
      return { executed: false, reasonCode: 'NO_VALID_V14_ENTRY_CONTRACT' };
    }
    const pos = await dayMgr.openPosition(orderPlan, {
      enforceReentryCooldown: true,
      ...execContext,
    });
    if (pos) {
      this.primaryExecutedCount += 1;
      return { executed: true, position: pos, orderPlan };
    }
    return { executed: false, reasonCode: 'OMS_REJECTED_OR_PENDING', orderPlan };
  }

  getStats() {
    return {
      enabled: this.isExecutionEnabled(),
      mode: this.isExecutionEnabled() ? this.getExecutionMode() : 'OFF',
      vetoCount: this.vetoCount,
      allowedCount: this.allowedCount,
      primaryExecutedCount: this.primaryExecutedCount,
      recentVetoes: this.vetoHistory.slice(-5),
    };
  }
}

module.exports = {
  V14ExecutionBridge,
  V14_EXECUTION_MODES,
};
