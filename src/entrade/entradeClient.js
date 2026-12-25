/**
 * Entrade Derivative API Client (V11 Hardened)
 * - DEMO only: https://services.entrade.com.vn/papertrade-entrade-api
 * - LIVE mode is hard-blocked (fails closed, O14).
 * - Strict TLS verification enforced; zero insecure TLS fallback (A12, O14).
 * - Requires broker-verified contract symbol; chart aliases rejected (A13, D09).
 * - Non-idempotent POST never blindly retries on timeout or 401 (A09, O04).
 */

const axios = require('axios');
const entradeConfig = require('./entradeConfig');

const TLS_CERT_ERROR_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_CERT_ALTNAME_CONSTRAINTS',
  'CERT_UNTRUSTED',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
]);

const TIMEOUT_OR_AMBIGUOUS_CODES = new Set([
  'ECONNABORTED',
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'ESOCKETTIMEDOUT',
  'ERR_NETWORK',
]);

function isTlsCertificateError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || '').toLowerCase();
  return (
    TLS_CERT_ERROR_CODES.has(code) ||
    code.startsWith('ERR_SSL_') ||
    (code.startsWith('ERR_TLS_') && code !== 'ERR_TLS_HANDSHAKE_TIMEOUT') ||
    msg.includes('certificate') ||
    msg.includes('unable to verify') ||
    msg.includes('self-signed') ||
    msg.includes('self signed')
  );
}

function isAmbiguousTransportError(error) {
  if (!error || isTlsCertificateError(error)) return false;
  if (error.response) {
    // 502 / 503 / 504 gateway errors after POST leave execution state ambiguous
    return [502, 503, 504].includes(Number(error.response.status));
  }
  const code = String(error.code || '');
  const msg = String(error.message || '').toLowerCase();
  return (
    TIMEOUT_OR_AMBIGUOUS_CODES.has(code) ||
    msg.includes('timeout') ||
    msg.includes('socket hang up') ||
    msg.includes('network error')
  );
}

function isAuthRejectedError(error) {
  if (!error) return false;
  const status = Number(error.response?.status);
  if (status === 401) return true;
  const rawMsg = [
    error.response?.data?.message,
    error.response?.data?.error,
    error.response?.data?.code,
    error.message,
  ].filter(Boolean).join(' ').toLowerCase();
  if (status === 403 && /token|jwt|session|unauthori|expired|phiên|đăng nhập/i.test(rawMsg)) {
    return true;
  }
  return /invalid.?token|token.?expired|jwt.?expired|session.?expired|unauthorized/i.test(rawMsg);
}

class EntradeClient {
  constructor(options = {}) {
    this.env = String(options.env || entradeConfig.environment || 'DEMO').trim().toUpperCase();
    this.isDemo = this.env === 'DEMO';
    this.config = this.isDemo ? entradeConfig.endpoints.DEMO : null;
    this.credentials = { ...entradeConfig.credentials, ...options };
    this.token = null;
    this.tokenExpiresAt = null;
    this._loginPromise = null;
    this.investorId = this.credentials.investorId ?? null;
    this.investorAccountId = this.credentials.investorAccountIdDemo ?? null;
    this.bankMarginPortfolioId = this.credentials.bankMarginPortfolioId || 34;
    this.insecureTlsRequested = Boolean(
      options.insecureTls === true ||
      String(process.env.ENTRADE_TLS_INSECURE || '').toLowerCase() === 'true'
    );
  }

  _assertSafetyGuards() {
    if (!this.isDemo || !this.config) {
      const err = new Error(`LIVE_MODE_FORBIDDEN: Entrade environment "${this.env}" is blocked in V11 (only DEMO permitted)`);
      err.code = 'LIVE_MODE_FORBIDDEN';
      throw err;
    }
    if (this.insecureTlsRequested || this._useInsecureTls === true) {
      const err = new Error('UNSAFE_TLS_FORBIDDEN: Insecure TLS (rejectUnauthorized=false) is hard-disabled in V11');
      err.code = 'UNSAFE_TLS_FORBIDDEN';
      throw err;
    }
  }

  async _http(requestConfig) {
    this._assertSafetyGuards();

    const { method = 'get', url, data, httpsAgent, ...rest } = requestConfig;
    if (httpsAgent && httpsAgent.options && httpsAgent.options.rejectUnauthorized === false) {
      const err = new Error('UNSAFE_TLS_FORBIDDEN: Custom httpsAgent with rejectUnauthorized=false rejected');
      err.code = 'UNSAFE_TLS_FORBIDDEN';
      throw err;
    }

    const cfg = { timeout: 10000, ...rest };
    try {
      const m = method.toLowerCase();
      if (m === 'post') {
        return await axios.post(url, data, cfg);
      }
      if (m === 'delete') {
        return await axios.delete(url, cfg);
      }
      return await axios.get(url, cfg);
    } catch (error) {
      if (isTlsCertificateError(error)) {
        error.isTlsError = true;
        error.code = error.code || 'TLS_CERT_VERIFICATION_FAILED';
        console.error(`[Entrade ${this.env}] 🛑 Lỗi xác thực chứng chỉ TLS (${error.code}): Fail-closed, tuyệt đối không hạ cấp SSL.`);
      }
      throw error;
    }
  }

  isTokenNearExpiry(bufferMs = 120000) {
    if (!this.token) return true;
    if (!Number.isFinite(this.tokenExpiresAt)) return false;
    return Date.now() >= (this.tokenExpiresAt - bufferMs);
  }

  /**
   * Đảm bảo luôn có JWT hợp lệ trước khi gọi API (tự login lại nếu token sắp hết hạn).
   */
  async ensureValidToken(forceRelogin = false) {
    if (!forceRelogin && this.token && !this.isTokenNearExpiry()) {
      return { success: true, reused: true };
    }
    if (forceRelogin) {
      this.token = null;
      this.tokenExpiresAt = null;
    }
    return this.login();
  }

  /**
   * Đăng nhập lấy JWT Bearer Token chính thức từ Entrade (DEMO only).
   * Single-flight lock: nhiều request đồng thời cùng gọi login sẽ dùng chung 1 phiên đăng nhập sạch.
   */
  async login() {
    if (this._loginPromise) {
      return this._loginPromise;
    }
    this._loginPromise = this._performLogin();
    try {
      return await this._loginPromise;
    } finally {
      this._loginPromise = null;
    }
  }

  async _performLogin() {
    try {
      this._assertSafetyGuards();
    } catch (guardErr) {
      return { success: false, code: guardErr.code, error: guardErr.message };
    }

    const username = (this.credentials.username || '').toString().trim().replace(/^['"]|['"]$/g, '');
    const password = (this.credentials.password || '').toString().trim().replace(/^['"]|['"]$/g, '');

    if (!username || !password) {
      return { success: false, code: 'MISSING_CREDENTIALS', error: 'Missing Entrade credentials' };
    }

    try {
      const res = await this._http({
        method: 'post',
        url: entradeConfig.endpoints.authUrl,
        data: { username, password },
        timeout: 10000,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
      });

      if (res.data && res.data.token) {
        this.token = res.data.token;
        this.tokenExpiresAt = null;
        try {
          const payload = JSON.parse(Buffer.from(this.token.split('.')[1], 'base64url').toString('utf8'));
          if (Number.isFinite(Number(payload.exp))) {
            this.tokenExpiresAt = Number(payload.exp) * 1000;
          }
          if (payload.investorId && (!Number.isSafeInteger(this.investorId) || !entradeConfig.credentials.investorIdFromEnv)) {
            this.investorId = Number(payload.investorId);
          }
          if (payload.fullName) {
            this.ownerName = payload.fullName;
          }
          if (payload.username) {
            this.loggedInUsername = payload.username;
          }
        } catch (e) { /* ignore JWT parse error */ }
        console.log(`[Entrade ${this.env}] ✅ Đăng nhập & cập nhật token thành công.`);
        await this.syncMarginPortfolio();
        return { success: true, tokenProvided: true };
      }
      throw new Error(res.data?.message || 'Login returned no token');
    } catch (error) {
      const code = error.code || (error.isTlsError ? 'TLS_CERT_VERIFICATION_FAILED' : 'LOGIN_FAILED');
      console.error('[Entrade] Login failed:', error.response?.status || code);
      return {
        success: false,
        code,
        isTlsError: Boolean(error.isTlsError),
        error: error.response?.data?.message || error.message,
      };
    }
  }

  /**
   * Tự động đồng bộ gói ký quỹ từ App Entrade
   */
  async syncMarginPortfolio() {
    if (!this.investorId) return null;
    try {
      const url = this.config.marginUrl(this.investorId);
      const res = await this._http({
        method: 'get',
        url,
        headers: { Authorization: `Bearer ${this.token}`, 'User-Agent': 'Mozilla/5.0' },
      });
      if (res.data?.data && res.data.data.length > 0) {
        const activePkg = res.data.data[0];
        this.bankMarginPortfolioId = activePkg.id;
        this.activeMarginPackage = activePkg;
        return activePkg;
      }
      return null;
    } catch (e) {
      console.warn('[Entrade] Không thể đồng bộ gói margin:', e.message);
      return null;
    }
  }

  /**
   * Wrapper cho request cần auth.
   * - Tự động cập nhật lại token nếu sắp hết hạn hoặc bị App đá phiên khi trader đăng nhập bất chợt (401/token expired).
   * - allowRetry=false cho POST chống lặp lệnh khi timeout/5xx (O04), nhưng allowAuthReloginOnPost=true cho phép relogin 1 lần duy nhất nếu sàn từ chối HTTP 401 (chưa nhận lệnh).
   */
  async _requestWithAuthRetry(fn, { allowRetry = true, allowAuthReloginOnPost = false } = {}) {
    this._assertSafetyGuards();
    if (!this.token || this.isTokenNearExpiry()) {
      const loginRes = await this.ensureValidToken(false);
      if (!loginRes.success) {
        const err = new Error(loginRes.error || 'Entrade login failed');
        err.code = loginRes.code || 'LOGIN_FAILED';
        throw err;
      }
    }
    try {
      return await fn();
    } catch (error) {
      const authRejected = isAuthRejectedError(error);
      const canRetryAuth = (allowRetry && authRejected) || (allowAuthReloginOnPost && Number(error.response?.status) === 401);
      if (canRetryAuth) {
        console.warn(`[Entrade ${this.env}] 🔄 Phiên token bị cập nhật/hết hạn (${error.response?.status || 'AUTH'}), tự động đăng nhập lại để giữ kết nối...`);
        const relogin = await this.ensureValidToken(true);
        if (relogin.success) {
          return await fn();
        }
      }
      throw error;
    }
  }

  /**
   * Lấy số dư tài khoản thực tế. Không bao giờ bịa số dư mặc định 1 tỷ khi API lỗi (A10/A11).
   */
  async getAccountBalance() {
    try {
      this._assertSafetyGuards();
      if (!this.investorId && !this.token) {
        const loginRes = await this.login();
        if (!loginRes.success) {
          return { success: false, code: loginRes.code, error: loginRes.error, totalCash: null, availableCash: null };
        }
      }
      if (!this.investorId) {
        return { success: false, code: 'MISSING_INVESTOR_ID', error: 'Missing investorId', totalCash: null, availableCash: null };
      }

      const url = this.config.accountUrl(this.investorId);
      const res = await this._requestWithAuthRetry(() => this._http({
        method: 'get',
        url,
        timeout: 10000,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'User-Agent': 'Mozilla/5.0',
        },
      }), { allowRetry: true });

      const data = res.data || {};
      const parsedCash = Number(data.totalCash);
      if (!Number.isFinite(parsedCash)) {
        return {
          success: false,
          code: 'MISSING_BALANCE_FIELD',
          error: 'Account response missing finite totalCash',
          totalCash: null,
          availableCash: null,
        };
      }

      const orderSecure = Number(data.orderSecure || 0) || 0;
      const derivativeDealSecure = Number(data.derivativeDealSecure || 0) || 0;
      if (data.id && Number.isSafeInteger(Number(data.id))) {
        this.investorAccountId = Number(data.id);
      }

      return {
        success: true,
        investorAccountId: data.id ?? null,
        investorId: data.investorId ?? this.investorId,
        totalCash: parsedCash,
        availableCash: parsedCash - orderSecure,
        orderSecure,
        derivativeDealSecure,
      };
    } catch (error) {
      console.error('[Entrade] Lỗi lấy số dư tài khoản:', error.code || error.message);
      return {
        success: false,
        code: error.code || 'BALANCE_FETCH_FAILED',
        error: error.response?.data?.message || error.message,
        totalCash: null,
        availableCash: null,
      };
    }
  }

  /**
   * Truy vấn sổ lệnh có phân biệt rõ trạng thái thành công vs lỗi API cho Reconciler.
   */
  async getOrdersResult() {
    try {
      this._assertSafetyGuards();
      if (!this.investorId && !this.token) {
        const loginRes = await this.login();
        if (!loginRes.success) return { success: false, code: loginRes.code, error: loginRes.error, data: null };
      }
      if (!this.investorId) {
        return { success: false, code: 'MISSING_INVESTOR_ID', error: 'Missing investorId', data: null };
      }
      const url = `${this.config.ordersUrl}?investorId=${this.investorId}`;
      const res = await this._requestWithAuthRetry(() => this._http({
        method: 'get',
        url,
        timeout: 10000,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'User-Agent': 'Mozilla/5.0',
        },
      }), { allowRetry: true });
      const list = Array.isArray(res.data?.data) ? res.data.data : (Array.isArray(res.data) ? res.data : []);
      return { success: true, data: list };
    } catch (error) {
      console.error('[Entrade] Lỗi lấy sổ lệnh:', error.code || error.message);
      return {
        success: false,
        code: error.code || 'ORDERS_FETCH_FAILED',
        error: error.response?.data?.message || error.message,
        data: null,
      };
    }
  }

  async getOrders(options = {}) {
    const result = await this.getOrdersResult();
    if (!result.success) {
      if (options.throwOnError) {
        const err = new Error(result.error || 'Failed to fetch orders');
        err.code = result.code;
        throw err;
      }
      return [];
    }
    return result.data;
  }

  /**
   * Truy vấn vị thế (deals) có phân biệt rõ trạng thái thành công vs lỗi API cho Reconciler.
   */
  async getDealsResult() {
    try {
      this._assertSafetyGuards();
      if (!this.investorId && !this.token) {
        const loginRes = await this.login();
        if (!loginRes.success) return { success: false, code: loginRes.code, error: loginRes.error, data: null };
      }
      if (!this.investorId) {
        return { success: false, code: 'MISSING_INVESTOR_ID', error: 'Missing investorId', data: null };
      }
      const dealsBase = this.config.dealsUrl || `${this.config.baseUrl}/derivative/deals`;
      const url = `${dealsBase}?investorId=${this.investorId}`;
      const res = await this._requestWithAuthRetry(() => this._http({
        method: 'get',
        url,
        timeout: 10000,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'User-Agent': 'Mozilla/5.0',
        },
      }), { allowRetry: true });
      const list = Array.isArray(res.data?.data) ? res.data.data : (Array.isArray(res.data) ? res.data : []);
      return { success: true, data: list };
    } catch (error) {
      console.error('[Entrade] Lỗi lấy vị thế (deals):', error.code || error.message);
      return {
        success: false,
        code: error.code || 'DEALS_FETCH_FAILED',
        error: error.response?.data?.message || error.message,
        data: null,
      };
    }
  }

  async getDeals(options = {}) {
    const result = await this.getDealsResult();
    if (!result.success) {
      if (options.throwOnError) {
        const err = new Error(result.error || 'Failed to fetch deals');
        err.code = result.code;
        throw err;
      }
      return [];
    }
    return result.data;
  }

  /**
   * Đặt lệnh lên Entrade DEMO.
   * - Bắt buộc symbol là mã hợp đồng thật (41I1... hoặc VN30FyyMM), cấm chart alias VN30F1M/VN30F2M (A13, D09).
   * - ACK != FILL (O01).
   * - Timeout / lỗi mạng trả về outcome='UNKNOWN', tuyệt đối không retry POST mù (O04).
   */
  async placeOrder(order = {}) {
    try {
      this._assertSafetyGuards();
    } catch (guardErr) {
      return {
        success: false,
        outcome: 'REJECTED',
        code: guardErr.code,
        isTlsError: guardErr.code === 'UNSAFE_TLS_FORBIDDEN',
        error: guardErr.message,
      };
    }

    const symbol = typeof order.symbol === 'string' ? order.symbol.trim().toUpperCase() : '';
    if (!entradeConfig.isBrokerVerifiedContractSymbol(symbol)) {
      return {
        success: false,
        outcome: 'REJECTED',
        code: 'INVALID_CONTRACT_SYMBOL',
        error: `Rejected invalid or unverified contract symbol "${order.symbol || ''}" (chart aliases forbidden)`,
      };
    }

    const orderType = String(order.orderType ?? 'LO').trim().toUpperCase();
    const quantity = order.quantity ?? 1;
    const direction = typeof order.side === 'string' ? order.side.toUpperCase() : null;
    if (
      !['LO', 'MTL', 'MOK', 'MAK'].includes(orderType) ||
      !['LONG', 'SHORT'].includes(direction) ||
      !Number.isInteger(quantity) ||
      quantity <= 0 ||
      (orderType === 'LO' && (!Number.isFinite(order.price) || order.price <= 0))
    ) {
      return {
        success: false,
        outcome: 'REJECTED',
        code: 'INVALID_ORDER_PARAMS',
        error: 'Invalid order type, side, quantity, or limit price',
      };
    }

    if (!this.token || this.isTokenNearExpiry()) {
      const login = await this.ensureValidToken(false);
      if (!login.success) {
        return {
          success: false,
          outcome: 'REJECTED',
          code: login.code || 'LOGIN_FAILED',
          isTlsError: Boolean(login.isTlsError),
          error: login.error,
        };
      }
    }

    const payload = {
      bankMarginPortfolioId: this.bankMarginPortfolioId,
      investorId: this.investorId,
      symbol,
      orderType,
      side: direction === 'LONG' ? 'NB' : 'NS',
      quantity,
      ...(orderType === 'LO' ? { price: order.price } : {}),
    };

    try {
      // Non-idempotent POST: tuyệt đối KHÔNG retry khi timeout/5xx (O04).
      // Chỉ cho phép relogin 1 lần nếu sàn trả HTTP 401 (từ chối xác thực trước khi vào sổ lệnh, vd do trader vừa đăng nhập app).
      const res = await this._requestWithAuthRetry(() => this._http({
        method: 'post',
        url: this.config.ordersUrl,
        data: {
          ...payload,
          bankMarginPortfolioId: this.bankMarginPortfolioId,
          investorId: this.investorId,
        },
        timeout: 10000,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0',
        },
      }), { allowRetry: false, allowAuthReloginOnPost: true });

      return {
        success: true,
        outcome: 'ACK',
        ack: true,
        order: res.data,
      };
    } catch (error) {
      const isTls = Boolean(error.isTlsError) || isTlsCertificateError(error);
      const isAmbiguous = !isTls && isAmbiguousTransportError(error);
      const errData = error.response?.data;

      return {
        success: false,
        outcome: isAmbiguous ? 'UNKNOWN' : 'REJECTED',
        unknownOutcome: isAmbiguous,
        isTimeout: isAmbiguous,
        isTlsError: isTls,
        code: error.code || (isTls ? 'TLS_CERT_VERIFICATION_FAILED' : (isAmbiguous ? 'POST_OUTCOME_UNKNOWN' : 'BROKER_REJECTED')),
        statusCode: error.response?.status ?? null,
        error: errData?.message || error.message,
        detail: errData ? { message: errData.message, code: errData.code } : null,
      };
    }
  }

  /**
   * Đặt lệnh điều kiện SL cứng trực tiếp trên máy chủ Entrade DEMO (papertrade-smart-order/orders).
   * - Giảm tối đa trượt giá khi thị trường giật nhanh (vd Short 1668 -> SL 1672, kéo vọt 1670 -> 1674).
   * - Chỉ chạy DEMO, cấm chart alias VN30F1M.
   */
  async placeSmartStopOrder({
    symbol,
    side,
    quantity,
    triggerPrice,
    targetPrice,
    expiredTime = null,
  } = {}) {
    try {
      this._assertSafetyGuards();
    } catch (guardErr) {
      return { success: false, code: guardErr.code, error: guardErr.message };
    }
    const cleanSym = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
    if (!entradeConfig.isBrokerVerifiedContractSymbol(cleanSym)) {
      return {
        success: false,
        code: 'INVALID_CONTRACT_SYMBOL',
        error: `Rejected invalid contract symbol "${symbol || ''}" for smart STOP order`,
      };
    }

    const rawSide = String(side || '').trim().toUpperCase();
    const targetSide = (rawSide === 'LONG' || rawSide === 'NB') ? 'NB' : ((rawSide === 'SHORT' || rawSide === 'NS') ? 'NS' : null);
    const trig = Number(triggerPrice);
    const tgt = Number(targetPrice);
    const qty = Number(quantity);
    if (!targetSide || !Number.isInteger(qty) || qty <= 0 || !Number.isFinite(trig) || trig <= 0 || !Number.isFinite(tgt) || tgt <= 0) {
      return { success: false, code: 'INVALID_SMART_ORDER_PARAMS', error: 'Invalid smart STOP order params' };
    }

    if (!this.token || this.isTokenNearExpiry()) {
      const login = await this.ensureValidToken(false);
      if (!login.success) {
        return { success: false, code: login.code || 'LOGIN_FAILED', error: login.error };
      }
    }

    if (!this.investorAccountId) {
      await this.getAccountBalance().catch(() => null);
    }
    const accountId = this.investorAccountId || this.credentials.investorAccountIdDemo || this.investorId;
    const condition = targetSide === 'NB' ? `>= ${trig.toFixed(1)}` : `<= ${trig.toFixed(1)}`;
    const vnToday = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
    const defaultExpired = `${vnToday}T14:30:00+07:00`;

    const headers = {
      Authorization: `Bearer ${this.token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0',
    };
    if (this.credentials.tradingToken) {
      headers['Trading-Token'] = this.credentials.tradingToken;
    }

    const url = this.config.smartOrdersUrl || 'https://services.entrade.com.vn/papertrade-smart-order/orders';
    try {
      const res = await this._requestWithAuthRetry(() => this._http({
        method: 'post',
        url,
        data: {
          investorId: String(this.investorId),
          investorAccountId: Number(accountId),
          bankMarginPortfolioId: this.bankMarginPortfolioId,
          symbol: cleanSym,
          condition,
          targetPrice: Number(tgt.toFixed(1)),
          targetSide,
          targetQuantity: qty,
          type: 'STOP',
          expiredTime: expiredTime || defaultExpired,
        },
        timeout: 10000,
        headers,
      }), { allowRetry: false, allowAuthReloginOnPost: true });

      const smartOrderId = String(res.data?.id ?? res.data?.orderId ?? res.data?.data?.id ?? '');
      return {
        success: Boolean(smartOrderId) || res.status === 200 || res.status === 201,
        smartOrderId: smartOrderId || null,
        raw: res.data,
      };
    } catch (error) {
      const status = Number(error.response?.status || 0);
      const errMsg = error.response?.data?.message || error.message || '';
      const requiresTradingToken = status === 401 || status === 403 || /trading.?token|otp/i.test(String(errMsg));
      return {
        success: false,
        code: error.code || 'SMART_ORDER_FAILED',
        statusCode: status || null,
        requiresTradingToken,
        error: errMsg,
      };
    }
  }

  async getSmartOrders({ symbol = null } = {}) {
    try {
      this._assertSafetyGuards();
      if (!this.investorId || !this.token) {
        return { success: false, code: !this.token ? 'NO_ACTIVE_TOKEN' : 'MISSING_INVESTOR_ID', data: [] };
      }
      const url = `${this.config.smartOrdersUrl || 'https://services.entrade.com.vn/papertrade-smart-order/orders'}?investorId=${this.investorId}&_start=0&_end=50`;
      const res = await this._requestWithAuthRetry(() => this._http({
        method: 'get',
        url,
        timeout: 10000,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'User-Agent': 'Mozilla/5.0',
        },
      }), { allowRetry: true });
      const list = Array.isArray(res.data?.data) ? res.data.data : (Array.isArray(res.data) ? res.data : []);
      const filtered = symbol
        ? list.filter(o => String(o.symbol || '').toUpperCase() === String(symbol).trim().toUpperCase())
        : list;
      return { success: true, data: filtered };
    } catch (error) {
      return { success: false, code: error.code || 'SMART_ORDERS_FETCH_FAILED', error: error.message, data: [] };
    }
  }

  async cancelSmartOrder(smartOrderId) {
    if (!smartOrderId) return { success: false, code: 'MISSING_SMART_ORDER_ID' };
    try {
      this._assertSafetyGuards();
      const url = `${this.config.smartOrdersUrl || 'https://services.entrade.com.vn/papertrade-smart-order/orders'}/${encodeURIComponent(String(smartOrderId))}`;
      const headers = {
        Authorization: `Bearer ${this.token}`,
        'User-Agent': 'Mozilla/5.0',
      };
      if (this.credentials.tradingToken) {
        headers['Trading-Token'] = this.credentials.tradingToken;
      }
      const res = await this._requestWithAuthRetry(() => this._http({
        method: 'delete',
        url,
        timeout: 10000,
        headers,
      }), { allowRetry: true });
      return { success: true, smartOrderId: String(smartOrderId), data: res.data };
    } catch (error) {
      return {
        success: false,
        smartOrderId: String(smartOrderId),
        code: error.code || 'CANCEL_SMART_ORDER_FAILED',
        statusCode: error.response?.status ?? null,
        error: error.response?.data?.message || error.message,
      };
    }
  }

  /**
   * Hủy lệnh đang treo trên Entrade DEMO (hỗ trợ tự dọn lệnh pending/partial không khớp hết).
   */
  async cancelOrder(orderId) {
    if (!orderId) {
      return { success: false, code: 'MISSING_ORDER_ID', error: 'Missing orderId' };
    }
    try {
      this._assertSafetyGuards();
      const url = `${this.config.ordersUrl}/${encodeURIComponent(String(orderId))}`;
      const res = await this._requestWithAuthRetry(() => this._http({
        method: 'delete',
        url,
        timeout: 10000,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'User-Agent': 'Mozilla/5.0',
        },
      }), { allowRetry: true });
      return { success: true, orderId: String(orderId), data: res.data };
    } catch (error) {
      return {
        success: false,
        orderId: String(orderId),
        code: error.code || 'CANCEL_ORDER_FAILED',
        statusCode: error.response?.status ?? null,
        error: error.response?.data?.message || error.message,
      };
    }
  }
}

EntradeClient.isTlsCertificateError = isTlsCertificateError;
EntradeClient.isAmbiguousTransportError = isAmbiguousTransportError;
EntradeClient.isAuthRejectedError = isAuthRejectedError;

module.exports = EntradeClient;
