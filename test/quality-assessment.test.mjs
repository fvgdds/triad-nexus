import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const cli = path.resolve(import.meta.dirname, '../tools/quality.mjs');
const read = async file => JSON.parse(await readFile(file,'utf8'));
const save = async (file,value) => writeFile(file,JSON.stringify(value));
async function fixture(t) {
  const root=await mkdtemp(path.join(tmpdir(),'triad-quality-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const invoke=(...args)=>{
    const p=spawnSync(process.execPath,[cli,...args],{cwd:root,encoding:'utf8',windowsHide:true,timeout:100000});
    assert.ifError(p.error);
    assert.equal(p.status,0,p.stderr);
    return p.stdout;
  };
  const prepare=async rows=>{
    await save(path.join(root,'manifest.json'),rows);
    invoke('prepare','manifest.json','eval');
    return read(path.join(root,'eval','blind','ballot.json'));
  };
  const score=async (key,prefs=['team','team','codex'])=>{
    const fileNames=[];
    for(const [i,pick] of prefs.entries()) {
      const file='judge-'+i+'.json';
      const ratings=key.map(row=>({id:row.id,scores:Array(5).fill(row.group==='team'?5:3),
        preferred:row.group===pick && row.repeat===1}));
      await save(path.join(root,file),{reviewer:'jury-'+i,ratings});
      fileNames.push(file);
    }
    return JSON.parse(invoke('score','eval',...fileNames)).results[0];
  };
  return {root,prepare,score,key:()=>read(path.join(root,'eval','key.json'))};
}

test('硬失败可保留为零分，既不要求虚构作品，也不会令其余样本无法评审',async t=>{
  const f=await fixture(t);
  await writeFile(path.join(f.root,'sample.txt'),'sample');
  const ballot=await f.prepare([
    {task:'x',group:'pair',repeat:1,passed:false,defect:'no output produced'},
    {task:'x',group:'agy',repeat:1,passed:true,file:'sample.txt'}
  ]);
  assert.equal(ballot.ratings.length,2);
  const result=await f.score(await f.key());
  assert.equal(result.arms.pair.median,0);
  assert.equal(result.arms.agy.median,60);
  assert.equal(result.recommended,null);
});

test('同一实验编号的不同组别保持独立，缺少编号也不与命名配置混算',async t=>{
  const f=await fixture(t);
  await writeFile(path.join(f.root,'sample.txt'),'sample');
  await f.prepare([
    {group:'codex',experimentId:'round1'}, {group:'team',experimentId:'round1'},
    {group:'pair',experimentId:'pair'}, {group:'pair'}
  ].map(r=>({...r,task:'x',file:'sample.txt',passed:true,repeat:1})));
  const row=await f.score(await f.key());
  assert.equal(row.experiments.length,4);
  assert.equal(row.experiments.find(r=>r.group==='codex').median,60);
  assert.equal(row.experiments.find(r=>r.group==='team').median,100);
  assert.equal(row.recommended,null);
});

test('五位评委中仅两票偏好不能宣称明确胜出，三票满足过半',async t=>{
  const f=await fixture(t);
  const groups=['codex','agy','dsh','pair','team'];
  await writeFile(path.join(f.root,'sample.txt'),'sample');
  await f.prepare(groups.flatMap(group=>[1,2,3].map(repeat=>({task:'x',group,repeat,passed:true,file:'sample.txt'}))));
  const key=await f.key();
  const minority=await f.score(key,['team','team','pair','pair','pair']);
  assert.equal(minority.beatsSingle,false);
  assert.equal(minority.status,'需复查');
  assert.equal((await f.score(key,['team','team','team','pair','pair'])).beatsSingle,true);
});

test('匿名包保留嵌套入口、相对目录与显式声明的延迟资源，排除无关文件',async t=>{
  const f=await fixture(t);
  // Match candidate-recovery.test.mjs: base checks run on Node alone,
  // TRIAD_TEST_BROWSER=1 exercises the original and packaged HTML in Chromium.
  const browser=process.env.TRIAD_TEST_BROWSER==='1';
  const entry=browser?'widget/index.html':'widget/index.js';
  await mkdir(path.join(f.root,'widget'));
  await mkdir(path.join(f.root,'assets'));
  await writeFile(path.join(f.root,entry),browser
    ? '<html><script src="../assets/app.js"></script></html>'
    : "require('../assets/app.js')");
  await writeFile(path.join(f.root,'assets','app.js'),'globalThis.quote=()=>({total:3500})');
  await writeFile(path.join(f.root,'assets','late.json'),'[42]');
  await writeFile(path.join(f.root,'assets','unrelated.json'),'[]');
  const dependencies=browser ? ['assets/late.json'] : ['assets/app.js','assets/late.json'];
  const doc=await f.prepare([{task:'x',group:'pair',repeat:1,passed:true,root:'.',file:entry,dependencies}]);
  const sample=doc.ratings[0].sample;
  const base=path.join(f.root,'eval','blind',sample.split('/')[0]);
  assert.equal(sample.slice(sample.indexOf('/')+1),entry);
  assert.equal(await readFile(path.join(base,entry),'utf8'),await readFile(path.join(f.root,entry),'utf8'));
  assert.deepEqual((await readdir(path.join(base,'assets'))).sort(),['app.js','late.json']);
  if (browser) {
    const [key]=await f.key();
    assert.equal(key.packaging.after.quote,3500);
    assert.deepEqual(key.packaging.before,key.packaging.after);
  }
});

test('完全同分时不凭固定分组排列选赢家，试跑也不虚构未参测的单人',async t=>{
  const first=await fixture(t);
  await writeFile(path.join(first.root,'sample.txt'),'sample');
  const groups=['codex','agy','dsh','pair','team'];
  await first.prepare(groups.flatMap(group=>[1,2,3].map(repeat=>({
    task:'x',group,repeat,passed:group!=='team',file:'sample.txt'
  }))));
  const tie=await first.score(await first.key(),['codex','pair','agy']);
  assert.equal(tie.recommended,null);
  assert.deepEqual(tie.tiedRecommendations,['codex','agy','dsh','pair']);
  const second=await fixture(t);
  await writeFile(path.join(second.root,'sample.txt'),'sample');
  await second.prepare([{task:'x',group:'pair',repeat:1,passed:true,file:'sample.txt'}]);
  const partial=await second.score(await second.key());
  assert.equal(partial.best,null);
  assert.equal(partial.recommended,null);
});


async function matchFixture(t) {
  const root=await mkdtemp(path.join(tmpdir(),'triad-head-to-head-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const groups=['codex','agy','dsh','pair','team'];
  function field(task,points,preferred='team') {
    return groups.flatMap(group=>[1,2,3].map(repeat=>({
      task,group,repeat,id:[task,group,repeat].join('-'),passed:true,
      points:points[group]??2,pick:group===preferred && repeat===1
    })));
  }
  async function run(rows,edit,error) {
    const key=rows.map(({points,pick,...row})=>row);
    await save(path.join(root,'key.json'),key);
    const ballots=[1,2,3].map(n=>({reviewer:'judge-'+n,ratings:rows.map(r=>({
      id:r.id,task:r.task,preferred:r.pick||false,scores:Array(5).fill(r.points)
    }))}));
    edit?.(ballots);
    const names=ballots.map((_,i)=>'judge-'+i+'.json');
    await Promise.all(names.map((name,i)=>save(path.join(root,name),ballots[i])));
    const p=spawnSync(process.execPath,[cli,'score','.',...names],{cwd:root,encoding:'utf8',windowsHide:true,timeout:8000});
    assert.ifError(p.error);
    if(error) {
      assert.notEqual(p.status,0);
      assert.match(p.stderr,error);
      return;
    }
    assert.equal(p.status,0,p.stderr);
    return JSON.parse(p.stdout);
  }
  return {field,run};
}

test('每题独立挑选同场最强单人，双人和三人各自显示差值，硬失败计入分母',async t=>{
  const f=await matchFixture(t);
  const a=f.field('A',{codex:4,agy:3,pair:3,team:5});
  const b=f.field('B',{codex:2,agy:5,pair:4,team:4});
  b.find(r=>r.id==='B-agy-3').passed=false;
  const report=await f.run([...a,...b]);
  const [first,second]=report.results.map(result=>result.comparison);
  assert.equal(first.strongestSolo.group,'codex');
  assert.equal(first.candidates.find(c=>c.group==='pair').delta,-20);
  assert.equal(first.candidates.find(c=>c.group==='team').delta,20);
  assert.equal(second.strongestSolo.group,'agy');
  assert.equal(second.strongestSolo.median,100);
  assert.equal(second.candidates.find(c=>c.group==='team').delta,-20);
  assert.equal(report.results[1].arms.agy.runs[2].score,0);
  assert.equal(report.allTasksWon,false);
  assert.equal(report.coverage.completeTasks,2);
  assert.equal(report.wins,1);
});

test('独立重跑与初稿分离，初稿不能填补缺席或丢失的单人轮次',async t=>{
  const f=await matchFixture(t);
  const rows=f.field('A',{codex:2,agy:3,pair:4,team:5},'pair');
  rows.filter(r=>r.group==='codex').forEach(r=>r.runKind='independent');
  const drafts=rows.filter(r=>r.group==='codex').map(r=>({...r,id:r.id+'-draft',points:5,runKind:'draft'}));
  const all=await f.run([...rows,...drafts]);
  const comparison=all.results[0].comparison;
  assert.equal(comparison.strongestSolo.group,'agy');
  assert.equal(comparison.drafts[0].median,100);
  assert.equal(comparison.candidates.find(c=>c.group==='pair').beatsStrongestSolo,true);
  const short=await f.run([...rows.filter(r=>r.id!=='A-codex-3'),...drafts]);
  assert.equal(short.results[0].comparison.complete,false);
  assert.deepEqual(short.results[0].comparison.missing.find(a=>a.group==='codex').repeats,[3]);
  assert.equal(short.results[0].comparison.candidates.some(c=>c.beatsStrongestSolo),false);
  assert.equal(short.allTasksWon,false);
});

test('按配置比较时不混合两个主手的样本，有缺席的题不计全胜',async t=>{
  const f=await matchFixture(t);
  const a=f.field('A',{codex:4,pair:3,team:5});
  const b=f.field('B',{agy:3,pair:4,team:5});
  const variant=b.filter(r=>r.group==='pair').map(r=>({...r,id:r.id+'-v2',experimentId:'other-author',points:1}));
  const report=await f.run([...a,...b,...variant]);
  const pairs=report.results[1].comparison.candidates.filter(c=>c.group==='pair');
  assert.deepEqual(pairs.map(c=>c.delta).sort((x,y)=>x-y),[-40,20]);
  assert.equal(report.allTasksWon,true);
  const short=await f.run([...a,...b.filter(r=>r.group!=='dsh')]);
  assert.equal(short.allTasksWon,false);
  assert.equal(short.coverage.completeTasks,1);
  assert.equal(short.winsAgainstSolo,1);
});

test('计分阶段重验每个轮次和投票，拒绝重复轮次、重复样本编号与重复评委',async t=>{
  const f=await matchFixture(t);
  const rows=f.field('A',{codex:4,pair:3,team:5});
  await f.run(rows.map((r,i)=>i===1?{...r,repeat:1}:r),null,/重复记录/);
  await f.run(rows.map((r,i)=>i===1?{...r,id:rows[0].id}:r),null,/样本编号/);
  await f.run(rows,b=>{b[1].reviewer=' JUDGE-1 ';},/评委编号/);
  await f.run(rows,b=>{b[1].ratings.pop();},/缺失或重复评分/);
  await f.run(rows,b=>{b[2].ratings.push(b[2].ratings[0]);},/缺失或重复评分/);
  await f.run(rows,b=>{b[0].ratings[0].preferred=true;},/每题最多/);
});


test('建卷时允许同一作者的初稿与独立版，不得删除整题再用缩短的选票计分',async t=>{
  const f=await fixture(t);
  await writeFile(path.join(f.root,'sample.txt'),'sample');
  await f.prepare([
    {task:'A',runKind:'independent'}, {task:'A',runKind:'draft'}, {task:'B',runKind:'independent'}
  ].map(row=>({...row,group:'codex',file:'sample.txt',repeat:1,passed:true})));
  const key=await f.key();
  assert.equal(key.length,3);
  const remaining=key.filter(row=>row.task==='A');
  await save(path.join(f.root,'eval','key.json'),remaining);
  await assert.rejects(f.score(remaining,['agy','agy','agy']),/建卷记录/);
});

test('不能复用一场真实运行填多个独立席位，跨题更换获胜配置也不算全胜',async t=>{
  const f=await matchFixture(t);
  const a=f.field('A',{codex:4,pair:3,team:5});
  const b=f.field('B',{codex:4,pair:3,team:5});
  await f.run(a.map((r,i)=>i<2?{...r,runId:'same-run'}:r),null,/重复参评/);
  const report=await f.run([...a,...b].map(row=>row.group==='team'?{...row,experimentId:row.task+'-winner'}:row));
  assert.equal(report.wins,2);
  assert.equal(report.allTasksWon,false);
  const failures=await f.run(a.map(row=>['codex','agy','dsh'].includes(row.group)?{...row,passed:false}:row));
  assert.equal(failures.results[0].comparison.strongestSolo,null);
  assert.equal(failures.wins,0);
  assert.equal(failures.allTasksWon,false);
});

