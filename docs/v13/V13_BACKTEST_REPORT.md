# V13 + V13.1 — BACKTEST & VALIDATION REPORT (HONEST BASELINE)

- **Date:** 2026-12-15 (Asia/Ho_Chi_Minh)
- **Economic Validation Status:** **`BLOCKED — PROSPECTIVE MICROSTRUCTURE DATA COLLECTION REQUIRED`**
- **Engine / Code Validation Status:** **`PASS` (Deterministic synthetic fixtures verified; zero fabricated live profitability claims)**

---

## 1. Dataset Coverage & Limitations (Honest Audit per V13 Section 12 & V13.1 Section 9)

1. **Historical L2/L3 Tick & Orderbook Archive:** Not licensed (HNX MDDS / SSI FastConnect / FiinGroup credentials unavailable). Historical OHLC 1M/5M bars alone cannot validate queue position, orderbook withdrawals, or intrabar first-passage barrier ordering (`TC67`).
2. **Prospective Real Recording Ready:** Phase 1 `MicrostructureRecorder` (`V13_RECORD_ONLY=true`) is built, tested, and ready to capture real authorized VPS `g1..g7` + SSI `BU/SD` + VN30 Spot + OI snapshots going forward.
3. **Synthetic Fixture Lab Verified:** All Walk-Forward Purged Splits (`generatePurgedWalkForwardSplits`), Blocked Bootstrap 95% CIs (`blockedBootstrapCI`), Stressed Slippage `1.0x / 1.5x / 2.0x` Portfolio Evaluator (`evaluateSimulatedPortfolio`), Risk-Coverage Comparator (`compareRiskCoverageConfigs`), Counterfactual Engine (`TC55–TC58`, `TC97`), and Champion/Challenger Release Gate (`TC59–TC65`, `TC91–TC92`, `TC100`) are verified deterministically via `tests/derivatives-alert/unit/v13Phase6To8LearningAndShadow.test.js`.

---

## 2. Release Gate Verdict

- **Production Execution Permission (`V13_EXECUTION_ENABLED`):** **`FALSE` (RETAIN CHAMPION V11.2)**
- **Next Validation Milestone:** Enable `V13_RECORD_ONLY=true` (and optional shadow observation) on `stock-al-2wki` across at least 20+ live trading sessions covering Sideway, Two-Way Sweep, Expiry Week, and Trend regimes, then run `walkForwardEngine.js` out-of-sample on the recorded dataset before considering any Phase 9 controlled pilot.
