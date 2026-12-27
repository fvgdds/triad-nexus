import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {NexusStore} from '../src/server/store.mjs';
import {CollabEngine} from '../src/server/orchestrator/collab-engine.mjs';
import {nodeTeamSpec} from '../src/server/orchestrator/node-team.mjs';
import {regressionTests,proveRegression,scratchPair} from '../src/server/orchestrator/repair-proof.mjs';
import {deliveryContract} from '../src/server/orchestrator/delivery-contract.mjs';
import {requiredChecks} from '../src/server/orchestrator/acceptance.mjs';

const request='离线开发。修复现有模块。只交付 double.cjs 和 double.test.cjs。测试文件只追加回归测试。具名导出同步函数 double(n)，整数返回两倍，否则返回 null。保留旧接口。必须运行 node --test double.test.cjs。';
const js='double.cjs',spec='double.test.cjs';
const ref='function triadReference(n) { return Number.isInteger(n) ? n + n : null; }';
const good="exports.FORMAT='keep'; exports.double=n=>Number.isInteger(n)?n*2:null;";
const old="// private bug\nexports.FORMAT='keep'; exports.double=n=>n===3?9:(Number.isInteger(n)?n*2:null);";
const original="\uFEFF'use strict';\r\nconst test=require('node:test');\r\nconst {double}=require('./double.cjs');\r\ntest('legacy',()=>require('node:assert/strict').equal(double(1),2));\r\n// no newline";
const script="const test=require('node:test');const {double}=require('./double.cjs');test('regression',()=>require('node:assert/strict').equal(double(3),6));";
const file=(f,s)=>'<TRIAD_FILE path="'+f+'">\n'+s+'\n</TRIAD_FILE>\n';
const probes=(works=false)=>'<TRIAD_PROBES>'+JSON.stringify([[works?1:3,works?2:6],['x',null]].map(([x,expected])=>({fn:'double',args:[x],expected})))+'</TRIAD_PROBES>';

async function fixture(t,mode) {
  const tmp=await fs.realpath(os.tmpdir());
  const dir=await fs.mkdtemp(path.join(tmp,'triad-real-repair-'));
  const store=new NexusStore(dir);
  await store.init();
  const room=store.getRoom('room-main-collab');
  const solo=mode==='solo'||mode==='matrix-solo';
  const matrix=mode.startsWith('matrix');
  const dual=mode.startsWith('matrix-dual');
  await store.updateRoomConfig(room.id,{memberIds:solo?['codex']:['codex','agy'],leadId:'codex',pinnedCommanderId:'codex',parallelTests:dual,planReview:mode.startsWith('plan'),autoPeerReview:!solo});
  const work=room.workspaceDir;
  const source=mode==='throw'?old.replace('n===3?9:',"n===3?(()=>{throw Error('crash')})():"):old;
  const legacy=mode==='already-red'?original.replace('double(1),2','double(3),6'):original;
  const read=f=>fs.readFile(path.join(work,f),'utf8');
  const write=(f,s)=>fs.writeFile(path.join(work,f),s);
  await write(js,source);await write(spec,legacy);
  const idle=Promise.withResolvers(),both=Promise.withResolvers(),calls=[];
  store.on('event',e=>{if(e.type==='room:phase'&&e.phase==='idle')idle.resolve()});
  const engine=new CollabEngine({store,arsenal:{formatSharedArsenalPrompt:()=>''},discoverNativeServices:()=>[],
    researchProject:async()=>({queries:[]}),invokeAgent:async o=>{
      const role=room.messages.findLast(m=>m.streaming&&m.senderId===o.agentId)?.roleTag;
      calls.push({role,agent:o.agentId,text:o.prompt,cwd:o.workspaceDir});
      if(solo || calls.length===2)both.resolve();
      await both.promise;
      const extra=mode.startsWith('matrix-press')||mode==='matrix-solo' ?
        '<TRIAD_PRESSURE>'+(mode==='matrix-press-bad'?'[[1,2]]':'[[3],[9],[9],[-7]]')+'</TRIAD_PRESSURE>':'';
      if(dual && role==='实现与配套测试'){
        const gen='function triadSample(i){return [-i-50]}';
        const mine=ref+(mode==='matrix-dual-conflict'?'':'');
        return {text:file(js,good)+file(spec,script+'\n'+mine+'\n'+gen)+
          probes().replace('"x"','5').replace('"expected":null','"expected":10')};
      }
      if(dual && role==='独立测试与出题'){
        const ref2=mode==='matrix-dual-conflict'?ref.replace('n + n','n === 67 ? 0 : n + n'):ref;
        return {text:file(spec,ref2+'\nfunction triadSample(i){return [i+60]}')+probes()};
      }
      if(matrix && role==='独立实现'){
        const own=[{fn:'double',args:[5],expected:mode.includes('dispute')?11:10},{fn:'double',args:[2],expected:4}];
        return {text:file(js,good)+'<TRIAD_PROBES>'+JSON.stringify(own)+'</TRIAD_PROBES>'+extra};
      }
      if(matrix && (role==='独立测试与出题' || role==='实现与配套测试')){
        const ref=mode==='matrix-target'?'function triadReference(n){return double(n)}':
          'function triadReference(n){return Number.isInteger(n)?n+n:null}';
        const generator=mode==='matrix-unstable'?'let j=0;\nfunction triadSample(){return [++j]}':
          mode==='matrix-missing'?'':'function triadSample(i,seeds){return [i+seeds.length]}';
        return {text:(solo?file(js,good):'')+file(spec,script+'\n'+ref+'\n'+generator)+probes()+(solo?extra:'')};
      }
      if(matrix && role==='独立复算预期'){
        assert.ok(!o.prompt.includes('"expected"')&&!o.prompt.includes('triadReference'));
        return {text:mode==='matrix-dispute-reject'?'有争议':'<TRIAD_RECOUNT>[10]</TRIAD_RECOUNT>'};
      }
      if(role==='独立方案' && mode==='plan-refusal' && o.agentId==='codex')return {text:JSON.stringify({plan:'暂停评审。',risk:'模型变体无法确认。'})};
      if(role==='独立方案')return {text:JSON.stringify({plan:'policy-'+o.agentId,risk:'negative'})};
      if(role==='互审对方方案')return {text:JSON.stringify({
        critique:'check sign',args:o.agentId==='agy'?[-7]:[3],path:[],expected:o.agentId==='agy'?-14:6
      })};
      const fix=mode==='surface'?good.replace("'keep'","'lost'"):mode==='default'?'module.exports=function double(n){return n*2}':good;
      if(role==='按原题修复')return {text:file(js,fix)};
      if(role==='实现与配套测试')return {text:file(js,fix)+file(spec,script)+probes()};
      if(role==='独立实现') {
        if(mode==='user')await write(spec,'// manual revision');
        const extra=['shared','owner-only','conflict'].includes(mode)
          ?probes().replace('"x"','5').replace('"expected":null','"expected":10')
            .replace('"expected":6','"expected":'+(mode==='conflict'?8:6)):'';
        return {text:file(js,mode==='retry'?old:fix)+extra};
      }
      if(role==='独立测试与出题')return {text:file(spec,mode==='reference'?ref+'\n'+script:mode==='bad-reference'?ref.replace('n + n','n')+'\n'+script:mode==='weak'?"require('node:test')('weak',()=>{})":script)+
        (mode==='scope'?file(js,'module.exports={}'): '')+probes(mode==='no-witness'||mode==='owner-only')};
      throw Error('unexpected '+role);
    }});
  t.signal.addEventListener('abort',()=>{both.resolve();engine.abortRoom(room.id)},{once:true});
  t.after(async()=>{
    await store.flush(true);
    for(const task of room.tasks) {
      const c=task.candidateDirectory;
      if(c && path.dirname(c)===tmp && path.basename(c).startsWith('triad-copy-'))
        await fs.rm(c,{force:true,recursive:true,maxRetries:2});
    }
    await fs.rm(dir,{force:true,recursive:true,maxRetries:2});
  });
  const content=matrix?request.replace('整数返回两倍，否则返回 null','输入为合法 JSON，整数返回两倍，其他值为 null'):request;
  await engine.handleUserMessage(room.id,{content,dispatchStyle:'project'});
  await idle.promise;
  return {run:room.lastRun,card:room.tasks.at(-1),calls,read,write,engine,room,source,legacy};
}

for (const mode of ['pair','solo','already-red','weak','retry','reference'])test('旧版失败与首稿返工分开归因 · '+mode,{timeout:25000},async t=>{
  const {run,card,calls,read,write,engine,room,legacy}=await fixture(t,mode);
  assert.equal(run.result,'verified',run.summary);
  assert.equal(card.regression.stage,'passed');
  if(mode==='reference'){
    assert.ok(card.regression.differential>=8);
    assert.ok(card.jointFinal.test.output.includes('独立参考差分'));
  }
  assert.equal(card.regression.legacy,mode==='already-red'?'failed':'passed');
  assert.equal(card.regression.originalWithTests,'failed');
  assert.equal(card.regression.originalWitness,'failed');
  assert.equal(card.regression.fixedLegacy,'passed');
  assert.equal(card.regression.fixedWitness,'passed');
  assert.equal(card.regression.finalWithTests,'passed');
  assert.equal(card.regression.witnesses.length,1);
  assert.deepEqual(card.regression.witnesses[0],{agent:mode==='solo'?'codex':'agy',fn:'double',args:[3],expected:6,actual:9});
  assert.equal(run.cooperation.improvements.length,mode==='retry'?1:0);
  assert.equal(run.cooperation.tested,mode==='solo'?0:2);
  const testText=await read(spec);
  assert.ok(testText.startsWith(legacy));
  assert.equal(card.regression.prefixBytes,Buffer.byteLength(legacy));
  assert.deepEqual(card.verification.versions,card.jointFinal.versions);
  assert.equal(card.verification.versions.find(x=>x.file===spec).hash,card.regression.appendedHash);
  assert.equal(await read(js),good);
  if(mode!=='solo'){
    const peer=calls.find(c=>c.agent==='agy');
    assert.match(peer.text,/legacy/);
    assert.doesNotMatch(peer.text,/private bug/);
    const writer=calls.find(c=>c.agent==='codex');
    assert.match(writer.text,/private bug/);
    assert.notEqual(writer.cwd,peer.cwd);
    assert.equal(calls.filter(c=>c.agent==='agy').length,1);
  }
  await write(spec,'// hand edited');
  await engine.refreshDelivery(room);
  assert.equal(run.cooperation,null);
  assert.equal(run.result,'incomplete');
});

test('实现席可补题，重合的反例仍由独立席举证，补题不计交叉验证数量',{timeout:25000},async t=>{
  const {run,card,read}=await fixture(t,'shared');
  assert.equal(run.result,'verified',run.summary);
  assert.equal(run.cooperation.tested,2);
  assert.deepEqual(card.regression.witnesses.map(w=>w.agent),['agy']);
  assert.match(await read(spec),/回归 · double · 3/);
});

for(const mode of ['no-witness','surface','default','scope','user','throw','owner-only','conflict','bad-reference'])test('不能把缺证据、接口丢失或无权修改当成修复 · '+mode,{timeout:25000},async t=>{
  const {run,card,read,source,legacy}=await fixture(t,mode);
  assert.equal(run.result,'incomplete',run.summary);
  assert.equal(card.regression.stage,'blocked');
  assert.equal(run.cooperation,null);
  assert.equal(await read(js),source);
  assert.equal(await read(spec),mode==='user'?'// manual revision':legacy);
  if(mode==='bad-reference'){
    assert.equal(card.regression.stage,'blocked');
    assert.match(card.waitReason,/参考算法与手算不符/);
  }
  if(mode==='conflict')assert.match(card.waitReason,/预期冲突/);
  if(mode==='no-witness'||mode==='owner-only')assert.match(card.waitReason,/没有复现/);
  if(mode==='throw')assert.match(card.waitReason,/崩溃/);
  if(mode==='surface')assert.match(card.waitReason,/导出|接口/);
});

test('只有明确保留并追加的成对旧文件可进入修复分工',async t=>{
  const workspace=await fs.mkdtemp(path.join(os.tmpdir(),'triad-select-repair-'));
  t.after(()=>fs.rm(workspace,{recursive:true,force:true}));
  const choose=request=>nodeTeamSpec({workspace,request,contract:deliveryContract(request),mandatory:requiredChecks(request,workspace)});
  await fs.writeFile(path.join(workspace,js),old);
  assert.equal(await choose(request),null);
  await fs.writeFile(path.join(workspace,spec),original);
  assert.equal((await choose(request)).repair,true);
  assert.equal(await choose(request.replace('测试文件只追加回归测试。','')),null);
  assert.equal(await choose(request+'先写测试再实现。'),null);
  assert.equal(await choose(request+'禁止修改 double.cjs。'),null);
});

test('只有题面明确要求数组自有索引时才追加原型反例，普通对象和字符串保持数据语义',()=>{
  const item={moduleFile:js,fn:'double',ownSlots:true,cases:[{fn:'double',args:[[1,2]],expected:3}]};
  const plain=regressionTests(item,{tests:original},script);
  assert.equal(plain.derived,0);
  const strict=regressionTests({...item,checkArrayIndices:true},{tests:original},script);
  assert.equal(strict.derived,1);
  assert.ok(strict.suite.startsWith(original));
  assert.match(strict.witness,/Object\.setPrototypeOf\(list/);
  const untrusted=regressionTests({...item,cases:[{fn:'double',args:[JSON.parse('{"__proto__":42}'),-0],expected:null}]},{tests:original},script);
  assert.match(untrusted.witness,/JSON\.parse/);
  assert.match(untrusted.witness,/__proto__/);
  assert.match(untrusted.witness,/-0/);
});


test('单独篡改旧断言后即便测试内容与待写候选完全一致也不得通过',async()=>{
  const plan={moduleFile:js,testFile:spec};
  const changed=original.replace('double(1),2','double(1),1')+'\n'+script;
  await scratchPair(plan,good,changed,root=>assert.rejects(
    proveRegression({root},plan,{tests:original},{prefixBytes:Buffer.byteLength(original)},{suite:changed}),
    /未完整保留旧测试/));
});

test('差分展开限额、去掉缺少约定的参考算法，并保留两位作者的不同输入',()=>{
  const cases=['peer','owner','challenger'].flatMap((agent,k)=>[0,1,2,3].map(i=>({
    fn:'double',agent,args:[k*100+i,'文字'+k,Array.from({length:2},()=>({x:1})),7,8],expected:i
  })));
  const plan={fn:'double',moduleFile:js,differential:true,cases};
  const build=(spec,added)=>regressionTests(spec,{tests:original},added);
  const {diff,suite,witness}=build(plan,ref);
  assert.ok(diff.count>0 && diff.count<=192);
  const tail=suite.slice(suite.indexOf('const samples = JSON.parse('));
  assert.match(tail,/文字0/);assert.match(tail,/文字1/);assert.match(tail,/文字2/);
  assert.doesNotMatch(witness,/triadReference/);
  assert.equal(build(plan,script).diff,null);
  assert.equal(build({...plan,differential:false},ref).diff,null);
  assert.equal(build({...plan,cases:[{args:['x'],expected:null}]},ref).diff,null);
});

test('互审完整流程 · 两份提案、两个对向反例均先于源码并永久绑定交付测试',{timeout:20000},async t=>{
  const {run,card,calls,read,legacy,room}=await fixture(t,'plan-ok');
  const opinions=room.messages.filter(m=>['独立方案','互审对方方案'].includes(m.roleTag));
  assert.equal(opinions.length,4);
  assert.ok(opinions.every(m=>!m.content.includes('{"')));
  assert.equal(opinions.filter(m=>m.content==='check sign').length,2);
  assert.equal(run.result,'verified',run.summary);
  assert.equal(calls.length,6);
  assert.deepEqual(calls.slice(0,2).map(c=>c.role),['独立方案','独立方案']);
  assert.deepEqual(calls.slice(2,4).map(c=>c.role),['互审对方方案','互审对方方案']);
  for(const c of calls.slice(-2)){
    assert.ok(c.text.includes('policy-codex')&&c.text.includes('policy-agy'));
    assert.ok(c.text.includes('check sign'));
  }
  assert.equal(new Set(calls.map(c=>c.cwd)).size,6);
  assert.equal(card.nodeTeam.debate.reviews.length,2);
  assert.ok(card.nodeTeam.debate.reviews.every(r=>r.agent!==r.target));
  assert.ok(card.regression.reviewBaseline.some(row=>!row.ok));
  assert.ok(card.jointChecks[0].reviews.every(row=>row.ok));
  assert.ok(card.jointFinal.reviews.every(row=>row.ok));
  assert.equal(run.cooperation.improvements.length,0);
  const source=await read(spec);
  assert.ok(source.startsWith(legacy));
  assert.ok(source.includes('双案互审'));
});

test('数据列表中的席位和状态值不算转派命令，独立指令仍须尊重',async t=>{
  const {room}=await fixture(t,'solo');
  const check=s=>nodeTeamSpec({workspace:room.workspaceDir,request:s,contract:deliveryContract(s),
    mandatory:requiredChecks(s,room.workspaceDir)});
  const data=request+'键名 agy、`codex`、dsh，状态 in_progress、`review` 时注意边界。';
  assert.ok(await check(data));
  for(const extra of ['只让 Codex 写实现。','只让反重力做。','只读。','请 Codex 和反重力依次做。'])
    assert.equal(await check(data+extra),null);
});

test('互审收到结构化停止请求后不交换、不分工、不发布',async t=>{
  const {run,calls,read,source,legacy}=await fixture(t,'plan-refusal');
  assert.equal(run.result,'incomplete');
  assert.equal(calls.length,2);
  assert.ok(calls.every(c=>c.role==='独立方案'));
  assert.equal(await read(js),source);
  assert.equal(await read(spec),legacy);
});

for(const mode of ['matrix','matrix-dispute'])test('独立裁判 · '+mode,{timeout:18000},async t=>{
  const {run,card,calls,read,legacy}=await fixture(t,mode);
  assert.equal(run.result,'verified',run.summary);
  assert.equal(calls.length,mode==='matrix'?2:3);
  assert.equal(card.regression.matrix.contributors,2);
  assert.equal(card.regression.matrix.count,1024);
  assert.deepEqual(card.regression.receiptEvents,['draft','test+','peer+','merge','disk+']);
  assert.deepEqual(card.regression.receiptState,['verified','ok','ok',false,true]);
  assert.match(card.jointFinal.test.output,/独立复算 · 1024 次/);
  assert.ok((await read(spec)).startsWith(legacy));
  if(mode==='matrix-dispute'){
    const rows=card.regression.recount;
    assert.equal(rows.status,'confirmed');
    assert.deepEqual(rows.changes,[{fn:'double',args:[5],prior:11,recounted:10}]);
  }
});
for(const mode of ['matrix-target','matrix-missing','matrix-unstable','matrix-dispute-reject'])
test('独立裁判 · 拒绝 '+mode,{timeout:18000},async t=>{
  const {run,read,source,legacy}=await fixture(t,mode);
  assert.equal(run.result,'incomplete');
  assert.equal(await read(js),source);
  assert.equal(await read(spec),legacy);
});

for(const mode of ['matrix-press','matrix-solo'])test('同额独立验证 · '+mode,{timeout:18000},async t=>{
  const {run,card,calls,read,legacy}=await fixture(t,mode);
  assert.equal(run.result,'verified',run.summary);
  const solo=mode==='matrix-solo';
  assert.equal(calls.length,solo?1:2);
  assert.equal(!!card.nodeTeam.selfCheck,solo);
  assert.equal(card.regression.matrix.contributors,solo?1:2);
  assert.deepEqual(card.jointFinal.coverage,{count:1024,generated:1022,supplement:2,additional:1,distinct:1023,...(solo?{selected:0}:{})});
  assert.deepEqual(card.jointChecks[0].coverage,card.jointFinal.coverage);
  assert.equal(!!card.regression.receiptEvents,!solo);
  assert.ok((await read(spec)).startsWith(legacy));
});
test('补充输入只能传数据，错误参数不得进入交付',{timeout:18000},async t=>{
  const {run,read,source,legacy}=await fixture(t,'matrix-press-bad');
  assert.equal(run.result,'incomplete');
  assert.equal(await read(js),source);
  assert.equal(await read(spec),legacy);
});

test('双人补盲 · 两套算法相互复算，预算相同，首稿隔离',{timeout:18000},async t=>{
  const {run,card,calls,read,legacy}=await fixture(t,'matrix-dual');
  assert.equal(run.result,'verified',run.summary);
  assert.equal(calls.length,2);
  assert.equal(card.nodeTeam.parallelTests,true);
  assert.deepEqual(card.nodeTeam.testAuthors,['codex','agy']);
  assert.equal(card.jointFinal.coverage.distinct,1024);
  assert.equal(card.jointFinal.coverage.count,1024);
  assert.ok((await read(spec)).startsWith(legacy));
  assert.match(await read(spec),/两份参考算法分歧/);
});
test('双人补盲 · 仅在生成样例分歧时禁止发布',{timeout:18000},async t=>{
  const {run,read,source,legacy}=await fixture(t,'matrix-dual-conflict');
  assert.equal(run.result,'incomplete');
  assert.equal(await read(js),source);
  assert.equal(await read(spec),legacy);
});

test('双人补盲 · 不因有同伴而缩减主创的完整单席任务',{timeout:30000},async t=>{
  const a=await fixture(t,'matrix-solo');
  const b=await fixture(t,'matrix-dual');
  const brief=({calls})=>{
    const lead=calls.find(c=>c.agent==='codex');
    assert.equal(lead.role,'实现与配套测试');
    const i=lead.text.indexOf('离线独立作答。');
    const j=lead.text.lastIndexOf('</TRIAD_PROBES>');
    assert.ok(i>=0 && j>i);
    return lead.text.slice(i,j+15);
  };
  assert.equal(brief(a),brief(b));
  assert.match(brief(b),/同时负责实现和测试/);
  assert.match(brief(b),/triadInvariant/);
  assert.ok(b.calls.find(c=>c.agent==='agy').text.includes('你只负责独立验收'));
});
