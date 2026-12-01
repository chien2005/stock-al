"""Validate vendor slot coverage, map the physical contract against HNX and build reusable bars."""
import csv,datetime as dt,gzip,json,hashlib,pathlib,collections,statistics
root=pathlib.Path(__file__).resolve().parents[1]/'data/eod-v12'
VN=dt.timezone(dt.timedelta(hours=7))
def read(sym,tf):
    path=root/'normalized'/(sym+'-'+tf+'.json.gz')
    return json.loads(gzip.decompress(path.read_bytes())) if path.exists() else []
def candle(rows):
    return [rows[0][0],rows[0][1],max(b[2] for b in rows),min(b[3] for b in rows),rows[-1][4],sum(b[5] for b in rows)]
def day(ts): return dt.datetime.fromtimestamp(ts,VN).date().isoformat()
def minute(ts): return (ts//60+420)%1440
def aggregate(rows,tf):
    buckets=collections.defaultdict(list)
    for row in rows:
        clock=minute(row[0])
        block=540 if 540<=clock<690 else 780 if 780<=clock<870 else None
        if block is not None: buckets[block+(clock-block)//tf*tf].append(row)
    return [candle(bs) for m,bs in sorted(buckets.items()) if len(bs)==tf and minute(bs[0][0])==m and minute(bs[-1][0])==m+tf-1]
def same(a,b):
    return all(abs(a[i]-b[i])<0.051 for i in (1,2,3,4)) and a[5]==b[5]
def main():
    coverage=[]; datasets={}
    for sym in ('VN30F1M','VN30F2M'):
        daily={day(r[0]):r for r in read(sym,'D')}
        minutes=collections.defaultdict(list)
        for b in read(sym,'1'): minutes[day(b[0])].append(b)
        records=[]
        for date,d in sorted(daily.items()):
            if dt.date.fromisoformat(date).weekday()>4: continue
            rows=minutes.get(date,[])
            hfile=root/'hnx'/(date+'.json')
            official=json.loads(hfile.read_text()).get('rows',[]) if hfile.exists() else []
            matches=[r for r in official if same(d,[0,r['open'],r['high'],r['low'],r['close'],r['matched']])]
            ref=matches[0] if len(matches)==1 else None
            slot={minute(b[0]):b for b in rows}
            continuous=set(range(540,690))|set(range(780,870))
            count=len(continuous.intersection(slot))
            valid=bool(rows and same(d,candle(rows)) and count>=236 and 885 in slot)
            frames={str(tf):aggregate(rows,tf) if valid else [] for tf in [5,15,60]}
            frames['1']=[r for r in rows if minute(r[0]) in continuous] if valid else []
            record={'date':date,'daily':d,'isin':ref['isin'] if ref else None,'oi':ref['oi'] if ref else None,
                    'officialCloses':{r['isin']:r['close'] for r in official},'quality':'RECONCILED' if ref else 'UNMAPPED','slots':count,'frames':frames,'valid':valid,
                    'early':{},'intraday':[]}
            if valid:
                for tf in [15,30,60]:
                    if all(m in slot for m in range(540,540+tf)):
                        record['early'][str(tf)]=slot[540+tf-1][4]-slot[540][1]
                record['intraday']=[[minute(b[0]),b[2],b[3],b[4]] for b in rows]
                record['vwap']=sum((b[2]+b[3]+b[4])*b[5]/3 for b in rows)/d[5] if d[5]>0 else None
            records.append(record)
            coverage.append([sym,date,record['isin'] or '',len(rows),count,int(valid),*[len(x) for x in frames.values()]])
        datasets[sym]=records
    with (root/'HISTORY_COVERAGE.csv').open('w',newline='') as f:
        writer=csv.writer(f);writer.writerow(['alias','date','isin','minuteRows','continuousSlots','ohlcvMatchAnd98pct','5m','15m','60m','1mContinuous']);writer.writerows(coverage)
    packed=json.dumps(datasets,separators=(',',':')).encode()
    temp=root/'history.tmp';temp.write_bytes(gzip.compress(packed,mtime=0));temp.replace(root/'history.json.gz')
    print('hash',hashlib.sha256(packed).hexdigest())
    for name,rows in datasets.items():
        print(name,'daily',len(rows),'minute reconciled',sum(r['valid'] and bool(r['isin']) for r in rows),'valid minute',sum(r['valid'] for r in rows))
if __name__=='__main__': main()
