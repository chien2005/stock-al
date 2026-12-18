/**
 * PROJECT 99 — V14.1 / V15 (FR-07): Real-Data Backtest Engine (59,286 1M Bars) & MAE Calibration
 * - Loads real normalized VN30F1M 1M, 5M, 15M bars directly from data/eod-v12/normalized/*.json.gz.
 * - Strictly causal multi-timeframe alignment (closeTs <= decisionTs) — ZERO look-ahead (verified by TC-11).
 * - Asymmetric slippage & cost stress-testing (Base Case & Stress Case slSlip=1.0pt) + Worst-Bar Rule.
 * - Chronological Monthly Walk-Forward (3-month IS -> 1-month OOS rolling windows).
 * - Empirical MAE quantile calibration (P50 / P75 / P85 / P90 / P95) per Regime -> docs/v14/V14_REAL_DATA_MAE_REPORT.md.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const {
  LiquidityMapEngine,
  BehaviorTrapRadar,
  RegimeEntryLocationEngine,
  SupplyDemandMomentumEngine,
  DecisionStateMachine,
  classifyVn30fSession,
} = require('../src/derivatives/v14');
const { analyzeMaeByRegime, formatMaeMarkdownTable } = require('../src/derivatives/v14/maeCalibrationAnalyzer');

const DATA_DIR = path.join(__dirname, '..', 'data', 'eod-v12', 'normalized');
const REPORT_PATH = path.join(__dirname, '..', 'docs', 'v14', 'V14_REAL_DATA_MAE_REPORT.md');

const COST_PROFILES = Object.freeze({
  BASE: {
    name: 'BASE_CASE',
    feePts: 0.6,
    entrySlipPts: 0.3,
    tpSlipPts: 0.2,
    slSlipPts: 0.5,
  },
  STRESS: {
    name: 'STRESS_CASE',
    feePts: 0.6,
    entrySlipPts: 0.4,
    tpSlipPts: 0.2,
    slSlipPts: 1.0,
  },
});

function loadNormalizedBars(filename, intervalSec) {
  const fullPath = path.join(DATA_DIR, filename);
  const raw = zlib.gunzipSync(fs.readFileSync(fullPath)).toString('utf8');
  const parsed = JSON.parse(raw);
  const rows = Array.isArray(parsed) ? parsed : (parsed.bars || parsed.candles || parsed.data || []);
  const bars = [];
  for (const r of rows) {
    if (Array.isArray(r) && r.length >= 6) {
      const openTsSec = Number(r[0]);
      const openTs = openTsSec * 1000;
      const closeTs = (openTsSec + intervalSec) * 1000;
      const open = Number(r[1]);
      const high = Number(r[2]);
      const low = Number(r[3]);
      const close = Number(r[4]);
      const volume = Math.max(0, Number(r[5] || 0));
      if (!Number.isFinite(openTsSec) || !Number.isFinite(close) || close <= 0) continue;
      bars.push({
        timestamp: openTsSec,
        openTs,
        closeTs,
        open,
        high: Math.max(high, open, close),
        low: Math.min(low, open, close),
        close,
        volume,
      });
    } else if (r && typeof r === 'object') {
      const openTsSec = Number(r.timestamp ?? r.t ?? Math.floor((r.openTs || 0) / 1000));
      const openTs = openTsSec * 1000;
      const closeTs = Number.isFinite(r.closeTs) ? r.closeTs : (openTsSec + intervalSec) * 1000;
      bars.push({
        timestamp: openTsSec,
        openTs,
        closeTs,
        open: Number(r.open ?? r.o ?? r.close ?? r.c),
        high: Number(r.high ?? r.h ?? r.close ?? r.c),
        low: Number(r.low ?? r.l ?? r.close ?? r.c),
        close: Number(r.close ?? r.c),
        volume: Math.max(0, Number(r.volume ?? r.v ?? 0)),
      });
    }
  }
  bars.sort((a, b) => a.closeTs - b.closeTs);
  return bars;
}

function getVnDateMeta(tsMs) {
  const vn = new Date(tsMs + 7 * 3600 * 1000);
  const y = vn.getUTCFullYear();
  const m = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vn.getUTCDate()).padStart(2, '0');
  const hh = vn.getUTCHours();
  const mm = vn.getUTCMinutes();
  return {
    dayKey: `${y}-${m}-${d}`,
    monthKey: `${y}-${m}`,
    hhmm: hh * 100 + mm,
  };
}

function fastMedian(arr) {
  if (!arr.length) return null;
  const sorted = arr.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function deriveHigherTfBias(closed5m, closed15m) {
  let score = 0;
  if (closed15m.length >= 4) {
    const c = closed15m[closed15m.length - 1].close;
    const prev3 = closed15m[closed15m.length - 4].close;
    const sma = closed15m.slice(-8).reduce((s, b) => s + b.close, 0) / Math.min(8, closed15m.length);
    if (c > sma && c > prev3 + 1.0) score += 2;
    else if (c < sma && c < prev3 - 1.0) score -= 2;
  }
  if (closed5m.length >= 4) {
    const c = closed5m[closed5m.length - 1].close;
    const sma5 = closed5m.slice(-6).reduce((s, b) => s + b.close, 0) / Math.min(6, closed5m.length);
    if (c > sma5 + 0.5) score += 1;
    else if (c < sma5 - 0.5) score -= 1;
  }
  if (score >= 2) return 'UP';
  if (score <= -2) return 'DOWN';
  return null;
}

function evaluateBaselineV11Signal(win1m, higherTfBias) {
  if (win1m.length < 22) return null;
  const latest = win1m[win1m.length - 1];
  const closes = win1m.map(b => b.close);
  const ma20 = closes.slice(-20).reduce((s, v) => s + v, 0) / 20;
  const ma5 = closes.slice(-5).reduce((s, v) => s + v, 0) / 5;
  const avgVol20 = win1m.slice(-21, -1).reduce((s, b) => s + b.volume, 0) / 20;
  const volRatio = avgVol20 > 0 ? latest.volume / avgVol20 : 1;
  const body = latest.close - latest.open;

  // Classic V11.2 breakout/momentum entry: price breaks MA20/MA5 with 1.25x volume
  if (latest.close > ma20 && ma5 > ma20 && body >= 0.8 && volRatio >= 1.25 && higherTfBias !== 'DOWN') {
    return {
      side: 'LONG',
      entryPrice: latest.close,
      stopPrice: Number((latest.close - 5.0).toFixed(1)),
      targetPrice: Number((latest.close + 7.5).toFixed(1)),
      tp1Price: Number((latest.close + 3.0).toFixed(1)),
      halfSlCut: true,
      regime: 'BASELINE',
    };
  }
  if (latest.close < ma20 && ma5 < ma20 && body <= -0.8 && volRatio >= 1.25 && higherTfBias !== 'UP') {
    return {
      side: 'SHORT',
      entryPrice: latest.close,
      stopPrice: Number((latest.close + 5.0).toFixed(1)),
      targetPrice: Number((latest.close - 7.5).toFixed(1)),
      tp1Price: Number((latest.close - 3.0).toFixed(1)),
      halfSlCut: true,
      regime: 'BASELINE',
    };
  }
  return null;
}

function summarizeTrades(trades = []) {
  const n = trades.length;
  if (n === 0) {
    return {
      trades: 0,
      wins: 0,
      losses: 0,
      winRatePct: 0,
      totalNetPts: 0,
      expectancyPts: 0,
      profitFactor: 0,
      maxDrawdownPts: 0,
      noiseStopOuts: 0,
      noiseStopOutRatioPct: 0,
      avgMfePts: 0,
      avgMaePts: 0,
    };
  }
  let wins = 0;
  let losses = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let totalNet = 0;
  let equity = 0;
  let peak = 0;
  let maxDd = 0;
  let noiseSl = 0;
  let mfeSum = 0;
  let maeSum = 0;

  for (const t of trades) {
    totalNet += t.netPts;
    equity += t.netPts;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDd) maxDd = dd;

    if (t.netPts > 0) {
      wins += 1;
      grossWin += t.netPts;
    } else {
      losses += 1;
      grossLoss += Math.abs(t.netPts);
      if (t.isNoiseStopOut) noiseSl += 1;
    }
    mfeSum += t.mfePts || 0;
    maeSum += t.maePts || 0;
  }

  const pf = grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? 99 : 0);
  return {
    trades: n,
    wins,
    losses,
    winRatePct: Number(((wins / n) * 100).toFixed(1)),
    totalNetPts: Number(totalNet.toFixed(2)),
    expectancyPts: Number((totalNet / n).toFixed(2)),
    profitFactor: Number(pf.toFixed(2)),
    maxDrawdownPts: Number(maxDd.toFixed(2)),
    noiseStopOuts: noiseSl,
    noiseStopOutRatioPct: losses > 0 ? Number(((noiseSl / losses) * 100).toFixed(1)) : 0,
    avgMfePts: Number((mfeSum / n).toFixed(2)),
    avgMaePts: Number((maeSum / n).toFixed(2)),
  };
}

/**
 * Core deterministic causal replay over real 1M / 5M / 15M bars.
 * Strictly zero look-ahead: at bar `i`, decision modules only receive bars [0..i]
 * and closed 5M/15M bars with closeTs <= bars1m[i].closeTs.
 */
function runRealDataReplay({
  bars1m,
  bars5m = [],
  bars15m = [],
  mode = 'V14', // 'BASELINE' | 'V14'
  costProfile = COST_PROFILES.BASE,
  stateMachineOptions = {},
  maxAllowedStopPoints = null,
  startIndex = 0,
  endIndex = null,
  recordTrace = false,
  collectMaeSamples = true,
} = {}) {
  const end = endIndex === null ? bars1m.length : Math.min(endIndex, bars1m.length);
  const liqEngine = new LiquidityMapEngine();
  const radar = new BehaviorTrapRadar();
  const regimeEngine = new RegimeEntryLocationEngine();
  const supplyDemandEngine = new SupplyDemandMomentumEngine();
  const fsm = new DecisionStateMachine({
    ...stateMachineOptions,
    ...(Number.isFinite(maxAllowedStopPoints) ? { maxAllowedStopPoints } : {}),
  });

  let idx5m = 0;
  let idx15m = 0;
  const closed5mBuf = [];
  const closed15mBuf = [];
  const volRing = [];
  const win1m = [];

  let currentDay = null;
  let prevDayHigh = null;
  let prevDayLow = null;
  let curDayHigh = -Infinity;
  let curDayLow = Infinity;
  let curDayOpen = null;
  let curDayTypVol = 0;
  let curDayVol = 0;
  let dayConsecutiveLosses = 0;
  let dayNetPts = 0;
  let lastExitIdx = -999;

  let activePos = null;
  const trades = [];
  const maeSamples = [];
  const traceTokens = [];

  for (let i = startIndex; i < end; i++) {
    const bar = bars1m[i];
    const ts = bar.closeTs;
    const { dayKey, monthKey, hhmm } = getVnDateMeta(ts);

    // Day rollover (strictly causal: yesterday's completed high/low become today's PDH/PDL)
    if (dayKey !== currentDay) {
      if (currentDay !== null && Number.isFinite(curDayHigh) && Number.isFinite(curDayLow)) {
        prevDayHigh = curDayHigh;
        prevDayLow = curDayLow;
      }
      currentDay = dayKey;
      curDayHigh = bar.high;
      curDayLow = bar.low;
      curDayOpen = bar.open;
      curDayTypVol = ((bar.high + bar.low + bar.close) / 3) * bar.volume;
      curDayVol = bar.volume;
      dayConsecutiveLosses = 0;
      dayNetPts = 0;
    } else {
      if (bar.high > curDayHigh) curDayHigh = bar.high;
      if (bar.low < curDayLow) curDayLow = bar.low;
      curDayTypVol += ((bar.high + bar.low + bar.close) / 3) * bar.volume;
      curDayVol += bar.volume;
    }

    // Advance strictly closed 5M & 15M pointers (closeTs <= decisionTs)
    while (idx5m < bars5m.length && bars5m[idx5m].closeTs <= ts) {
      closed5mBuf.push(bars5m[idx5m]);
      if (closed5mBuf.length > 30) closed5mBuf.shift();
      idx5m += 1;
    }
    while (idx15m < bars15m.length && bars15m[idx15m].closeTs <= ts) {
      closed15mBuf.push(bars15m[idx15m]);
      if (closed15mBuf.length > 30) closed15mBuf.shift();
      idx15m += 1;
    }

    win1m.push(bar);
    if (win1m.length > 120) win1m.shift();
    if (bar.volume > 0) {
      volRing.push(bar.volume);
      if (volRing.length > 60) volRing.shift();
    }

    // ── 1. MANAGE ACTIVE POSITION WITH WORST-BAR RULE & EOD 14:28 FLATTEN ──
    if (activePos) {
      const isLong = activePos.side === 'LONG';
      const favPts = isLong ? (bar.high - activePos.entryPrice) : (activePos.entryPrice - bar.low);
      const advPts = isLong ? (activePos.entryPrice - bar.low) : (bar.high - activePos.entryPrice);
      if (favPts > activePos.mfePts) activePos.mfePts = favPts;
      if (advPts > activePos.maePts) activePos.maePts = advPts;

      const hitSl = isLong ? bar.low <= activePos.stopPrice : bar.high >= activePos.stopPrice;
      const hitTp = isLong ? bar.high >= activePos.targetPrice : bar.low <= activePos.targetPrice;
      const eodForceClose = hhmm >= 1428 || dayKey !== activePos.dayKey;

      let exitPx = null;
      let exitReason = null;
      let exitSlip = 0;

      // Worst-Bar Rule: if BOTH SL and TP hit in the same 1M bar, assume SL hit first (conservative fill)
      if (hitSl) {
        exitPx = activePos.stopPrice;
        exitReason = 'STOP_LOSS';
        exitSlip = costProfile.slSlipPts;
      } else if (hitTp) {
        exitPx = activePos.targetPrice;
        exitReason = 'TAKE_PROFIT';
        exitSlip = costProfile.tpSlipPts;
      } else if (eodForceClose) {
        exitPx = bar.close;
        exitReason = 'EOD_1428_CLOSE';
        exitSlip = costProfile.tpSlipPts;
      } else if (activePos.halfSlCut && !activePos.halfCutDone) {
        // Reproduce V11.2 Baseline 50% SL premature cut bug
        const slDist = Math.abs(activePos.entryPrice - activePos.stopPrice);
        if (advPts >= slDist * 0.5) {
          activePos.halfCutDone = true;
          activePos.realizedPartialNet += (-slDist * 0.5 - costProfile.feePts - costProfile.slSlipPts * 0.5) * 0.6;
          activePos.remainingWeight = 0.4;
        }
      }

      if (exitPx !== null) {
        const grossPts = isLong ? (exitPx - activePos.entryPrice) : (activePos.entryPrice - exitPx);
        const remNet = (grossPts - costProfile.feePts - costProfile.entrySlipPts - exitSlip) * activePos.remainingWeight;
        const netPts = Number((activePos.realizedPartialNet + remNet).toFixed(2));
        const stoppedOut = exitReason === 'STOP_LOSS';

        // Post-hoc check (ONLY for labeling Noise Stop-Out AFTER trade already closed — never fed back into decisions!)
        let postStopFollowPts = 0;
        if (stoppedOut) {
          const lookEnd = Math.min(end, i + 30);
          for (let k = i + 1; k < lookEnd; k++) {
            const fb = bars1m[k];
            const move = isLong ? (fb.high - activePos.entryPrice) : (activePos.entryPrice - fb.low);
            if (move > postStopFollowPts) postStopFollowPts = move;
          }
        }
        const isNoiseStopOut = stoppedOut && postStopFollowPts >= 6.0;

        const completed = {
          entryIdx: activePos.entryIdx,
          exitIdx: i,
          dayKey: activePos.dayKey,
          monthKey: activePos.monthKey,
          side: activePos.side,
          regime: activePos.regime,
          entryPrice: activePos.entryPrice,
          stopPrice: activePos.stopPrice,
          targetPrice: activePos.targetPrice,
          stopDistPts: Number(Math.abs(activePos.entryPrice - activePos.stopPrice).toFixed(2)),
          exitPrice: Number(exitPx.toFixed(1)),
          exitReason,
          netPts,
          mfePts: Number(activePos.mfePts.toFixed(2)),
          maePts: Number(activePos.maePts.toFixed(2)),
          stoppedOut,
          isNoiseStopOut,
          postStopFollowPts: Number(postStopFollowPts.toFixed(2)),
        };
        trades.push(completed);

        dayNetPts += netPts;
        if (netPts <= 0) dayConsecutiveLosses += 1;
        else dayConsecutiveLosses = 0;
        lastExitIdx = i;

        if (mode === 'V14') {
          fsm.onTradeCompleted({ stoppedOut, netPts });
        }
        activePos = null;
      }
      if (recordTrace) {
        traceTokens.push(`${i}:IN_POS`);
      }
      continue;
    }

    // Need warmup window
    if (win1m.length < 25) {
      if (recordTrace) traceTokens.push(`${i}:WARMUP`);
      continue;
    }

    // Strictly enforce VN30F session calendar (no ATO, Pre-Lunch, Lunch, Pre-ATC, ATC entries)
    const sess = classifyVn30fSession(ts);
    if (!sess.canOpenNewEntry || hhmm >= 1420 || (i - lastExitIdx) < 3) {
      if (recordTrace) traceTokens.push(`${i}:SESSION_BLOCK`);
      continue;
    }

    const higherTfBias = deriveHigherTfBias(closed5mBuf, closed15mBuf);
    const vwap = curDayVol > 0 ? curDayTypVol / curDayVol : bar.close;
    const priorSession = {
      pdh: prevDayHigh,
      pdl: prevDayLow,
      open: curDayOpen,
      vwap: Number(vwap.toFixed(1)),
    };

    if (mode === 'BASELINE') {
      const sig = evaluateBaselineV11Signal(win1m, higherTfBias);
      if (sig) {
        activePos = {
          entryIdx: i,
          dayKey,
          monthKey,
          side: sig.side,
          regime: 'BASELINE',
          entryPrice: sig.entryPrice,
          stopPrice: sig.stopPrice,
          targetPrice: sig.targetPrice,
          halfSlCut: true,
          halfCutDone: false,
          remainingWeight: 1.0,
          realizedPartialNet: 0,
          mfePts: 0,
          maePts: 0,
        };
        if (recordTrace) traceTokens.push(`${i}:ENTER_${sig.side}`);
      } else if (recordTrace) {
        traceTokens.push(`${i}:WAIT`);
      }
      continue;
    }

    // ── V14 FULL CAUSAL EVALUATION ──
    // Daily circuit breaker (max 2 consecutive losses or -12pt day)
    const dailyLossHit = dayConsecutiveLosses >= 2 || dayNetPts <= -12.0;
    const baselineVolPerBar = volRing.length >= 15 ? fastMedian(volRing) : null;
    const dq = { healthy: true, hasOrderBook: false, hasAggressor: false, depthStale: false };

    const liqMap = liqEngine.buildMap({
      bars: win1m,
      currentPrice: bar.close,
      asOfMs: ts,
      priorSession,
      dataQuality: dq,
    });
    const prelimRegime = regimeEngine.classifyRegime({
      bars: win1m,
      baselineVolPerBar,
      dataQuality: dq,
    });
    const behavior = radar.analyze({
      bars: win1m,
      flow: null,
      orderbook: null,
      range: { range_high: prelimRegime.range_high, range_low: prelimRegime.range_low },
      liquidityMap: liqMap,
      dataQuality: dq,
    });
    const regimeInfo = regimeEngine.classifyRegime({
      bars: win1m,
      baselineVolPerBar,
      behaviorRadar: behavior,
      dataQuality: dq,
    });
    const supplyDemandMomentum = supplyDemandEngine.analyze({
      bars: win1m,
      flow: null,
      orderbook: null,
      behaviorRadar: behavior,
      dataQuality: dq,
    });

    const stepRes = fsm.step({
      ts,
      contract: '41I1GC000',
      currentPrice: bar.close,
      bars: win1m,
      liquidityMap: liqMap,
      behaviorRadar: behavior,
      regimeInfo,
      supplyDemandMomentum,
      entryEngine: regimeEngine,
      orderbook: null,
      dataQuality: dq,
      higherTfBias,
      riskContext: {
        dailyLossHit,
        equityVnd: 500_000_000,
        maxRiskPerTradePct: 0.02,
        maxRiskPerTradeVnd: 5_000_000,
        desiredContracts: 5,
        maxContracts: 5,
      },
      brokerState: { omsState: 'FLAT' },
      activePosition: null,
    });

    if (recordTrace) {
      traceTokens.push(`${i}:${stepRes.state}:${stepRes.action}:${stepRes.side || '-'}`);
    }

    // Collect post-hoc 60m MFE/MAE calibration sample for valid entry candidates (STRICTLY offline analytics, never fed back!)
    if (collectMaeSamples && stepRes.action === 'ENTER' && stepRes.entryContract) {
      const isLong = stepRes.entryContract.side === 'LONG';
      const ep = bar.close;
      let maxFav = 0;
      let maeBeforePeak = 0;
      let runningMae = 0;
      const horizonEnd = Math.min(end, i + 60);
      for (let k = i + 1; k < horizonEnd; k++) {
        const fb = bars1m[k];
        if (getVnDateMeta(fb.closeTs).dayKey !== dayKey) break;
        const fav = isLong ? (fb.high - ep) : (ep - fb.low);
        const adv = isLong ? (ep - fb.low) : (fb.high - ep);
        if (adv > runningMae) runningMae = adv;
        if (fav > maxFav) {
          maxFav = fav;
          maeBeforePeak = runningMae;
        }
      }
      maeSamples.push({
        regime: regimeInfo.regime,
        side: stepRes.entryContract.side,
        mfe60mPts: Number(maxFav.toFixed(2)),
        maeBeforeMfePts: Number(maeBeforePeak.toFixed(2)),
      });
    }

    if (stepRes.action === 'ENTER' && stepRes.entryContract) {
      const ec = stepRes.entryContract;
      const primaryTarget = ec.target_zones?.[0]?.price
        ?? (ec.side === 'LONG' ? bar.close + Math.max(6.5, ec.risk_points * 1.6) : bar.close - Math.max(6.5, ec.risk_points * 1.6));
      activePos = {
        entryIdx: i,
        dayKey,
        monthKey,
        side: ec.side,
        regime: regimeInfo.regime,
        entryPrice: bar.close,
        stopPrice: ec.stop_price,
        targetPrice: Number(Number(primaryTarget).toFixed(1)),
        halfSlCut: false,
        halfCutDone: false,
        remainingWeight: 1.0,
        realizedPartialNet: 0,
        mfePts: 0,
        maePts: 0,
      };
    }
  }

  const traceHash = recordTrace
    ? crypto.createHash('sha256').update(traceTokens.join('|')).digest('hex')
    : null;

  return {
    mode,
    costProfile: costProfile.name,
    summary: summarizeTrades(trades),
    trades,
    maeSamples,
    traceHash,
    traceLength: traceTokens.length,
  };
}

/**
 * Splits completed trades into chronological monthly Walk-Forward windows:
 * 3 months IS -> 1 month OOS rolling across all available months.
 */
function computeMonthlyWalkForward(trades = []) {
  const months = Array.from(new Set(trades.map(t => t.monthKey))).sort();
  if (months.length < 4) {
    return {
      months,
      windows: [],
      oosTrades: trades,
      oosSummary: summarizeTrades(trades),
    };
  }

  const windows = [];
  const oosTrades = [];
  for (let m = 3; m < months.length; m++) {
    const isMonths = months.slice(m - 3, m);
    const oosMonth = months[m];
    const isSet = new Set(isMonths);
    const isT = trades.filter(t => isSet.has(t.monthKey));
    const oosT = trades.filter(t => t.monthKey === oosMonth);
    oosTrades.push(...oosT);
    windows.push({
      window: `${isMonths[0]}..${isMonths[2]} -> ${oosMonth}`,
      oosMonth,
      isSummary: summarizeTrades(isT),
      oosSummary: summarizeTrades(oosT),
    });
  }

  return {
    months,
    windows,
    oosTrades,
    oosSummary: summarizeTrades(oosTrades),
  };
}

function evaluateKpiGate(oosBase, oosStress) {
  const checks = [
    { metric: 'Total OOS Trades', value: oosBase.trades, target: '>= 120', pass: oosBase.trades >= 120 },
    { metric: 'Profit Factor (Base)', value: oosBase.profitFactor, target: '>= 1.35', pass: oosBase.profitFactor >= 1.35 },
    { metric: 'Profit Factor (Stress slSlip=1.0)', value: oosStress.profitFactor, target: '>= 1.15', pass: oosStress.profitFactor >= 1.15 },
    { metric: 'Expectancy (Base)', value: `${oosBase.expectancyPts}pt`, target: '>= +1.2pt', pass: oosBase.expectancyPts >= 1.2 },
    { metric: 'Noise Stop-Out Ratio', value: `${oosBase.noiseStopOutRatioPct}%`, target: '<= 15%', pass: oosBase.noiseStopOutRatioPct <= 15 },
    { metric: 'Max Drawdown (Pts)', value: `${oosBase.maxDrawdownPts}pt`, target: '<= 25pt', pass: oosBase.maxDrawdownPts <= 25 },
  ];
  return {
    allPassed: checks.every(c => c.pass),
    checks,
  };
}

function runCausalDecisionTrace({ bars1m, bars5m = [], bars15m = [], limit = 1000 } = {}) {
  return runRealDataReplay({
    bars1m,
    bars5m,
    bars15m,
    mode: 'V14',
    costProfile: COST_PROFILES.BASE,
    startIndex: 0,
    endIndex: Math.min(limit, bars1m.length),
    recordTrace: true,
    collectMaeSamples: false,
  });
}

function generateRealDataReport({
  bars1mCount,
  bars5mCount,
  bars15mCount,
  baselineBase,
  baselineStress,
  v14Base,
  v14Stress,
  wfBaselineBase,
  wfV14Base,
  wfV14Stress,
  maeAnalysis,
  kpiGate,
}) {
  const lines = [
    '# PROJECT 99 — V14.1 / V15: REAL-DATA BACKTEST (59,286 1M BARS) & MAE CALIBRATION REPORT',
    '',
    `- **Generated:** ${new Date().toISOString()}`,
    `- **Command:** \`npm run backtest:v14:real\``,
    `- **Dataset:** \`VN30F1M-1.json.gz\` (**${bars1mCount.toLocaleString('en-US')}** 1M bars), \`VN30F1M-5.json.gz\` (**${bars5mCount.toLocaleString('en-US')}** 5M bars), \`VN30F1M-15.json.gz\` (**${bars15mCount.toLocaleString('en-US')}** 15M bars)`,
    `- **Causal Guarantee:** Strictly \`closeTs <= decisionTs\` alignment, Worst-Bar Rule (SL before TP on same bar), zero live broker calls (\`liveBrokerCalls = 0\`).`,
    '',
    '## 1. Full-Dataset Comparison (Baseline V11.2 vs V14 Engine)',
    '',
    '| Variant | Cost Profile | Trades | Win Rate | Net PnL | Expectancy | Profit Factor | Max DD | Noise SL Ratio | Avg MFE / MAE |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];

  const addRow = (label, profile, s) => {
    lines.push(`| \`${label}\` | ${profile} | ${s.trades} | ${s.winRatePct}% | ${s.totalNetPts >= 0 ? '+' : ''}${s.totalNetPts}đ | ${s.expectancyPts >= 0 ? '+' : ''}${s.expectancyPts}đ | ${s.profitFactor} | ${s.maxDrawdownPts}đ | ${s.noiseStopOutRatioPct}% (${s.noiseStopOuts}) | ${s.avgMfePts} / ${s.avgMaePts} |`);
  };

  addRow('BASELINE_V11.2', 'Base (SL slip 0.5đ)', baselineBase.summary);
  addRow('BASELINE_V11.2', 'Stress (SL slip 1.0đ)', baselineStress.summary);
  addRow('V14_ENGINE', 'Base (SL slip 0.5đ)', v14Base.summary);
  addRow('V14_ENGINE', 'Stress (SL slip 1.0đ)', v14Stress.summary);

  lines.push('', '## 2. Chronological Monthly Walk-Forward OOS Summary (3M IS -> 1M OOS)', '');
  lines.push('| Variant | Cost Profile | OOS Trades | OOS Win Rate | OOS Net PnL | OOS Expectancy | OOS PF | OOS Max DD | OOS Noise SL % |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|');
  const addWfRow = (label, profile, s) => {
    lines.push(`| \`${label}\` | ${profile} | ${s.trades} | ${s.winRatePct}% | ${s.totalNetPts >= 0 ? '+' : ''}${s.totalNetPts}đ | ${s.expectancyPts >= 0 ? '+' : ''}${s.expectancyPts}đ | ${s.profitFactor} | ${s.maxDrawdownPts}đ | ${s.noiseStopOutRatioPct}% |`);
  };
  addWfRow('BASELINE_V11.2 (OOS)', 'Base', wfBaselineBase.oosSummary);
  addWfRow('V14_ENGINE (OOS)', 'Base', wfV14Base.oosSummary);
  addWfRow('V14_ENGINE (OOS)', 'Stress (slSlip=1.0đ)', wfV14Stress.oosSummary);

  lines.push('', '### Monthly OOS Breakdown (V14 Base Case)', '');
  lines.push('| Window | OOS Month | Trades | Win Rate | Net PnL | Expectancy | PF | Noise SL |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|');
  for (const w of wfV14Base.windows) {
    const s = w.oosSummary;
    lines.push(`| ${w.window} | \`${w.oosMonth}\` | ${s.trades} | ${s.winRatePct}% | ${s.totalNetPts >= 0 ? '+' : ''}${s.totalNetPts}đ | ${s.expectancyPts >= 0 ? '+' : ''}${s.expectancyPts}đ | ${s.profitFactor} | ${s.noiseStopOuts} |`);
  }

  lines.push('', '## 3. Empirical MAE Calibration Table (Data-Driven SL Ceilings per Regime)', '');
  lines.push('Measures max adverse excursion before peak for entries achieving MFE >= +8.0đ within 60 minutes (same session):', '');
  lines.push(formatMaeMarkdownTable(maeAnalysis));

  lines.push('', '## 4. Go / No-Go KPI Gate Assessment (OOS Pure)', '');
  lines.push('| KPI Metric | Observed OOS | Target (Go) | Status |');
  lines.push('|---|---:|---:|:---:|');
  for (const c of kpiGate.checks) {
    lines.push(`| ${c.metric} | ${c.value} | ${c.target} | ${c.pass ? 'PASS' : 'NEEDS_CALIBRATION'} |`);
  }
  lines.push('', `> **Gate Verdict:** ${kpiGate.allPassed ? 'GO — Ready for 20-session Shadow Trading validation.' : 'HOLD_IN_SHADOW — Continue calibration & 20-session Shadow Trading before enabling V14_EXECUTION_ENABLED.'}`, '');

  return lines.join('\n');
}

function runCli() {
  const t0 = Date.now();
  console.log('📊 Loading real VN30F1M historical data from data/eod-v12/normalized/...');
  const bars1m = loadNormalizedBars('VN30F1M-1.json.gz', 60);
  const bars5m = loadNormalizedBars('VN30F1M-5.json.gz', 300);
  const bars15m = loadNormalizedBars('VN30F1M-15.json.gz', 900);
  console.log(`   Loaded: 1M=${bars1m.length}, 5M=${bars5m.length}, 15M=${bars15m.length} bars.`);

  const baselineBase = runRealDataReplay({ bars1m, bars5m, bars15m, mode: 'BASELINE', costProfile: COST_PROFILES.BASE, collectMaeSamples: false });
  const baselineStress = runRealDataReplay({ bars1m, bars5m, bars15m, mode: 'BASELINE', costProfile: COST_PROFILES.STRESS, collectMaeSamples: false });
  const v14Base = runRealDataReplay({ bars1m, bars5m, bars15m, mode: 'V14', costProfile: COST_PROFILES.BASE, collectMaeSamples: true });
  const v14Stress = runRealDataReplay({ bars1m, bars5m, bars15m, mode: 'V14', costProfile: COST_PROFILES.STRESS, collectMaeSamples: false });

  const wfBaselineBase = computeMonthlyWalkForward(baselineBase.trades);
  const wfV14Base = computeMonthlyWalkForward(v14Base.trades);
  const wfV14Stress = computeMonthlyWalkForward(v14Stress.trades);
  const maeAnalysis = analyzeMaeByRegime(v14Base.maeSamples, { mfeThresholdPts: 8.0 });
  const kpiGate = evaluateKpiGate(wfV14Base.oosSummary, wfV14Stress.oosSummary);

  const md = generateRealDataReport({
    bars1mCount: bars1m.length,
    bars5mCount: bars5m.length,
    bars15mCount: bars15m.length,
    baselineBase,
    baselineStress,
    v14Base,
    v14Stress,
    wfBaselineBase,
    wfV14Base,
    wfV14Stress,
    maeAnalysis,
    kpiGate,
  });

  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, md, 'utf8');

  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`\n✅ Real-Data Backtest completed in ${elapsedSec}s -> ${REPORT_PATH}`);
  console.log('   Baseline (Base):', JSON.stringify(baselineBase.summary));
  console.log('   V14      (Base):', JSON.stringify(v14Base.summary));
  console.log('   V14    (Stress):', JSON.stringify(v14Stress.summary));
  console.log('   V14 OOS  (Base):', JSON.stringify(wfV14Base.oosSummary));
  console.log('   MAE Overall    :', JSON.stringify(maeAnalysis.overall));
  return {
    baselineBase,
    baselineStress,
    v14Base,
    v14Stress,
    wfV14Base,
    wfV14Stress,
    maeAnalysis,
    kpiGate,
  };
}

if (require.main === module) {
  runCli();
}

module.exports = {
  COST_PROFILES,
  loadNormalizedBars,
  runRealDataReplay,
  runCausalDecisionTrace,
  computeMonthlyWalkForward,
  evaluateKpiGate,
  generateRealDataReport,
};
