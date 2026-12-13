/**
 * AI STOCK HUNTER V3.0 - Historical Walk-Forward Backtest Engine (T+2 Realistic)
 * Chạy mô phỏng không look-ahead trên dữ liệu lịch sử `data/sh_cache_d.json` (131 mã + VNINDEX):
 * - Phí mua 0.15%, phí bán 0.15%, thuế bán 0.10%, slippage vào/ra 0.15%
 * - Khóa hàng T+2 thật sự (không được cắt lỗ trước ngày settleDate -> đo tail risk T+2 thực tế)
 * - Hỗ trợ Partial TP1 (50%), Trailing Stop đơn điệu, Time-Stop 19 phiên, Kill Switch
 * - Phân rã kết quả theo Chiến lược (S01–S06), Market Regime & Walk-Forward 60/40
 */

const fs = require('fs');
const path = require('path');
const sh = require('../src/stock_hunter');

function buildDateIndex(bars = []) {
  const map = new Map();
  for (let i = 0; i < bars.length; i++) {
    map.set(bars[i].dateStr, i);
  }
  return map;
}

function summarizeTrades(trades = [], startNav = 60000000) {
  const total = trades.length;
  if (total === 0) {
    return {
      total: 0, wins: 0, losses: 0, winrate: 0,
      grossWinVnd: 0, grossLossVnd: 0, netPnlVnd: 0, netReturnPct: 0,
      avgWinPct: 0, avgLossPct: 0, profitFactor: 0, expectancyPct: 0,
    };
  }
  const winList = trades.filter(t => t.netPnlVnd > 0);
  const lossList = trades.filter(t => t.netPnlVnd <= 0);
  const grossWinVnd = winList.reduce((s, t) => s + t.netPnlVnd, 0);
  const grossLossVnd = Math.abs(lossList.reduce((s, t) => s + t.netPnlVnd, 0));
  const netPnlVnd = trades.reduce((s, t) => s + t.netPnlVnd, 0);
  const avgWinPct = winList.length > 0 ? winList.reduce((s, t) => s + t.netPnlPct, 0) / winList.length : 0;
  const avgLossPct = lossList.length > 0 ? lossList.reduce((s, t) => s + t.netPnlPct, 0) / lossList.length : 0;
  const winrate = (winList.length / total) * 100;
  const profitFactor = grossLossVnd > 0 ? grossWinVnd / grossLossVnd : (grossWinVnd > 0 ? 99 : 0);
  const expectancyPct = ((winrate / 100) * avgWinPct) + ((1 - winrate / 100) * avgLossPct);

  return {
    total,
    wins: winList.length,
    losses: lossList.length,
    winrate: parseFloat(winrate.toFixed(1)),
    grossWinVnd: Math.round(grossWinVnd),
    grossLossVnd: Math.round(grossLossVnd),
    netPnlVnd: Math.round(netPnlVnd),
    netReturnPct: parseFloat(((netPnlVnd / startNav) * 100).toFixed(2)),
    avgWinPct: parseFloat(avgWinPct.toFixed(2)),
    avgLossPct: parseFloat(avgLossPct.toFixed(2)),
    profitFactor: parseFloat(profitFactor.toFixed(2)),
    expectancyPct: parseFloat(expectancyPct.toFixed(2)),
  };
}

function runBacktest({ initialNavVnd = 60000000, maxDays = null, writeReport = true, seedAgentMemory = false } = {}) {
  const t0 = Date.now();
  const cache = sh.marketDataProvider.loadDailyCache(true);
  const barsBySymbol = cache.barsBySymbol || {};
  const vniBars = barsBySymbol['VNINDEX'] || [];

  if (vniBars.length < 150) {
    throw new Error(`Không đủ dữ liệu VNINDEX trong sh_cache_d.json (hiện có ${vniBars.length} phiên).`);
  }

  // Tiền xử lý index ngày cho 131 mã để cắt slice O(1) không look-ahead
  const symbols = sh.SEED_INSTRUMENTS.map(i => i.symbol);
  const dateIndexBySym = new Map();
  for (const sym of symbols) {
    dateIndexBySym.set(sym, buildDateIndex(barsBySymbol[sym] || []));
  }

  const warmup = 150;
  const startIdx = maxDays ? Math.max(warmup, vniBars.length - maxDays) : warmup;
  const simDates = vniBars.slice(startIdx).map(b => b.dateStr);
  const splitIdx = Math.floor(simDates.length * 0.6);
  const splitDateStr = simDates[splitIdx] || simDates[simDates.length - 1];

  // Khởi tạo Ledger & V5.0 Agent Memory Bridge in-memory (strictly causal, zero look-ahead!)
  const ledger = new sh.LedgerService(null, initialNavVnd);
  const agentBridge = new sh.stockLearning.StockAgentMemoryBridge({
    memoryFilePath: null,
    knowledgeFilePath: null,
  });
  let priorState = { marketRegime: null, specialWatchBySymbol: {}, supplyDemandBySymbol: {} };

  const equityCurve = [];
  let maxPeakNav = initialNavVnd;
  let maxDrawdownPct = 0;
  let tPlus2LockedBreaches = 0;
  let totalSignalsGenerated = 0;
  const entryRegimeByLot = new Map();
  const regimeDayCounts = {};

  console.log(`🧪 [Backtest Stock Hunter V5.0 — Causal Self-Learning] Chạy trên ${simDates.length} phiên (${simDates[0]} → ${simDates[simDates.length - 1]}) | Vốn: ${(initialNavVnd / 1e6).toFixed(0)}tr`);

  for (let dIdx = 0; dIdx < simDates.length; dIdx++) {
    const dateStr = simDates[dIdx];
    const asOf = new Date(`${dateStr}T14:20:00+07:00`);
    const vniIdx = startIdx + dIdx;
    const vniSlice = vniBars.slice(0, vniIdx); // strictly < today
    const vniToday = vniBars[vniIdx];
    const vniPrev = vniBars[vniIdx - 1];
    const vniChangePct = vniPrev && vniPrev.close > 0
      ? parseFloat((((vniToday.close - vniPrev.close) / vniPrev.close) * 100).toFixed(2))
      : 0;
    const vnindexLive = {
      index: vniToday.close,
      refIndex: vniPrev?.close || vniToday.open,
      changePct: vniChangePct,
      volumeShares: vniToday.volume,
    };

    const dailySliceBySym = { VNINDEX: vniSlice };
    const weeklyBySym = {};
    const monthlyBySym = {};
    const quotesBySym = new Map();

    for (const inst of sh.SEED_INSTRUMENTS) {
      const sym = inst.symbol;
      const fullBars = barsBySymbol[sym];
      if (!fullBars || fullBars.length === 0) continue;
      const idxMap = dateIndexBySym.get(sym);
      const todayPos = idxMap.get(dateStr);
      if (todayPos === undefined || todayPos < 20) continue;

      const histSlice = fullBars.slice(Math.max(0, todayPos - 260), todayPos);
      const bar = fullBars[todayPos];
      const prevBar = fullBars[todayPos - 1];
      const chgPct = prevBar && prevBar.close > 0
        ? parseFloat((((bar.close - prevBar.close) / prevBar.close) * 100).toFixed(2))
        : 0;

      dailySliceBySym[sym] = histSlice;
      weeklyBySym[sym] = sh.marketDataProvider.aggregateTimeframeBars(histSlice, '1W', dateStr);
      monthlyBySym[sym] = sh.marketDataProvider.aggregateTimeframeBars(histSlice, '1M', dateStr);

      quotesBySym.set(sym, {
        symbol: sym,
        exchange: inst.exchange,
        priceVnd: bar.close,
        refPriceVnd: prevBar?.close || bar.open,
        openVnd: bar.open,
        highVnd: bar.high,
        lowVnd: bar.low,
        avgVnd: Math.round((bar.high + bar.low + bar.close) / 3),
        changePct: chgPct,
        volumeShares: bar.volume,
        matchedValueVnd: Math.round(bar.close * bar.volume),
        foreignNetValueVnd: null,
        spreadPct: 0.2,
        isLimitDownLocked: chgPct <= (inst.exchange === 'HNX' ? -9.5 : -6.7) && bar.close === bar.low,
        isLimitUpLocked: chgPct >= (inst.exchange === 'HNX' ? 9.5 : 6.7) && bar.close === bar.high,
        quality: 'VALID',
      });
    }

    ledger.syncMarkPrices(quotesBySym);
    const ledgerSnap = ledger.reconcileAt(asOf);
    const universeResult = sh.universe.buildActiveUniverse(dailySliceBySym, quotesBySym);

    const res = sh.decisionEngine.runDecisionPipeline({
      universeResult,
      dailyBarsBySymbol: dailySliceBySym,
      weeklyBarsBySymbol: weeklyBySym,
      monthlyBarsBySymbol: monthlyBySym,
      bars15mBySymbol: new Map(),
      quotesBySymbol: quotesBySym,
      vnindexBars: vniSlice,
      vnindexLive,
      agentBridge,
      commitAgentMemory: true,
      ledgerSnapshot: ledgerSnap,
      priorState,
      asOf,
    });

    priorState = {
      ...priorState,
      ...(res.nextStateUpdates || {}),
    };

    const reg = res.marketRegime?.regime || 'UNKNOWN';
    regimeDayCounts[reg] = (regimeDayCounts[reg] || 0) + 1;

    // 1. Xử lý Exit Decisions (T+2 Realistic + Slippage 0.15%)
    for (const ex of res.exitDecisions || []) {
      const q = quotesBySym.get(ex.symbol);
      if (!q) continue;

      if (ex.priority === 'P1' && ex.reasonCodes?.includes('HARD_STOP_HIT')) {
        if (ex.observedPriceVnd <= ex.plannedStopVnd || ex.availableQty > 0) {
          ledger.markSymbolStopBreached(ex.symbol, ex.observedPriceVnd, asOf);
        }
        if (ex.action === 'EXIT_PENDING_LOCKED') tPlus2LockedBreaches++;
      }
      if (ex.proposedTrailStopVnd) {
        const lots = ledger.state.positionLots.filter(l => l.symbol === ex.symbol && l.qty > 0);
        for (const lot of lots) ledger.updateLotStop(lot.lotId, ex.proposedTrailStopVnd);
      }

      if (ex.action === 'EXIT' && ex.availableQty > 0) {
        // Nếu chạm SL intrabar, giá khớp thực tế lấy mức xấu hơn giữa stopVnd và close (kèm slippage 0.15%)
        const rawExit = ex.priority === 'P1'
          ? Math.min(q.priceVnd, ex.plannedStopVnd || q.priceVnd)
          : q.priceVnd;
        const execPrice = sh.tickRules.roundToTick(rawExit * 0.9985, q.exchange, 'floor');
        ledger.recordSellFill({
          fillId: `BT_SELL_${dateStr}_${ex.symbol}_${ex.priority}`,
          symbol: ex.symbol,
          qty: ex.availableQty,
          priceVnd: Math.max(100, execPrice),
          sellTimestamp: asOf,
          reason: `${ex.priority}_${ex.reasonCodes?.[0] || 'EXIT'}`,
        });
      } else if (ex.action === 'PARTIAL_TP1' && ex.partialSellQty > 0) {
        const execPrice = sh.tickRules.roundToTick(q.priceVnd * 0.9985, q.exchange, 'floor');
        const sellRes = ledger.recordSellFill({
          fillId: `BT_TP1_${dateStr}_${ex.symbol}`,
          symbol: ex.symbol,
          qty: ex.partialSellQty,
          priceVnd: Math.max(100, execPrice),
          sellTimestamp: asOf,
          reason: 'PARTIAL_TP1',
        });
        if (sellRes.ok) ledger.markPartialTp1Taken(ex.symbol);
      }
    }

    // 2. Mở vị thế mới từ Approved Buy Signals (khớp tại Close(T) + slippage 0.15%)
    for (const sig of res.buySignals || []) {
      totalSignalsGenerated++;
      if (sig.action !== 'BUY_ZONE' || !sig.tradePlan?.valid) continue;
      const q = quotesBySym.get(sig.symbol);
      if (!q || q.isLimitUpLocked) continue;
      const execEntry = sh.tickRules.roundToTick(sig.priceVnd * 1.0015, q.exchange, 'ceil');
      if (execEntry > sig.tradePlan.entryZone.max * 1.005) continue;

      const buyRes = ledger.recordBuyFill({
        fillId: `BT_BUY_${dateStr}_${sig.symbol}_${sig.strategyId}`,
        symbol: sig.symbol,
        qty: sig.recommendedQty,
        priceVnd: execEntry,
        stopVnd: sig.tradePlan.stopVnd,
        tpRef1: sig.tradePlan.tpRef1,
        strategyId: sig.strategyId,
        buyTimestamp: asOf,
      });
      if (buyRes.ok) {
        entryRegimeByLot.set(buyRes.lot.lotId, reg);
      }
    }

    // 3. Cập nhật NAV & Max Drawdown cuối phiên
    const endState = sh.riskEngine.computePortfolioRiskState(ledger.getSnapshot(), quotesBySym, res.marketRegime);
    ledger.updateNavTracking(endState.navVnd, asOf);
    if (endState.navVnd > maxPeakNav) maxPeakNav = endState.navVnd;
    const ddPct = maxPeakNav > 0 ? ((maxPeakNav - endState.navVnd) / maxPeakNav) * 100 : 0;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
    equityCurve.push({ dateStr, navVnd: endState.navVnd, regime: reg, openPositions: endState.activeSymbols.size });
  }

  // Gắn nhãn regime lúc vào lệnh cho từng closed trade
  const closedTrades = ledger.state.closedTrades.map(t => ({
    ...t,
    entryRegime: entryRegimeByLot.get(t.lotId) || 'UNKNOWN',
  }));

  const overall = summarizeTrades(closedTrades, initialNavVnd);
  const inSample = summarizeTrades(closedTrades.filter(t => t.buyDate < splitDateStr), initialNavVnd);
  const outOfSample = summarizeTrades(closedTrades.filter(t => t.buyDate >= splitDateStr), initialNavVnd);

  // Phân rã theo Strategy
  const byStrategy = {};
  for (const t of closedTrades) {
    if (!byStrategy[t.strategyId]) byStrategy[t.strategyId] = [];
    byStrategy[t.strategyId].push(t);
  }
  const strategyTable = Object.entries(byStrategy).map(([strat, list]) => ({
    strategyId: strat,
    ...summarizeTrades(list, initialNavVnd),
  })).sort((a, b) => b.netPnlVnd - a.netPnlVnd);

  // Phân rã theo Market Regime
  const byRegime = {};
  for (const t of closedTrades) {
    if (!byRegime[t.entryRegime]) byRegime[t.entryRegime] = [];
    byRegime[t.entryRegime].push(t);
  }
  const regimeTable = Object.entries(byRegime).map(([reg, list]) => ({
    regime: reg,
    ...summarizeTrades(list, initialNavVnd),
  })).sort((a, b) => b.netPnlVnd - a.netPnlVnd);

  const finalNavVnd = equityCurve.length > 0 ? equityCurve[equityCurve.length - 1].navVnd : initialNavVnd;
  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
  const learningSummary = agentBridge.getLearningDashboard();

  if (seedAgentMemory) {
    const dataDir = path.join(__dirname, '..', 'data');
    agentBridge.memoryEngine.filePath = path.join(dataDir, 'sh_stock_memory.json');
    agentBridge.knowledgeStore.filePath = path.join(dataDir, 'sh_knowledge_store.json');
    agentBridge.memoryEngine.save();
    agentBridge.knowledgeStore.save();
    console.log(`🧠 Đã nạp sẵn Trí nhớ AI Agent (${Object.keys(agentBridge.memoryEngine.state.bySymbol).length} mã) & Kho Tri Thức (${learningSummary.totalMatured} mẫu đáo hạn T+5) vào data/!`);
  }

  if (writeReport) {
    const reportPath = path.join(__dirname, '..', 'docs', 'BACKTEST_STOCK_HUNTER_V3.md');
    const md = [
      `# BÁO CÁO BACKTEST WALK-FORWARD — AI STOCK HUNTER T+ V5.0 (SELF-LEARNING AI AGENT)`,
      ``,
      `> **Dữ liệu:** \`data/sh_cache_d.json\` (${simDates.length} phiên giao dịch thực tế: \`${simDates[0]}\` → \`${simDates[simDates.length - 1]}\`)`,
      `> **Vốn khởi tạo:** ${(initialNavVnd / 1e6).toFixed(2)} triệu VND | **Chi phí:** Phí mua 0.15% + Phí bán 0.15% + Thuế 0.10% + Slippage 0.15%/chiều | **Khóa hàng T+2 thực tế**`,
      `> **Thời gian chạy:** ${elapsedSec}s | **Engine V5.0:** Stock DNA + Multi-Day Anti-Flip-Flop Memory + Causal T+5 Bayesian Self-Learning`,
      ``,
      `## 1. TỔNG QUAN HIỆU SUẤT (TOÀN KỲ & WALK-FORWARD 60/40)`,
      ``,
      `| Phân kỳ | Số lệnh | Thắng/Thua | Winrate | TB Thắng | TB Thua | Profit Factor | Expectancy | PnL Ròng (VND) |`,
      `| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |`,
      `| **Toàn kỳ** | ${overall.total} | ${overall.wins}/${overall.losses} | **${overall.winrate}%** | +${overall.avgWinPct}% | ${overall.avgLossPct}% | **${overall.profitFactor}** | ${overall.expectancyPct >= 0 ? '+' : ''}${overall.expectancyPct}% | ${overall.netPnlVnd >= 0 ? '+' : ''}${overall.netPnlVnd.toLocaleString('vi-VN')} |`,
      `| **In-Sample (< ${splitDateStr})** | ${inSample.total} | ${inSample.wins}/${inSample.losses} | ${inSample.winrate}% | +${inSample.avgWinPct}% | ${inSample.avgLossPct}% | ${inSample.profitFactor} | ${inSample.expectancyPct >= 0 ? '+' : ''}${inSample.expectancyPct}% | ${inSample.netPnlVnd >= 0 ? '+' : ''}${inSample.netPnlVnd.toLocaleString('vi-VN')} |`,
      `| **Out-of-Sample (>= ${splitDateStr})** | ${outOfSample.total} | ${outOfSample.wins}/${outOfSample.losses} | ${outOfSample.winrate}% | +${outOfSample.avgWinPct}% | ${outOfSample.avgLossPct}% | ${outOfSample.profitFactor} | ${outOfSample.expectancyPct >= 0 ? '+' : ''}${outOfSample.expectancyPct}% | ${outOfSample.netPnlVnd >= 0 ? '+' : ''}${outOfSample.netPnlVnd.toLocaleString('vi-VN')} |`,
      ``,
      `- **NAV cuối kỳ (mark-to-market):** **${(finalNavVnd / 1e6).toFixed(2)} triệu VND** (${(((finalNavVnd - initialNavVnd) / initialNavVnd) * 100).toFixed(2)}%)`,
      `- **Max Drawdown danh mục:** **${maxDrawdownPct.toFixed(2)}%**`,
      `- **Số lần chạm SL khi đang khóa T+2:** ${tPlus2LockedBreaches} lần | **Vị thế còn mở cuối kỳ:** ${ledger.state.positionLots.length} mã`,
      `- **Tổng tín hiệu duyệt qua Pipeline:** ${totalSignalsGenerated}`,
      ``,
      `## 2. PHÂN RÃ THEO CHIẾN LƯỢC (S01–S10)`,
      ``,
      `| Chiến lược | Số lệnh | Winrate | TB Thắng | TB Thua | Profit Factor | Expectancy | PnL Ròng (VND) |`,
      `| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |`,
      ...(strategyTable.length > 0
        ? strategyTable.map(s => `| **${s.strategyId}** | ${s.total} | ${s.winrate}% | +${s.avgWinPct}% | ${s.avgLossPct}% | **${s.profitFactor}** | ${s.expectancyPct >= 0 ? '+' : ''}${s.expectancyPct}% | ${s.netPnlVnd >= 0 ? '+' : ''}${s.netPnlVnd.toLocaleString('vi-VN')} |`)
        : ['| *(Chưa phát sinh lệnh đóng)* | 0 | - | - | - | - | - | 0 |']),
      ``,
      `## 3. PHÂN RÃ THEO MARKET REGIME`,
      ``,
      `| Market Regime (lúc vào lệnh) | Số phiên TT | Số lệnh | Winrate | Profit Factor | PnL Ròng (VND) |`,
      `| :--- | :---: | :---: | :---: | :---: | :---: |`,
      ...(regimeTable.length > 0
        ? regimeTable.map(r => `| **${r.regime}** | ${regimeDayCounts[r.regime] || 0} | ${r.total} | ${r.winrate}% | ${r.profitFactor} | ${r.netPnlVnd >= 0 ? '+' : ''}${r.netPnlVnd.toLocaleString('vi-VN')} |`)
        : ['| *(Chưa phát sinh lệnh đóng)* | - | 0 | - | - | 0 |']),
      ``,
      `## 4. PHÂN BỐ SỐ PHIÊN THEO REGIME TRONG KỲ BACKTEST`,
      ``,
      ...Object.entries(regimeDayCounts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `- **${k}:** ${v} phiên (${((v / simDates.length) * 100).toFixed(1)}%)`),
      ``,
      `## 5. KHO TRI THỨC TỰ HỌC NHÂN QUẢ (CAUSAL T+5 LEARNING STORE)`,
      ``,
      `- **Tổng mẫu đã đáo hạn T+5:** ${learningSummary.totalMatured} (Validated bins: ${learningSummary.validatedBins} | Provisional bins: ${learningSummary.provisionalBins})`,
      `- **Độ chính xác T+5 Tín hiệu MUA:** ${learningSummary.buyAccuracyPct ?? 'N/A'}% (${learningSummary.buySamples} mẫu) | **Radar Sớm MA9:** ${learningSummary.earlyRadarAccuracyPct ?? 'N/A'}% (${learningSummary.earlyRadarSamples} mẫu)`,
      ``,
      `| Bối cảnh × Chiến lược | Trạng thái | Mẫu | WR Co Giãn | Expectancy T+5 | AI Overlay |`,
      `| :--- | :---: | :---: | :---: | :---: | :---: |`,
      ...(learningSummary.allGeneralBins.length > 0
        ? learningSummary.allGeneralBins.map(b => `| **${b.regime} × ${b.strategyId}** | ${b.status} | ${b.wins + b.losses} | ${(b.shrunkWinProb * 100).toFixed(1)}% | ${b.expectancyPct >= 0 ? '+' : ''}${b.expectancyPct}% | **${b.overlayPts > 0 ? '+' : ''}${b.overlayPts}đ** |`)
        : ['| *(Chưa đủ mẫu)* | - | 0 | - | - | 0đ |']),
      ``,
      `> *Lưu ý phương pháp:* Backtest trên dữ liệu 1D không có nến 15m lịch sử (nên thành phần 15m impulse không kích hoạt), do đó đây là **mức sàn bảo thủ (conservative lower bound)** của hệ thống khi chỉ dùng 1D/1W/1M.`,
    ].join('\n');

    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, md, 'utf8');
    console.log(`📄 Đã xuất báo cáo Backtest tại: docs/BACKTEST_STOCK_HUNTER_V3.md (${elapsedSec}s)`);
  }

  return { overall, inSample, outOfSample, strategyTable, regimeTable, learningSummary, finalNavVnd, maxDrawdownPct, tPlus2LockedBreaches };
}

if (require.main === module) {
  const seedFlag = process.argv.includes('--seed');
  const res = runBacktest({ seedAgentMemory: seedFlag });
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log(`🏁 BACKTEST V5.0 SUMMARY: ${res.overall.total} lệnh | WR: ${res.overall.winrate}% | PF: ${res.overall.profitFactor} | MaxDD: ${res.maxDrawdownPct.toFixed(2)}% | NAV: ${(res.finalNavVnd / 1e6).toFixed(2)}tr | Tri thức học: ${res.learningSummary.totalMatured} mẫu`);
  console.log('═══════════════════════════════════════════════════════════════\n');
}

module.exports = { runBacktest };
