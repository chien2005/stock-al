/**
 * AI STOCK HUNTER V5.2 - 24/7 Realtime Global & Vietnam Breaking News Radar
 *
 * Khắc phục triệt để độ trễ 10h-24h của bản cũ:
 * 1. Nạp trực tiếp nguồn tin nóng Tier-1 Quốc tế (FinancialJuice squawk, CNBC Finance/Top/World/Economy/Asia/Tech,
 *    SeekingAlpha MarketCurrents, MarketWatch, BBC World/Business, OilPrice, Google News 1h) — KHÔNG chờ báo VN dịch lại!
 * 2. Kết hợp nguồn nhanh nội địa VN (CafeF, VnExpress, VnEconomy, Vietstock, TNCK, Google News VN).
 * 3. Bộ parse pubDate nghiêm ngặt (không bao giờ gán Date.now() cho bài thiếu/lỗi ngày đăng) + ETag/304 siêu nhanh.
 * 4. Freshness Gate nghiêm ngặt khi bắn Telegram Breaking Push:
 *    - Tin Quốc tế: CHỈ bắn nóng nếu đăng trong <= 45 phút (cold-boot <= 20 phút).
 *    - Tin Việt Nam: CHỈ bắn nóng nếu đăng trong <= 75 phút (cold-boot <= 30 phút).
 *    - Tin cũ hơn 45-75p (trong 24h) chỉ lưu vào activeCatalysts cho Stock Hunter T+ & lệnh /news, TUYỆT ĐỐI không bắn "TIN NÓNG"!
 * 5. Chống trùng chéo nguồn & chéo ngôn ngữ (EN -> VI 10h sau): Canonical Event Key + Jaccard similarity 12h.
 * 6. Tầng 2 AI siêu tốc (Gemini 2.5 Flash xoay key -> OpenRouter -> Bilingual Rule Fallback): dịch tiêu đề EN->VI + map ngành/mã VN.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const { config } = require('../../config');
const { SEED_INSTRUMENTS, SEED_GROUPS } = require('../config/universeSeed');
const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');

const DATA_DIR = path.join(__dirname, '..', '..', '..', 'data');
const CATALYST_FILE = path.join(DATA_DIR, 'sh_news_catalysts.json');
const NOTES_FILE = path.join(DATA_DIR, 'sh_news_notes.json');
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'application/rss+xml, application/xml, text/xml, application/json, */*',
};

/**
 * Danh sách nguồn RSS đã live-benchmark tốc độ <700ms & độ tươi thực tế (HTTP 200)
 */
const RSS_FEEDS = [
  // ── TIER 1: GLOBAL REALTIME WIRES (English — Zero Translation Delay) ──
  { source: 'FinancialJuice', region: 'GLOBAL', tier: 1, maxItems: 25, url: 'https://www.financialjuice.com/feed.ashx?xy=rss' },
  { source: 'CNBC_Finance',   region: 'GLOBAL', tier: 1, maxItems: 20, url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=10000664' },
  { source: 'CNBC_Top',       region: 'GLOBAL', tier: 1, maxItems: 20, url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114' },
  { source: 'CNBC_World',     region: 'GLOBAL', tier: 1, maxItems: 20, url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100727362' },
  { source: 'CNBC_Economy',   region: 'GLOBAL', tier: 1, maxItems: 15, url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258' },
  { source: 'CNBC_Asia',      region: 'GLOBAL', tier: 1, maxItems: 15, url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=19832390' },
  { source: 'CNBC_Tech',      region: 'GLOBAL', tier: 1, maxItems: 15, url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=19854910' },
  { source: 'SA_Currents',    region: 'GLOBAL', tier: 1, maxItems: 12, url: 'https://seekingalpha.com/market_currents.xml' },
  { source: 'MW_Top',         region: 'GLOBAL', tier: 1, maxItems: 15, url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories' },
  { source: 'BBC_World',      region: 'GLOBAL', tier: 1, maxItems: 15, url: 'https://feeds.bbci.co.uk/news/world/rss.xml' },
  { source: 'BBC_Business',   region: 'GLOBAL', tier: 1, maxItems: 15, url: 'https://feeds.bbci.co.uk/news/business/rss.xml' },
  { source: 'OilPrice',       region: 'GLOBAL', tier: 1, maxItems: 10, url: 'https://oilprice.com/rss/main' },
  {
    source: 'GNews_Global_1h',
    region: 'GLOBAL',
    tier: 1,
    maxItems: 20,
    url: 'https://news.google.com/rss/search?q=(Fed+OR+FOMC+OR+BOJ+OR+ECB+OR+PBOC+OR+CPI+OR+tariff+OR+OPEC+OR+missile+OR+ceasefire+OR+sanctions+OR+recession)+when:1h&hl=en-US&gl=US&ceid=US:en',
  },
  {
    source: 'GNews_WorldBiz',
    region: 'GLOBAL',
    tier: 1,
    maxItems: 20,
    url: 'https://news.google.com/rss/headlines/section/topic/BUSINESS?hl=en-US&gl=US&ceid=US:en',
  },

  // ── TIER 2: VIETNAM DOMESTIC FAST FEEDS ──
  { source: 'CafeF_CK',     region: 'VN', tier: 2, maxItems: 18, url: 'https://cafef.vn/thi-truong-chung-khoan.rss' },
  { source: 'CafeF_VM',     region: 'VN', tier: 2, maxItems: 18, url: 'https://cafef.vn/vi-mo-dau-tu.rss' },
  { source: 'CafeF_QT',     region: 'VN', tier: 2, maxItems: 15, url: 'https://cafef.vn/tai-chinh-quoc-te.rss' },
  { source: 'VnExpress_KD', region: 'VN', tier: 2, maxItems: 18, url: 'https://vnexpress.net/rss/kinh-doanh.rss' },
  { source: 'VnExpress_TG', region: 'VN', tier: 2, maxItems: 15, url: 'https://vnexpress.net/rss/the-gioi.rss' },
  { source: 'VnEconomy_CK', region: 'VN', tier: 2, maxItems: 18, url: 'https://vneconomy.vn/chung-khoan.rss' },
  { source: 'Vietstock_TT', region: 'VN', tier: 2, maxItems: 18, url: 'https://vietstock.vn/830/chung-khoan/co-phieu.rss' },
  { source: 'TNCK_CK',      region: 'VN', tier: 2, maxItems: 15, url: 'https://www.tinnhanhchungkhoan.vn/rss/chung-khoan-1.rss' },
  {
    source: 'GNews_VN_2h',
    region: 'VN',
    tier: 2,
    maxItems: 18,
    url: 'https://news.google.com/rss/search?q=(VN-Index+OR+ch%E1%BB%A9ng+kho%C3%A1n+OR+NHNN+OR+t%E1%BB%B7+gi%C3%A1+OR+thu%E1%BA%BF+quan+OR+l%C3%A3i+su%E1%BA%A5t)+when:2h&hl=vi&gl=VN&ceid=VN:vi',
  },
];

// ── TỪ KHÓA TẦNG 1 (SONG NGỮ VI + EN) ──

const MACRO_KEYWORDS = [
  'chủ tịch nước', 'thủ tướng', 'tổng bí thư', 'đàm phán', 'thuế quan', 'thỏa thuận thương mại',
  'mỹ - việt', 'ngân hàng nhà nước', 'nhnn', 'lãi suất', 'room tín dụng', 'tỷ giá',
  'nâng hạng', 'ftse', 'msci', 'krx', 'đầu tư công', 'nghị định', 'luật đất đai',
  'fed', 'fomc', 'boj', 'ecb', 'pboc', 'lạm phát', 'cpi', 'pce', 'gdp', 'giá dầu', 'opec',
  'hrc', 'cước vận tải', 'thuế chống bán phá giá', 'tên lửa', 'không kích', 'ngừng bắn',
  'chiến tranh', 'trừng phạt', 'suy thoái', 'khủng hoảng', 'eo biển hormuz', 'biển đỏ',
];

const GLOBAL_CRITICAL_KEYWORDS = [
  // Central banks & monetary policy shocks
  'federal reserve', 'fomc', 'powell', 'rate cut', 'rate hike', 'raises rates', 'cuts rates',
  'holds rates', 'interest rate', 'bank of japan', 'boj ', 'ecb ', 'pboc', 'basis points',
  'emergency rate', 'quantitative tightening', 'quantitative easing', 'treasury yield',
  // Hard macro prints
  'us cpi', 'core cpi', 'cpi rises', 'cpi falls', 'cpi comes in', 'pce inflation', 'nonfarm payroll',
  'jobs report', 'unemployment rate', 'us gdp', 'recession', 'stagflation', 'inflation surges',
  'inflation cools', 'inflation hotter', 'inflation jumps',
  // Trade war / tariffs / sanctions / stimulus
  'tariff', 'tariffs', 'trade war', 'trade deal', 'export controls', 'chip ban', 'sanctions',
  'china stimulus', 'stimulus package', 'debt ceiling', 'government shutdown',
  // Geopolitical / war / energy shocks
  'missile', 'airstrike', 'air strike', 'strikes ', 'retaliatory strike', 'invasion', 'ceasefire',
  'peace deal', 'peace talks', 'nuclear', 'strait of hormuz', 'red sea', 'tanker attack',
  'opec+', 'opec ', 'oil surges', 'oil plunges', 'oil jumps', 'brent crude', 'crude oil',
  'gold hits record', 'gold surges', 'gold plunges',
  // Systemic market moves & mega-cap shocks
  'dow plunges', 'dow tumbles', 'dow surges', 's&p 500 plunges', 's&p 500 surges', 'nasdaq plunges',
  'nasdaq surges', 'wall street plunges', 'market sell-off', 'market selloff', 'flash crash',
  'circuit breaker', 'bank collapse', 'bank run', 'sovereign default', 'credit downgrade',
  'nvidia ', 'tsmc ', 'semiconductor', 'ai chips', 'vietnam tariff', 'vietnam trade',
];

const GLOBAL_MACRO_KEYWORDS = [
  'fed ', 'inflation', 'yields', 'dollar', 'dxy', 'yen', 'yuan', 'bitcoin', 'crypto',
  'trump', 'white house', 'pentagon', 'iran', 'israel', 'ukraine', 'russia', 'taiwan',
  'china economy', 'wall street', 's&p 500', 'nasdaq', 'dow jones', 'nikkei', 'hang seng',
  'oil', 'brent', 'wti', 'gold', 'shipping', 'freight', 'micron', 'apple', 'microsoft', 'alphabet',
];

const CORPORATE_BULL_KEYWORDS = [
  'lợi nhuận kỷ lục', 'lãi đột biến', 'trúng thầu', 'thỏa thuận hợp tác', 'ký hợp đồng lớn',
  'nâng mục tiêu', 'thoái vốn', 'mua lại cổ phiếu', 'm&a', 'phát hành thành công', 'vượt kế hoạch',
  'chính thức vận hành', 'mở rộng nhà máy', 'tăng trưởng mạnh', 'chia cổ tức khủng',
];

const CORPORATE_BEAR_KEYWORDS = [
  'khởi tố', 'bắt tạm giam', 'đình chỉ', 'hủy niêm yết', 'diện kiểm soát', 'cảnh báo',
  'thua lỗ nặng', 'lỗ kỷ lục', 'bị phạt', 'chậm trả trái phiếu', 'vi phạm công bố',
  'rút vốn mạnh', 'tạm dừng giao dịch', 'thanh tra', 'thu hồi đất', 'áp thuế',
];

const NOISE_PATTERNS = [
  /\btop \d+ things to watch\b/i,
  /\bthings to know before the market opens\b/i,
  /\bwhy this stock\b/i,
  /\bbest stocks to buy\b/i,
  /\bhow to invest\b/i,
  /\bretirement\b/i,
  /\bmillionaire\b/i,
  /\bpersonal finance\b/i,
  /\bcredit card\b/i,
  /\bmortgage rates today\b/i,
  /\bused car\b/i,
  /\bcelebrity\b/i,
  /\bmovie\b|\bbox office\b/i,
  /miễn visa|chạy bộ|gây sốt mạng|cụ ông|tử vi|phong thủy|hoa hậu|showbiz|bóng đá/i,
  /tổng hợp tuần|điểm tin cuối ngày|bản tin sáng|chứng khoán \d{4}:/i,
];

const SECTOR_KEYWORDS = {
  BANK: ['ngân hàng', 'tín dụng', 'lãi suất huy động', 'nợ xấu', 'nim', 'bank', 'banking', 'federal reserve', 'rate cut', 'rate hike', 'boj', 'ecb', 'yields'],
  SECURITIES: ['chứng khoán', 'krx', 'nâng hạng', 'thanh khoản sàn', 'margin', 'wall street', 's&p 500', 'nasdaq', 'dow ', 'rate cut'],
  REAL_ESTATE: ['bất động sản', 'luật đất đai', 'nhà ở xã hội', 'trái phiếu bđs', 'gỡ vướng pháp lý', 'rate cut', 'china stimulus'],
  INDUSTRIAL_RE: ['khu công nghiệp', 'vốn fdi', 'thuế quan', 'đàm phán thương mại', 'tariff', 'tariffs', 'trade deal', 'trade war', 'vietnam trade'],
  STEEL_MAT: ['thép', 'hrc', 'chống bán phá giá', 'quặng sắt', 'steel', 'iron ore', 'china stimulus', 'aluminum'],
  OIL_GAS: ['giá dầu', 'dầu thô', 'brent', 'lô b', 'ô môn', 'opec', 'crude oil', 'wti', 'oil ', 'hormuz', 'tanker', 'iran', 'energy'],
  TECH: ['trí tuệ nhân tạo', 'chip ai', 'bán dẫn', 'nvidia', 'chuyển đổi số', 'viễn thông', '5g', 'công nghệ thông tin', 'trung tâm dữ liệu', 'phần mềm', 'semiconductor', 'tsmc', 'micron', 'ai chips', 'chip ban', 'nasdaq'],
  SEAPORT: ['cảng biển', 'cước tàu', 'container', 'xuất nhập khẩu', 'biển đỏ', 'red sea', 'shipping', 'freight', 'tariff', 'hormuz'],
  INFRASTRUCTURE: ['đầu tư công', 'cao tốc', 'sân bay long thành', 'đường sắt'],
  CHEMICALS: ['phân bón', 'phốt pho', 'hóa chất', 'cao su', 'fertilizer', 'urea'],
};

const SECTOR_BELLWETHERS = {
  BANK: ['VCB', 'TCB', 'MBB', 'CTG', 'BID'],
  SECURITIES: ['SSI', 'VCI', 'HCM', 'VIX'],
  REAL_ESTATE: ['VHM', 'KDH', 'NLG', 'DXG'],
  INDUSTRIAL_RE: ['KBC', 'IDC', 'SZC', 'GVR'],
  STEEL_MAT: ['HPG', 'HSG', 'NKG'],
  OIL_GAS: ['GAS', 'PVD', 'PVS', 'BSR'],
  TECH: ['FPT', 'CMG'],
  SEAPORT: ['GMD', 'HAH', 'VSC'],
  INFRASTRUCTURE: ['VCG', 'HHV', 'CTD'],
  CHEMICALS: ['DGC', 'DCM', 'DPM'],
};

/**
 * Canonical Event Topic Rules — nhận diện CÙNG MỘT SỰ KIỆN xuyên ngôn ngữ (EN <-> VI)
 * Ví dụ: CNBC "Japan raises rates to 31-year high" (10:58) và VnEconomy "BOJ tăng lãi suất cao nhất 31 năm" (20:40)
 * cùng map về eventKey = 'CENTRAL_BANK_BOJ_RATE' -> CHẶN BẮN TRÙNG 10H SAU!
 */
const CANONICAL_TOPIC_RULES = [
  { key: 'CB_BOJ_RATE',       rx: /(bank of japan|\bboj\b|ngân hàng trung ương nhật|nhật bản).{0,45}(rate|lãi suất|hike|tăng|cut|giảm|yield)/i },
  { key: 'CB_FED_RATE',       rx: /(federal reserve|\bfed\b|\bfomc\b|powell).{0,45}(rate|lãi suất|cut|hike|hold|giữ nguyên|hạ|tăng|inflation|lạm phát)/i },
  { key: 'CB_ECB_RATE',       rx: /(\becb\b|ngân hàng trung ương châu âu).{0,45}(rate|lãi suất|cut|hike|giảm|tăng)/i },
  { key: 'CB_PBOC_STIMULUS',  rx: /(\bpboc\b|trung quốc|china).{0,45}(stimulus|kích thích|rate|lãi suất|rrr|dự trữ bắt buộc)/i },
  { key: 'MACRO_US_CPI',      rx: /(\bus\b|mỹ).{0,35}(\bcpi\b|\bpce\b|lạm phát|inflation)/i },
  { key: 'MACRO_US_JOBS',     rx: /(nonfarm payroll|\bnfp\b|jobs report|unemployment|việc làm mỹ|thất nghiệp mỹ)/i },
  { key: 'TRADE_US_TARIFF',   rx: /(trump|mỹ|white house|u\.s\.).{0,45}(tariff|thuế quan|áp thuế|trade war|chiến tranh thương mại|trade deal|thỏa thuận thương mại)/i },
  { key: 'ENERGY_OPEC_OIL',   rx: /(opec|brent|crude|giá dầu|dầu thô).{0,45}(surge|plunge|cut|output|tăng sốc|lao dốc|hormuz|tanker|tấn công)/i },
  { key: 'GEO_MIDDLE_EAST',   rx: /(iran|israel|gaza|hezbollah|houthi|hormuz|trung đông).{0,45}(strike|missile|attack|war|ceasefire|không kích|tên lửa|tấn công|ngừng bắn|tanker)/i },
  { key: 'GEO_RUSSIA_UKRAINE', rx: /(russia|ukraine|nga|moscow|crimea|kyiv).{0,45}(strike|missile|attack|ceasefire|peace|tấn công|không kích|ngừng bắn|trừng phạt|sanction)/i },
  { key: 'TECH_NVIDIA_AI',    rx: /(nvidia|tsmc|micron).{0,45}(earnings|guidance|chip|ban|cấm|ai|doanh thu|lợi nhuận)/i },
  { key: 'VN_NHNN_POLICY',    rx: /(nhnn|ngân hàng nhà nước).{0,45}(lãi suất|tín phiếu|tỷ giá|room tín dụng|điều hành)/i },
  { key: 'VN_MARKET_UPGRADE', rx: /(nâng hạng|ftse|msci|krx).{0,45}(chứng khoán|việt nam|vn-index|vận hành|chính thức)/i },
  { key: 'COMMODITY_GOLD',    rx: /(gold|giá vàng).{0,35}(record|all-time high|kỷ lục|surges|plunges|lao dốc|tăng sốc)/i },
];

const SEED_SYMBOL_SET = new Set(SEED_INSTRUMENTS.map(i => i.symbol));
let _catalystMemory = null;
let _newsNotesMemory = null;
const _feedHttpCache = new Map(); // url -> { etag, lastModified }
let _runtimeStats = {
  startedAt: new Date().toISOString(),
  lastPollAt: null,
  lastPollDurationMs: 0,
  totalPolls: 0,
  totalFeedsOk: 0,
  totalFeeds304: 0,
  totalFeedsErr: 0,
  totalPushedSinceBoot: 0,
  lastPushedAt: null,
  lastPushedTitles: [],
};

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function normalizeTitleForHash(title = '') {
  return String(title || '')
    .toLowerCase()
    .replace(/^financialjuice:\s*/i, '')
    .replace(/\s+-\s+[a-z0-9.\s]+$/i, '') // strip trailing " - Reuters" / " - CNBC" from Google News
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function makeNewsId(title, link) {
  // Dùng normalized title + host thay vì full link có query tracking để ổn định hơn
  const normTitle = normalizeTitleForHash(title);
  let linkKey = String(link || '').split('?')[0].trim();
  if (normTitle.length >= 24) {
    return crypto.createHash('md5').update(normTitle).digest('hex').slice(0, 12);
  }
  return crypto.createHash('md5').update(`${normTitle}|${linkKey}`).digest('hex').slice(0, 12);
}

function decodeHtml(str = '') {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&#x2019;|&#8217;|&rsquo;/g, "'")
    .replace(/&#x2018;|&#8216;|&lsquo;/g, "'")
    .replace(/&#x201C;|&#x201D;|&ldquo;|&rdquo;/g, '"')
    .replace(/&#x2013;|&#x2014;|&ndash;|&mdash;/g, '-')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse pubDate nghiêm ngặt — KHÔNG BAO GIỜ bịa Date.now() khi thiếu/lỗi timestamp!
 */
function parseRssPubDate(raw = '', nowMs = Date.now()) {
  const cleaned = decodeHtml(raw || '').trim();
  if (!cleaned) return { ms: null, iso: null, reliable: false };

  let ms = Date.parse(cleaned);

  // Hỗ trợ dạng "GMT+7" hoặc "UTC+7" không chuẩn trên vài báo VN
  if (!Number.isFinite(ms)) {
    const normalizedTz = cleaned.replace(/(?:GMT|UTC)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?/i, (_, sign, hh, mm) => {
      return `${sign}${String(hh).padStart(2, '0')}${mm || '00'}`;
    });
    ms = Date.parse(normalizedTz);
  }

  // Hỗ trợ dạng VN: "dd/MM/yyyy HH:mm" hoặc "dd/MM/yyyy HH:mm:ss" (mặc định +07:00)
  if (!Number.isFinite(ms)) {
    const m = cleaned.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (m) {
      const dd = m[1].padStart(2, '0');
      const mm = m[2].padStart(2, '0');
      const yyyy = m[3];
      const hh = (m[4] || '00').padStart(2, '0');
      const mi = (m[5] || '00').padStart(2, '0');
      const ss = (m[6] || '00').padStart(2, '0');
      ms = Date.parse(`${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+07:00`);
    }
  }

  if (!Number.isFinite(ms) || ms <= 0) {
    return { ms: null, iso: null, reliable: false };
  }

  // Loại timestamp tương lai vô lý (> 6h) hoặc quá cổ (< năm 2020)
  if (ms > nowMs + 6 * 3600 * 1000 || ms < Date.parse('2020-01-01T00:00:00Z')) {
    return { ms: null, iso: null, reliable: false };
  }

  // Nếu lệch nhẹ tương lai do clock skew <= 5 phút thì kẹp về nowMs
  const clampedMs = ms > nowMs ? nowMs : ms;
  return { ms: clampedMs, iso: new Date(clampedMs).toISOString(), reliable: true };
}

function parseRssItems(xmlText = '', source = 'RSS', { region = 'VN', tier = 2, maxItems = 20, nowMs = Date.now() } = {}) {
  const items = [];
  const matches = String(xmlText || '').match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const block of matches.slice(0, maxItems)) {
    const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const linkMatch = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    const descMatch = block.match(/<description[^>]*>([\s\S]*?)<\/description>/i);
    const pubMatch = block.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i)
      || block.match(/<dc:date[^>]*>([\s\S]*?)<\/dc:date>/i)
      || block.match(/<updated[^>]*>([\s\S]*?)<\/updated>/i);

    let title = decodeHtml(titleMatch?.[1] || '');
    title = title.replace(/^FinancialJuice:\s*/i, '').trim();
    const link = decodeHtml(linkMatch?.[1] || '');
    const summary = decodeHtml(descMatch?.[1] || '').slice(0, 280);
    if (!title || title.length < 8) continue;

    const pub = parseRssPubDate(pubMatch?.[1] || '', nowMs);
    items.push({
      newsId: makeNewsId(title, link),
      source,
      region,
      tier,
      title,
      summary,
      link,
      publishedAt: pub.iso,
      publishedMs: pub.ms,
      pubDateReliable: pub.reliable,
    });
  }
  return items;
}

function buildSemanticEventKey(text = '', asOfMs = Date.now()) {
  const raw = String(text || '');
  const dayBucket = new Date(asOfMs).toISOString().slice(0, 10);
  for (const rule of CANONICAL_TOPIC_RULES) {
    if (rule.rx.test(raw)) {
      return `${rule.key}_${dayBucket}`;
    }
  }
  return null;
}

function extractMeaningfulTokens(text = '') {
  const stopwords = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'over', 'after', 'before', 'says', 'amid',
    'will', 'are', 'was', 'were', 'has', 'have', 'had', 'not', 'but', 'its', 'out', 'new', 'more', 'than',
    'cua', 'của', 'và', 'cho', 'với', 'tại', 'khi', 'sau', 'trước', 'từ', 'đến', 'trong', 'theo', 'về', 'đã', 'đang', 'sẽ', 'một', 'các', 'những', 'này',
  ]);
  return new Set(
    normalizeTitleForHash(text)
      .split(' ')
      .filter(w => w.length >= 3 && !stopwords.has(w))
  );
}

function computeTokenJaccard(textA = '', textB = '') {
  const a = extractMeaningfulTokens(textA);
  const b = extractMeaningfulTokens(textB);
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter++;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Kiểm tra trùng lặp ngữ nghĩa xuyên nguồn & xuyên ngôn ngữ trong cửa sổ windowMs (mặc định 12h)
 */
function isSemanticallyDuplicate(candidate, historyList = [], { windowMs = 12 * 3600 * 1000, nowMs = Date.now() } = {}) {
  if (!candidate || !Array.isArray(historyList) || historyList.length === 0) return false;
  const candNorm = normalizeTitleForHash(candidate.titleVi || candidate.title || '');
  const candOrigNorm = normalizeTitleForHash(candidate.title || '');
  const candEventKey = candidate.eventKey || buildSemanticEventKey(`${candidate.title || ''} ${candidate.titleVi || ''} ${candidate.oneLineTakeaway || ''}`, nowMs);
  const candSentiment = candidate.sentiment || 'NEUTRAL';

  for (const prev of historyList) {
    if (!prev) continue;
    const prevTime = Number.isFinite(prev.pushedAtMs)
      ? prev.pushedAtMs
      : (prev.publishedAt ? Date.parse(prev.publishedAt) : 0);
    if (prevTime > 0 && nowMs - prevTime > windowMs) continue;

    if (prev.newsId && candidate.newsId && prev.newsId === candidate.newsId) return true;

    const prevNorm = prev.titleNorm || normalizeTitleForHash(prev.titleVi || prev.title || '');
    const prevOrigNorm = prev.titleOrigNorm || normalizeTitleForHash(prev.title || '');
    if (candNorm && prevNorm && candNorm === prevNorm) return true;
    if (candOrigNorm && prevOrigNorm && candOrigNorm === prevOrigNorm) return true;

    // Cùng canonical topic trong 12h & không đảo chiều sentiment (VD: CNBC báo BOJ tăng lãi suất -> 10h sau VnEconomy dịch lại -> CHẶN!)
    const prevEventKey = prev.eventKey || buildSemanticEventKey(`${prev.title || ''} ${prev.titleVi || ''}`, prevTime || nowMs);
    if (candEventKey && prevEventKey) {
      // So sánh base topic (bỏ ngày YYYY-MM-DD để xử lý sát mốc 00:00 UTC)
      const baseA = candEventKey.replace(/_\d{4}-\d{2}-\d{2}$/, '');
      const baseB = prevEventKey.replace(/_\d{4}-\d{2}-\d{2}$/, '');
      if (baseA === baseB) {
        const isReversal = (candSentiment === 'BULLISH' && prev.sentiment === 'BEARISH')
          || (candSentiment === 'BEARISH' && prev.sentiment === 'BULLISH');
        if (!isReversal) return true;
      }
    }

    // So sánh token Jaccard
    if (computeTokenJaccard(candNorm, prevNorm) >= 0.55) return true;
    if (candOrigNorm && prevOrigNorm && computeTokenJaccard(candOrigNorm, prevOrigNorm) >= 0.55) return true;
  }
  return false;
}

/**
 * Tầng 1: Pre-filter tốc độ 0ms theo từ khóa vĩ mô/địa chính trị/ngành SONG NGỮ (EN + VI) & 131 mã Seed
 */
function preFilterNewsItem(item) {
  const textRaw = `${item.title || ''} ${item.summary || ''}`;
  const titleLower = String(item.title || '').toLowerCase();
  const textLower = textRaw.toLowerCase();
  const isGlobal = item.region === 'GLOBAL';

  const matchedMacro = MACRO_KEYWORDS.filter(k => textLower.includes(k));
  const matchedGlobalCritical = GLOBAL_CRITICAL_KEYWORDS.filter(k => titleLower.includes(k) || (k.length >= 6 && textLower.includes(k)));
  const matchedGlobalMacro = isGlobal ? GLOBAL_MACRO_KEYWORDS.filter(k => titleLower.includes(k)) : [];
  const matchedBull = CORPORATE_BULL_KEYWORDS.filter(k => textLower.includes(k));
  const matchedBear = CORPORATE_BEAR_KEYWORDS.filter(k => textLower.includes(k));

  const isNoise = NOISE_PATTERNS.some(rx => rx.test(item.title || ''));
  if (isNoise && matchedGlobalCritical.length === 0 && matchedBear.length === 0) {
    return {
      relevant: false,
      isNoise: true,
      urgencyHint: 0,
      matchedMacro: [],
      matchedGlobalCritical: [],
      matchedBull: [],
      matchedBear: [],
      matchedSectors: [],
      matchedSymbols: [],
    };
  }

  const matchedSectors = [];
  for (const [secCode, kws] of Object.entries(SECTOR_KEYWORDS)) {
    if (kws.some(k => textLower.includes(k))) matchedSectors.push(secCode);
  }

  // Khớp mã chứng khoán VN viết hoa nguyên từ (chỉ áp dụng cho tin VN hoặc nhắc Vietnam để tránh đụng viết tắt EN như SEC/GAS/POW)
  let matchedSymbols = [];
  if (!isGlobal || /vietnam|vn-index|hose/i.test(textLower)) {
    const tokens = textRaw.match(/\b[A-Z]{3}\b/g) || [];
    matchedSymbols = Array.from(new Set(tokens.filter(t => SEED_SYMBOL_SET.has(t))));
  }

  let relevant = false;
  if (isGlobal) {
    // Tin quốc tế: phải chạm từ khóa trọng yếu (Fed/BOJ/CPI/Tariff/War/Oil/Crash/MegaTech) HOẶC >=2 từ khóa vĩ mô trong tiêu đề
    const hasShockVerb = /surge|plunge|jump|tumble|crash|cut|hike|raise|strike|attack|ban|sanction|deal|ceasefire|emergency|shock|record|halt|collapse|warning|beat|miss|disappoint/i.test(titleLower);
    relevant = matchedGlobalCritical.length > 0 || (matchedGlobalMacro.length >= 2 && hasShockVerb);
  } else {
    relevant = matchedMacro.length > 0 || matchedBull.length > 0 || matchedBear.length > 0 ||
      (matchedSymbols.length > 0 && (matchedSectors.length > 0 || /tăng|giảm|lãi|lỗ|mua|bán|cổ tức|kế hoạch|dự án|hợp đồng/i.test(textLower)));
  }

  const urgencyHint = Math.min(10,
    (matchedGlobalCritical.length > 0 ? 4 : 0) +
    (matchedGlobalCritical.length >= 2 ? 2 : 0) +
    (matchedMacro.length > 0 ? 2 : 0) +
    (matchedBear.length > 0 || matchedBull.length > 0 ? 2 : 0) +
    (item.source === 'FinancialJuice' ? 1 : 0) +
    (matchedSymbols.length > 0 ? 1 : 0)
  );

  return {
    relevant,
    isNoise: false,
    urgencyHint,
    matchedMacro,
    matchedGlobalCritical,
    matchedBull,
    matchedBear,
    matchedSectors,
    matchedSymbols,
  };
}

/**
 * Fallback phân loại deterministic song ngữ khi không có AI key hoặc rate-limit
 */
function classifyNewsFallback(item, pre) {
  const titleLower = String(item.title || '').toLowerCase();
  const isGlobal = item.region === 'GLOBAL';
  const isMacro = pre.matchedMacro.length > 0 || (pre.matchedGlobalCritical || []).length > 0;

  let sentiment = 'NEUTRAL';
  if (pre.matchedBear.length > pre.matchedBull.length) sentiment = 'BEARISH';
  else if (pre.matchedBull.length > pre.matchedBear.length) sentiment = 'BULLISH';
  else if (/đàm phán|thỏa thuận|nâng hạng|giảm lãi suất|hạ lãi suất|kích cầu|tăng trưởng|vượt kế hoạch|rate cut|cuts\s+(?:interest\s+|key\s+|benchmark\s+)?rates?|lowers\s+(?:interest\s+)?rates?|ceasefire|peace deal|trade deal|stimulus|inflation cools|surges|beats|rally/i.test(titleLower)) {
    sentiment = 'BULLISH';
  } else if (/áp thuế|tăng lãi suất|khởi tố|bắt tạm giam|sụt giảm|bán tháo|căng thẳng|chiến tranh|rate hike|raises\s+(?:interest\s+|key\s+|benchmark\s+)?rates?|hikes\s+(?:interest\s+)?rates?|tariff|sanction|missile|airstrike|attack|strikes|plunges|tumbles|sell-off|selloff|recession|inflation hotter|inflation surges|disappoint|collapse|default|bankruptcy/i.test(titleLower)) {
    sentiment = 'BEARISH';
  }

  // Chấm điểm impactStrength thận trọng: chỉ >=8 nếu thật sự là tin shock nặng
  const hasTier1Shock = /federal reserve|fomc|powell|rate cut|rate hike|raises\s+(?:interest\s+|key\s+|benchmark\s+)?rates?|cuts\s+(?:interest\s+|key\s+|benchmark\s+)?rates?|bank of japan|\bboj\b|\becb\b|us cpi|core cpi|nonfarm payroll|tariff|trade war|missile|airstrike|ceasefire|hormuz|opec|dow plunges|s&p 500 plunges|nasdaq plunges|recession|khởi tố|bắt tạm giam|nâng hạng|krx|ngân hàng nhà nước/i.test(titleLower);
  const impactStrength = Math.min(10,
    5 +
    (hasTier1Shock ? 3 : (isMacro ? 2 : 0)) +
    (pre.matchedBear.length > 0 || pre.matchedBull.length > 0 ? 2 : 0) +
    ((pre.matchedGlobalCritical || []).length >= 2 ? 1 : 0) +
    (pre.matchedSymbols.length > 0 ? 1 : 0)
  );

  // Tự động gợi ý nhóm mã VN chịu tác động cho tin quốc tế
  const affectedSectors = Array.isArray(pre.matchedSectors) ? pre.matchedSectors.slice(0, 3) : [];
  let affectedSymbols = Array.isArray(pre.matchedSymbols) ? pre.matchedSymbols.slice(0, 6) : [];
  if (affectedSymbols.length === 0 && affectedSectors.length > 0) {
    affectedSymbols = affectedSectors
      .flatMap(sec => SECTOR_BELLWETHERS[sec] || [])
      .slice(0, 5);
  }

  const eventKey = buildSemanticEventKey(item.title, item.publishedMs || Date.now());
  const defaultTakeaway = isGlobal
    ? (sentiment === 'BEARISH'
        ? 'Tin vĩ mô/địa chính trị quốc tế tiêu cực — chú ý áp lực rung lắc tâm lý & tỷ giá lên TTCK VN.'
        : sentiment === 'BULLISH'
          ? 'Tin quốc tế tích cực — hỗ trợ tâm lý rủi ro (risk-on) & dòng tiền vào nhóm dẫn dắt VN.'
          : 'Biến động quốc tế đáng chú ý — theo dõi phản ứng DXY, lợi suất Mỹ & VN30F mở cửa.')
    : item.title.slice(0, 140);

  return {
    newsId: item.newsId,
    source: item.source,
    region: item.region || 'VN',
    title: item.title,
    titleVi: item.title,
    link: item.link,
    publishedAt: item.publishedAt,
    publishedMs: item.publishedMs ?? (item.publishedAt ? Date.parse(item.publishedAt) : null),
    pubDateReliable: Boolean(item.pubDateReliable),
    eventKey,
    impactScope: isMacro ? 'MACRO' : (affectedSymbols.length > 0 ? 'STOCK' : 'SECTOR'),
    sentiment,
    impactStrength,
    affectedSectors,
    affectedSymbols,
    horizon: impactStrength >= 8 ? 'INTRADAY_SHOCK' : 'SHORT_TERM_TPLUS',
    sellTheNewsRisk: /chia cổ tức|kết quả kinh doanh|lãi quý|earnings/i.test(item.title),
    oneLineTakeaway: defaultTakeaway,
    classifier: 'RULE_FALLBACK',
  };
}

function getAvailableGeminiKeys() {
  const keys = [
    config.geminiAI1?.apiKey,
    config.geminiAI2?.apiKey,
    config.geminiAI3?.apiKey,
    config.geminiAI4?.apiKey,
    process.env.GEMINI_API_KEY,
  ].filter(Boolean);
  return Array.from(new Set(keys));
}

/**
 * Tầng 2: Phân loại & dịch nhanh EN->VI tối đa 10 tin mới bằng Gemini Flash (ưu tiên tốc độ 1-2s) -> OpenRouter -> Fallback
 */
async function classifyNewsBatchWithAI(filteredPairs = []) {
  if (filteredPairs.length === 0) return [];
  const batch = filteredPairs.slice(0, 10);
  const validSectorCodes = SEED_GROUPS.map(g => g.sectorCode).join(', ');

  const prompt = [
    `Bạn là bàn tin Breaking News 24/7 siêu tốc cho nhà đầu tư Chứng khoán Việt Nam (Cơ sở & VN30).`,
    `Phân loại danh sách tin sau thành JSON array thuần (KHÔNG markdown, KHÔNG giải thích ngoài JSON).`,
    `Mỗi phần tử gồm:`,
    `{"newsId","titleVi":"tiêu đề dịch tiếng Việt ngắn gọn, giật tin chuẩn tài chính (<=100 ký tự; nếu đã là tiếng Việt thì giữ gọn)","impactScope":"MACRO|SECTOR|STOCK","sentiment":"BULLISH|BEARISH|NEUTRAL","impactStrength":1-10,"affectedSectors":[...],"affectedSymbols":[...],"horizon":"INTRADAY_SHOCK|SHORT_TERM_TPLUS|NOISE","sellTheNewsRisk":true/false,"eventKey":"MÃ_SỰ_KIỆN_VIẾT_HOA_KHÔNG_DẤU ví dụ BOJ_RATE_HIKE, FED_WILLIAMS_INFLATION, IRAN_TANKER_OIL","oneLineTakeaway":"1 câu <=140 ký tự tiếng Việt phân tích tác động TRỰC TIẾP tới TTCK VN / ngành / tỷ giá"}`,
    `Chấm impactStrength nghiêm khắc: 9-10 = tin sốc toàn cầu/vĩ mô làm thị trường mở GAP mạnh (Fed/BOJ/ECB lãi suất, CPI/NFP bất ngờ, thuế quan Trump, chiến tranh/tên lửa/Hormuz, dầu/vàng biến động sốc, NHNN/KRX/FTSE, bắt giữ lãnh đạo lớn); 8 = tin rất quan trọng đáng bắn nóng ngay; 6-7 = tin đáng lưu ý trong phiên; <=5 = NOISE (bài bình luận/tổng hợp/ít tác động).`,
    `Mã sector hợp lệ: ${validSectorCodes}.`,
    `Tin cần phân loại:`,
    ...batch.map((p, idx) => `${idx + 1}. [id=${p.item.newsId} | region=${p.item.region || 'VN'} | src=${p.item.source}] ${p.item.title} — ${p.item.summary}`),
  ].join('\n');

  let rawJsonText = null;

  // 1. Ưu tiên Gemini Flash (siêu nhanh ~1.2s, dịch EN->VI xuất sắc, xoay vòng key khi gặp 429)
  const geminiKeys = getAvailableGeminiKeys();
  const geminiModels = ['gemini-2.5-flash', 'gemini-flash-latest'];
  for (let ki = 0; ki < Math.min(geminiKeys.length, 3) && !rawJsonText; ki++) {
    const apiKey = geminiKeys[ki];
    const model = geminiModels[ki % geminiModels.length];
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      const res = await axios.post(url, {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
      }, { timeout: 6500 });
      rawJsonText = res.data?.candidates?.[0]?.content?.parts?.[0]?.text || null;
    } catch (e) { /* try next key/model */ }
  }

  // 2. Fallback OpenRouter (nếu Gemini lỗi/hết quota)
  if (!rawJsonText && config.openRouter?.apiKey) {
    try {
      const res = await axios.post(
        `${config.openRouter.baseURL}/chat/completions`,
        {
          model: config.openRouter.modelAI3 || 'meta-llama/llama-3.3-70b-instruct:free',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.1,
        },
        {
          headers: { Authorization: `Bearer ${config.openRouter.apiKey}`, 'Content-Type': 'application/json' },
          timeout: 7000,
        }
      );
      rawJsonText = res.data?.choices?.[0]?.message?.content || null;
    } catch (e) { /* fallback deterministic rules */ }
  }

  if (rawJsonText) {
    try {
      const cleaned = rawJsonText.replace(/```json|```/gi, '').trim();
      const arrMatch = cleaned.match(/\[[\s\S]*\]/);
      const parsed = JSON.parse(arrMatch ? arrMatch[0] : cleaned);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return batch.map(({ item, pre }) => {
          const ai = parsed.find(x => x && x.newsId === item.newsId);
          if (!ai) return classifyNewsFallback(item, pre);
          const fallbackObj = classifyNewsFallback(item, pre);
          const aiSectors = Array.isArray(ai.affectedSectors) && ai.affectedSectors.length ? ai.affectedSectors : fallbackObj.affectedSectors;
          const aiSymbols = Array.isArray(ai.affectedSymbols) && ai.affectedSymbols.length
            ? ai.affectedSymbols.map(s => String(s).toUpperCase()).filter(s => /^[A-Z0-9]{3}$/.test(s))
            : fallbackObj.affectedSymbols;
          const canonicalKey = buildSemanticEventKey(`${item.title} ${ai.titleVi || ''}`, item.publishedMs || Date.now());
          const aiEventKey = ai.eventKey ? String(ai.eventKey).toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 40) : null;
          return {
            newsId: item.newsId,
            source: item.source,
            region: item.region || 'VN',
            title: item.title,
            titleVi: String(ai.titleVi || item.title).trim().slice(0, 140),
            link: item.link,
            publishedAt: item.publishedAt,
            publishedMs: item.publishedMs ?? (item.publishedAt ? Date.parse(item.publishedAt) : null),
            pubDateReliable: Boolean(item.pubDateReliable),
            eventKey: canonicalKey || aiEventKey || fallbackObj.eventKey,
            impactScope: ['MACRO', 'SECTOR', 'STOCK'].includes(ai.impactScope) ? ai.impactScope : fallbackObj.impactScope,
            sentiment: ['BULLISH', 'BEARISH', 'NEUTRAL'].includes(ai.sentiment) ? ai.sentiment : fallbackObj.sentiment,
            impactStrength: Math.max(1, Math.min(10, Number(ai.impactStrength) || fallbackObj.impactStrength)),
            affectedSectors: aiSectors,
            affectedSymbols: aiSymbols,
            horizon: ['INTRADAY_SHOCK', 'SHORT_TERM_TPLUS', 'NOISE'].includes(ai.horizon) ? ai.horizon : 'SHORT_TERM_TPLUS',
            sellTheNewsRisk: Boolean(ai.sellTheNewsRisk),
            oneLineTakeaway: String(ai.oneLineTakeaway || fallbackObj.oneLineTakeaway).slice(0, 180),
            classifier: 'AI',
          };
        });
      }
    } catch (e) { /* fallback rules */ }
  }

  return batch.map(({ item, pre }) => classifyNewsFallback(item, pre));
}

function loadNewsCatalystCache(forceDisk = false) {
  if (!forceDisk && _catalystMemory) return _catalystMemory;
  try {
    if (fs.existsSync(CATALYST_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CATALYST_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.catalysts)) {
        _catalystMemory = {
          updatedAt: parsed.updatedAt || null,
          seenIds: Array.isArray(parsed.seenIds) ? parsed.seenIds : [],
          seenMap: parsed.seenMap && typeof parsed.seenMap === 'object' ? parsed.seenMap : {},
          pushedHistory: Array.isArray(parsed.pushedHistory) ? parsed.pushedHistory : [],
          catalysts: parsed.catalysts,
          lastCleanupAt: parsed.lastCleanupAt || null,
        };
        return _catalystMemory;
      }
    }
  } catch (e) { /* fallback */ }
  _catalystMemory = { updatedAt: null, seenIds: [], seenMap: {}, pushedHistory: [], catalysts: [], lastCleanupAt: null };
  return _catalystMemory;
}

function saveNewsCatalystCache(obj) {
  _catalystMemory = obj;
  try {
    ensureDataDir();
    const tmp = `${CATALYST_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, CATALYST_FILE);
  } catch (e) { /* ignore */ }
}

/**
 * Hệ thống Note Tin Tức lưu ngầm (sh_news_notes.json)
 * Gom toàn bộ tin tức Global + VN suốt 24h (không bắn lẻ tẻ) để AI Agent tổng hợp lúc 07:55 & 20:00,
 * sau đó tự động xóa sạch dữ liệu & cache cũ hơn 24h!
 */
function loadNewsNotesStore(forceDisk = false) {
  if (!forceDisk && _newsNotesMemory) return _newsNotesMemory;
  try {
    if (fs.existsSync(NOTES_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(NOTES_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.notes)) {
        _newsNotesMemory = {
          updatedAt: parsed.updatedAt || null,
          lastCleanupAt: parsed.lastCleanupAt || null,
          lastDigestBySlot: parsed.lastDigestBySlot && typeof parsed.lastDigestBySlot === 'object' ? parsed.lastDigestBySlot : {},
          notes: parsed.notes,
        };
        return _newsNotesMemory;
      }
    }
  } catch (e) { /* fallback */ }
  _newsNotesMemory = { updatedAt: null, lastCleanupAt: null, lastDigestBySlot: {}, notes: [] };
  return _newsNotesMemory;
}

function saveNewsNotesStore(obj) {
  _newsNotesMemory = obj;
  try {
    ensureDataDir();
    const tmp = `${NOTES_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, NOTES_FILE);
  } catch (e) { /* ignore */ }
}

function upsertNewsNotes(items = [], nowMs = Date.now()) {
  if (!Array.isArray(items) || items.length === 0) return loadNewsNotesStore();
  const store = loadNewsNotesStore();
  const ttlHours = STOCK_HUNTER_CONFIG.notifications.newsCacheTtlHours || 24;
  const cutoffMs = nowMs - ttlHours * 3600 * 1000;
  const notes = Array.isArray(store.notes) ? [...store.notes] : [];
  const existingById = new Map(notes.map(n => [n.newsId, n]));

  for (const item of items) {
    if (!item || item.horizon === 'NOISE' || (item.impactStrength || 0) < 6) continue;
    const pubMs = Number.isFinite(item.publishedMs) ? item.publishedMs : (item.publishedAt ? Date.parse(item.publishedAt) : nowMs);
    if (Number.isFinite(pubMs) && pubMs < cutoffMs) continue;

    if (existingById.has(item.newsId)) continue;
    // Chống trùng ngữ nghĩa ngay trong kho Note (EN -> VI 10h sau chỉ giữ tin gốc hoặc bổ sung nguồn)
    const dupIdx = notes.findIndex(prev => isSemanticallyDuplicate(item, [prev], { windowMs: 12 * 3600 * 1000, nowMs }));
    if (dupIdx >= 0) {
      const prev = notes[dupIdx];
      prev.corroboratingSources = Array.from(new Set([...(prev.corroboratingSources || [prev.source]), item.source])).slice(0, 6);
      if ((item.impactStrength || 0) > (prev.impactStrength || 0)) {
        prev.impactStrength = item.impactStrength;
      }
      if (item.region === 'VN' && prev.region === 'GLOBAL' && !prev.titleVi) {
        prev.titleVi = item.titleVi || item.title;
      }
      continue;
    }

    const note = {
      newsId: item.newsId,
      region: item.region || 'VN',
      source: item.source || 'RSS',
      corroboratingSources: [item.source || 'RSS'],
      title: item.title,
      titleVi: item.titleVi || item.title,
      link: item.link || '',
      publishedAt: item.publishedAt || new Date(pubMs).toISOString(),
      publishedMs: Number.isFinite(pubMs) ? pubMs : nowMs,
      collectedAt: new Date(nowMs).toISOString(),
      collectedMs: nowMs,
      eventKey: item.eventKey || buildSemanticEventKey(`${item.title} ${item.titleVi || ''}`, pubMs || nowMs),
      impactScope: item.impactScope || 'MACRO',
      sentiment: item.sentiment || 'NEUTRAL',
      impactStrength: item.impactStrength || 6,
      affectedSectors: Array.isArray(item.affectedSectors) ? item.affectedSectors : [],
      affectedSymbols: Array.isArray(item.affectedSymbols) ? item.affectedSymbols : [],
      horizon: item.horizon || 'SHORT_TERM_TPLUS',
      sellTheNewsRisk: Boolean(item.sellTheNewsRisk),
      oneLineTakeaway: item.oneLineTakeaway || item.titleVi || item.title,
      digestedSlots: [],
    };
    notes.unshift(note);
    existingById.set(note.newsId, note);
  }

  const pruned = notes
    .filter(n => {
      const t = Number.isFinite(n.publishedMs) ? n.publishedMs : (Number.isFinite(n.collectedMs) ? n.collectedMs : nowMs);
      return t >= cutoffMs;
    })
    .sort((a, b) => (b.impactStrength - a.impactStrength) || ((b.publishedMs || 0) - (a.publishedMs || 0)))
    .slice(0, 120);

  const nextStore = {
    updatedAt: new Date(nowMs).toISOString(),
    lastCleanupAt: store.lastCleanupAt || null,
    lastDigestBySlot: store.lastDigestBySlot || {},
    notes: pruned,
  };
  saveNewsNotesStore(nextStore);
  return nextStore;
}

function getPendingNewsNotes({ slotKey = null, maxAgeHours = 24, includeDigested = false, nowMs = Date.now() } = {}) {
  const store = loadNewsNotesStore();
  const cutoffMs = nowMs - maxAgeHours * 3600 * 1000;
  return (store.notes || [])
    .filter(n => {
      const t = Number.isFinite(n.publishedMs) ? n.publishedMs : (Number.isFinite(n.collectedMs) ? n.collectedMs : 0);
      if (t < cutoffMs) return false;
      if (!includeDigested && slotKey && Array.isArray(n.digestedSlots) && n.digestedSlots.includes(slotKey)) {
        return false;
      }
      return true;
    })
    .sort((a, b) => (b.impactStrength - a.impactStrength) || ((b.publishedMs || 0) - (a.publishedMs || 0)));
}

function markNotesDigested(newsIds = [], slotKey = '', nowMs = Date.now()) {
  const store = loadNewsNotesStore();
  const idSet = new Set(newsIds || []);
  for (const n of store.notes || []) {
    if (idSet.has(n.newsId)) {
      if (!Array.isArray(n.digestedSlots)) n.digestedSlots = [];
      if (slotKey && !n.digestedSlots.includes(slotKey)) {
        n.digestedSlots.push(slotKey);
      }
    }
  }
  if (slotKey) {
    store.lastDigestBySlot = store.lastDigestBySlot || {};
    store.lastDigestBySlot[slotKey] = new Date(nowMs).toISOString();
  }
  store.updatedAt = new Date(nowMs).toISOString();
  saveNewsNotesStore(store);
  return store;
}

/**
 * Tự động làm sạch toàn bộ cache & data tin tức lưu ngầm sau 24h (hoặc sau khi đã tổng hợp đủ sáng/tối > 24h)
 * KHÔNG động vào Backtest Ledger (lưu riêng tại sh_news_backtest_ledger.json để thống kê hiệu quả dài hạn).
 */
function cleanupExpiredNewsData({ maxAgeHours = STOCK_HUNTER_CONFIG.notifications.newsCacheTtlHours || 24, nowMs = Date.now(), clearHttpCache = true } = {}) {
  const cutoffMs = nowMs - maxAgeHours * 3600 * 1000;

  // 1. Dọn kho Note lưu ngầm (sh_news_notes.json)
  const notesStore = loadNewsNotesStore();
  const beforeNotes = (notesStore.notes || []).length;
  const keptNotes = (notesStore.notes || []).filter(n => {
    const t = Number.isFinite(n.publishedMs) ? n.publishedMs : (Number.isFinite(n.collectedMs) ? n.collectedMs : 0);
    return t >= cutoffMs;
  });
  // Dọn bớt lịch sử slot digest cũ > 48h
  const cleanedSlots = {};
  for (const [k, iso] of Object.entries(notesStore.lastDigestBySlot || {})) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t) || t >= nowMs - 48 * 3600 * 1000) {
      cleanedSlots[k] = iso;
    }
  }
  saveNewsNotesStore({
    updatedAt: new Date(nowMs).toISOString(),
    lastCleanupAt: new Date(nowMs).toISOString(),
    lastDigestBySlot: cleanedSlots,
    notes: keptNotes,
  });

  // 2. Dọn cache catalyst & seenIds cũ > 24h (sh_news_catalysts.json)
  const catCache = loadNewsCatalystCache();
  const beforeCats = (catCache.catalysts || []).length;
  const beforeSeen = (catCache.seenIds || []).length;

  const keptCats = (catCache.catalysts || []).filter(c => {
    const t = Number.isFinite(c.publishedMs) ? c.publishedMs : (c.publishedAt ? Date.parse(c.publishedAt) : 0);
    return t >= cutoffMs;
  });

  const keptPushed = (catCache.pushedHistory || []).filter(h => {
    const t = Number.isFinite(h.pushedAtMs) ? h.pushedAtMs : 0;
    return t >= cutoffMs;
  });

  const oldSeenMap = catCache.seenMap && typeof catCache.seenMap === 'object' ? catCache.seenMap : {};
  const nextSeenMap = {};
  for (const [id, ts] of Object.entries(oldSeenMap)) {
    if (Number.isFinite(ts) && ts >= cutoffMs) {
      nextSeenMap[id] = ts;
    }
  }
  // Đảm bảo vẫn giữ id của các notes/catalysts còn lại trong 24h để không thu thập lại
  for (const c of [...keptCats, ...keptNotes]) {
    if (c?.newsId && !nextSeenMap[c.newsId]) {
      nextSeenMap[c.newsId] = c.publishedMs || nowMs;
    }
  }
  const nextSeenIds = Object.keys(nextSeenMap).slice(-1200);

  saveNewsCatalystCache({
    updatedAt: new Date(nowMs).toISOString(),
    lastCleanupAt: new Date(nowMs).toISOString(),
    seenIds: nextSeenIds,
    seenMap: nextSeenMap,
    pushedHistory: keptPushed,
    catalysts: keptCats,
  });

  // 3. Làm sạch ETag/HTTP conditional cache trong RAM
  if (clearHttpCache) {
    _feedHttpCache.clear();
  }

  return {
    cleanedAt: new Date(nowMs).toISOString(),
    maxAgeHours,
    removedNotes: Math.max(0, beforeNotes - keptNotes.length),
    remainingNotes: keptNotes.length,
    removedCatalysts: Math.max(0, beforeCats - keptCats.length),
    remainingCatalysts: keptCats.length,
    removedSeenIds: Math.max(0, beforeSeen - nextSeenIds.length),
    remainingSeenIds: nextSeenIds.length,
  };
}

/**
 * Lọc tin ĐỦ TƯƠI + ĐỦ MẠNH + KHÔNG TRÙNG NGỮ NGHĨA để bắn nóng Telegram 24/7
 * Tuyệt đối chặn tin cũ 10h-24h hoặc tin báo VN dịch lại tin thế giới đã bắn trước đó!
 */
function filterFreshBreakingForPush(candidates = [], pushedHistory = [], {
  nowMs = Date.now(),
  minStrength = STOCK_HUNTER_CONFIG.notifications.newsAlertMinStrength || 8,
  maxAgeGlobalMin = STOCK_HUNTER_CONFIG.notifications.newsMaxPushAgeGlobalMinutes || 45,
  maxAgeVnMin = STOCK_HUNTER_CONFIG.notifications.newsMaxPushAgeVnMinutes || 75,
  isColdBoot = false,
  coldBootGlobalMin = 20,
  coldBootVnMin = 30,
  dedupWindowHours = 12,
} = {}) {
  const effectiveGlobalMin = isColdBoot ? Math.min(maxAgeGlobalMin, coldBootGlobalMin) : maxAgeGlobalMin;
  const effectiveVnMin = isColdBoot ? Math.min(maxAgeVnMin, coldBootVnMin) : maxAgeVnMin;
  const dedupWindowMs = dedupWindowHours * 3600 * 1000;

  const accepted = [];
  const workingHistory = [...(pushedHistory || [])];

  // Sắp xếp mới nhất + mạnh nhất lên đầu
  const sorted = [...candidates].sort((a, b) => {
    const ta = a.publishedMs ?? (a.publishedAt ? Date.parse(a.publishedAt) : 0);
    const tb = b.publishedMs ?? (b.publishedAt ? Date.parse(b.publishedAt) : 0);
    return (b.impactStrength - a.impactStrength) || (tb - ta);
  });

  for (const c of sorted) {
    if (!c || c.horizon === 'NOISE') continue;
    if ((c.impactStrength || 0) < minStrength) continue;
    if (c.pubDateReliable === false) continue;

    const pubMs = Number.isFinite(c.publishedMs) ? c.publishedMs : (c.publishedAt ? Date.parse(c.publishedAt) : NaN);
    if (!Number.isFinite(pubMs)) continue;

    const ageMin = Math.max(0, (nowMs - pubMs) / 60000);
    const maxAllowedMin = c.region === 'GLOBAL' ? effectiveGlobalMin : effectiveVnMin;
    if (ageMin > maxAllowedMin) continue;

    if (isSemanticallyDuplicate(c, workingHistory, { windowMs: dedupWindowMs, nowMs })) {
      continue;
    }

    const enriched = { ...c, ageMinutes: Math.round(ageMin) };
    accepted.push(enriched);
    workingHistory.unshift({
      newsId: c.newsId,
      eventKey: c.eventKey || buildSemanticEventKey(`${c.title} ${c.titleVi || ''}`, nowMs),
      titleNorm: normalizeTitleForHash(c.titleVi || c.title),
      titleOrigNorm: normalizeTitleForHash(c.title),
      sentiment: c.sentiment,
      pushedAtMs: nowMs,
    });
  }

  return accepted;
}

function recordPushedBreakingNews(pushedItems = [], nowMs = Date.now()) {
  if (!Array.isArray(pushedItems) || pushedItems.length === 0) return;
  const cache = loadNewsCatalystCache();
  const history = Array.isArray(cache.pushedHistory) ? [...cache.pushedHistory] : [];
  for (const c of pushedItems) {
    history.unshift({
      newsId: c.newsId,
      eventKey: c.eventKey || buildSemanticEventKey(`${c.title} ${c.titleVi || ''}`, nowMs),
      titleNorm: normalizeTitleForHash(c.titleVi || c.title),
      titleOrigNorm: normalizeTitleForHash(c.title),
      sentiment: c.sentiment,
      pushedAtMs: nowMs,
    });
  }
  const cutoff48h = nowMs - 48 * 3600 * 1000;
  cache.pushedHistory = history
    .filter(h => !Number.isFinite(h.pushedAtMs) || h.pushedAtMs >= cutoff48h)
    .slice(0, 350);
  saveNewsCatalystCache(cache);

  _runtimeStats.totalPushedSinceBoot += pushedItems.length;
  _runtimeStats.lastPushedAt = new Date(nowMs).toISOString();
  _runtimeStats.lastPushedTitles = pushedItems.slice(0, 3).map(c => c.titleVi || c.title);
}

function resetConditionalFeedCache() {
  _feedHttpCache.clear();
}

function getNewsRadarStats() {
  const cache = loadNewsCatalystCache();
  const notesStore = loadNewsNotesStore();
  return {
    ..._runtimeStats,
    mode: STOCK_HUNTER_CONFIG.notifications.newsSilentCollectOnly ? 'SILENT_NOTES_2X_DIGEST' : 'REALTIME_PUSH',
    configuredFeeds: RSS_FEEDS.length,
    globalFeeds: RSS_FEEDS.filter(f => f.region === 'GLOBAL').length,
    vnFeeds: RSS_FEEDS.filter(f => f.region === 'VN').length,
    storedNotes24h: (notesStore.notes || []).length,
    activeCatalysts24h: (cache.catalysts || []).length,
    pushedHistoryCount: (cache.pushedHistory || []).length,
    lastCleanupAt: notesStore.lastCleanupAt || cache.lastCleanupAt || null,
  };
}

/**
 * Quét toàn bộ nguồn Quốc tế (Tier 1) + Việt Nam (Tier 2) song song với ETag/304,
 * phân loại tin nóng mới & tách riêng breakingToPush (đã qua Freshness Gate & Semantic Dedup)
 */
async function pollVietnamNewsCatalysts({ useAI = true, feeds = RSS_FEEDS, nowMs = Date.now() } = {}) {
  const t0 = Date.now();
  const existing = loadNewsCatalystCache();
  const isColdBoot = !existing.updatedAt || (existing.seenIds || []).length === 0;
  const seenSet = new Set(existing.seenIds || []);
  const seenMap = { ...(existing.seenMap || {}) };
  for (const id of seenSet) {
    if (!Number.isFinite(seenMap[id])) seenMap[id] = nowMs;
  }
  const rawItems = [];

  let okCount = 0;
  let notModCount = 0;
  let errCount = 0;

  await Promise.all(feeds.map(async (feed) => {
    try {
      const reqHeaders = { ...HEADERS };
      const cachedMeta = _feedHttpCache.get(feed.url);
      if (cachedMeta?.etag) reqHeaders['If-None-Match'] = cachedMeta.etag;
      if (cachedMeta?.lastModified) reqHeaders['If-Modified-Since'] = cachedMeta.lastModified;

      const res = await axios.get(feed.url, {
        headers: reqHeaders,
        timeout: 5000,
        validateStatus: (s) => (s >= 200 && s < 300) || s === 304,
      });

      if (res.status === 304) {
        notModCount++;
        return;
      }

      okCount++;
      if (res.headers?.etag || res.headers?.['last-modified']) {
        _feedHttpCache.set(feed.url, {
          etag: res.headers.etag || cachedMeta?.etag || null,
          lastModified: res.headers['last-modified'] || cachedMeta?.lastModified || null,
        });
      }

      if (typeof res.data === 'string') {
        rawItems.push(...parseRssItems(res.data, feed.source, {
          region: feed.region || 'VN',
          tier: feed.tier || 2,
          maxItems: feed.maxItems || 18,
          nowMs,
        }));
      }
    } catch (e) {
      errCount++;
    }
  }));

  // Dedupe nhanh các tin trùng newsId giữa nhiều kênh CNBC/GNews trong cùng 1 lượt poll
  const uniqueRaw = [];
  const batchIdSet = new Set();
  for (const item of rawItems) {
    if (batchIdSet.has(item.newsId)) continue;
    batchIdSet.add(item.newsId);
    uniqueRaw.push(item);
  }

  // Lọc tin chưa thấy trong 24h qua — sắp xếp MỚI NHẤT & ĐỘ KHẨN CAO NHẤT lên đầu
  const cutoff24h = nowMs - 24 * 3600 * 1000;
  const maxAgeGlobalMin = STOCK_HUNTER_CONFIG.notifications.newsMaxPushAgeGlobalMinutes || 45;
  const maxAgeVnMin = STOCK_HUNTER_CONFIG.notifications.newsMaxPushAgeVnMinutes || 75;

  const freshPairs = [];
  for (const item of uniqueRaw) {
    if (seenSet.has(item.newsId)) continue;
    if (item.pubDateReliable && Number.isFinite(item.publishedMs) && item.publishedMs < cutoff24h) {
      seenSet.add(item.newsId);
      continue;
    }

    const pre = preFilterNewsItem(item);
    if (!pre.relevant) {
      seenSet.add(item.newsId);
      continue;
    }

    // Nếu Cold Boot (sau deploy Render) & bài đã cũ hơn cửa sổ breaking -> đánh dấu seen luôn cho gọn, chỉ giữ tối đa ít bài để nạp 24h context
    const ageMin = (item.pubDateReliable && Number.isFinite(item.publishedMs))
      ? Math.max(0, (nowMs - item.publishedMs) / 60000)
      : 9999;
    const isFreshForBreaking = item.pubDateReliable && ageMin <= (item.region === 'GLOBAL' ? maxAgeGlobalMin : maxAgeVnMin);

    freshPairs.push({ item, pre, ageMin, isFreshForBreaking });
  }

  // Ưu tiên: Tin đủ tươi để bắn nóng trước -> Mới nhất -> Urgency cao nhất
  freshPairs.sort((a, b) => {
    if (a.isFreshForBreaking !== b.isFreshForBreaking) return a.isFreshForBreaking ? -1 : 1;
    const ta = a.item.publishedMs || 0;
    const tb = b.item.publishedMs || 0;
    return (tb - ta) || (b.pre.urgencyHint - a.pre.urgencyHint);
  });

  // Chỉ lấy tối đa 10 tin mỗi chu kỳ; những tin còn lại KHÔNG đánh dấu seenSet (trừ khi đang Cold Boot -> đánh dấu seen hết các bài cũ >20-30p để Poll #2 không bắn backlog sau khi Render restart!)
  const toProcess = freshPairs.slice(0, 10);
  for (const p of toProcess) {
    seenSet.add(p.item.newsId);
  }
  if (isColdBoot) {
    for (const p of freshPairs.slice(10)) {
      const coldCapMin = p.item.region === 'GLOBAL' ? 20 : 30;
      if (p.ageMin > coldCapMin) {
        seenSet.add(p.item.newsId);
      }
    }
  }

  let newlyClassified = [];
  if (toProcess.length > 0) {
    newlyClassified = useAI
      ? await classifyNewsBatchWithAI(toProcess)
      : toProcess.map(({ item, pre }) => classifyNewsFallback(item, pre));
  }

  // Lọc tin đủ chuẩn BẮN NÓNG Telegram 24/7 (tươi <= 45p/75p + impact >= minStrength + không trùng sự kiện 12h)
  const breakingToPush = filterFreshBreakingForPush(newlyClassified, existing.pushedHistory || [], {
    nowMs,
    isColdBoot,
  });

  // Giữ lại các catalyst có impactStrength >= 6 trong 24h gần nhất (phục vụ Stock Hunter T+ & lệnh /news)
  const mergedCatalysts = [];
  const mergedIdSet = new Set();
  for (const c of [...newlyClassified.filter(x => x.horizon !== 'NOISE' && x.impactStrength >= 6), ...(existing.catalysts || [])]) {
    if (!c || mergedIdSet.has(c.newsId)) continue;
    const t = Number.isFinite(c.publishedMs) ? c.publishedMs : (c.publishedAt ? Date.parse(c.publishedAt) : NaN);
    if (Number.isFinite(t) && t < cutoff24h) continue;
    mergedIdSet.add(c.newsId);
    mergedCatalysts.push(c);
  }
  mergedCatalysts.sort((a, b) => {
    const ta = Number.isFinite(a.publishedMs) ? a.publishedMs : (a.publishedAt ? Date.parse(a.publishedAt) : 0);
    const tb = Number.isFinite(b.publishedMs) ? b.publishedMs : (b.publishedAt ? Date.parse(b.publishedAt) : 0);
    return tb - ta;
  });
  const activeCatalysts = mergedCatalysts.slice(0, 60);

  // Cập nhật seenMap có timestamp để dọn sạch chính xác sau 24h
  for (const id of seenSet) {
    if (!Number.isFinite(seenMap[id])) seenMap[id] = nowMs;
  }
  const prunedSeenMap = {};
  for (const [id, ts] of Object.entries(seenMap)) {
    if (Number.isFinite(ts) && ts >= cutoff24h) {
      prunedSeenMap[id] = ts;
    }
  }

  // Ghi toàn bộ tin quan trọng mới vào kho System News Notes lưu ngầm (cho AI Digest 07:55 & 20:00)
  const notesStore = upsertNewsNotes(newlyClassified, nowMs);

  const updated = {
    updatedAt: new Date(nowMs).toISOString(),
    lastCleanupAt: existing.lastCleanupAt || null,
    seenIds: Object.keys(prunedSeenMap).slice(-1200),
    seenMap: prunedSeenMap,
    pushedHistory: existing.pushedHistory || [],
    catalysts: activeCatalysts,
  };
  saveNewsCatalystCache(updated);

  _runtimeStats.lastPollAt = updated.updatedAt;
  _runtimeStats.lastPollDurationMs = Date.now() - t0;
  _runtimeStats.totalPolls += 1;
  _runtimeStats.totalFeedsOk = okCount;
  _runtimeStats.totalFeeds304 = notModCount;
  _runtimeStats.totalFeedsErr = errCount;

  return {
    isColdBoot,
    newlyAdded: newlyClassified.filter(c => c.horizon !== 'NOISE' && c.impactStrength >= 7),
    breakingToPush,
    activeCatalysts,
    storedNotesCount: (notesStore.notes || []).length,
    stats: { durationMs: _runtimeStats.lastPollDurationMs, okCount, notModCount, errCount, rawCount: uniqueRaw.length },
  };
}

/**
 * Tầng 3 (Deterministic): Đối chiếu Tin Tức × Bảng Điện cho 1 mã cụ thể
 * Phân biệt dứt khoát CONFIRMED_BULL_CATALYST vs SELL_THE_NEWS_TRAP vs NEGATIVE_CATALYST!
 */
function evaluateSymbolCatalyst({ symbol, sectorCode = null, activeCatalysts = [], feature = null, orderbook = null, asOf = null }) {
  if (!Array.isArray(activeCatalysts) || activeCatalysts.length === 0) return null;

  const matching = activeCatalysts.filter(c =>
    c.impactStrength >= 7 && (
      (c.affectedSymbols || []).includes(symbol) ||
      (sectorCode && (c.affectedSectors || []).includes(sectorCode)) ||
      c.impactScope === 'MACRO'
    )
  );
  if (matching.length === 0) return null;

  matching.sort((a, b) => {
    const aDirect = (a.affectedSymbols || []).includes(symbol) ? 2 : (a.affectedSectors || []).includes(sectorCode) ? 1 : 0;
    const bDirect = (b.affectedSymbols || []).includes(symbol) ? 2 : (b.affectedSectors || []).includes(sectorCode) ? 1 : 0;
    return (bDirect - aDirect) || (b.impactStrength - a.impactStrength);
  });

  const top = matching[0];
  const isDirectTarget = (top.affectedSymbols || []).includes(symbol) ||
    (sectorCode && (top.affectedSectors || []).includes(sectorCode));
  const curM = feature?.daily?.currentMetrics;
  const aboveVwap = orderbook?.available ? orderbook.aboveVwap : (feature?.daily?.vwapVnd ? feature.currentPrice >= feature.daily.vwapVnd : true);
  const clv = curM?.clv ?? 0.5;
  const upperWick = curM?.upperWickRatio ?? 0;

  const pubMs = top.publishedAt ? Date.parse(top.publishedAt) : NaN;
  const asOfMs = asOf instanceof Date ? asOf.getTime() : (asOf ? Date.parse(asOf) : NaN);
  const newsAfterTape = Number.isFinite(pubMs) && Number.isFinite(asOfMs) && pubMs > asOfMs;

  if (top.sentiment === 'BEARISH') {
    if (!isDirectTarget && top.impactScope !== 'MACRO') return null;
    return {
      verdict: 'NEGATIVE_CATALYST',
      impactStrength: top.impactStrength,
      impactScope: top.impactScope,
      summary: top.oneLineTakeaway || top.titleVi || top.title,
      newsId: top.newsId,
    };
  }

  if (top.sentiment === 'BULLISH') {
    if (newsAfterTape) {
      return {
        verdict: 'PENDING_BULL_CATALYST',
        impactStrength: top.impactStrength,
        impactScope: top.impactScope,
        summary: top.oneLineTakeaway || top.titleVi || top.title,
        newsId: top.newsId,
      };
    }
    const isSellTheNews = (isDirectTarget || top.sellTheNewsRisk === true) && !aboveVwap && upperWick >= 0.35 && clv <= 0.45;
    if (isSellTheNews) {
      return {
        verdict: 'SELL_THE_NEWS_TRAP',
        impactStrength: top.impactStrength,
        impactScope: top.impactScope,
        summary: top.oneLineTakeaway || top.titleVi || top.title,
        newsId: top.newsId,
      };
    }
    if (aboveVwap && clv >= 0.62) {
      return {
        verdict: 'CONFIRMED_BULL_CATALYST',
        impactStrength: top.impactStrength,
        impactScope: top.impactScope,
        summary: top.oneLineTakeaway || top.titleVi || top.title,
        newsId: top.newsId,
      };
    }
    return {
      verdict: 'PENDING_BULL_CATALYST',
      impactStrength: top.impactStrength,
      impactScope: top.impactScope,
      summary: top.oneLineTakeaway || top.titleVi || top.title,
      newsId: top.newsId,
    };
  }

  return null;
}

module.exports = {
  RSS_FEEDS,
  parseRssPubDate,
  parseRssItems,
  preFilterNewsItem,
  classifyNewsFallback,
  buildSemanticEventKey,
  computeTokenJaccard,
  isSemanticallyDuplicate,
  filterFreshBreakingForPush,
  recordPushedBreakingNews,
  resetConditionalFeedCache,
  getNewsRadarStats,
  loadNewsCatalystCache,
  saveNewsCatalystCache,
  loadNewsNotesStore,
  saveNewsNotesStore,
  upsertNewsNotes,
  getPendingNewsNotes,
  markNotesDigested,
  cleanupExpiredNewsData,
  pollVietnamNewsCatalysts,
  evaluateSymbolCatalyst,
};
