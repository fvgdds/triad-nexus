import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileVersions, bindWorkspace, assertWorkspace } from './task-files.mjs';

const key = f => process.platform==='win32' ? f.toLowerCase() : f;
const limit = 1024**3;
async function inventory(root, copy, signal, baseline=false) {
  let size=0;
  const map=new Map();
  async function walk(dir) {
    for(const entry of await fs.readdir(path.join(root,dir),{withFileTypes:true})) {
      signal?.throwIfAborted();
      if((copy || baseline) && entry.name==='.git') continue;
      const file = path.posix.join(dir,entry.name);
      const src = path.join(root,file);
      if(entry.isDirectory()) {
        if(copy) await fs.mkdir(path.join(copy,file));
        await walk(file);
        continue;
      }
      if(!entry.isFile()) throw Error('无法隔离链接或特殊文件 · '+file);
      const info=await fs.lstat(src);
      size+=info.size;
      if(size>limit || map.size>=50000) throw Error('隔离副本超过 1 GiB 或 5 万文件，请缩小工作目录');
      if(copy) await fs.copyFile(src,path.join(copy,file),constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      const [version]=await fileVersions(copy || root,[file]);
      map.set(file,{...version,mode:info.mode});
    }
  }
  await walk('');
  return map;
}
export async function createCandidate(workspace,signal) {
  const root=await fs.realpath(tmpdir());
  const relative=path.relative(workspace,root);
  if(!path.isAbsolute(relative) && relative.split(path.sep)[0]!=='..') throw Error('临时目录位于项目内，无法隔离');
  const directory=await fs.mkdtemp(path.join(root,'triad-copy-'));
  const binding=await bindWorkspace(directory);
  const candidate={directory,binding,workspace};
  try {
    candidate.initial=await inventory(workspace,directory,signal);
    return candidate;
  } catch(error) {
    await disposeCandidate(candidate);
    throw error;
  }
}
export async function disposeCandidate(candidate) {
  await assertWorkspace(candidate.binding);
  if(candidate.directory!==candidate.binding.root || !path.basename(candidate.directory).startsWith('triad-copy-')) throw Error('无法确认候选目录');
  await fs.rm(candidate.directory,{recursive:true,force:true,maxRetries:2});
  // A successful resume can retire its original copy only if nobody edited it.
  if (candidate.restoredFrom) {
    const saved=candidate.restoredFrom;
    try {
      await assertWorkspace(saved.binding);
      if (fingerprint(await inventory(saved.binding.root))===saved.version) {
        await disposeCandidate({directory:saved.binding.root,binding:saved.binding});
      }
    } catch { /* Leave a moved or busy candidate intact. */ }
  }
}
async function checkTarget(candidate,file,create) {
  const target=path.resolve(candidate.workspace,file);
  const rel=path.relative(candidate.workspace,target);
  if(!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.split(path.sep).some(s=>s.toLowerCase()==='.git')) throw Error('不合法的合入路径 · '+file);
  let parent=candidate.workspace;
  for(const part of rel.split(path.sep).slice(0,-1)) {
    parent=path.join(parent,part);
    if(create) await fs.mkdir(parent).catch(e=>{if(e.code!=='EEXIST') throw e;});
    const stat=await fs.lstat(parent).catch(e=>{if(e.code!=='ENOENT') throw e;});
    if(!stat) break;
    if(!stat.isDirectory()||stat.isSymbolicLink()) throw Error('父目录已变化 · '+file);
  }
  const before=candidate.initial.get(file);
  const info=await fs.lstat(target).catch(e=>{if(e.code!=='ENOENT') throw e;});
  if(before ? !info?.isFile() || info.nlink!==1 || info.mode!==before.mode ||
      (await fileVersions(candidate.workspace,[file]))[0].hash!==before.hash : !!info) {
    throw Error('原文件有并发变更，保留候选 · '+file);
  }
  return target;
}
export async function mergeCandidate(candidate,files,signal,applied) {
  await assertWorkspace(candidate.binding);
  const now=await inventory(candidate.directory,null,signal);
  const before=candidate.initial;
  const changes=[...new Set([...now.keys(),...before.keys()])].filter(file=>
    now.get(file)?.hash!==before.get(file)?.hash || now.get(file)?.mode!==before.get(file)?.mode);
  const outside=changes.filter(file=>!files.some(f=>key(f)===key(file)));
  if(outside.length) throw Error('候选改动超出任务范围 · '+outside.join('、'));
  for(const file of changes) {
    if(!now.has(file)) throw Error('删除操作需要人工确认 · '+file);
    await checkTarget(candidate,file,false);
  }
  for(const file of changes) {
    signal?.throwIfAborted();
    const target=await checkTarget(candidate,file,true);
    const source=path.join(candidate.directory,file);
    if(!before.has(file)) await fs.copyFile(source,target,constants.COPYFILE_EXCL);
    else {
      const staging=await fs.mkdtemp(path.join(path.dirname(target),'.triad-'));
      const temp=path.join(staging,'new');
      try {
        await fs.copyFile(source,temp,constants.COPYFILE_EXCL);
        await checkTarget(candidate,file,false);
        await fs.rename(temp,target);
      } finally {
        await fs.unlink(temp).catch(()=>{});
        await fs.rmdir(staging).catch(()=>{});
      }
    }
    applied.push(file);
  }
}

function fingerprint(files) {
  return createHash('sha256').update(JSON.stringify([...files].sort(([a],[b])=>a<b?-1:a>b?1:0))).digest('hex');
}

export async function checkpointCandidate(copy,signal) {
  await assertWorkspace(copy.binding);
  return {binding:copy.binding,baseline:fingerprint(copy.initial),
    version:fingerprint(await inventory(copy.directory,null,signal))};
}

export async function restoreCandidate(workspace,saved,signal,{files=[],siblings=[]}={}) {
  const directory=saved.binding.root;
  if(path.dirname(directory)!==await fs.realpath(tmpdir()) || !path.basename(directory).startsWith('triad-copy-')) {
    throw Error('候选目录身份不符');
  }
  await assertWorkspace(saved.binding);
  const initial=await inventory(workspace,null,signal,true);
  const snapshot=await inventory(directory,null,signal);
  if(fingerprint(snapshot)!==saved.version) throw Error('候选文件已改变，旧验收回执失效');
  if(fingerprint(initial)===saved.baseline) return {workspace,initial,directory,binding:saved.binding};

  // Reconstruct the exact original baseline. Outside this card's write set the
  // sealed candidate still has the pre-merge versions of its sibling files.
  const owns=new Set(files.map(key));
  const baseline=new Map(initial);
  const conflict=()=>new Error('正式目录已改变，请先核对基线冲突');
  for (const {file,hash} of siblings) {
    if (owns.has(key(file))) continue;
    if (initial.get(file)?.hash!==hash) throw conflict();
    const prior=snapshot.get(file);
    if (prior && prior.mode!==initial.get(file).mode) throw conflict();
    if (prior) baseline.set(file,prior);
    else baseline.delete(file);
  }
  if(fingerprint(baseline)!==saved.baseline) throw conflict();

  // Never edit the sealed checkpoint while rebasing. Review a fresh copy of
  // the workspace with only this card's original outputs overlaid.
  const refreshed=await createCandidate(workspace,signal);
  try {
    if(fingerprint(refreshed.initial)!==fingerprint(initial)) throw conflict();
    const expected=new Map(initial);
    for(const [file,entry] of snapshot) {
      const prior=baseline.get(file);
      if(prior?.hash===entry.hash && prior.mode===entry.mode) continue;
      if(!owns.has(key(file))) throw conflict();
      const dest=path.join(refreshed.directory,file);
      await fs.mkdir(path.dirname(dest),{recursive:true});
      await fs.copyFile(path.join(directory,file),dest);
      expected.set(file,entry);
    }
    if([...baseline.keys()].some(file=>!snapshot.has(file)) ||
      fingerprint(await inventory(refreshed.directory,null,signal))!==fingerprint(expected)) throw conflict();
    refreshed.restoredFrom=saved;
    return refreshed;
  } catch(error) {
    await disposeCandidate(refreshed);
    throw error;
  }
}

// Source files can contain quotes, literal newlines, regexes and backslashes.
// Prefer verbatim blocks. Keep strict JSON compatibility for older clients.
function responseFiles(text) {
  if (/^<TRIAD_FILE\b/im.test(text)) {
    const blocks=[...text.matchAll(/^<TRIAD_FILE path="([^"\r\n]+)">[ \t]*\r?\n([\s\S]*?)^<\/TRIAD_FILE>[ \t]*\r?$/gim)];
    if (!blocks.length || blocks.length!==(text.match(/^<TRIAD_FILE\b/gim)||[]).length ||
        blocks.length!==(text.match(/^<\/TRIAD_FILE>/gim)||[]).length) {
      throw Error('文件块不完整，未写入任何文件');
    }
    return blocks.map(([,file,content])=>({file,content:content.replace(/\r?\n$/,'')}));
  }
  const body=text.match(/<FILES_JSON>([\s\S]*?)<\/FILES_JSON>/i)?.[1];
  if (!body) return null;
  try { return JSON.parse(body); }
  catch {
    // Fix only literal control characters inside quoted strings. Do not guess
    // missing braces, filenames, escaped quotes or truncated file contents.
    let quoted=false, escaped=false, fixed='';
    for(const ch of body) {
      if(escaped) escaped=false;
      else if(quoted && ch==='\\') escaped=true;
      else if(ch==='"') quoted=!quoted;
      fixed+=quoted && ch<' ' ? JSON.stringify(ch).slice(1,-1) : ch;
    }
    return JSON.parse(fixed);
  }
}

// Restricted authors return file data. The platform owns all writes to the isolated copy.
export function checkedFileResponse(files,text) {
  const changes=responseFiles(text);
  if(changes===null) return false;
  if(!Array.isArray(changes) || !changes.length || changes.some(item=>
    !item || typeof item.file!=='string' || !files.includes(item.file) || typeof item.content!=='string' ||
    item.file.split('/').some(p=>!p || p.startsWith('.') || /[:\\]/.test(p))) ||
    new Set(changes.map(item=>key(item.file))).size!==changes.length) {
    throw Error('成员返回了未获准的写入路径或无效内容');
  }
  return changes;
}

export async function applyFileResponse(directory,files,text,transform) {
  const changes=checkedFileResponse(files,text);
  if(!changes)return false;
  if(transform) for(const item of changes)item.content=transform(item.file,item.content);
  for(const {file,content} of changes) {
    const dest=path.join(directory,file);
    await fs.mkdir(path.dirname(dest),{recursive:true});
    if(path.relative(path.dirname(dest),await fs.realpath(path.dirname(dest)))) throw Error('拒绝向链接目录写入');
    const info=await fs.lstat(dest).catch(e=>{if(e.code!=='ENOENT')throw e;});
    if(info && (!info.isFile() || info.nlink!==1)) throw Error('拒绝覆盖链接');
    await fs.writeFile(dest,content,'utf8');
  }
  return true;
}
