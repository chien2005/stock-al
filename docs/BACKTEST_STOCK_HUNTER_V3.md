# BÁO CÁO BACKTEST WALK-FORWARD — AI STOCK HUNTER T+ V4.0

> **Dữ liệu:** `data/sh_cache_d.json` (430 phiên giao dịch thực tế: `2025-03-06` → `2026-11-25`)
> **Vốn khởi tạo:** 60.00 triệu VND | **Chi phí:** Phí mua 0.15% + Phí bán 0.15% + Thuế 0.10% + Slippage 0.15%/chiều | **Khóa hàng T+2 thực tế**
> **Thời gian chạy:** 40.9s | **Engine V4.0:** Weinstein Stage + Adaptive Liquidity + S01–S10 (bám MA9 & ATR-Normalized)

## 1. TỔNG QUAN HIỆU SUẤT (TOÀN KỲ & WALK-FORWARD 60/40)

| Phân kỳ | Số lệnh | Thắng/Thua | Winrate | TB Thắng | TB Thua | Profit Factor | Expectancy | PnL Ròng (VND) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Toàn kỳ** | 40 | 11/29 | **27.5%** | +8.58% | -4.02% | **0.47** | -0.55% | -4.155.732 |
| **In-Sample (< 2026-03-20)** | 40 | 11/29 | 27.5% | +8.58% | -4.02% | 0.47 | -0.55% | -4.155.732 |
| **Out-of-Sample (>= 2026-03-20)** | 0 | 0/0 | 0% | +0% | 0% | 0 | +0% | +0 |

- **NAV cuối kỳ (mark-to-market):** **55.84 triệu VND** (-6.93%)
- **Max Drawdown danh mục:** **8.32%**
- **Số lần chạm SL khi đang khóa T+2:** 3 lần | **Vị thế còn mở cuối kỳ:** 0 mã
- **Tổng tín hiệu duyệt qua Pipeline:** 36

## 2. PHÂN RÃ THEO CHIẾN LƯỢC (S01–S10)

| Chiến lược | Số lệnh | Winrate | TB Thắng | TB Thua | Profit Factor | Expectancy | PnL Ròng (VND) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **S01** | 7 | 28.6% | +13.27% | -3.32% | **1.11** | +1.42% | +133.883 |
| **S09** | 18 | 38.9% | +9.07% | -4.29% | **1.04** | +0.91% | +85.101 |
| **S03** | 3 | 33.3% | +0.38% | -5.08% | **0.08** | -3.26% | -381.533 |
| **S02** | 3 | 0% | +0% | -2.54% | **0** | -2.54% | -852.840 |
| **S04** | 3 | 0% | +0% | -5.8% | **0** | -5.8% | -1.136.743 |
| **S06** | 6 | 16.7% | +3.89% | -3.51% | **0.09** | -2.28% | -2.003.600 |

## 3. PHÂN RÃ THEO MARKET REGIME

| Market Regime (lúc vào lệnh) | Số phiên TT | Số lệnh | Winrate | Profit Factor | PnL Ròng (VND) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **DOWNTREND** | 66 | 1 | 0% | 0 | -108.975 |
| **RANGE_NARROW** | 7 | 1 | 0% | 0 | -156.250 |
| **UPTREND_STRONG** | 74 | 25 | 40% | 0.76 | -959.114 |
| **UPTREND_WEAK** | 32 | 4 | 25% | 0.38 | -1.221.425 |
| **RANGE_WIDE** | 212 | 9 | 0% | 0 | -1.709.968 |

## 4. PHÂN BỐ SỐ PHIÊN THEO REGIME TRONG KỲ BACKTEST

- **RANGE_WIDE:** 212 phiên (49.3%)
- **UPTREND_STRONG:** 74 phiên (17.2%)
- **DOWNTREND:** 66 phiên (15.3%)
- **PANIC:** 39 phiên (9.1%)
- **UPTREND_WEAK:** 32 phiên (7.4%)
- **RANGE_NARROW:** 7 phiên (1.6%)

> *Lưu ý phương pháp:* Backtest trên dữ liệu 1D không có nến 15m lịch sử (nên thành phần 15m impulse không kích hoạt), do đó đây là **mức sàn bảo thủ (conservative lower bound)** của hệ thống khi chỉ dùng 1D/1W/1M.