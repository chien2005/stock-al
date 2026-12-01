"""Collect historical EOD from the public derivatives results date selector."""
import argparse,datetime as dt,gzip,hashlib,html,json,pathlib,re,time,urllib.request,urllib.parse
from concurrent.futures import ThreadPoolExecutor
root=pathlib.Path(__file__).resolve().parents[1]/'data/eod-v12'
url='https://hnx.vn/ModulePhaiSinh/KetQuaGiaoDichV2/ListSearch_Datas'
def read_day(date):
    dest=root/'hnx'/(date.isoformat()+'.json')
    cached=json.loads(dest.read_text()) if dest.exists() else None
    if cached and cached.get("parser")==2: return
    params=dict(p_date=date.strftime('%d/%m/%Y'),p_keysearch='-1|0|',p_orderby='',p_ordertype='',p_currentpage=1,p_type_sanpham='HDTLCSCP',p_record_on_page=50)
    try:
        req=urllib.request.Request(url,data=urllib.parse.urlencode(params).encode(),headers={'User-Agent':'Mozilla/5.0','X-Requested-With':'XMLHttpRequest'})
        if cached: b=gzip.decompress((root/'raw'/(cached['sha256']+'.gz')).read_bytes())
        else:
            with urllib.request.urlopen(req,timeout=10) as response: b=response.read()
        h=hashlib.sha256(b).hexdigest()
        (root/'raw'/(h+'.gz')).write_bytes(gzip.compress(b))
        page=json.loads(b)['Content']; rows=[]
        for tr in re.findall(r'<tr\b[^>]*>(.*?)</tr>',page,re.S|re.I):
            cells=[html.unescape(re.sub('<.*?>','',c)).strip() for c in re.findall(r'<td\b[^>]*>(.*?)</td>',tr,re.S|re.I)]
            if cells and not cells[0]: cells=cells[1:]
            if len(cells)<23 or cells[1:3]!=['VN30','F']: continue
            val=lambda i:float(cells[i].replace('.','').replace(',','.'))
            try: rows.append(dict(isin=cells[0],month=cells[3],high=val(4),low=val(5),open=val(6),close=val(7),matched=int(val(10)+val(12)+val(14)),volume=int(val(18)),oi=int(val(20)),settlement=val(21)))
            except ValueError: continue
        dest.write_text(json.dumps(dict(parser=2,requestDate=str(date),source=url,params=params,sha256=h,rows=rows)))
    except Exception as e: print(date,type(e).__name__,flush=True)
    if not cached: time.sleep(.4)
if __name__=='__main__':
    ap=argparse.ArgumentParser(description=__doc__);ap.add_argument('--from',dest='begin',required=True);ap.add_argument('--to',required=True);a=ap.parse_args()
    (root/'hnx').mkdir(parents=True,exist_ok=True)
    start=dt.date.fromisoformat(a.begin);end=dt.date.fromisoformat(a.to)
    dates=[end-dt.timedelta(days=i) for i in range((end-start).days+1)]
    with ThreadPoolExecutor(2) as pool: list(pool.map(read_day,[d for d in dates if d.weekday()<5]))
