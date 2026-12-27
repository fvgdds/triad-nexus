import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {NexusStore} from '../src/server/store.mjs';
import {CollabEngine} from '../src/server/orchestrator/collab-engine.mjs';
import {asyncPlan} from '../src/server/orchestrator/repair-async.mjs';
import {deliveryContract} from '../src/server/orchestrator/delivery-contract.mjs';
import {requiresReadOnly} from '../src/server/orchestrator/task-scheduler.mjs';

const request='请直接修改 double.cjs，补上 double.test.cjs 的回归测试。只交付这两个文件。离线开发，禁止联网。修复已有模块。保留具名导出 async function double(store, request)。已有测试文件必须逐字节保留，只能在末尾追加。使用注入的内存存储。不要改动请求。必须运行 node --test double.test.cjs。';
const js='double.cjs',spec='double.test.cjs';
const old='exports.double=async(store,request)=>request;exports.FORMAT=2;';
const correct='exports.double=async(store,request)=>request+request;exports.FORMAT=2;';
const original="\uFEFF'use strict';\r\nconst assert=require('node:assert/strict'),test=require('node:test');\r\ntest('zero',async()=>assert.equal(await require('./double.cjs').double({},0),0));\r\n// keep";
const file=(f,text)=>'<TRIAD_FILE path="'+f+'">\n'+text+'\n</TRIAD_FILE>\n';
test('异步分工 · 确认范围、离线、追加、注入适配器并保留只读优先级',()=>{
  const plan=r=>asyncPlan(r,deliveryContract(r));
  assert.equal(plan(request).fn,'double');
  assert.equal(requiresReadOnly(request),false);
  assert.equal(requiresReadOnly(request+'预检本身不能改文件。'),false);
  for(const clause of ['不要改动请求文件。','禁止改动。','只读检查。','不要修改任何文件。','不要执行。'])
    assert.equal(requiresReadOnly(request+clause),true,clause);
  for(const part of ['只交付这两个文件。','注入的内存存储','必须逐字节保留，只能在末尾追加','具名导出','离线开发，禁止联网'])
    assert.equal(plan(request.replace(part,'')),null,part);
  assert.equal(plan(request+'参考 hello.cjs。'),null);
  assert.equal(plan(request.replace('double.test','other.test')),null);
  assert.equal(plan(request.replace('修改 double.cjs','修改 ../double.cjs')),null);
});
async function fixture(t,mode){
  const tmp=await fs.realpath(os.tmpdir());
  const dir=await fs.mkdtemp(path.join(tmp,'triad-async-'));
  const store=new NexusStore(dir);await store.init();
  const room=store.getRoom('room-main-collab');
  const flexible=mode.startsWith('multi-');
  const solo=mode==='solo'||mode==='multi-solo';
  await store.updateRoomConfig(room.id,{memberIds:solo?['codex']:['codex','agy'],leadId:'codex',pinnedCommanderId:'codex',
    autoPeerReview:!solo,parallelTests:true});
  const write=(f,text)=>fs.writeFile(path.join(room.workspaceDir,f),text);
  const read=f=>fs.readFile(path.join(room.workspaceDir,f),'utf8');
  const mSource='exports.double=x=>x;';
  const mTest="const test=require('node:test');test('base',()=>require('node:assert').equal(require('./double.cjs').double(0),0));";
  await write(js,flexible?mSource:old);await write(spec,flexible?mTest:original);
  const calls=[],idle=Promise.withResolvers(),both=Promise.withResolvers();
  store.on('event',e=>{if(e.type==='room:phase'&&e.phase==='idle')idle.resolve();});
  const engine=new CollabEngine({store,arsenal:{formatSharedArsenalPrompt:()=>''},
    discoverNativeServices:()=>[],researchProject:async()=>({queries:[]}),invokeAgent:async o=>{
      calls.push(o);
      if(solo||calls.length===2)both.resolve();
      await both.promise;
      if(calls.length>2&&mode==='multi-fix'){
        assert.equal(o.agentId,'agy');
        assert.ok(o.prompt.includes('TRIAD_CORRECTIONS'));
        return {text:'<TRIAD_CORRECTIONS>[[0,0,4]]</TRIAD_CORRECTIONS>'};
      }
      if(calls.length>2)return {text:file(js,correct)};
      const lead=o.agentId==='codex';
      if(flexible){
        const sample=mode==='multi-repeat'&&!lead?'1':lead?'i':'i+2000';
        const v=lead?1:2;
        const body='function triadSample(i){return '+sample+'}'+
          'function triadControls(){return [{input:'+v+',valid:['+(!lead && mode==='multi-fix'?3:v*2)+','+v*(-2)+'],invalid:[8,13]}];}'+
          'function triadAccept(x,a){return '+(!lead&&mode==='multi-strict'?'(x!==1||a>0)&&':!lead&&mode==='multi-lax'?'true||':'')+'Math.abs(a)===2*x;}';
        return {text:(lead?file(js,'exports.double=x=>x===0?0:-2*x;'):'')+file(spec,body)};
      }
      const n=lead?3:7;
      if(lead&&mode==='concurrent')await write(js,'// user');
      let body='assert.equal(await run({},'+n+'),'+2*n+')';
      if(!lead){
        if(mode==='same')body='assert.equal(await run({},0),0)';
        if(['armed','unreached','twice'].includes(mode)){
          const ordinal=mode==='unreached'?3:1;
          body+=';let x=0,hits=0;const a=inject({async add(){return ++x}},[["add",'+ordinal+',"after",()=>hits++]'+
            (mode==='twice'?',["add",1,"after",()=>hits++]':'')+']);assert.equal(await a.add(),1);assert.equal(await a.add(),2);'+(mode==='armed'?'assert.equal(hits,1);':'');
          body+='const e=Error("cut");const b=inject({async add(){x++}},[["add",1,"before",()=>{throw e}]]);await assert.rejects(b.add(),err=>err===e);assert.equal(x,2)';
        }
        if(mode==='weak')body='assert(true)';
        if(mode==='throw')body="await run({},1);throw Error('probe error')";
        if(mode==='missing')return {text:file(spec,'test.skip("skip",()=>{});')};
      }
      const source=mode==='retry'?old:mode==='abi'?correct.replace('FORMAT=2','FORMAT=3'):correct;
      return {text:(lead?file(js,source):'')+file(spec,'async function triadTrial(run,assert,inject){'+body+'}')};
    }});
  t.signal.addEventListener('abort',()=>{both.resolve();engine.abortRoom(room.id);},{once:true});
  t.after(async()=>{
    await store.flush(true);
    for(const job of room.tasks){
      const copy=job.candidateDirectory;
      if(copy && path.dirname(copy)===tmp && path.basename(copy).startsWith('triad-copy-'))
        await fs.rm(copy,{recursive:true,force:true,maxRetries:3});
    }
    await fs.rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  const ask='离线修复，禁止联网，只交付 double.cjs 和 double.test.cjs，测试文件只追加回归测试。必须运行 node --test double.test.cjs。具名导出同步纯函数 double(input)。输入是普通 JSON 整数，输入不变。允许任意合法最优方案。';
  await engine.handleUserMessage(room.id,{content:flexible?ask:request,dispatchStyle:'project'});
  await idle.promise;
  return {calls,run:room.lastRun,job:room.tasks.at(-1),read};
}
for(const mode of ['solo','pair','retry','armed','unreached','twice','same','throw','weak','missing','abi','concurrent'])
  test('异步故障复验 · '+mode,{timeout:30000},async t=>{
    const {calls,run,job,read}=await fixture(t,mode);
    if(['solo','pair','retry','armed'].includes(mode)){
      const n=mode==='solo'?1:2;
      assert.equal(run.result,'verified',run.summary);
      assert.equal(calls.length,n+(mode==='retry'?1:0));
      assert.equal(job.regression.witnesses.length,n);
      assert.equal(job.regression.originalWithTests,'failed');
      assert.equal(job.regression.finalWithTests,'passed');
      assert.equal(job.jointFinal.reports.length,n);
      assert.ok(job.jointFinal.reports.every(r=>r.calls===1 && r.checks>=1));
      if(mode==='armed')assert.equal(job.jointFinal.reports[1].fired,2);
      assert.ok((await read(spec)).startsWith(original));
      assert.equal((await read(js)).trim(),correct);
      assert.ok(run.integration.accepted);
      assert.equal(job.firstDraft.versions.find(v=>v.file===spec).hash,job.verification.versions.find(v=>v.file===spec).hash);
      if(n===2)assert.notEqual(calls[0].workspaceDir,calls[1].workspaceDir);
    }else{
      assert.equal(run.result,'incomplete',mode);
      assert.equal(await read(js),mode==='concurrent'?'// user':old);
      assert.equal(await read(spec),original);
    }
  });

import {trialBlock} from '../src/server/orchestrator/repair-async.mjs';
import {nodeTeamSpec} from '../src/server/orchestrator/node-team.mjs';
import {scratchPair} from '../src/server/orchestrator/repair-proof.mjs';
import {runNamedTest} from '../src/server/orchestrator/collab-engine.mjs';
test('并发意图 · 请求与快照只读，不改变文件权限',async()=>{
  const base='离线开发，禁止联网。修复现有模块 double.cjs，给 double.test.cjs 补回归测试，只交付这两个文件。原测试文件必须逐字节保留，只能在末尾追加。保留具名导出 async function double(store, request)。store 是注入的异步内存适配器。请求合法，不能修改请求或读到的快照。存储异常原样抛出。用可控交错测试。必须运行 node --test double.test.cjs。';
  const pair={moduleFile:js,testFile:spec};
  await scratchPair(pair,old,original,async workspace=>{
    const plan=request=>nodeTeamSpec({workspace,contract:deliveryContract(request),request,mandatory:[{command:'node --test '+spec}]});
    assert.equal((await plan(base)).overlap,true);
    assert.equal(requiresReadOnly(base),false);
    for(const clause of ['不能修改文件。','不要改动请求以外的代码。','只读。','禁止写入。'])
      assert.equal(requiresReadOnly(base+clause),true);
    assert.equal(await plan(base.replace('给 double','不要给 double')),null);
    assert.equal(await plan(base.replace('给 double','给 ../double')),null);
    assert.equal(await plan(base.replace('存储异常原样抛出','需要抛出新的异常')),null);
  });
});
test('并发回放 · 两次读取的中间插入竞争者，不同断点有不同结果',async()=>{
  const task={fn:'double',moduleFile:js,testFile:spec};
  const code='exports.double=async(s,n)=>{const start=await s.read();await s.add(n);return [start,await s.read()]}';
  const trial=String.raw`async function triadTrial(run,assert,inject,overlap){
    let value=0;
    const a={async read(){return value},async add(n){value+=n}};
    const r=await overlap(a,5,[['read',2,'before',3],['add',1,'before',2]]);
    assert.deepEqual(r,{main:[0,10],peers:[[7,10],[0,2]]});
    assert.equal(value,10);
  }`;
  for(const [text,ok] of [[trial,true],[trial.replace("2,'before',3","2,'after',3"),false],
    [trial.replace("2,'before',3","4,'before',3"),false],[trial.replace("'add',1","'read',2"),false]]){
    await scratchPair(task,code,trialBlock(task,text,0),async directory=>{
      const r=await runNamedTest(directory,spec);
      assert.equal(r.accepted,ok,r.evidence);
      if(ok)assert.match(r.evidence,/TRIAD_ASYNC 0 3 2 2 2/);
    });
  }
});

for(const mode of ['multi-solo','multi-pair','multi-fix','multi-strict','multi-lax','multi-repeat']){
  test('多解验收 · '+mode,{timeout:30000},async t=>{
    const {calls,run,job,read}=await fixture(t,mode);
    assert.ok(job.nodeTeam.witnessMode);
    assert.ok(calls.slice(0,2).every(c=>c.timeoutMs===300000));
    const count=mode==='multi-solo'?1:2;
    assert.equal(calls.length,count+(mode==='multi-fix'?1:0));
    if(['multi-pair','multi-solo','multi-fix'].includes(mode)){
      assert.equal(run.result,'verified',job.waitReason);
      assert.ok(job.jointFinal.reports.every(r=>r.checks===1024 && r.controls===4*count+(mode==='multi-fix'?1:0) && r.unique===1024));
      if(mode==='multi-fix')assert.equal(job.regression.controlCorrections[0].keptNegatives,1);
      assert.equal(job.regression.witnesses.filter(w=>w.witnessCheck).length,count);
      assert.equal(job.regression.finalWithTests,'passed');
      assert.equal(job.firstDraft.versions.find(v=>v.file===spec).hash,job.verification.versions.find(v=>v.file===spec).hash);
    }else{
      assert.equal(run.result,'incomplete');
      if(mode==='multi-strict')assert.match(job.regression.reason,/验收规则有分歧/);
      assert.equal(await read(js),'exports.double=x=>x;');
      assert.doesNotMatch(await read(spec),/triadSample/);
    }
  });
}

import {selectComplement} from '../src/server/orchestrator/repair-matrix.mjs';
test('规模边界只作用于额外的优化备选，保留显式反例和原检查额度',()=>{
  const row=(n,i)=>[{items:Array(n).fill(i),id:i}];
  const primary=Array.from({length:128},(_,i)=>row(6,i));
  const extra=Array.from({length:72},(_,i)=>row(i<9?10:8,i+500));
  const saved=structuredClone([primary,extra]);
  const result=selectComplement(primary,extra,[],true);
  assert.equal(result.over,1);
  assert.equal(result.used,16);
  assert.equal(result.rows.length,128);
  assert.ok(extra.slice(0,8).every(r=>result.rows.includes(r)));
  assert.ok(!result.rows.includes(extra[8]));
  assert.equal(selectComplement(primary,extra).over,undefined);
  assert.deepEqual([primary,extra],saved);
});

import {correctionList} from '../src/server/orchestrator/repair-witness.mjs';
test('修正的正例不能扩大范围、错位或替换文件',()=>{
  const submit=s=>correctionList('<TRIAD_CORRECTIONS>'+s+'</TRIAD_CORRECTIONS>',['0.1']);
  for(const s of ['[[0,0,2]]','[[0,1,2],[0,1,3]]','[[0,"1",2]]','{}','[]','<TRIAD_FILE>'])
    assert.throws(()=>submit(s));
  assert.deepEqual(submit('[[0,1,2]]'),[[0,1,2]]);
});

import {scheduleBlock} from '../src/server/orchestrator/repair-schedules.mjs';
test('交错时序 · 跨席复验每次读写和顺序，判据分歧不能伪造旧错',async()=>{
  const model='async function triadModel(s,r){const n=await s.read();await s.write(n+r);return n}';
  const cases='function triadScenario(i){let n=i;return {store:{async read(){return n},async write(x){n=x}},main:1,peer:2,tail:[3]}}';
  const good=model+cases;
  const alt=model+cases.replace('peer:2','peer:6');
  async function probe(subject,second=alt){
    const opts={moduleFile:js,testFile:spec,fn:'double'};
    const tests=scheduleBlock(opts,[{body:good,i:0},{body:second,i:1}],async function(fn,trial,assert){await trial(fn,assert);});
    return scratchPair(opts,'exports.double='+subject,tests,async place=>runNamedTest(place,spec,new AbortController().signal));
  }
  assert.equal((await probe(model)).accepted,true);
  const wrong=await probe(model.replace('return n','return r===6?n+1:n'));
  assert.equal(wrong.accepted,false);
  assert.equal((await probe(model,alt.replace('return n}', 'return n+1}'))).accepted,false);
});
