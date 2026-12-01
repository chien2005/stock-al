const {isTradingDay} = require('../../stock_hunter/core/calendar');
const {dailyFeatures} = require('./analysis');
const local = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Ho_Chi_Minh'});
// Accept only bars with explicit end timestamps. Provider t alone may label the open.
function closedCandles(records,{contractId,cutoff,tf}) {
  const byEnd = new Map();
  for (const row of records) {
    const end = Date.parse(row.end);
    if (row.contractId !== contractId || row.tf !== tf || !Number.isFinite(end) || end > cutoff ||
        row.final !== true || !isTradingDay(local.format(end))) continue;
    if (![row.open,row.high,row.low,row.close,row.volume].every(Number.isFinite) || row.low <= 0 ||
        row.low > Math.min(row.open,row.close) || row.high < Math.max(row.open,row.close) || row.volume < 0) continue;
    if (byEnd.has(end) && ['open','high','low','close','volume'].some(k=>row[k]!==byEnd.get(end)[k])) throw Error('Conflicting bar');
    byEnd.set(end,row);
  }
  return [...byEnd.keys()].sort((a,b)=>a-b).map(k=>byEnd.get(k));
}
function clusterLevels(levels,{tick,atr,toleranceATR=0.25}) {
  if (![tick,atr,toleranceATR].every(v=>Number.isFinite(v)&&v>0)) return [];
  const tolerance=Math.max(2*tick,toleranceATR*atr);
  const zones=[];
  for(const level of levels.filter(l=>Number.isFinite(l.price)).sort((a,b)=>a.price-b.price)) {
    let zone=zones.at(-1);
    if (!zone || level.price-zone.lower > 2*tolerance || level.price-zone.center > tolerance) {
      zone={lower:level.price,upper:level.price,center:level.price,sources:[],groups:[]};
      zones.push(zone);
    }
    zone.upper=level.price;
    zone.center=(zone.lower+zone.upper)/2;
    zone.sources.push(level);
    if (!zone.groups.includes(level.group)) zone.groups.push(level.group);
  }
  return zones;
}
function sessionVWAP(bars,date) {
  const observed=bars.filter(b=>local.format(Date.parse(b.end))===date);
  const volume=observed.reduce((sum,b)=>sum+b.volume,0);
  return volume>0 ? observed.reduce((sum,b)=>sum+(b.high+b.low+b.close)*b.volume/3,0)/volume : null;
}
module.exports={closedCandles,clusterLevels,sessionVWAP};
