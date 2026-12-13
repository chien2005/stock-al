/**
 * AI STOCK HUNTER V4.0 - Vietnam Realtime News & AI Catalyst Radar
 * Thu thập tin nóng nội địa từ RSS công khai (CafeF, VnExpress, VnEconomy, Vietstock) & VNDirect Company News:
 * - Tầng 1 (0ms, 0 token): Lọc từ khóa vĩ mô/chính sách/ngành + 131 mã Seed Universe
 * - Tầng 2 (AI Classifier): Gom tối đa 5 tin mới / 1 request bằng OpenRouter/Gemini (có fallback rule-based an toàn)
 * - Tầng 3 (News × Tape Cross-Check): Tách biệt CONFIRMED_BULL_CATALYST vs SELL_THE_NEWS_TRAP vs NEGATIVE_CATALYST
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const { config } = require('../../config');
const { SEED_INSTRUMENTS, SEED_GROUPS } = require('../config/universeSeed');

const DATA_DIR = path.join(__dirname, '..', '..', '..', 'data');
const CATALYST_FILE = path.join(DATA_DIR, 'sh_news_catalysts.json');
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Accept': 'application/rss+xml, application/xml, text/xml, application/json, */*',
};

const RSS_FEEDS = [
  { source: 'CafeF_CK', url: 'https://cafef.vn/thi-truong-chung-khoan.rss' },
  { source: 'CafeF_VM', url: 'https://cafef.vn/vi-mo-dau-tu.rss' },
  { source: 'VnExpress_KD', url: 'https://vnexpress.net/rss/kinh-doanh.rss' },
  { source: 'VnEconomy_CK', url: 'https://vneconomy.vn/chung-khoan.rss' },
  { source: 'Vietstock_TT', url: 'https://vietstock.vn/830/chung-khoan/co-phieu.rss' },
];

const MACRO_KEYWORDS = [
  'chủ tịch nước', 'thủ tướng', 'tổng bí thư', 'đàm phán', 'thuế quan', 'thỏa thuận thương mại',
  'mỹ - việt', 'ngân hàng nhà nước', 'nhnn', 'lãi suất', 'room tín dụng', 'tỷ giá',
  'nâng hạng', 'ftse', 'msci', 'krx', 'đầu tư công', 'nghị định', 'luật đất đai',
  'fed', 'lạm phát', 'cpi', 'gdp', 'giá dầu', 'opec', 'hrc', 'cước vận tải', 'thuế chống bán phá giá',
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

const SECTOR_KEYWORDS = {
  BANK: ['ngân hàng', 'tín dụng', 'lãi suất huy động', 'nợ xấu', 'nim'],
  SECURITIES: ['chứng khoán', 'krx', 'nâng hạng', 'thanh khoản sàn', 'margin'],
  REAL_ESTATE: ['bất động sản', 'luật đất đai', 'nhà ở xã hội', 'trái phiếu bđs', 'gỡ vướng pháp lý'],
  INDUSTRIAL_RE: ['khu công nghiệp', 'vốn fdi', 'thuế quan', 'đàm phán thương mại'],
  STEEL_MAT: ['thép', 'hrc', 'chống bán phá giá', 'quặng sắt'],
  OIL_GAS: ['giá dầu', 'dầu thô', 'brent', 'lô b', 'ô môn', 'opec'],
  TECH: ['trí tuệ nhân tạo', 'chip ai', 'bán dẫn', 'nvidia', 'chuyển đổi số', 'viễn thông', '5g', 'công nghệ thông tin', 'trung tâm dữ liệu', 'phần mềm'],
  SEAPORT: ['cảng biển', 'cước tàu', 'container', 'xuất nhập khẩu', 'biển đỏ'],
  INFRASTRUCTURE: ['đầu tư công', 'cao tốc', 'sân bay long thành', 'đường sắt'],
  CHEMICALS: ['phân bón', 'phốt pho', 'hóa chất', 'cao su'],
};

const SEED_SYMBOL_SET = new Set(SEED_INSTRUMENTS.map(i => i.symbol));
let _catalystMemory = null;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function makeNewsId(title, link) {
  return crypto.createHash('md5').update(`${title || ''}|${link || ''}`).digest('hex').slice(0, 12);
}

function decodeHtml(str = '') {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRssItems(xmlText = '', source = 'RSS') {
  const items = [];
  const matches = xmlText.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const block of matches.slice(0, 18)) {
    const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const linkMatch = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    const descMatch = block.match(/<description[^>]*>([\s\S]*?)<\/description>/i);
    const pubMatch = block.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i);

    const title = decodeHtml(titleMatch?.[1] || '');
    const link = decodeHtml(linkMatch?.[1] || '');
    const summary = decodeHtml(descMatch?.[1] || '').slice(0, 240);
    if (!title) continue;

    const pubMs = pubMatch?.[1] ? Date.parse(pubMatch[1]) : Date.now();
    items.push({
      newsId: makeNewsId(title, link),
      source,
      title,
      summary,
      link,
      publishedAt: Number.isFinite(pubMs) ? new Date(pubMs).toISOString() : new Date().toISOString(),
    });
  }
  return items;
}

/**
 * Tầng 1: Pre-filter tốc độ 0ms theo từ khóa vĩ mô/ngành & 131 mã Seed
 */
function preFilterNewsItem(item) {
  const textRaw = `${item.title || ''} ${item.summary || ''}`;
  const textLower = textRaw.toLowerCase();

  const matchedMacro = MACRO_KEYWORDS.filter(k => textLower.includes(k));
  const matchedBull = CORPORATE_BULL_KEYWORDS.filter(k => textLower.includes(k));
  const matchedBear = CORPORATE_BEAR_KEYWORDS.filter(k => textLower.includes(k));

  const matchedSectors = [];
  for (const [secCode, kws] of Object.entries(SECTOR_KEYWORDS)) {
    if (kws.some(k => textLower.includes(k))) matchedSectors.push(secCode);
  }

  // Khớp mã chứng khoán viết hoa nguyên từ (VD: VCB, FPT, MSB...)
  const tokens = textRaw.match(/\b[A-Z]{3}\b/g) || [];
  const matchedSymbols = Array.from(new Set(tokens.filter(t => SEED_SYMBOL_SET.has(t))));

  const relevant = matchedMacro.length > 0 || matchedBull.length > 0 || matchedBear.length > 0 ||
    (matchedSymbols.length > 0 && (matchedSectors.length > 0 || /tăng|giảm|lãi|lỗ|mua|bán|cổ tức|kế hoạch|dự án|hợp đồng/i.test(textLower)));

  return {
    relevant,
    matchedMacro,
    matchedBull,
    matchedBear,
    matchedSectors,
    matchedSymbols,
  };
}

/**
 * Fallback phân loại deterministic khi không có AI key hoặc rate-limit
 */
function classifyNewsFallback(item, pre) {
  const isMacro = pre.matchedMacro.length > 0;
  let sentiment = 'NEUTRAL';
  if (pre.matchedBear.length > pre.matchedBull.length) sentiment = 'BEARISH';
  else if (pre.matchedBull.length > pre.matchedBear.length) sentiment = 'BULLISH';
  else if (/đàm phán|thỏa thuận|nâng hạng|giảm lãi suất|kích cầu|tăng trưởng|vượt kế hoạch/i.test(item.title)) sentiment = 'BULLISH';
  else if (/áp thuế|tăng lãi suất|khởi tố|bắt tạm giam|sụt giảm|bán tháo|căng thẳng|chiến tranh/i.test(item.title)) sentiment = 'BEARISH';

  const impactStrength = Math.min(10,
    5 +
    (isMacro ? 2 : 0) +
    (pre.matchedBear.length > 0 || pre.matchedBull.length > 0 ? 2 : 0) +
    (pre.matchedSymbols.length > 0 ? 1 : 0)
  );

  return {
    newsId: item.newsId,
    source: item.source,
    title: item.title,
    link: item.link,
    publishedAt: item.publishedAt,
    impactScope: isMacro ? 'MACRO' : (pre.matchedSymbols.length > 0 ? 'STOCK' : 'SECTOR'),
    sentiment,
    impactStrength,
    affectedSectors: pre.matchedSectors,
    affectedSymbols: pre.matchedSymbols,
    horizon: impactStrength >= 7 ? 'INTRADAY_SHOCK' : 'SHORT_TERM_TPLUS',
    sellTheNewsRisk: /chia cổ tức|kết quả kinh doanh|lãi quý/i.test(item.title),
    oneLineTakeaway: item.title.slice(0, 140),
    classifier: 'RULE_FALLBACK',
  };
}

/**
 * Tầng 2: Phân loại batch tối đa 5 tin bằng AI (OpenRouter / Gemini Flash) trong 1 request
 */
async function classifyNewsBatchWithAI(filteredPairs = []) {
  if (filteredPairs.length === 0) return [];
  const batch = filteredPairs.slice(0, 5);
  const validSectorCodes = SEED_GROUPS.map(g => g.sectorCode).join(', ');

  const prompt = [
    `Bạn là chuyên gia phân tích xúc tác (Catalyst) TTCK Việt Nam đánh T+.`,
    `Phân loại danh sách tin sau thành JSON array thuần (KHÔNG markdown, KHÔNG giải thích ngoài JSON).`,
    `Mỗi phần tử gồm: {"newsId","impactScope":"MACRO|SECTOR|STOCK","sentiment":"BULLISH|BEARISH|NEUTRAL","impactStrength":1-10,"affectedSectors":[...],"affectedSymbols":[...],"horizon":"INTRADAY_SHOCK|SHORT_TERM_TPLUS|NOISE","sellTheNewsRisk":true/false,"oneLineTakeaway":"tối đa 120 ký tự tiếng Việt"}.`,
    `Mã sector hợp lệ: ${validSectorCodes}.`,
    `Tin cần phân loại:`,
    ...batch.map((p, idx) => `${idx + 1}. [id=${p.item.newsId}] ${p.item.title} — ${p.item.summary}`),
  ].join('\n');

  let rawJsonText = null;

  // Thử OpenRouter trước (nếu có key)
  if (config.openRouter?.apiKey) {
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
          timeout: 8000,
        }
      );
      rawJsonText = res.data?.choices?.[0]?.message?.content || null;
    } catch (e) { /* fallback Gemini */ }
  }

  // Fallback Gemini Flash (nếu có key)
  if (!rawJsonText && config.geminiAI2?.apiKey) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${config.geminiAI2.model || 'gemini-flash-latest'}:generateContent?key=${config.geminiAI2.apiKey}`;
      const res = await axios.post(url, {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.1 },
      }, { timeout: 8000 });
      rawJsonText = res.data?.candidates?.[0]?.content?.parts?.[0]?.text || null;
    } catch (e) { /* fallback rules */ }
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
          return {
            newsId: item.newsId,
            source: item.source,
            title: item.title,
            link: item.link,
            publishedAt: item.publishedAt,
            impactScope: ['MACRO', 'SECTOR', 'STOCK'].includes(ai.impactScope) ? ai.impactScope : 'SECTOR',
            sentiment: ['BULLISH', 'BEARISH', 'NEUTRAL'].includes(ai.sentiment) ? ai.sentiment : 'NEUTRAL',
            impactStrength: Math.max(1, Math.min(10, Number(ai.impactStrength) || 5)),
            affectedSectors: Array.isArray(ai.affectedSectors) && ai.affectedSectors.length ? ai.affectedSectors : pre.matchedSectors,
            affectedSymbols: Array.isArray(ai.affectedSymbols) && ai.affectedSymbols.length ? ai.affectedSymbols.map(s => String(s).toUpperCase()) : pre.matchedSymbols,
            horizon: ['INTRADAY_SHOCK', 'SHORT_TERM_TPLUS', 'NOISE'].includes(ai.horizon) ? ai.horizon : 'SHORT_TERM_TPLUS',
            sellTheNewsRisk: Boolean(ai.sellTheNewsRisk),
            oneLineTakeaway: String(ai.oneLineTakeaway || item.title).slice(0, 140),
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
        _catalystMemory = parsed;
        return _catalystMemory;
      }
    }
  } catch (e) { /* fallback */ }
  _catalystMemory = { updatedAt: null, seenIds: [], catalysts: [] };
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
 * Quét toàn bộ nguồn RSS + VNDirect News, phân loại tin nóng mới & lưu cache 24h
 */
async function pollVietnamNewsCatalysts({ useAI = true } = {}) {
  const existing = loadNewsCatalystCache();
  const seenSet = new Set(existing.seenIds || []);
  const rawItems = [];

  await Promise.all(RSS_FEEDS.map(async (feed) => {
    try {
      const res = await axios.get(feed.url, { headers: HEADERS, timeout: 6000 });
      if (typeof res.data === 'string') {
        rawItems.push(...parseRssItems(res.data, feed.source));
      }
    } catch (e) { /* ignore single feed timeout */ }
  }));

  // Lọc tin mới chưa xử lý trong 24h qua
  const cutoff24h = Date.now() - 24 * 3600 * 1000;
  const freshPairs = [];
  for (const item of rawItems) {
    if (seenSet.has(item.newsId)) continue;
    const pubMs = Date.parse(item.publishedAt);
    if (Number.isFinite(pubMs) && pubMs < cutoff24h) continue;
    seenSet.add(item.newsId);
    const pre = preFilterNewsItem(item);
    if (pre.relevant) {
      freshPairs.push({ item, pre });
    }
  }

  let newlyClassified = [];
  if (freshPairs.length > 0) {
    newlyClassified = useAI
      ? await classifyNewsBatchWithAI(freshPairs)
      : freshPairs.slice(0, 8).map(({ item, pre }) => classifyNewsFallback(item, pre));
  }

  // Giữ lại các catalyst có impactStrength >= 6 trong 24h gần nhất
  const activeCatalysts = [
    ...newlyClassified.filter(c => c.horizon !== 'NOISE' && c.impactStrength >= 6),
    ...(existing.catalysts || []),
  ].filter(c => {
    const t = Date.parse(c.publishedAt);
    return !Number.isFinite(t) || t >= cutoff24h;
  }).slice(0, 40);

  const updated = {
    updatedAt: new Date().toISOString(),
    seenIds: Array.from(seenSet).slice(-400),
    catalysts: activeCatalysts,
  };
  saveNewsCatalystCache(updated);
  return { newlyAdded: newlyClassified.filter(c => c.horizon !== 'NOISE' && c.impactStrength >= 7), activeCatalysts };
}

/**
 * Tầng 3 (Deterministic): Đối chiếu Tin Tức × Bảng Điện cho 1 mã cụ thể
 * Phân biệt dứt khoát CONFIRMED_BULL_CATALYST vs SELL_THE_NEWS_TRAP vs NEGATIVE_CATALYST!
 */
function evaluateSymbolCatalyst({ symbol, sectorCode = null, activeCatalysts = [], feature = null, orderbook = null, asOf = null }) {
  if (!Array.isArray(activeCatalysts) || activeCatalysts.length === 0) return null;

  // Tìm catalyst mạnh nhất tác động trực tiếp đến mã, ngành, hoặc vĩ mô
  const matching = activeCatalysts.filter(c =>
    c.impactStrength >= 7 && (
      (c.affectedSymbols || []).includes(symbol) ||
      (sectorCode && (c.affectedSectors || []).includes(sectorCode)) ||
      c.impactScope === 'MACRO'
    )
  );
  if (matching.length === 0) return null;

  // Ưu tiên tin riêng mã > tin ngành > tin vĩ mô, rồi theo impactStrength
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

  // Nếu tin đăng SAU thời điểm nến hiện tại (VD: tin cuối tuần đối chiếu phiên thứ 6) -> chưa thể kết luận Sell-the-News
  const pubMs = top.publishedAt ? Date.parse(top.publishedAt) : NaN;
  const asOfMs = asOf instanceof Date ? asOf.getTime() : (asOf ? Date.parse(asOf) : NaN);
  const newsAfterTape = Number.isFinite(pubMs) && Number.isFinite(asOfMs) && pubMs > asOfMs;

  if (top.sentiment === 'BEARISH') {
    if (!isDirectTarget && top.impactScope !== 'MACRO') return null;
    return {
      verdict: 'NEGATIVE_CATALYST',
      impactStrength: top.impactStrength,
      impactScope: top.impactScope,
      summary: top.oneLineTakeaway || top.title,
      newsId: top.newsId,
    };
  }

  if (top.sentiment === 'BULLISH') {
    if (newsAfterTape) {
      return {
        verdict: 'PENDING_BULL_CATALYST',
        impactStrength: top.impactStrength,
        impactScope: top.impactScope,
        summary: top.oneLineTakeaway || top.title,
        newsId: top.newsId,
      };
    }
    // Bẫy ra tin xả hàng (Sell the News): chỉ gắn khi tin trực tiếp nhắm mã/ngành (hoặc gắn cờ sellTheNewsRisk) + bị xả râu trên dài dưới VWAP
    const isSellTheNews = (isDirectTarget || top.sellTheNewsRisk === true) && !aboveVwap && upperWick >= 0.35 && clv <= 0.45;
    if (isSellTheNews) {
      return {
        verdict: 'SELL_THE_NEWS_TRAP',
        impactStrength: top.impactStrength,
        impactScope: top.impactScope,
        summary: top.oneLineTakeaway || top.title,
        newsId: top.newsId,
      };
    }
    if (aboveVwap && clv >= 0.62) {
      return {
        verdict: 'CONFIRMED_BULL_CATALYST',
        impactStrength: top.impactStrength,
        impactScope: top.impactScope,
        summary: top.oneLineTakeaway || top.title,
        newsId: top.newsId,
      };
    }
    return {
      verdict: 'PENDING_BULL_CATALYST',
      impactStrength: top.impactStrength,
      impactScope: top.impactScope,
      summary: top.oneLineTakeaway || top.title,
      newsId: top.newsId,
    };
  }

  return null;
}

module.exports = {
  parseRssItems,
  preFilterNewsItem,
  classifyNewsFallback,
  loadNewsCatalystCache,
  saveNewsCatalystCache,
  pollVietnamNewsCatalysts,
  evaluateSymbolCatalyst,
};
