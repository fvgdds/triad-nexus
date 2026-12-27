import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readdir,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {NexusStore} from '../src/server/store.mjs';
import {CollabEngine} from '../src/server/orchestrator/collab-engine.mjs';
import {requiresReadOnly} from '../src/server/orchestrator/task-scheduler.mjs';
import {requiredChecks} from '../src/server/orchestrator/acceptance.mjs';
import {deliveryContract} from '../src/server/orchestrator/delivery-contract.mjs';
import {boundarySuite} from '../src/server/orchestrator/node-boundaries.mjs';
import {nodeTeamSpec} from '../src/server/orchestrator/node-team.mjs';
import {collaborationEvidence} from '../src/server/orchestrator/review-proof.mjs';

const request='离线开发，禁止联网、安装和发布。只交付 fee.cjs 和 fee.test.cjs。具名导出同步函数 fee(n)，整数返回两倍，否则返回 null。不得修改输入。必须运行 node --test fee.test.cjs。';
const good='exports.fee=n=>Number.isInteger(n)?2*n:null';
const bad='exports.fee=n=>Number.isInteger(n)?(n===9?17:2*n):null';
const testCode="const {fee}=require('./fee.cjs'); const test=require('node:test'); const assert=require('node:assert/strict'); test('one',()=>assert.equal(fee(1),2));";
const file=(file,src)=>'<TRIAD_FILE path="'+file+'">\n'+src+'\n</TRIAD_FILE>\n';
const cases=(pairs=[[9,18],['3',null]])=>'<TRIAD_PROBES>'+JSON.stringify(pairs.map(([n,expected])=>({fn:'fee',args:[n],expected})))+'</TRIAD_PROBES>';

async function temp(t) {
  const root=await mkdtemp(path.join(tmpdir(),'triad-node-team-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  return root;
}

async function project(t,mode='pass') {
  const root=await mkdtemp(path.join(tmpdir(),'triad-node-team-'));
  const store=new NexusStore(root);
  await store.init();
  const room=store.getRoom('room-main-collab');
  const workspace=room.workspaceDir;
  const third=['three','conflict'].includes(mode);
  const members=third?['codex','agy','dsh']:mode==='solo'?['codex']:['codex','agy'];
  const writer=mode==='reversed'?'agy':'codex';
  await store.updateRoomConfig(room.id,{memberIds:members,pinnedCommanderId:'codex',leadId:writer,
    autoPeerReview:members.length>1,allMembers:third});
  const calls=[];
  const numeric=mode.startsWith('precision');
  const seeds='<TRIAD_INPUTS>[[1],[4],[0],[-2],[9007199254740990]]</TRIAD_INPUTS>';
  const reference='\nfunction triadReference(n){return Number.isInteger(n)?n+n:null}';
  const entered=Promise.withResolvers(),idle=Promise.withResolvers();
  store.on('event',e=>{if(e.type==='room:phase' && e.phase==='idle')idle.resolve()});
  const engine=new CollabEngine({store,arsenal:{formatSharedArsenalPrompt:()=>''},discoverNativeServices:()=>[],
    researchProject:async()=>({queries:[]}),invokeAgent:async o=>{
      const role=room.messages.findLast(m=>m.streaming && m.senderId===o.agentId)?.roleTag;
      calls.push({dir:o.workspaceDir,agent:o.agentId,role,prompt:o.prompt});
      if(calls.length>=members.length)entered.resolve();
      await entered.promise;
      // Keep simulated native work non-zero at millisecond resolution.
      await new Promise(resolve=>setTimeout(resolve,5));
      assert.notEqual(o.workspaceDir,workspace);
      assert.deepEqual(await readdir(o.workspaceDir),[]);
      assert.equal(o.readOnly,true);
      if(role==='独立实现'){
        if(mode==='external')await writeFile(path.join(workspace,'fee.test.cjs'),'user');
        const src=['fix','wrong','overwrite'].includes(mode)?bad:good;
        if(numeric)return {text:file('fee.cjs',mode==='precision-fix'?
          'exports.fee=n=>n===9007199254740991?42:Number.isInteger(n)?2*n:null':good)+seeds};
        return {text:file('fee.cjs',src)};
      }
      if(role==='按原题修复' && mode==='dispute') {
        assert.match(o.prompt,/assert\.equal\(fee\(1\),3\)/);
        return {text:'<TRIAD_DISPUTE>fee(1) 应为 2，原测试错写成了 3</TRIAD_DISPUTE>'+file('fee.cjs','exports.fee=()=>3')};
      }
      if(role==='按原题修复')return {text:file('fee.cjs',mode==='wrong'?bad:good)+
        (mode==='overwrite'?file('fee.test.cjs',''): '')};
      if(role==='实现与配套测试')return {text:file('fee.cjs',good)+file('fee.test.cjs',testCode)+cases()};
      if(role==='独立测试与出题'){
        const src=mode==='dispute'?testCode.replace('fee(1),2','fee(1),3'):mode==='sham'?"require('node:test')('nothing',()=>{})":mode==='empty'?"require('node:test')":testCode;
        return {text:file('fee.test.cjs',src+(numeric?reference:''))+(mode==='outside'?file('fee.cjs',good):'')+
          (mode==='malformed'?'':cases())};
      }
      if(role==='交叉出题')return {text:cases([[0,0],[9,mode==='conflict'?20:18],[-1,-2]])};
      throw Error('多余的模型回合 '+role);
    }});
  t.signal.addEventListener('abort',()=>{entered.resolve();engine.abortRoom(room.id);},{once:true});
  t.after(async()=>{
    await store.flush(true);
    const parent=await realpath(tmpdir());
    for(const row of room.tasks) {
      const dir=row.candidateDirectory;
      if(dir && path.dirname(dir)===parent && path.basename(dir).startsWith('triad-copy-'))
        await rm(dir,{recursive:true,force:true,maxRetries:2});
    }
  });
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  await engine.handleUserMessage(room.id,{dispatchStyle:'project',content:request+(numeric?'覆盖安全整数的上限和下限。':'')});
  await idle.promise;
  assert.equal(engine.scheduler.active.size,0);
  assert.equal(engine.turnIntervals.size,0);
  return {room,workspace,engine,calls,task:room.tasks.at(-1),run:room.lastRun};
}

test('函数参数不变与只读工程分开处理，已有项目或顺序要求走原流程',async t=>{
  const workspace=await temp(t);
  const select=r=>nodeTeamSpec({workspace,request:r,contract:deliveryContract(r),mandatory:requiredChecks(r,workspace)});
  assert.equal(requiresReadOnly(request),false);
  for(const extra of ['不要修改项目。','不得修改输入文件。','只读。','不允许修改代码。'])assert.equal(requiresReadOnly(request+extra),true);
  assert.equal((await select(request)).fn,'fee');
  assert.equal((await select(request+'计算时先按顺序取整，再求和。')).fn,'fee');
  for(const extra of ['先写测试再实现。','使用指定插件。','必须运行 node other.cjs。','用异步接口。'])assert.equal(await select(request+extra),null);
  await writeFile(path.join(workspace,'fee.cjs'),'user');
  assert.equal(await select(request),null);
});

for(const mode of ['pass','solo','reversed','three'])test('按选择分工，测试、反例和终验绑定同一对文件 · '+mode,{timeout:20000},async t=>{
  const {room,task,engine,workspace,calls,run}=await project(t,mode);
  assert.equal(run.result,'verified',run.summary);
  assert.equal(run.timing.turns,run.members.length);
  assert.equal(run.timing.peakAgents,run.members.length);
  assert.equal(new Set(calls.map(c=>c.dir)).size,run.members.length);
  assert.equal(task.assignee,mode==='reversed'?'agy':'codex');
  assert.equal(task.nodeTeam.authors['fee.test.cjs'],mode==='pass'||mode==='three'?'agy':'codex');
  assert.equal(task.nodeTeam.control,true);
  assert.equal(task.jointFinal.ok,true);
  assert.equal(task.jointChecks.length,1);
  assert.equal(run.integration.verifier,'platform');
  assert.equal(run.integration.versions.length,2);
  assert.equal(run.mandatory[0].status,'passed');
  assert.deepEqual(new Set(run.cooperation.contributors),new Set(run.members));
  assert.equal(run.cooperation.tested,mode==='solo'?0:mode==='three'?4:2);
  assert.equal(run.cooperation.improvements.length,0);
  await writeFile(path.join(workspace,'fee.test.cjs'),'// edit');
  await engine.refreshDelivery(room);
  assert.equal(run.result,'incomplete');
  assert.equal(run.cooperation,null);
});

test('自测全绿但独立边界题失败，只让实现返工，保留原题、原测试与两版证据',{timeout:20000},async t=>{
  const {run,calls,task}=await project(t,'fix');
  assert.equal(run.result,'verified',run.summary);
  assert.equal(calls.length,3);
  assert.equal(calls.at(-1).role,'按原题修复');
  assert.equal(calls.at(-1).agent,'codex');
  assert.equal(task.jointChecks[0].test.status,'passed');
  assert.equal(task.jointChecks[0].reports[0].ok,false);
  assert.equal(task.jointChecks.length,2);
  assert.deepEqual(run.cooperation.improvements.map(r=>[r.input,r.before,r.after]),[['fee(9)','17','18']]);
  const copy=structuredClone(task);
  copy.jointFinal.ok=false;
  const audit=collaborationEvidence([copy],run.integration.versions,[],true);
  assert.equal(audit.tested,0);
  assert.equal(audit.improvements.length,0);
});

for(const mode of ['wrong','outside','overwrite','empty','external','sham','malformed','conflict'])
  test('异常不得覆盖工作区或宣称复核通过 · '+mode,{timeout:20000},async t=>{
    const {run,workspace,calls,task}=await project(t,mode);
    assert.equal(run.result,'incomplete');
    assert.equal(run.cooperation,null);
    assert.equal(run.integration,null);
    assert.notEqual(task.status,'done');
    assert.ok(calls.length<=3);
    assert.deepEqual(await readdir(workspace),mode==='external'?['fee.test.cjs']:[]);
    if(mode==='external')assert.equal(await readFile(path.join(workspace,'fee.test.cjs'),'utf8'),'user');
    if(mode==='sham')assert.match(task.waitReason,/失效实现/);
    if(mode==='overwrite')assert.match(task.waitReason,/未获准/);
    if(mode==='conflict')assert.match(task.waitReason,/预期冲突/);
  });

test('源程序终验单独读文件不计行为回执，纯文档仍可核对原文',()=>{
  const receipt=CollabEngine.prototype._verificationReceipt;
  const result={rawText:'[[VERIFY: Get-Content fee.cjs]]',steps:[{command:'Get-Content fee.cjs',exitCode:0,status:'done'}]};
  assert.equal(receipt(result,request.slice(0,50),true),null);
  const doc=JSON.parse(JSON.stringify(result).replaceAll('fee.cjs','report.md'));
  assert.ok(receipt(doc,'交付 report.md。',true));
});


test('边界数据只能进入参数，拒绝缺少大数、重复、无限、过长和多段输入',()=>{
  const spec={arity:1,fn:'fee',moduleFile:'fee.cjs'};
  const wrap=v=>'<TRIAD_INPUTS>'+v+'</TRIAD_INPUTS>';
  for(const s of ['[]','[[1],[2],[3],[4],[5]]','[[1],[2],[3],[1],[9007199254740991]]',
    '[[1],[2],[3],[1e500],[9007199254740991]]','[[1],[2],[3],[4],[9007199254740999]]',
    '[[1],[2],[3],[4,5],[9007199254740991]]',JSON.stringify([[1],[2],[3],['a'.repeat(8000)],[Number.MAX_SAFE_INTEGER]])]) {
    assert.throws(()=>boundarySuite(spec,wrap(s)));
  }
  const good=wrap('[[0],[[2,1]],["hello"],[4],[9007199254740991]]');
  assert.throws(()=>boundarySuite(spec,good+good));
  const r=boundarySuite(spec,good);
  assert.ok(r.count>5 && r.count<=512);
  assert.ok(r.source.includes('commit(-0)'));
  assert.ok(!r.source.includes('9007199254740992'));
});

for(const mode of ['precision','precision-fix'])test('两席独立组合有效输入和参考算法，边界缺陷在正式合入前发现 · '+mode,{timeout:20000},async t=>{
  const {task,run,workspace,calls}=await project(t,mode);
  assert.equal(run.result,'verified',run.summary);
  assert.equal(calls.length,mode==='precision'?2:3);
  assert.equal(task.nodeTeam.boundaryReport.inputs,5);
  assert.ok(task.nodeTeam.boundaryReport.count>5);
  assert.ok((await readFile(path.join(workspace,'fee.test.cjs'),'utf8')).includes('9007199254740990'));
  assert.equal(task.jointChecks[0].reports[0].ok,true);
  assert.equal(task.jointChecks[0].test.status,mode==='precision'?'passed':'failed');
  assert.equal(task.jointFinal.ok,true);
  assert.equal(task.jointChecks.at(-1).test.version,task.jointChecks[0].test.version);
  assert.equal(run.cooperation.improvements.length,0);
});

test('大数与数组合约会生成相邻值、近似平局和输入保护，普通函数不增加隐含约束',()=>{
  const seeds=[[0,[2,1,3]],[1,[Number.MAX_SAFE_INTEGER,1,0]],[3,[1,2]],[4,[2,2]],[10,[0]]];
  const raw='<TRIAD_INPUTS>'+JSON.stringify(seeds)+'</TRIAD_INPUTS>';
  const spec={moduleFile:'amount.cjs',fn:'amount',arity:2};
  const ordinary=boundarySuite(spec,raw);
  assert.doesNotMatch(ordinary.source,/Object\.setPrototypeOf|函数修改了输入/);
  const strict=boundarySuite({...spec,preserveInput:true,ownSlots:true},raw);
  assert.ok(strict.count>40 && strict.count<=512);
  assert.match(strict.source,/cluster\.with/);
  assert.match(strict.source,/Object\.setPrototypeOf/);
  assert.match(strict.source,/函数修改了输入/);
  assert.match(strict.source,/triadReference/);
});

test('实现者可以质疑错误断言，保留两份首稿和失败证据，不执行夹带代码或放行',{timeout:20000},async t=>{
  const {run,task,workspace}=await project(t,'dispute');
  assert.equal(run.result,'incomplete');
  assert.equal(run.cooperation,null);
  assert.equal(task.jointChecks.length,1);
  assert.equal(task.jointChecks[0].test.status,'failed');
  assert.deepEqual(task.assertionDispute.versions,task.firstDraft.versions);
  assert.match(task.waitReason,/原题有争议.*原测试错写/);
  assert.equal(await readFile(path.join(task.candidateDirectory,'fee.cjs'),'utf8'),good);
  assert.deepEqual(await readdir(workspace),[]);
});
