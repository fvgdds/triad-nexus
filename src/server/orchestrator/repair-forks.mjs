// Copied into standalone node:test files. No imports or inferred business rules.
// Change relationships between records; leave all answers to the reference.
export function forkInputs(items,limits=[],skip=[]) {
  const encode=v=>JSON.stringify(v,(_,x)=>Object.is(x,-0)?JSON.rawJSON('-0'):x);
  const seeds=items.slice(0,12);
  const known=new Set([...seeds.map(r=>encode(r.args)),...skip.map(r=>encode(r[1]))]);
  const caps=[...new Set(limits.filter(n=>Number.isSafeInteger(n)&&n>0))].sort((a,b)=>b-a).slice(0,3);
  const groups=[];
  const object=v=>v!==null && typeof v==='object';
  const rows=seeds.map(({agent,args})=>{
    const buckets=new Map();
    groups.push(buckets);
    function put(kind,label,path,value) {
      const pool=buckets.get(kind)||[];
      if(pool.length>=12)return;
      const copy=path?structuredClone(args):value;
      if(path)path.slice(0,-1).reduce((v,k)=>v[k],copy)[path.at(-1)]=value;
      const key=encode(copy);
      if(key.length+label.length+5>4608||known.has(key))return;
      known.add(key);
      pool.push([label,key]);
      buckets.set(kind,pool);
    }
    // Use paths of own JSON properties only. Numeric array offsets are
    // interchangeable within a list, but named properties are not.
    const queue=args.map((v,i)=>[v,[i],[i]]), lists=[], leaves=[];
    for(let i=0;i<queue.length && i<96;i++) {
      const [v,path,slot]=queue[i];
      if(!object(v)) {
        if(typeof v==='string'||typeof v==='number')leaves.push({v,path});
        continue;
      }
      if(path.length>=9)continue;
      const array=Array.isArray(v);
      for(const k of Object.keys(v).slice(0,8))
        queue.push([v[k],path.concat(k),slot.concat(array?null:k)]);
      if(!array)continue;
      const row=v.find(object);
      if(!row)continue;
      const keys=Object.keys(row);
      if(keys.length>12)continue;
      const shape=encode([slot,Array.isArray(row),keys.toSorted().map(k=>[k,Array.isArray(row[k])?'list':typeof row[k]])]);
      lists.push({path,v,row,keys,shape});
    }
    const shared=leaves.filter(a=>typeof a.v==='string' && leaves.some(b=>a.v===b.v && a.path[0]!==b.path[0]));
    const deepest=(a,b)=>b.path.length-a.path.length || b.path[0]-a.path[0];
    for(const {path,v} of [...shared.sort(deepest),...leaves.sort(deepest)])
      put('type','单元素数组与标量',path,[v]);
    // Rename every occurrence together, so that links survive a change
    // of spelling. A separate single-field change above breaks the link.
    if(shared.length) {
      const key=shared[0].v;
      const copy=structuredClone(args);
      for(const {v,path} of shared)if(v===key)
        path.slice(0,-1).reduce((a,k)=>a[k],copy)[path.at(-1)]=' '+key+' ';
      put('rename','关联值同步改名',null,copy);
      put('name','单侧改名',shared[0].path,' '+key+' ');
    }
    for(const {path,v,row,keys} of lists) {
      put('resume','插入中断再继续',path,[row,null,...v]);
      put('repeat','重放整个序列',path,[...v,...v]);
      put('order','交换相邻记录后重试',path,[...v.slice(0,2).reverse(),...v]);
      if(Array.isArray(row)&&row.length&&object(row[0])) {
        put('nested','组内中断后重试',path,[[row[0],null,...row],...v]);
        put('nested','拆分后重放',path,[[row[0]],row.slice(1),...v]);
      }
      const id=keys.find(k=>shared.some(a=>a.v===row[k]))??keys.find(k=>typeof row[k]==='string');
      const change=(base,k,value)=>{const copy=structuredClone(base);copy[k]=value;return copy;};
      for(const k of keys.filter(k=>Number.isSafeInteger(row[k])).slice(0,3)) {
        const positive=change(row,k,Math.max(1,row[k]));
        put('mask','相同记录正负抵消',path,[positive,change(row,k,-1)]);
        put('overwrite','重复记录改值再恢复',path,[row,change(row,k,0),row]);
        for(const cap of caps) {
          const base=structuredClone(row);
          for(const j of keys)if(j!==k&&typeof base[j]==='number')base[j]=0;
          const high=change(base,k,cap), unit=change(base,k,1);
          if(id!==undefined)put('distinct','不同记录合计越界',path,[high,change(unit,id,row[id]+'2')]);
          put('sum','相同记录合计越界',path,[high,unit]);
          put('edge','相同记录合计触边',path,[change(base,k,cap-1),unit]);
          put('over','单条记录越界',path,[change(base,k,cap+1)]);
        }
      }
    }
    return {lists:lists.slice(0,10),agent,put,link:shared[0]?.v};
  });
  // Same-author constructions get first claim on duplicates. Never
  // ascribe an ordinary edit or an existing input to another author.
  for(const cross of [false,true])for(const a of rows)for(const b of rows) {
    if(a===b || (a.agent!==b.agent)!==cross)continue;
    const source=cross?'跨席':'同席';
    for(const x of a.lists)for(const y of b.lists) {
      if(x.shape!==y.shape || encode(x.row)===encode(y.row))continue;
      if(a.link && b.link && a.link!==b.link) {
        const linked=JSON.parse(JSON.stringify(y.row,(_,v)=>v===b.link?a.link:v));
        if(encode(linked)!==encode(x.row)&&encode(linked)!==encode(y.row))
          a.put(source,source+'对齐关联值后接续',x.path,[x.row,linked,...x.v.slice(1)]);
      }
      a.put(source,source+'同形记录插入',x.path,[x.row,y.row,...x.v.slice(1)]);
      a.put(source,source+'同形记录替换',x.path,[y.row,...x.v.slice(1)]);
    }
  }
  // Rotate across both seeds and operators before exploring a second
  // variation of the same kind. Every roster has the same output budget.
  const result=[];
  const order=['mask','type','distinct','跨席','nested','sum','resume','同席','repeat','edge','rename','order','overwrite','over','name'];
  for(let i=0;i<12;i++)for(const kind of order)for(const buckets of groups) {
    const entry=buckets.get(kind)?.[i];
    if(entry)result.push([entry[0],JSON.parse(entry[1])]);
    if(result.length===120)return result;
  }
  return result;
}
