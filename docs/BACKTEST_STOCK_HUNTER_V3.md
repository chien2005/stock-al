# BÁO CÁO BACKTEST WALK-FORWARD — AI STOCK HUNTER T+ V3.0

> **Dữ liệu:** `data/sh_cache_d.json` (430 phiên giao dịch thực tế: `2025-03-06` → `2026-11-25`)
> **Vốn khởi tạo:** 60.00 triệu VND | **Chi phí:** Phí mua 0.15% + Phí bán 0.15% + Thuế 0.10% + Slippage 0.15%/chiều | **Khóa hàng T+2 thực tế**
> **Thời gian chạy:** 83.3s | **Mở khóa Universe 2 tầng (Tier A + Tier B)**

## 1. TỔNG QUAN HIỆU SUẤT (TOÀN KỲ & WALK-FORWARD 60/40)

| Phân kỳ | Số lệnh | Thắng/Thua | Winrate | TB Thắng | TB Thua | Profit Factor | Expectancy | PnL Ròng (VND) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Toàn kỳ** | 17 | 1/16 | **5.9%** | +3.89% | -3.93% | **0.07** | -3.47% | -4.904.380 |
| **In-Sample (< 2026-03-20)** | 17 | 1/16 | 5.9% | +3.89% | -3.93% | 0.07 | -3.47% | -4.904.380 |
| **Out-of-Sample (>= 2026-03-20)** | 0 | 0/0 | 0% | +0% | 0% | 0 | +0% | +0 |

- **NAV cuối kỳ (mark-to-market):** **55.10 triệu VND** (-8.17%)
- **Max Drawdown danh mục:** **8.67%**
- **Số lần chạm SL khi đang khóa T+2:** 4 lần | **Vị thế còn mở cuối kỳ:** 0 mã
- **Tổng tín hiệu duyệt qua Pipeline:** 17

## 2. PHÂN RÃ THEO CHIẾN LƯỢC (S01–S06)

| Chiến lược | Số lệnh | Winrate | TB Thắng | TB Thua | Profit Factor | Expectancy | PnL Ròng (VND) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **S04** | 1 | 0% | +0% | -3.8% | **0** | -3.8% | -267.480 |
| **S03** | 1 | 0% | +0% | -2.66% | **0** | -2.66% | -281.640 |
| **S02** | 2 | 0% | +0% | -2.27% | **0** | -2.27% | -360.995 |
| **S06** | 5 | 20% | +3.89% | -4.27% | **0.23** | -2.63% | -1.295.341 |
| **S01** | 8 | 0% | +0% | -4.35% | **0** | -4.35% | -2.698.924 |

## 3. PHÂN RÃ THEO MARKET REGIME

| Market Regime (lúc vào lệnh) | Số phiên TT | Số lệnh | Winrate | Profit Factor | PnL Ròng (VND) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **UPTREND_WEAK** | 32 | 2 | 0% | 0 | -738.178 |
| **UPTREND_STRONG** | 74 | 9 | 11.1% | 0.18 | -1.706.041 |
| **RANGE_WIDE** | 212 | 6 | 0% | 0 | -2.460.161 |

## 4. PHÂN BỐ SỐ PHIÊN THEO REGIME TRONG KỲ BACKTEST

- **RANGE_WIDE:** 212 phiên (49.3%)
- **UPTREND_STRONG:** 74 phiên (17.2%)
- **DOWNTREND:** 66 phiên (15.3%)
- **PANIC:** 39 phiên (9.1%)
- **UPTREND_WEAK:** 32 phiên (7.4%)
- **RANGE_NARROW:** 7 phiên (1.6%)

> *Lưu ý phương pháp:* Backtest trên dữ liệu 1D không có nến 15m lịch sử (nên thành phần 15m impulse không kích hoạt), do đó đây là **mức sàn bảo thủ (conservative lower bound)** của hệ thống khi chỉ dùng 1D/1W/1M.