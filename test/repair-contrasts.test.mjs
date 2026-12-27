import {test} from 'node:test';
import assert from 'node:assert/strict';
import {contrastPool} from '../src/server/orchestrator/repair-contrasts.mjs';

const seed=(agent,name,base,width,choices)=>({agent,args:[
  [[base,0,width,1]],
  [{u:name,n:4,v:choices}],
]});
const left=seed('a','x','A',2,['A','B']);
const right=seed('b','y','K',5,['K','L']);

test('foreign identifiers and durations preserve local references',()=>{
  const rows=contrastPool([left,right]).filter(([label])=>label.startsWith('跨席'));
  const find=(why,want)=>assert.ok(rows.some(([label,args])=>
    label==='跨席'+why && JSON.stringify(args)===JSON.stringify(want)),why);
  const [base,[first]]=left.args;
  const second={...first,u:'y'};
  find('同条件逆序',[base,[second,first]]);
  find('同条件正序',[base,[first,second]]);
  find('宽窄选择',[base,[first,{...second,v:['A']}]]);
  find('交错选择',[base,[{...second,v:['B','A']},first]]);
  find('等值相接',[[...base,['A',2,7,1]],[first]]);
  find('等值交叠',[[...base,['A',1,7,1]],[first]]);
});

test('no cross credit for anything available to one author, even with reordered object keys',()=>{
  const swapped={agent:'b',args:[right.args[0],[{v:['K','L'],n:4,u:'y'}]]};
  const repeated=[left,{...right,agent:'a'},swapped];
  assert.ok(contrastPool(repeated).every(([why])=>!why.startsWith('跨席')));
  const solo=new Set([left,right].flatMap(s=>contrastPool([s]).map(([,args])=>JSON.stringify(args))));
  for(const [why,args] of contrastPool([left,right])){
    if(why.startsWith('跨席'))assert.ok(!solo.has(JSON.stringify(args)));
  }
});

test('reproducible standalone source, bounded UTF8, no original seed or shared references',async()=>{
  const {contrastPool:replay}=await import('data:text/javascript,'+encodeURIComponent('export '+contrastPool.toString()));
  const seeds=Array.from({length:12},(_,i)=>seed(i%2,'名'+i,'选'+i,i+2,['选'+i,'乙']));
  seeds.push({agent:1,args:[[['巨'.repeat(1050),0,2,1]]]});
  const first=replay(seeds)[0][1];
  seeds.push({agent:0,args:first});
  const original=structuredClone(seeds);
  const rows=contrastPool(seeds);
  assert.equal(rows.length,64);
  assert.deepEqual(replay(seeds),rows);
  const keys=new Set(seeds.map(s=>JSON.stringify(s.args)));
  for(const entry of rows){
    const encoded=JSON.stringify(entry);
    assert.ok(Buffer.byteLength(encoded)<=3072);
    assert.deepEqual(JSON.parse(encoded),entry);
    const key=JSON.stringify(entry[1]);
    assert.ok(!keys.has(key));
    keys.add(key);
  }
  const copy=structuredClone(rows.slice(1));
  rows[0][1][0][0][0]='mutated';
  assert.deepEqual(rows.slice(1),copy);
  assert.deepEqual(seeds,original);
});

test('nested arrays under arbitrary own keys, including signed zero',()=>{
  const args=JSON.parse('[{"__proto__":{"strange":[["t",-0,5]]}}]');
  const rows=contrastPool([{agent:'a',args}]);
  assert.ok(rows.length>0);
  const [,out]=rows.find(([label])=>label==='等值相接');
  assert.deepEqual(out[0].__proto__.strange,[['t',-0,5],['t',5,10]]);
  assert.equal(Object.hasOwn(out[0],'__proto__'),true);
  assert.equal(Object.hasOwn(Object.prototype,'strange'),false);
  assert.deepEqual(contrastPool([]),[]);
});

test('splicing an interval retains sibling rows and does not clone unique keys of wide records',()=>{
  const context=[{k:'once',a:0,b:2,c:4,d:7,p:['m','n']}];
  const source={agent:'u',args:[[['m',1,3,1],['n',0,2,1]],context]};
  const adjacent=contrastPool([source]).filter(([why])=>why==='等值相接');
  assert.ok(adjacent.length>0);
  for(const [,[entries,other]] of adjacent){
    assert.deepEqual(other,context);
    assert.deepEqual([...new Set(entries.map(r=>r[0]))],['m','n']);
  }
});
