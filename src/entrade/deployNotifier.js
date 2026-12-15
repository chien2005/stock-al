/**
 * Render Build & Deploy Success Notifier -> AI Trading Demo Telegram channel.
 * Fires once right after the HTTP server starts listening on Render (never on local tests unless NOTIFY_ON_DEPLOY=true).
 * Performs a read-only Entrade Demo check (login + balance + open deals) so any env/login/ACTIVE_DAYS issue is visible immediately after deploy.
 */

const { config, isCurrentInstanceActive } = require('../config');
const { sendTradingDemoMessage } = require('../telegramService');

function shouldNotifyOnDeploy(env = process.env) {
  const flag = String(env?.NOTIFY_ON_DEPLOY ?? '').trim().toLowerCase();
  if (flag === 'false' || flag === '0' || flag === 'off') return false;
  if (flag === 'true' || flag === '1' || flag === 'on') return true;
  return Boolean(env?.RENDER || env?.RENDER_GIT_COMMIT || env?.RENDER_SERVICE_ID);
}

function formatOpenDealsSummary(deals = []) {
  const openDeals = (Array.isArray(deals) ? deals : []).filter((d) => {
    const status = String(d?.status || '').toUpperCase();
    const closed = ['CLOSED', 'DONE', 'COMPLETED', 'SETTLED', 'CANCELLED'].includes(status);
    const openQty = Math.max(0, Number(d?.openQuantity ?? (Number(d?.quantity || 0) - Number(d?.closedQuantity || 0))));
    return !closed && openQty > 0;
  });

  if (openDeals.length === 0) return 'Trống vị thế (0 HĐ — FLAT)';

  return openDeals.map((d) => {
    const rawSide = String(d?.side || d?.position || '').toUpperCase();
    const side = (rawSide === 'NB' || rawSide === 'BUY' || rawSide === 'LONG') ? 'LONG' : 'SHORT';
    const icon = side === 'LONG' ? '🟢' : '🔴';
    const qty = Math.max(0, Number(d?.openQuantity ?? (Number(d?.quantity || 0) - Number(d?.closedQuantity || 0))));
    const px = Number(d?.costPrice || d?.averageCostPrice || d?.avgPrice || d?.openPrice || 0);
    return `${icon} <b>${side} ${qty} HĐ</b> ${d?.symbol || 'VN30F1M'} @ <b>${px > 0 ? px.toFixed(1) : 'N/A'}</b>`;
  }).join(' | ');
}

async function inspectEntradeDemoReadOnly(dayManager) {
  if (!config.entradeDemoEnabled) {
    return {
      statusLine: `⚠️ <b>TẮT</b> (Mode: <code>${config.executionMode}</code> — cần đặt <code>EXECUTION_MODE=DEMO</code> &amp; <code>ENTRADE_DEMO_ENABLED=true</code>)`,
      dealsLine: 'Không kiểm tra (đang tắt)',
    };
  }

  const client = dayManager?.client;
  if (!client) {
    return {
      statusLine: '⚠️ Không tìm thấy EntradeClient',
      dealsLine: 'N/A',
    };
  }

  try {
    const loginRes = client.isLoggedIn ? { success: true } : await client.login();
    if (!loginRes?.success) {
      const code = loginRes?.code || 'LOGIN_FAILED';
      const detail = String(loginRes?.error || 'Unknown').slice(0, 120);
      return {
        statusLine: `❌ <b>LỖI ĐĂNG NHẬP</b> (<code>${code}</code>: ${detail})`,
        dealsLine: '⚠️ Chưa lấy được do lỗi đăng nhập — kiểm tra ENTRADE_USERNAME / ENTRADE_PASSWORD',
      };
    }

    const [bal, dealsRes] = await Promise.all([
      client.getAccountBalance().catch(() => null),
      client.getDealsResult().catch(() => ({ ok: false, deals: [], error: 'FETCH_ERROR' })),
    ]);

    const cash = bal?.cashBalance ?? bal?.equity ?? dayManager?.currentEquity ?? null;
    const cashText = Number.isFinite(Number(cash)) && Number(cash) > 0
      ? ` | Số dư: <b>${Math.round(Number(cash)).toLocaleString('vi-VN')} đ</b>`
      : '';

    const dealsLine = dealsRes?.ok
      ? formatOpenDealsSummary(dealsRes.deals)
      : `⚠️ Lỗi đọc vị thế (${dealsRes?.error || 'UNKNOWN'})`;

    return {
      statusLine: `✅ <b>Kết nối OK</b>${cashText}`,
      dealsLine,
    };
  } catch (err) {
    return {
      statusLine: `❌ <b>Lỗi kết nối:</b> ${String(err?.message || err).slice(0, 120)}`,
      dealsLine: 'N/A',
    };
  }
}

async function sendRenderDeploySuccessNotification({
  dayManager = null,
  pingUrl = null,
  hasExplicitPingUrl = true,
  env = process.env,
  sendFn = sendTradingDemoMessage,
  isActiveFn = isCurrentInstanceActive,
  now = new Date(),
} = {}) {
  if (!shouldNotifyOnDeploy(env)) {
    return { sent: false, skipped: true, reason: 'NOT_RENDER_ENV' };
  }

  try {
    const activeToday = Boolean(isActiveFn());
    const activeDaysRaw = env?.ACTIVE_DAYS || config.activeDays || 'all';
    const commitSha = env?.RENDER_GIT_COMMIT ? String(env.RENDER_GIT_COMMIT).slice(0, 7) : 'manual';
    const serviceName = env?.RENDER_SERVICE_NAME || 'vn-stock-bot';
    const timeStr = now.toLocaleString('vi-VN', {
      timeZone: config.timezone || 'Asia/Ho_Chi_Minh',
      hour12: false,
    });

    const entradeStatus = await inspectEntradeDemoReadOnly(dayManager);
    const defaultContracts = dayManager?.defaultContracts || 5;

    const activeLine = activeToday
      ? `🟢 <b>ACTIVE hôm nay</b> (<code>ACTIVE_DAYS=${activeDaysRaw}</code>)`
      : `⚠️ <b>STANDBY — ĐANG TẠM NGHỈ HÔM NAY!</b> (<code>ACTIVE_DAYS=${activeDaysRaw}</code> — đổi thành <code>all</code> trên Render nếu muốn bot chạy mọi ngày)`;

    const keepAliveLine = pingUrl
      ? (hasExplicitPingUrl
        ? `🏓 <b>Keep-Alive:</b> <code>${pingUrl}</code>`
        : `⚠️ <b>Keep-Alive fallback:</b> <code>${pingUrl}</code> (nên thêm <code>PING_URL</code> = URL Render thật!)`)
      : `⚠️ <b>Keep-Alive:</b> chưa kích hoạt`;

    const lines = [
      `🚀 <b>[BUILD &amp; DEPLOY RENDER THÀNH CÔNG]</b>`,
      `━━━━━━━━━━━━━━━━━━━━━━`,
      `🤖 <b>Hệ thống:</b> AI Trading Demo VN30F (V11.2)`,
      `📦 <b>Service:</b> ${serviceName} | <b>Commit:</b> <code>${commitSha}</code>`,
      `⏰ <b>Khởi động lúc:</b> ${timeStr} (VN)`,
      `⚡ <b>Lịch hoạt động:</b> ${activeLine}`,
      `⚙️ <b>Cấu hình:</b> Mode <b>${config.executionMode}</b> | <b>${defaultContracts} HĐ/lệnh</b> | TP1 +3.0đ / TP2 +6.5đ / TP3 Runner`,
      `🏦 <b>Entrade Demo:</b> ${entradeStatus.statusLine}`,
      `📌 <b>Vị thế trên sàn:</b> ${entradeStatus.dealsLine}`,
      keepAliveLine,
      `✅ Hệ thống đã lên production &amp; sẵn sàng đối soát 08:59! Gõ <code>/demo</code> hoặc <code>/demo sync</code> để kiểm tra bất cứ lúc nào.`,
    ];

    const message = lines.join('\n');
    const ok = await sendFn(message);
    if (ok) {
      console.log(`📣 [Deploy Noti] Đã bắn thông báo Build & Deploy Render thành công sang AI Trading Demo (${commitSha}).`);
    }
    return { sent: Boolean(ok), message };
  } catch (err) {
    console.warn('⚠️ [Deploy Noti] Không thể gửi thông báo deploy:', err?.message || err);
    return { sent: false, error: err?.message || String(err) };
  }
}

module.exports = {
  shouldNotifyOnDeploy,
  formatOpenDealsSummary,
  inspectEntradeDemoReadOnly,
  sendRenderDeploySuccessNotification,
};
