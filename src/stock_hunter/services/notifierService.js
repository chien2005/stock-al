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
  return (
    `• <b>[${sig.sector} | ${tierTag}${trancheTag}] ${sig.symbol}</b> (${sig.strategyId}) | Điểm: <b>${sig.score}/100</b> (${critPct}%${missingStr}) | Tin cậy: ${confVi}\n` +
    `  Vùng mua: <b>${fmtK(p.entryZone.min)} – ${fmtK(p.entryZone.max)}</b> | SL: <b>${fmtK(p.stopVnd)}</b> (-${p.stopDistancePct}%) | TP1: <b>${fmtK(p.tpRef1)}</b> (R:R ${p.rrNet})\n` +
    `  KL gợi ý: <b>${sig.recommendedQty} cp</b>${advTag} (~${(sig.estimatedCashRequiredVnd / 1e6).toFixed(1)}tr | RR ${sig.riskPctOfNav}% NAV)${smStr}\n` +
    `  Lý do: ${reasonsVi} (KL ${sig.rvolD ?? 'N/A'}x TB)`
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

  // ── 1. KHUYẾN NGHỊ MUA / THEO DÕI PHIÊN KẾ ──
  if (result.buySignals && result.buySignals.length > 0) {
    const title = isPostClose ? '🔵 THEO DÕI PHIÊN KẾ TIẾP (Đạt từ 70% tiêu chí):' : '🟢 KHUYẾN NGHỊ MUA MỚI T+ (Đạt từ 70% tiêu chí):';
    lines.push(`<b>${title}</b>`);
    for (const sig of result.buySignals.slice(0, 10)) {
      lines.push(formatBuyLine(sig));
    }
  } else {
    lines.push(`⚪ <b>MUA MỚI: KHÔNG CÓ KÈO ĐẠT CHUẨN (>= 70% tiêu chí)</b> — Chưa mã nào thỏa mãn đồng thời Cung-Cầu, Smart Money và R:R.`);
  }
  lines.push('');

  // ── 1b. RADAR SỚM MA9 / RŨ GÃY / RÚT CHÂN (V4.0) ──
  if (result.earlyRadarList && result.earlyRadarList.length > 0) {
    lines.push(`<b>🧲 RADAR SỚM MA9 (SẮP NỔ / ĐANG LẤY LẠI NỀN — Tối đa 6 mã):</b>`);
    for (const er of result.earlyRadarList.slice(0, 6)) {
      const reasonsVi = translateReasons(er.reasonCodes?.slice(0, 2) || []).join(', ');
      lines.push(
        `• <b>${er.symbol}</b> (${er.sector} | ${er.strategyId}): Giá <b>${fmtK(er.priceVnd)}</b> (${fmtSignedPct(er.changePct)}) | ` +
        `MA9: ${fmtK(er.ma9Vnd)} | RS5: ${er.rs5 ?? 'N/A'} — ${reasonsVi}`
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

module.exports = {
  formatMainScanReport,
  formatCompactBuyAlert,
  formatShockAlert,
  formatEarlyRadarAlert,
  formatUrgentExitAlert,
  fmtK,
  fmtSignedPct,
  REGIME_LABELS,
  SPECIAL_WATCH_LABELS,
  AVOID_LABELS,
};
