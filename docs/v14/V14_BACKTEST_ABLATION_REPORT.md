# PROJECT 99 — V14: BACKTEST, 5-WAY ABLATION, WALK-FORWARD & SENSITIVITY REPORT

- **Ngày chạy:** 2026-12-17 (Asia/Ho_Chi_Minh)
- **Công cụ tái lập:** `npm run backtest:v14` ([scripts/backtest_v14.js](file:///d:/2026/c/scripts/backtest_v14.js) + [v14Evaluator.js](file:///d:/2026/c/src/derivatives/v14/v14Evaluator.js))
- **Giả định chi phí đồng nhất:** `fee = 0.6đ/vòng` + `slippage = 0.3đ` = **`0.9đ/lệnh`** | **`liveBrokerCalls = 0`**
- **Đủ 8 kịch bản theo Mục 11.1 (5 In-Sample + 3 Unseen Holdout):**
  1. `CASE_A_16_12_S1758` *(In-Sample)*: Bối cảnh giảm sớm → cạn bán 1758 → quét ngược 1763.5 → xả về 1751
  2. `CASE_B_17_12_S1750` *(In-Sample)*: Sideway thanh khoản yếu 1755–1757, 2 sweep 1752–1753 → Marubozu 1756→1747 → chop 1749–1753
  3. `SIDEWAY_TWO_SIDED_FALSE_BREAKS` *(In-Sample)*: Sideway thanh khoản thấp có false breakout cả 2 phía
  4. `TREND_DOWN_CONTINUATION` *(In-Sample)*: Trend down thật, hồi yếu rồi giảm tiếp
  5. `TREND_UP_CONTINUATION` *(In-Sample)*: Trend up thật, hồi yếu rồi tăng tiếp
  6. `HIGH_VOL_LIQUIDITY_VACUUM` *(Holdout)*: Biến động mạnh trong sổ lệnh mỏng (`thinBook`, spread `0.7–0.8đ`, vol nhỏ nhảy mạnh)
  7. `HOLDOUT_SWEEP_RECLAIM_UP` *(Holdout)*: Quét đáy `1738.6` rút chân reclaim → breakout acceptance lên `1747.4`
  8. `SESSION_ATO_LUNCH_ATC_BOUNDARIES` *(Holdout)*: Các nến tại ATO (`08:50`), trước nghỉ trưa (`11:26`), nghỉ trưa (`11:45`), trước ATC (`14:26`) và ATC (`14:35`) theo `Asia/Ho_Chi_Minh`

---

## 1. Bảng So Sánh 5 Biến Thể (Ablation Study — Toàn Bộ 8 Kịch Bản)

| Biến thể | Số lệnh | Thắng / Thua | Tổng lãi ròng | Expectancy | Profit Factor | Max DD | Avg MFE / MAE | Noise SL | Late Entry | Mid-Range | Live Calls |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1. `BASELINE_V11_NAIVE`** | 10 | 7 / 3 | +12.4đ | +1.24đ | 2.06 | 3.9đ | 3.68 / 1.57 | **1** | **6** | **1** | 0 |
| **2. `V14_LIQUIDITY_ONLY`** | 3 | 1 / 2 | -1.4đ | -0.47đ | 0.75 | 5.5đ | 2.83 / 2.20 | 0 | 0 | 0 | 0 |
| **3. `V14_ENTRY_LOC_ONLY`** | 4 | 1 / 3 | -1.7đ | -0.42đ | 0.71 | 5.8đ | 3.02 / 1.82 | 0 | 0 | 0 | 0 |
| **4. `V14_BEHAVIOR_ONLY`** | 5 | 3 / 2 | +14.0đ | +2.80đ | 10.33 | 1.5đ | 4.48 / 1.62 | 0 | 0 | 0 | 0 |
| **5. `V14_FULL`** | **4** | **3 / 1** | **+16.7đ** | **+4.17đ** | **42.75** | **0.4đ** | **6.28 / 1.25** | **0** | **0** | **0** | **0** |

---

## 2. Phân Rã Theo Từng Kịch Bản (Baseline vs Full V14)

| Nhóm | Kịch bản | `BASELINE_V11_NAIVE` | **`V14_FULL`** | Nhận xét |
|---|---|---|---|---|
| In-Sample | `CASE_A_16_12_S1758` | 2T, +1.2đ (1 Late, **1 Noise SL**) | **1T, +5.7đ (0 Late, 0 Noise SL)** | Né bẫy S1758, bắt chuẩn nhịp xả sau sweep |
| In-Sample | `CASE_B_17_12_S1750` | 2T, **-3.2đ** (2 Late) | **0T, 0.0đ** | Không đuổi S1750, né hoàn toàn hộp 1749–1753 |
| In-Sample | `SIDEWAY_TWO_SIDED_FALSE_BREAKS` | 0T, 0.0đ | 1T, -0.4đ | Lỗ nhẹ chi phí ở 1 pha false break 2 đầu |
| In-Sample | `TREND_DOWN_CONTINUATION` | 2T, +6.5đ (1 Late) | **1T, +4.9đ (0 Late)** | Bắt chuẩn nhịp pullback retest |
| In-Sample | `TREND_UP_CONTINUATION` | 1T, +3.1đ (1 Late) | 0T, 0.0đ | Không fade ngược trend, chấp nhận bỏ qua nhịp đuổi (`MISSED_OPPORTUNITY` đã log) |
| **Holdout** | `HIGH_VOL_LIQUIDITY_VACUUM` | 1T, **-3.9đ** | **0T, 0.0đ** | Nhận diện `LIQUIDITY_VACUUM`, né sạch |
| **Holdout** | `HOLDOUT_SWEEP_RECLAIM_UP` | 1T, +4.3đ | **1T, +6.5đ** | Bắt chuẩn sweep-reclaim đáy, không fade breakout |
| **Holdout** | `SESSION_ATO_LUNCH_ATC_BOUNDARIES` | 1T, +4.4đ (1 Late — nhảy lệnh ATO/ATC!) | **0T, 0.0đ** | Chặn 100% lệnh mới tại ATO, cận nghỉ trưa, nghỉ trưa, cận ATC & ATC |

---

## 3. Chronological Walk-Forward (Mục 11.4 — Chia Theo Thời Gian, Không Trộn Nến)

| Tập dữ liệu | Biến thể | Trades | WinRate | Tổng lãi | Expectancy | Payoff | Max DD | Late % | Noise SL | No-Trade Quality | Trap Warnings / Failed Breaks |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **In-Sample (5 kịch bản)** | `BASELINE_V11_NAIVE` | 7 | 71.4% | +7.6đ | +1.09đ | 0.79 | 3.9đ | 71.4% | 1 | — | — |
| **In-Sample (5 kịch bản)** | **`V14_FULL`** | **3** | **66.7%** | **+10.2đ** | **+3.40đ** | **13.25** | **0.4đ** | **0.0%** | **0** | **66.7%** (18 good / 9 missed) | 9 / 9 |
| **Unseen Holdout (3 kịch bản)** | `BASELINE_V11_NAIVE` | 3 | 66.7% | +4.8đ | +1.60đ | 1.12 | 3.9đ | 33.3% | 0 | — | — |
| **Unseen Holdout (3 kịch bản)** | **`V14_FULL`** | **1** | **100.0%** | **+6.5đ** | **+6.50đ** | **99.00** | **0.0đ** | **0.0%** | **0** | **25.0%** (1 good / 3 missed) | 4 / 4 |

---

## 4. Parameter Sensitivity Test (Mục 11.4 — Biến Thiên ±10% Ngưỡng)

| Cấu hình ngưỡng | `readyScoreMin` | `minRrAfterCost` | Trades | Tổng lãi ròng | Expectancy | Max DD | Noise SL | Kết luận |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| `SCORE_54_RR_095` (-10%) | 54 | 0.95 | 6 (4W/2L) | +21.3đ | +3.55đ | 1.5đ | 0 | Ổn định ✅ |
| `DEFAULT_60_RR_105` (Gốc) | 60 | 1.05 | 4 (3W/1L) | +16.7đ | +4.17đ | 0.4đ | 0 | Ổn định ✅ |
| `STRICT_66_RR_115` (+10%) | 66 | 1.15 | 4 (3W/1L) | +16.7đ | +4.17đ | 0.4đ | 0 | Ổn định ✅ |

> **Kết luận Sensitivity:** Toàn bộ 3 cấu hình ±10% đều giữ **Expectancy dương (+3.55đ → +4.17đ)**, **0 Noise Stop-Out**, không sụp đổ hiệu năng khi thay đổi nhẹ tham số.

---

## 5. Hạn Chế Trung Thực & Kịch Bản V14 Vẫn Có Thể Thua / Lỡ Sóng

1. **Chưa đủ cỡ mẫu thực chiến:** 8 kịch bản replay xác định là kiểm chuẩn kỹ thuật, chưa thay thế dữ liệu thực chiến tối thiểu **20 phiên Shadow Trading liên tiếp** (qua cả kỳ đáo hạn).
2. **Thiếu L3 Orderbook (`hasL3OrderEvents = false`):** Không quan sát được add/cancel/modify cấp độ mili-giây; mọi kết luận hấp thụ đều ở mức xác suất thận trọng và hạ confidence khi depth cũ.
3. **Bỏ lỡ sóng chạy thẳng không hồi:** Như thấy rõ trên `TREND_UP_CONTINUATION` (V14 chọn đứng ngoài, ghi nhận `MISSED_OPPORTUNITY`), đây là sự đánh đổi có chủ đích để tránh bẫy đuổi đỉnh/đáy như `CASE_B`.
4. **Sideway 2 đầu biên rộng/đáo hạn:** Như thấy trên `SIDEWAY_TWO_SIDED_FALSE_BREAKS` (`-0.4đ`), lệnh reclaim đầu tiên vẫn có thể chịu lỗ nhẹ nếu thị trường đảo chiều quét lại ngay lập tức.
