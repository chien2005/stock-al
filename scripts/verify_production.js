/**
 * Production Verification Test Suite
 * Kiểm tra toàn diện mọi module phái sinh, kết nối Entrade, Telegram và logic tính toán
 */

require('dotenv').config();
const path = require('path');
const EntradeClient = require('../src/entrade/entradeClient');
const entradeConfig = require('../src/entrade/entradeConfig');
const ProfitLockGuard = require('../src/entrade/profitLockGuard');
const AutonomousDayManager = require('../src/entrade/autonomousDayManager');
const predictiveEntry = require('../src/derivatives/predictiveEntry');
const dominanceClassifier = require('../src/derivatives/dominanceClassifier');
const marketStructure = require('../src/derivatives/marketStructure');
const tradeDecision = require('../src/derivatives/tradeDecision');
const { config } = require('../src/config');

async function runProductionTests() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('🧪 BẮT ĐẦU CHẠY PRODUCTION TEST SUITE CHO VN-STOCK-BOT v8.2');
  console.log('═══════════════════════════════════════════════════════════════\n');

  let passed = 0;
  let failed = 0;

  function assert(condition, testName, detail = '') {
    if (condition) {
      console.log(`✅ [PASS] ${testName}`);
      passed++;
    } else {
      console.error(`❌ [FAIL] ${testName}: ${detail}`);
      failed++;
    }
  }

  // 1. Kiểm tra Cấu hình & Telegram
  console.log('--- 1. CẤU HÌNH & TELEGRAM ROUTING ---');
  assert(config.telegram.chatIdTradingDemo === '-5509642518', 'Chat ID Trading Demo chuẩn (-5509642518)');
  assert(config.telegram.disableLegacyPsNoti === false, 'Thông báo tín hiệu nhóm PS bật mặc định (disableLegacyPsNoti: false)');
  assert(config.aiTradingNotifyFillCloseOnly === true, 'Chế độ chỉ bắn noti khi Khớp lệnh & Đóng lệnh (tắt spam theo dõi ngầm)');
  assert(config.executionMode === 'DEMO', 'Execution Mode mặc định DEMO cho Render (LIVE bị khóa cứng)');

  // 2. Kiểm tra Entrade Client & Strict TLS Authentication
  console.log('\n--- 2. ENTRADE CLIENT & KẾT NỐI SÀN ---');
  const client = new EntradeClient();
  if (entradeConfig.credentials.username && entradeConfig.credentials.password) {
    const loginRes = await client.login();
    assert(loginRes.success === true, 'Đăng nhập Entrade Demo Strict TLS thành công');
    if (loginRes.success) {
      const bal = await client.getAccountBalance();
      assert(bal.success === true && bal.totalCash >= 0, `Đồng bộ số dư Entrade thành công (Số dư: ${bal.totalCash.toLocaleString('vi-VN')} đ)`);
      assert(Number.isInteger(client.bankMarginPortfolioId), `Đồng bộ gói ký quỹ thành công (Package ID: ${client.bankMarginPortfolioId})`);
    }
  } else {
    console.log('ℹ️ [SKIP LIVE LOGIN] Bỏ qua kết nối mạng Entrade do không có ENTRADE_USERNAME/PASSWORD trong môi trường test cục bộ');
  }

  // 3. Kiểm tra ProfitLockGuard (V14.1 FR-04: TP1 +4.5đ -> dời SL lên entry - 0.3R; TP2 +6.5đ -> dời SL giá vốn +4.0đ)
  console.log('\n--- 3. PROFIT LOCK GUARD ---');
  const mockPosition = {
    id: 'TEST-001',
    side: 'LONG',
    entryPrice: 1780.0,
    initialSL: 1776.0, // SL theo vùng 4.0đ (R = 4.0đ)
    currentSL: 1776.0,
    maxProfitReached: 0,
    openTime: new Date()
  };
  const guard = new ProfitLockGuard(mockPosition);

  // Giá lên +3.0đ (1783.0) -> Phải HOLD giữ lệnh cho sóng chạy, chưa tới TP1 (+4.5đ)
  const holdMid = guard.evaluatePriceTick(1783.0);
  assert(holdMid.action === 'HOLD', 'Không chốt/khóa non ở mức +3.0đ (chờ TP1 +4.5đ theo FR-04)');

  // Test râu quét chạm nhẹ SL ban đầu (1776.0) khi chưa khóa lãi -> KHÔNG cắt non theo râu (chỉ cắt khi đóng nến hoặc chạm HardStop)
  const wickShield = guard.evaluatePriceTick(1776.0);
  assert(wickShield.action === 'HOLD', 'Stop-Hunt Shield: Râu giật chạm SL ban đầu 1776.0 không bị quét oan intra-minute');

  // Test xác nhận đóng nến 1M phá SL -> Cắt đúng cấu trúc
  const closeBreak = guard.evaluateCandleCloseSL(1775.8);
  assert(closeBreak.action === 'STOP_OUT', 'Xác nhận đóng nến 1M phá SL 1776.0 -> STOP_OUT');

  // Test giá lên +4.5đ (1784.5) -> TP1 dời SL về entry - 0.3R (1780.0 - 1.2 = 1778.8)
  const lock1 = guard.evaluatePriceTick(1784.5);
  assert(lock1.action === 'UPDATE_SL' && lock1.newSL === 1778.8, `TP1 (+4.5đ) -> Dời SL lên entry - 0.3R (1778.8), got ${lock1.newSL}`);

  // Test giá lên +6.5đ (1786.5) -> TP2 nâng SL về giá vốn +4.0đ (1784.0)
  const lock2 = guard.evaluatePriceTick(1786.5);
  assert(lock2.action === 'UPDATE_SL' && lock2.newSL === 1784.0, 'TP2 (+6.5đ) -> Dời SL về giá vốn +4.0đ (1784.0)');

  // 4. Kiểm tra AutonomousDayManager V11 OMS & Quản trị lãi ngày (2tr-3tr3 hạ 50% dương vốn, >3tr3 nghỉ, không giới hạn số lệnh)
  console.log('\n--- 4. AUTONOMOUS DAY MANAGER V11 OMS & SILENT TRACKING ---');
  const dayMgr = new AutonomousDayManager({ client });
  assert(dayMgr.defaultContracts === 5 && entradeConfig.riskRules.maxContracts >= 5, 'Mặc định mở 5 HĐ/lệnh (defaultContracts = 5, maxContracts >= 5)');
  assert(dayMgr.maxConsecutiveLosses === null, 'Machine Mode: Không tự nghỉ theo chuỗi lỗ hay gỡ hòa (maxConsecutiveLosses = null)');
  assert(entradeConfig.riskRules.dailyProfitHalfSizeMinVnd === 2000000 && entradeConfig.riskRules.dailyProfitStopVnd === 3300000, 'Quản trị lãi ngày: 2tr–3tr3 đi 50% khóa dương vốn sau SL, > 3tr3 mới nghỉ');
  assert(entradeConfig.riskRules.halfSlCutEnabled === false, 'Tắt mặc định halfSlCutEnabled (không cắt non ở -2đ theo FR-04)');
  assert(entradeConfig.riskRules.demoMinDailyTradesEnabled === false, 'Tắt mặc định demoMinDailyTradesEnabled (chấm dứt ép lệnh 13:45-14:15 theo FR-04)');
  assert(dayMgr.notifyFillAndCloseOnly === true, 'DayManager chạy ngầm theo dõi/dời SL, chỉ bắn noti khi Khớp & Đóng lệnh');

  const invalidGeom = tradeDecision.generateTradePlan(1770, 'LONG', '1M', {
    atr: 2,
    atr5m: 3,
    slAnchor: 1762,
    keyLevels: [{ type: 'SUPPORT', price: 1762 }],
  });
  assert(invalidGeom.valid === false && invalidGeom.status === 'NO_TRADE_RISK_GEOMETRY', 'StopGeometry V11 chặn clamp SL sai vùng cấu trúc (A01)');

  // 5. Kiểm tra PredictiveEntry Wyckoff & Anti-Climax
  console.log('\n--- 5. PREDICTIVE ENTRY (WYCKOFF & ANTI-CLIMAX) ---');
  // Sample spring candle
  const springCandle = {
    timestamp: 1732520000,
    time: '10:15:00',
    open: 1785.0,
    high: 1785.5,
    low: 1782.0,
    close: 1784.8,
    volume: 2400,
    isGreen: false,
    body: 0.2,
    upperWick: 0.5,
    lowerWick: 2.8 // Râu dưới dài 2.8đ
  };
  const mockHistorical = [
    { open: 1789, close: 1787, isGreen: false, volume: 800 },
    { open: 1787, close: 1785, isGreen: false, volume: 850 },
    springCandle
  ];
  const mockPriceMap = {
    levels: [
      { price: 1782.5, type: 'SUPPORT', label: 'Key Support 1782.5' }
    ],
    vwap: 1786.0
  };

  const predRes = predictiveEntry.analyzePredictiveEntry({
    candle: springCandle,
    allCandles: Array(15).fill(mockHistorical[0]).concat([mockHistorical[1], springCandle]),
    flowData: null,
    marketStructureData: mockPriceMap,
    dominanceResult: null,
    volMA20: 900 // VolRatio = 2.66x MA20
  });

  assert(predRes && predRes.signal && predRes.signal.type === 'SPRING', 'Nhận diện SPRING thành công dù Vol > 2.5x MA20 (không bị Anti-Climax chặn sai)');
  assert(predRes.signal.slDistance >= 3.5 && predRes.signal.slDistance <= 6.8, `Stoploss Spring đặt thoáng theo vùng (SL Distance: ${predRes?.signal?.slDistance}đ)`);

  // 6. Kiểm tra Trade Plan theo vùng S/R & Fibo
  console.log('\n--- 6. TRADE DECISION PLAN GENERATOR ---');
  const plan = tradeDecision.generateTradePlan(1785.0, 'LONG', '1M', {
    atr: 2.5,
    setupType: 'SPRING',
    swingLows: [1782.0],
    fiboZones: { low: 1780.0, f618: 1783.5, f500: 1787.0, f382: 1791.0, high: 1796.0 },
  });
  assert(plan.slDistance >= 3.5 && plan.slDistance <= 6.8 && plan.tp1Distance >= 4.5 && plan.tp2Distance >= 8.5, `Kế hoạch theo vùng thoáng chuẩn R:R (SL: ${plan.sl} [-${plan.slDistance}đ], TP1: +${plan.tp1Distance}đ, TP2: +${plan.tp2Distance}đ)`);

  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log(`🏁 KẾT QUẢ TEST: ${passed} PASSED | ${failed} FAILED`);
  console.log('═══════════════════════════════════════════════════════════════\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runProductionTests().catch(e => {
  console.error('Lỗi nghiêm trọng trong quá trình test:', e);
  process.exit(1);
});
