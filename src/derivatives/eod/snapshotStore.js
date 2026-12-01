const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function snapshotStore(root) {
  function folder(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Error('Invalid session date');
    return path.join(root, date);
  }
  function read(date, revision) {
    const dir = folder(date);
    if (!fs.existsSync(dir)) return null;
    const revisions = fs.readdirSync(dir).filter(f => /^\d+\.json$/.test(f)).map(f => parseInt(f,10));
    const n = revision ?? Math.max(0,...revisions);
    if (!n || !revisions.includes(n)) return null;
    const record = JSON.parse(fs.readFileSync(path.join(dir,n+'.json'),'utf8'));
    if (record.schemaVersion !== 1 || record.revision !== n || record.sessionDate !== date ||
        record.contentHash !== hash(record.payload)) throw Error('Invalid EOD snapshot');
    return record;
  }
  function commit(date, payload, { parent = null, receivedAt = new Date().toISOString() } = {}) {
    const dir = folder(date);
    fs.mkdirSync(dir,{recursive:true});
    const prior = read(date);
    const contentHash = hash(payload);
    if (prior && (parent === null || prior.contentHash === contentHash)) return parent === null ? read(date,1) : prior;
    if (parent !== (prior?.snapshotId ?? null)) throw Error('EOD revision conflict');
    const revision = (prior?.revision || 0) + 1;
    const record = { schemaVersion:1, sessionDate:date, revision, supersedes:parent,
      snapshotId:date+'-r'+revision+'-'+contentHash.slice(0,12), contentHash, receivedAt, payload };
    const tmp = path.join(dir,randomUUID()+'.tmp');
    fs.writeFileSync(tmp,JSON.stringify(record),{flag:'wx'});
    try {
      fs.linkSync(tmp,path.join(dir,revision+'.json'));
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (parent !== null && read(date,revision).contentHash !== contentHash) throw Error('Concurrent EOD correction');
    } finally { fs.unlinkSync(tmp); }
    return read(date,revision);
  }
  return { read, commit };
}
module.exports = { snapshotStore, hash };
