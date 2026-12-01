const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
async function deliverOnce(dir, slot, id, message, send) {
  if (!/^[a-zA-Z0-9-]+$/.test(id) || !['1935','1950'].includes(slot)) throw Error('Invalid delivery key');
  fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,slot+'-'+id+'.json');
  const state = {id,slot,at:new Date().toISOString(),status:'PENDING'};
  try { fs.writeFileSync(file,JSON.stringify(state),{flag:'wx'}); }
  catch(e) {
    if(e.code!=='EEXIST') throw e;
    return JSON.parse(fs.readFileSync(file,'utf8')).status==='SENT';
  }
  // After a transport timeout, receipt is unknown; do not replay automatically.
  const ok = await send(message);
  const temp=file+'.'+randomUUID();
  fs.writeFileSync(temp,JSON.stringify({...state,status:ok?'SENT':'UNKNOWN'}));
  fs.renameSync(temp,file);
  return ok;
}
function scheduledDelivery(slot,message,send) {
  const match=message.match(/\b\d{4}-\d{2}-\d{2}-r\d+-[a-f0-9]{12}\b/);
  if (!match) return false;
  const root=process.env.EOD_STORE_DIR || path.resolve(__dirname,'../../../data/eod-v11');
  return deliverOnce(path.join(root,'delivery'),slot,match[0],message,send);
}
module.exports={deliverOnce,scheduledDelivery};
