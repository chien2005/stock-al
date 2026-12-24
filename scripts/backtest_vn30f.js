/**
 * ═══════════════════════════════════════════════════════════════════════
 * VN30F1M Historical Multi-Session Chart Backtester (1m + 5m + 15m + Fibo)
 * ═══════════════════════════════════════════════════════════════════════
 * Kéo dữ liệu thật từ API chứng khoán Việt Nam (VPS -> VNDirect -> Entrade)
 * để kiểm định chiến lược SL/TP theo Đỉnh/Đáy, Fibo, RSI, MACD, Wyckoff, Cung/Cầu.
 */

const axios = require('axios');
const dataFetcher = require('../src/derivatives/dataFetcher');
const marketStructure = require('../src/derivatives/marketStructure');
const marketContext = require('../src/derivatives/marketContext');
const flowEngine = require('../src/derivatives/flowEngine');
const predictiveEntry = require('../src/derivatives/predictiveEntry');
const tradeDecision = require('../src/derivatives/tradeDecision');
const dominanceClassifier = require('../src/derivatives/dominanceClassifier');
const ProfitLockGuard = require('../src/entrade/profitLockGuard');
const entradeConfig = require('../src/entrade/entradeConfig');

const FEE_PER_TRADE = entradeConfig.riskRules.taxFeePerContract || 0.6;

function fmtDateVN(tsSec) {
  return new Date(tsSec * 1000).toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
}

function fmtTimeVN(tsSec) {
  return new Date(tsSec * 1000).toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function parseBars(raw) {
  if (!raw || !Array.isArray(raw.t) || raw.c.length === 0) return [];
  const out = [];
  for (let i = 0; i < raw.t.length; i++) {
    const o = Number(raw.o[i]);
    const h = Number(raw.h[i]);
    const l = Number(raw.l[i]);
    const c = Number(raw.c[i]);
    const v = Number(raw.v[i] || 0);
    if (!Number.isFinite(c)) continue;
    out.push({
      idx: i,
      timestamp: raw.t[i],
      date: fmtDateVN(raw.t[i]),
      time: fmtTimeVN(raw.t[i]),
      open: o,
      high: h,
      low: l,
      close: c,
      volume: v,
      isGreen: c >= o,
      body: Number(Math.abs(c - o).toFixed(2)),
      upperWick: Number((h - Math.max(o, c)).toFixed(2)),
      lowerWick: Number((Math.min(o, c) - l).toFixed(2)),
    });
  }
  return out;
}

function toRawSlice(bars) {
  return {
    t: bars.map(b => b.timestamp),
    o: bars.map(b => b.open),
    h: bars.map(b => b.high),
    l: bars.map(b => b.low),
    c: bars.map(b => b.close),
    v: bars.map(b => b.volume),
  };
}

// ─── INDICATOR CALCULATIONS (Mirror volumeScalper.js) ────────────────
function calcSMA(arr, period) {
  if (!arr || arr.length < period) return null;
  let s = 0;
  for (let i = arr.length - period; i < arr.length; i++) s += arr[i];
  return Number((s / period).toFixed(2));
}

function calcEMA(data, period) {
  if (!data || data.length < period) return [];
  const k = 2 / (period + 1);
  const ema = [];
  let sum = 0;
  for (let i = 0; i < period; i++) sum += data[i];
  let prev = sum / period;
  ema.push(prev);
  for (let i = period; i < data.length; i++) {
    prev = data[i] * k + prev * (1 - k);
    ema.push(prev);
  }
  return ema;
}

function calcBB(closes, period = 20, mult = 2) {
  if (closes.length < period) return null;
  const slice = closes.slice(-period);
  const mean = slice.reduce((a, b) => a + b, 0) / period;
  const variance = slice.reduce((a, b) => a + (b - mean) ** 2, 0) / period;
  const std = Math.sqrt(variance);
  return {
    middle: Number(mean.toFixed(2)),
    upper: Number((mean + mult * std).toFixed(2)),
    lower: Number((mean - mult * std).toFixed(2)),
  };
}

function analyzeMACD(closes) {
  if (!closes || closes.length < 35) return null;
  const ema12 = calcEMA(closes, 12);
  const ema26 = calcEMA(closes, 26);
  const offset = ema12.length - ema26.length;
  const macdLine = [];
  for (let i = 0; i < ema26.length; i++) {
    macdLine.push(ema12[i + offset] - ema26[i]);
  }
  const signalLine = calcEMA(macdLine, 9);
  if (signalLine.length < 2) return null;
  const sigOffset = macdLine.length - signalLine.length;
  const currMacd = macdLine[macdLine.length - 1];
  const prevMacd = macdLine[macdLine.length - 2];
  const currSig = signalLine[signalLine.length - 1];
  const prevSig = signalLine[signalLine.length - 2];
  const currHist = currMacd - currSig;
  const prevHist = prevMacd - prevSig;

  return {
    macd: Number(currMacd.toFixed(3)),
    signal: Number(currSig.toFixed(3)),
    histogram: Number(currHist.toFixed(3)),
    prevHistogram: Number(prevHist.toFixed(3)),
    bullishCross: prevMacd <= prevSig && currMacd > currSig,
    bearishCross: prevMacd >= prevSig && currMacd < currSig,
    isBullish: currMacd > currSig || (currHist > prevHist && currHist > -0.35),
    isBearish: currMacd < currSig || (currHist < prevHist && currHist < 0.35),
    histGrowing: currHist > prevHist,
    histShrinking: currHist < prevHist,
  };
}

function calcRSISeries(closes, period = 14) {
  if (closes.length <= period) return [];
  const rsiSeries = [];
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const chg = closes[i] - closes[i - 1];
    if (chg > 0) avgGain += chg;
    else avgLoss += Math.abs(chg);
  }
  avgGain /= period;
  avgLoss /= period;
  const rs0 = avgLoss === 0 ? 100 : avgGain / avgLoss;
  rsiSeries.push(avgLoss === 0 ? 100 : 100 - 100 / (1 + rs0));
  for (let i = period + 1; i < closes.length; i++) {
    const chg = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + (chg > 0 ? chg : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (chg < 0 ? Math.abs(chg) : 0)) / period;
    const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
    rsiSeries.push(avgLoss === 0 ? 100 : 100 - 100 / (1 + rs));
  }
  return rsiSeries;
}

function analyzeRSI(closes) {
  const s = calcRSISeries(closes, 14);
  if (s.length < 2) return null;
  const curr = s[s.length - 1];
  const prev = s[s.length - 2];
  return {
    value: Number(curr.toFixed(1)),
    prevValue: Number(prev.toFixed(1)),
    slope: Number((curr - prev).toFixed(2)),
    isOverbought: curr >= 70,
    isOversold: curr <= 30,
    isBullishZone: curr > 50,
    isBearishZone: curr < 50,
    series: s,
  };
}

function calcATR(candles, period = 14) {
  if (!candles || candles.length < period + 1) return 1.5;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].high;
    const l = candles[i].low;
    const pc = candles[i - 1].close;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  const recent = trs.slice(-period);
  return Number((recent.reduce((a, b) => a + b, 0) / recent.length).toFixed(2));
}

function getMA9_26Analysis(candle, ma9, ma26) {
  if (ma9 === null || ma26 === null) return null;
  const diff = Number((ma9 - ma26).toFixed(2));
  const isUptrend = ma9 > ma26;
  const isDowntrend = ma9 < ma26;
  const dist = Number(Math.abs(candle.close - ma26).toFixed(2));
  return {
    ma9,
    ma26,
    diff,
    isUptrend,
    isDowntrend,
    isBullishTrend: isUptrend,
    isBearishTrend: isDowntrend,
    priceVsMA26: Number((candle.close - ma26).toFixed(2)),
    isNearMA26: dist <= 2.5,
  };
}

async function fetchChartHistory(symbol, resolution, days) {
  const data = await dataFetcher.fetchOHLCV(symbol, resolution, days);
  if (data && data.c && data.c.length > 0) return data;
  // Direct fallback VNDirect
  const now = Math.floor(Date.now() / 1000);
  const from = now - days * 86400;
  const res = await axios.get(
    `https://dchart-api.vndirect.com.vn/dchart/history?symbol=${symbol}&resolution=${resolution}&from=${from}&to=${now}`,
    { timeout: 10000 }
  );
  return res.data;
}

/**
 * Mô phỏng 1 phiên giao dịch dùng đúng Logic Hybrid hiện tại (hoặc nâng cấp)
 */
function simulateSession(date, day1m, all1mUpToPrevDay, all5m, all15m, allVn30_1m, options = {}) {
  const {
    allowCircuitBreaker = false,
    useStructuralCloseSL = false,
    structuralSLHardBuffer = 2.5,
    useFlexibleRetestEntry = true,
    retestStats = null,
  } = options;

  dominanceClassifier.resetClassification();
  const prevCloses = all1mUpToPrevDay.slice(-60);
  const trades = [];
  let pos = null; // { side, entryPrice, entryTime, plan, guard, entryIdx, reason, confidence, setupType }
  let pendingWatch = null;
  let consecutiveLosses = 0;
  let haltUntilTs = 0;

  // Map 5m & 15m up to current timestamp quickly
  for (let i = 0; i < day1m.length; i++) {
    const candle = day1m[i];
    const window1m = prevCloses.concat(day1m.slice(0, i + 1));
    const intradayOnly = day1m.slice(0, i + 1);
    const closes = window1m.map(c => c.close);

    const bars5m = all5m.filter(b => b.timestamp <= candle.timestamp);
    const bars15m = all15m.filter(b => b.timestamp <= candle.timestamp);
    const barsVn30 = allVn30_1m.filter(b => b.date === date && b.timestamp <= candle.timestamp);

    const ma9 = calcSMA(closes, 9);
    const ma26 = calcSMA(closes, 26);
    const ma20 = calcSMA(closes, 20);
    const ma50 = calcSMA(closes, 50);
    const bb = calcBB(closes, 20, 2);
    const ma9_26Analysis = getMA9_26Analysis(candle, ma9, ma26);
    const macdAnalysis = analyzeMACD(closes);
    const rsiAnalysis = analyzeRSI(closes);
    const atr = calcATR(window1m, 14);

    // 5m & 15m context indicators (5M EMA5/EMA13 phản hồi nhạy xu hướng trong phiên)
    const closes5m = bars5m.map(b => b.close);
    const ema5_5m = calcEMA(closes5m, 5);
    const ema13_5m = calcEMA(closes5m, 13);
    const macd5m = analyzeMACD(closes5m);
    const rsi5m = analyzeRSI(closes5m);
    const atr5m = calcATR(bars5m, 14);

    const closes15m = bars15m.map(b => b.close);
    const ema9_15m = calcEMA(closes15m, 9);
    const ema21_15m = calcEMA(closes15m, 21);
    const macd15m = analyzeMACD(closes15m);
    const rsi15m = analyzeRSI(closes15m);

    const mtfContext = {
      trend5m: ema5_5m.length && ema13_5m.length
        ? (ema5_5m[ema5_5m.length - 1] >= ema13_5m[ema13_5m.length - 1] ? 'BULL' : 'BEAR')
        : 'NEUTRAL',
      macd5m,
      rsi5m,
      atr5m,
      trend15m: ema9_15m.length && ema21_15m.length
        ? (ema9_15m[ema9_15m.length - 1] > ema21_15m[ema21_15m.length - 1] ? 'BULL' : 'BEAR')
        : 'NEUTRAL',
      macd15m,
      rsi15m,
      bars5m: bars5m.slice(-30),
    };

    const ema9_1m = calcEMA(closes, 9);
    const ema21_1m = calcEMA(closes, 21);
    const ema50_1m = calcEMA(closes, 50);
    const ema9 = ema9_1m.length ? Number(ema9_1m[ema9_1m.length - 1].toFixed(2)) : null;
    const ema21 = ema21_1m.length ? Number(ema21_1m[ema21_1m.length - 1].toFixed(2)) : null;
    const ema50 = ema50_1m.length ? Number(ema50_1m[ema50_1m.length - 1].toFixed(2)) : null;

    const indicators = { ma9, ma26, ma20, ma50, ema9, ema21, ema50, bb, ma9_26Analysis, macdAnalysis, rsiAnalysis, atr, mtfContext };

    const volMA20 = calcSMA(window1m.map(c => c.volume), 20) || 1500;
    const volRatio = volMA20 > 0 ? Number((candle.volume / volMA20).toFixed(2)) : 1;
    const dynamicThresholds = {
      mode: 'BACKTEST',
      trap: Math.round(volMA20 * 0.45),
      entryLow: Math.round(volMA20 * 0.85),
      entryMin: Math.round(volMA20 * 1.15),
      entryIdealMax: Math.round(volMA20 * 2.2),
      fomo: Math.round(volMA20 * 3.5),
      exitOppositeMin: Math.round(volMA20 * 1.5),
      exitOppositeMax: Math.round(volMA20 * 2.5),
      climax: Math.round(volMA20 * 3.2),
    };

    const rawIntraday = toRawSlice(intradayOnly);
    const rawVn30 = barsVn30.length >= 5 ? toRawSlice(barsVn30) : null;
    const raw5mSlice = bars5m.length >= 6 ? toRawSlice(bars5m.slice(-30)) : null;
    const marketStructureData = intradayOnly.length > 5
      ? marketStructure.buildPriceMap({ intradayF1M: rawIntraday, intraday5m: raw5mSlice, dailyVN30: rawVn30 })
      : null;

    let flowCombined = null;
    if (intradayOnly.length > 5) {
      const flowData = flowEngine.analyzeFlow(rawIntraday);
      const absorption = flowEngine.detectAbsorption(rawIntraday);
      const liquiditySweep = marketStructureData?.levels ? flowEngine.detectLiquiditySweep(rawIntraday, marketStructureData.levels) : null;
      const supplyDemandMTF = flowEngine.analyzeMultiTFSupplyDemand(rawIntraday);
      flowCombined = { ...flowData, absorption, liquiditySweep, supplyDemandMTF };
    }

    const vn30Close = barsVn30.length > 0 ? barsVn30[barsVn30.length - 1].close : null;
    const mktCtx = marketContext.buildMarketContext(candle.close, vn30Close, null, candle.time);

    const dominanceResult = dominanceClassifier.classifyDominance({
      flowData: flowCombined,
      pillarAnalysis: null,
      oiData: null,
      marketStructureData,
      currentPrice: candle.close,
      allCandles: intradayOnly,
      timestampMs: candle.timestamp * 1000,
    });

    const predictiveAnalysis = predictiveEntry.analyzePredictiveEntry({
      candle,
      allCandles: intradayOnly,
      flowData: flowCombined,
      marketStructureData,
      dominanceResult,
      volMA20,
      indicators,
    });

    const vsaPatterns = tradeDecision.detectVSAPatterns(intradayOnly, dynamicThresholds, volRatio);

    // ─── CHECK EXIT WHEN POSITION OPEN ───
    if (pos) {
      const isLong = pos.side === 'LONG';
      let exitPrice = null;
      let exitReason = null;

      const checkPrices = isLong
        ? [candle.open, candle.low, candle.high, candle.close]
        : [candle.open, candle.high, candle.low, candle.close];

      if (pos.guard && !useStructuralCloseSL) {
        pos.guard.rules = { ...entradeConfig.riskRules, closeConfirmInitialSL: false };
      }

      for (const px of checkPrices) {
        if (pos.guard) {
          const evalRes = pos.guard.evaluatePriceTick(px);
          if (evalRes.action === 'STOP_OUT') {
            exitPrice = evalRes.exitPrice;
            exitReason = evalRes.reason;
            break;
          }
        }
      }

      // Check close-confirmed structural SL via ProfitLockGuard production method
      if (exitPrice === null && useStructuralCloseSL && pos.guard) {
        const closeEval = pos.guard.evaluateCandleCloseSL(candle.close);
        if (closeEval.action === 'STOP_OUT') {
          exitPrice = closeEval.exitPrice;
          exitReason = closeEval.reason;
        }
      }

      // TP2 target check
      if (exitPrice === null && pos.plan?.tp2) {
        if (isLong && candle.high >= pos.plan.tp2) {
          exitPrice = pos.plan.tp2;
          exitReason = `🎯 Chốt TP2 (${pos.plan.tp2.toFixed(1)})`;
        } else if (!isLong && candle.low <= pos.plan.tp2) {
          exitPrice = pos.plan.tp2;
          exitReason = `🎯 Chốt TP2 (${pos.plan.tp2.toFixed(1)})`;
        }
      }

      // End of session flatten at 14:28
      if (exitPrice === null && candle.time >= '14:28') {
        exitPrice = candle.close;
        exitReason = '⏰ Đóng phiên ATC 14:28';
      }

      if (exitPrice !== null) {
        const gross = isLong ? (exitPrice - pos.entryPrice) : (pos.entryPrice - exitPrice);
        const net = Number((gross - FEE_PER_TRADE).toFixed(2));
        const mae = isLong
          ? Math.min(...day1m.slice(pos.entryIdx, i + 1).map(c => c.low - pos.entryPrice))
          : Math.min(...day1m.slice(pos.entryIdx, i + 1).map(c => pos.entryPrice - c.high));
        const mfeAfter15m = (() => {
          const fw = day1m.slice(i + 1, Math.min(day1m.length, i + 25));
          if (!fw.length) return 0;
          return isLong
            ? Number((Math.max(...fw.map(c => c.high)) - pos.entryPrice).toFixed(2))
            : Number((pos.entryPrice - Math.min(...fw.map(c => c.low))).toFixed(2));
        })();

        trades.push({
          date,
          side: pos.side,
          entryTime: pos.entryTime,
          entryPrice: pos.entryPrice,
          sl: pos.plan.sl,
          tp1: pos.plan.tp1,
          tp2: pos.plan.tp2,
          exitTime: candle.time,
          exitPrice: Number(exitPrice.toFixed(1)),
          grossPoints: Number(gross.toFixed(2)),
          netPoints: net,
          mae: Number(mae.toFixed(2)),
          maxProfitReached: pos.guard ? Number(pos.guard.pos.maxProfitReached.toFixed(2)) : 0,
          mfeAfterExit: mfeAfter15m,
          confidence: pos.confidence,
          setupType: pos.setupType,
          reason: pos.reason,
          isFirstTradeOfDay: Boolean(pos.isFirstTradeOfDay),
          retestScenario: pos.retestScenario || null,
          exitReason,
        });

        if (net <= 0) {
          consecutiveLosses++;
          if (allowCircuitBreaker && consecutiveLosses >= 2) {
            haltUntilTs = candle.timestamp + 30 * 60;
          }
        } else {
          consecutiveLosses = 0;
        }
        pos = null;
        continue;
      }
    }

    // ─── CHECK ENTRY WHEN FLAT (Đọc cung cầu từ 09:00 đến 14:24; sau 14:19 tự động chậm lại theo marketContext) ───
    if (!pos && candle.time >= '09:00' && candle.time <= '14:24') {
      if (allowCircuitBreaker && haltUntilTs && candle.timestamp < haltUntilTs) continue;
      if (candle.time >= '11:25' && candle.time < '13:00') continue;

      const openSimulatedTrade = ({
        direction,
        setupTypeVal,
        reasonVal,
        confVal,
        slAnchorVal,
        predictiveSlDist = null,
        predictiveSlVal = null,
        retestScenario = null,
      }) => {
        const plan = tradeDecision.generateTradePlan(candle.close, direction, '1M', {
          atr,
          atr5m,
          keyLevels: marketStructureData?.levels,
          swingHighs: marketStructureData?.swingHighs,
          swingLows: marketStructureData?.swingLows,
          swingHighs5m: marketStructureData?.swingHighs5m,
          swingLows5m: marketStructureData?.swingLows5m,
          fiboZones: marketStructureData?.fiboZones,
          slAnchor: slAnchorVal,
          setupType: setupTypeVal,
          slDistance: predictiveSlDist,
          sl: predictiveSlVal,
        });
        if (!plan || plan.valid === false) return false;

        const guard = new ProfitLockGuard({
          side: direction,
          entryPrice: candle.close,
          initialSL: plan.sl,
          currentSL: plan.sl,
          maxProfitReached: 0,
        });
        pos = {
          side: direction,
          entryPrice: candle.close,
          entryTime: candle.time,
          entryIdx: i,
          plan,
          guard,
          confidence: confVal,
          setupType: setupTypeVal,
          reason: retestScenario ? `${reasonVal} [${retestScenario}]` : reasonVal,
          isFirstTradeOfDay: trades.length === 0,
          retestScenario,
        };
        return true;
      };

      // Advance existing pendingWatch on closed 1M bar before evaluating fresh setups
      if (useFlexibleRetestEntry && pendingWatch && pendingWatch.triggerBarTimestamp < candle.timestamp) {
        tradeDecision.updateRetestWatchOnBar(pendingWatch, candle, { nowMs: candle.timestamp * 1000 });
        const evalRes = tradeDecision.evaluatePendingRetestWatch(pendingWatch, {
          currentPrice: candle.close,
          nowMs: candle.timestamp * 1000,
          latestBar: candle,
          dominanceDayType: dominanceResult?.dayType || null,
        });
        if (evalRes.action === 'ENTER') {
          const w = pendingWatch;
          pendingWatch = null;
          if (retestStats) retestStats[evalRes.scenario] = (retestStats[evalRes.scenario] || 0) + 1;
          openSimulatedTrade({
            direction: w.direction,
            setupTypeVal: w.setupInfo?.type || 'RETEST_CONFIRMED',
            reasonVal: w.decision?.summary || w.setupInfo?.label || '',
            confVal: w.decision?.confidence || 60,
            slAnchorVal: evalRes.updatedSlAnchor ?? w.anchorExtreme,
            predictiveSlDist: w.extraContext?.predictiveSlDistance || null,
            predictiveSlVal: w.extraContext?.predictiveSl || null,
            retestScenario: evalRes.scenario,
          });
          continue;
        }
        if (evalRes.action === 'CANCEL') {
          if (retestStats) retestStats[evalRes.scenario] = (retestStats[evalRes.scenario] || 0) + 1;
          pendingWatch = null;
          // Fall through so bar i can evaluate opposite-direction setups immediately!
        } else {
          continue;
        }
      }

      if (candle.volume > dynamicThresholds.fomo) continue;
      if (predictiveAnalysis?.antiClimaxBlock && !predictiveAnalysis?.signal) continue;

      let proposedDirection = null;
      let isPredictiveTrigger = false;
      if (predictiveAnalysis?.signal) {
        proposedDirection = predictiveAnalysis.signal.direction;
        isPredictiveTrigger = true;
      } else {
        proposedDirection = candle.isGreen ? 'LONG' : 'SHORT';
      }

      const dirAllowed = dominanceClassifier.isDirectionAllowed(proposedDirection);
      if (!dirAllowed.allowed) continue;

      const setupInfo = tradeDecision.detectPlaybookSetup({
        candle,
        allCandles: intradayOnly,
        direction: proposedDirection,
        marketStructureData,
        flowData: flowCombined,
        vsaPatterns,
        predictiveSignal: predictiveAnalysis?.signal || null,
        indicators,
      });

      const decision = tradeDecision.calculateConfidence({
        candle,
        allCandles: intradayOnly,
        direction: proposedDirection,
        indicators,
        vsaPatterns,
        marketContext: mktCtx,
        volumeThresholds: dynamicThresholds,
        volRatio,
        marketStructureData,
        flowData: flowCombined,
        pillarAnalysis: null,
        setupInfo,
        dominanceResult,
        predictiveSignal: predictiveAnalysis?.signal || null,
      });

      const totalRange = candle.high - candle.low;
      const closePos = totalRange > 0 ? (candle.close - candle.low) / totalRange : 0.5;
      if (candle.isGreen && candle.upperWick >= 2.0 && candle.upperWick > candle.body && closePos < 0.6) continue;
      if (!candle.isGreen && candle.lowerWick >= 2.0 && candle.lowerWick > candle.body && closePos > 0.4) continue;

      if (bb && !isPredictiveTrigger) {
        if (candle.isGreen && candle.close > bb.upper) continue;
        if (!candle.isGreen && candle.close < bb.lower) continue;
      }

      if (ma9_26Analysis && !isPredictiveTrigger) {
        if (candle.isGreen && ma9_26Analysis.isDowntrend && ma26 && candle.close < ma26) continue;
        if (!candle.isGreen && ma9_26Analysis.isUptrend && ma26 && candle.close > ma26) continue;
      }

      if (decision.shouldTrade && decision.confidence >= 60 && !decision.hardBlock) {
        const isFirst = trades.length === 0;
        const setupTypeVal = setupInfo?.type || (isPredictiveTrigger ? predictiveAnalysis.signal.type : 'MOMENTUM');
        const reasonVal = decision.summary || setupInfo?.label || '';

        if (useFlexibleRetestEntry) {
          const stageCheck = tradeDecision.shouldStageRetestConfirmation({
            candle,
            allCandles: intradayOnly,
            direction: proposedDirection,
            setupInfo,
            isFirstTradeOfDay: isFirst,
          });
          if (stageCheck.shouldStage) {
            if (retestStats) retestStats.armed = (retestStats.armed || 0) + 1;
            pendingWatch = tradeDecision.createPendingRetestWatch({
              direction: proposedDirection,
              timeframe: '1M',
              candle,
              allCandles: intradayOnly,
              setupInfo: { ...setupInfo, type: setupTypeVal },
              decision,
              isFirstTradeOfDay: isFirst,
              nowMs: candle.timestamp * 1000,
              extraContext: {
                predictiveSlDistance: predictiveAnalysis?.signal?.slDistance || null,
                predictiveSl: predictiveAnalysis?.signal?.sl || null,
              },
            });
            continue;
          }
          if (retestStats) retestStats.alreadyRetested = (retestStats.alreadyRetested || 0) + 1;
          openSimulatedTrade({
            direction: proposedDirection,
            setupTypeVal,
            reasonVal,
            confVal: decision.confidence,
            slAnchorVal: stageCheck.anchorExtreme ?? setupInfo?.slAnchor ?? marketStructureData?.swingPattern?.slAnchor ?? null,
            predictiveSlDist: predictiveAnalysis?.signal?.slDistance || null,
            predictiveSlVal: predictiveAnalysis?.signal?.sl || null,
            retestScenario: stageCheck.reason,
          });
        } else {
          openSimulatedTrade({
            direction: proposedDirection,
            setupTypeVal,
            reasonVal,
            confVal: decision.confidence,
            slAnchorVal: setupInfo?.slAnchor ?? marketStructureData?.swingPattern?.slAnchor ?? null,
            predictiveSlDist: predictiveAnalysis?.signal?.slDistance || null,
            predictiveSlVal: predictiveAnalysis?.signal?.sl || null,
          });
        }
      }
    }
  }

  return trades;
}

function summarizeReport(label, trades, retestStats = null) {
  const wins = trades.filter(t => t.netPoints > 0);
  const losses = trades.filter(t => t.netPoints <= 0);
  const net = trades.reduce((s, t) => s + t.netPoints, 0);
  const grossWin = wins.reduce((s, t) => s + t.netPoints, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPoints, 0));
  const pf = grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : 'INF';
  const winrate = trades.length ? ((wins.length / trades.length) * 100).toFixed(1) : '0.0';

  let peak = 0;
  let equity = 0;
  let maxDD = 0;
  for (const t of trades) {
    equity += t.netPoints;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDD) maxDD = dd;
  }

  const stoppedThenReversed = losses.filter(t => t.exitReason.includes('SL') && t.mfeAfterExit >= 4.0).length;

  console.log(`\n══════════════════════════════════════════════════════════════`);
  console.log(`📊 ${label}`);
  console.log(`══════════════════════════════════════════════════════════════`);
  console.log(`• Tổng lệnh: ${trades.length} (${wins.length}W / ${losses.length}L) | Winrate: ${winrate}%`);
  console.log(`• Tổng lãi/lỗ ròng (đã trừ ${FEE_PER_TRADE}đ phí/lệnh): ${net >= 0 ? '+' : ''}${net.toFixed(1)}đ (~${Math.round(net * 100000).toLocaleString('vi-VN')} VNĐ / 1 HĐ)`);
  console.log(`• Profit Factor: ${pf} | Max Drawdown: -${maxDD.toFixed(1)}đ`);
  console.log(`• Số lệnh bị quét SL xong giá quay đầu >= +4đ: ${stoppedThenReversed}`);

  const firstTrades = trades.filter(t => t.isFirstTradeOfDay);
  if (firstTrades.length > 0) {
    const fWins = firstTrades.filter(t => t.netPoints > 0).length;
    const fLosses = firstTrades.length - fWins;
    const fWr = ((fWins / firstTrades.length) * 100).toFixed(1);
    const fNet = firstTrades.reduce((s, t) => s + t.netPoints, 0);
    console.log(`• Lệnh đầu ngày (Trade #1): ${firstTrades.length} lệnh (${fWins}W/${fLosses}L, WR ${fWr}%) | Net: ${fNet >= 0 ? '+' : ''}${fNet.toFixed(1)}đ`);
  }

  if (retestStats && (retestStats.armed || retestStats.alreadyRetested)) {
    const scenA = retestStats.SCENARIO_A_IMMEDIATE_CONTINUATION || 0;
    const scenB = retestStats.SCENARIO_B_WEAK_PULLBACK_ROLLOVER || 0;
    const scenC = retestStats.SCENARIO_C_SECOND_PEAK_RETEST || 0;
    const scenD = retestStats.SCENARIO_D_TRAP_VETO || 0;
    const timeout = retestStats.WATCH_TIMEOUT_REASSESS || 0;
    console.log(`• Kiểm định 15s–2p: Canh ${retestStats.armed || 0} | Đã retest sẵn ${retestStats.alreadyRetested || 0} | Veto ≥90% ${scenD} | Timeout ${timeout}`);
    console.log(`  └ Kịch bản khớp: A-Tiếp diễn ${scenA} | B-Hồi yếu ${scenB} | C-Đỉnh/Đáy 2 (LH/HL) ${scenC}`);
  }

  const byDate = {};
  for (const t of trades) {
    if (!byDate[t.date]) byDate[t.date] = [];
    byDate[t.date].push(t);
  }
  console.log(`\n📅 Chi tiết theo từng phiên:`);
  for (const [d, list] of Object.entries(byDate)) {
    const dNet = list.reduce((s, t) => s + t.netPoints, 0);
    const dW = list.filter(t => t.netPoints > 0).length;
    console.log(`  ${d}: ${list.length} lệnh (${dW}W/${list.length - dW}L) | Net: ${dNet >= 0 ? '+' : ''}${dNet.toFixed(1)}đ`);
  }

  const bySetup = {};
  for (const t of trades) {
    if (!bySetup[t.setupType]) bySetup[t.setupType] = { n: 0, w: 0, net: 0 };
    bySetup[t.setupType].n++;
    if (t.netPoints > 0) bySetup[t.setupType].w++;
    bySetup[t.setupType].net += t.netPoints;
  }
  console.log(`\n🧩 Hiệu suất theo từng loại Setup:`);
  for (const [st, info] of Object.entries(bySetup).sort((a, b) => b[1].net - a[1].net)) {
    const wr = ((info.w / info.n) * 100).toFixed(0);
    console.log(`  ${st.padEnd(32)} | ${info.n} lệnh (${info.w}W/${info.n - info.w}L, WR ${wr}%) | Net: ${info.net >= 0 ? '+' : ''}${info.net.toFixed(1)}đ`);
  }
  const avgWin = wins.length ? (grossWin / wins.length).toFixed(2) : '0.00';
  const avgLoss = losses.length ? (grossLoss / losses.length).toFixed(2) : '0.00';
  const missedWins = losses.filter(t => t.maxProfitReached >= 4.0).length;
  console.log(`• Avg Win: +${avgWin}đ | Avg Loss: -${avgLoss}đ | Lệnh từng lãi >= +4đ nhưng kết thúc âm: ${missedWins}/${losses.length}`);

  const dates = Object.keys(byDate).sort();
  const focusDates = dates.slice(-2);
  if (focusDates.length) {
    console.log(`\n🔍 Chi tiết lệnh 2 phiên gần nhất (${focusDates.join(', ')}):`);
    for (const t of trades.filter(x => focusDates.includes(x.date))) {
      console.log(
        `  [${t.date} ${t.entryTime} -> ${t.exitTime}] ${t.side} @ ${t.entryPrice.toFixed(1)} (SL ${t.sl.toFixed(1)}, TP1 ${t.tp1.toFixed(1)}, TP2 ${t.tp2.toFixed(1)}) -> Exit ${t.exitPrice.toFixed(1)} | Net ${t.netPoints >= 0 ? '+' : ''}${t.netPoints.toFixed(1)}đ | ${t.setupType}${t.retestScenario ? ` [${t.retestScenario}]` : ''} (${t.confidence}%) | ${t.exitReason}${t.netPoints <= 0 && t.mfeAfterExit >= 4 ? ` [QUÉT XONG CHẠY +${t.mfeAfterExit}đ]` : ''}`
      );
    }
  }

  return { count: trades.length, winrate: Number(winrate), net: Number(net.toFixed(2)), pf, maxDD: Number(maxDD.toFixed(2)), stoppedThenReversed };
}

async function main() {
  console.log('⏳ Đang tải dữ liệu lịch sử VN30F1M (1m, 5m, 15m) và VN30 từ API chứng khoán VN...');
  const [raw1m, raw5m, raw15m, rawVn30_1m] = await Promise.all([
    fetchChartHistory('VN30F1M', '1', 16),
    fetchChartHistory('VN30F1M', '5', 22),
    fetchChartHistory('VN30F1M', '15', 30),
    fetchChartHistory('VN30', '1', 16).catch(() => null),
  ]);

  const bars1m = parseBars(raw1m);
  const bars5m = parseBars(raw5m);
  const bars15m = parseBars(raw15m);
  const barsVn30_1m = parseBars(rawVn30_1m);

  console.log(`✅ Đã tải: VN30F1M 1m=${bars1m.length} nến | 5m=${bars5m.length} nến | 15m=${bars15m.length} nến | VN30 1m=${barsVn30_1m.length} nến`);

  const byDate = new Map();
  for (const b of bars1m) {
    if (!byDate.has(b.date)) byDate.set(b.date, []);
    byDate.get(b.date).push(b);
  }

  const dates = Array.from(byDate.keys()).sort();
  console.log(`📆 Số phiên đầy đủ trong bộ dữ liệu: ${dates.length} (${dates[0]} -> ${dates[dates.length - 1]})`);

  const runVariant = (options) => {
    const allTrades = [];
    let history1m = [];
    for (const d of dates) {
      const dayBars = byDate.get(d);
      if (dayBars.length >= 60) {
        const res = simulateSession(d, dayBars, history1m, bars5m, bars15m, barsVn30_1m, options);
        allTrades.push(...res);
      }
      history1m = history1m.concat(dayBars);
    }
    return allTrades;
  };

  const baselineImmediate = runVariant({ allowCircuitBreaker: false, useStructuralCloseSL: false, useFlexibleRetestEntry: false });
  const baseSummary = summarizeReport('BASELINE IMMEDIATE ENTRY (Vào ngay không chờ hồi, Tick Intra-bar)', baselineImmediate);

  const retestIntraStats = {};
  const retestIntraResult = runVariant({ allowCircuitBreaker: false, useStructuralCloseSL: false, useFlexibleRetestEntry: true, retestStats: retestIntraStats });
  const retestSummary = summarizeReport('UPGRADED FLEXIBLE RETEST 15s–2p (Chờ hồi kiểm định + Đỉnh/Đáy 2, Tick Intra-bar)', retestIntraResult, retestIntraStats);

  const retestCloseStats = {};
  const retestCloseResult = runVariant({ allowCircuitBreaker: false, useStructuralCloseSL: true, structuralSLHardBuffer: 1.2, useFlexibleRetestEntry: true, retestStats: retestCloseStats });
  summarizeReport('UPGRADED FLEXIBLE RETEST 15s–2p + Đóng Nến SL Cấu Trúc', retestCloseResult, retestCloseStats);

  const deltaNet = Number((retestSummary.net - baseSummary.net).toFixed(2));
  console.log(`\n📈 SO SÁNH A/B (Retest 15s–2p vs Immediate): Net ${deltaNet >= 0 ? '+' : ''}${deltaNet}đ | Lệnh ${baseSummary.count} -> ${retestSummary.count}`);
}

main().catch(err => {
  console.error('❌ Backtest error:', err);
  process.exit(1);
});
