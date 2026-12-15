# V13 — IMPLEMENTATION PLAN & ACCEPTANCE GATES

- **Baseline Commit:** `13734cc` (`main`)
- **Strategy:** Incremental, PR-sized phases, **feature-flagged OFF by default** for any decision/execution impact, preserving Champion V11.2 OMS & Risk boundaries at every step.

---

## 1. Feature Flags (All Default `false`)

| Env Var | Default | Scope | Safety Guarantee |
|---|---|---|---|
| `V13_RECORD_ONLY` | `false` | Phase 1: Append-only `MarketEvent` JSONL capture of live VPS/SSI/VN30/OI snapshots | Read-only observer; never alters trades or blocks tick loop |
| `V13_RADAR_SHADOW` | `false` | Phase 3: Shadow Liquidity Map, Sweep Hazard & Trap Veto logging | Shadow ledger only; zero order impact |
| `V13_REGIME_SHADOW` | `false` | Phase 4: Shadow Regime Transition & Concept Drift logging | Shadow ledger only |
| `V13_PRICE_PATH_SHADOW` | `false` | Phase 4: Shadow First-Passage Barrier forecasts | Shadow ledger only |
| `V13_LEARNING_OFFLINE` | `false` | Phase 7: Offline Experience / Counterfactual / Champion-Challenger evaluation | Offline only; cannot mutate production weights or risk limits |
| `V13_EXECUTION_ENABLED` | `false` | Phase 9: Controlled pilot execution | Hard-locked `false` until explicit owner sign-off after Phase 6–8 gates |

---

## 2. Phased Delivery Plan

### Phase 0 — Repository & Data Source Audit *(COMPLETE)*
- Deliverables: `V13_GAP_ANALYSIS.md`, `V13_IMPLEMENTATION_PLAN.md`, `V13_DATA_CONTRACT.md`, `V13_TEST_MATRIX.md`.
- Exit Gate: Baseline commit recorded, all 101 existing tests green, real source limitations & external blockers documented honestly.

### Phase 1 — Data Hub, Quality Engine, Append-Only Recorder & Replay Skeleton *(IN PROGRESS NOW)*
- Reuse existing `src/derivatives/data/dataQualityGate.js`, `contractResolver.js`, `services/eventJournal.js`.
- New isolated modules:
  - `src/derivatives/data/v13MarketDataHub.js`: Canonical `MarketEvent` normalizer, source capability registry, per-feed dedup (`TC26`), out-of-order handling (`TC27`), stale quote check (`TC28`), crossed-book check, sequence gap + resync invalidation (`TC72`), cross-provider no-double-count separation (`TC24`, `TC71`), rollover/symbol mismatch guard (`TC73`).
  - `src/derivatives/data/microstructureRecorder.js`: Append-only daily JSONL writer (`data/v13_events/YYYY-MM-DD.jsonl`) with raw + normalized preservation, secret redaction, checkpoint snapshots, bounded file retention, and zero hot-path blocking.
  - `src/derivatives/backtest/v13ReplayEngine.js`: Causal `availableTs`-ordered event replay engine supporting `TC66` (identical prefix determinism), `TC67` (OHLC intrabar barrier ambiguity -> `UNKNOWN`), `TC68` (late OI publication lag), `TC70` (snapshot sampling limitation flag), and `TC80` (shadow adapter spy verifying zero live order calls).
- Safe observer hook in `volumeScalper.js` gated behind `V13_RECORD_ONLY=true`.
- Exit Gate: Full automated test suite (`tests/derivatives-alert/unit/v13Phase1Foundation.test.js`) + all existing 101 tests PASS, `V13_IMPLEMENTATION_REPORT.md` and `V13_OPERATIONS_RUNBOOK.md` published.

### Phase 2 — Microstructure Intelligence Sensors (D01–D12)
- Build causal multi-window (`1/5/15/30/60s`, `3/5/15m`) feature calculators reusing `orderFlowTracker.js`, `basisVelocityEngine.js`, `pillarMonitor.js`, `effortResultEngine.js`.
- Strict epistemic labeling: `WITHDRAWAL_CANDIDATE` (never "proven spoofing"), `ABSORPTION_CANDIDATE`, `UNKNOWN_AGGRESSOR` (`TC16–TC25`).

### Phase 3 — Predictive Liquidity Radar, Dynamic Causal Zones & Independent Trap Veto
- Causal `availableAt` zone registry (`TC69` anti-look-ahead), BEFORE/DURING/AFTER sweep state machine, shadow `TrapVetoEngine` logging accepted & vetoed candidates (`TC01–TC05`, `TC63`).

### Phase 4 — Regime Transition Engine, Drift Detection & First-Passage Price Path
- Wire `MarketEnvironmentEngine` + R01–R16 probabilities + hysteresis + ADWIN/Page-Hinkley drift detector + calibrated first-passage barrier model (`upper / lower / neither`) evaluated with Brier/LogLoss.

### Phase 5 — Shadow Decision Council, Position Thesis Monitor & Morning/Intraday Replan
- Integrate immutable `decisionId` ledger, Risk Commander sizing (`floor(availableRiskBudget / stressedLossPerContract)`, `TC77`), and thesis monitor without altering Champion production OMS.

### Phase 6 — Full Replay Lab, Walk-Forward Validation & 80-Case QA Matrix
- Stress testing (slippage ×1.5/×2, gaps, partial fills, disconnects), ablation study, blocked bootstrap CIs, `V13_BACKTEST_REPORT.md`.

### Phase 7–9 — Offline Learning / Counterfactuals, Live Shadow & Optional Controlled Pilot
- Offline counterfactual engine (evaluating winners, losers, vetoes, missed trends), Champion vs Challenger validation gate, live shadow forward-only monitoring, and owner-approved controlled pilot only if all gates pass.
