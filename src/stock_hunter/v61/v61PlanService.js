/**
 * AI STOCK HUNTER V6.1 - Plan Lifecycle Service (Trước phiên • Trong phiên • Chạy thử sau đóng cửa • Ngày nghỉ)
 * Lưu trữ khóa sáng chính thức tại `data/sh_v61_am_plans.json` (KHÔNG ghi đè bản đã khóa trước 09:00).
 */

const fs = require('fs');
const path = require('path');
const { SEED_INSTRUMENTS, EXTRA_SCAN_CANDIDATES, mergeDynamicVn30Instruments } = require('../config/universeSeed');
const { toVnComponents, isTradingDay, nextTradingDay, addTradingDays } = require('../core/calendar');
const {
  loadDailyCache,
  refreshDailyCache,
  fetchRealtimeBatch,
  fetchM5BatchForSession,
  aggregateTimeframeBars,
} = require('../data/marketDataProvider');
const { loadSmartMoneyCache } = require('../data/smartMoneyProvider');
const { loadFundamentalsCache } = require('../data/fundamentalValuationProvider');
const { fetchLiveVN30Symbols } = require('../../vn30Resolver');
const {
  computeV61SymbolBaseMetrics,
  classifyV5MarketState,
  partitionAndScoreUniverse,
} = require('./v61ScoringEngine');
const { buildV61DecisionTables, computeV6DailyLevels } = require('./v61EntryPlanner');
const {
  analyzeSymbolM5AndAtc,
  buildStandaloneAtcTable,
  attachZeroWeightAnnotations,
  summarizeM5Coverage,
  loadAtcMonthlyProfile,
} = require('./v61M5AtcAuditor');
const { evaluateAntiSharkVerdict } = require('../engines/antiSharkEngine');

const DATA_DIR = path.join(__dirname, '..', '..', '..', 'data');
const AM_PLANS_FILE = path.join(DATA_DIR, 'sh_v61_am_plans.json');
const SIM_LEDGER_FILE = path.join(DATA_DIR, 'sh_v61_sim_ledger.json');

function loadAmPlanStore(filePath = AM_PLANS_FILE) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.plansByDate) return parsed;
    }
  } catch (e) { /* fallback */ }
  return { schemaVersion: '6.1', plansByDate: {} };
}

function saveAmPlanStore(store, filePath = AM_PLANS_FILE) {
  if (!filePath) return;
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (e) {
    console.error('⚠️ v61PlanService.saveAmPlanStore error:', e.message);
  }
}

function getLockedAmPlan(dateStr, filePath = AM_PLANS_FILE) {
  const store = loadAmPlanStore(filePath);
  const p = store.plansByDate?.[dateStr];
  return p && p.locked === true ? p : null;
}

function loadLatestBacktestOneLiner(ledgerFile = SIM_LEDGER_FILE) {
  try {
    if (!ledgerFile || !fs.existsSync(ledgerFile)) {
      return 'Backtest gần nhất: chưa có dữ liệu sổ V6.1 (chạy sau phiên để tạo).';
    }
    const ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    const last = ledger?.lastBacktestSummary;
    if (!last) return `Backtest gần nhất: V1 NAV ${Math.round((ledger?.navVnd || 60000000) / 1e6)}tr · V6 chưa phát sinh.`;
    return `Backtest ${last.sessionDate}: chạm ${last.touchedCount}/khớp ${last.v1FilledCount}/đóng ${last.v1ClosedCount} · V1 ròng ${last.v1NetPnlVnd >= 0 ? '+' : ''}${Math.round(last.v1NetPnlVnd / 1000)}k · V6 ${last.v6ClosedCount > 0 ? `${last.v6ClosedCount} đóng/${last.v6Hit2PctCount} đạt +2%/${last.v6NetPnlVnd >= 0 ? '+' : ''}${Math.round(last.v6NetPnlVnd / 1000)}k` : 'chưa có dữ liệu'}.`;
  } catch (e) {
    return 'Backtest gần nhất: lỗi đọc sổ mô phỏng.';
  }
}

/**
 * Xác định chế độ chạy theo giờ Việt Nam và lịch giao dịch thực tế.
 */
function resolveV61RunMode(now = new Date(), { explicitMode = null } = {}) {
  const vn = toVnComponents(now);
  const todayIsTrading = isTradingDay(vn.dateStr);
  const nextTd = nextTradingDay(vn.dateStr);

  if (explicitMode === 'INTRADAY') {
    return {
      runMode: todayIsTrading ? 'INTRADAY_TRIAL' : 'HOLIDAY',
      vnDateStr: vn.dateStr,
      vnTimeLabel: vn.timeLabel,
      todayIsTrading,
      targetDateStr: nextTd,
      shouldLockAm: false,
      isLateRun: todayIsTrading && vn.hhmm >= 900,
    };
  }

  if (!todayIsTrading) {
    return {
      runMode: 'HOLIDAY',
      vnDateStr: vn.dateStr,
      vnTimeLabel: vn.timeLabel,
      todayIsTrading: false,
      targetDateStr: nextTd,
      shouldLockAm: false,
      isLateRun: false,
    };
  }

  if (vn.hhmm < 900) {
    return {
      runMode: 'OFFICIAL_PRE_MARKET',
      vnDateStr: vn.dateStr,
      vnTimeLabel: vn.timeLabel,
      todayIsTrading: true,
      targetDateStr: vn.dateStr,
      shouldLockAm: true,
      isLateRun: false,
    };
  }

  if (vn.hhmm < 1445) {
    return {
      runMode: 'INTRADAY_TRIAL',
      vnDateStr: vn.dateStr,
      vnTimeLabel: vn.timeLabel,
      todayIsTrading: true,
      targetDateStr: nextTd,
      shouldLockAm: false,
      isLateRun: true,
    };
  }

  return {
    runMode: 'POST_CLOSE_TRIAL',
    vnDateStr: vn.dateStr,
    vnTimeLabel: vn.timeLabel,
    todayIsTrading: true,
    targetDateStr: nextTd,
    shouldLockAm: false,
    isLateRun: false,
  };
}

/**
 * Xác định ngày nến đóng cửa gần nhất dùng để xếp hạng (KHÔNG dùng phần giá chưa chốt của phiên đang chạy!).
 */
function resolveCompletedDataDate(vnindexBars = [], modeInfo) {
  const sortedDates = Array.from(new Set((vnindexBars || []).map(b => b.dateStr).filter(Boolean))).sort();
  if (sortedDates.length === 0) return addTradingDays(modeInfo.vnDateStr, -1);

  if (modeInfo.runMode === 'OFFICIAL_PRE_MARKET' || modeInfo.runMode === 'INTRADAY_TRIAL') {
    // Tuyệt đối chỉ dùng nến ngày < todayDateStr (không hồi tố phần giá đã diễn ra hôm nay)
    const prior = sortedDates.filter(d => d < modeInfo.vnDateStr);
    return prior.length > 0 ? prior[prior.length - 1] : sortedDates[sortedDates.length - 1];
  }
  // POST_CLOSE_TRIAL hoặc HOLIDAY: lấy ngày nến đã chốt <= vnDateStr
  const closed = sortedDates.filter(d => d <= modeInfo.vnDateStr);
  return closed.length > 0 ? closed[closed.length - 1] : sortedDates[sortedDates.length - 1];
}

/**
 * Xây dựng ảnh chụp trong phiên riêng biệt, đối chiếu bản AM đã khóa (KHÔNG sửa bản AM).
 */
function buildIntradaySnapshot({ lockedAmPlan, liveQuotesMap = new Map(), bars15mMap = new Map(), now = new Date(), ledgerState = null }) {
  const vn = toVnComponents(now);
  const warnings = [];
  const lostZones = [];
  const activeBranchB = [];
  let top1Live = null;

  if (lockedAmPlan?.top1DailyV6) {
    const t1 = lockedAmPlan.top1DailyV6;
    const q = liveQuotesMap.get(t1.symbol);
    if (q && q.priceVnd > 0) {
      const openPx = q.openVnd > 0 ? q.openVnd : q.priceVnd;
      const levels = computeV6DailyLevels(openPx, t1.exchange);
      const netPct = (0.997 * q.priceVnd) / (1.002 * openPx) - 1;
      top1Live = {
        id: t1.id,
        symbol: t1.symbol,
        openVnd: openPx,
        liveVnd: q.priceVnd,
        netPct: parseFloat((netPct * 100).toFixed(2)),
        tpVnd: levels?.tpVnd || null,
        slVnd: levels?.slVnd || null,
      };
    }
  }

  // Kiểm tra các vùng Z1 trong bản khóa sáng (V1 + 8 bảng) xem đã mất vùng chưa
  const checkRows = [];
  if (lockedAmPlan?.v1Inputs) checkRows.push(...lockedAmPlan.v1Inputs.map(r => ({ ...r, src: 'V1' })));
  if (lockedAmPlan?.tables) {
    for (const tbl of lockedAmPlan.tables) {
      for (const r of tbl.rows || []) {
        if (r.plan?.z1) checkRows.push({ ...r, src: tbl.shortTitle });
      }
    }
  }
  const seenLost = new Set();
  for (const r of checkRows) {
    const q = liveQuotesMap.get(r.symbol);
    const z1 = r.z1 || r.plan?.z1;
    if (!q || !q.priceVnd || !z1) continue;
    if (q.priceVnd < z1.min && !seenLost.has(r.symbol)) {
      seenLost.add(r.symbol);
      lostZones.push({ symbol: r.symbol, liveVnd: q.priceVnd, z1Min: z1.min, z1Max: z1.max, src: r.src });
    }
    // Check Branch B M15 breakout confirmation on Tables 6 & 7
    const planB = r.plan?.planB;
    if (planB?.status === 'ACTIVE' && planB.kLevelVnd) {
      const m15 = bars15mMap.get(r.symbol) || [];
      const todayM15 = m15.filter(b => b.dateStr === vn.dateStr && b.barKind !== 'ATC');
      const lastBar = todayM15[todayM15.length - 1];
      if (lastBar && lastBar.close > planB.kLevelVnd && q.priceVnd <= planB.entryCeilVnd) {
        const priorSameSlot = m15.filter(b => b.dateStr < vn.dateStr && b.timeLabel === lastBar.timeLabel).slice(-20);
        const avg20 = priorSameSlot.length >= 5 ? priorSameSlot.reduce((s, b) => s + b.volume, 0) / priorSameSlot.length : null;
        if (avg20 && lastBar.volume >= avg20) {
          activeBranchB.push({
            symbol: r.symbol,
            kLevelVnd: planB.kLevelVnd,
            liveVnd: q.priceVnd,
            entryCeilVnd: planB.entryCeilVnd,
            volRatio: parseFloat((lastBar.volume / avg20).toFixed(2)),
          });
        }
      }
    }
  }

  // Cảnh báo vị thế mô phỏng đang mở nếu có
  for (const lot of ledgerState?.v1OpenLots || []) {
    const q = liveQuotesMap.get(lot.symbol);
    if (q && q.priceVnd > 0 && q.priceVnd <= lot.slVnd) {
      warnings.push(`V1 ${lot.symbol}: giá ${Math.round(q.priceVnd) / 1000} <= SL ${Math.round(lot.slVnd) / 1000}`);
    }
  }

  return {
    capturedAt: now.toISOString(),
    timeLabel: vn.timeLabel,
    dateStr: vn.dateStr,
    hasLockedAm: Boolean(lockedAmPlan),
    top1Live,
    lostZones: lostZones.slice(0, 12),
    activeBranchB: activeBranchB.slice(0, 6),
    warnings,
  };
}

/**
 * Pipeline lõi V6.1 (chạy thuần được cho cả production lẫn unit test không gọi mạng).
 */
function runV61PlanFromData({
  now = new Date(),
  explicitMode = null,
  dryRun = false,
  instruments = SEED_INSTRUMENTS,
  extraInstruments = EXTRA_SCAN_CANDIDATES,
  dailyBarsBySymbol = {},
  smCache = {},
  fundCache = {},
  m5AuditDataBySymbol = new Map(),
  liveQuotesMap = new Map(),
  bars15mMap = new Map(),
  planStorePath = AM_PLANS_FILE,
  ledgerFilePath = SIM_LEDGER_FILE,
  atcProfile = null,
  allowPreviewOnHoliday = true,
  strictZeroWeightV61 = false,
}) {
  const modeInfo = resolveV61RunMode(now, { explicitMode });
  const vnindexBars = dailyBarsBySymbol.VNINDEX || [];
  const vn30Bars = dailyBarsBySymbol.VN30 || [];
  const dataAnchorDateStr = resolveCompletedDataDate(vnindexBars, modeInfo);

  // Nếu là OFFICIAL_PRE_MARKET và đã khóa bản đầu sáng nay rồi -> trả về đúng bản đã khóa (không ghi đè!)
  const existingLockedToday = modeInfo.todayIsTrading ? getLockedAmPlan(modeInfo.vnDateStr, planStorePath) : null;
  if (modeInfo.runMode === 'OFFICIAL_PRE_MARKET' && existingLockedToday && !dryRun) {
    return {
      ...existingLockedToday,
      reusedLockedPlan: true,
      latestBacktestLine: loadLatestBacktestOneLiner(ledgerFilePath),
    };
  }

  // Tính metrics nền cho toàn bộ M mã + extra OOS (KHÔNG dùng M5/ATC!)
  const baseSymbolSet = new Set(instruments.map(i => i.symbol));
  const combined = [...instruments, ...extraInstruments.filter(e => !baseSymbolSet.has(e.symbol))];
  const metaMap = new Map(combined.map(i => [i.symbol, i]));

  const metricsList = combined.map((inst) => {
    const dBars = dailyBarsBySymbol[inst.symbol] || [];
    const wBars = aggregateTimeframeBars(dBars, '1W', dataAnchorDateStr);
    const mBars = aggregateTimeframeBars(dBars, '1M', dataAnchorDateStr);
    return computeV61SymbolBaseMetrics({
      inst,
      dailyBars: dBars,
      weeklyBars: wBars,
      monthlyBars: mBars,
      vnindexBars,
      smProfile: smCache?.foreignBySymbol?.[inst.symbol] || null,
      fundData: fundCache?.bySymbol?.[inst.symbol] || null,
      evalDateStr: dataAnchorDateStr,
      liveQuote: modeInfo.runMode === 'INTRADAY_TRIAL' ? liveQuotesMap.get(inst.symbol) : null,
    });
  });

  const marketState = classifyV5MarketState({ vnindexBars, vn30Bars, metricsList, evalDateStr: dataAnchorDateStr });
  const metricsBySym = new Map(metricsList.map(m => [m.symbol, m]));

  // 1) Rà M5 toàn phiên + M5 2 chiều cuối phiên + ATC từ dữ liệu đã hoàn tất (zero look-ahead)
  const auditsMap = new Map();
  for (const inst of combined) {
    const m = metricsBySym.get(inst.symbol);
    const m5Entry = m5AuditDataBySymbol instanceof Map ? m5AuditDataBySymbol.get(inst.symbol) : null;
    const isNonVn30Thin = !inst.isVn30 && ((m?.tv20Bil ?? 0) < 20);
    const audit = analyzeSymbolM5AndAtc({
      symbol: inst.symbol,
      sectorCode: inst.sectorCode,
      exchange: inst.exchange,
      d1Bar: m?.latestBar || null,
      prevClose: m?.prevClose || null,
      m5Bars: m5Entry?.m5Bars || [],
      m5SecondaryBars: m5Entry?.m5SecondaryBars || [],
      m15Bars: m5Entry?.m15Bars || [],
      m5Source: m5Entry?.m5Source || null,
      m15Source: m5Entry?.m15Source || null,
      isNonVn30Thin,
    });
    auditsMap.set(inst.symbol, audit);
  }

  // 2) Chế độ Anti-Shark V7 (mặc định thực chiến): Đánh giá bẫy cá mập TRƯỚC khi xếp hạng & tạo vùng mua
  const breadth20Pct = marketState?.breadth?.pctAboveMa20 ?? 50;
  let sharkTrapWarnings = [];
  if (!strictZeroWeightV61) {
    for (const m of metricsList) {
      if (!m || !m.bars || m.bars.length === 0) continue;
      m.antiShark = evaluateAntiSharkVerdict({
        inst: m.inst || metaMap.get(m.symbol) || { symbol: m.symbol, isVn30: m.isVn30 },
        bars: m.bars,
        prevClose: m.prevClose,
        m5Audit: auditsMap.get(m.symbol) || null,
        smProfile: m.smProfile || null,
        tv20Bil: m.tv20Bil,
        marketBreadth20Pct: breadth20Pct,
      });
    }
  }

  // 3) Phân hoạch T/W/B, chấm V6 TOP 1, V1 & 8 bảng TOP 10
  const partResult = partitionAndScoreUniverse(metricsList, marketState, { strictZeroWeightV61 });
  const decision = buildV61DecisionTables({
    partResult,
    targetDateStr: modeInfo.targetDateStr,
    liveQuotesMap: new Map(), // Ranking strictly uses completed EOD data!
    strictZeroWeightV61,
  });

  // 4) Ghép nhãn `(M5 · ATC)` (strictZeroWeightV61 kiểm bất biến trọng số 0; thực chiến Anti-Shark giữ nhãn hiển thị)
  if (strictZeroWeightV61) {
    attachZeroWeightAnnotations(decision, auditsMap);
  } else {
    const getTag = (sym) => auditsMap.get(sym)?.mergedTag || '';
    if (decision.top1DailyV6) decision.top1DailyV6.displayTag = getTag(decision.top1DailyV6.symbol);
    for (const r of decision.v1Inputs || []) r.displayTag = getTag(r.symbol);
    for (const tbl of decision.tables || []) {
      for (const r of tbl.rows || []) r.displayTag = getTag(r.symbol);
    }

    // Tổng hợp danh sách cảnh báo bẫy cá mập nổi bật nhất hôm nay (ưu tiên mã nóng/thanh khoản cao/kéo ATC/bo cung/BSI distribution)
    sharkTrapWarnings = metricsList
      .filter(m => !m.isOutOfSample && m.antiShark?.hardBlockedForTPlusBuy && m.antiShark?.trapReasonVi)
      .filter(m => (m.tv20Bil ?? 0) >= 15 || m.isVn30 || m.antiShark.atcM5?.isFakeAtcPull || m.antiShark.boCung?.isBoCung || m.antiShark.isDistributionTrap)
      .sort((a, b) =>
        (b.antiShark.trapSeverity - a.antiShark.trapSeverity)
        || ((b.tv20Bil ?? 0) - (a.tv20Bil ?? 0))
      )
      .slice(0, 12)
      .map(m => ({
        symbol: m.symbol,
        sector: m.sector,
        closeVnd: m.close,
        anchorPriceVnd: m.antiShark.anchorPriceVnd,
        ret1dPct: m.ret1dPct,
        tv20Bil: m.tv20Bil,
        trapCategory: m.antiShark.trapCategory,
        trapReasonVi: m.antiShark.trapReasonVi,
      }));
  }

  // Khuyến nghị tỷ trọng tiền mặt & kỷ luật thị trường theo độ rộng thực chất (SKILL.md + Backtest 3.2 năm)
  const sc = marketState?.stateCode || 'C';
  let regimeAllocation = {
    cashPctLabel: '40–50% tiền mặt',
    stanceVi: 'Chọn lọc từng mã có nền chặt, tránh mua đuổi giá xanh',
  };
  if (sc === 'A' && breadth20Pct >= 52) {
    regimeAllocation = { cashPctLabel: '20–30% tiền mặt', stanceVi: 'Tích cực lan tỏa — ưu tiên cổ phiếu đầu ngành đã rũ xong cung ngắn hạn' };
  } else if (sc === 'B' && breadth20Pct >= 42) {
    regimeAllocation = { cashPctLabel: '40–50% tiền mặt', stanceVi: 'Luân chuyển ngành — chỉ giải ngân tại vùng hỗ trợ có cầu đỡ' };
  } else if (sc === 'D' || breadth20Pct <= 22) {
    regimeAllocation = { cashPctLabel: '70–85% tiền mặt', stanceVi: 'Áp lực bán lan rộng — bảo toàn vốn, chỉ canh kiệt bán doanh nghiệp đầu ngành' };
  } else if (sc === 'F' || sc === 'C' || breadth20Pct < 38) {
    regimeAllocation = { cashPctLabel: '60–70% tiền mặt', stanceVi: 'Thị trường phân hóa yếu / kéo trụ — hạn chế mở mới, tuyệt đối không mua đuổi' };
  }

  const m5Coverage = summarizeM5Coverage(auditsMap, baseSymbolSet);
  const atcTable = buildStandaloneAtcTable(auditsMap, metaMap, dataAnchorDateStr);

  // 4) Ảnh chụp trong phiên (chỉ tách riêng, KHÔNG sửa ranking/AM plan)
  let ledgerState = null;
  try {
    if (ledgerFilePath && fs.existsSync(ledgerFilePath)) {
      ledgerState = JSON.parse(fs.readFileSync(ledgerFilePath, 'utf8'));
    }
  } catch (e) { /* ignore */ }

  const intradaySnapshot = modeInfo.runMode === 'INTRADAY_TRIAL'
    ? buildIntradaySnapshot({
        lockedAmPlan: existingLockedToday || decision,
        liveQuotesMap,
        bars15mMap,
        now,
        ledgerState,
      })
    : null;

  const isOfficialLocked = modeInfo.runMode === 'OFFICIAL_PRE_MARKET' && !dryRun;
  const compactTarget = String(modeInfo.targetDateStr).replace(/-/g, '');
  const runId = isOfficialLocked
    ? `TPlus_AM_${compactTarget}_V61`
    : `V61_${modeInfo.runMode}_${compactTarget}_${modeInfo.vnTimeLabel.replace(':', '')}`;

  const headerLabel = modeInfo.runMode === 'OFFICIAL_PRE_MARKET'
    ? `TPlus_AM_${compactTarget} V6.1`
    : modeInfo.runMode === 'HOLIDAY'
      ? (allowPreviewOnHoliday ? `THỬ V6.1 (NGÀY NGHỈ → ${modeInfo.targetDateStr})` : `NGÀY NGHỈ — Phiên kế ${modeInfo.targetDateStr}`)
      : modeInfo.runMode === 'INTRADAY_TRIAL'
        ? (existingLockedToday ? `TRONG PHIÊN ${modeInfo.vnTimeLabel} • Đích ${modeInfo.targetDateStr}` : `CHẠY TRỄ ${modeInfo.vnTimeLabel} (THỬ V6.1 → ${modeInfo.targetDateStr})`)
        : `THỬ V6.1 • Phiên đích ${modeInfo.targetDateStr}`;

  const vn30Count = instruments.filter(i => i.isVn30).length;
  const validWithPrice = metricsList.filter(m => !m.isOutOfSample && m.barsCount > 0).length;
  const fullScoreCount = metricsList.filter(m => !m.isOutOfSample && m.qualifiedTech).length;

  const planPayload = {
    schemaVersion: '6.1',
    runId,
    headerLabel,
    runMode: modeInfo.runMode,
    locked: isOfficialLocked,
    dryRun: Boolean(dryRun),
    isLateRun: Boolean(modeInfo.isLateRun && !existingLockedToday),
    todayIsTrading: modeInfo.todayIsTrading,
    vnDateStr: modeInfo.vnDateStr,
    vnTimeLabel: modeInfo.vnTimeLabel,
    completedAt: now.toISOString(),
    targetDateStr: modeInfo.targetDateStr,
    dataAnchorDateStr,
    universeStats: {
      M: partResult.M,
      vn30Count,
      validWithPrice,
      fullScoreCount,
      partitionCheck: partResult.partitionCheck,
      oosScanned: partResult.oosMetrics.length,
      extraNotable: partResult.extraNotable.map(m => ({ symbol: m.symbol, sector: m.sector, ret1dPct: m.ret1dPct, rs5: m.rs5 })),
    },
    marketState,
    regimeAllocation,
    antiSharkMode: !strictZeroWeightV61,
    sharkTrapWarnings,
    top1DailyV6: modeInfo.runMode === 'HOLIDAY' && !allowPreviewOnHoliday ? null : decision.top1DailyV6,
    v1Inputs: decision.v1Inputs,
    tables: decision.tables,
    atcTable,
    m5Coverage,
    antiSharkBySymbol: !strictZeroWeightV61
      ? Object.fromEntries(metricsList.filter(m => m.antiShark).map(m => [m.symbol, {
          hardBlockedForTPlusBuy: m.antiShark.hardBlockedForTPlusBuy,
          isBlacklist: m.antiShark.isBlacklist,
          isBoCung: m.antiShark.boCung?.isBoCung || false,
          isCore: m.antiShark.isCore,
          trapCategory: m.antiShark.trapCategory,
          trapSeverity: m.antiShark.trapSeverity || 0,
          trapReasonVi: m.antiShark.trapReasonVi,
          anchorPriceVnd: m.antiShark.anchorPriceVnd,
          trueResistanceVnd: m.antiShark.trueResistanceVnd,
          roomToResistancePct: m.antiShark.roomToResistancePct,
          archetype: m.antiShark.archetype,
        }]))
      : {},
    m5SummaryBySymbol: Object.fromEntries(Array.from(auditsMap.entries()).map(([s, a]) => [s, {
      m5CoverageStatus: a.m5CoverageStatus,
      m5Label: a.m5Label,
      atcStatus: a.atcStatus,
      P: a.P,
      C: a.C,
      dRaw: a.dRaw,
      klAtcPct: a.klAtcPct,
      mergedTag: a.mergedTag,
    }])),
    intradaySnapshot,
    monthlyAtcProfileMonth: atcProfile?.monthKey || null,
    openPositionAlert: (ledgerState?.v1OpenLots?.length || 0) > 0
      ? `V1 mở ${ledgerState.v1OpenLots.length} mã: ${ledgerState.v1OpenLots.map(l => `${l.symbol} SL ${Math.round(l.slVnd) / 1000}`).join(', ')}`
      : null,
    latestBacktestLine: loadLatestBacktestOneLiner(ledgerFilePath),
    nkgSummary: {
      step1: partResult.nkgCountStep1,
      step2: partResult.nkgCountStep2,
      matched: partResult.nkgCountMatched,
    },
  };

  if (isOfficialLocked) {
    const store = loadAmPlanStore(planStorePath);
    if (!store.plansByDate[modeInfo.vnDateStr]) {
      store.plansByDate[modeInfo.vnDateStr] = planPayload;
      saveAmPlanStore(store, planStorePath);
    }
  }

  return planPayload;
}

/**
 * Runner thực tế gọi dữ liệu VPS/VNDirect cho Trước phiên / Trong phiên / Thử sau đóng cửa.
 */
async function runV61Plan({
  now = new Date(),
  explicitMode = null,
  dryRun = false,
  forceRefresh = false,
  fetchM5 = true,
  m5MaxSymbols = 185,
  planStorePath = AM_PLANS_FILE,
  ledgerFilePath = SIM_LEDGER_FILE,
  strictZeroWeightV61 = false,
} = {}) {
  const liveVn30 = await fetchLiveVN30Symbols().catch(() => []);
  const activeInstruments = mergeDynamicVn30Instruments(liveVn30);
  const baseSet = new Set(activeInstruments.map(i => i.symbol));
  const extraInstruments = EXTRA_SCAN_CANDIDATES.filter(e => !baseSet.has(e.symbol));
  const allInstruments = [...activeInstruments, ...extraInstruments];
  const exchangeMap = {};
  for (const i of allInstruments) exchangeMap[i.symbol] = i.exchange;

  let dailyCache = loadDailyCache();
  if (forceRefresh || !dailyCache.barsBySymbol || Object.keys(dailyCache.barsBySymbol).length < 150) {
    dailyCache = await refreshDailyCache(allInstruments, forceRefresh);
  }
  const dailyBarsBySymbol = dailyCache.barsBySymbol || {};
  const modeInfo = resolveV61RunMode(now, { explicitMode });
  const dataAnchorDateStr = resolveCompletedDataDate(dailyBarsBySymbol.VNINDEX || [], modeInfo);

  // Fetch live quotes only if intraday snapshot is needed
  let liveQuotesMap = new Map();
  let bars15mMap = new Map();
  if (modeInfo.runMode === 'INTRADAY_TRIAL') {
    liveQuotesMap = await fetchRealtimeBatch(activeInstruments.map(i => i.symbol), exchangeMap).catch(() => new Map());
  }

  // Fetch M5 batch for dataAnchorDateStr across M + extra scanned symbols (for full M5 coverage & standalone ATC Top 10!)
  let m5AuditDataBySymbol = new Map();
  if (fetchM5) {
    const targets = allInstruments.slice(0, m5MaxSymbols).map(i => i.symbol);
    // Cross-check non-VN30 thin symbols on secondary source (sample capped for fast turnaround)
    const crossCheckSet = new Set(
      activeInstruments.filter(i => !i.isVn30).slice(0, 12).map(i => i.symbol)
    );
    m5AuditDataBySymbol = await fetchM5BatchForSession(targets, exchangeMap, {
      targetDateStr: dataAnchorDateStr,
      lookbackDays: 6,
      crossCheckSymbols: crossCheckSet,
      asOfMs: now.getTime(),
      batchSize: 8,
    }).catch(() => new Map());
  }

  return runV61PlanFromData({
    now,
    explicitMode,
    dryRun,
    instruments: activeInstruments,
    extraInstruments,
    dailyBarsBySymbol,
    smCache: loadSmartMoneyCache(),
    fundCache: loadFundamentalsCache(),
    m5AuditDataBySymbol,
    liveQuotesMap,
    bars15mMap,
    planStorePath,
    ledgerFilePath,
    atcProfile: loadAtcMonthlyProfile(),
    strictZeroWeightV61,
  });
}

module.exports = {
  AM_PLANS_FILE,
  SIM_LEDGER_FILE,
  loadAmPlanStore,
  saveAmPlanStore,
  getLockedAmPlan,
  loadLatestBacktestOneLiner,
  resolveV61RunMode,
  resolveCompletedDataDate,
  buildIntradaySnapshot,
  runV61PlanFromData,
  runV61Plan,
};
