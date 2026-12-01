# Nguồn dữ liệu V12 · chốt 27/11/2026

| Nguồn và truy vấn đã thực hiện | Kết quả được dùng |
|---|---|
| VPS TradingView history, pslistmap | Probe F1M, mã vật lý, 1/5/15/60 phút và D. Backfill theo cửa sổ, lưu payload gzip và SHA-256. Toàn bộ 196 request trong manifest chính trả HTTP 200, một số trả chuỗi rỗng. Kết quả theo ngày và mã ở HISTORY_COVERAGE.csv. |
| HNX, POST ModulePhaiSinh/KetQuaGiaoDichV2/ListSearch_Datas | Truy vấn ngày cho 262 ngày trong tuần, 27/11/2025–27/11/2026. Lọc VN30/F; so riêng OHLC và tổng lượng khớp ba đợt với vendor, chỉ nhận duy nhất một kỳ hạn phù hợp. Lưu ISIN, tháng đáo hạn, giá thanh toán, OI và lượng thỏa thuận riêng qua payload gốc. |
| VNDirect dchart và Entrade chart-api | Probe 1 phút trong cửa sổ cuối, mỗi nguồn trả 964 nến trong khoảng truy vấn. Chưa coi hai vendor là hai nguồn độc lập. |
| HOSE | Trang chủ và tài nguyên ứng dụng truy cập được. Endpoint chỉ số homepage bị timeout. VN30 ngày dùng dữ liệu vendor. |
| VSDC | Trang công bố phái sinh truy cập được. Biểu mẫu tra cứu trả HTTP 400. Thông báo nghỉ ngày 24/11 đã xác minh từ VSDC và HNX. |
| DNSE OpenAPI chính thức | Tài liệu OHLC yêu cầu API key và chữ ký. Không sử dụng tài khoản giao dịch làm thông tin xác thực market data. |

Ngày 27/11, mã 41I1GC000 có 1.468 HĐ khớp mở cửa, 253.721 liên tục và 6.884 đóng cửa. Tổng khớp 262.073 khớp VPS; cộng 124 thỏa thuận thành 262.197. Close và settlement đều 1.757,1. OI HNX 37.465, bảng VPS 42.780; số VPS bằng OI HNX ngày 26/11. Không đủ metadata để kết luận giờ cập nhật OI của VPS. Quy tắc chọn hướng không dùng OI đó. Nguồn: [kết quả HNX](https://hnx.vn/phai-sinh/ket-qua-giao-dich.html).

HNX nghỉ giao dịch ngày 24/11/2026; không nội suy nến. [Lịch HNX](https://hsc.hnx.vn/vi-vn/chi-tiet-lich-nghi-gd-60023839.html?_page=1) · [Thông báo VSDC](https://vsdc.vn/vi/ad/202680) · [DNSE OHLC](https://developers.dnse.com.vn/docs/dnse/get-ohlc-history/).

| VN30F1M | Dòng hợp lệ tải về | Phiên | Từ ngày |
|---|---:|---:|---|
| Ngày | 721 | 721 | 02/01/2024 |
| 1 phút | 59.286 | 246 | 01/12/2025 |
| 5 phút | 12.054 | 246 | 01/12/2025 |
| 15 phút | 4.182 | 246 | 01/12/2025 |
| 60 phút | 1.230 | 246 | 01/12/2025 |

Trong 246 phiên phút, 231 đạt điều kiện khớp OHLCV ngày, có bản ghi ATC và ít nhất 236/240 slot liên tục. 229 phiên đồng thời xác định được hợp đồng từ HNX. Nến 5/15/60 dùng cho tính toán được dựng từ các bucket đủ phút, chỉ trong một buổi; ATC là bản ghi riêng, hai đoạn 30 phút dư không được tính thành nến giờ. Timestamp phút được diễn giải là đầu phút theo slot 09:00–11:29 và 13:00–14:29; độ phân giải được đối chiếu cadence. Đây là đối chiếu thực nghiệm, chưa có đặc tả timestamp có chữ ký từ vendor. Các mã vật lý hiện tại trả nến ngày, truy vấn nến phút theo mã vật lý trả rỗng. F2M có 33.655 nến phút, 29 phiên vượt kiểm tra nghiêm ngặt. Ngày 18/06/2025 có nến ngày trùng khác nội dung, bị cách ly khỏi chuỗi F1M.

Chưa có nguồn lịch sử tự doanh hoặc vị thế ròng theo nhóm có đủ mã và timestamp. Bộ dữ liệu là bản tải hồi cứu ngày 29/11; chưa thể tái tạo đầy đủ những lần vendor chỉnh sửa sau ngày giao dịch. Kho local ở data/eod-v12, không đưa payload lớn vào Git.
