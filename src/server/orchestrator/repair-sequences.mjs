// No business rules or answers here. Exchange two whole steps at the same
// position. Both orders must be new, with the same prefix, suffix and context.
export function sequenceDeck(items) {
  const key=v=>JSON.stringify(v,(_,x)=>Object.is(x,-0)?JSON.rawJSON('-0'):x);
  const ids=new Set(items.map(r=>key(r.args)));
  const groups=new Map(), paired=[];
  const shape=v=>Array.isArray(v)?'list':v && typeof v==='object'?'record':'';
  const rows=items.slice(0,12);
  const owners=[...new Set(rows.map(x=>x.agent))];
  for(const agent of owners)groups.set(agent,[]);
  for(const mix of [false,true])for(let index=0;index<4;index++){
    for(const a of rows)for(const b of rows){
      if((a.agent!==b.agent)!==mix || a.args.length!==b.args.length)continue;
      const target=mix?paired:groups.get(a.agent);
      if(target.length>=72)continue;
      for(const [i,steps] of a.args.entries()){
        const other=b.args[i];
        if(!Array.isArray(steps)||!Array.isArray(other)||!steps.length||!other.length||
           steps.length>16 || other.length>16)continue;
        const j=index%steps.length, left=steps[j],right=other[(index+Number(a===b))%other.length];
        if(!shape(left)||shape(left)!==shape(right)||key(left)===key(right))continue;
        const make=(x,y)=>a.args.with(i,steps.toSpliced(j,1,x,y));
        const first=make(left,right),second=make(right,left);
        const ka=key(first),kb=key(second);
        if(ka.length+kb.length>1500||ids.has(ka)||ids.has(kb))continue;
        ids.add(ka);ids.add(kb);
        target.push([mix?'跨席顺序对照':'同席顺序对照',first,second,a.agent]);
        if(target.length===72)break;
      }
    }
  }
  return structuredClone([...groups.values()].flat().concat(paired));
}

// A change of order must affect the reference's actual output. Never use
// the implementation to decide which checks are worth keeping.
export function chooseSequences(deck,judge,same) {
  const counts=new Map(),picks=[];
  let bytes=0;
  for(const [i,[why,a,b,owner]] of deck.entries()){
    const cross=why.startsWith('跨席');
    const group=cross?null:owner;
    const n=counts.get(group)||0;
    if(n>=(cross?10:5))continue;
    const size=Buffer.byteLength(JSON.stringify(deck[i]));
    if(bytes+size>10500)continue;
    let x,y;
    try{
      x=structuredClone(judge(...structuredClone(a)));
      y=judge(...structuredClone(b));
      if(x==null||y==null||same(x,y)||JSON.stringify([x,y]).length>8000)continue;
    }catch{continue;}
    counts.set(group,n+1);
    picks.push(i);
    bytes+=size;
  }
  return picks;
}

