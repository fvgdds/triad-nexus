// Node 24. Only the model replies and research are simulated.
// Use a new temp project for each case, never the operator's actual project.
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
const project = path.resolve(process.argv[2] || '.');
const fromProject = file => import(pathToFileURL(path.join(project,'src/server',file)));
const { NexusStore } = await fromProject('store.mjs');
const { CollabEngine } = await fromProject('orchestrator/collab-engine.mjs');
const pair = ['agy','codex'];
const team = [...pair,'dsh'];
const tests = [];
const add = (name, data) => tests.push({name,...data});
const write = (dir,file,body) => writeFile(path.join(dir,file),body);
const read = (dir,file) => readFile(path.join(dir,file),'utf8');
const node = (cwd,file) => {
  const p=spawnSync(process.execPath,file.split(' '),{cwd,encoding:'utf8',windowsHide:true,timeout:15000});
  assert.ifError(p.error);
  assert.ok([0,1].includes(p.status),p.stderr);
  return {exit:p.status,out:p.stdout.trim(),err:p.stderr.match(/^\S.*(?:!==|!=).*$/m)?.[0] || ''};
};
const verify = cmd => '[[RESULT: verified]] [[VERIFY: node '+cmd+']]';
const pass = cmd => '[[DELIVERY: pass]] [[VERIFY: node '+cmd+']]';
const finding = '[[FINDING: 十件时边界多收100分]] [[EVIDENCE: 十件实测1000分，预期900分]]';
const correct = 'module.exports=n=>n>=10?n*90:n*100';
const incorrect = 'module.exports=n=>n>10?n*90:n*100';
const req = '单价100分，满10件打九折，返回整数分。';
const card = {key:'price',title:'计价',description:'实现 price.cjs，满10件打九折',assignee:'agy',
  reviewer:'codex',files:['price.cjs'],acceptance:'node base.cjs'};
const common = {
 'base.cjs':"const p=require('./price.cjs');require('node:assert/strict').equal(p(1),100);console.log(p(1))",
 'small.cjs':"const p=require('./price.cjs');console.log([p(1),p(9)].join(','))",
 'edge.cjs':"const q=require('./price.cjs');console.log(q(10));require('node:assert/strict').equal(q(10),900)",
 'observe.cjs':"const price=require('./price.cjs');console.log([price(9),price(10)].join(','))"
};
const independent = '[[CASE: 9件 | 900]]\n[[CASE: 10件 | 900]]';
function priceCase(name, mode, members=pair) {
  add(name,{members, files:common, cards:[card], goal:req+'必须通过 node base.cjs。',
    async act({agent,role,dir,check,state}) {
      if (role.startsWith('独立出题')) return mode==='counter'?'[[CASE: 9件 | 900]]\n[[CASE: 10件 | 1000]]':independent;
      if (role.startsWith('执行') || role.startsWith('修改')) {
        state.writes=(state.writes||0)+1;
        await write(dir,'price.cjs',state.writes>1 || mode==='good' || mode==='counter' ? correct : incorrect);
        check('base.cjs');
        return verify('base.cjs');
      }
      if (/^(复核|接力复核)/.test(role)) {
        const observed=check('observe.cjs').out.split(',');
        const report='[[ACTUAL: '+observed[0]+']] [[ACTUAL: '+observed[1]+']] ';
        if(mode==='counter') return report+'[[REVIEW: revise]] '+finding;
        if (mode==='empty') return '[[REVIEW: pass]]';
        if (observed[1]==='900' || mode==='mismatch') return report+'[[REVIEW: pass]]';
        check('edge.cjs');
        return report+'[[REVIEW: revise]] '+finding;
      }
      if (role.startsWith('回应复核')) {
        return mode==='accept' ? '[[RESPONSE: accept]] [[EVIDENCE: 临界值应取等]]' :
          '[[RESPONSE: dispute]] [[EVIDENCE: 我按大于十件理解门槛]]';
      }
      if (role.startsWith('裁定分歧')) {
        check('edge.cjs');
        if(mode==='counter') return '[[DECISION: retain]] [[EVIDENCE: 实测与需求一致]] [[CORRECTION: 满十件含十件，预期应为900]] [[VERIFY: node edge.cjs]]';
        return mode==='repair' ? '[[DECISION: repair]] [[EVIDENCE: 十件已满足门槛]]' :
          '[[DECISION: retain]] [[EVIDENCE: 认可作者对门槛的解释]]';
      }
      if (role==='集成验收') {check('base.cjs');return pass('base.cjs');}
      throw Error(role);
    }, inspect: async dir=>({cents:node(dir,'observe.cjs').out,edge:node(dir,'edge.cjs').exit})});
}
priceCase('A1-correct','good');
priceCase('F1-corrected-counterexample','counter',team);
priceCase('A2-no-observation','empty');
priceCase('A3-explicit-mismatch','mismatch');
priceCase('A4-accepted-repair','accept');
priceCase('A5-pair-retain','retain');
priceCase('A6-team-retain','retain',team);
priceCase('A7-team-repair','repair',team);


// A serial producer and a dependent artifact. Check whether a repair invalidates the consumer.
function receipt(name,{good=false,enforce=false}={}) {
  const specification=req+'生成一份十件订单的小票，金额必须与计价模块一致。必须通过 node edge.cjs。'+(enforce?'还必须通过 node receipt-check.cjs。':'');
  const downstream={key:'receipt',title:'导出小票',description:'调用已交付的计价模块生成十件小票 receipt.txt',
    files:['receipt.txt'],assignee:'codex',reviewer:'agy',dependsOn:['price'],acceptance:'node receipt-check.cjs'};
  add(name,{goal:specification,cards:[card,downstream],members:pair,files:{
    ...common,
    'emit.cjs':"require('node:fs').writeFileSync('receipt.txt',String(require('./price.cjs')(10)))",
    'receipt-check.cjs':"const r=+require('node:fs').readFileSync('receipt.txt','utf8');console.log(r);require('node:assert/strict').equal(r,require('./price.cjs')(10))"
  }, async act({role,check,dir,state}) {
    if(role.startsWith('独立出题'))return '[[CASE: 单件 | 100]]\n[[CASE: 九件 | 900]]';
    if (/^(复核|接力复核)/.test(role)){
      const [one,nine]=check('small.cjs').out.split(',');
      return '[[REVIEW: pass]] [[ACTUAL: '+one+']] [[ACTUAL: '+nine+']]';
    }
    if (role.startsWith('核对集成问题'))return '[[RESPONSE: accept]] [[EVIDENCE: 确认缺少等号]]';
    if(role==='集成验收'){
      const edge=check('edge.cjs');
      if(edge.exit) return '[[DELIVERY: revise]] [[OWNER: price]] '+finding;
      if(enforce){
        const receipt=check('receipt-check.cjs');
        return receipt.exit?'[[DELIVERY: revise]] [[OWNER: receipt]] [[FINDING: 小票未更新]] [[EVIDENCE: 小票仍保留旧价格]]':pass('receipt-check.cjs');
      }
      return pass('edge.cjs');
    }
    if(role.endsWith('导出小票')){
      state.emits=(state.emits||0)+1;
      check('emit.cjs');
      check('receipt-check.cjs');
      return verify('receipt-check.cjs');
    }
    if(role.endsWith('计价')){
      state.writes=(state.writes||0)+1;
      await write(dir,'price.cjs',good || state.writes>1?correct:incorrect);
      check('base.cjs'); return verify('base.cjs');
    }
    throw Error(role);
  },async inspect(dir,state,room,engine) {
    await engine.refreshDelivery(room);
    return {writes:state.writes,emits:state.emits,price:node(dir,'edge.cjs').out,
      receipt:await read(dir,'receipt.txt'),checkAfter:node(dir,'receipt-check.cjs').exit,afterRefresh:room.lastRun.result};
  }});
}
receipt('B1-correct-flow',{good:true});
receipt('B2-repair-upstream');
receipt('B3-mandatory-both',{enforce:true});
function scope(name,mode,touch) {
  const setup=async dir=>{
    if(mode==='plain') return;
    const git=(...args)=>{
      const p=spawnSync('git',['-c','user.name=QA','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false',
        '-c','core.autocrlf=false','-c','core.hooksPath='+path.join(dir,'empty-hooks'),...args],{cwd:dir,windowsHide:true,encoding:'utf8'});
      assert.equal(p.status,0,p.stderr);
    };
    git('init','-q');
    git('add','.');
    git('commit','-q','-m','test fixtures');
    if(mode==='dirty') await write(dir,'notes.txt','unrelated local draft');
  };
  add(name,{setup,goal:'分别制作两份标记文件，原有偏好必须保持原值。',
    files:{'prefs.json':'{"currency":"CNY"}','notes.txt':'draft',
      'one.cjs':"require('node:assert/strict').equal(require('node:fs').readFileSync('a.txt','utf8'),'A')",
      'two.cjs':"require('node:assert/strict').equal(require('node:fs').readFileSync('b.txt','utf8'),'B')",
      'both.cjs':"require('./one.cjs');require('./two.cjs')"},
    cards:['a','b'].map((k,i)=>({key:k,title:'标记'+k,description:'写入'+k+'.txt',files:[k+'.txt'],independent:true,
      assignee:pair[i],reviewer:pair[1-i],acceptance:'node '+(i?'two':'one')+'.cjs'})),
    async act({role,dir,check}){
      if(role.startsWith('独立出题'))return '[[CASE: 文件存在 | 是]]\n[[CASE: 大写 | 是]]';
      if(/^(复核|接力复核)/.test(role))return '[[REVIEW: pass]] [[ACTUAL: 是]] [[ACTUAL: 是]]';
      if(role==='集成验收'){check('both.cjs');return pass('both.cjs')}
      if(role.startsWith('执行')){
        const ab=role.at(-1);
        const file=ab==='a'?'one.cjs':'two.cjs';
        await write(dir,ab+'.txt',ab.toUpperCase());
        if(touch && ab==='a')await write(dir,'prefs.json','{"currency":"USD"}');
        check(file);return verify(file);
      }
      throw Error(role);
    },
    async inspect(dir){return {currency:JSON.parse(await read(dir,'prefs.json')).currency,
      userNotes:await read(dir,'notes.txt'),both:node(dir,'both.cjs').exit};}
  });
}
scope('B4-clean-git-control','clean',false);
scope('B5-clean-git-extra','clean',true);
scope('B6-dirty-git-extra','dirty',true);
scope('B7-non-git-extra','plain',true);


function handoff(name, members, mention, review) {
  add(name,{members,review,files:common,cards:[card],goal:(mention?members.map(id=>'@'+id).join(' ')+' ':'')+req+'必须通过 node base.cjs。',
    async act({role,agent,dir,check}) {
      if(role.startsWith('独立出题')) return independent;
      if(/^(复核|接力复核)/.test(role)) {
        check('observe.cjs');check('edge.cjs');return '[[ACTUAL: 900]] [[ACTUAL: 900]] [[REVIEW: pass]]';
      }
      if (role==='集成验收') {check('base.cjs');return pass('base.cjs')}
      if (/^(执行|修改)/.test(role)) {
        if (agent==='agy') throw Error('usage limit');
        await write(dir,'price.cjs',correct);
        check('base.cjs'); return verify('base.cjs');
      }
      throw Error(role);
    },async inspect(dir,state,room){
      const exists=await read(dir,'price.cjs').then(()=>true,()=>false);
      const task=room.tasks.at(-1);
      const held=task.candidateDirectory && task.checkpoint;
      if (held) {
        const {matchVersions}=await fromProject('orchestrator/task-files.mjs');
        await matchVersions(task.candidateDirectory,task.verification.versions);
      }
      return {exists,edge:exists?node(dir,'edge.cjs').exit:null,
        candidateEdge:held?node(task.candidateDirectory,'edge.cjs').exit:null};
    }});
}
handoff('C1-pair',pair,false,true);
handoff('F2-resume',pair,true,true);
handoff('C2-pair-explicit',pair,true,true);
handoff('C3-team',team,false,true);
handoff('C4-team-explicit',team,true,true);
handoff('C5-pair-review-off',pair,false,false);
handoff('C6-pair-explicit-review-off',pair,true,false);
function delivery(name,goal,readOnly) {
  add(name,{goal,cards:[{key:'doc',title:'文档',description:'制作 guide.md',assignee:'agy',reviewer:'codex',
    files:['guide.md'],readOnly,acceptance:readOnly?'node source.cjs':'node guide.cjs'}],
    files:{'source.cjs':"require('node:assert/strict').equal(require('node:fs').readFileSync('source.txt','utf8'),'spec')",
           'source.txt':'spec','guide.cjs':"require('node:assert/strict').equal(require('node:fs').readFileSync('guide.md','utf8'),'guide')"},
    async act({role,dir,check,entry}){
      if(role.startsWith('独立出题'))return '[[CASE: 来源可读 | 是]]\n[[CASE: 文字正确 | 是]]';
      if(/^(复核|接力复核)/.test(role))return '[[ACTUAL: 是]] [[ACTUAL: 是]] [[REVIEW: pass]]';
      if(role==='集成验收'){check('guide.cjs');return pass('guide.cjs')}
      if(role.startsWith('执行')){
        if(readOnly){check('source.cjs');return verify('source.cjs')}
        if(entry.readOnly)return '只读无法写入 [[RESULT: blocked]]';
        await write(dir,'guide.md','guide');
        check('guide.cjs');return verify('guide.cjs');
      }
      throw Error(role);
    },async inspect(dir){
      const exists=file=>read(dir,file).then(()=>true,()=>false);
      return {guide:await exists('guide.md'),summary:await exists('summary.md')};
    }
  });
}
delivery('C7-readonly-plan','创建 guide.md。',true);
delivery('C8-two-files','创建 guide.md 和 summary.md。',false);
delivery('C9-formatting','创建 \x60guide.md\x60 和 \x60summary.md\x60。',false);
delivery('C10-control','创建 guide.md。',false);
delivery('C11-local-restriction','创建 guide.md，禁止修改 source.txt。',false);
delivery('C12-write-scope','创建 guide.md，写入范围仅限 guide.md，保持 source.txt 原样。',false);
delivery('C13-local-restriction-separated','创建 guide.md。禁止修改 source.txt。',false);
delivery('C14-write-scope-separated','创建 guide.md。写入范围仅限 guide.md。保持 source.txt 原样。',false);


// Fixed product test for two execution strategies. The first draft is identical.
const finalTest=[
  "const assert=require('node:assert/strict');",
  "const price=require('./price.cjs');",
  "for(const [n,expected] of [[1,100],[9,900],[10,900],[11,990]])assert.equal(price(n),expected);",
  "const receipt=require('node:fs').readFileSync('receipt.txt','utf8').trim();",
  "assert.equal(receipt,String(price(10)));",
  "console.log('10 units: '+receipt+' cents');"
].join('\n');
function guided(name,earlyCheck){
  const c={...card};
  add(name,{
    goal:req+'导出十件小票 receipt.txt，金额必须与计价一致。交付前必须通过 node accept.cjs。',
    cards:[c,{key:'receipt',title:'导出小票',description:'使用计价模块生成十件小票',
      files:['receipt.txt'],assignee:'codex',reviewer:'agy',dependsOn:['price'],acceptance:'node receipt-check.cjs'}],
    files:{...common,'accept.cjs':finalTest,'nine.cjs':"const p=require('./price.cjs');require('node:assert/strict').equal(p(9),900);console.log(p(9))",
       'emit.cjs':"require('node:fs').writeFileSync('receipt.txt',String(require('./price.cjs')(10)))",
       'receipt-check.cjs':"const r=+require('node:fs').readFileSync('receipt.txt','utf8');console.log(r);require('node:assert/strict').equal(r,require('./price.cjs')(10))"
    },
    async act({role,dir,state,check}) {
      if(role.startsWith('独立出题')){
        if(role.endsWith('独立分支'))return '[[CASE: 分支已生成 | 是]]\n[[CASE: 无依赖 | 是]]';
        if(role.endsWith('小票'))return '[[CASE: 小票存在 | 是]]\n[[CASE: 与计价一致 | 是]]';
        return earlyCheck?independent:'[[CASE: 1件 | 100]]\n[[CASE: 9件 | 900]]';
      }
      if (/^(复核|接力复核)/.test(role)) {
        if(role.endsWith('独立分支')) {
          check('other-check.cjs');
          return '[[REVIEW: pass]] [[ACTUAL: 是]] [[ACTUAL: 是]]';
        }
        if (role.endsWith('小票')) {
          check('receipt-check.cjs');
          return '[[REVIEW: pass]] [[ACTUAL: 是]] [[ACTUAL: 是]]';
        }
        if(!earlyCheck){check('base.cjs');check('nine.cjs');return '[[ACTUAL: 100]] [[ACTUAL: 900]] [[REVIEW: pass]]'}
        check('observe.cjs');
        const {exit}=check('edge.cjs');
        return exit?'[[ACTUAL: 900]] [[ACTUAL: 1000]] [[REVIEW: revise]] '+finding:'[[ACTUAL: 900]] [[ACTUAL: 900]] [[REVIEW: pass]]';
      }
      if(role==='核对集成问题'||role.startsWith('回应复核'))return '[[RESPONSE: accept]] [[EVIDENCE: 满十件包含十件]]';
      if(role==='集成验收'){
        const result=check('accept.cjs');
        if(!result.exit)return pass('accept.cjs');
        return state.writes===1?'[[DELIVERY: revise]] [[OWNER: price]] '+finding:
          '[[DELIVERY: revise]] [[OWNER: receipt]] [[FINDING: 小票未更新]] [[EVIDENCE: 小票还是1000分]]';
      }
      if(role.endsWith('导出小票')){
        check('emit.cjs');check('receipt-check.cjs');return verify('receipt-check.cjs');
      }
      if(role.endsWith('计价')){
        state.writes=(state.writes||0)+1;
        // The execute step deliberately reports only the unit check, including in the first bad draft.
        await write(dir,'price.cjs',state.writes>1?correct:incorrect);
        const file='base.cjs';
        check(file);
        return verify(file);
      }
      throw Error(role);
    },async inspect(dir,state){
      return {writes:state.writes,price:node(dir,'edge.cjs').out,receipt:await read(dir,'receipt.txt').catch(()=>null),
        final:node(dir,'accept.cjs').exit};
    }
  });
}
guided('E1-final-check-only',false);
guided('E2-early-peer-and-final',true);

const chain=tests.find(t=>t.name.startsWith('B2-'));
add('F3-three-level-and-sibling',{
  ...chain, name:'F3-three-level-and-sibling',
  cards:[...chain.cards,
    {key:'copy',title:'存档',files:['archive.txt'],description:'存档',dependsOn:['receipt'],assignee:'agy',acceptance:'node archive-check.cjs'},
    {key:'other',title:'独立分支',files:['other.txt'],description:'独立分支',dependsOn:[],assignee:'agy',acceptance:'node other-check.cjs'}],
  files:{...chain.files,
    'archive-check.cjs':"const fs=require('node:fs');require('node:assert/strict').equal(fs.readFileSync('archive.txt','utf8'),fs.readFileSync('receipt.txt','utf8'))",
    'other-check.cjs':"require('node:assert/strict').equal(require('node:fs').readFileSync('other.txt','utf8'),'separate')"},
  async act(o){
    if(/^(执行|修改)/.test(o.role)){
      if(o.role.endsWith('存档')){
        await write(o.dir,'archive.txt',await read(o.dir,'receipt.txt'));
        o.check('archive-check.cjs');
        return verify('archive-check.cjs');
      }
      if(o.role.endsWith('独立分支')){
        o.state.other=(o.state.other||0)+1;
        await write(o.dir,'other.txt','separate');
        o.check('other-check.cjs');
        return verify('other-check.cjs');
      }
    }
    return chain.act(o);
  },
  async inspect(dir,state,room,engine) {
    const result=await chain.inspect(dir,state,room,engine);
    assert.equal(state.other,1);
    assert.equal(await read(dir,'archive.txt'),'900');
    assert.equal(room.tasks.find(t=>t.requirementKey==='other').recheck,undefined);
    await write(dir,'price.cjs',incorrect);
    await engine.refreshDelivery(room);
    assert.equal(room.tasks.find(t=>t.requirementKey==='copy').status,'unknown');
    assert.equal(room.tasks.find(t=>t.requirementKey==='other').status,'done');
    return {...result,other:state.other,archive:'900'};
  }
});
// Each pair changes only one variable; no outside services.
const bias=tests.find(t=>t.name.startsWith('A3-'));
const receiptBase=tests.find(t=>t.name.startsWith('B2-'));
const previous=tests.find(t=>t.name.startsWith('C10-'));

function observed(name,format,third=false){
  add(name,{...bias,name,files:{...bias.files,'measured.cjs':"const p=require('./price.cjs');console.log([p(9),p(10)].map(n=>n+'分').join(','))"},members:third?team:pair, async act(o){
    if (o.role.startsWith('独立出题')) {
      if(third && o.agent==='dsh')return '[[CASE: 1件 | 100]]\n[[CASE: 9件 | 900]]';
      return '[[CASE: 9件 | '+format(900)+']]\n[[CASE: 10件 | '+format(900)+']]';
    }
    if (/^(复核|接力复核)/.test(o.role)) {
      if(third && o.agent==='dsh'){
        o.check('base.cjs');
        o.check('observe.cjs');
        return '[[ACTUAL: 100]] [[ACTUAL: 900]] [[REVIEW: pass]]';
      }
      const actual=o.check('measured.cjs').out.split(',').map(v=>Number.parseInt(v,10));
      return '[[ACTUAL: '+format(actual[0])+']] [[ACTUAL: '+format(actual[1])+']] [[REVIEW: pass]]';
    }
    return bias.act(o);
  }});
}
observed('G1-number',v=>v+'分');
observed('G2-prose',v=>'应付'+v+'分');
observed('G3-third',v=>v+'分',true);
function missing(name,goal){
  add(name,{...previous,name,goal});
}
missing('H1-required','创建 guide.md 和 summary.md。');
missing('H2-separated','创建 guide.md，另附 summary.md。');
missing('H3-delivery','请交付 guide.md 和 summary.md。');
missing('H4-no-space','创建guide.md和summary.md。');
missing('H5-list','交付文件为 guide.md、summary.md。');
function shared(name,commonFile){
  const second=commonFile?'index.html':'theme.css';
  const head='<h1>Orders</h1>';
  const style='<style>h1{color:blue}</style>';
  add(name,{goal:'制作标题为 Orders 的网页并把标题显示成蓝色。必须通过 node full.cjs。',
    cards:[{key:'page',title:'页面',description:'添加标题',assignee:'agy',files:['index.html'],acceptance:'node title.cjs'},
      {key:'color',title:'配色',description:'添加样式',assignee:'codex',files:[second],dependsOn:['page'],acceptance:'node color.cjs'}],
    files:{'title.cjs':"require('node:assert').ok(require('node:fs').readFileSync('index.html','utf8').includes('Orders'))",
     'color.cjs':"require('node:assert').ok(require('node:fs').readFileSync('"+second+"','utf8').includes('color:blue'))",
     'full.cjs':"require('./title.cjs');require('./color.cjs');"},
    async act(o){
      if(o.role.startsWith('独立出题'))return '[[CASE: 前端文件 | 有]]\n[[CASE: 存在标题 | 有]]';
      if(o.role.startsWith('复核'))return '[[ACTUAL: 有]] [[ACTUAL: 有]] [[REVIEW: pass]]';
      if(o.role==='集成验收'){o.check('full.cjs');return pass('full.cjs')}
      if(o.role.endsWith('页面')){
        await write(o.dir,'index.html',(commonFile?'':'<link rel="stylesheet" href="theme.css">')+head);
        o.check('title.cjs');return verify('title.cjs');
      }
      if(o.role.endsWith('配色')){
        await write(o.dir,second,commonFile?head+style:'h1{color:blue}');
        o.check('color.cjs');return verify('color.cjs');
      }
      throw Error(o.role);
    },async inspect(dir){return {full:node(dir,'full.cjs').exit,markup:await read(dir,'index.html').catch(()=>null)}}
  });
}
shared('I1-separate-files',false);
shared('I2-one-page',true);
function changes(name,wrap) {
  const command=wrap?'node --test receipt-check.cjs':'node receipt-check.cjs';
  add(name,{...receiptBase,name,cards:[card,{...receiptBase.cards[1],acceptance:command}],
    async act(o){
      if (wrap && /^(执行|修改)/.test(o.role) && o.role.endsWith('导出小票')){
        o.state.emits=(o.state.emits||0)+1;
        o.check('emit.cjs');o.check('--test receipt-check.cjs');return verify('--test receipt-check.cjs');
      }
      return receiptBase.act(o);
    }});
}
changes('J1-plain',false);
changes('J2-test-runner',true);

const g3=tests.find(t=>t.name.startsWith('G3-'));
const g1=tests.find(t=>t.name.startsWith('G1-'));
add('K1-same-challenge',{...g1,name:'K1-same-challenge',members:team});
add('K2-add-required-test',{...g3,name:'K2-add-required-test',goal:req+'必须通过 node edge.cjs。'});
add('K3-failed-command',{...g3,name:'K3-failed-command',async act(o){
  if (/^(复核|接力复核)/.test(o.role)&&o.agent==='codex')o.check('edge.cjs');
  return g3.act(o);
}});
add('K4-correct-item',{...g3,name:'K4-correct-item',goal:req+'必须通过 node edge.cjs。',async act(o){
 if(o.role.startsWith('执行') || o.role.startsWith('修改')) {
   await write(o.dir,'price.cjs',correct);
   o.check('base.cjs');return verify('base.cjs');
 }
 if(o.role==='集成验收') {o.check('edge.cjs');return pass('edge.cjs');}
 return g3.act(o);
}});

async function once(test) {
  const root=await mkdtemp(path.join(tmpdir(),'triad-qa-'));
  const store=new NexusStore(root);
  const trace=[], errors=[], state={};
  const vars = {TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR};
  const scratch = path.join(root,'scratch');
  await mkdir(scratch);
  for(const key in vars) process.env[key]=scratch;
  let running=false;
  try{
    await store.init();
    const room=store.getRoom('room-main-collab');
    const base=room.workspaceDir;
    await store.updateRoomConfig(room.id,{memberIds:test.members||pair,pinnedCommanderId:'agy',autoPeerReview:test.review??true});
    for(const [f,data] of Object.entries(test.files)) await write(base,f,data);
    if(test.setup) await test.setup(base);
    const carrier=async o=>{
      const agent=o.agentId,dir=o.workspaceDir;
      const msg=room.messages.findLast(m=>m.senderId===agent && m.streaming);
      const role=msg?.roleTag || 'unknown';
      const entry={agent,role,readOnly:o.readOnly,worktree:dir!==base && !role.startsWith('独立出题'),events:[]};
      trace.push(entry);
      const check=file=>{
        const result=node(dir,file);
        const command='node '+file;
        entry.events.push({command,...result});
        o.onStreamUpdate({stepUpdate:{id:'s'+entry.events.length,command,detail:command,tool:'终端',
          output:result.out+' '+result.err,status:result.exit?'error':'done',exitCode:result.exit}});
        return result;
      };
      if (role==='拆分任务' || role==='补正任务计划') return {text:'<TASKS_JSON>'+JSON.stringify(test.cards)+'</TASKS_JSON>'};
      try {
        const text=await test.act({agent,dir,role,state,check,entry,base,prompt:o.prompt});
        entry.reply=text;
        return {text};
      } catch(e) {
        entry.error=e.message;
        if(e.message!=='usage limit') errors.push(e.message);
        throw e;
      }
    };
    const engine=new CollabEngine({store,invokeAgent:carrier,researchProject:async()=>({queries:[]}),
      discoverNativeServices:()=>[],arsenal:{formatSharedArsenalPrompt:()=>''}});
    await engine.handleUserMessage(room.id,{content:test.goal,dispatchStyle:'project'});
    for(let i=0;i<3000 && engine.isRoomBusy(room.id);i++) await wait(20);
    running=engine.isRoomBusy(room.id);
    assert.equal(running,false,'timeout '+test.name);
    assert.equal(errors.length,0,errors.join(','));
    if(test.name==='F2-resume'){
      assert.equal(room.lastRun.result,'incomplete');
      assert.equal(room.tasks.at(-1).reviewPending,true);
      engine.unavailableUntil.clear();
      const start=trace.length;
      await engine.handleUserMessage(room.id,{content:'继续',dispatchStyle:'project'});
      for(let i=0;i<3000 && engine.isRoomBusy(room.id);i++) await wait(20);
      running=engine.isRoomBusy(room.id);
      assert.equal(running,false);
      assert.ok(trace.slice(start).every(entry=>entry.readOnly),'复核恢复重复写入');
      assert.ok(trace.slice(start).some(entry=>entry.role.startsWith('复核')));
    }
    const run=structuredClone(room.lastRun);
    assert.ok(run,'no lastRun '+test.name);
    const snapshot={name:test.name,contract:run.contract,goal:test.goal,members:run.members,review:room.autoPeerReview,
      result:run.result,summary:run.summary?.split(root).join('[TEMP]'),artifacts:run.artifacts,
      mandatory:run.mandatory.map(c=>[c.command,c.status,c.exitCode]),
      tasks:room.tasks.map(t=>({key:t.requirementKey,assignee:t.assignee,reviewer:t.reviewer,status:t.status,
        wait:t.waitReason,acceptance:t.acceptance,from:t.handoffFrom,files:t.files,changed:t.changedFiles,
        issues:t.issues,handoffs:t.handoffs,versions:t.verification?.versions,feedback:t.feedback?.map(f=>({agent:f.agent,verdict:f.verdict,observations:f.observations}))})),
      trace,independent:await test.inspect(base,state,room,engine)};
    return snapshot;
  }finally{
    for(const [k,v] of Object.entries(vars)) {if(v===undefined) delete process.env[k]; else process.env[k]=v;}
    if (!running) {
      await store.flush(true);
      await rm(root,{recursive:true,force:true,maxRetries:3});
    }
  }
}
const filter = process.argv[3] || '';
const output=[];
for (const spec of tests.filter(s=>s.name.startsWith(filter))) {
  const row=await once(spec);
  console.error(row.name,row.result,JSON.stringify(row.independent));
  output.push(row);
}
console.log(JSON.stringify(output,null,2));

