/**
 * Kiểm chứng thực chiến Anti-Shark Institutional T+ V7 (V6.2)
 * - Dry-run (KHÔNG gửi Telegram ra ngoài!)
 * - 1) Chạy runV61Plan thật trên dữ liệu chốt 2026-12-31 (phiên đích 2027-01-04) có nạp M5/ATC thật
 * - 2) Xác minh VIB, PET, VJC, MSB, PAN, SBT, BSI KHÔNG lọt v1Inputs & bị điểm mặt trong sharkTrapWarnings
 * - 3) Chạy đối chiếu Backtest 3.2 năm (2024–2026, sau phí/thuế 0.46% & khóa T+2 VSDC)
 */

const sh = require('../src/stock_hunter');

async function run() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('🦈 KIỂM CHỨNG THỰC CHIẾN ANTI-SHARK T+ V7 (2026-12-31 → 2027-01-04)');
  console.log('═══════════════════════════════════════════════════════════════\n');

  const now = new Date('2027-01-01T21:00:00+07:00');
  const plan = await sh.v61.runV61Plan({
    now,
    dryRun: true,
    fetchM5: true,
    m5MaxSymbols: 185,
  });

  const bannedWatch = ['PET', 'VIB', 'VJC', 'MSB', 'PAN', 'SBT', 'BSI'];
  console.log(`📌 Anchor: ${plan.dataAnchorDateStr} | Target: ${plan.targetDateStr}`);
  console.log(`📌 M5 Coverage (M): FULL=${plan.m5Coverage.base.full}, M15=${plan.m5Coverage.base.m15Only}, MISSING=${plan.m5Coverage.base.missing}`);
  console.log(`📌 Market State: ${plan.marketState.stateCode} (${plan.marketState.stateLabelVi}) | Breadth >MA20: ${plan.marketState.breadth.pctAboveMa20?.toFixed(1)}%`);
  console.log(`📌 Cash Allocation: ${plan.regimeAllocation.cashPctLabel}`);
  console.log(`📌 TOP 1 DAILY V6: ${plan.top1DailyV6?.symbol} (${plan.top1DailyV6?.scoreDisplay}, forced=${plan.top1DailyV6?.forced})`);
  console.log(`📌 V1 Priority Buys (${plan.v1Inputs.length}):`, plan.v1Inputs.map(x => `${x.symbol}(${x.scoreTDisplay})`).join(', ') || 'KHÔNG CÓ (ưu tiên giữ tiền mặt)');

  console.log('\n🔍 Kiểm tra 7 mã bẫy đã bị chặn hay chưa:');
  for (const sym of bannedWatch) {
    const inV1 = plan.v1Inputs.some(x => x.symbol === sym);
    const as = plan.antiSharkBySymbol?.[sym];
    const m5 = plan.m5SummaryBySymbol?.[sym];
    console.log(
      `  ${inV1 ? '❌ LEAKED' : '✅ BLOCKED'} ${sym.padEnd(4)} | inV1=${inV1} | anchor=${((as?.anchorPriceVnd || 0)/1000).toFixed(2)} | ` +
      `dATC=${Number.isFinite(m5?.dRaw) ? m5.dRaw.toFixed(2)+'%' : '—'} (${Number.isFinite(m5?.klAtcPct) ? m5.klAtcPct.toFixed(1)+'%vol' : '—'}) | ` +
      `${as?.trapCategory || 'CLEAN'} | ${as?.trapReasonVi || '—'}`
    );
  }

  console.log('\n🦈 TOP 6 CẢNH BÁO BẪY CÁ MẬP (sharkTrapWarnings):');
  for (const tr of plan.sharkTrapWarnings || []) {
    console.log(`  • ${tr.symbol} (${tr.ret1dPct >= 0 ? '+' : ''}${tr.ret1dPct.toFixed(1)}%): ${tr.trapReasonVi}`);
  }

  console.log('\n📱 XEM TRƯỚC BẢN TIN TELEGRAM MỚI (HTML stripped):');
  const html = sh.v61.formatV61PreOrIntraReport(plan);
  const chunks = sh.v61.splitV61HtmlIntoTelegramChunks(html, 3850);
  console.log(`--- (${chunks.length} tin Telegram, ${html.length} chars) ---`);
  console.log(html.replace(/<[^>]+>/g, ''));

  // ── 3.2-YEAR BACKTEST SUMMARY ──
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('📊 BACKTEST 3.2 NĂM (2024–2026, PHÍ+THUẾ 0.46%, KHÓA T+2 VSDC)');
  console.log('═══════════════════════════════════════════════════════════════');
  const cache = sh.marketDataProvider.loadDailyCache();
  const dbs = cache.barsBySymbol || {};
  const vni = dbs.VNINDEX || [];
  const insts = sh.SEED_INSTRUMENTS;
  const barsBySymDate = new Map();
  for (const inst of insts) {
    const arr = dbs[inst.symbol] || [];
    const m = new Map();
    arr.forEach((b, i) => m.set(b.dateStr, i));
    barsBySymDate.set(inst.symbol, m);
  }

  const bt = {
    baseline: [],
    oldSpikeRetest50: [],
    oldPillarChopChase: [],
    antiSharkWashoutCore: [],
    antiSharkExtremeOversoldCore: [],
  };

  for (let vi = 65; vi < vni.length - 10; vi++) {
    const dStr = vni[vi].dateStr;
    let abv20 = 0;
    let tot = 0;
    const dayItems = [];
    for (const inst of insts) {
      const arr = dbs[inst.symbol];
      const idx = barsBySymDate.get(inst.symbol)?.get(dStr);
      if (!arr || idx === undefined || idx < 60 || idx + 9 >= arr.length) continue;
      const ma20 = arr.slice(idx - 19, idx + 1).reduce((s, b) => s + b.close, 0) / 20;
      tot++;
      if (arr[idx].close >= ma20) abv20++;
      dayItems.push({ inst, arr, idx, ma20 });
    }
    const breadth20 = tot > 0 ? (abv20 / tot) * 100 : 50;

    for (const { inst, arr, idx, ma20 } of dayItems) {
      const prof = sh.qualityProfiles.getQualityProfile(inst.symbol);
      if (prof.fundamentalClass === 'PUMP_DUMP_BLACKLIST') continue;
      const vals20 = arr.slice(idx - 19, idx + 1).map(x => (x.matchedValueVnd || x.close * x.volume) / 1e9).sort((a, b) => a - b);
      const tv20 = vals20[10] || 0;
      if (tv20 < 20) continue;

      const b = arr[idx];
      const p = arr[idx - 1];
      const nb = arr[idx + 1];
      if (!nb || nb.open <= 0) continue;
      const C = b.close;
      const ret1 = ((C - p.close) / p.close) * 100;
      const distMa20 = ((C - ma20) / ma20) * 100;
      const h20 = Math.max(...arr.slice(idx - 19, idx + 1).map(x => x.high));
      const l20 = Math.min(...arr.slice(idx - 19, idx + 1).map(x => x.low));
      const pos20 = h20 > l20 ? (C - l20) / (h20 - l20) : 0.5;
      const net5 = ((0.9972 * arr[idx + 5].close) / (1.0018 * nb.open) - 1) * 100;
      const isCore = prof.verified && ['CORE_COMPOUNDER', 'CORE_CYCLICAL_LEADER'].includes(prof.fundamentalClass) && (prof.qualityScore || 0) >= 80;

      bt.baseline.push(net5);
      if (ret1 >= 4.0 && b.close > b.open && C >= ma20) {
        const mid = (b.open + b.close) / 2;
        if (nb.low <= mid && nb.open >= mid * 0.97) {
          const fill = Math.min(nb.open, mid);
          bt.oldSpikeRetest50.push(((0.9972 * arr[idx + 5].close) / (1.0018 * fill) - 1) * 100);
        }
      }
      if (breadth20 >= 22 && breadth20 <= 42 && ret1 >= 3.0 && pos20 >= 0.75) {
        bt.oldPillarChopChase.push(net5);
      }

      const rsi14 = sh.features.computeWilderRSI(arr.slice(idx - 35, idx + 1).map(x => x.close), 14) || 50;
      if (isCore && tv20 >= 25 && breadth20 <= 22 && rsi14 <= 33 && distMa20 <= -6.0) {
        bt.antiSharkWashoutCore.push(net5);
      }
      if (isCore && tv20 >= 25 && rsi14 <= 27 && distMa20 <= -7.0) {
        bt.antiSharkExtremeOversoldCore.push(net5);
      }
    }
  }

  for (const [k, arr] of Object.entries(bt)) {
    const w = arr.filter(x => x > 0);
    const l = arr.filter(x => x <= 0);
    const gp = w.reduce((a, b) => a + b, 0);
    const gl = Math.abs(l.reduce((a, b) => a + b, 0));
    const avg = arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
    console.log(`${k.padEnd(30)} | n=${String(arr.length).padStart(5)} | Win=${(w.length / Math.max(1, arr.length) * 100).toFixed(1)}% | AvgNet5=${avg >= 0 ? '+' : ''}${avg.toFixed(2)}% | PF=${gl > 0 ? (gp / gl).toFixed(2) : '—'}`);
  }
}

run().catch(err => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
