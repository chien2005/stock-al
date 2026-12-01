const dataFetcher = require('./dataFetcher');
const { isTradingDay, addTradingDays } = require('../stock_hunter/core/calendar');

const dateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
const hourFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', hourCycle: 'h23',
});
const path = require('node:path');
const { snapshotStore } = require('./eod/snapshotStore');
const { reconcile } = require('./eod/reconciliation');

function previousClosingDate(now) {
  const cursor = new Date(dateFormat.format(now) + 'T12:00:00+07:00');
  if (Number(hourFormat.format(now)) < 15) cursor.setUTCDate(cursor.getUTCDate() - 1);
  while (!isTradingDay(dateFormat.format(cursor))) cursor.setUTCDate(cursor.getUTCDate() - 1);
  return dateFormat.format(cursor);
}

function readDailyBars(data, now = new Date()) {
  const localDay = dateFormat.format(now);
  const localHour = Number(hourFormat.format(now));
  const bars = new Map();
  for (const [i, ts] of (data?.t || []).entries()) {
    if (!Number.isFinite(ts) || ts <= 0 || ts > now.getTime() / 1000) continue;
    const date = dateFormat.format(new Date(ts * 1000));
    if (date > localDay || (date === localDay && localHour < 15) || !isTradingDay(date)) continue;
    const close = data.c?.[i];
    if (!Number.isFinite(close) || close <= 0) continue;
    const bar = { date, close, open: data.o?.[i], high: data.h?.[i], low: data.l?.[i], volume: data.v?.[i] };
    if (bar.high != null && (bar.high < close || bar.high < bar.open) ||
        bar.low != null && (bar.low <= 0 || bar.low > close || bar.low > bar.open) ||
        bar.volume != null && (!Number.isSafeInteger(bar.volume) || bar.volume < 0)) bar.invalid = true;
    const previous = bars.get(date);
    if (previous && JSON.stringify(previous) !== JSON.stringify(bar)) bar.invalid = true;
    bars.set(date, bar);
  }
  return [...bars.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function readForeignFlow(oi, bar, contract = 'f1m') {
  const snapshot = oi?.[contract + 'Data'];
  const raw = oi?.[contract + 'Realtime'];
  // VPS snapshots have no verified session timestamp. Require the mapped symbol,
  // closing price and cumulative volume to agree with the completed daily bar.
  if (!bar || !snapshot?.mappingVerified || !/^[A-Z0-9]+$/.test(snapshot.symbol || '') ||
      raw?.sym !== snapshot.symbol ||
      !Number.isFinite(snapshot.price) || Math.abs(snapshot.price - bar.close) > 0.05 ||
      !(bar.volume > 0) || snapshot.volume !== bar.volume) return null;
  if (['fBVol', 'fSVolume'].some(key => raw[key] == null || String(raw[key]).trim() === '')) return null;
  const buy = Number(raw.fBVol);
  const sell = Number(raw.fSVolume);
  if (![buy, sell].every(value => Number.isSafeInteger(value) && value >= 0)) return null;
  const delta = /^[-+]?\d+$/.test(String(raw.oichange ?? '').trim()) ? Number(raw.oichange) : null;
  return { buy, sell, net: buy - sell, symbol: snapshot.symbol, oiChange: Number.isSafeInteger(delta) ? delta : null,
    openInterest: Number.isSafeInteger(snapshot.oi) && snapshot.oi >= 0 ? snapshot.oi : null };
}

async function loadClosingSession(now = new Date()) {
  const expectedDate = previousClosingDate(now);
  const store = snapshotStore(process.env.EOD_STORE_DIR || path.resolve(__dirname,'../../data/eod-v11'));
  const unpack = record => ({ ...record.payload, snapshotId:record.snapshotId, revision:record.revision, receivedAt:record.receivedAt });
  const existing = store.read(expectedDate,1);
  if (existing) return unpack(existing);
  const [futures, cash, oi] = await Promise.all([
    dataFetcher.fetchOHLCV('VN30F1M', 'D', 420),
    dataFetcher.fetchOHLCV('VN30', 'D', 15),
    dataFetcher.fetchDerivativesOIData(),
  ]);
  const bars = readDailyBars(futures, now);
  const close = bars.at(-1);
  if (!close) return unpack(store.commit(expectedDate,{close:{date:expectedDate},bars:[],flow:null,chartCode:'VN30F1M',
    sessionDate:expectedDate,nextSessionDate:addTradingDays(expectedDate,1),status:'MISSING',stale:true}));
  const expiry = dataFetcher.isDerivativesExpiryDay(new Date(close.date + 'T00:00:00+07:00'), oi?.f1mMatureDate);
  const f1Flow = readForeignFlow(oi, close);
  const vn30 = readDailyBars(cash, now).find(bar => bar.date === close.date);
  const stale = close.date !== expectedDate;
  let session = { close, bars, vn30, flow: stale ? null : f1Flow, chartCode: 'VN30F1M', expiry, stale };
  if (expiry) {
    const nextBars = readDailyBars(await dataFetcher.fetchOHLCV('VN30F2M', 'D', 420), now)
      .filter(bar => bar.date <= close.date);
    const nextClose = nextBars.find(bar => bar.date === close.date);
    session = {
      close: nextClose || { date: close.date }, bars: nextBars, vn30,
      flow: stale ? null : readForeignFlow(oi, nextClose, 'f2m'), chartCode: 'VN30F2M', expiry, stale,
    };
  }
  const raw = oi?.[expiry ? 'f2mRealtime' : 'f1mRealtime'];
  const physical = oi?.[expiry ? 'f2mData' : 'f1mData'];
  const contractId = physical?.mappingVerified ? physical.symbol : null;
  const key = { date:expectedDate, contractId, scope:'CONTRACT' };
  const observations = [];
  if (!stale && !session.close.invalid) observations.push({ ...key, close:session.close.close, volume:session.close.volume, source:'daily-alias' });
  // VPS quote lacks a verified exchange timestamp. Preserve as evidence only.
  const quote = raw && { symbol:raw.sym, lastPrice:raw.lastPrice, lot:raw.lot,
    fBVol:raw.fBVol, fSVolume:raw.fSVolume, oi:raw.oi, oichange:raw.oichange, sourceAsOf:null };
  const archive = require('./eod/observations').archivedEvidence(process.env.EOD_OBSERVATIONS_DIR,key,now.getTime());
  if (archive) observations.push(...archive.observations);
  const reconciliation = reconcile(observations,key);
  const f = reconciliation.fields;
  if (archive?.observations.length && !stale) {
    if (Number.isSafeInteger(f.foreignBuy) && Number.isSafeInteger(f.foreignSell)) {
      if (session.flow && (session.flow.buy !== f.foreignBuy || session.flow.sell !== f.foreignSell ||
          (Number.isFinite(f.oi) && Number.isFinite(session.flow.openInterest) && session.flow.openInterest !== f.oi)))
        reconciliation.conflicts.push('quote vs dated archive');
      session.flow = {symbol:contractId,buy:f.foreignBuy,sell:f.foreignSell,net:f.foreignBuy-f.foreignSell,
        openInterest:f.oi,oiChange:f.providerOiDelta,dated:true};
    }
    session.proprietary = {buy:f.proprietaryBuy,sell:f.proprietarySell};
  }
  session = { ...session, sessionDate:expectedDate, nextSessionDate:addTradingDays(expectedDate,1),
    contractId, quote, observations, reconciliation, frames:archive?.frames || {}, archiveHash:archive?.rawHash ?? null,
    status:reconciliation.conflicts.length || session.bars.some(b => b.invalid) ? 'CONFLICT' : stale || !contractId || !session.close.close ? 'MISSING' : 'PROVISIONAL' };
  const previous = store.read(addTradingDays(expectedDate,-1));
  const priorFlow = previous?.payload?.flow;
  if (session.flow) {
    const providerDelta = session.flow.oiChange;
    const derived = priorFlow?.symbol === session.flow.symbol && Number.isFinite(priorFlow.openInterest) &&
      Number.isFinite(session.flow.openInterest) ? session.flow.openInterest-priorFlow.openInterest : null;
    session.flow = {...session.flow,providerDelta,oiChange:derived};
    if (derived !== null && providerDelta !== null && derived !== providerDelta) session.status = 'CONFLICT';
  }
  if (session.status !== 'PROVISIONAL') session.flow = null;
  const history = [];
  let date = expectedDate;
  for (let i=0;i<5;i++,date=addTradingDays(date,-1)) {
    const old = i === 0 ? session : store.read(date)?.payload;
    const same = old?.contractId === contractId && old?.status === 'PROVISIONAL' && !old.stale;
    const td = same ? old.proprietary : null;
    history.unshift({date,net:same ? old.flow?.net ?? null : null,
      proprietaryNet:Number.isSafeInteger(td?.buy) && Number.isSafeInteger(td?.sell) ? td.buy-td.sell : null,
      oi:same ? old.flow?.openInterest ?? null : null,delta:same ? old.flow?.oiChange ?? null : null,
      close:same ? old.close.close : null});
  }
  session.history = history;
  return unpack(store.commit(expectedDate,session,{receivedAt:now.toISOString()}));
}

const number = (n, digits = 0) => Number.isFinite(n)
  ? n.toLocaleString('vi-VN', { minimumFractionDigits: digits, maximumFractionDigits: digits }) : '—';
const signed = (n, digits = 0) => (n > 0 ? '+' : '') + number(n, digits);

function reportTable(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map(row => row[i].length)));
  const lines = rows.map(row => row.map((cell, i) =>
    i === 0 ? cell.padEnd(widths[i]) : cell.padStart(widths[i])).join('  ').trimEnd());
  return '<pre>' + lines.join('\n') + '</pre>';
}

function formatClosingData({ close, bars, chartCode, vn30, flow, expiry, snapshotId, status, contractId, nextSessionDate, receivedAt, fixture, reconciliation, observations }) {
  const date = close.date.split('-').reverse().join('/');
  const delta = close.close - bars.at(-2)?.close;
  if (['CONFLICT','MISSING'].includes(status)) return [
    `Phiên yêu cầu ${snapshotId?.slice(0,10) || date} · ${chartCode} · ${contractId || 'chưa rõ mã'}`,
    `⚠️ ${status === 'CONFLICT' ? 'Xung đột dữ liệu' : 'Thiếu dữ liệu đúng phiên'} · ${snapshotId || 'Preview'}`,
    ...(status === 'CONFLICT' ? (observations || []).filter(row=>Number.isFinite(row.close)).slice(0,3).map((row,i)=>
      `Bộ ${i+1} · Giá ${number(row.close,1)} · Ngoại ròng ${signed(Number.isFinite(row.foreignBuy) && Number.isFinite(row.foreignSell) ? row.foreignBuy-row.foreignSell : null)} HĐ`) : []),
  ].join('\n');
  return [
    `<i>${snapshotId || 'Preview'} · ${status || 'MISSING'}</i>`,
    fixture ? 'Nguồn: dữ liệu kiểm thử nội bộ.' : 'Nến ngày từ nguồn biểu đồ · bảng giá VPS sơ bộ, chưa xác minh giờ nguồn.',
    ...(receivedAt ? ['Thu thập: '+new Date(receivedAt).toLocaleString('vi-VN',{timeZone:'Asia/Ho_Chi_Minh'})] : []),
    `Hợp đồng ${contractId || 'chưa xác minh'} · Phiên tới ${nextSessionDate || '—'}`,
    `<i>${chartCode} · Chốt ${date}${expiry ? ' · kỳ hạn kế tiếp' : ''}</i>`,
    `<b>${number(close.close, 1)}</b> (${signed(delta, 1)}đ)  ·  VN30 ${number(vn30?.close, 2)}`,
    `Chênh lệch ${signed(close.close - vn30?.close, 1)}đ${flow ? '' : ' · Chưa đối chiếu được dòng tiền'}`,
  ].join('\n');
}

function historyNote(bars) {
  const recent = bars.slice(-6);
  const missing = [];
  for (let i = 1; i < recent.length; i++) {
    let date = addTradingDays(recent[i - 1].date, 1);
    while (date < recent[i].date) {
      missing.push(date.slice(8) + '/' + date.slice(5,7));
      date = addTradingDays(date, 1);
    }
  }
  return missing.length ? `<i>Thiếu nến ${missing.slice(0,3).join(', ')}${missing.length > 3 ? '…' : ''}. Chỉ dùng các phiên có số liệu.</i>` : '';
}

module.exports = { previousClosingDate, readDailyBars, readForeignFlow, loadClosingSession, formatClosingData, reportTable, historyNote, number, signed };
