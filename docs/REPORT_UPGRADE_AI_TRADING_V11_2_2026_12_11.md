# Báo Cáo Nâng Cấp Hệ Thống AI Trading VN30F — V11.2 (11/12/2026)

**Ngày triển khai:** 11/12/2026 (Asia/Ho_Chi_Minh)  
**Phạm vi:** VN30F1M Intraday AI Trading (Entrade DEMO) & gộp dữ liệu PS làm nguồn training. **Stock Hunter T+** giữ nguyên 100%, không bị ảnh hưởng.  
**Trạng thái:** Đã build, pass toàn bộ bộ test tự động (`test:all`), dọn dẹp script test rác và push lên GitHub/Render.

---

## 1. An Toàn Hệ Thống, Bảo Mật & OMS Chuẩn (M0–M2)
- **Bảo mật & Chế độ chạy (`entradeConfig.js`, `entradeClient.js`, `render.yaml`):**
  - Xóa toàn bộ mật khẩu, tài khoản đăng nhập và mã nhà đầu tư hardcode khỏi mã nguồn.
  - Khóa cứng `LIVE` (`LIVE_MODE_FORBIDDEN`); chạy `EXECUTION_MODE=DEMO` trên Render.
  - Bắt buộc **Strict TLS** (bỏ hoàn toàn fallback `rejectUnauthorized: false`).
  - Bỏ fallback bịa số dư 1 tỷ khi lỗi API; cấm gửi lệnh dùng chart alias (`VN30F1M`/`VN30F2M`), chỉ chấp nhận mã hợp đồng thật (`41I1...` / `VN30FyyMM`).
- **Cụm Execution OMS một nguồn sự thật duy nhất (`src/entrade/oms/`):**
  - `positionStore.js`: State machine chuẩn (`RECONCILING`, `FLAT`, `ENTRY_PENDING`, `OPEN`, `EXIT_PENDING`, `HALTED`), khóa chuyển trạng thái bất hợp lệ, cập nhật SL đơn điệu (cấm nới rộng SL) và chỉ tính MFE/MAE từ giá sau thời điểm khớp (`firstFillTs`).
  - `fillLedger.js`: Kế toán PnL ròng theo **khớp thực tế (`confirmed fill`)**, nhân đúng số hợp đồng × `100.000đ/điểm`, trừ phí/thuế thực hoặc đánh dấu tạm tính, chống trùng `fillId`.
  - `riskGate.js`: Rủi ro hữu hạn (tối đa `1 HĐ`, rủi ro/lệnh, lỗ ngày tối đa, chuỗi thua 2 lệnh liên tiếp tự tạm dừng latching), kiểm tra ký quỹ, tốc độ lệnh và chất lượng dữ liệu.
  - `orderCoordinator.js` & `brokerReconciler.js` & `executionAdapter.js`: Khóa tuần tự `AsyncMutex` chống mở/đóng lệnh trùng, tách biệt `ACK ≠ FILL`, không tạo lệnh giấy giả khi DEMO lỗi, giữ nguyên vị thế nếu lệnh đóng bị từ chối, đối soát ngầm khi khởi động/restart giữa phiên và xác minh `deals === 0` khi đóng cuối ngày 14:28.

## 2. Dữ Liệu Sạch & Stop Geometry / ExitArbiter (M1 & M3)
- **Data Quality Gate (`dataQualityGate.js`, `dataFetcher.js`, `eveningPlanEngine.js`, `intradaySignalEngine.js`):**
  - Phân biệt `FRESH_VERIFIED` vs `FRESH_ESTIMATED`; chặn mọi giá từ cache/fallback/history không được kích hoạt mở lệnh hoặc cắt lỗ ảo.
  - Chuẩn hóa đóng nến đúng chu kỳ (`M1 >= 60s`, `M5 >= 300s`), không để nến 5M chưa đóng lọt vào feature 1M.
  - Sửa lỗi `rawSsiFlow` chưa khai báo, xử lý dữ liệu thiếu bằng `null`/`UNAVAILABLE` (không chia mẫu số giả = 1), cô lập dữ liệu hợp đồng đáo hạn F1/F2.
- **Stop Geometry không clamp (`stopGeometry.js`, `tradeDecision.js`):**
  - Đặt `hardStop` nằm hẳn ngoài mốc vô hiệu cấu trúc (`invalidation ∓ buffer`). Nếu khoảng cách vượt ngân sách rủi ro, trả về `NO_TRADE_RISK_GEOMETRY` thay vì ép cắt cụt SL vào bên trong vùng hỗ trợ/kháng cự.
- **Một chủ sở hữu thoát lệnh duy nhất (`exitArbiter.js`, `profitLockGuard.js`, `volumeScalper.js`):**
  - Mọi đề xuất đóng lệnh (Hard Stop `P0` > EOD/An toàn `P1` > Phá cấu trúc đóng nến `P2` > Trailing/Mục tiêu `P3` > Advisory 5M Climax/Đối ứng `P4`) đi qua `ExitArbiter`, phát tối đa 1 lệnh đóng mỗi vị thế.
  - Lọc bỏ dữ liệu trước khớp (`prefill`), chặn chốt 50% lẻ `0.5 HĐ` khi đánh 1 HĐ, tắt đảo chiều (`reverse`) trực tiếp khi chưa xác nhận `FLAT`.

## 3. Chuyển Hướng AI-Trading-First & Tắt Toàn Bộ Spam Telegram
- **Tắt 100% thông báo về Group PS (`DISABLE_PS_GROUP_NOTIFICATIONS=true`):**
  - `telegramService.js` bỏ hẳn việc tự fetch orderflow lúc gửi và chuyển toàn bộ dữ liệu từ các job PS (OI, Evening Plan, Radar Fibo, Flow, Pre/Post-ATC, AI Strategy) sang **PS Training Sink** để nạp trực tiếp vào bộ dữ liệu huấn luyện AI Trading.
- **Nhóm AI Trading Demo chỉ bắn Telegram khi Khớp lệnh & Đóng lệnh (`AI_TRADING_NOTIFY_FILL_CLOSE_ONLY=true`):**
  - Chỉ gửi 2 loại thông báo: **Khớp lệnh mở (`[FILLED]`)** và **Khớp lệnh đóng (`[CLOSE FILLED]`)**.
  - Tắt toàn bộ thông báo theo dõi gây spam (08:59 khởi động, chờ khớp, dời SL khóa lãi/trailing, heartbeat 5 phút, tổng kết 14:28 khi không có lệnh, cảnh báo FOMO/Stand-Aside/MA/Tape/Radar 5 phút) — tất cả chạy ngầm và ghi log/journal.

## 4. Trí Não Thích Nghi & Tự Học Từng Lệnh V11.2 (Mục 15)
- `src/derivatives/engines/marketEnvironmentEngine.js`: Nhận diện môi trường 8 trục (mức/xu hướng thanh khoản tăng thêm theo giờ, hướng đa khung tách biệt parent/active/micro, chất lượng xu hướng, biến động có override `SHOCK`, hành vi thanh khoản, độ rộng/trụ, pha phiên).
- `src/derivatives/learning/behaviorEpisodeTracker.js`: Theo dõi vòng đời thế đánh `B01–B15` (`WATCH → CANDIDATE → CONFIRMED / FAILED / EXPIRED`).
- `src/derivatives/execution/strategySelector.js` & `positionPolicy.js`: Chọn playbook đã duyệt theo môi trường và đánh giá luận điểm vị thế (`THESIS_INTACT`, `ADVERSE_TEST`, `EDGE_DECAY`, `THESIS_INVALID`, `HARD_RISK`).
- `src/derivatives/learning/experienceLedger.js`, `knowledgeStore.js`, `modelRegistry.js`, `marketKnowledgeBridge.js`:
  - Ghi nhận bền vững sau mỗi lệnh đóng đã xác nhận (bất đồng bộ, không chặn luồng rủi ro), tách đánh giá quy trình khỏi thắng/thua, gom cụm theo `episodeId`, shrinkage thống kê cho mẫu nhỏ, `LearningOverlay` có biên độ trần và `ModelRegistry` chặn challenger kém OOS.
  - Tự động nối toàn bộ dữ liệu PS vào `ExperienceLedger` và hiển thị trạng thái `v112Knowledge` tại endpoint `/health`.

## 5. Dọn Dẹp Project & Kiểm Thử Build
- **Đã xóa 9 script test/mô phỏng cũ không còn sử dụng trong `scripts/`:**
  `claude_coder.js`, `run_opus_task.js`, `run_entrade_demo.js`, `simulate_predictive_scalper.js`, `simulate_session.js`, `test_entrade_login.js`, `test_evening_plan.js`, `test_v9_fibonacci_radar.js`, `verify_account_to_telegram.js`.
- **Kết quả kiểm thử sau dọn dẹp (`npm run build` & `npm run test:all`):**
  - `scripts/test_stock_hunter.js`: **16 / 16 PASS**
  - `scripts/verify_production.js`: **PASS**
  - `npm run test:v10` (V10 + V11 + V11.2): **87 / 87 PASS**
