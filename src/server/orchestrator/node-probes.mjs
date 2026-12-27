import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';

const execute = promisify(execFile);
const limit = 64 * 1024;
const childMode = '--triad-probe';
const name = /^[$_\p{ID_Start}][$\p{ID_Continue}]{0,79}$/u;
const invalid = new Set(['constructor', 'prototype', '__proto__']);
const moduleName = file => typeof file==='string' &&
  /^[\p{L}\p{N}_$][\p{L}\p{N}_$ .-]{0,120}\.[cm]?js$/u.test(file) &&
  !/^(?:con|prn|aux|nul|com\d|lpt\d)\./i.test(file);

// Do not silently turn NaN into null, an array hole into null, or a Date into text.
// A bounded traversal also prevents exponentially expanding shared object graphs.
function encode(value) {
  let count = 0;
  function visit(v, depth) {
    if (++count > 16000 || depth > 48) throw Error('JSON 过大或嵌套过深');
    if (v === null || typeof v === 'boolean' || typeof v === 'string' ||
        (typeof v === 'number' && Number.isFinite(v))) return;
    const array = Array.isArray(v);
    if (typeof v !== 'object' || (!array && Object.getPrototypeOf(v) !== Object.prototype))
      throw Error('只支持同步返回普通 JSON 数据');
    const keys = Reflect.ownKeys(v);
    if (array && keys.length !== v.length + 1) throw Error('数组存在空位或额外属性');
    for (const key of keys) {
      if (array && key === 'length') continue;
      const d = Object.getOwnPropertyDescriptor(v,key);
      if (typeof key !== 'string' || !d.enumerable || !Object.hasOwn(d,'value') ||
          (array && (!/^(?:0|[1-9]\d*)$/.test(key) || +key >= v.length)))
        throw Error('请返回普通 JSON 数据，不能包含访问器或特殊属性');
      visit(d.value,depth+1);
    }
  }
  visit(value,0);
  const text = JSON.stringify(value, (_,v)=>Object.is(v,-0) ? JSON.rawJSON('-0') : v);
  if (Buffer.byteLength(text) > limit) throw Error('JSON 超出 64 KiB');
  return text;
}

function validate(items, min) {
  if (!Array.isArray(items) || items.length < min || items.length > 6) throw Error('需要 '+min+' 至 6 道独立反例');
  // Snapshot caller-owned inputs before the first await.
  const probes = JSON.parse(encode(items));
  for (const [i,p] of probes.entries()) {
    if (!p || Object.keys(p).length !== 3 || !Object.hasOwn(p,'expected') ||
        typeof p.fn !== 'string' || !name.test(p.fn) || invalid.has(p.fn) ||
        !Array.isArray(p.args) || p.args.length > 64)
      throw Error('第 '+(i+1)+' 题须包含 fn、args 数组和 expected');
    if (probes.slice(0,i).some(q=>q.fn===p.fn && isDeepStrictEqual(q.args,p.args)))
      throw Error('第 '+(i+1)+' 题输入重复');
  }
  return probes;
}

export function parseProbes(rawText) {
  if (typeof rawText !== 'string' || rawText.length > 120000 ||
      (rawText.match(/<\/?TRIAD_PROBES>/g) || []).length !== 2)
    throw Error('需要唯一的 TRIAD_PROBES 题组');
  const match = /<TRIAD_PROBES>([\s\S]*?)<\/TRIAD_PROBES>/.exec(rawText);
  if (!match || Buffer.byteLength(match[1]) > limit) throw Error('TRIAD_PROBES 格式错误或超出 64 KiB');
  let data;
  try { data = JSON.parse(match[1]); } catch { throw Error('TRIAD_PROBES 必须是合法 JSON 数组'); }
  return validate(data,2);
}

async function moduleVersion(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > 1024*1024 || path.relative(file,await realpath(file)))
    throw Error('仅允许不超过 1 MiB 的普通模块文件，拒绝链接');
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

function reason(err) {
  if (err?.name==='AbortError') return '独立反例已取消';
  if (err?.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return '子进程输出超限';
  if (err?.killed) return '独立反例执行超时';
  if (err?.code==='ENOENT') return '找不到模块或工作目录';
  return String(err?.message || err).split(/\r?\n/)[0].slice(0,200);
}

// A fresh interpreter per case. Only the function and its arguments cross the
// boundary. The random envelope identifies our receipt among application logs.
async function evaluate(root,file,probe,signal,named,helper) {
  const token = randomUUID();
  const {fn,args} = probe;
  const request = encode({token,fn,args,named,...(helper ? {helper} : {})});
  const run = execute(process.execPath,[
    '--permission','--allow-fs-read='+file,...(helper ? ['--allow-fs-read='+helper.file] : []),
    '--no-addons','--disallow-code-generation-from-strings',
    '--max-old-space-size=64',import.meta.filename,childMode,file
  ], {
    cwd:root,windowsHide:true,signal,timeout:4000,killSignal:'SIGKILL',maxBuffer:limit*2,
    env:process.platform==='win32' ? {SystemRoot:process.env.SystemRoot} : {}
  });
  run.child.stdin?.on('error',()=>{}).end(request);
  const {stdout} = await run;
  const rows = stdout.split(/\r?\n/).filter(line=>line.startsWith(token+' '));
  if (rows.length !== 1) throw Error('未收到唯一的独立反例回执');
  const receipt = JSON.parse(rows[0].slice(token.length+1));
  if (receipt.error) throw Error(receipt.error);
  if (!Object.hasOwn(receipt,'actual')) throw Error('反例没有返回值');
  return receipt;
}

export async function runProbes(workspaceDir,moduleFile,probes,signal,{named=false,helperFile,helperFn}={}) {
  try {
    if (signal?.aborted) throw Error('独立反例已取消');
    if (Number(process.versions.node.split('.')[0]) < 24) throw Error('独立反例需要 Node 24 或更新版本');
    if (!moduleName(moduleFile))
      throw Error('只能核验根目录下单个 .cjs、.mjs 或 .js 文件');
    const paired=helperFile!==undefined || helperFn!==undefined;
    if (paired && (named!==true || !moduleFile.endsWith('.cjs') || !moduleName(helperFile) ||
        !helperFile.endsWith('.cjs') || helperFile.toLowerCase()===moduleFile.toLowerCase() ||
        typeof helperFn!=='string' || !name.test(helperFn) || invalid.has(helperFn)))
      throw Error('双模块核验要求两个不同的根目录 .cjs 文件和明确的具名函数');
    const items = validate(probes,1);
    const root = path.resolve(workspaceDir);
    if (path.relative(root,await realpath(root)) || root.includes('*')) throw Error('工作区路径包含链接或通配符');
    const file = path.join(root,moduleFile);
    const helper=paired ? {file:path.join(root,helperFile),fn:helperFn} : null;
    const files=helper ? [file,helper.file] : [file];
    const snapshot=()=>Promise.all(files.map(moduleVersion));
    const before = await snapshot();
    const runCase=async p=>{
      try {
        const {actual,surface} = await evaluate(root,file,p,signal,named,helper);
        if (named) p.surface=surface;
        if (isDeepStrictEqual(actual,p.expected)) return {...p,actual,ok:true};
        return {...p,actual,ok:false,error:'预期 '+encode(p.expected).slice(0,120)+'，实测 '+encode(actual).slice(0,120)};
      } catch(err) { return {...p,actual:null,ok:false,executionError:true,error:reason(err)}; }
    };
    const results=[];
    const batchSize=paired ? 2 : items.length;
    for(let i=0;i<items.length;i+=batchSize) {
      if(signal?.aborted)throw Error('独立反例已取消');
      results.push(...await Promise.all(items.slice(i,i+batchSize).map(runCase)));
    }
    if (signal?.aborted) throw Error('独立反例已取消');
    if (!isDeepStrictEqual(before,await snapshot())) throw Error('反例执行期间模块发生变化');
    const index = results.findIndex(row=>!row.ok);
    return index<0 ? {ok:true,results} : {ok:false,results,error:'第 '+(index+1)+' 题 · '+results[index].error};
  } catch(err) { return {ok:false,results:[],error:reason(err)}; }
}

// Keep the module filename out of entry keys so a removed helper export cannot
// be replaced by an unrelated entry property with the same display name.
function exportSurface(mod,prefix='',required) {
  const keys=Object.keys(mod);
  if(required && !keys.includes(required) && Object.hasOwn(mod,required))keys.push(required);
  return keys.sort().map(key=>{
    const d=Object.getOwnPropertyDescriptor(mod,key);
    const type=Object.hasOwn(d,'value') ? typeof d.value : 'accessor';
    const constant=/^[A-Z][A-Z0-9_]*$/.test(key) && ['string','number','boolean'].includes(type);
    return constant ? [prefix+key,type,d.value] : [prefix+key,type];
  });
}

function pairedLoader(file,helper) {
  const entryURL=pathToFileURL(file).href;
  const helperURL=pathToFileURL(helper.file).href;
  const relative='./'+path.basename(helper.file);
  let loaded=false, denied=false;
  const reject=()=>{
    denied=true;
    throw Error('只允许入口同步加载指定辅助模块 '+relative);
  };
  registerHooks({
    resolve(specifier,context,next) {
      const entry=context.parentURL===import.meta.url && specifier===file;
      const child=context.parentURL===entryURL && specifier===relative;
      if ((!entry && !child) || !context.conditions.includes('require')) reject();
      const result=next(specifier,context);
      if(result.url!==(entry ? entryURL : helperURL))reject();
      return result;
    },
    load(url,context,next) {
      if(context.format!=='commonjs' || (url!==helperURL && url!==entryURL))reject();
      const result=next(url,context);
      if(url===helperURL)loaded=true;
      return result;
    }
  });
  // A successful require.resolve alone cannot establish the dependency. Check
  // the original load graph without importing the helper from the driver.
  return cache=>{
    if(denied)reject();
    const dep=cache[helper.file];
    if(!loaded || !dep?.loaded || !cache[file]?.children.includes(dep))
      throw Error('入口未实际加载辅助模块 '+relative);
    // CommonJS can satisfy a repeated relative request from its cache without
    // another resolve hook. The loaded graph must still have a single edge.
    if(dep.children.length || cache[file].children.some(child=>child!==dep))reject();
    const fn=dep.exports!=null && Object.getOwnPropertyDescriptor(dep.exports,helper.fn)?.value;
    if(typeof fn!=='function')throw Error('辅助模块缺少具名导出函数 '+helper.fn);
    return dep.exports;
  };
}

// Fixed driver. No model-authored program text, expressions or command lines.
// Node permissions limit access for local project code, not an OS sandbox.
async function child() {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const part of process.stdin) input += part;
  const {token,fn,args,named,helper} = JSON.parse(input);
  const file = process.argv[3];
  const send = process.stdout.write.bind(process.stdout);
  try {
    const load = createRequire(import.meta.url);
    const dependency=helper && pairedLoader(file,helper);
    if(!helper)registerHooks({resolve(specifier,context,next) {
      if (specifier!==file) throw Error('仅支持无外部依赖的单文件纯函数');
      return next(specifier,context);
    }});
    for (const key of ['fetch','WebSocket','EventSource']) Object.defineProperty(globalThis,key,{value:undefined});
    Object.defineProperty(process,'getBuiltinModule',{value:undefined});
    const mod = load(file);
    const own = (obj,key)=>obj!=null && Object.hasOwn(obj,key) ? obj[key] : undefined;
    const base = named ? null : typeof mod==='function' ? mod : own(mod,'default');
    const direct = typeof base==='function' && [base.name,'default',path.parse(file).name].includes(fn);
    const call = helper ? Object.getOwnPropertyDescriptor(mod,fn)?.value :
      named ? own(mod,fn) : own(mod,fn) ?? (direct ? base : own(base,fn));
    const surface=named && exportSurface(mod,'',helper && fn);
    if (typeof call !== 'function') throw Error('找不到公开导出函数 '+fn);
    const actual = Reflect.apply(call,undefined,args);
    if(helper) {
      const prefix=path.basename(helper.file)+'#';
      if(surface.some(([key])=>key.startsWith(prefix)))throw Error('入口与辅助模块的导出标识冲突');
      surface.push(...exportSurface(dependency(load.cache),prefix,helper.fn));
    }
    send('\n'+token+' '+encode(named ? {actual,surface} : {actual})+'\n');
  } catch(err) {
    send('\n'+token+' '+JSON.stringify({error:reason(err) || '模块执行异常'})+'\n');
  }
}

if (process.argv[1]===import.meta.filename && process.argv[2]===childMode) await child();
