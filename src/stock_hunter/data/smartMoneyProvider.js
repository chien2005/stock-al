/**
 * AI STOCK HUNTER V3.0 - Smart Money Flow Provider (Khối Ngoại 10 Phiên & Tự Doanh)
 * - Kết hợp dữ liệu Khối ngoại realtime (VPS quote) với lịch sử 10 phiên gần nhất (VNDirect finfo API)
 * - Phân loại hành vi dòng tiền lớn: SILENT_ACCUMULATION | FOREIGN_DISTRIBUTION | DOMESTIC_ABSORPTION | NEUTRAL
 * - Xuất cờ Hard Veto `isForeignDumpVeto` (A12_FOREIGN_DUMP) chặn bẫy cổ phiếu bị quỹ ngoại xả hàng có tổ chức
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { toVnComponents } = require('../core/calendar');

const DATA_DIR = path.join(__dirname, '..', '..', '..', 'data');
const SMART_MONEY_FILE = path.join(DATA_DIR, 'sh_smart_money.json');
const VNDIRECT_FOREIGN_URL = 'https://finfo-api.vndirect.com.vn/v4/foreigns';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Accept': 'application/json',
};

let _smartMoneyMemory = null;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadSmartMoneyCache(forceDisk = false) {
  if (!forceDisk && _smartMoneyMemory) return _smartMoneyMemory;
  try {
    if (fs.existsSync(SMART_MONEY_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SMART_MONEY_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        _smartMoneyMemory = parsed;
        return _smartMoneyMemory;
      }
    }
  } catch (e) { /* fallback */ }
  _smartMoneyMemory = { dateStr: null, updatedAt: null, foreignBySymbol: {}, propMarketNetBil: null };
  return _smartMoneyMemory;
}

function saveSmartMoneyCache(obj) {
  _smartMoneyMemory = obj;
  try {
    ensureDataDir();
    const tmp = `${SMART_MONEY_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmp, SMART_MONEY_FILE);
  } catch (e) {
    console.error('⚠️ Không lưu được sh_smart_money.json:', e.message);
  }
}

/**
 * Tải lịch sử Khối ngoại 10 phiên gần nhất cho danh sách mã (refresh 1 lần sáng 08:45 & sau ATC)
 */
async function refreshSmartMoneyCache(symbols = [], force = false) {
  const todayStr = toVnComponents(new Date()).dateStr;
  const existing = loadSmartMoneyCache();
  if (!force && existing.dateStr === todayStr && Object.keys(existing.foreignBySymbol || {}).length >= 50) {
    return existing;
  }

  const foreignBySymbol = { ...(existing.foreignBySymbol || {}) };
  const fromDate = new Date(Date.now() - 22 * 86400 * 1000);
  const fromStr = toVnComponents(fromDate).dateStr;

  // Query theo chunk 25 mã để tránh quá dài URL
  const chunkSize = 25;
  for (let i = 0; i < symbols.length; i += chunkSize) {
    const chunk = symbols.slice(i, i + chunkSize);
    const q = `code:${chunk.join(',')}~tradingDate:gte:${fromStr}`;
    try {
      const res = await axios.get(VNDIRECT_FOREIGN_URL, {
        params: { sort: 'tradingDate:desc', size: chunk.length * 15, q },
        headers: HEADERS,
        timeout: 9000,
      });
      const rows = Array.isArray(res.data?.data) ? res.data.data : [];
      const grouped = new Map();
      for (const r of rows) {
        const sym = String(r.code || '').toUpperCase();
        if (!sym) continue;
        const netVal = Number(r.netVal ?? ((Number(r.buyVal || 0) - Number(r.sellVal || 0))));
        const netVol = Number(r.netVol ?? ((Number(r.buyVol || 0) - Number(r.sellVol || 0))));
        if (!grouped.has(sym)) grouped.set(sym, []);
        grouped.get(sym).push({
          dateStr: String(r.tradingDate || '').slice(0, 10),
          netValVnd: Number.isFinite(netVal) ? netVal : 0,
          netVolShares: Number.isFinite(netVol) ? netVol : 0,
        });
      }
      for (const [sym, arr] of grouped.entries()) {
        arr.sort((a, b) => a.dateStr.localeCompare(b.dateStr));
        foreignBySymbol[sym] = arr.slice(-10);
      }
    } catch (e) {
      // Fallback an toàn: giữ dữ liệu cache cũ nếu API VNDirect tạm lỗi
    }
    if (i + chunkSize < symbols.length) {
      await new Promise(r => setTimeout(r, 120));
    }
  }

  const updated = {
    dateStr: todayStr,
    updatedAt: new Date().toISOString(),
    foreignBySymbol,
    propMarketNetBil: existing.propMarketNetBil ?? null,
  };
  saveSmartMoneyCache(updated);
  return updated;
}

/**
 * Hàm thuần túy (deterministic) phân tích hồ sơ Smart Money cho 1 mã cổ phiếu
 * Dùng được cả realtime lẫn trong unit test / backtest
 */
function computeSmartMoneyProfile({
  symbol,
  historyRows = [],
  quote = null,
  feature = null,
  propNetVnd = null,
}) {
  const cfg = STOCK_HUNTER_CONFIG.smartMoney;
  const rows = Array.isArray(historyRows) ? [...historyRows].sort((a, b) => (a.dateStr || '').localeCompare(b.dateStr || '')) : [];

  const foreignNetTodayVnd = Number.isFinite(quote?.foreignNetValueVnd) ? quote.foreignNetValueVnd : null;
  const matchedVal = quote?.matchedValueVnd || feature?.daily?.currentBar?.matchedValueVnd || 0;
  const foreignTodaySharePct = foreignNetTodayVnd !== null && matchedVal > 0
    ? parseFloat(((foreignNetTodayVnd / matchedVal) * 100).toFixed(2))
    : null;

  // Ghép phiên hôm nay vào chuỗi nếu chưa có
  const combined = [...rows];
  const todayStr = feature?.daily?.currentBar?.dateStr || null;
  if (foreignNetTodayVnd !== null) {
    if (combined.length > 0 && todayStr && combined[combined.length - 1].dateStr === todayStr) {
      combined[combined.length - 1] = { dateStr: todayStr, netValVnd: foreignNetTodayVnd };
    } else {
      combined.push({ dateStr: todayStr || 'TODAY', netValVnd: foreignNetTodayVnd });
    }
  }

  const last5 = combined.slice(-5);
  const last10 = combined.slice(-10);
  const foreignNet5dVnd = last5.length > 0 ? last5.reduce((s, r) => s + (r.netValVnd || 0), 0) : null;
  const foreignNet10dVnd = last10.length > 0 ? last10.reduce((s, r) => s + (r.netValVnd || 0), 0) : null;

  // Đếm chuỗi phiên bán ròng / mua ròng liên tiếp tính từ phiên mới nhất ngược về
  let consecutiveSell = 0;
  let consecutiveBuy = 0;
  for (let i = combined.length - 1; i >= 0; i--) {
    const v = combined[i].netValVnd || 0;
    if (v < -1e9) {
      if (consecutiveBuy > 0) break;
      consecutiveSell++;
    } else if (v > 1e9) {
      if (consecutiveSell > 0) break;
      consecutiveBuy++;
    } else {
      break;
    }
  }

  // Kiểm tra Hard Veto A12_FOREIGN_DUMP
  const persistentForeignDump =
    consecutiveSell >= cfg.foreignConsecutiveSellVetoDays &&
    foreignNet5dVnd !== null &&
    foreignNet5dVnd <= cfg.foreign5dDumpVnd;

  const intradayHeavyDump =
    foreignNetTodayVnd !== null && (
      foreignNetTodayVnd <= cfg.foreignIntradayDumpVnd ||
      (foreignTodaySharePct !== null && foreignTodaySharePct <= cfg.foreignIntradaySharePct && foreignNetTodayVnd <= -15_000_000_000)
    );

  const distMA20Atr = feature?.daily?.distMA20Atr ?? 0;
  const isForeignDumpVeto = persistentForeignDump || (intradayHeavyDump && distMA20Atr >= 1.0);

  // Phân loại Pattern hành vi Smart Money
  const chgPct = feature?.changePct ?? quote?.changePct ?? 0;
  const clvD = feature?.daily?.currentMetrics?.clv ?? 0.5;
  let pattern = 'NEUTRAL';
  let scorePts = 5; // Mặc định trung tính 5/10

  if (persistentForeignDump || (intradayHeavyDump && chgPct < 0)) {
    pattern = 'FOREIGN_DISTRIBUTION';
    scorePts = 0;
  } else if (intradayHeavyDump && chgPct >= 0.5 && clvD >= 0.65) {
    pattern = 'DOMESTIC_ABSORPTION';
    scorePts = 4;
  } else if (consecutiveBuy >= cfg.foreignAccumulationMinDays || (foreignNet5dVnd !== null && foreignNet5dVnd >= 50_000_000_000 && (foreignNetTodayVnd === null || foreignNetTodayVnd >= 0))) {
    pattern = 'SILENT_ACCUMULATION';
    scorePts = consecutiveBuy >= 5 ? 10 : 8;
  } else if (foreignNetTodayVnd !== null && foreignNetTodayVnd > 10_000_000_000) {
    pattern = 'FOREIGN_SUPPORT';
    scorePts = 7;
  } else if (foreignNetTodayVnd !== null && foreignNetTodayVnd < -20_000_000_000) {
    scorePts = 2;
  }

  if (Number.isFinite(propNetVnd) && propNetVnd < -20_000_000_000) {
    scorePts = Math.max(0, scorePts - 2);
  }

  return {
    symbol,
    foreignNetTodayVnd,
    foreignNetTodayBil: foreignNetTodayVnd !== null ? parseFloat((foreignNetTodayVnd / 1e9).toFixed(2)) : null,
    foreignTodaySharePct,
    foreignNet5dVnd,
    foreignNet5dBil: foreignNet5dVnd !== null ? parseFloat((foreignNet5dVnd / 1e9).toFixed(2)) : null,
    foreignNet10dVnd,
    foreignNet10dBil: foreignNet10dVnd !== null ? parseFloat((foreignNet10dVnd / 1e9).toFixed(2)) : null,
    consecutiveForeignSellDays: consecutiveSell,
    consecutiveForeignBuyDays: consecutiveBuy,
    pattern,
    isForeignDumpVeto,
    persistentForeignDump,
    intradayHeavyDump,
    scorePts,
  };
}

module.exports = {
  loadSmartMoneyCache,
  saveSmartMoneyCache,
  refreshSmartMoneyCache,
  computeSmartMoneyProfile,
};
