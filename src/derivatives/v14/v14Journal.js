/**
 * PROJECT 99 — V14 Phase 1: Unified Trade & No-Trade Journal + Multi-Horizon Evaluator
 * - Logs EVERY decision cycle: ENTER, WAIT, NO_TRADE, REDUCE, EXIT (prevents selection bias).
 * - Preserves deterministic replay snapshots in Asia/Ho_Chi_Minh timezone.
 * - Evaluates +1m / +3m / +5m / +10m / +20m post-hoc price paths to classify:
 *     GOOD_SKIP, MISSED_OPPORTUNITY (V14-017), NOISE_STOP_OUT (V14-016), CLEAN_WIN, CLEAN_LOSS.
 * - Never feeds future data into decision-time features; redacts secrets on disk write.
 */

const fs = require('fs');
const path = require('path');

const HORIZON_MINUTES = Object.freeze([1, 3, 5, 10, 20]);

const EVENT_LABELS = Object.freeze([
  'FAILED_BREAKDOWN',
  'FAILED_BREAKOUT',
  'TRUE_BREAKDOWN',
  'TRUE_BREAKOUT',
  'SELL_ABSORPTION',
  'BUY_ABSORPTION',
  'SELLER_EXHAUSTION',
  'BUYER_EXHAUSTION',
  'TWO_SIDED_SWEEP',
  'LIQUIDITY_VACUUM',
  'RANGE_CONTINUATION',
  'TREND_CONTINUATION',
  'TRANSITION',
]);

function formatVnIso(tsMs) {
  const ms = Number.isFinite(tsMs) ? tsMs : Date.now();
  const shifted = new Date(ms + 7 * 3600 * 1000);
  return shifted.toISOString().replace('Z', '+07:00');
}

function redactSensitive(obj) {
  const raw = JSON.stringify(obj);
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/"(password|token|apiKey|botToken|secret)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"');
}

class V14Journal {
  constructor(options = {}) {
    this.maxInMemory = options.maxInMemory || 2000;
    this.filePath = options.filePath || null;
    this.entries = [];
    this.tradeOutcomes = [];
    this.missedOpportunities = [];
    this.noiseStopOuts = [];
    this._seq = 0;
  }

  recordDecisionCycle({
    ts = Date.now(),
    contract = null,
    price = null,
    regime = null,
    liquidityMap = null,
    behaviorRadar = null,
    entryLocation = null,
    stateMachine = null,
    entryContract = null,
    action = 'NO_TRADE', // ENTER | WAIT | NO_TRADE | REDUCE | EXIT
    side = null,
    reasonCodes = [],
    expectedWaitZone = null,
    dataQuality = null,
    extra = null,
  } = {}) {
    this._seq += 1;
    const record = {
      seq: this._seq,
      ts,
      vn_time: formatVnIso(ts),
      contract,
      price: Number.isFinite(price) ? Number(price.toFixed(1)) : null,
      regime: regime?.regime || 'UNKNOWN_DATA_QUALITY',
      regime_confidence: regime?.confidence ?? 0,
      liquidity_map_summary: liquidityMap
        ? {
            path_bias: liquidityMap.path_bias,
            path_confidence: liquidityMap.path_confidence,
            nearest_above: liquidityMap.nearestAbove
              ? { zone_id: liquidityMap.nearestAbove.zone_id, price: liquidityMap.nearestAbove.lower_price, dist: liquidityMap.nearestAbove.distance_points }
              : null,
            nearest_below: liquidityMap.nearestBelow
              ? { zone_id: liquidityMap.nearestBelow.zone_id, price: liquidityMap.nearestBelow.upper_price, dist: liquidityMap.nearestBelow.distance_points }
              : null,
            zone_count: Array.isArray(liquidityMap.zones) ? liquidityMap.zones.length : 0,
          }
        : null,
      behavior_states: Array.isArray(behaviorRadar?.states) ? [...behaviorRadar.states] : [],
      behavior_evidence: Array.isArray(behaviorRadar?.evidence) ? behaviorRadar.evidence.slice(0, 6) : [],
      trap_risks: behaviorRadar
        ? {
            short_trap_risk: behaviorRadar.short_trap_risk ?? 0,
            long_trap_risk: behaviorRadar.long_trap_risk ?? 0,
            two_sided_sweep_risk: behaviorRadar.two_sided_sweep_risk ?? 0,
          }
        : null,
      entry_score: entryLocation?.score ?? null,
      penalties: entryLocation?.penalties ? { ...entryLocation.penalties } : null,
      state: stateMachine?.state || null,
      prev_state: stateMachine?.prevState || null,
      action,
      side,
      reason_codes: Array.isArray(reasonCodes) ? [...new Set(reasonCodes)] : [],
      expected_wait_zone: expectedWaitZone || entryLocation?.retest_zone || null,
      entry_contract: entryContract || null,
      data_quality: dataQuality
        ? {
            healthy: Boolean(dataQuality.healthy),
            hasOrderBook: Boolean(dataQuality.hasOrderBook),
            hasAggressor: Boolean(dataQuality.hasAggressor),
            depthStale: Boolean(dataQuality.depthStale),
          }
        : null,
      horizons: null,
      post_hoc_label: null,
      ...(extra ? { extra } : {}),
    };

    this.entries.push(record);
    if (this.entries.length > this.maxInMemory) {
      this.entries.shift();
    }

    if (this.filePath) {
      try {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        fs.appendFileSync(this.filePath, `${redactSensitive(record)}\n`, 'utf8');
      } catch (err) {
        console.warn('[V14Journal] append warning:', err.message);
      }
    }

    return record;
  }

  recordTradeOutcome({
    ts = Date.now(),
    contract,
    side,
    plannedEntry,
    actualEntry,
    stopPrice,
    targetPrices = [],
    size = 1,
    exitPrice,
    slippagePts = 0,
    feePts = 0.6,
    mfePts = 0,
    maePts = 0,
    exitReason = 'UNKNOWN',
    stoppedOut = false,
    postStopFollowThroughPts = 0,
    thesisDirection = null,
    setupType = null,
    regime = null,
  } = {}) {
    const isLong = String(side || '').toUpperCase() === 'LONG';
    const grossPts = Number((isLong ? (exitPrice - actualEntry) : (actualEntry - exitPrice)).toFixed(2));
    const netPts = Number((grossPts - feePts - Math.abs(slippagePts)).toFixed(2));
    const isNoiseStopOut = Boolean(stoppedOut && postStopFollowThroughPts >= 3.5);

    const outcome = {
      ts,
      vn_time: formatVnIso(ts),
      contract,
      side,
      setupType,
      regime,
      plannedEntry,
      actualEntry,
      stopPrice,
      targetPrices,
      size,
      exitPrice,
      slippagePts: Number(Number(slippagePts || 0).toFixed(2)),
      feePts,
      grossPts,
      netPts,
      mfePts: Number(Number(mfePts || 0).toFixed(2)),
      maePts: Number(Number(maePts || 0).toFixed(2)),
      exitReason,
      stoppedOut: Boolean(stoppedOut),
      postStopFollowThroughPts: Number(Number(postStopFollowThroughPts || 0).toFixed(2)),
      thesisDirection: thesisDirection || side,
      classification: isNoiseStopOut ? 'NOISE_STOP_OUT' : (netPts > 0 ? 'CLEAN_WIN' : 'CLEAN_LOSS'),
    };

    this.tradeOutcomes.push(outcome);
    if (isNoiseStopOut) {
      this.noiseStopOuts.push(outcome);
    }
    return outcome;
  }

  /**
   * Post-hoc offline horizon evaluator (+1/3/5/10/20m).
   * STRICTLY called after bars have closed for offline audit/backtest — NEVER inside live decision path!
   */
  evaluatePostHocHorizons(allBars = [], options = {}) {
    const missedMoveThresholdPts = options.missedMoveThresholdPts ?? 3.5;
    const maxAdverseForCleanOppPts = options.maxAdverseForCleanOppPts ?? 2.5;
    const normalizedBars = (allBars || [])
      .map(b => ({
        ts: Number.isFinite(b.closeTs) ? b.closeTs : (Number.isFinite(b.timestamp) ? b.timestamp * 1000 : b.ts),
        high: Number(b.high ?? b.close),
        low: Number(b.low ?? b.close),
        close: Number(b.close),
      }))
      .filter(b => Number.isFinite(b.ts) && Number.isFinite(b.close))
      .sort((a, b) => a.ts - b.ts);

    let missedCount = 0;
    let goodSkipCount = 0;

    for (const entry of this.entries) {
      if (!Number.isFinite(entry.ts) || !Number.isFinite(entry.price)) continue;
      const horizonSummary = {};

      for (const mins of HORIZON_MINUTES) {
        const endTs = entry.ts + mins * 60 * 1000;
        const slice = normalizedBars.filter(b => b.ts > entry.ts && b.ts <= endTs);
        if (slice.length === 0) continue;
        const maxHigh = Math.max(...slice.map(b => b.high));
        const minLow = Math.min(...slice.map(b => b.low));
        const endClose = slice[slice.length - 1].close;
        horizonSummary[`${mins}m`] = {
          end_close: Number(endClose.toFixed(1)),
          delta_pts: Number((endClose - entry.price).toFixed(2)),
          max_up_pts: Number((maxHigh - entry.price).toFixed(2)),
          max_down_pts: Number((entry.price - minLow).toFixed(2)),
        };
      }

      entry.horizons = horizonSummary;

      // Classify WAIT / NO_TRADE entries to audit over-filtering vs good discipline (V14-017)
      const h10 = horizonSummary['10m'] || horizonSummary['20m'] || horizonSummary['5m'];
      if ((entry.action === 'WAIT' || entry.action === 'NO_TRADE') && h10) {
        const candidateSide = entry.side || (entry.state === 'WATCH_SHORT' ? 'SHORT' : (entry.state === 'WATCH_LONG' ? 'LONG' : null));
        if (candidateSide === 'SHORT') {
          if (h10.max_down_pts >= missedMoveThresholdPts && h10.max_up_pts <= maxAdverseForCleanOppPts) {
            entry.post_hoc_label = 'MISSED_OPPORTUNITY';
            missedCount += 1;
            this.missedOpportunities.push({
              seq: entry.seq,
              ts: entry.ts,
              vn_time: entry.vn_time,
              side: 'SHORT',
              price: entry.price,
              regime: entry.regime,
              reason_codes: entry.reason_codes,
              favorable_pts: h10.max_down_pts,
              adverse_pts: h10.max_up_pts,
            });
          } else if (h10.max_up_pts >= 2.5) {
            entry.post_hoc_label = 'GOOD_SKIP';
            goodSkipCount += 1;
          } else {
            entry.post_hoc_label = 'NEUTRAL_WAIT';
          }
        } else if (candidateSide === 'LONG') {
          if (h10.max_up_pts >= missedMoveThresholdPts && h10.max_down_pts <= maxAdverseForCleanOppPts) {
            entry.post_hoc_label = 'MISSED_OPPORTUNITY';
            missedCount += 1;
            this.missedOpportunities.push({
              seq: entry.seq,
              ts: entry.ts,
              vn_time: entry.vn_time,
              side: 'LONG',
              price: entry.price,
              regime: entry.regime,
              reason_codes: entry.reason_codes,
              favorable_pts: h10.max_up_pts,
              adverse_pts: h10.max_down_pts,
            });
          } else if (h10.max_down_pts >= 2.5) {
            entry.post_hoc_label = 'GOOD_SKIP';
            goodSkipCount += 1;
          } else {
            entry.post_hoc_label = 'NEUTRAL_WAIT';
          }
        }
      }
    }

    return {
      evaluatedEntries: this.entries.length,
      missedOpportunities: missedCount,
      goodSkips: goodSkipCount,
      noiseStopOuts: this.noiseStopOuts.length,
    };
  }

  getAuditSummary() {
    const total = this.entries.length;
    const byAction = { ENTER: 0, WAIT: 0, NO_TRADE: 0, REDUCE: 0, EXIT: 0 };
    const reasonCounts = {};
    for (const e of this.entries) {
      byAction[e.action] = (byAction[e.action] || 0) + 1;
      for (const rc of e.reason_codes || []) {
        reasonCounts[rc] = (reasonCounts[rc] || 0) + 1;
      }
    }
    return {
      totalCycles: total,
      byAction,
      missedOpportunitiesCount: this.missedOpportunities.length,
      noiseStopOutsCount: this.noiseStopOuts.length,
      recordedTradesCount: this.tradeOutcomes.length,
      topReasons: Object.entries(reasonCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([code, count]) => ({ code, count })),
    };
  }
}

module.exports = {
  V14Journal,
  HORIZON_MINUTES,
  EVENT_LABELS,
  formatVnIso,
};
