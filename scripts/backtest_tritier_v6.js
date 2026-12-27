/**
 * AI STOCK HUNTER V6.0 - CLI Verification & Live 08:10 Tri-Tier Report Preview
 * Chạy lệnh: `npm run backtest:tritier`
 * - Tải / sử dụng cache 3.2 năm cho toàn bộ 136 mã cổ phiếu (100% VN30 + >100 mã ngành chủ lực)
 * - In thống kê kiểm định rổ VN30, phân bổ DNA Chặt/Lỏng và xuất thử nguyên bản Bản tin Chiến lược 08:10 Sáng (không bắn Telegram).
 */

const sh = require('../src/stock_hunter');

(async () => {
  const t0 = Date.now();
  console.log('═══════════════════════════════════════════════════════════════════════════');
  console.log('🌅 KIỂM ĐỊNH THỰC TẾ AI STOCK HUNTER V6.0 — 08:10 MORNING TRI-TIER ENGINE');
  console.log('═══════════════════════════════════════════════════════════════════════════');

  const { result, formattedMsg, watchbook } = await sh.runMorningStockStrategyReport({
    label: '08:10 SÁNG (DRY-RUN PREVIEW)',
    sendTelegram: false,
    forceRefresh: false,
  });

  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n✅ Hoàn tất phân tích ${result.opportunityFunnel?.universeTotal || sh.SEED_INSTRUMENTS.length} mã trong ${elapsedSec}s`);
  console.log(`   • Phiên neo dữ liệu Pre-Market: ${result.preMarketAnchoredToDate || 'LIVE INTRADAY'}`);
  console.log(`   • Số mã Tầng 1 (Top T+ DNA): ${result.top10TPlus?.length || 0}`);
  console.log(`   • Số mã Tầng 2 (Trung hạn Định giá rẻ): ${result.mediumTermPicks?.length || 0} (Tổng đạt chuẩn: ${result.triTierCounts?.mediumTermTotal || 0})`);
  console.log(`   • Số mã Tầng 3A (Bắt đáy sớm chủ động): ${result.activeBottomList?.length || 0} (Tổng đạt chuẩn: ${result.triTierCounts?.activeBottomTotal || 0})`);
  console.log(`   • Số mã Tầng 3B (List chuẩn bị bắt đáy): ${result.prepareBottomList?.length || 0} (Tổng đạt chuẩn: ${result.triTierCounts?.prepareBottomTotal || 0})`);
  console.log(`   • Sổ phục kích trong phiên: ${watchbook.tier1Targets.length} mốc T+ & ${watchbook.tier3Targets.length} mốc Bắt đáy\n`);

  console.log('──────────────────── BẢN XEM TRƯỚC TELEGRAM 08:10 SÁNG ────────────────────');
  console.log(
    formattedMsg
      .replace(/<\/?b>/g, '')
      .replace(/<\/?i>/g, '')
      .replace(/<\/?code>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
  );
  console.log('───────────────────────────────────────────────────────────────────────────');
})().catch((err) => {
  console.error('❌ Lỗi chạy kiểm định Tri-Tier V6.0:', err);
  process.exit(1);
});
