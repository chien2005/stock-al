const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const dir = process.argv[2] || path.join(__dirname,'../data');
const backup = process.argv[3]; // Explicit new directory; source files are read-only.
if (backup) fs.mkdirSync(backup);
const report = ['foreign_oi.json','oi_history.json'].map(name => {
  const bytes = fs.readFileSync(path.join(dir,name));
  const records = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')).history;
  if (!Array.isArray(records)) throw Error('Invalid history: '+name);
  if (backup) fs.writeFileSync(path.join(backup,name),bytes,{flag:'wx'});
  return {name,sha256:createHash('sha256').update(bytes).digest('hex'),quarantined:records.length,
    classification:'LEGACY_UNVERIFIED',unresolvedSessions:[...new Set(records.map(r=>r.date))],imported:0};
});
if (backup) fs.writeFileSync(path.join(backup,'migration_report.json'),JSON.stringify(report,null,2),{flag:'wx'});
console.log(JSON.stringify(report,null,2));
