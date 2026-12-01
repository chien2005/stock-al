"""Probe public exchange search forms used by their published pages."""
import json, pathlib, urllib.request, urllib.parse, re, gzip, hashlib
from datetime import datetime,timezone
root=pathlib.Path(__file__).resolve().parents[1]/'data/eod-v12'
def request(name,url,params=None,as_json=False):
    data=None if params is None else urllib.parse.urlencode(params).encode()
    if as_json: data=json.dumps(params).encode()
    rec={'source':name,'url':url,'params':params,'receivedAt':datetime.now(timezone.utc).isoformat()}
    try:
        req=urllib.request.Request(url,data=data,headers={'User-Agent':'Mozilla/5.0','X-Requested-With':'XMLHttpRequest','Content-Type':'application/json' if as_json else 'application/x-www-form-urlencoded'})
        with urllib.request.urlopen(req,timeout=18) as r:
            b=r.read()
            h=hashlib.sha256(b).hexdigest()
            (root/'raw'/(h+'.gz')).write_bytes(gzip.compress(b))
            rec.update(http=r.status,sha256=h,bytes=len(b))
            return rec,b
    except OSError as e:
        rec.update(error=str(e),http=getattr(e,'code',None))
        return rec,b''
rows=[]
r,b=request('HNX','https://hnx.vn/ModulePhaiSinh/KetQuaGiaoDichV2/ListSearch_Datas',
    dict(p_date='27/11/2026',p_keysearch='-1|0|',p_orderby='',p_ordertype='',p_currentpage=1,p_type_sanpham='HDTLCSCP',p_record_on_page=50))
rows.append(r)
r,b=request('VSDC','https://vsdc.vn/vi//tin-thi-truong-phai-sinh',{'SearchKey':'NVTVBT','CurrentPage':1},True)
rows.append(r)
r,b=request('HOSE','https://api.hsx.vn/l/api/v1/indicies/hoseindexinfo/homepage')
rows.append(r)
(root/'official.json').write_text(json.dumps(rows,indent=2))
print(rows)
