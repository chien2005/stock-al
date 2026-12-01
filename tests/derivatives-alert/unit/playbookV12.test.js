const test=require('node:test'), assert=require('node:assert/strict');
const {zones,makePlan,quantile}=require('../../../src/derivatives/eod/playbookV12');
const {firstHit,paper}=require('../../../scripts/v12-study');
const {computeTrendIndicators}=require('../../../src/derivatives/eveningPlanEngine');
test('separate reachable nearby levels from remote levels and decision zones',()=>{
  const z=zones(100,[99,100,100.1,105,180].map(p=>({p,source:'test'})),.2,10,8);
  assert.equal(z.upper.length,1);assert.equal(z.upper[0].lo,105);assert.equal(z.decision.lo,100);
  assert.equal(quantile([],0.75),null);
});
test('conflict and contract mismatch block daily fallback; provisional day has a rule direction',()=>{
  const close={date:'2026-11-27',open:98,close:100,low:95,high:101,volume:200};
  const s={close,bars:[close],sessionDate:close.date,status:'PROVISIONAL',contractId:'X',snapshotId:'fixture'};
  assert.equal(makePlan(s,[],computeTrendIndicators).bias,1);
  assert.equal(makePlan({...s,status:'CONFLICT'},[],computeTrendIndicators).status,'BLOCKED');
  assert.equal(makePlan(s,[{date:close.date,daily:[0,98,101,95,99,200]}],computeTrendIndicators).status,'BLOCKED');
});
test('ambiguous first touch; do not chase target hit before retest',()=>{
  const p={initial:{hi:102,lo:102},target:{hi:105,lo:105},invalidation:{lo:98},bias:1};
  assert.equal(firstHit([[540,106,97,100]],{hi:98},{lo:105}),'AMBIGUOUS');
  assert.equal(paper([[0,103,106,102,105]],p),null);
});
