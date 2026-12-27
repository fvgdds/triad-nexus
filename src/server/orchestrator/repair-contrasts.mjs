// Self-contained for replay inside the delivered tests. Only seed inputs
// participate. Reserve every solo construction before awarding pair credit.
export function contrastPool(items) {
  const key=v=>JSON.stringify(v,(_,x)=>Object.is(x,-0)?JSON.rawJSON('-0'):
    x && typeof x==='object' && !Array.isArray(x)
      ?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
  const seen=new Set(items.map(r=>key(r.args)));
  const bytes=new TextEncoder(), groups=new Map(), decks=[new Map(),new Map()];
  const kind=x=>Array.isArray(x)?'list':x===null?'null':typeof x;
  for(const {agent,args} of items){
    if(!Array.isArray(args)||args.length>8||key(args).length>3072)continue;
    if(!groups.has(agent))groups.set(agent,[]);
    const group=groups.get(agent);
    if(group.length>=8)continue;
    const rows=[], counts=new Map();
    const visit=(x,path)=>{
      if(typeof x==='string')counts.set(x,(counts.get(x)||0)+1);
      if(!x||typeof x!=='object')return;
      if(path.length && path.length<=3 && Array.isArray(x) && x.length<=16){
        for(const row of x.slice(0,3)){
          if(!row||typeof row!=='object'||rows.length>=10)continue;
          const fields=Object.keys(row).sort();
          if(!fields.length||fields.length>12)continue;
          const shape=key([path,kind(row),fields.map(k=>[k,kind(row[k])])]);
          rows.push({row,fields,path,shape,list:x});
        }
      }
      if(path.length<6)for(const [k,v] of Object.entries(x))visit(v,[...path,k]);
    };
    visit(args,[]);
    group.push({args,rows,counts,agent});
  }
  const seeds=[...groups.values()].flat();
  const change=(row,k,v)=>{const copy=structuredClone(row);copy[k]=v;return copy;};
  for(const cross of [false,true])for(const a of seeds)for(const b of seeds){
    if((a.agent!==b.agent)!==cross || a.args.length!==b.args.length)continue;
    for(const {row,fields,path,shape,list} of a.rows){
      const send=(why,list)=>{
        const args=structuredClone(a.args);
        path.slice(0,-1).reduce((v,k)=>v[k],args)[path.at(-1)]=list;
        const id=key(args);
        if(seen.has(id)||id.length>3072||bytes.encode(id).length>3000)return;
        seen.add(id);
        const deck=decks[+cross];
        if(!deck.has(why))deck.set(why,[]);
        const cards=deck.get(why);
        if(cards.length<64)cards.push([(cross?'跨席':'')+why,args]);
      };
      const nums=fields.filter(k=>Number.isSafeInteger(row[k]));
      const unique=fields.filter(k=>typeof row[k]==='string'&&row[k]&&a.counts.get(row[k])===1);
      for(const mate of b.rows){
        if(shape!==mate.shape)continue;
        const donor=mate.row;
        // Preserve the recipient's references and constraints, borrow a
        // distinct identifier. Reverse the order so ties cannot hide a sort.
        const id=unique.find(k=>donor[k]!==row[k] && donor[k] && b.counts.get(donor[k])===1 && !a.counts.has(donor[k]));
        if(id!==undefined || (row===donor && unique.length)){
          const k=id??unique[0], second=change(row,k,id===undefined?row[k]+'~':donor[k]);
          send('同条件逆序',row[k]<second[k]?[second,row]:[row,second]);
          send('同条件正序',row[k]<second[k]?[row,second]:[second,row]);
          for(const col of fields)if(Array.isArray(row[col])&&row[col].length>1){
            send('宽窄选择',[row,change(second,col,[row[col][0]])]);
            send('交错选择',[change(second,col,row[col].toReversed()),row]);
          }
        }
        // Transfer a span, not an absolute endpoint. The payload stays
        // equal across the joint so an unmerged boundary is observable.
        // A wide record with an apparent unique key is a poor interval
        // candidate: repeating that key would also break uniqueness.
        if(unique.length && nums.length>3)continue;
        for(let i=1;i<nums.length;i++){
          const lo=nums[i-1], hi=nums[i], span=donor[hi]-donor[lo];
          if(row[hi]<=row[lo] || span<=0 || !Number.isSafeInteger(span+row[hi]))continue;
          const tail=change(change(row,lo,row[hi]),hi,row[hi]+span);
          const index=list.indexOf(row);
          send('等值相接',list.toSpliced(index,1,row,tail));
          send('逆序相接',list.toSpliced(index,1,tail,row));
          if(span>1)send('等值交叠',list.toSpliced(index,1,row,change(tail,lo,row[hi]-1)));
        }
      }
    }
  }
  // Share the bound equally among operations, even for many near-duplicates.
  const queues=decks.reverse().flatMap(deck=>[...deck.values()]);
  const result=[];
  for(let i=0;i<64;i++)for(const queue of queues){
    if(queue[i])result.push([queue[i][0],structuredClone(queue[i][1])]);
    if(result.length===64)return result;
  }
  return result;
}
