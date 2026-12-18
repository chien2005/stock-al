/**
 * PROJECT 99 — V14 Section 9.2: Dedicated Data Quality & VN30F Session Gate
 * Strictly enforces Asia/Ho_Chi_Minh trading hours, ATO/Lunch/ATC boundaries,
 * timestamp ordering/deduplication, clock drift, tick delay, depth freshness,
 * and contract/rollover validation.
 *
 * Key Invariant (Section 9.2):
 * - Missing/stale orderbook depth degrades confidence & disables depth-dependent claims,
 *   WITHOUT halting valid OHLCV analysis.
 * - Feed disconnect, tick staleness, timestamp conflicts, clock drift, or invalid contracts
 *   trigger Hard Veto -> DATA_HALT.
 */

const entradeConfig = require('../../entrade/entradeConfig');

const VN30F_SESSIONS = Object.freeze({
  ATO: 'ATO',
  MORNING_CONTINUOUS: 'MORNING_CONTINUOUS',
  LUNCH_BREAK: 'LUNCH_BREAK',
  AFTERNOON_CONTINUOUS: 'AFTERNOON_CONTINUOUS',
  ATC: 'ATC',
  CLOSED: 'CLOSED',
});

function getVnClockParts(tsMs) {
  const ms = Number.isFinite(tsMs) ? tsMs : Date.now();
  const vnDate = new Date(ms + 7 * 3600 * 1000);
  const dayOfWeek = vnDate.getUTCDay(); // 0=Sun, 6=Sat
  const hour = vnDate.getUTCHours();
  const minute = vnDate.getUTCMinutes();
  const hhmm = hour * 100 + minute;
  return { dayOfWeek, hour, minute, hhmm };
}

/**
 * Classifies VN30F1M session phase in Asia/Ho_Chi_Minh timezone.
 */
function classifyVn30fSession(tsMs) {
  const { dayOfWeek, hhmm } = getVnClockParts(tsMs);
  if (dayOfWeek === 0 || dayOfWeek === 6) {
    return {
      session: VN30F_SESSIONS.CLOSED,
      canOpenNewEntry: false,
      preBreakGuard: false,
      reasonCode: 'MARKET_CLOSED_WEEKEND',
    };
  }
  if (hhmm >= 845 && hhmm < 900) {
    return {
      session: VN30F_SESSIONS.ATO,
      canOpenNewEntry: false,
      preBreakGuard: false,
      reasonCode: 'SESSION_ATO_NO_NEW_ENTRY',
    };
  }
  if (hhmm >= 900 && hhmm < 1130) {
    const preLunch = hhmm >= 1125;
    return {
      session: VN30F_SESSIONS.MORNING_CONTINUOUS,
      canOpenNewEntry: !preLunch,
      preBreakGuard: preLunch,
      reasonCode: preLunch ? 'PRE_LUNCH_BREAK_GUARD' : 'SESSION_CONTINUOUS_OK',
    };
  }
  if (hhmm >= 1130 && hhmm < 1300) {
    return {
      session: VN30F_SESSIONS.LUNCH_BREAK,
      canOpenNewEntry: false,
      preBreakGuard: false,
      reasonCode: 'SESSION_LUNCH_BREAK',
    };
  }
  if (hhmm >= 1300 && hhmm < 1430) {
    const preAtc = hhmm >= 1424;
    return {
      session: VN30F_SESSIONS.AFTERNOON_CONTINUOUS,
      canOpenNewEntry: !preAtc,
      preBreakGuard: preAtc,
      reasonCode: preAtc ? 'PRE_ATC_CLOSE_GUARD' : 'SESSION_CONTINUOUS_OK',
    };
  }
  if (hhmm >= 1430 && hhmm < 1445) {
    return {
      session: VN30F_SESSIONS.ATC,
      canOpenNewEntry: false,
      preBreakGuard: false,
      reasonCode: 'SESSION_ATC_NO_NEW_ENTRY',
    };
  }
  return {
    session: VN30F_SESSIONS.CLOSED,
    canOpenNewEntry: false,
    preBreakGuard: false,
    reasonCode: 'MARKET_CLOSED_AFTER_HOURS',
  };
}

/**
 * Evaluates full V14 Section 9.2 Data Quality Gate.
 */
function evaluateV14DataQuality({
  ts = Date.now(),
  serverTs = null,
  bars = [],
  orderbook = null,
  flow = null,
  contract = null,
  feedDisconnected = false,
  enforceSessionCalendar = false,
  maxTickDelayMs = 90_000,
  maxClockDriftMs = 10_000,
  maxDepthStaleMs = 15_000,
  checkBarStaleness = false,
} = {}) {
  const issues = [];
  const warnings = [];
  let healthy = true;
  let feedStale = false;
  let timestampConflict = false;

  // 1. Feed disconnect
  if (feedDisconnected === true) {
    healthy = false;
    feedStale = true;
    issues.push('DATA_FEED_DISCONNECTED');
  }

  // 2. Clock drift between local and source server
  if (Number.isFinite(serverTs) && Math.abs(ts - serverTs) > maxClockDriftMs) {
    healthy = false;
    timestampConflict = true;
    issues.push(`CLOCK_DRIFT_EXCEEDED_${Math.round(Math.abs(ts - serverTs))}MS`);
  }

  // 3. Bar timestamp ordering, duplicates & OHLC sanity
  let duplicateBars = 0;
  let outOfOrderBars = 0;
  let invalidOhlcBars = 0;
  if (Array.isArray(bars) && bars.length > 0) {
    let prevTs = null;
    for (const b of bars) {
      const bTs = Number.isFinite(b.closeTs) ? b.closeTs : (Number.isFinite(b.timestamp) ? b.timestamp * 1000 : null);
      if (bTs !== null && prevTs !== null) {
        if (bTs === prevTs) duplicateBars += 1;
        else if (bTs < prevTs) outOfOrderBars += 1;
      }
      if (bTs !== null) prevTs = bTs;

      const h = Number(b.high ?? b.close);
      const l = Number(b.low ?? b.close);
      const c = Number(b.close);
      if (!Number.isFinite(c) || c <= 0 || h < l || c > h + 1e-6 || c < l - 1e-6) {
        invalidOhlcBars += 1;
      }
    }
    if (outOfOrderBars > 0) {
      healthy = false;
      timestampConflict = true;
      issues.push(`OUT_OF_ORDER_BARS_${outOfOrderBars}`);
    }
    if (duplicateBars > 0) {
      healthy = false;
      timestampConflict = true;
      issues.push(`DUPLICATE_BAR_TIMESTAMPS_${duplicateBars}`);
    }
    if (invalidOhlcBars > 0) {
      healthy = false;
      issues.push(`INVALID_OHLC_BARS_${invalidOhlcBars}`);
    }

    if (checkBarStaleness && prevTs !== null && (ts - prevTs) > maxTickDelayMs) {
      healthy = false;
      feedStale = true;
      issues.push(`TICK_DELAY_EXCEEDED_${Math.round((ts - prevTs) / 1000)}S`);
    }
  }

  // 4. Contract validation
  const contractValid = contract ? entradeConfig.isBrokerVerifiedContractSymbol(contract) : true;
  if (contract && !contractValid) {
    healthy = false;
    issues.push('INVALID_OR_UNVERIFIED_CONTRACT_SYMBOL');
  }

  // 5. Orderbook depth staleness (SOFT degradation — NEVER hard-halts OHLCV!)
  const hasOrderBook = Boolean(orderbook && orderbook.hasDepthLevels !== false && (
    (Number.isFinite(orderbook.totalBidDepth) && orderbook.totalBidDepth > 0) ||
    (Number.isFinite(orderbook.totalAskDepth) && orderbook.totalAskDepth > 0) ||
    (Array.isArray(orderbook.bids) && orderbook.bids.length > 0) ||
    (Array.isArray(orderbook.asks) && orderbook.asks.length > 0)
  ));
  let depthStale = !hasOrderBook || orderbook?.fresh === false;
  if (hasOrderBook && Number.isFinite(orderbook?.observedAtMs) && (ts - orderbook.observedAtMs) > maxDepthStaleMs) {
    depthStale = true;
  }
  if (depthStale) {
    warnings.push(hasOrderBook ? 'ORDERBOOK_DEPTH_STALE_DEGRADED' : 'ORDERBOOK_DEPTH_MISSING_OHLCV_ONLY');
  }

  // 6. Aggressor flow availability (SOFT degradation)
  const hasAggressor = Boolean(
    flow &&
    flow.aggressorKnown !== false &&
    (Number.isFinite(flow.aggressiveBuyVol) || Number.isFinite(flow.aggressiveSellVol))
  );
  if (!hasAggressor) {
    warnings.push('AGGRESSOR_FLOW_UNAVAILABLE_OHLCV_FALLBACK');
  }

  // 7. VN30F Session Calendar (Asia/Ho_Chi_Minh)
  const sessionInfo = classifyVn30fSession(ts);
  const sessionBlocked = enforceSessionCalendar && !sessionInfo.canOpenNewEntry;
  if (sessionBlocked) {
    warnings.push(sessionInfo.reasonCode);
  }

  // Overall data confidence multiplier (0..1)
  let dataConfidence = healthy ? 1.0 : 0.0;
  if (healthy && depthStale) dataConfidence -= 0.22;
  if (healthy && !hasAggressor) dataConfidence -= 0.18;
  dataConfidence = Number(Math.max(0, Math.min(1, dataConfidence)).toFixed(2));

  return {
    healthy,
    feedStale,
    timestampConflict,
    contractValid,
    hasOrderBook,
    depthStale,
    hasAggressor,
    hasL3OrderEvents: false, // Honest truth: VPS/SSI do NOT provide L3 add/cancel/modify events
    session: sessionInfo.session,
    canOpenNewEntry: !sessionBlocked,
    sessionReasonCode: sessionInfo.reasonCode,
    dataConfidence,
    issues,
    warnings,
  };
}

module.exports = {
  VN30F_SESSIONS,
  classifyVn30fSession,
  evaluateV14DataQuality,
};
