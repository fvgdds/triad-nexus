import {parseTaskGraph} from '../src/server/orchestrator/task-scheduler.mjs';
import {validatePlan,deliveryContract,observedCase} from '../src/server/orchestrator/delivery-contract.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,writeFile,readFile,rm } from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {NexusStore} from '../src/server/store.mjs';
import {CollabEngine} from '../src/server/orchestrator/collab-engine.mjs';
import {browserCheck} from '../src/server/orchestrator/browser-check.mjs';

async function scenario(t,{real=false,parallel=false}={}) {
  const root=await mkdtemp(path.join(tmpdir(),'triad-resume-'));
  const store=new NexusStore(root);
  await store.init();
  const room=store.getRoom('room-main-collab');
  const counts={writes:0,research:0,mcp:0,external:0,parallel:false,review:0,integrate:0};
  let ready=parallel, writing=false;
  await store.updateRoomConfig(room.id,{memberIds:['agy','codex'],autoPeerReview:parallel,pinnedCommanderId:'agy'});
  await writeFile(path.join(room.workspaceDir,'source.txt'),'untouched');
  const file=parallel?'result.txt':'index.html';
  const marker='关键约束7804';
  const goal='创建 '+file+'。禁止修改 source.txt。不要安装依赖。不要发布。禁止联网。'+
    '资料'.repeat(1580)+'\n'+marker;
  const carrier=async options=>{
    const role=room.messages.findLast(m=>m.streaming && m.senderId===options.agentId)?.roleTag;
    if(options.fullAccess) counts.external++;
    if(options.mcpConfigs?.length) counts.mcp++;
    assert.ok(options.prompt.includes(marker),'缺少原始约束 '+role);
    if(role==='拆分任务') {
      return {text:'<TASKS_JSON>'+JSON.stringify([{key:'main',title:'制作',description:'制作本地文件，不要发布。',files:[file],
        assignee:'agy',reviewer:'codex',acceptance:'内容可读'}])+'</TASKS_JSON>'};
    }
    if(role.startsWith('独立出题')) {
      counts.parallel=writing;
      return {text:'[[CASE: 空值 | 有]]\n[[CASE: 首行 | 有]]'};
    }
    if(role.startsWith('执行')){
      writing=true;
      counts.writes++;
      if(parallel) await delay(500);
      writing=false;
      return {text:'<FILES_JSON>'+JSON.stringify([{file,content:'<!doctype html><meta charset="utf-8"><title>验收</title><button>完成</button>'}])+'</FILES_JSON>'};
    }
    if(role.startsWith('复核')){
      counts.review++;
      return {text:'[[ACTUAL: 有]] [[ACTUAL: 有]] [[REVIEW: pass]]'};
    }
    if(role==='集成验收'){
      counts.integrate++;
      await readFile(path.join(options.workspaceDir,file));
      options.onStreamUpdate({stepUpdate:{id:'read',command:'cat '+file,status:'done',exitCode:0}});
      return {text:'[[DELIVERY: pass]] [[VERIFY: cat '+file+']]'};
    }
    throw Error('unexpected '+role);
  };
  const engine=new CollabEngine({store,invokeAgent:carrier,
    arsenal:{formatSharedArsenalPrompt:()=>''},discoverNativeServices:()=>[],
    researchProject:async()=>{counts.research++;return {queries:[]}},
    checkBrowser:async (spec,signal)=>!ready?{status:'environment',reason:'故意禁用'}:
      real?browserCheck(spec,signal):{status:'passed',checks:{desktop:1280}}});
  t.after(async()=>{
    await store.flush(true);
    for(const item of room.tasks) if(item.checkpoint && item.candidateDirectory &&
        path.basename(item.candidateDirectory).startsWith('triad-copy-') &&
        path.dirname(item.candidateDirectory)===tmpdir()){
      await rm(item.candidateDirectory,{recursive:true,force:true,maxRetries:3});
    }
    await rm(root,{recursive:true,force:true,maxRetries:3});
  });
  const run=async content=>{
    await engine.handleUserMessage(room.id,{content,dispatchStyle:'project'});
    for(let n=0;n<3500 && engine.isRoomBusy(room.id);n++) await delay(20);
    assert.ok(!engine.isRoomBusy(room.id));
    return room.tasks.at(-1);
  };
  const first=await run(goal);
  return {room,counts,first,resume:()=>{ready=true;return run('继续')}};
}

for (const change of ['none','candidate','baseline']) test('浏览器补验 · '+change,async t=>{
  const {room,counts,first,resume}=await scenario(t,{real:change==='none' && process.env.TRIAD_TEST_BROWSER==='1'});
  assert.ok(first?.checkpoint,room.lastRun?.summary+' '+first?.resultSummary);
  assert.equal(room.lastRun.result,'incomplete');
  await assert.rejects(readFile(path.join(room.workspaceDir,'index.html')),/ENOENT/);
  const hash=first.verification.versions[0].hash;
  if(change==='candidate') await writeFile(path.join(first.candidateDirectory,'index.html'),'edited');
  if(change==='baseline') await writeFile(path.join(room.workspaceDir,'source.txt'),'user draft');
  const last=await resume();
  assert.equal(counts.writes,1);
  assert.equal(counts.external+counts.research+counts.mcp,0);
  if(change==='none') {
    assert.equal(room.lastRun.result,'verified',room.lastRun.summary);
    assert.equal(last.verification.versions[0].hash,hash);
    assert.equal(last.finalBrowser.status,'passed');
    assert.match(await readFile(path.join(room.workspaceDir,'index.html'),'utf8'),/完成/);
    console.log('候选及终稿',hash,JSON.stringify(last.finalBrowser.checks),counts);
  } else {
    assert.equal(room.lastRun.result,'incomplete');
    assert.equal(last.verification,null);
    assert.match(last.waitReason,/改变/);
    await assert.rejects(readFile(path.join(room.workspaceDir,'index.html')),/ENOENT/);
  }
});

test('执行和独立出题重叠，长需求到达各执行阶段',async t=>{
  const {room,counts}=await scenario(t,{parallel:true});
  assert.equal(room.lastRun.result,'verified',room.lastRun.summary);
  assert.deepEqual(counts,{writes:1,research:0,mcp:0,external:0,parallel:true,review:1,integrate:1});
  assert.equal(await readFile(path.join(room.workspaceDir,'source.txt'),'utf8'),'untouched');
});

test('受限计划允许本地实现，拒绝安装、联网、发布与越界文件', () => {
  const userText = '请交付 locker.cjs。不要安装依赖。不要发布。禁止联网。';
  const plan = (description,files=['locker.cjs']) => validatePlan(parseTaskGraph([
    {key:'main',title:'寄存柜',description,files}
  ], {members:['codex','agy'],coordinator:'codex',runId:'limits',userText}),deliveryContract(userText));
  const [task] = plan('不安装依赖，不修改 verify.cjs，不联网，不发布。');
  assert.equal(task.readOnly,false);
  const [mixed] = plan('实现 locker.cjs。dsh 独立只读复核。禁止修改 verify.cjs、安装依赖或发布。');
  assert.equal(mixed.readOnly,false);
  assert.deepEqual(mixed.protectedFiles,['verify.cjs']);
  assert.equal(plan('实现模块。严禁修改 verify.cjs、安装依赖或发布。确认未安装依赖，未发布。')[0].readOnly,false);
  assert.deepEqual(task.denied,{install:true,network:true,publish:true});
  assert.throws(()=>plan('先安装依赖。'),/禁止安装/);
  assert.throws(()=>plan('执行 npm publish。'),/禁止发布/);
  assert.throws(()=>plan('执行 git clone。'),/禁止联网/);
  assert.throws(()=>plan('不修改 verify.cjs。',['locker.cjs','verify.cjs']),/保护范围冲突/);
});

test('实测说明不覆盖金额、单位、类型或矛盾信息', () => {
  const item={input:'fee(136)',expected:'850 分'};
  const exact=observedCase(item,'fee(136) 实测返回 850，类型为 number，单位为分；命中封顶');
  assert.equal(exact.comparable,true);
  assert.equal(exact.status,'observed');
  assert.match(exact.explanation,/命中封顶/);
  assert.equal(observedCase(item,'fee(136) 实测返回 850，单位为元').status,'pending');
  assert.equal(observedCase(item,'fee(136) 实测返回 900，单位为分').status,'mismatch');
  assert.equal(observedCase(item,'实测返回 850 分；实际返回 900 分').comparable,false);
  assert.equal(observedCase(item,'实测返回 850 分，类型为 boolean').comparable,false);
  assert.equal(observedCase({input:'fee("46")',expected:'null'},'fee("46") 实测返回 null，类型为 object（空值）；字符串输入被正确拒绝').comparable,true);
});
