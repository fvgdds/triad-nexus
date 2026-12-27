import test from 'node:test';
import assert from 'node:assert/strict';
import {deliveryContract,validatePlan} from '../src/server/orchestrator/delivery-contract.mjs';
import {parseTaskGraph,requiresReadOnly} from '../src/server/orchestrator/task-scheduler.mjs';

function plan(userText, files, description='实现前端') {
  const cards=parseTaskGraph([{title:'页面',description,files}],{
    userText,members:['agy','codex'],coordinator:'agy',runId:'scope'
  });
  return validatePlan(cards,deliveryContract(userText))[0];
}

test('礼貌用语、紧邻文件名和半角逗号保持局部保护，不丢失必交文件',()=>{
  for(const s of ['生成 app.js，请勿修改 check.cjs。','生成 app.js, 请不要修改 check.cjs。',
    '生成 app.js，请勿改动check.cjs。','生成 app.js，不要修改check.cjs。']) {
    assert.deepEqual(deliveryContract(s).required,['app.js'],s);
    assert.deepEqual(deliveryContract(s).protectedFiles,['check.cjs'],s);
    assert.equal(plan(s,['app.js']).readOnly,false);
    assert.throws(()=>plan(s,['app.js','check.cjs']),/保护范围/);
  }
  assert.equal(requiresReadOnly('请勿修改任何文件。'),true);
  assert.equal(requiresReadOnly('请勿 修改任何文件。'),true);
  assert.equal(requiresReadOnly('只提建议，不修改源代码。'),true);
  assert.equal(requiresReadOnly('不修改任何文件。'),true);
  assert.equal(requiresReadOnly('创建 app.js。请不要修改 ./source.txt。'),false);
  const limited='创建 app.js。仅可修改app.js。';
  assert.equal(plan(limited,['app.js']).readOnly,false);
  assert.throws(()=>plan(limited,['app.js','other.js']),/保护范围/);
  assert.equal(requiresReadOnly('请勿改动项目，只需分析。'),true);
  assert.equal(requiresReadOnly('请勿修改 check.cjs，禁止修改其他文件。'),true);
});

test('带空格的交付路径和保护路径不可截短，未交齐时拒绝计划',()=>{
  const goal='请交付 `order details.csv` 和 “docs/receipt copy.txt”，附带 total.md。请勿修改 "data/source list.csv"。';
  const files=['order details.csv','docs/receipt copy.txt','total.md'];
  assert.deepEqual(deliveryContract(goal).required,files);
  assert.equal(plan(goal,files).readOnly,false);
  assert.throws(()=>plan(goal,files.slice(0,2)),/total.md/);
  assert.throws(()=>plan(goal,[...files,'data/source list.csv']),/保护范围/);
  assert.deepEqual(deliveryContract('生成 app.js, app.css。请勿修改 foo.js, bar.js。').protectedFiles,['foo.js','bar.js']);
});

test('并列禁止操作逐项继承，允许本地交付，不能丢掉安装、联网或发布限制',()=>{
  for(const r of ['请勿联网、安装或发布','禁止联网和安装依赖以及发布','不要发布、 安装依赖 或 联网']) {
    const goal='生成 app.js。'+r+'。';
    const card=plan(goal,['app.js']);
    assert.equal(card.readOnly,false);
    assert.deepEqual(card.denied,{install:true,network:true,publish:true},r);
    assert.throws(()=>plan(goal,['app.js'],'先安装依赖'),/禁止安装/);
    assert.throws(()=>plan(goal,['app.js'],'执行 git clone'),/禁止联网/);
    assert.throws(()=>plan(goal,['app.js'],'执行 npm publish'),/禁止发布/);
  }
});

test('同文件交接要以最新作者为准，禁止重写已经被中间任务消费的上游文件',()=>{
  const chain=(middle,extra=[])=>[
    {id:'a',files:['x.js'],dependsOn:[]},
    {id:'b',files:[middle],dependsOn:['a']},
    {id:'c',files:['x.js'],dependsOn:['b',...extra]}
  ];
  const c=deliveryContract('');
  assert.throws(()=>validatePlan(chain('other.js'),c),/交接/);
  for(const list of [chain('x.js'),chain('x.js',['a'])]) {
    const tasks=validatePlan(list,c);
    assert.deepEqual(tasks[1].predecessors,[{id:'a',files:['x.js']}]);
    assert.deepEqual(tasks[2].predecessors,[{id:'b',files:['x.js']}]);
  }
});
