import test from 'node:test';
import assert from 'node:assert/strict';
import {forkInputs} from '../src/server/orchestrator/repair-forks.mjs';
import {linkedInputs} from '../src/server/orchestrator/repair-differential.mjs';

const sample=(agent,id,x,verb)=>({agent,args:[
  {v:1,items:[[id,x],[id,3]]},[[[verb,id,x],['end',id,1]]]
]});

test('同一条数据拆成两条，分别测试逐条、同键及不同键限额和掩盖',()=>{
  const items=[sample('A','S',5,'open')];
  const forks=forkInputs(items,[2,1,16,16,0,1.5],linkedInputs(items));
  const records=forks.map(([,args])=>JSON.stringify(args[0].items));
  for(const pair of [
    [['S',5],['S',-1]], [['S',16],['S',1]], [['S',16],['S2',1]],
    [['S',15],['S',1]], [['S',17]]
  ])assert.ok(records.includes(JSON.stringify(pair)),JSON.stringify(pair));
  assert.ok(forks.some(([,args])=>Array.isArray(args[1][0]?.[0]?.[1])&&args[1][0][0][1][0]==='S'));
  assert.ok(forks.some(([,args])=>args[1][0]?.[1]===null&&args[1][1]?.[0]?.[0]==='open'));
  assert.ok(forks.some(([,args])=>args[0].items[1]?.[0]===' S '&&args[1][0]?.[0]?.[1]===' S '));
});

test('同形异源记录保留另一作者的动作，同时可对齐原有关联值',()=>{
  const a=sample('a','S',5,'open'), b=sample('b','K',3,'close');
  const combined=forkInputs([a,b]);
  const linked=combined.find(([label,[,seq]])=>label.startsWith('跨席')&&
    seq[0]?.[0]?.[0]==='open' && seq[0]?.[1]?.[0]==='close' && seq[0][1][1]==='S');
  assert.ok(linked);
  assert.deepEqual(linked[1][1][0][1],['close','S',3]);
  assert.ok(!forkInputs([a,{...b,agent:'a'}]).some(([label])=>label.startsWith('跨席')));
  assert.ok(!forkInputs([a,{...a,agent:'b'}]).some(([label])=>label.startsWith('跨席')));
  assert.ok(!forkInputs([a,{...b,agent:'a'},b]).some(([label])=>label.startsWith('跨席')));
});

test('无外部依赖可原样重放，输入、旧用例、返回样本相互隔离',async()=>{
  const seeds=Array.from({length:12},(_,i)=>sample(i%2?'A':'B','L'+i,i+4,'v'+i));
  const prefix=linkedInputs(seeds), excluded=[...prefix,...forkInputs(seeds,[90]).slice(0,4)];
  const before=structuredClone({seeds,excluded});
  const rebuilt=await import('data:text/javascript,'+encodeURIComponent('export '+forkInputs.toString()));
  const result=forkInputs(seeds,[90],excluded);
  assert.deepEqual(rebuilt.forkInputs(seeds,[90],excluded),result);
  assert.deepEqual(forkInputs(seeds,[90],excluded),result);
  assert.equal(result.length,120);
  const keys=new Set([...seeds.map(row=>JSON.stringify(row.args)),...excluded.map(row=>JSON.stringify(row[1]))]);
  for(const [label,args] of result) {
    const key=JSON.stringify(args);
    assert.ok(!keys.has(key));
    assert.ok(JSON.stringify([label,args]).length<=4608);
    keys.add(key);
    assert.deepEqual(JSON.parse(key),args);
  }
  const rest=structuredClone(result.slice(1));
  result[0][1][0].items[0][0]='changed';
  assert.deepEqual(result.slice(1),rest);
  assert.deepEqual({seeds,excluded},before);
});

test('JSON 自有特殊键、负零、过长字符串、空输入均受控',()=>{
  const args=JSON.parse('[{"__proto__":[{"constructor":"a","__proto__":3,"delta":-0}]},["a"]]');
  const before=structuredClone(args);
  const forks=forkInputs([{agent:'a',args}],[7]);
  assert.ok(forks.some(([,a])=>a[0].__proto__[1]?.__proto__===-1));
  assert.ok(forks.some(([,a])=>Object.is(a[0].__proto__[0]?.delta,-0)));
  assert.deepEqual(args,before);
  assert.deepEqual(forkInputs([{args:['L'.repeat(5000)]}]),[]);
  assert.deepEqual(forkInputs([]),[]);
});
