/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   ⏪ VN30F V13 (Phase 1) — Deterministic Causal Event Replay Skeleton ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  • Replays canonical MarketEvents strictly in availableTs order       ║
 * ║  • Anti-look-ahead guaranteed: TC62 (no future leakage),              ║
 * ║    TC66 (same prefix -> identical output regardless of future path),  ║
 * ║    TC67 (OHLC bar hitting both barriers -> AMBIGUOUS_TIE_UNKNOWN),    ║
 * ║    TC68 (delayed OI unavailable before publishedAt/availableTs),      ║
 * ║    TC80 (shadow mode guarantees zero live broker order API calls).    ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const { V13MarketDataHub } = require('../data/v13MarketDataHub');

/**
 * Evaluates causal first-passage barrier hitting from ordered events or OHLC bars.
 * Strictly marks intrabar dual-barrier touches as AMBIGUOUS_TIE_UNKNOWN (TC67).
 */
function evaluateFirstPassageBarriers(events = [], {
  startTs,
  horizonMs,
  upperBarrier,
  lowerBarrier,
} = {}) {
  if (!Number.isFinite(startTs) || !Number.isFinite(horizonMs) || horizonMs <= 0) {
    return { outcome: 'INVALID_PARAMS', hitTs: null, ambiguous: false };
  }
  const endTs = startTs + horizonMs;

  const causalEvents = (Array.isArray(events) ? events : [])
    .filter((ev) => {
      const ts = ev?.availableTs ?? ev?.receivedTs ?? ev?.closeTs ?? null;
      return Number.isFinite(ts) && ts > startTs && ts <= endTs && ev.isValid !== false && ev.isDuplicate !== true;
    })
    .sort((a, b) => (a.availableTs ?? a.receivedTs ?? a.closeTs) - (b.availableTs ?? b.receivedTs ?? b.closeTs));

  for (const ev of causalEvents) {
    const ts = ev.availableTs ?? ev.receivedTs ?? ev.closeTs;
    const payload = ev.payload || ev;

    // OHLC bar check (TC67): if single bar spans BOTH upper and lower barrier without tick ordering -> UNKNOWN/AMBIGUOUS_TIE!
    const hasOhlc = Number.isFinite(payload.high) && Number.isFinite(payload.low) &&
      (ev.eventType === 'BAR_OHLC' || (ev.capabilities?.samplingMode === 'OHLC_BAR'));
    if (hasOhlc) {
      const hitUp = Number.isFinite(upperBarrier) && payload.high >= upperBarrier;
      const hitDown = Number.isFinite(lowerBarrier) && payload.low <= lowerBarrier;
      if (hitUp && hitDown) {
        return {
          outcome: 'AMBIGUOUS_TIE_UNKNOWN',
          hitTs: ts,
          ambiguous: true,
          reasonCode: 'OHLC_INTRABAR_ORDER_UNOBSERVABLE',
        };
      }
      if (hitUp) return { outcome: 'UPPER_FIRST', hitTs: ts, ambiguous: false, triggerPrice: upperBarrier };
      if (hitDown) return { outcome: 'LOWER_FIRST', hitTs: ts, ambiguous: false, triggerPrice: lowerBarrier };
      continue;
    }

    const px = Number(payload.lastPrice ?? payload.price ?? payload.close ?? NaN);
    if (!Number.isFinite(px) || px <= 0) continue;

    if (Number.isFinite(upperBarrier) && px >= upperBarrier) {
      return { outcome: 'UPPER_FIRST', hitTs: ts, ambiguous: false, triggerPrice: px };
    }
    if (Number.isFinite(lowerBarrier) && px <= lowerBarrier) {
      return { outcome: 'LOWER_FIRST', hitTs: ts, ambiguous: false, triggerPrice: px };
    }
  }

  return { outcome: 'NEITHER', hitTs: null, ambiguous: false };
}

class V13ReplayEngine {
  constructor(options = {}) {
    this.hubFactory = options.hubFactory || ((clock) => new V13MarketDataHub({ clock }));
  }

  /**
   * Deterministic causal replay over a sequence of MarketEvents.
   * Each callback receives ONLY events with availableTs <= currentTs (zero future leakage).
   */
  runCausalReplay(rawEvents = [], {
    onStep = null,
    executionMode = 'SHADOW',
    brokerAdapter = null,
  } = {}) {
    if (executionMode === 'SHADOW' && brokerAdapter && brokerAdapter.isLiveBroker === true) {
      const err = new Error('SHADOW_MODE_LIVE_BROKER_FORBIDDEN: Shadow replay cannot attach live broker adapter (TC80)');
      err.code = 'SHADOW_MODE_LIVE_BROKER_FORBIDDEN';
      throw err;
    }

    const indexed = (Array.isArray(rawEvents) ? rawEvents : []).map((ev, idx) => ({
      ev,
      idx,
      sortTs: Number.isFinite(ev?.availableTs) ? ev.availableTs : (Number.isFinite(ev?.receivedTs) ? ev.receivedTs : idx),
    }));

    indexed.sort((a, b) => (a.sortTs - b.sortTs) || (a.idx - b.idx));

    let virtualNow = indexed.length > 0 ? indexed[0].sortTs : 0;
    const virtualClock = { now: () => virtualNow };
    const hub = this.hubFactory(virtualClock);

    const visibleHistory = [];
    const outputs = [];
    let droppedDuplicates = 0;
    let invalidCount = 0;
    let liveOrderAttemptsBlocked = 0;

    // Shadow guard wrapper around broker adapter (TC80)
    const guardedAdapter = executionMode === 'SHADOW'
      ? {
          isShadow: true,
          submitOrder: () => {
            liveOrderAttemptsBlocked += 1;
            return { simulated: true, liveCallCount: 0 };
          },
        }
      : brokerAdapter;

    for (const item of indexed) {
      virtualNow = item.sortTs;
      const normalized = hub.ingest(item.ev, { asOfMs: virtualNow });
      if (normalized.isDuplicate) droppedDuplicates += 1;
      if (!normalized.isValid) invalidCount += 1;

      // Only expose events strictly causal (availableTs <= virtualNow)
      if (normalized.availableTs <= virtualNow) {
        visibleHistory.push(normalized);
      }

      if (typeof onStep === 'function') {
        const snapshotView = {
          asOfMs: virtualNow,
          event: normalized,
          visibleHistory: visibleHistory.slice(),
          hub,
          adapter: guardedAdapter,
        };
        const stepOut = onStep(snapshotView);
        if (stepOut !== undefined) {
          outputs.push({
            asOfMs: virtualNow,
            eventId: normalized.eventId,
            result: stepOut,
          });
        }
      }
    }

    return {
      totalInputEvents: indexed.length,
      processedEvents: visibleHistory.length,
      droppedDuplicates,
      invalidCount,
      executionMode,
      liveOrderAttemptsBlocked,
      outputs,
    };
  }
}

module.exports = {
  V13ReplayEngine,
  evaluateFirstPassageBarriers,
};
