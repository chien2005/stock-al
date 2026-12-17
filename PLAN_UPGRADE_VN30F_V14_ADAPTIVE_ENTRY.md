# PROJECT 99 — V14: ADAPTIVE ENTRY & LIQUIDITY-TRAP ENGINE
**(Bản Kế Hoạch Kỹ Thuật Chuẩn Hóa Cho Repo `d:\2026\c` — VN30F1M Intraday First)**

- **Loại tài liệu:** Engineering Upgrade Plan & Implementation Specification
- **Phiên bản mục tiêu:** `V14.0` (Xây dựng có kế thừa trên nền `V11.2 OMS/ExitArbiter` + hạ tầng `V13/V13.1`, **không viết lại từ đầu**)
- **Phạm vi ưu tiên:** `VN30F1M` intraday trước tiên; kiến trúc tách biệt để tái sử dụng cho cổ phiếu T+ (`src/stock_hunter/`) sau khi kiểm chứng độc lập.
- **Chế độ triển khai ban đầu:** **Audit → Deterministic Replay → Shadow Trading** (tất cả cờ `V14_*` mặc định `OFF`; **cấm bật giao dịch tiền thật / thay đổi production execution khi chưa hoàn tất Phase 0–5 và được phê duyệt**).
- **Nguyên tắc cốt lõi:**
  > **Đúng hướng không đồng nghĩa với đúng điểm vào.**  
  > Không thêm một rừng indicator. Không biến mọi tín hiệu thành Hard Veto. Chỉ dùng **3 module phân tích cốt lõi + 1 Decision State Machine**, giải thích được, replay deterministic được, và đo lường được trên holdout.

---

## 0. Tóm tắt vấn đề thực tế sau 2 phiên Demo (`16/12` & `17/12/2026`)

Qua quan sát 2 phiên giao dịch demo thực tế trên VN30F1M, hệ thống **đọc đúng xu hướng lớn (nghiêng Short)** nhưng vẫn bị **quét Stop Loss ngay trong vùng nhiễu** trước khi xu hướng chính diễn ra. Đây là lỗi **Entry Timing & Entry Location**, không phải lỗi nhận diện xu hướng khung lớn.

### Hai case thực chiến làm bài toán chuẩn (Benchmark Cases)

1. **Case A — Phiên `16/12/2026` (Short quá sớm tại đáy sáng `1758`):**
   - Đầu phiên sáng có áp lực bán và tỷ lệ khớp bán chủ động trội hơn; bot mở **Short 5 HĐ @ `1758.0`**, SL `1762.5` (vô tình là vùng đáy thấp nhất buổi sáng).
   - Giá không giảm tiếp ngay mà đi ngang, nhích lên từng bước quét qua vùng `1760 → 1762+`, loại bỏ vị thế Short trước khi thị trường mới thực sự đổ mạnh về chiều.
   - **Bản chất lỗi:** Đánh đồng *bối cảnh giảm + lực bán đầu phiên* thành *lệnh Short ngay*, bỏ qua dấu hiệu **bên bán ngừng đẩy / hấp thụ cục bộ** và **cụm thanh khoản (liquidity pool) treo ngay phía trên**.

2. **Case B — Phiên `17/12/2026` (Sideway thanh khoản bé + Short đuổi sau Marubozu @ `1750`, SL `1753`):**
   - Thanh khoản thấp, chủ đạo sideway. Buổi sáng đi ngang hẹp `1755–1757` suốt 1 tiếng; giá 2 lần quét xuống `1752–1753` rồi rút chân xanh, tạo cảm giác đáy sau cao hơn (bẫy thế Long giả).
   - Sau đó xuất hiện 1 nến Marubozu bán mạnh `1756 → 1752`, đạp tiếp về đáy `1747` rồi rút chân xanh hồi lại.
   - Bot vào **Short @ `1750`, SL `1753`** — quá muộn (sau khi nhịp giảm đã đi phần lớn quãng đường `1756 → 1747`) và đặt SL `3đ` nằm đúng trong **vùng sideway quét 2 đầu `1749–1753`**.
   - **Bản chất lỗi:** Logic *"confirm sau breakout / nến lớn"* tiếp tục bán đúng vào đáy nhịp impulse khi phần dư địa giảm còn lại mỏng hơn rủi ro hồi/nhiễu, khiến bot trở thành thanh khoản cho các pha giật hai đầu.

### Kết luận thiết kế bắt buộc cho V14
- **Regime / Trend lớn chỉ là bối cảnh**, tuyệt đối không phải lệnh giao dịch.
- **Không Short** chỉ vì có nến đỏ Marubozu hay vừa thủng đáy.
- **Không Long** chỉ vì có rút chân xanh hay đáy sau cao hơn trong biên sideway.
- Trước mỗi lệnh, AI phải trả lời rõ: *đang ở đâu trong biên độ? giá vừa chạy bao xa? vùng thanh khoản trên/dưới ở đâu? bên chủ động còn lực hay đã cạn/bị hấp thụ? invalidation nằm ngoài vùng nhiễu ở đâu?*
- Nếu **hướng lớn đúng nhưng vị trí vào xấu**, quyết định chuẩn phải là **`WAIT / WATCH`**, không cố ép lệnh.

> **Lưu ý thống kê:** 2 phiên demo chỉ dùng để phát hiện giả thuyết lỗi và dựng testcase tái hiện — **tuyệt đối không dùng riêng 2 phiên để overfit tham số**. Mọi cải tiến V14 phải được kiểm chứng bằng Walk-Forward & Holdout trên nhiều regime.

---

## 1. Audit nhanh mã nguồn hiện tại của Repo `d:\2026\c` (Tại sao lỗi vẫn xảy ra?)

| Thành phần hiện tại trong repo | Vai trò hiện tại | Điểm nghẽn trực tiếp gây ra Case A (`1758`) & Case B (`1750/1753`) |
|---|---|---|
| [volumeScalper.js](file:///d:/2026/c/src/derivatives/volumeScalper.js) (`L1179–1437`, `L2282–2407`) | Engine thực thi chính đang chạy live (1M + 5M) | 1. Nhánh **5M Breakout (`L2282–2365`)** gọi `tradeDecision.calculateConfidence()` nhưng **không truyền `allCandles`**, khiến `LATE_MIDWAVE_CHASE_GUARD` bị bỏ qua hoàn toàn.<br>2. Toàn bộ các cờ `V13_*` đang mặc định `OFF`, nên toàn bộ `dynamicLiquidityMap`, `predictiveLiquidityRadar`, `trapVetoEngine` **chưa tham gia ra quyết định hay shadow đối chiếu trực tiếp trên cùng decision cycle với `volumeScalper.js`**. |
| [tradeDecision.js](file:///d:/2026/c/src/derivatives/tradeDecision.js) (`L152–922`) | Playbook setup + chấm điểm 5 lớp + Hard Filters | 1. Trong `LATE_MIDWAVE_CHASE_GUARD`: điều kiện `pulledBackNearEma9` (`|price - ema9| <= 1.5`) bị vô hiệu khi giá rơi mạnh (`1756 → 1747`) làm `EMA9` tụt theo về `1750.5` → hồi lên `1750` lại bị hiểu nhầm là "pullback sát EMA9"!<br>2. Chưa có **Range Midpoint Penalty**, **Impulse Extension Score**, **Remaining Liquidity Room**, và phân tách rõ **Absorption vs Exhaustion vs Liquidity Vacuum**. |
| [stopGeometry.js](file:///d:/2026/c/src/derivatives/execution/stopGeometry.js) | Tính SL cấu trúc không clamp | Đặt SL theo `slAnchor + atrNoise` nhưng **chưa kiểm tra xem SL có đang nằm lọt giữa vùng nhiễu / biên sideway vừa bị quét nhiều lần (`1749–1753`)** hay không. Khi `maxStopPoints` chật, dễ sinh SL non `3.0–3.5đ` ngay trong vùng quét. |
| [predictiveEntry.js](file:///d:/2026/c/src/derivatives/predictiveEntry.js) | Bắt Spring / Upthrust / Quiet Accum / Exhaustion | Dựa chủ yếu vào hình học râu nến 1M và ngưỡng tĩnh; chưa gắn với **Decision State Machine (`WATCH → READY`)** và **Liquidity Map** đa khung. |
| `src/derivatives/intelligence/*` & `decision/*` (`V13/V13.1`) | Hạ tầng đã xây sẵn (đang `OFF`) | Đã có sẵn các khối nền tốt: `v13MarketDataHub.js`, `dynamicLiquidityMap.js`, `microstructureEngine.js`, `predictiveLiquidityRadar.js`, `regimeTransitionEngine.js`, `opportunityFunnel.js`, `positionThesisMonitor.js`, `v13ReplayEngine.js`, `walkForwardEngine.js`, `counterfactualEngine.js`. **V14 sẽ tái sử dụng tối đa hạ tầng này, KHÔNG xây trùng!** |
| `src/entrade/oms/*` + [exitArbiter.js](file:///d:/2026/c/src/derivatives/execution/exitArbiter.js) | OMS, RiskGate, Reconciler, ExitArbiter | Đã được hardening ổn định (`ACK != FILL`, `EXIT_PENDING` self-heal, `MTL/MOK/MAK/Auto-LO`, `50% SL`, `TP1/TP2/TP3`, Expiry Guard). **V14 KHÔNG thay đổi broker adapter/OMS execution trong Phase 0–5.** |

---

## 2. Kiến trúc V14 tối giản (3 Module Cốt Lõi + 1 Decision State Machine)

```mermaid
flowchart TD
    A["Market Data Hub + Data Quality Gate\n(v13MarketDataHub / dataQualityGate)"] --> B["Module A: Liquidity Map\n(Vùng thanh khoản trên/dưới + Path Bias)"]
    A --> C["Module B: Behavior & Trap Radar\n(Absorption vs Exhaustion vs Vacuum + Trap Risk)"]
    A --> D["Module C: Regime & Entry Location\n(Range/Trend/Transition + Impulse Extension + Location Score)"]
    B --> E["Decision State Machine\n(FLAT / WATCH / READY / IN_POSITION / COOLDOWN / DATA_HALT)"]
    C --> E
    D --> E
    E --> F["Adaptive Stop & Entry Contract\n(Invalidation + Noise Zone Guard + Risk Budget)"]
    F --> G["Independent RiskGate & OMS\n(src/entrade/oms/* — Giữ nguyên không phá vỡ)"]
    G --> H["Unified Trade & No-Trade Journal\n(Ghi cả ENTER, WAIT, NO_TRADE, MISSED_OPP)"]
    H --> I["Deterministic Replay & Walk-Forward Lab\n(Baseline vs Ablations vs Full V14)"]
    I -.->|"Đánh giá định kỳ offline"| D
```

### Quy tắc kiến trúc
- **3 module phân tích (`A`, `B`, `C`) chỉ tạo `evidence`, tuyệt đối không tự gửi lệnh.**
- **Decision State Machine** tổng hợp evidence → quyết định trạng thái (`FLAT / WATCH / READY / REDUCE_OR_EXIT`).
- **RiskGate (`src/entrade/oms/riskGate.js`)** giữ quyền kiểm soát an toàn vốn độc lập.
- **Tách bạch Baseline vs V14:** Baseline (`V11.2`) giữ nguyên chạy song song để so sánh A/B trong Shadow Mode.

### Bảng Reuse vs Build (Tận dụng tối đa repo `d:\2026\c`)

| Thành phần V14 | File tái sử dụng trong repo | Module V14 mới cần tạo (`src/derivatives/v14/`) |
|---|---|---|
| **Data & Quality Gate** | `data/v13MarketDataHub.js`, `data/dataQualityGate.js`, `data/contractResolver.js` | Dùng trực tiếp + chuẩn hóa `capabilityFlags` (`hasOrderBook`, `hasAggressor`, `hasL3Events=false`) |
| **Module A: Liquidity Map** | `intelligence/dynamicLiquidityMap.js`, `marketStructure.js` | `v14/liquidityMapEngine.js` (wrapper chuẩn hóa schema V14: `zone_id`, `side`, `source_quality`, `estimated_attraction_score`, `expires_at`, `path_bias`, `what_would_change_my_view`) |
| **Module B: Behavior & Trap Radar** | `intelligence/microstructureEngine.js`, `intelligence/predictiveLiquidityRadar.js`, `flowEngine.js` | `v14/behaviorTrapRadar.js` (tách rạch ròi `SELL_ABSORPTION` vs `SELLER_EXHAUSTION` vs `LIQUIDITY_VACUUM`, tính mềm `short_trap_risk`, `long_trap_risk`, `two_sided_sweep_risk`) |
| **Module C: Regime & Entry Location** | `intelligence/regimeTransitionEngine.js`, `tradeDecision.js` | `v14/regimeEntryLocationEngine.js` (`RANGE_LOW_LIQUIDITY`, `impulse_extension`, `late_entry_penalty`, `mid_range_penalty`, `retest_zone`, `entry_location_score` 5 thành phần) |
| **Decision State Machine** | `execution/positionThesisMonitor.js` | `v14/decisionStateMachine.js` (8 states hợp lệ + Entry Contract đầy đủ trước khi `READY`) |
| **Adaptive Stop Loss** | `execution/stopGeometry.js` | `v14/adaptiveStopEngine.js` (thêm **Noise-Zone Guard**: cấm đặt SL giữa vùng range/sweep vừa bị quét; vượt risk budget thì giảm size hoặc bỏ lệnh, tuyệt đối không ép SL) |
| **Journal, Replay & Shadow** | `data/microstructureRecorder.js`, `backtest/v13ReplayEngine.js`, `backtest/walkForwardEngine.js`, `learning/counterfactualEngine.js`, `decision/opportunityFunnel.js` | `v14/v14Journal.js`, `v14/v14ShadowRunner.js`, `v14/v14Evaluator.js` (log đầy đủ ENTER/WAIT/NO_TRADE + hậu kiểm 1/3/5/10/20 phút + so sánh ablation Baseline vs V14) |

---

## 3. Đặc tả chi tiết 3 Module Cốt Lõi & State Machine

### 3.1 Module A — LIQUIDITY MAP (`v14/liquidityMapEngine.js`)

**Nguồn dựng vùng thanh khoản (chỉ dùng dữ liệu đã đóng / strictly causal, zero look-ahead):**
1. Đỉnh/đáy intraday gần nhất, swing high/low (`rightBars` đã đóng), equal highs / equal lows.
2. Cụm khối lượng khớp tập trung (volume-at-price / POC / VAH / VAL từ dữ liệu khớp).
3. Cụm lệnh chờ bid/ask và độ sâu sổ lệnh VPS/SSI (chỉ khi feed tươi & hợp lệ).
4. Vùng breakout/breakdown vừa tạo, vùng retest thất bại, vùng bị từ chối nhiều lần (như vùng `1752–1753` ở Case B).
5. Mốc tham chiếu phiên trước (PDH/PDL, Open, Close, VWAP).

> **Tính trung thực nhận thức (Epistemic Honesty):** Chỉ gọi là **`liquidity_candidates`**, tuyệt đối không khẳng định "vùng stop-loss chắc chắn của thị trường". Tự động hạ `confidence` khi thiếu depth hoặc chỉ có OHLCV.

**Schema chuẩn của từng zone:**
```json
{
  "zone_id": "Z_SWING_HIGH_1757_0",
  "side": "ABOVE_PRICE | BELOW_PRICE | CONTAINING_PRICE",
  "lower_price": 1756.5,
  "upper_price": 1757.5,
  "zone_type": "SWING | EQUAL_HIGH_LOW | VOLUME_CLUSTER | ORDER_BOOK | PRIOR_SESSION | BREAK_RETEST",
  "distance_points": 2.4,
  "evidence": ["EQUAL_HIGH_3_TOUCHES", "SESSION_HIGH_CLUSTER"],
  "source_quality": "HIGH | MEDIUM | LOW",
  "estimated_attraction_score": 0.78,
  "confidence": 0.72,
  "created_at": "2026-12-17T09:45:00+07:00",
  "expires_at": "2026-12-17T11:30:00+07:00"
}
```

**Output chọn mục tiêu kế tiếp:**
```json
{
  "next_liquidity_candidates": [
    { "zone_id": "...", "relative_priority": 1, "supporting_evidence": ["..."] }
  ],
  "path_bias": "UP | DOWN | TWO_SIDED | UNCLEAR",
  "path_confidence": 0.62,
  "what_would_change_my_view": ["ACCEPTANCE_BELOW_1751.5_WITH_FLOW"]
}
```
*(Cho phép kịch bản hai phía `TWO_SIDED` cùng tồn tại thay vì ép dự báo 1 chiều duy nhất.)*

---

### 3.2 Module B — BEHAVIOR & TRAP RADAR (`v14/behaviorTrapRadar.js`)

**9 trạng thái hành vi bắt buộc phân biệt:**
- `SELL_ABSORPTION` / `BUY_ABSORPTION` *(chỉ gắn nhãn khi có đủ bằng chứng khớp chủ động + price impact giảm + bid/ask giữ vững/bổ sung; nếu chỉ có OHLCV chỉ được ghi `POSSIBLE_*`)*
- `SELLER_EXHAUSTION` / `BUYER_EXHAUSTION` *(tốc độ khớp chủ động giảm, ngừng mở rộng cực trị, giá nhích lại mà không cần cầu/cung lớn)*
- `LIQUIDITY_VACUUM` *(sổ mỏng / độ sâu thấp, khối lượng nhỏ nhưng giá trượt mạnh — cấm hiểu nhầm là gom/xả)*
- `TWO_SIDED_SWEEP` *(xuyên lần lượt 2 biên/đỉnh đáy gần rồi quay lại vào trong)*
- `FAILED_BREAKDOWN` *(nguy cơ Short Trap)* / `FAILED_BREAKOUT` *(nguy cơ Long Trap)*
- `DIRECTIONAL_ACCEPTANCE` *(duy trì ngoài vùng phá vỡ, retest giữ vững, flow/vol hỗ trợ)*

**Phân tách bắt buộc (giải trực tiếp Case A `1758`):**
| Trường hợp | Điều kiện nhận diện | Nhãn được phép khi thiếu depth L2/L3 |
|---|---|---|
| **A. Hấp thụ mua (`SELL_ABSORPTION`)** | Bán chủ động mạnh + giá giảm ít + bid giữ/bổ sung + đáy test nhiều lần không thủng | `POSSIBLE_SELL_ABSORPTION` (confidence giảm) |
| **B. Bên bán kiệt/rút lui (`SELLER_EXHAUSTION`)** | Tốc độ & volume bán chủ động giảm rõ + ngừng tạo đáy mới + giá nhích nhẹ trên ask mỏng | `POSSIBLE_SELLER_EXHAUSTION` |
| **C. Khoảng trống thanh khoản (`LIQUIDITY_VACUUM`)** | Sổ 2 phía mỏng + volume nhỏ tạo biên giá lớn | `LIQUIDITY_VACUUM` (cấm gắn nhãn "gom/xả") |

**Trap Risk Scores (Cảnh báo mềm có evidence — KHÔNG dùng làm Hard Veto cứng):**
- `short_trap_risk` (`0..1`), `long_trap_risk` (`0..1`), `two_sided_sweep_risk` (`0..1`).
- Diễn tiến Short Trap theo bậc:
  - Bước 1–2 *(giảm nhanh sát liquidity dưới + price impact giảm)* → **`WARNING`**
  - Bước 3–4 *(không giữ được dưới đáy + reclaim vùng breakdown)* → **`DEVELOPING_SETUP`**
  - Bước 5 *(trigger thực thi + invalidation rõ + risk budget đủ)* → mới xem xét hành động. **Tuyệt đối không đảo chiều Long chỉ vì 1 cây rút chân.**

---

### 3.3 Module C — REGIME & ENTRY LOCATION (`v14/regimeEntryLocationEngine.js`)

**7 trạng thái Regime theo hành vi (đánh giá theo cửa sổ thích nghi, không dựa 1 cây nến):**
`TREND_UP`, `TREND_DOWN`, `RANGE_LOW_LIQUIDITY`, `RANGE_NORMAL`, `VOLATILE_TWO_SIDED`, `TRANSITION`, `UNKNOWN_DATA_QUALITY`.

**Quy tắc xử lý 2 kịch bản tử huyệt:**

1. **Trong `RANGE_LOW_LIQUIDITY` (giải Case B sáng `1755–1757` & chiều `1749–1753`):**
   - Xác định `range_high`, `range_low`, `range_mid` kèm `edge_confidence`.
   - **Mid-Range Penalty:** Không mở vị thế mới ở giữa range khi R:R sau chi phí kém (*strategy preference*, không phải Hard Veto toàn cục).
   - Không Long chỉ vì đáy sau cao hơn, không Short chỉ vì đỉnh sau thấp hơn.
   - Nếu độ rộng biên quá hẹp so với `spread + slippage + stop_buffer`, ghi `NO_TRADE_RANGE_TOO_NARROW`.

2. **Sau nến Impulse lớn — Marubozu (giải Case B `1756 → 1752 → 1747 → S1750`):**
   - **Cấm tuyệt đối:** *"Marubozu đỏ / phá đáy → Short ngay"* (kể cả trên nhánh 5M!).
   - Tính bắt buộc:
     - `impulse_extension`: khoảng cách từ vùng cân bằng / biên range chuẩn hóa theo ATR/noise (KHÔNG dùng `EMA9` làm cớ miễn trừ vì EMA9 chạy tụt theo nến Marubozu!).
     - `distance_to_next_liquidity`: khoảng trống còn lại tới liquidity target phía trước.
     - `late_entry_penalty`: điểm phạt tăng mạnh khi đã chạy quá `>= 60%` biên hoặc sát liquidity ngược chiều.
     - `retest_zone` & `invalidation_zone`.
   - Ưu tiên chờ **Pullback/Retest vùng breakdown (`1752–1755`) + rejection + lực bán quay lại**, HOẶC **breakdown có acceptance + retest thất bại với SL ngoài vùng nhiễu**. Nếu giá chạy luôn không hồi → chấp nhận bỏ lỡ (`MISSED_NO_CHASE`), không đuổi.

**Entry Location Score (5 thành phần cấu hình được, không hardcode):**
1. `location_quality` (gần biên/vùng cấu trúc vs giữa range)
2. `liquidity_path` (dư địa tới target đủ bù SL + phí + slippage?)
3. `behavior_alignment` (flow/absorption/exhaustion hỗ trợ?)
4. `regime_fit` (setup khớp regime hiện tại?)
5. `execution_quality` (spread, depth, slippage chấp nhận được?)
*Trừ điểm mềm:* `late_entry_penalty`, `opposing_pool_penalty`, `stop_in_noise_penalty`, `low_data_confidence_penalty`.

---

### 3.4 Decision State Machine (`v14/decisionStateMachine.js`)

**8 trạng thái hợp lệ:**
`FLAT` | `WATCH_LONG` | `WATCH_SHORT` | `READY_LONG` | `READY_SHORT` | `IN_POSITION` | `REDUCE_OR_EXIT` | `COOLDOWN` | `DATA_HALT`

**Luồng quyết định 7 bước:**
1. Data Health hợp lệ? Nếu không → `DATA_HALT`.
2. Cập nhật `Liquidity Map` + `Regime` + `Behavior & Trap Radar`.
3. Có cảnh báo Trap/Behavior mới hình thành → chuyển `WATCH_LONG` / `WATCH_SHORT` (chưa tự động vào chỉ vì cảnh báo).
4. Đánh giá `Entry Location Score` → vị trí chưa đủ lợi thế → giữ `FLAT / WATCH` và log `reason_codes` + vùng giá chờ.
5. Hội tụ đủ **Entry Contract** (`entry_type`, `entry_zone`, `trigger`, `invalidation_zone`, `stop_price`, `target_zones`, `reward_to_risk_after_cost > 0`, `position_size`, `cancel_conditions`) → `READY_LONG / READY_SHORT`.
6. Chuyển qua **Independent RiskGate** (`src/entrade/oms/riskGate.js`) phê duyệt.
7. Sau khi `IN_POSITION`: theo dõi thesis liên tục qua `PositionThesisMonitor`; mất thesis (reclaim invalidation / flow đảo chiều cấu trúc) → `REDUCE_OR_EXIT`.

---

### 3.5 Adaptive Stop Loss & Hard Veto Boundaries (`v14/adaptiveStopEngine.js`)

**Adaptive Stop Loss (kế thừa `stopGeometry.js`, bổ sung Noise-Zone Guard):**
- `stop_price` = cấu trúc `invalidation` + `adaptive_noise_buffer` (theo volatility + biên quét thực tế của regime hiện tại).
- **Cấm dùng SL cố định 2–3đ cho mọi phiên.**
- **Noise-Zone Guard (vá trực tiếp lỗi `SL 1753` trong biên `1749–1753`):** Nếu `stop_price` rơi vào bên trong vùng range/sweep vừa có `>= 2` lần xuyên-rút chân gần nhất → phải đẩy invalidation ra **ngoài mép vùng nhiễu**; nếu vượt risk budget → **giảm size hoặc bỏ lệnh (`NO_TRADE_RISK_GEOMETRY`)**, tuyệt đối không bóp SL vào trong vùng nhiễu!
- Không tự nới SL khi giá đi ngược. Tính đủ phí (`0.6đ/HĐ`), spread và slippage thực tế.

**Phân tách tuyệt đối Hard Veto (chỉ an toàn hệ thống) vs Soft Signal:**
- **Hard Veto (chỉ 7 điều kiện an toàn thật):** Feed stale/mất tick vượt ngưỡng; timestamp sai/duplicate/xung đột nguồn nghiêm trọng; broker/OMS lỗi hoặc trạng thái lệnh không xác định (`EXIT_PENDING`/`UNKNOWN`); chạm daily max loss/drawdown/max position; ngoài giờ giao dịch hoặc sai mã hợp đồng/rollover; không tính được SL/size/max risk; Kill Switch bật.
- **Soft Signal / Context (KHÔNG được Hard Veto mù):** Trend lớn chưa đồng thuận, thiếu 1 indicator, volume thấp cục bộ, trap score cao, giá nằm giữa range → điều chỉnh score, giảm size, hoặc `WAIT` theo bối cảnh.

---

## 4. Thực tế Data Contract trên Repo `d:\2026\c` (Không bịa dữ liệu!)

| Loại dữ liệu | Thực tế hiện có trên repo | Xử lý trung thực trong V14 |
|---|---|---|
| **OHLCV 1M / 5M VN30F1M** | Có thật (`dataFetcher.js` / DNSE / Entrade) | Đủ dựng Swing, Range, Impulse Extension, Retest Zone (strictly closed bars). |
| **Realtime Quote + Top Bid/Ask Depth** | Có thật từ VPS (`fetchRealtimeFuturesPrice`) | Dùng tính Spread, Top-of-book imbalance, Liquidity Vacuum ước lượng; gắn `sampled: true`. |
| **Khớp lệnh chủ động (Matched Flow)** | Có thật từ SSI (`orderFlowTracker.js`) + ước lượng nến khi SSI lỗi | Chỉ đánh dấu `aggressor_known = true` khi lấy từ SSI thật; khi fallback nến phải hạ confidence & ghi `ESTIMATED_FROM_CANDLE`. |
| **7 Trụ VN30 & VN30 Index** | Có thật (`pillarMonitor.js`) | Dùng làm bằng chứng đồng thuận / phân kỳ cơ sở. |
| **OI & Contract Rollover** | OI cuối ngày (`oiTracker.js`, có độ trễ EOD) + `contractResolver.js` | Cấm dùng OI tương lai trong replay intraday; dùng `expiryRolloverEngine.js` chặn giữ qua ngày đáo hạn. |
| **Full L3 Order Additions / Cancellations / Modifications** | **CHƯA CÓ** trên các API free hiện tại | **TẮT mặc định (`hasL3OrderEvents = false`)**, tuyệt đối không suy diễn spoofing hay gom hàng chắc chắn từ dữ liệu không tồn tại; chỉ gán `POSSIBLE_ABSORPTION` / `POSSIBLE_EXHAUSTION` với confidence đã hạ. |

---

## 5. Learning, Journal & Backtest / Ablation Plan

### 5.1 Unified Journal (`v14/v14Journal.js`)
Mỗi decision cycle (kể cả khi `WAIT` hoặc `NO_TRADE`) ghi append-only JSONL:
- `ts`, `contract`, `price`, `regime`, `liquidity_map_summary`, `behavior_states`, `trap_risks`, `entry_score`, `penalties`.
- `decision`: `ENTER | WAIT | NO_TRADE | REDUCE | EXIT` + `reason_codes` + `expected_wait_zone`.
- Nếu `ENTER`: planned entry/SL/targets, size, actual fills, slippage, MFE, MAE, net PnL sau phí.
- **Hậu kiểm đa chân trời (`+1p / +3p / +5p / +10p / +20p`):** ghi path giá thực tế, liquidity zone nào bị chạm, và phân loại: `GOOD_SKIP` (tránh bẫy), `MISSED_OPPORTUNITY` (lọc quá tay), `NOISE_STOP_OUT` (dính SL rồi giá đi đúng hướng).

**Quy tắc chống lỗi học máy:**
- Không tự sửa tham số sau 1 lệnh thắng/thua.
- Không học chỉ từ lệnh đã đánh (chống selection bias).
- Zero look-ahead tuyệt đối trong feature, zone, label và walk-forward split (chronological + purged gap + holdout cố định).

### 5.2 So sánh Ablation bắt buộc (trên cùng bộ dữ liệu & cùng chi phí)
1. **Baseline (`V11.2` hiện tại)**
2. **Baseline + V14 Liquidity Map only**
3. **Baseline + V14 Behavior & Trap Radar only**
4. **Baseline + V14 Regime & Entry Location only**
5. **Full V14 (Modules A + B + C + Adaptive SL + State Machine)**

### 5.3 Bộ chỉ số nghiệm thu (Không đặt mục tiêu win rate ảo 90–99%)
- **Trading Outcome:** Net Expectancy (sau phí `0.6đ` + slippage), Profit Factor, Max Drawdown, Payoff Ratio, Noise Stop-Out Rate.
- **Entry Quality:** Late-Entry Rate sau Marubozu/impulse, Mid-Range Entry Rate, Tỷ lệ SL bị quét rồi giá đi đúng hướng thesis, % lệnh có Net R:R dương.
- **Early Intelligence:** Trap warning lead time trước sweep/reversal, Precision/Recall của Failed Breakdown/Breakout, Liquidity target hit rate.
- **Opportunity Discipline:** Missed Opportunity Rate, No-Trade Quality, Over-Filtering Rate (không ép KPI số lệnh).

---

## 6. Lộ trình triển khai 7 giai đoạn (Phase 0 → Phase 6)

| Phase | Mục tiêu & Deliverable | Exit Criteria | Trạng thái Execution |
|---|---|---|---|
| **Phase 0 — Audit** | Tạo `docs/v14/V14_AUDIT_REPORT.md` (luồng signal→order hiện tại, Hard Veto, lỗi `1758` & `1750/1753`, data dictionary, rủi ro look-ahead, baseline metrics) + khung replay 2 case thực tế. | Hoàn tất audit + replay tái hiện đúng 2 case `16/12` & `17/12`. | **0 thay đổi production** |
| **Phase 1 — Observability & Journal** | Triển khai `v14/v14Journal.js` + snapshot timeline cho cả `ENTER / WAIT / NO_TRADE` và hậu kiểm `+1/3/5/10/20p`. | Replay tái tạo 100% decision state deterministic, 0 look-ahead. | **Chỉ ghi log (`V14_JOURNAL_ONLY`)** |
| **Phase 2 — Liquidity Map + Regime** | Triển khai `v14/liquidityMapEngine.js` + nhận diện `RANGE_LOW_LIQUIDITY` / `TRANSITION` trong `v14/regimeEntryLocationEngine.js`. | Mọi zone có timestamp/source/confidence/expiry; test zero-repaint pass. | **Shadow / Display only** |
| **Phase 3 — Behavior & Trap Radar** | Triển khai `v14/behaviorTrapRadar.js` (Absorption vs Exhaustion vs Vacuum + Trap Risk mềm + tự hạ confidence khi thiếu depth). | Precision/Recall các event được đo trên holdout; pass `V14-001..007`, `V14-013..014`. | **Shadow only** |
| **Phase 4 — Adaptive Entry & SL + State Machine** | Triển khai `v14/decisionStateMachine.js`, `v14/adaptiveStopEngine.js` (Noise-Zone Guard), impulse extension & mid-range penalty. Chạy ablation so sánh Baseline vs V14. | Báo cáo Baseline vs Ablations vs Full V14 trên Walk-Forward + 2 case thực tế; pass toàn bộ 20 testcase `V14-001..020`. | **Backtest / Replay only** |
| **Phase 5 — Live Shadow Trading** | Bật `V14_SHADOW_ENABLED=true` chạy song song realtime với `V11.2` trên Render; so sánh lệnh, độ trễ, data quality và tính ổn định qua nhiều phiên/regime. | Ổn định qua nhiều regime (sideway thanh khoản thấp + trend + biến động cao), không có lỗi state hay lệnh thật ngoài ý muốn. | **Shadow (0 lệnh thật)** |
| **Phase 6 — Controlled Rollout** | Chỉ bật khi bạn phê duyệt trực tiếp: bắt đầu khối lượng nhỏ, giữ nguyên Kill Switch, Max Loss, Reconciler, `V14_EXECUTION_ENABLED` có thể tắt về `V11.2` ngay lập tức. | Phê duyệt thủ công + rollback < 1 phút qua env flag. | **DEMO Controlled (sau phê duyệt)** |

### Feature Flags chuẩn V14 (tất cả mặc định `false` trong `entradeConfig.js`)
- `V14_JOURNAL_ONLY=false`
- `V14_SHADOW_ENABLED=false`
- `V14_LIQUIDITY_MAP_ENABLED=false`
- `V14_BEHAVIOR_RADAR_ENABLED=false`
- `V14_ADAPTIVE_ENTRY_ENABLED=false`
- `V14_EXECUTION_ENABLED=false` *(khóa cứng cho đến khi hoàn tất Phase 5 & được phê duyệt)*

---

## 7. Bộ 20 Testcase Bắt Buộc (`V14-001` → `V14-020`)

| ID | Kịch bản kiểm thử | Hành vi kỳ vọng |
|---|---|---|
| **V14-001** | **Case A (`16/12` — S1758):** Trend lớn giảm nhưng giá nhích lên, sell flow suy yếu | Giữ bearish context, **không Short đuổi 1758**; chuyển `WATCH_SHORT` + trap warning |
| **V14-002** | Bán chủ động lớn, giá giảm ít, bid giữ/bổ sung | Đánh dấu `POSSIBLE_SELL_ABSORPTION` / `SELL_ABSORPTION` (tùy cấp độ feed), không khẳng định chắc chắn gom |
| **V14-003** | Bán chủ động giảm, giá nhích lên trên ask mỏng (không có cầu lớn) | Phân biệt rõ `SELLER_EXHAUSTION` với `SELL_ABSORPTION` |
| **V14-004** | Sổ lệnh mỏng, volume nhỏ nhưng giá trượt mạnh nhiều điểm | Gắn `LIQUIDITY_VACUUM`, hạ confidence, cấm diễn giải là smart money |
| **V14-005** | **Case B (`17/12` — S1750 sau Marubozu `1756→1747`):** Bot định Short cuối nhịp giảm | Kích hoạt `late_entry_penalty` (kể cả trên nhánh 5M & dù `EMA9` tụt theo) → chờ pullback/retest hoặc bỏ qua |
| **V14-006** | Giá quét thủng đáy (`1752–1753`) rồi reclaim nhanh | `FAILED_BREAKDOWN` + `short_trap_risk` tăng; không Short đuổi breakdown muộn |
| **V14-007** | Giá phá đỉnh giả rồi rơi lại vào range | `FAILED_BREAKOUT` + `long_trap_risk` tăng; không Long đuổi |
| **V14-008** | Sideway hẹp (`1749–1753`), giá nằm midpoint | Chuyển `WAIT` (`NO_TRADE_MID_RANGE`); không ép lệnh cho đủ số lượng |
| **V14-009** | Sideway, giá test biên dưới + reclaim với invalidation rõ | Cho phép setup Long nếu Net R:R sau phí/slippage dương |
| **V14-010** | Sideway, giá test biên trên + reject với invalidation rõ | Cho phép setup Short nếu Net R:R sau phí/slippage dương |
| **V14-011** | Giá phá range & duy trì acceptance phía ngoài kèm flow | Không fade ngược xu hướng mù quáng; đánh giá retest/continuation |
| **V14-012** | SL hợp lý ngoài vùng nhiễu (`>1753.5`) vượt risk budget | Giảm size hoặc `NO_TRADE_RISK_GEOMETRY`; **tuyệt đối không bóp SL về 1753** |
| **V14-013** | Feed depth bị stale nhưng OHLCV vẫn sống | Tắt kết luận phụ thuộc depth, hạ confidence, không báo absorption từ depth cũ |
| **V14-014** | Hai biên range lần lượt bị quét rồi reclaim | Tăng `two_sided_sweep_risk`; tránh mở vị thế giữa vùng |
| **V14-015** | Giá chạm liquidity target, flow đảo chiều | Đánh giá chốt/giảm vị thế theo policy, không giữ cứng target cũ |
| **V14-016** | Giá chạm SL rồi đi đúng hướng thesis | Ghi nhãn `NOISE_STOP_OUT` vào journal; không tự nới SL cho lệnh kế tiếp |
| **V14-017** | Đứng ngoài (`WAIT`) nhưng sau đó xuất hiện sóng đẹp | Log `MISSED_OPPORTUNITY` + nguyên nhân đứng ngoài để kiểm toán over-filtering |
| **V14-018** | Ngay sau 1 lệnh thắng hoặc 1 lệnh thua | Không tự mutate tham số chiến lược |
| **V14-019** | Hợp đồng đáo hạn / gần rollover hoặc sai mã (alias `VN30F1M`) | Data/contract validation chặn execution (`INVALID_CONTRACT_SYMBOL` / `EXPIRY_GUARD`) |
| **V14-020** | Broker trả trạng thái lệnh không xác định / `EXIT_PENDING` | Chuyển `DATA_HALT` / đối soát `reconcilePendingIfNeeded` trước mọi hành động mới |

---

## 8. Definition of Done & Prompt Bắt Đầu Triển Khai

### Definition of Done (Phase 0 → Phase 5)
- [ ] `docs/v14/V14_AUDIT_REPORT.md` hoàn chỉnh (baseline flow, Hard Veto list, data capabilities, look-ahead audit).
- [ ] 3 module lõi (`liquidityMapEngine.js`, `behaviorTrapRadar.js`, `regimeEntryLocationEngine.js`) + `decisionStateMachine.js` + `adaptiveStopEngine.js` chạy deterministic theo múi giờ `Asia/Ho_Chi_Minh`.
- [ ] Toàn bộ 20 testcase `V14-001..V14-020` (gồm cả 2 case thực tế `16/12 S1758` và `17/12 S1750/1753`) PASS 100%, không phá vỡ bất kỳ test cũ nào (`npm run test:all` xanh 100%).
- [ ] Có báo cáo so sánh Ablation (`Baseline` vs `Liquidity` vs `Behavior` vs `Entry Location` vs `Full V14`) trên Walk-Forward & Holdout.
- [ ] Shadow Mode chạy song song ổn định với `0` lệnh thật ngoài ý muốn và rollback tức thì bằng env flag.

### Quy tắc bàn giao khi triển khai từng Phase
1. Luôn hoàn thành **Phase 0 (`V14_AUDIT_REPORT.md`)** trước khi sửa bất kỳ dòng code logic nào.
2. Mọi code mới đặt gọn trong `src/derivatives/v14/` và test trong `tests/derivatives-alert/unit/v14*.test.js` + `tests/derivatives-alert/integration/v14*.test.js`.
3. **Không xóa Baseline (`V11.2`)**, không đụng broker credentials/endpoints, không bật `EXECUTION_MODE=LIVE` hay `V14_EXECUTION_ENABLED=true` khi chưa có lệnh duyệt riêng.
4. Sau khi xong Phase 5, báo cáo trung thực: lỗi cũ nào đã trị dứt, lỗi nào còn giới hạn do thiếu feed L3, kết quả từng regime, các kịch bản V14 vẫn có thể thua, và cách rollback.
