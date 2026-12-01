# Đối soát hai báo cáo cuối ngày
Nguồn kiểm tra là source local và hai tin người dùng cung cấp. Chưa có raw payload và mã phiên bản của tiến trình đã gửi hai tin cũ.

| Đường chạy | Bằng chứng trong bản trước thay đổi | Hậu quả |
|---|---|---|
| closingSession.loadClosingSession | publishedSession chỉ có trong RAM, chỉ lưu khi có flow | Restart hoặc thiếu flow có thể khiến hai giờ lấy hai bộ số |
| dataFetcher.fetchDerivativesOIData | Mã mặc định, chọn rawList[0], parse số từ giá trị mặc định 0 | Có thể nhầm kỳ hạn hoặc coi lỗi feed là cân bằng |
| oiTracker.getRecent5DaysData | Bỏ ngày thiếu, nhưng vẫn có seed lũy kế, OI mặc định và proxy TD trên record có mặt | Dữ liệu legacy không đủ làm anchor |
| recordDailySessionOI, syncRecentHistoryFromVPS | Nhánh nội ngày và đồng bộ có thể sửa hai file legacy | Tách khỏi luồng dữ liệu V11 |
| src/index.js | 19h50 CN–T5, 19h35 T2–T6 | Thứ Sáu thiếu kế hoạch; job trả false vẫn được đánh dấu thành công |

14h25/14h29/14h44 là luồng tín hiệu nội ngày V10. Nhánh 14h47 đọc quote sơ bộ. Hai job tối đọc snapshot ngày hoàn tất. Đường lưu record từ tín hiệu nội ngày không còn cập nhật hai file nguồn cũ. Các chiến lược V10 khác còn cách diễn giải dòng tiền riêng.

Các dấu hiệu trên giải thích cách sai số có thể phát sinh. Không thể kết luận bộ -382 hay +825 là số chính thức ngày 27/11 chỉ từ hai ảnh báo cáo.
