const fs = require('node:fs');
const path = require('node:path');
const {gunzipSync} = require('node:zlib');
const {hash} = require('./snapshotStore');
const {dailyFeatures} = require('./analysis');
const {number,signed} = require('../closingSession');
const {addTradingDays} = require('../../stock_hunter/core/calendar');

function readHistory(root=process.env.EOD_V12_DIR || path.resolve(__dirname,'../../../data/eod-v12')) {
  const file=path.join(root,'history.json.gz');
  if (!fs.existsSync(file)) return {};
  return JSON.parse(gunzipSync(fs.readFileSync(file)));
}
function quantile(values,p) {
  const sorted=values.filter(Number.isFinite).sort((a,b)=>a-b);
  if (!sorted.length) return null;
  const i=(sorted.length-1)*p, lo=Math.floor(i);
  return sorted[lo]+(sorted[Math.ceil(i)]-sorted[lo])*(i-lo);
}
const bar = ([ts,open,high,low,close,volume])=>({ts,open,high,low,close,volume});
function samples(history) {
  const out=[];
  for(let i=1;i<history.length;i++) {
    const a=history[i-1], b=history[i];
    if (!a.isin || a.isin!==b.isin || addTradingDays(a.date,1)!==b.date) continue;
    const [,o,h,l,c]=b.daily, prev=a.daily[4];
    out.push({date:b.date,open:o-prev,early30:b.early['30'],early60:b.early['60'],range:h-l,
      upper:Math.max(0,h-prev),lower:Math.max(0,prev-l),close:c-prev,
      priorSign:Math.sign(a.daily[4]-a.daily[1])});
  }
  return out;
}
function pivots(bs) {
  const points=[];
  for(let i=2;i<bs.length-2;i++) {
    const x=bs[i], peers=[bs[i-2],bs[i-1],bs[i+1],bs[i+2]];
    if(peers.every(b=>b.high<x.high)) points.push({p:x.high,side:1});
    if(peers.every(b=>b.low>x.low)) points.push({p:x.low,side:-1});
  }
  return points;
}
function frame(bs,indicators) {
  return {...indicators(bs),...dailyFeatures(bs),n:bs.length,last:bs.at(-1)?.close};
}
function zones(close,levels,tol,upper,lower) {
  const groups=[];
  for(const x of levels.filter(x=>Number.isFinite(x.p)).sort((a,b)=>a.p-b.p)) {
    let z=groups.at(-1);
    if(!z || x.p-z.lo>tol) {z={lo:x.p,hi:x.p,sources:[]}; groups.push(z);}
    z.hi=x.p;
    if(!z.sources.includes(x.source)) z.sources.push(x.source);
  }
  const main=(up,cap)=>groups.filter(z=>up ? z.lo>close && z.lo-close<=cap : z.hi<close && close-z.hi<=cap)
    .sort((a,b)=>up?a.lo-b.lo:b.hi-a.hi).slice(0,2);
  return {upper:main(true,upper),lower:main(false,lower),decision:groups.find(z=>z.lo<=close && close<=z.hi)};
}
function makePlan(session,history,indicators,knownSamples) {
  const date=session.sessionDate,close=session.close.close;
  const records=history.filter(r=>r.date<=date);
  const current=records.at(-1), daily=session.close;
  const plan={version:'12.0',snapshotId:session.snapshotId,sourceSessionDate:date,targetSessionDate:session.nextSessionDate,
    contractId:session.contractId,status:'BLOCKED',reason:null,probability:null,execution:'WATCH_ONLY'};
  if(!['VERIFIED','PROVISIONAL'].includes(session.status)||session.stale||!session.contractId||!(close>0)) {
    plan.reason='Thiếu giá hoặc mã đã đối soát';return plan;
  }
  const matching=current?.date===date && Math.abs(current.daily[4]-close)<0.051;
  const officialPrice = current && Object.entries(current.officialCloses||{}).find(([isin])=>isin.slice(2,-1)===session.contractId)?.[1];
  if(current?.date===date && ((Number.isFinite(officialPrice) && Math.abs(officialPrice-close)>0.05) || !matching || (current.isin && current.isin.slice(2,-1)!==session.contractId))) {
    plan.reason='Kho lịch sử khác giá hoặc mã của snapshot';return plan;
  }
  const identified=matching && current.isin?.slice(2,-1)===session.contractId;
  const group=[];
  if(identified && current.valid) {
    for(let i=records.length-1;i>=0;i--) {
      const r=records[i];
      if(r.isin!==current.isin || !r.valid || (group.length && addTradingDays(r.date,1)!==group[0].date)) break;
      group.unshift(r);
    }
  }
  const past=(knownSamples || samples(records)).filter(x=>x.date<=date).slice(-120);
  const same=past.filter(x=>x.priorSign===Math.sign(close-daily.open));
  const pool=same.length>=30?same:past;
  const heads={};
  for(const key of ['open','early30','early60','range','upper','lower','close']) {
    const values=pool.map(x=>x[key]).filter(Number.isFinite);
    heads[key]={n:values.length,median:values.length>=20?quantile(values,.5):null,
      q25:values.length>=20?quantile(values,.25):null,q75:values.length>=20?quantile(values,.75):null,
      q90:values.length>=20?quantile(values,.9):null};
  }
  const frames={},levels=[],push=(p,source)=>{if(Number.isFinite(p))levels.push({p,source});};
  push(daily.high,'đỉnh phiên');push(daily.low,'đáy phiên');
  if(Number.isFinite(daily.high)&&Number.isFinite(daily.low)) {
    const mid=(daily.high+daily.low+close)/3;
    push(mid,'trục phiên');push(2*mid-daily.low,'cản trục ngày');push(2*mid-daily.high,'đỡ trục ngày');
  }
  for(const tf of ['5','15','60']) {
    const bs=group.flatMap(r=>r.frames[tf]).slice(-300).map(bar);
    const f=frame(bs,indicators);frames[tf]=f;
    for(const n of [20,50,200]) push(f['ma'+n],`MA${n} · ${tf}p`);
    const swings=pivots(group.slice(-5).flatMap(r=>r.frames[tf]).map(bar));
    for(const s of swings.slice(-4))push(s.p,`đỉnh/đáy ${tf}p`);
    const last=swings.at(-1),first=last&&swings.slice(0,-1).reverse().find(x=>x.side!==last.side);
    if(first && f.atr>0 && Math.abs(first.p-last.p)>=f.atr) for(const ratio of [.382,.5,.618])
      push(last.p+ratio*(first.p-last.p),`Fibo ${tf}p`);
  }
  const minutes=(group.at(-1)?.frames['1'] || []).map(bar);
  frames['1']=frame(minutes,indicators);
  const tail=minutes.slice(-15);
  const consecutive=tail.length===15 && tail.every((b,i)=>i===0 || b.ts-tail[i-1].ts===60);
  const minuteTape=consecutive ? {last:tail.at(-1).close,change:tail.at(-1).close-tail[0].open,
    high:Math.max(...tail.map(b=>b.high)),low:Math.min(...tail.map(b=>b.low)),volume:tail.reduce((v,b)=>v+b.volume,0),
    end:new Date((tail.at(-1).ts+60)*1000).toLocaleTimeString('vi-VN',{timeZone:'Asia/Ho_Chi_Minh',hour:'2-digit',minute:'2-digit'})} : null;
  if(group.length) push(current.vwap,'giá bình quân phiên');
  const dailyBars=session.bars.filter(b=>!b.date||b.date<=date);
  const d=frame(dailyBars,indicators), f=frames['15'], short=frames['5'];
  const evidence=[Number.isFinite(f.ma20)?Math.sign(close-f.ma20):null,
    Number.isFinite(f.macdGap)?Math.sign(f.macdGap):null,
    Number.isFinite(short.ma20)?Math.sign(close-short.ma20):null,
    Number.isFinite(frames['60'].ma20)?Math.sign(close-frames['60'].ma20):null].filter(Number.isFinite);
  const vote=evidence.reduce((a,b)=>a+b,0);
  const fallback=Number.isFinite(daily.open) ? Math.sign(close-daily.open) : 0;
  const bias=evidence.length ? Math.sign(vote) : fallback;
  const fallbackRange=quantile(dailyBars.slice(-60).map(b=>b.high-b.low),.5);
  const map=zones(close,levels,Number.isFinite(f.atr)?f.atr*.25:0,
    heads.upper.q75??fallbackRange/2,heads.lower.q75??fallbackRange/2);
  const toward=bias>0?map.upper:bias<0?map.lower:[],opposite=bias>0?map.lower:map.upper;
  const prior=records.at(-2);
  const previousOI=prior && current && prior.isin===current.isin && addTradingDays(prior.date,1)===current.date ? prior.oi : null;
  Object.assign(plan,{minuteTape,previousOI,status:'RULE_PLAYBOOK',heads,frames,daily:d,bias,zones:map,nBars:group.length,
    initial:toward[0]||null,target:toward[1]||null,invalidation:bias?opposite[0]||null:null,
    vwap:group.length?current.vwap:null,sourceOI:identified?current.oi:null,
    historyKey:hash({date,isin:current?.isin,frames,heads,map})});
  plan.heads.firstTouch={method:'price-structure rule',estimate:!plan.initial?null:bias>0?'UPPER_FIRST':'LOWER_FIRST',probabilities:null};
  plan.heads.close.ruleDirection=bias>0?'UP':bias<0?'DOWN':'RANGE';
  plan.counterEvidence=Number.isFinite(d.ma20) && bias*(close-d.ma20)<0 ? 'Nhịp dự kiến ngược xu hướng ngày.' :
    (Number.isFinite(heads.early60.median) && bias*heads.early60.median<0 ? 'Nhịp 60 phút lịch sử ngược hướng ưu tiên.' : null);
  plan.forecastId=hash(plan).slice(0,16);
  return plan;
}
module.exports={readHistory,makePlan,samples,quantile,zones,bar};
