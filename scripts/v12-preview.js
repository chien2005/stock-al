// Dedicated 19h50 preview, isolates V11 state and never invokes Telegram transport.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
if(process.argv.includes('--help')) {console.log('node scripts/v12-preview.js [--date YYYY-MM-DD] [--out file]');process.exit(0);}
const args=process.argv.slice(2);
const opt=name=>args.includes(name)?args[args.indexOf(name)+1]:null;
process.env.EOD_STORE_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'vn30-v12-preview-'));
const {loadClosingSession}=require('../src/derivatives/closingSession');
const {formatTechnicalPlan}=require('../src/derivatives/eveningPlanEngine');
(async()=>{
  const date=opt('--date'),session=await loadClosingSession();
  if(!session || session.stale || (date && session.sessionDate!==date))throw Error('Source session mismatch');
  let artifact;
  const msg=formatTechnicalPlan(session,p=>{artifact=p;});
  const out=opt('--out');
  if(out){
    fs.writeFileSync(out,msg+'\n');
    if(artifact)fs.writeFileSync(out+'.json',JSON.stringify(artifact,null,2));
  }
  console.log(msg);
})().catch(e=>{console.error(e.message);process.exitCode=1;});
