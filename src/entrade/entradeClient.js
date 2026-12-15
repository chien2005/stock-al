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

class EntradeClient {
  constructor(options = {}) {
    this.env = String(options.env || entradeConfig.environment || 'DEMO').trim().toUpperCase();
    this.isDemo = this.env === 'DEMO';
    this.config = this.isDemo ? entradeConfig.endpoints.DEMO : null;
    this.credentials = { ...entradeConfig.credentials, ...options };
    this.token = null;
    this.investorId = this.credentials.investorId ?? null;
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
      if (method.toLowerCase() === 'post') {
        return await axios.post(url, data, cfg);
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

  /**
   * Đăng nhập lấy JWT Bearer Token chính thức từ Entrade (DEMO only)
   */
  async login() {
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
        try {
          const payload = JSON.parse(Buffer.from(this.token.split('.')[1], 'base64url').toString('utf8'));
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
        console.log(`[Entrade ${this.env}] ✅ Đăng nhập thành công.`);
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
   * allowRetry=false bắt buộc cho non-idempotent POST để tránh gửi lệnh lặp (O04).
   */
  async _requestWithAuthRetry(fn, { allowRetry = true } = {}) {
    this._assertSafetyGuards();
    if (!this.token) {
      const loginRes = await this.login();
      if (!loginRes.success) {
        const err = new Error(loginRes.error || 'Entrade login failed');
        err.code = loginRes.code || 'LOGIN_FAILED';
        throw err;
      }
    }
    try {
      return await fn();
    } catch (error) {
      if (allowRetry && error.response?.status === 401) {
        console.warn(`[Entrade ${this.env}] 🔄 Token hết hạn (401), đang đăng nhập lại cho truy vấn GET...`);
        const relogin = await this.login();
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

    const orderType = order.orderType ?? 'LO';
    const quantity = order.quantity ?? 1;
    const direction = typeof order.side === 'string' ? order.side.toUpperCase() : null;
    if (
      !['LO', 'MTL'].includes(orderType) ||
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

    if (!this.token) {
      const login = await this.login();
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
      // Non-idempotent POST: allowRetry = false to prevent duplicate orders on 401/timeout
      const res = await this._requestWithAuthRetry(() => this._http({
        method: 'post',
        url: this.config.ordersUrl,
        data: payload,
        timeout: 10000,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0',
        },
      }), { allowRetry: false });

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
}

EntradeClient.isTlsCertificateError = isTlsCertificateError;
EntradeClient.isAmbiguousTransportError = isAmbiguousTransportError;

module.exports = EntradeClient;
