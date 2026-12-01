// Offline shadow evaluation, one label per physical contract and base session.
const CLASSES = ['DOWN','FLAT','UP'];
function distribution(train) {
  const counts=[1,1,1];
  for (const r of train) counts[CLASSES.indexOf(r.label)]++;
  return counts.map(n=>n/(train.length+3));
}
function softmax(logits, temperature=1) {
  const maximum=Math.max(...logits);
  const weights=logits.map(v=>Math.exp((v-maximum)/temperature));
  const sum=weights.reduce((a,b)=>a+b);
  return weights.map(w=>w/sum);
}
function fit(train,lambda) {
  const d=train[0].features.length, n=train.length;
  const mean=Array(d).fill(0), scale=Array(d).fill(0);
  for (const r of train) r.features.forEach((x,j)=>mean[j]+=x/n);
  for (const r of train) r.features.forEach((x,j)=>scale[j]+=(x-mean[j])**2/n);
  const encode=r=>[1,...r.features.map((v,j)=>(v-mean[j])/(Math.sqrt(scale[j]) || 1))];
  const weights=CLASSES.map(()=>Array(d+1).fill(0));
  const dot=(a,b)=>a.reduce((v,x,j)=>v+x*b[j],0);
  const rows=train.map(r=>({x:encode(r),y:CLASSES.indexOf(r.label)}));
  for(let epoch=0;epoch<100;epoch++) {
    const gradient=CLASSES.map(()=>Array(d+1).fill(0));
    for(const {x,y} of rows) {
      const p=softmax(weights.map(w=>dot(w,x)));
      for(let k=0;k<3;k++) x.forEach((v,j)=>gradient[k][j]+=(p[k]-Number(k===y))*v/n);
    }
    weights.forEach((w,k)=>w.forEach((v,j)=>w[j]-=0.1*(gradient[k][j]+(j?lambda*v:0))));
  }
  return r=>weights.map(w=>dot(w,encode(r)));
}
function metrics(predictions) {
  const matrix=CLASSES.map(()=>[0,0,0]);
  let loss=0,brier=0;
  for(const {label,p} of predictions) {
    const y=CLASSES.indexOf(label), top=p.indexOf(Math.max(...p));
    matrix[y][top]++;
    loss-=Math.log(Math.max(1e-15,p[y]));
    brier+=p.reduce((s,v,k)=>s+(v-Number(k===y))**2,0);
  }
  const n=predictions.length;
  return {n,logLoss:n?loss/n:null,brier:n?brier/n:null,confusionMatrix:matrix};
}
function walkForward(records,{trainSize=250,validationSize=40,calibrationSize=40,testSize=20}={}) {
  const rows=[...records].sort((a,b)=>Date.parse(a.cutoff)-Date.parse(b.cutoff));
  const days=new Set(), d=rows[0]?.features?.length;
  for(const r of rows) {
    const key=r.sessionDate;
    if (days.has(key) || !r.contractId || !/^\d{4}-\d{2}-\d{2}$/.test(key) ||
        !CLASSES.includes(r.label) || !(Date.parse(r.availableAt)<=Date.parse(r.cutoff)) ||
        !(Date.parse(r.cutoff)<Date.parse(r.labelEnd)) || !Array.isArray(r.features) ||
        !d || r.features.length!==d || !r.features.every(Number.isFinite)) throw Error('Invalid as-of sample');
    days.add(key);
  }
  const all=[],baseline=[],folds=[];
  // Purge any sample whose target extends into the following split.
  const before=(batch,next)=>batch.filter(r=>Date.parse(r.labelEnd)<Date.parse(next.cutoff));
  for(let i=trainSize;i+validationSize+calibrationSize+testSize<=rows.length;i+=testSize) {
    const j=i+validationSize, k=j+calibrationSize;
    const train=before(rows.slice(0,i),rows[i]), validation=before(rows.slice(i,j),rows[j]);
    const calibration=before(rows.slice(j,k),rows[k]), test=rows.slice(k,k+testSize);
    if (!train.length || !validation.length || !calibration.length) continue;
    const evalModel=(set,fn)=>set.map(r=>({label:r.label,p:fn(r)}));
    const choices=[0.01,0.1].map(lambda=>{
      const model=fit(train,lambda);
      return {model,lambda,loss:metrics(evalModel(validation,r=>softmax(model(r)))).logLoss};
    }).sort((a,b)=>a.loss-b.loss);
    const {model,lambda}=choices[0];
    const temps=[0.75,1,1.5,2].map(t=>({t,loss:metrics(evalModel(calibration,r=>softmax(model(r),t))).logLoss}));
    const temperature=temps.sort((a,b)=>a.loss-b.loss)[0].t;
    const pred=evalModel(test,r=>softmax(model(r),temperature));
    all.push(...pred);
    const freq=distribution(train);
    baseline.push(...evalModel(test,()=>freq));
    folds.push({from:test[0].sessionDate,to:test.at(-1).sessionDate,lambda,temperature,metrics:metrics(pred)});
  }
  return {status:all.length?'RESEARCH_ONLY':'INSUFFICIENT_DATA',classes:CLASSES,
    samples:rows.length,folds,baseline:metrics(baseline),logistic:metrics(all)};
}
module.exports={walkForward,metrics};
