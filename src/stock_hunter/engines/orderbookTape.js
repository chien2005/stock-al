/**
 * AI STOCK HUNTER V4.0 - Orderbook Tape & Intraday VWAP Microstructure Engine
 * Khai thác trực tiếp dữ liệu VPS realtime đã có sẵn (`avgVnd` = VWAP Sở, `bids[0..2]`, `asks[0..2]`):
 * - Đo VWAP Reclaim (phe mua kéo vượt giá vốn bình quân toàn phiên)
 * - Đo biên độ rút chân chuẩn hóa theo ATR14 (`reboundAtrMultiple`) & Red->Green Flip
 * - Phân biệt Cầu ăn lên dư bán (`ACTIVE_BUY_LIFTING_ASK`) vs Bẫy kê mua ảo xả hàng (`FAKE_BID_SPOOF_DISTRIBUTION`)
 */

function sumSideVol(levels = []) {
  if (!Array.isArray(levels)) return 0;
  return levels.reduce((s, l) => s + (Number(l?.volumeShares ?? l?.vol) || 0), 0);
}

/**
 * Phân tích vi cấu trúc bảng điện cho 1 mã cổ phiếu tại thời điểm hiện tại
 * @param {Object} params
 * @param {Object} params.quote - Quote VPS chuẩn hóa
 * @param {Object} params.feature - Feature snapshot của mã
 * @param {Array}  params.recentSnapshots - Chuỗi snapshot 3 phút gần nhất [{ priceVnd, volumeShares, obImbalance }]
 */
function analyzeOrderbookTape({ quote = null, feature = null, recentSnapshots = [] } = {}) {
  if (!quote || !Number.isFinite(quote.priceVnd) || quote.priceVnd <= 0) {
    return {
      available: false,
      vwapVnd: null,
      aboveVwap: false,
      vwapReclaim: false,
      obImbalance: null,
      pullbackFromHighPct: null,
      tapeAction: 'UNKNOWN',
      state: 'UNKNOWN',
      isFakeBidSpoof: false,
    };
  }

  const price = quote.priceVnd;
  const vwapVnd = quote.avgVnd > 0 ? quote.avgVnd : (feature?.daily?.vwapVnd || null);
  const atr = feature?.daily?.atr14 || (price * 0.025);
  const aboveVwap = Boolean(vwapVnd && price >= vwapVnd);
  const vwapReclaim = Boolean(
    vwapVnd &&
    price >= vwapVnd * 1.0015 &&
    quote.lowVnd > 0 &&
    quote.lowVnd <= vwapVnd - atr * 0.45
  );

  const bidVol3 = sumSideVol(quote.bids);
  const askVol3 = sumSideVol(quote.asks);
  const totalBook = bidVol3 + askVol3;
  const obImbalance = totalBook > 0 ? parseFloat(((bidVol3 - askVol3) / totalBook).toFixed(2)) : null;

  const highVnd = quote.highVnd > 0 ? Math.max(quote.highVnd, price) : price;
  const pullbackFromHighPct = highVnd > 0 ? parseFloat((((highVnd - price) / highVnd) * 100).toFixed(2)) : 0;

  // So sánh với lịch sử 3-6 phút gần nhất để phát hiện mua chủ động ăn lên vs kê mua ảo xả thẳng xuống
  let tapeAction = 'NEUTRAL';
  let isFakeBidSpoof = false;

  if (Array.isArray(recentSnapshots) && recentSnapshots.length >= 2) {
    // Nếu snapshot cuối trong ring trùng với quote hiện tại (vừa recordSnapshot xong), lùi 1 bước để so với 2 nhịp trước đó
    let priorSnaps = recentSnapshots;
    const lastS = recentSnapshots[recentSnapshots.length - 1];
    if (
      recentSnapshots.length >= 3 &&
      lastS.priceVnd === price &&
      (quote.volumeShares == null || lastS.volumeShares === quote.volumeShares)
    ) {
      priorSnaps = recentSnapshots.slice(0, -1);
    }

    const prev1 = priorSnaps[priorSnaps.length - 1];
    const prev2 = priorSnaps[priorSnaps.length - 2];
    const curVol = Number(quote.volumeShares ?? lastS?.volumeShares ?? 0);
    const priceRising = price > prev1.priceVnd || (price >= prev1.priceVnd && prev1.priceVnd > prev2.priceVnd);
    const priceDropping2 = price < prev1.priceVnd && prev1.priceVnd < prev2.priceVnd;
    const deltaVol = Math.max(0, curVol - (prev1.volumeShares || 0));

    if (obImbalance !== null && obImbalance >= 0.55 && priceDropping2 && deltaVol > 0) {
      tapeAction = 'FAKE_BID_SPOOF_DISTRIBUTION';
      isFakeBidSpoof = true;
    } else if (priceRising && deltaVol > 0 && aboveVwap && pullbackFromHighPct <= 1.2) {
      tapeAction = 'ACTIVE_BUY_LIFTING_ASK';
    } else if (priceDropping2 && deltaVol > 0 && !aboveVwap) {
      tapeAction = 'ACTIVE_SELL_HITTING_BID';
    }
  } else if (aboveVwap && pullbackFromHighPct <= 1.0 && (feature?.daily?.currentMetrics?.clv ?? 0) >= 0.68) {
    tapeAction = 'ACTIVE_BUY_LIFTING_ASK';
  }

  return {
    available: true,
    vwapVnd,
    aboveVwap,
    vwapReclaim,
    bidVol3,
    askVol3,
    obImbalance,
    pullbackFromHighPct,
    reboundFromLowPct: feature?.daily?.reboundFromLowPct ?? 0,
    reboundAtrMultiple: feature?.daily?.reboundAtrMultiple ?? 0,
    redToGreenFlip: Boolean(feature?.daily?.redToGreenFlip),
    tapeAction,
    state: tapeAction,
    isFakeBidSpoof,
  };
}

module.exports = { analyzeOrderbookTape };
