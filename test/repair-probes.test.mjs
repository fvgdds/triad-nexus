import test from 'node:test';
import assert from 'node:assert/strict';
import {appendFileSync} from 'node:fs';
import {link,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {runProbes} from '../src/server/orchestrator/node-probes.mjs';

const entry='basket.cjs';
const helperFile='math-prices.cjs';
const paired={named:true,helperFile,helperFn:'price'};
const probe=(x=2)=>({fn:'total',args:[x],expected:3*x});
const normal="const {price}=require('./math-prices.cjs');exports.FORMAT='entry';exports.total=n=>price(n)";
const helper="exports.FORMAT='prices';exports.price=x=>3*x";
async function fixture(t) {
  const dir=await mkdtemp(path.join(await realpath(tmpdir()),'triad dependency '));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}));
  const put=(file,code)=>writeFile(path.join(dir,file),code);
  await put(entry,normal);
  await put(helperFile,helper);
  const run=(options=paired,items=[probe()],signal)=>runProbes(dir,entry,items,signal,options);
  return {dir,run,put};
}

test('入口单向加载指定辅助文件，双模块导出分别记录，按题序返回',async t=>{
  const {run,put}=await fixture(t);
  const items=[1,8,3,7,6].map(probe);
  const report=await run(paired,items);
  assert.ok(report.ok,report.error);
  assert.deepEqual(report.results.map(r=>r.actual),items.map(i=>i.expected));
  for(const row of report.results)assert.deepEqual(row.surface,[
    ['FORMAT','string','entry'],['total','function'],
    [helperFile+'#FORMAT','string','prices'],[helperFile+'#price','function']
  ]);
  await put(helperFile,helper.replace("'prices'","'changed'"));
  const changed=await run();
  assert.ok(changed.ok,changed.error);
  assert.notDeepEqual(changed.results[0].surface,report.results[0].surface);
  await put(helperFile,"Object.defineProperty(exports,'price',{value:x=>3*x})");
  const hidden=await run();
  assert.ok(hidden.ok,hidden.error);
  assert.deepEqual(hidden.results[0].surface.at(-1),[helperFile+'#price','function']);
});

test('同步按需加载可用，仅声明或仅解析路径不能顶替实际依赖',async t=>{
  const {run,put}=await fixture(t);
  await put(entry,"exports.total=x=>require('./math-prices.cjs').price(x)");
  const lazy=await run();
  assert.ok(lazy.ok,lazy.error);
  for(const stmt of ["","require.resolve('./math-prices.cjs');","if(false)require('./math-prices.cjs');"]) {
    await put(entry,stmt+'exports.total=x=>3*x');
    const report=await run();
    assert.equal(report.ok,false);
    assert.match(report.error,/未实际加载/);
  }
});

test('必须是真正的自有具名函数，默认导出、继承成员、访问器或同名伪装不能顶替',async t=>{
  const {run,put}=await fixture(t);
  await put(entry,"require('./math-prices.cjs');exports.total=n=>n*3");
  for(const code of [
    'module.exports=function price(n){return n*3}',
    'module.exports=Object.create({price:n=>n*3})',
    "Object.defineProperty(exports,'price',{get:()=>n=>n*3})",
    'exports.price=3'
  ]) {
    await put(helperFile,code);
    const report=await run();
    assert.equal(report.ok,false,code);
    assert.match(report.error,/辅助模块缺少具名/);
  }
  await put(helperFile,helper);
  await put(entry,"require('./math-prices.cjs');module.exports=function total(n){return n*3}");
  assert.match((await run()).error,/导出函数/);
  await put(entry,normal+";exports['math-prices.cjs#FORMAT']='prices'");
  assert.match((await run()).error,/标识冲突/);
});

test('拒绝未授权文件、内置依赖、等价路径以及辅助模块反向或递归加载',async t=>{
  const {run,put}=await fixture(t);
  await put('third.cjs','exports.x=1');
  for(const [main,dep] of [
    [normal+";try{require('node:fs')}catch{}",helper],
    [normal+";require('./third.cjs')",helper],
    [normal.replace('./math-prices','././math-prices'),helper],
    [normal.replace("'./math-prices.cjs'","__dirname+'/math-prices.cjs'"),helper],
    [normal,helper+";require('./third.cjs')"],
    [normal,helper+";require('./basket.cjs')"],
    [normal,helper+";require('./math-prices.cjs')"]
  ]) {
    await put(entry,main);await put(helperFile,dep);
    const report=await run();
    assert.equal(report.ok,false,main+' / '+dep);
    assert.match(report.error,/只允许入口同步加载/);
  }
});

test('授权需完整，文件必须不同且无硬链接，不能把根目录列入读取白名单',async t=>{
  const {dir,run,put}=await fixture(t);
  for(const bad of [
    {named:false},{helperFn:undefined},{helperFile:undefined},{helperFn:'constructor'},
    {helperFile:entry},{helperFile:entry.toUpperCase().replace('.CJS','.cjs')},
    {helperFile:'./'+helperFile},{helperFile:'../'+helperFile},{helperFile:'lib.cjs.js'},
    {helperFile:path.join(dir,helperFile)}
  ]) {
    const report=await run({...paired,...bad});
    assert.equal(report.ok,false);
    assert.equal(report.results.length,0);
  }
  await put('third.cjs','module.exports=42');
  await put(entry,normal+";exports.total=()=>process.permission.has('fs.read',__dirname+'/third.cjs')");
  const report=await run(paired,[{...probe(),expected:false}]);
  assert.ok(report.ok,report.error);
  await link(path.join(dir,helperFile),path.join(dir,'link.cjs'));
  assert.match((await run()).error,/链接/);
});

test('不传辅助模块时保持原单文件约束和导出列表',async t=>{
  const {run,put}=await fixture(t);
  assert.equal((await run({named:true})).ok,false);
  await put(entry,'exports.total=n=>3*n');
  const old=await run({named:true});
  assert.ok(old.ok,old.error);
  assert.deepEqual(old.results[0].surface,[['total','function']]);
  const single=await run({});
  assert.ok(single.ok,single.error);
  assert.equal('surface' in single.results[0],false);
});

test('任一文件在实测期间变动即废弃整组回执',async t=>{
  const {dir,run,put}=await fixture(t);
  await put(entry,normal+';Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,150)');
  for(const file of [entry,helperFile]) {
    const timer=setInterval(()=>appendFileSync(path.join(dir,file),'\n// revised'),25);
    try {
      const report=await run();
      assert.equal(report.ok,false);
      assert.match(report.error,/模块发生变化/);
      assert.deepEqual(report.results,[]);
    } finally {clearInterval(timer);}
  }
});
