/**
 * ╔═══════════════════════════════════════════════════════════════════════╗
 * ║   📅 VN30F V13 (Phase 2 — D11) — Expiry & Rollover Transition Engine  ║
 * ╠═══════════════════════════════════════════════════════════════════════╣
 * ║  Handles smooth phase transitions before, during, and after monthly   ║
 * ║  VN30F expiry (3rd Thursday of month / verified matureDate):          ║
 * ║  • NORMAL -> PRE_EXPIRY (T-3..T-1) -> EXPIRY_DAY (T-0) ->             ║
 * ║    POST_EXPIRY_ROLLOVER (T+1 new F1 contract reset)                   ║
 * ║  • Enforces F09/TC40/TC41: open F1 position stays pinned to F1,       ║
 * ║    never holds expiring F1 overnight, smoothly hands new entries to   ║
 * ║    F2 after afternoon expiry cutoff or liquidity crossover, and       ║
 * ║    cleanly resets microstructure buffers on contract rollover.        ║
 * ╚═══════════════════════════════════════════════════════════════════════╝
 */

const calendar = require('../../stock_hunter/core/calendar');

const EXPIRY_PHASES = Object.freeze({
  NORMAL: 'NORMAL',
  PRE_EXPIRY: 'PRE_EXPIRY',
  EXPIRY_DAY: 'EXPIRY_DAY',
  POST_EXPIRY_ROLLOVER: 'POST_EXPIRY_ROLLOVER',
  UNKNOWN: 'UNKNOWN',
});

const SESSION_MICRO_PHASES = Object.freeze({
  PRE_OPEN_FUTURES: 'PRE_OPEN_FUTURES',         // 08:45 - 08:59 (F1M open before HOSE spot — TC36)
  ATO_OPEN: 'ATO_OPEN',                         // 09:00 - 09:15
  MORNING_CONTINUOUS: 'MORNING_CONTINUOUS',     // 09:15 - 11:30
  LUNCH_BREAK: 'LUNCH_BREAK',                   // 11:30 - 12:59
  LUNCH_REOPEN_WARMUP: 'LUNCH_REOPEN_WARMUP',   // 13:00 - 13:05 (post-lunch warmup — TC37)
  AFTERNOON_CONTINUOUS: 'AFTERNOON_CONTINUOUS', // 13:05 - 14:29
  ATC_AUCTION: 'ATC_AUCTION',                   // 14:30 - 14:45 (TC38)
  CLOSED: 'CLOSED',
});

function toVnDateParts(epochMs = Date.now()) {
  const d = new Date(epochMs);
  const dateStr = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }); // YYYY-MM-DD
  const timeStr = d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false }); // HH:MM:SS
  const [year, month, day] = dateStr.split('-').map(Number);
  const [hour, minute] = timeStr.split(':').map(Number);
  return { dateStr, timeStr, year, month, day, hour, minute };
}

/**
 * Parses matureDate strings like "17/12/2026" or "2026-12-17" into "YYYY-MM-DD".
 */
function parseMatureDate(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const vn = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (vn) {
    return `${vn[3]}-${vn[2].padStart(2, '0')}-${vn[1].padStart(2, '0')}`;
  }
  return null;
}

/**
 * Returns the 3rd Thursday of a given year/month (1-12) as "YYYY-MM-DD" (VN30F exchange expiry rule).
 */
function getThirdThursdayDateStr(year, month) {
  const firstDay = new Date(Date.UTC(year, month - 1, 1));
  const dow = firstDay.getUTCDay(); // 0=Sun .. 4=Thu
  const offsetToFirstThu = (4 - dow + 7) % 7;
  const thirdThuDay = 1 + offsetToFirstThu + 14;
  return `${year}-${String(month).padStart(2, '0')}-${String(thirdThuDay).padStart(2, '0')}`;
}

/**
 * Resolves the active front-month expiry date (prefers verified broker matureDate; falls back to 3rd Thursday rule).
 */
function resolveExpiryDateStr(asOfMs = Date.now(), matureDateRaw = null) {
  const parsed = parseMatureDate(matureDateRaw);
  if (parsed) return { expiryDateStr: parsed, source: 'BROKER_MATURE_DATE' };

  const { year, month, dateStr } = toVnDateParts(asOfMs);
  const currentMonthExpiry = getThirdThursdayDateStr(year, month);
  if (dateStr <= currentMonthExpiry) {
    return { expiryDateStr: currentMonthExpiry, source: 'EXCHANGE_THIRD_THURSDAY_RULE' };
  }
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear = month === 12 ? year + 1 : year;
  return {
    expiryDateStr: getThirdThursdayDateStr(nextYear, nextMonth),
    source: 'EXCHANGE_THIRD_THURSDAY_RULE',
  };
}

/**
 * Counts trading days between fromDateStr and toDateStr (0 if same day, negative if past).
 */
function countTradingDaysBetween(fromDateStr, toDateStr) {
  if (!fromDateStr || !toDateStr) return null;
  if (fromDateStr === toDateStr) return 0;

  const startMs = Date.parse(`${fromDateStr}T00:00:00Z`);
  const endMs = Date.parse(`${toDateStr}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;

  const step = endMs >= startMs ? 1 : -1;
  let count = 0;
  let cursor = startMs;
  const maxSteps = 45;
  for (let i = 0; i < maxSteps && cursor !== endMs; i++) {
    cursor += step * 86400000;
    const d = new Date(cursor);
    const dow = d.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const dStr = d.toISOString().slice(0, 10);
    if (typeof calendar.isHoliday === 'function' && calendar.isHoliday(dStr)) continue;
    count += step;
  }
  return count;
}

function classifySessionMicroPhase(asOfMs = Date.now()) {
  const { hour, minute } = toVnDateParts(asOfMs);
  const hm = hour * 60 + minute;

  if (hm >= 8 * 60 + 45 && hm < 9 * 60) {
    return {
      phase: SESSION_MICRO_PHASES.PRE_OPEN_FUTURES,
      spotOpen: false,
      isAuction: true,
      isWarmup: true,
      canUseSpotBasis: false,
    };
  }
  if (hm >= 9 * 60 && hm < 9 * 60 + 15) {
    return {
      phase: SESSION_MICRO_PHASES.ATO_OPEN,
      spotOpen: true,
      isAuction: false,
      isWarmup: true,
      canUseSpotBasis: true,
    };
  }
  if (hm >= 9 * 60 + 15 && hm < 11 * 60 + 30) {
    return {
      phase: SESSION_MICRO_PHASES.MORNING_CONTINUOUS,
      spotOpen: true,
      isAuction: false,
      isWarmup: false,
      canUseSpotBasis: true,
    };
  }
  if (hm >= 11 * 60 + 30 && hm < 13 * 60) {
    return {
      phase: SESSION_MICRO_PHASES.LUNCH_BREAK,
      spotOpen: false,
      isAuction: false,
      isWarmup: false,
      canUseSpotBasis: false,
    };
  }
  if (hm >= 13 * 60 && hm < 13 * 60 + 5) {
    return {
      phase: SESSION_MICRO_PHASES.LUNCH_REOPEN_WARMUP,
      spotOpen: true,
      isAuction: false,
      isWarmup: true,
      canUseSpotBasis: true,
    };
  }
  if (hm >= 13 * 60 + 5 && hm < 14 * 60 + 30) {
    return {
      phase: SESSION_MICRO_PHASES.AFTERNOON_CONTINUOUS,
      spotOpen: true,
      isAuction: false,
      isWarmup: false,
      canUseSpotBasis: true,
    };
  }
  if (hm >= 14 * 60 + 30 && hm <= 14 * 60 + 45) {
    return {
      phase: SESSION_MICRO_PHASES.ATC_AUCTION,
      spotOpen: true,
      isAuction: true,
      isWarmup: false,
      canUseSpotBasis: false,
    };
  }
  return {
    phase: SESSION_MICRO_PHASES.CLOSED,
    spotOpen: false,
    isAuction: false,
    isWarmup: false,
    canUseSpotBasis: false,
  };
}

class ExpiryRolloverEngine {
  constructor(options = {}) {
    this.preExpiryWindowDays = options.preExpiryWindowDays ?? 3;
    this.expiryF1CutoffHour = options.expiryF1CutoffHour ?? 13;
    this.expiryF1CutoffMinute = options.expiryF1CutoffMinute ?? 30;
    this.f2MigrationVolumeShareThreshold = options.f2MigrationVolumeShareThreshold ?? 0.45;
    this.lastKnownF1Symbol = null;
  }

  /**
   * Evaluates current expiry/rollover phase and contract routing policy without contaminating open F1 positions.
   */
  evaluate({
    asOfMs = Date.now(),
    f1Symbol = null,
    f2Symbol = null,
    f1MatureDate = null,
    f1Volume = null,
    f2Volume = null,
    f1Price = null,
    f2Price = null,
    openPositionContractId = null,
  } = {}) {
    const vn = toVnDateParts(asOfMs);
    const session = classifySessionMicroPhase(asOfMs);
    const { expiryDateStr, source: expiryDateSource } = resolveExpiryDateStr(asOfMs, f1MatureDate);
    const daysToExpiry = countTradingDaysBetween(vn.dateStr, expiryDateStr);

    const normalizedF1 = f1Symbol ? String(f1Symbol).trim().toUpperCase() : null;
    const normalizedF2 = f2Symbol ? String(f2Symbol).trim().toUpperCase() : null;

    // Detect front-month contract rollover (post-expiry T+1 new F1 contract!)
    const contractRolledOver = Boolean(
      normalizedF1 && this.lastKnownF1Symbol && normalizedF1 !== this.lastKnownF1Symbol
    );
    const previousF1Symbol = this.lastKnownF1Symbol;
    if (normalizedF1) {
      this.lastKnownF1Symbol = normalizedF1;
    }

    // Calendar spread (F2 - F1) and liquidity migration share
    const calendarSpread = (Number.isFinite(f1Price) && Number.isFinite(f2Price) && f1Price > 0 && f2Price > 0)
      ? Number((f2Price - f1Price).toFixed(2))
      : null;
    const f2VolumeShare = (Number.isFinite(f1Volume) && Number.isFinite(f2Volume) && (f1Volume + f2Volume) > 0)
      ? Number((f2Volume / (f1Volume + f2Volume)).toFixed(3))
      : null;

    let expiryPhase = EXPIRY_PHASES.NORMAL;
    if (contractRolledOver) {
      expiryPhase = EXPIRY_PHASES.POST_EXPIRY_ROLLOVER;
    } else if (daysToExpiry === 0) {
      expiryPhase = EXPIRY_PHASES.EXPIRY_DAY;
    } else if (daysToExpiry !== null && daysToExpiry > 0 && daysToExpiry <= this.preExpiryWindowDays) {
      expiryPhase = EXPIRY_PHASES.PRE_EXPIRY;
    }

    const hm = vn.hour * 60 + vn.minute;
    const pastExpiryCutoff = hm >= (this.expiryF1CutoffHour * 60 + this.expiryF1CutoffMinute);
    const f2Dominant = f2VolumeShare !== null && f2VolumeShare >= this.f2MigrationVolumeShareThreshold;

    const isExpiryDay = expiryPhase === EXPIRY_PHASES.EXPIRY_DAY;
    const noOvernightHold = isExpiryDay; // Never carry expiring contract into cash settlement!
    const rolloverRecommended = Boolean(isExpiryDay && normalizedF2 && (pastExpiryCutoff || f2Dominant));

    // Rule F09/TC41: An existing open position ALWAYS stays pinned to its own contractId; never mix F2 quotes into F1!
    const openPositionPinnedContract = openPositionContractId
      ? String(openPositionContractId).trim().toUpperCase()
      : null;
    const targetNewEntryContract = rolloverRecommended ? normalizedF2 : normalizedF1;

    const warnings = [];
    if (expiryPhase === EXPIRY_PHASES.PRE_EXPIRY) {
      warnings.push(`PRE_EXPIRY_T_MINUS_${daysToExpiry}`);
    }
    if (isExpiryDay) {
      warnings.push('EXPIRY_DAY_NO_OVERNIGHT_HOLD');
      if (rolloverRecommended) warnings.push('ROLLOVER_NEW_ENTRIES_TO_F2');
    }
    if (contractRolledOver) {
      warnings.push(`CONTRACT_ROLLED_${previousF1Symbol}_TO_${normalizedF1}`);
    }
    if (session.phase === SESSION_MICRO_PHASES.PRE_OPEN_FUTURES) {
      warnings.push('FUTURES_BEFORE_SPOT_OPEN');
    }
    if (session.phase === SESSION_MICRO_PHASES.LUNCH_REOPEN_WARMUP) {
      warnings.push('LUNCH_REOPEN_WARMUP_ACTIVE');
    }

    return {
      dateStr: vn.dateStr,
      expiryDateStr,
      expiryDateSource,
      daysToExpiry,
      expiryPhase,
      isExpiryDay,
      isExpiryWeek: expiryPhase === EXPIRY_PHASES.PRE_EXPIRY || isExpiryDay,
      noOvernightHold,
      contractRolledOver,
      previousF1Symbol,
      activeF1Symbol: normalizedF1,
      activeF2Symbol: normalizedF2,
      openPositionPinnedContract,
      targetNewEntryContract,
      rolloverRecommended,
      resetMicrostructureStateRequired: contractRolledOver,
      calendarSpread,
      f2VolumeShare,
      session,
      warnings,
    };
  }
}

module.exports = {
  ExpiryRolloverEngine,
  EXPIRY_PHASES,
  SESSION_MICRO_PHASES,
  parseMatureDate,
  getThirdThursdayDateStr,
  resolveExpiryDateStr,
  countTradingDaysBetween,
  classifySessionMicroPhase,
};
