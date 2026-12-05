/**
 * Entrade Derivative API Client (Product App Entrade - cọc 5%)
 * Kết nối CHÍNH XÁC tới hệ thống sàn Entrade thật:
 *  - DEMO: https://services.entrade.com.vn/papertrade-entrade-api (Trừ trực tiếp vào 1 TỶ vốn Demo của App)
 *  - LIVE: https://services.entrade.com.vn/entrade-api (Đánh bằng tiền thật)
 */

const https = require('https');
const axios = require('axios');
const entradeConfig = require('./entradeConfig');

const TLS_CERT_ERROR_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
]);

function isTlsCertificateError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || '').toLowerCase();
  return (
    TLS_CERT_ERROR_CODES.has(code) ||
    code.startsWith('ERR_SSL_') ||
    code.startsWith('ERR_TLS_') ||
    msg.includes('certificate') ||
    msg.includes('unable to verify') ||
    msg.includes('self-signed')
  );
}

class EntradeClient {
  constructor(options = {}) {
    this.env = options.env || entradeConfig.environment;
    this.config = entradeConfig.endpoints[this.env] || entradeConfig.endpoints.DEMO;
    this.credentials = { ...entradeConfig.credentials, ...options };
    this.token = null;
    this.investorId = this.credentials.investorId || 1000072805;
    this.bankMarginPortfolioId = this.credentials.bankMarginPortfolioId || 34;
    this.isDemo = this.env === 'DEMO';
    this._useInsecureTls = process.env.ENTRADE_TLS_INSECURE === 'true';
    this._insecureAgent = new https.Agent({ rejectUnauthorized: false });
  }

  async _http(requestConfig) {
    const { method = 'get', url, data, ...rest } = requestConfig;
    const send = (extra = {}) => {
      const cfg = { timeout: 10000, ...rest, ...extra };
      if (method.toLowerCase() === 'post') {
        return axios.post(url, data, cfg);
      }
      return axios.get(url, cfg);
    };

    try {
      return await send(this._useInsecureTls ? { httpsAgent: this._insecureAgent } : {});
    } catch (error) {
      if (!this._useInsecureTls && isTlsCertificateError(error)) {
        console.warn(`[Entrade ${this.env}] ⚠️ Lỗi chứng chỉ TLS (${error.code || error.message}), chuyển sang SSL fallback agent để đi lệnh.`);
        this._useInsecureTls = true;
        return await send({ httpsAgent: this._insecureAgent });
      }
      throw error;
    }
  }

  /**
   * Đăng nhập lấy JWT Bearer Token chính thức từ Entrade
   */
  async login() {
    const username = (this.credentials.username || '').toString().trim().replace(/^['"]|['"]$/g, '');
    const password = (this.credentials.password || '').toString().trim().replace(/^['"]|['"]$/g, '');

    if (!username || !password) return { success: false, error: 'Missing Entrade credentials' };

    try {
      const res = await this._http({
        method: 'post',
        url: entradeConfig.endpoints.authUrl,
        data: { username, password },
        timeout: 10000,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });

      if (res.data && res.data.token) {
        this.token = res.data.token;
        try {
          const payload = JSON.parse(Buffer.from(this.token.split('.')[1], 'base64url').toString('utf8'));
          if (payload.investorId && !entradeConfig.credentials.investorIdFromEnv) {
            this.investorId = Number(payload.investorId);
          }
          if (payload.fullName) {
            this.ownerName = payload.fullName;
          }
          if (payload.username) {
            this.loggedInUsername = payload.username;
          }
        } catch (e) { /* ignore JWT parse error */ }
        console.log(`[Entrade ${this.env}] ✅ Đăng nhập thành công! Token đã được cấp.`);
        await this.syncMarginPortfolio();
        return { success: true, token: this.token };
      }
      throw new Error(res.data?.message || 'Login returned no token');
    } catch (error) {
      console.error('[Entrade] Login failed:', error.response?.status || error.code || 'UNKNOWN');
      return { success: false, error: error.response?.data?.message || error.message };
    }
  }

  /**
   * Tự động đồng bộ gói ký quỹ mà người dùng đã chọn trên App Entrade
   */
  async syncMarginPortfolio() {
    try {
      const url = this.config.marginUrl(this.investorId);
      const res = await this._http({
        method: 'get',
        url,
        headers: { Authorization: `Bearer ${this.token}`, 'User-Agent': 'Mozilla/5.0' }
      });
      if (res.data?.data && res.data.data.length > 0) {
        const activePkg = res.data.data[0];
        this.bankMarginPortfolioId = activePkg.id;
        this.activeMarginPackage = activePkg;
        const p0 = activePkg.portfolio?.[0] || {};
        const initPct = ((p0.initialRate || 0.1848) * 100).toFixed(2);
        const maintPct = ((p0.maintenanceRate || 0.1771) * 100).toFixed(2);
        const liqPct = ((p0.liquidateRate || 0.1735) * 100).toFixed(2);
        console.log(`[Entrade] Đồng bộ gói ký quỹ từ App: ${activePkg.name} (ID: ${activePkg.id}) | Cọc ban đầu: ${initPct}% | Gọi ký quỹ (Call Margin): ${maintPct}% | Cắt lỗ xử lý: ${liqPct}%`);
        return activePkg;
      }
      return null;
    } catch (e) {
      console.warn('[Entrade] Không thể đồng bộ gói margin:', e.message);
      return null;
    }
  }

  async _requestWithAuthRetry(fn) {
    if (!this.token) {
      const loginRes = await this.login();
      if (!loginRes.success) throw new Error(loginRes.error || 'Entrade login failed');
    }
    try {
      return await fn();
    } catch (error) {
      if (error.response?.status === 401) {
        console.warn(`[Entrade ${this.env}] 🔄 Token hết hạn (401), đang đăng nhập lại...`);
        const relogin = await this.login();
        if (relogin.success) {
          return await fn();
        }
      }
      throw error;
    }
  }

  /**
   * Lấy số dư và tài sản thực tế từ hệ thống sàn Entrade (Demo hoặc Live)
   */
  async getAccountBalance() {
    try {
      const url = this.config.accountUrl(this.investorId);
      const res = await this._requestWithAuthRetry(() => this._http({
        method: 'get',
        url,
        timeout: 10000,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'User-Agent': 'Mozilla/5.0'
        }
      }));

      const data = res.data || {};
      const totalCash = data.totalCash !== undefined ? data.totalCash : 1000000000;
      
      return {
        success: true,
        investorAccountId: data.id,
        investorId: data.investorId,
        totalCash: totalCash,
        availableCash: totalCash - (data.orderSecure || 0),
        orderSecure: data.orderSecure || 0,
        derivativeDealSecure: data.derivativeDealSecure || 0,
        raw: data
      };
    } catch (error) {
      console.error(`[Entrade] Lỗi lấy số dư tài khoản:`, error.response?.data || error.message);
      return {
        success: false,
        totalCash: 1000000000,
        availableCash: 1000000000
      };
    }
  }

  /**
   * Lấy danh sách lệnh trên sàn Entrade
   */
  async getOrders() {
    try {
      const url = `${this.config.ordersUrl}?investorId=${this.investorId}`;
      const res = await this._requestWithAuthRetry(() => this._http({
        method: 'get',
        url,
        timeout: 10000,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'User-Agent': 'Mozilla/5.0'
        }
      }));
      return res.data?.data || [];
    } catch (error) {
      console.error(`[Entrade] Lỗi lấy sổ lệnh:`, error.response?.data || error.message);
      return [];
    }
  }

  /**
   * Lấy danh sách vị thế (deals) đang mở trên sàn Entrade
   */
  async getDeals() {
    try {
      const url = `${this.config.baseUrl}/derivative/deals?investorId=${this.investorId}`;
      const res = await this._requestWithAuthRetry(() => this._http({
        method: 'get',
        url,
        timeout: 10000,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'User-Agent': 'Mozilla/5.0'
        }
      }));
      return res.data?.data || [];
    } catch (error) {
      console.error(`[Entrade] Lỗi lấy vị thế (deals):`, error.response?.data || error.message);
      return [];
    }
  }

  /**
   * Đặt lệnh Mở / Đóng vị thế trực tiếp lên hệ thống Entrade (Trừ thẳng vào tài khoản của bạn)
   * @param {object} order - { symbol: '41I1GC000', side: 'LONG'|'SHORT', price: number, quantity: number, orderType: 'LO'|'MTL' }
   */
  async placeOrder(order) {
    const orderType = order.orderType ?? 'LO';
    const quantity = order.quantity ?? 1;
    const direction = typeof order.side === 'string' ? order.side.toUpperCase() : null;
    if (!['LO', 'MTL'].includes(orderType) || !['LONG', 'SHORT'].includes(direction) ||
        !Number.isInteger(quantity) || quantity <= 0 ||
        (orderType === 'LO' && (!Number.isFinite(order.price) || order.price <= 0))) {
      return { success: false, error: 'Invalid order type, side, quantity, or limit price' };
    }
    if (!this.token) {
      const login = await this.login();
      if (!login.success) return login;
    }

    const buildPayload = () => ({
      bankMarginPortfolioId: this.bankMarginPortfolioId,
      investorId: this.investorId,
      symbol: order.symbol || 'VN30F1M',
      orderType,
      side: direction === 'LONG' ? 'NB' : 'NS',
      quantity,
      ...(orderType === 'LO' ? { price: order.price } : {}),
    });

    try {
      const res = await this._requestWithAuthRetry(() => this._http({
        method: 'post',
        url: this.config.ordersUrl,
        data: buildPayload(),
        timeout: 10000,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0'
        }
      }));

      console.log(`[Entrade ${this.env}] ✅ Lệnh đã được sàn tiếp nhận thành công!`);
      return { success: true, order: res.data };
    } catch (error) {
      const errData = error.response?.data;
      console.error(`[Entrade ${this.env}] ⚠️ Phản hồi từ sàn:`, errData || error.message);
      return { 
        success: false, 
        error: errData?.message || error.message,
        detail: errData
      };
    }
  }
}

module.exports = EntradeClient;
