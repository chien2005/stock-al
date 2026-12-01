const test = require('node:test');
const assert = require('node:assert/strict');
const { formatClosingOIReport } = require('../../../src/derivatives/oiTracker');
const report = date => formatClosingOIReport({
  status:'MISSING', sessionDate:date, close:{date}, bars:[], chartCode:'VN30F1M'
});
test('Telegram position has an as-of date and remains separate from missing current flow', () => {
  assert.doesNotMatch(report('2026-11-26'), /8\.830/);
  assert.match(report('2026-11-27'), /Short ròng 8\.830 HĐ/);
  assert.match(report('2026-11-30'), /Chưa có bản cập nhật/);
});
