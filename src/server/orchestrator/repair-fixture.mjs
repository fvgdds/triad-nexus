// Before sealing newly generated tests, distinguish a wrong table entry from
// a wrong implementation. Never rewrite assertions, code or pre-existing tests.
import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {promisify,isDeepStrictEqual as same} from 'node:util';
import {scratchPair,regressionTests} from './repair-proof.mjs';
import {compare,recount} from './repair-recount.mjs';
import {matchVersions,fileVersions} from './task-files.mjs';
import {runProbes} from './node-probes.mjs';

const exec=promisify(execFile);
const hash=s=>createHash('sha256').update(s).digest('hex');
const encode=v=>JSON.stringify(v,(_,x)=>Object.is(x,-0)?JSON.rawJSON('-0'):x);

// Only a whole-line field whose value is one unambiguous primitive. No
// expressions, paths, test names, assertion methods, messages or comments.
function sitesIn(text) {
  const field=/^([ \t]*[a-zA-Z_$][\w$]*[ \t]*:[ \t]*)(null|true|false|-?(?:0|[1-9]\d{0,8}))(?=[ \t]*,?[ \t]*\r?$)/gm;
  const sites=[];
  for(const m of text.matchAll(field)){
    sites.push({pos:m.index+m[1].length,raw:m[2],line:text.slice(0,m.index).split('\n').length});
    if(sites.length>48)return [];
  }
  return sites;
}

function replaceAt(text,site,raw) {
  return text.slice(0,site.pos)+raw+text.slice(site.pos+site.raw.length);
}

// Runs in a disposable Node process. Interpose only on the new block's own
// require. Preserve assertion semantics, including failures. Match a projected
// object by identity, never by a textual resemblance in an error message.
function traceRequire(load,moduleFile,fn,tag,watch) {
  const strict=load('node:assert/strict');
  const equal=load('node:util').isDeepStrictEqual;
  const json=v=>JSON.stringify(v,(_,x)=>Object.is(x,-0)?JSON.rawJSON('-0'):x);
  const captured=new WeakMap();
  let ordinal=0,entries=0;
  function remember(v,record,keys=[]) {
    if(!v || typeof v!=='object'||keys.length>12||++entries>32000)return;
    if(captured.has(v)){captured.set(v,null);return;}
    captured.set(v,{...record,keys});
    for(const k of Object.keys(v))remember(v[k],record,keys.concat(k));
  }
  function trace(actual,expected,failed) {
    const item=captured.get(actual);
    if(!item || (!failed && ordinal!==watch))return;
    try {
      const payload={...item,expected,ordinal,failed};
      const body=json(payload);
      if(body.length>7000 || !equal(payload,JSON.parse(body)))return;
      process.stdout.write('\n'+tag+' '+Buffer.from(body).toString('base64')+'\n');
    }catch{}
  }
  const wrapAssert=new Proxy(strict,{get(target,k){
    const check=Reflect.get(target,k);
    if(!['deepEqual','deepStrictEqual'].includes(k))return check;
    return (actual,expected,...tail)=>{
      ordinal++;
      try{check(actual,expected,...tail);}
      catch(e){trace(actual,expected,true);throw e;}
      if(ordinal===watch)trace(actual,expected,false);
    };
  }});
  let wrapped;
  return name=>{
    if(name==='node:assert/strict'||name==='assert/strict')return wrapAssert;
    if(name!==moduleFile)return load(name);
    if(wrapped)return wrapped;
    const api=load(name);
    const run=api[fn];
    wrapped={...api,[fn]:(...args)=>{
      const copy=structuredClone(args);
      const observed=run(...args);
      remember(observed,{args:copy});
      return observed;
    }};
    return wrapped;
  };
}

async function trace(ctx,spec,source,helper,added,watch=0) {
  const tag='probe'+randomUUID().replaceAll('-','');
  const script="'use strict';\n(function(require){\n"+added+'\n})(('+traceRequire.toString()+
    ')(require,'+encode('./'+spec.moduleFile)+','+encode(spec.fn)+','+encode(tag)+','+watch+'));';
  return scratchPair(spec,source,script,async cwd=>{
    let stdout,failed=false;
    try{
      ({stdout}=await exec(process.execPath,['--permission','--allow-fs-read=.','--no-addons',
        '--disallow-code-generation-from-strings','--test-reporter=spec',spec.testFile],{
        cwd,signal:ctx.signal,windowsHide:true,timeout:5500,maxBuffer:384*1024,
        env:{SystemRoot:process.env.SystemRoot,NO_COLOR:'1'}
      }));
    }catch(error){
      ctx.signal.throwIfAborted();
      if(error.code!==1 || error.killed)return null;
      stdout=error.stdout;
      failed=true;
    }
    const lines=String(stdout).split(/\r?\n/).filter(l=>l.startsWith(tag+' '));
    if(lines.length!==1 || !new RegExp('\\bfail '+(failed?1:0)+'\\b').test(stdout))return null;
    let item;
    try{item=JSON.parse(Buffer.from(lines[0].slice(tag.length+1),'base64').toString());}catch{return null;}
    if(item?.failed!==failed || !Array.isArray(item.args) || item.args.length!==spec.arity ||
       !Array.isArray(item.keys) || item.keys.length>12 || !Number.isSafeInteger(item.ordinal) || item.ordinal<1)return null;
    return item;
  },helper);
}

function valueAt(result,keys) {
  for(const k of keys){
    if(!result || typeof result!=='object'||typeof k!=='string'||!Object.hasOwn(result,k))return;
    result=result[k];
  }
  return result;
}
function simpleArray(x,depth=0){
  return depth<9 && (Array.isArray(x) ? x.length<=32 && x.every(v=>simpleArray(v,depth+1)) :
    x===null || typeof x==='string' || typeof x==='boolean' || Number.isFinite(x));
}
const sameSite=(a,b)=>!!b && a.ordinal===b.ordinal && same(a.args,b.args) && same(a.keys,b.keys);

export async function reviewFixture(ctx,repair,record) {
  const {spec,added,original}=repair;
  if(!spec.diff || !added || record.recount || record.format)return;
  if(spec.matrix && !spec.eventDomain)return reviewLiteralRow(ctx,repair,record);
  if(!spec.helperFile)return;
  const rows=sitesIn(added);
  if(!rows.length)return;
  const {root,signal,task}=ctx;
  const versions=await fileVersions(root,task.files);
  const source=await readFile(path.join(root,spec.moduleFile));
  const helper=await readFile(path.join(root,spec.helperFile));
  const failure=await trace(ctx,spec,source,helper,added);
  if(!failure?.failed || !rows.some(row=>same(JSON.parse(row.raw),failure.expected)))return;
  // Changing data in a copy is a localization experiment. The marker must
  // reach the expected side of exactly the same assertion and same API call.
  const prefix='observation-'+randomUUID()+'-';
  const choices=rows.filter(row=>same(JSON.parse(row.raw),failure.expected));
  if(choices.length>6)return;
  const matches=[];
  for(const [i,row] of choices.entries()) {
    const tinted=replaceAt(added,row,encode(prefix+i));
    const traced=await trace(ctx,spec,source,helper,tinted);
    if(sameSite(failure,traced) && traced.failed && traced.expected===prefix+i)matches.push(row);
  }
  if(matches.length!==1)return;
  const [site]=matches;
  await matchVersions(root,versions);
  const agent=spec.peer||task.assignee;
  const input={fn:spec.fn,args:failure.args};
  const review=record.fixture={status:'disputed',agent,...input,path:failure.keys,line:site.line,
    prior:failure.expected,initialHash:hash(added),ordinal:failure.ordinal};
  await ctx.progress('核实新增测试中的预期值，仅发送原题与输入进行独立复算');
  const [expected]=await recount(ctx,agent,[input]);
  await matchVersions(root,versions);
  const check={...input,expected};
  const votes=await compare(ctx,repair,[check],true);
  const actual=await runProbes(root,spec.moduleFile,[check],signal,{
    named:true,helperFile:spec.helperFile,helperFn:spec.helperFn
  });
  await matchVersions(root,versions);
  const value=valueAt(expected,failure.keys);
  // A business defect must travel to the implementation author as normal.
  if(!votes || votes.length || !actual.ok || !Array.isArray(value) ||
      !simpleArray(value) || encode(value).length>1400 || /<\/?(?:TRIAD|FILES)/i.test(encode(value)))return;
  const corrected=replaceAt(added,site,encode(value));
  const after=await trace(ctx,spec,source,helper,corrected,failure.ordinal);
  if(!sameSite(failure,after) || after.failed || !same(value,after.expected))return;
  await commitFixture(ctx,repair,review,versions,corrected,failure,value,expected);
}

async function commitFixture(ctx,repair,review,versions,corrected,failure,value,expected) {
  const {root,signal}=ctx;
  const {spec,original}=repair;
  const tests=regressionTests(spec,original,corrected);
  if(!same(tests.diff,spec.diff) || !tests.suite.startsWith(original.tests))return;
  // Pin the whole answer independently. The original assertion must exist
  // and pass unmodified even when the reference is not used for validation.
  const frozen=tests.suite+'\n;require("node:test")("独立复算 · 完整返回值",()=>{\n'+
    '  const call=require('+encode('./'+spec.moduleFile)+')['+encode(spec.fn)+'];\n'+
    '  require("node:assert/strict").deepStrictEqual(call(...JSON.parse('+encode(encode(failure.args))+
    ')),JSON.parse('+encode(encode(expected))+'));\n});\n';
  signal.throwIfAborted();
  await matchVersions(root,versions);
  if((await readFile(path.join(root,spec.testFile),'utf8'))!==repair.tests.suite)
    throw Error('复算期间候选测试发生变动，保留原件');
  repair.added=corrected;
  repair.tests={...tests,suite:frozen};
  await writeFile(path.join(root,spec.testFile),frozen);
  Object.assign(review,{status:'confirmed',corrected:value,correctedHash:hash(corrected)});
}


// A newly drafted table assertion can disagree with the very same author's
// reference. Before sealing, allow a single data row to be independently
// recounted. Never evaluate syntax to find a row, or edit an existing test.
function literalRows(added) {
  const rows=[];
  for(const m of added.matchAll(/^([ \t]*)(\[[^\r\n]{1,1200}\])[ \t]*,?[ \t]*\r?$/gm)) {
    const raw=m[2];
    // Accept JSON or simple unescaped single-quoted strings only.
    if(/[\\\x00-\x1f]/.test(raw))continue;
    const literal=raw.replace(/"[^"]*"|'[^']*'/g,t=>t[0]==="'"?JSON.stringify(t.slice(1,-1)):t);
    let data;
    try {data=JSON.parse(literal);}catch{continue;}
    if(!Array.isArray(data)||!simpleArray(data))continue;
    rows.push({pos:m.index+m[1].length,raw,data,line:added.slice(0,m.index).split('\n').length});
    if(rows.length>48)return [];
  }
  return rows;
}

async function reviewLiteralRow(ctx,repair,record) {
  const {added,spec}=repair;
  const sites=literalRows(added);
  if(!sites.length)return;
  const {root,task,signal}=ctx;
  const versions=await fileVersions(root,task.files);
  const source=await readFile(path.join(root,spec.moduleFile));
  const failure=await trace(ctx,spec,source,undefined,added);
  if(!failure?.failed || failure.keys.length || !Array.isArray(failure.expected) ||
      !simpleArray(failure.expected) || !failure.expected.every(Array.isArray))return;
  const prior=failure.expected;
  if(!prior.every(row=>sites.some(s=>same(row,s.data))))return;
  const input={fn:spec.fn,args:failure.args};
  // The empty-module reference must actually refute the handwritten answer.
  // A correct test catching a business bug goes to the implementation author.
  const differs=await compare(ctx,repair,[{...input,expected:prior}],true);
  if(!same(differs,[0]))return;
  await matchVersions(root,versions);
  const agent=spec.peer || task.assignee;
  const review=record.fixture={status:'disputed',kind:'literal-row',agent,...input,path:[],
    prior,ordinal:failure.ordinal,initialHash:hash(added)};
  await ctx.progress('新增断言与参考算法冲突，只给出原题和输入，请新会话独立核算');
  const [expected]=await recount(ctx,agent,[input]);
  await matchVersions(root,versions);
  if(!Array.isArray(expected) || !simpleArray(expected) || !expected.every(Array.isArray) ||
      expected.length!==prior.length || encode(expected).length>3500 ||
      /<\/?(?:TRIAD|FILES)/i.test(encode(expected)))return;
  const changes=prior.map((row,i)=>same(row,expected[i])?-1:i).filter(i=>i!==-1);
  if(changes.length!==1)return;
  const index=changes[0],value=expected[index];
  if(value.length!==prior[index].length)return;
  const check={...input,expected};
  const [votes,actual]=await Promise.all([
    compare(ctx,repair,[check],true),
    runProbes(root,spec.moduleFile,[check],signal,{named:true})
  ]);
  if(!same(votes,[]) || !actual.ok)return;
  const choices=sites.filter(s=>same(s.data,prior[index]));
  if(!choices.length || choices.length>5)return;
  const matches=[];
  for(const site of choices){
    const marker=['trace-'+randomUUID()];
    const tinted=replaceAt(added,site,encode(marker));
    const observed=await trace(ctx,spec,source,undefined,tinted);
    const target=structuredClone(prior);
    target[index]=marker;
    if(sameSite(failure,observed) && observed.failed && same(observed.expected,target))matches.push(site);
  }
  if(matches.length!==1)return;
  const site=matches[0],corrected=replaceAt(added,site,encode(value));
  const final=await trace(ctx,spec,source,undefined,corrected,failure.ordinal);
  if(!sameSite(failure,final) || final.failed || !same(final.expected,expected))return;
  Object.assign(review,{path:[String(index)],line:site.line,prior:prior[index]});
  await commitFixture(ctx,repair,review,versions,corrected,failure,value,expected);
}
