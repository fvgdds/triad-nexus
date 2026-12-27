import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbench } from '../src/renderer/workbench.mjs';

// Minimal elements for checking the actual workbench update function in Node.
class Element {
  constructor(tag) { this.tag=tag; }
  children=[];
  dataset={};
  style={setProperty() {}};
  textContent='';
  append(node) { this.children.push(node); }
  replaceChildren() { this.children=[]; }
  addEventListener() {}
  querySelector(name) { return name==='summary' ? (this.summary ||= new Element(name)) : null; }
  get text() { return [this.textContent,...this.children.map(c=>c.text)].join(' '); }
}

function setup(t) {
  const elements={};
  const previous=globalThis.document;
  globalThis.document={
    createElement:tag=>new Element(tag),
    getElementById:id=>(elements[id] ||= new Element(id))
  };
  t.after(()=>{ if(previous===undefined)delete globalThis.document; else globalThis.document=previous; });
  const agents={codex:{shortName:'甲'},agy:{shortName:'乙'},dsh:{shortName:'丙'}};
  const update=createWorkbench(agents,()=>{});
  const run={runId:'run',result:'verified',integration:{accepted:true,verifier:'platform'},members:Object.keys(agents),
    cooperation:{verified:true,cards:[],improvements:[],tested:2},
    mandatory:[{command:'node --test cost.test.mjs',status:'passed'}]};
  const task={id:'cost',runId:run.runId,assignee:'codex',status:'done',title:'金额计算',jointFinal:{ok:true,reports:[
      {agent:'agy',ok:true,results:[{fn:'cost',args:[0,3],ok:true,actual:0}]}
    ]},
    nodeTeam:{repair:true,control:true,peer:'agy',challenger:'dsh',cases:[],command:run.mandatory[0].command},
    regression:{stage:'passed',authors:{implementation:'codex',tests:'agy'},prefixBytes:123,preserved:true,differential:37,
      legacy:'failed',originalWithTests:'failed',originalWitness:'failed',fixedWitness:'passed',fixedLegacy:'passed',finalWithTests:'passed',witnesses:[
        {agent:'agy',fn:'cost',args:[0,3],expected:0,actual:3},
        {agent:'dsh',fn:'cost',args:['<script>'+ '值'.repeat(400)],expected:false,actual:null}
      ]}};
  const room={id:'room',mode:'collab',phase:'idle',lastRun:run,tasks:[task]};
  const render=()=>{
    update(room,{},{},true);
    const list=elements.workbenchHandoffList;
    return {list,text:elements.workbenchHandoffs.summary.textContent+' '+list.text};
  };
  return {room,run,task,render};
}

test('修复详情保留真实旧版失败，区分错例和队友对首稿的修正',t=>{
  const {render}=setup(t);
  const {list,text}=render();
  assert.match(text,/历史故障已修复/);
  assert.match(text,/甲 修正实现 · 乙 补回归测试 · 丙 补边界用例/);
  assert.match(text,/原测试原样保留（123 字节） · 旧版跑原测试失败/);
  assert.match(text,/旧版失败 → 终版通过/);
  assert.match(text,/独立参考差分通过 37 组/);
  assert.match(text,/本轮首稿 · 暂无/);
  assert.match(text,/Node 联合复验/);
  assert.doesNotMatch(text,/替身|证实修复 2 项|Chromium/);
  const details=list.children[0].children.find(el=>el.tag==='details');
  assert.ok(!details.open);
  assert.equal(details.children.filter(el=>el.className==='repair-example').length,2);
  assert.match(details.text,/cost\(0, 3\).*修前实际\s+3.*期望结果\s+0/);
  assert.match(details.text,/终版实测\s+0/);
  assert.equal(details.text.split('终版实测').length,2);
  assert.ok(details.text.includes('<script>'+'值'.repeat(400)));
  assert.match(details.text,/修前实际\s+null.*期望结果\s+false/);
});

test('同一轮失效或争议出现后清除已修结论，未到终验不能冒报通过',t=>{
  const {run,task,render}=setup(t);
  assert.match(render().text,/历史故障已修复/);
  for(const change of [
    ()=>{task.assertionDispute={claim:'计价规则不明'};},
    ()=>{run.mandatory[0].status='stale';},
    ()=>{run.result='incomplete';},
    ()=>{run.integration.accepted=false;},
    ()=>{task.jointFinal.ok=false;},
    ()=>{task.regression.preserved=false;},
    ()=>{delete task.regression.legacy;},
    ()=>{task.regression.originalWitness='passed';},
    ()=>{delete task.regression.fixedWitness;},
    ()=>{task.regression.fixedLegacy='failed';},
    ()=>{task.regression.witnesses=[];},
    ()=>{task.regression.witnesses[0].agent='codex';},
    ()=>{task.regression.finalWithTests='failed';},
    ()=>{task.regression.originalWithTests='passed';},
    ()=>{task.regression={stage:'blocked',reason:'旧模块不可读'};},
    ()=>{delete task.regression;}
  ]) {
    const saved=structuredClone({run,task});
    change();
    assert.doesNotMatch(render().text,/历史故障已修复|终版通过|终版实测|替身/);
    delete task.assertionDispute;
    Object.assign(run,saved.run);
    Object.assign(task,saved.task);
    assert.match(render().text,/历史故障已修复/);
  }
});

test('执行中资料不全可展示，普通旧版分工继续使用原有说明',t=>{
  const {room,run,task,render}=setup(t);
  room.phase='working';
  room.progress={runId:run.runId,steps:['执行'],stepIndex:1};
  task.status='in_progress';
  task.regression={stage:'baseline'};
  assert.match(render().text,/正在核对旧版.*原测试待核对/);
  room.phase='idle';
  room.progress=null;
  task.status='done';
  delete task.nodeTeam.repair;
  delete task.regression;
  const {text}=render();
  assert.match(text,/甲 写实现 · 乙 写测试/);
  assert.match(text,/替身/);
  assert.doesNotMatch(text,/历史故障|旧版错例/);
});

test('跨模块回执依赖三个实际版本，缺任一文件或调用证据均不得宣称通过',t=>{
  const {task,render}=setup(t);
  Object.assign(task.nodeTeam,{moduleFile:'a.cjs',testFile:'a.test.cjs',helperFile:'b.cjs',helperFn:'migrate'});
  task.regression.crossInputs=5;
  const versions=['a.cjs','a.test.cjs','b.cjs'].map((file,i)=>({file,hash:String(i+1)}));
  task.jointFinal.versions=versions;
  task.verification={versions:structuredClone(versions)};
  assert.doesNotMatch(render().text,/历史故障已修复/);
  task.jointFinal.helperCalled=true;
  assert.match(render().text,/a.cjs → b.cjs.*a.test.cjs.*已实测入口调用 migrate.*5 组由两席/);
  task.verification.versions[2].hash='outsideEdit';
  assert.doesNotMatch(render().text,/历史故障已修复|终版实测|已实测入口调用/);
  task.jointFinal.versions.pop();
  assert.doesNotMatch(render().text,/历史故障已修复|已实测入口调用/);
});

test('复算保留原判断，不能归成主创返工',t=>{
  const {task,render}=setup(t);
  task.regression.recount={agent:'agy',status:'confirmed',changes:[{fn:'price',args:[5],prior:6,recounted:7}]};
  assert.match(render().text,/独立复算通过 · 乙 · 1 组.*price\(5\).*原预期\s+6.*重新推算\s+7.*本轮首稿 · 暂无/);
  task.regression.recount.status='blocked';
  assert.match(render().text,/预期待核实/);
  assert.doesNotMatch(render().text,/历史故障已修复/);
});

test('新增测试预期改动有单独来源，失败时不宣称通过，不计为主创返工',t=>{
  const {task,render,run}=setup(t);
  Object.assign(task.regression,{contrasts:23,orders:6,crossOrders:4,fixture:{line:9,prior:null,agent:'agy',status:'confirmed',
    args:[1],path:['output','2'],corrected:[[0,1]]}});
  const content=render().text;
  assert.match(content,/检查来源 · 顺序对照 6 对/);
  assert.match(content,/追加 23 组对照/);
  assert.match(content,/正反顺序均通过 6 对。其中 4 对来自不同成员/);
  assert.match(content,/新增测试预期已复算 · 乙 · 新增第 9 行/);
  assert.match(content,/结果位置\s+\["output","2"\].*原预期\s+null.*复算结果\s+\[\[0,1\]\]/);
  assert.match(content,/未计为业务代码修正/);
  assert.match(content,/本轮首稿 · 暂无/);
  run.integration.accepted=false;
  assert.match(render().text,/等待正式验收/);
  assert.doesNotMatch(render().text,/追加 23 组对照/);
  task.regression.fixture.status='disputed';
  assert.match(render().text,/新增测试预期有分歧/);
  assert.doesNotMatch(render().text,/复算结果/);
});


test('互审回执 · 结果随版本失效，不把提案或老版本当作最终执行',t=>{
  const {task,render,run}=setup(t);
  task.nodeTeam.council=true;
  task.nodeTeam.debate={stage:'reviewed',plans:[{agent:'agy',plan:'慢路径',risk:'编码'},{agent:'codex',plan:'快路径',risk:'空数组'}],
    reviews:[{agent:'agy',target:'codex',args:[4],path:[],expected:5,critique:'甲的算法少加一'},
      {agent:'codex',target:'agy',args:[1],path:[],expected:2,critique:'乙未校验'}]};
  task.jointFinal.reviews=task.nodeTeam.debate.reviews.map(({agent,target,expected})=>({agent,target,ok:true,actual:expected}));
  assert.match(render().text,/双案互审 · 2 份方案 · 2 条质疑 · 已复验/);
  assert.match(render().text,/甲的算法少加一/);
  run.integration.accepted=false;
  assert.match(render().text,/2 条质疑 · 待核实/);
  assert.doesNotMatch(render().text,/正式版\s+5/);
});

test('联合回执时间线 · 必须有正式验收，过期后清除成功提示',t=>{
  const {run,task,render}=setup(t);
  task.nodeTeam.matrix=true;
  task.regression.receiptState=['checking','ok','ok',false,true];
  assert.doesNotMatch(render().text,/正式目录复验通过/);
  task.regression.receiptState[0]='verified';
  assert.match(render().text,/测试与同伴反例通过 → 已合入 → 正式目录复验通过/);
  task.regression.matrix={contributors:2};
  task.jointFinal.traversal={paths:25};
  assert.match(render().text,/已复算 25 条事件链/);
  task.jointFinal.traversal.paths=65;
  assert.match(render().text,/已复算 65 条事件链/);
  run.mandatory[0].status='stale';
  assert.doesNotMatch(render().text,/正式目录复验通过|条事件链/);
});

test('双人补盲面板 · 分开标记样本、实际修复与过期回执',t=>{
  const {run,task,render}=setup(t);
  task.nodeTeam.matrix=true;task.nodeTeam.parallelTests=true;
  task.regression.matrix={count:1024,contributors:2};
  task.jointFinal.coverage={count:1024,distinct:813,supplement:7,additional:5};
  assert.match(render().text,/甲 和 乙 各写一套测试/);
  assert.match(render().text,/两套参考算法交叉复算 1024 次 · 不重复输入 813 组/);
  assert.match(render().text,/其中 5 组未在生成样本中出现/);
  task.jointFinal.coverage.distinct=923;
  assert.match(render().text,/不重复输入 923 组/);
  run.mandatory[0].status='stale';
  assert.doesNotMatch(render().text,/复算 1024 次|其中 5 组/);
});
