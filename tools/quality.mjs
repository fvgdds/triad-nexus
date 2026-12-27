import { browserCheck } from '../src/server/orchestrator/browser-check.mjs';
import { readFile, writeFile, mkdir, copyFile, realpath, lstat, rename, rm } from 'node:fs/promises';
import { randomUUID, randomInt } from 'node:crypto';
import path from 'node:path';

const groups = ['codex', 'agy', 'dsh', 'pair', 'team'];
const weights = [30,25,20,15,10];
function median(values) {
  if (!values.length) return null;
  const sorted = values.toSorted((a,b) => a-b);
  return (sorted[Math.floor((sorted.length-1)/2)] + sorted[Math.floor(sorted.length/2)]) / 2;
}

async function packageEntry(row,base,blind) {
  if (!row.file && !row.entry) {
    if (row.passed) throw Error('通过的作品必须提供文件或入口');
    // Keep failed runs in the denominator without exposing run logs or team names.
    const sample=row.id+'.txt';
    await writeFile(path.join(blind,sample),'本轮未交付作品，按硬条件失败计零分。\n');
    row.packaging={files:[],missing:true};
    return sample;
  }
  // Legacy "file" is relative to the manifest. With a root or a structured
  // entry, keep its full path relative to the declared project directory.
  const legacy=!row.root && !row.entry;
  const root=await realpath(path.resolve(base,row.root || (legacy ? path.dirname(row.file) : '.')));
  const entry=(legacy ? path.basename(row.file) : row.entry || row.file).replaceAll('\\','/');
  const safe=async name=>{
    const parts=name.split('/');
    if(path.isAbsolute(name) || parts.some(p=>!p || p.startsWith('.') || /[:\\]/.test(p) ||
        /^(?:node_modules|__pycache__|cache|credentials|secrets?|tokens?|sessions?|history|nexus-state|chat|config\.local)(?:\.|$)/i.test(p)) ||
        /\.(?:pem|key|pfx|log|sqlite|env|db)$/i.test(name)) throw Error('匿名包拒绝此路径 · '+name);
    const source=path.join(root,...parts);
    const info=await lstat(source);
    if(!info.isFile() || info.nlink!==1 || path.relative(source,await realpath(source))) throw Error('只支持根目录内的独立文件 · '+name);
    return source;
  };
  const source=await safe(entry);
  const page=/\.html?$/i.test(entry);
  if(!page && !row.root && !row.dependencies) {
    const name=row.id+path.extname(entry);
    await copyFile(source,path.join(blind,name));
    return name;
  }
  const target=path.join(blind,row.id);
  const options={entry,compare:true};
  const before=page ? await browserCheck({...options,root}) : null;
  if(page && before.status!=='passed') throw Error('原始入口检查失败，暂停评测 · '+before.reason);
  if(row.dependencies!==undefined && !Array.isArray(row.dependencies)) throw Error('dependencies 必须是相对文件名数组');
  // Explicit dependencies include on-demand resources, not just the initial page load.
  const files=new Set([entry,...(before?.files ?? []),...(row.dependencies ?? [])]);
  for(const name of files) {
    const file=await safe(name);
    const dest=path.join(target,name);
    await mkdir(path.dirname(dest),{recursive:true});
    await copyFile(file,dest);
  }
  if(page) {
    const after=await browserCheck({...options,root:target});
    if(after.status!=='passed' || JSON.stringify(before.checks)!==JSON.stringify(after.checks) ||
       JSON.stringify(before.files)!==JSON.stringify(after.files)) throw Error('匿名副本与原稿检查不一致，暂停评测 · '+after.reason);
    row.packaging={files:[...files],before:before.checks,after:after.checks};
  }
  return row.id+'/'+entry;
}

async function prepare(file,destination) {
  // The browser checker runs from its own directory, not the CLI caller's.
  destination=path.resolve(destination);
  const temporary=destination+'.preparing-'+randomUUID();
  await mkdir(temporary);
  try {
    await buildBallot(file,temporary);
    await rename(temporary,destination);
  } catch(error) {
    await rm(temporary,{recursive:true,force:true});
    throw error;
  }
}


const soloGroups = groups.slice(0,3);
const repeats = [1,2,3];

// Keep the original five-group manifest valid. A draft can be rated side by side
// with a finished product, but never stand in for an independent solo attempt.
function runKind(row) {
  return row.runKind ?? (soloGroups.includes(row.group) ? 'independent' : 'collaboration');
}
const configuration = row => JSON.stringify([row.group,row.experimentId || '',runKind(row)]);

function validateRows(rows, scoring=false) {
  if (!Array.isArray(rows) || !rows.length) throw Error('评测清单不能为空');
  const attempts=new Set(), ids=new Set(), runs=new Set();
  for (const row of rows) {
    const kind=runKind(row);
    const key=JSON.stringify([row.task,configuration(row),row.repeat]);
    const hasTask=(typeof row.task==='string' && row.task.trim()) || Number.isFinite(row.task);
    if (!hasTask || !groups.includes(row.group) ||
        !repeats.includes(row.repeat) || typeof row.passed!=='boolean' ||
        (row.experimentId!=null && typeof row.experimentId!=='string') ||
        (kind!=='draft' && kind!==(soloGroups.includes(row.group)?'independent':'collaboration')) ||
        attempts.has(key)) throw Error('无效或重复记录 '+key);
    attempts.add(key);
    if (row.runId && kind!=='draft') {
      const run=JSON.stringify([row.task,row.runId]);
      if (runs.has(run)) throw Error('同一实际运行不可重复参评 '+run);
      runs.add(run);
    }
    if (scoring) {
      if (typeof row.id!=='string' || !row.id.trim() || ids.has(row.id)) throw Error('缺失或重复样本编号');
      ids.add(row.id);
    }
  }
}

async function buildBallot(file, destination) {
  const rows = JSON.parse(await readFile(file,'utf8'));
  validateRows(rows);
  const blind = path.join(destination,'blind');
  await mkdir(blind);
  const ballot = [];
  for (let i = rows.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [rows[i], rows[j]] = [rows[j], rows[i]];
  }
  for (const row of rows) {
    row.id = randomUUID();
    const sample = await packageEntry(row,path.dirname(file),blind);
    ballot.push({task:row.task,id:row.id,sample,scores:[null,null,null,null,null],preferred:false,notes:''});
  }
  await writeFile(path.join(destination,'key.json'),JSON.stringify(rows,null,2));
  await writeFile(path.join(blind,'ballot.json'),JSON.stringify({reviewer:'',ratings:ballot},null,2));
}

function scoreBallots(key,ballots) {
  validateRows(key,true);
  const samples=new Map(key.map(row=>[row.id,row]));
  const totals=new Map(key.map(row=>[row.id,[]]));
  for (const row of key) row.votes=0;
  const reviewers=new Set();
  for (const ballot of ballots) {
    const reviewer=typeof ballot.reviewer==='string' && ballot.reviewer.normalize('NFKC').trim().toLowerCase();
    if (!reviewer || reviewers.has(reviewer)) throw Error('需要独立评委编号');
    reviewers.add(reviewer);
    if (!Array.isArray(ballot.ratings)) throw Error('缺失或重复评分');
    const seen=new Set(), preferences=new Set();
    for (const {id,scores,preferred,task} of ballot.ratings) {
      const row=samples.get(id);
      if (!row || seen.has(id) || (task!==undefined && task!==row.task)) throw Error('缺失或重复评分，或题号不匹配 '+id);
      seen.add(id);
      if (preferred!==undefined && typeof preferred!=='boolean') throw Error('首选标记必须为布尔值');
      if (preferred) {
        if (preferences.has(row.task)) throw Error('每题最多选一个首选样本');
        preferences.add(row.task);
        if (row.passed) row.votes++;
      }
      if (row.passed && (!Array.isArray(scores) || scores.length!==5 ||
          !scores.every(x=>Number.isInteger(x) && x>=0 && x<=5))) throw Error('评分需要五个 0 至 5 的整数');
      totals.get(id).push(row.passed ? weights.reduce((total,w,i)=>total+w*scores[i]/5,0) : 0);
    }
    if (seen.size!==samples.size) throw Error('缺失或重复评分 · '+reviewer);
  }
  if (reviewers.size<3) throw Error('至少需要三位评委');
  for (const row of key) row.score=median(totals.get(row.id));
}

function summarize(runs) {
  const costs=runs.map(row=>row.cost).filter(value=>Number.isFinite(value) && value>=0);
  const missingCosts=runs.length-costs.length;
  return {
    median:median(runs.map(row=>row.score)), passed:runs.filter(row=>row.passed).length,
    cost:missingCosts || !runs.length ? null : costs.reduce((a,b)=>a+b,0),
    missingCosts, votes:runs.reduce((n,r)=>n+r.votes,0), runs
  };
}

// Compare inside one task only. Partial arms reveal an observed score but cannot
// establish the strongest available opponent or count as a confirmed win.
function compareTask(rows, reviewerCount) {
  const configs=Object.values(Object.groupBy(rows,configuration)).map(runs=>({
    group:runs[0].group, experimentId:runs[0].experimentId || null, runKind:runKind(runs[0]),
    ...summarize(runs)
  }));
  const tested=configs.filter(c=>c.runKind!=='draft');
  const missing=[];
  for (const group of groups) {
    const variants=tested.filter(c=>c.group===group);
    if (!variants.length) missing.push({group,experimentId:null,repeats});
    for (const c of variants) {
      const absent=repeats.filter(r=>!c.runs.some(row=>row.repeat===r));
      if (absent.length) missing.push({group,experimentId:c.experimentId,repeats:absent});
    }
  }
  const complete=!missing.length;
  const byScore=(a,b)=>b.median-a.median || b.passed-a.passed || configuration(a).localeCompare(configuration(b));
  const compact=({runs,...arm})=>({...arm,attempts:runs.length});
  const singles=tested.filter(c=>c.runKind==='independent' && c.passed>0).sort(byScore);
  const strongestSolo=singles.length ? compact(singles[0]) : null;
  const bestPair=tested.filter(c=>c.group==='pair').sort(byScore)[0];
  const candidates=tested.filter(c=>c.runKind==='collaboration').map(c=>{
    const observedDelta=strongestSolo ? c.median-strongestSolo.median : null;
    const delta=complete ? observedDelta : null;
    const pairDelta=complete && c.group==='team' ? c.median-bestPair.median : null;
    const beatsStrongestSolo=delta!==null && delta>=5 && c.passed===3 && c.votes>reviewerCount/2;
    return {...compact(c),observedDelta,delta,pairDelta,beatsStrongestSolo,
      beatsBoth:beatsStrongestSolo && pairDelta!==null && pairDelta>=5};
  });
  const comparison={complete,missing,strongestSolo,candidates,
    drafts:configs.filter(c=>c.runKind==='draft').map(compact)};
  const task=rows[0].task;
  const teams=candidates.filter(c=>c.group==='team').sort(byScore);
  const beatsSingle=teams.some(c=>c.beatsStrongestSolo);
  const best=strongestSolo?.group ?? null;
  if (tested.some(c=>c.experimentId)) {
    // Do not merge different captains or clients into a single artificial arm.
    return {task,comparison,experiments:tested,best,beatsSingle,recommended:null,
      status:!complete?'分配置试跑，样本不足':!best?'无已交付单人，无法比较质量':'按配置分别比较'};
  }
  const arms=Object.fromEntries(groups.map(group=>[group,summarize(tested.find(c=>c.group===group)?.runs ?? [])]));
  const delta=teams[0]?.delta ?? null;
  const pairDelta=teams[0]?.pairDelta ?? null;
  const pairCostDelta=complete && arms.team.cost!==null && arms.pair.cost!==null ? arms.team.cost-arms.pair.cost : null;
  const stable=complete ? groups.filter(group=>arms[group].passed===3) : [];
  const highest=Math.max(...stable.map(group=>arms[group].median));
  const leaders=stable.filter(group=>arms[group].median===highest);
  const recommended=leaders.length===1 ? leaders[0] : null;
  const tiedRecommendations=leaders.length>1 ? leaders : [];
  const status=!complete ? '试跑，样本不足' : !arms.team.passed ? '三人未交付' :
    !best ? '交付优势' : Math.abs(delta)<5 ? '接近' : delta<0 ? '单人领先' :
    !beatsSingle ? '需复查' : pairDelta>=5 ? '三人同时领先单人和双人' :
    pairDelta<0 ? '三人胜单人，双人得分更高' : '三人胜单人，与双人接近';
  return {task,status,beatsSingle,best,delta,pairDelta,pairCostDelta,recommended,tiedRecommendations,arms,comparison};
}

async function score(dir, files) {
  const key=JSON.parse(await readFile(path.join(dir,'key.json'),'utf8'));
  // A whole task can disappear if a truncated key and matching ballots are
  // imported together. Check the original blank ballot when it is available.
  // Standalone legacy score calls only have key.json and the submitted ballots.
  const template=await readFile(path.join(dir,'blind','ballot.json'),'utf8').catch(error=>{
    if(error.code!=='ENOENT') throw error;
    return null;
  });
  if (template!==null) {
    const expected=JSON.parse(template).ratings;
    const ids=new Map(expected.map(r=>[r.id,r.task]));
    if (ids.size!==expected.length || expected.length!==key.length ||
        key.some(row=>ids.get(row.id)!==row.task)) {
      throw Error('计分清单与建卷记录不一致，请核对题号和样本编号');
    }
  }
  const ballots=await Promise.all(files.map(async file=>JSON.parse(await readFile(file,'utf8'))));
  scoreBallots(key,ballots);
  const results=[...new Set(key.map(r=>r.task))].map(task=>compareTask(key.filter(r=>r.task===task),ballots.length));
  const coverage={completeTasks:results.filter(r=>r.comparison.complete).length,
    incomplete:results.filter(r=>!r.comparison.complete).map(r=>({task:r.task,missing:r.comparison.missing}))};
  const winners=results.map(r=>r.comparison.candidates.filter(c=>c.beatsBoth).map(configuration));
  // Never claim a sweep by selecting a different winner on each task.
  const allTasksWon=winners[0].some(config=>winners.every(list=>list.includes(config)));
  console.log(JSON.stringify({tasks:results.length,reviewers:ballots.length,coverage,allTasksWon,
    winsAgainstSolo:results.filter(r=>r.beatsSingle).length,
    pairWinsAgainstSolo:results.filter(r=>r.comparison.candidates.some(c=>c.group==='pair' && c.beatsStrongestSolo)).length,
    wins:winners.filter(ids=>ids.length).length,
    medianDelta:median(results.map(r=>r.delta).filter(Number.isFinite)),results},null,2));
}

const [mode,first,...args]=process.argv.slice(2);
if (mode==='prepare') await prepare(first,args[0]);
else if (mode==='score') await score(first,args);
else throw Error('使用 prepare manifest.json 新目录，或 score 目录 评委1.json 评委2.json 评委3.json');
