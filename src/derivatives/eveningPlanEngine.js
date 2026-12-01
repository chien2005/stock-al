const { computeSMA, computeEMASeries, computeWilderRSI } = require('../stock_hunter/engines/features');
const { sendDerivativesMessage } = require('../telegramService');
const { addTradingDays } = require('../stock_hunter/core/calendar');
const { loadClosingSession, formatClosingData, reportTable, historyNote, number, signed } = require('./closingSession');

function computeTrendIndicators(bars) {
  const closes = bars.map(bar => bar.close);
  const fast = computeEMASeries(closes, 12);
  const slow = computeEMASeries(closes, 26);
  const macd = slow.flatMap((value, i) => value === null ? [] : [fast[i] - value]);
  const signal = computeEMASeries(macd, 9);
  const last = signal.at(-1);
  const previous = signal.at(-2);
  return {
    ma20: computeSMA(closes, 20),
    ma50: computeSMA(closes, 50),
    ma200: computeSMA(closes, 200),
    rsi: computeWilderRSI(closes, 14),
    macdGap: Number.isFinite(last) ? macd.at(-1) - last : null,
    previousMacdGap: Number.isFinite(previous) ? macd.at(-2) - previous : null,
  };
}

function buildPriceLevels(bars, close) {
  const recent = bars.slice(-20).filter(bar => Number.isFinite(bar.high) &&
    Number.isFinite(bar.low) && bar.low > 0 && bar.low <= bar.close && bar.high >= bar.close);
  if (recent.length < 5) return null;
  const high = Math.max(...recent.map(bar => bar.high));
  const low = Math.min(...recent.map(bar => bar.low));
  const pivots = [];
  for (let i = 2; i < recent.length-2; i++) {
    const bar = recent[i];
    const neighbors = [recent[i-2],recent[i-1],recent[i+1],recent[i+2]];
    const top = neighbors.every(other=>other.high < bar.high);
    const bottom = neighbors.every(other=>other.low > bar.low);
    if (top !== bottom) pivots.push({type:top ? 'HIGH' : 'LOW',value:top ? bar.high : bar.low,date:bar.date});
  }
  const last = pivots.at(-1);
  const first = last && pivots.slice(0,-1).reverse().find(p=>p.type !== last.type);
  const atr = require('./eod/analysis').dailyFeatures(bars).atr;
  const amplitude = first ? Math.abs(last.value-first.value) : 0;
  const ratios = first && atr > 0 && amplitude >= atr ? [0.236,0.382,0.5,0.618,0.786] : [];
  const fib = ratios.map(ratio=>({price:last.value+ratio*(first.value-last.value),
    label:`Fibonacci ${number(ratio*100,1)}%`,start:first.date,end:last.date}));
  const levels = [ ...fib,
    { price: recent.at(-1).low, label: 'đáy phiên' },
    { price: recent.at(-1).high, label: 'đỉnh phiên' },
    { price: low, label: 'đáy 20 phiên' },
    { price: high, label: 'đỉnh 20 phiên' },
  ].map(level => ({ ...level, price: Math.round(level.price * 10) / 10 }));
  const distinct = [...new Map(levels.map(level => [level.price, level])).values()];
  const below = distinct.filter(level => level.price < close).sort((a,b) => b.price - a.price);
  const above = distinct.filter(level => level.price > close).sort((a,b) => a.price - b.price);
  return {
    support: below[0], resistance: above[0], nextSupport: below[1], nextResistance: above[1],
    fib,
  };
}

function assessDirection(close, indicators) {
  const { ma20, ma50, ma200, rsi, macdGap } = indicators;
  if (![close, ma20, ma50, rsi, macdGap].every(Number.isFinite)) {
    return { direction: 'WATCH', label: 'Chờ thêm dữ liệu', evidence: 'Thiếu lịch sử để đối chiếu xu hướng và động lượng.' };
  }
  const trend = close > ma20 && ma20 > ma50 ? 1 : close < ma20 && ma20 < ma50 ? -1 : 0;
  const momentum = rsi >= 52 && macdGap > 0 ? 1 : rsi <= 48 && macdGap < 0 ? -1 : 0;
  if (trend === 1 && momentum === 1 && (!Number.isFinite(ma200) || close >= ma200)) {
    return { direction: 'UP', label: 'Xu hướng tăng', evidence: 'Giá trên MA20, MA20 trên MA50. RSI và MACD cùng ủng hộ nhịp tăng.' };
  }
  if (trend === -1 && momentum === -1 && (!Number.isFinite(ma200) || close <= ma200)) {
    return { direction: 'DOWN', label: 'Xu hướng giảm', evidence: 'Giá dưới MA20, MA20 dưới MA50. RSI và MACD cùng ủng hộ nhịp giảm.' };
  }
  return { direction: 'WATCH', label: 'Ưu tiên giằng co hoặc chờ xác nhận', evidence: 'Các đường giá bình quân và động lượng chưa cùng ủng hộ một hướng.' };
}

function formatTechnicalPlan(session, captureArtifact) {
  if (!session) return '🌙 <b>KẾ HOẠCH 19h50</b>\nChưa có nến ngày đã đóng để lập kế hoạch.';
  if (process.env.EOD_PLAYBOOK_V12 !== '0' && process.env.EOD_FORECAST_DISABLED !== '1') {
    const {readHistory,makePlan}=require('./eod/playbookV12');
    const history = session.fixture ? [] : readHistory()[session.chartCode] || [];
    const plan=makePlan(session,history,computeTrendIndicators);
    if (captureArtifact && plan.forecastId) captureArtifact({...plan,sessionDate:session.sessionDate});
    return require('./eod/renderPlaybook').renderPlaybook(session,plan);
  }
  const nextDate = addTradingDays(session.close.date, 1).split('-').reverse().join('/');
  const intro = [`🌙 <b>KẾ HOẠCH PHIÊN ${nextDate} · 19h50</b>`, formatClosingData(session)];
  const close = session.close.close;
  if (process.env.EOD_FORECAST_DISABLED === '1' || ['MISSING','CONFLICT'].includes(session.status) || !Number.isFinite(close) || session.stale) {
    return [...intro, '<b>Chờ dữ liệu đóng cửa của hợp đồng dùng cho phiên tới.</b>'].join('\n');
  }
  const { flow, bars } = session;
  const { high, low, open, volume } = session.close;
  const indicators = computeTrendIndicators(bars);
  const { ma20, ma50, ma200, rsi, macdGap, previousMacdGap } = indicators;
  const levels = buildPriceLevels(bars, close);
  const view = assessDirection(close, indicators);
  const dayChange = close - bars.at(-2)?.close;
  const headline = view.direction === 'DOWN' && dayChange > 0 ? 'Nhịp hồi trong xu hướng giảm' :
    view.direction === 'UP' && dayChange < 0 ? 'Nhịp lùi trong xu hướng tăng' : view.label;
  const lines = [...intro, '', `🎯 <b>Bối cảnh kỹ thuật · ${headline}</b>`];
  const prior = bars.slice(-6, -1);
  const volRatio = prior.length === 5 && prior.every(b => b.volume > 0)
    ? volume / (prior.reduce((total, b) => total + b.volume, 0) / 5) : null;
  if (high > low && open >= low && open <= high) {
    const rank = (close - low) / (high - low);
    lines.push(`🕯 Thân nến ${signed(close-open,1)}đ · ${rank >= 0.7 ? 'chốt gần đỉnh' : rank <= 0.3 ? 'chốt gần đáy' : 'chốt giữa biên'}.`);
  }
  if (Number.isFinite(volRatio)) lines.push(`Khối lượng gấp ${number(volRatio,2)} lần bình quân 5 nến trước.`);
  lines.push(`Khối ngoại <b>${signed(flow?.net)} HĐ</b>  ·  OI <b>${number(flow?.openInterest)} HĐ</b>`,
    '', '📈 <b>Xu hướng &amp; động lượng</b>', reportTable([
      ['MA20', 'MA50', 'MA200'],
      [number(ma20,1), number(ma50,1), number(ma200,1)],
    ]));
  const gap = macdGap;
  const move = Number.isFinite(previousMacdGap) && Number.isFinite(gap) && gap !== previousMacdGap
    ? (gap > previousMacdGap ? ', đang cải thiện' : ', đang yếu đi') : '';
  lines.push(`Sức mạnh giá (RSI): <b>${number(rsi,1)}</b>`,
    `Động lượng (MACD): ${!Number.isFinite(gap) ? 'thiếu dữ liệu' : gap < 0 ? 'dưới tín hiệu' : gap > 0 ? 'trên tín hiệu' : 'ngang tín hiệu'}${move}.`);
  const artifact = require('./eod/forecast').forecastArtifact(session,indicators,levels,view);
  if (captureArtifact) captureArtifact(artifact);
  const { atr, adx, trap } = artifact.features;
  lines.push(`Biến động bình quân 14 nến: ${number(atr,1)}đ · Sức xu hướng (ADX): ${number(adx,1)}`);
  if (trap) lines.push(`⚠️ Phiên chốt: ${trap.toLowerCase()}.`);
  if (levels) lines.push('', '📍 <b>Mốc tham chiếu từ nến ngày</b>', reportTable([
    ['Vùng','Gần','Kế tiếp'],
    ['Kháng cự', number(levels.resistance?.price,1), number(levels.nextResistance?.price,1)],
    ['Hỗ trợ', number(levels.support?.price,1), number(levels.nextSupport?.price,1)],
  ]));
  for (const [tf,frame] of Object.entries(session.frames || {})) lines.push(
    `${tf} · ${frame.count} nến · ADX ${number(frame.adx,1)} · Giá bình quân theo khối lượng (xấp xỉ) ${number(frame.vwapApprox,1)}`);
  if (levels?.fib.length) lines.push(`Fibonacci · nhịp ${levels.fib[0].start} → ${levels.fib[0].end}`,
    ...levels.fib.filter((_,i)=>i>0 && i<4).map(f=>`${f.label}: ${number(f.price,1)}`));
  lines.push('', '🧭 <b>Phiên tới · Chưa đủ lợi thế để chọn hướng</b>',
    'Mở cửa và 30–60 phút đầu: chưa có mô hình đường giá đã kiểm định.',
    'Cuối phiên: các chỉ báo trên chỉ mô tả xu hướng của chuỗi giá.',
    'Quản trị rủi ro: chỉ theo dõi. Chưa xác minh chi phí và hiệu quả sau phí.');
  if (artifact.path.invalidation != null) lines.push(
    `Hủy góc nhìn ${view.direction === 'DOWN' ? 'giảm' : 'tăng'} nếu nến 15 phút đóng ${view.direction === 'DOWN' ? 'trên' : 'dưới'} ${number(artifact.path.invalidation,1)} rồi giữ được mốc khi thử lại.`);
  lines.push(`<i>Theo dõi thử nghiệm · ${artifact.forecastId}</i>`);
  const note = historyNote(bars);
  if (note) lines.push('', note);
  return lines.join('\n');
}

async function buildEveningPlanNotification(onArtifact) {
  const session = await loadClosingSession();
  if (session?.status === 'PROVISIONAL' && process.env.EOD_PLAYBOOK_V12 !== '0') {
    await require('./eod/refreshPlaybook').refresh(session.sessionDate);
  }
  const storeRoot = process.env.EOD_STORE_DIR || require('node:path').resolve(__dirname,'../../data/eod-v11');
  return formatTechnicalPlan(session, artifact => {
    const store = require('./eod/snapshotStore').snapshotStore(require('node:path').join(storeRoot,'forecasts',artifact.forecastId));
    store.commit(session.sessionDate,artifact);
    if(onArtifact) onArtifact(session,artifact);
  });
}

async function runEveningPlanJob() {
  try {
    let mapInfo;
    const msg=await buildEveningPlanNotification((s,p)=>{if(p.zones)mapInfo={s,p};});
    return await require('./eod/delivery').scheduledDelivery('1950',msg,async body=>{
      if(!await sendDerivativesMessage(body))return false;
      if(mapInfo){
        const {priceMap,sendMap}=require('./eod/priceMap');
        const {config}=require('../config');
        await sendMap(priceMap(mapInfo.s,mapInfo.p),'Bản đồ phiên '+mapInfo.s.nextSessionDate+' · '+mapInfo.p.forecastId,config.telegram.chatIdDerivatives||'-1004377440384');
      }
      return true;
    });
  } catch (error) {
    console.error('[Evening Plan]', error.message);
    return false;
  }
}

module.exports = { buildEveningPlanNotification, runEveningPlanJob, computeTrendIndicators, buildPriceLevels, assessDirection, formatTechnicalPlan };
