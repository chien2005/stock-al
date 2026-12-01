const {number,signed,formatClosingData}=require('../closingSession');
const n=x=>number(x,1);
const zone=z=>!z?'chưa có vùng đủ gần':n(z.lo)+(z.hi-z.lo>=.1?'–'+n(z.hi):'');
function renderPlaybook(session,p) {
  const target=session.nextSessionDate?.split('-').reverse().join('/') || 'kế tiếp';
  const lines=[`🌙 <b>CHIẾN LƯỢC PHIÊN ${target} · 19h50</b>`];
  if(p.status==='BLOCKED')return [...lines,formatClosingData(session),'⚠️ '+p.reason+'. Tạm dừng lập bản đồ.'].join('\n');
  const c=session.close, h=p.heads, f=p.frames, flow=session.flow;
  const move=p.bias>0?'Nghiêng hồi tăng':p.bias<0?'Nghiêng giảm':'Ưu tiên đi trong biên';
  const state=x=>!Number.isFinite(x.ma20)?'thiếu nến':x.last>x.ma20?'trên MA20':x.last<x.ma20?'dưới MA20':'sát MA20';
  const prev=session.bars.at(-2)?.close;
  const vol5=session.bars.slice(-6,-1);
  const meanVol=vol5.length===5 && vol5.every(b=>b.volume>0)?vol5.reduce((v,b)=>v+b.volume,0)/5:null;
  lines[0]='🌙 <b>CHIẾN LƯỢC PHIÊN TIẾP THEO — 19h50</b>';
  lines.push(`🗓 Chốt ${c.date.split('-').reverse().join('/')} → phiên ${target} · ${session.contractId}`,
    '━━━━━━━━━━━━━━━━━━', '', '📊 <b>KẾT PHIÊN</b>',
    `F1M <b>${n(c.close)}</b> (${signed(c.close-prev,1)}đ | ${signed(prev>0?(c.close/prev-1)*100:null,2)}%)`,
    `VN30 ${n(session.vn30?.close)} · Chênh lệch ${signed(c.close-session.vn30?.close,1)}đ`,
    '', `🕯 <b>NẾN NGÀY</b> · ${c.close>c.open?'🟢 Nến tăng':c.close<c.open?'🔴 Nến giảm':'Giá mở và đóng bằng nhau'}`,
    `Biên ${n(c.high-c.low)}đ · Thân ${n(Math.abs(c.close-c.open))}đ · Râu trên ${n(c.high-Math.max(c.open,c.close))}đ · Râu dưới ${n(Math.min(c.open,c.close)-c.low)}đ`,
    `Khớp ${number(c.volume)} HĐ${meanVol?' · gấp '+n(c.volume/meanVol)+' lần bình quân 5 phiên trước':''}.`);
  for(const [label,arr,title] of [['S',p.zones.lower,'🟩 HỖ TRỢ'],['R',p.zones.upper,'🟥 KHÁNG CỰ']]) {
    lines.push('',`<b>${title}</b>`);
    if(!arr.length)lines.push('Chưa có vùng đủ gần.');
    arr.forEach((z,i)=>lines.push(`• ${label}${i+1}  <b>${zone(z)}</b> · cách ${n(Math.abs((label==='R'?z.lo:z.hi)-c.close))}đ · ${z.sources.slice(0,2).join(' + ')}`));
  }
  const confluence=[...p.zones.lower,...p.zones.upper].filter(z=>z.sources.length>1).slice(0,3);
  if(confluence.length)lines.push('', '⭐ <b>VÙNG HỘI TỤ</b>',...confluence.map(z=>`• ${zone(z)} · ${z.sources.join(' + ')}`));
  const oiMismatch=Number.isFinite(p.sourceOI)&&Number.isFinite(flow?.openInterest)&&p.sourceOI!==flow.openInterest;
  lines.push('', '🔥 <b>DÒNG TIỀN &amp; VỊ THẾ</b>',
    `Ngoại mua ${number(flow?.buy)} / bán ${number(flow?.sell)} · ròng <b>${signed(flow?.net)} HĐ</b> · Tự doanh ${Number.isFinite(session.proprietary?.buy)&&Number.isFinite(session.proprietary?.sell)?signed(session.proprietary.buy-session.proprietary.sell)+' HĐ':'chưa xác minh'}.`,
    oiMismatch?`OI khác nguồn: VPS ${number(flow.openInterest)} / HNX ${number(p.sourceOI)} HĐ. Loại khỏi nhận định hướng.`:`Hợp đồng còn mở (OI): ${number(flow?.openInterest)} HĐ.`,
    ...(oiMismatch && p.previousOI===flow.openInterest ? ['Số VPS trùng OI của HNX phiên trước.'] : []),
    '', `🎯 <b>DỰ BÁO PHIÊN TỚI · ${move}</b>`,
    p.nBars?`15p: ${state(f['15'])}, RSI ${n(f['15'].rsi)} · 5p: ${state(f['5'])}, RSI ${n(f['5'].rsi)}.`:'Thiếu chuỗi phút cùng mã. Hướng tham khảo chỉ dựa trên thân nến ngày.',
    `Trung vị lịch sử: chênh mở cửa ${signed(h.open.median,1)}đ · 09h30 ${signed(h.early30.median,1)}đ · 10h00 ${signed(h.early60.median,1)}đ (hai mốc sau so với mở cửa).`,
    p.initial?`Vùng kiểm định trước theo quy tắc: <b>${zone(p.initial)}</b>.`:'Chờ giá thử biên đã xác định.',
    ...(p.counterEvidence ? ['Rủi ro đối nghịch: '+p.counterEvidence] : []),
    '', '━━━━━━━━━━━━━━━━━━', '🧭 <b>CHIẾN LƯỢC TẠI BÀN GIAO DỊCH</b>',
    `• <b>Bối cảnh:</b> giá ngày ${state(p.daily)}, RSI ${n(p.daily.rsi)}. Biên thường gặp ${n(h.range.q25)}–${n(h.range.q75)}đ (${h.range.n} phiên tham chiếu).`,
    ...(p.minuteTape?[`• <b>Nhịp cuối:</b> 15 phút trước ATC ${signed(p.minuteTape.change,1)}đ. Chốt liên tục ${n(p.minuteTape.last)}, ATC ${n(c.close)}. RSI 1p ${n(f['1'].rsi)}.`]:[]),
    '• <b>ATO:</b> quan sát giá mở so với hai vùng gần nhất.');
  if(p.initial && p.target) {
    const up=p.bias>0, edge=n(up?p.initial.hi:p.initial.lo);
    lines.push(`<b>Vùng chờ:</b> ${zone(p.initial)}. Sau ATO, chờ nến 5p đóng ${up?'trên':'dưới'} ${edge}.`,
      `<b>Điểm quan sát trên 1p:</b> chờ giá quay về chạm ${edge}. Nến kiểm tra phải đóng lại ${up?'trên':'dưới'} mốc; nến 1p liền sau phải đóng ${up?'cao hơn đỉnh':'thấp hơn đáy'} nến kiểm tra. Chỉ khi đó mới đánh dấu điểm theo dõi ở phút kế tiếp.`,
      `<b>Mục tiêu:</b> ${zone(p.target)}. Nếu giá chạm mục tiêu trước xác nhận, bỏ lượt. Qua nghỉ trưa hoặc đứt chuỗi phút phải chờ xác nhận 5p mới.`);
  } else lines.push('Chờ phản ứng tại vùng gần. Chưa đủ mốc để xác lập mục tiêu kế tiếp.');
  if(p.invalidation)lines.push(`Hủy hướng ưu tiên nếu nến 15p đóng ${p.bias>0?'dưới':'trên'} ${n(p.bias>0?p.invalidation.lo:p.invalidation.hi)}.`);
  lines.push('Nếu mở cửa vượt mục tiêu, bỏ điểm chờ cũ. Chưa xác minh chi phí khứ hồi nên chỉ theo dõi.',
    `<i>Kế hoạch thử nghiệm · dữ liệu ${session.status==='VERIFIED'?'đã đối soát':'sơ bộ'} · V12 · ${p.forecastId} · ${session.snapshotId}</i>`);
  return lines.join('\n');
}
module.exports={renderPlaybook};
