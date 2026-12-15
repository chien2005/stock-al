# V13 — MASTER QA TEST MATRIX (80 CASES: TC01–TC80)

Status legend:
- `PASS (EXISTING)` — Verified by existing `npm run test:all` suite
- `PASS (V13-P1)` — Verified by new Phase 1 suite (`tests/derivatives-alert/unit/v13Phase1Foundation.test.js`)
- `PLANNED (P2–P7)` — Scheduled for corresponding V13 phase (not yet implemented)

---

## A. Market Behavior (TC01–TC15)
| ID | Scenario | Target Phase | Current Status | Evidence / Test File |
|---|---|---|---|---|
| TC01 | Upper breach then reversal (bull trap) | Phase 3 | `PASS (V13-P3)` | `v13Phase3RadarAndVeto.test.js` (with BEFORE lead time) |
| TC02 | Lower breach then reclaim (bear trap) | Phase 3 | `PASS (V13-P3)` | `v13Phase3RadarAndVeto.test.js` |
| TC03 | Upper then lower sweep (2-way) | Phase 3 | `PASS (V13-P3)` | `v13Phase3RadarAndVeto.test.js` |
| TC04 | Lower then upper sweep | Phase 3 | `PASS (V13-P3)` | `v13Phase3RadarAndVeto.test.js` |
| TC05 | Repeated two-way whipsaw | Phase 3 | `PASS (V13-P3)` | `v13Phase3RadarAndVeto.test.js` |
| TC06 | Real breakout after fake breaks | Phase 3/4 | `PASS (V13-P3)` | `v13Phase3RadarAndVeto.test.js` (`ACCEPTANCE`) |
| TC07 | Range -> big long trend | Phase 4 | `PASS (V13-P4)` | `v13Phase4RegimeAndPath.test.js` (`R01_BIG_TREND_LONG`) |
| TC08 | Range -> big short trend | Phase 4 | `PASS (V13-P4)` | `v13Phase4RegimeAndPath.test.js` (`R02_BIG_TREND_SHORT`) |
| TC09 | Uptrend loses progress | Phase 4 | `PASS (V13-P4)` | `v13Phase4RegimeAndPath.test.js` (`R10_DISTRIBUTION_CANDIDATE`) |
| TC10 | Downtrend with sell absorption | Phase 2/3 | `PLANNED (P2)` | — |
| TC11 | False M1/M5 wick | Phase 2 | `PASS (EXISTING)` | `v11GeometryAndArbiter.test.js` (`S04`, `S07`) |
| TC12 | Breakout on thin liquidity | Phase 2/3 | `PLANNED (P2)` | — |
| TC13 | High-volume breakout vs exhaustion | Phase 2 | `PLANNED (P2)` | — |
| TC14 | Noisy mid-range -> WAIT | Phase 3/5 | `PASS (V13-P3)` | `v13Phase3RadarAndVeto.test.js` |
| TC15 | Unseen pattern -> Unknown/abstain | Phase 4 | `PASS (V13-P4)` | `v13Phase4RegimeAndPath.test.js` (`R16_UNKNOWN_DANGER_CHOP`) |

## B. Order Flow & Liquidity (TC16–TC28)
| ID | Scenario | Target Phase | Current Status | Evidence / Test File |
|---|---|---|---|---|
| TC16 | Large bid disappears -> withdrawal flag only | Phase 2 | `PASS (V13-P2)` | `v13Phase2SensorsAndExpiry.test.js` (`intentInferred: false`) |
| TC17 | Large ask disappears -> withdrawal flag only | Phase 2 | `PASS (V13-P2)` | `v13Phase2SensorsAndExpiry.test.js` (`intentInferred: false`) |
| TC18 | Buy aggression, price stalls -> absorption candidate | Phase 2 | `PASS (V13-P2)` | `v13Phase2SensorsAndExpiry.test.js` (`isHypothesisOnly: true`) |
| TC19 | Sell aggression, price stalls -> absorption candidate | Phase 2 | `PASS (V13-P2)` | `v13Phase2SensorsAndExpiry.test.js` |
| TC20 | Depth replenished after fills (with limitation label) | Phase 2 | `PASS (V13-P2)` | `v13Phase2SensorsAndExpiry.test.js` |
| TC21 | Fast price, small volume -> liquidity vacuum | Phase 2 | `PASS (V13-P2)` | `v13Phase2SensorsAndExpiry.test.js` |
| TC22 | CVD divergence -> raise uncertainty | Phase 2 | `PASS (V13-P2)` | `v13Phase2SensorsAndExpiry.test.js` |
| TC23 | Divergence but trend continues -> no auto reversal | Phase 3 | `PASS (V13-P3)` | `v13Phase3RadarAndVeto.test.js` (`forcedReversal: false`) |
| TC24 | Providers disagree -> alignment & quality gate | Phase 1 | `PASS (V13-P1)` | `v13Phase1Foundation.test.js` + `v11DataGateAndTransport.test.js` (`N02`) |
| TC25 | Aggressor side missing -> UNKNOWN, no fake BU/SD | Phase 1 | `PASS (V13-P1)` | `v13Phase1Foundation.test.js` |
| TC26 | Duplicate tick -> dedup, exact volume | Phase 1 | `PASS (V13-P1)` | `v13Phase1Foundation.test.js` + `D05` |
| TC27 | Out-of-order tick -> deterministic handling & audit | Phase 1 | `PASS (V13-P1)` | `v13Phase1Foundation.test.js` + `D02` |
| TC28 | Stale quote -> veto dependent new entry | Phase 1 | `PASS (V13-P1)` | `v13Phase1Foundation.test.js` + `D01` |

## C. VN30F1M Specifics (TC29–TC42)
| ID | Scenario | Target Phase | Current Status | Evidence / Test File |
|---|---|---|---|---|
| TC29 | F1 rises, spot flat -> lead-lag/basis evaluation | Phase 2 | `PASS (V13-P2)` | `v13Phase2SensorsAndExpiry.test.js` + `D07` |
| TC30 | Few pillars rise, breadth weak -> concentration flag | Phase 2 | `PASS (V13-P2)` | `v13Phase2SensorsAndExpiry.test.js` |
| TC31 | Broad spot agreement -> update evidence | Phase 2 | `PASS (V13-P2)` | `v13Phase2SensorsAndExpiry.test.js` |
| TC32 | Pillar suddenly reverses -> refresh forecast | Phase 4 | `PASS (V13-P4)` | `v13Phase4RegimeAndPath.test.js` (immutable ledger refresh) |
| TC33 | Large positive basis -> no unconditional Short | Phase 3 | `PASS (V13-P3)` | `v13Phase3RadarAndVeto.test.js` |
| TC34 | Large negative basis -> no unconditional Long | Phase 3 | `PASS (V13-P3)` | `v13Phase3RadarAndVeto.test.js` |
| TC35 | Low liquidity vs time-of-day baseline | Phase 2 | `PASS (V13-P2)` | `v13Phase2SensorsAndExpiry.test.js` |
| TC36 | Futures before spot opens (08:45–09:00) | Phase 2/5 | `PASS (V13-P2)` | `v13Phase2SensorsAndExpiry.test.js` (`PRE_OPEN_FUTURES`) |
| TC37 | Lunch reopen volatility (13:00 warmup) | Phase 2/5 | `PASS (V13-P2)` | `v13Phase2SensorsAndExpiry.test.js` (`LUNCH_REOPEN_WARMUP`) |
| TC38 | ATC auction model or abstain | Phase 5 | `PLANNED (P5)` | — |
| TC39 | ATO gap -> rebuild structure & risk | Phase 5 | `PASS (EXISTING)` | `entradeDemo.test.js` (PA-B overnight reanchor) |
| TC40 | Expiry contract/policy | Phase 2/5 | `PASS (V13-P2)` | `v13Phase2SensorsAndExpiry.test.js` + `F09` (`EXPIRY_DAY_NO_OVERNIGHT_HOLD`) |
| TC41 | F1->F2 rollover alias & contract state | Phase 1/2 | `PASS (V13-P2)` | `v13Phase2SensorsAndExpiry.test.js` + `D06`, `D09` |
| TC42 | Unexpected news -> defense | Phase 4/5 | `PASS (V13-P4)` | `v13Phase4RegimeAndPath.test.js` (`R14_NEWS_SHOCK` fast override) |

## D. Position Management & OMS (TC43–TC54)
| ID | Scenario | Target Phase | Current Status | Evidence / Test File |
|---|---|---|---|---|
| TC43 | Adverse noise -> no unauthorized stop widening | Existing | `PASS (EXISTING)` | `v11GeometryAndArbiter.test.js` (`S01`, `S02`, `S08`) |
| TC44 | Thesis invalid after entry -> early exit | Phase 5 | `PLANNED (P5)` | — |
| TC45 | Profit momentum weakens -> risk-adjusted exit/reduce | Phase 5 | `PLANNED (P5)` | — |
| TC46 | Trend extends beyond TP -> runner under policy | Existing | `PASS (EXISTING)` | `entradeDemo.test.js` (Big Trend overnight runner) |
| TC47 | Stopped then valid new setup -> new decision + risk check | Existing | `PASS (EXISTING)` | `entradeDemo.test.js` |
| TC48 | Pending order thesis invalid -> cancel & confirm | Existing | `PASS (EXISTING)` | `v11OmsAndRisk.test.js` (`O01`, `O03`) |
| TC49 | Partial fill -> exposure & protection reconcile | Existing | `PASS (EXISTING)` | `v11OmsAndRisk.test.js` (`O03`, `O08`, `O13`) |
| TC50 | Gap through stop -> record actual loss/slippage | Existing | `PASS (EXISTING)` | `v11GeometryAndArbiter.test.js` (`S11`) |
| TC51 | Duplicate order attempt -> idempotency | Existing | `PASS (EXISTING)` | `v11OmsAndRisk.test.js` (`O05`, `O06`) |
| TC52 | Broker disconnect -> fail-safe, no new orders | Existing | `PASS (EXISTING)` | `v11OmsAndRisk.test.js` (`O02`, `O04`, `O07`) |
| TC53 | Local/broker mismatch -> reconcile, block new exposure | Existing | `PASS (EXISTING)` | `v11OmsAndRisk.test.js` (`O11`) |
| TC54 | Budget exceeded -> hard veto | Existing | `PASS (EXISTING)` | `v11GeometryAndArbiter.test.js` (`S10`) |

## E. Learning & Release (TC55–TC65)
| ID | Scenario | Target Phase | Current Status | Evidence / Test File |
|---|---|---|---|---|
| TC55–TC56 | Lucky winner, losing streak | Phase 7 | `PLANNED (P7)` | `v112LearningAndPlaybook.test.js` (partial base) |
| TC57 | Old playbook deteriorates -> drift investigation | Phase 4/7 | `PASS (V13-P4)` | `v13Phase4RegimeAndPath.test.js` (`ConceptDriftDetector`) |
| TC58–TC61 | Rare regime, LLM validation, shadow mismatch, scope-limited challenger | Phase 7 | `PLANNED (P7)` | `v112LearningAndPlaybook.test.js` (partial base) |
| TC62 | Future data in features -> leakage test fails | Phase 1 | `PASS (V13-P1)` | `v13Phase1Foundation.test.js` (`availableTs` causal gate) |
| TC63 | Veto blocks winning candidates -> opportunity cost ledger | Phase 3/6 | `PASS (V13-P3)` | `v13Phase3RadarAndVeto.test.js` (full accept/veto ledger) |
| TC64–TC65 | Risk gate rejection, no self-approval | Phase 6/7 | `PLANNED (P6/P7)` | — |

## F. Engineering & Anti-Look-Ahead Cases (TC66–TC80)
| ID | Scenario | Target Phase | Current Status | Evidence / Test File |
|---|---|---|---|---|
| TC66 | Same historical prefix, different future paths -> identical prefix output | Phase 1 | `PASS (V13-P1)` | `v13Phase1Foundation.test.js` |
| TC67 | Both barriers inside single OHLC bar -> `UNKNOWN`/`AMBIGUOUS_TIE` | Phase 1 | `PASS (V13-P1)` | `v13Phase1Foundation.test.js` |
| TC68 | EOD OI published late -> unavailable earlier in replay | Phase 1 | `PASS (V13-P1)` | `v13Phase1Foundation.test.js` |
| TC69 | Swing/Fibo confirmed by future candles -> available only after right-bar confirm | Phase 3 | `PASS (V13-P3)` | `v13Phase3RadarAndVeto.test.js` (`availableAt = rightBar.closeTs`) |
| TC70 | Feed snapshot drops intermediate moves -> limitation flagged, no fabricated add/cancel | Phase 1 | `PASS (V13-P1)` | `v13Phase1Foundation.test.js` |
| TC71 | Duplicate data across SSI/VPS -> no double count | Phase 1 | `PASS (V13-P1)` | `v13Phase1Foundation.test.js` |
| TC72 | Sequence gap followed by resync -> invalid until snapshot restored | Phase 1 | `PASS (V13-P1)` | `v13Phase1Foundation.test.js` |
| TC73 | Wrong symbol mapping near rollover -> block order & alert | Phase 1 | `PASS (V13-P1)` | `v13Phase1Foundation.test.js` + `D09` |
| TC74 | Restart with active position -> restore & reconcile before entry | Existing | `PASS (EXISTING)` | `v11OmsAndRisk.test.js` (`O09`) |
| TC75 | Timeout after order sent -> no blind resend, query broker | Existing | `PASS (EXISTING)` | `v11OmsAndRisk.test.js` (`O04`) |
| TC76 | Feed loss while holding position -> safety plan | Existing/P5 | `PARTIAL` | `D01` (non-tradable tick ignored) |
| TC77 | Stop distance implies qty 0 -> WAIT, no forced min qty | Phase 5 | `PLANNED (P5)` | — |
| TC78 | LLM output contains order/config instruction -> untrusted, zero exec | Phase 7 | `PLANNED (P7)` | — |
| TC79 | Challenger crash -> rollback, preserve position safety | Phase 7 | `PLANNED (P7)` | — |
| TC80 | Shadow mode with live credentials -> zero live order API call (spy verified) | Phase 1 | `PASS (V13-P1)` | `v13Phase1Foundation.test.js` |
