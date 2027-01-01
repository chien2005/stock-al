/**
 * AI STOCK HUNTER V6.1 - Clean, Colorful, Client-Ready Telegram Formatters
 * - Không dùng hộp code `<pre>` rối mắt.
 * - Ngôn ngữ tự nhiên tiếng Việt, ngắn gọn, dễ đọc trên điện thoại (hiển thị rõ: Thứ tự → Mã → Vùng vào → SL + lý do ngắn → Mục tiêu → 1 câu nhận định).
 * - Không dùng thuật ngữ nội bộ (Z1/Z2/E/R1/Rg/Rs1/QS/+++-+/rũ nông/rũ sâu).
 * - Toàn bộ dữ liệu V6.1, M5/ATC trọng số 0, V1/V6 vẫn chạy nguyên vẹn bên dưới.
 */

const SHORT_SECTOR_MAP = {
  'Ngân hàng': 'Ngân hàng',
  'Chứng khoán': 'Chứng khoán',
  'Bảo hiểm': 'Bảo hiểm',
  'Bất động sản, tập đoàn đa ngành': 'Bất động sản',
  'Khu công nghiệp và cao su': 'KCN & Cao su',
  'Xây dựng, hạ tầng và đầu tư công': 'XD & Hạ tầng',
  'Thép, kim loại và vật liệu': 'Thép & VLXD',
  'Dầu khí và nhiên liệu': 'Dầu khí',
  'Điện, nước và tiện ích': 'Điện & Nước',
  'Công nghệ, viễn thông và thiết bị': 'Công nghệ',
  'Bán lẻ, phân phối và hàng tiêu dùng': 'Bán lẻ & TD',
  'Nông nghiệp, thực phẩm và thủy sản': 'Nông nghiệp',
  'Hóa chất và phân bón': 'Hóa chất',
  'Hàng không, du lịch và dịch vụ sân bay': 'Hàng không',
  'Cảng biển, vận tải và logistics': 'Cảng biển',
  'Dệt may và xuất khẩu': 'Dệt may',
  'Dược phẩm và y tế': 'Dược & Y tế',
};

const NATURAL_MARKET_STATE = {
  A: 'Tích cực lan tỏa — ưu tiên nắm giữ & canh mua nhóm dẫn dắt',
  B: 'Luân chuyển theo ngành — chọn cổ phiếu giữ nền tốt',
  C: 'Dòng tiền yếu, phân hóa — ưu tiên quan sát, chỉ mua giá thấp',
  D: 'Áp lực bán mạnh — thận trọng bảo toàn vốn, canh cân bằng',
  E: 'Phục hồi sớm — ưu tiên cổ phiếu bật lại kèm thanh khoản',
  F: 'Chỉ số giữ nhờ trụ, đa số giảm — hạn chế mua đuổi',
};

function shortSec(sector = '') {
  return SHORT_SECTOR_MAP[sector] || sector;
}

function esc(s = '') {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function fmtK(vnd) {
  if (!Number.isFinite(vnd) || vnd <= 0) return '—';
  const val = vnd / 1000;
  return val >= 100 ? val.toFixed(1).replace(/\.0$/, '') : val.toFixed(2).replace(/\.?0+$/, '');
}

function fmtPct(pct, digits = 1) {
  if (!Number.isFinite(pct)) return '—';
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(digits)}%`;
}

function fmtRange(z) {
  if (!z || !Number.isFinite(z.min) || !Number.isFinite(z.max)) return 'Chờ cân bằng';
  if (z.min === z.max) return `${fmtK(z.min)}`;
  return `${fmtK(z.min)} – ${fmtK(z.max)}`;
}

function fmtDateVN(dateStr = '') {
  const m = String(dateStr).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateStr || '—';
  return `${m[3]}/${m[2]}/${m[1]}`;
}

function fmtShortDay(dateStr = '') {
  const m = String(dateStr).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateStr || '—';
  return `${m[3]}/${m[2]}`;
}

/**
 * Giải thích ngắn gọn, tự nhiên lý do đặt mức cắt lỗ (SL).
 */
function describeSlReasonVi(row) {
  const anchor = String(row?.z1?.anchor || row?.plan?.z1?.anchor || '').toLowerCase();
  if (anchor.includes('ma20')) return 'gãy hỗ trợ MA20';
  if (anchor.includes('ma50')) return 'gãy xu hướng trung hạn';
  if (anchor.includes('đáy 120')) return 'thủng đáy lớn nửa năm';
  if (anchor.includes('đáy 60')) return 'thủng đáy quý gần nhất';
  if (anchor.includes('đáy 20')) return 'thủng đáy tích lũy tháng';
  if (anchor.includes('fibo')) return 'mất ngưỡng đỡ nhịp tăng';
  if (anchor.includes('sàn')) return 'mất vùng giá sàn tham chiếu';
  return 'thủng nền hỗ trợ ngắn hạn';
}

/**
 * 1 câu nhận xét tự nhiên, dễ hiểu cho khách hàng (kèm lưu ý nếu cuối phiên ATC biến động mạnh / khớp thưa).
 */
function describeStockHighlightVi(row, auditInfo = null, groupHint = 'TREND') {
  const dRaw = auditInfo?.dRaw;
  const m5 = String(auditInfo?.m5Label || '');
  const parts = [];

  if (Number.isFinite(dRaw) && dRaw >= 1.5) {
    parts.push(`cuối phiên kéo mạnh ${fmtPct(dRaw)} — không mua đuổi giá xanh, canh nhịp chỉnh`);
  } else if (Number.isFinite(dRaw) && dRaw <= -1.0) {
    parts.push(`cuối phiên bị bán ${fmtPct(dRaw)} — chờ cân bằng quanh vùng mua`);
  } else if (m5.includes('khớp thưa')) {
    parts.push('thanh khoản khớp ngắt quãng — chỉ đặt lệnh chờ, không mua đuổi');
  } else if (groupHint === 'SUPPORT') {
    parts.push('nền tảng doanh nghiệp tốt, đang về vùng giá hỗ trợ hấp dẫn');
  } else if (groupHint === 'STRONG') {
    parts.push('khỏe hơn thị trường chung, giữ xu hướng và dòng tiền tốt');
  } else if (groupHint === 'EARLY') {
    parts.push('tín hiệu dòng tiền sớm, nền giá tích lũy gọn trước nhịp bật');
  } else if (groupHint === 'BOTTOM') {
    parts.push('chiết khấu sâu — chỉ thăm dò nhỏ nếu giá ngừng giảm rõ ràng');
  } else {
    const inZone = Boolean(row?.inZoneNow || row?.plan?.inZoneNow);
    parts.push(inZone ? 'giá đang ngay vùng mua thuận lợi, lực cầu nâng đỡ ổn' : 'xu hướng tăng ổn định, kiên nhẫn canh nhịp điều chỉnh về vùng mua');
  }

  return parts[0].charAt(0).toUpperCase() + parts[0].slice(1) + '.';
}

/**
 * Đếm số từ văn xuôi (giữ tương thích cho unit test).
 */
function countProseWordsOutsideTables(html = '') {
  const plain = String(html).replace(/<[^>]+>/g, ' ');
  return plain.split(/\s+/).filter(Boolean).length;
}

function getTop1EntryAndSl(t) {
  const close = t.closeVnd;
  const lowEst = Number.isFinite(t.estSlVnd) && close > t.estSlVnd
    ? Math.round((t.estSlVnd + close) / 2 / 50) * 50
    : close;
  return {
    entryText: lowEst < close ? `${fmtK(lowEst)} – ${fmtK(close)}` : `quanh ${fmtK(close)}`,
  };
}

/**
 * Bản tin Sáng / Trong phiên / Chạy thử V6.1 — Đẹp, sạch, có màu sắc, gọn 1–2 tin Telegram.
 */
function formatV61PreOrIntraReport(plan) {
  if (!plan) return '<b>Kế hoạch T+: Hiện chưa có dữ liệu.</b>';
  const ms = plan.marketState || {};
  const br = ms.breadth || {};
  const audits = plan.m5SummaryBySymbol || {};
  const lines = [];

  // ── HEADER ──
  if (plan.runMode === 'OFFICIAL_PRE_MARKET') {
    lines.push(`🌅 <b>KẾ HOẠCH CƠ SỞ T+ ĐẦU NGÀY — ${esc(fmtDateVN(plan.targetDateStr))}</b>`);
  } else if (plan.runMode === 'INTRADAY_TRIAL') {
    lines.push(`📊 <b>CẬP NHẬT T+ TRONG PHIÊN — ${esc(plan.vnTimeLabel)} (${esc(fmtDateVN(plan.vnDateStr))})</b>`);
  } else {
    lines.push(`🌅 <b>KẾ HOẠCH CƠ SỞ T+ (Chuẩn bị phiên ${esc(fmtDateVN(plan.targetDateStr))})</b>`);
    const tagNote = plan.runMode === 'HOLIDAY' ? 'Ngày nghỉ lễ — bản tham khảo, chưa mở lệnh' : 'Bản tham khảo sau giờ đóng cửa';
    lines.push(`<i>📌 Số liệu chốt ngày ${esc(fmtDateVN(plan.dataAnchorDateStr))} • ${tagNote}</i>`);
  }
  lines.push('━━━━━━━━━━━━━━━━━━');

  // ── BỐI CẢNH THỊ TRƯỜNG ──
  const vniStr = ms.vnindex ? `<b>${ms.vnindex.close.toFixed(1)}</b> (${fmtPct(ms.vnindex.changePct, 2)})` : '—';
  const v30Str = ms.vn30 ? `<b>${ms.vn30.close.toFixed(1)}</b> (${fmtPct(ms.vn30.changePct, 2)})` : '—';
  const liqStr = ms.hoseValVsTb20 ? `<b>${ms.hoseValVsTb20.toFixed(2)}x</b> TB 20 phiên` : 'đang cập nhật';
  const pctMa20 = Number.isFinite(br.pctAboveMa20) ? ` • <b>${br.pctAboveMa20.toFixed(0)}%</b> mã trên MA20` : '';
  const mktHint = NATURAL_MARKET_STATE[ms.stateCode] || 'Theo dõi chọn lọc, giữ kỷ luật cắt lỗ';
  lines.push(`📊 <b>VN-Index:</b> ${vniStr} | <b>VN30:</b> ${v30Str}`);
  lines.push(`💧 <b>Thanh khoản:</b> ${liqStr} | <b>Độ rộng:</b> 🟢 ${br.adv ?? 0} tăng / 🔴 ${br.dec ?? 0} giảm${pctMa20}`);
  lines.push(`🧭 <b>Nhận định:</b> ${esc(mktHint)}`);
  if (plan.regimeAllocation?.cashPctLabel) {
    lines.push(`💰 <b>Quản trị vốn:</b> Đề xuất giữ <b>${esc(plan.regimeAllocation.cashPctLabel)}</b> — ${esc(plan.regimeAllocation.stanceVi)}.`);
  }
  if (ms.strongSectors?.length || ms.weakSectors?.length) {
    const sStrong = shortSec((ms.strongSectors || [])[0] || '');
    const sWeak = shortSec((ms.weakSectors || [])[0] || '');
    lines.push(`🏷️ <b>Nhóm ngành:</b> 🟢 Mạnh: <b>${esc(sStrong || '—')}</b> | 🔴 Yếu: <b>${esc(sWeak || '—')}</b>`);
  }

  // Cảnh báo vị thế mở hoặc cập nhật trực tiếp trong phiên
  if (plan.openPositionAlert) {
    lines.push(`⚠️ <b>Lưu ý vị thế:</b> ${esc(plan.openPositionAlert)}`);
  }
  if (plan.isLateRun) {
    lines.push(`⚠️ <i>Bản cập nhật giữa phiên — giữ nguyên kế hoạch đầu ngày để đối chiếu.</i>`);
  }
  if (plan.intradaySnapshot) {
    const snap = plan.intradaySnapshot;
    lines.push('', `⚡ <b>DIỄN BIẾN TRỰC TIẾP (${esc(snap.timeLabel)}):</b>`);
    if (snap.top1Live) {
      lines.push(`• <b>${snap.top1Live.symbol}</b>: mở <b>${fmtK(snap.top1Live.openVnd)}</b> → hiện tại <b>${fmtK(snap.top1Live.liveVnd)}</b> (${fmtPct(snap.top1Live.netPct)}) | Mục tiêu <b>${fmtK(snap.top1Live.tpVnd)}</b> / SL <b>${fmtK(snap.top1Live.slVnd)}</b>`);
    }
    if (snap.lostZones?.length) {
      lines.push(`• 🔴 <b>Gãy vùng mua (bỏ qua):</b> ${snap.lostZones.map(z => `${z.symbol} (${fmtK(z.liveVnd)})`).join(', ')}`);
    }
    if (snap.activeBranchB?.length) {
      lines.push(`• 🟢 <b>Xác nhận bứt phá:</b> ${snap.activeBranchB.map(b => `${b.symbol} vượt ${fmtK(b.kLevelVnd)}`).join(', ')}`);
    }
    for (const w of snap.warnings || []) {
      lines.push(`• ⚠️ ${esc(w)}`);
    }
  }

  const antiMap = plan.antiSharkBySymbol || {};
  const isCleanSurvivor = (sym) => !antiMap[sym]?.hardBlockedForTPlusBuy;
  const hasApprovedV1 = (plan.v1Inputs || []).length > 0;

  // ── KHỐI 1: TOP 10 MÃ ĐỐI ỨNG / TÂM ĐIỂM NGÀY (10 MÃ) ──
  const dailyTbl = (plan.tables || []).find(t => t.key === 'DAILY_V6');
  const dailyRows = (dailyTbl?.rows || []).slice(0, 10);

  lines.push('', '━━━━━━━━━━━━━━━━━━');
  lines.push(hasApprovedV1
    ? `🎯 <b>TOP ${dailyRows.length || 1} MÃ ĐỐI ỨNG / TÂM ĐIỂM NGÀY</b>`
    : `🧪 <b>TOP ${dailyRows.length || 1} MÃ ĐỐI ỨNG / THEO DÕI CHÍNH</b>`);

  if (dailyRows.length > 0) {
    dailyRows.forEach((r, idx) => {
      const p = r.plan || {};
      const icon = idx === 0 ? '🥇' : (r.inZoneNow ? '🟢' : '🟡');
      const slReason = describeSlReasonVi(r);
      const isTop1 = idx === 0 && plan.top1DailyV6 && plan.top1DailyV6.symbol === r.symbol;
      const entryTxt = isTop1 ? getTop1EntryAndSl(plan.top1DailyV6).entryText : fmtRange(r.z1);
      const slTxt = fmtK(p.slVnd || (isTop1 ? plan.top1DailyV6.estSlVnd : null));
      const tpTxt = isTop1 && Number.isFinite(plan.top1DailyV6?.estTpVnd) && !Number.isFinite(p.tp1Vnd)
        ? `${fmtK(plan.top1DailyV6.estTpVnd)}+`
        : (Number.isFinite(p.tp1Vnd) ? fmtK(p.tp1Vnd) : '—');
      lines.push(
        `<b>${idx + 1}.</b> ${icon} <b>${esc(r.symbol)}</b> (${esc(shortSec(r.sector))} · <b>${r.scoreDisplay}đ</b>) — Giá: <b>${fmtK(r.priceVnd)}</b>\n` +
        `   ↳ <b>Vùng vào:</b> <b>${entryTxt}</b> | <b>SL:</b> <b>${slTxt}</b> <i>(${slReason})</i> | <b>TP:</b> <b>${tpTxt}</b>`
      );
    });
  } else if (plan.top1DailyV6) {
    const t = plan.top1DailyV6;
    const { entryText } = getTop1EntryAndSl(t);
    lines.push(
      `🥇 <b>${esc(t.symbol)}</b> (${esc(shortSec(t.sector))}) — Giá: <b>${fmtK(t.closeVnd)}</b>\n` +
      `   ↳ <b>Vùng vào:</b> <b>${entryText}</b> | <b>SL:</b> <b>${fmtK(t.estSlVnd)}</b> <i>(mất ngưỡng bảo vệ)</i> | <b>TP:</b> <b>${fmtK(t.estTpVnd)}+</b>`
    );
  } else {
    lines.push('• <i>Chưa có dữ liệu mã đối ứng hôm nay.</i>');
  }

  // ── KHỐI 2: TOP 10 CP T+ & CHỜ MUA TIỀM NĂNG (10 MÃ) ──
  const top10TPlusList = [];
  const seenTPlus = new Set();

  // 2a. Ưu tiên mã đã đạt chuẩn mua ngay (v1Inputs)
  for (const r of plan.v1Inputs || []) {
    if (seenTPlus.has(r.symbol)) continue;
    seenTPlus.add(r.symbol);
    top10TPlusList.push({
      symbol: r.symbol,
      sector: r.sector,
      priceVnd: r.priceVnd,
      z1: r.z1,
      slVnd: r.slVnd,
      tp1Vnd: r.tp1Vnd,
      tp2Vnd: r.tp2Vnd,
      inZoneNow: r.distZ1Pct === 0,
      statusBadge: r.distZ1Pct === 0 ? 'Mua chuẩn tại vùng' : 'Canh mua T+',
      plan: r,
    });
    if (top10TPlusList.length >= 10) break;
  }

  // 2b. Lấp đầy đủ 10 mã CHỜ MUA sạch bẫy từ các nhóm T+, Hỗ trợ, Khỏe, Sớm dòng tiền, Trung hạn & Kiệt bán đầu ngành
  const tPlusSourceKeys = ['T_TREND', 'GOOD_SUPPORT', 'STRONG_LEAD', 'EARLY_FLOW', 'MEDIUM_TERM', 'DAILY_V6', 'BOTTOM_B'];
  // Pass 1: Ưu tiên mã sạch bẫy & khác nhóm đầu nếu có thể
  for (const allowCoreWashout of [false, true]) {
    for (const k of tPlusSourceKeys) {
      if (top10TPlusList.length >= 10) break;
      const tbl = (plan.tables || []).find(t => t.key === k);
      for (const r of tbl?.rows || []) {
        if (top10TPlusList.length >= 10) break;
        if (seenTPlus.has(r.symbol)) continue;
        const info = antiMap[r.symbol];
        if (info?.isBlacklist || info?.isBoCung) continue;
        const clean = isCleanSurvivor(r.symbol);
        const washoutCore = allowCoreWashout && info?.isCore && info?.archetype === 'WASHOUT_CORE';
        if (!clean && !washoutCore) continue;
        seenTPlus.add(r.symbol);
        let statusBadge = r.inZoneNow ? 'Tại vùng chờ xác nhận' : 'Chờ về vùng mua';
        if (washoutCore) statusBadge = 'Canh kiệt bán đầu ngành';
        else if (k === 'MEDIUM_TERM') statusBadge = 'Chờ hỗ trợ trung hạn';
        top10TPlusList.push({
          symbol: r.symbol,
          sector: r.sector,
          priceVnd: r.priceVnd,
          z1: r.z1,
          slVnd: r.plan?.slVnd || null,
          tp1Vnd: r.plan?.tp1Vnd || null,
          tp2Vnd: r.plan?.tp2Vnd || null,
          inZoneNow: r.inZoneNow,
          statusBadge,
          plan: r.plan,
        });
      }
    }
  }

  // Pass 2 (fallback nếu thị trường cực hiếm mã sạch < 10): bổ sung mã sạch còn lại trong rổ (loại trừ kéo ATC / bo cung / blacklist)
  if (top10TPlusList.length < 10) {
    for (const k of tPlusSourceKeys) {
      if (top10TPlusList.length >= 10) break;
      const tbl = (plan.tables || []).find(t => t.key === k);
      for (const r of tbl?.rows || []) {
        if (top10TPlusList.length >= 10) break;
        if (seenTPlus.has(r.symbol)) continue;
        const info = antiMap[r.symbol];
        if (info?.isBlacklist || info?.isBoCung || info?.trapCategory === 'FAKE_ATC_PULL') continue;
        seenTPlus.add(r.symbol);
        top10TPlusList.push({
          symbol: r.symbol,
          sector: r.sector,
          priceVnd: r.priceVnd,
          z1: r.z1,
          slVnd: r.plan?.slVnd || null,
          tp1Vnd: r.plan?.tp1Vnd || null,
          tp2Vnd: r.plan?.tp2Vnd || null,
          inZoneNow: r.inZoneNow,
          statusBadge: 'Theo dõi chỉnh sâu',
          plan: r.plan,
        });
      }
    }
  }

  lines.push('', '━━━━━━━━━━━━━━━━━━');
  lines.push(`🔥 <b>TOP ${top10TPlusList.length} CP T+ &amp; CHỜ MUA TIỀM NĂNG</b>`);
  if (!hasApprovedV1) {
    lines.push('• 🛡️ <i>Chưa có điểm mua đuổi ngay — kiên nhẫn canh 10 mã chờ mua dưới đây khi về vùng hỗ trợ cạn cung:</i>');
  }
  top10TPlusList.forEach((r, idx) => {
    const icon = r.inZoneNow ? '🟢' : '🟡';
    const tpText = Number.isFinite(r.tp1Vnd)
      ? (Number.isFinite(r.tp2Vnd) && r.tp2Vnd > r.tp1Vnd ? `${fmtK(r.tp1Vnd)} – ${fmtK(r.tp2Vnd)}` : fmtK(r.tp1Vnd))
      : '—';
    const slReason = describeSlReasonVi(r);
    lines.push(
      `<b>${idx + 1}.</b> ${icon} <b>${esc(r.symbol)}</b> (${esc(shortSec(r.sector))}) — Giá: <b>${fmtK(r.priceVnd)}</b> · <i>${esc(r.statusBadge)}</i>\n` +
      `   ↳ <b>Vùng vào:</b> <b>${fmtRange(r.z1)}</b> | <b>SL:</b> <b>${fmtK(r.slVnd)}</b> <i>(${slReason})</i> | <b>TP:</b> <b>${tpText}</b>`
    );
  });

  // ── KHỐI 3: CẦN TRÁNH NGẮN GỌN (KHÔNG GIẢI THÍCH DÀI) ──
  const traps = plan.sharkTrapWarnings || [];
  if (traps.length > 0) {
    const atcTraps = traps.filter(t => t.trapCategory === 'FAKE_ATC_PULL').map(t => t.symbol);
    const otherTrapEntries = Object.entries(antiMap)
      .filter(([sym, info]) =>
        info?.hardBlockedForTPlusBuy
        && info.trapCategory !== 'FAKE_ATC_PULL'
        && ['BO_CUNG_WASH_TRADE', 'RESISTANCE_DISTRIBUTION_TRAP', 'M5_ABNORMAL_TAPE', 'BLACKLIST_FUNDAMENTAL'].includes(info.trapCategory)
        && !atcTraps.includes(sym)
      )
      .sort((a, b) => (b[1].trapSeverity || 0) - (a[1].trapSeverity || 0));
    const otherTraps = otherTrapEntries.map(([sym]) => sym);
    lines.push('', '━━━━━━━━━━━━━━━━━━');
    lines.push('🦈 <b>CẦN TRÁNH — BẪY CÁ MẬP (Ngắn gọn):</b>');
    if (atcTraps.length > 0) lines.push(`• Kéo ảo ATC: <b>${esc(atcTraps.slice(0, 7).join(', '))}</b>`);
    if (otherTraps.length > 0) lines.push(`• Bo cung / sát cản / xả: <b>${esc(otherTraps.slice(0, 7).join(', '))}</b>`);
  }

  // ── KHỐI 4: ĐÁNG CHÚ Ý CUỐI PHIÊN ATC ──
  const atc = plan.atcTable;
  if (atc && ((atc.top10Pull || []).length > 0 || (atc.top10Dump || []).length > 0)) {
    lines.push('', '━━━━━━━━━━━━━━━━━━');
    lines.push(`⏱️ <b>ĐÁNG CHÚ Ý CUỐI PHIÊN ATC (${esc(fmtShortDay(atc.evalDateStr || plan.dataAnchorDateStr))})</b>`);
    if ((atc.top10Pull || []).length > 0) {
      const pullStr = atc.top10Pull.slice(0, 4).map(r => `<b>${esc(r.symbol)}</b> (${fmtPct(r.dRaw)})`).join(', ');
      lines.push(`• 🟢 <b>Kéo mạnh (tránh mua đuổi):</b> ${pullStr}`);
    }
    if ((atc.top10Dump || []).length > 0) {
      const dumpStr = atc.top10Dump.slice(0, 4).map(r => `<b>${esc(r.symbol)}</b> (${fmtPct(r.dRaw)})`).join(', ');
      lines.push(`• 🔴 <b>Bị bán (chờ ổn định):</b> ${dumpStr}`);
    }
  }

  // ── FOOTER ──
  lines.push('', `💡 <i>Gõ <code>/trongphien</code> xem trực tiếp | <code>/sauphien</code> tổng kết sổ | <code>/atc_cs</code> chi tiết ATC</i>`);
  lines.push(`<i>Nguồn: VPS/VNDirect • Kế hoạch tham khảo, tuân thủ cắt lỗ &amp; T+2.</i>`);

  return lines.join('\n').trim();
}

/**
 * Bản tin Sau phiên ("TỔNG KẾT DANH MỤC & ĐỐI SOÁT") — Đẹp, sạch, dễ đọc.
 */
function formatV61AfterMarketReport(res) {
  if (!res) return '<b>Tổng kết sau phiên: Hiện chưa có dữ liệu.</b>';
  const L = res.ledger;
  if (res.isHoliday) {
    return [
      `🌙 <b>TỔNG KẾT CƠ SỞ T+ — NGÀY NGHỈ (${esc(fmtDateVN(res.sessionDate))})</b>`,
      `• Giữ nguyên danh mục mô phỏng: <b>${Math.round(L.navVnd / 1e6).toLocaleString('vi-VN')} triệu đ</b>`,
      `• Phiên giao dịch kế tiếp: <b>${esc(fmtDateVN(res.nextTradingDate))}</b>`,
    ].join('\n');
  }

  const bt = res.backtest || L.lastBacktestSummary || {};
  const v6 = L.v6 || {};
  const pendingCash = (L.pendingReceivables || []).reduce((s, r) => s + r.amountVnd, 0);
  const vniNow = res.vniToday?.close;
  const vniBase = L.baseVnIndexClose;
  const vniCumPct = vniNow && vniBase ? ((vniNow / vniBase) - 1) * 100 : null;
  const navCumPct = ((L.navVnd / L.initialCapitalVnd) - 1) * 100;

  const lines = [
    `🌙 <b>TỔNG KẾT CƠ SỞ T+ SAU PHIÊN — ${esc(fmtDateVN(res.sessionDate))}</b>`,
    `• <b>VN-Index:</b> <b>${vniNow ? vniNow.toFixed(1) : '—'}</b> (${fmtPct(res.vniDayPct, 2)})`,
    '━━━━━━━━━━━━━━━━━━',
    '💼 <b>DANH MỤC MÔ PHỎNG T+ (Vốn gốc 60 triệu)</b>',
    `• Tổng tài sản: <b>${Math.round(L.navVnd / 1000).toLocaleString('vi-VN')}k</b> (${fmtPct(navCumPct)} | VN-Index cùng kỳ: ${fmtPct(vniCumPct)})`,
    `• Tiền sẵn sàng: <b>${Math.round(L.availableCashVnd / 1000).toLocaleString('vi-VN')}k</b> | Chờ về: <b>${Math.round(pendingCash / 1000).toLocaleString('vi-VN')}k</b> | Sụt giảm max: <b>${L.maxDrawdownPct}%</b>`,
    `• Kết quả: ${L.v1FilledTotal} lệnh khớp • ${L.v1ClosedTrades.length} đã chốt • ${L.v1WinsTotal} thắng`,
  ];

  if ((L.v1OpenLots || []).length > 0) {
    lines.push('• <b>Đang nắm giữ:</b>');
    for (const x of L.v1OpenLots) {
      lines.push(`   ↳ <b>${esc(x.symbol)}</b>: ${x.qty} cp @ <b>${fmtK(x.entryPriceVnd)}</b> | SL: <b>${fmtK(x.slVnd)}</b> | Về: ${fmtShortDay(x.settleDate)}`);
    }
  } else {
    lines.push('• <b>Đang nắm giữ:</b> Chưa có vị thế mở (100% tiền mặt)');
  }

  lines.push('', '━━━━━━━━━━━━━━━━━━');
  lines.push('🎯 <b>THEO DÕI MÃ TÂM ĐIỂM HẰNG NGÀY (Lô thử 100 cp)</b>');
  if (!v6.started) {
    lines.push('• <i>Chưa phát sinh lệnh theo dõi.</i>');
  } else {
    lines.push(`• Đã đóng: <b>${v6.closedCount}</b> lệnh (đạt +2%: <b>${v6.hit2PctCount}</b> | lãi nhẹ: <b>${v6.winSmallCount}</b> | lỗ: <b>${v6.lossCount}</b>)`);
    for (const l of v6.openLots || []) {
      lines.push(`   ↳ 🟢 <b>${esc(l.symbol)}</b>: mua <b>${fmtK(l.openVnd)}</b> → hiện tại <b>${fmtK(l.lastCloseVnd)}</b> (${fmtPct(l.unrealizedNetPct)}) | SL <b>${fmtK(l.slVnd)}</b> / TP <b>${fmtK(l.tpVnd)}</b>`);
    }
    for (const c of res.v6DayClosedLots || []) {
      const icon = c.netPnlVnd >= 0 ? '✅' : '🔴';
      lines.push(`   ↳ ${icon} <b>Đã chốt ${esc(c.symbol)}</b>: ${fmtK(c.openVnd)} → ${fmtK(c.exitPriceVnd)} (${c.netPnlVnd >= 0 ? '+' : ''}${Math.round(c.netPnlVnd / 1000)}k • ${esc(c.exitReason)})`);
    }
  }

  if ((bt.v1DayChanges || []).length > 0) {
    lines.push('', '🔄 <b>Thay đổi trong phiên:</b>');
    for (const c of bt.v1DayChanges) {
      lines.push(`• ${esc(c.action)} <b>${esc(c.symbol)}</b>: ${c.qty} cp @ <b>${fmtK(c.price)}</b> (${c.netPnlVnd >= 0 ? '+' : ''}${Math.round(c.netPnlVnd / 1000)}k)`);
    }
  }

  lines.push('', '━━━━━━━━━━━━━━━━━━');
  lines.push('🧠 <b>BÀI HỌC CHO PHIÊN TỚI</b>');
  lines.push(`• ${esc(bt.lessonForNext || 'Giữ kỷ luật chờ giá về vùng mua thuận lợi, không mua đuổi.')}`);
  if (bt.monthlyAtcNote) {
    lines.push(`• <i>${esc(bt.monthlyAtcNote)}</i>`);
  }

  if (res.isGenesisOnly && L.genesisCheck20261230?.length) {
    lines.push('', '📌 <b>Đối chiếu mốc gốc 30/12 (không hạch toán):</b>');
    for (const x of L.genesisCheck20261230) {
      lines.push(`• <b>${esc(x.symbol)}</b>: ${esc(x.status)}`);
    }
  }

  lines.push('', `<i>Nguồn: VPS/VNDirect • Báo cáo mô phỏng nội bộ.</i>`);
  return lines.join('\n').trim();
}

/**
 * Chia HTML dài thành các mảnh an toàn <= maxLen ký tự theo ranh giới đoạn/dòng (cân bằng thẻ <b>/<i>).
 */
function splitV61HtmlIntoTelegramChunks(htmlText = '', maxLen = 3850) {
  if (!htmlText) return [];
  if (htmlText.length <= maxLen) return [htmlText];

  const blocks = htmlText.split('\n\n');
  const chunks = [];
  let current = '';

  const pushPiece = (piece) => {
    if (!current) current = piece;
    else if (current.length + 2 + piece.length <= maxLen) current += '\n\n' + piece;
    else {
      chunks.push(current);
      current = piece;
    }
  };

  for (const blk of blocks) {
    if (blk.length <= maxLen) {
      pushPiece(blk);
    } else {
      const subLines = blk.split('\n');
      let buf = '';
      for (const ln of subLines) {
        if (!buf) buf = ln;
        else if (buf.length + 1 + ln.length <= maxLen) buf += '\n' + ln;
        else { pushPiece(buf); buf = ln; }
      }
      if (buf) pushPiece(buf);
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

module.exports = {
  SHORT_SECTOR_MAP,
  shortSec,
  countProseWordsOutsideTables,
  formatV61PreOrIntraReport,
  formatV61AfterMarketReport,
  splitV61HtmlIntoTelegramChunks,
};
