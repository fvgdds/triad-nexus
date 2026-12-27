// Validate generated inputs against the source document *before* running
// a target. Only invalid numeric endpoints can be corrected by their author.
import {randomUUID} from 'node:crypto';
import {appendReferenceTest,scratchPair} from './repair-proof.mjs';
import {draftEndpoints} from './repair-matrix.mjs';
const q=JSON.stringify;

function overrideSamples(sample,validate,table){
  return function checkedSample(i,seeds){
    const args=sample(i,seeds),copy=structuredClone(args);
    const changes=validate(copy,'样本 #'+i,true);
    if(!changes.length)return args;
    const value=structuredClone(args);
    for(const c of changes){
      const [,at,key]=/^selections\[(\d+)\]\.(anchor|head)$/.exec(c.field);
      const item=table.find(([side,index,name,old,max])=>
        c.side===side && Number(at)===index && name===key && old===c.at && max===c.max);
      if(!item)throw Error('出现未经自检的越界点 · '+c.field+' #'+i);
      value[0].selections[Number(at)][key][0]=item[5];
    }
    validate(value,'修正后 #'+i);
    return value;
  };
}
function screen(sample,validate,seeds,count){
  const seen=new Map();
  for(let i=0;i<count;i++){
    const args=sample(i,structuredClone(seeds));
    const rows=validate(structuredClone(args),'样本 #'+i,true);
    for(const r of rows){
      const [,index,name]=/^selections\[(\d+)\]\.(anchor|head)$/.exec(r.field);
      const one=[r.side,+index,name,r.at,r.max];
      const token=JSON.stringify(one);
      if(!seen.has(token))seen.set(token,[...one,i,0]);
      seen.get(token)[6]++;
    }
  }
  if(seen.size>6)throw Error('越界模式过多，必须重新设计样本生成器');
  return [...seen.values()];
}

async function inspect(ctx,repair,added,n){
  const {original,spec}=repair;
  const tag='check'+randomUUID().replaceAll('-','');
  const seeds=q(spec.cases.map(p=>p.args));
  const code=[
    ";require('node:test')('"+tag+"', t=>{",
    'const findings=('+screen.toString()+')(triadSample,('+draftEndpoints.toString()+'),JSON.parse('+q(seeds)+'),'+n+');',
    "t.diagnostic('"+tag+"'+JSON.stringify(findings));",
    '});'
  ].join('\n');
  const tests=original.tests+'\n;{\n'+appendReferenceTest(added,{code})+'\n}\n';
  const report=await scratchPair(spec,'module.exports={};',tests,d=>ctx.replay(d,spec.command,ctx.signal,tag));
  ctx.signal.throwIfAborted();
  const mark=report.output?.split(tag).at(-1)?.split(/\r?\n/)[0];
  if(report.status!=='passed'||!report.output?.includes(tag)||!mark?.startsWith('['))
    throw Error('生成器自检未通过 · '+String(report.output||'').slice(0,420));
  const rows=JSON.parse(mark);
  if(!Array.isArray(rows)||rows.length>6 || rows.some(a=>!Array.isArray(a)||a.length!==7||
      !['left','right','base'].includes(a[0])||!['anchor','head'].includes(a[2])||
      ![1,3,4,5,6].every(i=>Number.isSafeInteger(a[i])) || a[1]<0||a[4]<0||a[5]<0||a[5]>=n||a[6]<1||a[6]>n||
      (a[3]>=0&&a[3]<=a[4])))throw Error('选区回执无效');
  return rows;
}

export function endpointFix(text,rows){
  const m=String(text).trim().match(/^<TRIAD_OFFSETS>(\[[\d,\s]+\])<\/TRIAD_OFFSETS>$/);
  const list=m && JSON.parse(m[1]);
  if(!Array.isArray(list)||list.length!==rows.length ||
    list.some((n,i)=>!Number.isSafeInteger(n)||n<0||n>rows[i][4]))throw Error('选区修正必须逐项对应合法数字');
  const table=rows.map((r,i)=>[...r.slice(0,5),list[i]]);
  return {table,code:';triadSample=('+overrideSamples.toString()+')(triadSample,('+draftEndpoints.toString()+'),JSON.parse('+q(q(table))+'));'};
}
export async function reviewGenerator(ctx,repair,row,body,draft,record){
  const peer=repair.spec.parallelTests && row.agent===repair.spec.peer;
  const n=peer?512:1024;
  const rows=await inspect(ctx,repair,body,n);
  if(!rows.length)return body;
  const log={agent:row.agent,rows,checked:false};
  (record.generatorRepairs??=[]).push(log);
  const reply=await draft(ctx,row.agent,'修正越界选区',[],
    '以下坐标为你自己的生成器在合法样本上的错误，只允许修正指出的越界数字。每条格式为 [来源,选区下标,端点,原位置,合法最大位置,首次样本下标,出现次数]。\n'+q(rows)+'\n测试原稿\n'+body);
  if(reply.dispute)throw Error('生成器作者提出异议 · '+reply.dispute);
  const {table,code}=endpointFix(reply.text,rows);
  const changed=appendReferenceTest(body,{code});
  if((await inspect(ctx,repair,changed,n)).length)throw Error('选区修正复验失败');
  Object.assign(log,{table,checked:true});
  return changed;
}


import {pairTestDrafts} from './repair-proof.mjs';
import {matrixSuite} from './repair-matrix.mjs';
import {createHash} from 'node:crypto';

// Run the same matrix before either test author can see any live output.
// Substituting the first oracle for the subject is only a consistency check,
// never a delivery receipt. Neither author sees the other's verdict or code.
async function isolated(ctx,repair,authors){
  const {spec,original}=repair;
  const tag='check'+randomUUID().replaceAll('-','');
  const combined=pairTestDrafts(authors[0].screened,authors[1].screened,spec.preserveInput);
  const probe=matrixSuite(spec,combined);
  const fragment='require('+q('./'+spec.moduleFile)+')['+q(spec.fn)+']';
  if(!probe.code.includes(fragment)||!probe.code.includes(q(probe.label)))throw Error('参考预检入口不明');
  const code=probe.code.replace(fragment,'triadReference').replace(q(probe.label),q(tag));
  const message="  eq(a,b,'两份参考算法分歧 '+JSON.stringify(args).slice(0,240));";
  if(!combined.includes(message))throw Error('参考预检缺少一致性验证');
  const audited=combined.replace(message,
    "  if(!require('node:util').isDeepStrictEqual(a,b))throw Error('TRIAD_SPLIT '+Buffer.from(JSON.stringify(args)).toString('base64')+' END_SPLIT');");
  const tests=original.tests+'\n;{\n'+appendReferenceTest(audited,{code})+'\n}\n';
  const out=await scratchPair(spec,'module.exports={};',tests,d=>ctx.replay(d,spec.command,ctx.signal,tag));
  ctx.signal.throwIfAborted();
  if(out.status==='passed' && /TRIAD_COVER 1024\b/.test(out.output))return null;
  const encoded=/TRIAD_SPLIT ([A-Za-z0-9+/=]+) END_SPLIT/.exec(out.output||'');
  if(out.status!=='failed'||!encoded)throw Error('独立参考自检失败，保留原件 · '+(out.output||'').slice(0,450));
  const input=JSON.parse(Buffer.from(encoded[1],'base64').toString());
  if(!Array.isArray(input)||input.length!==1)throw Error('分歧输入回执不完整');
  draftEndpoints(input,'裁判分歧');
  return input;
}

export function amendedOracle(raw,reply){
  if(reply.trim()==='<TRIAD_STAND/>')return raw;
  const fix=reply.trim().match(/^<TRIAD_ORACLE>\s*(function\s+triadRecheck\s*\([a-zA-Z_$][\w$]*\)\s*\{[\s\S]*\})\s*<\/TRIAD_ORACLE>$/)?.[1];
  if(!fix || Buffer.byteLength(fix)>16384 ||
     /\b(?:require|import|eval|Function|globalThis|module|exports|process|__triadSources|triadSample|triadVary|triadInvariant|test|assert)\b/.test(fix))
    throw Error('复核只能另交一份独立计算函数');
  // Bind an optional replacement for the matrix only. All original
  // test callbacks and the old reference definition remain intact.
  return appendReferenceTest(raw,{code:';const triadReplacement=('+fix+');'});
}
export async function reviewSplit(ctx,repair,authors,draft,record){
  const input=await isolated(ctx,repair,authors);
  if(!input)return;
  const hash=s=>createHash('sha256').update(s).digest('hex');
  const audit={input,verified:false,decisions:[]};
  record.oracleReview=audit;
  await ctx.progress('两套参考算法结论不同，双方隔离复核自己的算法');
  const all=await Promise.allSettled(authors.map(async row=>{
    const original=row.screened;
    const reply=await draft(ctx,row.agent,'独立检查裁判',[],'ORACLE\n完整分歧实参\n'+q(input)+'\n你自己的回归原稿\n'+original);
    if(reply.dispute)throw Error('独立复核仍有争议 · '+reply.dispute);
    const next=amendedOracle(original,reply.text);
    audit.decisions.push({agent:row.agent,changed:next!==original,before:hash(original),after:hash(next)});
    return next;
  }));
  const bad=all.find(r=>r.status!=='fulfilled');
  if(bad)throw bad.reason;
  if(audit.decisions.filter(d=>d.changed).length!==1)throw Error('复核没有保留一份独立原判，保留原件');
  const next=authors.map((row,i)=>({...row,screened:all[i].value}));
  if(await isolated(ctx,repair,next))throw Error('复核后两套算法仍有分歧，保留原件');
  audit.verified=true;
  authors.forEach((row,i)=>row.screened=next[i].screened);
}

