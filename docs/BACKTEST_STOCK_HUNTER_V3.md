# BÁO CÁO BACKTEST WALK-FORWARD — AI STOCK HUNTER T+ V5.0 (SELF-LEARNING AI AGENT)

> **Dữ liệu:** `data/sh_cache_d.json` (428 phiên giao dịch thực tế: `2025-03-26` → `2026-12-11`)
> **Vốn khởi tạo:** 60.00 triệu VND | **Chi phí:** Phí mua 0.15% + Phí bán 0.15% + Thuế 0.10% + Slippage 0.15%/chiều | **Khóa hàng T+2 thực tế**
> **Thời gian chạy:** 92.1s | **Engine V5.0:** Stock DNA + Multi-Day Anti-Flip-Flop Memory + Causal T+5 Bayesian Self-Learning

## 1. TỔNG QUAN HIỆU SUẤT (TOÀN KỲ & WALK-FORWARD 60/40)

| Phân kỳ | Số lệnh | Thắng/Thua | Winrate | TB Thắng | TB Thua | Profit Factor | Expectancy | PnL Ròng (VND) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Toàn kỳ** | 47 | 18/29 | **38.3%** | +7.28% | -4.42% | **0.78** | +0.06% | -1.631.107 |
| **In-Sample (< 2026-04-07)** | 47 | 18/29 | 38.3% | +7.28% | -4.42% | 0.78 | +0.06% | -1.631.107 |
| **Out-of-Sample (>= 2026-04-07)** | 0 | 0/0 | 0% | +0% | 0% | 0 | +0% | +0 |

- **NAV cuối kỳ (mark-to-market):** **58.37 triệu VND** (-2.72%)
- **Max Drawdown danh mục:** **8.23%**
- **Số lần chạm SL khi đang khóa T+2:** 6 lần | **Vị thế còn mở cuối kỳ:** 0 mã
- **Tổng tín hiệu duyệt qua Pipeline:** 41

## 2. PHÂN RÃ THEO CHIẾN LƯỢC (S01–S10)

| Chiến lược | Số lệnh | Winrate | TB Thắng | TB Thua | Profit Factor | Expectancy | PnL Ròng (VND) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **S01** | 7 | 42.9% | +9.34% | -2.33% | **2.78** | +2.67% | +988.598 |
| **S09** | 22 | 50% | +6.95% | -4.55% | **1.36** | +1.2% | +772.340 |
| **S08** | 2 | 100% | +5.44% | 0% | **99** | +5.44% | +585.465 |
| **S02** | 2 | 0% | +0% | -2.43% | **0** | -2.43% | -467.625 |
| **S04** | 2 | 0% | +0% | -6.38% | **0** | -6.38% | -563.555 |
| **S03** | 3 | 0% | +0% | -6.48% | **0** | -6.48% | -853.588 |
| **S06** | 9 | 22.2% | +7.87% | -4.52% | **0.25** | -1.77% | -2.092.742 |

## 3. PHÂN RÃ THEO MARKET REGIME

| Market Regime (lúc vào lệnh) | Số phiên TT | Số lệnh | Winrate | Profit Factor | PnL Ròng (VND) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **DOWNTREND** | 81 | 2 | 50% | 1.93 | +204.320 |
| **RECOVERY** | 7 | 3 | 66.7% | 1.47 | +188.302 |
| **UPTREND_WEAK** | 43 | 12 | 41.7% | 1.02 | +54.692 |
| **RANGE_NARROW** | 6 | 1 | 0% | 0 | -145.004 |
| **UPTREND_STRONG** | 64 | 17 | 35.3% | 0.71 | -633.317 |
| **RANGE_WIDE** | 207 | 12 | 33.3% | 0.28 | -1.300.100 |

## 4. PHÂN BỐ SỐ PHIÊN THEO REGIME TRONG KỲ BACKTEST

- **RANGE_WIDE:** 207 phiên (48.4%)
- **DOWNTREND:** 81 phiên (18.9%)
- **UPTREND_STRONG:** 64 phiên (15.0%)
- **UPTREND_WEAK:** 43 phiên (10.0%)
- **PANIC:** 20 phiên (4.7%)
- **RECOVERY:** 7 phiên (1.6%)
- **RANGE_NARROW:** 6 phiên (1.4%)

## 5. KHO TRI THỨC TỰ HỌC NHÂN QUẢ (CAUSAL T+5 LEARNING STORE)

- **Tổng mẫu đã đáo hạn T+5:** 2155 (Validated bins: 15 | Provisional bins: 1)
- **Độ chính xác T+5 Tín hiệu MUA:** N/A% (0 mẫu) | **Radar Sớm MA9:** 27.3% (400 mẫu)

| Bối cảnh × Chiến lược | Trạng thái | Mẫu | WR Co Giãn | Expectancy T+5 | AI Overlay |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **RECOVERY × S09** | PROVISIONAL | 8 | 50.0% | +5.05% | **+4đ** |
| **DOWNTREND × S08** | VALIDATED | 296 | 48.4% | +0.9% | **+2đ** |
| **UPTREND_STRONG × S08** | VALIDATED | 151 | 49.1% | +0.82% | **+2đ** |
| **DOWNTREND × S10** | VALIDATED | 85 | 46.4% | +0.51% | **+1đ** |
| **UPTREND_STRONG × S09** | VALIDATED | 66 | 47.4% | +0.5% | **+1đ** |
| **UPTREND_STRONG × S10** | VALIDATED | 123 | 48.1% | +0% | **+1đ** |
| **UPTREND_WEAK × S01** | OBSERVED | 1 | 53.8% | +19.24% | **0đ** |
| **DOWNTREND × S06** | OBSERVED | 2 | 50.0% | +6.71% | **0đ** |
| **UPTREND_STRONG × S02** | OBSERVED | 2 | 50.0% | +4.05% | **0đ** |
| **RANGE_WIDE × S01** | OBSERVED | 3 | 46.7% | +2.94% | **0đ** |
| **RECOVERY × S08** | VALIDATED | 23 | 40.0% | +0.6% | **0đ** |
| **UPTREND_STRONG × S06** | OBSERVED | 2 | 50.0% | -0.2% | **0đ** |

> *Lưu ý phương pháp:* Backtest trên dữ liệu 1D không có nến 15m lịch sử (nên thành phần 15m impulse không kích hoạt), do đó đây là **mức sàn bảo thủ (conservative lower bound)** của hệ thống khi chỉ dùng 1D/1W/1M.