import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {collaborationEvidence} from '../src/server/orchestrator/review-proof.mjs';
import {linkedInputs} from '../src/server/orchestrator/repair-differential.mjs';
import {NexusStore} from '../src/server/store.mjs';
import {CollabEngine} from '../src/server/orchestrator/collab-engine.mjs';
import {nodeTeamSpec} from '../src/server/orchestrator/node-team.mjs';
import {deliveryContract} from '../src/server/orchestrator/delivery-contract.mjs';
import {requiredChecks} from '../src/server/orchestrator/acceptance.mjs';

const request="离线开发，禁止联网。修复现有模块。只交付 total.cjs、calc.cjs 和 total.test.cjs。测试文件只追加回归测试。入口具名导出同步纯函数 total(x,y)，必须用 require('./calc.cjs') 调用具名导出 square(x)。两个整数返回平方和，否则返回 null。必须运行 node --test total.test.cjs。";
const original={
  'total.cjs':"// privateEntry\nconst {square}=require('./calc.cjs');exports.total=(x,y)=>square(x)-square(y);",
  'calc.cjs':"// privateCalc\nexports.VER=1;exports.square=x=>x;",
  'total.test.cjs':"const t=require('node:test');t('legacy',()=>require('node:assert').strictEqual(require('./total.cjs').total(1,0),1));\r\n"
};
const impl="const {square}=require('./calc.cjs');exports.total=(x,y)=>Number.isInteger(x)&&Number.isInteger(y)?square(x)+square(y):null;";
const calc="exports.VER=1;exports.square=x=>x*x;";
const added="function triadReference(x,y){return Number.isInteger(x)&&Number.isInteger(y)?x*x+y*y:null;}\nrequire('node:test')('square',()=>require('node:assert').strictEqual(require('./calc.cjs').square(3),9));";
function file(name,text){return '<TRIAD_FILE path="'+name+'">\n'+text+'\n</TRIAD_FILE>\n'}
function probes(x){return '<TRIAD_PROBES>'+JSON.stringify([[x,1],[x+1,x+1]].map(([a,b])=>({fn:'total',args:[a,b],expected:a*a+b*b})))+'</TRIAD_PROBES>'}

async function fixture(t,mode) {
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'triad-three-'));
  const store=new NexusStore(root);
  await store.init();
  const room=store.getRoom('room-main-collab');
  const solo=mode==='solo', calls=[];
  await store.updateRoomConfig(room.id,{memberIds:solo?['codex']:['codex','agy'],leadId:'codex',pinnedCommanderId:'codex',autoPeerReview:!solo});
  const read=f=>fs.readFile(path.join(room.workspaceDir,f),'utf8');
  const write=(f,s)=>fs.writeFile(path.join(room.workspaceDir,f),s);
  for(const [name,value] of Object.entries(original))await write(name,value);
  const idle=Promise.withResolvers(), ready=Promise.withResolvers();
  store.on('event',e=>{if(e.type==='room:phase'&&e.phase==='idle')idle.resolve()});
  const engine=new CollabEngine({store,arsenal:{formatSharedArsenalPrompt:()=>''},discoverNativeServices:()=>[],researchProject:async()=>({queries:[]}),invokeAgent:async opts=>{
    calls.push({agent:opts.agentId,prompt:opts.prompt});
    if(solo || calls.length>=2)ready.resolve();
    await ready.promise;
    if(mode==='model-'+opts.agentId)return {text:'目前无法确认具体模型，已停止，等待授权。'};
    if(mode==='user')await write('calc.cjs','// my new code');
    if(opts.prompt.includes('<TRIAD_RECOUNT>')) {
      assert.equal(opts.agentId,'agy');
      assert.doesNotMatch(opts.prompt,/privateCalc|rejected|999|expected|exports.VER/);
      if(mode.startsWith('blind-')){
        assert.match(opts.prompt,/\[41,2\]/);
        assert.doesNotMatch(opts.prompt,/1685|1686|triadReference|square\(x\)-/);
        return {text:'<TRIAD_RECOUNT>['+(mode==='blind-wrong'?1686:1685)+']</TRIAD_RECOUNT>'};
      }
      return {text:mode==='recompute-refuse'?'有争议':'<TRIAD_RECOUNT>['+(mode==='recompute'?26:mode==='recompute-same'?999:25)+']</TRIAD_RECOUNT>'};
    }
    const retry=calls.length>2;
    const src=mode.startsWith('blind-')&&!retry ? impl.replace('square(x)+square(y)','square(x)+square(y)+(x===41&&y===2?1:0)') : mode==='pretend'?impl.replace('square(x)+square(y)','x*x+y*y'):impl;
    const fixed=mode==='constant'?calc.replace('VER=1','VER=2'):mode==='retry'&&!retry?original['calc.cjs']:calc;
    const code=file('total.cjs',src)+(mode==='missing'?'':file('calc.cjs',fixed));
    const body=mode==='arrow'?"(() => {\n'use strict';\n"+added+"\n})();":mode==='classic'?";(function suite() {\n"+added+"\n}());":mode==='nested'?"function enclosing(){\n"+added+"\n}":added;
    let testText=file('total.test.cjs',body)+(mode.startsWith('recompute')?probes(5).replace('"expected":26','"expected":999'):probes(5))+(mode.startsWith('blind-')?'<TRIAD_SCENARIOS>[[41,2]]</TRIAD_SCENARIOS>':'');
    if(mode.startsWith('format-')){
      testText=testText.replace('},{','}{');
      if(mode==='format-bad')testText=testText.replace('"expected":26','"expected":25');
    }
    if(solo)return {text:code+testText};
    return {text:opts.agentId==='agy'?testText:code+(retry?'':probes(2))};
  }});
  t.signal.addEventListener('abort',()=>{ready.resolve();engine.abortRoom(room.id)},{once:true});
  t.after(async()=>{
    await store.flush(true);
    for(const x of room.tasks) {
      const d=x.candidateDirectory;
      if(d && path.dirname(d)===await fs.realpath(os.tmpdir()) && path.basename(d).startsWith('triad-copy-'))
        await fs.rm(d,{force:true,recursive:true,maxRetries:2});
    }
    await fs.rm(root,{force:true,recursive:true,maxRetries:2});
  });
  await engine.handleUserMessage(room.id,{content:request,dispatchStyle:'project'});
  await idle.promise;
  return {run:room.lastRun,task:room.tasks.at(-1),calls,read,write,room,engine};
}
for(const mode of ['pair','solo','retry','arrow','classic'])test('跨模块旧错到实际联调 · '+mode,{timeout:35000},async t=>{
  const {task,run,read,write,room,engine,calls}=await fixture(t,mode);
  assert.equal(run.result,'verified',run.summary);
  assert.equal(task.jointFinal.helperCalled,true);
  assert.equal(task.regression.before.length,3);
  assert.equal(task.jointFinal.versions.length,3);
  assert.ok((await read('total.test.cjs')).startsWith(original['total.test.cjs']));
  assert.equal(await read('calc.cjs'),calc);
  assert.equal(task.nodeTeam.authors['calc.cjs'],'codex');
  assert.ok(task.regression.differential>0);
  assert.equal(task.regression.crossInputs>0,mode!=='solo');
  assert.equal(run.cooperation.tested,mode==='solo'?0:2);
  assert.equal(run.cooperation.improvements.length,mode==='retry'?2:0);
  if(mode!=='solo'){
    assert.doesNotMatch(calls.find(r=>r.agent==='agy').prompt,/privateEntry|privateCalc/);
    assert.match(calls.find(r=>r.agent==='codex').prompt,/privateCalc/);
  }
  await write('calc.cjs','// later');
  await engine.refreshDelivery(room);
  assert.equal(run.result,'incomplete');
  assert.equal(run.cooperation,null);
});
for(const mode of ['missing','pretend','constant','user','nested'])test('不完整、空引用、常量丢失和并发修改均阻断 · '+mode,{timeout:35000},async t=>{
  const {run,task,read,calls}=await fixture(t,mode);
  assert.equal(run.result,'incomplete',run.summary);
  assert.equal(task.regression.stage,'blocked');
  for(const [k,v] of Object.entries(original))assert.equal(await read(k),mode==='user'&&k==='calc.cjs'?'// my new code':v);
  if(mode==='pretend')assert.match(task.waitReason,/缺少跨模块/);
  if(mode==='constant')assert.match(task.waitReason,/导出|常量/);
  if(mode==='nested'){
    assert.equal(calls.length,2);
    assert.match(task.waitReason,/核对测试作用域/);
  }
  if(mode==='missing')assert.match(task.waitReason,/缺少约定文件/);
});
test('三文件须明确依赖、接口、追加授权和原件',async t=>{
  const workspace=await fs.mkdtemp(path.join(os.tmpdir(),'triad-three-select-'));
  t.after(()=>fs.rm(workspace,{recursive:true,force:true}));
  const select=q=>nodeTeamSpec({workspace,request:q,contract:deliveryContract(q),mandatory:requiredChecks(q,workspace)});
  assert.equal(await select(request),null);
  for(const [f,s] of Object.entries(original))await fs.writeFile(path.join(workspace,f),s);
  const spec=await select(request);
  assert.equal(spec.helperFile,'calc.cjs');assert.equal(spec.helperFn,'square');
  for(const q of [request.replace('./calc','./external'),request.replace('具名导出 square','函数 square'),
    request.replace('只追加','可改写'),request+'不可以并行，依次验收。',request+'禁止修改 calc.cjs。'])assert.equal(await select(q),null);
});


for(const mode of ['recompute','recompute-wrong','recompute-same','recompute-refuse'])
test('独立复算只给原题与输入，参考不一致须阻断 · '+mode,{timeout:30000},async t=>{
  const {run,task,calls,read}=await fixture(t,mode);
  assert.equal(calls.length,3,run.summary);
  assert.equal(task.regression.recount.agent,'agy');
  assert.equal(task.regression.recount.changes[0].prior,999);
  if(mode==='recompute'){
    assert.equal(run.result,'verified',run.summary);
    assert.equal(task.regression.recount.status,'confirmed');
    assert.equal(task.regression.recount.changes[0].recounted,26);
    assert.equal(run.cooperation.improvements.length,0);
    const code=await read('total.test.cjs');
    assert.ok(code.startsWith(original['total.test.cjs']));
    assert.ok(code.includes(added));
    assert.equal(task.regression.witnesses.find(r=>r.args[0]===5).expected,26);
  }else{
    assert.equal(run.result,'incomplete');
    assert.equal(task.regression.recount.status,'blocked');
    for(const [k,v] of Object.entries(original))assert.equal(await read(k),v);
  }
});

test('深层输入用满原预算后，每个参数都保留独立空值检查',()=>{
  const cases=Array.from({length:4},(_,i)=>({agent:i%2?'B':'A',args:[
    {data:Array.from({length:10},(_,j)=>[i,j,'text'])},
    Array.from({length:8},(_,j)=>[[i,j],['change',i+1]]),false
  ]}));
  const before=structuredClone(cases);
  const rows=linkedInputs(cases);
  assert.ok(rows.length>=192 && rows.length<=195);
  for(const i of [0,1,2]) {
    const wanted=JSON.stringify(cases[0].args.with(i,null));
    assert.equal(rows.filter(([,args])=>JSON.stringify(args)===wanted).length,1);
  }
  assert.deepEqual(cases,before);
  assert.equal(new Set(rows.map(([,args])=>JSON.stringify(args))).size,rows.length);
  assert.deepEqual(linkedInputs([]),[]);
});

for(const mode of ['blind-match','blind-wrong'])test('推演分歧须隔离复现、独立复算、保持测试与终稿实测 · '+mode,{timeout:35000},async t=>{
  const {run,task,calls,read}=await fixture(t,mode);
  assert.equal(task.regression.scenarios,1,run.summary);
  assert.equal(task.regression.challenge.agent,'agy');
  if(mode==='blind-wrong'){
    assert.equal(run.result,'incomplete');
    assert.equal(calls.length,3);
    assert.match(task.waitReason,/独立复算与测试参考函数有分歧/);
    for(const [k,v] of Object.entries(original))assert.equal(await read(k),v);
    return;
  }
  assert.equal(run.result,'verified',run.summary);
  assert.equal(calls.length,4);
  assert.match(calls[3].prompt,/分歧已在独立进程复现/);
  assert.equal(task.jointChecks[0].challenge.actual,1686);
  assert.equal(task.jointChecks[1].challenge.actual,1685);
  assert.equal(task.jointFinal.challenge.actual,1685);
  assert.equal(run.cooperation.improvements.length,1);
  assert.equal(run.cooperation.improvements[0].kind,'independent-disagreement');
  const score=copy=>collaborationEvidence([copy],task.verification.versions,[],true).improvements.length;
  assert.equal(score(task),1);
  for(const tamper of [
    o=>{delete o.jointFinal.challenge;},
    o=>{o.jointChecks[0].challenge.executionError=true;},
    o=>{o.jointChecks[1].challenge.actual=99;},
    o=>{o.regression.challenge.status='contested';},
    o=>{o.nodeTeam.challenge.agent='codex';},
    o=>{o.firstDraft.versions=o.verification.versions;}
  ]) {
    const copy=structuredClone(task);tamper(copy);assert.equal(score(copy),0);
  }
});

for(const mode of ['format-ok','format-bad'])test('格式恢复须重新核实全部预期，不能借机换值 · '+mode,{timeout:35000},async t=>{
  const {task,calls,run,read}=await fixture(t,mode);
  assert.equal(calls.length,2);
  assert.equal(task.regression.format[0].confirmed,mode==='format-ok');
  assert.equal(task.regression.format[0].agent,'agy');
  if(mode==='format-ok')assert.equal(run.result,'verified',run.summary);
  else {
    assert.equal(run.result,'incomplete');
    assert.match(task.waitReason,/格式恢复/);
    for(const [k,v] of Object.entries(original))assert.equal(await read(k),v);
  }
});

for(const agent of ['codex','agy'])test('成员报告型号无法确认时不改写成格式错误，不重试 · '+agent,{timeout:35000},async t=>{
  const {run,task,calls,read}=await fixture(t,'model-'+agent);
  assert.equal(run.result,'incomplete');
  assert.equal(calls.length,2);
  assert.match(task.waitReason,/因模型确认问题停止/);
  assert.doesNotMatch(task.waitReason,/TRIAD_PROBES|未提交源文件/);
  for(const [k,v] of Object.entries(original))assert.equal(await read(k),v);
});
