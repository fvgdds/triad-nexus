import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,renameSync,writeFileSync} from 'node:fs';
import {link,mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createCandidate,disposeCandidate} from '../src/server/orchestrator/candidate.mjs';
import {bindWorkspace,fileVersions,matchVersions} from '../src/server/orchestrator/task-files.mjs';
import {mergeRepair} from '../src/server/orchestrator/repair-merge.mjs';

const files=['history.cjs','history.test.cjs'];
const original=file=>Buffer.from('\ufeff// '+file+'\r\n// 原稿，无尾换行');
const edited=file=>Buffer.concat([original(file),Buffer.from('\r\n// regression')]);

async function fixture(t,names=files) {
  const parent=await mkdtemp(path.join(await realpath(tmpdir()),'triad-repair-merge-'));
  t.after(()=>rm(parent,{recursive:true,force:true,maxRetries:3}));
  const root=path.join(parent,'project');
  await mkdir(root);
  for(const file of names)await writeFile(path.join(root,file),original(file));
  const binding=await bindWorkspace(root);
  const before=await fileVersions(root,names);
  const copy=await createCandidate(root);
  t.after(()=>disposeCandidate(copy));
  for(const file of names)await writeFile(path.join(copy.directory,file),edited(file));
  const versions=await fileVersions(copy.directory,names);
  const controller=new AbortController();
  const applied=[];
  // Use the existing progress hook to inject a real file change at a precise point.
  const merge=onCommit=>{
    if(onCommit)Object.defineProperty(applied,'push',{value(file) {
      const n=Array.prototype.push.call(this,file);
      onCommit(file,n);
      return n;
    }});
    return mergeRepair(copy,names,controller.signal,applied,before,versions,binding);
  };
  function replaceProject() {
    renameSync(root,path.join(parent,'old'));
    mkdirSync(root);
    for(const f of names)writeFileSync(path.join(root,f),original(f));
  }
  return {root,copy,binding,applied,before,versions,merge,controller,replaceProject};
}

test('两个已有文件成功合入，按候选版本验收',async t=>{
  const {root,merge,versions,applied}=await fixture(t);
  await merge();
  await matchVersions(root,versions);
  assert.deepEqual([...applied].sort(),files);
  assert.deepEqual((await readdir(root)).sort(),files);
});

for(const stop of [0,1,2])test('第 '+stop+' 个文件时取消，原字节、目录与合入清单均恢复',async t=>{
  const {root,merge,applied,controller,before}=await fixture(t);
  if(!stop)controller.abort();
  await assert.rejects(merge((_,n)=>{if(n===stop)controller.abort()}),{name:'AbortError'});
  assert.equal(applied.length,0);
  await matchVersions(root,before);
  assert.deepEqual((await readdir(root)).sort(),files);
});

test('两个文件之间用户修改未合入的文件，回滚首个文件且保留用户手稿',async t=>{
  const {root,merge,applied}=await fixture(t);
  let user;
  await assert.rejects(merge(file=>{
    user=files.find(f=>f!==file);
    writeFileSync(path.join(root,user),'用户手稿');
  }),/并发变更/);
  assert.equal(applied.length,0);
  for(const f of files)assert.deepEqual(await readFile(path.join(root,f)),f===user?Buffer.from('用户手稿'):original(f));
});

test('第一份落盘后另一份候选被改写，禁止写入新内容并还原第一份',async t=>{
  const {root,copy,merge,applied,before}=await fixture(t);
  await assert.rejects(merge(file=>{
    writeFileSync(path.join(copy.directory,files.find(f=>f!==file)),'unverified');
  }),/候选版本改变/);
  await matchVersions(root,before);
  assert.equal(applied.length,0);
});

test('取消时用户改写已合入的文件，保留手稿并标明回滚受阻',async t=>{
  const {root,merge,applied,controller}=await fixture(t);
  await assert.rejects(merge(file=>{
    writeFileSync(path.join(root,file),'updated');
    controller.abort();
  }),{code:'TRIAD_REPAIR_ROLLBACK'});
  assert.equal(applied.length,1);
  assert.equal(await readFile(path.join(root,applied[0]),'utf8'),'updated');
});

test('正式目录复验失败，保留用户改写的已合入文件，只撤回另一份并明确报告',async t=>{
  const {root,merge,applied}=await fixture(t);
  await assert.rejects(merge((_,n)=>{
    if(n===2)writeFileSync(path.join(root,files[0]),'用户重写');
  }),/回滚未完成.*history\.cjs/);
  assert.deepEqual([...applied],[files[0]]);
  assert.equal(await readFile(path.join(root,files[0]),'utf8'),'用户重写');
  assert.deepEqual(await readFile(path.join(root,files[1])),original(files[1]));
  assert.deepEqual((await readdir(root)).sort(),files);
});

for(const when of ['合入前','合入中'])test('同路径替换正式工作区 · '+when,async t=>{
  const {root,replaceProject,merge,before}=await fixture(t);
  if(when==='合入前')replaceProject();
  await assert.rejects(merge((_,n)=>{if(n===1)replaceProject()}),when==='合入前'?/身份/:/回滚未完成.*身份/);
  await matchVersions(root,before);
});

for(const type of ['越界','版本','硬链接','错配'])test('候选'+type+'被拒绝且不修改正式目录',async t=>{
  const {root,merge,applied,copy,before,versions}=await fixture(t);
  const target=path.join(copy.directory,files[0]);
  if(type==='越界')await writeFile(path.join(copy.directory,'extra.cjs'),'extra');
  if(type==='版本')await writeFile(target,'late');
  if(type==='硬链接')await link(target,path.join(path.dirname(root),'linked'));
  if(type==='错配')versions[0].file=files[1];
  await assert.rejects(merge(),/超出|版本|链接|不符/);
  await matchVersions(root,before);
  assert.equal(applied.length,0);
  assert.deepEqual((await readdir(root)).sort(),files);
});

const triple=['history.cjs','amount.cjs','history.test.cjs'];

for(const suffix of ['test','spec'])test('三文件合入 · 入口、辅助模块及同名 '+suffix+' 测试逐一验收',async t=>{
  const names=['history.'+suffix+'.cjs','amount.cjs','history.cjs'];
  const {root,merge,applied,before,versions}=await fixture(t,names);
  before.reverse(); // A receipt must be matched by name, regardless of list order.
  await merge();
  await matchVersions(root,versions);
  assert.deepEqual([...applied].sort(),[...names].sort());
  assert.deepEqual((await readdir(root)).sort(),[...names].sort());
});

for(const stop of [0,1,2,3])test('三文件合入 · 写入 '+stop+' 份后取消，按实际写入的反序逐份还原',async t=>{
  const {root,merge,applied,before,controller}=await fixture(t,triple);
  const written=[],restored=[];
  Object.defineProperty(applied,'splice',{value(index,count) {
    restored.push(this[index]);
    return Array.prototype.splice.call(this,index,count);
  }});
  if(stop===0)controller.abort();
  await assert.rejects(merge((file,n)=>{
    written.push(file);
    if(n===stop)controller.abort();
  }),{name:'AbortError'});
  assert.equal(written.length,stop);
  assert.deepEqual(restored,[...written].reverse());
  await matchVersions(root,before);
  assert.equal(applied.length,0);
  assert.deepEqual((await readdir(root)).sort(),[...triple].sort());
});

for(const user of [true,false])test('第三份'+(user?'正式文件被用户改写':'候选内容失效')+'时撤回前两份',async t=>{
  const {root,copy,merge,applied}=await fixture(t,triple);
  let pending;
  await assert.rejects(merge((_,n)=>{
    if(n!==2)return;
    pending=triple.find(f=>!applied.includes(f));
    writeFileSync(path.join(user?root:copy.directory,pending),'后续手稿');
  }),user?/并发变更/:/候选版本改变/);
  assert.ok(pending);
  assert.equal(applied.length,0);
  for(const file of triple)assert.deepEqual(await readFile(path.join(root,file)),
    user && pending===file?Buffer.from('后续手稿'):original(file));
});

test('第三份落盘后出现故障，中间一份用户已改写，其余两份仍须撤回',async t=>{
  const {root,merge,applied}=await fixture(t,triple);
  let changed;
  await assert.rejects(merge((_,n)=>{
    if(n!==3)return;
    changed=applied[1];
    writeFileSync(path.join(root,changed),'保留的新稿');
    throw Error('模拟写入后异常');
  }),err=>err.code==='TRIAD_REPAIR_ROLLBACK' && err.message.includes(changed) && err.cause.message==='模拟写入后异常');
  assert.deepEqual([...applied],[changed]);
  for(const file of triple)assert.deepEqual(await readFile(path.join(root,file)),
    file===changed?Buffer.from('保留的新稿'):original(file));
  assert.deepEqual((await readdir(root)).sort(),[...triple].sort());
});

test('取消前用户用等内容新文件替换首份，保留用户保存的版本',async t=>{
  const {root,merge,applied,controller}=await fixture(t,triple);
  let first;
  await assert.rejects(merge((_,n)=>{
    if(n!==2)return;
    first=applied[0];
    const draft=path.join(root,'editor.tmp');
    writeFileSync(draft,edited(first));
    renameSync(draft,path.join(root,first));
    controller.abort();
  }),/回滚未完成.*重新保存/);
  assert.deepEqual([...applied],[first]);
  for(const file of triple)assert.deepEqual(await readFile(path.join(root,file)),file===first?edited(file):original(file));
});

test('三文件合入 · 拒绝越界、版本缺失或错配、硬链接和路径别名',async t=>{
  const {root,copy,binding,applied,before,versions,merge}=await fixture(t,triple);
  const attempt=(names,old=before,next=versions)=>mergeRepair(copy,names,null,applied,old,next,binding);
  for(const names of [
    [triple[0]], [...triple,'four.cjs'], [...files,'../amount.cjs'], [...files,'HISTORY.cjs'],
    [...files,'amount.cjs.'], [...files,'amount.cjs '], [...files,'second.spec.cjs'],
    [...files,'amount.js'], ['amount.cjs','helper.cjs','history.test.cjs']
  ]) await assert.rejects(attempt(names),/根目录文件|三文件修复/);
  await assert.rejects(attempt(triple,before.slice(1)),/数量不符/);
  await assert.rejects(attempt(triple,before,versions.slice(1)),/数量不符/);
  await assert.rejects(attempt(triple,before,[versions[0],versions[1],versions[0]]),/版本与文件不符/);
  await assert.rejects(mergeRepair({...copy,directory:root,binding},triple,null,applied,before,versions,binding),/原绑定不符/);
  await assert.rejects(attempt(triple,before,versions.map(v=>v.file==='amount.cjs'?{...v,hash:'stale'}:v)),/版本发生变化/);
  const extra=path.join(copy.directory,'extra.cjs');
  await writeFile(extra,'额外文件');
  await assert.rejects(merge(),/超出任务范围/);
  await rm(extra);
  await link(path.join(copy.directory,'amount.cjs'),path.join(path.dirname(root),'linked'));
  await assert.rejects(merge(),/单链接文件/);
  assert.equal(applied.length,0);
  await matchVersions(root,before);
  assert.deepEqual((await readdir(root)).sort(),[...triple].sort());
});
