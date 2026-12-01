const test=require('node:test'),assert=require('node:assert/strict');
const {readHistory,makePlan,bar}=require('../../../src/derivatives/eod/playbookV12');
const {computeTrendIndicators}=require('../../../src/derivatives/eveningPlanEngine');
const {formatClosingOIReport}=require('../../../src/derivatives/oiTracker');
const {renderPlaybook}=require('../../../src/derivatives/eod/renderPlaybook');
const {addTradingDays}=require('../../../src/stock_hunter/core/calendar');
const history=readHistory().VN30F1M || [];
test('real archive replay: future rows cannot influence zones, ID, heads or the shared close', {skip:!history.length},()=>{
  const i=history.findIndex((r,i)=>i>210 && r.valid && r.isin);
  assert.ok(i>=0);
  const r=history[i],bars=history.slice(0,i+1).map(x=>({...bar(x.daily),date:x.date}));
  const s={sessionDate:r.date,nextSessionDate:addTradingDays(r.date,1),status:'PROVISIONAL',snapshotId:'test-shared',
    contractId:r.isin.slice(2,-1),chartCode:'VN30F1M',bars,close:bars.at(-1)};
  const p=makePlan(s,history,computeTrendIndicators), isolated=makePlan(s,history.slice(0,i+1),computeTrendIndicators);
  assert.deepEqual(p,isolated);assert.equal(p.probability,null);
  for(const msg of [formatClosingOIReport(s),renderPlaybook(s,p)]) {
    assert.ok(msg.includes('test-shared'));assert.ok(msg.length<4096);assert.doesNotMatch(msg,/NaN|Infinity/);
  }
});
test('verified exchange closure skips 24 November',()=>assert.equal(addTradingDays('2026-11-23',1),'2026-11-25'));
