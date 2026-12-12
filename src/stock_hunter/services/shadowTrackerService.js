/**
 * AI STOCK HUNTER V3.0 - Shadow Paper Auto-Tracker
 * Tự động theo dõi ngầm các tín hiệu BUY_ZONE mà bot phát ra (không động vào Ledger thật)
 * để đo Winrate, Expectancy, MFE/MAE thực tế theo đúng chu kỳ khóa T+2.
 */

const fs = require('fs');
const path = require('path');
const { toVnComponents, calculateSettlementDate, countTradingSessionsBetween } = require('../core/calendar');
const { calculateNetPnL } = require('../engines/riskEngine');

const DATA_DIR = path.join(__dirname, '..', '..', '..', 'data');
const SHADOW_FILE = path.join(DATA_DIR, 'sh_shadow_trades.json');

class ShadowTrackerService {
  constructor(filePath = SHADOW_FILE) {
    this.filePath = filePath;
    this.state = this.load();
  }

  load() {
    try {
      if (this.filePath && fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && Array.isArray(parsed.open) && Array.isArray(parsed.closed)) {
          return parsed;
        }
      }
    } catch (e) { /* fallback */ }
    return { schemaVersion: '3.0', updatedAt: null, open: [], closed: [] };
  }

  save() {
    if (!this.filePath) return;
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      this.state.updatedAt = new Date().toISOString();
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (e) { /* ignore */ }
  }

  recordBuySignals(buySignals = [], marketRegime = null, asOf = new Date()) {
    const todayStr = toVnComponents(asOf).dateStr;
    let changed = false;

    for (const sig of buySignals || []) {
      if (!sig || !sig.tradePlan?.valid || sig.action !== 'BUY_ZONE') continue;
      const alreadyOpen = this.state.open.some(t => t.symbol === sig.symbol);
      const alreadyToday = this.state.closed.some(t => t.symbol === sig.symbol && t.entryDate === todayStr);
      if (alreadyOpen || alreadyToday) continue;

      this.state.open.push({
        id: `SHD_${sig.symbol}_${todayStr}`,
        symbol: sig.symbol,
        strategyId: sig.strategyId,
        qualityTier: sig.qualityTier || 'TIER_A',
        regime: marketRegime?.regime || 'UNKNOWN',
        score: sig.score,
        entryDate: todayStr,
        settleDate: calculateSettlementDate(todayStr),
        entryPriceVnd: sig.priceVnd,
        stopVnd: sig.tradePlan.stopVnd,
        tpRef1: sig.tradePlan.tpRef1,
        qty: sig.recommendedQty || 100,
        highPriceVnd: sig.priceVnd,
        lowPriceVnd: sig.priceVnd,
        mfePct: 0,
        maePct: 0,
        stopBreached: false,
      });
      changed = true;
    }

    if (changed) this.save();
  }

  updateOpenTrades(quotesBySymbol = new Map(), asOf = new Date()) {
    if (this.state.open.length === 0) return;
    const vn = toVnComponents(asOf);
    const remaining = [];
    let changed = false;

    for (const t of this.state.open) {
      const q = quotesBySymbol instanceof Map ? quotesBySymbol.get(t.symbol) : quotesBySymbol[t.symbol];
      if (!q || q.quality !== 'VALID' || !q.priceVnd) {
        remaining.push(t);
        continue;
      }

      const price = q.priceVnd;
      t.highPriceVnd = Math.max(t.highPriceVnd || price, price);
      t.lowPriceVnd = Math.min(t.lowPriceVnd || price, price);
      t.mfePct = parseFloat((((t.highPriceVnd - t.entryPriceVnd) / t.entryPriceVnd) * 100).toFixed(2));
      t.maePct = parseFloat((((t.lowPriceVnd - t.entryPriceVnd) / t.entryPriceVnd) * 100).toFixed(2));
      if (price <= t.stopVnd) t.stopBreached = true;
      changed = true;

      const settled = vn.dateStr > t.settleDate || (vn.dateStr === t.settleDate && vn.hhmm >= 1300);
      const sessionsHeld = countTradingSessionsBetween(t.entryDate, vn.dateStr);

      let closeReason = null;
      if (settled && t.stopBreached) closeReason = 'SHADOW_SL';
      else if (settled && t.tpRef1 && price >= t.tpRef1) closeReason = 'SHADOW_TP1';
      else if (settled && sessionsHeld >= 15) closeReason = 'SHADOW_TIME_15P';

      if (closeReason) {
        const pnl = calculateNetPnL({ buyPriceVnd: t.entryPriceVnd, sellPriceVnd: price, qty: t.qty });
        this.state.closed.unshift({
          ...t,
          exitDate: vn.dateStr,
          exitPriceVnd: price,
          sessionsHeld,
          closeReason,
          netPnlVnd: pnl.netPnlVnd,
          netPnlPct: pnl.netPnlPct,
        });
        if (this.state.closed.length > 200) this.state.closed = this.state.closed.slice(0, 200);
      } else {
        remaining.push(t);
      }
    }

    this.state.open = remaining;
    if (changed) this.save();
  }

  getSummary() {
    const closed = this.state.closed || [];
    const total = closed.length;
    const wins = closed.filter(t => t.netPnlVnd > 0);
    const losses = closed.filter(t => t.netPnlVnd <= 0);
    const grossWin = wins.reduce((s, t) => s + t.netPnlVnd, 0);
    const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnlVnd, 0));
    return {
      openCount: this.state.open.length,
      closedCount: total,
      winratePct: total > 0 ? parseFloat(((wins.length / total) * 100).toFixed(1)) : 0,
      profitFactor: grossLoss > 0 ? parseFloat((grossWin / grossLoss).toFixed(2)) : (grossWin > 0 ? 99 : null),
      avgNetPct: total > 0 ? parseFloat((closed.reduce((s, t) => s + t.netPnlPct, 0) / total).toFixed(2)) : 0,
    };
  }
}

module.exports = { ShadowTrackerService };
