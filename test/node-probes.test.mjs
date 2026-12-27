import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { parseProbes, runProbes } from '../src/server/orchestrator/node-probes.mjs';

const probe = (arg,expected=arg,fn='slots')=>({fn,args:[arg],expected});
const wrap = items=>'<TRIAD_PROBES>'+JSON.stringify(items)+'</TRIAD_PROBES>';
const cases = [probe({x:1,y:[true,null]}),probe('46',null)];
async function project(t,source,file='slots.cjs') {
  const root = await mkdtemp(path.join(await realpath(tmpdir()),'triad probes '));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  await writeFile(path.join(root,file),source);
  return {root,run:(items,signal)=>runProbes(root,file,items,signal)};
}

test('解析唯一的 2 至 6 题题组，重复输入不因对象键顺序或答案不同而通过',()=>{
  assert.deepEqual(parseProbes('以下为反例\n'+wrap(cases)),cases);
  assert.equal(parseProbes(wrap(Array.from({length:6},(_,i)=>probe(i)))).length,6);
  for (const input of ['','<TRIAD_PROBES>oops</TRIAD_PROBES>',wrap(cases)+wrap(cases),
      wrap([probe(1)]),wrap(Array.from({length:7},(_,i)=>probe(i))),
      wrap([cases[0],probe({y:[true,null],x:1},false)]),
      wrap([probe(1),{...probe(2),script:'return 2'}]),wrap([probe(1),{fn:'slots',args:[]}]),
      wrap([probe(1),{...probe(2),args:2}]),wrap([probe(1),probe(2,null,'constructor')]),
      wrap([probe(1),probe(2,null,'slots()')]),wrap(cases).replace('"x":1','"x":1e999')])
    assert.throws(()=>parseProbes(input));
});

test('独立进程严格比较对象、数组、类型与 null，保留输入，重验实际新版本',async t=>{
  const {root,run}=await project(t,'let n=0; module.exports = x => ++n===1 ? x : false');
  const items=[...cases,probe(46,'46'),probe([1,2],[2,1]),probe(false),probe(null)];
  const before=await run(items);
  assert.equal(before.ok,false);
  assert.match(before.error,/第 2 题/);
  assert.deepEqual(before.results.map(p=>p.ok),[true,false,false,false,true,true]);
  assert.equal(before.results[1].actual,'46');
  await writeFile(path.join(root,'slots.cjs'),'exports.slots = x => typeof x === "string" ? null : x');
  const after=await run(cases);
  assert.ok(after.ok,JSON.stringify(after));
  assert.deepEqual(after.results.map(r=>r.actual),[cases[0].expected,null]);
});

test('ESM、JS、默认与具名导出，用户日志不能替代回执或泄露答案',async t=>{
  const {run}=await project(t,'export const slots=x=>x; export default function inspect(){ console.log("900");return [process.argv,{...process.env},process.execArgv] }','slots.mjs');
  const receipt=await run([probe('中文'),probe(null,'HIDDEN_EXPECTED_1724','default')]);
  assert.equal(receipt.results[0].ok,true,receipt.error);
  assert.ok(Array.isArray(receipt.results[1].actual),receipt.error);
  assert.doesNotMatch(JSON.stringify(receipt.results[1].actual),/HIDDEN_EXPECTED_1724|NODE_OPTIONS|PATH=/);
  const js=await project(t,'module.exports = function fee(n){return n*2}','module.js');
  assert.equal((await js.run([probe(2,4,'fee'),probe(3,6,'default')])).ok,true);
});

test('不存在的导出、异常、异步和不能无损转成 JSON 的返回值不得冒充 null',async t=>{
  const {run}=await project(t,'exports.slots = x=>{if(x===1)throw Error("bad input");return [undefined,null,NaN,Promise.resolve(null),{x:undefined}][x]}');
  const receipt=await run([0,1,2,3,4].map(x=>probe(x,null)).concat(probe(5,null,'missing')));
  assert.equal(receipt.results.length,6);
  assert.ok(receipt.results.every(r=>!r.ok && r.error));
  assert.match(receipt.results[1].error,/bad input/);
  assert.match(receipt.results[5].error,/missing/);
});

test('拒绝越界路径、硬链接和软链接，不能加载其它模块',async t=>{
  const {root,run}=await project(t,'module.exports = x=>require("./outside.cjs")');
  await writeFile(path.join(root,'outside.cjs'),'module.exports = 7');
  assert.equal((await run([probe(7)])).ok,false);
  await link(path.join(root,'slots.cjs'),path.join(root,'hard.cjs'));
  for (const bad of ['../slots.cjs','./slots.cjs','dir/slots.cjs',path.join(root,'slots.cjs'),'hard.cjs','slots.cjs','slots.cjs:other.js'])
    assert.equal((await runProbes(root,bad,cases)).results.length,0,bad);
  const {root:parent}=await project(t,'module.exports = x=>x');
  const viaLink=path.join(parent,'linked-project');
  await symlink(root,viaLink,process.platform==='win32'?'junction':'dir');
  assert.match((await runProbes(viaLink,'outside.cjs',cases)).error,/链接/);
  try { await symlink(path.join(root,'outside.cjs'),path.join(root,'soft.cjs')); }
  catch(err) { if(err.code==='EPERM') {t.diagnostic('本机无文件符号链接创建权限，已核验硬链接与目录联接');return;} throw err; }
  assert.match((await runProbes(root,'soft.cjs',cases)).error,/链接/);
});

test('受限进程无写权限，限制动态代码，截断过量输出，缺失回执不能算通过',async t=>{
  const {run}=await project(t,'module.exports=x=>{if(x===1)return process.permission.has("fs.write");if(x===2)return Function("return 2")();if(x===3)console.log("x".repeat(200000));if(x===4)process.exit(0);return x}');
  const report=await run([probe(1,false),probe(2),probe(3),probe(4)]);
  assert.deepEqual(report.results.map(r=>r.ok),[true,false,false,false]);
  assert.match(report.results[2].error,/输出超限/);
  assert.match(report.results[3].error,/回执/);
});

test('可取消运行中的死循环，未取消时超时退出',async t=>{
  const {run}=await project(t,'module.exports=()=>{for(;;){}}');
  const aborted=await run([probe(0)],AbortSignal.timeout(100));
  assert.equal(aborted.ok,false);
  assert.match(aborted.error,/取消/);
  const timed=await run([probe(0)]);
  assert.equal(timed.ok,false);
  assert.match(timed.error,/超时/);
});
