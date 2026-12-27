// Synthetic three-judge test of tools/quality.mjs, not a live model result.
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
const cli=path.resolve(process.argv[2]||'.','tools/quality.mjs');
const scratch=await mkdtemp(path.join(tmpdir(),'triad-ballot-'));
const run=(...args)=>{
 const p=spawnSync(process.execPath,[cli,...args],{cwd:scratch,encoding:'utf8',windowsHide:true,timeout:10000});
 assert.ifError(p.error); assert.equal(p.status,0,p.stderr);return p.stdout;
};
try{
 const rows=[];
 // Scores are identical across all five dimensions for ease of verification.
 const points={codex:5,agy:4,dsh:1,pair:3,team:2};
 for (const task of ['D1-all-pass','D2-one-failure']) {
   for(const group in points){
     for(let repeat=1;repeat<=3;repeat++) {
       const file=task+'-'+group+'-'+repeat+'.txt';
       await writeFile(path.join(scratch,file),'mock '+rows.length);
       const passed=!(task==='D2-one-failure' && group==='codex' && repeat===3);
       rows.push({task,group,repeat,passed,cost:1,file});
     }
   }
 }
 await writeFile(path.join(scratch,'manifest.json'),JSON.stringify(rows));
 run('prepare','manifest.json','batch');
 const key=JSON.parse(await readFile(path.join(scratch,'batch/key.json'),'utf8'));
 const ballots=[];
 for(let i=1;i<=3;i++) {
   const ratings=key.map(row=>({id:row.id,preferred:row.group==='agy'&&row.repeat===1,
     scores:new Array(5).fill(points[row.group])}));
   ballots.push('judge'+i+'.json');
   await writeFile(path.join(scratch,ballots.at(-1)),JSON.stringify({reviewer:'r'+i,ratings}));
 }
 const scored=JSON.parse(run('score','batch',...ballots));
 console.log(JSON.stringify(scored.results.map(r=>{
   const arms=Object.fromEntries(Object.entries(r.arms).map(([id,a])=>[id,{passed:a.passed,median:a.median}]));
   const highestComplete=Object.keys(arms).filter(k=>arms[k].passed===3).sort((a,b)=>arms[b].median-arms[a].median)[0];
   return {task:r.task,best:r.best,recommended:r.recommended,highestComplete,arms};
 }),null,2));
}finally {await rm(scratch,{recursive:true,force:true})}

