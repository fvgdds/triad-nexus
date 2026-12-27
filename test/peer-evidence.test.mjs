import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {observedCase,updateIssues} from '../src/server/orchestrator/delivery-contract.mjs';
import {NexusStore} from '../src/server/store.mjs';
import {CollabEngine} from '../src/server/orchestrator/collab-engine.mjs';
import {applyFileResponse} from '../src/server/orchestrator/candidate.mjs';
import {codexCompletedStatus} from '../src/server/drivers/daemon-pool.mjs';

test('Codex 查看截图完成没有 status，仅接受同 ID 同路径的查看事件，不能充当验收命令',()=>{
  const view={id:'a',type:'imageView',path:'mobile-check.png'};
  const start={id:'a',itemType:view.type,command:view.path};
  assert.equal(codexCompletedStatus(view,start),'done');
  assert.equal(view.exitCode,undefined);
  for(const change of [{id:'b'},{path:'other.png'},{type:'commandExecution'},{status:'running'},{path:''}])
    assert.equal(codexCompletedStatus({...view,...change},start),'unknown');
  assert.equal(codexCompletedStatus(view,{...start,itemType:'commandExecution'}),'unknown');
  for(const change of [{error:'no file'},{exitCode:1},{status:'declined'},{status:'failed'}])
    assert.equal(codexCompletedStatus({...view,...change},start),'error');
  assert.equal(codexCompletedStatus({type:'commandExecution',exitCode:0},start),'unknown');
});

test('双人页面交付必须把浏览器出题、执行、候选和正式复验串起来',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'triad-e2e-page-'));
  const store=new NexusStore(root);
  await store.init();
  const room=store.getRoom('room-main-collab');
  await store.updateRoomConfig(room.id,{memberIds:['agy','codex'],pinnedCommanderId:'agy',autoPeerReview:true});
  const seen=[];
  const primary=[];
  t.after(async()=>{
    await store.flush(true);
    await rm(root,{recursive:true,force:true,maxRetries:2});
  });
  const engine=new CollabEngine({store,arsenal:{formatSharedArsenalPrompt:()=>''},discoverNativeServices:()=>[],
    researchProject:async()=>({queries:[]}),
    checkBrowser:async spec=>{
      if(spec.probe)return {status:'passed'};
      if(!spec.scenarios){primary.push(spec.root);return {status:'passed',checks:{desktop:1280}};}
      seen.push(...spec.scenarios);
      return {status:'observed',cases:[{index:0,status:'observed',actual:'32.00元'}]};
    },
    invokeAgent:async o=>{
      const role=room.messages.findLast(m=>m.streaming && m.senderId===o.agentId)?.roleTag;
      if(role==='拆分任务')return {text:'<TASKS_JSON>[{"key":"pos","title":"页面","description":"实现收银台","files":["index.html"],"assignee":"agy","reviewer":"codex","acceptance":"可使用"}]</TASKS_JSON>'};
      if(role.startsWith('执行'))return {text:'<TRIAD_FILE path="index.html">\n<h1>收银台</h1>\n</TRIAD_FILE>'};
      if(role.startsWith('独立出题'))return {text:'[[CASE: UI:+柠茶*2,刷新,应付 | 32元]]\n[[CASE: 页面标题 | 收银台]]'};
      if(role.startsWith('复核')){
        if(!o.prompt.includes('32.00元'))throw Error('未向复核席提供实测结果');
        return {text:'[[ACTUAL: 32元]] [[ACTUAL: 收银台]] [[REVIEW: pass]]'};
      }
      throw Error('unexpected '+role);
    }});
  await engine.handleUserMessage(room.id,{content:'交付 index.html。收银台，柠茶 16 元，刷新恢复。禁止联网。',dispatchStyle:'project'});
  for(let i=0;i<750&&engine.isRoomBusy(room.id);i++)await wait(20);
  assert.equal(room.lastRun.result,'verified',room.lastRun.summary);
  assert.equal(seen.length,2);
  assert.deepEqual(seen[0],seen[1]);
  assert.equal(room.tasks.at(-1).finalPeer.status,'passed');
  assert.equal(primary.length,2);
  assert.notEqual(primary[0],primary[1]);
  assert.equal(room.tasks.at(-1).feedback[0].observations[0].source,'Chromium');
  assert.equal(await readFile(path.join(room.workspaceDir,'index.html'),'utf8'),'<h1>收银台</h1>');
});

test('只读复核拿到同一候选的真实命令回执，unknown 仍须复核，恢复不重写',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'triad-review-result-'));
  const store=new NexusStore(root);
  await store.init();
  const room=store.getRoom('room-main-collab');
  await store.updateRoomConfig(room.id,{memberIds:['agy','codex'],pinnedCommanderId:'agy',autoPeerReview:true});
  const reviewed=[];
  let writes=0;
  t.after(async()=>{
    await store.flush(true);
    await rm(root,{recursive:true,force:true,maxRetries:2});
  });
  await writeFile(path.join(room.workspaceDir,'check.cjs'),"console.log('CHECK_'+(5*11))");
  const engine=new CollabEngine({store,arsenal:{formatSharedArsenalPrompt:()=>''},discoverNativeServices:()=>[],
    researchProject:async()=>({queries:[]}),checkBrowser:async()=>({status:'passed',checks:{desktop:1280}}),
    invokeAgent:async o=>{
      const role=room.messages.findLast(m=>m.streaming && m.senderId===o.agentId)?.roleTag;
      if(role==='拆分任务')return {text:'<TASKS_JSON>[{"key":"page","title":"页面","description":"实现欢迎页","files":["index.html"],"assignee":"agy","reviewer":"codex","acceptance":"node check.cjs"}]</TASKS_JSON>'};
      if(role.startsWith('执行')){writes++;return {text:'<TRIAD_FILE path="index.html">\n<h1>欢迎</h1>\n</TRIAD_FILE>'};}
      if(role.startsWith('独立出题'))return {text:'[[CASE: 首行 | 有]] [[CASE: 中文 | 有]]'};
      if(role.startsWith('复核')){
        reviewed.push(o.prompt);
        return {text:'[[ACTUAL: 有]] [[ACTUAL: 有]] [[REVIEW: '+(reviewed.length===1?'unknown':'pass')+']]'};
      }
      throw Error('unexpected '+role);
    }});
  const run=async content=>{
    await engine.handleUserMessage(room.id,{content,dispatchStyle:'project'});
    for(let i=0;i<750&&engine.isRoomBusy(room.id);i++)await wait(20);
    assert.equal(engine.isRoomBusy(room.id),false);
  };
  await run('交付 index.html。中文欢迎页。禁止联网。禁止修改 check.cjs。必须通过 node check.cjs。');
  assert.equal(room.lastRun.result,'incomplete');
  await assert.rejects(readFile(path.join(room.workspaceDir,'index.html')),{code:'ENOENT'});
  assert.equal(reviewed.length,1,room.lastRun.summary);
  const hash=room.tasks.at(-1).verification.versions[0].hash;
  // Simulate an active native client's cwd lock after a successful merge.
  const blocked=room.tasks.at(-1).candidateDirectory;
  const realRm=fs.rm;
  const lock=t.mock.method(fs,'rm',async (dir,options)=>{
    if(dir===blocked) throw Object.assign(Error('busy'),{code:'EBUSY'});
    return realRm(dir,options);
  });
  try { await run('继续'); } finally { lock.mock.restore(); }
  assert.equal(room.lastRun.result,'verified',room.lastRun.summary);
  const delivered=room.tasks.at(-1);
  assert.equal(delivered.cleanupPending,true);
  assert.equal(delivered.cleanupDirectory,blocked);
  assert.equal(delivered.candidateDirectory,null);
  assert.equal(delivered.checkpoint,null);
  assert.deepEqual(delivered.changedFiles,['index.html']);
  assert.equal(await readFile(path.join(room.workspaceDir,'index.html'),'utf8'),'<h1>欢迎</h1>');
  assert.equal(path.dirname(blocked).toLowerCase(),(await fs.realpath(tmpdir())).toLowerCase());
  assert.match(path.basename(blocked),/^triad-copy-[\w-]+$/);
  await rm(blocked,{recursive:true,force:true,maxRetries:2});
  assert.equal(reviewed.length,2);
  for(const prompt of reviewed){
    assert.ok(prompt.includes('CHECK_55') && prompt.includes('"exitCode":0') && prompt.includes(hash));
  }
  assert.equal(writes,1);
});

test('受限写入保留引号、正则、中文和换行，兼容历史 JSON，不猜测残缺内容',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'triad-blocks-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:2}));
  const files=['index.html','calc.js'];
  const html='<main id="view">\n\t试算</main>\n';
  const js='const re=/\\d+/g;\nconsole.log("ok");';
  const wrap=(file,body)=>'<TRIAD_FILE path="'+file+'">\n'+body+'\n</TRIAD_FILE>';
  assert.ok(await applyFileResponse(root,files,wrap(files[0],html)+'\n'+wrap(files[1],js)));
  assert.equal(await readFile(path.join(root,files[0]),'utf8'),html);
  assert.equal(await readFile(path.join(root,files[1]),'utf8'),js);
  const legacy='<FILES_JSON>[{"file":"calc.js","content":"a\n\tb"}]</FILES_JSON>';
  assert.ok(await applyFileResponse(root,files,legacy));
  assert.equal(await readFile(path.join(root,files[1]),'utf8'),'a\n\tb');
  for(const block of [wrap('../outside.js','bad'),wrap('index.html','duplicate'),
    '<TRIAD_FILE path="calc.js">\ntruncated']) {
    await assert.rejects(applyFileResponse(root,files,wrap('index.html','bad')+'\n'+block));
  }
  await assert.rejects(applyFileResponse(root,files,'<FILES_JSON>[{"file":"index.html",</FILES_JSON>'));
  assert.equal(await readFile(path.join(root,files[0]),'utf8'),html);
});

test('先未测、再测错、再改口，同一版本不允许放行，退回旧版也不行',()=>{
  const issues=[];
  const submit=(hash,actual,agent='codex')=>{
    const versions=[{file:'price.js',hash},{file:'view.html',hash:'same'}];
    if(agent==='dsh') versions.reverse();
    updateIssues(issues,[observedCase({input:'10件',expected:'900分'},actual)],
      {agent,versions,verdict:'pass',evidence:'node check.cjs',trusted:true});
  };
  submit('A','未测');
  submit('A','1000分','dsh');
  submit('A','900分');
  assert.equal(issues[0].first.agent,'codex');
  assert.equal(issues[0].status,'mismatch');
  assert.equal(issues[0].resolution,undefined);
  submit('B','990分');
  submit('B','900分','dsh');
  submit('A','900分');
  assert.equal(issues[0].resolution,undefined);
  submit('C','900分');
  assert.equal(issues[0].resolution.actual,'900分');
});

test('复核未就绪时不覆盖已有文档，继续时重新出题且只写一次',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'triad-hold-'));
  const store=new NexusStore(root);
  await store.init();
  const room=store.getRoom('room-main-collab');
  await store.updateRoomConfig(room.id,{memberIds:['agy','codex'],autoPeerReview:true});
  const source=path.join(room.workspaceDir,'notes.txt');
  await writeFile(source,'用户手稿');
  let ready=false,writes=0;
  t.after(async()=>{
    await store.flush(true);
    for(const task of room.tasks) {
      const dir=task.candidateDirectory;
      if(dir && path.dirname(dir)===tmpdir() && path.basename(dir).startsWith('triad-copy-')){
        await rm(dir,{recursive:true,force:true,maxRetries:2});
      }
    }
    await rm(root,{recursive:true,force:true,maxRetries:2});
  });
  const engine=new CollabEngine({store,arsenal:{formatSharedArsenalPrompt:()=>''},discoverNativeServices:()=>[],
    researchProject:async()=>({queries:[]}),invokeAgent:async o=>{
      const role=room.messages.findLast(m=>m.streaming&&m.senderId===o.agentId)?.roleTag;
      if(role==='拆分任务')return {text:'<TASKS_JSON>[{"key":"n","title":"说明","description":"更新说明","files":["notes.txt"],"assignee":"codex","acceptance":"内容可读"}]</TASKS_JSON>'};
      if(role.startsWith('执行')){writes++;return {text:'<FILES_JSON>[{"file":"notes.txt","content":"已复核版本"}]</FILES_JSON>'};}
      if(role.startsWith('独立出题')) return {text:ready?'[[CASE: 首行 | 有]] [[CASE: 中文 | 有]]':'席位不可用'};
      if(role.startsWith('复核'))return {text:'[[ACTUAL: 有]] [[ACTUAL: 有]] [[REVIEW: pass]]'};
      if(role==='集成验收'){
        await readFile(source);
        o.onStreamUpdate({stepUpdate:{id:'check',command:'cat notes.txt',status:'done',exitCode:0}});
        return {text:'[[DELIVERY: pass]] [[VERIFY: cat notes.txt]]'};
      }
      throw Error('unexpected '+role);
    }});
  const run=async content=>{
    await engine.handleUserMessage(room.id,{content,dispatchStyle:'project'});
    for(let i=0;i<750&&engine.isRoomBusy(room.id);i++)await wait(20);
    assert.equal(engine.isRoomBusy(room.id),false);
  };
  await run('交付 notes.txt。禁止联网。不要安装依赖。');
  assert.equal(room.lastRun.result,'incomplete');
  assert.equal(await readFile(source,'utf8'),'用户手稿');
  assert.ok(room.tasks.at(-1).checkpoint);
  ready=true;
  await run('继续');
  assert.equal(room.lastRun.result,'verified',room.lastRun.summary);
  assert.equal(await readFile(source,'utf8'),'已复核版本');
  assert.equal(writes,1);
});
