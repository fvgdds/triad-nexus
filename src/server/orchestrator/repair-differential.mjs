import {contrastPool} from './repair-contrasts.mjs';
import {interactionPool} from './repair-neighbors.mjs';
import {forkInputs} from './repair-forks.mjs';

// Run in the delivered test file. Recreate inputs independently so hidden
// properties, boxed values and holes survive. JSON round-trips erase these.
function varyArguments(seeds) {
  const rows=[];
  for (const args of seeds) {
    const n=rows.length;
    const add=(reason,i,value)=>{if(rows.length-n<32)rows.push([reason+' · 参数 '+(i+1),args.with(i,value)]);};
    for(const [i,v] of args.entries()) {
      if(Array.isArray(v)) {
        add('空数组',i,[]);
        add('顺序反转',i,v.toReversed());
        if(v.length) {
          add('重复末项',i,[...v,v.at(-1)]);
          add('缺少末项',i,v.slice(0,-1));
          const hole=v.slice();delete hole[0];
          add('空位',i,hole);
        }
      }
      const j=Array.isArray(v)?v.findIndex(item=>item && typeof item==='object' && !Array.isArray(item)):-1;
      const obj=j<0?v:v[j];
      if(obj && typeof obj==='object' && !Array.isArray(obj)) {
        const key=Object.keys(obj)[0];
        if(key!==undefined) {
          const edit=(why,value)=>add(why,i,j<0?value:v.with(j,value));
          const hidden={...obj};Object.defineProperty(hidden,key,{enumerable:false});
          edit('字段不可枚举',hidden);
          const missing={...obj};delete missing[key];
          edit('缺字段',missing);
          edit('字段类型改变',{...obj,[key]:null});
          edit('增加字段',{...obj,['__triad_extra']:true});
        }
      }
      if(typeof v==='string') {
        add('包装对象',i,Object(v));
        add('空字符串',i,'');
        add('前后空白',i,' '+v+'\t');
        add('字符边界',i,'\uFEFF文\u00a0\u200B🧪');
        add('控制字符',i,'A\r\nB');
        add('字面转义',i,'A\\nB');
      }
      if(typeof v==='number') {
        for(const x of [-0,0.5,-1,v-1,v+1,NaN,Infinity,String(v)])add('数值边界',i,x);
      }
      if(typeof v==='boolean')add('布尔反转',i,!v);
      add('空值',i,null);
    }
  }
  return rows;
}

const json=v=>JSON.stringify(v,(_,x)=>Object.is(x,-0)?JSON.rawJSON('-0'):x);

function seedRows(spec) {
  const valid=spec.cases.filter(p=>p.expected!==null && p.args.length<=8 && json(p.args).length<2048);
  return [...new Set(valid.map(p=>p.agent))].flatMap(agent=>valid.filter(p=>p.agent===agent).slice(0,2)).slice(0,6);
}

// The two model responses remain isolated. Only declarative examples cross
// from the implementation author. The reference lives in the test block.
export function differentialSuite(spec,added) {
  if(!spec.differential || !/^\s*function\s+triadReference\s*\(/m.test(added))return null;
  const rows=seedRows(spec);
  if(!rows.length)return null;
  if(spec.helperFile)return linkedSuite(spec,rows);
  const seeds=rows.map(p=>p.args);
  const count=varyArguments(seeds).length;
  if(!count)return null;
  const label='独立参考差分 · '+count+' 组';
  const code=[
    "// 按两个版本各自的输入副本比较，避免隐藏属性和空位在复制时丢失。",
    ";require('node:test')("+json(label)+", () => {",
    "  const strict = require('node:assert/strict');",
    "  const subject = require("+json('./'+spec.moduleFile)+")["+json(spec.fn)+"];",
    "  const samples = JSON.parse("+json(json(rows.map(({args,expected})=>[args,expected])))+");",
    "  for (const [args, expected] of samples) {",
    "    strict.deepStrictEqual(triadReference(...structuredClone(args)), expected, '参考算法与手算不符');",
    "  }",
    "  "+varyArguments.toString().split('\n').join('\n  '),
    "  const expand = () => varyArguments(samples.map(([args]) => structuredClone(args)));",
    "  const reference = expand(), actual = expand();",
    "  strict.strictEqual(actual.length, "+count+");",
    "  for (const [i,[why,args]] of actual.entries()) {",
    "    const expected = triadReference(...reference[i][1]);",
    "    strict.deepStrictEqual(subject(...args), expected, '独立参考差分 #' + (i+1) + ' · ' + why);",
    "  }",
    "});"
  ].join('\n');
  return {code,label,count};
}

// Derive finite JSON cases from both authors. No field names or expected
// answers are inferred. Only the independent reference computes the answer.
export function linkedInputs(items) {
  const seen=new Set(items.map(row=>JSON.stringify(row.args)));
  const output=[];
  const add=(label,args,limit=192)=>{
    if(output.length>=limit)return;
    const key=JSON.stringify(args);
    if(key.length>4608 || seen.has(key))return;
    seen.add(key);
    output.push([label,args]);
  };
  // Exchange one argument between authors, then between cases of one author.
  // Allocate the same total budget when only one seat is selected.
  for(const different of [true,false])for(const a of items)for(const b of items) {
    if(a===b || (a.agent!==b.agent)!==different || output.length>=24)continue;
    for(let i=0;i<a.args.length && output.length<24;i++)
      add((different?'跨席':'同席')+'组合 '+(i+1),a.args.with(i,b.args[i]));
  }
  // Visit shallow and deep fields in turn. Each test receives fresh arguments.
  const pools=items.map(({args})=>{
    const queue=args.map((_,i)=>[i]);
    const changes=[];
    for(let k=0;k<queue.length && k<48;k++) {
      const path=queue[k];
      const value=path.reduce((o,i)=>o[i],args);
      let variants=[null];
      if(Array.isArray(value)) {
        variants=value.length?[value.slice(1),[...value,value[0]],value.toReversed(),value.slice(0,-1),[...value,null],null]:[[null],null];
      }else if(value && typeof value==='object') {
        const keys=Object.keys(value);
        variants=[{...value,_extra:true},...keys.slice(0,3).map(key=>{const copy={...value};delete copy[key];return copy}),null];
      }else if(typeof value==='string') {
        const n=Number(value);
        variants=[value+' ',value.trim() && Number.isFinite(n)?n:0,'',null];
      }
      // A breadth-first budget previously exhausted before a single deep
      // scalar could switch JSON type. Reserve the first pass for lookalikes.
      else if(typeof value==='number')variants=[String(value),value+1,value-1,0,0.5,null];
      else if(typeof value==='boolean')variants=[String(value),!value,null];
      else variants=[{},[]];
      if(value && typeof value==='object' && path.length<8)
        for(const key of Object.keys(value).slice(0,6))queue.push(path.concat(key));
      changes.push({path,variants});
    }
    const pool=[];
    for(let i=0;i<6;i++)for(const {path,variants} of changes) {
      if(i<variants.length)pool.push({path,value:variants[i]});
    }
    return pool;
  });
  for(let j=0;j<Math.max(0,...pools.map(p=>p.length)) && output.length<192;j++) {
    for(const [i,pool] of pools.entries()) {
      if(!pool[j])continue;
      const args=structuredClone(items[i].args);
      const {path,value}=pool[j];
      const parent=path.slice(0,-1).reduce((o,k)=>o[k],args);
      // Every path came from the seed's own enumerable keys.
      parent[path.at(-1)]=value;
      add('字段变化 '+JSON.stringify(path),args);
    }
  }
  // Never displace a previously selected case. Ensure one explicit null
  // check per parameter even when the nested variations consumed the budget.
  // Only seeds with at most eight parameters are admitted above.
  for(let i=0;i<Math.min(8,items[0]?.args.length || 0);i++) {
    const seed=items.find(s=>s.args[i]!==null);
    if(seed)add('实参缺值 '+(i+1),seed.args.with(i,null),200);
  }
  return output;
}

// Independent suites are a lower bound. Adding a teammate cannot evict
// someone else's cases by consuming a shared queue. The per-seat limit is
// identical for solo and paired tasks. Cross credit requires a novel input.
function unionInputs(seeds,more,fixed,limits,selection=[],pairs=[]) {
  const key=v=>JSON.stringify(v,(_,x)=>Object.is(x,-0)?JSON.rawJSON('-0'):x);
  const seen=new Set(fixed.map(p=>key(p.args)));
  const variants=[];
  let cross=0,scenarios=0,forks=0,restored=0,identity=0;
  const accept=(label,args,kind,fromSeat=false)=>{
    const id=key(args);
    if(seen.has(id))return;
    seen.add(id);
    variants.push([label,args]);
    if(fromSeat)restored++;
    if(kind==='fork')forks++;
    if(kind==='scenario')scenarios++;
    if(kind==='identity')identity++;
    if(label.startsWith('跨席'))cross++;
  };
  function expand(start,scenes,pinned) {
    const base=linkedInputs(start);
    const used=new Set([...pinned.map(p=>key(p.args)),...base.map(r=>key(r[1]))]);
    const extra=scenes.filter(p=>!used.has(key(p.args)));
    const subjects=[...start,...extra].slice(0,12);
    const branched=forkInputs(subjects,limits,[...base,...pinned.map(p=>['',p.args])]);
    return [...base.map(([label,args])=>[label,args,'base']),
      ...extra.map(p=>['独立推演',p.args,'scenario']),
      ...branched.map(([label,args])=>[label,args,'fork'])];
  }
  const shared=expand(seeds,more,fixed);
  const mixed=new Set(shared.map(r=>key(r[1])));
  const authors=[...new Set([...fixed,...more].map(p=>p.agent))];
  if(authors.length>1)for(const agent of authors) {
    const mine=p=>p.agent===agent;
    for(const [name,args,kind] of expand(seeds.filter(mine),more.filter(mine),fixed.filter(mine)))
      accept(name,args,kind,!mixed.has(key(args)));
  }
  for(const [name,args,kind] of shared)accept(name,args,kind);
  // Replace one primitive in each field of a sample record. For any two
  // string fields, exercise distinct records that a naive joined key conflates.
  // No assumption that they really are keys or that any mutation is valid.
  for(const agent of authors) {
    const mine=p=>p.agent===agent;
    let budget=72;
    for(const {args} of [...seeds,...more].filter(mine)) {
      // Move linked numbers together, including the points immediately
      // before/after each boundary. Independent leaf edits lose equality.
      const cap=Math.max(0,...limits);
      if(cap>1 && args.length>1) {
        const numbers=args.map(a=>{
          const set=new Set();
          JSON.stringify(a,(_,v)=>{if(Number.isSafeInteger(v))set.add(v);return v;});
          return set;
        });
        const common=[...numbers[0]].filter(n=>numbers.slice(1).some(v=>v.has(n))).slice(0,5);
        for(const n of common)for(const edge of [cap-1,cap,cap+1]){
          if(n===edge)continue;
          const next=JSON.parse(JSON.stringify(args,(_,v)=>v===n?edge:v));
          if(key(next).length<=4608)accept('同步数值临界点',next,'identity');
        }
      }
      const forms=new Set();
      const queue=args.map((_,i)=>[i]);
      for(let i=0;i<Math.min(queue.length,48) && budget;i++){
        const path=queue[i], value=path.reduce((v,k)=>v[k],args);
        if(!value || typeof value!=='object' || path.length>8)continue;
        for(const k of Object.keys(value).slice(0,6))queue.push([...path,k]);
        if(!Array.isArray(value))continue;
        const row=value.find(x=>x && typeof x==='object');
        if(!row)continue;
        const keys=Object.keys(row).slice(0,12);
        const signature=key([path[0],Array.isArray(row),keys.map(k=>[k,typeof row[k]])]);
        if(forms.has(signature))continue;
        forms.add(signature);
        const emit=(label,rows)=>{
          if(!budget)return;
          const next=structuredClone(args);
          path.slice(0,-1).reduce((v,k)=>v[k],next)[path.at(-1)]=rows;
          const id=key(next);
          if(id.length>4608)return;
          // Charge the author before global deduplication. Earlier authors
          // cannot alter the selection or budget of later ones.
          budget--;
          accept(label,JSON.parse(id),'identity');
        };
        const change=(a,k,v)=>{const r=structuredClone(a);r[k]=v;return r;};
        for(const k of keys) {
          if(row[k] && typeof row[k]==='object')continue;
          emit('逐字段异型值',[change(row,k,typeof row[k]==='number'?String(row[k]):false)]);
        }
        const strings=keys.filter(k=>typeof row[k]==='string').slice(0,4);
        for(const sep of [':','|','/','\u0000',',','.'])for(let r=0;r+1<strings.length && budget;r++) {
          const a=strings[r], b=strings[r+1];
          emit('多字段拼接歧义',[change(row,a,row[a]+sep),change(row,b,sep+row[b])]);
        }
      }
    }
  }
  // Preserve the contrasts each seat would produce alone, then combine
  // them. Accept each input only once, after the existing fixed cases.
  const start=variants.length;
  const cohort=[...more,...seeds];
  if(authors.length>1)for(const agent of authors) {
    for(const [label,args] of contrastPool(cohort.filter(row=>row.agent===agent)))accept(label,args,'contrast');
  }
  for(const [label,args] of contrastPool(cohort))accept(label,args,'contrast');
  const contrasts=variants.length-start;
  const prior=variants.length;
  if(selection.length) {
    const deck=interactionPool(more);
    for(const i of selection) {
      const [why,args]=deck[i];
      accept(why,args,'selected');
    }
  }
  const neighbors=variants.length-prior;
  let orders=0,crossOrders=0;
  for(const [label,first,second] of pairs) {
    if(seen.has(key(first))||seen.has(key(second))||key(first)===key(second))continue;
    accept(label,first,'order');
    accept(label,second,'order');
    orders++;
    if(label.startsWith('跨席'))crossOrders++;
  }
  return {variants,cross,scenarios,forks,restored,identity,contrasts,neighbors,orders,crossOrders};
}

export function campaign(spec) {
  return unionInputs(seedRows(spec),spec.scenarios || [],spec.cases,spec.limits || [],spec.selection,spec.orders);
}


function linkedSuite(spec,rows) {
  const items=rows.map(({args,expected,agent})=>({args,expected,agent}));
  const {variants,cross,scenarios,forks,restored,identity,contrasts,neighbors,orders,crossOrders}=campaign(spec);
  const count=variants.length;
  if(!count)return null;
  const label='跨模块差分 · '+count+' 组';
  const code=[
    '// 按双方输入展开有限变化，参考算法由测试代码提供。',
    ";require('node:test')("+json(label)+", () => {",
    "  const strict = require('node:assert/strict');",
    "  const subject = require("+json('./'+spec.moduleFile)+")["+json(spec.fn)+"];",
    "  const seeds = JSON.parse("+json(json(items))+");",
    "  for (const {args,expected} of seeds) {",
    "    strict.deepStrictEqual(triadReference(...structuredClone(args)), expected, '参考算法与手算不符');",
    "  }",
    "  "+linkedInputs.toString().split('\n').join('\n  '),
    "  "+forkInputs.toString().split('\n').join('\n  '),
    ...(spec.selection?.length ? ["  "+interactionPool.toString().split('\n').join('\n  ')] : []),
    "  "+contrastPool.toString().split('\n').join('\n  '),
    "  "+unionInputs.toString().split('\n').join('\n  '),
    "  const more = JSON.parse("+json(json(spec.scenarios||[]))+");",
    "  const fixed = JSON.parse("+json(json(spec.cases.map(({args,agent})=>({args,agent}))))+");",
    "  const rows=unionInputs(seeds,more,fixed,"+json(spec.limits||[])+","+json(spec.selection||[])+",JSON.parse("+json(json(spec.orders||[]))+")).variants;",
    "  strict.strictEqual(rows.length,"+count+");",
    "  let previousOrder;",
    "  for (const [why,args] of rows) {",
    "    const input=structuredClone(args);",
    "    const expected=triadReference(...structuredClone(args));",
    "    if(why.endsWith('顺序对照')){",
    "      strict.ok(expected!=null,'顺序对照须有明确结果');",
    "      if(previousOrder===undefined)previousOrder=structuredClone(expected);",
    "      else { strict.notDeepStrictEqual(previousOrder,expected,'前后顺序未改变结果');previousOrder=undefined; }",
    "    }",
    "    const actual=subject(...input);",
    "    strict.deepStrictEqual(actual,expected,why+' '+JSON.stringify(args).slice(0,420));",
    ...(spec.preserveInput?["    strict.deepStrictEqual(input,args,'修改了输入 '+why);"]:[]),
    "  }",
    "});"
  ].join('\n');
  return {code,label,count,cross,scenarios,forks,restored,identity,contrasts,neighbors,orders,crossOrders};
}
