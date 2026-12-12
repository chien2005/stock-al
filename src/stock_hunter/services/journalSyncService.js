/**
 * AI STOCK HUNTER V3.0 - Google Sheet Trading Journal Sync Service
 * Đẩy bất đồng bộ các lệnh MUA / BÁN & báo cáo EOD lên Google Sheet Webhook (nếu cấu hình).
 * Không bao giờ chặn luồng quét chính hay làm crash bot nếu mất mạng.
 */

const axios = require('axios');
const { config } = require('../../config');

async function postJournalEvent(payload) {
  const url = config.googleSheetWebhookUrl;
  if (!url || process.env.SH_DISABLE_JOURNAL_SYNC === 'true') return false;
  try {
    await axios.post(url, {
      channel: 'STOCK_HUNTER_TPLUS_V3',
      timestamp: new Date().toISOString(),
      ...payload,
    }, { timeout: 6000 });
    return true;
  } catch (e) {
    // Im lặng để không làm nhiễu log vận hành
    return false;
  }
}

function syncFillToJournalAsync(side, detail) {
  Promise.resolve().then(() => postJournalEvent({
    eventType: side === 'BUY' ? 'TPLUS_BUY_FILL' : 'TPLUS_SELL_FILL',
    ...detail,
  })).catch(() => {});
}

function syncEodSummaryToJournalAsync(result, perfStats) {
  Promise.resolve().then(() => postJournalEvent({
    eventType: 'TPLUS_EOD_SUMMARY',
    asOf: result?.asOf,
    regime: result?.marketRegime?.regime,
    vni: result?.marketRegime?.vnindex?.index,
    buyCount: result?.buySignals?.length || 0,
    navVnd: result?.portfolioRiskState?.navVnd,
    perfStats,
  })).catch(() => {});
}

module.exports = {
  postJournalEvent,
  syncFillToJournalAsync,
  syncEodSummaryToJournalAsync,
};
