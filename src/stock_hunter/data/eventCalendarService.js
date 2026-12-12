/**
 * AI STOCK HUNTER V3.0 - Corporate Events & Ex-Dividend Guard (A03 / A10)
 * Phát hiện ngày GDKHQ (cổ tức, phát hành thêm, quyền mua) trong cửa sổ T+0..T+3
 * để tránh rủi ro điều chỉnh kỹ thuật hoặc kẹt quyền khi đánh T+.
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { toVnComponents, calendarDaysBetween } = require('../core/calendar');

const DATA_DIR = path.join(__dirname, '..', '..', '..', 'data');
const EVENTS_FILE = path.join(DATA_DIR, 'sh_events.json');
const VNDIRECT_EVENTS_URL = 'https://finfo-api.vndirect.com.vn/v4/events';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Accept': 'application/json',
};

let _eventsMemory = null;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadEventsCache(forceDisk = false) {
  if (!forceDisk && _eventsMemory) return _eventsMemory;
  try {
    if (fs.existsSync(EVENTS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(EVENTS_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        _eventsMemory = parsed;
        return _eventsMemory;
      }
    }
  } catch (e) { /* fallback */ }
  _eventsMemory = { dateStr: null, updatedAt: null, events: [] };
  return _eventsMemory;
}

function saveEventsCache(obj) {
  _eventsMemory = obj;
  try {
    ensureDataDir();
    const tmp = `${EVENTS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmp, EVENTS_FILE);
  } catch (e) {
    console.error('⚠️ Không lưu được sh_events.json:', e.message);
  }
}

/**
 * Làm mới danh sách sự kiện quyền sắp tới (trong 10 ngày tới) 1 lần/ngày lúc 08:45
 */
async function refreshEventsCache(symbols = [], force = false) {
  const now = new Date();
  const todayStr = toVnComponents(now).dateStr;
  const existing = loadEventsCache();
  if (!force && existing.dateStr === todayStr) {
    return existing;
  }

  const endStr = toVnComponents(new Date(now.getTime() + 10 * 86400 * 1000)).dateStr;
  const symbolSet = new Set(symbols.map(s => String(s).toUpperCase()));
  const events = [];

  try {
    const res = await axios.get(VNDIRECT_EVENTS_URL, {
      params: {
        sort: 'exDate:asc',
        size: 300,
        q: `exDate:gte:${todayStr}~exDate:lte:${endStr}`,
      },
      headers: HEADERS,
      timeout: 9000,
    });
    const rows = Array.isArray(res.data?.data) ? res.data.data : [];
    for (const r of rows) {
      const sym = String(r.code || '').toUpperCase();
      if (!sym || (symbolSet.size > 0 && !symbolSet.has(sym))) continue;
      events.push({
        symbol: sym,
        exDate: String(r.exDate || '').slice(0, 10),
        type: String(r.type || r.group || 'EVENT').toUpperCase(),
        desc: String(r.content || r.note || r.type || 'Sự kiện doanh nghiệp').slice(0, 120),
      });
    }
  } catch (e) {
    // Graceful fallback: giữ cache cũ nếu API tạm lỗi
    return existing;
  }

  const updated = {
    dateStr: todayStr,
    updatedAt: new Date().toISOString(),
    events,
  };
  saveEventsCache(updated);
  return updated;
}

/**
 * Xây dựng bản đồ cờ sự kiện trọng yếu (`metadataBySymbol`) trong cửa sổ T+0..T+4
 */
function buildEventFlagsBySymbol(events = [], asOf = new Date()) {
  const todayStr = toVnComponents(asOf).dateStr;
  const out = {};

  for (const ev of events || []) {
    if (!ev || !ev.symbol || !ev.exDate) continue;
    const daysAway = calendarDaysBetween(todayStr, ev.exDate);
    // Chỉ cảnh báo sự kiện xảy ra hôm nay hoặc trong 4 ngày lịch tới (dính cửa sổ T+2)
    if (ev.exDate < todayStr || daysAway > 4) continue;

    const sym = String(ev.symbol).toUpperCase();
    const typeUpper = `${ev.type || ''} ${ev.desc || ''}`.toUpperCase();
    const isRightsOrIssue = /ISSUE|RIGHT|PHÁT HÀNH|QUYỀN MUA|TĂNG VỐN|CHIA TÁCH/.test(typeUpper);
    const isDividend = /DIVIDEND|CỔ TỨC|THƯỞNG/.test(typeUpper);

    if (isRightsOrIssue || isDividend) {
      out[sym] = {
        highRiskUpcomingEvent: true,
        materialRisk: isRightsOrIssue,
        materialDetail: `GDKHQ ${ev.exDate}: ${ev.desc || ev.type}`,
        exDate: ev.exDate,
        eventType: ev.type,
      };
    }
  }

  return out;
}

module.exports = {
  loadEventsCache,
  saveEventsCache,
  refreshEventsCache,
  buildEventFlagsBySymbol,
};
