/**
 * AI STOCK HUNTER V6.0 - Fundamental Security Status & Multi-Layer Valuation Provider
 * - Đồng bộ trạng thái niêm yết thực tế từ DNSE Security Master / SSI iBoard (`ACTIVE` vs `WARNING` / `CONTROL` / `SUSPENDED`)
 *   lưu cache đĩa `data/sh_fundamentals.json` (refresh 1 lần sáng 08:02, zero-crash offline fallback).
 * - Đánh giá Độ Chiết Khấu Định Giá Đa Lớp (Multi-Layer Valuation Discount Score 0-100):
 *     + Lớp 1 (Price-to-Cycle Valuation): Chiết khấu từ đỉnh 1N/2N, phân vị giá 3 năm (`percentile3Y`), tỷ lệ `Price / MA200D` & `Price / MA50W`
 *     + Lớp 2 (Sector-Specific Multiple Proxy): Quy chiếu `P/B` cho Ngân hàng/Chứng khoán/Thép và `P/E` cho Công nghệ/Tiêu dùng/Bán lẻ
 *       dựa trên mặt bằng định giá trung vị 3 năm của từng doanh nghiệp đầu ngành.
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { getQualityProfile } = require('../config/qualityProfiles');
const { toVnComponents } = require('../core/calendar');

const DATA_DIR = path.join(__dirname, '..', '..', '..', 'data');
const FUNDAMENTALS_FILE = path.join(DATA_DIR, 'sh_fundamentals.json');
const DNSE_SECURITY_URL = 'https://services.entrade.com.vn/dnse-financial-product/securities';
const SSI_STOCK_URL = 'https://iboard-query.ssi.com.vn/stock';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  Accept: 'application/json',
};

let _fundamentalsMemory = null;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadFundamentalsCache(forceDisk = false) {
  if (!forceDisk && _fundamentalsMemory) return _fundamentalsMemory;
  try {
    if (fs.existsSync(FUNDAMENTALS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(FUNDAMENTALS_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        _fundamentalsMemory = parsed;
        return _fundamentalsMemory;
      }
    }
  } catch (e) { /* fallback */ }
  _fundamentalsMemory = { dateStr: null, updatedAt: null, bySymbol: {} };
  return _fundamentalsMemory;
}

function saveFundamentalsCache(obj) {
  _fundamentalsMemory = obj;
  try {
    ensureDataDir();
    const tmp = `${FUNDAMENTALS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmp, FUNDAMENTALS_FILE);
  } catch (e) {
    console.error('⚠️ Không lưu được sh_fundamentals.json:', e.message);
  }
}

function mapAdminStatusToGateStatus(adminStatus, securityStatus) {
  const adm = String(adminStatus || '').toUpperCase();
  if (adm === 'WRN' || adm === 'WARN') return 'WARNING';
  if (adm === 'CTR' || adm === 'CTRL') return 'CONTROL';
  if (adm === 'RES' || adm === 'RST') return 'RESTRICTED';
  if (adm === 'SUS' || adm === 'HLT') return 'SUSPENDED';
  // DNSE securityStatus: 1 = normal trading
  if (Number.isFinite(securityStatus) && securityStatus !== 1 && securityStatus > 0) {
    return 'WARNING';
  }
  return 'ACTIVE';
}

/**
 * Cập nhật metadata trạng thái giao dịch & thông tin cơ bản cho danh sách mã (refresh mỗi sáng 08:02)
 */
async function refreshFundamentalsCache(symbols = [], force = false) {
  const todayStr = toVnComponents(new Date()).dateStr;
  const existing = loadFundamentalsCache();
  if (!force && existing.dateStr === todayStr && Object.keys(existing.bySymbol || {}).length >= Math.min(50, symbols.length)) {
    return existing;
  }

  const bySymbol = { ...(existing.bySymbol || {}) };
  const batchSize = 12;

  for (let i = 0; i < symbols.length; i += batchSize) {
    const batch = symbols.slice(i, i + batchSize);
    await Promise.all(batch.map(async (sym) => {
      try {
        // Nguồn 1: SSI iBoard stock detail (có adminStatus NRM/WRN/CTR chính xác từ HOSE/HNX)
        const res = await axios.get(`${SSI_STOCK_URL}/${encodeURIComponent(sym)}`, {
          headers: HEADERS,
          timeout: 4500,
        });
        const d = res.data?.data;
        if (d && (d.stockSymbol || d.isin || d.companyNameVi)) {
          bySymbol[sym] = {
            symbol: sym,
            companyNameVi: d.companyNameVi || bySymbol[sym]?.companyNameVi || sym,
            adminStatus: d.adminStatus || 'NRM',
            status: mapAdminStatusToGateStatus(d.adminStatus, 1),
            listedShare: Number(d.listedShare || 0) || null,
            updatedDate: todayStr,
          };
          return;
        }
      } catch (e) { /* fallback DNSE */ }

      try {
        // Nguồn 2: DNSE financial product master
        const res2 = await axios.get(`${DNSE_SECURITY_URL}/${encodeURIComponent(sym)}`, {
          headers: HEADERS,
          timeout: 4500,
        });
        const d2 = res2.data;
        if (d2 && d2.symbol) {
          bySymbol[sym] = {
            symbol: sym,
            companyNameVi: d2.issuer || bySymbol[sym]?.companyNameVi || sym,
            adminStatus: d2.securityStatus === 1 ? 'NRM' : 'WRN',
            status: mapAdminStatusToGateStatus(null, Number(d2.securityStatus)),
            currentRoom: Number(d2.currentRoom || 0) || null,
            updatedDate: todayStr,
          };
        }
      } catch (e2) { /* keep cached or default */ }
    }));
  }

  const updated = {
    dateStr: todayStr,
    updatedAt: new Date().toISOString(),
    bySymbol,
  };
  saveFundamentalsCache(updated);
  return updated;
}

/**
 * Xây dựng map `metadataBySymbol` truyền vào `buildActiveUniverse` để khóa ngay mã mới bị đưa vào diện Cảnh báo/Kiểm soát
 */
function buildRuntimeMetadataOverrides(fundamentalsCache = null) {
  const cache = fundamentalsCache || loadFundamentalsCache();
  const out = {};
  for (const [sym, info] of Object.entries(cache.bySymbol || {})) {
    const qProf = getQualityProfile(sym);
    const effectiveStatus = qProf.status && qProf.status !== 'ACTIVE'
      ? qProf.status
      : (info?.status || 'ACTIVE');
    out[sym] = {
      status: effectiveStatus,
      materialRisk: Boolean(qProf.materialEventBlock),
    };
  }
  return out;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Đánh giá Hồ sơ Định giá & Chiết khấu Chu kỳ cho 1 cổ phiếu (Deterministic & Zero Look-Ahead)
 */
function evaluateValuationProfile(symbol, feature, qualityProfile = null) {
  const prof = qualityProfile || getQualityProfile(symbol);
  const cycle = feature?.cycle || null;
  const d = feature?.daily || {};
  const w = feature?.weekly || {};
  const price = feature?.currentPrice || 0;

  if (!cycle || price <= 0) {
    return {
      symbol,
      available: false,
      fundamentalClass: prof.fundamentalClass || 'UNCLASSIFIED_MIDCAP',
      qualityScore: prof.qualityScore || null,
      valuationZone: 'UNKNOWN',
      valuationLabelVi: 'Chưa đủ lịch sử chu kỳ',
      discountScore: 0,
      impliedMultipleLabel: null,
    };
  }

  const dd2Y = cycle.drawdown2YPct ?? cycle.drawdown1YPct ?? 0;
  const pct3Y = cycle.percentile3Y ?? 0.5;
  const anchorMidPrice = (cycle.high3Y + cycle.low3Y) / 2;
  const priceVsMidRatio = anchorMidPrice > 0 ? price / anchorMidPrice : 1.0;

  // Ước lượng tương quan P/B hoặc P/E hiện tại so với trung vị 3 năm của doanh nghiệp (nếu có mốc chuẩn ngành)
  let impliedMultipleLabel = null;
  let multipleDiscountBonus = 0;
  if (prof.refPbMedian3Y) {
    // Với Ngân hàng / Chứng khoán / Thép đầu ngành: BVPS tăng trưởng ~10-14%/năm nên khi giá chiết khấu từ vùng trung vị 3N, P/B thực tế còn rẻ hơn tỷ lệ giá!
    const estPb = parseFloat(clamp(prof.refPbMedian3Y * Math.pow(priceVsMidRatio, 0.85), 0.55, 4.5).toFixed(2));
    const isCheapPb = prof.cheapPbThreshold ? estPb <= prof.cheapPbThreshold : estPb <= prof.refPbMedian3Y * 0.82;
    impliedMultipleLabel = `P/B ước tính ~${estPb}x (TB 3N: ${prof.refPbMedian3Y}x)`;
    if (isCheapPb) multipleDiscountBonus = 14;
    else if (estPb <= prof.refPbMedian3Y * 0.92) multipleDiscountBonus = 7;
  } else if (prof.refPeMedian3Y) {
    const estPe = parseFloat(clamp(prof.refPeMedian3Y * Math.pow(priceVsMidRatio, 0.80), 6.0, 35.0).toFixed(1));
    const isCheapPe = prof.cheapPeThreshold ? estPe <= prof.cheapPeThreshold : estPe <= prof.refPeMedian3Y * 0.80;
    impliedMultipleLabel = `P/E ước tính ~${estPe}x (TB 3N: ${prof.refPeMedian3Y}x)`;
    if (isCheapPe) multipleDiscountBonus = 14;
    else if (estPe <= prof.refPeMedian3Y * 0.92) multipleDiscountBonus = 7;
  }

  // Điểm chiết khấu từ đỉnh 2 năm (tối đa 45đ)
  const absDd = Math.max(0, -dd2Y);
  const ddPts = clamp(Math.round((absDd - 10) * 1.15), 0, 45);

  // Điểm phân vị giá 3 năm (càng sát đáy 3 năm càng rẻ, tối đa 25đ)
  const pctPts = clamp(Math.round((0.65 - pct3Y) * 42), 0, 25);

  // Điểm chiết khấu so với MA200D / MA50W (tối đa 16đ)
  const refLongMa = d.ma200 || w.ma50W || null;
  let maDiscountPts = 0;
  let distMa200Pct = null;
  if (refLongMa && refLongMa > 0) {
    distMa200Pct = parseFloat((((price - refLongMa) / refLongMa) * 100).toFixed(2));
    if (distMa200Pct <= -18) maDiscountPts = 16;
    else if (distMa200Pct <= -10) maDiscountPts = 11;
    else if (distMa200Pct <= -3) maDiscountPts = 6;
  }

  const discountScore = clamp(ddPts + pctPts + maDiscountPts + multipleDiscountBonus, 0, 100);

  let valuationZone = 'FAIR_VALUE';
  let valuationLabelVi = 'Định giá hợp lý';
  if (discountScore >= 68 || (dd2Y <= -30 && pct3Y <= 0.22)) {
    valuationZone = 'DEEP_VALUE_DISCOUNT';
    valuationLabelVi = 'Rẻ sâu (Chiết khấu lớn chu kỳ)';
  } else if (discountScore >= 44 || (dd2Y <= -18 && pct3Y <= 0.42)) {
    valuationZone = 'ATTRACTIVE_DISCOUNT';
    valuationLabelVi = 'Vùng định giá hấp dẫn';
  } else if (pct3Y >= 0.78 && dd2Y > -8) {
    valuationZone = 'PREMIUM_EXPENSIVE';
    valuationLabelVi = 'Vùng giá cao chu kỳ';
  }

  return {
    symbol,
    available: true,
    fundamentalClass: prof.fundamentalClass || 'UNCLASSIFIED_MIDCAP',
    valuationModel: prof.valuationModel || 'PRICE_CYCLE_ONLY',
    qualityScore: prof.qualityScore || null,
    drawdown1YPct: cycle.drawdown1YPct,
    drawdown2YPct: dd2Y,
    percentile3Y: pct3Y,
    distMa200Pct,
    cycleFibPos: cycle.cycleFibPos,
    discountScore,
    valuationZone,
    valuationLabelVi,
    impliedMultipleLabel,
  };
}

module.exports = {
  loadFundamentalsCache,
  saveFundamentalsCache,
  refreshFundamentalsCache,
  buildRuntimeMetadataOverrides,
  evaluateValuationProfile,
};
