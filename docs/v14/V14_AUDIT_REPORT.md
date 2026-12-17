# PROJECT 99 — V14 AUDIT REPORT (Phase 0)

- **Ngày kiểm toán:** `2026-12-17` (Múi giờ `Asia/Ho_Chi_Minh`)
- **Phạm vi kiểm toán:** Toàn bộ pipeline giao dịch VN30F1M trong `d:\2026\c` (`src/derivatives/*`, `src/entrade/*`) trước khi viết bất kỳ code logic V14 nào.
- **Trạng thái production:** **Không thay đổi hành vi live/DEMO hiện tại (`V11.2` giữ nguyên làm Baseline)**. Mọi cờ `V14_*` mặc định `OFF`.

---

## 1. Kiến trúc hiện tại & Luồng Signal-to-Order

```text
VPS Realtime Quote + SSI Flow + DNSE/Entrade 1M/5M + 7 Trụ VN30
   │
   ▼
[src/derivatives/volumeScalper.js]
   ├─ fastTickCycle() (5s) ──► AutonomousDayManager.onPriceTick() ──► ExitArbiter ──► OrderCoordinator (OMS)
   ├─ pollCycle() (1M closed bar):
   │     ├─ flowEngine.analyzeFlow() + detectAbsorption()
   │     ├─ marketStructure.buildPriceMap()
   │     ├─ dominanceClassifier.classifyDominance()
   │     ├─ predictiveEntry.analyzePredictiveEntry()
   │     ├─ tradeDecision.detectPlaybookSetup()
   │     ├─ tradeDecision.calculateConfidence()
   │     ├─ tradeDecision.generateTradePlan() ──► stopGeometry.computeStopGeometry()
   │     └─ AutonomousDayManager.openPosition() ──► RiskGate ──► OrderCoordinator ──► EntradeClient (DEMO)
   ├─ pollCycle() (5M closed bar):
   │     └─ processNew5mCandle() (Rule 1 Breakout 115–145% MA Vol) ──► tradeDecision ──► openPosition()
   └─ pollCycle() (13:45–14:15 DEMO Probe):
         └─ maybeOpenDemoDailyProbe() (chỉ chạy khi ngày đó chưa có lệnh nào)
```

*Ghi chú về tầng V13 đã tồn tại:* `src/derivatives/v13ShadowOrchestrator.js`, `intelligence/dynamicLiquidityMap.js`, `intelligence/microstructureEngine.js`, `intelligence/predictiveLiquidityRadar.js`, `intelligence/regimeTransitionEngine.js`, `decision/opportunityFunnel.js`, `execution/positionThesisMonitor.js`, `backtest/v13ReplayEngine.js`, `backtest/walkForwardEngine.js`, `learning/counterfactualEngine.js` đã được xây dựng nhưng **toàn bộ cờ `V13_*` đang mặc định `false`**, nên chưa kết nối trực tiếp vào vòng quyết định đối chiếu của `volumeScalper.js`.

---

## 2. Danh sách Hard Veto & Điều kiện lọc hiện có

### 2.1 Hard Veto an toàn thực sự (Cần GIỮ NGUYÊN)
1. **Execution Mode & TLS (`entradeConfig.js`, `entradeClient.js`, `riskGate.js`):** Cấm tuyệt đối `EXECUTION_MODE=LIVE` (`LIVE_MODE_FORBIDDEN`), cấm `ENTRADE_TLS_INSECURE=true`.
2. **Contract Validation (`entradeConfig.isBrokerVerifiedContractSymbol`):** Cấm đặt lệnh bằng chart alias `VN30F1M`/`VN30F2M`, chỉ chấp nhận mã hợp đồng HNX thật (`41I1...` / `VN30FyyMM`).
3. **OMS State Integrity (`positionStore.js`, `orderCoordinator.js`):** Chống mở trùng lệnh (`CONCURRENT_ENTRY_IN_FLIGHT`), cấm mở khi không `FLAT`, `ACK != FILL`, `EXIT_PENDING` self-heal trước khi hành động mới.
4. **Risk Budget & Circuit Breaker (`riskGate.js`):** Kiểm tra `maxContracts`, `maxRiskPerTradePct/Vnd`, `maxOrdersPerMinute`, `dataQuality.isTradable`, `circuitBreakerLatched`, `killSwitch`.
5. **Expiry Day Guard (`expiryRolloverEngine.js`, `autonomousDayManager.js`):** Cấm giữ hợp đồng đang đáo hạn qua đêm (`EXPIRY_DAY_NO_OVERNIGHT_HOLD`).
6. **Hard Session Cutoff (`volumeScalper.js`, `tradeDecision.js`):** Không mở mới sau `14:20` (`STOP_ENTRY_TIME`), cấm mở khung giờ tử thần `14:00–14:25`, đóng bắt buộc cuối phiên `14:28`.

### 2.2 Bộ lọc chiến lược đang gây lỗi Timing/Location (Mục tiêu V14 sửa)
1. **Nhánh 5M Breakout (`volumeScalper.js` L2282–2365):**
   - Gọi `tradeDecision.calculateConfidence()` **không truyền `allCandles`**, nên `LATE_MIDWAVE_CHASE_GUARD` bị bỏ qua hoàn toàn sau các cây Marubozu dài.
   - Đánh breakout theo điều kiện `close < ma20 && close < ma50` + `volRatio 115–145%` → bản chất là **vào muộn sau khi xung lực đã chạy xa**.
2. **Lỗ hổng `pulledBackNearEma9` trong `LATE_MIDWAVE_CHASE_GUARD` (`tradeDecision.js` L876–888):**
   - Khi nến Marubozu đạp mạnh (`1756 → 1752 → 1747`), `EMA9` kéo tụt xuống `~1750.5`. Khi giá hồi nhẹ lên `1750`, điều kiện `|price - ema9| <= 1.5` trả về `true`, **vô hiệu hóa hoàn toàn khóa chặn đuổi lưng chừng** (gây trực tiếp Case B `17/12 S1750`).
3. **Chưa có Range Midpoint Penalty & Noise-Zone Exclusion (`tradeDecision.js`, `stopGeometry.js`):**
   - Trong phiên thanh khoản thấp sideway (`1755–1757`, sau đó `1749–1753`), hệ thống không phân biệt được `RANGE_LOW_LIQUIDITY` với breakdown có acceptance.
   - `stopGeometry.js` đặt SL dựa trên `slAnchor + atrNoise` nhưng không kiểm tra xem SL có nằm **lọt giữa vùng nhiễu vừa bị quét 2 đầu (`1749–1753`)** hay không (gây SL non `1753` ở Case B).
4. **Nhầm lẫn Bearish Context với Immediate Short (`16/12 S1758` — Case A):**
   - Đầu phiên sáng có lực bán chủ động trội hơn, bot Short ngay đáy sáng `1758` mà chưa kiểm tra **Seller Exhaustion vs Sell Absorption** và **Liquidity Pool phía trên (`1760–1763`)** đang hút giá quét SL trước khi giảm thật vào buổi chiều.

---

## 3. Data Dictionary — Thực tế dữ liệu CÓ THẬT vs CHƯA CÓ

| Trường dữ liệu | Nguồn thực tế trong repo | Độ tin cậy | Hạn chế & Quy tắc V14 |
|---|---|---|---|
| **1M / 5M OHLCV VN30F1M** | `dataFetcher.js` (DNSE/Entrade chart API) | Cao (khi lọc `partitionBarsByFinality`) | Chỉ dùng nến đã đóng (`nowSec >= openTs + interval`); tuyệt đối không dùng nến đang hình thành để tạo swing/indicator. |
| **Realtime Last + Top Bid/Ask** | `dataFetcher.fetchRealtimeFuturesPrice()` (VPS) | Trung bình (polling 5s, `sampled: true`) | Không phải websocket tick-by-tick; có thể sót micro-sweep giữa 2 lần poll 5s. |
| **Matched Buy/Sell Flow** | `orderFlowTracker.fetchSSIMatchedFlow()` (SSI) | Trung bình–Cao khi SSI sống | Khi SSI lỗi, hệ thống fallback ước lượng từ nến → V14 **bắt buộc đánh dấu `aggressor_known = false`, hạ confidence**. |
| **7 Trụ VN30 & VN30 Index** | `pillarMonitor.analyzePillars()` | Cao | Cập nhật theo nhịp poll, phản ánh đồng thuận cơ sở. |
| **OI (Open Interest)** | `oiTracker.js` | EOD (độ trễ cuối ngày) | Chỉ tham khảo bối cảnh; **cấm dùng OI cùng ngày trong replay intraday** (chống look-ahead). |
| **Full L3 Order Book Events (Add/Cancel/Modify)** | **KHÔNG CÓ** | Không khả dụng | `hasL3OrderEvents = false`. **Cấm bịa spoofing hoặc khẳng định smart money gom hàng chắc chắn**; chỉ gán `POSSIBLE_SELL_ABSORPTION` / `POSSIBLE_SELLER_EXHAUSTION` kèm hạ confidence. |

---

## 4. Rủi ro Look-Ahead đã kiểm tra
1. **Swing High/Low & Liquidity Zones:** Bắt buộc chỉ xác nhận đỉnh/đáy sau khi đóng đủ `rightBars` nến phía sau (strictly causal); zone có `created_at` và `expires_at` bất biến, không sửa ngược quá khứ.
2. **Volume-at-Price / Session High-Low:** Chỉ cộng dồn các nến có `closeTs <= decisionTs`.
3. **Hậu kiểm đa chân trời (`+1/3/5/10/20p`):** Chỉ chạy trong module đánh giá offline/post-hoc (`v14Journal` / `v14Evaluator`), tuyệt đối không truyền ngược vào feature tại thời điểm quyết định.
4. **Timezone & Lịch phiên:** Mọi timestamp chuẩn hóa theo `Asia/Ho_Chi_Minh`, tôn trọng phiên sáng `09:00–11:30`, nghỉ trưa `11:30–13:00`, phiên chiều `13:00–14:30`, ATC `14:30–14:45`.

---

## 5. Danh sách File sẽ thêm mới & chỉnh sửa

### Thêm mới (đóng gói gọn trong `src/derivatives/v14/` — không đụng logic Baseline)
- `src/derivatives/v14/v14Journal.js` — Unified Trade & No-Trade Journal + Multi-Horizon Outcome Labeler (Phase 1)
- `src/derivatives/v14/liquidityMapEngine.js` — Module A: Causal Liquidity Map & Path Candidates (Phase 2)
- `src/derivatives/v14/behaviorTrapRadar.js` — Module B: Absorption / Exhaustion / Vacuum / Trap Radar (Phase 3)
- `src/derivatives/v14/regimeEntryLocationEngine.js` — Module C: Regime Classifier, Impulse Extension & 5-Component Entry Location Score (Phase 2 + 4)
- `src/derivatives/v14/adaptiveStopEngine.js` — Adaptive Structural SL + Noise-Zone Guard (Phase 4)
- `src/derivatives/v14/decisionStateMachine.js` — 9-State Decision Machine + Entry Contract Builder (Phase 4)
- `src/derivatives/v14/v14ShadowRunner.js` — Live/Replay Shadow Orchestrator (0 lệnh thật, chạy song song Baseline) (Phase 5)
- `src/derivatives/v14/v14Evaluator.js` — Deterministic Replay & 5-Way Ablation Harness (`Baseline` vs `Liquidity` vs `Behavior` vs `Entry Location` vs `Full V14`) (Phase 4–5)
- `src/derivatives/v14/index.js` — Public exports

### Chỉnh sửa tối thiểu (chỉ thêm Feature Flags mặc định `OFF` + Shadow hook)
- `src/entrade/entradeConfig.js` — Thêm 6 cờ `V14_*` (mặc định `false`).
- `src/derivatives/volumeScalper.js` — Thêm hook shadow non-blocking cho `v14ShadowRunner` khi `V14_SHADOW_ENABLED=true` hoặc `V14_JOURNAL_ONLY=true` (tuyệt đối không can thiệp đường đặt lệnh khi `V14_EXECUTION_ENABLED=false`).

### Kiểm thử & Báo cáo
- `tests/derivatives-alert/unit/v14CoreModules.test.js` — Unit tests cho `V14-001` → `V14-020`.
- `tests/derivatives-alert/integration/v14ReplayAndShadow.test.js` — Replay Case A (`16/12 S1758`), Case B (`17/12 S1750/1753`), Ablation & Shadow Zero-Live-Call tests.
- `docs/v14/V14_BACKTEST_ABLATION_REPORT.md` & `docs/v14/V14_IMPLEMENTATION_REPORT.md`.
