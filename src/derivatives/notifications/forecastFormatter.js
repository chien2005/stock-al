/**
 * ╔═══════════════════════════════════════════════════════════════╗
 * ║   ✍️ VN30F V10.0 — Forecast Formatter (Section 12)             ║
 * ╠═══════════════════════════════════════════════════════════════╣
 * ║  Vietnamese Telegram notification formatter:                  ║
 * ║  • Súc tích, không spam, đọc 3 giây hiểu ngay                 ║
 * ║  • Ghi rõ điểm bằng chứng / 100 (không bịa xác suất %)        ║
 * ║  • Phân biệt rõ: DỰ BÁO SỚM, THEO DÕI, SUY YẾU, VÔ HIỆU HÓA   ║
 * ╚═══════════════════════════════════════════════════════════════╝
 */

class ForecastFormatter {
  /**
   * Format Early Forecast (Section 12.1)
   */
  formatEarlyForecast(forecast) {
    const d = new Date(forecast.asOf || Date.now());
    const timeStr = d.toLocaleTimeString('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

    const expiryD = new Date(forecast.validUntil || (forecast.asOf + 300000));
    const expiryStr = expiryD.toLocaleTimeString('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

    const isUp = forecast.direction === 'UP';
    const icon = isUp ? '🟢' : '🔴';
    const dirText = isUp ? 'TĂNG' : 'GIẢM';
    const target = forecast.primaryTarget;
    const origin = forecast.origin?.price || 0;

    let pathDesc = `${origin.toFixed(1)} → ${target.low}–${target.high}`;
    if (forecast.conditionalExtension) {
      pathDesc += `; nếu giữ được vùng này mới xét ${forecast.conditionalExtension.low}–${forecast.conditionalExtension.high}`;
    }

    const evidenceList = (forecast.evidence || []).map(e => `• ${e}`).join('\n');
    const invalidationText = forecast.invalidation?.level
      ? `Giá ${isUp ? 'thủng' : 'vượt'} và duy trì ${isUp ? 'dưới' : 'trên'} vùng ${forecast.invalidation.level} theo quy tắc xác nhận`
      : 'Thị trường đảo chiều ngược dự báo';

    const score = forecast.scores?.direction || 75;

    return `🔮 <b>[DỰ BÁO SỚM V10] VN30F1M | ${timeStr} | H${Math.round((forecast.horizon?.seconds || 300) / 60)}p</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `${icon} <b>VIEW CHÍNH: ${dirText} kiểm tra ${target.low}–${target.high}</b> | <b>Giá:</b> ${pathDesc}\n` +
      `${evidenceList}\n` +
      `❌ <b>Hủy khi:</b> ${invalidationText}\n` +
      `⏰ ${expiryStr} | Điểm: <b>${score}/100</b> <i>(không phải xác suất %)</i>`;
  }

  /**
   * Format Weakening Warning (Section 12.4)
   */
  formatWeakening({ price, zoneName, side = 'SHORT', reasons = [] }) {
    const isShort = side === 'SHORT';
    const reasonsText = reasons.length > 0 ? reasons.map(r => `• ${r}`).join('\n') : '• Áp lực giảm chững lại';

    return `⚠️ <b>[SUY YẾU PHE ${isShort ? 'SHORT' : 'LONG'}] F1M: ${price.toFixed(1)}</b>\n` +
      (zoneName ? `• Vùng: ${zoneName}\n` : '') +
      `${reasonsText}`;
  }

  /**
   * Format Invalidation notification (Section 12.6)
   */
  formatInvalidated(forecast, currentPrice) {
    return `❌ <b>[MẤT HIỆU LỰC] #${forecast.forecastId || 'F0'}</b> | F1M: <b>${currentPrice.toFixed(1)}</b> (chạm ${forecast.invalidation?.level || 'N/A'})`;
  }

  /**
   * Format Target Hit notification
   */
  formatTargetHit(forecast, currentPrice) {
    return `🎯 <b>[CHẠM ĐÍCH] #${forecast.forecastId || 'F0'}</b> | F1M: <b>${currentPrice.toFixed(1)}</b> (${forecast.primaryTarget?.low}–${forecast.primaryTarget?.high})` +
      (forecast.conditionalExtension ? ` ➔ Mở rộng: ${forecast.conditionalExtension.low}–${forecast.conditionalExtension.high}` : '');
  }

  /**
   * Format Shock notification
   */
  formatShock(shockEvent) {
    const isUp = shockEvent.direction === 'UP';
    return `⚡ <b>[SHOCK ${shockEvent.direction}] F1M ${isUp ? '+' : '-'}${shockEvent.pts.toFixed(1)}đ / ${shockEvent.window || '15s'}</b>`;
  }
}

module.exports = {
  ForecastFormatter,
};
