# V11 · bản local thử nghiệm
Chạy từ thư mục project:
```
node scripts/eod-preview.js --fixture clean
node scripts/eod-preview.js --fixture conflict-2711
node scripts/eod-migrate.js data
node scripts/eod-replay.js forecast-record.json observed-bars.json
npm run test:v10
node scripts/test_stock_hunter.js
```
Preview không gọi mạng và không lưu vào store. Migration mặc định chỉ kiểm kê. Thêm đối số thứ hai là thư mục mới để sao lưu nguyên byte và ghi báo cáo checksum. Hai file cũ không được import; rollback migration không cần phục hồi file. Rollback ứng dụng bằng bản phát hành trước, giữ kho V11 để kiểm toán.

EOD_FORECAST_DISABLED=1 dừng phân tích 19h50. Không thêm lệnh giao dịch. Báo cáo tạo bằng formatter xác định. Rule daily mang tính thử nghiệm. Chưa nghiệm thu toàn bộ D/T/F/R/U/B, chưa chứng minh hiệu quả ngoài mẫu. Các phần chưa hoàn tất gồm nguồn lịch sử theo mã có thời điểm công bố, hồ sơ đa khung đã kiểm định, phân phối và quantile cho từng horizon, kho chung xuyên replica, đầy đủ handoff PPFE, paper và giám sát drift. Xác suất và hiệu quả sau phí chưa có số liệu.
Delivery PENDING/UNKNOWN sau gián đoạn phải đối chiếu Telegram trước khi phát lại. Trên cùng kho, receipt SENT chặn gửi trùng theo slot và snapshot.

Có thể gắn kho EOD_OBSERVATIONS_DIR/<ngày>/<mã>.json với observations có nguồn, thời gian nguồn, thời gian nhận, trạng thái xác minh, và bars có end/final/contractId/tf. Giao diện này dành cho kho đã đối soát. Cấu hình nguồn trong môi trường vận hành chịu trách nhiệm xác thực nhà cung cấp.
Lệnh node scripts/eod-evaluate.js samples.json so sánh logistic đa lớp với phân phối lịch sử theo các cửa sổ thời gian tách biệt. Mỗi lần chạy dùng một horizon và một profile đồng nhất. Schema mẫu gồm sessionDate, contractId, availableAt, cutoff, labelEnd, features và label. Chạy thiếu mẫu trả INSUFFICIENT_DATA. Kết quả chỉ dùng nghiên cứu; chưa có holdout thực tế, stress chi phí, ablation và shadow live.
