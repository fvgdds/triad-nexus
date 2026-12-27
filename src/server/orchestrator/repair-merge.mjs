import {createHash} from 'node:crypto';
import {lstatSync,readFileSync} from 'node:fs';
import {chmod,lstat,mkdtemp,readFile,rename,rmdir,unlink,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {mergeCandidate} from './candidate.mjs';
import {assertWorkspace,bindWorkspace,matchVersions} from './task-files.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

function validateFiles(files) {
  if(!Array.isArray(files) || ![2,3].includes(files.length) ||
     files.some(f=>typeof f!=='string' || !f || /^[.]|[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(f)) ||
     new Set(files.map(f=>f.toLowerCase())).size!==files.length) {
    throw Error('修复只接受两个或三个不同的根目录文件');
  }
  if(files.length===3) {
    const suffix=/\.(?:test|spec)\.cjs$/i;
    const tests=files.filter(file=>suffix.test(file));
    if(!files.every(file=>file.endsWith('.cjs')) || tests.length!==1 ||
       !files.includes(tests[0].replace(suffix,'.cjs'))) {
      throw Error('三文件修复需要两个 .cjs 模块和入口同名的 .test.cjs 或 .spec.cjs');
    }
  }
}

function orderedVersions(files,versions) {
  if(!Array.isArray(versions) || versions.length!==files.length)throw Error('修复文件与版本数量不符');
  return [...files].sort().map(file=>{
    const hash=versions.find(v=>v?.file===file)?.hash;
    if(!hash)throw Error('修复版本与文件不符 · '+file);
    return {file,hash};
  });
}

async function plain(root,file) {
  const info=await lstat(path.join(root,file));
  if(!info.isFile() || info.nlink!==1)throw Error('修复文件不是普通单链接文件 · '+file);
  return info;
}

// A later editor save can replace the file even when the bytes are identical.
function installedStamp(root,file) {
  const {dev,ino,mtimeNs}=lstatSync(path.join(root,file),{bigint:true});
  return [dev,ino,mtimeNs].join('/');
}

// Cancellation stops publishing, never the recovery of a previously replaced file.
async function restore(binding,entry) {
  const {file,bytes,mode,installedMode,version}=entry;
  const root=binding.root;
  await assertWorkspace(binding);
  const dir=await mkdtemp(path.join(root,'.triad-restore-'));
  const temp=path.join(dir,'original');
  try {
    await writeFile(temp,bytes,{flag:'wx',mode:mode & 0o777});
    await chmod(temp,mode & 0o777);
    await assertWorkspace(binding);
    if((await plain(root,file)).mode!==installedMode)throw Error('文件属性已变化');
    await matchVersions(root,[version]);
    if(installedStamp(root,file)!==entry.stamp)throw Error('文件已被重新保存');
    await rename(temp,path.join(root,file));
    await assertWorkspace(binding);
    await matchVersions(root,[{file,hash:digest(bytes)}]);
  } finally {
    await unlink(temp).catch(()=>{});
    await rmdir(dir).catch(()=>{});
  }
}

export async function mergeRepair(copy,files,signal,applied,before,versions,binding) {
  signal?.throwIfAborted();
  validateFiles(files);
  files=[...files];
  const original=orderedVersions(files,before);
  const expected=orderedVersions(files,versions);
  binding ??= await bindWorkspace(copy.workspace);
  if(path.relative(binding.root,path.resolve(copy.workspace)) || copy.directory!==copy.binding.root ||
     binding.identity===copy.binding.identity)
    throw Error('修复工作区与原绑定不符');
  await assertWorkspace(binding);
  await assertWorkspace(copy.binding);
  const saved=new Map();
  for(const [i,{file,hash}] of original.entries()) {
    const source=await plain(binding.root,file);
    const candidate=await plain(copy.directory,file);
    const bytes=await readFile(path.join(binding.root,file));
    if(copy.initial.get(file)?.hash!==hash || digest(bytes)!==hash)throw Error('原文件有并发变更 · '+file);
    saved.set(file,{file,bytes,mode:source.mode,installedMode:candidate.mode,version:expected[i]});
  }
  await matchVersions(copy.directory,expected);
  await assertWorkspace(binding);
  const written=[];
  const start=applied.length;
  try {
    // mergeCandidate reports each completed rename before starting the next.
    // Keep the journal even if the caller aborts as soon as it sees an update.
    await mergeCandidate(copy,files,signal,{push(file) {
      written.push(file);
      saved.get(file).stamp=installedStamp(binding.root,file);
      applied.push(file);
      signal?.throwIfAborted();
      for(const b of [binding,copy.binding]) {
        const info=lstatSync(b.root,{bigint:true});
        if([info.dev,info.ino,info.birthtimeNs].join('/')!==b.identity)
          throw Error('合入期间工作区身份已改变');
      }
      // Recheck every remaining candidate before the next replacement.
      for(const v of expected)if(!written.includes(v.file)) {
        const next=path.join(copy.directory,v.file);
        const info=lstatSync(next);
        if(!info.isFile() || info.nlink!==1 || digest(readFileSync(next))!==v.hash)
          throw Error('合入期间候选版本改变 · '+v.file);
      }
    }});
    await assertWorkspace(binding);
    await assertWorkspace(copy.binding);
    await matchVersions(copy.directory,expected);
    for(const file of files) {
      await plain(binding.root,file);
      await plain(copy.directory,file);
    }
    await matchVersions(binding.root,expected);
    signal?.throwIfAborted();
  } catch(error) {
    const blocked=[];
    for(const file of written.reverse()) {
      try {
        await restore(binding,saved.get(file));
        const index=applied.indexOf(file,start);
        if(index!==-1)applied.splice(index,1);
      } catch(err) {
        blocked.push(file+'（'+err.message+'）');
      }
    }
    if(blocked.length)throw Object.assign(
      Error('修复回滚未完成，请核对 '+blocked.join('、')+' · 原因：'+error.message,{cause:error}),
      {code:'TRIAD_REPAIR_ROLLBACK'});
    throw error;
  }
}
