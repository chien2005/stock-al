// Daily observations only. These metrics do not imply forecast probabilities.
function dailyFeatures(bars, period = 14) {
  let atr = null, plus = null, minus = null, adx = null;
  let trSum = 0, posSum = 0, negSum = 0, dxSum = 0, dxCount = 0;
  const valid = b => [b.open,b.high,b.low,b.close].every(Number.isFinite) &&
    b.low > 0 && b.low <= Math.min(b.open,b.close) && b.high >= Math.max(b.open,b.close);
  if (!bars.every(valid)) return { atr:null, adx:null, trap:null };
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i], p = bars[i-1];
    const tr = Math.max(b.high-b.low,Math.abs(b.high-p.close),Math.abs(b.low-p.close));
    const up = b.high-p.high, down = p.low-b.low;
    const pos = up > down && up > 0 ? up : 0, neg = down > up && down > 0 ? down : 0;
    if (i <= period) {
      trSum += tr; posSum += pos; negSum += neg;
      if (i < period) continue;
      atr = trSum/period; plus = posSum/period; minus = negSum/period;
    } else {
      atr += (tr-atr)/period; plus += (pos-plus)/period; minus += (neg-minus)/period;
    }
    const dx = plus+minus ? 100*Math.abs(plus-minus)/(plus+minus) : 0;
    dxSum += dx; dxCount++;
    if (dxCount === period) adx = dxSum/period;
    if (dxCount > period) adx += (dx-adx)/period;
  }
  const prior = bars.slice(-21,-1), last = bars.at(-1);
  let trap = null;
  if (prior.length === 20) {
    const top = Math.max(...prior.map(b=>b.high)), bottom = Math.min(...prior.map(b=>b.low));
    const upper = last.high > top && last.close < top, lower = last.low < bottom && last.close > bottom;
    trap = upper && lower ? 'Hai biên đều bị xuyên rồi thu hồi' : upper ? 'Vượt đỉnh 20 nến rồi đóng lại dưới đỉnh' :
      lower ? 'Thủng đáy 20 nến rồi đóng lại trên đáy' : null;
  }
  return {atr,adx,trap};
}
function firstTouch(bars, low, high) {
  if (!(Number.isFinite(low) && Number.isFinite(high) && low < high)) throw Error('Invalid zones');
  for (const b of bars) {
    if (![b.low,b.high].every(Number.isFinite) || b.low > b.high) return 'UNKNOWN';
    const down = b.low <= low, up = b.high >= high;
    if (up && down) return 'AMBIGUOUS';
    if (up || down) return up ? 'UPPER_FIRST' : 'LOWER_FIRST';
  }
  return bars.length ? 'NEITHER' : 'UNKNOWN';
}
function riskGuard({ side, entry, stop, target, costs, minRR, validated }) {
  if (!['LONG','SHORT'].includes(side) || ![entry,stop,target,costs,minRR].every(Number.isFinite) ||
      costs < 0 || minRR <= 0) return {allowed:false, reason:'MISSING_INPUT'};
  const sign = side === 'LONG' ? 1 : -1;
  const risk = sign*(entry-stop), reward = sign*(target-entry);
  if (risk <= 0 || reward <= costs) return {allowed:false,reason:'INVALID_LEVELS'};
  const rr = (reward-costs)/(risk+costs);
  return {rr,allowed:validated === true && rr >= minRR,reason:!validated ? 'UNVALIDATED' : rr < minRR ? 'LOW_RR' : 'PASS'};
}
module.exports = { dailyFeatures, firstTouch, riskGuard };
