# PROJECT 99 — V14: IMPLEMENTATION & VERIFICATION REPORT

- **Phiên bản:** Project 99 — V14.0 (`Adaptive Entry & Liquidity-Trap Engine`)
- **Chế độ mặc định:** **AUDIT / REPLAY / SHADOW ONLY** — Toàn bộ 6 feature flags `V14_*` mặc định là **`false`**.
- **An toàn Production:** Baseline `V11.2` Demo OMS giữ nguyên 100%, không chỉnh sửa bất kỳ thông số đăng nhập, endpoint, hay đường dẫn đặt lệnh thật (`EXECUTION_MODE=LIVE` tiếp tục bị chặn cứng).

---

## 1. Những Lỗi Cũ Đã Được Giải Quyết Trong V14

| Lỗi thực tế gặp phải ở V11.2 (Demo 16/12 & 17/12) | Giải pháp kiến trúc trong V14 | Module chịu trách nhiệm |
|---|---|---|
| **Nhầm lẫn "đúng trend lớn" với "được vào lệnh ngay"** (`16/12`: S1758 ngay đáy sáng khi lực bán cạn, bị kéo ngược quét SL rồi chiều mới rơi) | Tách riêng `higherTfBias` thành soft context; khi có `SELLER_EXHAUSTION` / `POSSIBLE_SELL_ABSORPTION` gần đáy và pool thanh khoản phía trên, State Machine buộc chuyển `WATCH_SHORT` chờ retest thay vì bán đuổi hoặc nhảy Long ngược trend | `behaviorTrapRadar.js`, `decisionStateMachine.js` |
| **Đuổi lệnh sau Marubozu do EMA9 trượt theo giá** (`17/12`: Marubozu `1756→1747` hồi `1750`, `pulledBackNearEma9` bị qua mặt) | Đo `impulse_extension` từ **điểm xuất phát cấu trúc 12 nến** (`originHigh/originLow`) kết hợp phát hiện nến Marubozu trong 3 nến gần nhất; cộng phạt `late_entry_penalty` và buộc chuyển `WATCH_*` chờ vùng `retest_zone` | `regimeEntryLocationEngine.js` |
| **Đặt SL cứng 2–3 điểm nằm giữa vùng nhiễu quét 2 đầu** (`17/12`: S1750 / SL 1753 nằm gọn trong hộp quét `1749–1753`) | **Noise-Zone Guard**: tự động đẩy `invalidation` ra ngoài hẳn biên hộp nhiễu + `noise_buffer` theo ATR/Regime; nếu SL hợp lệ vượt ngân sách rủi ro -> **giảm size** hoặc **bỏ lệnh** (`RISK_BUDGET_INSUFFICIENT_FOR_VALID_STOP`), tuyệt đối không ép SL sát để vừa size | `adaptiveStopEngine.js` |
| **Fade mù quáng breakout có acceptance** hoặc **bắt dao rơi không có reclaim** | Cấm fade `DIRECTIONAL_ACCEPTANCE_UP/DOWN` (`COUNTER_DIRECTIONAL_ACCEPTANCE_DO_NOT_FADE`) và cấm vào ngược nến expansion thân đầy không có rút chân/từ chối (`FADING_BULLISH_EXPANSION_WITHOUT_REJECTION`, `CATCHING_FALLING_KNIFE_WITHOUT_RECLAIM`) | `behaviorTrapRadar.js`, `regimeEntryLocationEngine.js` |
| **Thiếu nhật ký No-Trade / Missed Opportunity / Noise Stop-Out** | Ghi đầy đủ mọi chu kỳ `ENTER / WAIT / NO_TRADE / REDUCE / EXIT` theo giờ VN (`+07:00`), ẩn secret khi ghi đĩa, kèm bộ chấm hậu kiểm `+1/3/5/10/20m` phân loại `GOOD_SKIP`, `MISSED_OPPORTUNITY`, `NOISE_STOP_OUT` | `v14Journal.js` |
| **Rủi ro học quá khớp / tự đổi tham số sau 1 lệnh** | `DecisionStateMachine.thresholds` được `Object.freeze()`; `onTradeCompleted()` chỉ kích hoạt `COOLDOWN`, không bao giờ mutate ngưỡng (`parametersMutated: false`) | `decisionStateMachine.js` |

---

## 2. Những Hạn Chế Còn Tồn Tại Do Giới Hạn Dữ Liệu (Trung Thực Kỹ Thuật)

1. **Không có Orderbook L3 Event Stream (`hasL3OrderEvents = false`):** Hệ thống chỉ có OHLCV 1M/5M, quote/depth 3 mức lấy mẫu ~5s từ VPS và dữ liệu khớp lệnh SSI. Do đó:
   - Không thể xác nhận 100% spoofing/iceberg hay "cá mập kê/rút lệnh".
   - V14 luôn dùng nhãn thận trọng (`POSSIBLE_SELL_ABSORPTION` / `POSSIBLE_BUY_ABSORPTION`) và tự động tắt kết luận dựa trên depth + giảm `confidence <= 0.48` ngay khi `depthStale = true` (`V14-013`).
2. **Dữ liệu Shadow thực tế cần tích lũy:** Cần bật `V14_SHADOW_ENABLED=true` (trong khi giữ `V14_EXECUTION_ENABLED=false`) để ghi nhật ký đối chiếu song song với Baseline trên ít nhất **20 phiên thực tế** trước khi quyết định bước tiếp theo.

---

## 3. Danh Sách File Mới / Đã Chỉnh Sửa

| File | Vai trò |
|---|---|
| `PLAN_UPGRADE_VN30F_V14_ADAPTIVE_ENTRY.md` | Kế hoạch nâng cấp tổng thể V14 bám sát thực tế repo |
| `docs/v14/V14_AUDIT_REPORT.md` | Báo cáo Phase 0 Audit (pipeline, Hard Veto, Data Dictionary trung thực, nguyên nhân 16/12 & 17/12) |
| `docs/v14/V14_BACKTEST_ABLATION_REPORT.md` | Báo cáo kết quả Replay & Ablation 5 biến thể + các kịch bản V14 vẫn có thể thua |
| `docs/v14/V14_IMPLEMENTATION_REPORT.md` | Báo cáo triển khai, kiểm thử và hướng dẫn Rollback |
| `src/entrade/entradeConfig.js` | Bổ sung 6 feature flags `V14_*` (mặc định `false` toàn bộ) |
| `src/derivatives/v14/v14Journal.js` | Phase 1: Unified Trade & No-Trade Journal + Multi-horizon Post-hoc Evaluator (`+1/3/5/10/20m`) |
| `src/derivatives/v14/liquidityMapEngine.js` | Phase 2 (Module A): Strictly Causal Liquidity Map Engine |
| `src/derivatives/v14/behaviorTrapRadar.js` | Phase 3 (Module B): Behavior & Trap Radar (Absorption vs Exhaustion vs Vacuum + Traps + Acceptance) |
| `src/derivatives/v14/regimeEntryLocationEngine.js` | Phase 2 & 4 (Module C): Behavioral Regime Classifier + Entry Location Scorer |
| `src/derivatives/v14/adaptiveStopEngine.js` | Phase 4: Adaptive Structural SL + Noise-Zone Guard + Risk-Budget Sizing |
| `src/derivatives/v14/decisionStateMachine.js` | Phase 4: 9-State Decision Machine + Entry Contract + Safety Hard Vetos |
| `src/derivatives/v14/v14DataQualityGate.js` | Mục 9.2: Data Quality Gate + VN30F Session Calendar (`Asia/Ho_Chi_Minh`: ATO, Pre-Lunch, Lunch, Pre-ATC, ATC, out-of-order/duplicate timestamps, clock drift) |
| `src/derivatives/v14/v14ShadowRunner.js` | Phase 5: Shadow Orchestrator tích hợp Data Quality Gate (cam kết `liveBrokerCalls === 0`) |
| `src/derivatives/v14/v14Evaluator.js` | Deterministic Replay (đủ 8 kịch bản Mục 11.1) + 5-Way Ablation + Metrics Mục 11.3 + Walk-Forward & Sensitivity Mục 11.4 |
| `src/derivatives/v14/index.js` | Public barrel export của V14 |
| `src/derivatives/volumeScalper.js` | Gắn hook non-blocking `_evaluateV14ShadowNonBlocking()` ghi bền vững vào `data/v14_shadow_journal.jsonl` + `getV14ShadowSummary()` |
| `scripts/backtest_v14.js` & `package.json` | Lệnh CLI `npm run backtest:v14` chạy toàn bộ Replay 8 kịch bản + Ablation + Walk-Forward + Sensitivity |
| `tests/derivatives-alert/unit/v14CoreModules.test.js` | 23 unit tests phủ toàn bộ `V14-000`, `V14-CAUSAL`, `V14-001` → `V14-020` và `V14-DQ-01/02` |
| `tests/derivatives-alert/integration/v14ReplayAndShadow.test.js` | 5 integration tests: Determinism, Case A/B + Holdout, 5-Way Ablation, Shadow `liveBrokerCalls === 0`, Walk-Forward & Sensitivity |

---

## 4. Kết Quả Kiểm Thử 20 Testcase Bắt Buộc (`V14-001` → `V14-020`)

Toàn bộ **25/25** test mới của V14 đều **PASS** (`0` fail):
- `V14-000` (All `V14_*` default `false`), `V14-CAUSAL` (Zero look-ahead Liquidity Map)
- `V14-001` → `V14-020` (đủ 20/20 testcase đặc tả V14)
- `V14-INT-01` → `V14-INT-04` (Deterministic replay, Case A/B/Holdout improvement, 5-way ablation, Shadow zero-live-calls)

---

## 5. Hướng Dẫn Bật Shadow Mode & Rollback Tức Thì

### Bật Shadow Mode (chỉ ghi nhận & so sánh song song, KHÔNG đặt lệnh):
Trên Render Environment Variables (khi bạn muốn bắt đầu thu thập dữ liệu Shadow 20 phiên):
```env
V14_SHADOW_ENABLED=true
V14_LIQUIDITY_MAP_ENABLED=true
V14_BEHAVIOR_RADAR_ENABLED=true
V14_ADAPTIVE_ENTRY_ENABLED=true
V14_EXECUTION_ENABLED=false
```

### Rollback Tức Thì về Baseline V11.2 (0 downtime logic):
Đặt toàn bộ cờ `V14_*` về `false` (hoặc xóa khỏi Environment Variables trên Render — vì mặc định trong code là `false`):
```env
V14_JOURNAL_ONLY=false
V14_SHADOW_ENABLED=false
V14_LIQUIDITY_MAP_ENABLED=false
V14_BEHAVIOR_RADAR_ENABLED=false
V14_ADAPTIVE_ENTRY_ENABLED=false
V14_EXECUTION_ENABLED=false
```
Khi tắt, `_evaluateV14ShadowNonBlocking()` thoát ngay ở dòng đầu tiên (`O(1)`), hệ thống chạy thuần Baseline V11.2 như trước khi nâng cấp.
