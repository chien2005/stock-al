# Trường dữ liệu
| Trường | Cách dùng | Giới hạn |
|---|---|---|
| CHART_CODE / SYMBOL | Ánh xạ alias sang mã vật lý; yêu cầu duy nhất | Mapping hiện tại thiếu lịch sử hiệu lực |
| sym | So khớp đúng mã trong snapshot | Không dùng bản ghi đầu thay thế |
| lastPrice / lot | Giá khớp và lượng lũy kế, so với nến cuối | Trùng số không chứng minh nguồn đã final |
| fBVol / fSVolume | Mua/bán khối ngoại theo mã; net bằng hiệu | Quote VPS thiếu timestamp phiên đã xác minh |
| oi / oichange | OI từng mã và delta nhà cung cấp | Chênh OI báo cáo từ hai phiên kề cùng mã; thiếu trước để trống |
| OHLCV.t/o/h/l/c/v | Nến ngày qua adapter biểu đồ, giờ Việt Nam | Alias liên tục chưa có lịch back-adjust đã xác minh |
| TD, vị thế ròng, settlement | Chưa có nguồn đã xác minh | Không suy ra từ OI hay 35% của khối ngoại |

Nguồn và lịch trong cấu hình chưa được đối chiếu với bản tin chính thức HNX/VSDC trong lần chạy offline.
