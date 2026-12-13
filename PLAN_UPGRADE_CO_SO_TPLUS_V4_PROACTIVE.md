# KẾ HOẠCH NÂNG CẤP HỆ THỐNG CƠ SỞ T+ V4.0 — PROACTIVE INFLECTION, CLASSIC PATTERNS & ADAPTIVE CATALYST ENGINE

> **Ngày cập nhật:** 13/12/2026 *(Bản hoàn thiện V4.0 — Đã kiểm chứng thực nghiệm trên nhóm `MSB, VIC, TCB, VNM` vs `VCB, BID, GAS, PLX, PVD, PVS` và chuẩn hóa động 100% theo ATR/Percentile, xóa bỏ mọi ngưỡng `%` máy móc)*  
> **Nền tảng kế thừa:** AI Stock Hunter T+ V3.1 (In-memory cache, Adaptive Liquidity theo trung vị thị trường + MA9/MA20/MA50, Smart Money 10D, Macro 08:00, VN30F Bridge, T+2 FIFO Ledger, Partial TP1 và Backtest 430 phiên).  
> **Mục tiêu V4.0:** Biến hệ thống từ kiểu "chỉ báo trễ như broker" thành **Bộ Não Quỹ Linh Động** biết:
> 1. **Kết hợp 5 trường phái định lượng kinh điển** *(Weinstein Stage + Wyckoff Shakeout/SOW + O'Neil/Morales Undercut & Rally & Pocket Pivot + Minervini VCP/Squat Recovery + Al Brooks Failed Breakdown)* để **phân biệt sắc bén "Rũ giả lấy lại nền" (`MSB, VIC, TCB, VNM`) vs "Đạp thật trong downtrend" (`VCB, BID, Dầu khí`)**.
> 2. **Xóa bỏ ngưỡng `%` fix cứng máy móc:** Chuẩn hóa mọi ngưỡng theo **`ATR14` của từng cổ phiếu**, **xu hướng `MA9/MA20/MA50`** và **phân vị tương đối toàn thị trường** (mã chậm như `VNM/VCB` khác hoàn toàn mã beta cao như `PVS/DIG/FTS`).
> 3. **Phát hiện sớm trong ngày & theo Tin tức:** Kết hợp **Sốc bảng điện 3 phút** + **Radar Tin Nóng Nội Địa (AI Classifier)** + **Đọc VWAP (`avePrice`) & Sổ lệnh VPS (`bids/asks`)** để bắt nhịp đảo chiều thật trước khi breakout bị kéo xả.

---

## PHẦN 0: KIỂM CHỨNG THỰC NGHIỆM — TẠI SAO CÙNG LÀ PHIÊN ĐẠP 4–6%, NHÓM A LÀ "RŨ GIẢ" CÒN NHÓM B LÀ "ĐẠP THẬT"?

### 0.1. Bảng Giải Phẫu Dữ Liệu Thật Từ `data/sh_cache_d.json` (Tuần 16–26/11/2026)

Khi đối chiếu trực tiếp dữ liệu lịch sử thực tế trong hệ thống giữa **Nhóm A (bị đạp mạnh nhưng lập tức lấy lại đường xu hướng)** và **Nhóm B (giảm 3–5% là đạp thật)**, 5 dấu hiệu định lượng tách đôi 2 nhóm rõ như ban ngày:

| Mã CP | Nhóm | Độ dốc `MA20` | Độ dốc `MA50` | Số phiên `> MA50` (20p) | Drawdown 60p | `RS20` | **`RS5` (5p gần)** | Khoảng cách tới `MA9` | `CLV` 5 phiên gần nhất *(0=đáy, 1=đỉnh)* |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **`MSB`** | 🟢 **Nhóm A (Rũ giả)** | **+1.43%** | **+4.60%** | **20/20** | -2.4% | **+7.40** | **+1.66** | `-0.8%` (sát MA9) | `0.71, 0.67, 1.00, 0.50, 0.83` *(Cầu đỡ liên tục)* |
| **`VIC`** | 🟢 **Nhóm A (Rũ giả)** | **+1.00%** | -0.06% | **20/20** | -7.4% | **+6.39** | **+1.23** | **`+0.4%` (trên MA9)** | `0.03, 0.10, 1.00, 1.00, 0.26` *(Rũ xong kéo 1.00 ngay)* |
| **`TCB`** | 🟢 **Nhóm A (Hồi nền)** | -2.14% | -0.30% | 7/20 | -9.7% | -3.23 | **+0.15** | `-1.8%` (áp sát MA9) | `0.22, 0.00, 1.00, 0.42, 0.57` *(Phủ nhận cây đạp)* |
| **`VNM`** | 🟢 **Nhóm A (Tạo đáy)** | -1.59% | -1.92% | 0/20 | -12.9% | -0.51 | **+0.96** | `-0.3%` (sát MA9) | `0.00, 0.20, 0.57, 0.86, 0.25` *(Nâng đáy & bật `26/11`)* |
| **`VCB`** | 🔴 **Nhóm B (Đạp thật)** | **-2.70%** | **-2.41%** | 0/20 | -18.0% | -6.65 | **-1.76** | `-3.2%` (xa MA9) | `0.00, 0.14, 0.33, 0.64, 0.00` *(Đóng chết ở đáy)* |
| **`BID`** | 🔴 **Nhóm B (Đạp thật)** | **-2.85%** | **-3.06%** | 0/20 | -21.3% | -7.22 | **-1.60** | `-3.4%` (xa MA9) | `0.33, 0.54, 0.38, 0.52, 0.00` *(Đóng chết ở đáy)* |
| **`GAS`** | 🔴 **Nhóm B (Đạp thật)** | **-2.93%** | **-2.85%** | 0/20 | -23.1% | -7.69 | +1.56 | `-1.8%` | `0.60, 0.52, 1.00, 0.00, 0.64` *(Chưa qua MA9/MA20)* |
| **`PLX`** | 🔴 **Nhóm B (Đạp thật)** | **-3.51%** | **-2.28%** | 0/20 | -23.4% | -10.08 | **-2.00** | `-4.5%` (rất xa MA9) | `0.00, 0.66, 0.54, 0.55, 0.00` *(Đóng chết ở đáy)* |
| **`PVD`** | 🔴 **Nhóm B (Đạp thật)** | **-3.75%** | **-2.99%** | 1/20 | -22.1% | -9.83 | +0.42 | `-1.5%` | `0.28, 0.54, 0.63, 0.45, 0.00` *(Đóng chết ở đáy)* |
| **`PVS`** | 🔴 **Nhóm B (Đạp thật)** | **-4.52%** | **-3.03%** | 0/20 | -25.8% | -13.39 | **-3.48** | `-4.5%` (rất xa MA9) | `0.31, 0.70, 0.47, 1.00, 0.17` *(Đạp vỡ liên tiếp)* |

### 0.2. Kết Luận Đắt Giá Từ Bảng So Sánh Trên
1. **Lỗi chết người của AI / Bot thông thường:** Hễ thấy 1 phiên đạp `-4%..-6%` với Vol lớn (như `MSB 25/11` nhúng `-7%`, `VIC 19/11`, `TCB 18/11`) là lập tức đóng mác `A05_SELLING_PRESSURE` (xấu, tránh xa) mà **không nhìn bối cảnh chu kỳ (Stage) và không theo dõi phản ứng 1–3 phiên kế tiếp (Reclaim)**.
2. **Cách phân biệt Nhóm A vs Nhóm B bằng 5 Trường Phái Kinh Điển (kết hợp thành 1 bộ phân loại động):**

| Trường phái / Mẫu hình kinh điển | Ứng dụng vào hệ thống V4.0 | Phân biệt Nhóm A (Rũ giả) vs Nhóm B (Đạp thật) |
| :--- | :--- | :--- |
| **1. Stan Weinstein — 4 Stages Analysis** | Phân loại mỗi mã vào `STAGE_1_BASE`, `STAGE_2_ADVANCE`, `STAGE_3_TOP`, `STAGE_4_MARKDOWN` dựa trên quạt MA (`MA9/MA20/MA50`) + độ dốc MA20/MA50 + số phiên giữ trên MA50 | **Nhóm A:** Đang ở `STAGE_2` (`MSB, VIC`) hoặc cuối `STAGE_4 → STAGE_1` (`TCB, VNM` có `MA50` chững lại & `RS5 > 0`). **Nhóm B:** `STAGE_4` nặng (`MA9 < MA20 < MA50` cắm đầu song song, `DD60 < -18%`). |
| **2. Wyckoff — Spring/Shakeout vs SOW (Sign of Weakness)** | Đo **Hấp thụ cung (`CLV`)** & **Follow-through 1–3 phiên sau cây đạp** | **Shakeout (Nhóm A):** Cây đạp có rút chân HOẶC ngay 1–3 phiên sau **không có follow-through giảm** (cung biến mất) và giá đóng phủ nhận lại thân nến đạp. **SOW (Nhóm B):** Đóng chết `CLV ≈ 0.00`, phiên sau tiếp tục suy yếu không lấy lại nổi 50% thân nến đạp. |
| **3. William O'Neil & Morales/Kacher — Undercut & Rally (U&R) + Pocket Pivot** | Mẫu hình **U&R (`S08`)** bắt điểm rũ thủng hỗ trợ/MA9 rồi kéo ngược vượt lại ngay; **Pocket Pivot (`S10`)** bắt tiền lớn vào trong nền MA9 trước khi breakout | **U&R (`MSB, VIC, TCB, VNM`):** Phá đáy ngắn hạn / `MA9` rũ sạch stoploss rồi kéo vượt lại ngay mốc vừa thủng kèm `RS5 > 0`. **Pocket Pivot:** Phiên xanh trong nền có `Vol > MaxDownVol10d` trước khi vượt đỉnh 15 phiên 3–5%! |
| **4. Mark Minervini — VCP (Volatility Contraction) & Squat Recovery** | Đo độ siết biên độ động (`ATR5 / ATR20`) và cơ chế **"Squat Recovery"** (không vội xóa sổ mã vừa bị 1 phiên đạp sốc nếu 1–3 phiên sau nó giữ đáy & lấy lại `MA9`) | Cho phép mã bị 1 cây đạp mạnh trong nền đi vào trạng thái **`SHAKEOUT_PROBATION` (Theo dõi lấy lại nền 3 phiên)** thay vì đẩy vĩnh viễn sang `AvoidList`! |
| **5. Al Brooks — Failed Breakdown (Bear Trap) vs Confirmed Breakout Down** | Đếm chân giảm (`1st Leg` không có nến xác nhận phá tiếp = Bear Trap) + kết hợp `VWAP` (`avePrice`) & Sổ lệnh VPS | Phiên đạp đơn lẻ không có nến thứ 2 đóng thấp hơn đáy = bẫy gấu; ngay khi lấy lại `VWAP` + `MA9` là tín hiệu đảo chiều có xác suất cao nhất! |

---

## PHẦN I: NGUYÊN TẮC "ZERO HARDCODED %" — CHUẨN HÓA ĐỘNG 100% THEO DATA

Thay vì dùng các con số `%` fix cứng (khiến mã biến động hẹp như `VNM, VCB, SAB` có `ATR ≈ 1.5%` bị bỏ sót, còn mã beta cao như `PVS, CEO, DIG` có `ATR ≈ 4.5%` bị báo nhiễu), **toàn bộ ngưỡng trong V4.0 được chuẩn hóa động theo `ATR14` của chính cổ phiếu đó, `MA9/MA20/MA50` và phân vị toàn rổ**:

| Khái niệm giao dịch | Cách làm cũ (Fix cứng máy móc ❌) | Chuẩn hóa Động V4.0 (Linh động theo Data ✅) |
| :--- | :--- | :--- |
| **Thanh khoản Universe** | Cố định `>= 20 tỷ` / `>= 25 tỷ` | **Đã nâng cấp ở V3.1:** `clamp(22–25% × Trung vị toàn rổ, 4–5 tỷ, 20–25 tỷ)` + `MA9/MA20/MA50` GTGD từng mã |
| **Phiên đạp mạnh (Drop Event)** | Cố định `giảm -4% đến -6%` | **`dropFromPrevOrOpen >= 1.15 × ATR14_pct`** (VD: `VNM` ATR 1.6% → đạp ≥ 1.9%; `PVS` ATR 4.2% → đạp ≥ 4.8%) |
| **Biên độ rút chân Intraday** | Cố định `rút chân >= 3.0%` | **`reboundFromLowPct >= max(1.05 × ATR14_pct, 1.6%)`** (nhạy đúng với độ giật tự nhiên của từng mã) |
| **Vùng bám sát `MA9`** | Cố định `-0.5% đến +2.5%` | **`-0.35 × ATR14 <= (price - MA9) <= +1.0 × ATR14`** |
| **Chặn mua đuổi quá nóng** | Cố định `+5.5%` | **`(price - open) > 1.9 × ATR14` HOẶC `price >= ceiling * 0.992`** (sát trần) |
| **Siết biên độ nền (VCP Mini)** | Cố định biên `< 1.8%` | **`ATR5 / ATR20 <= 0.82`** (hoặc `avgRange3 / avgRange10 <= 0.78`) — bất kể cổ phiếu giá 10k hay 240k |
| **Cầu mạnh / Cung ít** | Cố định `Vol >= 1.5x` | **`Up/Down Vol Ratio (8p) >= 1.35`** + **Pocket Pivot (`Vol > MaxDownVol10d`)** — đo tương đối cung vs cầu của chính mã đó |
| **Sốc toàn sàn 15 phút** | Cố định `>= +1.5%` | **Tỷ lệ mã có `return15m >= 0.50 × ATR14_pct` đạt `>= 30%` toàn rổ** (tự thích nghi giữa giai đoạn thị trường êm và giai đoạn biến động mạnh!) |
| **Stop Loss cấu trúc** | Cố định `-4.0%` | **`Structural Invalidation - 0.25 × ATR14`**, trần linh hoạt **`min(2.2 × ATR14_pct, 5.5%)`** |

---

## PHẦN II: KIẾN TRÚC TỔNG THỂ V4.0 — 4 ĐỘNG CƠ TÍCH HỢP

```mermaid
flowchart TD
    subgraph E0["ĐỘNG CƠ 0: WEINSTEIN STAGE & SHAKEOUT CLASSIFIER (shakeoutClassifier.js)"]
        STG["Phân loại Chu Kỳ Động (4 Stages)<br/>STAGE_1_BASE | STAGE_2_ADVANCE<br/>STAGE_3_TOP  | STAGE_4_MARKDOWN"]
        SHK["Shakeout vs Real Breakdown Score (0–100)<br/>• Stage + MA Fan (MA9/MA20/MA50)<br/>• RS5 vs RS20 Turnaround<br/>• CLV Absorption & No Follow-Through<br/>• Smart Money Foreign Alignment<br/>-> Tách sạch Nhóm A (Rũ giả) vs Nhóm B (Đạp thật)"]
        STG --> SHK
    end

    subgraph E1["ĐỘNG CƠ 1: CATALYST & SHOCK RADAR (2–5 phút/lần)"]
        NEWS["vnNewsRadarService.js<br/>RSS/API CafeF, Vietstock, VnEconomy,<br/>VnExpress, CBTT HOSE/HNX"] --> PREF["Keyword + 131-Symbol<br/>Pre-Filter (0ms)"]
        PREF --> LLM["AI Catalyst Classifier<br/>(Gemini Flash / OpenRouter)<br/>Macro | Sector | Stock + Sentiment"]
        TAPE3M["intradayShockDetector.js<br/>Rolling Tape 3 phút (ATR-Normalized)<br/>131 mã + VN30F Basis"] --> SHOCK["Phát hiện Sốc Diện Rộng<br/>INTRADAY_BULL_SHOCK / BEAR_SHOCK<br/>(Đi trước báo chí 3–15 phút!)"]
        LLM & SHOCK --> XCHK["News × Tape Cross-Check<br/>• CONFIRMED_BULL_CATALYST<br/>• SELL_THE_NEWS_TRAP (Cấm mua!)"]
    end

    subgraph E2["ĐỘNG CƠ 2: ORDERBOOK TAPE & VWAP ENGINE (orderbookTape.js)"]
        VPS["VPS Realtime Quote (có sẵn)<br/>• avePrice = Intraday VWAP chuẩn Sở<br/>• bids[0..2] / asks[0..2]<br/>• lowVnd / highVnd / foreignNet"] --> OB["Microstructure Metrics<br/>• VWAP Reclaim (price >= avePrice)<br/>• ATR-Normalized Rebound & Red→Green Flip<br/>• Active Buy Lifting Ask vs Fake Bid Spoofing"]
    end

    subgraph E3["ĐỘNG CƠ 3: MA9 PRE-BREAKOUT & FAST-RECLAIM STRATEGIES"]
        FEAT["features.js V4.0<br/>MA9 / EMA9 / MA9 Slope / MA26<br/>ATR5/ATR20 (VCP) | Up/Down Vol 8D<br/>MaxDownVol 10D (Pocket Pivot)"] --> STRAT["3 Chiến Lược Sớm Mới:<br/>• S08: U&R / BEAR_TRAP_FAST_RECLAIM (MSB, VIC, TCB, VNM)<br/>• S09: INTRADAY_REVERSAL_SURGE (Rút chân + VWAP + Shock)<br/>• S10: MA9_QUIET_ACCUMULATION (Pocket Pivot trước Breakout)"]
    end

    SHK & XCHK & OB & STRAT --> DEC["Decision & Two-Tranche Risk Engine V4.0<br/>• Nhịp 1 (40–50% size): Vào sớm sát MA9 / Reclaim<br/>• Nhịp 2 (50–60%): Gia tăng hoặc Chốt nhanh nếu Fake Break<br/>• Dynamic MA9 Trailing khi TT thanh khoản yếu"]
    DEC --> NOTI["3 Kênh Telegram Tách Bạch:<br/>1. ⚡ Instant Catalyst / Shock Alert<br/>2. 🧲 Early Inflection Radar (10:30 / 13:45 / 14:10)<br/>3. 📊 6 Báo Cáo Chính + Lệnh /tin /som /shock"]
```

---

## PHẦN III: THIẾT KẾ CHI TIẾT 4 ĐỘNG CƠ V4.0

### 3.1. Động cơ 0 — Weinstein Stage & Shakeout vs Real Breakdown Classifier (`src/stock_hunter/engines/shakeoutClassifier.js`)

Đây là **lớp trí tuệ mới bổ sung** giải quyết triệt để câu hỏi cốt lõi: *Làm sao bot KHÔNG bao giờ đánh đồng cú đạp `-5%` của `MSB/VIC/TCB/VNM` với cú đạp `-5%` của `VCB/BID/Dầu khí`?*

1. **Phân loại 4 Giai Đoạn Weinstein (`classifyWeinsteinStage`):**
   - **`STAGE_2_ADVANCE`:** `MA20Slope > 0` (hoặc `daysAboveMA50_20 >= 14`), `MA20 >= MA50 * 0.99`, `price >= MA50 * 0.98` (VD: **`MSB`, `VIC`**).
   - **`STAGE_1_BASE_OR_TURN`:** Đã giảm trước đó nhưng đà rơi chậm lại (`MA50Slope > -2.0%` hoặc `MA20Slope > -2.2%`), **VÀ** sức mạnh tương đối ngắn hạn đảo chiều dương (`RS5 > 0` và `RS5 > RS20 + 1.5`), giá bám sát trong vòng `1.0 × ATR` của `MA9` (VD: **`TCB`, `VNM`**).
   - **`STAGE_3_DISTRIBUTION`:** Giá ở vùng cao (`DD60 > -8%`), biến động mở rộng lỏng lẻo (`ATR5 / ATR20 >= 1.35`), nhiều phiên Vol cao nhưng `CLV <= 0.40`, `RS5 < 0`.
   - **`STAGE_4_MARKDOWN`:** Quạt giảm chuẩn `MA9 < MA20 < MA50`, cả `MA20Slope < -2.0%` và `MA50Slope < -1.8%`, `daysAboveMA50_20 <= 3`, `RS20 < -4` (VD: **`VCB, BID, GAS, PLX, PVD, PVS`**).

2. **Bộ chấm điểm Động `Shakeout vs Real Breakdown` (`classifyDropOrShakeout` — thang điểm liên tục 0–100):**
   Khi trong `1–3 phiên` gần nhất cổ phiếu có 1 cây đạp mạnh (`drop >= 1.15 × ATR14_pct` hoặc xuyên `MA9`), hệ thống tính `shakeoutScore` (0–100) thay vì cứng nhắc gắn lỗi bán tháo:
   - **Trục 1 — Weinstein Stage (0–30đ):** `STAGE_2`: **+30đ**; `STAGE_1_BASE_OR_TURN`: **+20đ**; `STAGE_3`: **+5đ**; `STAGE_4_MARKDOWN`: **0đ** *(tự động chặn `VCB, BID, Dầu khí`!)*.
   - **Trục 2 — Relative Strength Turnaround (0–20đ):** `RS5 > 0` (+12đ), `RS5 > RS20 + 2` (+8đ) *(thưởng mạnh cho nhóm giữ sức mạnh tốt hơn thị trường như `MSB, VIC, TCB, VNM`!)*.
   - **Trục 3 — Absorption & No Follow-Through (0–25đ):**
     - Phiên đạp có rút chân `CLV >= 0.45` (+10đ) hoặc phiên sau **không phá đáy phiên đạp** (+10đ).
     - Phiên hiện tại đóng khỏe `CLV >= 0.65` & lấy lại trên `50%` thân nến đạp (+15đ).
     - Ngược lại: đóng chết đáy `CLV <= 0.15` 2 phiên liên tiếp → **-20đ (Xác nhận SOW — Đạp Thật!)**.
   - **Trục 4 — Khoảng cách `MA9` & `VWAP` (0–15đ):** Đóng cửa lấy lại trên `MA9` (+10đ) và `price >= VWAP` (+5đ).
   - **Trục 5 — Smart Money Alignment (0–10đ):** Không bị khối ngoại xả ròng liên tục (+6đ); khối ngoại mua ròng/giảm bán rõ (+4đ).

   **Phân loại đầu ra (Linh hoạt theo dữ liệu):**
   - `shakeoutScore >= 65` + đã lấy lại `MA9` → **`CONFIRMED_SHAKEOUT_RECLAIM`** → Tự động gỡ `A05_SELLING_PRESSURE`, mở khóa **`S08 Undercut & Rally / Fast Reclaim`**!
   - `shakeoutScore >= 50` (chưa lấy lại `MA9`, đang giữ đáy 1–2 phiên sau cây đạp) → **`SHAKEOUT_PROBATION`** (Minervini Squat Watch) → Đưa vào **`EARLY_RADAR`** theo dõi sát để bắt ngay lúc vượt lại `MA9`!
   - `shakeoutScore < 40` (như `VCB, BID, PLX, PVS`) → **`REAL_BREAKDOWN_SOW`** → Xác nhận **Đạp Thật**, đẩy thẳng `AvoidList` (`A04/A05`), **cấm bắt sớm tuyệt đối**!

---

### 3.2. Động cơ 1 — Radar Tin Tức Nội Địa Realtime & Sốc Bảng Điện (`vnNewsRadarService.js` & `intradayShockDetector.js`)

1. **`vnNewsRadarService.js` (chạy mỗi 3–5 phút trong khung `07:30–15:15` & `19:00–21:00`):**
   - Thu thập RSS/API công khai từ **CafeF, Vietstock, VnEconomy, VnExpress, VNDirect Company News** (timeout 6s, dedupe theo URL/title hash, giữ cache `data/sh_news_catalysts.json`).
   - **Tầng 1 (0ms, 0 token):** Lọc bằng bộ Trigger Keyword (vĩ mô/chính sách: `đàm phán, thuế quan, chủ tịch nước, thủ tướng, nhnn, lãi suất, tỷ giá, nâng hạng, krx, đầu tư công...`; ngành: `giá dầu, hrc, cước tàu, room tín dụng...`; và 131 mã CP).
   - **Tầng 2 (AI Classifier — dùng Gemini Flash / OpenRouter sẵn có trong `src/config.js`):** Gom tối đa 5 tin mới / 1 prompt duy nhất → xuất JSON `{ impactScope, sentiment, impactStrength (1-10), affectedSectors, affectedSymbols, horizon, sellTheNewsRisk, oneLineTakeaway }`.
2. **`intradayShockDetector.js` (chạy mỗi 3 phút — 4 batch VPS `< 0.6s`, chuẩn hóa theo `ATR`):**
   - Lưu rolling ring 20 snapshot (60 phút gần nhất) của 131 mã + VN30F.
   - Kích hoạt **`INTRADAY_BULL_SHOCK`** khi trong 15 phút:
     - `>= 30%` số mã HOSE/HNX tăng `>= 0.50 × ATR14_pct` (hoặc `>= 25` mã có `reboundFromLow >= 1.1 × ATR14_pct` / `RED_TO_GREEN_FLIP`), **VÀ**
     - Tốc độ khớp lệnh 15 phút toàn rổ tăng `>= 1.5x` trung bình trước đó trong phiên (ưu tiên đồng thuận VN30F bật mạnh / thu hẹp basis âm).
   - Kích hoạt **`INTRADAY_BEAR_SHOCK`** (ngược chiều) → **tự động khóa BUY mới 45 phút** & cảnh báo phòng thủ khẩn cấp.
3. **Đối chiếu Tin Tức × Bảng Điện (Chống bẫy `Sell the News`):**
   - `Tin Tốt (>=7/10) + Giá >= VWAP + CLV >= 0.65` → **`CONFIRMED_BULL_CATALYST`** (cộng điểm & mở khóa `S09`).
   - `Tin Tốt (>=7/10) + Râu trên >= 0.40 + CLV <= 0.45 + Giá < VWAP` → **`SELL_THE_NEWS_TRAP`** (**CẤM MUA**, cảnh báo chốt lời!).
   - `Tin Xấu (>=7/10) + Gãy MA9/VWAP` → **`A13_NEGATIVE_CATALYST`** (đẩy `AvoidList`, siết SL vị thế mở).

---

### 3.3. Động cơ 2 — Orderbook Tape & Intraday VWAP Engine (`src/stock_hunter/engines/orderbookTape.js`)

Tận dụng triệt để `quote.avgVnd` (**VWAP chuẩn Sở**) và `quote.bids[0..2]` / `quote.asks[0..2]` đã có sẵn từ VPS:
1. **`vwapReclaim`:** `price >= avgVnd * 1.002` sau khi `lowVnd <= avgVnd - 0.5 × ATR14` (phe mua giành lại quyền kiểm soát giá vốn toàn phiên).
2. **`reboundAtrMultiple`:** `(price - lowVnd) / ATR14` (chuẩn hóa biên độ rút chân theo độ giật từng cổ phiếu!).
3. **`redToGreenFlip`:** Từng giảm dưới tham chiếu `>= 0.8 × ATR14_pct` và hiện tại đã xanh `>= +0.2%`.
4. **Phát hiện Cầu Ăn Lên vs Kê Mua Ảo (`tapeAction`):**
   - `ACTIVE_BUY_LIFTING_ASK`: Giá tăng so với 3 phút trước + `deltaVol > 0` + `price >= avgVnd`.
   - `FAKE_BID_SPOOF_DISTRIBUTION`: `obImbalance = (bidVol3 - askVol3)/(bidVol3 + askVol3) > +0.55` (kê mua rất dày) **nhưng** giá vẫn lùi xuống 2 nhịp 3 phút liên tiếp → **chặn tín hiệu mua sớm**!

---

### 3.4. Động cơ 3 — 3 Chiến Lược Phát Hiện Sớm Bám `MA9` (`S08`, `S09`, `S10`)

Mọi tham số đều chuẩn hóa theo `ATR14` và `MA9/MA20/MA50` (Zero Hardcoded `%`):

1. **`S08 — UNDERCUT & RALLY / BEAR-TRAP FAST RECLAIM` (Bắt chuẩn Nhóm A: `MSB, VIC, TCB, VNM`):**
   - `shakeoutClassifier` trả **`CONFIRMED_SHAKEOUT_RECLAIM`** (`shakeoutScore >= 65`, tuyệt đối không ở `STAGE_4_MARKDOWN` nặng!).
   - Trong `1–3 phiên` gần nhất có phiên đánh gãy xuyên `MA9` (hoặc undercut đáy 5 phiên trước) biên độ `>= 0.9 × ATR14`.
   - Phiên hiện tại: đóng lại trên `MA9` (`price >= MA9`) & lấy lại vùng mở cửa cây đạp, `CLV >= 0.65`, `upperWickRatio <= 0.25`, `price >= VWAP`, `rvol >= 0.95` (hoặc cây đạp hôm trước có rút chân Vol lớn như `MSB 25/11`), `RS5 >= 0`.
   - **Lợi thế:** Vào ngay tại chân lấy lại `MA9` (sớm hơn breakout đỉnh cũ 3–6%), SL cực chặt ngay dưới đáy undercut (`min(shakeoutLow, curBar.low) - 0.25*ATR`).

2. **`S09 — INTRADAY_REVERSAL_SURGE` (Bắt nhịp đảo chiều chữ V trong ngày / Sốc tin tức):**
   - `reboundFromLowPct >= max(1.05 × ATR14_pct, 1.6%)`, `price >= VWAP * 1.002`, `CLV >= 0.72`, `upperWick <= 0.22`, chưa sát trần (`price < ceiling * 0.992`).
   - `rvol >= 1.35` (hoặc `rvol15 >= 1.50`), 2 nến `15m` giữ trên 50% thân nến rút chân & không dính `FAKE_BID_SPOOF_DISTRIBUTION`.
   - **Bắt buộc có đồng thuận bối cảnh:** `INTRADAY_BULL_SHOCK` toàn sàn **HOẶC** `CONFIRMED_BULL_CATALYST` từ News Radar **HOẶC** `STAGE_2/STAGE_1` lấy lại `MA9` + `RS5 > 0`.
   - **Cấm tuyệt đối** trên mã `STAGE_4_MARKDOWN` nặng (`VCB, BID, Dầu khí` khi không có Shock toàn sàn + không vượt `MA9`) và mã dính `SELL_THE_NEWS_TRAP` / `A12_FOREIGN_DUMP`.

3. **`S10 — MA9_QUIET_ACCUMULATION` (Đi ngang hướng lên bám `MA9` — Cầu mạnh, Cung ít / Pocket Pivot Pre-Breakout):**
   - `STAGE_2_ADVANCE` hoặc `STAGE_1_BASE_OR_TURN`: `ma9SlopePct > 0`, `MA9 >= MA20 * 0.985`, giá bám sát `MA9` (`-0.35*ATR <= price - MA9 <= +1.0*ATR`), nâng đáy (`low_last3 >= low_prior5 * 0.995`).
   - **Cầu vào mạnh, cung ra ít:** `upDownVolRatio8d >= 1.35` + có ≥ 2 phiên chỉnh Vol cạn (`<= 0.75 * medVol20`) + độ siết nền `ATR5 / ATR20 <= 0.85`.
   - **Kích hoạt mua sớm (`CONFIRMED`):** Phiên xanh (`CLV >= 0.65`, `upperWick <= 0.28`, `price >= VWAP`), `RS5 >= 0`, và đạt **Pocket Pivot (`projectedVol > maxDownVol10d`)** hoặc `rvol15 >= 1.45` — mua ngay trong nền **trước khi vượt đỉnh 15 phiên 3–5%**!
   - **Chế độ `EARLY_RADAR` (Cảnh báo trước khi nổ):** Nếu đạt đủ nền `MA9` + cầu mạnh/cung ít + `ATR5/ATR20 <= 0.80` nhưng chưa có cây Pocket Pivot → đưa ngay vào **🧲 `EARLY_RADAR: SẮP NỔ BÁM MA9`**!

---

## PHẦN IV: CHIẾN THUẬT 2 NHỊP, CHỐNG FAKE BREAKOUT & TELEGRAM UX V4.0

1. **Giải ngân 2 nhịp thông minh (Two-Tranche Execution):**
   - **Nhịp 1 (40–50% size):** Vào sớm tại điểm `S10` (nền MA9), `S08` (Undercut & Rally) hoặc `S09` (Intraday Reversal) — hưởng lợi thế giá vốn tốt hơn **+3% đến +5%** so với người chờ breakout.
   - **Nhịp 2 (50–60% còn lại) HOẶC Chốt nhanh khi Fake Breakout:**
     - Nếu `T+1..T+2` breakout thật & giữ trên `MA9` → gia tăng hoặc gồng lãi.
     - Nếu thị trường yếu gặp **fake breakout / kéo xả** (`FAILED_BREAKOUT` / `SELL_THE_NEWS_TRAP` / gãy `VWAP` Vol lớn) → vì Nhịp 1 đã mua sớm ở nền nên đang có đệm lãi `+2.5%..+4.5%` → **`P2_FAKE_BREAKOUT_LOCK_PROFIT`** báo chốt bảo toàn lãi ngay!
2. **Dynamic `MA9` Trailing cho thị trường thanh khoản yếu (`RANGE_WIDE` / `UPTREND_WEAK`):**
   - Hạ TP1 chủ động về `max(1.8 × ATR, 4.5%)` (chốt 50% bỏ túi), đồng thời dùng **`MA9` làm đường chặn lãi động** khi hàng đã về (gãy `MA9` đóng nến yếu kèm Vol lớn → chốt bảo toàn lãi thay vì để rơi về tận `MA20`!).
3. **3 Kênh Telegram Tách Bạch + 3 Lệnh Mới:**
   - **⚡ Instant Catalyst / Shock Alert** (2–5 phút/lần, cooldown 45p — chỉ bắn khi có Shock toàn sàn hoặc tin `>= 8/10` kèm Top 3–5 mã đảo chiều thật).
   - **🧲 Early Inflection Radar** (`10:30`, `13:45`, `14:10` — chỉ bắn khi có mã `S10/S08/S09` hoặc `SHAKEOUT_PROBATION` đạt chuẩn).
   - **📊 6 Báo Cáo Chính** (`09:30 | 11:30 | 13:30 | 14:00 | 14:20 | 14:50`) tích hợp tóm tắt Catalyst + kèo sớm Nhịp 1.
   - **Lệnh mới:** `/tin` (tin nóng 24h + đối chiếu bảng điện), `/som` (quét Radar Sớm MA9 / Undercut & Rally / Rút chân), `/shock` (nhịp đập đảo chiều 15p toàn sàn).

---

## PHẦN V: LỘ TRÌNH TRIỂN KHAI 4 PHASE & BỘ TEST V4.0

| Phase | Nội dung triển khai | File tạo mới / chỉnh sửa | Tiêu chí kiểm chứng |
| :---: | :--- | :--- | :--- |
| **Phase 4.1** | **Weinstein Stage + Shakeout Classifier + `MA9`/ATR-Normalized Features + Orderbook/VWAP + `S08/S09/S10`** | *Mới:* `shakeoutClassifier.js`, `orderbookTape.js` <br/> *Sửa:* `features.js`, `strategies.js`, `decisionEngine.js`, `avoidList.js`, `stockHunterConfig.js` | Tests `V40-01..V40-06`: **bắt đúng Nhóm A (`MSB, VIC, TCB, VNM`) & chặn sạch Nhóm B (`VCB, BID, GAS, PLX, PVD, PVS`)** trên chính dữ liệu thật `sh_cache_d.json`; chạy Backtest 430 phiên đối chứng! |
| **Phase 4.2** | **Rolling Tape 3 Phút & ATR-Normalized Market Shock Detector** | *Mới:* `intradayShockDetector.js` <br/> *Sửa:* `scanService.js`, `src/index.js` | Vòng quét 3 phút `< 1s`, phát hiện chuẩn `INTRADAY_BULL_SHOCK` / `BEAR_SHOCK` (`V40-07`), chống spam 45p. |
| **Phase 4.3** | **VN Realtime News Radar + AI Catalyst Classifier & News×Tape Cross-Check** | *Mới:* `vnNewsRadarService.js` <br/> *Sửa:* `avoidList.js` (`A13`), `decisionEngine.js`, `scanService.js` | Quét RSS CafeF/Vietstock/VnEconomy/VnExpress + Gemini/OpenRouter phân loại `< 3s`, tách chuẩn `CONFIRMED_BULL_CATALYST` vs `SELL_THE_NEWS_TRAP` (`V40-08..V40-09`). |
| **Phase 4.4** | **Two-Tranche Sizing, Dynamic `MA9` Trailing, Fake-Breakout Profit Lock & Lệnh `/tin`, `/som`, `/shock`** | *Sửa:* `riskEngine.js`, `exitEngine.js`, `notifierService.js`, `botHandler.js`, `scripts/test_stock_hunter.js` | Tests `V40-10..V40-12` + toàn bộ 33 test V3.1 + 87 test VN30F **PASS 100%** + `npm run build` OK. |

### Bộ 12 Test Invariants Bắt Buộc (`V40-01` .. `V40-12`)
- **`V40-01` (Real Data Test — Nhóm A vs Nhóm B):** Chạy `shakeoutClassifier` trực tiếp trên dữ liệu thật của `MSB, VIC, TCB, VNM` vs `VCB, BID, PLX, PVS` trong `sh_cache_d.json` → Nhóm A đạt `STAGE_2 / STAGE_1_BASE_OR_TURN` & điểm Shakeout vượt trội, còn Nhóm B bị gắn chuẩn `STAGE_4_MARKDOWN` / `REAL_BREAKDOWN_SOW`!
- **`V40-02` (`S08` Undercut & Rally vs Falling Knife):** Rũ gãy `MA9` trong Stage 2/1 rồi lấy lại `MA9 + VWAP` → `S08 CONFIRMED`; Stage 4 cắm đầu nảy nhẹ → bị chặn 100%.
- **`V40-03` (`S10` MA9 Pocket Pivot) & `V40-04` (`EARLY_RADAR`):** Tích lũy hướng lên bám `MA9` (`-0.35*ATR..+1.0*ATR`), `Up/Down Vol >= 1.35`, `ATR5/ATR20 <= 0.85` → có Pocket Pivot kích hoạt `S10 CONFIRMED`, chưa có Pocket Pivot đưa vào `EARLY_RADAR`.
- **`V40-05` (`S09` ATR-Normalized Intraday Reversal):** Rút chân `>= 1.05*ATR` + `VWAP Reclaim` + 2 nến `15m` giữ nền + có Shock/Catalyst → `S09 CONFIRMED` (Nhịp 1: 40–50% size).
- **`V40-06` (Orderbook Spoofing Shield):** Kê mua ảo dày (`obImbalance > +0.55`) nhưng giá tụt 2 nhịp 3 phút → `FAKE_BID_SPOOF_DISTRIBUTION`, khóa `S09`.
- **`V40-07` (ATR-Normalized Market Shock):** `>= 30%` mã bật `>= 0.5*ATR` trong 15p kèm Vol tăng `>= 1.5x` → `INTRADAY_BULL_SHOCK`.
- **`V40-08` & `V40-09` (News × Tape Verification):** Tin tốt + cầu thật → `CONFIRMED_BULL_CATALYST`; tin tốt + xả râu trên dưới `VWAP` → `SELL_THE_NEWS_TRAP`; tin xấu → `A13_NEGATIVE_CATALYST`.
- **`V40-10` (Two-Tranche Sizing):** `S08/S09/S10` tự động tính size Nhịp 1 (40–50%) làm tròn lô 100.
- **`V40-11` (Dynamic `MA9` Trailing & Fake-Breakout Profit Lock):** Vị thế vào sớm đang lãi `+3%` gặp `FAILED_BREAKOUT` hoặc gãy `MA9` Vol lớn trong `RANGE_WIDE` → báo `EXIT` khóa lãi ngay.
- **`V40-12` (Zero Regression):** Toàn bộ test V3.1 + V4.0 + VN30F **100% PASS**, vòng quét 3 phút `< 1.5s`.
