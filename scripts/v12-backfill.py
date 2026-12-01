"""Read-only VN30F historical backfill. Responses are content addressed."""
import argparse, datetime as dt, gzip, hashlib, json, pathlib, time, urllib.parse, urllib.request, urllib.error
from concurrent.futures import ThreadPoolExecutor
VN=dt.timezone(dt.timedelta(hours=7))
BASE=pathlib.Path(__file__).resolve().parents[1]/'data'/'eod-v12'
VPS='https://histdatafeed.vps.com.vn/tradingview/history'
VND='https://dchart-api.vndirect.com.vn/dchart/history'
DNSE='https://services.entrade.com.vn/chart-api/v2/ohlcs/derivative'
MAP='https://bgapidatafeed.vps.com.vn/pslistmap'
def fetch(url):
    cached=BASE/'requests'/(hashlib.sha256(url.encode()).hexdigest()+'.json')
    if cached.exists():
        meta=json.loads(cached.read_text())
        return meta,gzip.decompress((BASE/'raw'/(meta['sha256']+'.gz')).read_bytes())
    meta={'url':url,'retrievedAt':dt.datetime.now(dt.timezone.utc).isoformat()}
    for attempt in range(2):
        try:
            with urllib.request.urlopen(urllib.request.Request(url,headers={'User-Agent':'Mozilla/5.0','Accept':'*/*'}),timeout=15) as r:
                body=r.read()
                meta.update(http=r.status,sha256=hashlib.sha256(body).hexdigest(),bytes=len(body))
                (BASE/'raw'/(meta['sha256']+'.gz')).write_bytes(gzip.compress(body))
                cached.write_text(json.dumps(meta))
                return meta,body
        except (OSError,TimeoutError) as e:
            meta.update(error=str(e)[:200],http=getattr(e,'code',None))
            if getattr(e,'code',None) in (400,401,403,404,429): break
            time.sleep(1+attempt)
    return meta,b''
def stamp(date):
    return int(dt.datetime.fromisoformat(str(date)).replace(tzinfo=VN).timestamp())
def chart(symbol,tf,begin,end,endpoint=VPS):
    url=endpoint+'?'+urllib.parse.urlencode(dict(symbol=symbol,resolution=tf,**{'from':begin,'to':end}))
    meta,body=fetch(url)
    try: data=json.loads(body)
    except ValueError: data={}
    rows=[]
    if isinstance(data,dict) and all(isinstance(data.get(k),list) for k in 'tohlcv') and len({len(data[k]) for k in 'tohlcv'})==1:
        rows=sorted(zip(*(data[k] for k in 'tohlcv')))
    meta=dict(meta,symbol=symbol,tf=tf,returned=len(rows))
    rows=[b for b in rows if all(isinstance(x,(int,float)) for x in b) and begin<=b[0]<=end and
          0<b[3]<=min(b[1],b[4])<=max(b[1],b[4])<=b[2] and b[5]>=0]
    gaps=[b[0]-a[0] for a,b in zip(rows,rows[1:]) if 0<b[0]-a[0]<86400]
    seconds=int(tf)*60 if tf.isdigit() else 86400
    if seconds<86400 and (not gaps or sum(g==seconds for g in gaps)<len(gaps)*0.5): rows=[]
    if seconds==86400:
        groups={}
        for bar in rows: groups.setdefault(dt.datetime.fromtimestamp(bar[0],VN).date(),set()).add(bar)
        meta['conflictingDates']=[str(d) for d,items in groups.items() if len(items)>1]
        rows=[next(iter(items)) for items in groups.values() if len(items)==1]
    meta.update(valid=len(rows),sample=rows[:1],last=rows[-1:] )
    return meta,rows
def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--from',dest='start',default='2024-01-01')
    p.add_argument('--to',default='2026-11-27')
    p.add_argument('--probe',action='store_true')
    a=p.parse_args()
    for folder in ('raw','requests','normalized'): (BASE/folder).mkdir(parents=True,exist_ok=True)
    begin,end=stamp(a.start),stamp(a.to)+86399
    mapping,body=fetch(MAP)
    try: mapped={r['CHART_CODE']:r['SYMBOL'] for r in json.loads(body) if r.get('CHART_CODE','').startswith('VN30F')}
    except (ValueError,KeyError): mapped={}
    manifest=[mapping]
    if a.probe:
        urls=['https://hnx.vn/phai-sinh/ket-qua-giao-dich.html','https://www.hsx.vn/','https://vsdc.vn/vi/tin-thi-truong-phai-sinh']
        with ThreadPoolExecutor(3) as pool: manifest.extend(m for m,_ in pool.map(fetch,urls))
        jobs=[(s,t,end-7*86400,end,VPS) for s in dict.fromkeys(['VN30F1M',*list(mapped.values())[:2]]) for t in ['1','5','15','60','D']]
        jobs.extend([('VN30F1M','1',end-7*86400,end,e) for e in (VND,DNSE)])
    else:
        jobs=[]
        for sym in dict.fromkeys(['VN30F1M','VN30F2M','VN30',*mapped.values()]):
            jobs.append((sym,'D',begin,end,VPS))
        for sym in dict.fromkeys(['VN30F1M','VN30F2M',*list(mapped.values())[:2]]):
            for left in range(begin,end,28*86400):
                jobs.append((sym,'1',left,min(end,left+28*86400-1),VPS))
        for tf in ('5','15','60'):
            for left in range(begin,end,90*86400):
                jobs.append(('VN30F1M',tf,left,min(end,left+90*86400-1),VPS))
    collected={}
    with ThreadPoolExecutor(3) as pool:
        for args,(m,rows) in zip(jobs,pool.map(lambda j:chart(*j),jobs)):
            manifest.append(m)
            key=args[:2]; collected.setdefault(key,{}).update({b[0]:b for b in rows})
    for key,bytime in collected.items():
        if not a.probe and bytime:
            dest=BASE/'normalized'/('-'.join(key)+'.json.gz')
            existing={b[0]:b for b in json.loads(gzip.decompress(dest.read_bytes()))} if dest.exists() else {}
            existing.update(bytime)
            temp=dest.with_suffix('.tmp')
            temp.write_bytes(gzip.compress(json.dumps(sorted(existing.values()),separators=(',',':')).encode(),mtime=0))
            temp.replace(dest)
        print(*key,len(bytime))
    (BASE/('manifest-'+a.start+'-'+a.to+('-probe' if a.probe else '')+'.json')).write_text(json.dumps(manifest))
    (BASE/('probe.json' if a.probe else 'manifest.json')).write_text(json.dumps({'from':a.start,'to':a.to,'mapping':mapped,'requests':manifest},indent=2))
if __name__=='__main__': main()
