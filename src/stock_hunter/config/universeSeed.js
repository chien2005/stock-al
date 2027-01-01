/**
 * AI STOCK HUNTER V6.1 - Seed Universe (149 mã nền duy nhất thuộc 17 nhóm nghiên cứu — Đầy đủ 100% Rổ VN30)
 * Giữ trọn 148 mã cũ + TCX (Chứng khoán Kỹ Thương, phân biệt rõ với TCB) = 149 mã nền M = 149.
 * Bao phủ 31 mã cốt lõi, nhóm Viettel (VGI, CTR, VTP, VTK, MBB) và danh sách quét phụ ngoài mẫu.
 * Lưu ý: 30 mã VN30 luôn được sắp đứng đầu SEED_INSTRUMENTS (bất biến V60-01).
 */

const VN30_DEFAULT_SYMBOLS = [
  'ACB', 'BID', 'BSR', 'CTG', 'FPT', 'GAS', 'GVR', 'HDB', 'HPG', 'LPB',
  'MBB', 'MCH', 'MSN', 'MWG', 'SAB', 'SHB', 'SSB', 'SSI', 'STB', 'TCB',
  'TCX', 'VCB', 'VHM', 'VIB', 'VIC', 'VJC', 'VNM', 'VPB', 'VPL', 'VRE',
];

const VN30_DEFAULT_SET = new Set(VN30_DEFAULT_SYMBOLS);

const CORE_31_SYMBOLS = [
  'MSB', 'NAB', 'VNM', 'VPL', 'HVN', 'VJC', 'MSN', 'SSI', 'CTG', 'VRE',
  'TCB', 'VPB', 'PVD', 'SHS', 'HPG', 'BSR', 'VIC', 'GAS', 'VHM', 'CTS',
  'FPT', 'MBB', 'MWG', 'VIX', 'VCB', 'PLX', 'BID', 'CTR', 'VGI', 'VTP', 'VTK',
];

const VIETTEL_GROUP_SYMBOLS = ['VGI', 'CTR', 'VTP', 'VTK', 'MBB'];

const SEED_GROUPS = [
  {
    sector: 'Ngân hàng',
    sectorCode: 'BANK',
    riskCluster: 'FINANCE_CREDIT',
    exchangeDefault: 'HOSE',
    symbols: ['MSB', 'NAB', 'CTG', 'TCB', 'VPB', 'MBB', 'VCB', 'BID', 'ACB', 'STB', 'HDB', 'VIB', 'LPB', 'SHB', 'EIB', 'OCB', 'TPB', 'SSB'],
  },
  {
    sector: 'Chứng khoán',
    sectorCode: 'SECURITIES',
    riskCluster: 'FINANCE_CREDIT',
    exchangeDefault: 'HOSE',
    symbols: ['SSI', 'SHS', 'CTS', 'VIX', 'VCI', 'HCM', 'VND', 'FTS', 'BSI', 'MBS', 'ORS', 'VDS', 'AGR', 'TVS', 'TCX'],
  },
  {
    sector: 'Bảo hiểm',
    sectorCode: 'INSURANCE',
    riskCluster: 'FINANCE_DEFENSIVE',
    exchangeDefault: 'HOSE',
    symbols: ['BVH', 'PVI', 'BMI', 'BIC'],
  },
  {
    sector: 'Bất động sản, tập đoàn đa ngành',
    sectorCode: 'REAL_ESTATE',
    riskCluster: 'REAL_ESTATE_CYCLE',
    exchangeDefault: 'HOSE',
    symbols: ['VIC', 'VHM', 'VRE', 'KDH', 'NLG', 'DXG', 'PDR', 'NVL', 'DIG', 'HDC', 'CEO', 'TCH', 'KHG'],
  },
  {
    sector: 'Khu công nghiệp và cao su',
    sectorCode: 'INDUSTRIAL_RE',
    riskCluster: 'INDUSTRIAL_FDI',
    exchangeDefault: 'HOSE',
    symbols: ['KBC', 'IDC', 'BCM', 'SZC', 'SIP', 'GVR', 'PHR', 'DPR'],
  },
  {
    sector: 'Xây dựng, hạ tầng và đầu tư công',
    sectorCode: 'INFRASTRUCTURE',
    riskCluster: 'PUBLIC_INVESTMENT',
    exchangeDefault: 'HOSE',
    symbols: ['CTD', 'VCG', 'HHV', 'C4G', 'FCN', 'LCG', 'CII', 'PC1'],
  },
  {
    sector: 'Thép, kim loại và vật liệu',
    sectorCode: 'STEEL_MAT',
    riskCluster: 'MATERIALS_CYCLE',
    exchangeDefault: 'HOSE',
    symbols: ['HPG', 'HSG', 'NKG', 'VGS', 'VGC', 'HT1', 'KSB', 'BMP', 'NTP'],
  },
  {
    sector: 'Dầu khí và nhiên liệu',
    sectorCode: 'OIL_GAS',
    riskCluster: 'ENERGY_COMMODITY',
    exchangeDefault: 'HOSE',
    symbols: ['PVD', 'BSR', 'GAS', 'PLX', 'PVS', 'PVT', 'PVB', 'OIL', 'PVC'],
  },
  {
    sector: 'Điện, nước và tiện ích',
    sectorCode: 'UTILITIES',
    riskCluster: 'UTILITIES_DEFENSIVE',
    exchangeDefault: 'HOSE',
    symbols: ['POW', 'REE', 'NT2', 'GEG', 'HDG', 'BWE', 'TDM', 'PPC'],
  },
  {
    sector: 'Công nghệ, viễn thông và thiết bị',
    sectorCode: 'TECH',
    riskCluster: 'TECH_GROWTH',
    exchangeDefault: 'HOSE',
    symbols: ['FPT', 'CTR', 'VGI', 'VTK', 'CMG', 'FOX', 'ELC', 'GEX', 'GEE'],
  },
  {
    sector: 'Bán lẻ, phân phối và hàng tiêu dùng',
    sectorCode: 'RETAIL',
    riskCluster: 'CONSUMER_DOMESTIC',
    exchangeDefault: 'HOSE',
    symbols: ['MWG', 'MSN', 'PNJ', 'FRT', 'DGW', 'PET', 'MCH', 'SAB', 'VNM'],
  },
  {
    sector: 'Nông nghiệp, thực phẩm và thủy sản',
    sectorCode: 'CONSUMER_STAPLES',
    riskCluster: 'CONSUMER_DOMESTIC',
    exchangeDefault: 'HOSE',
    symbols: ['DBC', 'BAF', 'HAG', 'PAN', 'QNS', 'SBT', 'VHC', 'ANV', 'FMC'],
  },
  {
    sector: 'Hóa chất và phân bón',
    sectorCode: 'CHEMICALS',
    riskCluster: 'MATERIALS_CYCLE',
    exchangeDefault: 'HOSE',
    symbols: ['DGC', 'DPM', 'DCM', 'CSV', 'LAS', 'DDV'],
  },
  {
    sector: 'Hàng không, du lịch và dịch vụ sân bay',
    sectorCode: 'AVIATION_TRAVEL',
    riskCluster: 'TRAVEL_SERVICES',
    exchangeDefault: 'HOSE',
    symbols: ['HVN', 'VJC', 'VPL', 'ACV', 'AST', 'SCS'],
  },
  {
    sector: 'Cảng biển, vận tải và logistics',
    sectorCode: 'SEAPORT',
    riskCluster: 'EXPORT_LOGISTICS',
    exchangeDefault: 'HOSE',
    symbols: ['VTP', 'GMD', 'HAH', 'VSC', 'VOS', 'VNA', 'PHP'],
  },
  {
    sector: 'Dệt may và xuất khẩu',
    sectorCode: 'TEXTILE_EXPORT',
    riskCluster: 'EXPORT_LOGISTICS',
    exchangeDefault: 'HOSE',
    symbols: ['TNG', 'TCM', 'MSH', 'VGT', 'GIL', 'PTB'],
  },
  {
    sector: 'Dược phẩm và y tế',
    sectorCode: 'HEALTHCARE',
    riskCluster: 'UTILITIES_DEFENSIVE',
    exchangeDefault: 'HOSE',
    symbols: ['DHG', 'IMP', 'DBD', 'DCL', 'TNH'],
  },
];

// Ghi đè sàn giao dịch cụ thể (đối chiếu VPS thực tế 2026-12-31):
// Lưu ý: các mã HNX lịch sử (SHS, MBS, CEO, IDC, PVS, PVB, PVC, VGS, TNG, PVI, NTP, LAS...) được VPS gắn `mc: 10 / STO` ở phiên 31/12/2026
// với biên độ ±7%, nhưng giữ metadata sàn gốc cho đến khi đối chiếu HNX/HOSE chính thức; 11 mã UPX giữ UPCOM.
const EXCHANGE_OVERRIDES = {
  SHS: 'HNX', MBS: 'HNX', CEO: 'HNX', IDC: 'HNX', PVS: 'HNX', PVB: 'HNX', PVC: 'HNX',
  VGS: 'HNX', BCC: 'HNX', BAB: 'HNX', BVB: 'HNX', TNG: 'HNX', PVI: 'HNX', NTP: 'HNX',
  LAS: 'HNX', HUT: 'HNX', BVS: 'HNX',
  C4G: 'UPCOM', OIL: 'UPCOM', VGI: 'UPCOM', VTK: 'UPCOM', FOX: 'UPCOM',
  QNS: 'UPCOM', DDV: 'UPCOM', ACV: 'UPCOM', VNA: 'UPCOM', PHP: 'UPCOM', VGT: 'UPCOM',
  QTP: 'UPCOM', SGP: 'UPCOM',
};

// Nhãn risk cluster riêng cho các hệ sinh thái có tương quan chéo cao
const CLUSTER_OVERRIDES = {
  VIC: 'VINGROUP_ECOSYSTEM',
  VHM: 'VINGROUP_ECOSYSTEM',
  VRE: 'VINGROUP_ECOSYSTEM',
  VPL: 'VINGROUP_ECOSYSTEM',
  GVR: 'INDUSTRIAL_FDI',
  PHR: 'INDUSTRIAL_FDI',
  DPR: 'INDUSTRIAL_FDI',
  DGC: 'TECH_CHEMICAL_EXPORT',
};

function buildSeedInstruments() {
  const map = new Map();
  for (const group of SEED_GROUPS) {
    for (const symbol of group.symbols) {
      const exchange = EXCHANGE_OVERRIDES[symbol] || group.exchangeDefault;
      map.set(symbol, {
        symbol,
        sector: group.sector,
        sectorCode: group.sectorCode,
        exchange,
        isVn30: VN30_DEFAULT_SET.has(symbol),
        isCore31: CORE_31_SYMBOLS.includes(symbol),
        isViettelGroup: VIETTEL_GROUP_SYMBOLS.includes(symbol),
        trackOnly: exchange === 'UPCOM',
        riskCluster: CLUSTER_OVERRIDES[symbol] || group.riskCluster,
        isSeed: true,
      });
    }
  }

  // Sắp xếp ưu tiên 30 mã VN30 đứng đầu danh sách xử lý & hiển thị trước
  const all = Array.from(map.values());
  all.sort((a, b) => {
    if (a.isVn30 !== b.isVn30) return a.isVn30 ? -1 : 1;
    return 0;
  });
  return all;
}

const SEED_INSTRUMENTS = buildSeedInstruments();
const SEED_MAP = new Map(SEED_INSTRUMENTS.map(item => [item.symbol, item]));

// Danh sách ứng viên quét phụ ngoài M (chỉ cổ phiếu cơ sở thanh khoản, KHÔNG CW/ETF/trái phiếu/phái sinh)
const RAW_EXTRA_CANDIDATES = [
  { symbol: 'KDC', sector: 'Thực phẩm', sectorCode: 'CONSUMER_STAPLES', exchange: 'HOSE' },
  { symbol: 'HAX', sector: 'Bán lẻ', sectorCode: 'RETAIL', exchange: 'HOSE' },
  { symbol: 'MIG', sector: 'Bảo hiểm', sectorCode: 'INSURANCE', exchange: 'HOSE' },
  { symbol: 'LHG', sector: 'KCN', sectorCode: 'INDUSTRIAL_RE', exchange: 'HOSE' },
  { symbol: 'NTC', sector: 'KCN', sectorCode: 'INDUSTRIAL_RE', exchange: 'HOSE' },
  { symbol: 'TIP', sector: 'KCN', sectorCode: 'INDUSTRIAL_RE', exchange: 'HOSE' },
  { symbol: 'D2D', sector: 'KCN', sectorCode: 'INDUSTRIAL_RE', exchange: 'HOSE' },
  { symbol: 'QTP', sector: 'Điện', sectorCode: 'UTILITIES', exchange: 'UPCOM' },
  { symbol: 'SGP', sector: 'Cảng biển', sectorCode: 'SEAPORT', exchange: 'UPCOM' },
  { symbol: 'VTO', sector: 'Vận tải', sectorCode: 'SEAPORT', exchange: 'HOSE' },
  { symbol: 'BCC', sector: 'Vật liệu', sectorCode: 'STEEL_MAT', exchange: 'HNX' },
  { symbol: 'BVB', sector: 'Ngân hàng', sectorCode: 'BANK', exchange: 'HNX' },
  { symbol: 'BAB', sector: 'Ngân hàng', sectorCode: 'BANK', exchange: 'HNX' },
  { symbol: 'BVS', sector: 'Chứng khoán', sectorCode: 'SECURITIES', exchange: 'HNX' },
  { symbol: 'HUT', sector: 'Hạ tầng', sectorCode: 'INFRASTRUCTURE', exchange: 'HNX' },
  { symbol: 'DPG', sector: 'Xây dựng', sectorCode: 'INFRASTRUCTURE', exchange: 'HOSE' },
  { symbol: 'SZL', sector: 'KCN', sectorCode: 'INDUSTRIAL_RE', exchange: 'HOSE' },
  { symbol: 'AGG', sector: 'BĐS', sectorCode: 'REAL_ESTATE', exchange: 'HOSE' },
  { symbol: 'NTL', sector: 'BĐS', sectorCode: 'REAL_ESTATE', exchange: 'HOSE' },
  { symbol: 'CRE', sector: 'BĐS', sectorCode: 'REAL_ESTATE', exchange: 'HOSE' },
  { symbol: 'SCR', sector: 'BĐS', sectorCode: 'REAL_ESTATE', exchange: 'HOSE' },
  { symbol: 'EVF', sector: 'Tài chính', sectorCode: 'SECURITIES', exchange: 'HOSE' },
  { symbol: 'VAB', sector: 'Ngân hàng', sectorCode: 'BANK', exchange: 'HOSE' },
  { symbol: 'NVB', sector: 'Ngân hàng', sectorCode: 'BANK', exchange: 'HNX' },
  { symbol: 'CTG', sector: 'Ngân hàng', sectorCode: 'BANK', exchange: 'HOSE' }, // deduped below
  { symbol: 'HBC', sector: 'Xây dựng', sectorCode: 'INFRASTRUCTURE', exchange: 'HOSE' },
  { symbol: 'PLC', sector: 'Hóa chất', sectorCode: 'CHEMICALS', exchange: 'HNX' },
  { symbol: 'BFC', sector: 'Phân bón', sectorCode: 'CHEMICALS', exchange: 'HOSE' },
  { symbol: 'VSH', sector: 'Điện', sectorCode: 'UTILITIES', exchange: 'HOSE' },
  { symbol: 'PGV', sector: 'Điện', sectorCode: 'UTILITIES', exchange: 'HOSE' },
  { symbol: 'TV2', sector: 'Xây dựng', sectorCode: 'INFRASTRUCTURE', exchange: 'HOSE' },
  { symbol: 'DHA', sector: 'Vật liệu', sectorCode: 'STEEL_MAT', exchange: 'HOSE' },
  { symbol: 'PAC', sector: 'Hóa chất', sectorCode: 'CHEMICALS', exchange: 'HOSE' },
  { symbol: 'VFG', sector: 'Nông nghiệp', sectorCode: 'CONSUMER_STAPLES', exchange: 'HOSE' },
  { symbol: 'IDI', sector: 'Thủy sản', sectorCode: 'CONSUMER_STAPLES', exchange: 'HOSE' },
];

const EXTRA_SCAN_CANDIDATES = RAW_EXTRA_CANDIDATES
  .filter(item => !SEED_MAP.has(item.symbol))
  .map(item => ({
    ...item,
    isVn30: false,
    isCore31: false,
    isOutOfSample: true,
    trackOnly: item.exchange === 'UPCOM',
    riskCluster: 'OUT_OF_SAMPLE',
    isSeed: false,
  }));

function getInstrumentMeta(symbol) {
  return SEED_MAP.get(symbol) || {
    symbol,
    sector: 'Khác',
    sectorCode: 'OTHER',
    exchange: EXCHANGE_OVERRIDES[symbol] || 'HOSE',
    isVn30: VN30_DEFAULT_SET.has(symbol),
    riskCluster: CLUSTER_OVERRIDES[symbol] || 'OTHER',
    isSeed: false,
  };
}

/**
 * Đồng bộ danh sách VN30 động từ sàn (vn30Resolver) vào tập Universe runtime:
 * Đảm bảo nếu HOSE thêm mã mới vào VN30 trong kỳ cơ cấu mà chưa có trong seed tĩnh thì vẫn tự động có mặt.
 */
function mergeDynamicVn30Instruments(liveVn30Symbols = []) {
  if (!Array.isArray(liveVn30Symbols) || liveVn30Symbols.length === 0) {
    return SEED_INSTRUMENTS;
  }
  const liveSet = new Set(liveVn30Symbols.map(s => String(s || '').trim().toUpperCase()).filter(Boolean));
  const merged = SEED_INSTRUMENTS.map(inst => ({
    ...inst,
    isVn30: inst.isVn30 || liveSet.has(inst.symbol),
  }));
  const existingSyms = new Set(merged.map(i => i.symbol));
  for (const sym of liveSet) {
    if (!existingSyms.has(sym)) {
      merged.unshift({
        symbol: sym,
        sector: 'VN30 Cơ cấu mới',
        sectorCode: 'VN30_NEW',
        exchange: 'HOSE',
        isVn30: true,
        trackOnly: false,
        riskCluster: CLUSTER_OVERRIDES[sym] || 'VN30_CORE',
        isSeed: true,
      });
    }
  }
  return merged;
}

module.exports = {
  VN30_DEFAULT_SYMBOLS,
  VN30_DEFAULT_SET,
  CORE_31_SYMBOLS,
  VIETTEL_GROUP_SYMBOLS,
  SEED_GROUPS,
  SEED_INSTRUMENTS,
  SEED_MAP,
  EXCHANGE_OVERRIDES,
  EXTRA_SCAN_CANDIDATES,
  getInstrumentMeta,
  mergeDynamicVn30Instruments,
};
