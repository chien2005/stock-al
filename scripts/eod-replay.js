// Offline replay from a frozen daily artifact and chronological next-session bars.
const fs = require('node:fs');
const {firstTouch} = require('../src/derivatives/eod/analysis');
const [recordFile,barsFile] = process.argv.slice(2);
if (!recordFile || !barsFile) throw Error('Usage: node scripts/eod-replay.js forecast-record.json observed-bars.json');
const record = JSON.parse(fs.readFileSync(recordFile,'utf8'));
const f = record.payload;
if (record.contentHash !== require('../src/derivatives/eod/snapshotStore').hash(f)) throw Error('Artifact hash mismatch');
const observed = JSON.parse(fs.readFileSync(barsFile,'utf8'));
if (observed.contractId !== f.contractId || observed.date !== f.targetSessionDate || !observed.complete)
  throw Error('Wrong contract, date or partial session');
let lastTime = Date.parse(record.receivedAt);
for (const bar of observed.bars) {
  const t = Date.parse(bar.end);
  if (!Number.isFinite(t) || !(t > lastTime) || bar.final !== true ||
      new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Ho_Chi_Minh'}).format(t) !== observed.date ||
      ![bar.low,bar.high,bar.close].every(Number.isFinite) || bar.low > bar.close || bar.high < bar.close)
    throw Error('Invalid or unordered closed bar');
  lastTime=t;
}
console.log(JSON.stringify({forecastId:f.forecastId,observedBars:observed.bars.length,
  close:observed.bars.at(-1)?.close ?? null,
  firstTouch:f.zones && observed.bars.length ? firstTouch(observed.bars,f.zones.lower,f.zones.upper) : null,
  status:f.status,probabilityMetrics:null},null,2));
