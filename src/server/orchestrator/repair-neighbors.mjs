// Keep correlated data intact while exploring alternatives to an authored
// scenario. These functions are also copied verbatim into isolated tests.
// No schema-specific keys, output values or business rules are assumed.
export function interactionPool(items) {
  const encode=v=>JSON.stringify(v,(_,x)=>Object.is(x,-0)?JSON.rawJSON('-0'):x);
  const seen=new Set(items.map(r=>encode(r.args)));
  const decks=[];
  for(const {args} of items.slice(0,12)) {
    const cards=[];
    const emit=(why,i,list)=>{
      if(cards.length>=128)return;
      const id=encode(args.with(i,list));
      if(id.length>4608 || seen.has(id))return;
      seen.add(id);
      cards.push([why,JSON.parse(id)]);
    };
    decks.push(cards);
    for(const [i,list] of args.entries()) {
      if(!Array.isArray(list)||!list.length||list.length>16)continue;
      const emitList=(why,rows)=>emit(why,i,rows);
      const change=(row,k,v)=>{const copy=structuredClone(row);copy[k]=v;return copy;};
      // Keep the whole other argument, including every foreign key.
      emitList('反向竞争',list.toReversed());
      for(const [j,row] of list.slice(0,5).entries()){
        if(!row || typeof row!=='object')continue;
        const keys=Object.keys(row).slice(0,12);
        const numbers=keys.filter(k=>Number.isSafeInteger(row[k]));
        const next=(k,v)=>list.with(j,change(row,k,v));
        const alone=[row];
        emitList('单条回放',alone);
        emitList('撤去一项',list.toSpliced(j,1));
        for(const k of keys) {
          const v=row[k];
          if(Array.isArray(v) && v.length>1) {
            emitList('反向偏好',next(k,v.toReversed()));
            for(const one of v.slice(0,3))emitList('收窄选择',next(k,[one]));
          }
        }
        for(let p=1;p<numbers.length;p++){
          const a=numbers[p-1], b=numbers[p];
          if(row[b]-row[a]<2 || row[b]-row[a]>10000)continue;
          const mid=row[a]+Math.floor((row[b]-row[a])/2);
          for(const gap of [0,1,2]) {
            if(mid+gap>=row[b])continue;
            emitList('同一记录拆分与留空',list.toSpliced(j,1,change(row,b,mid),change(row,a,mid+gap)));
          }
        }
        // Preserve every string identifier while tying the numeric fields
        // of two competing records, then reverse the tie.
        for(const [l,other] of list.slice(0,4).entries()) {
          if(l===j || !other || typeof other!=='object' || !numbers.length ||
             !numbers.every(k=>Object.hasOwn(other,k)&&Number.isSafeInteger(other[k])))continue;
          const tied=structuredClone(other);
          for(const k of numbers)tied[k]=row[k];
          emitList('同条件竞争',[row,tied]);
          emitList('同条件倒序',[tied,row]);
        }
        for(const delta of [-1,1,-2,2])for(const k of numbers) {
          const v=row[k]+delta;
          if(Number.isSafeInteger(v))emitList('相邻条件',next(k,v));
        }
      }
    }
  }
  const out=[];
  for(let i=0;i<128;i++)for(const cards of decks) {
    if(cards[i])out.push(cards[i]);
    if(out.length===480)return out;
  }
  return out;
}

// The selector runs only against the testing author's independent function.
// It sees neither candidate results nor the external grader. Select diverse
// answer shapes first, then distinctive values in the same shape.
export function chooseNeighbors(pool,judge) {
  const rough=v=>Array.isArray(v)?v.slice(0,8).map(rough):
    v && typeof v==='object'?Object.fromEntries(Object.entries(v).slice(0,12).map(([k,x])=>[k,rough(x)])):
    v===null?null:typeof v==='number'?Math.sign(v):typeof v==='string'?'s':v;
  const shapes=new Set(), outputs=new Set(), first=[],rest=[];
  for(const [i,[label,args]] of pool.entries()){
    let value;
    try {value=judge(...structuredClone(args));}catch{continue;}
    if(value==null)continue;
    const key=JSON.stringify(value);
    if(!key || key.length>12000 || outputs.has(key))continue;
    const form=label+' '+JSON.stringify(rough(value));
    (shapes.has(form)?rest:first).push(i);
    shapes.add(form);outputs.add(key);
    if(first.length===48)break;
  }
  return first.concat(rest).slice(0,48);
}

