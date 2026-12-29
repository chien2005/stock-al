'use strict';

const test = require('node:test');
const assert = require('node:assert');
const evaluator = require('../../../src/derivatives/learning/dailySelfEvaluator');

function buildSyntheticRaw(dates, base = 1900) {
  const t = []; const o = []; const h = []; const l = []; const c = []; const v = [];
  let px = base;
  let k = 0;
  for (const d of dates) {
    const startSec = Math.floor(new Date(`${d}T09:00:00+07:00`).getTime() / 1000);
    for (let m = 0; m <= 330; m++) {
      if (m > 150 && m < 240) continue; // nghỉ trưa 11:30 -> 13:00
      const ts = startSec + m * 60;
      const drift = Math.sin(k / 25) * 1.6 + Math.sin(k / 7) * 0.6;
      const open = px;
      const close = Number((px + drift * 0.5).toFixed(1));
      t.push(ts); o.push(open); c.push(close);
      h.push(Number((Math.max(open, close) + 0.6).toFixed(1)));
      l.push(Number((Math.min(open, close) - 0.6).toFixed(1)));
      v.push(800 + (k % 13) * 90);
      px = close; k++;
    }
  }
  return { t, o, h, l, c, v };
}

test('resolveCurrentContractStartDate: Thứ 6 ngay sau Thứ 5 tuần thứ 3', () => {
  assert.strictEqual(evaluator.resolveCurrentContractStartDate('2026-12-24'), '2026-12-18');
  assert.strictEqual(evaluator.resolveCurrentContractStartDate('2026-12-10'), '2026-11-20');
});

test('runNightlyChartLearning: học từ đầu HĐ, overlay mềm [-3,+5], OI/NN/TD chỉ tham khảo', async () => {
  const dates = ['2026-12-16', '2026-12-17', '2026-12-18', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'];
  const raw = buildSyntheticRaw(dates);
  const fetcher = {
    fetchOHLCV: async () => raw,
    fetchDerivativesOIData: async () => ({ totalOI: 30000, foreignBuy: 1000, foreignSell: 1500, tuDoanhNet: 200 }),
  };
  const res = await evaluator.runNightlyChartLearning({ fromContractStart: true, days: 10, fetcher, persist: false, syncSheet: false });
  const mem = res.memoryRecord;
  assert.strictEqual(mem.contractStartDate, '2026-12-18');
  assert.strictEqual(mem.latestSessionDate, '2026-12-24');
  assert.strictEqual(mem.smartMoneyReference.role, 'REFERENCE_ONLY_NO_LOCK');
  if (mem.backtestSummary) {
    assert.ok(mem.backtestSummary.fromDate >= '2026-12-18');
  }
  for (const val of Object.values(mem.setupConfidenceOverlay)) {
    assert.ok(val >= -3 && val <= 5, `overlay ${val} ngoài biên mềm`);
  }
  const msg = evaluator.formatNightlyLearningTelegramMessage(res);
  assert.ok(typeof msg === 'string' && msg.length > 0);
  const compact = evaluator.formatCompactDailyBacktestReport(res);
  assert.ok(compact.includes('BACKTEST CUỐI NGÀY') || compact.includes('chưa đủ dữ liệu'));
  assert.ok(compact.split('\n').length <= 9, 'báo cáo phải ngắn gọn');
});
