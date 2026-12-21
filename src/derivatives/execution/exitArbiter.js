/**
 * V11 M3 — Single-Owner Exit Arbiter (Section 7.1, A05, A08, A15, A16, S04–S09)
 * Priority hierarchy:
 *   P0 (0): Hard risk / margin / emergency (hardStop breached intra-bar, post-fill drift, margin)
 *   P1 (1): Session / operational safety (EOD cutoff, feed-lost protection)
 *   P2 (2): Validated setup invalidation (bar close after fillTs breaching softStop / structure)
 *   P3 (3): Profit / target / trailing stop tighten / time-stop
 *   P4 (4): Advisory evidence (1M climax volume, 5M opposite high volume — NEVER direct unconditional CLOSE)
 *
 * Invariants:
 *   - At most ONE close intent emitted per (positionId, epoch); all others journaled as suppressed.
 *   - Pre-fill ticks and pre-fill bar extremes (barOpenTs < fillTs) NEVER trigger stop or MFE/MAE (S06).
 *   - 1-contract fractional scale-out (e.g. 50% of 1 = 0.5) rejected; deterministic integer HOLD/CLOSE (S09).
 *   - Trailing stop updates are strictly monotonic and take effect only on subsequent ticks (S08).
 */

const EXIT_PRIORITY = Object.freeze({
  P0_HARD_RISK: 0,
  P1_OPERATIONAL: 1,
  P2_INVALIDATION: 2,
  P3_PROFIT_MGMT: 3,
  P4_ADVISORY: 4,
});

const ACTION_WEIGHT = Object.freeze({
  CLOSE: 4,
  REDUCE: 3,
  TIGHTEN_STOP: 2,
  HOLD: 1,
});

class ExitArbiter {
  constructor(options = {}) {
    this.positionStore = options.positionStore || null;
    this.coordinator = options.coordinator || null;
    this.journal = options.journal || null;
    this.clock = options.clock || { now: () => Date.now() };
    // Policy when scale-out is requested on 1 contract: 'HOLD' (keep runner & rely on monotonic stop) or 'CLOSE'
    this.singleContractScaleOutPolicy = options.singleContractScaleOutPolicy || 'HOLD';
    this._closedEpochs = new Set(); // `${positionId}:${epoch}`
  }

  _epochKey(position) {
    return `${position.positionId}:${position.epoch ?? 1}`;
  }

  hasIssuedCloseForPosition(position) {
    if (!position) return false;
    return this._closedEpochs.has(this._epochKey(position));
  }

  resetEpochTracking() {
    this._closedEpochs.clear();
  }

  clearClosedEpoch(position) {
    if (!position) return;
    this._closedEpochs.delete(this._epochKey(position));
  }

  /**
   * Builds proposals from an incoming live/replay tick and runs arbitration.
   * Respects temporal ordering: pre-fill ticks are ignored; monotonic stops apply only after stopEffectiveFromTs.
   */
  arbitrateTick({
    position = this.positionStore?.position,
    price,
    bid = null,
    ask = null,
    observedAt = null,
    contractId = null,
    profitGuard = null,
    extraProposals = [],
  } = {}) {
    const ts = Number.isFinite(observedAt) ? observedAt : this.clock.now();
    if (!position || position.confirmedQty <= 0) {
      return { action: 'HOLD', reasonCode: 'NO_OPEN_POSITION', suppressedProposals: [] };
    }

    if (contractId && position.contractId && contractId !== position.contractId) {
      return { action: 'HOLD', reasonCode: 'CONTRACT_MISMATCH_IGNORED', suppressedProposals: [] };
    }

    // S06 / A08: Ignore pre-fill ticks
    if (ts < position.firstFillTs) {
      return { action: 'HOLD', reasonCode: 'PREFILL_EVENT_IGNORED', suppressedProposals: [] };
    }

    const isLong = position.side === 'LONG';
    const execPrice = isLong
      ? (Number.isFinite(bid) && bid > 0 ? bid : price)
      : (Number.isFinite(ask) && ask > 0 ? ask : price);

    if (!Number.isFinite(execPrice) || execPrice <= 0) {
      return { action: 'HOLD', reasonCode: 'INVALID_TICK_PRICE', suppressedProposals: [] };
    }

    // Update post-fill MFE/MAE in PositionStore if attached
    if (this.positionStore) {
      this.positionStore.recordMarketQuote({ price: execPrice, bid, ask, eventTs: ts, contractId });
    }

    const proposals = [];

    // 1. P0 Hard Risk Stop check (always active from firstFillTs; never waits for bar close — S05!)
    const hardStopHit = isLong ? execPrice <= position.hardStop : execPrice >= position.hardStop;
    if (hardStopHit) {
      proposals.push({
        positionId: position.positionId,
        positionEpoch: position.epoch,
        observedAt: ts,
        ruleId: 'HARD_RISK_STOP',
        priority: EXIT_PRIORITY.P0_HARD_RISK,
        action: 'CLOSE',
        closeQty: position.confirmedQty,
        triggerPrice: execPrice,
        reasonCode: 'HARD_STOP_VIOLATED',
        reasonText: `Chạm Hard Stop ${position.hardStop.toFixed(1)} tại ${execPrice.toFixed(1)}`,
      });
    } else if (Number.isFinite(position.softStop)) {
      // S04: Intra-bar wick touching softStop while hardStop is intact -> explicit HOLD proposal
      const softTouched = isLong ? execPrice <= position.softStop : execPrice >= position.softStop;
      if (softTouched) {
        proposals.push({
          positionId: position.positionId,
          positionEpoch: position.epoch,
          observedAt: ts,
          ruleId: 'SOFT_STOP_WICK_FILTER',
          priority: EXIT_PRIORITY.P3_PROFIT_MGMT,
          action: 'HOLD',
          triggerPrice: execPrice,
          reasonCode: 'SOFT_WICK_HELD_BY_HARD_STOP',
          reasonText: `Râu chạm Soft Stop ${position.softStop.toFixed(1)} nhưng chưa vi phạm Hard Stop ${position.hardStop.toFixed(1)}`,
        });
      }
    }

    // 2. ProfitLockGuard pure proposal (P3 trailing / step lock)
    if (profitGuard && typeof profitGuard.proposePriceTick === 'function') {
      const guardProposal = profitGuard.proposePriceTick(execPrice, ts, position);
      if (guardProposal) {
        proposals.push(guardProposal);
      }
    }

    for (const ep of extraProposals) {
      if (ep) proposals.push(ep);
    }

    return this.arbitrateProposals(position, proposals, ts);
  }

  /**
   * Arbitrates a closed bar (M1 or M5) plus any indicator/climax/5M proposals.
   * S06 invariant: if bar opened before firstFillTs, pre-fill high/low extremes are excluded;
   * if bar closed at or before firstFillTs, the entire bar is excluded.
   */
  arbitrateClosedBar({
    position = this.positionStore?.position,
    bar,
    timeframe = '1M',
    observedAt = null,
    contractId = null,
    extraProposals = [],
  } = {}) {
    const ts = Number.isFinite(observedAt) ? observedAt : (bar?.closeTs || this.clock.now());
    if (!position || position.confirmedQty <= 0) {
      return { action: 'HOLD', reasonCode: 'NO_OPEN_POSITION', suppressedProposals: [] };
    }
    if (contractId && position.contractId && contractId !== position.contractId) {
      return { action: 'HOLD', reasonCode: 'CONTRACT_MISMATCH_IGNORED', suppressedProposals: [] };
    }
    if (!bar || !Number.isFinite(bar.close)) {
      return { action: 'HOLD', reasonCode: 'INVALID_BAR', suppressedProposals: [] };
    }

    const intervalMs = timeframe === '5M' ? 300000 : 60000;
    const barOpenTs = Number.isFinite(bar.openTs)
      ? bar.openTs
      : (Number.isFinite(bar.timestamp) ? bar.timestamp * 1000 : ts - intervalMs);
    const barCloseTs = Number.isFinite(bar.closeTs) ? bar.closeTs : barOpenTs + intervalMs;

    // A08 / S06: Bar finished at or before fill -> completely pre-fill!
    if (barCloseTs <= position.firstFillTs) {
      return {
        action: 'HOLD',
        reasonCode: 'PREFILL_BAR_IGNORED',
        prefillFiltered: true,
        suppressedProposals: [],
      };
    }

    const barOpenedBeforeFill = barOpenTs < position.firstFillTs;
    const isLong = position.side === 'LONG';

    // Only update MFE/MAE from bar close (NEVER from bar.high / bar.low if bar opened before fill! S06)
    if (this.positionStore) {
      if (!barOpenedBeforeFill && Number.isFinite(bar.high) && Number.isFinite(bar.low)) {
        // Post-fill full bar: check adverse first, then favorable on executable approximation
        this.positionStore.recordMarketQuote({ price: isLong ? bar.low : bar.high, eventTs: barCloseTs });
        this.positionStore.recordMarketQuote({ price: isLong ? bar.high : bar.low, eventTs: barCloseTs });
      }
      this.positionStore.recordMarketQuote({ price: bar.close, eventTs: barCloseTs });
    }

    const proposals = [];

    // P0: Hard stop check on bar close (and post-fill bar extreme ONLY if entire bar opened at/after both firstFillTs AND stopEffectiveFromTs — S06 & S08!)
    const barOpenedBeforeCurrentStop = barOpenedBeforeFill ||
      (Number.isFinite(position.stopEffectiveFromTs) && barOpenTs < position.stopEffectiveFromTs);
    const postFillAdverseExtreme = !barOpenedBeforeCurrentStop
      ? (isLong ? bar.low : bar.high)
      : bar.close;

    if (isLong ? postFillAdverseExtreme <= position.hardStop : postFillAdverseExtreme >= position.hardStop) {
      proposals.push({
        positionId: position.positionId,
        positionEpoch: position.epoch,
        observedAt: barCloseTs,
        ruleId: `HARD_STOP_${timeframe}`,
        priority: EXIT_PRIORITY.P0_HARD_RISK,
        action: 'CLOSE',
        closeQty: position.confirmedQty,
        triggerPrice: isLong ? Math.min(bar.close, position.hardStop) : Math.max(bar.close, position.hardStop),
        reasonCode: 'HARD_STOP_VIOLATED',
        reasonText: `Phá Hard Stop ${position.hardStop.toFixed(1)}`,
      });
    }

    // P2: Close-confirmed Soft Stop / Structural Invalidation (only on 1M/5M bar closing strictly after fillTs!)
    if (timeframe === '1M' && Number.isFinite(position.softStop)) {
      const softCloseBreached = isLong ? bar.close <= position.softStop : bar.close >= position.softStop;
      if (softCloseBreached) {
        proposals.push({
          positionId: position.positionId,
          positionEpoch: position.epoch,
          observedAt: barCloseTs,
          ruleId: 'CLOSE_CONFIRM_SOFT_STOP_1M',
          priority: EXIT_PRIORITY.P2_INVALIDATION,
          action: 'CLOSE',
          closeQty: position.confirmedQty,
          triggerPrice: bar.close,
          reasonCode: 'SOFT_STOP_CLOSE_CONFIRMED',
          reasonText: `Đóng nến 1M (${bar.close.toFixed(1)}) xác nhận phá Soft Stop ${position.softStop.toFixed(1)}`,
        });
      }
    }

    for (const ep of extraProposals) {
      if (ep) {
        proposals.push({
          ...ep,
          barOpenedBeforeFill,
        });
      }
    }

    return this.arbitrateProposals(position, proposals, barCloseTs);
  }

  /**
   * Core deterministic arbitration across competing ExitProposals.
   */
  arbitrateProposals(position, rawProposals = [], asOfTs = null) {
    const ts = Number.isFinite(asOfTs) ? asOfTs : this.clock.now();
    if (!position || position.confirmedQty <= 0) {
      return { action: 'HOLD', reasonCode: 'NO_OPEN_POSITION', suppressedProposals: [] };
    }

    const epochKey = this._epochKey(position);
    if (this._closedEpochs.has(epochKey)) {
      const suppressed = rawProposals.map(p => ({ ...p, suppressedReason: 'EPOCH_CLOSE_ALREADY_ISSUED' }));
      for (const sp of suppressed) {
        this.journal?.logEvent('EXIT_PROPOSAL', { ...sp, status: 'SUPPRESSED' }, ts);
      }
      return {
        action: 'HOLD',
        reasonCode: 'EPOCH_CLOSE_ALREADY_ISSUED',
        winner: null,
        suppressedProposals: suppressed,
      };
    }

    const actionable = [];
    const suppressed = [];

    for (const raw of rawProposals) {
      if (!raw) continue;
      const p = {
        positionId: position.positionId,
        positionEpoch: position.epoch,
        observedAt: Number.isFinite(raw.observedAt) ? raw.observedAt : ts,
        ruleId: raw.ruleId || 'UNKNOWN_RULE',
        priority: Number.isInteger(raw.priority) ? raw.priority : EXIT_PRIORITY.P4_ADVISORY,
        action: raw.action || 'HOLD',
        closeQty: raw.closeQty ?? position.confirmedQty,
        newHardStop: raw.newHardStop ?? null,
        newSoftStop: raw.newSoftStop ?? null,
        tpMilestone: raw.tpMilestone || null,
        triggerPrice: raw.triggerPrice ?? position.lastPrice ?? position.avgEntryPrice,
        reasonCode: raw.reasonCode || 'UNSPECIFIED',
        reasonText: raw.reasonText || raw.reason || '',
        evidenceIds: raw.evidenceIds || [],
      };

      // Filter 1: Pre-fill event check (A08, S06)
      if (p.observedAt < position.firstFillTs || raw.usedPrefillExtremes === true) {
        const sup = { ...p, suppressedReason: 'PREFILL_EVENT_REJECTED' };
        suppressed.push(sup);
        this.journal?.logEvent('EXIT_PROPOSAL', { ...sup, status: 'SUPPRESSED' }, ts);
        continue;
      }

      // Filter 2: P4 Advisory cannot force an unconditional CLOSE or REDUCE when structure/stops are intact (A15, S07)
      if (p.priority >= EXIT_PRIORITY.P4_ADVISORY && (p.action === 'CLOSE' || p.action === 'REDUCE')) {
        const sup = { ...p, suppressedReason: 'ADVISORY_CANNOT_FORCE_CLOSE_WITHOUT_INVALIDATION' };
        suppressed.push(sup);
        this.journal?.logEvent('EXIT_PROPOSAL', { ...sup, status: 'SUPPRESSED' }, ts);
        continue;
      }

      // Filter 3: Fractional scale-out / 1-contract scale-out check (S09)
      if (p.action === 'REDUCE') {
        const requestedQty = Number(p.closeQty);
        if (!Number.isInteger(requestedQty) || requestedQty <= 0 || position.confirmedQty < 2 || requestedQty >= position.confirmedQty) {
          if (this.singleContractScaleOutPolicy === 'CLOSE') {
            p.action = 'CLOSE';
            p.closeQty = position.confirmedQty;
            p.reasonCode = `${p.reasonCode}_FULL_CLOSE_1HD`;
          } else {
            const sup = { ...p, suppressedReason: 'FRACTIONAL_OR_SINGLE_CONTRACT_SCALEOUT_REJECTED' };
            suppressed.push(sup);
            this.journal?.logEvent('EXIT_PROPOSAL', { ...sup, status: 'SUPPRESSED' }, ts);
            continue;
          }
        }
      }

      // Filter 4: Monotonic stop check on TIGHTEN_STOP (S08)
      if (p.action === 'TIGHTEN_STOP') {
        const isLong = position.side === 'LONG';
        const candidateStop = p.newHardStop;
        const isFavorable = Number.isFinite(candidateStop) && (
          isLong ? candidateStop > position.hardStop : candidateStop < position.hardStop
        );
        if (!isFavorable) {
          const sup = { ...p, suppressedReason: 'NON_FAVORABLE_OR_WIDENING_STOP_REJECTED' };
          suppressed.push(sup);
          this.journal?.logEvent('EXIT_PROPOSAL', { ...sup, status: 'SUPPRESSED' }, ts);
          continue;
        }
      }

      this.journal?.logEvent('EXIT_PROPOSAL', { ...p, status: 'CANDIDATE' }, ts);
      actionable.push(p);
    }

    if (actionable.length === 0) {
      return {
        action: 'HOLD',
        reasonCode: 'NO_ACTIONABLE_PROPOSAL',
        winner: null,
        suppressedProposals: suppressed,
      };
    }

    // Sort by highest priority (lowest integer 0..4), then strongest action weight
    actionable.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      return (ACTION_WEIGHT[b.action] || 0) - (ACTION_WEIGHT[a.action] || 0);
    });

    const winner = actionable[0];
    for (let i = 1; i < actionable.length; i++) {
      const sup = { ...actionable[i], suppressedReason: `OUTRANKED_BY_${winner.ruleId}` };
      suppressed.push(sup);
      this.journal?.logEvent('EXIT_PROPOSAL', { ...sup, status: 'SUPPRESSED' }, ts);
    }

    this.journal?.logEvent('EXIT_WINNER', winner, ts);

    if (winner.action === 'CLOSE') {
      this._closedEpochs.add(epochKey);
      return {
        action: 'CLOSE',
        closeQty: position.confirmedQty,
        triggerPrice: winner.triggerPrice,
        reasonCode: winner.reasonCode,
        reasonText: winner.reasonText,
        winner,
        suppressedProposals: suppressed,
      };
    }

    if (winner.action === 'REDUCE') {
      return {
        action: 'REDUCE',
        closeQty: winner.closeQty,
        newHardStop: winner.newHardStop ?? null,
        newSoftStop: winner.newSoftStop ?? null,
        tpMilestone: winner.tpMilestone || null,
        triggerPrice: winner.triggerPrice,
        reasonCode: winner.reasonCode,
        reasonText: winner.reasonText,
        winner,
        suppressedProposals: suppressed,
      };
    }

    if (winner.action === 'TIGHTEN_STOP') {
      let commitRes = null;
      if (this.positionStore) {
        commitRes = this.positionStore.updateStop({
          newHardStop: winner.newHardStop,
          newSoftStop: winner.newSoftStop,
          reason: winner.reasonText || winner.reasonCode,
          observedAt: winner.observedAt,
        });
        if (winner.tpMilestone) {
          this.positionStore.markTpMilestone({
            milestone: winner.tpMilestone,
            closedQty: 0,
            observedAt: winner.observedAt,
          });
        }
      }
      return {
        action: commitRes && !commitRes.updated ? 'HOLD' : 'TIGHTEN_STOP',
        newHardStop: winner.newHardStop,
        tpMilestone: winner.tpMilestone || null,
        stopCommit: commitRes,
        reasonCode: winner.reasonCode,
        reasonText: winner.reasonText,
        winner,
        suppressedProposals: suppressed,
      };
    }

    return {
      action: 'HOLD',
      reasonCode: winner.reasonCode,
      reasonText: winner.reasonText,
      winner,
      suppressedProposals: suppressed,
    };
  }
}

module.exports = {
  ExitArbiter,
  EXIT_PRIORITY,
};
