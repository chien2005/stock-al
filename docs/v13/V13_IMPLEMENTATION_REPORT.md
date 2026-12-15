# V13 + V13.1 — IMPLEMENTATION REPORT (PHASE 0–8 COMPLETE, SHADOW-ONLY)

- **Date:** 2026-12-15 (Asia/Ho_Chi_Minh)
- **Baseline Commit:** `13734cc` (`main`)
- **Status:**
  - **Phase 0 (Repo/Data Audit & Contracts):** `DONE`
  - **Phase 1 (Data Hub, Quality Engine, Event Recorder & Replay Skeleton):** `DONE`
  - **Phase 2 (Microstructure Intelligence Sensors D01–D12 & Expiry/Rollover Transition Engine):** `DONE`
  - **Phase 3 (Dynamic Causal Zone Map, Predictive Liquidity Radar & Independent Trap Veto Engine):** `DONE`
  - **Phase 4 (Regime & Transition Engine R01–R16, Concept Drift Detector & First-Passage Price Path):** `DONE`
  - **Phase 5 + V13.1 (Multi-Playbook OR Decision Council, 4-Class Filter Separation, Dynamic Sizing, Position Thesis Monitor & Opportunity Funnel):** `DONE`
  - **Phase 6 (Purged Walk-Forward Validation, Blocked Bootstrap CI & Risk-Coverage Lab):** `DONE` (Engine verified on synthetic fixtures; live economic backtest `BLOCKED` pending prospective dataset)
  - **Phase 7 (Causal Counterfactual Engine, Champion/Challenger Release Gate & Untrusted LLM Guard):** `DONE`
  - **Phase 8 (Unified `V13ShadowOrchestrator` & Feed-Loss Protection):** `DONE` (default OFF via feature flags; Champion V11.2 untouched)
  - **Phase 9 (Controlled Live Pilot):** `NOT STARTED` (requires 20+ prospective recorded sessions, out-of-sample walk-forward pass, and explicit owner approval)
  - **Licensed L2/L3 Tick & Historical Orderbook Feeds (HNX MDDS / SSI FastConnect / FiinGroup):** `BLOCKED` (no licensed credentials; prospective authorized VPS/SSI recording ready via `V13_RECORD_ONLY=true`)

---

## 1. Files Created / Modified

### Documentation Deliverables (`docs/v13/`)
- `docs/v13/V13_GAP_ANALYSIS.md` — Full repository, data source capability, and V13 gap matrix.
- `docs/v13/V13_IMPLEMENTATION_PLAN.md` — Feature flag registry and phased acceptance roadmap.
- `docs/v13/V13_DATA_CONTRACT.md` — Canonical `v13.0` `MarketEvent` schema, `availableTs` causality, source field mappings, and storage caps.
- `docs/v13/V13_TEST_MATRIX.md` — Full 80-test-ID (`TC01–TC80`) traceability matrix.
- `docs/v13/V13_IMPLEMENTATION_REPORT.md` — This report.
- `docs/v13/V13_OPERATIONS_RUNBOOK.md` — Monitoring, incident handling, reconciliation, and rollback runbook.

### Phase 1 Code Modules
- `src/entrade/entradeConfig.js` — Added V13 feature flags (`V13_RECORD_ONLY`, `V13_RADAR_SHADOW`, `V13_REGIME_SHADOW`, `V13_PRICE_PATH_SHADOW`, `V13_LEARNING_OFFLINE`, `V13_EXECUTION_ENABLED`), **all default `false`**.
- `src/derivatives/data/v13MarketDataHub.js` — Canonical `v13.0` `MarketEvent` normalizer, source capability registry, per-feed dedup (`TC26`), out-of-order rejection (`TC27`), stale quote check (`TC28`), crossed-book validation, sequence gap + snapshot resync tracking (`TC72`), cross-provider non-double-count comparison (`TC24`, `TC71`), contract symbol verification (`TC73`), and honest aggressor/sampling flags (`TC25`, `TC70`).
- `src/derivatives/data/microstructureRecorder.js` — Append-only daily NDJSON event recorder (`data/v13_events/YYYY-MM-DD.jsonl`) with secret redaction, checkpoint snapshots, 25 MB/day cap, and 60-day retention pruning.
- `src/derivatives/backtest/v13ReplayEngine.js` — Causal `availableTs`-ordered event replay engine with prefix determinism (`TC66`), OHLC dual-barrier tie ambiguity (`TC67`), delayed EOD OI lag enforcement (`TC68`), and shadow-mode zero-live-broker guard (`TC80`).
- `src/derivatives/volumeScalper.js` — Added isolated, error-wrapped, default-OFF `V13_RECORD_ONLY` snapshot observer hook in `fastTickCycle()`.

### Phase 2 Code Modules
- `src/derivatives/intelligence/expiryRolloverEngine.js` — D11 Expiry & Rollover Transition Engine (`NORMAL` -> `PRE_EXPIRY` -> `EXPIRY_DAY` -> `POST_EXPIRY_ROLLOVER`), verified `matureDate` / 3rd-Thursday calculation, F2/F1 liquidity migration & calendar spread, session micro-phases (`PRE_OPEN_FUTURES`, `LUNCH_REOPEN_WARMUP`, `ATC_AUCTION`), open-F1 pinning vs new-entry F2 rollover routing (`TC36`, `TC37`, `TC40`, `TC41`, `F09`).
- `src/derivatives/intelligence/microstructureEngine.js` — Unified causal multi-window (`5s/15s/60s/300s`) D01–D12 microstructure engine reusing `BasisVelocityEngine` and `EffortResultEngine`: OFI (Cont/Kukanov/Stoikov), CVD & divergence (`TC22`), Liquidity Vacuum (`TC21`), Absorption Candidate (`TC18`, `TC19`), Quote Withdrawal/Replenishment Candidates (`TC16`, `TC17`, `TC20`, `intentInferred: false`), VN30 Breadth & Pillar Concentration (`TC30`, `TC31`), time-of-day volume baseline (`TC35`), and automatic buffer flush on contract rollover (`TC41`).
- `src/entrade/autonomousDayManager.js` — Added **Expiry-Day Hard Guard** (`EXPIRY_DAY_NO_OVERNIGHT_HOLD` prevents Big Trend overnight hold from dragging expiring F1M into settlement) and `08:59` `resolveActiveContracts(true)` refresh so post-expiry rollover morning picks up the new front-month F1M contract cleanly.

### Phase 3 Code Modules
- `src/derivatives/intelligence/dynamicLiquidityMap.js` — Causal dynamic liquidity zone map (`PDH/PDL`, session H/L, VWAP, `EQH/EQL` clusters, and strictly right-bar-confirmed swing pivots enforcing `availableAt = bar[i + rightBars].closeTs` — `TC69`).
- `src/derivatives/intelligence/predictiveLiquidityRadar.js` — `Observe -> Approach -> Breach -> (Reclaim | Acceptance)` state machine with BEFORE-sweep hazard lead-time tracking, Bull/Bear Trap (`TC01`, `TC02`), Two-Way Sweep (`TC03`, `TC04`), Repeated Whipsaw defense (`TC05`), genuine Breakout Acceptance (`TC06`), and explicitly uncalibrated `HEURISTIC_SCORE` labels (`calibratedProbability: null`).
- `src/derivatives/decision/trapVetoEngine.js` — Independent contrary-evidence challenger blocking sweep-chase, thin liquidity vacuum chases, repeated whipsaw chases, and low-edge mid-range chop (`TC14`), while strictly refusing automatic reversals from single signals (`TC23`, `TC33`, `TC34`) and logging every accepted & vetoed decision (`TC63`).

### Phase 4 Code Modules
- `src/derivatives/intelligence/conceptDriftDetector.js` — Causal one-sided Page-Hinkley + rolling net-expectancy drift monitor (`TC57`), emitting alerts without auto-mutating production weights.
- `src/derivatives/intelligence/regimeTransitionEngine.js` — Multi-dimensional `R01–R16` state engine with normalized primary probabilities summing to `1.0`, separate overlapping context flags (`R11–R15`), transition hysteresis, fast safety overrides for news shock (`TC42`) and unseen/low-confidence data (`TC15`), and Range-to-Trend / Momentum-Loss tracking (`TC07–TC09`).
- `src/derivatives/intelligence/pricePathEngine.js` — Horizon-separated first-passage barrier forecast engine (`upper / lower / neither`) with frozen immutable ledger snapshots (`TC32`), explicit `HEURISTIC_UNCALIBRATED` status, and out-of-sample batch evaluator (`Brier Score`, `Log Loss`, `First-Hit Accuracy`, `Base Rate`, `Abstention` & `Ambiguous Tie` tracking).

### Phase 5 + V13.1 Code Modules
- `src/derivatives/decision/opportunityFunnel.js` — Episode-deduplicated opportunity funnel (`TC96`), single-blocker / global-AND overfilter detection (`TC81`), and multi-session coverage/inactivity diagnostics (`TC87`, `TC88`, `TC89`, excluding holidays/outages, never forcing trades or auto-loosening thresholds).
- `src/derivatives/decision/v13DecisionCouncil.js` — 4-Class Filter Separation (Global Hard Safety -> Playbook Eligibility -> Grouped Independent Soft Scoring -> Uncertainty/Optional Fallback), Multi-Playbook OR parallel candidate generator (`SWEEP_RECLAIM`, `FAILED_BREAKOUT`, `RANGE_REVERSION`, `TREND_PULLBACK`, `BREAKOUT_CONTINUATION`), `S/A/B/C/D/F` Net-EV grading (`TC90`, `TC93`), and conservative dynamic risk sizing `qty = floor(availableRiskBudget / stressedLossPerContract)` (`TC38`, `TC77`, `TC82–TC86`, `TC94`, `TC95`).
- `src/derivatives/execution/positionThesisMonitor.js` — Continuous position thesis integrity monitor distinguishing structural thesis invalidation (`TC44` -> `PROPOSE_EARLY_EXIT`) and profitable momentum fade (`TC45` -> `PROPOSE_REDUCE` / `PROPOSE_TIGHTEN_STOP`) from normal adverse noise (`HOLD`, never widening stops).

### Phase 6–8 Code Modules
- `src/derivatives/backtest/walkForwardEngine.js` — Chronological purged/embargoed walk-forward splits, time-aware Blocked Bootstrap 95% CI, stressed slippage (`1.0x/1.5x/2.0x`) portfolio evaluator, and Risk-Coverage comparator across `STRICT / BALANCED / EXPLORATORY / FLAT`.
- `src/derivatives/learning/counterfactualEngine.js` — 8-way outcome-vs-quality taxonomy separating `LUCKY_WINNER` (`TC55`), losing-streak defense (`TC56`), protected rare-regime memory (`TC58`), and causal counterfactual scoring of vetoed setups without hindsight promotion (`TC97`).
- `src/derivatives/learning/championChallenger.js` — Independent Release Auditor enforcing `TC59/TC78` (untrusted LLM instruction stripping), `TC60` (shadow failure rejection), `TC61` (scope-limited regime approval), `TC64` (drawdown gate), `TC65` (forbids self-approval of higher risk limits), `TC79` (instant Champion rollback on Challenger crash), `TC91–TC92` (rejects starved WR90 & risk-degrading overtrading), and `TC100` (in-sample-only overfit rejection).
- `src/derivatives/v13ShadowOrchestrator.js` — End-to-end shadow pipeline connecting Phases 1–7 with `TC76` (`FEED_LOSS_PROTECTIVE_MODE`) and `TC80` (guaranteed zero live broker calls).
- `docs/v13/V13_BACKTEST_REPORT.md` — Honest dataset limitation & prospective collection status report.

### Automated Tests
- `tests/derivatives-alert/unit/v13Phase1Foundation.test.js` — 6 test groups (`TC24–TC28`, `TC62`, `TC66–TC68`, `TC70–TC73`, `TC80`, `MicrostructureRecorder`).
- `tests/derivatives-alert/unit/v13Phase2SensorsAndExpiry.test.js` — 5 test groups (`TC16–TC22`, `TC29–TC31`, `TC35–TC37`, `TC40–TC41`, Expiry-Day EOD guard, latency benchmark).
- `tests/derivatives-alert/unit/v13Phase3RadarAndVeto.test.js` — 4 test groups (`TC01–TC06`, `TC14`, `TC23`, `TC33–TC34`, `TC63`, `TC69`).
- `tests/derivatives-alert/unit/v13Phase4RegimeAndPath.test.js` — 3 test groups (`TC07–TC09`, `TC15`, `TC32`, `TC42`, `TC57`, First-Passage Brier/LogLoss calibration evaluator).
- `tests/derivatives-alert/unit/v13Phase5CouncilAndFunnel.test.js` — 4 test groups (`TC38`, `TC44–TC45`, `TC77`, `TC81–TC90`, `TC93–TC96`).
- `tests/derivatives-alert/unit/v13Phase6To8LearningAndShadow.test.js` — 4 test groups (`TC55–TC56`, `TC58–TC61`, `TC64–TC65`, `TC76`, `TC78–TC79`, `TC91–TC92`, `TC97`, `TC100`, Walk-Forward splits, Blocked Bootstrap CI & Shadow Orchestrator).

---

## 2. Test Commands & Verified Output

- Command: `npm run build && npm run test:all`
- Result: **EXIT CODE 0 (100% PASS)**
  - `scripts/test_stock_hunter.js`: PASS (including T+ universe/watchlist checks `TC98`, `TC99`)
  - `scripts/verify_production.js`: PASS
  - `npm run test:v10`: **127/127 PASS, 0 FAIL**

---

## 3. Known Limitations & Blockers

1. **No Licensed L2/L3 Tick Stream:** Current production feeds (VPS polling snapshot every 4–5s, SSI aggregate flow cached 8s) lack millisecond `exchangeTs`, sequence numbers, and order-level add/cancel IDs. All polling events are explicitly labeled `ESTIMATED_EXCHANGE_TS` + `SAMPLED_SNAPSHOT_LIMITATION`.
2. **Render Ephemeral Disk:** On Render Free Tier, `data/v13_events/*.jsonl` is stored on container disk (reset on redeploy unless backed up or attached to persistent storage). Prospective capture is ready immediately when `V13_RECORD_ONLY=true` is enabled, and can be paired with periodic S3/Drive/Git export in a subsequent step if long-term multi-week storage on Render Free is needed.
3. **Zero Profitability / Backtest Claims:** No V13 predictive model or strategy is released yet; Phase 1 fixtures are explicitly labeled `SYNTHETIC_FIXTURE`.

---

## 4. Rollback Procedure

- **Immediate Runtime Rollback (0 code change):** Ensure `V13_RECORD_ONLY` (and all `V13_*` env vars) are unset or `false`. Champion V11.2 runs identically to commit `13734cc`.
- **Git Rollback:** `git revert <phase1-commit-sha>` cleanly reverts all Phase 1 additions with zero impact on Champion OMS/Risk/Entrade code.
