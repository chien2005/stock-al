const { reconcile } = require('./reconciliation');
const { addTradingDays } = require('../../stock_hunter/core/calendar');

// Pure adapter for dated, same-scope observations (including offline replay).
function fromObservations({date,contractId,scope,observations,bars=[],chartCode='VN30F1M'}) {
  const result = reconcile(observations,{date,contractId,scope});
  const f = result.fields;
  const bar = bars.find(b=>b.date===date);
  if (bar && Number.isFinite(f.close) && bar.close !== f.close) result.conflicts.push('bar.close');
  const status = result.conflicts.length ? 'CONFLICT' : f.close > 0 && contractId ? result.status : 'MISSING';
  const usable = status === 'PROVISIONAL';
  const flow = usable && Number.isSafeInteger(f.foreignBuy) && Number.isSafeInteger(f.foreignSell)
    ? {symbol:contractId,buy:f.foreignBuy,sell:f.foreignSell,net:f.foreignBuy-f.foreignSell,openInterest:f.oi,oiChange:null} : null;
  return {proprietary:{buy:f.proprietaryBuy,sell:f.proprietarySell},sessionDate:date,nextSessionDate:addTradingDays(date,1),contractId,chartCode,status,
    close:usable ? {...bar,date,close:f.close,volume:f.volume} : {date},
    bars:bars.filter(b=>b.date<=date),flow,reconciliation:result,observations,stale:!usable};
}
module.exports = {fromObservations};
