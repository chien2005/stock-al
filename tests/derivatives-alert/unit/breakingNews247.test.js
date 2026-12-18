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
});
