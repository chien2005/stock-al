/**
 * AI STOCK HUNTER V3.0 - Practical Notification Formatter (Tiếng Việt thân thiện)
 * Nâng cấp V3.0:
 * - Bổ sung bối cảnh Macro 08:00 (Big Tech Mỹ), Khối ngoại sàn, VN30F Basis & Top Ngành dẫn dắt
 * - Hiển thị phân tầng Tier A/B + dòng tiền Khối ngoại 5 phiên trên từng kèo MUA
 * - Cảnh báo rõ bản tin 09:30 (Chưa giục mua đuổi đầu phiên)
 * - Thêm `formatCompactBuyAlert()` (8-12 dòng siêu gọn) cho Delta Alert, chống spam
 * - Bổ sung nhãn `PARTIAL_TP1` (Chốt lời từng phần 50%) & `A12_FOREIGN_DUMP`
 */

const { STOCK_HUNTER_CONFIG } = require('../config/stockHunterConfig');
const { toVnComponents } = require('../core/calendar');

function escHtml(s = '') {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const MODE_LABELS = {
  paper: 'Giả lập',
  research: 'Nghiên cứu',
  live_advisory: 'Thực chiến',
};

const SESSION_LABELS = {
  ATO: 'Phiên ATO',
  CONTINUOUS_AM: 'Phiên sáng',
  LUNCH_BREAK: 'Nghỉ trưa',
  CONTINUOUS_PM: 'Phiên chiều',
  ATC: 'Phiên ATC',
  PUT_THROUGH_ONLY: 'Đã đóng cửa (Thỏa thuận)',
  PLO: 'Sau giờ (PLO)',
  CLOSED: 'Đã đóng cửa',
  CLOSED_HOLIDAY: 'Ngày nghỉ',
};

const REGIME_LABELS = {
  UPTREND_STRONG: 'Xu hướng tăng mạnh',
  UPTREND_WEAK: 'Xu hướng tăng yếu',
  RANGE_WIDE: 'Đi ngang biên rộng',
  RANGE_NARROW: 'Đi ngang biên hẹp',
  DOWNTREND: 'Xu hướng giảm',
  PANIC: 'Bán tháo / Hoảng loạn',
  RECOVERY: 'Phục hồi tạo đáy',
  UNKNOWN: 'Chưa rõ (thiếu dữ liệu)',
};

const LIQUIDITY_LABELS = {
  DRY: 'Cạn kiệt',
  LOW: 'Thấp',
  NORMAL: 'Trung bình',
  HIGH: 'Cao',
  UNKNOWN: 'Chưa rõ',
};

const SPECIAL_WATCH_LABELS = {
  B0_FALLING_KNIFE: 'Đang rơi tự do (Cấm mua)',
  B1_OVERSOLD_WATCH: 'Quá bán — Đưa vào theo dõi',
  B2_CLIMAX_OR_SPRING: 'Cao trào bán / Rút chân đáy',
  B3_STABILIZING: 'Ngừng rơi — Đang giữ đáy',
  B4_RECLAIM: 'Đã lấy lại nền giá',
  B5_CONFIRMED: 'Xác nhận Đáy 2 — Đạt chuẩn',
};

const AVOID_LABELS = {
  A01_DATA_STALE: 'Thiếu dữ liệu',
  A02_TRADING_STATUS: 'Diện cảnh báo / Hạn chế',
  A03_MATERIAL_EVENT: 'Rủi ro sự kiện trọng yếu',
  A04_STRUCTURAL_DOWN: 'Gãy xu hướng giảm',
  A05_SELLING_PRESSURE: 'Áp lực bán mạnh',
  A06_FAILED_BREAKOUT: 'Vượt đỉnh thất bại',
  A07_OVEREXTENDED: 'Tăng quá nóng xa nền',
  A08_NO_LIQUIDITY: 'Mất thanh khoản',
  A09_NO_ROOM: 'Sát kháng cự (hết dư địa)',
  A10_EVENT_WINDOW: 'Sát ngày GDKHQ / Sự kiện T+2',
  A11_QUALITY_UNKNOWN: 'Chưa thẩm định BCTC',
  A12_FOREIGN_DUMP: 'Khối ngoại xả hàng mạnh',
  A13_NEGATIVE_CATALYST: 'Tin xấu / Bẫy ra tin xả hàng',
};

const REASON_LABELS = {
  DAILY_HH_HL: 'Xu hướng tăng (đỉnh đáy cao dần)',
  NEAR_SUPPORT_OR_MA20: 'Chạm hỗ trợ / MA20',
  SUCCESSFUL_SUPPLY_TEST: 'Test cung thành công',
  HEALTHY_PULLBACK_LOW_VOL: 'Chỉnh nhẹ cạn cung',
  PULLBACK_LOW_VOL_WAIT_RECLAIM: 'Chỉnh cạn cung, chờ nến bật lại',
  DEMAND_IMPULSE_15M: 'Cầu vào mạnh khung 15 phút',
  DEMAND_FOLLOW_THROUGH_15M: 'Duy trì lực mua khung 15 phút',
  DEMAND_EXPANSION_D: 'Nến nổ cầu khung Ngày kèm Volume xác nhận',
  DEMAND_CONTINUATION_D: 'Cầu tiếp diễn vượt đỉnh phiên trước',
  BREAK_15D_HIGH: 'Vượt đỉnh 15 phiên',
  CLV_STRONG: 'Đóng cửa sát giá cao nhất',
  RVOL_CONFIRMED: 'Khối lượng xác nhận',
  WAIT_VOLUME_CONFIRM: 'Vượt cản nhưng thiếu Volume xác nhận',
  BREAKOUT_WEAK_LIQ_WAIT_RETEST: 'Vượt đỉnh nhưng tiền TT yếu, chờ test lại',
  BREAKOUT_OVEREXTENDED_NO_CHASE: 'Đã chạy xa nền, không mua đuổi',
  RETEST_OLD_RESISTANCE: 'Kiểm tra lại đỉnh cũ thành công',
  DEMAND_RECLAIM: 'Cầu quay lại lấy nền',
  LOWER_RANGE_ZONE: 'Tại vùng biên dưới',
  DEMAND_CONFIRMATION: 'Có lực cầu xác nhận',
  SPECIAL_WATCH_B5_CONFIRMED: 'Xác nhận Đáy 2 (B5)',
  HIGHER_LOW_RECLAIM: 'Tạo đáy sau cao hơn & lấy lại nền',
  FAILED_BREAKDOWN_SPRING: 'Rũ thủng nền rồi kéo ngược lên',
  RECLAIM_SUPPORT: 'Lấy lại vùng hỗ trợ',
  VOLATILITY_COMPRESSION: 'Biên độ siết chặt',
  LOW_VOLUME_BASE: 'Thanh khoản nền cạn cung',
  EARLY_SESSION_NOISE_GUARD: 'Đầu phiên (<09:45) tạm quan sát, không đuổi',
  MACRO_RISK_OFF_MORNING_GUARD: 'Thận trọng Macro Mỹ giảm mạnh',
  US_BIG_TECH_HEADWIND: 'Big Tech Mỹ giảm mạnh, tạm quan sát nhóm CNTT',
  FOREIGN_ACCUMULATION: 'Khối ngoại gom ròng liên tiếp',
  UNDERCUT_RALLY_MA9_RECLAIM: 'Undercut & Rally lấy lại MA9',
  SHAKEOUT_ABSORPTION: 'Rũ hàng giả có cầu hấp thụ',
  ONEIL_UNDERCUT_LOW: 'Rũ thủng đáy ngắn rồi kéo ngược (U&R)',
  ABOVE_VWAP: 'Giữ vững trên VWAP phiên',
  SHAKEOUT_PROBATION_WAIT_MA9: 'Đang giữ đáy sau cú rũ, canh vượt lại MA9',
  SHAKEOUT_WICK_ABSORPTION: 'Nến rũ có râu dưới hấp thụ cầu',
  INTRADAY_ATR_REBOUND: 'Rút chân mạnh theo ATR trong phiên',
  VWAP_RECLAIM_CONFIRMED: 'Giành lại VWAP (avePrice)',
  MARKET_INTRADAY_BULL_SHOCK: 'Đồng thuận sốc đảo chiều toàn sàn',
  CONFIRMED_BULL_CATALYST: 'Tin nóng tích cực được bảng điện xác nhận',
  RED_TO_GREEN_FLIP: 'Đảo chiều đỏ sâu sang xanh',
  MA9_SLOPE_UP_BASE: 'Tích lũy hướng lên bám sát MA9',
  UP_DOWN_VOL_STRONG: 'Cầu vào mạnh, cung ra ít (Up/Down Vol cao)',
  POCKET_PIVOT_PRE_BREAKOUT: 'Pocket Pivot tiền lớn vào ngay trong nền',
  VCP_MINI_CONTRACTION: 'Biên độ siết chặt (VCP mini)',
  MA9_QUIET_BASE_READY: 'Nền MA9 hướng lên cạn cung, sắp kích hoạt',
  FIRST_BOUNCE_AFTER_DOWNTREND_WAIT_CONFIRM: 'Phiên hồi đầu sau chuỗi giảm sâu — chờ giữ nền xác nhận',
};

const EXIT_ACTION_LABELS = {
  DATA_RISK_ALERT: 'CẢNH BÁO MẤT DỮ LIỆU',
  EXIT: 'BÁN THOÁT VỊ THẾ',
  EXIT_PENDING_LOCKED: 'CHỜ HÀNG T+2 VỀ ĐỂ BÁN',
  EXIT_UNFILLED_LIMIT_DOWN: 'KẸT SÀN CHƯA THOÁT ĐƯỢC',
  TIME_STOP_BLOCKED: 'HẾT HẠN NẮM GIỮ (KẸT SÀN)',
  PARTIAL_TP1: 'CHỐT LỜI TỪNG PHẦN 50% (TP1)',
  PROTECT: 'SIẾT CHẶN LÃI BẢO VỆ',
  HOLD: 'TIẾP TỤC NẮM GIỮ',
};

function fmtK(priceVnd) {
  if (!Number.isFinite(priceVnd) || priceVnd <= 0) return 'N/A';
  return (priceVnd / 1000).toFixed(2).replace(/\.?0+$/, '');
}

function fmtSignedPct(pct) {
  if (!Number.isFinite(pct)) return 'N/A';
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
}

function translateReasons(codes = []) {
  return codes
    .map(c => REASON_LABELS[c] || AVOID_LABELS[c] || c)
    .filter(Boolean);
}

function formatTop10TPlusLine(item, compact = true) {
  const p = item.plan;
  const heldTag = item.isHeld ? ' [Đang giữ]' : '';
  const tierTag = item.qualityTier === 'TIER_A' ? 'A' : 'B';
  const trigDist = p && Number.isFinite(p.distanceToTriggerPct)
    ? (Math.abs(p.distanceToTriggerPct) < 0.2 ? 'tại điểm' : `${p.distanceToTriggerPct > 0 ? '+' : ''}${p.distanceToTriggerPct}% tới mốc ${fmtK(p.triggerVnd)}`)
    : null;
  const planStr = p
    ? `Mua: <b>${fmtK(p.entryZone.min)}–${fmtK(p.entryZone.max)}</b> | SL: <b>${fmtK(p.stopVnd)}</b> (-${p.stopDistancePct}%) | TP1: <b>${fmtK(p.tp1Vnd)}</b> (R:R ${p.rrNet})`
    : `Giá: <b>${fmtK(item.priceVnd)}</b>`;
  const passedStr = (item.passedTags || []).slice(0, 2).join(', ');
  const missingStr = (item.missingTags || []).slice(0, 2).join(', ');

  if (compact) {
    const noteParts = [];
    if (passedStr) noteParts.push(`✅ ${escHtml(passedStr)}`);
    if (missingStr && item.grade !== 'S') noteParts.push(`⏳ ${escHtml(missingStr)}`);
    const noteLine = noteParts.length > 0 ? `\n   ↳ ${noteParts.join(' | ')}` : '';
    return (
      `${item.rank}. ${item.icon} <b>[Hạng ${item.grade}] ${item.symbol}</b> (${escHtml(item.sector)} | T-${tierTag}${heldTag}) — <b>${item.tplusScore}/100</b> | ${escHtml(item.actionSuggestion)}\n` +
      `   Giá <b>${fmtK(item.priceVnd)}</b> (${fmtSignedPct(item.changePct)}) | ${planStr}${trigDist ? ` | ${trigDist}` : ''}${noteLine}`
    );
  }

  const smStr = item.foreignNet5dBil !== null && item.foreignNet5dBil !== undefined
    ? ` | NN 5p: ${item.foreignNet5dBil >= 0 ? '+' : ''}${item.foreignNet5dBil} tỷ`
    : '';
  const volStr = item.rvolD !== null && item.rvolD !== undefined ? ` | KL ${item.rvolD}x` : '';
  const rsStr = item.rs5 !== null && item.rs5 !== undefined ? ` | RS5 ${item.rs5 >= 0 ? '+' : ''}${item.rs5}` : '';
  return (
    `${item.rank}. ${item.icon} <b>[Hạng ${item.grade} — ${escHtml(item.gradeLabelVi)}] ${item.symbol}</b> (${escHtml(item.sector)} | Tier ${tierTag}${heldTag}) | <b>${item.tplusScore}/100</b>\n` +
    `   • Hành động: <b>${escHtml(item.actionSuggestion)}</b> (${escHtml(item.setupLabelVi || item.setupTag)})\n` +
    `   • Giá: <b>${fmtK(item.priceVnd)}</b> (${fmtSignedPct(item.changePct)})${volStr}${rsStr}${smStr}\n` +
    `   • Kế hoạch T+: ${planStr}${trigDist ? ` (${trigDist})` : ''}\n` +
    `   • ${passedStr ? `✅ ${escHtml(passedStr)}` : '✅ Đạt lọc thanh khoản'}${missingStr && item.grade !== 'S' ? ` | ⏳ Cần thêm: ${escHtml(missingStr)}` : ''}`
  );
}

function formatBuyLine(sig) {
  const p = sig.tradePlan;
  const confVi = sig.confidence === 'HIGH' ? 'Cao' : sig.confidence === 'MEDIUM' ? 'Trung bình' : 'Thấp';
  const reasonsVi = translateReasons(sig.reasonCodes?.slice(0, 4) || []).join(', ');
  const critPct = sig.criteriaPct ?? 100;
  const tierTag = sig.qualityTier === 'TIER_B' ? 'Tier B' : 'Tier A';
  const trancheTag = sig.trancheLabel && sig.trancheLabel !== 'Chuẩn' ? ` | ${sig.trancheLabel}` : '';
  const advTag = sig.allocationStatus === 'ADVISORY_MIN_LOT_100' ? ' [Lô tối thiểu]' : '';
  const missingStr = (sig.missingCriteria && sig.missingCriteria.length > 0)
    ? ` — Thiếu: ${sig.missingCriteria.slice(0, 2).join(', ')}`
    : ' — Đạt chuẩn toàn diện';
  const smStr = sig.smartMoney?.foreignNet5dBil !== null && sig.smartMoney?.foreignNet5dBil !== undefined
    ? ` | NN 5p: ${sig.smartMoney.foreignNet5dBil >= 0 ? '+' : ''}${sig.smartMoney.foreignNet5dBil} tỷ`
    : '';
  const dnaStr = sig.dnaTagVi ? ` | 🧬 ${escHtml(sig.dnaTagVi)}` : '';
  const learnStr = sig.agentOverlay && sig.agentOverlay.totalDelta !== 0
    ? ` | 🧠 AI ${sig.agentOverlay.totalDelta > 0 ? '+' : ''}${sig.agentOverlay.totalDelta}đ`
    : '';
  const contLine = sig.continuityNote ? `\n  📌 <i>${escHtml(sig.continuityNote)}</i>` : '';
  return (
    `• <b>[${sig.sector} | ${tierTag}${trancheTag}] ${sig.symbol}</b> (${sig.strategyId}) | Điểm: <b>${sig.score}/100</b> (${critPct}%${missingStr}) | Tin cậy: ${confVi}\n` +
    `  Vùng mua: <b>${fmtK(p.entryZone.min)} – ${fmtK(p.entryZone.max)}</b> | SL: <b>${fmtK(p.stopVnd)}</b> (-${p.stopDistancePct}%) | TP1: <b>${fmtK(p.tpRef1)}</b> (R:R ${p.rrNet})\n` +
    `  KL gợi ý: <b>${sig.recommendedQty} cp</b>${advTag} (~${(sig.estimatedCashRequiredVnd / 1e6).toFixed(1)}tr | RR ${sig.riskPctOfNav}% NAV)${smStr}${dnaStr}${learnStr}\n` +
    `  Lý do: ${reasonsVi} (KL ${sig.rvolD ?? 'N/A'}x TB)${contLine}`
  );
}

function formatMainScanReport(result, label = null) {
  const vn = toVnComponents(new Date(result.asOf));
  const timeStr = label || vn.timeLabel;
  const mr = result.marketRegime;
  const b = mr.breadth || {};
  const modeStr = MODE_LABELS[STOCK_HUNTER_CONFIG.mode] || 'Giả lập';
  const sessionStr = SESSION_LABELS[result.session] || result.session;
  const regimeStr = REGIME_LABELS[mr.regime] || mr.regime;
  const liqStr = LIQUIDITY_LABELS[mr.liquidityLabel] || mr.liquidityLabel;
  const isPostClose = ['PUT_THROUGH_ONLY', 'CLOSED', 'CLOSED_HOLIDAY', 'PLO'].includes(result.session);
  const isEarlyMorning = result.session === 'CONTINUOUS_AM' && vn.hhmm < (STOCK_HUNTER_CONFIG.market.earlyNoChaseBeforeHhmm || 945);

  const lines = [];
  lines.push(`📊 <b>[${timeStr} | ${modeStr} | ${sessionStr} | ${b.validCount || 0}/${b.expectedCount || 0} mã]</b>`);

  if (mr.vnindex) {
    lines.push(`• VN-Index: <b>${mr.vnindex.index}</b> (${fmtSignedPct(mr.vnindex.changePct)}) | MA20: ${mr.vnindex.ma20}`);
  } else {
    lines.push(`• VN-Index: <b>Chưa có dữ liệu</b>`);
  }

  const hoseValBil = mr.marketLiquidity?.hoseMatchedValueVnd
    ? `${Math.round(mr.marketLiquidity.hoseMatchedValueVnd / 1e9).toLocaleString('vi-VN')} tỷ`
    : 'Chưa có';
  const liqRatioStr = mr.liquidityRatio !== null ? `gấp ${mr.liquidityRatio}x TB cùng giờ` : 'chưa rõ';
  const foreignMktStr = b.marketForeignNetBil !== null && b.marketForeignNetBil !== undefined
    ? ` | NN ròng: <b>${b.marketForeignNetBil >= 0 ? '+' : ''}${b.marketForeignNetBil} tỷ</b>`
    : '';
  lines.push(`• GT HOSE: <b>${hoseValBil}</b> (${liqRatioStr}) | Thanh khoản: <b>${liqStr}</b>${foreignMktStr}`);
  lines.push(`• Độ rộng: <b>${b.advancing ?? 0}</b> tăng / <b>${b.declining ?? 0}</b> giảm / <b>${b.unchanged ?? 0}</b> đứng (trên MA20: ${b.pctAboveMA20 ?? 'N/A'}%)`);
  lines.push(`• Bối cảnh TT: <b>${regimeStr}</b> — Giải ngân tối đa: <b>${Math.round((mr.exposureCap || 0) * 100)}%</b>${mr.concentrationFlag ? ' (⚠️ Trụ kéo xanh, đa số mã giảm)' : ''}`);

  // V3.0: Dòng tóm tắt Macro 08:00 & Phái sinh VN30F Basis nếu có
  const ctxParts = [];
  if (mr.macroContext) {
    if (mr.macroContext.sp500Pct !== null) ctxParts.push(`S&P500 ${fmtSignedPct(mr.macroContext.sp500Pct)}`);
    if (mr.macroContext.usBigTechAvgPct !== null) ctxParts.push(`BigTech ${fmtSignedPct(mr.macroContext.usBigTechAvgPct)}`);
  }
  if (mr.derivContext?.available && mr.derivContext.basis !== null) {
    ctxParts.push(`VN30F Basis ${mr.derivContext.basis >= 0 ? '+' : ''}${mr.derivContext.basis.toFixed(1)}đ${mr.derivContext.derivLeadDownRisk ? ' ⚠️' : ''}`);
  }
  if (ctxParts.length > 0) {
    lines.push(`• Liên thị trường: ${ctxParts.join(' | ')}`);
  }

  // V3.0: Top ngành dẫn dắt / yếu
  const sectors = result.sectorRotation || [];
  if (sectors.length > 0) {
    const topLead = sectors.filter(s => s.state === 'LEADING' || s.state === 'IMPROVING').slice(0, 3).map(s => `${s.sector} (RS20 ${s.avgRs20 >= 0 ? '+' : ''}${s.avgRs20})`);
    const topWeak = sectors.filter(s => s.state === 'DISTRIBUTION_RISK' || s.state === 'LAGGING').slice(-2).map(s => s.sector);
    if (topLead.length > 0) lines.push(`• Ngành hút tiền: ${topLead.join(', ')}`);
    if (topWeak.length > 0) lines.push(`• Ngành yếu/xả: ${topWeak.join(', ')}`);
  }
  lines.push('');

  if (isEarlyMorning) {
    lines.push(`🌅 <i>Bản tin đầu phiên (&lt;09:45) — Chỉ quan sát &amp; bảo vệ vị thế, chưa khuyến nghị mua đuổi.</i>`);
    lines.push('');
  } else if (isPostClose) {
    lines.push(`🌙 <i>Phiên khớp lệnh liên tục đã đóng — Danh sách bên dưới phục vụ chuẩn bị phiên kế tiếp.</i>`);
    lines.push('');
  }

  // ── 0. V5.0 TRÍ NHỚ AI AGENT — DIỄN BIẾN ĐA PHIÊN (Chống lật kèo, nối mạch phân tích giữa các ngày) ──
  const tr = result.agentTransitions;
  if (tr) {
    const hasChanges = (tr.upgraded?.length || 0) + (tr.continuing?.length || 0) + (tr.turnarounds?.length || 0) + (tr.thesisPullbacks?.length || 0) + (tr.invalidated?.length || 0) > 0;
    if (hasChanges) {
      lines.push(`<b>🧠 TRÍ NHỚ AI AGENT — DIỄN BIẾN SO VỚI PHIÊN TRƯỚC:</b>`);
      for (const u of (tr.upgraded || []).slice(0, 3)) {
        lines.push(`• ⬆️ <b>${u.symbol}</b>: ${escHtml(u.summary)}`);
      }
      for (const c of (tr.continuing || []).slice(0, 4)) {
        lines.push(`• 🔁 <b>${c.symbol}</b> (${c.strategyId || c.state}): ${escHtml(c.summary)}${c.dnaTagVi ? ` | 🧬 ${escHtml(c.dnaTagVi)}` : ''}`);
      }
      for (const t of (tr.turnarounds || []).slice(0, 3)) {
        lines.push(`• 🔄 <b>${t.symbol}</b> [CHUYỂN PHA]: ${escHtml(t.summary)}`);
      }
      for (const p of (tr.thesisPullbacks || []).slice(0, 2)) {
        lines.push(`• ⏸️ <b>${p.symbol}</b> [GIỮ LUẬN ĐIỂM]: ${escHtml(p.summary)}`);
      }
      for (const inv of (tr.invalidated || []).slice(0, 3)) {
        lines.push(`• ❌ <b>${inv.symbol}</b>: ${escHtml(inv.summary)}`);
      }
      lines.push('');
    }
  }

  // ── 1. KHUYẾN NGHỊ MUA / THEO DÕI PHIÊN KẾ ──
  const minCritPct = STOCK_HUNTER_CONFIG.strategies.minCriteriaPct ?? 60;
  if (result.buySignals && result.buySignals.length > 0) {
    const title = isPostClose ? `🔵 THEO DÕI PHIÊN KẾ TIẾP (Đạt từ ${minCritPct}% tiêu chí):` : `🟢 KHUYẾN NGHỊ MUA MỚI T+ (Đạt từ ${minCritPct}% tiêu chí):`;
    lines.push(`<b>${title}</b>`);
    for (const sig of result.buySignals.slice(0, 10)) {
      lines.push(formatBuyLine(sig));
    }
  } else {
    lines.push(`⚪ <b>MUA MỚI: KHÔNG CÓ KÈO ĐẠT CHUẨN (>= ${minCritPct}% tiêu chí)</b> — Chưa mã nào thỏa mãn đồng thời Cung-Cầu, Smart Money và R:R.`);
  }
  lines.push('');

  // ── 1a. V5.1 TOP 10 CP TRADING T+ XẾP HẠNG THEO MỨC ĐỘ (S / A / B / C — Tách bạch với Mua chuẩn) ──
  if (result.top10TPlus && result.top10TPlus.length > 0) {
    const gc = result.tplusGradeCounts || {};
    const funnel = result.opportunityFunnel;
    lines.push(`<b>🏆 TOP ${result.top10TPlus.length} CP TRADING T+ THEO MỨC ĐỘ (🟣S / 🟢A / 🟡B / 🔵C):</b>`);
    lines.push(`<i>Phân tầng toàn rổ: S:${gc.S || 0} | A:${gc.A || 0} | B:${gc.B || 0} | C:${gc.C || 0} | D:${gc.D || 0} | F(Chặn):${gc.F || 0}</i>`);
    if (funnel && funnel.dominantBlocker) {
      lines.push(`<i>Phễu lọc: ${funnel.eligibleCount}/${funnel.universeTotal} đủ chuẩn → ${funnel.strategyMatched} khớp setup → ${funnel.approvedBuyCount} mua chuẩn (${escHtml(funnel.dominantBlocker)})</i>`);
    }
    for (const item of result.top10TPlus.slice(0, 10)) {
      lines.push(formatTop10TPlusLine(item, true));
    }
    lines.push('');
  }

  // ── 1b. RADAR SỚM MA9 / RŨ GÃY / RÚT CHÂN (V4.0/V5.0) ──
  if (result.earlyRadarList && result.earlyRadarList.length > 0) {
    lines.push(`<b>🧲 RADAR SỚM MA9 (SẮP NỔ / ĐANG LẤY LẠI NỀN — Tối đa 6 mã):</b>`);
    for (const er of result.earlyRadarList.slice(0, 6)) {
      const reasonsVi = translateReasons(er.reasonCodes?.slice(0, 2) || []).join(', ');
      const streakStr = er.streakSessions && er.streakSessions >= 2 ? ` | 📌 Phiên #${er.streakSessions}` : '';
      const dnaStr = er.dnaTagVi ? ` | 🧬 ${escHtml(er.dnaTagVi)}` : '';
      lines.push(
        `• <b>${er.symbol}</b> (${er.sector} | ${er.strategyId}${streakStr}): Giá <b>${fmtK(er.priceVnd)}</b> (${fmtSignedPct(er.changePct)}) | ` +
        `MA9: ${fmtK(er.ma9Vnd)} | RS5: ${er.rs5 ?? 'N/A'}${dnaStr} — ${escHtml(reasonsVi)}`
      );
    }
    lines.push('');
  }

  // ── 2. DANH SÁCH CHỜ ĐIỂM VÀO ──
  if (result.watchList && result.watchList.length > 0) {
    lines.push(`<b>🟡 DANH SÁCH CHỜ ĐIỂM VÀO (Tối đa 10 mã):</b>`);
    for (const w of result.watchList.slice(0, 10)) {
      const reasonsVi = translateReasons(w.reasonCodes?.slice(0, 2) || []).join(', ');
      lines.push(`• <b>${w.symbol}</b> (${w.sector}): ${w.strategyName} — ${reasonsVi}`);
    }
    lines.push('');
  }

  // ── 3. SĂN ĐÁY & KIỆT BÁN ĐẶC BIỆT ──
  if (result.specialWatchList && result.specialWatchList.length > 0) {
    lines.push(`<b>👀 SĂN ĐÁY &amp; KIỆT BÁN (Chờ xác nhận Đáy 2 B5):</b>`);
    for (const sw of result.specialWatchList.slice(0, 10)) {
      const stVi = SPECIAL_WATCH_LABELS[sw.state] || sw.state;
      const kbStr = Number.isFinite(sw.exhaustionScore) ? ` | Kiệt bán: ${sw.exhaustionScore}/8` : '';
      lines.push(`• <b>${sw.symbol}</b> — ${stVi}${kbStr} | DD: ${sw.drawdown60D ?? 'N/A'}% | RSI: ${sw.rsi14 ?? 'N/A'} | Đáy: ${fmtK(sw.climaxLow)} | Mốc vượt: ${fmtK(sw.reclaimLevel)}`);
    }
    lines.push('');
  }

  // ── 4. TOP TRÁNH XA ──
  if (result.avoidList && result.avoidList.length > 0) {
    lines.push(`<b>🚫 DANH SÁCH TRÁNH XA (Tối đa 10 mã):</b>`);
    for (const av of result.avoidList.slice(0, 10)) {
      const codeVi = AVOID_LABELS[av.primaryCode] || av.primaryCode;
      lines.push(`• <b>${av.symbol}</b> — ${escHtml(codeVi)}: ${escHtml(av.detail)}`);
    }
    lines.push('');
  }

  // ── 5. TÓM TẮT DANH MỤC ──
  const exits = result.exitDecisions || [];
  const prs = result.portfolioRiskState;
  const exitCount = exits.filter(e => e.action === 'EXIT' || e.action === 'EXIT_PENDING_LOCKED').length;
  const protectCount = exits.filter(e => e.action === 'PROTECT' || e.action === 'PARTIAL_TP1').length;
  lines.push(
    `💼 <b>DANH MỤC:</b> Tổng vốn ${(prs.navVnd / 1e6).toFixed(2)}tr | Tiền mặt: ${(prs.availableCashVnd / 1e6).toFixed(2)}tr | ` +
    `Đang giữ: ${exits.length} mã (${exitCount} cần bán, ${protectCount} cần chốt/siết lãi)`
  );

  return lines.join('\n');
}

/**
 * V3.0: Compact Delta Alert (8–12 dòng siêu gọn) chỉ bắn khi xuất hiện mã BUY mới trong phiên
 * Không dump lại Watchlist / SpecialWatch / AvoidList -> chống spam hoàn toàn
 */
function formatCompactBuyAlert(newBuys = [], result, asOf = new Date()) {
  const vn = toVnComponents(asOf);
  const mr = result.marketRegime;
  const regimeStr = REGIME_LABELS[mr.regime] || mr.regime;
  const vniStr = mr.vnindex ? `${mr.vnindex.index} (${fmtSignedPct(mr.vnindex.changePct)})` : 'N/A';

  const lines = [
    `⚡ <b>[${vn.timeLabel} | TÍN HIỆU MUA MỚI T+]</b>`,
    `• VN-Index: <b>${vniStr}</b> | Bối cảnh: <b>${regimeStr}</b> (Cap ${Math.round((mr.exposureCap || 0) * 100)}%)`,
    '',
  ];
  for (const sig of newBuys.slice(0, 5)) {
    lines.push(formatBuyLine(sig));
  }
  return lines.join('\n');
}

function formatUrgentExitAlert(exitDecision, asOf = new Date()) {
  const timeStr = toVnComponents(asOf).timeLabel;
  const iconMap = {
    DATA_RISK_ALERT: '⚠️',
    EXIT: '🔴',
    EXIT_PENDING_LOCKED: '🟠',
    EXIT_UNFILLED_LIMIT_DOWN: '🆘',
    TIME_STOP_BLOCKED: '⏳',
    PARTIAL_TP1: '💰',
    PROTECT: '🟡',
  };
  const icon = iconMap[exitDecision.action] || '🔔';
  const actionVi = EXIT_ACTION_LABELS[exitDecision.action] || exitDecision.action;

  const lines = [
    `${icon} <b>[${timeStr} | ${actionVi}] ${exitDecision.symbol}</b>`,
    `• Giá vốn: <b>${fmtK(exitDecision.avgEntryVnd)}</b> | Giá hiện tại: <b>${fmtK(exitDecision.observedPriceVnd)}</b> (${fmtSignedPct(exitDecision.grossPnlPct)})`,
    `• Mức cắt lỗ kế hoạch: <b>${fmtK(exitDecision.plannedStopVnd)}</b>${exitDecision.proposedTrailStopVnd ? ` → Nâng chặn lãi lên: <b>${fmtK(exitDecision.proposedTrailStopVnd)}</b>` : ''}`,
    `• Bán được ngay: <b>${exitDecision.availableQty} cp</b> | Chờ T+2 về: <b>${exitDecision.lockedQty} cp</b>${exitDecision.partialSellQty ? ` | Gợi ý chốt 50%: <b>${exitDecision.partialSellQty} cp</b>` : ''}`,
    `• Chi tiết: ${exitDecision.note}`,
  ];
  return lines.join('\n');
}

function formatShockAlert(shockState, topCatalysts = [], asOf = new Date()) {
  const vn = toVnComponents(asOf);
  const isBull = shockState.type === 'INTRADAY_BULL_SHOCK';
  const icon = isBull ? '⚡🟢' : '🚨🔴';
  const title = isBull ? 'SỐC ĐẢO CHIỀU TĂNG DIỆN RỘNG' : 'SỐC BÁN THÁO DIỆN RỘNG — PHÒNG THỦ KHẨN';

  const lines = [
    `${icon} <b>[${vn.timeLabel} | ${title}]</b>`,
    `• Bảng điện 15p: <b>${shockState.bullFlipCount || 0}</b> mã bật mạnh / <b>${shockState.bearDropCount || 0}</b> mã tụt mạnh (${shockState.sampleCount || 0} mã)`,
    `• Rút chân sâu: <b>${shockState.deepReboundCount || 0}</b> mã | Đảo đỏ→xanh: <b>${shockState.redToGreenCount || 0}</b> mã | Gia tốc Vol 15p: <b>${shockState.tapeVolAccel15m}x</b>`,
  ];
  if (shockState.vn30fBasis !== null && shockState.vn30fBasis !== undefined) {
    lines.push(`• Phái sinh VN30F Basis: <b>${shockState.vn30fBasis >= 0 ? '+' : ''}${shockState.vn30fBasis.toFixed(1)}đ</b>`);
  }
  if (topCatalysts.length > 0) {
    lines.push('');
    lines.push(`📰 <b>Tin nóng liên quan:</b>`);
    for (const c of topCatalysts.slice(0, 2)) {
      lines.push(`• [${c.impactScope} ${c.impactStrength}/10] ${c.oneLineTakeaway || c.title}`);
    }
  }
  const list = isBull ? (shockState.topReversers || []) : (shockState.topDistributors || []);
  if (list.length > 0) {
    lines.push('');
    lines.push(isBull ? `🔥 <b>Top mã rút chân cầu thật (ưu tiên trên VWAP):</b>` : `⚠️ <b>Top mã bị xả mạnh nhất 15p:</b>`);
    for (const item of list.slice(0, 5)) {
      lines.push(
        isBull
          ? `• <b>${item.symbol}</b>: <b>${fmtK(item.priceVnd)}</b> (${fmtSignedPct(item.changePct)} | 15p: ${fmtSignedPct(item.ret15mPct)} | Rút chân +${item.reboundFromLowPct}%${item.aboveVwap ? ' | >VWAP' : ''})`
          : `• <b>${item.symbol}</b>: <b>${fmtK(item.priceVnd)}</b> (${fmtSignedPct(item.changePct)} | 15p: ${fmtSignedPct(item.ret15mPct)} | Tụt từ đỉnh -${item.pullbackFromHighPct}%)`
      );
    }
  }
  if (!isBull) {
    lines.push(`\n🛡️ <i>Tự động khóa mở mua mới trong 45 phút. Kiểm tra ngay SL các vị thế đang giữ!</i>`);
  }
  return lines.join('\n');
}

function formatEarlyRadarAlert(earlyRadarList = [], result, asOf = new Date()) {
  const vn = toVnComponents(asOf);
  const mr = result?.marketRegime;
  const vniStr = mr?.vnindex ? `${mr.vnindex.index} (${fmtSignedPct(mr.vnindex.changePct)})` : 'N/A';
  const lines = [
    `🧲 <b>[${vn.timeLabel} | RADAR SỚM MA9 — CHUẨN BỊ ĐIỂM VÀO]</b>`,
    `• VN-Index: <b>${vniStr}</b> | Bối cảnh: <b>${REGIME_LABELS[mr?.regime] || mr?.regime || 'N/A'}</b>`,
    '',
  ];
  for (const er of earlyRadarList.slice(0, 6)) {
    const reasonsVi = translateReasons(er.reasonCodes?.slice(0, 2) || []).join(', ');
    lines.push(
      `• <b>${er.symbol}</b> (${er.sector} | ${er.strategyId}): <b>${fmtK(er.priceVnd)}</b> (${fmtSignedPct(er.changePct)}) | ` +
      `MA9: ${fmtK(er.ma9Vnd)} | RS5: ${er.rs5 ?? 'N/A'}${er.upDownVolRatio8d ? ` | Cầu/Cung: ${er.upDownVolRatio8d}x` : ''}\n` +
      `  ↳ ${reasonsVi}`
    );
  }
  return lines.join('\n');
}

function formatStockDossier(dossier, feat = null, shk = null, meta = null) {
  const sym = dossier.symbol;
  const dna = dossier.dna || {};
  const mem = dossier.memory;
  const lines = [
    `🗂️ <b>HỒ SƠ AI AGENT — ${sym}${meta?.sector ? ` (${escHtml(meta.sector)})` : ''}</b>`,
  ];

  if (feat) {
    lines.push(
      `• Hiện tại: <b>${fmtK(feat.currentPrice)}</b> (${fmtSignedPct(feat.changePct)}) | MA9: <b>${fmtK(feat.daily?.ma9)}</b> | MA20: ${fmtK(feat.daily?.ma20)} | RS5: <b>${feat.rs5 ?? 'N/A'}</b>`
    );
  }
  if (shk) {
    lines.push(`• Giai đoạn Weinstein: <b>${escHtml(shk.stage)}</b> | Rũ bỏ/Đạp thật: <b>${escHtml(shk.verdict)}</b>${shk.shakeoutScore !== null ? ` (${shk.shakeoutScore}/100)` : ''}`);
  }

  lines.push('');
  lines.push(`<b>🧬 TÍNH CÁCH BIẾN ĐỘNG (DNA ${dna.sampleBars || 0} phiên):</b>`);
  if (dna.available) {
    lines.push(`• Đặc tính: <b>${escHtml(dna.dnaTagVi)}</b> | Độ nhiễu (Whipsaw): ${dna.whipsawIndex ?? 'N/A'} | ATR trung vị: <b>${dna.medianAtrPct ?? 'N/A'}%</b>`);
    lines.push(`• Xác suất rũ gãy rồi bật lại T+5: <b>${dna.shakeoutReclaimRate !== null ? `${dna.shakeoutReclaimRate}%` : 'N/A'}</b> (${dna.shakeoutSamples} lần${dna.shakeoutAvgT5Pct !== null ? `, TB ${dna.shakeoutAvgT5Pct >= 0 ? '+' : ''}${dna.shakeoutAvgT5Pct}%` : ''})`);
    lines.push(`• Xác suất vượt đỉnh đi tiếp vs Fake Breakout: <b>${dna.breakoutFollowThroughRate !== null ? `${dna.breakoutFollowThroughRate}%` : 'N/A'}</b> đi tiếp / <b>${dna.fakeoutRate !== null ? `${dna.fakeoutRate}%` : 'N/A'}</b> bị xả (${dna.breakoutSamples} lần)`);
    lines.push(`• Độ tin cậy bám MA9 (T+5): <b>${dna.ma9WinRateT5 !== null ? `${dna.ma9WinRateT5}%` : 'N/A'}</b> (${dna.ma9Samples} lần${dna.ma9AvgT5Pct !== null ? `, TB ${dna.ma9AvgT5Pct >= 0 ? '+' : ''}${dna.ma9AvgT5Pct}%` : ''})`);
  } else {
    lines.push(`• <i>Chưa đủ lịch sử 40 phiên để trích xuất DNA.</i>`);
  }

  lines.push('');
  lines.push(`<b>🧠 TRÍ NHỚ ĐA PHIÊN &amp; LUẬN ĐIỂM HIỆN TẠI:</b>`);
  if (mem?.activeThesis) {
    const th = mem.activeThesis;
    lines.push(`• Luận điểm mở: <b>${escHtml(th.state)}</b> (${th.strategyId || 'THEO DÕI'}) — Chuỗi <b>${th.streakSessions} phiên</b> từ ${th.sinceDate} @ ${fmtK(th.originPriceVnd)}`);
    if (th.invalidationLevel) lines.push(`• Mốc hủy luận điểm: <b>${fmtK(th.invalidationLevel)}</b>`);
  } else {
    lines.push(`• Luận điểm hiện tại: <i>Không có luận điểm mua/radar đang mở.</i>`);
  }

  const timeline = mem?.recentTimeline || [];
  if (timeline.length > 0) {
    lines.push(`• Nhật ký ${timeline.length} phiên gần nhất:`);
    for (const row of timeline.slice(-7)) {
      lines.push(
        `  - <code>${row.dateStr}</code>: ${fmtK(row.priceVnd)} (${fmtSignedPct(row.changePct)}) | RS5 ${row.rs5 ?? 'N/A'} | <b>${escHtml(row.thesisState)}</b>${row.strategyId ? ` [${row.strategyId}]` : ''}`
      );
    }
  } else {
    lines.push(`• <i>Chưa có lịch sử đa phiên cho mã này (tự động tích lũy từ phiên quét kế tiếp).</i>`);
  }

  return lines.join('\n');
}

function formatTop10TPlusReport(result, label = null) {
  const vn = toVnComponents(new Date(result.asOf || Date.now()));
  const timeStr = label || vn.timeLabel;
  const mr = result.marketRegime || {};
  const regimeStr = REGIME_LABELS[mr.regime] || mr.regime || 'Chưa rõ';
  const vniStr = mr.vnindex ? `${mr.vnindex.index} (${fmtSignedPct(mr.vnindex.changePct)})` : 'N/A';
  const gc = result.tplusGradeCounts || {};
  const funnel = result.opportunityFunnel;
  const list = result.top10TPlus || [];

  const lines = [
    `🏆 <b>[${timeStr} | TOP 10 CP TRADING T+ THEO MỨC ĐỘ]</b>`,
    `• VN-Index: <b>${vniStr}</b> | Bối cảnh: <b>${regimeStr}</b> (Cap ${Math.round((mr.exposureCap || 0) * 100)}%)`,
    `• Phân tầng toàn rổ: 🟣S: <b>${gc.S || 0}</b> | 🟢A: <b>${gc.A || 0}</b> | 🟡B: <b>${gc.B || 0}</b> | 🔵C: <b>${gc.C || 0}</b> | ⚪D: ${gc.D || 0} | ⛔F: ${gc.F || 0}`,
  ];
  if (funnel) {
    lines.push(`• Phễu lọc: ${funnel.eligibleCount}/${funnel.universeTotal} đạt thanh khoản → ${funnel.strategyMatched} khớp setup → ${funnel.approvedBuyCount} mua chuẩn${funnel.dominantBlocker ? ` (${escHtml(funnel.dominantBlocker)})` : ''}`);
  }
  lines.push(`<i>Quy ước: 🟣S = Mua chuẩn | 🟢A = Mua T+ nhịp 1 (50–70%) | 🟡B = Canh vượt trigger / Thăm dò 20–30% | 🔵C = Quan sát Watchlist | ⛔F = Đã loại tuyệt đối</i>`);
  lines.push('');

  if (list.length === 0) {
    lines.push(`⚪ <i>Hiện không có cổ phiếu nào đạt từ Hạng C trở lên (thị trường đang quá yếu hoặc thiếu dữ liệu).</i>`);
  } else {
    for (const item of list.slice(0, 10)) {
      lines.push(formatTop10TPlusLine(item, false));
    }
  }
  return lines.join('\n');
}

function formatLearningDashboard(summary) {
  const lines = [
    `🧠 <b>KHO TRI THỨC &amp; TỰ HỌC AI CƠ SỞ T+ (V5.0)</b>`,
    `• Tổng kinh nghiệm đã đáo hạn (T+5 / Đóng lệnh): <b>${summary.totalMatured}</b> | Đang theo dõi T+5: <b>${summary.pendingCount}</b>`,
    `• Cụm tri thức đã kiểm chứng (Validated / Provisional): <b>${summary.validatedBins}</b> / <b>${summary.provisionalBins}</b>`,
  ];
  if (summary.buySamples > 0) {
    lines.push(`• Độ chính xác Tín hiệu MUA (T+5): <b>${summary.buyAccuracyPct}%</b> (${summary.buySamples} mẫu)`);
  }
  if (summary.earlyRadarSamples > 0) {
    lines.push(`• Độ chính xác Radar Sớm MA9 (T+5): <b>${summary.earlyRadarAccuracyPct}%</b> (${summary.earlyRadarSamples} mẫu)`);
  }

  if ((summary.topPositiveEdges || []).length > 0) {
    lines.push('');
    lines.push(`🟢 <b>Bối cảnh × Chiến lược có Lợi thế thực chứng (AI tự thưởng điểm):</b>`);
    for (const b of summary.topPositiveEdges) {
      lines.push(`• <b>${b.regime} × ${b.strategyId}</b> [${b.status}]: AI <b>+${b.overlayPts}đ</b> | WR co giãn: <b>${(b.shrunkWinProb * 100).toFixed(1)}%</b> | Exp: <b>+${b.expectancyPct}%</b> (${b.wins + b.losses} mẫu)`);
    }
  }

  if ((summary.topNegativeTraps || []).length > 0) {
    lines.push('');
    lines.push(`🔴 <b>Bối cảnh × Chiến lược kém hiệu quả (AI tự phạt điểm để né bẫy):</b>`);
    for (const b of summary.topNegativeTraps) {
      lines.push(`• <b>${b.regime} × ${b.strategyId}</b> [${b.status}]: AI <b>${b.overlayPts}đ</b> | WR co giãn: <b>${(b.shrunkWinProb * 100).toFixed(1)}%</b> | Exp: <b>${b.expectancyPct}%</b> (${b.wins + b.losses} mẫu)`);
    }
  }

  if (summary.totalMatured === 0) {
    lines.push(`\n<i>Kho tri thức đang ở trạng thái khởi tạo — chạy Walk-Forward Seed hoặc tích lũy sau các phiên T+5 để kích hoạt Learning Overlay.</i>`);
  }
  return lines.join('\n');
}

function formatBreakingNewsAlert(items = [], asOf = new Date()) {
  const vn = toVnComponents(asOf);
  const list = Array.isArray(items) ? items.slice(0, 3) : [];
  const hasGlobal = list.some(c => c.region === 'GLOBAL');
  const hasVn = list.some(c => c.region !== 'GLOBAL');
  const scopeTitle = hasGlobal && hasVn
    ? '🌍🇻🇳 TIN NÓNG THẾ GIỚI & VN (24/7)'
    : hasGlobal
      ? '🌍 TIN NÓNG THẾ GIỚI (REALTIME 24/7)'
      : '🇻🇳 TIN NÓNG TÁC ĐỘNG TTCK VN';

  const topAge = list.length > 0 && Number.isFinite(list[0].ageMinutes)
    ? ` — ${list[0].ageMinutes <= 1 ? 'VỪA ĐĂNG' : `${list[0].ageMinutes}p trước`}`
    : '';
  const leadIcon = list.some(c => c.sentiment === 'BEARISH' && c.impactStrength >= 9)
    ? '🚨'
    : '⚡';

  const lines = [`${leadIcon} <b>[${vn.timeLabel} | ${scopeTitle}${topAge}]</b>`, ''];

  for (const c of list) {
    const icon = c.sentiment === 'BULLISH' ? '🟢' : c.sentiment === 'BEARISH' ? '🔴' : '🟡';
    const regionTag = c.region === 'GLOBAL' ? '🌍' : '🇻🇳';
    const displayTitle = escHtml(c.titleVi || c.title || '');
    const origTitle = c.title && c.titleVi && c.title.trim() !== c.titleVi.trim()
      ? `\n  ↳ <i>Gốc: ${escHtml(c.title.slice(0, 140))}</i>`
      : '';
    const takeaway = c.oneLineTakeaway
      ? `\n  ↳ <b>Tác động VN:</b> ${escHtml(c.oneLineTakeaway)}`
      : '';
    const targetParts = [];
    if ((c.affectedSectors || []).length > 0) targetParts.push(`Ngành: <b>${escHtml(c.affectedSectors.slice(0, 3).join(', '))}</b>`);
    if ((c.affectedSymbols || []).length > 0) targetParts.push(`Mã: <b>${escHtml(c.affectedSymbols.slice(0, 6).join(', '))}</b>`);
    const targetStr = targetParts.length > 0 ? targetParts.join(' | ') : 'Toàn thị trường';

    let pubMeta = '';
    const pubMs = Number.isFinite(c.publishedMs) ? c.publishedMs : (c.publishedAt ? Date.parse(c.publishedAt) : NaN);
    if (Number.isFinite(pubMs)) {
      const pubVn = toVnComponents(new Date(pubMs));
      const ageMin = Number.isFinite(c.ageMinutes) ? c.ageMinutes : Math.max(0, Math.round((asOf.getTime() - pubMs) / 60000));
      const ageLabel = ageMin <= 1 ? 'vừa xong' : `${ageMin}p trước`;
      pubMeta = `🕐 Đăng ${pubVn.timeLabel} (${ageLabel})`;
    }
    const sourceLabel = escHtml(c.source || 'RSS');
    const safeLink = c.link && /^https?:\/\//i.test(c.link)
      ? ` | <a href="${escHtml(c.link)}">Xem nguồn</a>`
      : '';
    const stnWarn = c.sellTheNewsRisk ? ' | ⚠️ <i>Chú ý bán theo tin</i>' : '';

    lines.push(
      `${icon}${regionTag} <b>[${escHtml(c.impactScope || 'MACRO')} ${c.impactStrength}/10 | ${escHtml(c.sentiment || 'NEUTRAL')}]</b> ${displayTitle}` +
      `${origTitle}` +
      `${takeaway}\n` +
      `  ↳ ${targetStr}${stnWarn}\n` +
      `  ↳ ${pubMeta ? `${pubMeta} | ` : ''}Nguồn: <code>${sourceLabel}</code>${safeLink}`
    );
    lines.push('');
  }

  return lines.join('\n').trim();
}

/**
 * V6.0: Bản tin Chiến lược Cơ sở Đầu Ngày 08:10 Sáng — 3 Tầng (T+ DNA | Trung Hạn Định Giá | Bắt Đáy Sớm Buffett) + List Chuẩn Bị Bắt Đáy Cạnh Dưới
 */
function formatMorningTriTierReport(result, label = '08:10 SÁNG') {
  const vn = toVnComponents(new Date(result?.asOf || Date.now()));
  const mr = result?.marketRegime || {};
  const vni = mr.vnindex || {};
  const regimeVi = REGIME_LABELS[mr.regime] || mr.regime || 'Chưa rõ';
  const cfg = STOCK_HUNTER_CONFIG.triTierMorning || {};

  const topTPlus = (result?.top10TPlus || []).slice(0, cfg.topTPlusDisplayCount || 6);
  const mediumPicks = (result?.mediumTermPicks || []).slice(0, cfg.topMediumTermDisplayCount || 5);
  const activeBottom = (result?.activeBottomList || []).slice(0, cfg.topActiveBottomDisplayCount || 6);
  const prepareBottom = (result?.prepareBottomList || []).slice(0, cfg.topPrepareBottomDisplayCount || 6);
  const excludedSamples = (result?.excludedBottomSamples || []).slice(0, 7);

  const topSectors = (result?.sectorRotation || [])
    .slice(0, 3)
    .map(s => `${escHtml(s.sector)} (${escHtml(s.tightnessLabelVi || s.state)})`)
    .join(' | ');

  const lines = [
    `🌅 <b>CHIẾN LƯỢC CƠ SỞ ĐẦU NGÀY V6.0 — ${escHtml(label)} (${vn.dateStr})</b>`,
    `📊 <b>VN-Index:</b> ${vni.index ? vni.index.toFixed(2) : 'N/A'} (${fmtSignedPct(vni.changePct)}) | <b>Trạng thái:</b> ${escHtml(regimeVi)}`,
    `🌐 <b>Rổ quét:</b> ${result?.opportunityFunnel?.universeTotal || 136} mã (Đầy đủ 30/30 VN30 + Ngành chủ lực)`,
  ];
  if (topSectors) {
    lines.push(`🧭 <b>Khối ngành nổi bật:</b> ${topSectors}`);
  }

  // ── TẦNG 1: TRADING T+ ĐỘT PHÁ (NEO TOP MA9 & MA20 + PHÂN HÓA DNA CHẶT / LỎNG) ──
  lines.push('', '━━━━━━━━━━━━━━━━━━');
  lines.push('🔥 <b>1. TOP CỔ PHIẾU TRADING T+ (Khỏe kép MA9 &amp; MA20 — Phân hóa DNA Chặt/Lỏng)</b>');
  if (topTPlus.length === 0) {
    lines.push('• <i>Hiện chưa có cổ phiếu đạt cấu trúc T+ an toàn (ưu tiên giữ tiền hoặc xem Tầng 2 &amp; Tầng 3 bên dưới).</i>');
  } else {
    topTPlus.forEach((item, idx) => {
      const vn30Tag = item.isVn30 ? ' [VN30]' : '';
      const leaderBadge = item.isTrueTrendLeader ? ' 🛡️Khỏe MA9>MA20' : '';
      const dnaLabel = item.dnaPlan?.dnaLabelVi || item.dnaTagVi || 'DNA Chuẩn';
      const secTight = item.dnaPlan?.sectorTightnessLabelVi ? ` | Ngành: ${item.dnaPlan.sectorTightnessLabelVi}` : '';
      const p = item.plan;
      const planTxt = p
        ? `Vùng đón: <b>${fmtK(p.entryZone.min)}–${fmtK(p.entryZone.max)}</b> | SL: <b>${fmtK(p.stopVnd)}</b> (-${p.stopDistancePct}%) | TP1: <b>${fmtK(p.tp1Vnd)}</b>`
        : `Giá: <b>${fmtK(item.priceVnd)}</b>`;
      lines.push(
        `${idx + 1}. ${item.icon} <b>${item.symbol}${vn30Tag}</b> (${fmtK(item.priceVnd)} | ${fmtSignedPct(item.changePct)}) — <b>[Hạng ${item.grade} • ${item.tplusScore}đ]</b>${leaderBadge}\n` +
        `   ↳ <i>DNA: ${escHtml(dnaLabel)}${escHtml(secTight)}</i>\n` +
        `   ↳ <b>Chiến thuật:</b> ${escHtml(item.actionSuggestion)}\n` +
        `   ↳ ${planTxt}`
      );
    });
  }

  // ── TẦNG 2: DANH MỤC TRUNG HẠN (3–9 THÁNG) — DOANH NGHIỆP TỐT ĐỊNH GIÁ CHIẾT KHẤU ──
  lines.push('', '━━━━━━━━━━━━━━━━━━');
  lines.push('🏛️ <b>2. CỔ PHIẾU TRUNG HẠN (3–9 Tháng — Nền Tảng Tốt &amp; Định Giá Chiết Khấu)</b>');
  if (mediumPicks.length === 0) {
    lines.push('• <i>Mặt bằng cổ phiếu cơ bản đang ở vùng định giá cao — tạm ngừng gom mới trung hạn.</i>');
  } else {
    mediumPicks.forEach((m, idx) => {
      const vn30Tag = m.isVn30 ? ' [VN30]' : '';
      const multStr = m.impliedMultipleLabel ? ` | ${escHtml(m.impliedMultipleLabel)}` : '';
      lines.push(
        `${idx + 1}. 💎 <b>${m.symbol}${vn30Tag}</b> (${escHtml(m.sector)} | Giá: <b>${fmtK(m.priceVnd)}</b> | Đỉnh 2N: <b>${fmtSignedPct(m.drawdown2YPct)}</b>${multStr})\n` +
        `   ↳ <i>Trạng thái:</i> ${escHtml(m.phaseLabelVi)}\n` +
        `   ↳ <b>Vùng gom tích sản:</b> <b>${fmtK(m.accumulationZone.min)}–${fmtK(m.accumulationZone.max)}</b> | Kỳ vọng sóng 3–9T: <b>${fmtK(m.targetRangeVnd.min)}–${fmtK(m.targetRangeVnd.max)}</b> (+${m.expectedGainRangePct.min}%..+${m.expectedGainRangePct.max}%)`
      );
    });
  }

  // ── TẦNG 3A: BẮT ĐÁY SỚM CHỦ ĐỘNG (PHONG CÁCH BUFFETT + PHÁ BẪY CÁ MẬP) ──
  lines.push('', '━━━━━━━━━━━━━━━━━━');
  lines.push('🦅 <b>3A. BẮT ĐÁY SỚM CHỦ ĐỘNG (Buffett Contrarian — Cho phép mạo hiểm ăn sóng hồi 15%–35%)</b>');
  lines.push('<i>(Chỉ chọn Doanh nghiệp Đầu ngành tốt chạm Fibo/Bollinger Tuần-Tháng — Không chờ Breakout sách vở)</i>');
  if (activeBottom.length === 0) {
    lines.push('• <i>Sáng nay chưa có mã Đầu ngành nào chạm điểm cực hạn Bắt đáy sớm Tầng 3A (xem List Chuẩn Bị Bắt Đáy ngay bên dưới).</i>');
  } else {
    activeBottom.forEach((b, idx) => {
      const vn30Tag = b.isVn30 ? ' [VN30]' : '';
      const tp = b.tranchePlan;
      const confTxt = (b.supportConfluenceTags || []).slice(0, 2).join(' | ');
      const sharkTxt = (b.sharkSignals || []).length > 0
        ? `\n   ↳ 🦈 <b>Bắt bài Tạo lập:</b> ${escHtml(b.sharkSignals.map(s => s.labelVi).join('; '))}`
        : '';
      lines.push(
        `${idx + 1}. 🦅 <b>${b.symbol}${vn30Tag}</b> (Giá: <b>${fmtK(b.priceVnd)}</b> | Chiết khấu: <b>${fmtSignedPct(b.drawdown2YPct)}</b> | Điểm đáy: <b>${b.bottomScore}/100</b>)\n` +
        `   ↳ <i>Hỗ trợ lớn:</i> ${escHtml(confTxt)}${sharkTxt}\n` +
        `   ↳ <b>Gom 3 nhịp (30-30-40):</b> Nhịp 1 (30%) vùng <b>${fmtK(tp.tranche1Zone.min)}–${fmtK(tp.tranche1Zone.max)}</b> | Nhịp 2 (30%) nếu rũ về <b>${fmtK(tp.tranche2AmbushVnd)}</b>\n` +
        `   ↳ <b>Thu hoạch sóng hồi:</b> Chốt 50% tại <b>${fmtK(tp.harvestTp1Vnd)}</b> (+${tp.harvestTp1Pct}%) • Chốt 50% tại <b>${fmtK(tp.harvestTp2Vnd)}</b> (+${tp.harvestTp2Pct}%) | Bảo hiểm: ${fmtK(tp.catastropheStopVnd)}`
      );
    });
  }

  // ── TẦNG 3B (ĐẶT CẠNH DƯỚI): LIST CHUẨN BỊ BẮT ĐÁY (CHO PHÉP MẠO HIỂM PHỤC KÍCH TRƯỚC) ──
  lines.push('', '━━━━━━━━━━━━━━━━━━');
  lines.push('🎯 <b>3B. LIST CHUẨN BỊ BẮT ĐÁY (Đặt cạnh dưới — Sẵn sàng hứng khi cá mập đạp nốt vào vùng Fibo/BB)</b>');
  if (prepareBottom.length === 0) {
    lines.push('• <i>Chưa có thêm mã Đầu ngành nào đang áp sát vùng phục kích bắt đáy.</i>');
  } else {
    prepareBottom.forEach((p, idx) => {
      const vn30Tag = p.isVn30 ? ' [VN30]' : '';
      const floorNote = p.isFloorLocked ? ' ⚠️Đang khóa sàn — chờ mở thanh khoản mới hứng' : '';
      lines.push(
        `${idx + 1}. 🎯 <b>${p.symbol}${vn30Tag}</b> (Hiện tại: <b>${fmtK(p.priceVnd)}</b> | Đỉnh 2N: ${fmtSignedPct(p.drawdown2YPct)} | RSI Ngày ${Math.round(p.rsi14D)}/Tuần ${Math.round(p.rsi14W)})\n` +
        `   ↳ <b>Vùng phục kích bắt đáy:</b> <b>${fmtK(p.ambushZone.min)}–${fmtK(p.ambushZone.max)}</b> (${fmtSignedPct(p.requiredDropPct)} từ giá hiện tại) — <i>Đỡ bởi: ${escHtml(p.supportAnchorLabelVi)}</i>${floorNote}`
      );
    });
  }

  if (excludedSamples.length > 0) {
    const exStr = excludedSamples.map(e => `${e.symbol} (${fmtSignedPct(e.drawdown2YPct)})`).join(', ');
    lines.push('', `⛔ <i>Đã lọc bỏ CP yếu / BĐS nợ cao / Thủy sản / Dược kéo xả khỏi list bắt đáy: ${escHtml(exStr)}</i>`);
  }

  lines.push('', '💡 <i>Gõ <code>/plan_cs</code> xem lại kế hoạch 3 tầng | <code>/top10</code> xem bảng T+ | <code>/hoso MÃ</code> xem DNA chi tiết</i>');
  return lines.join('\n').trim();
}

/**
 * V6.0: Cảnh báo Tinh gọn Trong Phiên khi Cổ phiếu chạm Vùng Đón Mua DNA (Tầng 1) hoặc Vùng Phục Kích Bắt Đáy (Tầng 3)
 */
function formatTriTierIntradayTriggerAlert(triggers = [], asOf = new Date()) {
  const vn = toVnComponents(asOf);
  const lines = [
    `🎯 <b>[${vn.timeLabel} | KHỚP VÙNG ĐÓN KẾ HOẠCH 08:10 SÁNG]</b>`,
  ];
  for (const t of triggers.slice(0, 4)) {
    const icon = t.triggerTier === 'TIER1_DNA' ? '🔥' : '🦅';
    lines.push(
      `${icon} <b>${t.symbol}</b> chạm giá <b>${fmtK(t.livePriceVnd)}</b> (${fmtSignedPct(t.changePct)}) — Vào đúng vùng <b>${fmtK(t.zoneMin)}–${fmtK(t.zoneMax)}</b>\n` +
      `   ↳ <b>Kế hoạch:</b> ${escHtml(t.actionDetailVi)}`
    );
  }
  return lines.join('\n').trim();
}

module.exports = {
  formatMainScanReport,
  formatTop10TPlusReport,
  formatTop10TPlusLine,
  formatMorningTriTierReport,
  formatTriTierIntradayTriggerAlert,
  formatCompactBuyAlert,
  formatShockAlert,
  formatBreakingNewsAlert,
  formatEarlyRadarAlert,
  formatUrgentExitAlert,
  formatStockDossier,
  formatLearningDashboard,
  fmtK,
  fmtSignedPct,
  escHtml,
  REGIME_LABELS,
  SPECIAL_WATCH_LABELS,
  AVOID_LABELS,
};
