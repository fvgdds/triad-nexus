import test from 'node:test';
import assert from 'node:assert/strict';
import {collectScenarios} from '../src/server/orchestrator/repair-challenge.mjs';
import {campaign} from '../src/server/orchestrator/repair-differential.mjs';

const wrap=s=>'<TRIAD_SCENARIOS>'+s+'</TRIAD_SCENARIOS>';
test('独立推演按入口参数数目去重，保持跨角色来源与输入类型',()=>{
  const spec={arity:2,cases:[{agent:'A',args:[{v:1},[[2,4]]],expected:3}]};
  collectScenarios(spec,[
    {agent:'A',text:wrap('[[{"v":1},[[2,4]]],[null,["x"]]]')},
    {agent:'B',text:wrap('[[null,["x"]],[{"__proto__":" own "},["x"]]]')}
  ],'限额 10，合计 20，版本 2。');
  assert.deepEqual(spec.limits,[10,20,2]);
  const {scenarios,variants}=campaign(spec);
  assert.equal(scenarios,2);
  const extra=spec.scenarios.slice(1);
  assert.deepEqual(extra.map(p=>p.agent),['A','B']);
  assert.ok(Object.hasOwn(extra[1].args[0],'__proto__'));
  assert.equal(variants.length,new Set(variants.map(row=>JSON.stringify(row[1]))).size);
});
test('推演只收有限的 JSON 参数，禁止重复标签、缺参、未定义值、过深和超大输入',()=>{
  const take=text=>collectScenarios({arity:1},[{agent:'A',text}],'');
  for(const data of ['{}','[]','[[1,2]]','[[1e800]]','[["'+('x'.repeat(4000))+'"]]','['.repeat(27)+'1'+']'.repeat(27),'[[0],[1],[2],[3],[4]]','[NaN]','[function(){}]']){
    assert.throws(()=>take(wrap(data)),/独立推演|每席/);
  }
  assert.throws(()=>take(wrap('[[1]]')+wrap('[[2]]')),/独立推演/);
});
test('同一组短输入仅改变作者署名时检查集合一致',()=>{
  const A={agent:'A',args:[{v:1,items:[['x',2]]},[['x',1]]],expected:4};
  const B={agent:'B',args:[{v:1,items:[['y',1]]},[['y',3]]],expected:0};
  const key=cases=>campaign({cases,limits:[10]}).variants.map(v=>JSON.stringify(v[1])).sort();
  assert.deepEqual(key([A,B]),key([A,{...B,agent:'A'}]));
});


test('多人合并不得丢弃原来每一席的场景、字段变化和跨步反例',()=>{
  const authors=['A','B','C'];
  const data=(agent,i)=>({agent,args:[{v:1,data:[[agent,'name',i,'v'],[agent,'id',1,'ok']]},[[agent,'name',i,0],[agent,'id',i,1]]],expected:i});
  const cases=authors.flatMap(agent=>[data(agent,2),data(agent,5)]);
  const scenarios=authors.flatMap(agent=>[6,7,8,9].map(i=>data(agent,i)));
  const options={cases,scenarios,limits:[10]};
  const group=campaign(options);
  const inputs=out=>new Set(out.variants.map(row=>JSON.stringify(row[1])));
  const all=inputs(group);
  assert.equal(all.size,group.variants.length);
  assert.ok(group.restored>0 && group.cross>0 && group.identity>0);
  const perSeat=[];
  for(const agent of authors){
    const mine=r=>r.agent===agent;
    const one=campaign({...options,cases:cases.filter(mine),scenarios:scenarios.filter(mine)});
    perSeat.push(inputs(one));
    assert.ok(inputs(one).isSubsetOf(all));
    assert.equal(one.cross,0);
  }
  for(const [,args] of group.variants.filter(row=>row[0].startsWith('跨席')))
    assert.ok(!perSeat.some(s=>s.has(JSON.stringify(args))));
});
test('任意两列的分隔符歧义与逐字段类型均采用输入副本生成',()=>{
  const cases=[{args:[{list:[['east','zone',90,'gold']]},[]],agent:'A',expected:[]}];
  const before=structuredClone(cases);
  const {variants}=campaign({cases});
  assert.ok(variants.some(([,args])=>args[0]?.list?.[0]?.[3]===false));
  assert.ok(variants.some(([tag,args])=>tag==='多字段拼接歧义' && args[0].list[0][0]==='east|' && args[0].list[1][1]==='|zone'));
  assert.deepEqual(cases,before);
});

import {repairFormat} from '../src/server/orchestrator/repair-format.mjs';

test('仅恢复唯一的一处结构符，原始标量与转义字符串原样保留',()=>{
  const spec={helperFile:'double.cjs',fn:'double',arity:1,differential:true};
  const examples=[{fn:'double',args:['\n]}],"2'],expected:null},{fn:'double',args:[-5],expected:-10}];
  const block=body=>'<TRIAD_PROBES>'+body+'</TRIAD_PROBES>';
  const body=JSON.stringify(examples);
  for(const bad of [body+',',body.slice(0,-1),body.replace('},{','}{'),body.replace('},{','},,{')]){
    const fixed=repairFormat(block(bad),spec);
    assert.deepEqual(fixed?.probes,examples,bad);
    assert.notEqual(fixed.audit.original,fixed.audit.normalized);
  }
  for(const bad of [body,body.replace('[-5]','[-5]]'),body.replace('-10','error'),body.replace('-10','-1 0'),body.slice(0,-2),body.replace('},{','} 2 {')])
    assert.equal(repairFormat(block(bad),spec),undefined);
  assert.equal(repairFormat(block(body+',')+block(body),spec),undefined);
  assert.equal(repairFormat(block(body+','),{...spec,helperFile:undefined}),undefined);
});
test('同一字符串可解释成多种有效嵌套时拒绝猜测',()=>{
  const spec={helperFile:'a.cjs',fn:'x',arity:1,differential:true};
  // Both {"v":[[1],2]} and {"v":[[1,2]]} are possible.
  const raw='<TRIAD_PROBES>[{"fn":"x","args":[0],"expected":{"v":[[1,2]}' +
    '},{"fn":"x","args":[1],"expected":0}]</TRIAD_PROBES>';
  assert.equal(repairFormat(raw,spec),undefined);
});
test('同步数字探测在两个参数间保持数值约束',()=>{
  const {variants}=campaign({cases:[{agent:'A',args:[{rows:[['K',13]]},[['save','K',13]]],expected:true}],limits:[1000]});
  assert.ok(variants.some(([why,[a,b]])=>why==='同步数值临界点'&&a.rows[0][1]===999&&b[0][2]===999));
});

import {interactionPool,chooseNeighbors} from '../src/server/orchestrator/repair-neighbors.mjs';
import {selectInteractions} from '../src/server/orchestrator/repair-recount.mjs';
import {regressionTests} from '../src/server/orchestrator/repair-proof.mjs';
import os from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';

test('关联输入按场景轮转，保留原件，不重复、不超过检查预算',()=>{
  const items=Array.from({length:12},(_,i)=>({agent:i%2?'A':'B',
    args:[[['T'+i,1,8,2]],[{id:'a',n:i,m:3,list:['A','B']},{id:'b',n:i+1,m:7,list:['C']}]]}));
  const original=structuredClone(items),pool=interactionPool(items);
  assert.deepEqual(items,original);
  assert.equal(pool.length,480);
  assert.equal(new Set(pool.map(row=>JSON.stringify(row[1]))).size,pool.length);
  assert.deepEqual(pool,interactionPool(items));
  const picks=chooseNeighbors(pool,(...args)=>args);
  assert.equal(picks.length,48);
  assert.equal(new Set(picks).size,picks.length);
  assert.ok(pool.some(([name])=>name==='同一记录拆分与留空'));
  assert.ok(pool.some(([name])=>name==='同条件倒序'));
  assert.deepEqual(chooseNeighbors(pool,()=>null),[]);
  assert.deepEqual(chooseNeighbors(pool,()=>{throw Error('out of contract')}),[]);
  assert.equal(chooseNeighbors(pool,()=>0).length,1);
});
test('只用独立参考函数选例，主创程序即使加载报错也不影响筛选，最终测试绑定选例',async t=>{
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'triad-choice-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:2}));
  const write=(name,s)=>fs.writeFile(path.join(root,name),s);
  const added='function triadReference(a){return Array.isArray(a)?a:null}';
  const original={tests:"require('node:test')('sanity',()=>{});"};
  const spec={moduleFile:'f.cjs',helperFile:'a.cjs',testFile:'f.test.cjs',fn:'f',
    command:'node --test f.test.cjs',differential:true,
    cases:[{agent:'B',args:[[]],expected:[]}],
    scenarios:[{agent:'A',args:[[['A',0,6,3],['B',2,5,9]]]}]};
  const tests=regressionTests(spec,original,added);
  spec.diff=tests.diff;
  const repair={spec,original,added,tests};
  const files=[spec.helperFile,spec.moduleFile,spec.testFile];
  await write(spec.helperFile,'module.exports={};');
  await write(spec.moduleFile,'throw Error("must not load");');
  await write(spec.testFile,tests.suite);
  const exec=promisify(execFile);
  const ctx={root,task:{files},signal:t.signal,replay:async (cwd,command,signal,tag)=>{
    assert.equal(command,spec.command);
    const {stdout}=await exec(process.execPath,['--permission','--allow-fs-read=.','--test','--test-isolation=none','--test-name-pattern=^'+tag+'$',spec.testFile],
      {cwd,signal,env:{SystemRoot:process.env.SystemRoot,NO_COLOR:'1'},windowsHide:true});
    return {status:'passed',output:stdout.slice(-400)};
  }};
  await selectInteractions(ctx,repair);
  assert.ok(spec.selection.length>0);
  assert.ok(spec.diff.neighbors>0);
  assert.ok(spec.diff.orders>0);
  assert.equal(spec.diff.count,tests.diff.count+spec.diff.neighbors+2*spec.diff.orders);
  assert.equal(await fs.readFile(path.join(root,spec.testFile),'utf8'),regressionTests(spec,original,added).suite);
  await write(spec.moduleFile,'exports.f=a=>Array.isArray(a)?a:null;');
  const {stdout}=await exec(process.execPath,['--permission','--allow-fs-read=.','--test','--test-isolation=none',spec.testFile],
      {cwd:root,signal:t.signal,env:{SystemRoot:process.env.SystemRoot,NO_COLOR:'1'},windowsHide:true});
  assert.ok(stdout.includes(spec.diff.label));
});

import {sequenceDeck,chooseSequences} from '../src/server/orchestrator/repair-sequences.mjs';
import {isDeepStrictEqual} from 'node:util';

test('交换两个作者的步骤 · 不修改任何实参，只收两种顺序都有效且返回值不同的组合',()=>{
  const all=[
    {agent:'A',args:[{n:4},[['add',2],['set',7]]]},
    {agent:'B',args:[{n:6},[['mul',3]]]}
  ];
  const old=structuredClone(all);
  const pool=sequenceDeck(all);
  const solve=({n},ops)=>ops.reduce((value,[op,v])=>op==='add'?value+v:op==='set'?v:value*v,n);
  const ids=chooseSequences(pool,solve,isDeepStrictEqual);
  assert.ok(ids.some(i=>pool[i][0].startsWith('跨席')));
  for(const i of ids){
    const [,a,b]=pool[i];
    assert.deepEqual(a[0],b[0]);
    assert.deepEqual(a[1].toSorted(),b[1].toSorted());
    assert.notEqual(solve(...a),solve(...b));
  }
  for(const judge of [()=>null,()=>undefined,()=>({x:4}),()=>{throw Error('bad');}])
    assert.deepEqual(chooseSequences(pool,judge,isDeepStrictEqual),[]);
  assert.deepEqual(all,old);
  assert.ok(sequenceDeck(all.map(x=>({...x,agent:'solo'}))).every(r=>!r[0].startsWith('跨席')));
});

test('顺序对照 · 重复、单侧重复和已覆盖输入不影响已有检查，同一输入只测一次',()=>{
  const cases=[{args:[1,[['x',1]]],agent:'A',expected:2}];
  const opts={cases,scenarios:[]};
  const a=[3,[['plus',4],['times',2]]],b=[3,[['times',2],['plus',4]]];
  const pair=['跨席顺序对照',a,b];
  const before=campaign(opts);
  const after=campaign({...opts,orders:[pair,pair,['同席顺序对照',a,b],['跨席顺序对照',cases[0].args,b]]});
  assert.equal(after.orders,1);
  assert.equal(after.crossOrders,1);
  assert.equal(after.cross,before.cross+2);
  assert.deepEqual(after.variants.slice(0,-2),before.variants);
  assert.deepEqual(after.variants.slice(-2).map(row=>row[1]),[a,b]);
});

test('顺序对照 · 交付测试在参考算法不再区分先后时必须报错',async t=>{
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'triad-orders-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:2}));
  const spec={fn:'f',moduleFile:'f.cjs',helperFile:'g.cjs',testFile:'f.test.cjs',differential:true,
    cases:[{args:[3],expected:4,agent:'A'}],orders:[['跨席顺序对照',[[[42],[9]]],[[[9],[42]]]]]};
  const tests=regressionTests(spec,{tests:''},'function triadReference(){return 4}');
  assert.equal(tests.diff.crossOrders,1);
  await fs.writeFile(path.join(root,spec.moduleFile),'exports.f=()=>4');
  await fs.writeFile(path.join(root,spec.testFile),tests.suite);
  await assert.rejects(promisify(execFile)(process.execPath,['--permission','--allow-fs-read=.','--test',
    '--test-isolation=none',spec.testFile],{cwd:root,windowsHide:true,env:{SystemRoot:process.env.SystemRoot}}),
    e=>e.code===1 && e.stdout.includes('前后顺序未改变结果'));
});

