#!/usr/bin/env node
/**
 * AI HỌC BACKTEST BIỂU ĐỒ VN30F1M TỪ THỨ 6 ĐẦU HỢP ĐỒNG -> HÔM NAY
 * Dùng: node scripts/learn_vn30f_contract.js [--from YYYY-MM-DD] [--days N] [--no-persist]
 */
require('dotenv').config();
const evaluator = require('../src/derivatives/learning/dailySelfEvaluator');

function argVal(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

function sign(v) {
  const n = Number(v || 0);
  return `${n >= 0 ? '+' : ''}${n}`;
}

(async () => {
  const fromDate = argVal('--from');
  const days = Number(argVal('--days') || 15);
  const persist = !process.argv.includes('--no-persist');

  console.log('🌙 AI HỌC BACKTEST BIỂU ĐỒ VN30F1M (1M + 5M + VN30) — chạy ngay...');
  const res = await evaluator.runNightlyChartLearning({
    fromContractStart: !fromDate,
    fromDate,
    days,
    persist,
    syncSheet: false,
  });

  const mem = res.memoryRecord;
  const bt = mem.backtestSummary;
  console.log('════════════════════════════════════════════════════════');
  console.log(`📡 Nguồn chart        : ${mem.chartSource}`);
  console.log(`📅 Đầu kỳ HĐ (Thứ 6)  : ${mem.contractStartDate} -> phiên mới nhất ${mem.latestSessionDate}`);
  if (!res.ok || !bt) {
    console.log(`⚠️ Không backtest được: ${res.backtest?.reason || 'thiếu dữ liệu'}`);
    process.exit(1);
  }
  console.log(`📚 Số phiên đã học    : ${mem.sessionsStudied} (${bt.fromDate} -> ${bt.toDate})`);
  console.log(`🎯 Lệnh mô phỏng      : ${bt.totalTrades} (${bt.wins}W/${bt.losses}L) | WR ${bt.winRatePct}% | PF ${bt.profitFactor}`);
  console.log(`💰 PnL ròng           : ${sign(bt.totalNetPts)}đ (${Number(bt.totalNetVnd || 0).toLocaleString('vi-VN')} đ)`);
  console.log(`🌓 Sáng vs Chiều      : Sáng ${bt.sessionSplit?.morning?.trades || 0} lệnh (${sign(bt.sessionSplit?.morning?.netPts)}đ) | Chiều ${bt.sessionSplit?.afternoon?.trades || 0} lệnh (${sign(bt.sessionSplit?.afternoon?.netPts)}đ)`);
  console.log(`🩸 Bị quét SL oan     : ${bt.stopHuntVictims} (${bt.stopHuntVictimRatePct}%)`);
  console.log(`🪤 Fake vs Real BO    : ${bt.fakeoutsDetected} fakeout | ${bt.realBreakouts} breakout thật`);
  console.log('── Chi tiết từng phiên ──');
  for (const d of bt.perDay || []) {
    console.log(`  ${d.date}: ${d.trades} lệnh (${d.wins}W/${d.losses}L) | ${sign(d.netPoints)}đ | ${Math.round((d.netVnd || 0) / 1000)}k | quét oan ${d.stopHuntVictims ?? 0} | SFP ${d.fakeoutsOnChart ?? 0}`);
  }
  console.log('── Theo setup ──');
  for (const [k, s] of Object.entries(bt.bySetup || {})) {
    console.log(`  ${k}: ${s.trades} lệnh | WR ${s.winRatePct}% | ${sign(s.netPts)}đ | overlay ${sign(mem.setupConfidenceOverlay?.[k] || 0)}`);
  }
  const sm = mem.smartMoneyReference || {};
  console.log(`🏦 OI/NN/TD (tham khảo): OI ${sm.totalOI} (${sm.oiPositionState}) | NN ${sign(sm.foreignNetSession)} (lũy kế ${sign(sm.cumulativeForeignNet)}) | TD ${sign(sm.tuDoanhNetSession)} | bias ${sm.referenceBias} [${sm.role}]`);
  console.log(persist ? `💾 Đã lưu: ${evaluator.NIGHTLY_CHART_MEMORY_PATH}` : '💾 (no-persist)');
  process.exit(0);
})().catch((e) => {
  console.error('❌ Lỗi học backtest:', e.stack || e.message);
  process.exit(1);
});
