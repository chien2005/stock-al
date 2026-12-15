# V13 — GAP ANALYSIS & BASELINE AUDIT (PHASE 0)

- **Audit Date:** 2026-12-15 (Asia/Ho_Chi_Minh)
- **Baseline Commit:** `13734cc` (`main`, remote `origin -> https://github.com/chien2005/stock-al.git`)
- **Runtime:** Node.js 20 (`Dockerfile`: `node:20-alpine`), CommonJS JavaScript
- **Baseline Tests:** `npm run test:all` -> **PASS** (Stock Hunter P0–V5.0 suite + `verify_production.js` + `101/101` tests in `npm run test:v10`)
- **Active Champion Production Service:** `stock-al-2wki` (Render Web Service, `EXECUTION_MODE=DEMO`, `ENTRADE_DEMO_ENABLED=true`, 5 HĐ default, 3-tier TP1/TP2/TP3, 50% SL partial cut, external qty sync, Big Trend overnight runner). Legacy `vn-stock-bot-1` permanently retired.

---

## 1. Existing Architecture & Data Flow (Verified)

```text
VPS pslistmap (contractResolver.js) -> actual contract ID (e.g. 41I1GC000)
VPS getpsalldatalsnapshot (dataFetcher.js / snapshotAdapter.js) -> 4–5s polling snapshot (L1 + top-3 g1..g6 + g7 totals)
SSI Matched Flow (orderFlowTracker.js) -> 8s cached BU/SD + top-3 matched price clusters
VPS VN30 Index + Pillars (pillarMonitor.js) -> spot price, breadth, pillar contribution
Entrade Papertrade API (entradeClient.js) -> DEMO execution, deals, orders, balance (LIVE hard-blocked)

Decision / Execution Pipeline (Champion V11.2):
  volumeScalper.js (1M/5M bars + 4–5s fastTickCycle)
    -> tradeDecision.js + stopGeometry.js + dominanceClassifier.js
    -> AutonomousDayManager (src/entrade/autonomousDayManager.js)
       -> ExitArbiter + ProfitLockGuard
       -> OMS Stack (OrderCoordinator + PositionStore + FillLedger + RiskGate + BrokerReconciler)
       -> MarketKnowledgeBridge (V11.2 learning sink, non-blocking, V112_LEARNING_OVERLAY=false)
```

---

## 2. Real Data Source Capability Audit (Zero Fabrication)

| Source | Verified Endpoint / Module | Real Capabilities | Verified Limitations / Blockers |
|---|---|---|---|
| **VPS Futures Snapshot** | `src/derivatives/data/snapshotAdapter.js`, `src/derivatives/dataFetcher.js`, `src/derivatives/orderFlowTracker.js` | `lastPrice`, `lot` (cum vol), `lastVolume`, `high/low/r`, top-3 bid `g1..g3`, top-3 ask `g4..g6`, total book `g7` (`totalBid\|totalAsk`) | Polling 4–5s; **no ms `exchangeTs`** (`null`); **no sequence number**; **no order IDs / add-cancel events**; intermediate intra-poll sweeps can be missed (`SAMPLED_SNAPSHOT_LIMITATION`) |
| **VPS Contract Map** | `src/derivatives/data/contractResolver.js` | Dynamic `VN30F1M` / `VN30F2M` -> actual HNX contract code (`41I1...`) + `matureDate` | Cached 1h; returns `CONTRACT_UNRESOLVED` on network failure (fail-closed) |
| **SSI Matched Flow** | `src/derivatives/orderFlowTracker.js` | Aggregate active Buy (`BU`) / Sell (`SD`), `%`, delta between polls, top-3 matched price clusters | Polling aggregate (8s cache); **not** raw tick-by-tick trade stream; timestamps cannot be merged directly with VPS without alignment (`TC24`/`TC71`) |
| **VN30 Spot & Pillars** | `src/derivatives/data/snapshotAdapter.js` (`getlistindexdetail/11`), `src/derivatives/pillarMonitor.js` | VN30 index level, volume, pillar prices/changes | Polling snapshot; asynchronous vs F1M snapshot (must pair within `maxBasisDiffMs` via `computeSynchronizedBasis`) |
| **OI & Foreign Flow** | `src/derivatives/oiTracker.js`, `src/derivatives/oiEstimator.js` | Delayed/EOD OI and foreign net flow | Publication lag exists; **must enforce `availableTs`** in replay (`TC68`) to prevent EOD look-ahead leakage |
| **Entrade Papertrade OMS** | `src/entrade/entradeClient.js`, `src/entrade/oms/*` | Authenticated DEMO orders/deals/balance, single-flight 401 auto-relogin, strict TLS, LIVE hard-blocked | DEMO papertrade only; queue position for LO not exposed |
| **HNX MDDS / SSI FastConnect / FiinGroup** | *None* | *Not connected* | **BLOCKED (No licensed credentials/entitlement)**. Adapter interfaces & clearly labeled synthetic fixtures only until licensed feeds are provided |

---

## 3. Requirement-to-Codebase Gap Matrix

| V13 Area | Existing Module(s) | Evidence (File / Line / Test) | Status | Gap & Plan | Priority |
|---|---|---|---|---|---|
| **Sec 3.2 Canonical `MarketEvent` Contract** | `marketDataService.js` (`L27-106`), `snapshotAdapter.js` | `v11DataGateAndTransport.test.js` (`D01–D09`) | **PARTIAL** | Existing envelope lacks unified `availableTs`, `processedTs`, `instrumentId` strict separation for multi-event types (`TRADE`, `BOOK_SNAPSHOT`, `BOOK_DELTA`, `INDEX`, `OI`, `STATUS`, `NEWS`), source capability metadata, and cross-provider dedup | **P0 (Phase 1)** |
| **Sec 3.3 Data Quality Engine** | `dataQualityGate.js` (`L12-276`) | `D01–D08`, `F09` PASS | **PARTIAL** | Has stale/future/out-of-order/bar-finality/basis-sync; **missing** sequence gap tracking + book resync state (`TC72`), crossed-book validation, per-source dedup (`TC26`), cross-provider double-count guard (`TC71`) | **P0 (Phase 1)** |
| **Sec 3.3 Append-Only Microstructure Recorder** | `eventJournal.js` (`L33-89`) | Logs OMS/replay events only | **MISSING** | No append-only daily `MarketEvent` recorder storing raw + normalized VPS book (`g1..g7`) + SSI flow + VN30 spot + checkpoints + retention pruning (`V13_RECORD_ONLY`) | **P0 (Phase 1)** |
| **Sec 12 Event Replay Skeleton** | `replayService.js` (`L16-125`), `scripts/backtest_vn30f.js` | Bar-only replay | **PARTIAL** | Bar-only replay cannot enforce `availableTs` causality on mixed event streams, `TC66` same-prefix determinism, `TC67` intrabar barrier tie/unknown, `TC68` OI lag, or `TC80` zero-live-call shadow isolation | **P0 (Phase 1)** |
| **Sec 4 Microstructure Sensors (D01–D12)** | `orderFlowTracker.js`, `tapeAccelerationEngine.js`, `basisVelocityEngine.js`, `effortResultEngine.js`, `pressureEngine.js` | `orderFlowAndTls.test.js`, `phaseA/B/C/D.test.js` | **PARTIAL** | Sensors exist separately; missing unified causal multi-window feature store (`1/5/15/30/60s`, time-of-day baselines), non-intent withdrawal candidate flag (`TC16/17`), liquidity vacuum (`TC21`), and absorption candidate (`TC18/19`) | **P1 (Phase 2)** |
| **Sec 5 Predictive Liquidity Radar & Dynamic Zones** | `zoneEngine.js`, `fibonacciLiquidityEngine.js`, `marketStructure.js`, `preMoveDetector.js` | `phaseB/C.test.js` | **PARTIAL** | Missing strict causal `availableAt` swing/zone registry (`TC69`), BEFORE/DURING/AFTER sweep hazard state machine, and independent `TrapVetoEngine` with shadow ledger | **P1 (Phase 3)** |
| **Sec 6 Regime & Transition Engine** | `marketEnvironmentEngine.js` (`L68-333`), `marketRegimeEngine.js`, `behaviorEpisodeTracker.js` | `v112LearningAndPlaybook.test.js` | **PARTIAL** | Built in V11.2 but **not wired** into `volumeScalper.js`; missing transition probabilities, R01–R16 mapping, and ADWIN/Page-Hinkley concept drift detector | **P1 (Phase 4)** |
| **Sec 7 Price Path Engine (First-Passage)** | `forecastEngine.js`, `pathBuilder.js`, `reachabilityEngine.js`, `outcomeEvaluator.js` | `phaseC/D.test.js` | **PARTIAL** | Forecasts directional zones, not calibrated multi-horizon first-passage barrier probabilities (`upper / lower / neither`) with Brier/LogLoss tracking | **P1/P2 (Phase 4)** |
| **Sec 8–9 Decision Council, Risk Commander, OMS** | `strategySelector.js`, `riskGate.js`, `orderCoordinator.js`, `positionStore.js`, `exitArbiter.js`, `autonomousDayManager.js` | `O01–O15`, `S01–S11`, `entradeDemo.test.js` (**101/101 PASS**) | **IMPLEMENTED (Champion)** | Keep Champion OMS/Risk untouched until V13 shadow passes release gates; add shadow DecisionCouncil + PositionThesisMonitor in Phase 5 | **P1 (Phase 5)** |
| **Sec 11 Self-Learning, Counterfactual, Champion/Challenger** | `experienceLedger.js`, `knowledgeStore.js`, `modelRegistry.js`, `marketKnowledgeBridge.js` | `v112LearningAndPlaybook.test.js` | **PARTIAL** | `V112_LEARNING_OVERLAY=false`; missing counterfactual engine (including vetoed & missed setups), walk-forward Champion/Challenger gate, and Model Auditor leakage checks | **P2 (Phase 7)** |
| **Sec 3.1 Licensed L2/L3 Tick & Historical Orderbook Data** | *None* | N/A | **BLOCKED** | Requires licensed HNX/SSI FastConnect/FiinGroup feed or prospective Phase 1 live recording (`V13_RECORD_ONLY=true`) | **BLOCKED (External)** |

---

## 4. Risks & Safeguards Preserved

1. **Zero Champion Regression:** All V13 flags (`V13_RECORD_ONLY`, `V13_RADAR_SHADOW`, `V13_REGIME_SHADOW`, `V13_PRICE_PATH_SHADOW`, `V13_LEARNING_OFFLINE`, `V13_EXECUTION_ENABLED`) default to `false`. Production Entrade Demo OMS (`stock-al-2wki`) behavior is 100% unchanged.
2. **No Secret Leakage:** `redactValue()` strips tokens/passwords/API keys before any JSONL write.
3. **No Fabricated Performance:** Synthetic fixtures are tagged `synthetic: true` and never reported as live VN30F1M backtest profitability.
