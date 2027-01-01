/**
 * AI STOCK HUNTER - Configuration v3.0
 * Nâng cấp V3.0:
 * - In-memory cache 1D + Incremental 15m cache (Top 30 ứng viên + Held + SpecialWatch)
 * - Mở khóa Universe 2 tầng (Tier A Verified / Tier B Auto-Screened Liquid >= 25 tỷ)
 * - Lịch phiên chuẩn T+2.5 VN: 09:30 (No-Chase) | 11:30 | 13:30 | 14:00 | 14:20 (Pre-ATC) | 14:50 (EOD)
 * - Tiered Risk Sizing tối ưu cho vốn 60tr–500tr+ & Partial Take-Profit TP1
 * - Tích hợp Smart Money (Khối ngoại 10D + Tự doanh), Sự kiện GDKHQ, Macro 08:00 & VN30F Basis
 */

const HOLIDAYS_BY_YEAR = {
  2026: [
    '2026-01-01',
    '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20',
    '2026-04-26', '2026-04-27', '2026-04-30', '2026-05-01',
    '2026-09-02',
    '2026-11-24', // HNX notice 60023839: Viet Nam Culture Day
  ],
  2027: [
    '2027-01-01',
    '2027-02-05', '2027-02-08', '2027-02-09', '2027-02-10', '2027-02-11', // Tết Đinh Mùi (ước lượng chuẩn lịch âm)
    '2027-04-16', // Giỗ Tổ Hùng Vương (10/3 âm lịch)
    '2027-04-30', '2027-05-03', // 30/4 - 01/5 (nghỉ bù T2 03/05)
    '2027-09-02', '2027-09-03', // Quốc khánh 2/9
    '2027-11-24',
  ],
  2028: [
    '2028-01-03', // Tết Dương lịch nghỉ bù
    '2028-01-25', '2028-01-26', '2028-01-27', '2028-01-28', '2028-01-31', // Tết Mậu Thân
    '2028-04-04', // Giỗ Tổ Hùng Vương
    '2028-05-01', '2028-05-02', // 30/4 - 01/5
    '2028-09-01', '2028-09-04', // Quốc khánh 2/9
    '2028-11-24',
  ],
};

const ALL_HOLIDAYS = Object.values(HOLIDAYS_BY_YEAR).flat();

const STOCK_HUNTER_CONFIG = {
  schemaVersion: '6.1',
  ruleVersion: '6.1.0',
  mode: (process.env.SH_MODE || 'paper').toLowerCase(), // 'research' | 'paper' | 'live_advisory'

  market: {
    timezone: process.env.TZ || 'Asia/Ho_Chi_Minh',
    scanIntervalMinutes: 15,
    reports: ['08:10', '09:30', '11:30', '13:30', '14:00', '14:20', '14:50'],
    earlyNoChaseBeforeHhmm: 945, // Không giục mua đuổi trước 09:45
    finalBarOnly: true,
    minUniverseCoverage: 0.92,   // V3.0: Cho phép tối đa ~10 mã lỗi lẻ/tạm ngừng GD không khóa toàn sàn
    minMarketCoverage: 0.90,
    fastGuardianPollSeconds: 45,
    staleQuoteSeconds: 90,
    dailyLookbackDays: 1150,       // V6.0: 1,150 ngày (~3.2 năm) cho Đỉnh/Đáy chu kỳ 2N + Fibo & Bollinger Tuần/Tháng
    intraday15mLookbackDays: 45,   // 45 ngày lần đầu; sau đó incremental 2 ngày
    intraday15mIncrementalDays: 2,
    scanAll15mUniverse: process.env.SH_SCAN_ALL_15M === 'true', // V3.0 mặc định false -> Top 30 + Held + SpecialWatch
    max15mCandidates: 30,
    holidaysByYear: HOLIDAYS_BY_YEAR,
    holidays: ALL_HOLIDAYS,
  },

  universe: {
    version: 'seed-2026.12-v3.0',
    targetMin: 100,
    targetMax: 150,
    supportedExchanges: ['HOSE', 'HNX'],
    minPriceVnd: 5000,
    // V3.1 Adaptive Liquidity: Không cố định cứng 20-25 tỷ -> tự động co giãn theo trung vị thanh khoản thị trường + MA9/MA20/MA50 của từng mã
    absoluteMinMatchedValueVnd: 3_000_000_000,    // Sàn chống bo cung tuyệt đối: 3 tỷ/phiên
    dynamicLiqRatioOfUniverseMedian: 0.22,        // 22% trung vị GTGD 20 phiên toàn rổ
    dynamicLiqFloorVnd: 4_000_000_000,            // Sàn động khi TT siêu cạn: 4 tỷ/phiên
    dynamicLiqCapVnd: 20_000_000_000,             // Trần động khi TT bùng nổ: 20 tỷ/phiên
    minMedianMatchedValue20dVnd: 10_000_000_000,  // Fallback mặc định khi đánh giá đơn lẻ 1 mã không có bối cảnh toàn rổ
    tierBMinPriceVnd: 7000,
    tierBDynamicLiqRatio: 0.25,                   // 25% trung vị GTGD 20 phiên toàn rổ
    tierBDynamicLiqFloorVnd: 5_000_000_000,       // Sàn động Tier B khi TT cạn: 5 tỷ/phiên
    tierBDynamicLiqCapVnd: 25_000_000_000,        // Trần động Tier B khi TT sôi động: 25 tỷ/phiên
    tierBMinMedianValue20dVnd: 10_000_000_000,    // Fallback đơn lẻ cho Tier B
    tierBMinDailyBars: 120,
    minMarketCapVnd: 3_000_000_000_000,          // 3,000 tỷ VND
    minQualityScore: 65,
    minQualityCoverage: 0.80,
    requireVerifiedQualityProfile: process.env.SH_REQUIRE_VERIFIED_QUALITY === 'true',
    minDailyBars: 60,
    idealDailyBars: 250,
    minWeeklyBars: 40,
  },

  risk: {
    initialNavVnd: parseInt(process.env.SH_INITIAL_NAV || '60000000', 10),
    marginEnabled: false,
    lotSize: 100,
    // Tiered risk sizing theo quy mô vốn (NAV <= 100tr tối ưu cho lô 100 cp VN30)
    smallAccountNavThresholdVnd: 100_000_000,
    smallAccountRiskPerTrade: parseFloat(process.env.SH_RISK_PER_TRADE || '0.01'), // 1.0% = 600k với NAV 60tr
    smallAccountReversalRiskPerTrade: 0.006, // 0.6% = 360k với NAV 60tr
    smallAccountMaxPositions: 3,
    smallAccountMaxSymbolExposure: 0.40,
    smallAccountMaxPlannedOpenRisk: 0.035,
    // Cấu hình chuẩn cho NAV > 100tr
    maxPositions: 4,
    maxSymbolExposure: 0.35,
    tierBMaxSymbolExposure: 0.25,
    maxClusterExposure: 0.40,
    riskPerTrade: parseFloat(process.env.SH_RISK_PER_TRADE_LARGE || '0.006'),
    reversalRiskPerTrade: 0.0035,
    maxPlannedOpenRisk: 0.025,
    maxStressedLoss: 0.055,
    advisoryMinLotMaxRiskPct: 0.0125, // Cho phép hiển thị 1 lô tối thiểu nếu điểm >= 85 & rủi ro <= 1.25% NAV
    maxInitialStopPct: 0.055, // V3.0 Calibrated: 5.5% phù hợp biên HOSE 7%, tránh bị quét râu oan ở 4%
    minInitialStopPct: 0.015,
    tPlus2StressShockPct: 0.14,
    dailyLossGuard: 0.02,
    weeklyLossGuard: 0.04,
    drawdownReview: 0.05,
    drawdownKill: 0.08,
    maxHoldSessions: 19,
    maxHoldCalendarDays: 29,
    partialTp1MinGrossPct: 6.0,
    partialTp1SellRatio: 0.5,
    noAveragingDown: true,
    neverLowerStop: true,
    requireAvailableQuantityToExit: true,
    buyFeeRate: parseFloat(process.env.SH_BUY_FEE || '0.0015'),
    sellFeeRate: parseFloat(process.env.SH_SELL_FEE || '0.0015'),
    sellTaxRate: 0.001,
    exitSlippageBuffer: 0.0015,
  },

  strategies: {
    buyScoreMin: 70,
    minCriteriaPct: 60, // V5.1 Anti-Overfiltering: 6/10 tiêu chí mềm thay vì ép cứng 7/10 AND (vẫn giữ điểm >= 70, R:R >= 1.5 & Hard Gates)
    watchScoreMin: 60,
    reversalScoreMin: 80,
    minRrNet: 1.5,
    reversalMinRrNet: 2.0,
    minRoomPct: 0.03,
    maxEntryChaseAtr: 0.5,
    maxSingleDayGainChase: 5.5,
    reversalLiveEnabled: process.env.SH_ENABLE_REVERSAL_LIVE === 'true',
    gapLiveEnabled: false,
    signalTtlMinutes: 30,
    specialWatchB2TimeoutSessions: 8, // V3.0: Mở rộng cửa sổ Đáy 2 từ 3 -> 8 phiên
  },

  smartMoney: {
    foreignIntradayDumpVnd: -50_000_000_000,   // -50 tỷ trong phiên
    foreignIntradaySharePct: -20,              // hoặc bán ròng >= 20% GTGD phiên
    foreignConsecutiveSellVetoDays: 5,         // Bán ròng >= 5 phiên liên tiếp
    foreign5dDumpVnd: -100_000_000_000,        // Tổng 5 phiên <= -100 tỷ
    foreignAccumulationMinDays: 3,             // Gom ròng >= 3 phiên liên tiếp
  },

  features: {
    maPeriods: [20, 50],
    atrPeriod: 14,
    rsiPeriod: 14,
    rvolHistorySessions: 20,
    minRvolHistory: 15,
    minSameSlot15mSessions: 15,
    pivotLeftBars: 2,
    pivotRightBars: 2,
    zoneClusterAtrFactor: 0.3,
  },

  notifications: {
    topBuy: 10,
    topTPlusRanked: 10,
    maxTop10PerSector: 3,
    topWatch: 10,
    topSpecialWatch: 10,
    topAvoid: 10,
    topEarlyRadar: 6,
    alertReminderMinutes: 15,
    buyDuplicateCooldownMinutes: 24 * 60, // Tối đa 1 Compact BUY Alert / mã / chiến lược / ngày
    shockCooldownMinutes: 45,
    newsAlertMinStrength: parseInt(process.env.NEWS_ALERT_MIN_STRENGTH || '8', 10),
    newsMaxPushAgeGlobalMinutes: parseInt(process.env.NEWS_MAX_PUSH_AGE_GLOBAL_MIN || '45', 10),
    newsMaxPushAgeVnMinutes: parseInt(process.env.NEWS_MAX_PUSH_AGE_VN_MIN || '75', 10),
    newsSilentCollectOnly: process.env.NEWS_SILENT_COLLECT_ONLY !== 'false', // Mặc định true: lưu ngầm 24/7, chỉ bắn tổng hợp 07:55 & 20:00
    newsCacheTtlHours: parseInt(process.env.NEWS_CACHE_TTL_HOURS || '24', 10),
  },

  // V4.0/V5.3: Proactive Inflection, ATR-Normalized Patterns & 24/7 Silent News Notes + 2x/Day AI Digest
  proactive: {
    shockPollMinutes: 3,
    newsPollSeconds: Math.max(30, parseInt(process.env.NEWS_POLL_INTERVAL_SECONDS || '120', 10)),
    newsPollMinutes: 2,
    earlyRadarSlots: ['10:30', '13:45', '14:10'],
    shockBreadthFlipPct: 0.30,       // >= 30% mã bật >= 0.5*ATR trong 15 phút
    shockReboundCountMin: 25,        // hoặc >= 25 mã rút chân >= 1.1*ATR / đảo đỏ->xanh
    shockVolAccelMin: 1.50,          // tốc độ Vol 15p tăng >= 1.5x
    bearShockBuyLockMinutes: 45,     // khóa BUY 45p khi có INTRADAY_BEAR_SHOCK
    dropEventAtrMult: 1.15,          // Cú đạp mạnh = >= 1.15 * ATR14 (không fix cứng %)
    reboundAtrMult: 1.05,            // Rút chân thật = >= 1.05 * ATR14 (tối thiểu 1.6%)
    maxChaseAtrFromOpen: 1.90,       // Chặn đuổi giá khi vượt quá 1.9 * ATR14 từ giá mở cửa
    ma9BandLowerAtr: -0.35,          // Vùng bám MA9 phía dưới (-0.35 ATR)
    ma9BandUpperAtr: 1.00,           // Vùng bám MA9 phía trên (+1.0 ATR)
    vcpContractionMaxRatio: 0.85,    // ATR5 / ATR20 <= 0.85
    upDownVolRatioMin: 1.35,         // Cầu mạnh / Cung ít: Vol xanh >= 1.35x Vol đỏ
    shakeoutConfirmScoreMin: 65,     // Điểm Shakeout tối thiểu để mở khóa S08
    shakeoutProbationScoreMin: 50,   // Điểm đưa vào SHAKEOUT_PROBATION (Early Radar)
    earlyTrancheRatioWeakMkt: 0.50,  // Nhịp 1 thăm dò 50% size cho S08/S09/S10 khi TT yếu/sideway
    earlyTrancheRatioReversal: 0.50, // Nhịp 1 thăm dò 50% size cho S09 Intraday Reversal
  },

  // V6.0: Morning 08:10 Tri-Tier Hunter (T+ DNA | Trung Hạn Định Giá | Bắt Đáy Sớm Buffett + List Chuẩn Bị Bắt Đáy)
  triTierMorning: {
    enabled: process.env.SH_TRITIER_ENABLED !== 'false',
    preMarketRefreshCron: process.env.SH_PREMARKET_CRON || '2 8 * * 1-5',
    morningReportCron: process.env.SH_MORNING_TRITIER_CRON || '10 8 * * 1-5',
    // Tầng 1: Trading T+ theo DNA Chặt/Lỏng & Khiên giữ Top MA9+MA20
    tightDnaMaxAtrPct: 2.35,         // FPT (biên chặt), VNM, ACB, VCB, MBB, REE...
    looseDnaMinAtrPct: 3.00,         // BSI, FTS, CTS, VIX, HSG, NKG, FRT...
    tightDnaMaxWhipsaw: 0.24,
    looseDnaMinWhipsaw: 0.28,
    maxTightBaseWidth15dPct: 15.0,   // Bắt buộc nền tích lũy 15p <= 15% trước cây nổ trần cho mã DNA lỏng
    maxPreSurgeDistMa20Pct: 6.5,     // Trước khi trần không được kéo rướn xa MA20 > 6.5%
    leaderPersistenceBonusPts: 10,   // Khiên giữ Top cho mã khỏe kép Giá >= MA9 >= MA20 hướng lên
    topTPlusDisplayCount: 6,
    // Tầng 2: Trung hạn (3-9 tháng) Nền tảng tốt & Định giá chiết khấu
    mediumTermMinDiscount2YPct: -18.0,
    mediumTermMaxPercentile3Y: 0.45,
    topMediumTermDisplayCount: 5,
    // Tầng 3A & 3B: Bắt đáy sớm Buffett (Weekly/Monthly Fibo & Bollinger + Anti-Shark Undercut)
    bottomDeepFiboMax: 0.382,        // Vùng Fibo chu kỳ 0.00 - 0.382 (tương ứng thoái lui >= 61.8% sóng tăng)
    bottomPrimeFiboMax: 0.236,       // Vùng Fibo 0.236 cực sâu
    weeklyBbTouchBufferPct: 2.2,     // Chạm hoặc nằm trong +2.2% phía trên Lower Bollinger Band Tuần
    prepareBottomMaxDistPct: 7.5,    // Tầng 3B (Chuẩn bị bắt đáy): Cách vùng BB Tuần / Fibo <= 7.5%
    bottomWeeklyRsiMax: 37,
    bottomDailyRsiMax: 31,
    bottomTrancheWeights: [0.30, 0.30, 0.40], // Gom 3 nhịp 30% - 30% - 40%
    bottomUndercutAddDropPct: -6.0,           // Nhịp 2 khi cá mập đạp rũ thêm -6% hoặc đánh thủng giả Đáy 1
    bottomHarvestTp1Pct: 15.0,                // Thu hoạch 50% tại sóng hồi +15%
    bottomHarvestTp2Pct: 28.0,                // Thu hoạch 50% còn lại tại sóng hồi +28% (khóa lãi +5% sau TP1)
    bottomRunnerProfitLockPct: 5.0,
    bottomCatastropheStopPct: -17.5,          // Cắt lỗ bảo hiểm thảm họa -17.5% từ giá vốn TB
    bottomMaxPortfolioAllocPct: 0.35,         // Tối đa 35% NAV cho tổng sổ Bắt đáy sớm
    bottomMaxPerSymbolAllocPct: 0.12,         // Tối đa 12% NAV / mã bắt đáy
    topActiveBottomDisplayCount: 6,
    topPrepareBottomDisplayCount: 6,
    intradayTriggerAlertEnabled: process.env.SH_TRITIER_INTRADAY_ALERT !== 'false',
  },

  // V6.1: Trước phiên (TPlus_AM_YYYYMMDD) • Trong phiên (Snapshot) • Sau phiên (Sổ V1 60tr + TOP 1 DAILY V6 + Backtest 5 yếu tố & ATC)
  v61: {
    enabled: process.env.SH_V61_ENABLED !== 'false',
    morningLockCron: process.env.SH_V61_MORNING_CRON || '10 8 * * 1-5',
    afterMarketCron: process.env.SH_V61_AFTER_MARKET_CRON || '10 15 * * 1-5',
    buyFeeRate: 0.002,              // 0.20% mua trọn gói
    sellFeeRate: 0.003,             // 0.30% bán trọn gói (gồm thuế + trượt giá giả định)
    v1InitialCapitalVnd: 60_000_000,
    v1GenesisDate: '2026-12-30',
    v1MaxOpenPositions: 2,
    v1MaxPerSector: 1,
    v1MaxAllocPct: 0.20,
    v1MaxRiskPct: 0.005,
    v1LotMultiple: 200,
    v1DrawdownLockPct: 0.05,
    v1MaxHoldSessions: 10,
    v6LotShares: 100,
    v6TargetNetPct: 0.02,
    v6StopNetPct: -0.02,
    v6MaxHoldSessions: 5,
    v6ForceEdgeMinScore: 62,
    proseWordBudget: 80,
    m5CrossCheckNonVn30: process.env.SH_V61_M5_CROSSCHECK !== 'false',
  },
};

module.exports = { STOCK_HUNTER_CONFIG, HOLIDAYS_BY_YEAR };
