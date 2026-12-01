// Earliest observable entry after a completed 5m breakout and two subsequent 1m closes.
function minuteEntry(minutes, five, plan) {
  if (!plan.bias || !plan.initial || !plan.target || !plan.invalidation) return null;
  const side=plan.bias, edge=side>0?plan.initial.hi:plan.initial.lo;
  const target=side>0?plan.target.lo:plan.target.hi;
  const closes=new Map(five.map(b=>[b[0]+240,b[4]]));
  let armed=false, retest=null, ready=false, previous=null;
  for(let i=0;i<minutes.length;i++) {
    const [ts,open,high,low,close]=minutes[i];
    if(previous!==null && ts!==previous+60) {armed=false;retest=null;ready=false;}
    previous=ts;
    if(ready) return side*(target-open)>0 && side*(open-edge)>0 ? i : null;
    if(side*((side>0?high:low)-target)>=0)return null;
    if(armed && retest!==null && side*(close-retest)>0)ready=true;
    retest=armed && low<=edge && high>=edge && side*(close-edge)>0 ? (side>0?high:low) : null;
    if(closes.has(ts)){
      armed=side*(closes.get(ts)-edge)>0;
      if(!armed){retest=null;ready=false;}
    }
  }
  return null;
}
module.exports={minuteEntry};
