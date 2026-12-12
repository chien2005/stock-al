/**
 * AI STOCK HUNTER V3.0 - Cross-Market Context Bridge
 * Liên thông 2 nguồn tín hiệu sẵn có trong cùng repo vào luồng Cơ sở T+:
 * 1) Macro 08:00 sáng (S&P 500, NASDAQ, Big Tech Mỹ Mag-7, Châu Á, Vàng) từ globalMarketService.js
 * 2) Phái sinh VN30F Basis & Intraday Flow từ src/derivatives/ (đọc an toàn in-memory, không chặn luồng)
 */

const fs = require('fs');
const path = require('path');
const { toVnComponents } = require('../core/calendar');

const DATA_DIR = path.join(__dirname, '..', '..', '..', 'data');
const MACRO_FILE = path.join(DATA_DIR, 'sh_macro_context.json');

let _macroMemory = null;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function buildMacroContextFromReport({ indices = [], usBigTech = [], goldData = null, asOf = new Date() } = {}) {
  const vnDate = toVnComponents(asOf).dateStr;
  const validIdx = (indices || []).filter(i => i && !i.error);
  const validTech = (usBigTech || []).filter(s => s && !s.error);

  const sp500 = validIdx.find(i => i.symbol === '.SPX');
  const nasdaq = validIdx.find(i => i.symbol === '.IXIC');
  const asiaList = validIdx.filter(i => ['Nhật', 'Trung', 'Hồng', 'Hàn', 'Singapore', 'Thái'].some(k => (i.region || '').includes(k)));

  const sp500Pct = sp500 ? sp500.changePct : null;
  const nasdaqPct = nasdaq ? nasdaq.changePct : null;
  const asiaAvgPct = asiaList.length > 0
    ? parseFloat((asiaList.reduce((s, i) => s + i.changePct, 0) / asiaList.length).toFixed(2))
    : null;
  const usBigTechAvgPct = validTech.length > 0
    ? parseFloat((validTech.reduce((s, t) => s + t.changePct, 0) / validTech.length).toFixed(2))
    : null;

  const findTech = sym => validTech.find(t => t.symbol === sym)?.changePct ?? null;
  const goldPct = goldData?.world?.changePct ?? null;

  const flags = [];
  if ((sp500Pct !== null && sp500Pct <= -1.5) || (nasdaqPct !== null && nasdaqPct <= -2.0)) {
    flags.push('MACRO_RISK_OFF');
  }
  if (usBigTechAvgPct !== null && usBigTechAvgPct <= -1.8) {
    flags.push('TECH_HEADWIND');
  }
  if (usBigTechAvgPct !== null && usBigTechAvgPct >= 1.5 && sp500Pct !== null && sp500Pct >= 0.8) {
    flags.push('MACRO_TAILWIND_TECH');
  }

  return {
    dateStr: vnDate,
    savedAt: asOf.toISOString(),
    sp500Pct,
    nasdaqPct,
    asiaAvgPct,
    usBigTechAvgPct,
    nvdaPct: findTech('NVDA'),
    aaplPct: findTech('AAPL'),
    googlPct: findTech('GOOGL'),
    msftPct: findTech('MSFT'),
    goldPct,
    flags,
  };
}

function saveMacroContext(snapshot) {
  if (!snapshot) return;
  _macroMemory = snapshot;
  try {
    ensureDataDir();
    const tmp = `${MACRO_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf8');
    fs.renameSync(tmp, MACRO_FILE);
  } catch (e) {
    console.error('⚠️ Không lưu được sh_macro_context.json:', e.message);
  }
}

function loadTodayMacroContext(asOf = new Date()) {
  const vnDate = toVnComponents(asOf).dateStr;
  if (!_macroMemory) {
    try {
      if (fs.existsSync(MACRO_FILE)) {
        _macroMemory = JSON.parse(fs.readFileSync(MACRO_FILE, 'utf8'));
      }
    } catch (e) { /* ignore */ }
  }
  if (_macroMemory && _macroMemory.dateStr === vnDate) {
    return _macroMemory;
  }
  return null;
}

/**
 * Đọc tín hiệu Phái sinh VN30F in-memory (nếu fresh < 5 phút), không gọi HTTP chặn luồng
 */
function getDerivativesCrossContext(asOf = new Date()) {
  try {
    const { getMarketKnowledgeBridge } = require('../../derivatives/learning');
    const bridge = getMarketKnowledgeBridge?.();
    const summary = bridge?.getHealthSummary?.();
    const latestEnv = summary?.lastEnvironment || bridge?.lastEnvironment || null;
    if (!latestEnv) {
      return { available: false, basis: null, derivLeadDownRisk: false, flags: [] };
    }
    const ts = latestEnv.timestamp || latestEnv.updatedAt || 0;
    const ageMs = ts ? Math.abs(asOf.getTime() - new Date(ts).getTime()) : Infinity;
    if (ageMs > 5 * 60 * 1000) {
      return { available: false, basis: null, derivLeadDownRisk: false, flags: [] };
    }
    const basis = Number.isFinite(latestEnv.basis) ? latestEnv.basis : null;
    const trend = String(latestEnv.regime || latestEnv.trend || '').toUpperCase();
    const flags = [];
    const derivLeadDownRisk = (basis !== null && basis <= -12) || (basis !== null && basis <= -8 && /SHORT|DOWN|BEAR/.test(trend));
    if (derivLeadDownRisk) flags.push('DERIV_LEAD_DOWN_RISK');

    return {
      available: true,
      basis,
      trend: trend || null,
      derivLeadDownRisk,
      flags,
    };
  } catch (e) {
    return { available: false, basis: null, derivLeadDownRisk: false, flags: [] };
  }
}

module.exports = {
  buildMacroContextFromReport,
  saveMacroContext,
  loadTodayMacroContext,
  getDerivativesCrossContext,
};
