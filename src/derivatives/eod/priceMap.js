const {Resvg}=require('@resvg/resvg-js');
const {number}=require('../closingSession');
const escape=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
function priceMap(s,p) {
  if(!p?.zones)return null;
  const rows=[];
  function add(z,label,color){ rows.push({value:z.lo===z.hi?number(z.lo,1):number(z.lo,1)+'–'+number(z.hi,1),label,color}); }
  p.zones.upper.map((z,i)=>({z,i})).reverse().forEach(({z,i})=>add(z,'Kháng cự '+(i+1),'#cb343a'));
  add({lo:s.close.close,hi:s.close.close},'Giá đóng cửa','#2469bd');
  p.zones.lower.forEach((z,i)=>add(z,'Hỗ trợ '+(i+1),'#16804d'));
  const h=145+rows.length*62;
  const txt=(x,y,v,size,color='#263748')=>`<text x="${x}" y="${y}" font-size="${size}" fill="${color}">${escape(v)}</text>`;
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="840" height="${h}" font-family="Arial,DejaVu Sans,sans-serif"><rect width="100%" height="100%" fill="#fff"/>`+
    txt(32,44,'BẢN ĐỒ GIÁ THỰC CHIẾN',31)+txt(32,80,s.contractId+'  ·  Phiên '+s.nextSessionDate,21)+
    rows.map((r,i)=>{const y=127+i*62;return txt(32,y,r.value,25,r.color)+`<line x1="278" y1="${y-8}" x2="570" y2="${y-8}" stroke="${r.color}" stroke-width="4"/>`+txt(590,y,r.label,24);}).join('')+
    txt(32,h-14,'Sơ đồ theo thứ tự giá · khoảng cách dòng không biểu thị số điểm',16)+'</svg>';
  return new Resvg(svg).render().asPng();
}
async function sendMap(buffer,caption,chatId) {
  const {config}=require('../../config');
  const form=new FormData();
  form.set('chat_id',String(chatId));form.set('caption',caption);
  form.set('photo',new Blob([buffer],{type:'image/png'}),'ban-do-gia.png');
  const res=await fetch('https://api.telegram.org/bot'+config.telegram.botToken+'/sendPhoto',{method:'POST',body:form,signal:AbortSignal.timeout(15000)});
  const data=await res.json();
  if(!data.ok)throw Error('Telegram photo error '+res.status);
  return data.result.message_id;
}
module.exports={priceMap,sendMap};
