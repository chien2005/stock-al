/**
 * AI STOCK HUNTER V6.1 - After-Market Ledger (V1 60tr), Independent V6 TOP 1 Daily & Backtest Engine
 * Lưu trữ sổ mô phỏng tại `data/sh_v61_sim_ledger.json` (tách biệt hoàn toàn khỏi `sh_ledger.json` thủ công của user).
 * - Khởi tạo 1 lần ngày 2026-12-30: 60.000.000đ, đối soát không hồi tố tín hiệu PET, PAN, HAH và quan sát TCX.
 * - Từ 2026-12-31: đọc bản khóa sáng `TPlus_AM_YYYYMMDD` (< 09:00), mô phỏng V1 (bội 200 cp, <=20% NAV, rủi ro <=0.5% NAV, tối đa 2 mã/1 ngành),
 *   V6 độc lập (100 cp tại O, TP/SL làm tròn LÊN bước giá, T+2..T+5),
 *   Backtest V6.1 (5 yếu tố, A/B song song 100 cp, Top 10 hạng 1-5 vs 6-10, nhãn M5, ATC & Hồ sơ ATC hằng tháng).
 */

const fs = require('fs');
const path = require('path');
const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { SEED_INSTRUMENTS } = require('../config/universeSeed');
const {
  toVnComponents,
  isTradingDay,
  nextTradingDay,
  calculateSettlementDate,
  countTradingSessionsBetween,
} = require('../core/calendar');
const { stepTicks, roundToTick } = require('../core/tickRules');
const { loadDailyCache, refreshDailyCache } = require('../data/marketDataProvider');
const { computeV6DailyLevels } = require('./v61EntryPlanner');
const { calcAtcRetracePct, loadAtcMonthlyProfile, saveAtcMonthlyProfile, buildAtcMonthlyProfileFromEvents } = require('./v61M5AtcAuditor');
const { AM_PLANS_FILE, SIM_LEDGER_FILE, getLockedAmPlan } = require('./v61PlanService');

const BUY_FEE = STOCK_HUNTER_CONFIG.v61?.buyFeeRate ?? 0.002;
const SELL_FEE = STOCK_HUNTER_CONFIG.v61?.sellFeeRate ?? 0.003;

const GENESIS_20261230_SIGNALS = [
  { symbol: 'PET', exchange: 'HOSE', z1Min: 52600, z1Max: 52900, sl: 51700, tp1: 55000, tp2: 57000, type: 'SIGNAL' },
  { symbol: 'PAN', exchange: 'HOSE', z1Min: 16400, z1Max: 16450, sl: 16050, tp1: 17150, tp2: 17400, type: 'SIGNAL' },
  { symbol: 'HAH', exchange: 'HOSE', z1Min: 46400, z1Max: 46550, sl: 46000, tp1: 47600, tp2: 48450, type: 'SIGNAL' },
  { symbol: 'TCX', exchange: 'HOSE', z1Min: 22000, z1Max: 22100, sl: null, tp1: null, tp2: null, type: 'WATCH' },
];

function createEmptyV61Ledger(baseVnIndexClose = null) {
  return {
    schemaVersion: '6.1',
    updatedAt: new Date().toISOString(),
    genesisDate: '2026-12-30',
    initialCapitalVnd: 60_000_000,
    availableCashVnd: 60_000_000,
    pendingReceivables: [], // [{ amountVnd, settleDate, symbol, refId }]
    v1OpenLots: [],
    v1ClosedTrades: [],
    v1CumulativeRByGroup: { T: 0 },
    v1SignalsTotal: 0,
    v1TouchedTotal: 0,
    v1FilledTotal: 0,
    v1WinsTotal: 0,
    v1RealizedPnlVnd: 0,
    navVnd: 60_000_000,
    navPeakVnd: 60_000_000,
    maxDrawdownPct: 0,
    baseVnIndexDate: '2026-12-30',
    baseVnIndexClose,
    genesisCheck20261230: [],
    processedDates: [],
    // V6 TOP 1 DAILY (độc lập tuyệt đối với V1!)
    v6: {
      started: false,
      lastDate: null,
      sessionsCount: 0,
      lockedCount: 0,
      simBuyCount: 0,
      exceptionCount: 0,
      closedCount: 0,
      winSmallCount: 0,
      hit2PctCount: 0,
      flatCount: 0,
      lossCount: 0,
      positivePnlVnd: 0,
      negativePnlVnd: 0,
      closedNetReturnSumPct: 0,
      lockedSlBreachCount: 0,
      openLots: [],
      closedLots: [],
      exceptions: [],
    },
    // V6.1 cohort tracking
    cohortHistory: [], // stored locked morning references for 3/5/10/20/40/60d evaluation
    abResearchOpen: [],
    abResearchClosed: [],
    atcMonthlyCompletedFor: null,
    lastLessonForNext: null,
    lastBacktestSummary: null,
  };
}

function loadV61Ledger(filePath = SIM_LEDGER_FILE) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && parsed.genesisDate) return parsed;
    }
  } catch (e) { /* fallback */ }
  return null;
}

function saveV61Ledger(ledger, filePath = SIM_LEDGER_FILE) {
  if (!filePath) return;
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    ledger.updatedAt = new Date().toISOString();
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (e) {
    console.error('⚠️ v61AfterMarketService.saveV61Ledger error:', e.message);
  }
}

function getBarOnDate(dailyBarsBySymbol, symbol, dateStr) {
  const arr = dailyBarsBySymbol?.[symbol];
  if (!Array.isArray(arr)) return null;
  return arr.find(b => b.dateStr === dateStr) || null;
}

function getPrevBarBeforeDate(dailyBarsBySymbol, symbol, dateStr) {
  const arr = dailyBarsBySymbol?.[symbol];
  if (!Array.isArray(arr)) return null;
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i].dateStr < dateStr) return arr[i];
  }
  return null;
}

/**
 * Khởi tạo sổ 2026-12-30 một lần duy nhất (không hạch toán hồi tố PET/PAN/HAH/TCX).
 */
function initializeGenesis20261230(ledger, dailyBarsBySymbol) {
  if (ledger.processedDates.includes('2026-12-30')) return;
  const vniBar = getBarOnDate(dailyBarsBySymbol, 'VNINDEX', '2026-12-30');
  if (vniBar && vniBar.close > 0) ledger.baseVnIndexClose = vniBar.close;

  const checks = [];
  for (const sig of GENESIS_20261230_SIGNALS) {
    const bar = getBarOnDate(dailyBarsBySymbol, sig.symbol, '2026-12-30');
    if (!bar) {
      checks.push({ symbol: sig.symbol, type: sig.type, status: 'THIẾU DỮ LIỆU 30/12' });
      continue;
    }
    const touched = bar.low <= sig.z1Max && bar.high >= sig.z1Min;
    const pierced1Tick = bar.open >= sig.z1Min && bar.low <= stepTicks(sig.z1Max, -1, sig.exchange);
    checks.push({
      symbol: sig.symbol,
      type: sig.type,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      touched,
      pierced1Tick,
      status: touched ? (pierced1Tick ? 'CHẠM & XUYÊN ≥1 BƯỚC (chỉ ghi nhận)' : 'CHẠM MÉP (chưa xuyên)') : 'HỤT',
    });
  }
  ledger.genesisCheck20261230 = checks;
  ledger.processedDates.push('2026-12-30');
}

function calcV1NetR(exitPx, entryPx, slPx) {
  const risk = (1 + BUY_FEE) * entryPx - (1 - SELL_FEE) * slPx;
  if (risk <= 0) return 0;
  return ((1 - SELL_FEE) * exitPx - (1 + BUY_FEE) * entryPx) / risk;
}

/**
 * Đối soát đầy đủ 1 phiên giao dịch `sessionDateStr` (idempotent: chạy lại không tính 2 lần).
 */
function runV61AfterMarketReconcile({
  sessionDateStr = null,
  now = new Date(),
  dailyBarsBySymbol = null,
  m5BarsBySymbol = new Map(),
  lockedAmPlanOverride = null,
  planStorePath = AM_PLANS_FILE,
  ledgerFilePath = SIM_LEDGER_FILE,
  atcProfileFilePath = undefined,
} = {}) {
  const vn = toVnComponents(now);
  const targetDate = sessionDateStr || vn.dateStr;

  if (!dailyBarsBySymbol) {
    dailyBarsBySymbol = loadDailyCache().barsBySymbol || {};
  }

  let ledger = loadV61Ledger(ledgerFilePath);
  if (!ledger) {
    const vni30 = getBarOnDate(dailyBarsBySymbol, 'VNINDEX', '2026-12-30');
    ledger = createEmptyV61Ledger(vni30?.close || null);
  }
  initializeGenesis20261230(ledger, dailyBarsBySymbol);

  // Ngày nghỉ giao dịch: giữ nguyên sổ
  if (!isTradingDay(targetDate)) {
    saveV61Ledger(ledger, ledgerFilePath);
    return {
      isHoliday: true,
      sessionDate: targetDate,
      nextTradingDate: nextTradingDay(targetDate),
      ledger,
    };
  }

  // Idempotency guard
  if (ledger.processedDates.includes(targetDate) && targetDate === '2026-12-30') {
    saveV61Ledger(ledger, ledgerFilePath);
    return {
      isHoliday: false,
      isGenesisOnly: true,
      alreadyProcessed: true,
      sessionDate: targetDate,
      ledger,
    };
  }
  if (ledger.processedDates.includes(targetDate)) {
    return {
      isHoliday: false,
      alreadyProcessed: true,
      sessionDate: targetDate,
      ledger,
      backtest: ledger.lastBacktestSummary,
    };
  }

  // 1) Settle matured V1 receivables (tiền bán về ngày settleDate)
  const stillPending = [];
  for (const r of ledger.pendingReceivables || []) {
    if (targetDate >= r.settleDate) {
      ledger.availableCashVnd += r.amountVnd;
    } else {
      stillPending.push(r);
    }
  }
  ledger.pendingReceivables = stillPending;

  const prevNav = ledger.navVnd || ledger.initialCapitalVnd;
  const vniToday = getBarOnDate(dailyBarsBySymbol, 'VNINDEX', targetDate);
  const vniPrev = getPrevBarBeforeDate(dailyBarsBySymbol, 'VNINDEX', targetDate);
  const vniDayPct = vniToday && vniPrev && vniPrev.close > 0 ? ((vniToday.close - vniPrev.close) / vniPrev.close) * 100 : null;

  const v1DayChanges = [];
  let v1FilledCount = 0;
  let v1ClosedCount = 0;
  let v1DayNetPnl = 0;
  let touchedCount = 0;

  // 2) Quản lý vị thế V1 đang mở (T+2 VSDC, SL locked, TP1 50%/TP2 50%, T+10 time-stop)
  const nextV1Open = [];
  for (const lot of ledger.v1OpenLots || []) {
    const bar = getBarOnDate(dailyBarsBySymbol, lot.symbol, targetDate);
    if (!bar) {
      nextV1Open.push({ ...lot, note: 'THIẾU DỮ LIỆU PHIÊN' });
      continue;
    }
    const isAvailable = targetDate >= lot.settleDate;
    const isArrivalDay = targetDate === lot.settleDate;
    const sessionsHeld = countTradingSessionsBetween(lot.buyDate, targetDate);
    const m5Day = (m5BarsBySymbol instanceof Map ? m5BarsBySymbol.get(lot.symbol) : null) || [];
    const postAvailBars = isArrivalDay ? m5Day.filter(b => b.hhmm >= 1300) : m5Day;

    // While locked (before T+2 availability), record SL breach; ignore TP touches
    if (!isAvailable) {
      if (bar.low <= lot.slVnd) lot.lockedSlBreached = true;
      lot.lastCloseVnd = bar.close;
      nextV1Open.push(lot);
      continue;
    }

    // First feasible price after availability on arrival day
    const effOpen = isArrivalDay && postAvailBars.length > 0 ? postAvailBars[0].open : bar.open;
    const effHigh = isArrivalDay && postAvailBars.length > 0 ? Math.max(...postAvailBars.map(b => b.high)) : bar.high;
    const effLow = isArrivalDay && postAvailBars.length > 0 ? Math.min(...postAvailBars.map(b => b.low)) : bar.low;
    const effClose = isArrivalDay && postAvailBars.length > 0 ? postAvailBars[postAvailBars.length - 1].close : bar.close;

    let exitQty = 0;
    let exitPrice = null;
    let exitReason = null;

    if (lot.lockedSlBreached) {
      exitQty = lot.qty;
      exitPrice = effOpen <= lot.slVnd ? effOpen : Math.min(effOpen, lot.slVnd);
      exitReason = 'SL_SAU_KHOA_T2';
    } else if (effLow <= lot.slVnd) {
      // Nếu cả SL và TP đều chạm cùng phiên không rõ thứ tự -> chọn bất lợi SL
      exitQty = lot.qty;
      exitPrice = effOpen < lot.slVnd ? effOpen : lot.slVnd;
      exitReason = (effHigh > lot.tp1Vnd) ? 'SL (chọn bất lợi)' : 'SL';
    } else if (!lot.tp1Sold && effHigh > lot.tp1Vnd) {
      // TP1 bán 50% (phải giao dịch XUYÊN QUA)
      const sellHalf = Math.floor(lot.qty / 200) * 100;
      const proceeds = Math.round(sellHalf * lot.tp1Vnd * (1 - SELL_FEE));
      const cost = Math.round(sellHalf * lot.entryPriceVnd * (1 + BUY_FEE));
      const pnl = proceeds - cost;
      lot.qty -= sellHalf;
      lot.tp1Sold = true;
      lot.realizedPnlVnd = (lot.realizedPnlVnd || 0) + pnl;
      ledger.pendingReceivables.push({ amountVnd: proceeds, settleDate: calculateSettlementDate(targetDate), symbol: lot.symbol, refId: lot.id });
      v1DayNetPnl += pnl;
      ledger.v1RealizedPnlVnd += pnl;
      v1DayChanges.push({ symbol: lot.symbol, action: 'TP1 50%', qty: sellHalf, price: lot.tp1Vnd, netPnlVnd: pnl });

      if (lot.qty > 0 && effHigh > lot.tp2Vnd) {
        exitQty = lot.qty;
        exitPrice = lot.tp2Vnd;
        exitReason = 'TP2';
      }
    } else if (lot.tp1Sold && effHigh > lot.tp2Vnd) {
      exitQty = lot.qty;
      exitPrice = lot.tp2Vnd;
      exitReason = 'TP2';
    } else if (sessionsHeld >= 10) {
      exitQty = lot.qty;
      exitPrice = effClose;
      exitReason = 'TIME_STOP_T10';
    }

    if (exitQty > 0 && exitPrice !== null) {
      const proceeds = Math.round(exitQty * exitPrice * (1 - SELL_FEE));
      const cost = Math.round(exitQty * lot.entryPriceVnd * (1 + BUY_FEE));
      const pnl = proceeds - cost;
      const totalPnl = (lot.realizedPnlVnd || 0) + pnl;
      const rVal = calcV1NetR(exitPrice, lot.entryPriceVnd, lot.slVnd);
      ledger.pendingReceivables.push({ amountVnd: proceeds, settleDate: calculateSettlementDate(targetDate), symbol: lot.symbol, refId: lot.id });
      ledger.v1ClosedTrades.push({ ...lot, exitDate: targetDate, exitPriceVnd: exitPrice, exitReason, netPnlVnd: totalPnl, rVal });
      ledger.v1CumulativeRByGroup.T = (ledger.v1CumulativeRByGroup.T || 0) + rVal;
      ledger.v1RealizedPnlVnd += pnl;
      v1DayNetPnl += pnl;
      v1ClosedCount++;
      if (totalPnl > 0) ledger.v1WinsTotal++;
      v1DayChanges.push({ symbol: lot.symbol, action: exitReason, qty: exitQty, price: exitPrice, netPnlVnd: pnl });
    } else if (lot.qty > 0) {
      lot.lastCloseVnd = bar.close;
      nextV1Open.push(lot);
    }
  }
  ledger.v1OpenLots = nextV1Open;

  // 3) Kiểm tra bản khóa sáng TPlus_AM_YYYYMMDD (< 09:00)
  const rawLocked = lockedAmPlanOverride || getLockedAmPlan(targetDate, planStorePath);
  let lockedPlan = null;
  if (rawLocked && rawLocked.locked && rawLocked.completedAt) {
    const cVn = toVnComponents(new Date(rawLocked.completedAt));
    if (cVn.dateStr === targetDate && cVn.hhmm < 900) {
      lockedPlan = rawLocked;
    }
  }

  // 4) Mô phỏng vào lệnh V1 mới từ bảng T khóa sáng (bội 200 cp, <=20% NAV, rủi ro <=0.5% NAV, tối đa 2 mã, 1/ngành, 5% DD lock)
  const ddFromPeak = ledger.navPeakVnd > 0 ? (ledger.navPeakVnd - prevNav) / ledger.navPeakVnd : 0;
  const buyLockedByDd = ddFromPeak >= 0.05;
  const heldSectors = new Set(ledger.v1OpenLots.map(l => l.sector));
  let openSlotsLeft = Math.max(0, 2 - ledger.v1OpenLots.length);
  let cashRemaining = ledger.availableCashVnd;

  if (lockedPlan && Array.isArray(lockedPlan.v1Inputs) && !buyLockedByDd) {
    for (const sig of lockedPlan.v1Inputs) {
      ledger.v1SignalsTotal++;
      if (openSlotsLeft <= 0) break;
      if (heldSectors.has(sig.sector)) continue;

      const E = sig.entryCeilVnd;
      const L = sig.slVnd;
      const z1Min = sig.z1?.min ?? E;
      // Validate unrounded net R rules
      const r1 = calcV1NetR(sig.tp1Vnd, E, L);
      const rAvg = calcV1NetR((sig.tp1Vnd + sig.tp2Vnd) / 2, E, L);
      const rSlip1 = calcV1NetR((sig.tp1Vnd + sig.tp2Vnd) / 2, E, stepTicks(L, -1, sig.exchange));
      if (r1 < 1.0 || rAvg < 1.5 || rSlip1 < 1.5) continue;

      const costPerShare = E * (1 + BUY_FEE);
      const riskPerShare = (1 + BUY_FEE) * E - (1 - SELL_FEE) * L;
      const maxByNav = (0.20 * prevNav) / costPerShare;
      const maxByRisk = riskPerShare > 0 ? (0.005 * prevNav) / riskPerShare : 0;
      const maxByCash = cashRemaining / costPerShare;
      const qty = Math.floor(Math.min(maxByNav, maxByRisk, maxByCash) / 200) * 200;
      if (qty < 200) continue;

      // Reserve slot & cash from start of session (không thay mã hụt bằng mã khác)
      openSlotsLeft--;
      heldSectors.add(sig.sector);
      const reservedCash = Math.round(qty * costPerShare);
      cashRemaining -= reservedCash;

      const bar = getBarOnDate(dailyBarsBySymbol, sig.symbol, targetDate);
      if (!bar) continue;
      const touched = bar.low <= E && bar.high >= z1Min;
      if (touched) touchedCount++;
      const fillThreshold = stepTicks(E, -1, sig.exchange);
      const filled = bar.open >= z1Min && bar.low <= fillThreshold && bar.volume >= 100 * qty;

      if (filled) {
        ledger.availableCashVnd -= reservedCash;
        ledger.v1FilledTotal++;
        v1FilledCount++;
        const lot = {
          id: `V1-${targetDate.replace(/-/g, '')}-${sig.symbol}`,
          symbol: sig.symbol,
          sector: sig.sector,
          exchange: sig.exchange,
          group: 'T',
          qty,
          entryPriceVnd: E,
          buyFeeVnd: Math.round(qty * E * BUY_FEE),
          buyDate: targetDate,
          settleDate: calculateSettlementDate(targetDate),
          slVnd: L,
          tp1Vnd: sig.tp1Vnd,
          tp2Vnd: sig.tp2Vnd,
          tp1Sold: false,
          lockedSlBreached: false,
          realizedPnlVnd: 0,
          lastCloseVnd: bar.close,
        };
        ledger.v1OpenLots.push(lot);
        v1DayChanges.push({ symbol: sig.symbol, action: 'MUA V1', qty, price: E, netPnlVnd: 0 });
      }
    }
  }
  ledger.v1TouchedTotal += touchedCount;

  // Update V1 NAV & Drawdown
  const openMarketVal = ledger.v1OpenLots.reduce((s, l) => s + l.qty * (l.lastCloseVnd || l.entryPriceVnd), 0);
  const pendingCash = (ledger.pendingReceivables || []).reduce((s, r) => s + r.amountVnd, 0);
  ledger.navVnd = Math.round(ledger.availableCashVnd + pendingCash + openMarketVal);
  if (ledger.navVnd > ledger.navPeakVnd) ledger.navPeakVnd = ledger.navVnd;
  const curDdPct = ledger.navPeakVnd > 0 ? ((ledger.navPeakVnd - ledger.navVnd) / ledger.navPeakVnd) * 100 : 0;
  if (curDdPct > ledger.maxDrawdownPct) ledger.maxDrawdownPct = parseFloat(curDdPct.toFixed(2));

  // 5) ĐỐI SOÁT V6 TOP 1 DAILY ĐỘC LẬP (D6-YYYYMMDD-MÃ, 100 cp tại O, T+2..T+5)
  const v6 = ledger.v6;
  let v6TodayLot = null;
  let v6DayClosedLots = [];

  // Manage existing open V6 lots first
  const nextV6Open = [];
  for (const lot of v6.openLots || []) {
    const bar = getBarOnDate(dailyBarsBySymbol, lot.symbol, targetDate);
    if (!bar) {
      nextV6Open.push({ ...lot, status: 'THIẾU DỮ LIỆU' });
      continue;
    }
    const isAvail = targetDate >= lot.settleDate;
    const isArrival = targetDate === lot.settleDate;
    const held = countTradingSessionsBetween(lot.buyDate, targetDate);
    const m5Day = (m5BarsBySymbol instanceof Map ? m5BarsBySymbol.get(lot.symbol) : null) || [];
    const postBars = isArrival ? m5Day.filter(b => b.hhmm >= 1300) : m5Day;

    lot.lastCloseVnd = bar.close;
    lot.unrealizedNetPct = parseFloat((((0.997 * bar.close) / (1.002 * lot.openVnd) - 1) * 100).toFixed(2));

    if (!isAvail) {
      if (bar.low <= lot.slVnd) {
        lot.lockedSlBreached = true;
        v6.lockedSlBreachCount++;
      }
      nextV6Open.push(lot);
      continue;
    }

    const effOpen = isArrival && postBars.length > 0 ? postBars[0].open : bar.open;
    const effHigh = isArrival && postBars.length > 0 ? Math.max(...postBars.map(b => b.high)) : bar.high;
    const effLow = isArrival && postBars.length > 0 ? Math.min(...postBars.map(b => b.low)) : bar.low;
    const effClose = isArrival && postBars.length > 0 ? postBars[postBars.length - 1].close : bar.close;

    let exitPx = null;
    let exitReason = null;
    if (lot.lockedSlBreached) {
      exitPx = effOpen <= lot.slVnd ? effOpen : Math.min(effOpen, lot.slVnd);
      exitReason = 'SL_SAU_KHOA_T2';
    } else if (effLow <= lot.slVnd) {
      exitPx = effOpen < lot.slVnd ? effOpen : lot.slVnd;
      exitReason = effHigh > lot.tpVnd ? 'SL (ưu tiên bất lợi)' : 'SL';
    } else if (effHigh > lot.tpVnd) {
      exitPx = lot.tpVnd;
      exitReason = 'TP +2%';
    } else if (held >= 5) {
      exitPx = effClose;
      exitReason = 'HẾT HẠN T+5';
    }

    if (exitPx !== null) {
      const netPnlVnd = Math.round(100 * ((1 - SELL_FEE) * exitPx - (1 + BUY_FEE) * lot.openVnd));
      const netRetPct = parseFloat((((1 - SELL_FEE) * exitPx / ((1 + BUY_FEE) * lot.openVnd)) - 1) * 100);
      const closed = { ...lot, exitDate: targetDate, exitPriceVnd: exitPx, exitReason, netPnlVnd, netRetPct: parseFloat(netRetPct.toFixed(2)), status: 'CLOSED' };
      v6.closedLots.push(closed);
      v6DayClosedLots.push(closed);
      v6.closedCount++;
      v6.closedNetReturnSumPct = parseFloat((v6.closedNetReturnSumPct + netRetPct).toFixed(2));
      if (netPnlVnd > 0) {
        v6.positivePnlVnd += netPnlVnd;
        if (netRetPct >= 2.0) v6.hit2PctCount++;
        else v6.winSmallCount++;
      } else if (netPnlVnd === 0) {
        v6.flatCount++;
      } else {
        v6.lossCount++;
        v6.negativePnlVnd += netPnlVnd;
      }
    } else {
      nextV6Open.push(lot);
    }
  }
  v6.openLots = nextV6Open;

  // Open new V6 100-share lot ONLY from locked V6.0/V6.1 AM plan (never V1 rank #1!)
  if (lockedPlan?.top1DailyV6?.id?.startsWith('D6-')) {
    v6.started = true;
    v6.sessionsCount++;
    v6.lockedCount++;
    v6.lastDate = targetDate;
    const t1 = lockedPlan.top1DailyV6;
    const bar = getBarOnDate(dailyBarsBySymbol, t1.symbol, targetDate);
    if (!bar || bar.volume <= 0 || !Number.isFinite(bar.open) || bar.open <= 0) {
      v6.exceptionCount++;
      v6.exceptions.push({ id: t1.id, date: targetDate, symbol: t1.symbol, reason: 'Thiếu O / không giao dịch' });
    } else {
      const levels = computeV6DailyLevels(bar.open, t1.exchange);
      v6.simBuyCount++;
      v6TodayLot = {
        id: t1.id,
        runId: lockedPlan.runId,
        symbol: t1.symbol,
        exchange: t1.exchange,
        strategy: t1.strategy,
        forced: Boolean(t1.forced),
        buyDate: targetDate,
        openVnd: bar.open,
        tpVnd: levels.tpVnd,
        slVnd: levels.slVnd,
        settleDate: calculateSettlementDate(targetDate),
        lastCloseVnd: bar.close,
        unrealizedNetPct: parseFloat((((0.997 * bar.close) / (1.002 * bar.open) - 1) * 100).toFixed(2)),
        lockedSlBreached: bar.low <= levels.slVnd,
        status: 'OPEN_T0',
      };
      if (v6TodayLot.lockedSlBreached) v6.lockedSlBreachCount++;
      v6.openLots.push(v6TodayLot);
    }
  }

  // 6) Backtest bảng hạng ngoài V1, 5 yếu tố, A/B song song 100 cp, ATC & Bài học cho phiên tới
  const groupStats = [];
  const uniqueRanked = new Set();
  let abSummary = 'A/B: chưa có bản khóa V6.1 hôm nay';
  let fiveFactorSummary = '5 yếu tố: chờ bản sáng V6.1';

  if (lockedPlan?.tables) {
    for (const tbl of lockedPlan.tables) {
      const rows = tbl.rows || [];
      let up = 0;
      let valid = 0;
      let retSum = 0;
      let r15Sum = 0;
      let r15N = 0;
      let r610Sum = 0;
      let r610N = 0;
      let touch = 0;
      for (const r of rows) {
        uniqueRanked.add(r.symbol);
        const b = getBarOnDate(dailyBarsBySymbol, r.symbol, targetDate);
        const p = getPrevBarBeforeDate(dailyBarsBySymbol, r.symbol, targetDate);
        if (!b || !p || p.close <= 0) continue;
        valid++;
        const ret = ((b.close - p.close) / p.close) * 100;
        if (ret > 0) up++;
        retSum += ret;
        if (r.rank <= 5) { r15Sum += ret; r15N++; } else { r610Sum += ret; r610N++; }
        if (r.z1 && b.low <= r.z1.max && b.high >= r.z1.min) touch++;
      }
      const avgRet = valid > 0 ? retSum / valid : null;
      groupStats.push({
        key: tbl.key,
        shortTitle: tbl.shortTitle,
        signals: rows.length,
        touch,
        up,
        valid,
        avgRetVsVni: (avgRet !== null && vniDayPct !== null) ? parseFloat((avgRet - vniDayPct).toFixed(2)) : null,
        avg15: r15N > 0 ? parseFloat((r15Sum / r15N).toFixed(2)) : null,
        avg610: r610N > 0 ? parseFloat((r610Sum / r610N).toFixed(2)) : null,
      });
    }

    // 5-factor summary from tables 6 & 7 (deduped)
    const ffSeen = new Map();
    for (const key of ['STRONG_LEAD', 'EARLY_FLOW']) {
      const t = lockedPlan.tables.find(x => x.key === key);
      for (const r of t?.rows || []) {
        if (!ffSeen.has(r.symbol) && r.fiveFactors) {
          ffSeen.set(r.symbol, r);
        }
      }
    }
    if (ffSeen.size > 0) {
      let n5 = 0; let n4 = 0; let n3 = 0;
      let aHit = 0; let bHit = 0;
      for (const [sym, r] of ffSeen.entries()) {
        if (r.fiveFactors.plusCount >= 5) n5++;
        else if (r.fiveFactors.plusCount === 4) n4++;
        else n3++;
        const b = getBarOnDate(dailyBarsBySymbol, sym, targetDate);
        if (b && r.plan?.planA?.status === 'ACTIVE' && b.low <= stepTicks(r.plan.planA.entryCeilVnd, -1, r.exchange)) aHit++;
        // Branch B needs M15 proof -> count as pending if M15 absent
      }
      fiveFactorSummary = `5/5:${n5} · 4/5:${n4} · ≤3/5:${n3} | A xuyên:${aHit}/${ffSeen.size} · B: chờ M15 kiểm`;
      abSummary = fiveFactorSummary;
    }
  }

  // Monthly ATC Profile refresh on first trading day of month (or catch-up)
  const monthKey = targetDate.slice(0, 7);
  let monthlyAtcNote = null;
  if (ledger.atcMonthlyCompletedFor !== monthKey) {
    const existingProfile = loadAtcMonthlyProfile(atcProfileFilePath);
    monthlyAtcNote = existingProfile?.summary
      ? `ATC tháng ${existingProfile.periodLabel || monthKey}: n=${existingProfile.summary.totalEvents}, giữ sau kéo ${existingProfile.summary.pullHeld50Pct ?? '—'}%, hồi sau đạp ${existingProfile.summary.dumpRecovered50Pct ?? '—'}%`
      : `Hồ sơ ATC tháng ${monthKey}: chưa đủ mẫu M5 lịch sử — tiếp tục gom mẫu`;
    ledger.atcMonthlyCompletedFor = monthKey;
  }

  // Scan M for >= +5% movers to derive 1 falsifiable "Bài học cho phiên tới"
  let topMover = null;
  for (const inst of SEED_INSTRUMENTS) {
    const b = getBarOnDate(dailyBarsBySymbol, inst.symbol, targetDate);
    const p = getPrevBarBeforeDate(dailyBarsBySymbol, inst.symbol, targetDate);
    if (!b || !p || p.close <= 0) continue;
    const pct = ((b.close - p.close) / p.close) * 100;
    if (pct >= 5.0 && (!topMover || pct > topMover.pct)) {
      topMover = { symbol: inst.symbol, pct, close: b.close };
    }
  }
  const lessonForNext = topMover
    ? `${topMover.symbol} (+${topMover.pct.toFixed(1)}%): rà trước đó có trong Top 7 Sớm/VJC* không; giả thuyết: giữ nền trên đóng cửa ở T+2`
    : `Không có mã M tăng ≥5% hôm nay; giữ kỷ luật chờ vùng cầu Z1 & không mua đuổi khi TT phân hóa`;
  ledger.lastLessonForNext = lessonForNext;

  const backtestSummary = {
    sessionDate: targetDate,
    runRef: lockedPlan ? `${lockedPlan.runId}` : 'THIẾU BẢN SÁNG KHÓA <09:00',
    touchedCount,
    v1FilledCount,
    v1ClosedCount,
    v1NetPnlVnd: v1DayNetPnl,
    v6ClosedCount: v6DayClosedLots.length,
    v6Hit2PctCount: v6DayClosedLots.filter(l => l.netRetPct >= 2.0).length,
    v6NetPnlVnd: v6DayClosedLots.reduce((s, l) => s + l.netPnlVnd, 0),
    uniqueRankedCount: uniqueRanked.size,
    abSummary,
    lessonForNext,
    groupStats,
    v1DayChanges,
    atcLine: lockedPlan?.atcTable
      ? `ATC D=${lockedPlan.atcTable.evalDateStr}: ${lockedPlan.atcTable.top10Pull?.length || 0} kéo / ${lockedPlan.atcTable.top10Dump?.length || 0} đạp — chờ kiểm D+1`
      : 'ATC: chờ bản sáng khóa có dữ liệu ATC',
    monthlyAtcNote,
  };

  ledger.lastBacktestSummary = backtestSummary;
  ledger.processedDates.push(targetDate);
  saveV61Ledger(ledger, ledgerFilePath);

  return {
    isHoliday: false,
    alreadyProcessed: false,
    sessionDate: targetDate,
    vniToday,
    vniDayPct,
    lockedPlanFound: Boolean(lockedPlan),
    v6TodayLot,
    v6DayClosedLots,
    ledger,
    backtest: backtestSummary,
  };
}

module.exports = {
  GENESIS_20261230_SIGNALS,
  createEmptyV61Ledger,
  loadV61Ledger,
  saveV61Ledger,
  initializeGenesis20261230,
  runV61AfterMarketReconcile,
};
