// Offline rolling-origin replay. Freeze each decision before revealing the next session.
const fs=require('node:fs'),path=require('node:path');
const {readHistory,bar,quantile,samples,makePlan}=require('../src/derivatives/eod/playbookV12');
const {computeTrendIndicators}=require('../src/derivatives/eveningPlanEngine');
const {addTradingDays}=require('../src/stock_hunter/core/calendar');
const root=process.env.EOD_V12_DIR||path.resolve(__dirname,'../data/eod-v12');
const mean=xs=>xs.length?xs.reduce((a,b)=>a+b,0)/xs.length:null;
function firstHit(rows,lower,upper) {
  if(!lower||!upper)return 'NO_ZONES';
  for(const [,hi,lo] of rows) {
    const up=hi>=upper.lo, down=lo<=lower.hi;
    if(up&&down)return 'AMBIGUOUS';
    if(up||down)return up?'UP':'DOWN';
  }
  return 'NEITHER';
}
function paper(bars,p) {
  if(!p.initial||!p.target||!p.invalidation||!p.bias)return null;
  const side=p.bias, edge=side>0?p.initial.hi:p.initial.lo;
  const target=side>0?p.target.lo:p.target.hi, stop=side>0?p.invalidation.lo:p.invalidation.hi;
  let broken=false,confirmed=false,entry=null;
  for(const [ts,o,h,l,c] of bars){
    if(entry===null && confirmed){
      if(side*(o-stop)<=0||side*(target-o)<=0)return null;
      entry=o;
    }
    if(entry!==null){
      const adverse=side>0?l:h, favorable=side>0?h:l;
      if(side*(adverse-stop)<=0)return side*((side*(o-stop)<0?o:stop)-entry);
      if(side*(favorable-target)>=0)return side*(target-entry);
    }else{
      if(side*((side>0?h:l)-target)>=0)return null;
      confirmed=broken && l<=edge && h>=edge && side*(c-edge)>0;
      broken=side*(c-edge)>0;
    }
  }
  return entry===null?null:side*(bars.at(-1)[4]-entry);
}
function study(history) {
  const pairs=samples(history),mapped=history.filter(d=>d.isin),stats={};
  for(const k of [20,60,120,250]) {
    const rows=mapped.slice(-k), ranges=rows.map(r=>r.daily[2]-r.daily[3]);
    stats[k]={n:ranges.length,quantiles:[.25,.5,.75,.8,.9,.95].map(p=>quantile(ranges,p)),
      bins:[0,5,10,20,30,40].map((lo,i)=>ranges.filter(x=>(i===0?x>=lo:x>lo)&&x<=([5,10,20,30,40,Infinity][i])).length)};
  }
  const distribution=key=>{const v=pairs.map(p=>p[key]).filter(Number.isFinite);return {n:v.length,median:quantile(v,.5),positive:v.filter(x=>x>0).length,negative:v.filter(x=>x<0).length};};
  const blockStats={};
  for(const [name,start,end] of [['0900-0930',540,570],['0930-1000',570,600],['1000-1130',600,690],['1300-1430',780,870]]) {
    const ranges=mapped.filter(d=>d.valid).flatMap(d=>{
      const rows=d.intraday.filter(r=>r[0]>=start&&r[0]<end);
      return rows.length===end-start?[Math.max(...rows.map(r=>r[1]))-Math.min(...rows.map(r=>r[2]))]:[];
    });
    blockStats[name]={n:ranges.length,median:quantile(ranges,.5),q90:quantile(ranges,.9)};
  }
  const eventCounts={eligible:0,continued:0,reversed:0,flat:0,testedPreviousHigh:0,testedPreviousLow:0,failedHighAtClose:0,reclaimedLowAtClose:0};
  for(let i=1;i<history.length;i++){
    const a=history[i-1],b=history[i];
    if(!a.isin || a.isin!==b.isin || addTradingDays(a.date,1)!==b.date)continue;
    const prev=Math.sign(a.daily[4]-a.daily[1]),change=Math.sign(b.daily[4]-a.daily[4]);
    if(!prev)continue;
    eventCounts.eligible++;
    if(!change)eventCounts.flat++; else if(change===prev)eventCounts.continued++;else eventCounts.reversed++;
    if(b.daily[2]>=a.daily[2]){eventCounts.testedPreviousHigh++;if(b.daily[4]<a.daily[2])eventCounts.failedHighAtClose++;}
    if(b.daily[3]<=a.daily[3]){eventCounts.testedPreviousLow++;if(b.daily[4]>a.daily[3])eventCounts.reclaimedLowAtClose++;}
  }
  const results=[],exclusions={}; const exclude=k=>exclusions[k]=(exclusions[k]||0)+1;
  const threshold=mapped[Math.floor(mapped.length*.6)]?.date;
  for(let i=1;i<history.length;i++){
    const r=history[i-1],next=history[i];
    if(!threshold||r.date<threshold)continue;
    if(!r.isin||r.isin!==next.isin||addTradingDays(r.date,1)!==next.date){exclude('unmapped_roll_or_gap');continue;}
    if(!r.valid||!next.valid){exclude('incomplete_minutes');continue;}
    const training=history.slice(0,i),bars=training.map(r=>({...bar(r.daily),date:r.date}));
    const s={status:'PROVISIONAL',sessionDate:r.date,nextSessionDate:next.date,contractId:r.isin.slice(2,-1),bars,close:bars.at(-1),snapshotId:'retrospective-'+r.date};
    const past=pairs.filter(x=>x.date<=r.date);
    const p=makePlan(s,training,computeTrendIndicators,past);
    if(p.status==='BLOCKED'){exclude('blocked');continue;}
    const sign=Math.sign(next.daily[4]-r.daily[4]),range=next.daily[2]-next.daily[3],h=p.heads.range;
    const first=next.daily[1]>=p.zones.upper[0]?.lo || next.daily[1]<=p.zones.lower[0]?.hi?'GAP_THROUGH':firstHit(next.intraday,p.zones.lower[0],p.zones.upper[0]);
    const pastClose=past.slice(-120).map(x=>Math.sign(x.close));
    const majority=pastClose.filter(x=>x>0).length>=pastClose.filter(x=>x<0).length?1:-1;
    const minutes=next.frames['1'] || [];
    const index=require('../src/derivatives/eod/minuteEntry').minuteEntry(minutes,next.frames['5'],p);
    results.push({minuteEntryTs:index===null?null:minutes[index][0],date:next.date,bias:p.bias,realized:sign,majority,first,range,rangeEstimate:h.median,inside:h.n>=20?range>=h.q25&&range<=h.q75:null,
      paperGross:first==='GAP_THROUGH'?null:paper(next.frames['5'],p)});
  }
  const pct=fn=>mean(results.map(r=>Number(fn(r))));
  const minuteSignals=results.filter(r=>r.minuteEntryTs!==null).length;
  const returns=results.map(r=>r.paperGross).filter(Number.isFinite);
  const touch=results.filter(r=>r.first==='UP'||r.first==='DOWN');
  return {stats,eventCounts,sessionBlocks:blockStats,observed:Object.fromEntries(['open','early30','early60','upper','lower','close'].map(k=>[k,distribution(k)])),
    replay:{threshold,minuteSignals,n:results.length,exclusions,ruleAccuracy:pct(r=>r.bias===r.realized),majorityAccuracy:pct(r=>r.majority===r.realized),
    noChangeAccuracy:pct(r=>r.realized===0),firstTouchN:touch.length,firstTouchAccuracy:mean(touch.map(r=>Number(r.first===(r.bias>0?'UP':r.bias<0?'DOWN':'NONE')))),
    rangeMAE:mean(results.filter(r=>r.rangeEstimate!==null).map(r=>Math.abs(r.range-r.rangeEstimate))),
    intervalCoverage:mean(results.filter(r=>r.inside!==null).map(r=>Number(r.inside))),paperTrades:returns.length,meanGrossPoints:mean(returns),netExpectancy:null},results};
}
if(require.main===module) {
  if(process.argv.includes('--help'))console.log('node scripts/v12-study.js · use EOD_V12_DIR to select archive');
  else{const out=study(readHistory(root).VN30F1M||[]);fs.writeFileSync(path.join(root,'study.json'),JSON.stringify(out,null,2));console.log(JSON.stringify({...out,results:undefined}));}
}
module.exports={study,paper,firstHit};
