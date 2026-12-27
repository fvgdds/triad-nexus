import {isDeepStrictEqual} from 'node:util';
import { observedCase, issueKey, issueLabel, evidenceVersion } from './delivery-contract.mjs';
import { reviewScenarios } from './browser-steps.mjs';
import { matchVersions } from './task-files.mjs';

const same=(a,b)=>Boolean(evidenceVersion(a)) && evidenceVersion(a)===evidenceVersion(b);
const passed=o=>o.status==='observed' && o.comparable;
const pending=(item,reason)=>({...observedCase(item,'未测'),source:'pending',reason});

// Only use actual printed values. A zero exit code, a command echo, digits in
// an unrelated log line, and the reviewer's own words are not observations.
function readings(steps) {
  return steps.flatMap(step=>{
    const command=String(step.command || step.detail || '').trim();
    if(step.status!=='done' || step.exitCode!==0 || !step.id ||
       !/^(?:(?:node|bun|deno|python(?:3)?|py|ruby|php)(?:\.exe)?\s+(?:(?:--test|run|-m)\s+)?[\w./\\-]+\.[\w]+|(?:npm|pnpm|yarn)\s+(?:run\s+)?test)\s*$/i.test(command)) return [];
    return String(step.output || '').split(/\r?\n/).flatMap(line=>{
      let values=line.trim();
      if(values.startsWith('[') && values.endsWith(']')) values=values.slice(1,-1);
      const parts=values.split(/[,，]/).map(s=>s.trim());
      if(!parts.every(v=>/^[-+]?\d+(?:\.\d+)?\s*(?:分|元|件|%|ms|s|个|条|秒|毫秒|次|份)?$/i.test(v)))return [];
      return parts.map(value=>({value,stepId:step.id,command}));
    });
  });
}

export function reviewObservations({items,actual,steps,scenarios,browserCases,reportStatus}) {
  const results=readings(steps);
  const scripted=new Set(scenarios.map(s=>s.index));
  return items.map((item,i)=>{
    const declared=observedCase(item,actual[i]);
    if(scripted.has(i)) {
      const rows=browserCases.filter(row=>row.index===i);
      const row=rows[0];
      if(rows.length!==1 || !['observed','failed'].includes(reportStatus)) return pending(item,'浏览器未返回唯一有效回执');
      if(row.status==='failed' && ['clear','undo'].includes(row.action) && row.actual && row.expected) {
        const transition=observedCase({input:item.input,expected:row.expected},row.actual);
        if(transition.status==='mismatch' && transition.comparable) {
          return {...transition,...item,source:'Chromium',transition:row.action,stepExpected:row.expected,reason:row.reason};
        }
      }
      if(row.status!=='observed' || typeof row.actual!=='string') return pending(item,row.reason || '浏览器未取得实测值');
      const measured={...observedCase(item,row.actual),source:'Chromium'};
      // Never erase an observed failure, even when the model reports a pass.
      if(passed(measured) && declared.status==='mismatch') return pending(item,'复核与浏览器实测不一致');
      return measured;
    }
    if(/^\s*(?:UI|操作)\s*[:：]/i.test(item.input))return pending(item,'操作未能完整解析，不能跳过浏览器');
    if(!declared.expectedMeasure) return {...declared,source:'static'};
    // Consume exactly one output in case order, even if the reviewer omitted
    // that reading. Searching by value lets two reversed results pass.
    const r=results.shift();
    if(!declared.actualMeasure || !declared.comparable) return pending(item,'数值或单位缺失');
    if(!r)return pending(item,'未找到独立命令输出，无法核实数值');
    if(!passed(observedCase({input:'',expected:declared.actual},r.value)))
      return pending(item,'按题序读取的命令输出与复核回执不符');
    return {...declared,source:'command',stepId:r.stepId,command:r.command};
  });
}

export function repairFinding(observations) {
  const failures=observations.filter(row=>row.status==='mismatch' && row.source==='Chromium');
  if(!failures.length)return null;
  return {verdict:'revise',finding:'独立用例未通过 · '+failures.map(o=>o.input).join('、'),
    evidence:'Chromium · '+failures.map(issueLabel).join('；'),overruled:true};
}

// Re-run all prior browser claims on the integrated files, even when another
// card supplied a dependency after the first review. Do not send answers to the page.
export async function finalPeerCheck({task,root,versions,screens,runner,signal}) {
  const cases=new Map();
  const corrected=new Set((task.issues || []).filter(i=>i.resolution?.correction && i.resolution?.command).map(i=>i.key));
  for(const f of task.feedback || []) {
    if(!f.trusted || f.agent===task.assignee)continue;
    for(const o of f.observations || []) {
      if(o.source!=='Chromium' || corrected.has(issueKey(o)))continue;
      cases.set(issueKey(o),{input:o.input,expected:o.expected});
    }
  }
  const items=[...cases.values()];
  if(!items.length)return null;
  const results=[];
  for(let i=0;i<items.length;i+=6) {
    signal?.throwIfAborted();
    const batch=items.slice(i,i+6);
    const scenarios=reviewScenarios(batch,task.originalRequest);
    if(scenarios.length!==batch.length) return {status:'pending',reason:'原用例无法完整复现',versions,observations:results};
    await matchVersions(root,versions);
    const report=await runner({root,entry:task.entry,screens:screens+'-'+(i/6+1),scenarios},signal);
    await matchVersions(root,versions);
    const measured=reviewObservations({items:batch,scenarios,steps:[],actual:[],browserCases:report.cases || [],reportStatus:report.status});
    results.push(...measured.map((o,index)=>{
      const row=report.cases?.find(c=>c.index===index);
      return {...o,before:row?.before,after:row?.after,cleared:row?.cleared};
    }));
    const bad=measured.find(o=>!passed(o));
    if(bad || report.status!=='observed')return {status:bad?.status==='mismatch'?'failed':'pending',
      reason:bad ? issueLabel(bad) : report.reason || '未完成全部原题',versions,observations:results};
  }
  return {status:'passed',versions,observations:results};
}

// Separate "someone looked", "a test ran", and "an initial failure is fixed".
// A successful test of an unchanged draft is useful, but is not a repair.
export function collaborationEvidence(tasks,versions,checks=[],verified=false) {
  const contributors=new Set();
  const improvements=[];
  const cards=[];
  const current=vs=>Boolean(vs?.length) && vs.every(v=>versions.some(x=>x.file===v.file && x.hash===v.hash));
  for(const task of tasks) {
    const final=task.verification?.versions || [];
    const draft=task.firstDraft?.versions || [];
    const active=task.status==='done' && current(final);
    const card={id:task.id,title:task.title,author:task.assignee,draft,final,changed:draft.length>0 && !same(draft,final),
      active,tests:[],staticChecks:0};
    cards.push(card);
    if(active && task.appliedFiles?.some(f=>final.some(v=>v.file===f)))contributors.add(task.assignee);
    if(active && verified && task.nodeTeam?.control && task.jointFinal?.ok && same(task.jointFinal.versions,final) &&
       task.jointFinal.test?.status==='passed' && task.jointFinal.test.command===task.nodeTeam.command) {
      const team=task.nodeTeam;
      const last=task.jointChecks?.at(-1);
      const first=task.jointChecks?.[0];
      const find=(receipt,probe)=>receipt?.reports?.find(r=>r.agent===probe.agent)?.results.find(o=>
        o.fn===probe.fn && isDeepStrictEqual(o.args,probe.args) && isDeepStrictEqual(o.expected,probe.expected));
      if(last?.ok && same(last.versions,final))for(const probe of team.cases) {
        if(probe.agent===task.assignee || !find(last,probe)?.ok)continue;
        const item=find(task.jointFinal,probe);
        if(!item?.ok || !isDeepStrictEqual(item.actual,probe.expected))continue;
        const input=probe.fn+'('+probe.args.map(p=>JSON.stringify(p)).join(',')+')';
        const actual=JSON.stringify(item.actual);
        contributors.add(probe.agent);
        card.tests.push({agent:probe.agent,input,actual,source:'Node'});
        const bad=find(first,probe);
        if(!bad || bad.ok || bad.executionError || isDeepStrictEqual(bad.actual,bad.expected) || !same(first.versions,draft) ||
           same(first.versions,final) || !first.versions.some(v=>v.file===team.testFile && final.some(x=>x.file===v.file && x.hash===v.hash)))continue;
        improvements.push({id:task.id,agent:probe.agent,author:task.assignee,verifier:'platform',
          input,source:'Node',before:JSON.stringify(bad.actual),after:actual,failedVersions:first.versions,versions:final});
      }
      // An inferred case is creditable only when the independent blind
      // calculation, the frozen reference and both post-repair runs agree.
      const p=team.challenge, audit=task.regression?.challenge;
      const matches=r=>r && !r.executionError && r.fn===p.fn && isDeepStrictEqual(r.args,p.args) &&
        isDeepStrictEqual(r.expected,p.expected);
      const clean=r=>matches(r) && r.ok && isDeepStrictEqual(r.actual,p.expected);
      if(p && p.agent===team.peer && p.agent!==task.assignee && audit?.status==='confirmed' &&
         audit.agent===p.agent && matches(audit) && last?.ok && same(last.versions,final) &&
         first?.ok===false && same(first.versions,draft) && !same(draft,final) &&
         draft.some(v=>v.file===team.testFile && final.some(x=>x.file===v.file && x.hash===v.hash)) &&
         matches(first.challenge) && first.challenge.ok===false && isDeepStrictEqual(first.challenge.actual,audit.actual) &&
         !isDeepStrictEqual(audit.actual,p.expected) && clean(last.challenge) && clean(task.jointFinal.challenge) &&
         !team.cases.some(c=>c.fn===p.fn && isDeepStrictEqual(c.args,p.args))) {
        const input=p.fn+'('+p.args.map(a=>JSON.stringify(a)).join(', ')+')', actual=JSON.stringify(p.expected);
        contributors.add(p.agent);
        card.tests.push({agent:p.agent,input,actual,source:'Node'});
        improvements.push({id:task.id,agent:p.agent,author:task.assignee,verifier:'platform',
          input,source:'Node',kind:'independent-disagreement',before:JSON.stringify(audit.actual),after:actual,
          failedVersions:draft,versions:final});
      }
    }
    // A number printed by an arbitrary script is not bound to the question.
    // Preserve it for inspection without claiming a reproduced final behavior.
    card.commandReceipts=[];
    const seen=new Set();
    for(const record of (task.feedback || []).slice().reverse()) {
      if(!active || !record.trusted || record.agent===task.assignee || record.verdict!=='pass' ||
          !same(record.versions,final))continue;
      for(const o of record.observations || []) {
        const key=issueKey(o);
        if(seen.has(key) || !passed(o))continue;
        if(o.source==='static') {card.staticChecks++;continue;}
        if(o.source==='command' && o.stepId && record.steps?.includes(o.stepId)){
          card.commandReceipts.push({agent:record.agent,command:o.command,actual:o.actual});
          continue;
        }
        const measured=o.source==='Chromium' && task.finalPeer?.status==='passed' && same(task.finalPeer.versions,versions) &&
          task.finalPeer.observations.some(item=>issueKey(item)===key && passed(item));
        if(!measured)continue;
        seen.add(key);
        contributors.add(record.agent);
        card.tests.push({agent:record.agent,input:o.input,actual:o.actual,source:o.source});
        const prior=(task.feedback || []).find(row=>row.trusted && row.agent!==task.assignee &&
          row.verdict==='revise' && row.versions?.length && !same(row.versions,final) &&
          row.observations?.some(item=>item.source===o.source && issueKey(item)===key && item.status==='mismatch'));
        const issue=task.issues?.find(i=>i.key===key && i.resolution && !i.resolution.correction && same(i.resolution.versions,final));
        if(!prior || !issue || !verified)continue;
        const failed=prior.observations.find(item=>issueKey(item)===key);
        const repair={id:task.id,agent:prior.agent,author:task.assignee,verifier:record.agent,
          input:o.input,source:o.source,before:failed.actual,after:o.actual,failedVersions:prior.versions,versions:final};
        if(failed.transition) {
          const position=record.observations.indexOf(o);
          const step=record.browserCases?.find(c=>c.index===position)?.transitions?.find(t=>t.action===failed.transition);
          if(!step || !passed(observedCase({input:'',expected:failed.stepExpected},step.after)))continue;
          repair.after=step.after;
          repair.input+='（'+(failed.transition==='undo'?'撤销后':'清空后')+'）';
        }
        improvements.push(repair);
        contributors.add(prior.agent);
      }
    }
  }
  if(verified)for(const check of checks) {
    if(check.status!=='passed' || !check.agent || !check.original?.length || !same(check.versions,versions) ||
      same(check.original,versions) || !Number.isInteger(check.failedExit) || check.failedExit===0 || check.exitCode!==0)continue;
    if(improvements.some(r=>r.input===check.command && r.source==='integration'))continue;
    improvements.push({agent:check.agent,author:check.author,source:'integration',input:check.command,
      before:'退出码 '+check.failedExit,after:'退出码 0',failedVersions:check.original,versions});
    contributors.add(check.agent);
  }
  return {cards,contributors:[...contributors],improvements,verified,
    tested:cards.reduce((sum,card)=>sum+card.tests.length,0)};
}

