import { fileVersions } from './task-files.mjs';
import { stat } from 'node:fs/promises';
import path from 'node:path';

const fileKey = name => process.platform === 'win32' ? name.toLowerCase() : name;
const output = /(?:创建|生成|新增|写入(?!范围)|交付(?:文件)?(?:为)?|另附|附上|附带|配套输出|另交|只交|提交文件|导出|create\b)/i;
const protect = /^(?:请\s*)?(?:(?:禁止|别|不得|不要|不允许|严禁|不准|不能|勿|不)\s*(?:修改|更改|写入|改动|删除)|保持)/;
function bareNames(clause) {
  // Split conjunctions between paths only, keeping Chinese filenames intact.
  const separated = clause.replace(/(\.[a-z][a-z0-9]{0,10})(?:以及|和|与|及|并附)(?=[\w.\u3400-\u9fff/\\-]+\.[a-z])/ig,'$1 ');
  return [...separated.matchAll(/(?:^|[\s、,：:"'“”\x60])((?:[\w.\u3400-\u9fff-]+[\\/])*[\w.\u3400-\u9fff-]+\.[a-z][a-z0-9]{0,10})(?=$|[\s、,:"'“”\x60])/ig)]
    .map(m => m[1].replace(/\\/g,'/').replace(/^\.\//,'')).filter(f => !f.split('/').includes('..'));
}
function names(clause) {
  // Preserve quoted paths as a unit instead of silently taking the last word.
  const result=[];
  let offset=0;
  for (const m of clause.matchAll(/\x60([^\x60]+)\x60|"([^"]+)"|'([^']+)'|“([^”]+)”/g)) {
    result.push(...bareNames(clause.slice(offset,m.index)));
    const token=m.slice(1).find(Boolean).trim().replace(/\\/g,'/').replace(/^\.\//,'');
    if (/^(?:[\w.\u3400-\u9fff -]+\/)*[\w.\u3400-\u9fff -]+\.[a-z][a-z0-9]{0,10}$/i.test(token)
        && !token.split('/').includes('..')) result.push(token);
    else result.push(...bareNames(token));
    offset=m.index+m[0].length;
  }
  return result.concat(bareNames(clause.slice(offset)));
}
const negative = /(?:不要|禁止|不得|不能|别|不允许|严禁|无需|不准|不用|不需要|不必|未曾|未|勿|不)\s*(?:直接|自动|自行|额外|再|实际|进行|允许)?\s*(安装|联网|上网|访问网络|发布|部署|上传|推送)/g;
const kind = action => action==='安装' ? 'install' : /联网|上网|访问网络/.test(action) ? 'network' : 'publish';
function separateRestrictions(text) {
  return String(text).replace(/(?:禁止|不得|不要|不能|不允许|严禁|不准|无需|不用|不需要|不必|别|勿|不)\s*(?:修改|更改|改动|写入|安装|联网|上网|访问网络|发布|部署|上传|推送)[^。；，\n]*/g,
    clause=>clause.replace(/\s*(?:、|或是|或者|或|以及|及|和|与)\s*(?=安装|联网|上网|访问网络|发布|上传|部署|推送)/g,'，禁止'));
}

export function operations(text) {
  const denied={install:false,network:false,publish:false};
  const instructions=separateRestrictions(text).replace(negative,(_,action)=>{
    denied[kind(action)]=true;
    return '';
  });
  if(/离线(?:执行|操作|开发)|禁止网络|断网运行/.test(text)) denied.network=true;
  return {denied,instructions};
}

export function deliveryContract(request) {
  const scope = /^(?:请)?(?:写入范围仅限|只允许写入|仅可修改)/;
  const required = [], fresh = [], protectedFiles = [], allowed = [], references = [], optional = [], instructions = [];
  // A comma may separate two paths or start a new instruction.
  const clauses=separateRestrictions(request).split(/[，。！？；;\n]|,(?=\s*(?:请)?(?:勿|不|禁止|严禁|别|保持|参考|只交|附带|另附|交付|创建|新增|生成|导出|写入)(?![.\w]))/);
  for (const part of clauses.map(s=>s.trim())) {
    const files = names(part.replace(protect,' ').replace(scope,' ').replace(/^(?:创建|新增|生成|导出|写入)(?=[a-z0-9_])/i, ' '));
    if (/^(?:请)?(?:无需|不用|不必|可选|按需|可以不)/.test(part)) {
      optional.push(...files);
    } else if (/^(?:请)?(?:参考|读取|依据|输入文件|查阅|基于)/.test(part) && !output.test(part)) {
      references.push(...files);
    } else if (protect.test(part) && files.length) {
      protectedFiles.push(...files);
      // Only a fully parsed, local exception may relax global read-only intent.
      const remainder = files.reduce((s,file)=>s.replace(file,''),part.replace(protect,'').replace(/\\/g,'/').replace(/(^|[\s、,"'“\x60])\.\//g,'$1'));
      if (!remainder.replace(/[\s、,"'“”\x60]|原样|不变|以及|和|与|及/g,'')) continue;
    } else if (scope.test(part)) {
      allowed.push(...files);
      if (!files.length) allowed.push('无法识别写入范围');
    } else if (output.test(part) && !/(禁止|不要|无需|不得|不必|不允许|请勿)/.test(part)) {
      const body=part.slice(part.search(output)).replace(output,' ').split(/(?:必须通过|验收命令|通过测试|运行 |使用 |参考 |基于 |根据 )/)[0];
      const outputs=names(body);
      required.push(...outputs);
      if (/创建|新增|create\b/i.test(part)) fresh.push(...outputs);
    }
    instructions.push(part);
  }
  // Bind "these two files" only to an unambiguous, explicitly named
  // implementation + test pair. Do not infer paths from a test command.
  if(!required.length && !protectedFiles.length && !allowed.length && !references.length && !optional.length &&
      clauses.some(x=>/^\s*(?:只|仅)交付这两[个份]文件\s*$/.test(x))) {
    const assigned=clauses.filter(x=>/^\s*(?:请)?(?:直接)?(?:修改|修复(?:现有模块|已有模块)?|补上|补充|追加)\s+/.test(x) ||
       /^\s*(?:请)?给\s+[\w.-]+\.(?:test|spec)\.cjs\s+(?:补|补上|补充|追加)(?:回归)?测试\s*$/.test(x))
      .flatMap(x=>names(x.trim()));
    const all=new Set(clauses.flatMap(x=>names(x.trim())).filter(x=>x.endsWith('.cjs')));
    if(assigned.length===2 && all.size===2 && assigned.every(x=>all.has(x)) &&
       assigned.some(x=>/\.(?:test|spec)\.cjs$/.test(x) && all.has(x.replace(/\.(?:test|spec)\.cjs$/,'.cjs'))))
      required.push(...assigned);
  }
  return { required:[...new Set(required)], fresh:[...new Set(fresh)], protectedFiles, allowed, references, optional,
    denied:operations(request).denied, instructions:operations(instructions.join('。')).instructions };
}

export function validatePlan(tasks, contract) {
  const writers = tasks.filter(t=> !t.readOnly && !t.exclusive);
  const owns = (files,file) => files.some(f=>fileKey(f)===fileKey(file));
  for (const task of writers) {
    if (!task.files.length) throw Error('写入卡缺少明确文件范围 · '+task.title);
    const conflict = task.files.find(f=>owns(contract.protectedFiles,f) || owns(task.protectedFiles || [],f) ||
      (contract.allowed.length && !owns(contract.allowed,f)) || (task.allowed?.length && !owns(task.allowed,f)));
    if (conflict) throw Error('与用户文件保护范围冲突 · '+conflict);
  }
  const missing = contract.required.filter(f=>!writers.some(t=>owns(t.files,f)));
  if (missing.length) throw Error('缺少可写交付卡 · '+missing.join('、'));
  // A shared path must form one ordered chain of authors. Only hand off
  // the immediately preceding version, even with redundant DAG edges.
  const authors=new Map();
  for (const writer of writers) {
    writer.predecessors=[];
    for (const file of writer.files) {
      const key=fileKey(file);
      if (!authors.has(key)) authors.set(key,[]);
      const chain=authors.get(key);
      if (chain.at(-1)===writer) throw Error('同一卡片重复声明文件 · '+file);
      chain.push(writer);
    }
  }
  const downstream=new Map();
  const descendants=task=>{
    if(!downstream.has(task)) downstream.set(task,new Set(consumers(tasks,task)));
    return downstream.get(task);
  };
  for(const [file,chain] of authors) {
    if(chain.length<2) continue;
    chain.sort((a,b)=>descendants(b).size-descendants(a).size);
    for(let i=1;i<chain.length;i++) {
      const previous=chain[i-1], writer=chain[i];
      if(!writer.dependsOn?.includes(previous.id)) throw Error('同一文件需要明确交接顺序 · '+file);
      const later=descendants(writer);
      for(const consumer of descendants(previous)) {
        if(consumer!==writer && !later.has(consumer)) throw Error('同文件交接后再派发使用终稿的分支 · '+file);
      }
      let source=writer.predecessors.find(s=>s.id===previous.id);
      if(!source) writer.predecessors.push(source={id:previous.id,files:[]});
      source.files.push(previous.files.find(f=>fileKey(f)===file));
    }
  }
  return tasks;
}

export async function validateOutputs(root, contract, tasks) {
  for (const name of contract.required) {
    const v = finalVersions(tasks).find(v=>fileKey(v.file)===fileKey(name));
    if (contract.fresh.includes(name) && !tasks.some(t=>t.appliedFiles?.some(file=>fileKey(file)===fileKey(name)))) {
      throw Error('要求创建的产物未发生变化 · '+name);
    }
    if (!v || (await fileVersions(root,[v.file]))[0].hash!==v.hash || !(await stat(path.join(root,v.file))).size) {
      throw Error('缺少可核实的非空交付物 · '+name);
    }
  }
}

export function finalVersions(tasks) {
  const replaced=new Set(tasks.flatMap(t=>(t.handoffs || []).map(h=>h.from+'\n'+fileKey(h.file))));
  const versions=tasks.filter(t=>!t.readOnly && !t.exclusive).flatMap(t=>
    (t.verification?.versions || []).filter(v=>!replaced.has(t.id+'\n'+fileKey(v.file))));
  if (new Set(versions.map(v=>fileKey(v.file))).size !== versions.length) throw Error('存在未确认的同文件版本交接');
  return versions.sort((a,b)=>a.file===b.file?0:a.file<b.file?-1:1);
}

function measurement(text) {
  const normalized=text.normalize('NFKC').replace(/[,，](?=\d{3}(?:\D|$))/g,'').trim();
  const number=/^(?:(?:应付|实付|实收|应收|实测|实际|预期|合计|总价|金额|数量|结果|共计|共|为|是|等于|价格|返回|输出|支付|收取|需付|售价|总计|约为|订单|[:：=￥¥])\s*)*([+-]?\d+(?:\.\d+)?)\s*(分|元|件|%|ms|s|个|条|秒|毫秒|次|份)?[。.]?$/i.exec(normalized);
  if(!number || !Number.isFinite(Number(number[1]))) return null;
  return {value:Number(number[1]),unit:number[2]?.toLowerCase() || ''};
}

// Accept a repeated input and explicit type/unit annotations, never infer a unit from the expected answer.
function observationValue(input, raw) {
  const body=input && raw.startsWith(input) ? raw.slice(input.length).trim() : raw;
  const fields=/^(?:实测)?(?:返回|输出|得到|结果为)\s*(null|true|false|[+-]?\d+(?:\.\d+)?)\s*(分|元|件|%|ms|s|个|条|秒|毫秒|次|份)?(?:[，,]\s*类型为\s*(number|object|boolean)(?:（空值）)?)?(?:[，,]\s*单位为\s*(分|元|件|%|ms|s|个|条|秒|毫秒|次|份))?(?:[；;]([^\n]*))?$/.exec(body);
  if(!fields) return raw;
  const [,value,unit,type,annotation,note]=fields;
  if(note && /\d|失败|矛盾|错误|不符|未通过|实际|应为|返回|未测|false|true|null/.test(note)) return raw;
  if(unit && annotation && unit!==annotation) return raw;
  const expectedType=value==='null'?'object':/^(true|false)$/.test(value)?'boolean':'number';
  if(type && type!==expectedType) return raw;
  return value+(unit || annotation || '');
}

export function observedCase(item, actual) {
  const raw = actual?.trim() || '未回报';
  const value = observationValue(item.input,raw);
  const missing = /^(?:未回报|未测|未执行|未验证|未运行|无法|待核实|unknown|not tested|n\/a)/i.test(value);
  const expectedMeasure=measurement(item.expected);
  const actualMeasure=measurement(value);
  let status='observed';
  let comparable=false;
  if (missing) status='pending';
  else if (expectedMeasure && actualMeasure) {
    comparable=expectedMeasure.unit===actualMeasure.unit;
    if (!comparable) status='pending';
    else if (expectedMeasure.value!==actualMeasure.value) status='mismatch';
  } else if (/^(是|否|有|无|true|false)$/i.test(item.expected)) {
    comparable=true;
    if(value.toLowerCase()!==item.expected.toLowerCase()) status='mismatch';
  } else {
    comparable=item.expected.trim()===value;
  }
  return { ...item, actual:value, ...(raw!==value?{explanation:raw}:{}), status, comparable, expectedMeasure, actualMeasure };
}

export const issueKey = item => JSON.stringify([item.input.trim(),item.expected.trim()]);
// The same output can be enumerated in a different order, or restored after a failed repair.
export function evidenceVersion(versions) {
  if (!versions?.length || versions.some(v => !v.file || !v.hash)) return null;
  return JSON.stringify(versions.map(v => [fileKey(v.file),v.hash]).sort(([a],[b]) => a.localeCompare(b)));
}
export function updateIssues(issues, observations, record) {
  for (const item of observations) {
    const key=issueKey(item);
    const previous=issues.find(issue=>issue.key===key && !issue.resolution);
    const passed=item.status==='observed' && item.comparable;
    if (passed) {
      if (!previous) continue;
      const failed=previous.failedVersions ?? (previous.status==='mismatch' ? [evidenceVersion(previous.first.versions)] : []);
      const current=evidenceVersion(record.versions);
      if (failed.length && (!current || failed.includes(current))) continue;
      if (record.evidence && record.trusted && record.verdict==='pass') {
        previous.resolution={...record,actual:item.actual};
      }
      continue;
    }
    if (!record.trusted || (record.verdict==='revise' && item.actual==='未回报')) continue;
    if (!previous) issues.push({...item,key,first:record});
    else if (item.status==='mismatch') {
      // "Not measured" can become a concrete failure later. Keep both the original
      // author and the versions that actually failed, including old saved issues.
      const failed=previous.failedVersions ?? (previous.status==='mismatch' ? [evidenceVersion(previous.first.versions)] : []);
      Object.assign(previous,item,{lastMismatch:record,
        failedVersions:[...new Set([...failed,evidenceVersion(record.versions)])]});
    }
  }
}

export function issueLabel(item) {
  if(item.transition) return item.input+' · '+(item.transition==='undo'?'撤销后':'清空后')+
    '应为 '+item.stepExpected+'，实测 '+item.actual;
  if(item.status==='pending' && item.reason)return item.input+' · '+item.reason;
  const {expectedMeasure:e,actualMeasure:a}=item;
  const difference=item.status==='mismatch' && e && a && ['分','元'].includes(e.unit)
    ? '，'+(a.value>e.value?'多收':'少收')+Number(Math.abs(a.value-e.value).toPrecision(12))+e.unit : '';
  return item.input+' · 预期 '+item.expected+'，实测 '+item.actual+difference;
}

export function consumers(tasks, source) {
  const dirty = new Set([source.id]);
  const queue = [];
  for (;;) {
    const next = tasks.filter(t=>!dirty.has(t.id) && t.dependsOn.some(id=>dirty.has(id)));
    if (!next.length) break;
    for (const t of next) { dirty.add(t.id); queue.push(t); }
  }
  const ordered = [];
  while (queue.length) {
    const index=queue.findIndex(t=>!queue.some(s=>t.dependsOn.includes(s.id)));
    if(index<0) throw Error('依赖关系存在循环');
    ordered.push(...queue.splice(index,1));
  }
  return ordered;
}
