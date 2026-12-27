import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { NexusStore } from '../src/server/store.mjs';
import { CollabEngine } from '../src/server/orchestrator/collab-engine.mjs';
import { createCandidate, checkpointCandidate, restoreCandidate, disposeCandidate } from '../src/server/orchestrator/candidate.mjs';
import { fileVersions } from '../src/server/orchestrator/task-files.mjs';

test('候选补验仅接受同轮已提交的兄弟文件，基线冲突解除后无需作者重写',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'triad-resume-team-'));
  const store=new NexusStore(root);
  await store.init();
  const room=store.getRoom('room-main-collab');
  const workspace=room.workspaceDir;
  const kept=new Set();
  t.after(async()=>{
    await store.flush(true);
    for (const p of kept) {
      if(path.dirname(p)===await realpath(tmpdir()) && path.basename(p).startsWith('triad-copy-')) {
        await rm(p,{recursive:true,force:true,maxRetries:2});
      }
    }
    await rm(root,{recursive:true,force:true,maxRetries:2});
  });
  await store.updateRoomConfig(room.id,{memberIds:['agy','codex'],autoPeerReview:false,pinnedCommanderId:'agy'});
  const cards=[
    {key:'main',title:'网页',description:'制作网页。',files:['index.html'],independent:true,assignee:'agy',acceptance:'页面可打开'},
    {key:'notes',title:'说明',description:'制作说明。',files:['notes.txt'],independent:true,assignee:'codex',acceptance:'内容可读'}
  ];
  const goal='创建 index.html 和 notes.txt。禁止联网。不要安装依赖。';
  const page='<html><title>验收</title><button>完成</button></html>';
  const writes=[], reviews=[];
  const started=Promise.withResolvers();
  let online=false;
  const carrier=async o=>{
    const role=room.messages.findLast(m=>m.streaming && m.senderId===o.agentId)?.roleTag;
    if(role==='拆分任务') return {text:'<TASKS_JSON>'+JSON.stringify(cards)+'</TASKS_JSON>'};
    if(/执行|修改/.test(role)) {
      const main=role.includes('网页');
      if(main) started.resolve();
      else await Promise.race([started.promise,delay(2000,undefined,{ref:false})]);
      writes.push(role);
      const entry=main?{file:'index.html',content:page}:{file:'notes.txt',content:'说明'};
      return {text:'<FILES_JSON>'+JSON.stringify([entry])+'</FILES_JSON>'};
    }
    if(role==='集成验收'){
      await readFile(path.join(o.workspaceDir,'notes.txt'));
      o.onStreamUpdate({stepUpdate:{id:'read',command:'cat notes.txt',status:'done',exitCode:0}});
      return {text:'[[DELIVERY: pass]] [[VERIFY: cat notes.txt]]'};
    }
    throw Error('意外调用 '+role);
  };
  const engine=new CollabEngine({store,invokeAgent:carrier,
    arsenal:{formatSharedArsenalPrompt:()=>''},discoverNativeServices:()=>[],
    researchProject:async()=>({queries:[]}),
    checkBrowser:async spec=>{
      if (!online) return {status:'environment',reason:'模拟浏览器未就绪'};
      if(!spec.probe) reviews.push(await readFile(path.join(spec.root,'notes.txt'),'utf8'));
      return {status:'passed',checks:{desktop:1280}};
    }});
  async function run(content) {
    await engine.handleUserMessage(room.id,{content,dispatchStyle:'project'});
    for(let n=0;n<600 && engine.isRoomBusy(room.id);n++) await delay(20);
    assert.equal(engine.isRoomBusy(room.id),false);
    for(const task of room.tasks) if(task.candidateDirectory) kept.add(task.candidateDirectory);
    return room.tasks.find(t=>t.runId===room.lastRun.runId && t.title==='网页');
  }
  const memo=path.join(workspace,'memo.txt');
  await writeFile(memo,'用户原文');
  const first=await run(goal);
  assert.ok(first.checkpoint,room.lastRun.summary);
  assert.equal(await readFile(path.join(workspace,'notes.txt'),'utf8'),'说明');
  await assert.rejects(readFile(path.join(first.candidateDirectory,'notes.txt')),/ENOENT/);
  online=true;
  await writeFile(memo,'另有编辑');
  const blocked=await run('继续');
  assert.equal(room.lastRun.result,'incomplete');
  assert.ok(blocked.checkpoint);
  assert.equal(blocked.verification,null);
  assert.equal(await readFile(memo,'utf8'),'另有编辑');
  await assert.rejects(readFile(path.join(workspace,'index.html')),/ENOENT/);
  await writeFile(memo,'用户原文');
  const last=await run('继续');
  assert.equal(room.lastRun.result,'verified',room.lastRun.summary);
  assert.equal(last.verification.versions[0].hash,first.verification.versions[0].hash);
  assert.equal(writes.length,2);
  assert.deepEqual(reviews,['说明','说明']);
  assert.equal(await readFile(path.join(workspace,'index.html'),'utf8'),page);
});

test('不能用已提交的兄弟回执掩盖人工修改或候选越界',async t=>{
  const workspace=await mkdtemp(path.join(tmpdir(),'triad-resume-files-'));
  const copies=[];
  t.after(async()=>{
    for(const copy of copies) await disposeCandidate(copy);
    await rm(workspace,{recursive:true,force:true,maxRetries:2});
  });
  const notes=path.join(workspace,'notes.txt');
  await writeFile(notes,'旧版本');
  const copy=await createCandidate(workspace);
  copies.push(copy);
  await writeFile(path.join(copy.directory,'index.html'),'页面');
  const saved=await checkpointCandidate(copy);
  await writeFile(notes,'新版本');
  const options={files:['index.html'],siblings:await fileVersions(workspace,['notes.txt'])};
  await assert.rejects(restoreCandidate(workspace,saved),/基线冲突/);
  await writeFile(notes,'队友提交后用户又改动');
  await assert.rejects(restoreCandidate(workspace,saved,null,options),/基线冲突/);
  await writeFile(notes,'新版本');
  await writeFile(path.join(copy.directory,'notes.txt'),'候选越界');
  await assert.rejects(restoreCandidate(workspace,saved,null,options),/候选文件已改变/);
  const outside=await checkpointCandidate(copy);
  await assert.rejects(restoreCandidate(workspace,outside,null,options),/基线冲突/);
  await writeFile(path.join(copy.directory,'notes.txt'),'旧版本');
  const restored=await restoreCandidate(workspace,saved,null,options);
  copies.unshift(restored);
  assert.equal(await readFile(path.join(restored.directory,'notes.txt'),'utf8'),'新版本');
  assert.equal(await readFile(path.join(restored.directory,'index.html'),'utf8'),'页面');
  copies.pop(); // disposeCandidate(restored) also retires its unchanged original.
});
