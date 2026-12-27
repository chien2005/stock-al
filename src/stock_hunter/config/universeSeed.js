/**
 * AI STOCK HUNTER V6.0 - Seed Universe (136 mã thuộc 17 nhóm ngành chủ lực — Đầy đủ 100% Rổ VN30)
 * Lưu ý:
 * - Bao phủ trọn vẹn 30/30 cổ phiếu VN30 hiện hành (kể cả TCX, MCH đã chuyển sàn HOSE, BSR, VPL, LPB...)
 *   cùng >100 cổ phiếu đầu ngành & thanh khoản chủ lực trên HOSE / HNX.
 * - Từng mã phải đi qua Universe Hard Gates (status, adaptive liquidity, lịch sử nến, quality profile)
 *   và bộ phân tầng V6 (Tầng 1 T+ DNA | Tầng 2 Trung hạn Định giá | Tầng 3 Bắt đáy sớm Buffett).
 */

const VN30_DEFAULT_SYMBOLS = [
  'ACB', 'BID', 'BSR', 'CTG', 'FPT', 'GAS', 'GVR', 'HDB', 'HPG', 'LPB',
  'MBB', 'MCH', 'MSN', 'MWG', 'SAB', 'SHB', 'SSB', 'SSI', 'STB', 'TCB',
  'TCX', 'VCB', 'VHM', 'VIB', 'VIC', 'VJC', 'VNM', 'VPB', 'VPL', 'VRE',
];

const VN30_DEFAULT_SET = new Set(VN30_DEFAULT_SYMBOLS);

const SEED_GROUPS = [
  {
    sector: 'Ngân hàng',
    sectorCode: 'BANK',
    riskCluster: 'FINANCE_CREDIT',
    exchangeDefault: 'HOSE',
    symbols: ['VCB', 'BID', 'CTG', 'TCB', 'MBB', 'VPB', 'ACB', 'STB', 'HDB', 'VIB', 'TPB', 'SHB', 'LPB', 'OCB', 'MSB', 'EIB', 'SSB', 'NAB', 'BAB', 'BVB'],
  },
  {
    sector: 'Chứng khoán',
    sectorCode: 'SECURITIES',
    riskCluster: 'FINANCE_CREDIT',
    exchangeDefault: 'HOSE',
    symbols: ['SSI', 'TCX', 'VCI', 'HCM', 'VND', 'SHS', 'MBS', 'FTS', 'BSI', 'CTS', 'VDS', 'ORS', 'VIX', 'TVS'],
  },
  {
    sector: 'Bảo hiểm',
    sectorCode: 'INSURANCE',
    riskCluster: 'FINANCE_DEFENSIVE',
    exchangeDefault: 'HOSE',
    symbols: ['BVH', 'PVI', 'BMI', 'MIG'],
  },
  {
    sector: 'BĐS nhà ở / thương mại',
    sectorCode: 'REAL_ESTATE',
    riskCluster: 'REAL_ESTATE_CYCLE',
    exchangeDefault: 'HOSE',
    symbols: ['VIC', 'VHM', 'VRE', 'KDH', 'NLG', 'HDG', 'DXG', 'PDR', 'DIG', 'NVL', 'CEO', 'HDC', 'TCH'],
  },
  {
    sector: 'BĐS khu công nghiệp',
    sectorCode: 'INDUSTRIAL_RE',
    riskCluster: 'INDUSTRIAL_FDI',
    exchangeDefault: 'HOSE',
    symbols: ['BCM', 'KBC', 'IDC', 'SZC', 'SIP', 'VGC', 'LHG', 'NTC', 'TIP', 'D2D'],
  },
  {
    sector: 'Thực phẩm / Tiêu dùng thiết yếu',
    sectorCode: 'CONSUMER_STAPLES',
    riskCluster: 'CONSUMER_DOMESTIC',
    exchangeDefault: 'HOSE',
    symbols: ['VNM', 'MCH', 'MSN', 'SAB', 'QNS', 'SBT', 'KDC', 'DBC', 'PAN', 'VHC', 'ANV', 'FMC'],
  },
  {
    sector: 'Bán lẻ / Tiêu dùng không thiết yếu',
    sectorCode: 'RETAIL',
    riskCluster: 'CONSUMER_DOMESTIC',
    exchangeDefault: 'HOSE',
    symbols: ['MWG', 'PNJ', 'FRT', 'DGW', 'PET', 'HAX'],
  },
  {
    sector: 'Công nghệ / Viễn thông',
    sectorCode: 'TECH',
    riskCluster: 'TECH_GROWTH',
    exchangeDefault: 'HOSE',
    symbols: ['FPT', 'CMG', 'CTR', 'VGI', 'FOX', 'ELC'],
  },
  {
    sector: 'Dầu khí / Nhiên liệu',
    sectorCode: 'OIL_GAS',
    riskCluster: 'ENERGY_COMMODITY',
    exchangeDefault: 'HOSE',
    symbols: ['GAS', 'PLX', 'BSR', 'PVS', 'PVD', 'PVT', 'PVB', 'PVC'],
  },
  {
    sector: 'Cảng biển / Logistics',
    sectorCode: 'SEAPORT',
    riskCluster: 'EXPORT_LOGISTICS',
    exchangeDefault: 'HOSE',
    symbols: ['GMD', 'VTP', 'HAH', 'VSC', 'SCS', 'SGP', 'VOS', 'VTO'],
  },
  {
    sector: 'Thép / Vật liệu',
    sectorCode: 'STEEL_MAT',
    riskCluster: 'MATERIALS_CYCLE',
    exchangeDefault: 'HOSE',
    symbols: ['HPG', 'BMP', 'HSG', 'NKG', 'VGS', 'HT1', 'BCC'],
  },
  {
    sector: 'Hạ tầng / Xây dựng',
    sectorCode: 'INFRASTRUCTURE',
    riskCluster: 'PUBLIC_INVESTMENT',
    exchangeDefault: 'HOSE',
    symbols: ['CTD', 'HHV', 'VCG', 'PC1', 'CII', 'FCN', 'HBC'],
  },
  {
    sector: 'Điện / Nước',
    sectorCode: 'UTILITIES',
    riskCluster: 'UTILITIES_DEFENSIVE',
    exchangeDefault: 'HOSE',
    symbols: ['REE', 'POW', 'NT2', 'GEG', 'QTP', 'BWE', 'TDM'],
  },
  {
    sector: 'Hóa chất / Phân bón / Cao su',
    sectorCode: 'CHEMICALS',
    riskCluster: 'MATERIALS_CYCLE',
    exchangeDefault: 'HOSE',
    symbols: ['DGC', 'GVR', 'DPM', 'DCM', 'CSV', 'PHR'],
  },
  {
    sector: 'Dệt may / Xuất khẩu',
    sectorCode: 'TEXTILE_EXPORT',
    riskCluster: 'EXPORT_LOGISTICS',
    exchangeDefault: 'HOSE',
    symbols: ['MSH', 'TNG'],
  },
  {
    sector: 'Dược / Y tế',
    sectorCode: 'HEALTHCARE',
    riskCluster: 'UTILITIES_DEFENSIVE',
    exchangeDefault: 'HOSE',
    symbols: ['DHG', 'IMP', 'DBD'],
  },
  {
    sector: 'Hàng không / Du lịch',
    sectorCode: 'AVIATION_TRAVEL',
    riskCluster: 'TRAVEL_SERVICES',
    exchangeDefault: 'HOSE',
    symbols: ['HVN', 'VJC', 'VPL'],
  },
];

// Ghi đè sàn giao dịch cụ thể cho các mã HNX/UPCoM trong seed (để Calendar & TickRules áp đúng quy chuẩn)
// V6.0: MCH & BSR đã niêm yết chính thức trên HOSE và vào rổ VN30!
const EXCHANGE_OVERRIDES = {
  SHS: 'HNX', MBS: 'HNX', CEO: 'HNX', IDC: 'HNX', PVS: 'HNX', PVB: 'HNX', PVC: 'HNX',
  VGS: 'HNX', BCC: 'HNX', BAB: 'HNX', BVB: 'HNX', TNG: 'HNX',
  QNS: 'UPCOM', VGI: 'UPCOM', FOX: 'UPCOM', QTP: 'UPCOM', SGP: 'UPCOM',
};

// Nhãn risk cluster riêng cho các hệ sinh thái có tương quan chéo cao
const CLUSTER_OVERRIDES = {
  VIC: 'VINGROUP_ECOSYSTEM',
  VHM: 'VINGROUP_ECOSYSTEM',
  VRE: 'VINGROUP_ECOSYSTEM',
  VPL: 'VINGROUP_ECOSYSTEM',
  GVR: 'INDUSTRIAL_FDI',
  PHR: 'INDUSTRIAL_FDI',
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
        trackOnly: exchange === 'UPCOM', // Tách riêng 5 mã UPCoM (chỉ theo dõi, không tính lỗi coverage HOSE/HNX)
        riskCluster: CLUSTER_OVERRIDES[symbol] || group.riskCluster,
        isSeed: true,
      });
    }
  }

  // Sắp xếp ưu tiên 30 mã VN30 đứng đầu danh sách xử lý & hiển thị trước, sau đó tới các ngành chủ lực
  const all = Array.from(map.values());
  all.sort((a, b) => {
    if (a.isVn30 !== b.isVn30) return a.isVn30 ? -1 : 1;
    return 0;
  });
  return all;
}

const SEED_INSTRUMENTS = buildSeedInstruments();
const SEED_MAP = new Map(SEED_INSTRUMENTS.map(item => [item.symbol, item]));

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
  SEED_GROUPS,
  SEED_INSTRUMENTS,
  SEED_MAP,
  EXCHANGE_OVERRIDES,
  getInstrumentMeta,
  mergeDynamicVn30Instruments,
};
