import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {eventDomain,matrixSuite,pressureExamples,coverageReceipt,selectComplement} from '../src/server/orchestrator/repair-matrix.mjs';
import {appendReferenceTest,scratchPair} from '../src/server/orchestrator/repair-proof.mjs';
import {trackReceipt} from '../src/server/orchestrator/node-team.mjs';

const brief='状态完整可见，允许任意顺序和重复。事件全集为 ["on","set","off"]。长度 0 到 32。';
const spec={arity:1,fn:'light',moduleFile:'light.cjs',testFile:'light.test.cjs',matrix:true,
  preserveInput:true,peer:'agy',eventDomain:eventDomain({arity:1},brief),
  cases:[{agent:'agy',args:[['on']],expected:true},{agent:'codex',args:[['off']],expected:false}]};
const block="'use strict';\n{\n function triadReference(xs){return !!xs.length && xs.at(-1)!=='off';}\n}\n";
test('相邻事件 · 不猜输入范围，要求显式完整状态和唯一合法事件表',()=>{
  assert.deepEqual(spec.eventDomain,{events:['on','set','off'],depth:32});
  for(const text of [brief.replace('状态完整可见',''),brief.replace('允许任意顺序和重复',''),
      brief.replace('到 32','到 0'),brief.replace('"set"','"on"'),brief.replace('"set"','42'),
      brief.replace('"on"','bad'),brief+brief])assert.equal(eventDomain(spec,text),null);
  assert.equal(eventDomain({arity:2},brief),null);
  assert.throws(()=>matrixSuite({...spec,cases:spec.cases.slice(1)},block),/手算题/);
  assert.throws(()=>matrixSuite(spec,''),/缺少/);
});
async function check(source,s=spec){
  const suite=matrixSuite(s,block);
  const tests=appendReferenceTest(block,suite);
  return scratchPair(s,source,tests,async cwd=>{
    const env={...process.env};delete env.NODE_TEST_CONTEXT;
    const p=spawnSync(process.execPath,['--test','--test-reporter=tap',s.testFile],
      {env,cwd,encoding:'utf8',windowsHide:true,timeout:12000});
    if(p.error)throw p.error;
    return {status:p.status,output:p.stdout+p.stderr};
  });
}
const valid="exports.light=xs=>xs.reduce((v,event)=>event!=='off',false);";
test('相邻事件 · 块内裁判可用，正确实现给出可核对回执',async()=>{
  const r=await check(valid);
  assert.equal(r.status,0,r.output);
  assert.match(r.output,/TRIAD_REPLAY 2 25 27/);
});
test('相邻事件 · 两种打开方式到达同一状态，仍能抓到只在第二种后丢失关灯',async()=>{
  const r=await check("exports.light=xs=>xs.reduce((v,e,i)=>e!=='off'||xs[i-1]==='set',false);");
  assert.equal(r.status,1,r.output);
  assert.match(r.output,/状态分歧 .*set.*off/);
  assert.doesNotMatch(r.output,/TRIAD_REPLAY/);
});
test('相邻事件 · 深度一不得运行第二个事件',async()=>{
  const r=await check("exports.light=xs=>{if(xs.length>1)throw Error('depth');return xs.length>0&&xs[0]!=='off'}",
    {...spec,eventDomain:{...spec.eventDomain,depth:1}});
  assert.equal(r.status,0,r.output);
  assert.match(r.output,/TRIAD_REPLAY 2 4 6/);
});
test('交付回执 · 两人都通过不能替代落盘复验，旧失败需要新稿或重试',()=>{
  const r={receiptEvents:[]};
  const send=(...events)=>events.forEach(e=>trackReceipt(r,e));
  send('draft','test+','peer-','peer+','merge','disk+');
  assert.equal(r.receiptState[0],'working');
  send('draft','test+','peer+','merge');
  assert.equal(r.receiptState[0],'checking');
  send('disk-','disk+');
  assert.equal(r.receiptState[0],'failed');
  send('retry','lost','disk+');
  assert.equal(r.receiptState[0],'checking');
  send('rejoin','disk+');
  assert.equal(r.receiptState[0],'verified');
  send('undo');
  assert.equal(r.receiptState[0],'empty');
});

test('补充输入 · 仅允许有界普通 JSON，不把表达式带进交付物',()=>{
  const base={matrix:true,arity:1};
  const data=x=>pressureExamples(base,'<TRIAD_PRESSURE>'+x+'</TRIAD_PRESSURE>');
  assert.deepEqual(data('[[null],[["value"]],[{"__proto__":"x"}]]'),
    JSON.parse('[[null],[["value"]],[{"__proto__":"x"}]]'));
  for(const bad of ['[]','[[1e999]]','[[1,2]]','[[process.cwd()]]','{}',
    JSON.stringify(Array(25).fill([1])),JSON.stringify([['x'.repeat(13000)]]),
    '['.repeat(25)+'1'+']'.repeat(25)])assert.throws(()=>data(bad));
  assert.throws(()=>pressureExamples(base,'<TRIAD_PRESSURE>[[0]]</TRIAD_PRESSURE>'.repeat(2)));
  assert.deepEqual(pressureExamples(spec,'<TRIAD_PRESSURE>bad</TRIAD_PRESSURE>'),[]);
});
test('补充输入 · 重复、丢失或超预算的复算回执均不能作证',()=>{
  const plan={matrix:true,cases:[{args:[4]}],pressure:[[2],[2],[4]]};
  const input=output=>coverageReceipt(plan,{status:'passed',output});
  const good='TRIAD_COVER 1024 995 1 1 996';
  assert.equal(input(good).additional,1);
  for(const bad of ['',good+'\n'+good,'TRIAD_COVER 1025 995 1 1 996',
    'TRIAD_COVER 1024 995 2 1 996','TRIAD_COVER 1024 995 1 2 997',
    'TRIAD_COVER 1024 995 1 0 996'])assert.equal(input(bad),null);
  assert.equal(coverageReceipt(plan,{status:'failed',output:good}),null);
});

test('补盲选样 · 不挤走主创独有或只有两次的状态',()=>{
  const main=Array.from({length:64},(_,i)=>[i+1]);
  main.push([null],['id'],['ok'],[true]);
  const peer=Array.from({length:100},(_,i)=>[['x',i]]);
  const before=structuredClone([main,peer]);
  const a=selectComplement(main,peer);
  assert.equal(a.used,8);
  assert.equal(a.rows.length,main.length);
  assert.deepEqual(a.rows.slice(-4),main.slice(-4));
  assert.deepEqual(a,selectComplement(main,peer));
  assert.deepEqual(before,[main,peer]);
  assert.equal(selectComplement(main,structuredClone(main)).used,0);
});
test('补盲选样 · 保留有层级关系的唯一组合和同值不同大小写的条目',()=>{
  const ordinary=Array.from({length:32},(_,i)=>[[['x',i]], [['y',i]]]);
  const rare=[[[['X',1]], [['x',1]]],[[['p/q',1]], [['p',1]]]];
  const plan=selectComplement([...ordinary,...rare],Array.from({length:32},(_,i)=>[[['o',i]],[]]));
  assert.deepEqual(plan.rows.slice(-2),rare);
  assert.ok(plan.used>0);
});
test('补盲选样 · 回执丢失、重复或替换过多不能放行',()=>{
  const p={matrix:true,parallelTests:true,cases:[],pressure:[]};
  const result=s=>coverageReceipt(p,{status:'passed',output:'TRIAD_COVER 1024 1024 0 0 1024\n'+s});
  assert.equal(result('TRIAD_SELECT 128').selected,128);
  assert.equal(result(''),null);
  assert.equal(result('TRIAD_SELECT 129'),null);
  assert.equal(result('TRIAD_SELECT 1\nTRIAD_SELECT 2'),null);
});


test('补盲选样 · 优先保留两方前八个小反例，重复输入不占席',()=>{
  const main=Array.from({length:128},(_,i)=>[i+1]);
  const small=Array.from({length:8},(_,i)=>[1010+i]);
  const deep=Array.from({length:30},(_,i)=>[[['x',i],['x/y',0]]]);
  const chosen=selectComplement(main,[...small,...deep]);
  assert.equal(chosen.used,16);
  assert.deepEqual(chosen.rows.slice(0,8),main.slice(0,8));
  for(const [id] of small)assert.ok(chosen.rows.some(row=>row[0]===id));
  assert.equal(selectComplement(main,main.slice(0,8)).used,0);
  assert.equal(selectComplement(main.slice(0,8),small).used,0);
});

import {pairTestDrafts} from '../src/server/orchestrator/repair-proof.mjs';
const proto='function triadReference(xs){return xs.slice()}\nfunction triadSample(i){return [[i]]}\n';
const rule='function triadInvariant(args,result){return args[0]!==result}\n';
async function propertyRun(source,property,pair,model=proto,lead=proto,editing=false){
  const opts={...spec,editing,peer:pair?'agy':null,selfCheck:!pair,parallelTests:pair,eventDomain:null,
    cases:[{agent:pair?'agy':'codex',args:[[8]],expected:[8]}]};
  const raw=pair?pairTestDrafts(lead,model+property,true):model+property;
  const tests=appendReferenceTest(raw,matrixSuite(opts,raw));
  return scratchPair(opts,'exports.light='+source,tests,async cwd=>{
    const env={...process.env};delete env.NODE_TEST_CONTEXT;
    const r=spawnSync(process.execPath,['--test','--test-reporter=tap',opts.testFile],
      {env,cwd,encoding:'utf8',windowsHide:true,timeout:12000});
    assert.ifError(r.error);
    return {status:r.status,output:r.stdout+r.stderr};
  });
}
for(const pair of [false,true])test('引用约定 · '+(pair?'同伴可检出主创漏掉的复用':'单席享有同一校验能力'),async()=>{
  const ok=await propertyRun('xs=>xs.slice()',rule,pair);
  assert.equal(ok.status,0,ok.output);
  assert.match(ok.output,/TRIAD_COVER 1024/);
  const bad=await propertyRun('xs=>xs',rule,pair);
  assert.equal(bad.status,1);
  assert.match(bad.output,/实现未满足约定/);
  assert.doesNotMatch(bad.output,/TRIAD_COVER/);
});
test('引用约定 · 参考答案也必须满足，不接受检查过程修改数据或返回非布尔值',async()=>{
  const check=async (rule,pattern,base=proto)=>{
    const r=await propertyRun('xs=>xs.slice()',rule,true,base);
    assert.equal(r.status,1,r.output);assert.match(r.output,pattern);
  };
  await check(rule,/同伴参考未满足约定/,proto.replace('xs.slice()','xs'));
  const lead=await propertyRun('xs=>xs.slice()',rule,true,proto,proto.replace('xs.slice()','xs'));
  assert.equal(lead.status,1);assert.match(lead.output,/参考未满足约定/);
  const mutated=await propertyRun('xs=>xs.slice()',rule,true,proto,proto.replace('xs.slice()','(xs.push(0),xs.slice(0,-1))'));
  assert.equal(mutated.status,1);assert.match(mutated.output,/主创参考算法改动输入/);
  await check('function triadInvariant(args,result){result.push(1);return true}',/性质检查改动/);
  await check('function triadInvariant(){return 1}',/参考未满足约定/);
});


for(const pair of [false,true])test('编辑历史变换 · '+(pair?'交叉组合':'单独组合'),async()=>{
  const v=proto+'function triadVary(xs,i){return [xs[0],9000+i]}\n';
  const other=proto.replace('[[i]]','[[i+5000]]')+'function triadVary(xs,i){return [xs[0],8000+i]}\n';
  const a=await propertyRun('xs=>xs.slice()','',pair,other,v,true);
  assert.equal(a.status,0,a.output);
  assert.match(a.output,/TRIAD_VARY 256\b/);
  assert.match(a.output,/TRIAD_COVER 1024\b/);
  const wrong=await propertyRun('xs=>xs.length===2 && xs[0]<2000 && xs[1]>=8000 && xs[1]<9000?[]:xs.slice()','',pair,other,v,true);
  assert.equal(wrong.status,pair?1:0,wrong.output);
  const corrupt=await propertyRun('xs=>xs.slice()','',pair,other.replace('return [xs','xs.push(3);return [xs'),v,true);
  assert.equal(corrupt.status,1);
  assert.match(corrupt.output,/变化函数修改原输入/);
});

import {draftEndpoints,reviewOffsets} from '../src/server/orchestrator/repair-matrix.mjs';
test('UTF-16 编辑选区 · 仅可调整无答案的补充样本，不可改手算测试或丢样',()=>{
  const sample=i=>[{base:'😀AB',left:[{from:0,to:2,text:'x'}],right:[],
    selections:[{source:'left',anchor:[i,'L'],head:[1,'R']}]}];
  assert.deepEqual(draftEndpoints(sample(3),'p'),[]);
  assert.throws(()=>draftEndpoints(sample(4),'主创 #7'),/主创 #7 selections\[0\].anchor · left 上限 3，实际 4/);
  const before=[sample(4)];
  assert.throws(()=>reviewOffsets([], [{args:before[0]}]),/手算/);
  assert.deepEqual(before,[sample(4)]);
  assert.throws(()=>reviewOffsets([sample(3),sample(4)],[]),/重复/);
  assert.equal(reviewOffsets(before,[])[0].at,4);
  assert.deepEqual(before,[sample(3)]);
  assert.throws(()=>draftEndpoints([{...sample(2)[0],left:[{from:3,to:5,text:''}]}],'x'),/非法改动/);
});

import {endpointFix} from '../src/server/orchestrator/repair-editor.mjs';
test('选区作者只允许定点提交有效数字，原测试和参考不能动',()=>{
  const rows=[['left',1,'head',52,12,13,4]];
  const values=s=>endpointFix('<TRIAD_OFFSETS>'+s+'</TRIAD_OFFSETS>',rows);
  for(const s of ['[13]','[-1]','[0,1]','["1"]','[1.5]','[0]</TRIAD_OFFSETS>more'])assert.throws(()=>values(s));
  assert.deepEqual(values('[12]').table,[['left',1,'head',52,12,12]]);
});

import {amendedOracle} from '../src/server/orchestrator/repair-editor.mjs';
test('隔离复核不能代替旧测试或读目标',()=>{
  assert.equal(amendedOracle(proto,'<TRIAD_STAND/>'),proto);
  const change=s=>amendedOracle(proto,'<TRIAD_ORACLE>function triadRecheck(x){'+s+'}</TRIAD_ORACLE>');
  for(const bad of ["return require('./light.cjs')","return triadSample(1)","return __triadSources[0]","process.exit()"])
    assert.throws(()=>change(bad));
  assert.ok(change('return x.slice()').startsWith(proto));
});
