/**
 * Entrade Configuration (Product App Entrade - cọc 5%)
 * Kết nối CHÍNH XÁC tới hệ thống Entrade API thật:
 *  - Môi trường DEMO: https://services.entrade.com.vn/papertrade-entrade-api (Trừ thẳng vào 1 TỶ vốn Demo của App)
 *  - Môi trường LIVE: https://services.entrade.com.vn/entrade-api (Đánh bằng tiền thật)
 */

require('dotenv').config();

const entradeConfig = {
  // Môi trường: 'DEMO' (Khuyên dùng trước) hoặc 'LIVE'
  environment: process.env.ENTRADE_ENV || 'DEMO',

  // API Endpoints chính thức của Entrade App
  endpoints: {
    authUrl: 'https://services.entrade.com.vn/entrade-api/v2/auth',
    
    // Tách biệt hoàn toàn giữa Demo (PaperTrade) và Real (Live)
    DEMO: {
      baseUrl: 'https://services.entrade.com.vn/papertrade-entrade-api',
      ordersUrl: 'https://services.entrade.com.vn/papertrade-entrade-api/derivative/orders',
      accountUrl: (investorId) => `https://services.entrade.com.vn/papertrade-entrade-api/investors/${investorId}/investor_account`,
      balanceUrl: (investorId) => `https://services.entrade.com.vn/papertrade-entrade-api/account_balances/${investorId}`,
      marginUrl: (investorId) => `https://services.entrade.com.vn/papertrade-entrade-api/investors/${investorId}/derivative_margin_portfolios`,
    },
    LIVE: {
      baseUrl: 'https://services.entrade.com.vn/entrade-api',
      ordersUrl: 'https://services.entrade.com.vn/entrade-api/derivative/orders',
      accountUrl: (investorId) => `https://services.entrade.com.vn/entrade-api/investors/${investorId}/investor_account`,
      balanceUrl: (investorId) => `https://services.entrade.com.vn/entrade-api/account_balances/${investorId}`,
      marginUrl: (investorId) => `https://services.entrade.com.vn/entrade-api/investors/${investorId}/derivative_margin_portfolios`,
    }
  },

  // Thông tin định danh tài khoản Entrade
  credentials: {
    username: (process.env.ENTRADE_USERNAME || 'pdchien97@gmail.com').toString().trim().replace(/^['"]|['"]$/g, ''),
    password: (process.env.ENTRADE_PASSWORD || '200597Cc$').toString().trim().replace(/^['"]|['"]$/g, ''),
    investorId: process.env.ENTRADE_INVESTOR_ID ? parseInt(process.env.ENTRADE_INVESTOR_ID) : 1000072805,
    investorIdFromEnv: Boolean(process.env.ENTRADE_INVESTOR_ID),
    investorAccountIdDemo: 1000076317,
    investorAccountIdLive: 1000069866,
    bankMarginPortfolioId: 34, // Gói ký quỹ phái sinh Entrade
    ownerName: 'Phạm Đức Chiến',
    chatIdTradingDemo: process.env.TELEGRAM_CHAT_ID_TRADING_DEMO || '-5509642518',
  },

  // Quy tắc Quản trị rủi ro & Khóa Lợi Nhuận Thép (Profit Lock Guard)
  riskRules: {
    marginPerContract: 35000000, // Ký quỹ thực tế tỷ lệ 18.48% (~30-40 triệu / 1 HĐ VN30F)
    initialRate: 0.1848,        // Tỷ lệ ký quỹ ban đầu 18.48% (Gói 34 Entrade)
    maintenanceRate: 0.1771,    // Tỷ lệ duy trì 17.71%
    liquidateRate: 0.1735,      // Tỷ lệ giải chấp 17.35%
    tradingFeeRate: 12850,      // Phí giao dịch sàn 12.850 đ/HĐ
    taxFeePerContract: 0.6,     // Thuế phí 2 chiều ước tính ~0.6đ/hợp đồng
    lockTriggerPoint: 4.5,      // Đánh theo vùng/sóng: dời hòa +1.0đ khi lãi đạt +4.5đ (bảo vệ lệnh đã chạy +4.5đ không đảo thành âm)
    lockGuaranteedProfit: 1.0,  // Dời SL khóa +1.0đ (lãi ròng dương chắc chắn sau phí 0.6đ)

    // Các nấc dời SL theo sóng lớn & vùng cấu trúc
    step1_profit: 7.5,
    step1_lock: 4.2,

    step2_profit: 9.5,
    step2_lock: 6.5,

    step3_profit: 12.0,
    step3_lock: 8.5,

    trailingTriggerPoint: 13.0, // Sóng lớn >= 13đ mới bật Trailing
    trailingDistance: 2.8,      // Trailing cách đỉnh lãi 2.8đ
    minInitialSL: 3.5,          // SL tối thiểu 3.5đ (né vùng quét râu 1.5-2.5đ của lái)
    maxInitialSL: 5.8,          // SL tối đa 5.8đ theo vùng S/R / Fibo / Đỉnh-Đáy 5M-1M
    closeConfirmInitialSL: true,// Xác nhận cắt SL ban đầu theo đóng nến 1M (chống râu quét ảo)
    emergencyHardSLBuffer: 1.2, // Cắt khẩn cấp tức thì nếu giật quá SL ban đầu thêm 1.2đ
  },

  strategyRules: {
    srLookbackDays: 1,
    basisWeight: 0.08,
    fibonacciLevels: [0.382, 0.500, 0.618, 0.786],
    rsiOverbought: 75,
    rsiOversold: 25,
  }
};

module.exports = entradeConfig;
