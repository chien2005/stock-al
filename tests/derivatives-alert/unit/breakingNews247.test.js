/**
 * Unit Tests — 24/7 Realtime Global & VN Breaking News Radar (V5.2)
 * Kiểm chứng triệt để:
 * - NEWS247-01: Strict pubDate parser (không bịa Date.now() cho bài thiếu/lỗi ngày đăng)
 * - NEWS247-02: Freshness Gate + Cold-Boot Guard (chặn tuyệt đối tin 10h-24h cũ bắn lại)
 * - NEWS247-03: Cross-Source & Cross-Language Semantic Dedup (EN -> VI 10h sau bị chặn, đảo chiều vẫn đi qua)
 * - NEWS247-04: Bilingual Pre-Filter & Noise Blocker (bắt sốc Thế Giới EN + chặn tin rác)
 * - NEWS247-05: HTML-Safe Telegram Breaking Formatter (thoát S&P 500, hiển thị tuổi tin theo phút)
 * - NEWS247-06: 24/7 Scheduler Wiring (không còn lịch mù 22h-07h hay chặn T7-CN)
 */

const { describe, it } = require('node:test');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const newsRadar = require('../../../src/stock_hunter/data/vnNewsRadarService');
const newsDigest = require('../../../src/stock_hunter/services/newsDigestAgentService');
const { STOCK_HUNTER_CONFIG } = require('../../../src/stock_hunter/config/stockHunterConfig');
const { formatBreakingNewsAlert } = require('../../../src/stock_hunter/services/notifierService');

describe('Breaking News 24/7 Radar (V5.2)', () => {
  it('NEWS247-01: Strict pubDate parser chuẩn RFC2822/CafeF/VN & KHÔNG bịa Date.now() khi lỗi', () => {
    const nowMs = Date.parse('2026-12-18T15:00:00Z');
    const r1 = newsRadar.parseRssPubDate('Fri, 18 Dec 2026 14:48:16 GMT', nowMs);
    assert.strictEqual(r1.reliable, true);
    assert.strictEqual(Math.round((nowMs - r1.ms) / 60000), 12);

    const r2 = newsRadar.parseRssPubDate('Fri, 18 Dec 26 20:57:00 +0700', nowMs);
    assert.strictEqual(r2.reliable, true);

    const r3 = newsRadar.parseRssPubDate('18/12/2026 21:45', nowMs);
    assert.strictEqual(r3.reliable, true);
    assert.strictEqual(Math.round((nowMs - r3.ms) / 60000), 15);

    const rBad = newsRadar.parseRssPubDate('invalid-date-string', nowMs);
    assert.strictEqual(rBad.reliable, false);
    assert.strictEqual(rBad.ms, null);

    const rEmpty = newsRadar.parseRssPubDate('', nowMs);
    assert.strictEqual(rEmpty.reliable, false);
    assert.strictEqual(rEmpty.ms, null);
  });

  it('NEWS247-02: Freshness Gate & Cold-Boot Guard chặn tin cũ 10h-24h & chặn spam khi Render restart', () => {
    const nowMs = Date.parse('2026-12-18T15:00:00Z');
    const candidates = [
      {
        newsId: 'fresh_global',
        region: 'GLOBAL',
        source: 'CNBC_Finance',
        title: 'Federal Reserve announces surprise 50bps emergency rate cut',
        publishedMs: nowMs - 4 * 60 * 1000,
        pubDateReliable: true,
        impactStrength: 10,
        sentiment: 'BULLISH',
        horizon: 'INTRADAY_SHOCK',
      },
      {
        newsId: 'stale_10h_global',
        region: 'GLOBAL',
        source: 'CNBC_Economy',
        title: 'Japan raises rates to fresh 31-year high',
        publishedMs: nowMs - 600 * 60 * 1000,
        pubDateReliable: true,
        impactStrength: 9,
        sentiment: 'BEARISH',
        horizon: 'INTRADAY_SHOCK',
      },
      {
        newsId: 'unreliable_date',
        region: 'VN',
        source: 'CafeF_CK',
        title: 'NHNN bất ngờ hạ lãi suất điều hành',
        publishedMs: null,
        pubDateReliable: false,
        impactStrength: 9,
        sentiment: 'BULLISH',
        horizon: 'INTRADAY_SHOCK',
      },
      {
        newsId: 'cold_boot_35m_global',
        region: 'GLOBAL',
        source: 'BBC_World',
        title: 'Iranian tanker attacks escalate near Strait of Hormuz',
        publishedMs: nowMs - 35 * 60 * 1000,
        pubDateReliable: true,
        impactStrength: 9,
        sentiment: 'BEARISH',
        horizon: 'INTRADAY_SHOCK',
      },
    ];

    const normalPush = newsRadar.filterFreshBreakingForPush(candidates, [], { nowMs, isColdBoot: false });
    assert.strictEqual(normalPush.length, 2, `Expected 2 fresh items in normal mode, got ${normalPush.length}`);
    assert.strictEqual(normalPush[0].newsId, 'fresh_global');
    assert.strictEqual(normalPush[0].ageMinutes, 4);
    assert.strictEqual(normalPush[1].newsId, 'cold_boot_35m_global');

    const coldPush = newsRadar.filterFreshBreakingForPush(candidates, [], { nowMs, isColdBoot: true });
    assert.strictEqual(coldPush.length, 1, `Expected only <=20m item on cold boot, got ${coldPush.length}`);
    assert.strictEqual(coldPush[0].newsId, 'fresh_global');
  });

  it('NEWS247-03: Cross-Language Semantic Dedup chặn báo VN dịch lại tin CNBC 10h sau, nhưng cho qua đảo chiều', () => {
    const t0 = Date.parse('2026-12-18T04:00:00Z');
    const t10h = t0 + 10 * 3600 * 1000;

    const cnbcAlert = {
      newsId: 'cnbc_boj_1',
      region: 'GLOBAL',
      title: 'Bank of Japan raises interest rates to fresh 31-year high',
      titleVi: 'BOJ tăng lãi suất lên đỉnh 31 năm',
      eventKey: newsRadar.buildSemanticEventKey('Bank of Japan raises interest rates to fresh 31-year high', t0),
      sentiment: 'BEARISH',
      pushedAtMs: t0,
    };

    const vnTranslated = {
      newsId: 'vneco_boj_2',
      region: 'VN',
      title: 'BOJ tăng lãi suất lên cao nhất 31 năm, phát tín hiệu tiếp tục thắt chặt',
      titleVi: 'BOJ tăng lãi suất lên cao nhất 31 năm',
      publishedMs: t10h - 5 * 60 * 1000,
      pubDateReliable: true,
      impactStrength: 9,
      sentiment: 'BEARISH',
      horizon: 'INTRADAY_SHOCK',
    };

    assert.strictEqual(
      newsRadar.isSemanticallyDuplicate(vnTranslated, [cnbcAlert], { nowMs: t10h, windowMs: 12 * 3600 * 1000 }),
      true,
      'Tin VN dịch lại tin BOJ đã bắn trên CNBC 10h trước phải bị chặn trùng!'
    );

    const pushed = newsRadar.filterFreshBreakingForPush([vnTranslated], [cnbcAlert], { nowMs: t10h });
    assert.strictEqual(pushed.length, 0);

    const warStrike = {
      newsId: 'war_1',
      title: 'Israel launches missile strikes on Iran oil facilities',
      eventKey: newsRadar.buildSemanticEventKey('Israel launches missile strikes on Iran oil facilities', t0),
      sentiment: 'BEARISH',
      pushedAtMs: t0,
    };
    const ceasefire = {
      newsId: 'war_2',
      title: 'Israel and Iran agree to immediate ceasefire deal',
      eventKey: newsRadar.buildSemanticEventKey('Israel and Iran agree to immediate ceasefire deal', t0 + 3600 * 1000),
      sentiment: 'BULLISH',
      publishedMs: t0 + 3600 * 1000 - 2 * 60 * 1000,
      pubDateReliable: true,
      impactStrength: 10,
      horizon: 'INTRADAY_SHOCK',
    };
    assert.strictEqual(
      newsRadar.isSemanticallyDuplicate(ceasefire, [warStrike], { nowMs: t0 + 3600 * 1000 }),
      false
    );
  });

  it('NEWS247-04: Bilingual Pre-Filter & Noise Blocker bắt sốc EN (Fed/Tariff/Oil/War) & lọc tin rác', () => {
    const fedItem = {
      region: 'GLOBAL',
      source: 'CNBC_Finance',
      title: 'Federal Reserve cuts interest rates by 50 basis points in surprise move',
      summary: 'Powell cites cooling labor market and inflation.',
    };
    const preFed = newsRadar.preFilterNewsItem(fedItem);
    assert.strictEqual(preFed.relevant, true);
    assert(preFed.urgencyHint >= 4);

    const fbFed = newsRadar.classifyNewsFallback(fedItem, preFed);
    assert.strictEqual(fbFed.sentiment, 'BULLISH');
    assert(fbFed.impactStrength >= 8, `Expected Fed shock >=8, got ${fbFed.impactStrength}`);
    assert(fbFed.affectedSectors.includes('BANK'));

    const noise1 = newsRadar.preFilterNewsItem({
      region: 'GLOBAL',
      source: 'GNews_WorldBiz',
      title: 'Our top 10 things to watch in the stock market Friday',
      summary: 'Daily roundup of stock ideas',
    });
    assert.strictEqual(noise1.relevant, false);

    const noise2 = newsRadar.preFilterNewsItem({
      region: 'VN',
      source: 'CafeF_QT',
      title: 'Người Việt được miễn visa 30 ngày ở những quốc gia nào?',
      summary: 'Thông tin du lịch quốc tế',
    });
    assert.strictEqual(noise2.relevant, false);
  });

  it('NEWS247-05: HTML-Safe Telegram Breaking Formatter thoát S&P 500 & hiển thị tuổi tin theo phút', () => {
    const now = new Date('2026-12-18T15:00:00Z');
    const html = formatBreakingNewsAlert([{
      newsId: 'sp500_1',
      region: 'GLOBAL',
      source: 'CNBC_Top',
      title: 'S&P 500 plunges >2% after Trump announces new 25% tariff <breaking>',
      titleVi: 'S&P 500 lao dốc >2% sau tuyên bố thuế quan 25% mới của ông Trump',
      oneLineTakeaway: 'Áp lực GAP DOWN nhóm KCN & Cảng biển VN phiên sáng.',
      impactScope: 'MACRO',
      impactStrength: 9,
      sentiment: 'BEARISH',
      affectedSectors: ['INDUSTRIAL_RE', 'SEAPORT'],
      affectedSymbols: ['KBC', 'IDC', 'GMD'],
      publishedMs: now.getTime() - 3 * 60 * 1000,
      ageMinutes: 3,
      link: 'https://www.cnbc.com/2026/12/18/tariff-shock.html',
    }], now);

    assert(html.includes('S&amp;P 500'));
    assert(html.includes('&gt;2%'));
    assert(html.includes('&lt;breaking&gt;'));
    assert(html.includes('3p trước'));
    assert(html.includes('CNBC_Top'));
    assert(html.includes('Xem nguồn'));
  });

  it('NEWS247-06: 24/7 Scheduler Wiring chạy 24/24 interval & có >=10 nguồn Global + >=6 nguồn VN', () => {
    const globalFeeds = newsRadar.RSS_FEEDS.filter(f => f.region === 'GLOBAL');
    const vnFeeds = newsRadar.RSS_FEEDS.filter(f => f.region === 'VN');
    assert(globalFeeds.length >= 10, `Cần >=10 nguồn Global, hiện có ${globalFeeds.length}`);
    assert(vnFeeds.length >= 6, `Cần >=6 nguồn VN, hiện có ${vnFeeds.length}`);

    const indexSrc = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'src', 'index.js'), 'utf8');
    assert(!indexSrc.includes('*/5 7-15,19-21 * * 1-5'), 'Phải gỡ bỏ cron cũ bị mù 22h-07h & T7-CN');
    assert(indexSrc.includes('newsRadarTimer = setInterval(runBreakingNews247'), 'Phải chạy 24/7 interval');
  });

  it('NEWS247-07: Silent System News Notes lưu ngầm mặc định & gộp tin trùng EN/VI', () => {
    assert.strictEqual(STOCK_HUNTER_CONFIG.notifications.newsSilentCollectOnly, true, 'Mặc định phải lưu ngầm, không bắn lẻ tẻ');
    const nowMs = Date.parse('2026-12-19T12:00:00Z');
    // Reset tạm trong test rồi kiểm chứng upsert + gộp trùng ngữ nghĩa
    newsRadar.saveNewsNotesStore({ updatedAt: null, lastCleanupAt: null, lastDigestBySlot: {}, notes: [] });
    newsRadar.upsertNewsNotes([
      {
        newsId: 'n_en_boj',
        region: 'GLOBAL',
        source: 'CNBC_Economy',
        title: 'Bank of Japan raises interest rates to fresh 31-year high',
        titleVi: 'BOJ tăng lãi suất lên đỉnh 31 năm',
        publishedMs: nowMs - 2 * 3600 * 1000,
        impactScope: 'MACRO',
        sentiment: 'BEARISH',
        impactStrength: 9,
        affectedSectors: ['BANK', 'SECURITIES'],
        affectedSymbols: ['VCB', 'SSI'],
        horizon: 'INTRADAY_SHOCK',
        oneLineTakeaway: 'Áp lực rút vốn carry-trade & tỷ giá',
      },
      {
        newsId: 'n_vi_boj_dup',
        region: 'VN',
        source: 'VnEconomy_CK',
        title: 'BOJ tăng lãi suất lên cao nhất 31 năm',
        titleVi: 'BOJ tăng lãi suất lên cao nhất 31 năm',
        publishedMs: nowMs - 30 * 60 * 1000,
        impactScope: 'MACRO',
        sentiment: 'BEARISH',
        impactStrength: 8,
        affectedSectors: ['BANK'],
        affectedSymbols: ['VCB'],
        horizon: 'SHORT_TERM_TPLUS',
        oneLineTakeaway: 'Báo VN dịch lại tin BOJ',
      },
      {
        newsId: 'n_oil_shock',
        region: 'GLOBAL',
        source: 'OilPrice',
        title: 'Brent crude surges above $92 amid Strait of Hormuz tanker attacks',
        titleVi: 'Dầu Brent vọt qua 92 USD do căng thẳng eo biển Hormuz',
        publishedMs: nowMs - 45 * 60 * 1000,
        impactScope: 'SECTOR',
        sentiment: 'BULLISH',
        impactStrength: 9,
        affectedSectors: ['OIL_GAS'],
        affectedSymbols: ['GAS', 'PVD'],
        horizon: 'INTRADAY_SHOCK',
        oneLineTakeaway: 'Nhóm dầu khí thượng nguồn hưởng lợi trực tiếp',
      },
    ], nowMs);

    const pending = newsRadar.getPendingNewsNotes({ maxAgeHours: 24, nowMs });
    assert.strictEqual(pending.length, 2, '2 tin BOJ EN/VI cùng sự kiện phải gộp thành 1 note duy nhất');
    const bojNote = pending.find(n => n.newsId === 'n_en_boj');
    assert(bojNote && bojNote.corroboratingSources.includes('VnEconomy_CK'), 'Phải ghi nhận nguồn xác thực chéo');
  });

  it('NEWS247-08: Daily Backtest Engine chấm điểm HIT/MISS chính xác & tự sinh bài học cho AI', () => {
    const asOfDay1 = new Date('2026-12-18T00:55:00Z'); // 07:55 VN ngày 18/12
    const asOfDay2 = new Date('2026-12-19T00:55:00Z'); // 07:55 VN ngày 19/12
    const mockLedger = { updatedAt: null, records: [] };
    const snapMap = new Map([
      ['GAS', { symbol: 'GAS', sector: 'OIL_GAS', priceVnd: 70000 }],
      ['FPT', { symbol: 'FPT', sector: 'TECH', priceVnd: 140000 }],
      ['SSI', { symbol: 'SSI', sector: 'SECURITIES', priceVnd: 26000 }],
    ]);

    const updatedLedger = newsDigest.recordDigestPredictions({
      slotKey: '2026-12-18_MORNING',
      slotType: 'MORNING',
      targetSessionDate: '2026-12-18',
      marketBias: 'DIVERGENT',
      vnindexRefClose: 1270,
      bullishStocks: [
        { symbol: 'GAS', sector: 'OIL_GAS', thesis: 'Giá dầu tăng sốc' },
        { symbol: 'FPT', sector: 'TECH', thesis: 'Tin AI tích cực' },
      ],
      bearishStocks: [
        { symbol: 'SSI', sector: 'SECURITIES', thesis: 'Áp lực lãi suất BOJ' },
      ],
      snapshotsBySymbol: snapMap,
      asOf: asOfDay1,
      ledgerOverride: mockLedger,
    });

    const dailyBars = {
      VNINDEX: [{ dateStr: '2026-12-18', close: 1265 }], // -0.39%
      GAS: [{ dateStr: '2026-12-18', close: 72800 }],    // +4.0% -> BULLISH HIT
      FPT: [{ dateStr: '2026-12-18', close: 137200 }],   // -2.0% -> BULLISH MISS
      SSI: [{ dateStr: '2026-12-18', close: 25350 }],    // -2.5% -> BEARISH HIT
    };

    const scorecard = newsDigest.evaluatePendingBacktests({
      dailyBarsBySymbol: dailyBars,
      asOf: asOfDay2,
      ledgerOverride: updatedLedger,
    });

    assert.strictEqual(scorecard.totalEvaluated14d, 3);
    assert.strictEqual(scorecard.hits14d, 2, 'GAS (Bull +4%) & SSI (Bear -2.5%) phải HIT');
    assert.strictEqual(scorecard.misses14d, 1, 'FPT (Bull -2%) phải MISS');
    assert.strictEqual(scorecard.winRate14dPct, 66.7);
    assert(scorecard.bestCall && scorecard.bestCall.symbol === 'GAS');
    assert(scorecard.worstCall && scorecard.worstCall.symbol === 'FPT');
    assert(scorecard.selfLearningLesson.length > 20);
  });

  it('NEWS247-09: AI Digest Formatter (07:55 & 20:00) hiển thị CP liên quan, Backtest & thống kê dọn sạch 24h', () => {
    const now = new Date('2026-12-19T00:55:00Z');
    const notes = newsRadar.getPendingNewsNotes({ maxAgeHours: 24, nowMs: now.getTime() });
    const fakeBars = {
      GAS: Array.from({ length: 22 }, (_, i) => ({ dateStr: `2026-11-${String(i + 1).padStart(2, '0')}`, close: 68000 + i * 200 })),
      VCB: Array.from({ length: 22 }, (_, i) => ({ dateStr: `2026-11-${String(i + 1).padStart(2, '0')}`, close: 92000 - i * 100 })),
    };
    const snaps = newsDigest.buildRelatedStockSnapshots(notes, fakeBars, {});
    const snapMap = new Map(snaps.map(s => [s.symbol, s]));
    const synth = newsDigest.buildFallbackSynthesis({ slotType: 'MORNING', notes, snapshots: snaps, scorecard: null });
    const msg = newsDigest.formatNewsDigestTelegramMessage({
      slotType: 'MORNING',
      asOf: now,
      notesCount: notes.length,
      globalNotesCount: 2,
      vnNotesCount: 0,
      synthesis: synth,
      snapshotsBySymbol: snapMap,
      scorecard: { totalEvaluated14d: 3, hits14d: 2, misses14d: 1, flats14d: 0, winRate14dPct: 66.7, bullAvgRetPct: 1.0, bearAvgRetPct: -2.5, latestEvaluatedRecord: null },
      cleanupStats: { removedNotes: 5, removedCatalysts: 4, remainingNotes: 2 },
    });

    assert(msg.includes('TỔNG HỢP TIN TỨC SÁNG &amp; AI AGENT (07:55)'));
    assert(msg.includes('CỔ PHIẾU LIÊN QUAN HƯỞNG LỢI'));
    assert(msg.includes('BACKTEST AI AGENT HẰNG NGÀY'));
    assert(msg.includes('66.7%'));
    assert(msg.includes('Tự động làm sạch hệ thống (&gt;24h)'));
  });

  it('NEWS247-10: Auto-Clean 24h xóa sạch toàn bộ note & cache tin tức cũ > 24h, giữ lại tin mới < 24h', () => {
    const nowMs = Date.parse('2026-12-20T13:00:00Z');
    const oldMs = nowMs - 26 * 3600 * 1000; // 26h trước -> PHẢI XÓA
    const freshMs = nowMs - 3 * 3600 * 1000; // 3h trước -> GIỮ LẠI

    newsRadar.saveNewsNotesStore({
      updatedAt: new Date(oldMs).toISOString(),
      lastCleanupAt: null,
      lastDigestBySlot: {},
      notes: [
        { newsId: 'old_1', title: 'Old note 26h ago', publishedMs: oldMs, collectedMs: oldMs, impactStrength: 9 },
        { newsId: 'fresh_1', title: 'Fresh note 3h ago', publishedMs: freshMs, collectedMs: freshMs, impactStrength: 8 },
      ],
    });
    newsRadar.saveNewsCatalystCache({
      updatedAt: new Date(oldMs).toISOString(),
      seenIds: ['old_1', 'old_seen_only', 'fresh_1'],
      seenMap: { old_1: oldMs, old_seen_only: oldMs, fresh_1: freshMs },
      pushedHistory: [{ newsId: 'old_1', pushedAtMs: oldMs }],
      catalysts: [
        { newsId: 'old_1', title: 'Old cat', publishedMs: oldMs, impactStrength: 9 },
        { newsId: 'fresh_1', title: 'Fresh cat', publishedMs: freshMs, impactStrength: 8 },
      ],
    });

    const stats = newsRadar.cleanupExpiredNewsData({ maxAgeHours: 24, nowMs });
    assert.strictEqual(stats.removedNotes, 1);
    assert.strictEqual(stats.remainingNotes, 1);
    assert.strictEqual(stats.removedCatalysts, 1);
    assert.strictEqual(stats.remainingCatalysts, 1);
    assert.strictEqual(stats.removedSeenIds, 2);

    const afterNotes = newsRadar.loadNewsNotesStore(true);
    assert.strictEqual(afterNotes.notes.length, 1);
    assert.strictEqual(afterNotes.notes[0].newsId, 'fresh_1');
    const afterCats = newsRadar.loadNewsCatalystCache(true);
    assert.strictEqual(afterCats.catalysts.length, 1);
    assert.strictEqual(afterCats.pushedHistory.length, 0);
  });

  it('NEWS247-11: Scheduler 07:55 & 20:00 + Render Config wiring đầy đủ', () => {
    const indexSrc = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'src', 'index.js'), 'utf8');
    const renderYaml = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'render.yaml'), 'utf8');
    assert(indexSrc.includes('config.cronNewsDigestMorning'), 'Phải gắn lịch tổng hợp sáng 07:55');
    assert(indexSrc.includes('config.cronNewsDigestEvening'), 'Phải gắn lịch tổng hợp tối 20:00');
    assert(indexSrc.includes('runScheduledNewsDigest'), 'Phải gọi runScheduledNewsDigest');
    assert(renderYaml.includes('NEWS_SILENT_COLLECT_ONLY'));
    assert(renderYaml.includes('55 7 * * *'));
    assert(renderYaml.includes('0 20 * * *'));
  });

  it('NEWS247-12: E2E runScheduledNewsDigest chạy trọn vẹn cả T7 20:00 & CN 07:55 không lỗi calendar', async () => {
    const satEvening = new Date('2026-12-19T13:00:00Z'); // 20:00 T7 VN
    const sunMorning = new Date('2026-12-20T00:55:00Z'); // 07:55 CN VN

    assert.strictEqual(newsDigest.resolveTargetSessionDate('EVENING', satEvening), '2026-12-21');
    assert.strictEqual(newsDigest.resolveTargetSessionDate('MORNING', sunMorning), '2026-12-21');

    const resEve = await newsDigest.runScheduledNewsDigest({
      slotType: 'EVENING',
      sendTelegram: false,
      useAI: false,
      skipLivePoll: true,
      asOf: satEvening,
    });
    assert.strictEqual(resEve.slotType, 'EVENING');
    assert.strictEqual(resEve.targetSessionDate, '2026-12-21');
    assert(resEve.message.includes('TỔNG HỢP TIN TỨC TỐI &amp; AI AGENT (20:00)'));

    const resMorn = await newsDigest.runScheduledNewsDigest({
      slotType: 'MORNING',
      sendTelegram: false,
      useAI: false,
      skipLivePoll: true,
      asOf: sunMorning,
    });
    assert.strictEqual(resMorn.slotType, 'MORNING');
    assert.strictEqual(resMorn.targetSessionDate, '2026-12-21');
    assert(resMorn.message.includes('TỔNG HỢP TIN TỨC SÁNG &amp; AI AGENT (07:55)'));
  });
});
