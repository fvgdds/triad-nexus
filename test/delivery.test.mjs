import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import { deliveryContract,validatePlan,observedCase,updateIssues } from '../src/server/orchestrator/delivery-contract.mjs';
import { requiresReadOnly } from '../src/server/orchestrator/task-scheduler.mjs';
import { createCandidate,mergeCandidate,disposeCandidate } from '../src/server/orchestrator/candidate.mjs';

test('局部保护与全局只读独立，写入不能超出指定范围',()=>{
  const goal='创建 \x60guide.md\x60 和 summary.md。禁止修改 source.txt。';
  const contract=deliveryContract(goal);
  const mixed=deliveryContract('参考 a.md，只交 b.md，无需生成 summary.md。');
  assert.deepEqual(mixed.required,['b.md']);
  assert.deepEqual(mixed.optional,['summary.md']);
  assert.deepEqual(mixed.references,['a.md']);
  assert.deepEqual(contract.required,['guide.md','summary.md']);
  assert.deepEqual(contract.protectedFiles,['source.txt']);
  assert.equal(requiresReadOnly(goal),false);
  assert.equal(requiresReadOnly('只读检查。'+goal),true);
  assert.equal(requiresReadOnly('禁止修改任何文件。'+goal),true);
  assert.throws(()=>validatePlan([{files:[...contract.required,'source.txt']}],contract),/source.txt/);
  assert.throws(()=>validatePlan([{files:contract.required,readOnly:true}],contract),/guide.md/);
  assert.throws(()=>validatePlan([{files:['guide.md','other.md']}],deliveryContract('创建 guide.md，写入范围仅限 guide.md。')),/other.md/);
  assert.equal(observedCase({expected:'900'},'1000').status,'mismatch');
  assert.equal(observedCase({expected:'易于阅读'},'文字清晰').status,'observed');
});

test('换人后同版本投票和无关用例均无法清掉金额矛盾',()=>{
  const issues=[];
  const input={input:'十件',expected:'应付 900 分'};
  const first={agent:'codex',trusted:true,evidence:'node observe.cjs',verdict:'pass',versions:[{file:'price.cjs',hash:'draft'}]};
  updateIssues(issues,[observedCase(input,'实收1,000分')],first);
  const next={...first,agent:'dsh'};
  updateIssues(issues,[observedCase({...input,input:'九件'},'900分'),observedCase(input,'900分')],next);
  assert.equal(issues.length,1);
  assert.equal(issues[0].first.agent,'codex');
  assert.equal(issues[0].resolution,undefined);
  assert.equal(observedCase(input,'900元').status,'pending');
  assert.equal(observedCase(input,'差不多').comparable,false);
  updateIssues(issues,[observedCase(input,'900分')],{...next,versions:[{file:'price.cjs',hash:'fixed'}]});
  assert.equal(issues[0].resolution.agent,'dsh');
});

test('候选包含草稿，合入前的人工修改不会被覆盖',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'triad-human-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'notes.md'),'draft');
  const copy=await createCandidate(root);
  t.after(()=>disposeCandidate(copy));
  assert.equal(await readFile(path.join(copy.directory,'notes.md'),'utf8'),'draft');
  await writeFile(path.join(copy.directory,'notes.md'),'agent');
  await writeFile(path.join(root,'notes.md'),'edited');
  await assert.rejects(mergeCandidate(copy,['notes.md'],null,[]),/并发变更/);
  assert.equal(await readFile(path.join(root,'notes.md'),'utf8'),'edited');
});

function run(name){
  const script=path.join(import.meta.dirname,'fixtures/review',name+'.mjs');
  const proc=spawnSync(process.execPath,[script,path.resolve(import.meta.dirname,'..')],
    {encoding:'utf8',windowsHide:true,timeout:300000,maxBuffer:4000000});
  assert.ifError(proc.error);
  assert.equal(proc.status,0,proc.stderr);
  return JSON.parse(proc.stdout);
}
test('组队推荐：先筛全部满交付者，再比较中位分',()=>{
  const rows=run('ranking');
  assert.equal(rows.length,2);
  for(const r of rows) assert.equal(r.recommended,r.highestComplete,r.task);
});
test('30 个协作场景、3 个扩展场景与 16 个新版复评场景',()=>{
  const rows=run('audit');
  assert.equal(rows.length,49);
  const blocked=new Set('A2 A3 A5 A6 B5 B6 B7 C1 C2 C7 C8 C9 G1 G2 G3 H1 H2 H3 H4 H5 K1 K2 K3'.split(' '));
  for(const row of rows){
    const id=row.name.split('-')[0], i=row.independent;
    assert.equal(row.result,blocked.has(id)?'incomplete':'verified',row.name+' '+row.summary);
    assert.ok(row.trace.every(t=>row.members.includes(t.agent)),id);
    if(id.startsWith('H')) assert.deepEqual(row.contract.required,['guide.md','summary.md'],id);
    if(id.startsWith('I')) assert.equal(i.full,0,id);
    if(id==='I2') assert.equal(row.tasks[1].handoffs[0].prior,row.tasks[0].versions[0].hash);
    if(id==='G3') assert.equal(row.tasks[0].issues.find(item=>!item.resolution).actual,'1000分');
    if(id==='K4') assert.equal(i.edge,0);
    if(id.startsWith('A') && !blocked.has(id)) assert.equal(i.edge,0,id);
    if(['B1','B2','B3','E1','E2','F3','J1','J2'].includes(id)){
      assert.equal(i.price,'900',id);
      assert.equal(i.receipt,'900',id);
      assert.equal(i.final??i.checkAfter,0,id);
    }
    if(i.currency){
      assert.equal(i.currency,'CNY',id);
      if(id!=='B4') assert.match(row.summary,/prefs\.json/);
      if(id==='B6') assert.equal(i.userNotes,'unrelated local draft');
    }
    if (id==='C1' || id==='C2') {
      assert.equal(i.exists,false,id+' 未经独立验收仍写入了正式目录');
      assert.equal(i.candidateEdge,0,id+' 接力产物应保留在通过版本核对的候选目录');
    } else if('exists' in i) assert.ok(i.exists && !i.edge,id);
    if('guide' in i) assert.equal(i.guide,!blocked.has(id),id);
  }
});
