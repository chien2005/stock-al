/**
 * AI STOCK HUNTER T+ V6.1 - Dry-Run Verification Script (KHÔNG gửi Telegram, KHÔNG sửa dữ liệu production)
 * Chạy: npm run verify:v61
 */

const os = require('os');
const path = require('path');
const fs = require('fs');
const sh = require('../src/stock_hunter');
const { v61 } = sh;

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-v61-verify-'));
  const tmpPlan = path.join(tmpDir, 'plans.json');
  const tmpLedger = path.join(tmpDir, 'ledger.json');

  try {
    console.log('════════════════════════════════════════════════════════════════════');
    console.log('🧪 KIỂM ĐỊNH DRY-RUN STOCK HUNTER T+ V6.1 (149 MÃ NỀN + 30/30 VN30)');
    console.log('════════════════════════════════════════════════════════════════════');
    console.log(`• Số mã nền cố định M: ${sh.SEED_INSTRUMENTS.length} | VN30: ${sh.SEED_INSTRUMENTS.filter(i => i.isVn30).length} | Extra OOS: ${sh.EXTRA_SCAN_CANDIDATES.length}`);

    // 1. Live/cached plan on current holiday (2027-01-01) -> THỬ V6.1
    const t0 = Date.now();
    const holidayPlan = await v61.runV61Plan({
      now: new Date('2027-01-01T11:25:00+07:00'),
      dryRun: true,
      fetchM5: false,
      planStorePath: tmpPlan,
      ledgerFilePath: tmpLedger,
    });
    const htmlHoliday = v61.formatV61PreOrIntraReport(holidayPlan);
    const wordsHoliday = v61.countProseWordsOutsideTables(htmlHoliday);
    const chunks = v61.splitV61HtmlIntoTelegramChunks(htmlHoliday, 3850);
    console.log(`\n✅ [1] Run mode 2027-01-01 (Tết DL): ${holidayPlan.runMode} | Đích: ${holidayPlan.targetDateStr} | Anchor: ${holidayPlan.dataAnchorDateStr} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    console.log(`   • Phân hoạch M=${holidayPlan.universeStats.M}: T=${holidayPlan.universeStats.partitionCheck.T}, W=${holidayPlan.universeStats.partitionCheck.W}, B=${holidayPlan.universeStats.partitionCheck.B}, Thiếu=${holidayPlan.universeStats.partitionCheck.insufficient} (exact=${holidayPlan.universeStats.partitionCheck.exactMatch})`);
    console.log(`   • TOP 1 DAILY V6: ${holidayPlan.top1DailyV6?.id} | ${holidayPlan.top1DailyV6?.symbol} | Forced=${holidayPlan.top1DailyV6?.forced}`);
    console.log(`   • V1 inputs: ${holidayPlan.v1Inputs.length} | 8 Tables: ${holidayPlan.tables.map(t => `${t.shortTitle}(${t.rows.length})`).join(', ')}`);
    console.log(`   • Prose words ngoài bảng: ${wordsHoliday} | Telegram chunks (<3850): ${chunks.length} (max=${Math.max(...chunks.map(c => c.length))})`);

    // 2. Simulated pre-market official lock + live M5/ATC check on 10 sample symbols
    const cache = sh.marketDataProvider.loadDailyCache();
    const sample10 = sh.VN30_DEFAULT_SYMBOLS.slice(0, 10);
    const exMap = Object.fromEntries(sample10.map(s => [s, 'HOSE']));
    const m5Sample = await sh.marketDataProvider.fetchM5BatchForSession(sample10, exMap, {
      targetDateStr: holidayPlan.dataAnchorDateStr,
      lookbackDays: 6,
    });
    const m5Summary = [];
    for (const sym of sample10) {
      const e = m5Sample.get(sym);
      const bars = (cache.barsBySymbol?.[sym] || []).filter(b => b.dateStr <= holidayPlan.dataAnchorDateStr);
      const d1 = bars[bars.length - 1] || null;
      const prev = bars.length > 1 ? bars[bars.length - 2] : null;
      const a = v61.analyzeSymbolM5AndAtc({
        symbol: sym, exchange: 'HOSE', d1Bar: d1, prevClose: prev?.close,
        m5Bars: e?.m5Bars || [], m5Source: e?.m5Source, m15Bars: e?.m15Bars || [],
      });
      m5Summary.push(`${sym}:${a.m5CoverageStatus}${Number.isFinite(a.dRaw) ? `(d=${a.dRaw.toFixed(2)}%)` : `(${a.atcStatus})`}`);
    }
    console.log(`\n✅ [2] Live M5/ATC check (${holidayPlan.dataAnchorDateStr}):\n   ${m5Summary.join(' | ')}`);

    // 3. Simulated After-Market Genesis 30/12 + Reconcile
    const genRes = v61.runV61AfterMarketReconcile({
      sessionDateStr: '2026-12-30',
      dailyBarsBySymbol: cache.barsBySymbol || {},
      planStorePath: tmpPlan,
      ledgerFilePath: tmpLedger,
    });
    console.log(`\n✅ [3] Genesis 2026-12-30: NAV=${genRes.ledger.navVnd.toLocaleString('vi-VN')}đ | VNI gốc=${genRes.ledger.baseVnIndexClose}`);
    console.log(`   Checks: ${(genRes.ledger.genesisCheck20261230 || []).map(x => `${x.symbol}:${x.status}`).join(' | ')}`);

    // 4. Print sample HTML stripped output (first 40 lines)
    console.log('\n─────────────────── PREVIEW TRƯỚC PHIÊN V6.1 ───────────────────');
    console.log(htmlHoliday.replace(/<[^>]+>/g, '').slice(0, 1400) + '\n...');
    console.log('────────────────────────────────────────────────────────────────');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error('❌ Lỗi verify:v61:', err);
  process.exit(1);
});
