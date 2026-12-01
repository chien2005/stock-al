const {addTradingDays} = require('../../stock_hunter/core/calendar');
function positionLedger(records,{contractId,group,asOf,anchor}) {
  const byDay = new Map();
  for (const r of records) {
    if (r.contractId !== contractId || r.group !== group || r.scope !== 'CONTRACT' ||
        r.date > asOf || r.status !== 'VERIFIED' || !Number.isSafeInteger(r.revision) ||
        !Number.isSafeInteger(r.buy) || !Number.isSafeInteger(r.sell) || Math.min(r.buy,r.sell)<0) continue;
    const prior = byDay.get(r.date);
    if (prior && r.revision === prior.revision && (r.buy !== prior.buy || r.sell !== prior.sell)) throw Error('Ledger conflict');
    if (!prior || r.revision > prior.revision) byDay.set(r.date,r);
  }
  const anchored = anchor?.status === 'VERIFIED' && anchor.contractId === contractId && anchor.group === group &&
    anchor.scope === 'CONTRACT' && Number.isSafeInteger(anchor.position) && anchor.date <= asOf;
  let position = anchored ? anchor.position : null, previous = anchored ? anchor.date : null;
  return [...byDay.keys()].sort().filter(date => !anchored || date > anchor.date).map(date => {
    const r = byDay.get(date), net = r.buy-r.sell;
    if (previous && addTradingDays(previous,1) !== date) position = null;
    if (position !== null) position += net + (r.adjustment ?? 0);
    if (!Number.isSafeInteger(position) || (Number.isFinite(r.oi) && Math.abs(position)>r.oi)) position = null;
    previous = date;
    return {date,contractId,group,net,absoluteNetPosition:position};
  });
}
module.exports = {positionLedger};
