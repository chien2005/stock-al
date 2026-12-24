/**
 * Unit tests for VN30F Morning Analyst V2.0 (08:05 AM Mon-Fri Gemini + Global News + ATO/ATC Gap Adaptation)
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  loadMorningAnalystMasterPrompt,
  computePivotAndFibo,
  computeAtoAtcGapStatistics,
  getCandidateGeminiModels,
  generateReportWithLatestGemini,
  markdownToTelegramHtml,
  splitTelegramHtmlReport,
  runMorningAnalystV2Job,
} = require('../../../src/derivatives/morningAnalystV2Service');

test('MAV2-01: Agent Master Prompt V2.0 loads cleanly with all 15 sections & ATO/ATC Gap adaptation rules', () => {
  const prompt = loadMorningAnalystMasterPrompt();
  assert.ok(prompt.length > 5000, 'Master prompt must contain full detailed analyst instructions');
  for (let i = 1; i <= 15; i++) {
    const tag = `PHẦN ${String(i).padStart(2, '0')}`;
    assert.ok(prompt.includes(tag), `Master prompt must include ${tag}`);
  }
  assert.match(prompt, /GAP ATO/i);
  assert.match(prompt, /ATC/i);
  assert.match(prompt, /Re-Anchor/i);
  assert.match(prompt, /Breakaway Gap/i);
});

test('MAV2-02: computeAtoAtcGapStatistics & computePivotAndFibo compute real gap fill rate, ATC jump & Pivot/Fibo accurately', () => {
  const dailyBars = [
    { dateKey: '2026-12-10', open: 1750, high: 1756, low: 1748, close: 1754, volume: 180000 },
    { dateKey: '2026-12-11', open: 1760, high: 1762, low: 1753, close: 1756, volume: 210000 }, // +6pt gap, filled (low 1753 <= 1754)
    { dateKey: '2026-12-12', open: 1748, high: 1750, low: 1742, close: 1745, volume: 240000 }, // -8pt gap, NOT filled (high 1750 < 1756)
    { dateKey: '2026-12-15', open: 1746, high: 1754, low: 1744, close: 1752, volume: 195000 }, // +1pt small gap
  ];
  const bars5m = [
    { dateKey: '2026-12-15', hhmm: '14:25', close: 1748.5 },
    { dateKey: '2026-12-15', hhmm: '14:45', close: 1752.0 },
  ];

  const stats = computeAtoAtcGapStatistics(dailyBars, bars5m);
  assert.equal(stats.sessionsAnalyzed, 3);
  assert.equal(stats.countGapGe3, 2);
  assert.equal(stats.countGapGe8, 1);
  assert.equal(stats.maxAbsGapPts, 8.0);
  assert.equal(stats.gapFillRateGe3Pct, 50.0);
  assert.ok(stats.lastSessionAtcJump);
  assert.equal(stats.lastSessionAtcJump.atcDeltaPts, 3.5);
  assert.equal(stats.lastSessionAtcJump.isAbnormalAtc, true);

  const pf = computePivotAndFibo(dailyBars);
  assert.equal(pf.pivot.P, 1750.0); // (1754 + 1744 + 1752) / 3 = 1750
  assert.equal(pf.pivot.R1, 1756.0);
  assert.equal(pf.pivot.S1, 1746.0);
  assert.equal(pf.fibo.swingHigh, 1762.0);
  assert.equal(pf.fibo.swingLow, 1742.0);
  assert.equal(pf.fibo.f500, 1752.0);
});

test('MAV2-03: Gemini model priority uses latest Gemini 2.5 Pro -> 2.5 Flash -> flash-latest & enables Google Search Grounding with failover', async () => {
  const models = getCandidateGeminiModels({});
  assert.equal(models[0], 'gemini-2.5-pro');
  assert.equal(models[1], 'gemini-2.5-flash');

  const attemptedCalls = [];
  const mockFactory = () => ({
    getGenerativeModel: (opts) => ({
      generateContent: async () => {
        attemptedCalls.push({ model: opts.model, hasSearch: Boolean(opts.tools?.some(t => t.googleSearch)) });
        // Fail first attempt (gemini-2.5-pro with googleSearch) -> succeed on second (gemini-2.5-pro without search)
        if (attemptedCalls.length === 1) throw new Error('Search tool quota limit');
        return {
          response: {
            text: () => '## PHẦN 01 — DASHBOARD\n' + 'Phân tích chuyên sâu VN30F1M và thích ứng GAP ATO/ATC. '.repeat(20),
          },
        };
      },
    }),
  });

  const res = await generateReportWithLatestGemini('test prompt', {
    apiKeys: ['mock-key-1'],
    models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    genAIFactory: mockFactory,
  });

  assert.equal(res.success, true);
  assert.equal(res.modelUsed, 'gemini-2.5-pro');
  assert.equal(attemptedCalls[0].hasSearch, true, 'Must attempt Google Search Grounding first on Gemini 2.5');
  assert.equal(attemptedCalls[1].hasSearch, false, 'Must failover gracefully if grounding fails');
});

test('MAV2-04: Markdown->Telegram HTML converter & chunk splitter preserve <pre> blocks & deliver paginated report', async () => {
  const longSection = Array.from({ length: 15 }, (_, i) => (
    `## PHẦN ${String(i + 1).padStart(2, '0')} — NỘI DUNG CHIẾN LƯỢC\n` +
    `**Nhận định:** Thị trường VN30F1M & Mỹ ${'<test>'} mở GAP ATO.\n\n` +
    '```text\n' +
    '1765.0 | 🔴 Kháng cự mạnh\n' +
    '1755.0 | 🔵 Đóng cửa tham chiếu\n' +
    '1745.0 | 🟢 Hỗ trợ mạnh\n' +
    '```'
  )).join('\n\n');

  const html = markdownToTelegramHtml(longSection);
  assert.ok(html.includes('&lt;test&gt;'), 'Must escape raw angle brackets');
  assert.ok(html.includes('<pre>'), 'Must preserve fenced blocks as <pre>');

  const chunks = splitTelegramHtmlReport(html, 1200);
  assert.ok(chunks.length >= 3, `Expected multi-chunk pagination, got ${chunks.length}`);
  for (const ch of chunks) {
    const openPre = (ch.match(/<pre>/g) || []).length;
    const closePre = (ch.match(/<\/pre>/g) || []).length;
    assert.equal(openPre, closePre, 'Every Telegram chunk must have balanced <pre> tags');
  }

  // Full job end-to-end with mocked bundle, Gemini & Telegram sender
  const sentChunks = [];
  const jobRes = await runMorningAnalystV2Job({
    sendTelegram: true,
    bundle: {
      generatedAt: { dateStr: '18/12/2026', full: '08:05:00 Thứ Sáu, 18/12/2026 (Asia/Ho_Chi_Minh)' },
      contract: { f1mSymbol: '41I1GC000', f1mMatureDate: '17/12/2026' },
      vn30f1m: { latestBar: { close: 1755 } },
      indices: { basis: 1.5, vn30: { close: 1753.5 }, vnindex: { close: 1680 } },
      indicators: { daily: { rsi14: 54, macd: { histogram: 0.4 }, atr14: 18 } },
      levels: { pivot: { P: 1754, R1: 1760, R2: 1766, S1: 1748, S2: 1742 }, fibo: { swingLow: 1740, swingHigh: 1765, f382_fromHigh: 1755.5, f500: 1752.5, f618_fromHigh: 1749.5 } },
      gapStats: { sessionsAnalyzed: 20, avgAbsGapPts: 4.2, maxAbsGapPts: 11.5, countGapGe3: 11, gapFillRateGe3Pct: 63.6 },
      globalMarkets: { indices: [{ region: '🇺🇸 Mỹ', name: 'S&P 500', price: '6050', changePercent: '+0.8%' }] },
      newsRss: [],
    },
    geminiOptions: {
      apiKeys: ['mock-key'],
      models: ['gemini-2.5-pro'],
      genAIFactory: () => ({
        getGenerativeModel: () => ({
          generateContent: async () => ({
            response: { text: () => longSection },
          }),
        }),
      }),
    },
    sendChunkFn: async (chunk) => {
      sentChunks.push(chunk);
      return true;
    },
  });

  assert.equal(jobRes.success, true);
  assert.equal(jobRes.usedAi, true);
  assert.equal(jobRes.modelUsed, 'gemini-2.5-pro');
  assert.equal(jobRes.delivered, true);
  assert.equal(jobRes.chunksCount, 1, 'Compact morning plan must fit in a single Telegram message');
  assert.ok(sentChunks[0].split('\n').length <= 20, `Expected <=20 lines, got ${sentChunks[0].split('\n').length}`);
  assert.match(sentChunks[0], /Trading Analyst V2\.0/);
  assert.match(sentChunks[0], /Fibo/i);
  assert.match(sentChunks[0], /R1|Kháng cự/i);
  assert.match(sentChunks[0], /S1|Hỗ trợ/i);
  assert.match(sentChunks[0], /MUA|LONG/i);
  assert.match(sentChunks[0], /BÁN|SHORT/i);
});

test('MAV2-05: Concise <=20-line enforcer handles verbose AI (>30 lines) & fallback with Fibo, S/R, and LONG/SHORT entry zones', async () => {
  const sampleBundle = {
    generatedAt: { dateStr: '24/12/2026', timeStr: '08:05:00', full: '08:05:00 Thứ Năm, 24/12/2026 (Asia/Ho_Chi_Minh)' },
    contract: { f1mSymbol: '41I1H1000', f1mMatureDate: '21/01/2027' },
    vn30f1m: { latestBar: { close: 1702.0 } },
    indices: { basis: 2.1, vn30: { close: 1699.9 }, vnindex: { close: 1645.0 } },
    indicators: { daily: { rsi14: 48.2, macd: { histogram: -0.3 }, atr14: 15.0 } },
    levels: {
      pivot: { P: 1701.5, R1: 1709.0, R2: 1716.0, S1: 1694.0, S2: 1687.0 },
      fibo: { swingLow: 1685.0, swingHigh: 1720.0, f236_fromHigh: 1711.7, f382_fromHigh: 1706.6, f500: 1702.5, f618_fromHigh: 1698.4, f786_fromHigh: 1692.5 },
    },
    gapStats: { sessionsAnalyzed: 20, avgAbsGapPts: 3.8, maxAbsGapPts: 10.2, countGapGe3: 9, gapFillRateGe3Pct: 66.7 },
    globalMarkets: { indices: [{ region: '🇺🇸 Mỹ', name: 'S&P 500', price: '6050', changePercent: '+0.4%' }] },
    newsRss: [],
  };

  // Case A: Verbose 35-line AI output with <pre> ASCII chart -> must clamp strictly <=20 lines and keep key sections
  const verboseAi = [
    '**🌅 PLAN PS ĐẦU NGÀY — 41I1H1000 (24/12/2026)**',
    'F1M: 1702.0 | VN30: 1699.9 | Basis: +2.1đ | ATR14: 15.0đ',
    'Quốc tế: S&P 500 +0.4% | Xu hướng: SIDEWAY 2 CHIỀU',
    '```text',
    '1720 | Đỉnh',
    '1702 | Đóng cửa',
    '1685 | Đáy',
    '```',
    ...Array.from({ length: 18 }, (_, i) => `Ghi chú diễn giải phụ dòng số ${i + 1} không bắt buộc`),
    'Kháng cự chính: R1 1709.0 | R2 1716.0',
    'Hỗ trợ chính: S1 1694.0 | S2 1687.0 | Pivot P 1701.5',
    'Fibo (1685–1720): 23.6% 1711.7 | 38.2% 1706.6 | 50% 1702.5 | 61.8% 1698.4 | 78.6% 1692.5',
    'MUA (LONG) dự kiến: vùng 1697.4–1699.4 | SL: 1693.6 | TP1: 1704.0 | TP2: 1709.0',
    'BÁN (SHORT) dự kiến: vùng 1705.6–1707.6 | SL: 1711.4 | TP1: 1701.1 | TP2: 1694.0',
    'GAP ATO: ≥3đ không đuổi 09h00–09h15, chờ 15s–2p xác nhận.',
  ].join('\n');

  const sentAi = [];
  const aiJob = await runMorningAnalystV2Job({
    sendTelegram: true,
    bundle: sampleBundle,
    geminiOptions: {
      apiKeys: ['mock-key'],
      models: ['gemini-2.5-pro'],
      genAIFactory: () => ({
        getGenerativeModel: () => ({
          generateContent: async () => ({ response: { text: () => verboseAi } }),
        }),
      }),
    },
    sendChunkFn: async (c) => { sentAi.push(c); return true; },
  });
  assert.equal(aiJob.chunksCount, 1);
  assert.ok(aiJob.lineCount <= 20, `AI plan must be <=20 lines, got ${aiJob.lineCount}`);
  assert.doesNotMatch(sentAi[0], /<pre>/i);
  assert.match(sentAi[0], /Fibo/i);
  assert.match(sentAi[0], /1697\.4–1699\.4/);
  assert.match(sentAi[0], /1705\.6–1707\.6/);

  // Case B: Gemini fails -> deterministic fallback must still be <=20 lines with Fibo, S/R, LONG, SHORT
  const sentFb = [];
  const fbJob = await runMorningAnalystV2Job({
    sendTelegram: true,
    bundle: sampleBundle,
    geminiOptions: { apiKeys: [] },
    sendChunkFn: async (c) => { sentFb.push(c); return true; },
  });
  assert.equal(fbJob.usedAi, false);
  assert.equal(fbJob.chunksCount, 1);
  const fbLines = sentFb[0].split('\n');
  assert.ok(fbLines.length <= 20, `Fallback plan must be <=20 lines, got ${fbLines.length}`);
  assert.match(sentFb[0], /Kháng cự chính/i);
  assert.match(sentFb[0], /Hỗ trợ chính/i);
  assert.match(sentFb[0], /Fibo/i);
  assert.match(sentFb[0], /61\.8%/);
  assert.match(sentFb[0], /MUA \(LONG\)/i);
  assert.match(sentFb[0], /BÁN \(SHORT\)/i);
  assert.match(sentFb[0], /SL:/);
  assert.match(sentFb[0], /TP1:/);
});
