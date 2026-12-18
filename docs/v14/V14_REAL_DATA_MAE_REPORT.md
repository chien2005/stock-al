# PROJECT 99 — V14.1 / V15: REAL-DATA BACKTEST (59,286 1M BARS) & MAE CALIBRATION REPORT

- **Generated:** 2026-12-18T14:32:40.836Z
- **Command:** `npm run backtest:v14:real`
- **Dataset:** `VN30F1M-1.json.gz` (**59,286** 1M bars), `VN30F1M-5.json.gz` (**12,054** 5M bars), `VN30F1M-15.json.gz` (**4,182** 15M bars)
- **Causal Guarantee:** Strictly `closeTs <= decisionTs` alignment, Worst-Bar Rule (SL before TP on same bar), zero live broker calls (`liveBrokerCalls = 0`).

## 1. Full-Dataset Comparison (Baseline V11.2 vs V14 Engine)

| Variant | Cost Profile | Trades | Win Rate | Net PnL | Expectancy | Profit Factor | Max DD | Noise SL Ratio | Avg MFE / MAE |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `BASELINE_V11.2` | Base (SL slip 0.5đ) | 1198 | 42.5% | -887.11đ | -0.74đ | 0.71 | 946.45đ | 15.8% (109) | 5.16 / 4.08 |
| `BASELINE_V11.2` | Stress (SL slip 1.0đ) | 1198 | 42.3% | -1216.16đ | -1.02đ | 0.64 | 1255.84đ | 15.8% (109) | 5.16 / 4.08 |
| `V14_ENGINE` | Base (SL slip 0.5đ) | 626 | 36.3% | -674.5đ | -1.08đ | 0.72 | 715đ | 10.5% (42) | 5.43 / 4.37 |
| `V14_ENGINE` | Stress (SL slip 1.0đ) | 625 | 36.3% | -917.2đ | -1.47đ | 0.65 | 948đ | 10.6% (42) | 5.43 / 4.36 |

## 2. Chronological Monthly Walk-Forward OOS Summary (3M IS -> 1M OOS)

| Variant | Cost Profile | OOS Trades | OOS Win Rate | OOS Net PnL | OOS Expectancy | OOS PF | OOS Max DD | OOS Noise SL % |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `BASELINE_V11.2 (OOS)` | Base | 891 | 41.2% | -745.03đ | -0.84đ | 0.68 | 782đ | 13% |
| `V14_ENGINE (OOS)` | Base | 465 | 36.3% | -480.4đ | -1.03đ | 0.73 | 541.4đ | 10.5% |
| `V14_ENGINE (OOS)` | Stress (slSlip=1.0đ) | 464 | 36.4% | -657đ | -1.42đ | 0.66 | 709.4đ | 10.5% |

### Monthly OOS Breakdown (V14 Base Case)

| Window | OOS Month | Trades | Win Rate | Net PnL | Expectancy | PF | Noise SL |
|---|---|---:|---:|---:|---:|---:|---:|
| 2025-12..2026-02 -> 2026-03 | `2026-03` | 55 | 23.6% | -174.2đ | -3.17đ | 0.43 | 10 |
| 2026-01..2026-03 -> 2026-04 | `2026-04` | 53 | 35.8% | -37.3đ | -0.7đ | 0.83 | 4 |
| 2026-02..2026-04 -> 2026-05 | `2026-05` | 49 | 40.8% | -11.3đ | -0.23đ | 0.93 | 1 |
| 2026-03..2026-05 -> 2026-06 | `2026-06` | 46 | 37% | -46đ | -1đ | 0.71 | 1 |
| 2026-04..2026-06 -> 2026-07 | `2026-07` | 60 | 43.3% | -24.8đ | -0.41đ | 0.88 | 6 |
| 2026-05..2026-07 -> 2026-08 | `2026-08` | 56 | 41.1% | -30.6đ | -0.55đ | 0.83 | 1 |
| 2026-06..2026-08 -> 2026-09 | `2026-09` | 48 | 33.3% | -57.7đ | -1.2đ | 0.64 | 3 |
| 2026-07..2026-09 -> 2026-10 | `2026-10` | 49 | 32.7% | -73.8đ | -1.51đ | 0.57 | 0 |
| 2026-08..2026-10 -> 2026-11 | `2026-11` | 49 | 38.8% | -24.7đ | -0.5đ | 0.87 | 5 |

## 3. Empirical MAE Calibration Table (Data-Driven SL Ceilings per Regime)

Measures max adverse excursion before peak for entries achieving MFE >= +8.0đ within 60 minutes (same session):

| Regime | Right-Dir Samples (MFE >= +8đ/60m) | MAE P50 | MAE P75 | MAE P85 | MAE P90 | MAE P95 | Recommended SL (>= P85) |
|---|---:|---:|---:|---:|---:|---:|---:|
| `RANGE_LOW_LIQUIDITY` | 7 | 2.50đ | 3.35đ | 4.05đ | 4.80đ | 5.55đ | 4.60đ |
| `RANGE_NORMAL` | 101 | 2.00đ | 4.20đ | 5.80đ | 6.00đ | 6.90đ | 6.40đ |
| `VOLATILE_TWO_SIDED` | 51 | 1.50đ | 3.90đ | 5.65đ | 8.60đ | 10.50đ | 6.30đ |
| `TREND` | 34 | 1.05đ | 2.85đ | 3.72đ | 4.17đ | 4.67đ | 4.50đ |
| **ALL REGIMES** | **193** | **1.60đ** | **3.80đ** | **5.12đ** | **5.98đ** | **7.28đ** | **5.70đ** |

## 4. Go / No-Go KPI Gate Assessment (OOS Pure)

| KPI Metric | Observed OOS | Target (Go) | Status |
|---|---:|---:|:---:|
| Total OOS Trades | 465 | >= 120 | PASS |
| Profit Factor (Base) | 0.73 | >= 1.35 | NEEDS_CALIBRATION |
| Profit Factor (Stress slSlip=1.0) | 0.66 | >= 1.15 | NEEDS_CALIBRATION |
| Expectancy (Base) | -1.03pt | >= +1.2pt | NEEDS_CALIBRATION |
| Noise Stop-Out Ratio | 10.5% | <= 15% | PASS |
| Max Drawdown (Pts) | 541.4pt | <= 25pt | NEEDS_CALIBRATION |

> **Gate Verdict:** HOLD_IN_SHADOW — Continue calibration & 20-session Shadow Trading before enabling V14_EXECUTION_ENABLED.
