const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname,'../.env') });
process.env.EOD_STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(),'eod-v11-preview-'));
const { loadClosingSession } = require('../src/derivatives/closingSession');
const { formatClosingOIReport } = require('../src/derivatives/oiTracker');
const { formatTechnicalPlan } = require('../src/derivatives/eveningPlanEngine');
const { config } = require('../src/config');
const { sendMessageSafe } = require('../src/telegramService');
async function main() {
  const send = process.argv.includes('--send');
  const session = await loadClosingSession();
  const target = config.telegram.chatIdDerivatives;
  if (!session?.snapshotId || (send && !target)) throw Error('Missing snapshot or destination');
  const reports = [['19h35',formatClosingOIReport(session)],['19h50',formatTechnicalPlan(session)]];
  for (const [,msg] of reports) {
    if (!msg.includes(session.snapshotId) || msg.length > 3800) throw Error('Report identity or size mismatch');
  }
  for (const [slot,msg] of reports) {
    const body = '[TEST LOCAL · '+slot+']\n'+msg;
    if (!send) console.log(body);
    else {
      const res = await sendMessageSafe(target,body);
      if (!res.data?.ok) throw Error('Missing Telegram receipt');
      console.log(slot,'ACK',res.data.result.message_id,session.status,session.snapshotId);
    }
  }
}
main().catch(e=>{console.error('EOD test failed:',e.response?.status || e.code || 'validation/transport');process.exitCode=1;});
