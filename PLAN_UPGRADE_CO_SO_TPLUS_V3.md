# KẾ HOẠCH NÂNG CẤP TOÀN DIỆN HỆ THỐNG CHỨNG KHOÁN CƠ SỞ ĐÁNH T+ (AI STOCK HUNTER V3.0)

> **Ngày lập kế hoạch:** 12/12/2026  
> **Phạm vi review:** Toàn bộ 25 file trong `src/stock_hunter/`, lịch chạy trong `src/index.js`, lệnh tương tác trong `src/botHandler.js`, dữ liệu vĩ mô trong `src/globalMarketService.js`, vận tải Telegram `src/telegramService.js`, đặc tả gốc `PLAN_AI_TRADING_CO_SO_TPLUS.md` (v1.0), quy chuẩn quỹ `.agents/skills/stock-analysis/SKILL.md` và báo cáo thực chiến `analysis_results.md`.  
> **Mục tiêu V3.0:** Khắc phục triệt để các lỗi logic/hiệu năng đang ẩn trong V2.1, tích hợp dữ liệu Smart Money (Khối ngoại đa phiên, Tự doanh) + liên thông Macro/Big Tech Mỹ + VN30F, chuẩn hóa chiến lược T+ thực chiến theo chu kỳ hàng về T+2.5 tại Việt Nam, và xây dựng bộ Backtest/Calibration trên 850 ngày lịch sử trước khi mở rộng vốn.

---

## TÓM TẮT ĐIỀU HÀNH (EXECUTIVE SUMMARY)

Hệ thống cơ sở T+ hiện tại (`src/stock_hunter/`, phiên bản **V2.1**) đã vượt xa bản nháp v1.0 ở mặt **kiến trúc kỹ thuật**: có phân tách module sạch sẽ (Data → Features → Zones → Regime → Sector → SupplyDemand → Strategies → TradePlan → Risk → Exit → Ledger), tuân thủ tốt quy chuẩn đơn vị giá VPS, làm tròn bước giá HOSE/HNX, lịch nghỉ lễ & thanh toán T+2 FIFO, pivot không look-ahead và cơ chế persistent `stopBreached`.

Tuy nhiên, qua rà soát từng dòng code, hệ thống đang tồn tại **6 lỗi P0 nghiêm trọng**, **9 lỗi P1 về vận hành/chiến lược** và **5 khoảng trống dữ liệu cốt lõi** khiến bot trong thực tế **bỏ sót hơn 70% vũ trụ cổ phiếu**, có nguy cơ **cắt lỗ oan ngay phiên T+0**, **rò rỉ nến 15m chưa đóng**, **quá tải API/RAM trên Render Free Tier**, và **bỏ phí hoàn toàn dữ liệu dòng tiền khối ngoại** dù đã tải về.

| Hạng mục | Hiện trạng V2.1 | Vấn đề cốt lõi phát hiện | Mục tiêu V3.0 |
| :--- | :--- | :--- | :--- |
| **Độ phủ Universe** | 131 mã seed | **93/131 mã bị khóa BUY vĩnh viễn** do `decisionEngine.js:317` ép `qualityState === 'QUALITY_PASS'` dù config tắt (`requireVerifiedQualityProfile: false`) | Mở khóa theo 2 tầng chất lượng (Tier A Verified + Tier B Liquid Auto-Screened), đạt 115–125 mã khả dụng thực sự |
| **An toàn Exit T+0** | `lowIntrabar <= stop` | Mua lúc 14:00 trên nến rút chân sẽ bị **kích hoạt P1 Hard Stop ngay sau 45s** vì lấy `quote.lowVnd` cả ngày trước lúc mua | Lưu `buyTimestamp` trên từng lot; ngày T+0 chỉ so sánh giá/low **sau thời điểm khớp lệnh** |
| **Nến 15m & RVOL15** | Quét 131 mã/15p, check `tsSec <= nowSec - 60` | Sai quy ước timestamp TradingView (open-time → nến đang chạy vẫn bị gắn `final: true`); ~2.200 req/ngày không cache | Check đúng `nowSec >= tsSec + 900`, loại nến ATC `14:30`; cache incremental 15m + quét chọn lọc Top ứng viên |
| **Hiệu năng & RAM** | Guardian 45s gọi `loadDailyCache()` | Đọc & `JSON.parse` đồng bộ file **`sh_cache_d.json` (25.5 MB) mỗi 45 giây** → block event loop & áp lực RAM 512MB | Cache in-memory singleton có TTL + chỉ ghi đĩa khi refresh `08:45` & `14:55` |
| **Chiến lược & Sizing** | S01–S07, vốn 60tr, risk 0.5% | `S02` Breakout bị lỗi toán tử bỏ qua Volume; `B2→B5` timeout 3 phiên quá ngắn; risk 300k/150k loại sạch bluechip > 60k | Fix logic S02/S06, mở rộng cửa sổ Đáy 2 lên 2–8 phiên, cấu hình sizing linh hoạt theo bậc NAV + hỗ trợ chốt từng phần |
| **Smart Money & Macro** | Đã parse `foreignNetValueVnd` nhưng **0% sử dụng** | Không chặn mã bị ngoại xả kéo dài (như FPT, ACB, VCB); tách biệt khỏi Big Tech 08:00 & VN30F Basis | Tích hợp Foreign 5–10 phiên + Tự doanh + Macro 08:00 + VN30F Cross-Market Veto |
| **Kiểm chứng định lượng** | Chỉ có 16 unit tests | Chưa có Backtest Engine, chưa đo Winrate / Profit Factor / Expectancy trên 850 ngày lịch sử | Xây `backtest_stock_hunter.js` + Walk-Forward + Auto Paper Journal (Google Sheet) |

---

## PHẦN I: KẾT QUẢ AUDIT CHI TIẾT CODEBASE CƠ SỞ (20 VẤN ĐỀ KÈM BẰNG CHỨNG)

### 1.1. Nhóm P0 — Lỗi Nghiêm Trọng Làm Sai Lệch Hoặc Tê Liệt Giao Dịch T+

#### [P0-01] 93/131 mã (71% Universe) bị khóa MUA vĩnh viễn do xung đột `qualityProfiles` và `decisionEngine`
- **Vị trí:** [qualityProfiles.js](file:///d:/2026/c/src/stock_hunter/config/qualityProfiles.js#L7-L58), [universe.js](file:///d:/2026/c/src/stock_hunter/engines/universe.js#L67-L78), [decisionEngine.js](file:///d:/2026/c/src/stock_hunter/engines/decisionEngine.js#L317), [stockHunterConfig.js](file:///d:/2026/c/src/stock_hunter/config/stockHunterConfig.js#L47), [avoidList.js](file:///d:/2026/c/src/stock_hunter/engines/avoidList.js#L95-L98).
- **Mô tả:** `QUALITY_PROFILES` chỉ có hồ sơ cho **38/131 mã** (36 mã đạt `QUALITY_PASS`, 2 mã bị cảnh báo/điểm thấp là `HBC`, `NVL`). Toàn bộ **93 mã còn lại** (gồm hàng loạt mã dẫn dắt thanh khoản cao như `SHB, LPB, VIB, TPB, VND, FTS, BSI, CTS, SHS, MBS, HSG, NKG, DGW, CMG, BSR, PVT, KBC, IDC, SZC, VGC, POW, PC1, HHV, VCG, CTD, DBC, VHC, ANV, HVN, VJC...`) có `qualityScore: null` → `qualityState = 'UNKNOWN'`. Dù `stockHunterConfig.js:47` đặt `requireVerifiedQualityProfile: false`, dòng `decisionEngine.js:317` lại kiểm tra cứng:
  ```js
  if (quote?.quality !== 'VALID' || inst.qualityState !== 'QUALITY_PASS') continue;
  ```
- **Tác động thực chiến:** 93 mã Midcap/Leader bị bỏ qua hoàn toàn ở bước tạo tín hiệu MUA, đồng thời bị `avoidList.js:95` gán nhãn `A11_QUALITY_UNKNOWN` đổ rác vào Danh sách Tránh Xa. Thực tế bot chỉ quét mua trên đúng **36 mã**.

#### [P0-02] Lỗi `lowIntrabar` kích hoạt Cắt Lỗ (P1 Hard Stop) oan ngay trong phiên T+0
- **Vị trí:** [exitEngine.js](file:///d:/2026/c/src/stock_hunter/engines/exitEngine.js#L55-L62), [ledgerService.js](file:///d:/2026/c/src/stock_hunter/services/ledgerService.js#L149-L173).
- **Mô tả:** `exitEngine` tính `lowIntrabar = Math.min(quote.lowVnd, price)` và kích hoạt P1 nếu `lowIntrabar <= highestStop`. Tuy nhiên `quote.lowVnd` là **giá thấp nhất tính từ 09:00 sáng cả phiên**, còn `lot` trong Ledger không lưu `buyTimestamp` (chỉ lưu `buyDate`).
- **Tác động thực chiến:** Nếu nhà đầu tư mua một mã theo chiến lược Spring/Rút chân lúc `14:00` ở giá `20.0` (SL `19.2`), trong khi sáng `09:30` mã đó từng nhúng về `19.0`, thì chỉ 45 giây sau `runFastPositionGuardian` sẽ thấy `lowIntrabar (19.0) <= stop (19.2)` → bắn báo động đỏ `EXIT_PENDING_LOCKED` và **đóng dấu vĩnh viễn `lot.stopBreached = true`** dù giá chưa hề giảm sau thời điểm mua. Đến T+2 hàng về, bot ép bán cắt lỗ một lệnh đang có lãi!

#### [P0-03] Lỗi xác định nến `15m` đã đóng (`isFinalBar`) & lọt nến ATC vào chuỗi `15m`
- **Vị trí:** [marketDataProvider.js](file:///d:/2026/c/src/stock_hunter/data/marketDataProvider.js#L96-L106).
- **Mô tả:**
  ```js
  const nowSec = Math.floor(Date.now() / 1000);
  const isFinalBar = timeframe === '15m' ? (tsSec <= nowSec - 60 || (vn.minute % 15 === 0 && nowSec >= tsSec)) : true;
  ```
  API TradingView UDF (VPS & VNDirect) trả `t[i]` là **thời điểm MỞ nến** (ví dụ nến `10:00–10:15` có `tsSec = 10:00:00`). Vì vậy lúc `10:02:00`, cả `tsSec <= nowSec - 60` lẫn `vn.minute % 15 === 0 && nowSec >= tsSec` đều trả `true` — nghĩa là **nến 15m mới chạy được 2 phút (còn 13 phút nữa mới đóng) đã bị gắn `final: true`**. Ngoài ra, dòng 98 cho phép giữ `vn.hhmm === 1430` làm lọt nến phiên ATC (`14:30–14:45`) vào dữ liệu khớp lệnh liên tục, và `Date.now()` phá vỡ tính tái lập (determinism) khi replay.
- **Tác động thực chiến:** `RVOL15`, `CLV15`, `DEMAND_IMPULSE_15M` bị tính trên nến chưa đóng (volume mới bằng 10–30% thực tế → `RVOL15` bị méo hoặc đảo chiều ngay sau khi bắn tín hiệu).

#### [P0-04] Lệch ngày khi tính Relative Strength (`rs5`, `rs20`) giữa cổ phiếu và VN-Index
- **Vị trí:** [features.js](file:///d:/2026/c/src/stock_hunter/engines/features.js#L191-L202), [features.js](file:///d:/2026/c/src/stock_hunter/engines/features.js#L318-L322), [decisionEngine.js](file:///d:/2026/c/src/stock_hunter/engines/decisionEngine.js#L183-L192).
- **Mô tả:** `seriesForRS` nối thêm `{ close: currentPrice }` (giá live hôm nay) vào `closedDaily`, trong khi `benchmarkDailyBars` (`VNINDEX` từ cache `08:45`) **không được nối `vnindexLive.index`**. Đồng thời `computeRelativeStrength` cắt theo chỉ số mảng `length - 1 - lookback` thay vì khớp theo `dateStr`.
- **Tác động thực chiến:** Trong phiên, bot so hiệu suất `[T-20 → Hôm nay]` của cổ phiếu với `[T-21 → Hôm qua]` của VN-Index (lệch 1 phiên). Nếu hôm nay VN-Index giảm `-3%` và cổ phiếu giảm `-2.5%` (thực tế mạnh hơn thị trường `+0.5%`), thì `rs5`/`rs20` lại hiển thị lệch xấu đi `-3%`, làm sai lệch toàn bộ bảng xếp hạng `SectorRotation` và điểm `Sector/RS` trong `DecisionEngine`.

#### [P0-05] Lỗi biểu thức điều kiện trên chiến lược `S02 Breakout` cho phép vượt đỉnh không cần Volume
- **Vị trí:** [strategies.js](file:///d:/2026/c/src/stock_hunter/engines/strategies.js#L101-L106).
- **Mô tả:**
  ```js
  const goodClose = (curM?.clv ?? 0) >= 0.68 && (curM?.upperWickRatio ?? 1) <= 0.32;
  const acceptableClose = (curM?.clv ?? 0) >= 0.55 && (curM?.upperWickRatio ?? 1) <= 0.40;
  const volConfirmed = (d.rvolPartial ?? 0) >= 1.4 || (feature.m15?.rvol15 ?? 0) >= 1.5;
  if (brokeOut && ((goodClose && volConfirmed) || (acceptableClose && (goodClose || volConfirmed))))
  ```
  Vì `goodClose => acceptableClose`, chỉ cần `goodClose === true` là vế `(acceptableClose && (goodClose || volConfirmed))` luôn bằng `true` **ngay cả khi `volConfirmed === false`** (VD: vượt đỉnh với thanh khoản hụt hơi `RVOL = 0.5x`).
- **Tác động thực chiến:** Phát tín hiệu Breakout giả (bull trap thanh khoản thấp) — đúng loại bẫy nguy hiểm nhất trong đánh T+.

#### [P0-06] Bất cập trong Risk Sizing với vốn 60 triệu & `weeklyStartNavVnd` không bao giờ reset
- **Vị trí:** [riskEngine.js](file:///d:/2026/c/src/stock_hunter/engines/riskEngine.js#L85-L91), [riskEngine.js](file:///d:/2026/c/src/stock_hunter/engines/riskEngine.js#L193-L216), [stockHunterConfig.js](file:///d:/2026/c/src/stock_hunter/config/stockHunterConfig.js#L54-L66), [ledgerService.js](file:///d:/2026/c/src/stock_hunter/services/ledgerService.js#L347-L367).
- **Mô tả:**
  1. Với `NAV = 60,000,000đ`, `riskPerTrade = 0.005` (= **300,000đ/lệnh**) và `reversalRiskPerTrade = 0.0025` (= **150,000đ/lệnh**). Bất kỳ cổ phiếu nào có thị giá **≥ 65,000đ** (FPT, MWG, VCB, MSN, VNM, GAS, PNJ, STB, DGC, GMD, FRT, VJC, DHG...) với SL 4% (`netRiskPerShare ~ 3,000đ`) sẽ cho `qRisk < 100 cp` → bị loại thành **`NO_TRADE_SIZE`**. Với `S05/S06` (risk 150k), mọi mã giá **> 33,000đ** đều không mua nổi 1 lô 100 cp!
  2. `LedgerService.updateNavTracking()` có reset `dailyStartNavVnd` theo `dailyStartDate`, nhưng **không có logic reset `weeklyStartNavVnd`** theo tuần ISO (`weeklyStartWeekKey`). `weeklyStartNavVnd` đứng yên ở `60,000,000` vĩnh viễn.
  3. Khi `killSwitchActive = true`, không có lệnh Telegram hay cơ chế mở khóa sau khi user đã rà soát rủi ro.

---

### 1.2. Nhóm P1 — Lỗi Vận Hành, Hiệu Năng, Chiến Lược & Chống Spam

| Mã | File : Dòng | Mô tả lỗi cụ thể | Tác động thực chiến |
| :--- | :--- | :--- | :--- |
| **P1-01** | `scanService.js:116-119`, `stockHunterConfig.js:27` | `scanAll15mUniverse: true` gọi `fetchTvHistory(..., '15', 45)` cho **cả 131 mã mỗi 15 phút** không cache (~2.200+ req/ngày). Trái ngược trực tiếp với cảnh báo quá tải VPS API trong Spec v1.0 Phần 0 mục 6. | Độ trễ mỗi vòng quét kéo dài 15–35 giây, nguy cơ bị VPS rate-limit/timeout vào giờ cao điểm `14:00–14:25`. |
| **P1-02** | `decisionEngine.js:315`, `stockHunterConfig.js:21` | `minUniverseCoverage = 0.98` (yêu cầu ≥ 129/131 mã có giá hợp lệ). Chỉ cần 3 mã bị ngừng GD/lỗi API/chuyển sàn là **khóa toàn bộ lệnh BUY toàn thị trường**. | Bot im lặng không ra kèo đúng những ngày có mã bị tạm dừng giao dịch hoặc 1 chunk bị chậm. |
| **P1-03** | `scanService.js:223`, `marketDataProvider.js:373` | `runFastPositionGuardian` chạy **mỗi 45 giây** và gọi `loadDailyCache()` → `JSON.parse(fs.readFileSync('sh_cache_d.json'))` đọc đồng bộ file **25.5 MB** từ ổ cứng! | Treo event loop ~150–300ms mỗi 45s (ảnh hưởng cả luồng VN30F scalper & Telegram bot), tăng nguy cơ OOM trên Render 512MB RAM. |
| **P1-04** | `marketRegime.js:127-157`, `marketDataProvider.js:508` | (1) Nếu `vnindexLive` lỗi tạm thời lúc `09:30`, `liquidityRatio` fallback sang `lastClosedVni.volume` (volume cả ngày hôm qua) chia `elapsedWeight = 0.10` → vọt **10x** (báo sai `HIGH`/`PANIC`); (2) `vnindexBars` không lọc `< today`; (3) `hoseMatchedValueVnd` lấy tổng value từ VPS đã gộp giao dịch thỏa thuận. | Phân loại sai `MarketRegime` & `liquidityLabel` khi có đột biến thỏa thuận hoặc lỗi nhẹ API index. |
| **P1-05** | `scanService.js:154-159`, `ledgerService.js:307` | `runStockHunterScan` gọi `ledgerService.updateLotStop(lotId, proposedTrailStopVnd)` nhưng **không cập nhật `lot.lastPriceVnd` trước** (chỉ `runFastPositionGuardian` mới cập nhật). | Lệnh nâng Trailing Stop bị `updateLotStop` âm thầm từ chối (`PROPOSED_STOP_ABOVE_CURRENT_PRICE`) khi giá tăng mạnh giữa 2 nhịp guardian. |
| **P1-06** | `specialWatch.js:57-61, 143`, `strategies.js:225` | (1) Timeout `B2→B5` chỉ `> 3 phiên` (quá ngắn so với thực tế tạo Đáy 2 ở VN là 4–10 phiên); (2) `reclaimLevel = Math.max(latestSwingHigh, ...)` kéo mốc reclaim lên đỉnh cũ cách +15–30%; (3) `S06` Spring trong uptrend (`!isBottomSpring`) vẫn bị khóa `RESEARCH_ONLY` bởi `reversalLiveEnabled: false`. | Toàn bộ nhánh Săn Đáy B5 và Spring Uptrend gần như không bao giờ chuyển được thành tín hiệu hành động. |
| **P1-07** | `stateStore.js:19, 61`, `supplyDemand.js:55-63` | `supplyDemandBySymbol` khai báo trong StateStore nhưng không bao giờ được lưu từ `nextStateUpdates` (`priorState.supplyDemandBySymbol` luôn rỗng). Đồng thời `supplyDemand.js` đọc `bars15m` gốc chưa lọc `final !== false`, gây lệch pha với `feature.m15`. | Mất trạng thái chuyển tiếp Cung–Cầu giữa các khung 15m; tính sai `DEMAND_FOLLOW_THROUGH_15M` trên nến chưa đóng. |
| **P1-08** | `sectorRotation.js:16-22`, `decisionEngine.js:434` | `evaluateSectorRotation` nhận toàn bộ `featureList` (131 mã) nhưng tra `eligibleMap` → tất cả mã bị loại bị gom thành 1 ngành giả `'OTHER'`. Trong `decisionEngine.js:434`, `confidence` có 2 nhánh ternary giống nhau đều trả `'MEDIUM'` (không bao giờ có `'LOW'`). | Sai lệch thống kê ngành & chỉ số tin cậy không có độ phân giải. |
| **P1-09** | `src/index.js:141-158`, `scanService.js:186-196`, `ledgerService.js:130,145` | (1) **Thiếu mốc vàng `14:20`** (trước ATC 10p); `09:30` không có cơ chế hạn chế mua đuổi đầu ngày; `14:46` là sau ATC. (2) Delta alert bắn nguyên bản tin đầy đủ (cả Watch/Special/Avoid) lặp mỗi 60p gây spam. (3) `/mua` không kiểm tra lô chẵn 100 cp, default SL không làm tròn tick; `maxHoldCalendarDays: 29` không được dùng. | Bỏ lỡ thời điểm ra quyết định tốt nhất ngày (`14:20`), spam nhóm Telegram, rủi ro ghi sai sổ lệnh tay. |

---

### 1.3. Nhóm P2 — 5 Khoảng Trống Dữ Liệu & Phương Pháp Luận Thực Chiến T+

1. **Dữ liệu Khối ngoại (`foreignNetValueVnd`) bị bỏ phí 100%:**
   - `marketDataProvider.js:188` và `features.js:367` đã tính chuẩn `foreignNetValueVnd` từ VPS, nhưng **không có bất kỳ dòng code nào đọc biến này** trong `supplyDemand`, `strategies`, `avoidList`, `marketRegime`, hay `decisionEngine`.
   - Đối chiếu với `SKILL.md` (Anti-Trap Rule 3) và báo cáo `analysis_results.md` (FPT, ACB, VCB bị ngoại rút ròng kéo dài): thiếu bộ lọc khối ngoại khiến bot dễ khuyến nghị mua vào nhịp hồi kỹ thuật của cổ phiếu đang bị quỹ ngoại xả hàng có tổ chức.
2. **Thiếu dữ liệu Smart Money đa phiên (Lịch sử Khối ngoại 5–10 phiên & Tự doanh CTCK):**
   - Chỉ nhìn khối ngoại trong 1 phiên chưa đủ nhận diện pattern **Gom âm thầm** (mua ròng 3–5+ phiên liên tiếp, giá đi ngang) hay **Xả có tổ chức** (bán ròng 5+ phiên liên tiếp). Tự doanh CTCK cũng là nguồn dữ liệu đối chiếu nội địa quan trọng.
3. **Thiếu liên thông Cross-Market (Big Tech Mỹ 08:00 & Phái sinh VN30F nội phiên):**
   - Bản tin 08:00 sáng (`globalMarketService.js`) đã có dữ liệu chỉ số Mỹ/Á/Âu + **Magnificent 7 Big Tech Mỹ** + Vàng, nhưng `stock_hunter` hoàn toàn không đọc tín hiệu macro này (ví dụ: đêm qua Nasdaq & Big Tech giảm mạnh `-2.5%` → cần siết cảnh báo cho nhóm `TECH: FPT, CMG, CTR` và thận trọng gap down lúc 09:30).
   - Cùng một tiến trình Node.js đang chạy engine phái sinh VN30F (`src/derivatives/`), nhưng cơ sở không tận dụng **VN30F Basis & Intraday Flow** (khi phái sinh dẫn giảm mạnh + basis âm sâu lúc `14:00–14:25`, xác suất bull trap cơ sở tăng rất cao).
4. **Hồ sơ Sự kiện Doanh nghiệp (`metadataBySymbol`) là code chết & Lịch lễ thiếu 2027+:**
   - `decisionEngine.js:163` nhận `metadataBySymbol` cho `A03_MATERIAL_EVENT` / `A10_EVENT_WINDOW`, nhưng `scanService.js:131` **không truyền vào**. Rủi ro lớn nhất của đánh T+ là mua đúng 1–2 phiên trước ngày GDKHQ (cổ tức tiền mặt/cổ phiếu, phát hành thêm, ĐHCĐ, chốt BCTC lỗ).
   - `stockHunterConfig.js:28-34` mới chỉ hardcode ngày nghỉ lễ năm `2026`.
5. **Thiếu Backtest / Calibration Engine & Trading Journal tự động:**
   - Hệ thống đang nắm sẵn **25.5 MB dữ liệu 850 ngày của 131 mã** (`data/sh_cache_d.json`), nhưng mọi ngưỡng điểm (`buyScoreMin = 70`, `rvol >= 1.4`, `clv >= 0.68`, `stop = 4%`, `trail = +4.5% / +8%`) hiện mới là **seed thủ công chưa qua walk-forward test**. Chưa có báo cáo hiệu suất thực tế (Winrate, Expectancy, Profit Factor, Max Drawdown, phân rã theo Strategy S01–S06 & Regime).

---

## PHẦN II: KIẾN TRÚC ĐÍCH — AI STOCK HUNTER T+ V3.0

### 2.1. Sơ Đồ Kiến Trúc 5 Tầng V3.0

```mermaid
flowchart TD
    subgraph L1["TẦNG 1: DATA, CACHE & SMART MONEY FEEDS"]
        D1["In-Memory Daily Cache (850D)<br/>+ Refresh 08:45 & 14:55"]
        D2["Realtime Batch VPS (4 chunks)<br/>+ Price/Spread/Foreign Intraday"]
        D3["Incremental 15m Cache<br/>(Chỉ fetch Top 30 ứng viên + Held + SpecialWatch)<br/>Fix isFinalBar: now >= ts + 900s"]
        D4["Smart Money & Event Feeds<br/>• Foreign 10D History (CafeF/VNDirect)<br/>• Tự doanh CTCK (EOD)<br/>• Corporate Events (GDKHQ / BCTC)"]
        D5["Cross-Market Context Bridge<br/>• 08:00 Global + US Big Tech Snapshot<br/>• VN30F Basis & Intraday Flow (từ src/derivatives)"]
    end

    subgraph L2["TẦNG 2: UNIVERSE, REGIME & SECTOR ROTATION"]
        U["Universe 2-Tier Gate (131 mã)<br/>Tier A: Verified Fundamental<br/>Tier B: Liquid Auto-Screened (>=20B)<br/>Tách riêng 6 mã UPCoM"]
        MR["Market Regime V3<br/>• Tách Khớp lệnh vs Thỏa thuận<br/>• Breadth + Concentration + Foreign Market Net<br/>• VN30F Basis Stress & Macro 08:00 Guard"]
        SR["Sector Rotation V3<br/>• Map đủ 16 ngành (bỏ bucket OTHER rác)<br/>• RS5/RS20 đồng bộ đúng dateStr + vnindexLive"]
    end

    subgraph L3["TẦNG 3: SUPPLY-DEMAND, ANTI-TRAP & STRATEGIES"]
        SD["Supply-Demand State Machine (Persisted)<br/>• 15m Closed Bars + 1D + Foreign Alignment<br/>• 7 Smart Money Patterns (Gom/Xả/Cạn cung)"]
        SW["Special Watch V3 (B0 -> B7)<br/>• Cửa sổ Đáy 2: 2–8 phiên (thay vì 3)<br/>• Checklist 8 tiêu chí Kiệt Bán<br/>• Reclaim thực tế: min(EMA10, climaxHigh)"]
        ST["Strategy Engine S01–S07 (Fixed)<br/>• Fix S02 bắt buộc Volume<br/>• Mở khóa S06 Uptrend Spring<br/>• Anti-Trap Veto (09:30 guard, Foreign dump, Event T+2)"]
    end

    subgraph L4["TẦNG 4: TRADE PLAN, ADAPTIVE RISK & T+2 EXIT GUARDIAN"]
        TP["Trade Plan V3<br/>• Structural Stop + ATR Buffer (Tick-aligned)<br/>• Net R:R sau phí 0.3% + thuế 0.1% + slippage"]
        RK["Adaptive Risk Sizing<br/>• Tối ưu cho 60tr–500tr (Soft Lot Floor / Tiered Risk)<br/>• Weekly NAV Reset theo ISO Week<br/>• Cluster / Regime / Drawdown Caps"]
        EX["Exit Guardian V3 (45s In-Memory)<br/>• Fix T+0 lowIntrabar theo buyTimestamp<br/>• Partial TP1 (50%) + Trailing (50%)<br/>• P0..P6 + MaxHold 19p / 29 ngày"]
    end

    subgraph L5["TẦNG 5: EXECUTION UX, TELEMETRY & BACKTEST LAB"]
        NT["Smart Telegram Notifier<br/>• Lịch chuẩn: 08:00 | 09:30 | 11:30 | 13:30 | 14:00 | 14:20 | 14:50<br/>• Delta Alert siêu gọn (max 1 BUY/mã/ngày)"]
        BOT["Telegram Commands V3<br/>/quet /mua /ban /sl /danhmuc /kietban /nganh /thongke /global /resetkill"]
        BT["Backtest & Calibration Lab<br/>• Walk-forward 850D (T+2 lock + phí/thuế)<br/>• Paper Auto-Tracker & Google Sheet Journal"]
    end

    D1 & D2 & D3 & D4 & D5 --> U & MR
    U & MR --> SR
    SR & D3 & D4 --> SD --> SW & ST
    ST & SW --> TP --> RK --> NT
    D2 & D1 --> EX --> NT
    NT & RK & EX --> BT
    BOT <--> RK & EX & NT
```

### 2.2. Chuẩn Hóa Lịch Vận Hành Trong Phiên (Khớp Quy Luật Hàng T+2.5 Tại Việt Nam)

| Giờ (VN) | Tên Job | Chế độ hành động | Mục đích thực chiến |
| :---: | :--- | :--- | :--- |
| **08:00** | Global Market + US Big Tech + Gold | Hàng ngày (`* * *`) | Gửi bản tin sáng + **lưu snapshot `macroContext`** (S&P500, Nasdaq, Big Tech TB, VIX) vào `StateStore` để phiên sáng cơ sở tự biết bối cảnh quốc tế. |
| **08:45** | Pre-Market Cache & Smart Money Sync | T2–T6 | Tải nến 1D (850 ngày), lịch sử Khối ngoại 10 phiên, Tự doanh EOD hôm qua, lịch GDKHQ/sự kiện 5 ngày tới, nạp lên RAM cache. |
| **09:30** | **Morning Pulse (Cảnh báo sớm)** | Main Report *(No-Chase Mode)* | Báo cáo Regime đầu phiên, phản ứng với Macro 08:00, trạng thái vị thế đang giữ, Watchlist trọng điểm. **Cấm phát lệnh MUA đuổi lúc 09:30** (chỉ cho phép cảnh báo EXIT/SL). |
| **09:45 – 14:15** (mỗi 15p) | Intraday Delta Scan | Silent + Compact Alert | Quét batch realtime 131 mã + 15m có chọn lọc (Top 30 + Held + SpecialWatch). Chỉ bắn **Compact Delta Alert** khi có tín hiệu BUY mới (tối đa **1 lần/mã/ngày**) hoặc EXIT khẩn cấp. |
| **11:30** | **Midday Review** | Main Report | Tổng kết phiên sáng, dòng tiền ngành, cảnh báo bull trap / phân phối trước giờ nghỉ trưa. |
| **13:30** | **T+2.5 Supply Absorption Check** | Main Report | Đánh giá áp lực cung hàng T+2 chiều về (13:00–13:30) — phân biệt mã bị xả hàng về vs mã hấp thụ tốt. |
| **14:00** | **Main Action Window #1** | Main Report *(Full Buy/Exit)* | Khung giờ hành động chính thứ nhất sau khi cung T+2.5 đã lộ diện rõ. |
| **14:20** | **Main Action Window #2 (Pre-ATC)** | Main Report *(Full Buy/Exit)* | **Khung giờ vàng mới bổ sung** (trước ATC 10 phút): đủ thời gian đặt lệnh LO khớp lệnh liên tục, kết hợp tín hiệu VN30F Basis/Flow 14:00–14:20. |
| **14:50** | **EOD Reconciliation & Next-Day Prep** | EOD Summary *(No Same-Day Buy)* | Thay thế `14:46`. Đóng nến ngày chính thức, cập nhật `sh_cache_d.json` + đồng bộ Google Sheet Journal + xuất danh sách `THEO DÕI PHIÊN MAI`. |
| **Mỗi 45s** | Fast Position Guardian | In-Memory Only | Chỉ kiểm tra quote realtime cho các mã đang giữ, so sánh với SL & `buyTimestamp`, bắn báo động P0/P1 tức thì không chặn event loop. |

---

## PHẦN III: THIẾT KẾ CHI TIẾT 7 TRỤ CỘT NÂNG CẤP V3.0

### Trụ cột 1: Vá Lỗi P0/P1 Lõi & Tái Cấu Trúc Hạ Tầng Dữ Liệu (Data & Performance)

1. **In-Memory Daily Cache + Zero Blocking I/O (`marketDataProvider.js`, `scanService.js`):**
   - Thêm biến `_dailyCacheMemory` ở cấp module `marketDataProvider.js` (kèm `loadedAt`, `dateStr`).
   - `loadDailyCache()` đọc từ RAM trong `< 0.1ms` thay vì `fs.readFileSync` 25.5 MB mỗi 45 giây. Chỉ đọc đĩa lần đầu khi khởi động và ghi đĩa bất đồng bộ (`fs.promises.writeFile` + atomic rename `.tmp` → `.json`) tại `08:45` và `14:55`.
   - Rút gọn dữ liệu lưu trữ trên đĩa (`sh_cache_d.json`): chỉ lưu mảng compact `[t, o, h, l, c, v]` thay vì object đầy đủ 15 key mỗi bar → giảm kích thước file từ **25.5 MB xuống ~5–6 MB** (tiết kiệm 75% RAM & thời gian khởi động trên Render 512MB).

2. **Chuẩn hóa `isFinalBar` cho nến `15m` & Tối ưu Fetch 15m (`marketDataProvider.js`, `scanService.js`):**
   - Sửa `normalizeTradingViewBars(..., asOfMs = Date.now())`:
     - Truyền `asOfMs` thay vì dùng `Date.now()` cố định (đảm bảo replay/backtest deterministic).
     - Với `timeframe === '15m'`: `const isFinalBar = asOfMs >= (tsSec + 900) * 1000;` (chỉ coi là đóng nến khi đã trôi qua đủ 900 giây kể từ open timestamp).
     - Loại bỏ hoàn toàn nến mở cửa ở `09:00` (ATO HOSE) và `14:30` (ATC HOSE/HNX) khỏi chuỗi `15m` khớp lệnh liên tục.
   - Chuyển `scanAll15mUniverse: false` mặc định kết hợp **Incremental 15m In-Memory Cache**:
     - Giữ cache 45 ngày nến 15m trong RAM cho các mã đã tải; lần quét sau trong ngày chỉ fetch `lookbackDays = 2` và merge theo `timestamp`!
     - Chỉ fetch 15m cho `Held Lots + Active SpecialWatch + Top 30 ứng viên sơ loại` (tối đa ~35 req/15p, mỗi req chỉ 2 ngày dữ liệu → tổng thời gian quét intraday giảm từ ~25s xuống **< 3 giây**, giảm 85% áp lực lên VPS API).

3. **Đồng bộ hóa `Relative Strength` & `MarketRegime` (`features.js`, `marketRegime.js`):**
   - `computeRelativeStrength` căn chỉnh theo **`dateStr` chung** giữa cổ phiếu và VN-Index (dùng `Map<dateStr, close>`), đồng thời ghép `vnindexLive.index` vào cuối chuỗi VN-Index nếu `asOf` đang trong phiên giao dịch.
   - `classifyMarketRegime`:
     - Lọc `closedVniBars = vnindexBars.filter(b => b.dateStr < vnNow.dateStr)` trước khi tính MA20/MA50/ATR/MedianVol.
     - Nếu `vnindexLive` không có `volumeShares > 0` trong giờ giao dịch → trả `liquidityRatio = null` (`UNKNOWN`) thay vì lấy volume cả ngày hôm qua chia `elapsedWeight`.
     - Tính `matchedValue` sạch hơn bằng tổng `matchedValueVnd` của 131 mã Universe (loại trừ nhiễu giao dịch thỏa thuận từ `getlistindexdetail`) kết hợp tỷ lệ tương đối với median 20 phiên của chính tập 131 mã đó.
   - Giảm `minUniverseCoverage` xuống `0.92` (cho phép tối đa ~10 mã tạm ngừng GD/lỗi lẻ mà không khóa oan toàn thị trường; tách riêng chỉ số `eligibleCoverage >= 0.95`).

---

### Trụ cột 2: Mở Khóa Universe 131 Mã, Phân Tầng Cơ Bản & Chặn Rủi Ro Sự Kiện

1. **Tôn trọng `requireVerifiedQualityProfile` & Phân tầng Quality (`universe.js`, `decisionEngine.js`, `avoidList.js`):**
   - Sửa `universe.js` để phân loại rõ 3 trạng thái chất lượng:
     - **`QUALITY_TIER_A` (Verified):** Có trong `QUALITY_PROFILES` với `qualityScore >= 65` (36 mã VN30/đầu ngành) → không giới hạn sizing, cộng +2 điểm chất lượng.
     - **`QUALITY_TIER_B` (Auto-Screened Adaptive Liquid):** Chưa có hồ sơ BCTC thủ công nhưng đạt chuẩn **thanh khoản động theo chu kỳ thị trường & MA9/MA20/MA50** (`dynamicTierBMinVal = clamp(uniMedianVal20 * 0.25, 5 tỷ, 25 tỷ)`, hoặc `>= 3 tỷ` kèm thanh khoản đang cải thiện `MA9 >= 1.15 * MA20` / dòng tiền phiên vượt ngưỡng động), `price >= 7,000đ`, lịch sử `>= 120 phiên` → **ĐƯỢC PHÉP BUY** khi `requireVerifiedQualityProfile === false`, áp trần tỷ trọng thận trọng `maxSymbolExposure = 0.25`. Tránh hoàn toàn tình trạng thị trường cạn tiền bị loại hết cổ phiếu dẫn dắt (DGC, HAH, CTR, FTS, BSI, SZC, VHC, PC1...).
     - **`QUALITY_FAIL` / `QUALITY_BLOCKED`:** Mã có `status` cảnh báo/kiểm soát (`HBC`) hoặc `qualityScore < 65` (`NVL`) hoặc dưới ngưỡng thanh khoản → khóa BUY và đưa vào `AvoidList`.
   - Cập nhật `decisionEngine.js:317`:
     ```js
     const allowedQuality = cfg.universe.requireVerifiedQualityProfile
       ? inst.qualityState === 'QUALITY_TIER_A'
       : ['QUALITY_TIER_A', 'QUALITY_TIER_B'].includes(inst.qualityState);
     ```
   - `avoidList.js:95`: Chỉ gắn `A11_QUALITY_UNKNOWN` khi `requireVerifiedQualityProfile === true` hoặc mã thất bại `U06`, chấm dứt việc đổ 93 mã vào danh sách Tránh Xa.

2. **Xử lý minh bạch 6 mã UPCoM (`QNS, MCH, VGI, FOX, SGP, QTP`):**
   - Trong `universeSeed.js`, tách cờ `trackOnly: true` cho nhóm UPCoM (vẫn theo dõi breadth ngành/bảng giá nhưng không tính vào mẫu số `eligibleCoverage` gây tụt coverage của HOSE/HNX).

3. **Tích hợp Lịch Sự Kiện Trọng Yếu (`eventCalendarService.js`) & Lịch Nghỉ Lễ Đa Năm:**
   - Xây module `src/stock_hunter/data/eventCalendarService.js` (refresh 1 lần/ngày lúc `08:45`, cache `data/sh_events.json`):
     - Nguồn: API sự kiện quyền (GDKHQ cổ tức, phát hành thêm, thưởng cổ phiếu) từ VNDirect/CafeF (có fallback rỗng an toàn nếu API lỗi).
     - Gắn cờ `highRiskUpcomingEvent = true` nếu mã có ngày GDKHQ quyền mua/phát hành thêm hoặc cổ tức lớn trong vòng **T+0 → T+3** → truyền vào `metadataBySymbol` của `decisionEngine.js` (kích hoạt thật sự `A10_EVENT_WINDOW` và `A03_MATERIAL_EVENT`).
   - Mở rộng `market.holidays` theo cấu trúc object theo năm `{ 2026: [...], 2027: [...], 2028: [...] }` kèm cảnh báo khởi động nếu năm hiện tại chưa có lịch nghỉ lễ.

---

### Trụ cột 3: Tích Hợp Smart Money (Khối Ngoại & Tự Doanh) + Macro 08:00 & VN30F Bridge

1. **Smart Money Flow Service (`src/stock_hunter/data/smartMoneyProvider.js`):**
   - **Khối ngoại Intraday:** Tận dụng ngay `quote.foreignNetValueVnd` (đã có từ VPS realtime) + tổng hợp `marketForeignNetBil` toàn Universe.
   - **Khối ngoại 10 phiên gần nhất (`foreignHistory10d`):** Fetch 1 lần lúc `08:45` & `15:05` (lưu `data/sh_smart_money.json`) để tính:
     - `foreignNet5dBil`, `foreignNet10dBil`: Tổng giá trị mua/bán ròng 5 và 10 phiên.
     - `consecutiveForeignSellDays` / `consecutiveForeignBuyDays`: Số phiên bán/mua ròng liên tiếp.
     - `foreignShareOfValPct`: `|foreignNetValueVnd| / matchedValueVnd` (đo sức ép thực tế theo quy mô từng mã, tránh dùng 1 con số tuyệt đối duy nhất cho cả VCB lẫn midcap).
   - **Tự doanh CTCK (EOD):** Fetch tổng hợp mua/bán ròng Tự doanh cuối ngày (VNDirect/CafeF) để gắn cờ cảnh báo `PROP_SELL_WARNING` nếu tự doanh xả mạnh 3 phiên liên tiếp.

2. **Quy tắc Smart Money Anti-Trap (Mã hóa trực tiếp từ `SKILL.md` & `PLAN v1.0`):**
   - **Hard Veto Mua Mới (`A12_FOREIGN_DUMP`):**
     - Chặn BUY nếu `consecutiveForeignSellDays >= 5` VÀ `foreignNet5dBil <= -100 tỷ` (như trường hợp FPT/ACB/VCB trong `analysis_results.md`), **hoặc** trong phiên `foreignNetValueVnd <= -50 tỷ` (hoặc `<= -20%` GTGD phiên) tại vùng giá cao (`distMA20Atr >= 1.5`).
   - **Điểm thưởng Smart Money trong `DecisionEngine` (điều chỉnh bảng điểm 100đ):**
     - Phân bổ lại trọng số hợp lý: `Market (15) + Sector/RS (10) + Structure (18) + Supply/Demand (27) + Smart Money Flow (10) + Geometry/RR (12) + Execution (8) = 100`.
     - Pattern `SILENT_ACCUMULATION` (NN mua ròng ≥ 3 phiên liên tiếp + giá đi ngang/nâng đáy + vol ổn định): **+8 đến +10đ**.
     - Pattern `DOMESTIC_ABSORPTION` (NN bán nhưng giá vẫn giữ vững hỗ trợ & đóng cửa `CLV >= 0.70`): **+5đ** (gắn nhãn cảnh báo theo dõi cung ngoại).
     - Pattern `FOREIGN_DISTRIBUTION` (giá tăng + ngoại xả mạnh): **0đ + cảnh báo bẫy kéo xả**.

3. **Cross-Market Context Bridge (`src/stock_hunter/services/contextBridge.js`):**
   - **Kết nối Bản tin 08:00 (`globalMarketService.js` → `StateStore`):**
     - Khi `runDailyGlobalSummaryReport()` chạy lúc `08:00`, lưu object `macroSnapshot` (`dateStr, sp500Pct, nasdaqPct, usBigTechAvgPct, nvdaPct, aaplPct, googlPct, asiaAvgPct, goldPct`) vào `sh_state.json`.
     - Quy tắc áp dụng phiên sáng (`09:00–11:30`):
       - Nếu `sp500Pct <= -1.5%` hoặc `nasdaqPct <= -2.0%`: gắn cờ `MACRO_RISK_OFF` → khóa mua Breakout phiên sáng, tăng yêu cầu `criteriaPct >= 80%`.
       - Nếu `usBigTechAvgPct <= -1.8%`: gắn cờ `TECH_HEADWIND` → cảnh báo riêng trên nhóm ngành `TECH` (`FPT, CMG, CTR, ELC`) và không mua đuổi đầu phiên.
       - Nếu `usBigTechAvgPct >= +1.5%` và `sp500Pct >= +0.8%`: gắn nhãn `MACRO_TAILWIND_TECH` trong báo cáo `09:30`.
   - **Kết nối Phái sinh VN30F (đọc in-memory state từ `src/derivatives/`):**
     - Đọc `basis` (VN30F1M − VN30) và `intradayDominance` (nếu có dữ liệu fresh < 3 phút).
     - Nếu `basis <= -12 điểm` hoặc `basis` mở rộng âm thêm `> 5 điểm` trong 30 phút cuối (`13:45–14:25`) kèm VN30F rơi mạnh → gắn cờ `DERIV_LEAD_DOWN_RISK`: tự động nâng chuẩn duyệt BUY hoặc hạ kích thước vị thế khuyến nghị 50%.

---

### Trụ cột 4: Nâng Cấp Supply-Demand, Strategy Library (S01–S07) & Special Watch (B0–B7)

1. **Sửa lỗi & đồng bộ `supplyDemand.js` + `stateStore.js`:**
   - Truyền `closedBars15m` (đã lọc `final === true`) vào `analyzeSupplyDemand` thay vì `bars15m` thô.
   - Trả `supplyDemandBySymbol` (dạng compact: `{ state, cues, demandScore, updatedAt }`) trong `nextStateUpdates` và lưu xuống `StateStore` để nhận diện chuyển pha `BALANCED → DEMAND_CANDIDATE → DEMAND_CONFIRMED` qua nhiều khung 15m liên tiếp.
   - Bổ sung chỉ báo **8 Tiêu Chí Kiệt Bán (`sellingExhaustionScore`: 0–8)** chuẩn hóa từ `SKILL.md` Bước 7:
     1. `vol5dAvg <= 0.65 * medianVol20` (thanh khoản co hẹp rõ)
     2. `rsi14 <= 35` (hoặc vừa thoát quá bán `< 40`)
     3. Biên độ nến giảm 3 phiên gần nhất thu hẹp dần (`avgDownBody3 < avgDownBodyPrior5`)
     4. Nến sideway hẹp (`avgRange3 <= 0.70 * atr14`) & **ngừng tạo đáy mới** (điều kiện bắt buộc: *cạn vol + giá giảm ≠ kiệt bán*)
     5. Xuất hiện nến bật tăng `returnPct >= 1.5%`, `clv >= 0.65`, `rvol >= 1.4` (xác nhận đáy)
     6. `rsi14` quay đầu tăng lên trên đáy RSI trước đó (`rsi > rsiMin5 + 3`)
     7. Khối ngoại ngừng bán ròng (hoặc bán ròng thu hẹp `< 30%` TB 5 phiên)
     8. Hỗ trợ cứng (MA50/MA20W/Swing Low cũ có ≥ 2 lần test độc lập)

2. **Nâng cấp Chiến lược `strategies.js`:**
   - **Fix `S02 Breakout` (dòng 106):** Bắt buộc có xác nhận khối lượng:
     ```js
     const isConfirmedBreakout = brokeOut && volConfirmed && goodClose;
     const isWatchBreakout = brokeOut && acceptableClose && (volConfirmed || (d.rvolPartial ?? 0) >= 1.15);
     ```
     (Nếu không đạt `volConfirmed` → chỉ vào `WATCH`, tuyệt đối không vào `CONFIRMED` BUY).
   - **Fix `S06 Spring Reclaim` (dòng 225):** Tách rõ 2 trường hợp:
     - **Uptrend Shakeout Spring (`!isBottomSpring`):** Chạy `CONFIRMED` trực tiếp trong `UPTREND_STRONG / UPTREND_WEAK / RECOVERY / RANGE_WIDE` (không bị khóa bởi `reversalLiveEnabled`).
     - **Bottom Reversal Spring (`isBottomSpring`):** Chỉ mở khi `specialWatchEpisode.state === 'B5_CONFIRMED'` và `reversalLiveEnabled === true`.
   - **Nâng cấp `S01 Trend Pullback`:** Thêm kiểm tra không bị cản cứng phía trên `< 3%` và ưu tiên mã có `EMA10 / MA20` dốc lên (`ma20SlopePct > 0.1%`).
   - **Thêm Guard khung giờ `09:30`:** Nếu `vn.hhmm < 945`, mọi setup `S01–S06` tự hạ cấp xuống `WATCH` (với mã lý do `EARLY_SESSION_NOISE_GUARD`), tránh mua đuổi lúc thanh khoản & spread đầu ngày chưa ổn định.

3. **Đại tu State Machine Bắt Đáy `specialWatch.js` (B0 → B7):**
   - Tăng cửa sổ timeout từ **3 phiên lên 8 phiên** (`sessionsSinceB2 > 8` mới `B7_EXPIRED`) để khớp đúng thực tế nhịp test Đáy 2 sau T+2.5 tại Việt Nam.
   - Sửa công thức `reclaimLevel` tại dòng 57:
     - Thay `Math.max(latestSwingHigh, ...)` (dễ lấy đỉnh cũ từ 1 tháng trước) bằng mức thực tế:
       `reclaimLevel = Math.min(ema10 || Infinity, Math.max(curBar.open, curBar.high))` (hoặc biên trên của nến Selling Climax + 0.5% — là mốc thực sự chứng minh cầu đã hấp thụ xong lực xả hoảng loạn).
   - Yêu cầu `B3_STABILIZING` phải có ít nhất 1 phiên `low >= climaxLow * 0.995` với `volume <= 0.75 * medianVol20` (test đáy cạn cung thật sự) trước khi chuyển `B4_RECLAIM` → `B5_CONFIRMED`.

4. **Sửa `sectorRotation.js` & `decisionEngine.js`:**
   - Truyền `SEED_MAP` (đầy đủ 16 ngành) vào `evaluateSectorRotation` và chỉ lọc các mã có `validPrice` (bỏ nhóm rác `'OTHER'`), gắn nhãn riêng tỷ lệ mã eligible của từng ngành.
   - Sửa `confidence` trong `decisionEngine.js:434`:
     - `HIGH`: `criteriaPct >= 90 && feat.m15 && score >= 82`
     - `MEDIUM`: `criteriaPct >= 80 && score >= 74`
     - `LOW`: các trường hợp đạt tối thiểu `70%` tiêu chí (nhưng có 2–3 điểm thiếu).

---

### Trụ cột 5: Tái Thiết Kế Risk Sizing & Exit Position Guardian V3

1. **Giải bài toán Sizing cho Tài Khoản 60 triệu (và tự động scale lên 100tr–1 tỷ):**
   - **Vấn đề thực tế:** Với vốn `60tr` và lô tối thiểu `100 cp`, nếu giữ cứng `riskPerTrade = 0.5%` (300k), nhà đầu tư không thể mua hầu hết cổ phiếu đầu ngành VN30 giá `60k–140k`.
   - **Giải pháp V3 (`riskEngine.js` + `stockHunterConfig.js`):**
     - Cấu hình bậc rủi ro linh hoạt theo quy mô NAV (mặc định qua `.env` `SH_RISK_PER_TRADE`):
       - `NAV <= 100tr`: `riskPerTrade = 0.01` (**1.0% = 600k/lệnh**), `reversalRiskPerTrade = 0.006` (**360k/lệnh**), `maxPlannedOpenRisk = 0.035` (3.5%), `maxPositions = 3` (tập trung vốn, không dàn trải quá mỏng), `maxSymbolExposure = 0.40` (24tr/mã).
       - `NAV > 100tr`: `riskPerTrade = 0.006–0.0075`, `maxPositions = 4–5`, `maxSymbolExposure = 0.35`.
     - Với cấu hình này (60tr, risk 1% = 600k): một mã giá `60,000đ` (SL 4% → rủi ro ~2,700đ/cp) sẽ định cỡ được **200 cp (12tr = 20% NAV)**, còn mã giá `120,000đ` định cỡ được **100 cp (12tr)** — vừa khớp kỷ luật lỗ tối đa ~1% NAV/lệnh vừa giao dịch được toàn bộ VN30!
     - Nếu 1 mã đạt điểm cực cao (`score >= 85`) nhưng chỉ vượt nhẹ ngưỡng 1 lô (vd `qRisk = 85 cp` trong khi `qCash >= 100` và `risk1Lot <= 1.25% NAV`), hiển thị rõ tùy chọn **`ADVISORY_MIN_LOT_100`** kèm cảnh báo rủi ro thực tế (`Rủi ro 1.15% NAV`) thay vì im lặng đẩy khỏi danh sách.

2. **Sửa dứt điểm Lỗi `weeklyStartNavVnd`, `updateLotStop` & `T+0 lowIntrabar`:**
   - **`ledgerService.js`:**
     - Lưu thêm `buyTimestamp` (ISO string) và `exchange` trên mọi `lot` trong `recordBuyFill`.
     - Bắt buộc `qty % 100 === 0` (trả `INVALID_LOT_SIZE_MUST_BE_MULTIPLE_OF_100`) và áp `roundToTick(initialStop, meta.exchange, 'floor')` cho default SL.
     - Thêm `weeklyStartWeekKey` (chuẩn ISO Week `YYYY-Www`) trong `updateNavTracking()` để tự động reset `weeklyStartNavVnd` mỗi đầu tuần mới (Thứ Hai).
     - Thêm phương thức `resetKillSwitch(reason, asOf)` (chỉ kích hoạt qua lệnh admin `/resetkill` sau khi xác nhận giảm tỷ trọng).
     - Thêm phương thức `syncMarkPrices(quotesBySymbol)` và gọi **ngay trong `runStockHunterScan`** trước khi chạy `updateLotStop`, chấm dứt lỗi từ chối nâng Trailing Stop.
   - **`exitEngine.js`:**
     - **Fix P0 `lowIntrabar` T+0:**
       ```js
       const isBoughtToday = activeLots.every(l => l.buyDate === currentVnDate);
       const effectiveLow = isBoughtToday ? price : lowIntrabar;
       ```
       (Trong ngày mua T+0, chỉ kích hoạt Hard Stop khi **giá hiện tại hoặc low của các nến 15m SAU `buyTimestamp`** chạm/thủng SL; từ T+1 trở đi mới dùng full-day `lowIntrabar`!).
     - Bổ sung kiểm tra **`maxHoldCalendarDays` (29 ngày lịch)** bên cạnh `maxHoldSessions` (19 phiên) trong nhánh P3 Time-Stop.
     - **Cơ chế Chốt Lời Từng Phần (Partial Take-Profit — cho vị thế `>= 200 cp` khả dụng):**
       - Khi `price >= lot.tpRef1` (hoặc lãi ròng `>= +6%`) và chưa chốt phần 1 (`!lot.partialTp1Taken`): phát tín hiệu **`P4_PARTIAL_TP1`** đề xuất chốt **50% khối lượng khả dụng** (làm tròn lô 100), đồng thời nâng SL phần còn lại lên hòa vốn `+0.8%` để gồng sóng lớn không áp lực tâm lý.
     - **Tinh chỉnh `P2 Thesis Invalidation`:** Yêu cầu xác nhận `close` dưới mức vô hiệu hoặc có ít nhất **2 yếu tố đồng thuận** (VD: `FAILED_BREAKOUT` + `RVOL >= 1.3`, hoặc `SUPPLY_PRESSURE_D` + mất `MA20`), tránh bán non chỉ vì 1 nến 15m rung lắc đầu sáng.

---

### Trụ cột 6: Nâng Cấp Trải Nghiệm Telegram, Chống Spam & Quản Trị Chủ Động

1. **Tách Format Báo Cáo Chính vs Delta Alert Gọn Nhẹ (`notifierService.js`, `scanService.js`):**
   - **Báo cáo chính (`09:30 / 11:30 / 13:30 / 14:00 / 14:20 / 14:50`):**
     - Bổ sung dòng **Macro 08:00 & Smart Money** ngay đầu bản tin:
       `• Bối cảnh ngoại: S&P500 +0.3% | Big Tech +0.9% | Khối ngoại sàn: -180 tỷ | VN30F Basis: -3.2đ`
     - Bổ sung **Top 3 Ngành Dẫn Dắt / Suy Yếu** (1–2 dòng từ `SectorRotation`).
     - Mỗi mã `BUY` hiển thị thêm: **Tầng chất lượng (Tier A/B)**, **Khối ngoại 5 phiên**, **Lý do đạt & Cảnh báo thiếu**.
     - Khung `09:30` hiển thị banner rõ: `🌅 BẢN TIN ĐẦU PHIÊN — Quan sát & Quản trị vị thế (Chưa khuyến nghị mua đuổi trước 09:45)`.
   - **Delta Alert trong phiên (`09:45–14:15`):**
     - Viết hàm riêng `formatCompactBuyAlert(newBuys, marketRegime, asOf)` chỉ 8–12 dòng (chỉ chứa đúng mã BUY mới + bối cảnh ngắn gọn, **không dump lại Watchlist/SpecialWatch/AvoidList**).
     - Đổi cooldown tín hiệu BUY từ `60 phút` sang **1 lần / mã / chiến lược / ngày** (trừ khi giá đổi trạng thái sang `EXIT` khẩn cấp), triệt tiêu spam hoàn toàn.

2. **Bổ sung Bộ Lệnh Tương Tác Telegram (`src/botHandler.js`):**
   - `/nganh` — Xem bảng xếp hạng 16 nhóm ngành (RS5, RS20, % trên MA20, trạng thái LEADING/IMPROVING/LAGGING).
   - `/kietban` — Xem danh sách Special Watch (`B1–B5`) kèm điểm Kiệt Bán `/8` và mốc Reclaim.
   - `/sl <MÃ> <GIÁ_SL_NGHÌN>` — Nâng Stop Loss thủ công (vẫn chặn hạ SL thấp hơn mức cũ theo kỷ luật thép).
   - `/thongke` — Xem hiệu suất Ledger thực tế: Tổng lệnh đã đóng, Winrate, Avg Win, Avg Loss, Profit Factor, Tổng PnL ròng sau phí/thuế, Max Drawdown.
   - `/global` — Gọi ngay báo cáo TTCK Quốc tế + Big Tech Mỹ + Giá Vàng bất kỳ lúc nào.
   - `/phantich <MÃ>` — Xem nhanh đa khung (1D/1W/15m), vùng Hỗ trợ/Kháng cự, RS20, Khối ngoại 5 phiên, trạng thái Cung–Cầu và điểm Kiệt Bán của 1 mã bất kỳ.
   - `/resetkill` — Mở khóa Kill Switch thủ công (chỉ dành cho admin trong `portfolioUserIds`) kèm ghi log audit.

3. **Tự động Đồng Bộ Trading Journal lên Google Sheet (`src/stock_hunter/services/journalSyncService.js`):**
   - Tận dụng `config.googleSheetWebhookUrl` sẵn có trong `src/config.js:132`.
   - Khi có lệnh MUA/BÁN (`recordBuyFill`, `recordSellFill`) hoặc kết phiên `14:50`, đẩy bất đồng bộ bản ghi chuẩn hóa (Ngày, Mã, Chiến lược, Regime, Giá vào/ra, SL, PnL ròng, Lý do thoát, MAE/MFE) lên Google Sheet mà không làm chậm luồng chính.

---

### Trụ cột 7: Backtest Engine 850 Ngày, Walk-Forward Calibration & Shadow Paper Auto-Tracker

1. **Historical Backtest Engine (`scripts/backtest_stock_hunter.js`):**
   - Tận dụng trực tiếp `data/sh_cache_d.json` (**850 ngày nến 1D × 131 mã + VNINDEX**).
   - Mô phỏng **đúng thực tế TTCK Việt Nam (Zero Look-ahead)**:
     - Tại ngày `T`, chỉ cắt dữ liệu `<= T` cho toàn bộ 131 mã & VNINDEX (tổng hợp 1W/1M point-in-time).
     - Khớp lệnh vào tại `Open(T+1)` hoặc `Close(T)` + slippage `0.15%`, áp phí mua `0.15%`.
     - **Khóa hàng T+2 thật sự:** Không được bán ở `T+1` và sáng `T+2`; chỉ cho phép cắt lỗ/chốt lời từ phiên `T+2` trở đi (đo chính xác tail-risk khi hàng kẹt T+2 dính sàn!).
     - Áp phí bán `0.15%` + thuế bán `0.10%` + slippage thoát `0.15%`.
   - **Báo cáo đầu ra (`docs/BACKTEST_STOCK_HUNTER_V3.md`):**
     - Tổng số lệnh, Winrate %, Average Win %, Average Loss %, **Profit Factor**, **Expectancy/lệnh**, **Max Drawdown %**, thời gian giữ trung bình (phiên), số lệnh bị kẹt lỗ do T+2.
     - Ma trận phân rã hiệu quả theo **từng Chiến lược (`S01..S06`)** và **từng Market Regime (`UPTREND_STRONG`, `UPTREND_WEAK`, `RANGE_WIDE`, `RECOVERY`, `DOWNTREND`)**.
     - Walk-Forward Split: Train/Calibrate 60% đầu (~500 ngày) → Out-of-Sample Validate 40% sau (~350 ngày).

2. **Shadow Paper Auto-Tracker (`src/stock_hunter/services/shadowTrackerService.js`):**
   - Chạy song song ở chế độ ngầm (`data/sh_shadow_trades.json`): tự động ghi nhận mọi tín hiệu `BUY_ZONE` bot bắn ra trong phiên, theo dõi diễn biến giá tại `T+1, T+2, T+3, T+5, T+10, T+15`, tính MFE (lãi tối đa đạt được), MAE (lỗ tối đa chịu đựng), và đánh giá thực tế xem chiến lược nào đang tạo edge thật trên thị trường hiện tại (học theo mô hình ExperienceLedger của mảng Phái sinh V11.2).

3. **Tiêu chuẩn Nghiệm thu trước khi nâng vốn thật (Promotion Gate):**
   - Out-of-sample Profit Factor **≥ 1.60**
   - Max Drawdown danh mục **≤ 8.0%**
   - Số mẫu tối thiểu **≥ 40 lệnh** qua ít nhất 2 chế độ thị trường khác nhau (Uptrend & Sideway/Downtrend)
   - Không có lỗi P0 về dữ liệu, T+2 lock, hay cắt lỗ oan.

---

## PHẦN IV: LỘ TRÌNH TRIỂN KHAI 5 PHASE & BỘ KIỂM THỬ V3.0

### 4.1. Kế Hoạch Triển Khai Theo Phase (Thứ Tự Ưu Tiên An Toàn Nhất)

| Phase | Tên Giai Đoạn | Phạm Vi File Sửa / Tạo Mới | Mục Tiêu Đầu Ra |
| :---: | :--- | :--- | :--- |
| **Phase 0** | **Vá khẩn cấp 6 lỗi P0** *(Ưu tiên làm ngay)* | `decisionEngine.js`, `universe.js`, `avoidList.js`, `exitEngine.js`, `ledgerService.js`, `marketDataProvider.js`, `features.js`, `strategies.js`, `riskEngine.js`, `stockHunterConfig.js` | Mở khóa 93 mã bị chặn, fix cắt lỗ oan T+0, fix `isFinalBar` 15m, fix lệch ngày `RS`, fix `S02` volume bypass, fix sizing 60tr & weekly NAV reset. |
| **Phase 1** | **Tối ưu Hạ tầng Data, Cache RAM & Lịch Phiên** | `marketDataProvider.js`, `scanService.js`, `marketRegime.js`, `stateStore.js`, `sectorRotation.js`, `src/index.js`, `calendar.js` | Cache 1D in-memory (bỏ đọc 25.5MB mỗi 45s), cache 15m incremental + chọn lọc Top 30, thêm mốc `14:20`, thay `14:46`→`14:50`, guard `09:30`, lưu `supplyDemandBySymbol`, lịch lễ 2026–2028. |
| **Phase 2** | **Smart Money, Cross-Market Bridge & Chiến Lược V3** | *Mới:* `smartMoneyProvider.js`, `eventCalendarService.js`, `contextBridge.js` <br/> *Sửa:* `globalMarketService.js`, `supplyDemand.js`, `specialWatch.js`, `strategies.js`, `decisionEngine.js` | Kích hoạt Foreign 10D + Tự doanh + GDKHQ, liên thông Big Tech 08:00 & VN30F Basis, mở cửa sổ Đáy 2 (2–8p), checklist 8 tiêu chí Kiệt Bán, mở khóa `S06` Uptrend Spring. |
| **Phase 3** | **Exit Partial TP, Telegram UX & Journal Sync** | `exitEngine.js`, `notifierService.js`, `scanService.js`, `botHandler.js`, *Mới:* `journalSyncService.js` | Partial TP1 (50%), Delta Alert gọn 1 lần/mã/ngày, thêm 7 lệnh Telegram (`/nganh`, `/kietban`, `/sl`, `/thongke`, `/global`, `/phantich`, `/resetkill`), đồng bộ Google Sheet. |
| **Phase 4** | **Backtest 850D, Calibration & Shadow Tracker** | *Mới:* `scripts/backtest_stock_hunter.js`, `shadowTrackerService.js`, `docs/BACKTEST_STOCK_HUNTER_V3.md` | Chạy walk-forward backtest 850 ngày, tinh chỉnh trọng số/ngưỡng dựa trên dữ liệu thực, bật Shadow Paper Auto-Tracker. |

---

### 4.2. Danh Mục Test Invariants Mới Cần Bổ Sung (`scripts/test_stock_hunter.js`)

Mọi chỉnh sửa ở Phase 0–3 bắt buộc phải có unit/integration test tự động đi kèm (giữ nguyên 16 test V2.1 hiện có + bổ sung 16 test V3.0):

| Mã Test | Nhóm | Kịch bản kiểm thử bắt buộc (Pass Criteria) |
| :---: | :--- | :--- |
| **V30-01** | Universe | Với `requireVerifiedQualityProfile: false`, mã Midcap thanh khoản ≥ 25 tỷ (`SHB, FTS, HSG, KBC...`) đạt `QUALITY_TIER_B`, **không** bị chặn BUY và **không** bị gắn `A11_QUALITY_UNKNOWN`. |
| **V30-02** | Universe | Với `requireVerifiedQualityProfile: true`, chỉ 36 mã `QUALITY_TIER_A` được BUY; `HBC` (`WARNING`) và `NVL` (`score < 65`) bị khóa ở mọi chế độ. |
| **V30-03** | Exit T+0 | Mua mã lúc `14:00` giá `20.0` (SL `19.2`), `quote.lowVnd` buổi sáng = `18.9`, `quote.priceVnd = 20.1` → `evaluateExitForSymbol` trả **`HOLD`** (KHÔNG kích hoạt `P1 HARD_STOP_HIT` oan). |
| **V30-04** | Exit T+1 | Sang ngày T+1, `quote.lowVnd = 19.1 <= 19.2` → kích hoạt **`P1`** và đánh dấu `stopBreached = true`. |
| **V30-05** | Data 15m | Nến 15m có open-time `10:00` tại `asOf = 10:05` phải có `final: false`; tại `asOf = 10:15:01` mới có `final: true`. Nến `14:30` (ATC) bị loại khỏi chuỗi 15m. |
| **V30-06** | RS Alignment | Stock & VN-Index đều giảm `-3%` trong phiên hôm nay → `rs5` và `rs20` không bị lệch `-3%` do thiếu `vnindexLive` hay lệch ngày nghỉ của mã tạm dừng GD. |
| **V30-07** | Strategy S02 | Giá vượt đỉnh 15p với `CLV = 0.85` nhưng `rvolPartial = 0.5x` và `rvol15 = 0.6x` → **KHÔNG** tạo `S02 CONFIRMED` (chỉ được `WATCH` hoặc bỏ qua). |
| **V30-08** | Strategy S06 | Uptrend Spring (`!isBottomSpring`) trả `CONFIRMED` ngay cả khi `reversalLiveEnabled = false`; Bottom Spring (`isBottomSpring`) vẫn yêu cầu `B5_CONFIRMED` + `reversalLiveEnabled = true`. |
| **V30-09** | SpecialWatch | Kịch bản Đáy 2 mất **6 phiên** sau B2 (test đáy cạn vol phiên 4–5, reclaim phiên 6) → chuyển đúng `B2 → B3 → B4 → B5_CONFIRMED` thay vì bị `B7_EXPIRED` sau 3 phiên. |
| **V30-10** | Smart Money | Mã bị khối ngoại bán ròng 6 phiên liên tiếp tổng `-150 tỷ` → bị chặn bởi `A12_FOREIGN_DUMP` dù chart kỹ thuật bật hồi. |
| **V30-11** | Macro Bridge | `macroSnapshot` sáng 08:00 ghi nhận `usBigTechAvgPct = -2.5%` → phiên `09:30` gắn `TECH_HEADWIND` và khóa mua đuổi nhóm `TECH`. |
| **V30-12** | MarketRegime | `vnindexLive` lỗi lúc `09:30` → `liquidityRatio` trả `null` (`UNKNOWN`), tuyệt đối không dùng volume cả ngày hôm qua chia `0.10` tạo `liquidityRatio = 10x`. |
| **V30-13** | Risk Sizing | Với NAV `60tr` và cấu hình tiered risk `1%`, mã giá `60,000đ` (SL `-3.8%`) định cỡ được `>= 100 cp` (`APPROVED_BUY`) thay vì `NO_TRADE_SIZE`. |
| **V30-14** | Ledger | `updateNavTracking()` tự động reset `weeklyStartNavVnd` khi bước sang tuần ISO mới; `recordBuyFill` từ chối số lượng lẻ `150 cp` và làm tròn tick cho default SL; `runStockHunterScan` cập nhật `lastPriceVnd` giúp `updateLotStop` nâng Trailing Stop thành công. |
| **V30-15** | Partial TP | Vị thế `400 cp` khả dụng đạt `price >= tpRef1` → trả hành động đề xuất chốt 50% (`200 cp`) + nâng SL phần còn lại về hòa vốn `+0.8%`. |
| **V30-16** | Schedule/Spam | Tại `09:30`, tín hiệu BUY bị hạ xuống `WATCH` (`EARLY_SESSION_NOISE_GUARD`). Trong ngày, cùng 1 mã chỉ bắn tối đa **1 Compact Delta Alert BUY/ngày**. |

---

### 4.3. Chỉ Số Nghiệm Thu Hệ Thống (Definition of Done V3.0)

1. **Tính đúng đắn:** `npm run test:all` (bao gồm toàn bộ 32 test Stock Hunter + Production Suite + 87 test VN30F) đạt **100% PASS**.
2. **Hiệu năng vận hành (Render Free Tier 512MB):**
   - Thời gian chạy 1 chu kỳ `runStockHunterScan` intraday: **≤ 4 giây** (giảm từ ~20–35s).
   - `runFastPositionGuardian` (45s/lần): **0 lần đọc đĩa đồng bộ**, thời gian xử lý **< 500ms**.
   - Bộ nhớ RSS ổn định **< 220 MB** khi chạy song song cả Cơ sở T+ và Phái sinh VN30F 24/24.
3. **Chất lượng định lượng (Backtest 850 ngày Out-of-Sample):**
   - Có báo cáo `docs/BACKTEST_STOCK_HUNTER_V3.md` đầy đủ phân rã theo chiến lược và Market Regime.
   - Đạt mục tiêu **Profit Factor ≥ 1.60**, **Max Drawdown ≤ 8.0%**, và loại bỏ hoàn toàn các chiến lược có Expectancy âm trước khi bật chế độ `live_advisory`.
