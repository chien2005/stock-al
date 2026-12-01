# Snapshot V11
Khóa theo ngày giao dịch, revision nguyên dương và SHA-256 của payload JSON. Phần payload giữ ngày, mã, alias, trạng thái, quote chọn lọc và nến. receivedAt là giờ nhận. sourceAsOf của quote chưa có timestamp là null. Snapshot trong data/eod-v11; dùng biến EOD_STORE_DIR để chỉ định ổ bền vững riêng.

Bản đầu tiên được chốt bằng file tạm và hard link cùng filesystem, readers kiểm tra hash. Hai bản tin tối dùng revision 1. Correction lưu revision kế có supersedes; phát lại correction phải là hành động riêng. Không hỗ trợ hệ thống file không có hard link. Chế độ nhiều replica cần kho chung hỗ trợ ràng buộc duy nhất.

Ledger chấp nhận record VERIFIED theo ngày, mã, nhóm và scope. Thiếu anchor hoặc đứt chuỗi ngày thì vị thế tuyệt đối là null. Dữ liệu kiểm thử chỉ nằm trong fixtures. Số 0 khác thiếu dữ liệu.
