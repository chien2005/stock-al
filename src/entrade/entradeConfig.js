/**
 * Entrade & V11 Execution Configuration
 * - DEMO only: https://services.entrade.com.vn/papertrade-entrade-api
 * - LIVE is hard-disabled in V11 (EXECUTION_MODE=OFF|SHADOW|DEMO, default OFF).
 * - Zero hardcoded personal credentials, investor IDs, or private chat IDs.
 */

require('dotenv').config();
const crypto = require('crypto');

const VALID_EXECUTION_MODES = new Set(['OFF', 'SHADOW', 'DEMO']);
const CHART_ALIASES = new Set(['VN30F1M', 'VN30F2M', 'VN30F1Q', 'VN30F2Q', 'VN30', 'VNINDEX', 'UNKNOWN']);
const VERIFIED_CONTRACT_RE = /^(?:41I1[A-Z0-9]{5}|VN30F\d{4})$/;

function cleanEnvString(val) {
  if (val === undefined || val === null) return '';
  return String(val).trim().replace(/^['"]|['"]$/g, '').trim();
}

function parseOptionalInt(val) {
  const cleaned = cleanEnvString(val);
  if (!cleaned || !/^-?\d+$/.test(cleaned)) return null;
  const parsed = Number.parseInt(cleaned, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseBoolFlag(val, defaultValue = false) {
  const cleaned = cleanEnvString(val).toLowerCase();
  if (!cleaned) return defaultValue;
  if (['1', 'true', 'yes', 'on'].includes(cleaned)) return true;
  if (['0', 'false', 'no', 'off'].includes(cleaned)) return false;
  return defaultValue;
}

/**
 * Validates EXECUTION_MODE according to V11 Section 11.1.
 * Default is OFF. LIVE is explicitly forbidden and fails closed.
 */
function validateExecutionMode(rawMode = process.env.EXECUTION_MODE, defaultWhenEmpty = 'OFF') {
  const normalized = cleanEnvString(rawMode).toUpperCase();
  if (!normalized) {
    return { valid: true, mode: defaultWhenEmpty, reasonCode: null };
  }
  if (normalized === 'LIVE') {
    return { valid: false, mode: 'FORBIDDEN_LIVE', reasonCode: 'LIVE_MODE_FORBIDDEN' };
  }
  if (!VALID_EXECUTION_MODES.has(normalized)) {
    return { valid: false, mode: 'OFF', reasonCode: 'UNKNOWN_EXECUTION_MODE' };
  }
  return { valid: true, mode: normalized, reasonCode: null };
}

function getExecutionMode(env = process.env) {
  if (cleanEnvString(env?.ENTRADE_DEMO_ENABLED).toLowerCase() === 'false') {
    const check = validateExecutionMode(env?.EXECUTION_MODE, 'OFF');
    return check.mode === 'FORBIDDEN_LIVE' ? 'FORBIDDEN_LIVE' : 'OFF';
  }
  // Default to DEMO for production Render deployment (LIVE remains hard-blocked)
  return validateExecutionMode(env?.EXECUTION_MODE, 'DEMO').mode;
}

/**
 * Resolves V11 & V11.1 feature flags.
 * Mandatory P0 gates (DATA_GATE, OMS, GEOMETRY, EXIT) CANNOT be disabled in DEMO mode.
 */
function resolveFeatureFlags(env = process.env, explicitMode = null) {
  const mode = explicitMode || getExecutionMode(env);
  const isDemo = mode === 'DEMO';

  return {
    V11_DATA_GATE: isDemo ? true : parseBoolFlag(env?.V11_DATA_GATE, true),
    V11_OMS: isDemo ? true : parseBoolFlag(env?.V11_OMS, true),
    V11_GEOMETRY: isDemo ? true : parseBoolFlag(env?.V11_GEOMETRY, true),
    V11_EXIT: isDemo ? true : parseBoolFlag(env?.V11_EXIT, true),
    V11_ENTRY: parseBoolFlag(env?.V11_ENTRY, false),
    V11_PATH: parseBoolFlag(env?.V11_PATH, false),
    V11_REENTRY: parseBoolFlag(env?.V11_REENTRY, false),
    V111_SHARED_INTELLIGENCE: parseBoolFlag(env?.V111_SHARED_INTELLIGENCE, false),
    V111_MORNING_PLAN: parseBoolFlag(env?.V111_MORNING_PLAN, false),
    V111_DYNAMIC_FIBO: parseBoolFlag(env?.V111_DYNAMIC_FIBO, false),
    V111_PLAN_NOTIFICATIONS: parseBoolFlag(env?.V111_PLAN_NOTIFICATIONS, false),
    V111_PLAN_EXECUTION_CONTEXT: parseBoolFlag(env?.V111_PLAN_EXECUTION_CONTEXT, false),
    // V11.2 Adaptive Playbook, Trade-by-Trade Learning & Continuous Market Memory (Section 15.14)
    V112_ENVIRONMENT: parseBoolFlag(env?.V112_ENVIRONMENT, false),
    V112_BEHAVIOR: parseBoolFlag(env?.V112_BEHAVIOR, false),
    V112_POLICY_SELECTOR: parseBoolFlag(env?.V112_POLICY_SELECTOR, false),
    V112_POSITION_POLICY: parseBoolFlag(env?.V112_POSITION_POLICY, false),
    V112_EXPERIENCE_LEDGER: parseBoolFlag(env?.V112_EXPERIENCE_LEDGER, false),
    V112_KNOWLEDGE: parseBoolFlag(env?.V112_KNOWLEDGE, false),
    V112_LEARNING_OVERLAY: parseBoolFlag(env?.V112_LEARNING_OVERLAY, false),
    V112_TRAINER: parseBoolFlag(env?.V112_TRAINER, false),
    V112_PS_LEARNING_REPORT: parseBoolFlag(env?.V112_PS_LEARNING_REPORT, false),
    // V13 Adaptive Market Intelligence & Liquidity Warfare (ALL default OFF — zero Champion impact)
    V13_RECORD_ONLY: parseBoolFlag(env?.V13_RECORD_ONLY, false),
    V13_RADAR_SHADOW: parseBoolFlag(env?.V13_RADAR_SHADOW, false),
    V13_REGIME_SHADOW: parseBoolFlag(env?.V13_REGIME_SHADOW, false),
    V13_PRICE_PATH_SHADOW: parseBoolFlag(env?.V13_PRICE_PATH_SHADOW, false),
    V13_LEARNING_OFFLINE: parseBoolFlag(env?.V13_LEARNING_OFFLINE, false),
    V13_EXECUTION_ENABLED: parseBoolFlag(env?.V13_EXECUTION_ENABLED, false),
    // V14 Adaptive Entry & Liquidity-Trap Engine (ALL default OFF — Audit/Replay/Shadow only until approved)
    V14_JOURNAL_ONLY: parseBoolFlag(env?.V14_JOURNAL_ONLY, false),
    V14_SHADOW_ENABLED: parseBoolFlag(env?.V14_SHADOW_ENABLED, false),
    V14_LIQUIDITY_MAP_ENABLED: parseBoolFlag(env?.V14_LIQUIDITY_MAP_ENABLED, false),
    V14_BEHAVIOR_RADAR_ENABLED: parseBoolFlag(env?.V14_BEHAVIOR_RADAR_ENABLED, false),
    V14_ADAPTIVE_ENTRY_ENABLED: parseBoolFlag(env?.V14_ADAPTIVE_ENTRY_ENABLED, false),
    V14_EXECUTION_ENABLED: parseBoolFlag(env?.V14_EXECUTION_ENABLED, false),
  };
}

function isFlagEnabled(flagName, env = process.env, explicitMode = null) {
  const flags = resolveFeatureFlags(env, explicitMode);
  return Boolean(flags[flagName]);
}

/**
 * Verifies that a symbol is an actual HNX derivative contract code (e.g. 41I1GC000 or VN30F2612)
 * and NOT a chart alias like VN30F1M / VN30F2M (A13, D09).
 */
function isBrokerVerifiedContractSymbol(symbol) {
  if (typeof symbol !== 'string') return false;
  const normalized = symbol.trim().toUpperCase();
  if (!normalized || CHART_ALIASES.has(normalized)) return false;
  return VERIFIED_CONTRACT_RE.test(normalized);
}

const riskRules = {
  contractMultiplier: 100000,   // 100.000 VNĐ / điểm VN30F
  tickSize: 0.1,                // Bước giá hợp đồng VN30F
  marginPerContract: 35000000,  // Ký quỹ tham chiếu (~18.48%)
  marginBufferMultiplier: 1.1,  // Đệm an toàn ký quỹ
  initialRate: 0.1848,
  maintenanceRate: 0.1771,
  liquidateRate: 0.1735,
  tradingFeeRate: 12850,
  taxFeePerContract: 0.6,       // Thuế phí 2 chiều ước tính ~0.6đ/HĐ
  expectedAdverseSlippagePts: 0.3,

  // V11 P0 Risk Caps (5 HĐ mặc định, không giới hạn cứng số lệnh/ngày theo kỷ luật thực chiến)
  defaultContracts: parseOptionalInt(process.env.V11_DEFAULT_CONTRACTS) || 5,
  maxContracts: parseOptionalInt(process.env.V11_MAX_CONTRACTS) || 5,
  maxRiskPerTradePct: Number(process.env.V11_MAX_RISK_PER_TRADE_PCT) || 0.02,
  maxRiskPerTradeVnd: Number(process.env.V11_MAX_RISK_PER_TRADE_VND) || 5000000,
  maxDailyLossPct: cleanEnvString(process.env.V11_MAX_DAILY_LOSS_PCT)
    ? Number(process.env.V11_MAX_DAILY_LOSS_PCT)
    : null,
  maxDailyLossVnd: parseOptionalInt(process.env.V11_MAX_DAILY_LOSS_VND),
  maxConsecutiveLosses: parseOptionalInt(process.env.V11_MAX_CONSECUTIVE_LOSSES),
  minReentryCooldownMs: parseOptionalInt(process.env.V11_MIN_REENTRY_COOLDOWN_MS) ?? (3 * 60 * 1000),
  maxOrdersPerMinute: parseOptionalInt(process.env.V11_MAX_ORDERS_PER_MINUTE) || 6,

  // 3-Tier Take Profit & Profit Lock / Trailing steps (5 HĐ: 60% TP1 -> BE, 20% TP2 -> BE+4đ, 20% TP3/Reversal)
  tp1Points: 3.0,
  tp1ScaleOutRatio: 0.6,
  tp1LockOffset: 0.0,           // Dời SL về giá vốn sau TP1
  tp2Points: 6.5,
  tp2ScaleOutRatio: 0.2,
  tp2LockOffset: 4.0,           // Dời SL về giá vốn + 4.0đ sau TP2 (gần sát TP1)

  // Bảo vệ rủi ro 50% SL: Giá đi ngược 50% khoảng cách SL gốc -> tự động hạ 60% vị thế đang có (VD: 5 HĐ -> hạ 3 HĐ, giữ 2 HĐ tới SL gốc)
  halfSlCutEnabled: parseBoolFlag(process.env.V11_HALF_SL_CUT_ENABLED, true),
  halfSlThresholdRatio: 0.5,
  halfSlCutRatio: 0.6,

  // Big Trend Runner (TP2/TP3): Được quyền giữ runner qua ATC / qua đêm khi lãi TP3 đang mở rộng mạnh & chưa suy yếu
  overnightBigTrendHoldEnabled: parseBoolFlag(process.env.V11_OVERNIGHT_BIG_TREND_HOLD, true),
  overnightHoldMinProfitPts: 8.0,
  overnightHoldMinLockedPts: 4.0,
  overnightHoldMaxPullbackPts: 2.5,
  overnightHoldMaxContracts: 2,

  // DEMO-ONLY Data Enrichment: Đảm bảo mỗi phiên DEMO đi ít nhất 1 lệnh (nếu tới 13:45 vẫn 0 lệnh) để có data thống kê/backtest liên tục
  demoMinDailyTradesEnabled: parseBoolFlag(process.env.V11_DEMO_MIN_DAILY_TRADES_ENABLED, true),
  demoMinDailyTradeWindowStart: cleanEnvString(process.env.V11_DEMO_MIN_TRADE_START) || '13:45',
  demoMinDailyTradeWindowEnd: cleanEnvString(process.env.V11_DEMO_MIN_TRADE_END) || '14:15',
  demoMinDailyTradeContracts: parseOptionalInt(process.env.V11_DEMO_MIN_TRADE_CONTRACTS) || 5,
  demoMinDailyTradeSlPts: 4.5,

  lockTriggerPoint: 3.0,
  lockGuaranteedProfit: 0.0,
  step1_profit: 6.5,
  step1_lock: 4.0,
  step2_profit: 9.5,
  step2_lock: 6.5,
  step3_profit: 12.0,
  step3_lock: 8.5,
  trailingTriggerPoint: 13.0,
  trailingDistance: 2.8,

  // Order execution settings: MTL ưu tiên khớp nhanh + tự động fallback MOK/MTL -> Auto-Price LO chủ động quanh vùng giá
  // Cho phép sai số nhỏ quanh các mốc TP/50% SL (±0.2đ) & đệm trượt giá LO chủ động để KHÔNG lỡ điểm hay treo lệnh!
  defaultEntryOrderType: cleanEnvString(process.env.V11_ENTRY_ORDER_TYPE).toUpperCase() || 'MTL',
  defaultExitOrderType: cleanEnvString(process.env.V11_EXIT_ORDER_TYPE).toUpperCase() || 'MTL',
  enableAutoPriceLoFallback: parseBoolFlag(process.env.V11_AUTO_PRICE_LO_FALLBACK, true),
  milestoneTolerancePts: cleanEnvString(process.env.V11_MILESTONE_TOLERANCE_PTS)
    ? Math.max(0, Math.min(0.5, Number(process.env.V11_MILESTONE_TOLERANCE_PTS)))
    : 0.2,                      // Sai số quanh mốc TP1/TP2/TP3 & 50% SL (mặc định ±0.2đ tránh hụt kèo 1-2 tick)
  entryAutoLoSlippagePts: 0.6,  // Đệm giá LO tự động khi mở lệnh (0.6đ quanh vùng vào để khớp dứt khoát)
  tpAutoLoSlippagePts: 0.6,     // Đệm giá LO tự động khi chốt TP1/TP2/TP3 & hạ 50% SL (khớp nhanh quanh mốc)
  slAutoLoSlippagePts: 1.5,     // Đệm giá LO chủ động khi cắt lỗ SL/EOD (thoát chắc chắn 100%, chống kéo giật treo lệnh)

  minInitialSL: 3.5,
  maxInitialSL: 5.8,
  closeConfirmInitialSL: true,
  emergencyHardSLBuffer: 1.2,
};

const strategyRules = {
  version: 'v11.1-p0',
  srLookbackDays: 1,
  basisWeight: 0.08,
  fibonacciLevels: [0.382, 0.500, 0.618, 0.786],
  rsiOverbought: 75,
  rsiOversold: 25,
};

function computeConfigHash(extra = {}) {
  const payload = JSON.stringify({ riskRules, strategyRules, ...extra });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

const rawEnvTarget = cleanEnvString(process.env.ENTRADE_ENV || 'DEMO').toUpperCase();

const entradeConfig = {
  // Environment: only DEMO is permitted in V11; LIVE is flagged & blocked by EntradeClient/RiskGate
  environment: rawEnvTarget || 'DEMO',
  executionMode: getExecutionMode(),
  featureFlags: resolveFeatureFlags(),
  configHash: computeConfigHash(),

  endpoints: {
    authUrl: 'https://services.entrade.com.vn/entrade-api/v2/auth',
    DEMO: {
      baseUrl: 'https://services.entrade.com.vn/papertrade-entrade-api',
      ordersUrl: 'https://services.entrade.com.vn/papertrade-entrade-api/derivative/orders',
      dealsUrl: 'https://services.entrade.com.vn/papertrade-entrade-api/derivative/deals',
      accountUrl: (investorId) => `https://services.entrade.com.vn/papertrade-entrade-api/investors/${investorId}/investor_account`,
      balanceUrl: (investorId) => `https://services.entrade.com.vn/papertrade-entrade-api/account_balances/${investorId}`,
      marginUrl: (investorId) => `https://services.entrade.com.vn/papertrade-entrade-api/investors/${investorId}/derivative_margin_portfolios`,
    },
  },

  // Zero hardcoded credentials or personal identifiers (A12)
  credentials: (() => {
    const parsedInvestorId = parseOptionalInt(process.env.ENTRADE_INVESTOR_ID);
    return {
      username: cleanEnvString(process.env.ENTRADE_USERNAME),
      password: cleanEnvString(process.env.ENTRADE_PASSWORD),
      investorId: parsedInvestorId,
      investorIdFromEnv: Number.isSafeInteger(parsedInvestorId),
      investorAccountIdDemo: parseOptionalInt(process.env.ENTRADE_ACCOUNT_ID_DEMO),
      investorAccountIdLive: null,
      bankMarginPortfolioId: parseOptionalInt(process.env.ENTRADE_MARGIN_PORTFOLIO_ID) || 34,
      ownerName: cleanEnvString(process.env.ENTRADE_OWNER_NAME) || null,
      chatIdTradingDemo: cleanEnvString(process.env.TELEGRAM_CHAT_ID_TRADING_DEMO) || null,
    };
  })(),

  riskRules,
  strategyRules,

  validateExecutionMode,
  getExecutionMode,
  resolveFeatureFlags,
  isFlagEnabled,
  isBrokerVerifiedContractSymbol,
  computeConfigHash,
};

module.exports = entradeConfig;
