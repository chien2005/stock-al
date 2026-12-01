const fs=require('node:fs'),path=require('node:path');
const {hash}=require('./snapshotStore');
const {reconcile}=require('./reconciliation');
const {closedCandles,sessionVWAP,clusterLevels}=require('./timeframes');
const {dailyFeatures}=require('./analysis');
// Optional local archive exported by a separately verified source.
function archivedEvidence(root,key,cutoff) {
  if (!root || !/^[A-Z0-9]+$/.test(key.contractId || '')) return null;
  const file=path.join(root,key.date,key.contractId+'.json');
  if (!fs.existsSync(file)) return null;
  const raw=JSON.parse(fs.readFileSync(file,'utf8'));
  const observations=(raw.observations || []).filter(r=>r.date===key.date && r.scope===key.scope &&
    r.contractId===key.contractId && r.sourceId && r.sourceRecordId && r.status==='VERIFIED' &&
    Date.parse(r.sourceAsOf)<=Date.parse(r.receivedAt) && Date.parse(r.receivedAt)<=cutoff);
  const frames={};
  for(const tf of ['1H','15m','5m']) {
    const bars=closedCandles(raw.bars || [],{contractId:key.contractId,cutoff,tf});
    if (!bars.length) continue;
    const {atr,adx,trap}=dailyFeatures(bars);
    const prior=bars.slice(-21,-1);
    const levels=prior.flatMap(b=>[{price:b.low,group:'rolling-low'},{price:b.high,group:'rolling-high'}]);
    frames[tf]={count:bars.length,asOf:bars.at(-1).end,atr,adx,trap,
      vwapApprox:sessionVWAP(bars,key.date),zones:clusterLevels(levels,{tick:raw.tickSize,atr})};
  }
  return {observations,frames,rawHash:hash(raw),result:reconcile(observations,key)};
}
module.exports={archivedEvidence};
