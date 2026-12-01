const test = require('node:test'), assert = require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const {snapshotStore}=require('../../../src/derivatives/eod/snapshotStore');
const {fromObservations}=require('../../../src/derivatives/eod/context');
const {firstTouch,riskGuard,dailyFeatures}=require('../../../src/derivatives/eod/analysis');
const {positionLedger}=require('../../../src/derivatives/eod/ledger');
const fixture=name=>require('../../../fixtures/eod/'+name+'.json');
test('conflicting reports block prices and participant flow; missing and observed zero stay distinct',()=>{
  const conflict=fromObservations(fixture('conflict-2711'));
  assert.equal(conflict.status,'CONFLICT');
  assert.equal(conflict.close.close,undefined);
  assert.equal(conflict.flow,null);
  assert.equal(fromObservations(fixture('clean')).flow.openInterest,0);
  assert.equal(fromObservations(fixture('missing')).status,'MISSING');
});
test('atomic revisions, restart read and optimistic correction',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'eod-store-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const store=snapshotStore(dir), date='2026-11-27', a=store.commit(date,{close:12});
  assert.equal(snapshotStore(dir).commit(date,{close:13}).snapshotId,a.snapshotId);
  const b=store.commit(date,{close:13},{parent:a.snapshotId});
  assert.equal(b.revision,2);
  assert.equal(store.read(date,1).payload.close,12);
  assert.throws(()=>store.commit(date,{close:14},{parent:a.snapshotId}));
});
test('Wilder TR includes gap, flat ADX finite, ambiguous first touch and invalid RR',()=>{
  const bar={open:10,high:10,low:10,close:10};
  const series=Array(30).fill(bar);
  assert.equal(dailyFeatures(series).adx,0);
  assert.equal(dailyFeatures([...series,{open:24,high:24,low:24,close:24}]).atr,1);
  assert.equal(firstTouch([{low:9,high:13}],10,12),'AMBIGUOUS');
  assert.equal(riskGuard({side:'LONG',entry:100,stop:101,target:110,costs:1,minRR:1,validated:true}).allowed,false);
});
test('contract ledger replays corrections and loses absolute position across missing sessions',()=>{
  const base={contractId:'X',scope:'CONTRACT',group:'foreign',status:'VERIFIED'};
  const options={...base,asOf:'2026-11-27',anchor:{...base,date:'2026-11-23',position:10}};
  const record={...base,date:'2026-11-25',buy:2,sell:1,revision:1};
  const rows=positionLedger([record,{...record,buy:4,revision:2},{...record,date:'2026-11-27'}],options);
  assert.deepEqual(rows.map(r=>r.absoluteNetPosition),[13,null]);
});
test('concurrent Telegram delivery runs transport once per slot and snapshot',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'eod-send-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const {deliverOnce}=require('../../../src/derivatives/eod/delivery');
  let calls=0;
  const send=async()=>{calls++; return true;};
  await Promise.all([deliverOnce(dir,'1935','abc','mock',send),deliverOnce(dir,'1935','abc','mock',send)]);
  assert.equal(await deliverOnce(dir,'1935','abc','mock',send),true);
  assert.equal(calls,1);
});
test('archive bars reject future candles, zones never chain beyond their configured width',()=>{
  const {closedCandles,clusterLevels}=require('../../../src/derivatives/eod/timeframes');
  const cutoff=Date.parse('2026-11-27T12:35:00Z');
  const valid={contractId:'X',tf:'15m',end:'2026-11-27T07:00:00Z',final:true,open:2,high:3,low:1,close:2,volume:0};
  assert.equal(closedCandles([valid,{...valid,end:'2026-11-30T07:00:00Z'}],{contractId:'X',cutoff,tf:'15m'}).length,1);
  assert.ok(clusterLevels([1,1.2,1.4,1.6].map(price=>({price,group:'same'})),{tick:0.1,atr:0.8}).every(z=>z.upper-z.lower<=0.4 && z.groups.length===1));
});
test('evaluation rejects future data; train/validation/calibration/test replay stays offline',()=>{
  const {walkForward}=require('../../../src/derivatives/eod/evaluation');
  const day=86400000, start=Date.UTC(2025,0,1), iso=t=>new Date(t).toISOString();
  const rows=Array.from({length:20},(_,i)=>({sessionDate:iso(start+i*day).slice(0,10),contractId:'TEST',
    label:['DOWN','FLAT','UP'][i%3],cutoff:iso(start+i*day),availableAt:iso(start+i*day),
    labelEnd:iso(start+i*day+1000),features:[i%3]}));
  assert.equal(walkForward([]).status,'INSUFFICIENT_DATA');
  const result=walkForward(rows,{trainSize:8,validationSize:3,calibrationSize:3,testSize:3});
  assert.equal(result.logistic.n,6);
  assert.equal(result.baseline.n,result.logistic.n);
  assert.throws(()=>walkForward([{...rows[0],availableAt:rows[1].cutoff}]));
});
