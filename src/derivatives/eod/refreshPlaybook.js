const {execFile} = require('node:child_process');
const {promisify}=require('node:util');
const path=require('node:path'),fs=require('node:fs');
const run=promisify(execFile);
const active=new Map();
async function refresh(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || process.env.EOD_V12_REFRESH==='0' || process.env.EOD_V12_DIR || process.env.NODE_TEST_CONTEXT) return;
  const project=path.resolve(__dirname,'../../..'),root=path.join(project,'data/eod-v12');
  if(!fs.existsSync(path.join(root,'history.json.gz')))return;
  const {readHistory}=require('./playbookV12');
  if(readHistory(root).VN30F1M?.at(-1)?.date>=date)return;
  if(active.has(date))return active.get(date);
  const task=(async()=>{
    for(const [script,args] of [['v12-backfill.py',['--from',date,'--to',date]],['v12-hnx.py',['--from',date,'--to',date]],['v12-prepare.py',[]]]) {
      await run(process.env.PYTHON || (process.platform==='win32'?'python':'python3'),[path.join(project,'scripts',script),...args],{timeout:90000,windowsHide:true});
    }
  })().catch(e=>console.warn('[EOD V12] archive refresh unavailable:',e.code||'TIMEOUT')).finally(()=>active.delete(date));
  active.set(date,task);
  return task;
}
module.exports={refresh};
