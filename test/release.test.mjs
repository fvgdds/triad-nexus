import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, readdir, mkdir, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { NexusStore } from '../src/server/store.mjs';
import { CollabEngine } from '../src/server/orchestrator/collab-engine.mjs';
import { bindWorkspace, assertWorkspace, fileVersions, matchVersions } from '../src/server/orchestrator/task-files.mjs';
import { PersistentDaemonPool } from '../src/server/drivers/daemon-pool.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'triad-regression-'));
  const store = new NexusStore(root);
  await store.init();
  const room = store.getRoom('room-main-collab');
  t.after(async () => {
    await store.flush(true);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { store, room, root, cwd: room.workspaceDir };
}

test('latest exact check must pass for the requested command', () => {
  const receipt = CollabEngine.prototype._verificationReceipt;
  const ok = {command:'node check.cjs', exitCode:0,status:'done'};
  const fail = {...ok,exitCode:1,output:'failed'};
  const version = {...ok,command:'node --version'};
  const check = (steps, cmd = ok.command) => receipt({rawText:'[[VERIFY: '+cmd+']]',steps},ok.command);
  assert.equal(check([ok,fail]),null);
  assert.equal(check([ok,version],version.command),null);
  assert.equal(check([ok],'node'),null);
  assert.equal(check([ok,{...ok,command:'write index.js'}]),null);
  assert.equal(check([fail,ok]),ok);
});

test('workspace identity, stale file and active switch are checked independently', async t => {
  const {store,room,cwd,root} = await fixture(t);
  const engine = new CollabEngine({store});
  engine.activeControllers.set(room.id,new AbortController());
  await assert.rejects(store.updateRoomConfig(room.id,{workspaceDir:path.join(root,'B')}),/锁定/);
  assert.equal(room.workspaceDir,cwd);
  const identity = await bindWorkspace(cwd);
  await writeFile(path.join(cwd,'x.txt'),'first');
  const hashes = await fileVersions(cwd,['x.txt']);
  await writeFile(path.join(cwd,'x.txt'),'second');
  await assert.rejects(matchVersions(cwd,hashes));
  await rename(cwd,cwd+'-original');
  await mkdir(cwd);
  await assert.rejects(assertWorkspace(identity));
});

test('truncated state restores the latest complete message and preserves original bytes', async t => {
  const {store,room,root} = await fixture(t);
  await store.addMessage(room.id,{senderId:'user',content:'restore me'});
  await store.flush(true);
  await writeFile(store.stateFile,'{broken');
  const next = new NexusStore(root);
  await next.init();
  assert.equal(next.getRoom(room.id).messages.at(-1).content,'restore me');
  const backup = (await readdir(store.dataDir)).find(name => name.includes('preserved-'));
  assert.equal(await readFile(path.join(store.dataDir,backup),'utf8'),'{broken');
});

test('native model refusal keeps original selection', async () => {
  for (const id of ['agy','dsh']) {
    const pool = new PersistentDaemonPool({defaultWorkspaceDir:tmpdir()});
    const original = pool.status[id].selectedModel;
    pool.roomSessions.set(id+':test','sid');
    pool.clients[id] = {alive:true, request:async () => { throw Error('declined'); }};
    await assert.rejects(pool.setAgentModel(id,{modelId:'unavailable'}),/declined/);
    assert.equal(pool.status[id].selectedModel,original);
  }
});

test('quota after a read, independent finding and one bounded integration repair', async t => {
  const {store,room,cwd} = await fixture(t);
  room.autoPeerReview=false;
  room.pinnedCommanderId='codex';
  const counts = {writes:0, integrations:0};
  await writeFile(path.join(cwd,'check.cjs'),"require('node:assert').equal(require('./add.cjs')(2,3),5)");
  const carrier = async options => {
    const report = (command,code) => options.onStreamUpdate({stepUpdate:{
      id:command,command,status:code?'error':'done',exitCode:code
    }});
    if (options.prompt.includes('输出 <TASKS_JSON>')) return {text:'<TASKS_JSON>[{"key":"sum","title":"sum","assignee":"codex","description":"修复 add.cjs","files":["add.cjs"]}]</TASKS_JSON>'};
    if (options.prompt.includes('只读复现，独立判断')) return {text:'[[RESPONSE: accept]] [[EVIDENCE: 2+3 failed]]'};
    if (options.prompt.includes('核对当前工作区的最终集成版本')) {
      counts.integrations++;
      const code=spawnSync(process.execPath,['check.cjs'],{cwd}).status;
      report('node check.cjs',code);
      return {text:code?'[[DELIVERY: revise]] [[OWNER: sum]] [[FINDING: addition failed]] [[EVIDENCE: 2+3 produces -1]]':'[[DELIVERY: pass]] [[VERIFY: node check.cjs]]'};
    }
    assert.equal(options.readOnly,false);
    if (options.agentId==='codex') {
      report('cat check.cjs',0);
      throw Error('usage limit');
    }
    counts.writes++;
    await writeFile(path.join(options.workspaceDir,'add.cjs'), 'module.exports=(a,b)=>a'+(counts.writes===1?'-':'+')+'b');
    report('node --check add.cjs',spawnSync(process.execPath,['--check','add.cjs'],{cwd:options.workspaceDir}).status);
    return {text:'[[RESULT: verified]] [[VERIFY: node --check add.cjs]]'};
  };
  const engine=new CollabEngine({store,daemonPool:{getModelDisplayLabel:()=> 'test',runTurn:carrier},invokeAgent:carrier,
    researchProject:async()=>({queries:[]}),discoverNativeServices:()=>[],arsenal:{formatSharedArsenalPrompt:()=>''}});
  await engine.handleUserMessage(room.id,{content:'修复 add.cjs，要求 node check.cjs 通过',dispatchStyle:'project'});
  for (let i=0;i<500 && engine.isRoomBusy(room.id);i++) await delay(20);
  assert.equal(room.lastRun?.result,'verified',room.lastRun?.summary);
  assert.equal(room.tasks[0].handoffFrom,'codex');
  assert.equal(room.tasks.length,1);
  assert.deepEqual(counts,{writes:2,integrations:2});
  assert.deepEqual(room.tasks[0].feedback.map(item=>item.verdict),['revise','accept']);
  assert.equal(spawnSync(process.execPath,['check.cjs'],{cwd}).status,0);
  await writeFile(path.join(cwd,'add.cjs'),'module.exports=()=>0');
  await engine.refreshDelivery(room);
  assert.equal(room.lastRun.result,'incomplete');
  assert.equal(room.tasks[0].status,'unknown');
});

test('required command contracts retain runners and arguments, reject partial matches and unknown syntax', async () => {
  const { requiredChecks,verifySteps } = await import('../src/server/orchestrator/acceptance.mjs');
  const commands = ['npm test','npm run test:unit','pnpm test','yarn test','pytest -q','python -m pytest tests/order.py','node order.test.cjs','node --test order.test.cjs'];
  for (const command of commands) {
    const checks=requiredChecks('必须通过 '+command,'sample');
    assert.equal(checks.length,1,command);
    assert.equal(checks[0].command,command);
    assert.equal(checks[0].workspace,'sample');
    assert.equal(verifySteps([{command:'node smoke.cjs',status:'done',exitCode:0}],checks)[0].status,'pending');
  }
  assert.ok(requiredChecks('验收命令 '+String.fromCharCode(96)+'custom-check foo'+String.fromCharCode(96),'sample')[0].reason);
  assert.equal(requiredChecks('禁止执行 npm test','sample').length,0);
  assert.ok(requiredChecks('必须运行 custom-check foo','sample')[0].reason);
});

test('blind comparison recommends the pair when it beats the team despite a win over solo', async t => {
  const {root}=await fixture(t);
  const key=[];
  const ratings=[];
  for(const group of ['codex','agy','dsh','pair','team']) {
    for (let i=1;i<=3;i++) {
      const id=group+i;
      key.push({task:'orders',repeat:i,id,group,passed:true,cost:group==='team'?3:2});
      const scores=group==='team'?[4,4,4,4,4]:group==='pair'?[5,4,5,4,4]:[3,4,3,4,4];
      ratings.push({id,scores,preferred:id==='team1'});
    }
  }
  await writeFile(path.join(root,'key.json'),JSON.stringify(key));
  const ballots=[];
  for (let i=0;i<3;i++) {
    const file=path.join(root,i+'.json');
    await writeFile(file,JSON.stringify({reviewer:'reviewer'+i,ratings}));
    ballots.push(file);
  }
  const result=spawnSync(process.execPath,[path.join(import.meta.dirname,'../tools/quality.mjs'),'score',root,...ballots],{encoding:'utf8',windowsHide:true});
  assert.equal(result.status,0,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.equal(report.wins,0);
  assert.equal(report.winsAgainstSolo,1);
  assert.equal(report.results[0].pairDelta,-10);
  assert.equal(report.results[0].pairCostDelta,3);
  assert.equal(report.results[0].recommended,'pair');
});

for (const [name,command,mode,expected] of [
  ['npm failure then smoke','npm test','wrong','incomplete'],
  ['node failure then smoke','node order.test.cjs','wrong','incomplete'],
  ['npm valid','npm test','correct','verified'],
  ['npm failure, fix and same test','npm test','repair','verified'],
  ['invented success caught by independent run','npm test','invented','incomplete']
]) test('order · '+name,async t=>{
  const {store,room,cwd}=await fixture(t);
  
  await writeFile(path.join(cwd,'package.json'),JSON.stringify({name:'order',scripts:{test:'node order.test.cjs'}}));
  await writeFile(path.join(cwd,'order.test.cjs'),"require('node:assert/strict').equal(require('./price.cjs')(105,3),315)");
  await writeFile(path.join(cwd,'smoke.cjs'),"require('node:assert/strict').equal(typeof require('./price.cjs'),'function')");
  let turn=0;
  const log=[];
  const driver=async options=>{
    const cwd=options.workspaceDir;
    const product=path.join(cwd,'price.cjs');
    if (++turn===1) return {text:'<TASKS_JSON>'+JSON.stringify([{
      title:'Order',description:'Fix price.cjs',files:['price.cjs'],assignee:'codex',acceptance:command+' 必须通过'
    }])+'</TASKS_JSON>'};
    const report=cmd=>{
      const run=cmd==='npm test'
        ? (process.platform==='win32' ? spawnSync('cmd.exe',['/d','/c','npm.cmd test'],{cwd,windowsHide:true}) :
            spawnSync('npm',['test'],{cwd}))
        : spawnSync(process.execPath,[cmd.split(' ')[1]],{cwd});
      assert.ifError(run.error);
      log.push([cmd,run.status]);
      const exitCode=mode==='invented'?0:run.status;
      options.onStreamUpdate({stepUpdate:{id:'event-'+log.length,command:cmd,status:exitCode?'error':'done',exitCode}});
    };
    if (turn===2) {
      await writeFile(product,'module.exports=(p,n)=>p+n');
      if (mode==='wrong'||mode==='repair') report(command);
      if (mode==='correct'||mode==='repair') await writeFile(product,'module.exports=(p,n)=>p*n');
    }
    const last=mode==='wrong'?'node smoke.cjs':command;
    report(last);
    return {text:(turn===2?'[[RESULT: verified]]':'[[DELIVERY: pass]]')+' [[VERIFY: '+last+']]'};
  };
  const engine=new CollabEngine({store,invokeAgent:driver,researchProject:async()=>({queries:[]}),
    discoverNativeServices:()=>[],arsenal:{formatSharedArsenalPrompt:()=>''}});
  await engine.handleUserMessage(room.id,{content:'@Codex 修复订单，必须通过 '+command,dispatchStyle:'project'});
  for(let i=0;i<3000 && engine.isRoomBusy(room.id);i++) await delay(20);
  assert.equal(room.lastRun?.result,expected,room.lastRun?.summary);
  const check=room.lastRun.mandatory[0];
  assert.equal(check.command,command);
  if(mode==='repair') assert.deepEqual(log.map(e=>e[1]),[1,0,0]);
  if(mode!=='wrong'){
    assert.equal(check.source,'platform');
    assert.equal(check.exitCode,expected==='verified'?0:1);
    assert.equal(check.versions[0].file,'price.cjs');
  }
});

test('room membership persists, is isolated, rejects invalid choices and protects queued work', async t => {
  const {store, room, root} = await fixture(t);
  const other = await store.createRoom({mode:'collab'});
  const engine = new CollabEngine({store});
  const choose = memberIds => store.updateRoomConfig(room.id, {memberIds});
  await store.updateRoomConfig(room.id, {pinnedCommanderId:'dsh'});
  await choose(['agy','codex']);
  assert.equal(room.pinnedCommanderId, null);
  assert.equal(room.commanderId, null);
  assert.equal(store.roomMembers(other).length, 3);
  const recovered = new NexusStore(root);
  await recovered.init();
  assert.deepEqual(recovered.getRoom(room.id).memberIds, ['agy','codex']);
  for (const ids of [[], ['agy','agy'], ['missing'], 'codex']) {
    await assert.rejects(choose(ids), {status:400});
  }
  await assert.rejects(store.updateRoomConfig(room.id,{pinnedCommanderId:'dsh'}), {status:400});
  await assert.rejects(engine.handleUserMessage(room.id,{content:'@DeepSeek 开始'}), /未参与/);
  assert.equal(room.messages.length,0);
  await choose(['agy']);
  engine.activeControllers.set(room.id, new AbortController());
  engine.daemonPool = {steerCodexTurn:async()=>assert.fail('excluded Codex was contacted')};
  const result = await engine.handleUserMessage(room.id,{content:'补充',delivery:'now'});
  assert.ok(result.queued);
  await assert.rejects(choose(['codex']), {status:409});
  engine.abortRoom(room.id);
  engine.activeControllers.delete(room.id);
  await store.updateCharter('agy',{enabled:false});
  await assert.rejects(choose(['agy']), {status:400});
  await assert.rejects(engine.continueGroupBanter(room.id), /没有可用成员/);
  await choose(null);
  assert.deepEqual(store.roomMembers(room),['codex','dsh']);
});

test('discussion and continuation stay inside each of the seven possible teams', {timeout:15000}, async t => {
  const {store,room} = await fixture(t);
  const engine = new CollabEngine({store});
  const calls = [];
  engine._runAgentTurn = async ({agentId}) => {
    calls.push(agentId);
    return {rawText:'[[NEXT: dsh]]'};
  };
  for (let mask=1;mask<8;mask++) {
    const memberIds = ['agy','codex','dsh'].filter((id,i)=>mask & (1<<i));
    await store.updateRoomConfig(room.id,{memberIds});
    calls.length=0;
    await engine.handleUserMessage(room.id,{content:'讨论一下',dispatchStyle:'roundtable'});
    for (let i=0; i<100 && engine.isRoomBusy(room.id); i++) await delay(10);
    assert.equal(engine.isRoomBusy(room.id),false);
    assert.deepEqual(new Set(calls),new Set(memberIds));
    calls.length=0;
    await engine.continueGroupBanter(room.id);
    for (let i=0; i<100 && engine.isRoomBusy(room.id); i++) await delay(10);
    assert.equal(engine.isRoomBusy(room.id),false);
    assert.ok(calls.length && calls.every(id=>memberIds.includes(id)));
  }
});

test('a two-person project rejects outside assignment throughout execution, blind review and integration', async t=>{
  const {store,room,cwd}=await fixture(t);
  await store.updateRoomConfig(room.id,{memberIds:['agy','codex'],pinnedCommanderId:'agy'});
  const calls=[];
  const driver=async ({agentId,prompt,onStreamUpdate,workspaceDir:cwd})=>{
    calls.push(agentId);
    if (prompt.includes('输出 <TASKS_JSON>')) {
      return {text:'<TASKS_JSON>'+JSON.stringify([{key:'sum',title:'求和',description:'实现求和',
        files:['add.cjs'],assignee:'dsh',reviewer:'dsh',acceptance:'node check.cjs'}])+'</TASKS_JSON>'};
    }
    if (prompt.includes('尚未看到作者实现')) {
      return {text:'[[CASE: 0+0 | 0]]\n[[CASE: -1+2 | 1]]'};
    }
    if (prompt.includes('结尾附 [[REVIEW: pass]]')) {
      const proc=spawnSync(process.execPath,['review.cjs'],{cwd,encoding:'utf8'});
      onStreamUpdate({stepUpdate:{id:'probe',command:'node review.cjs',status:proc.status?'error':'done',exitCode:proc.status,output:proc.stdout}});
      const [zero,one]=proc.stdout.trim().split(',');
      return {text:'[[ACTUAL: '+zero+']] [[ACTUAL: '+one+']] [[REVIEW: pass]]'};
    }
    const final = prompt.includes('核对当前工作区的最终集成版本');
    if (!final) await writeFile(path.join(cwd,'add.cjs'),'module.exports=(a,b)=>a+b');
    const exitCode=spawnSync(process.execPath,['check.cjs'],{cwd}).status;
    onStreamUpdate({stepUpdate:{id:'check',command:'node check.cjs',exitCode,status:exitCode?'error':'done'}});
    return {text:(final?'[[DELIVERY: pass]]':'[[RESULT: verified]]')+' [[VERIFY: node check.cjs]]'};
  };
  await writeFile(path.join(cwd,'review.cjs'),"const sum=require('./add.cjs');console.log([sum(0,0),sum(-1,2)].join(','))");
  await writeFile(path.join(cwd,'check.cjs'),"require('node:assert/strict').equal(require('./add.cjs')(1,2),3)");
  const engine=new CollabEngine({store,invokeAgent:driver,researchProject:async()=>({queries:[]}),
    discoverNativeServices:()=>[],arsenal:{formatSharedArsenalPrompt:()=>''}});
  await engine.handleUserMessage(room.id,{content:'编写加法，必须通过 node check.cjs',dispatchStyle:'project'});
  for(let i=0;i<1000 && engine.isRoomBusy(room.id);i++) await delay(20);
  assert.equal(room.lastRun?.result,'verified',room.lastRun?.summary);
  assert.deepEqual(calls,['agy','agy','codex','codex','codex']);
  assert.equal(room.tasks[0].challenges[0].ready,true);
  assert.deepEqual(room.lastRun.members,['agy','codex']);
});

test('a solo team pauses an over-tier card even when stronger agents are globally enabled', async t=>{
  const {store,room}=await fixture(t);
  await store.updateRoomConfig(room.id,{memberIds:['dsh']});
  const calls=[];
  const engine=new CollabEngine({store,researchProject:async()=>({queries:[]}),
    discoverNativeServices:()=>[],arsenal:{formatSharedArsenalPrompt:()=>''},invokeAgent:async ({agentId})=>{
      calls.push(agentId);
      return {text:'<TASKS_JSON>[{"title":"Design","description":"Review interfaces","difficulty":"S","assignee":"agy","reviewer":"codex","readOnly":true}]</TASKS_JSON>'};
    }});
  await engine.handleUserMessage(room.id,{content:'检查接口设计',dispatchStyle:'project'});
  for (let i=0;i<500 && engine.isRoomBusy(room.id);i++) await delay(20);
  assert.deepEqual(calls,['dsh']);
  assert.equal(room.tasks[0].status,'paused');
  assert.equal(room.tasks[0].reviewer,null);
  assert.equal(room.lastRun.result,'incomplete');
});
