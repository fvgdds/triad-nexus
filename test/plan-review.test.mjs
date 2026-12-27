import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

import {debate,response,releasePlanDirectory,evaluateReviews,reviewBlock} from '../src/server/orchestrator/plan-review.mjs';
import {fileVersions,bindWorkspace} from '../src/server/orchestrator/task-files.mjs';

async function ballot(t,mode='ok'){
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'triad-plan-tests-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:3}));
  const file='data.cjs',source="exports.read=n=>({a:[n+1]});";
  await fs.writeFile(path.join(root,file),source);
  const opts={repair:true,fn:'read',moduleFile:file,arity:1};
  const agentIds=['codex','agy'];
  const log=[],reset=[],barriers=[Promise.withResolvers(),Promise.withResolvers()];
  const ctx={original:{source,tests:'// data',before:await fileVersions(root,[file])},
    task:{id:'T',originalRequest:'return next'},binding:await bindWorkspace(root),
    signal:t.signal,reset:async id=>reset.push(id),progress:async()=>{},
    call:async options=>{
      const {agentId:id,roleTag,roleInstruction,workspaceDir,blindSession}=options;
      const step=roleTag==='独立方案'?0:1;
      log.push({roleInstruction,step,workspaceDir,blindSession});
      assert.ok(options.readOnly && options.kind==='review');
      assert.deepEqual(await fs.readdir(workspaceDir),[]);
      if(log.filter(c=>c.step===step).length===2)barriers[step].resolve();
      await barriers[step].promise;
      if(id==='agy'&&mode==='stop')return {rawText:'具体型号无法确认，停止。'};
      if(id==='codex'&&mode==='edit')await fs.appendFile(path.join(root,file),'//edit');
      const peer=id==='codex'?'agy':'codex';
      if(step){
        assert.ok(roleInstruction.includes('draft-'+peer));
        assert.ok(!roleInstruction.includes('draft-'+id));
      }else assert.ok(!roleInstruction.includes('draft-'));
      const value=id==='agy' && mode!=='conflict'?2:1;
      return {rawText:JSON.stringify(step?
        {critique:'check '+peer,args:[value],path:['a',0],expected:mode==='conflict'&&id==='agy'?8:value+1}:
        {plan:'draft-'+id,risk:'boundary'})};
    }};
  return {ctx,opts,root,log,reset,run:()=>debate(ctx,opts,...agentIds)};
}
test('双案互审 · 同轮并行、不同临时目录、只看对方提案，断言单独重跑',{timeout:8000},async t=>{
  const b=await ballot(t);
  const answer=await b.run();
  assert.equal(answer.stage,'reviewed');
  assert.equal(b.reset.length,4);
  assert.equal(new Set(b.reset).size,4);
  assert.equal(new Set(b.log.map(x=>x.workspaceDir)).size,4);
  for(const {workspaceDir} of b.log)await assert.rejects(fs.stat(workspaceDir),{code:'ENOENT'});
  assert.deepEqual(b.log.map(x=>x.step),[0,0,1,1]);
  const results=await evaluateReviews(b.root,b.opts,t.signal);
  assert.ok(results.every(row=>row.ok));
  await fs.writeFile(path.join(b.root,'data.cjs'),'exports.read=n=>({a:[2]});');
  const altered=await evaluateReviews(b.root,b.opts,t.signal);
  assert.deepEqual(altered.map(r=>r.ok),[true,false]);
  assert.ok(reviewBlock(b.opts).includes('双案互审'));
});
for(const [mode,pattern] of [['stop',/型号/],['edit',/变化|版本|改动|变更/],['conflict',/冲突/]])test('双案互审 · '+mode+' 保留原稿并停止',{timeout:5000},async t=>{
  const b=await ballot(t,mode);
  await assert.rejects(b.run,pattern);
  assert.equal(b.log.length,mode==='conflict'?4:2);
  assert.equal(b.reset.length,b.log.length);
});
test('互审 · 原生拒绝、畸形 JSON、额外字段、文件指令、无穷大及越界路径不可采纳',()=>{
  for(const s of ['{}','{"risk":"x","plan":"p","code":1}','<TRIAD_FILE>','null','已停止，无法确认型号'])assert.throws(()=>response(s,'plan',1));
  for(const p of ['[true]','[-1]','[1.5]','["x",1e900]','[],"extra":[0]'])
    assert.throws(()=>response('{"critique":"b","args":[3],"path":'+p+',"expected":null}','review',1));
  assert.throws(()=>response('{"critique":"b","args":[],"path":[],"expected":null}','review',1));
});
test('互审 · 不复用目录，Windows 释放延迟不丢稿，目录非空时绝不递归删除',async()=>{
  let calls=0;
  await releasePlanDirectory('marker',async()=>{if(++calls===1)throw Object.assign(Error('busy'),{code:'EBUSY'});});
  await new Promise(r=>setTimeout(r,450));
  assert.equal(calls,2);
  await assert.rejects(releasePlanDirectory('marker',async()=>{throw Object.assign(Error('not empty'),{code:'ENOTEMPTY'});}),{code:'ENOTEMPTY'});
});


import {verifyTeam} from '../src/server/orchestrator/node-team.mjs';
test('互审保留两个阶段的独立快照，否决结论不改写真实测试回执',async t=>{
  const b=await ballot(t), checkpoints=[];
  b.ctx.persistReview=async spec=>checkpoints.push(spec);
  await b.run();
  assert.deepEqual(checkpoints.map(c=>[c.debate.stage,c.debate.reviews.length]),[['reviewing',0],['reviewed',2]]);
  b.opts.debate.reviews[0].expected=999;
  const raw=Object.freeze({status:'passed',output:'test command passed'});
  const result=await verifyTeam(b.root,{...b.opts,council:true,cases:[{agent:'codex',fn:'read',args:[1],expected:{a:[2]}}]},
    b.ctx.original.before,t.signal,async()=>raw);
  assert.equal(result.ok,false);
  assert.match(result.reviewError,/双案互审/);
  assert.equal(result.test,raw);
  assert.equal(result.reviews.filter(r=>r.ok).length,1);
});

import {advice} from '../src/server/orchestrator/plan-review.mjs';
test('互审 · 独立测试作者只收到质疑文本，具体输入与答案由平台单独保存',()=>{
  const review={agent:'agy',target:'codex',args:['exam-input'],expected:'exam-answer',path:['exam-path'],critique:'check field'};
  const record={plans:[{plan:'design'}],reviews:[review]};
  assert.match(advice(record,true),/check field/);
  assert.doesNotMatch(advice(record,true),/exam-/);
  assert.match(advice(record),/exam-answer/);
  assert.match(reviewBlock({debate:record,moduleFile:'a.cjs',fn:'main'}),/exam-input/);
  assert.equal(advice(undefined,true),'');
});

test('拒绝回包 · 结构完整的暂停请求也不能变成独立提案或验收凭据',async t=>{
  const stopped={plan:'暂停评审，实际模型变体无法确认，等待明确授权。',risk:'客户端标记与本次运行信息不一致。'};
  const b=await ballot(t), ask=b.ctx.call;
  b.ctx.call=async o=>{
    const original=await ask(o);
    return o.agentId==='codex'?{rawText:JSON.stringify(stopped)}:original;
  };
  await assert.rejects(b.run,/停止|型号/);
  assert.equal(b.log.length,2);
  assert.equal(b.reset.length,2);
  assert.equal(b.opts.debate.reviews.length,0);
  assert.ok(b.opts.debate.plans.every(p=>p.agent!=='codex'));
  b.opts.debate.plans.push(stopped);
  await assert.rejects(evaluateReviews(b.root,b.opts,t.signal),/禁止放行/);
  assert.throws(()=>response(JSON.stringify({critique:'无法确认模型，暂停评审。',args:[1],path:[],expected:2}),'review',1),/型号/);
  assert.throws(()=>response(JSON.stringify({plan:'I cannot verify the model variant.',risk:'unknown'}),'plan',1),/型号/);
  assert.doesNotThrow(()=>response(JSON.stringify({critique:'待处理任务暂停后要保留',args:['无法确认型号'],path:[],expected:'停止评审'}),'review',1));
});
