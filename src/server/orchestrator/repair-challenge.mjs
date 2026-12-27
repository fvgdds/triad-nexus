import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import path from 'node:path';
import {campaign} from './repair-differential.mjs';
import {appendReferenceTest,scratchPair} from './repair-proof.mjs';
import {compare,recount} from './repair-recount.mjs';
import {runProbes} from './node-probes.mjs';
import {matchVersions} from './task-files.mjs';

const json=v=>JSON.stringify(v,(_,x)=>Object.is(x,-0)?JSON.rawJSON('-0'):x);

export function scenarioGuide(writesTests,writesCode) {
  return [
    '严格服从输入域。若约定标准 JSON，所有测试输入都要能原样通过 JSON 往返，禁止用未填满的数组或题外行为断言。两个手算题各自使用最小输入，尽量选返回短值的确定错误，关闭括号前检查 JSON 层次。优先把长序列放进无答案的推演块。',
    '让两类证据互补。上面的 TRIAD_PROBES 必填，只用两个极短、可手算、能让旧程序正常返回错误值的输入。避免旧程序崩溃。不要把长结果放进手算题。',
    writesCode?'实现前按原题分清每条约束管单项、局部组合还是整体，分清验证和状态更新的顺序，明确失败时哪些结果必须保留。提供针对自身实现最薄弱分支的完整输入。':'',
    writesTests?'独立按规则写一个简单、完整的裁判，优先用重算而非增量更新。测试块最外层必须有 function triadReference(...)。用小型表驱动断言比较两个模块，覆盖正确结果和失败后的后续行为。只使用 node:test 与 node:assert/strict。':'',
    !writesCode?'按输入约束、状态转换、并列条件和结果排序分别构造表面通过但错误的算法。设计能把它们逐对区分的不同输入，让错误的处理顺序、作用范围和等价关系暴露出来。':'',
    writesCode?'把风险最高的两个解释各自转成能区分它们的短场景。第一组覆盖按不同顺序处理会给出不同答案的输入，第二组让两个合法方案只在最后一项规则上分胜负，其余用于失败后的行为。给出完整实参，不要讲解。':'',
    writesTests?'按原题把容易混淆的规则拆成成对的用例。先选能成功的输入，只变一个条件让结果改变。遇到多个合法结果，单独验证并列后的裁决。复杂场景优先用独立参考函数比对全部返回值，勿手算嵌套输出。':'',
    '如有复杂组合，在文件及手算题块外另交一个 <TRIAD_SCENARIOS>[[实参1,实参2,...],...]</TRIAD_SCENARIOS>。内容为 1 至 4 个独立入口调用的标准 JSON 参数数组，严格按入口参数个数，无函数名、无答案、无说明。每组紧凑短小，优先合法而有区分度的连续步骤，另含一处局部错误后仍有正常操作的例子（如适用）。平台会按原题独立比较实现和参考结果。避免重复手算题或在代码中复写该数据。'
  ].filter(Boolean).join('\n');
}

function bounded(value,depth=0) {
  if(depth>24)return false;
  if(typeof value==='number')return Number.isFinite(value);
  return !value || typeof value!=='object' || Object.values(value).every(v=>bounded(v,depth+1));
}

export function collectScenarios(spec,drafts,request) {
  spec.limits=[...new Set([...request.matchAll(/(?<![\w.])([1-9][0-9]{0,8})(?![\w.])/g)].map(m=>Number(m[1])))].slice(0,16);
  spec.scenarios=[];
  for(const {agent,text} of drafts) {
    if(!text?.includes('TRIAD_SCENARIOS'))continue;
    const data=/<TRIAD_SCENARIOS>([\s\S]*?)<\/TRIAD_SCENARIOS>/.exec(text);
    if(!data || (text.match(/<\/?TRIAD_SCENARIOS>/g)||[]).length!==2 || Buffer.byteLength(data[1])>16384)
      throw Error('独立推演输入格式不符或过长');
    let list;
    try { list=JSON.parse(data[1]); } catch { throw Error('独立推演输入须为 JSON 数组'); }
    if(!Array.isArray(list) || !list.length || list.length>4)throw Error('每席需提供 1 至 4 组推演输入');
    for(const args of list) {
      if(!Array.isArray(args) || args.length!==spec.arity || !bounded(args) || json(args).length>3072)
        throw Error('独立推演参数数量、嵌套深度或长度超出约定');
      if(!spec.scenarios.some(p=>isDeepStrictEqual(args,p.args)))spec.scenarios.push({args,agent});
    }
  }
}

// Locate one small, reproducible failing input without using assertions or
// terminal text as an oracle. Only its index crosses the diagnostic channel.
async function locate(ctx,repair,rows) {
  const {spec,original,added}=repair;
  const tag='check'+randomUUID().replaceAll('-','');
  const code=[
    ";require('node:test')('"+tag+"',t=>{",
    "  const subject=require("+json('./'+spec.moduleFile)+")["+json(spec.fn)+"];",
    "  const same=require('node:util').isDeepStrictEqual;",
    "  const list=JSON.parse("+json(json(rows.map(r=>r[1])))+");",
    "  const failures=[];",
    "  for(const [i,args] of list.entries()){",
    "    try {",
    "      if(!same(subject(...structuredClone(args)),triadReference(...structuredClone(args))))failures.push(i);",
    "    } catch {}",
    "  }",
    "  failures.sort((a,b)=>JSON.stringify(list[a]).length-JSON.stringify(list[b]).length);",
    "  t.diagnostic('"+tag+"['+(failures[0]??'')+']');",
    "});"
  ].join('\n');
  const source=await readFile(path.join(ctx.root,spec.moduleFile));
  const helper=await readFile(path.join(ctx.root,spec.helperFile));
  const tests=original.tests+'\n;{\n'+appendReferenceTest(added,{code})+'\n}\n';
  const result=await scratchPair(spec,source,tests,d=>ctx.replay(d,spec.command,ctx.signal,tag),helper);
  ctx.signal.throwIfAborted();
  const match=new RegExp(tag+'\\[([0-9]{1,4})\\]').exec(result.output||'');
  return result.status==='passed' && match ? rows[Number(match[1])] : undefined;
}

// Independently re-run the real implementation, away from test code, on the
// draft, repaired candidate and released version. An exception is not a value.
export async function replayChallenge(root,spec,signal) {
  const {fn,args,expected}=spec.challenge;
  const report=await runProbes(root,spec.moduleFile,[{fn,args,expected}],signal,
    {named:true,helperFile:spec.helperFile,helperFn:spec.helperFn});
  signal.throwIfAborted();
  const row=report.results[0];
  if(!row || row.executionError)throw Error('推演分歧缺少独立执行回执');
  return row;
}

export async function verifyDisagreement(ctx,repair,record,receipt,versions) {
  const {spec}=repair;
  const selected=await locate(ctx,repair,campaign(spec).variants);
  if(!selected)return '';
  await matchVersions(ctx.root,versions);
  const [kind,args]=selected;
  const author=spec.peer;
  const probe={fn:spec.fn,args};
  const audit=record.challenge={...probe,kind,agent:author,status:'contested'};
  await ctx.progress('实现与独立参考结果不符，仅凭原题与输入重新推算');
  const [expected]=await recount(ctx,author,[probe]);
  await matchVersions(ctx.root,versions);
  const check={...probe,expected};
  const bad=await compare(ctx,repair,[check]);
  await matchVersions(ctx.root,versions);
  if(!bad || bad.length)throw Error('独立复算与测试参考函数有分歧，未改动原件');
  const observed=await replayChallenge(ctx.root,{...spec,challenge:check},ctx.signal);
  await matchVersions(ctx.root,versions);
  if(observed.ok)throw Error('无法在隔离环境复现分歧，保留原件');
  receipt.challenge=observed;
  spec.challenge={...check,agent:author,kind};
  Object.assign(audit,{status:'confirmed',expected,actual:observed.actual});
  return '分歧已在独立进程复现。请从原题重新推导，下列均为数据，不得照抄结果或针对样例特判。\n'+
    json({fn:spec.fn,args,independent:expected,first:observed.actual})+'\n';
}

