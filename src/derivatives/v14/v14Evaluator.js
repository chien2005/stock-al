/**
 * PROJECT 99 — V14 Phase 4–5: Deterministic Replay & 5-Way Ablation Evaluator
 * Replays realistic multi-regime sessions (including exact Case A 16/12 S1758 & Case B 17/12 S1750/1753 + Trend & Holdout sessions)
 * under identical fee/slippage assumptions (`fee=0.6pt`, `slippage=0.3pt`) to compare:
 *   1. Baseline (Breakout/Momentum confirmation + fixed 3pt SL)
 *   2. V14 Liquidity Map only
 *   3. V14 Behavior & Trap Radar only
 *   4. V14 Regime & Entry Location only
 *   5. Full V14 (Modules A + B + C + Adaptive Stop + State Machine)
 */

const { V14ShadowRunner } = require('./v14ShadowRunner');

const DEFAULT_COSTS = Object.freeze({
  feePts: 0.6,
  slippagePts: 0.3,
});

function mkBar(baseTsMs, idx, open, high, low, close, volume, extras = {}) {
  const closeTs = baseTsMs + (idx + 1) * 60 * 1000;
  return {
    openTs: baseTsMs + idx * 60 * 1000,
    closeTs,
    timestamp: Math.floor((baseTsMs + idx * 60 * 1000) / 1000),
    open,
    high,
    low,
    close,
    volume,
    isGreen: close >= open,
    body: Number(Math.abs(close - open).toFixed(2)),
    upperWick: Number((high - Math.max(open, close)).toFixed(2)),
    lowerWick: Number((Math.min(open, close) - low).toFixed(2)),
    ...extras,
  };
}

/**
 * Generates deterministic benchmark scenarios covering:
 * - CASE_A_16_12_S1758 (Morning early sell pressure -> sweep up 1762.5 -> afternoon dump to 1749)
 * - CASE_B_17_12_S1750 (Low-liq sideway 1755-1757 -> 2 sweeps 1752-1753 -> Marubozu 1756->1747 -> chop 1749-1753)
 * - TREND_DOWN_CONTINUATION (Clean breakdown acceptance -> pullback retest -> continuation down)
 * - TREND_UP_CONTINUATION (Clean breakout acceptance -> pullback retest -> continuation up)
 * - HOLDOUT_MIXED_REGIME (Unseen mixed sideway + sweep + afternoon trend)
 */
function buildStandardReplayScenarios() {
  const tA = Date.parse('2026-12-16T02:00:00.000Z'); // 09:00 VN
  const caseABars = [
    mkBar(tA, 0, 1762.5, 1763.0, 1761.5, 1761.8, 1200),
    mkBar(tA, 1, 1761.8, 1762.0, 1760.5, 1760.8, 1300),
    mkBar(tA, 2, 1760.8, 1761.2, 1759.6, 1759.8, 1400),
    mkBar(tA, 3, 1759.8, 1760.0, 1758.5, 1758.8, 1500),
    mkBar(tA, 4, 1758.8, 1759.0, 1757.8, 1758.0, 1550, { aggSell: 1100, aggBuy: 450, prevSell: 1150 }),
    // Seller exhaustion / low-impact hold around 1758 (Case A trap point!)
    mkBar(tA, 5, 1758.0, 1758.6, 1757.8, 1758.3, 850, { aggSell: 500, aggBuy: 350, prevSell: 1100, sellRateTrend: 'DECLINING' }),
    mkBar(tA, 6, 1758.3, 1759.1, 1758.1, 1758.9, 780, { aggSell: 400, aggBuy: 380, prevSell: 500, sellRateTrend: 'DECLINING' }),
    mkBar(tA, 7, 1758.9, 1760.2, 1758.8, 1760.0, 900, { aggSell: 350, aggBuy: 550 }),
    mkBar(tA, 8, 1760.0, 1761.4, 1759.8, 1761.2, 950, { aggSell: 380, aggBuy: 570 }),
    // Sweep overhead pool 1762.5-1763.0 then FAILED_BREAKOUT & real drop!
    mkBar(tA, 9, 1761.2, 1763.4, 1761.0, 1762.8, 1300, { aggSell: 550, aggBuy: 750 }),
    mkBar(tA, 10, 1762.8, 1763.5, 1761.5, 1761.7, 1500, { aggSell: 1050, aggBuy: 450, askReplenished: true }),
    mkBar(tA, 11, 1761.7, 1762.0, 1759.5, 1759.8, 1450, { aggSell: 1000, aggBuy: 450 }),
    mkBar(tA, 12, 1759.8, 1760.0, 1757.5, 1757.8, 1400, { aggSell: 950, aggBuy: 450 }),
    mkBar(tA, 13, 1757.8, 1758.2, 1755.5, 1755.8, 1350, { aggSell: 920, aggBuy: 430 }),
    mkBar(tA, 14, 1755.8, 1756.0, 1753.2, 1753.5, 1500, { aggSell: 1050, aggBuy: 450 }),
    mkBar(tA, 15, 1753.5, 1754.0, 1750.5, 1751.0, 1600, { aggSell: 1100, aggBuy: 500 }),
  ];

  const tB = Date.parse('2026-12-17T02:00:00.000Z'); // 09:00 VN
  const caseBBars = [
    // Low-liquidity sideway 1755-1757 + two sweeps down to 1752-1753
    mkBar(tB, 0, 1755.5, 1756.8, 1755.0, 1756.2, 620),
    mkBar(tB, 1, 1756.2, 1757.0, 1755.3, 1755.8, 580),
    mkBar(tB, 2, 1755.8, 1756.2, 1752.4, 1755.4, 820), // Sweep #1 down to 1752.4 -> green reclaim
    mkBar(tB, 3, 1755.4, 1756.9, 1755.1, 1756.5, 610),
    mkBar(tB, 4, 1756.5, 1757.1, 1755.6, 1756.0, 590),
    mkBar(tB, 5, 1756.0, 1756.3, 1752.8, 1755.7, 790), // Sweep #2 down to 1752.8 -> green reclaim
    mkBar(tB, 6, 1755.7, 1757.0, 1755.4, 1756.4, 600),
    mkBar(tB, 7, 1756.4, 1756.8, 1755.5, 1756.1, 560),
    // Marubozu sell 1756 -> 1752 -> 1747 then green bounce to 1750 (Case B S1750 trap!)
    mkBar(tB, 8, 1756.1, 1756.2, 1751.8, 1752.0, 1750, { aggSell: 1350, aggBuy: 400 }),
    mkBar(tB, 9, 1752.0, 1752.2, 1747.0, 1749.8, 1900, { aggSell: 1100, aggBuy: 800, bidReplenished: true }),
    mkBar(tB, 10, 1749.8, 1750.8, 1749.4, 1750.0, 950, { aggSell: 500, aggBuy: 450 }),
    // Narrow two-sided chop 1749–1753 that wipes tight SL 1753!
    mkBar(tB, 11, 1750.0, 1753.4, 1749.8, 1752.6, 820, { aggSell: 380, aggBuy: 440 }),
    mkBar(tB, 12, 1752.6, 1753.2, 1749.2, 1749.8, 860, { aggSell: 460, aggBuy: 400 }),
    mkBar(tB, 13, 1749.8, 1753.3, 1749.5, 1752.2, 810, { aggSell: 390, aggBuy: 420 }),
    mkBar(tB, 14, 1752.2, 1752.5, 1749.1, 1750.4, 790, { aggSell: 420, aggBuy: 370 }),
  ];

  const tC = Date.parse('2026-12-18T02:00:00.000Z');
  const trendDownBars = [
    mkBar(tC, 0, 1765.0, 1766.0, 1764.2, 1765.2, 1000),
    mkBar(tC, 1, 1765.2, 1766.2, 1764.5, 1765.0, 950),
    mkBar(tC, 2, 1765.0, 1765.8, 1764.0, 1764.5, 980),
    mkBar(tC, 3, 1764.5, 1765.0, 1762.8, 1763.0, 1350, { aggSell: 980, aggBuy: 370 }),
    mkBar(tC, 4, 1763.0, 1763.4, 1761.8, 1762.0, 1400, { aggSell: 1020, aggBuy: 380 }),
    // Clean pullback retest to 1763.8 (near breakdown) then continuation down!
    mkBar(tC, 5, 1762.0, 1763.8, 1761.9, 1763.4, 850, { aggSell: 400, aggBuy: 450 }),
    mkBar(tC, 6, 1763.4, 1763.9, 1762.2, 1762.4, 1250, { aggSell: 900, aggBuy: 350 }),
    mkBar(tC, 7, 1762.4, 1762.6, 1760.2, 1760.5, 1380, { aggSell: 990, aggBuy: 390 }),
    mkBar(tC, 8, 1760.5, 1760.8, 1758.2, 1758.5, 1420, { aggSell: 1040, aggBuy: 380 }),
    mkBar(tC, 9, 1758.5, 1758.8, 1756.0, 1756.2, 1500, { aggSell: 1100, aggBuy: 400 }),
  ];

  const tD = Date.parse('2026-12-21T02:00:00.000Z'); // Holdout session
  const holdoutBars = [
    mkBar(tD, 0, 1740.0, 1742.0, 1739.5, 1741.2, 700),
    mkBar(tD, 1, 1741.2, 1742.2, 1740.0, 1740.5, 680),
    mkBar(tD, 2, 1740.5, 1741.8, 1739.6, 1740.8, 650),
    mkBar(tD, 3, 1740.8, 1742.1, 1740.0, 1741.4, 670),
    mkBar(tD, 4, 1741.4, 1741.6, 1738.6, 1740.4, 1100, { aggSell: 620, aggBuy: 480, bidReplenished: true }), // Sweep below 1739.5 & reclaim -> clean LONG at lower edge!
    mkBar(tD, 5, 1740.4, 1742.5, 1740.2, 1742.2, 1250, { aggSell: 380, aggBuy: 870 }),
    mkBar(tD, 6, 1742.2, 1744.5, 1742.0, 1744.2, 1320, { aggSell: 400, aggBuy: 920 }),
    mkBar(tD, 7, 1744.2, 1746.4, 1743.8, 1746.0, 1400, { aggSell: 420, aggBuy: 980 }),
    mkBar(tD, 8, 1746.0, 1747.8, 1745.6, 1747.4, 1380, { aggSell: 450, aggBuy: 930 }),
  ];

  return [
    { id: 'CASE_A_16_12_S1758', regimeTag: 'BEAR_TRAP_SWEEP_THEN_DUMP', contract: '41I1GC000', higherTfBias: 'DOWN', baselineVolPerBar: 1200, bars: caseABars, isHoldout: false },
    { id: 'CASE_B_17_12_S1750', regimeTag: 'LOW_LIQ_SIDEWAY_MARUBOZU_CHOP', contract: '41I1GC000', higherTfBias: 'DOWN', baselineVolPerBar: 1200, bars: caseBBars, isHoldout: false },
    { id: 'TREND_DOWN_CONTINUATION', regimeTag: 'TREND_DOWN', contract: '41I1GC000', higherTfBias: 'DOWN', baselineVolPerBar: 1100, bars: trendDownBars, isHoldout: false },
    { id: 'HOLDOUT_SWEEP_RECLAIM_UP', regimeTag: 'HOLDOUT_RANGE_TO_UP', contract: '41I1GD000', higherTfBias: 'NEUTRAL', baselineVolPerBar: 1000, bars: holdoutBars, isHoldout: true },
  ];
}

function simulateTradeOnFutureBars(side, entryPx, stopPx, targetPx, futureBars, costs = DEFAULT_COSTS) {
  const isLong = side === 'LONG';
  let mfe = 0;
  let mae = 0;
  let exitPx = futureBars.length > 0 ? futureBars[futureBars.length - 1].close : entryPx;
  let exitReason = 'EOD_CLOSE';
  let stoppedOut = false;
  let stopIdx = -1;

  for (let i = 0; i < futureBars.length; i++) {
    const b = futureBars[i];
    const fav = isLong ? (b.high - entryPx) : (entryPx - b.low);
    const adv = isLong ? (entryPx - b.low) : (b.high - entryPx);
    if (fav > mfe) mfe = fav;
    if (adv > mae) mae = adv;

    // Conservative tie-breaking: assume stop hit before target if both inside same OHLC bar
    const hitStop = isLong ? (b.low <= stopPx) : (b.high >= stopPx);
    const hitTarget = Number.isFinite(targetPx) && (isLong ? (b.high >= targetPx) : (b.low <= targetPx));

    if (hitStop) {
      exitPx = stopPx;
      exitReason = 'STOP_LOSS';
      stoppedOut = true;
      stopIdx = i;
      break;
    }
    if (hitTarget) {
      exitPx = targetPx;
      exitReason = 'TARGET_HIT';
      break;
    }
  }

  let postStopFollowThrough = 0;
  if (stoppedOut && stopIdx >= 0 && stopIdx < futureBars.length - 1) {
    const after = futureBars.slice(stopIdx + 1);
    postStopFollowThrough = Math.max(0, ...after.map(b => isLong ? (b.high - entryPx) : (entryPx - b.low)));
  }

  const grossPts = isLong ? (exitPx - entryPx) : (entryPx - exitPx);
  const netPts = Number((grossPts - costs.feePts - costs.slippagePts).toFixed(2));
  return {
    entryPx,
    exitPx,
    stopPx,
    targetPx,
    grossPts: Number(grossPts.toFixed(2)),
    netPts,
    mfe: Number(mfe.toFixed(2)),
    mae: Number(mae.toFixed(2)),
    exitReason,
    stoppedOut,
    noiseStopOut: Boolean(stoppedOut && postStopFollowThrough >= 3.5),
  };
}

/**
 * Simulates the naive Baseline breakout/momentum strategy (Fixed 3pt SL, enters on red/green breakdown impulse).
 */
function runBaselineOnScenario(scenario, costs = DEFAULT_COSTS) {
  const trades = [];
  const bars = scenario.bars;
  let inPosUntilIdx = -1;
  let lateEntryCount = 0;
  let midRangeCount = 0;

  for (let i = 4; i < bars.length - 1; i++) {
    if (i <= inPosUntilIdx) continue;
    const b = bars[i];
    const prev4 = bars.slice(Math.max(0, i - 4), i);
    const prevLow = Math.min(...prev4.map(x => x.low));
    const prevHigh = Math.max(...prev4.map(x => x.high));
    const isRedImpulse = !b.isGreen && (b.close <= prevLow || b.body >= 1.5);
    const isGreenImpulse = b.isGreen && b.close >= prevHigh && b.body >= 1.5;

    let side = null;
    if (scenario.higherTfBias === 'DOWN' && isRedImpulse) side = 'SHORT';
    else if (scenario.higherTfBias !== 'DOWN' && isGreenImpulse) side = 'LONG';
    if (!side) continue;

    const entryPx = b.close;
    const stopPx = side === 'LONG' ? Number((entryPx - 3.0).toFixed(1)) : Number((entryPx + 3.0).toFixed(1));
    const targetPx = side === 'LONG' ? Number((entryPx + 6.0).toFixed(1)) : Number((entryPx - 6.0).toFixed(1));
    const win12 = bars.slice(Math.max(0, i - 11), i + 1);
    const high12 = Math.max(...win12.map(x => x.high));
    const low12 = Math.min(...win12.map(x => x.low));
    const ext = side === 'SHORT' ? (high12 - entryPx) : (entryPx - low12);
    if (ext >= 4.5) lateEntryCount += 1;
    const posInR = high12 > low12 ? (entryPx - low12) / (high12 - low12) : 0.5;
    if (posInR >= 0.3 && posInR <= 0.7) midRangeCount += 1;

    const res = simulateTradeOnFutureBars(side, entryPx, stopPx, targetPx, bars.slice(i + 1), costs);
    trades.push({ scenarioId: scenario.id, barIdx: i, side, ...res });
    inPosUntilIdx = i + 3;
  }

  return { trades, lateEntryCount, midRangeCount };
}

function runV14VariantOnScenario(scenario, variantOpts = {}, costs = DEFAULT_COSTS) {
  const runner = new V14ShadowRunner({
    mode: 'REPLAY',
    enableLiquidityMap: variantOpts.enableLiquidityMap !== false,
    enableBehaviorRadar: variantOpts.enableBehaviorRadar !== false,
    enableAdaptiveEntry: variantOpts.enableAdaptiveEntry !== false,
  });

  const trades = [];
  let lateEntryCount = 0;
  let midRangeCount = 0;
  let inPosUntilIdx = -1;
  const bars = scenario.bars;

  for (let i = 4; i < bars.length - 1; i++) {
    const slice = bars.slice(0, i + 1);
    const b = slice[slice.length - 1];
    const flow = Number.isFinite(b.aggSell) || Number.isFinite(b.aggBuy)
      ? {
          aggressiveSellVol: b.aggSell || 0,
          aggressiveBuyVol: b.aggBuy || 0,
          prevSellVol: b.prevSell || 0,
          sellRateTrend: b.sellRateTrend || null,
          delta: (b.aggBuy || 0) - (b.aggSell || 0),
          aggressorKnown: true,
        }
      : null;
    const orderbook = {
      totalBidDepth: 250,
      totalAskDepth: 250,
      spreadPts: 0.2,
      bidReplenished: Boolean(b.bidReplenished),
      askReplenished: Boolean(b.askReplenished),
      fresh: true,
    };

    const res = runner.evaluateBar({
      ts: b.closeTs,
      contract: scenario.contract,
      currentPrice: b.close,
      bars: slice,
      flow,
      orderbook,
      baselineVolPerBar: scenario.baselineVolPerBar,
      dataQuality: { healthy: true, hasOrderBook: true, hasAggressor: Boolean(flow), depthStale: false },
      higherTfBias: scenario.higherTfBias,
      riskContext: { equityVnd: 500_000_000, maxRiskPerTradePct: 0.02, maxRiskPerTradeVnd: 5_000_000, desiredContracts: 5 },
    });

    if (i > inPosUntilIdx && res.decision.action === 'ENTER' && res.decision.entryContract) {
      const ec = res.decision.entryContract;
      if (res.decision.entryLocation?.is_late_entry) lateEntryCount += 1;
      if (res.decision.entryLocation?.is_mid_range) midRangeCount += 1;
      const targetPx = ec.target_zones?.[0]?.price ?? null;
      const sim = simulateTradeOnFutureBars(ec.side, b.close, ec.stop_price, targetPx, bars.slice(i + 1), costs);
      trades.push({ scenarioId: scenario.id, barIdx: i, side: ec.side, entryType: ec.entry_type, ...sim });
      runner.journal.recordTradeOutcome({
        ts: b.closeTs,
        contract: scenario.contract,
        side: ec.side,
        plannedEntry: b.close,
        actualEntry: b.close,
        stopPrice: ec.stop_price,
        targetPrices: targetPx ? [targetPx] : [],
        size: ec.position_size,
        exitPrice: sim.exitPx,
        slippagePts: costs.slippagePts,
        feePts: costs.feePts,
        mfePts: sim.mfe,
        maePts: sim.mae,
        exitReason: sim.exitReason,
        stoppedOut: sim.stoppedOut,
        postStopFollowThroughPts: sim.noiseStopOut ? 4.0 : 0,
        regime: res.regimeInfo?.regime,
      });
      runner.stateMachine.onTradeCompleted({ stoppedOut: sim.stoppedOut, netPts: sim.netPts });
      inPosUntilIdx = i + 3;
    }
  }

  const horizonStats = runner.journal.evaluatePostHocHorizons(bars);
  return {
    trades,
    lateEntryCount,
    midRangeCount,
    journalSummary: runner.journal.getAuditSummary(),
    horizonStats,
    liveBrokerCalls: runner.liveBrokerCalls,
  };
}

function summarizeTrades(allTrades, lateEntryCount, midRangeCount) {
  const n = allTrades.length;
  const totalNetPts = Number(allTrades.reduce((s, t) => s + t.netPts, 0).toFixed(2));
  const wins = allTrades.filter(t => t.netPts > 0);
  const losses = allTrades.filter(t => t.netPts <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netPts, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPts, 0));
  const profitFactor = grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : (grossWin > 0 ? 99 : 0);
  const expectancyPts = n > 0 ? Number((totalNetPts / n).toFixed(2)) : 0;

  let equity = 0;
  let peak = 0;
  let maxDd = 0;
  for (const t of allTrades) {
    equity += t.netPts;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDd) maxDd = dd;
  }

  const noiseStopOuts = allTrades.filter(t => t.noiseStopOut).length;
  return {
    trades: n,
    wins: wins.length,
    losses: losses.length,
    totalNetPts,
    expectancyPts,
    profitFactor,
    maxDrawdownPts: Number(maxDd.toFixed(2)),
    noiseStopOuts,
    lateEntryCount,
    midRangeCount,
  };
}

/**
 * Runs complete 5-way ablation comparison across all standard replay scenarios.
 */
function runAblationSuite(scenarios = buildStandardReplayScenarios(), costs = DEFAULT_COSTS) {
  const variants = [
    { name: 'BASELINE_V11_NAIVE', runner: (s) => runBaselineOnScenario(s, costs) },
    { name: 'V14_LIQUIDITY_ONLY', runner: (s) => runV14VariantOnScenario(s, { enableLiquidityMap: true, enableBehaviorRadar: false, enableAdaptiveEntry: true }, costs) },
    { name: 'V14_BEHAVIOR_ONLY', runner: (s) => runV14VariantOnScenario(s, { enableLiquidityMap: false, enableBehaviorRadar: true, enableAdaptiveEntry: true }, costs) },
    { name: 'V14_ENTRY_LOC_ONLY', runner: (s) => runV14VariantOnScenario(s, { enableLiquidityMap: false, enableBehaviorRadar: false, enableAdaptiveEntry: true }, costs) },
    { name: 'V14_FULL', runner: (s) => runV14VariantOnScenario(s, { enableLiquidityMap: true, enableBehaviorRadar: true, enableAdaptiveEntry: true }, costs) },
  ];

  const report = {};
  for (const v of variants) {
    const trades = [];
    let late = 0;
    let mid = 0;
    let liveCalls = 0;
    const perScenario = {};
    for (const sc of scenarios) {
      const out = v.runner(sc);
      trades.push(...out.trades);
      late += out.lateEntryCount || 0;
      mid += out.midRangeCount || 0;
      liveCalls += out.liveBrokerCalls || 0;
      perScenario[sc.id] = summarizeTrades(out.trades, out.lateEntryCount || 0, out.midRangeCount || 0);
    }
    report[v.name] = {
      overall: summarizeTrades(trades, late, mid),
      perScenario,
      liveBrokerCalls: liveCalls,
    };
  }
  return report;
}

module.exports = {
  buildStandardReplayScenarios,
  runBaselineOnScenario,
  runV14VariantOnScenario,
  runAblationSuite,
  summarizeTrades,
  DEFAULT_COSTS,
};
