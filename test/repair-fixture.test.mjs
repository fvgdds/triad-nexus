import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {reviewFixture} from '../src/server/orchestrator/repair-fixture.mjs';
import {regressionTests} from '../src/server/orchestrator/repair-proof.mjs';

const exec=promisify(execFile);
async function prepare(t,{answer={box:[7]},expected='null',reference='{box:[x]}',implementation='[copy(x)]',replace,edit=false}={}) {
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'triad-fixture-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:2}));
  const spec={moduleFile:'pack.cjs',helperFile:'copy.cjs',testFile:'pack.test.cjs',
    fn:'pack',helperFn:'copy',arity:1,differential:true,command:'node --test pack.test.cjs',peer:'agy',
    cases:[{agent:'agy',fn:'pack',args:[3],expected:{box:[3]}}]};
  const legacy="\uFEFFrequire('node:test')('legacy',()=>{});\r\n// preserved";
  const original={tests:legacy};
  const body=[
    "const {pack}=require('./pack.cjs');",
    "const eq=require('node:assert/strict').deepStrictEqual;",
    "function triadReference(x){return "+reference+";}",
    "const sample={",
    "  label: null,",
    "  expected: "+expected,
    "};",
    "require('node:test')('parcel',()=>{",
    "  eq(pack(7).box,sample.expected);",
    "});"
  ].join('\n');
  const added=replace?replace(body):body;
  const tests=regressionTests(spec,original,added);
  spec.diff=tests.diff;
  assert.ok(spec.diff);
  const repair={original,spec,added,tests};
  const source="const {copy}=require('./copy.cjs');exports.pack=x=>({box:"+implementation+"});";
  const helper='exports.copy=x=>x;';
  const input={'pack.cjs':source,'copy.cjs':helper,'pack.test.cjs':tests.suite};
  const read=f=>fs.readFile(path.join(root,f),'utf8');
  for(const [f,s] of Object.entries(input))await fs.writeFile(path.join(root,f),s);
  const replay=async(cwd,command,signal,tag)=>{
    if(tag)for(const f of [spec.moduleFile,spec.helperFile])
      assert.equal(await fs.readFile(path.join(cwd,f),'utf8'),'module.exports={};');
    const flags=['--permission','--allow-fs-read=.','--test','--test-isolation=none'];
    if(tag)flags.push('--test-name-pattern=^'+tag+'$');
    try{
      const result=await exec(process.execPath,[...flags,spec.testFile],{cwd,signal,timeout:9000,windowsHide:true});
      return {status:'passed',output:result.stdout};
    }catch(e){return {status:'failed',output:e.stdout};}
  };
  const audit={},calls=[],resets=[];
  const task={id:'test',assignee:'codex',files:Object.keys(input),originalRequest:'将数字装箱。'};
  const ctx={root,task,replay,signal:AbortSignal.timeout(20000),progress:async()=>{},reset:async id=>resets.push(id),
    call:async opts=>{
      assert.deepEqual(await fs.readdir(opts.workspaceDir),[]);
      calls.push(opts);
      if(edit)await fs.appendFile(path.join(root,spec.testFile),'// concurrent');
      return {rawText:answer==='refuse'?'有争议':'<TRIAD_RECOUNT>'+JSON.stringify([answer])+'</TRIAD_RECOUNT>'};
    }};
  return {audit,calls,resets,repair,read,input,added,run:()=>reviewFixture(ctx,repair,audit),
    test:()=>replay(root,spec.command,ctx.signal),unchanged:async()=>{
      for(const [f,text] of Object.entries(input))assert.equal(await read(f),text);
      assert.equal(added,repair.added);
    }};
}

test('新增预期争议 · 只订正一处，原断言、用户测试和业务文件保持不变，另测完整返回值',async t=>{
  const x=await prepare(t);
  assert.equal((await x.test()).status,'failed');
  await x.run();
  const v=x.audit.fixture;
  assert.equal(v.status,'confirmed');
  assert.equal(v.line,6);
  assert.deepEqual(v.path,['box']);
  assert.deepEqual(v.corrected,[7]);
  assert.equal(x.repair.added,x.added.replace('expected: null','expected: [7]'));
  assert.equal(x.calls.length,1);
  const [call]=x.calls;
  assert.ok(call.readOnly && call.agentId==='agy');
  assert.deepEqual(x.resets,[call.blindSession]);
  assert.deepEqual(JSON.parse(call.roleInstruction.split('\n').at(-2)),[{fn:'pack',args:[7]}]);
  assert.doesNotMatch(call.roleInstruction,/expected|triadReference|box|copy\.cjs|sample|parcel/);
  assert.ok(x.repair.tests.suite.startsWith(x.repair.original.tests));
  assert.match(x.repair.tests.suite,/独立复算 · 完整返回值/);
  for(const file of ['pack.cjs','copy.cjs'])assert.equal(await x.read(file),x.input[file]);
  const check=await x.test();
  assert.equal(check.status,'passed',check.output);
});
test('新增预期争议 · 正确测试不额外询问模型',async t=>{
  const x=await prepare(t,{expected:'[7]'});
  await x.run();
  assert.equal(x.calls.length,0);
  await x.unchanged();
});
test('新增预期争议 · 参考算法或实际业务与独立复算冲突时不改原文',async t=>{
  for(const opts of [{reference:'{box:[0]}'},{implementation:'[copy(x)+1]'},{answer:{box:[7],extra:true}}]){
    const x=await prepare(t,opts);
    await x.run();
    assert.equal(x.audit.fixture.status,'disputed');
    await x.unchanged();
  }
});
test('新增预期争议 · 无法在空业务模块执行参考算法时不接受',async t=>{
  const x=await prepare(t,{reference:'pack(x)'});
  await x.run();
  assert.equal(x.audit.fixture.status,'disputed');
  await x.unchanged();
});
test('新增预期争议 · 拒答、中途编辑均终止，保留并发改动',async t=>{
  const no=await prepare(t,{answer:'refuse'});
  await assert.rejects(no.run,/争议/);
  await no.unchanged();
  const race=await prepare(t,{edit:true});
  await assert.rejects(race.run);
  assert.equal(await race.read('pack.test.cjs'),race.input['pack.test.cjs']+'// concurrent');
});
test('新增预期争议 · 失去对象身份、输入跟随改动、多处失败都不能定位',async t=>{
  for(const replace of [s=>s.replace('pack(7).box','[...pack(7).box]'),
      s=>s.replace('pack(7).box','pack(sample.expected===null?7:8).box'),
      s=>s+"\nrequire('node:test')('two',()=>eq(pack(6).box,null));"]){
    const x=await prepare(t,{replace});
    await x.run();
    assert.equal(x.calls.length,0);
    await x.unchanged();
  }
});


async function tableCase(t,opts={}) {
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'triad-table-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:3}));
  const spec={moduleFile:'pack.cjs',testFile:'pack.test.cjs',fn:'pack',arity:1,repair:true,
    matrix:true,command:'node --test pack.test.cjs',peer:'agy',
    cases:[{agent:'agy',fn:'pack',args:[3],expected:[['qty',3],['ok',true]]}]};
  const original={tests:"require('node:test')('legacy',()=>{});\r\n// keep exactly"};
  const added=[
    "const {pack}=require('./pack.cjs');",
    "const eq=require('node:assert/strict').deepStrictEqual;",
    "function triadReference(n){return [['qty',n],['ok',true]];}",
    "function triadSample(i){return [i]}",
    "require('node:test')('specific',()=>{",
    "  eq(pack(7),[",
    "    ['qty', "+(opts.line || 9)+"],",
    "    ['ok', "+(opts.multiple?'false':'true')+"]",
    "  ]);",
    "});"
  ].join('\n');
  const tests=regressionTests(spec,original,added);
  spec.diff=tests.diff;
  const repair={original,spec,added,tests};
  const source="exports.pack=n=>[['qty',"+(opts.bug?'n-1':'n')+"],['ok',true]];";
  await fs.writeFile(path.join(root,spec.moduleFile),source);
  const target=path.join(root,spec.testFile);
  await fs.writeFile(target,tests.suite);
  const audit={},calls=[];
  const ctx={root,signal:t.signal,task:{files:[spec.moduleFile,spec.testFile],assignee:'codex',originalRequest:'quantity'},progress:async()=>{},
    reset:async()=>{},call:async opts2=>{
      calls.push(opts2);
      if(opts.edit)await fs.appendFile(target,'// changed');
      const answer=opts.wrong?8:7;
      return {rawText:'<TRIAD_RECOUNT>'+JSON.stringify([[['qty',answer],['ok',true]]])+'</TRIAD_RECOUNT>'};
    },replay:async(cwd,command,signal,tag)=>{
      assert.equal(await fs.readFile(path.join(cwd,spec.moduleFile),'utf8'),'module.exports={};');
      const env={...process.env};delete env.NODE_TEST_CONTEXT;
      const r=await exec(process.execPath,['--permission','--allow-fs-read=.','--test','--test-isolation=none',
        '--test-name-pattern=^'+tag+'$',spec.testFile],{cwd,signal,env,windowsHide:true,timeout:10000});
      return {status:'passed',output:r.stdout};
    }};
  return {calls,run:()=>reviewFixture(ctx,repair,audit),audit,repair,tests,added,read:()=>fs.readFile(target,'utf8')};
}

test('独立复算 · 一整行数据确实错误时仅更新该行并追加全量断言',async t=>{
  const x=await tableCase(t);
  await x.run();
  assert.equal(x.audit.fixture?.status,'confirmed');
  assert.deepEqual(x.audit.fixture.path,['0']);
  assert.equal(x.calls.length,1);
  assert.doesNotMatch(x.calls[0].roleInstruction,/triadReference|qty|expected/);
  assert.equal(x.repair.added,x.added.replace("['qty', 9]",'["qty",7]'));
  assert.ok((await x.read()).startsWith(x.repair.original.tests));
  assert.match(await x.read(),/独立复算 · 完整返回值/);
});
for(const [name,opts] of Object.entries({
  correct:{line:'7'},wrongVote:{wrong:true},multiple:{multiple:true},
  businessBug:{line:'7',bug:true},expression:{line:'8+1'},disagreement:{bug:true}
}))test('断言不可迁就实现 · '+name,async t=>{
  const x=await tableCase(t,opts);
  await x.run();
  assert.equal(await x.read(),x.tests.suite);
  assert.equal(x.repair.added,x.added);
  if(['correct','businessBug','expression'].includes(name))assert.equal(x.calls.length,0);
});
test('独立复算 · 用户并发编辑不能覆盖',async t=>{
  const x=await tableCase(t,{edit:true});
  await assert.rejects(x.run());
  assert.equal(await x.read(),x.tests.suite+'// changed');
});
