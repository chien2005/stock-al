# Đánh giá Evening Plan V12 · 29/11/2026

Replay theo thứ tự thời gian. Bắt đầu cửa sổ kiểm tra tại phân vị thời gian 60% của các phiên có mã đã đối soát (07/07/2026). Mỗi quyết định chỉ nhận nến đến hết phiên gốc, đóng băng vùng trước khi đọc phiên sau. Loại 8 trường hợp lệch mã/roll/khoảng trống và 4 thiếu độ phủ phút. So baseline trên cùng 87 phiên. Dữ liệu hồi cứu, chưa xác nhận vintage point-in-time.

| Phép đo | Kết quả |
|---|---:|
| Hướng đóng cửa đúng theo V12 | 39/87 (44,8%) |
| Hướng chiếm đa số của cửa sổ quá khứ | 44/87 (50,6%) |
| Sai số tuyệt đối trung bình của biên trung vị | 9,59 điểm |
| Biên thực nằm trong khoảng P25–P75 | 47/87 (54,0%) |
| Hướng chạm đầu đúng trên các ca phân định được, sau loại gap-through | 16/26 (61,5%) |
| Setup giả lập có khớp | 7 |
| Kết quả trung bình trước phí | +1,52 điểm/setup |

First-touch chỉ đánh giá 26 trường hợp có cả hai vùng và thứ tự rõ. Replay setup chờ nến hoàn tất xác nhận lại vùng rồi lấy giá mở nến sau; bỏ nếu mục tiêu đã chạm trước trigger. Khi cùng nến chạm TP và SL, ưu tiên stop; gap xuyên stop lấy giá mở nếu bất lợi hơn. Chưa có spread/slippage, phí và thuế khứ hồi xác minh. Bảy trường hợp không chứng minh lợi nhuận sau phí.

**Trạng thái phát hành: kế hoạch theo quy tắc, chỉ theo dõi.** Hướng cuối ngày kém baseline trên mẫu hiện có. Chưa công bố xác suất phiên tới; không có Brier/calibration, holdout độc lập thứ hai, kiểm định stress chi phí hay paper 20 phiên. Dữ liệu 1 phút ngoài cửa sổ vendor, ánh xạ lịch sử trước khi có bảng HNX, lịch sử NN/TD cấp hợp đồng, tick/book, VN30 breadth và đánh giá đầy đủ từng chế độ vẫn thiếu. Đường đi ưu tiên là giả thuyết dựa trên cấu trúc và vùng trong tầm với.

## Vận hành local

```
python scripts/v12-backfill.py --probe
python scripts/v12-backfill.py --from 2024-01-01 --to 2026-11-27
python scripts/v12-hnx.py --from 2025-11-27 --to 2026-11-27
python scripts/v12-prepare.py
node scripts/v12-study.js
node scripts/v12-preview.js --date 2026-11-27 --out docs/V12_1950_PREVIEW.txt
```

Preview chỉ lấy snapshot V11 hiện hành và đối chiếu ngày yêu cầu. Dùng EOD_PLAYBOOK_V12=0 để trở về bộ dựng 19h50 trước đây. EOD_V12_REFRESH=0 tắt bổ sung khi archive tụt ngày; EOD_V12_DIR chọn archive nghiên cứu riêng. Máy chạy job cần ổ đĩa bền vững và Python 3 nếu muốn cập nhật lịch sử; backfill trước khi khởi tạo. Job nội ngày V10 và formatter 19h35 dùng API cũ. Chưa triển khai Render.
