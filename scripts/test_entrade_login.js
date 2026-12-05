require('dotenv').config();
const EntradeClient = require('../src/entrade/entradeClient');

async function testEntradeLogin() {
  const client = new EntradeClient();
  console.log(`🔐 Kiểm tra đăng nhập Entrade [${client.env}]...`);

  const loginRes = await client.login();
  if (!loginRes.success || !client.token) {
    console.error('❌ LOGIN THẤT BẠI:', loginRes.error || 'Không nhận được JWT token');
    process.exit(1);
  }

  const balance = await client.getAccountBalance();
  const deals = await client.getDeals();
  const orders = await client.getOrders();

  console.log('✅ LOGIN THÀNH CÔNG!');
  console.log('   • Môi trường:', client.env);
  console.log('   • Chủ tài khoản:', client.ownerName || 'N/A', `(${client.loggedInUsername || 'N/A'})`);
  console.log('   • Investor ID:', client.investorId);
  console.log('   • Gói ký quỹ ID:', client.bankMarginPortfolioId);
  console.log('   • TLS Fallback:', client._useInsecureTls ? 'Đang bật (đã vượt lỗi chứng chỉ)' : 'Chuẩn HTTPS');
  console.log('   • Tổng tiền:', Number(balance.totalCash || 0).toLocaleString('vi-VN'), 'đ');
  console.log('   • Khả dụng:', Number(balance.availableCash || 0).toLocaleString('vi-VN'), 'đ');
  console.log('   • Vị thế đang mở:', Array.isArray(deals) ? deals.length : 0);
  console.log('   • Lệnh trong ngày:', Array.isArray(orders) ? orders.length : 0);
}

testEntradeLogin().catch((err) => {
  console.error('💥 Lỗi không mong muốn khi test login:', err.message);
  process.exit(1);
});
