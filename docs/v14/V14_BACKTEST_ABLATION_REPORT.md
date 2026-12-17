# PROJECT 99 — V14: BACKTEST & 5-WAY ABLATION REPORT

- **Ngày chạy:** 2026-12-17 (Asia/Ho_Chi_Minh)
- **Công cụ đánh giá:** `src/derivatives/v14/v14Evaluator.js` (Deterministic Replay — `liveBrokerCalls = 0`)
- **Giả định chi phí đồng nhất cho mọi biến thể:** `fee = 0.6 điểm/vòng` + `slippage = 0.3 điểm` = **`0.9 điểm/lệnh`**
- **Kịch bản kiểm chuẩn (4 kịch bản, gồm 2 sự cố thật 16/12 & 17/12 + 1 Trend + 1 Holdout ngoài mẫu):**
  1. `CASE_A_16_12_S1758`: Bối cảnh giảm sớm → cạn lực bán tại `1758` → kéo ngược quét đỉnh `1763.5` → xả mạnh về `1751` *(In-sample case study)*
  2. `CASE_B_17_12_S1750`: Sideway thanh khoản yếu `1755–1757`, 2 lần quét `1752–1753` rút chân → Marubozu `1756→1747` hồi `1750` → sideway hẹp quét 2 đầu `1749–1753` *(In-sample case study)*
  3. `TREND_DOWN_CONTINUATION`: Phá vỡ có chấp nhận (acceptance) → hồi retest cấu trúc → giảm tiếp *(In-sample trend)*
  4. `HOLDOUT_SWEEP_RECLAIM_UP`: Sideway → quét đáy `1738.6` rút chân reclaim `1740.4` → bứt phá acceptance lên `1747.4` *(Unseen Holdout)*

---

## 1. Bảng So Sánh 5 Biến Thể (Ablation Study — Kết quả thực chạy)

| Biến thể | Số lệnh | Thắng / Thua | Tổng lãi ròng (điểm) | Expectancy (đ/lệnh) | Profit Factor | Max DD (điểm) | Noise Stop-Out | Late Entry | Mid-Range | Live Broker Calls |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1. `BASELINE_V11_NAIVE`** | 7 | 5 / 2 | **+8.8** | +1.26 | 2.13 | 3.9 | **1** | **4** | **1** | 0 |
| **2. `V14_LIQUIDITY_ONLY`** (A + C + Stop) | 1 | 1 / 0 | +4.1 | +4.10 | 99.00 | 0.0 | 0 | 0 | 0 | 0 |
| **3. `V14_ENTRY_LOC_ONLY`** (C + Stop) | 2 | 1 / 1 | +3.8 | +1.90 | 13.67 | 0.3 | 0 | 0 | 0 | 0 |
| **4. `V14_BEHAVIOR_ONLY`** (B + C + Stop) | 3 | 3 / 0 | +15.5 | +5.17 | 99.00 | 0.0 | 0 | 0 | 0 | 0 |
| **5. `V14_FULL`** (A + B + C + Adaptive Stop + SM) | **3** | **3 / 0** | **+17.1** | **+5.70** | **99.00** | **0.0** | **0** | **0** | **0** | **0** |

---

## 2. Phân Rã Theo Từng Kịch Bản (Per-Scenario Breakdown)

| Kịch bản | `BASELINE_V11_NAIVE` | `V14_LIQUIDITY_ONLY` | `V14_ENTRY_LOC_ONLY` | `V14_BEHAVIOR_ONLY` | **`V14_FULL`** |
|---|---:|---:|---:|---:|---:|
| **`CASE_A_16_12_S1758`** *(16/12)* | 2 lệnh (1W/1L), **+1.2đ**, DD 3.9đ, **1 Noise SL** | 1 lệnh (1W/0L), +4.1đ | 1 lệnh (1W/0L), +4.1đ | 1 lệnh (1W/0L), +4.1đ | **1 lệnh (1W/0L), +5.7đ, DD 0.0đ** |
| **`CASE_B_17_12_S1750`** *(17/12)* | 2 lệnh (1W/1L), **-3.2đ**, DD 3.9đ, **2 Late** | 0 lệnh, 0.0đ | 1 lệnh (0W/1L), -0.3đ | 0 lệnh, 0.0đ | **0 lệnh, 0.0đ (Né trọn bẫy 1750/1753)** |
| **`TREND_DOWN_CONTINUATION`** | 2 lệnh (2W/0L), +6.5đ, 1 Late | 0 lệnh, 0.0đ | 0 lệnh, 0.0đ | 1 lệnh (1W/0L), +4.9đ | **1 lệnh (1W/0L), +4.9đ** |
| **`HOLDOUT_SWEEP_RECLAIM_UP`** *(Holdout)* | 1 lệnh (1W/0L), +4.3đ | 0 lệnh, 0.0đ | 0 lệnh, 0.0đ | 1 lệnh (1W/0L), +6.5đ | **1 lệnh (1W/0L), +6.5đ** |

---

## 3. Phân Tích Đóng Góp Thực Sự Của Từng Module

1. **Module C (`Regime & Entry Location Engine`)** cắt **100%** lỗi `Late Entry` (từ `4 → 0`) và `Mid-Range` (từ `1 → 0`), nhưng nếu chạy đơn lẻ (`V14_ENTRY_LOC_ONLY`) vẫn bỏ lỡ cơ hội Trend/Holdout và còn vào nhầm 1 lệnh nhỏ `-0.3đ` trong Case B do thiếu nhận diện bẫy/hấp thụ.
2. **Module B (`Behavior & Trap Radar`)** tạo bước nhảy chất lượng lớn nhất: tách biệt `SELLER_EXHAUSTION` (Case A tại `1758`) khỏi `FAILED_BREAKOUT` (Case A tại `1762.8`) và nhận diện `FAILED_BREAKDOWN` (Holdout tại `1740.4`), đẩy kết quả từ `+3.8đ` lên `+15.5đ`.
3. **Module A (`Liquidity Map Engine`)** khi ghép cùng Module B + C (`V14_FULL`) bổ sung mục tiêu thanh khoản (Liquidity-Anchored Target Zones), giúp tối ưu hóa điểm thoát trên Case A từ `+4.1đ → +5.7đ`, đưa tổng lãi ròng lên **`+17.1đ`** (**gấp ~1.94x Baseline**, Expectancy **+5.70đ/lệnh — gấp 4.5x Baseline**, **0 Noise Stop-Out**, **0 MaxDD**).

---

## 4. Hạn Chế Trung Thực & Những Kịch Bản V14 VẪN CÓ THỂ THUA LỖ

> [!WARNING]
> **Không coi kết quả trên 4 kịch bản replay là bằng chứng "bất bại" trên tiền thật!**
> Đây mới là bộ kiểm chuẩn deterministic gồm 4 kịch bản đại diện. Trước khi cân nhắc bất kỳ bước rollout Execution nào, V14 **BẮT BUỘC** phải chạy **Shadow Trading** trên dữ liệu thực tế tối thiểu **20 phiên liên tiếp** (bao gồm ít nhất 1 kỳ đáo hạn).

**Các tình huống thực tế V14 vẫn có thể thua lỗ hoặc bỏ lỡ cơ hội:**
1. **Cú rơi/kéo thẳng đứng không hồi (V-Shape / News Shock / Gap ATC):** V14 chủ động từ chối đuổi sau nến Marubozu dài (`LATE_ENTRY_AFTER_IMPULSE`). Trong phiên có tin sốc chạy một mạch 15–20 điểm không retest, V14 sẽ đứng ngoài (`MISSED_OPPORTUNITY` được ghi vào Journal để đo lường) thay vì ăn được nhịp đuổi.
2. **Thiếu dữ liệu Orderbook L3 (Add/Cancel/Modify):** Dữ liệu hiện tại chỉ có OHLCV 1M/5M + quote/top depth lấy mẫu 5 giây (VPS) + khớp lệnh SSI (`hasL3OrderEvents = false`). Do đó V14 không thể phát hiện hành vi kê ảo/rút lệnh tốc độ mili-giây (spoofing thật sự); mọi nhãn hấp thụ đều phải mang tính xác suất (`POSSIBLE_SELL_ABSORPTION`) và hạ confidence khi depth cũ.
3. **Sweep sâu hơn biên độ cấu trúc + buffer:** Nếu thị trường quét mạnh vượt hẳn đỉnh/đáy cấu trúc cộng thêm `noise_buffer` (ví dụ quét >5–6 điểm rồi mới đảo chiều), Adaptive SL vẫn sẽ bị cắt lỗ để bảo vệ vốn — đây là đánh đổi bắt buộc của quản trị rủi ro.
4. **Kịch bản Sideway biên trung bình nhưng giả reclaim liên tục:** Trong các phiên đáo hạn phái sinh bị điều tiết trụ VN30 mạnh, giá có thể tạo `FAILED_BREAKDOWN` hợp lệ rồi ngay lập tức đảo chiều phá đáy tiếp trong 1–2 nến sau; cơ chế `COOLDOWN` 3 nến sau stop-out sẽ giảm tần suất bị quét liên tiếp nhưng không triệt tiêu 100% lỗ của lệnh đầu.
