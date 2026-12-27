import {createHash} from 'node:crypto';
import {parseProbes} from './node-probes.mjs';

const digest=text=>createHash('sha256').update(text).digest('hex');
// A small, isolated recovery for malformed probe JSON. Never touch code,
// values, strings, quotes or numeric tokens. Only one structural edit allowed.
// Ambiguous repairs must not proceed, even if one agrees with the candidate.
export function repairFormat(raw,spec) {
  if(!spec?.helperFile || !spec.differential || typeof raw!=='string' || raw.length>120000 ||
    (raw.match(/<\/?TRIAD_PROBES>/g)||[]).length!==2)return;
  const body=/<TRIAD_PROBES>([\s\S]*?)<\/TRIAD_PROBES>/.exec(raw)?.[1];
  if(!body || body.length>8192)return;
  try { JSON.parse(body);return; }catch{}
  const atom=/"(?:\\.|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[,\[\]{}:]|\s+/gy;
  const parts=[];
  let pos=0;
  while(pos<body.length){
    const item=atom.exec(body);
    if(!item || parts.length>=480)return;
    pos=atom.lastIndex;
    if(!/^\s/.test(item[0]))parts.push(item[0]);
  }
  const punct=',[]{}:';
  const literalCount=parts.filter(p=>!punct.includes(p)).length;
  // Discard edits that cannot balance the number of opening and closing
  // tokens. A replacement can also repair a single mistaken delimiter.
  const balance=items=>items.reduce((n,p)=>n+(p==='['?1:p===']'?-1:p==='{'?5:p==='}'?-5:0),0);
  const delta=balance(parts);
  let found;
  for(let i=0;i<=parts.length;i++) {
    for(const remove of [0,1]){
      if(remove && !punct.includes(parts[i]))continue;
      for(const add of ['',...punct]){
        if(!remove && !add || delta-balance(remove?[parts[i]]:[])+balance([add]))continue;
        const edited=parts.toSpliced(i,remove,add).join(' ');
        let probes;
        try {
          probes=parseProbes('<TRIAD_PROBES>'+edited+'</TRIAD_PROBES>');
        }catch{continue;}
        if(probes.some(p=>p.fn!==spec.fn || p.args.length!==spec.arity))continue;
        const key=JSON.stringify(probes,(_,v)=>Object.is(v,-0)?JSON.rawJSON('-0'):v);
        // Duplicate keys would silently drop data in JSON.parse.
        if([...key.matchAll(new RegExp(atom.source,'g'))].filter(m=>!punct.includes(m[0])).length!==literalCount)continue;
        if(found && key!==found.key)return;
        found={key,probes};
      }
    }
  }
  if(found)return {probes:found.probes,audit:{original:digest(body),normalized:digest(found.key)}};
}


// Only an explicit array-of-arrays-of-strings contract authorizes this
// correction. Never flatten inner arrays, change strings or read answers.
export function checkChunkProbes(probes,spec) {
  if(!spec.chunkArrays || !spec.matrix || spec.arity!==1 || !probes.length)return;
  const valid=v=>Array.isArray(v) && v.every(a=>Array.isArray(a)&&a.every(s=>typeof s==='string'));
  const indices=[];
  const clean=probes.map((p,i)=>{
    if(p.args.length!==1)throw Error('连接历史参数数量不符');
    const [v]=p.args;
    if(valid(v))return p; // Includes [] and [[]], both valid and distinct.
    if(!Array.isArray(v)||v.length!==1||!valid(v[0]))
      throw Error('连接历史必须是字符串二维数组，禁止猜测连接边界');
    indices.push(i);
    return {...p,args:[v[0]]};
  });
  const hash=rows=>digest(JSON.stringify(rows,(_,v)=>Object.is(v,-0)?JSON.rawJSON('-0'):v));
  if(indices.length)return {probes:clean,audit:{kind:'extra-envelope',indices,original:hash(probes),normalized:hash(clean)}};
}
