/**
 * ╔═══════════════════════════════════════════════════════════╗
 * ║       📩 VN STOCK TRACKER - Pure Telegram Transport (V11) ║
 * ╠═══════════════════════════════════════════════════════════╣
 * ║  - Pure transport: NEVER fetches live market/flow data    ║
 * ║    during send (A30, N06).                                ║
 * ║  - Strict channel isolation & account redaction (N07).    ║
 * ║  - Bounded async outbox with dedupe & 429 backoff (N05).  ║
 * ╚═══════════════════════════════════════════════════════════╝
 */

const axios = require('axios');
const { config } = require('./config');

function getTelegramApiBase() {
  return `https://api.telegram.org/bot${config.telegram.botToken}`;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function splitMessage(msg, maxLen = 4000) {
  if (!msg || msg.length <= maxLen) return [msg || ''];

  const chunks = [];
  let remaining = msg;

  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }

    let splitIdx = remaining.lastIndexOf('\n\n', maxLen);
    if (splitIdx === -1 || splitIdx < maxLen * 0.3) {
      splitIdx = remaining.lastIndexOf('\n', maxLen);
    }
    if (splitIdx === -1 || splitIdx < maxLen * 0.3) {
      splitIdx = maxLen;
    }

    chunks.push(remaining.substring(0, splitIdx));
    remaining = remaining.substring(splitIdx).trimStart();
  }

  return chunks;
}

/**
 * Strips/redacts accidental private account IDs, tokens, or personal balances from public PS channel messages (N07, A23).
 */
function sanitizePublicPsMessage(text) {
  if (typeof text !== 'string') return '';
  let out = text;
  // Redact Bearer tokens or Telegram bot token URLs
  out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/bot\d{6,}:[A-Za-z0-9_-]{20,}/g, 'bot[REDACTED]');
  // Strip any line exposing private Entrade investor/subaccount ID or personal account balance
  out = out
    .split('\n')
    .filter(line => !/(?:Tiểu khoản Demo|Tài khoản Demo|Investor\s*ID|Vốn thực tế trên App Entrade|Tài sản Demo hiện tại)/i.test(line))
    .join('\n');
  // Redact standalone 10-digit Entrade investor/account IDs (1000xxxxxx)
  out = out.replace(/\b1000\d{6}\b/g, '[REDACTED_ACCOUNT]');
  return out;
}

function isSafePsDestination(chatId) {
  if (!chatId || typeof chatId !== 'string' && typeof chatId !== 'number') return false;
  const s = String(chatId).trim();
  if (!s) return false;
  // PS channel must never be routed to the Stock group or private Trading Demo chat
  if (config.telegram.chatId && s === String(config.telegram.chatId).trim()) return false;
  if (config.telegram.chatIdTradingDemo && s === String(config.telegram.chatIdTradingDemo).trim()) return false;
  return true;
}

function isSafeDemoDestination(chatId) {
  if (!chatId || typeof chatId !== 'string' && typeof chatId !== 'number') return false;
  const s = String(chatId).trim();
  if (!s) return false;
  // Private Demo notifications must NEVER go to public PS or Stock group (N07)
  if (config.telegram.chatIdDerivatives && s === String(config.telegram.chatIdDerivatives).trim()) return false;
  if (config.telegram.chatId && s === String(config.telegram.chatId).trim()) return false;
  return true;
}

async function sendMessageSafe(chatId, text, options = {}) {
  if (!config.telegram.botToken || !chatId) {
    throw new Error('Thiếu TELEGRAM_BOT_TOKEN hoặc chatId');
  }
  const timeout = options.timeoutMs || 8000;
  const apiBase = getTelegramApiBase();

  try {
    return await axios.post(`${apiBase}/sendMessage`, {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }, { timeout });
  } catch (error) {
    const data = error.response?.data;
    const desc = data?.description || error.message;

    const migrateTo = data?.parameters?.migrate_to_chat_id;
    if (migrateTo) {
      console.warn(`🔄 Telegram group chat migrated to supergroup: ${chatId} -> ${migrateTo}`);
      if (config.telegram.chatIdDerivatives == chatId) {
        config.telegram.chatIdDerivatives = String(migrateTo);
      }
      if (config.telegram.chatId == chatId) {
        config.telegram.chatId = String(migrateTo);
      }
      return await sendMessageSafe(migrateTo, text, options);
    }

    if (desc && (desc.includes("can't parse entities") || desc.includes("Bad Request: can't parse"))) {
      console.warn(`⚠️ Telegram HTML entity parse error, retrying as plain text... (${desc})`);
      const plainText = text.replace(/<[^>]+>/g, '');
      return await axios.post(`${apiBase}/sendMessage`, {
        chat_id: chatId,
        text: plainText,
        disable_web_page_preview: true,
      }, { timeout });
    }
    throw error;
  }
}

async function sendToChat(chatId, message, options = {}) {
  const chunks = splitMessage(message, 4000);
  for (const chunk of chunks) {
    await sendMessageSafe(chatId, chunk, options);
    if (chunks.length > 1) {
      await sleep(500);
    }
  }
}

async function sendTelegramMessage(message) {
  try {
    await sendToChat(config.telegram.chatId, message);
    return true;
  } catch (error) {
    console.error('❌ Lỗi gửi Telegram:', error.response?.data?.description || error.message);
    return false;
  }
}

let _psTrainingSink = null;

function registerPsTrainingSink(fn) {
  _psTrainingSink = typeof fn === 'function' ? fn : null;
}

/**
 * Pure transport for PS group notifications (A30, N06, N07, V11.2 AI-Trading-First):
 * - When config.telegram.disablePsGroupNotifications === true (default in V11.2),
 *   ALL PS group Telegram sends are suppressed and routed to _psTrainingSink as AI training/context data.
 * - NEVER fetches live order flow or mutates snapshot numbers on send.
 */
async function sendDerivativesMessage(message, options = {}) {
  try {
    let finalMsg = typeof message === 'string' ? message : String(message ?? '');
    if (options.frozenFlowBlock && typeof options.frozenFlowBlock === 'string') {
      finalMsg = `${finalMsg.trimEnd()}\n${options.frozenFlowBlock}`;
    }
    finalMsg = sanitizePublicPsMessage(finalMsg);

    // V11.2 AI-Trading-First: chuyển toàn bộ dữ liệu PS sang sink training cho AI Trading, không bắn Telegram group PS!
    if (config.telegram.disablePsGroupNotifications && !options.forceSendToPs) {
      if (_psTrainingSink) {
        try {
          _psTrainingSink({
            source: options.source || 'PS_INTELLIGENCE',
            message: finalMsg,
            capturedAt: Date.now(),
            meta: options.meta || null,
          });
        } catch (sinkErr) {
          console.warn('⚠️ [PS Training Sink] error:', sinkErr.message);
        }
      }
      return true;
    }

    const chatId = options.chatId ?? config.telegram.chatIdDerivatives;
    if (!isSafePsDestination(chatId)) {
      console.error('❌ [Telegram PS] Blocked unsafe or missing TELEGRAM_CHAT_ID_PS destination.');
      return false;
    }

    await sendToChat(chatId, finalMsg, options);
    return true;
  } catch (error) {
    console.error('❌ Lỗi gửi Telegram (Ps):', error.response?.data?.description || error.message);
    return false;
  }
}

async function sendTradingDemoMessage(message, options = {}) {
  try {
    const chatId = options.chatId ?? config.telegram.chatIdTradingDemo;
    if (!isSafeDemoDestination(chatId)) {
      console.error('❌ [Telegram Demo] Blocked unsafe or missing TELEGRAM_CHAT_ID_TRADING_DEMO destination.');
      return false;
    }
    await sendToChat(chatId, message, options);
    return true;
  } catch (error) {
    console.error('❌ Lỗi gửi Telegram (Trading Demo):', error.response?.data?.description || error.message);
    return false;
  }
}

// ─── NON-BLOCKING DURABLE-STYLE OUTBOX QUEUE (Section 14.8, O15, N05) ───
class TelegramAsyncOutbox {
  constructor(options = {}) {
    this.maxQueueSize = options.maxQueueSize || 200;
    this.maxRetries = options.maxRetries ?? 2;
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? 200;
    this.sleepFn = options.sleepFn || sleep;
    this.queue = [];
    this.seenIdempotencyKeys = new Set();
    this.records = [];
    this._draining = false;
  }

  enqueue({ idempotencyKey = null, channel = 'PS', message, sendFn = null, renderedAsOf = Date.now(), options = {} }) {
    if (idempotencyKey && this.seenIdempotencyKeys.has(idempotencyKey)) {
      return { enqueued: false, deduplicated: true, idempotencyKey };
    }
    if (this.queue.length >= this.maxQueueSize) {
      return { enqueued: false, dropped: true, reasonCode: 'OUTBOX_QUEUE_FULL' };
    }
    if (idempotencyKey) {
      this.seenIdempotencyKeys.add(idempotencyKey);
    }
    const item = {
      idempotencyKey,
      channel,
      message,
      renderedAsOf,
      options,
      sendFn: sendFn || (channel === 'DEMO' ? sendTradingDemoMessage : sendDerivativesMessage),
      attempts: 0,
      status: 'QUEUED',
    };
    this.queue.push(item);
    // Fire-and-forget drain so callers on hot execution path never block
    Promise.resolve().then(() => this.drain());
    return { enqueued: true, deduplicated: false, idempotencyKey };
  }

  async drain() {
    if (this._draining) return;
    this._draining = true;
    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift();
        let delivered = false;
        let lastErr = null;

        while (item.attempts <= this.maxRetries) {
          item.attempts += 1;
          try {
            const ok = await item.sendFn(item.message, item.options);
            if (ok !== false) {
              delivered = true;
              break;
            }
            lastErr = 'SEND_RETURNED_FALSE';
          } catch (err) {
            lastErr = err.message;
            const retryAfterSec = Number(err.response?.data?.parameters?.retry_after || 0);
            const waitMs = retryAfterSec > 0
              ? Math.min(retryAfterSec * 1000, 5000)
              : this.baseRetryDelayMs * item.attempts;
            if (item.attempts <= this.maxRetries) {
              await this.sleepFn(waitMs);
              continue;
            }
          }
          if (item.attempts <= this.maxRetries) {
            await this.sleepFn(this.baseRetryDelayMs * item.attempts);
          }
        }

        this.records.push({
          idempotencyKey: item.idempotencyKey,
          channel: item.channel,
          renderedAsOf: item.renderedAsOf,
          sentAt: delivered ? Date.now() : null,
          attempts: item.attempts,
          status: delivered ? 'DELIVERED' : 'DLQ_FAILED',
          error: delivered ? null : lastErr,
        });
      }
    } finally {
      this._draining = false;
    }
  }
}

const defaultOutbox = new TelegramAsyncOutbox();

module.exports = {
  sendMessageSafe,
  sendToChat,
  sendTelegramMessage,
  sendDerivativesMessage,
  registerPsTrainingSink,
  sendTradingDemoMessage,
  sanitizePublicPsMessage,
  isSafePsDestination,
  isSafeDemoDestination,
  TelegramAsyncOutbox,
  defaultOutbox,
  splitMessage,
};
