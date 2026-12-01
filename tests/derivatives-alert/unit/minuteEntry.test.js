const test=require('node:test'),assert=require('node:assert/strict');
const {minuteEntry}=require('../../../src/derivatives/eod/minuteEntry');
const p={bias:1,initial:{hi:100},target:{lo:105},invalidation:{lo:95}};
const five=[[0,99,102,99,101,20]];
const bars=[[240,100,102,100,101,5],[300,101,101.5,99.9,101,6],[360,101,102,100.8,101.8,7],[420,101.8,102,101,102,2]];
test('1m confirmation is tradable only at the next minute after a closed 5m and a retest',()=>{
  assert.equal(minuteEntry(bars.slice(0,3),five,p),null);
  assert.equal(minuteEntry(bars,five,p),3);
});
test('a gap between minutes resets confirmation; an early target touch cancels setup',()=>{
  assert.equal(minuteEntry([...bars.slice(0,3),[3600,...bars[3].slice(1)]],five,p),null);
  assert.equal(minuteEntry([bars[0],[300,101,106,99.9,101,6],...bars.slice(2)],five,p),null);
});
