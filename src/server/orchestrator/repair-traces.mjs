// Public alphabet only. With partial observability identically named lamps
// may hide distinct pending transactions. An author's optional state key is
// navigation data, never a source of expected answers.
export function traceDomain(spec,request) {
  if(spec.arity!==1 || spec.eventDomain || !spec.matrix ||
    !/允许任意顺序和重复/.test(request) || /(?:不允许|并非允许|不能|禁止)任意顺序/.test(request))return null;
  const lists=[...request.matchAll(/事件全集(?:为|是|[：:])\s*(\[[^\n\]]{3,1024}\])/g)];
  const lengths=[...request.matchAll(/长度\s*0\s*(?:至|到|~|-)\s*(\d+)\b/g)];
  if(lists.length!==1 || lengths.length!==1)return null;
  let events;
  try{events=JSON.parse(lists[0][1]);}catch{return null;}
  const limit=Number(lengths[0][1]);
  if(!Number.isSafeInteger(limit)||limit<2||!Array.isArray(events)||events.length<2||events.length>64||
    events.some(e=>typeof e!=='string'||!e||e.length>64)||new Set(events).size!==events.length)return null;
  const versioned=/版本/.test(request) && /缓存/.test(request) && /确认/.test(request) && /离线|断连/.test(request);
  const retry=versioned||/重复(?:投递|送达|到达|消费|请求|回执|执行)|重投|重放|回放|重发|迟到|幂等/.test(request);
  return {events,depth:Math.min(limit,128),...(versioned?{versioned:true}:{}),...(retry?{retry:true,...(limit>128?{maxLength:limit}:{})}:{})};
}

export const stateBrief=[
  '平台也支持一个可选的测试辅助函数 function triadState(events)。只在你能从原题确定所有后续需要的有限状态时提供。返回可用 JSON 表达的精简内部状态键，用于区分输出相同而后续行为不同的历史。可复用你自己写的参考模拟器，不能调用被测程序。禁止携带事件历史或计数噪声。接口返回值和 triadReference 的公开结果都保持题面原样。平台按此键寻找可区分的后续事件，仍在相同的 1024 组预算内抽样。'
].join('\n');

export const peerTraceBrief=[
  '你负责独立恢复流程建模。先从题面逐项推导事件转移，写一个接收 events 的纯模拟器，同时保留内部阶段和公开结果。用它实现 triadReference 返回公开结果，并务必额外实现 triadState(events) 暴露决定下一步行为所需的最小内部状态数组。把肉眼看起来一样、后续行为不同的情形拆开。平台会用你提供的内部状态寻找能证伪主创方案的后续步骤，你的 triadSample 继续覆盖重试、重复、顺序错位、中断及最长合法轨迹。'
].join('\n');

// Embedded verbatim in the user's test, run only by the existing isolated
// test command. No implementation or grading input reaches this function.
export function exploreTraces(domain,hints,reference) {
  const {events,depth}=domain;
  const keys=hints.filter(f=>typeof f==='function');
  const empty=limited=>({rows:[],sources:keys.length,states:0,edges:0,limited});
  if(!keys.length)return empty(false);
  const nodes=[],ids=new Map();
  const maxStates=Math.min(1024,Math.floor(24576/events.length));
  let limited=false,edges=0;
  const encode=x=>JSON.stringify(x,(_,v)=>Object.is(v,-0)?JSON.rawJSON('-0'):v);
  function visit(path) {
    const value=encode(reference(path.slice()));
    if(typeof value!=='string'||value.length>4096)throw Error('流程公开结果过大或无法编码');
    const parts=keys.map(fn=>{
      const key=encode(fn(path.slice()));
      if(typeof key!=='string'||key.length>2048||key!==encode(fn(path.slice())))
        throw Error('内部状态键应当稳定且可编码');
      return key;
    });
    const tag=JSON.stringify([value,...parts]);
    if(ids.has(tag))return ids.get(tag);
    if(nodes.length>=maxStates){limited=true;return -1;}
    const i=nodes.length;
    ids.set(tag,i);
    nodes.push({path,value,next:[]});
    return i;
  }
  visit([]);
  for(let i=0;i<nodes.length;i++){
    const q=nodes[i];
    if(q.path.length>=depth)continue;
    for(const e of events){
      const j=visit(q.path.concat(e));
      if(j<0){
        if(domain.versioned){
          // Use only fully observed rows. Select witnesses where swapping
          // two events separates either the visible outputs or latent states.
          // Never infer unobserved edges from guessed state equivalences.
          q.next=[];
          const width=events.length,complete=i;
          const rows=[],seen=new Set();
          for(let a=0;a<width && rows.length<480;a++)for(let b=0;b<width && rows.length<480;b++){
            let best=null,score=0;
            for(let k=0;k<complete;k++){
              const x=nodes[k].next[a],y=nodes[k].next[b];
              if(x>=complete || y>=complete || nodes[k].path.length+2>depth)continue;
              const ab=nodes[x].next[b],ba=nodes[y].next[a];
              const impact=8*Number(nodes[ab].value!==nodes[ba].value)+4*Number(ab!==ba)+
                2*Number(x!==k)+Number(ab!==x);
              if(impact<=score)continue;
              best=nodes[k].path.concat(events[a],events[b]);score=impact;
              if(score===15)break;
            }
            if(best){rows.push([best]);seen.add(encode(best));}
          }
          for(let k=nodes.length-1;k>=0&&rows.length<700;k--){
            const path=nodes[k].path;
            if(path.length && !seen.has(encode(path)))rows.push([path]);
          }
          return {rows,sources:keys.length,states:nodes.length,edges:complete*width,limited:true};
        }
        // A noisy refinement must not disable a compact companion model.
        if(keys.length===2){
          const partial=keys.map(fn=>exploreTraces(domain,[fn],reference));
          const best=partial.sort((a,b)=>b.states-a.states)[0];
          if(best.states)return {...best,limited:true};
        }
        return empty(true);
      }
      q.next.push(j);
      edges++;
    }
  }

  // Refine classes of observably equal states. Remember one partition
  // per suffix length; materialize distinguishing suffixes only for the
  // neighbouring successors we actually need, avoiding a quadratic table.
  const n=nodes.length;
  function partition(labels){
    const table=new Map();
    return labels.map(x=>{
      if(!table.has(x))table.set(x,table.size);
      return table.get(x);
    });
  }
  const levels=[partition(nodes.map(x=>x.value))];
  for(let i=1;i<=Math.min(24,depth-1);i++){
    const prev=levels.at(-1);
    const next=partition(nodes.map((node,j)=>[prev[j],...node.next.map(q=>prev[q])].join(',')));
    if(next.every((v,i)=>v===prev[i]))break;
    levels.push(next);
    if(i===24)limited=true;
  }
  function suffix(a,b){
    const word=[];
    for(let level=levels.length-1;level>=0;level--){
      if(levels[level][a]===levels[level][b])return null;
      if(!level)break;
      const prior=levels[level-1];
      if(prior[a]!==prior[b])continue;
      const left=nodes[a].next,right=nodes[b].next;
      if(!left.length||!right.length)return null;
      const j=left.findIndex((q,i)=>prior[q]!==prior[right[i]]);
      if(j<0)return null;
      word.push(j);a=left[j];b=right[j];
    }
    return word.length?word:null;
  }

  // For each event, what continuations distinguish the expected successor
  // from staying put or reaching another successor? Credit equivalent
  // checks once. Navigation uses only authored models, never the subject.
  const candidates=[],byGoal=[],goals=new Map(),seen=new Set();
  const exits=nodes.map(({next},i)=>[...new Set([i,...next])]);
  function endAt(q,steps,start) {
    for(let r=start;r<steps.length;r++){
      q=nodes[q].next[steps[r]];
      if(q===undefined)return undefined;
    }
    return nodes[q].value;
  }
  let links=0;
  function add(start,steps) {
    if(candidates.length>=90000||links>=600000){limited=true;return;}
    const {path}=nodes[start];
    if(path.length+steps.length>depth)return;
    const trace=path.concat(steps.map(i=>events[i]));
    const key=JSON.stringify(trace);
    if(seen.has(key))return;
    seen.add(key);
    const expected=endAt(start,steps,0);
    if(expected===undefined)return;
    const found=new Set();
    let cur=start;
    for(let t=0;t<steps.length;t++){
      const e=steps[t],to=nodes[cur].next[e];
      for(const alt of exits[cur]){
        if(alt===to)continue;
        const output=endAt(alt,steps,t+1);
        if(output===undefined||output===expected)continue;
        const id=(cur*events.length+e)*n+alt;
        if(!goals.has(id)){goals.set(id,byGoal.length);byGoal.push([]);}
        found.add(goals.get(id));
      }
      cur=to;
    }
    if(!found.size)return;
    links+=found.size;
    const index=candidates.length;
    for(const id of found)byGoal[id].push(index);
    candidates.push({row:[trace],targets:found,count:found.size});
  }
  // Consecutive no-op commands share a prefix. Try both directions in
  // case a later action masks a previously observable difference.
  for(const [i,{path,next}]of nodes.entries()){
    if(!next.length)continue;
    const ignored=[];
    for(const [a,j]of next.entries()){
      if(j===i){ignored.push(a);continue;}
      add(i,[a]);
      for(const z of exits[i]){
        const tail=suffix(j,z);
        if(tail)add(i,[a,...tail]);
      }
    }
    if(!ignored.length)continue;
    const probes=[[]];
    for(const z of exits[i]){
      const tail=suffix(i,z);
      if(tail)probes.push(tail);
    }
    const width=Math.max(1,Math.min(depth-path.length,16));
    for(let start=0;start<ignored.length;start+=width){
      const run=ignored.slice(start,start+width);
      for(const tail of probes){
        add(i,[...run,...tail]);
        if(run.length>1)add(i,[...run.slice().reverse(),...tail]);
      }
    }
    if(edges<=4096)for(const a of ignored)for(const tail of probes)add(i,[a,...tail]);
  }
  const covered=new Uint8Array(byGoal.length),rows=[];
  // Lazy bucket updates avoid repeatedly scanning the whole candidate set.
  const queue=[];
  let top=0;
  for(const [index,c] of candidates.entries()){
    (queue[c.count]??=[]).push(index);
    top=Math.max(top,c.count);
  }
  for(let score=top;score>0 && rows.length<1024;score--){
    const group=queue[score]||[];
    for(const index of group){
      if(rows.length>=1024)break;
      const c=candidates[index];
      if(!c.count)continue;
      if(c.count<score){(queue[c.count]??=[]).push(index);continue;}
      rows.push(c.row);
      for(const id of c.targets){
        if(covered[id])continue;
        covered[id]=1;
        for(const other of byGoal[id])candidates[other].count--;
      }
    }
  }
  // For parameterised commands, a long chain of ignored inputs is a
  // weak test of an individual guard. Protect a few short negative
  // examples on both sides of an enabling transition. No business labels
  // or expected outputs are encoded here.
  const prefixes=events.map(e=>e.split(/[:./_-]/,1)[0]);
  const bucket=new Map();
  function protect(key,path) {
    if(path.length>depth)return;
    if(!bucket.has(key))bucket.set(key,path);
  }
  if(new Set(prefixes).size<events.length)for(const [i,q]of nodes.entries()){
    if(!q.next.length)continue;
    for(const [a,j]of q.next.entries()){
      if(i===j)continue;
      for(const [b,k]of q.next.entries()){
        if(k!==i)continue;
        if(nodes[j].next.length && nodes[j].next[b]!==j)
          protect('early.'+prefixes[a]+'.'+b,q.path.concat(events[b]));
        if(prefixes[a]===prefixes[b])
          protect('alias.'+a+'.'+b,q.path.concat(events[b]));
      }
    }
  }
  if(bucket.size){
    // Interleave by operated field so an early high-fanout command
    // cannot crowd out every other family. Keep the original ceiling.
    const byAction=new Map(),priority=[],unique=new Set();
    for(const path of bucket.values()){
      const op=prefixes[events.indexOf(path.at(-1))];
      if(!byAction.has(op))byAction.set(op,[]);
      byAction.get(op).push([path]);
    }
    function take(row){
      const k=JSON.stringify(row);
      if(!unique.has(k)){priority.push(row);unique.add(k);}
    }
    const cap=Math.min(192,Math.max(16,Math.ceil(rows.length/3)));
    for(let index=0;priority.length<cap;index++){
      let found=false;
      for(const list of byAction.values())if(list[index]){
        found=true;take(list[index]);
        if(priority.length>=cap)break;
      }
      if(!found)break;
    }
    for(const row of rows){if(priority.length>=1024)break;take(row);}
    return {rows:priority,sources:keys.length,states:n,edges,limited};
  }
  return {rows,sources:keys.length,states:n,edges,limited};
}

// Combine independent histories, not expected results. Prefixes come from
// one pool, delayed/repeated deliveries and their context from the other.
// The new histories must be legal and absent from BOTH pools and the
// state traversal. One author gets its ordinary and reverse-seeded pools.
export function joinHistories(domain,a,b,baseline,seeds,limit){
  const {depth,events}=domain;
  const legal=new Set(events);
  const key=xs=>JSON.stringify(xs);
  const seen=new Set(),groups=new Map();
  let slots=0;
  const put=([xs])=>{
    if(!Array.isArray(xs)||xs.length>(domain.maxLength??depth)||xs.some(x=>!legal.has(x)))throw Error('投递轨迹含未声明的事件');
    seen.add(key(xs));
  };
  for(const row of [...a,...b,...baseline,...seeds])put(row);
  // Tags concern exactly observable stimulus ordering; no naming guesses.
  function add(xs,e,gap,next){
    if(xs.length>depth||xs.length<2||slots>=12000)return;
    const tag=key(xs);
    if(seen.has(tag))return;
    seen.add(tag);
    const kind=key([e,gap===0?0:gap<3?1:2,next]);
    if(!groups.has(kind))groups.set(kind,[]);
    groups.get(kind).push([xs]);
    slots++;
  }
  function exercise(xs,other){
    if(xs.length<1||other.length<1)return;
    const bound=Math.min(xs.length,20);
    for(let i=bound-1;i>=0;i--){
      const e=xs[i];
      // Redeliver after another author's related continuation, as well
      // as after the complete change of state they tried to provoke.
      const pos=other.indexOf(e);
      const tail=other.slice(pos<0?0:pos+1);
      const prefix=xs.slice(0,i+1);
      for(const gap of [0,1,3,tail.length]){
        if(gap>tail.length)continue;
        const part=tail.slice(0,gap);
        const rest=tail.slice(gap);
        add(prefix.concat(part,e,rest),e,gap,rest[0]??null);
        if(gap)add(prefix.concat(part,e),e,gap,null);
      }
    }
  }
  const left=[...seeds.slice(0,8),...a.slice(0,36),...baseline.slice(0,20)];
  const right=b.length?b:a;
  for(let j=0;j<8&&slots<12000;j++)for(let i=0;i<left.length;i++){
    if(!right.length)break;
    const [u]=left[i],[v]=right[(i*5+j*17)%Math.min(96,right.length)];
    exercise(u,v);exercise(v,u);
  }
  // Sample round-robin across concrete redelivered events, then contexts.
  const families=new Map(),result=[];
  for(const [kind,rows] of groups){
    const [e]=JSON.parse(kind);
    if(!families.has(e))families.set(e,[]);
    families.get(e).push(rows);
  }
  for(let pass=0;result.length<limit;pass++){
    const old=result.length;
    for(const choices of families.values()){
      if(result.length>=limit)break;
      for(let offset=0;offset<choices.length;offset++){
        const list=choices[(pass+offset)%choices.length];
        if(list.length){result.push(list.shift());break;}
      }
    }
    if(result.length===old)break;
  }
  return result;
}
