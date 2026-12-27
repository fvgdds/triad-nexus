import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {traceDomain,exploreTraces} from '../src/server/orchestrator/repair-traces.mjs';
import {nodeTeamSpec} from '../src/server/orchestrator/node-team.mjs';
import {deliveryContract} from '../src/server/orchestrator/delivery-contract.mjs';
import {matrixSuite,selectComplement,coverageReceipt} from '../src/server/orchestrator/repair-matrix.mjs';
import {scratchPair,pairTestDrafts,appendReferenceTest} from '../src/server/orchestrator/repair-proof.mjs';

const spec={matrix:true,moduleFile:'job.cjs',testFile:'job.test.cjs',fn:'work',arity:1};
const brief='事件全集为 ["x","y","z"]，长度 0 到 12，允许任意顺序和重复';
const domain=traceDomain(spec,brief);
const reference=xs=>xs.join('').includes('xy')?'ok':'hold';
const state=xs=>reference(xs)==='ok'?2:xs.at(-1)==='x'?1:0;

test('隐藏阶段 · 只在明确的有限事件范围导航，完整状态另走既有遍历',()=>{
  assert.deepEqual(domain,{events:['x','y','z'],depth:12});
  for(const x of [brief+brief,brief.replace('"z"','"x"'),brief.replace('"x"','2'),
    brief.replace('到 12','到 0'),brief.replace('允许','不允许'),brief.replace('允许','只允许一次且不得')])
    assert.equal(traceDomain(spec,x),null);
  assert.equal(traceDomain({...spec,eventDomain:domain},brief),null);
  assert.equal(traceDomain({...spec,arity:3},brief),null);
  assert.equal(traceDomain({...spec,matrix:false},brief),null);
});
test('隐藏阶段 · 同一公开结果通过后继分开，状态键只用于找输入',()=>{
  const x=exploreTraces(domain,[state],reference);
  assert.equal(x.states,3);assert.equal(x.edges,9);assert.ok(!x.limited);
  assert.ok(x.rows.some(([path])=>path.join('')==='xy'));
  assert.equal(new Set(x.rows.map(y=>JSON.stringify(y))).size,x.rows.length);
  assert.deepEqual(x,exploreTraces(domain,[state],reference));
  const both=exploreTraces(domain,[()=>0,state],reference);
  assert.equal(both.sources,2);assert.deepEqual(x.rows,both.rows);
  assert.ok(both.rows.every(([xs])=>xs.length<=12&&xs.every(e=>domain.events.includes(e))));
  assert.equal(exploreTraces(domain,[],reference).rows.length,0);
  assert.equal(exploreTraces(domain,[a=>a],reference).limited,true);
  let n=0;assert.throws(()=>exploreTraces(domain,[()=>++n],reference),/状态键/);
});
test('隐藏阶段 · 嵌套状态和同伴输入都计入共同预算，不丢强制保留的样本',()=>{
  const mk=(tag,n)=>Array.from({length:n},(_,i)=>[[tag,i]]);
  const own=mk('o',1024),spare=mk('s',512),paths=mk('f',1100);
  const x=selectComplement(own,spare,paths);
  assert.equal(x.rows.length,1024);assert.equal(x.planned,768);assert.equal(x.used,128);
  assert.deepEqual(x.rows.slice(0,8),own.slice(0,8));
  assert.equal(new Set(x.rows.map(v=>JSON.stringify(v))).size,1024);
  const get=s=>coverageReceipt({...spec,traceDomain:domain,selfCheck:true,cases:[]},
    {status:'passed',output:'TRIAD_SELECT 0\nTRIAD_COVER 1024 1024 0 0 1024\n'+s});
  const line='TRIAD_TRACE 1 3 9 12 0';
  assert.equal(get(line).trace.edges,9);
  for(const text of ['',line+'\n'+line,'TRIAD_TRACE 3 3 9 12 0','TRIAD_TRACE 1 3 12 2 0','TRIAD_TRACE 1 3 8 2 0','TRIAD_TRACE 0 3 9 1 0','TRIAD_TRACE 1 2 6 769 0'])
    assert.equal(get(text),null);
});
test('分工识别 · 把指定记录设为新值属于业务内容，指定执行者仍须保留',async()=>{
  const base='离线开发。修复此模块。只交付 job.cjs 和 job.test.cjs。测试文件只追加回归测试。具名导出同步纯函数 work(events)，输入合法 JSON。必须运行 node --test job.test.cjs。';
  await scratchPair(spec,'old','test',async workspace=>{
    const parse=s=>nodeTeamSpec({workspace,request:base+s,contract:deliveryContract(base+s),mandatory:[{command:'node --test job.test.cjs'}]});
    assert.ok(await parse('把指定记录设为过期。'));
    assert.ok(await parse('将指定的文件置为已完成。'));
    assert.equal(await parse('指定实现人员编写。'),null);
    assert.equal(await parse('把指定文件交给反重力。'),null);
  });
});
for(const dual of [true,false])test('隐藏阶段 · '+(dual?'双席':'单席')+'实际拦截延后可见的错误',async()=>{
  const s={...spec,traceDomain:domain,preserveInput:true,selfCheck:!dual,peer:dual?'agy':null,parallelTests:dual,
    cases:[{agent:dual?'agy':'codex',args:[['x']],expected:'hold'}]};
  const common="function triadReference(xs){return xs.join('').includes('xy')?'ok':'hold'}\nfunction triadSample(i){return [['x','z',...Array(i%4).fill('y')]]}";
  const extra="\nfunction triadState(xs){return triadReference(xs)==='ok'?2:xs.at(-1)==='x'?1:0}";
  const body=dual?pairTestDrafts(common,common+extra,true):common+extra;
  const tests=appendReferenceTest(body,matrixSuite(s,body));
  for(const good of [false,true]){
    const source=good?common+'\nexports.work=triadReference':"exports.work=xs=>'hold'";
    await scratchPair(s,source,tests,async cwd=>{
      const env={...process.env};delete env.NODE_TEST_CONTEXT;
      const r=spawnSync(process.execPath,['--test',s.testFile],{cwd,encoding:'utf8',env,windowsHide:true,timeout:9000});
      assert.equal(r.status,good?0:1,r.stdout);
      if(!good)assert.match(r.stdout,/独立复算 · #/);
      else assert.equal(coverageReceipt(s,{status:'passed',output:r.stdout}).trace.states,3);
    });
  }
});

import {runNamedTest,testPassed} from '../src/server/orchestrator/collab-engine.mjs';
import {useMatrix,matrixGuide} from '../src/server/orchestrator/repair-matrix.mjs';
test('单文件验收 · 已注册测试后模块加载抛错不能再拿通过回执',async()=>{
  assert.equal(testPassed('pass 1\nfail 0\n'),false);
  const ok="require('node:test')('seed',()=>{});\n";
  for(const [suffix,accepted] of [['',true],["throw Error('load exception');",false],
    ["require('node:test')('bad',()=>{throw Error('runtime')});",false],
    ["require('node:fs').writeFileSync('side','bad');",false]]){
    await scratchPair(spec,'',ok+suffix,async directory=>{
      const result=await runNamedTest(directory,spec.testFile);
      assert.equal(result.accepted,accepted,result.evidence);
      assert.match(result.command,/--permission --allow-fs-read=\./);
      if(!accepted)assert.notEqual(result.exitCode,0);
    });
  }
});
test('识别分片协议中的提交动作，明确先后交付要求仍按原流程处理',async()=>{
  const base='离线开发。修复已有模块。只交付 job.cjs 和 job.test.cjs。原测试全文原样保留，只在末尾追加回归测试。具名导出同步纯函数 work(events)。只需支持下述普通 JSON 输入。不修改输入。必须运行 node --test job.test.cjs。连接中字符串分片。';
  await scratchPair(spec,'old','old',async workspace=>{
    const parse=s=>nodeTeamSpec({workspace,request:base+s,contract:deliveryContract(base+s),mandatory:[{command:'node --test job.test.cjs'}]});
    const q=await parse('先提交 id，再应用事件。');
    assert.ok(q.repair&&q.preserveInput&&q.framed&&useMatrix(q,base));
    const dual={...q,parallelTests:true,matrix:true};
    const solo={...q,selfCheck:true,matrix:true};
    assert.equal(matrixGuide(dual,true,{source:'x'},true),matrixGuide(solo,true,{source:'x'},true));
    assert.match(matrixGuide(dual,true,{source:'x'},false),/专攻断点/);
    assert.equal(await parse('先提交代码再处理事件。'),null);
    assert.equal(await parse('先提交文件，再审查。'),null);
  });
});

test('组合状态超限时保留可用的紧凑模型，任意作者顺序均有效',()=>{
  const full={events:['x','y','z'],depth:14};
  const good=exploreTraces(full,[state],reference);
  for(const hints of [[xs=>xs,state],[state,xs=>xs]]){
    const x=exploreTraces(full,hints,reference);
    assert.equal(x.limited,true);assert.equal(x.sources,1);
    assert.equal(x.states,3);assert.deepEqual(x.rows,good.rows);
  }
});
test('大事件集 · 乘积状态搜索保持路径深度和预算',()=>{
  const events=Array.from({length:48},(_,i)=>String(i));
  const domain=traceDomain(spec,'事件全集为 '+JSON.stringify(events)+'，长度 0 到 24，允许任意顺序和重复');
  assert.deepEqual(domain,{events,depth:24});
  const project=xs=>xs.reduce((k,v)=>(k*7+(+v%6))%300,0);
  const x=exploreTraces(domain,[project],xs=>project(xs)%5);
  assert.equal(x.states,300);assert.equal(x.edges,14400);
  assert.ok(x.rows.length&&x.rows.length<=1024&&x.rows.every(([v])=>v.length<=24));
});

import {checkChunkProbes} from '../src/server/orchestrator/repair-format.mjs';
test('断言脚本 · 无测试框架也要核对文件模式结果，加载抛错绝不重试',async()=>{
  for(const [value,ok] of [[3,true],[9,false]]){
    await scratchPair(spec,'', "require('node:assert/strict').equal("+value+",3)",async directory=>{
      const result=await runNamedTest(directory,spec.testFile);
      assert.equal(result.accepted,ok,result.evidence);
      assert.equal(!!result.fileCheck,ok);
    });
  }
});
test('手算输入 · 声明了二维字符串数组时只移除唯一多余的实参外层',()=>{
  const input=[['\ud83d','\ude80\n'],[],['',' ']];
  const make=v=>({fn:'work',args:[v],expected:{a:-0}});
  const opts={...spec,chunkArrays:true};
  const raw=[make([input]),make([]),make([[]]),make(input)];
  const copy=structuredClone(raw);
  const r=checkChunkProbes(raw,opts);
  assert.deepEqual(raw,copy);assert.deepEqual(r.probes,[make(input),...raw.slice(1)]);
  assert.deepEqual(r.audit.indices,[0]);assert.notEqual(r.audit.original,r.audit.normalized);
  assert.equal(checkChunkProbes(r.probes,opts),undefined);
  assert.equal(checkChunkProbes(raw,spec),undefined);
  assert.equal(checkChunkProbes(raw,{...opts,matrix:false}),undefined);
  for(const bad of [[[input]],['x'],[input,input],null,[3]])assert.throws(()=>checkChunkProbes([make(bad)],opts),/连接历史/);
});

test('选派优化 · 数据排序不是串行分工，明确指定作者永不覆盖',async()=>{
  const base='离线修复，禁止联网，只交付 job.cjs 和 job.test.cjs，测试文件只追加回归测试。必须运行 node --test job.test.cjs。保留具名导出同步纯函数 work(input)。有效输入是 JSON。返回全局最优方案，依次比较以下指标，按字段升序逐个比较。';
  await scratchPair(spec,'old','old',async workspace=>{
    const parse=s=>nodeTeamSpec({workspace,request:base+s,contract:deliveryContract(base+s),mandatory:[{command:'node --test job.test.cjs'}]});
    const q=await parse('从本席报价中指定一个主选，必要时切换至指定替补。');
    assert.equal(q.optimization,true);
    for(const s of ['由指定人员实现。','逐个检查再实现。','指定一个人来开发。','依次实现、验收。','指定反重力负责。'])
      assert.equal(await parse(s),null);
    const dual={...q,matrix:true,parallelTests:true};
    assert.equal(matrixGuide(dual,true,{source:'x'},true),matrixGuide({...q,matrix:true,selfCheck:true},true,{source:'x'},true));
    assert.match(matrixGuide(dual,true,{source:'x'},false),/局部选择/);
  });
});

import {turnBudget} from '../src/server/drivers/turn-budget.mjs';
test('完整求解器与普通复核采用独立时限，不变更权限',()=>{
  assert.equal(turnBudget({readOnly:true}),180000);
  assert.equal(turnBudget({readOnly:true,solverDraft:true}),300000);
  assert.equal(turnBudget({readOnly:true,artworkTurn:true}),360000);
  assert.equal(turnBudget({readOnly:false,solverDraft:true}),600000);
});

import {joinHistories} from '../src/server/orchestrator/repair-traces.mjs';
test('重投组合 · 同一预算内生成双向重投，丢弃池内已有与超长轨迹',()=>{
  const a=[[['x','y']]],b=[[['x','z']]];
  const q=traceDomain(spec,brief+'。必须处理迟到事件。');
  assert.ok(q.retry);
  const got=joinHistories(q,a,b,[],[],8);
  assert.ok(got.some(([v])=>v.join('')==='xxz'));
  assert.ok(got.some(([v])=>v.join('')==='xxy'));
  assert.deepEqual(got,joinHistories(q,a,b,[],[],8));
  assert.equal(new Set([...got,...a,...b].map(v=>JSON.stringify(v))).size,got.length+2);
  assert.ok(joinHistories({...q,depth:2},a,b,[],[],3).every(([s])=>s.length<=2));
  assert.throws(()=>joinHistories(q,a,[[['invalid']]],[],[],3),/未声明/);
  const line='TRIAD_TRACE 1 3 9 12 0\nTRIAD_SELECT 0\nTRIAD_COVER 1024 1024 0 0 1024\n';
  const get=text=>coverageReceipt({...spec,traceDomain:q,selfCheck:true,cases:[]},{status:'passed',output:line+text});
  assert.equal(get('TRIAD_FUSED 10').trace.fused,10);
  for(const msg of ['','TRIAD_FUSED 13','TRIAD_FUSED 1\nTRIAD_FUSED 1'])assert.equal(get(msg),null);
});
test('带参数的命令 · 单独检测过早命令与错误代际',()=>{
  const domain={events:['begin','lock','take:1','take:2'],depth:7};
  const key=xs=>xs.reduce((state,x)=>x===['begin','lock','take:2'][state]?state+1:state,0);
  const rows=exploreTraces(domain,[key],key).rows.map(([xs])=>xs.join(' '));
  assert.ok(rows.includes('begin take:2'));
  assert.ok(rows.includes('begin lock take:1'));
});

test('重投 · 只展开经过验证的已知种子，包括空历史，未知的嵌套值原样拦截',async()=>{
  const s={...spec,traceDomain:{...domain,retry:true},selfCheck:true,
    cases:[{agent:'codex',args:[[]],expected:0},{agent:'codex',args:[['x']],expected:1}]};
  for(const [bad,match] of [
    [null,null],["[['y'],'x']",/输入池 0 · 编号 0 · 位置 0/],
    ["['x','u']",/编号 0 · 位置 1/],["[[],[]]",/嵌套值/],["Array(13).fill('y')",/序列过长/]]){
    const source="function triadReference(xs){return xs.length}\nfunction triadSample(i,seeds){return ["+
      (bad||"[seeds[i%2][0],'x']")+"]}\n";
    const tests=appendReferenceTest(source,matrixSuite(s,source));
    await scratchPair(s,'exports.work=xs=>xs.length',tests,async cwd=>{
      const env={...process.env};delete env.NODE_TEST_CONTEXT;
      const r=spawnSync(process.execPath,['--permission','--allow-fs-read=.','--test-reporter=spec',s.testFile],{cwd,encoding:'utf8',env,windowsHide:true,timeout:9000});
      if(bad){assert.equal(r.status,1,r.stdout);assert.match(r.stdout,match);}
      else {
        assert.equal(r.status,0,r.stdout);
        const result=coverageReceipt(s,{status:'passed',output:r.stdout});
        assert.deepEqual(result.trace.envelopes,[1024,512,0,0]);
        assert.equal(coverageReceipt(s,{status:'passed',output:r.stdout.replace('TRIAD_ENVELOPES 1024','TRIAD_ENVELOPES 1025')}),null);
      }
    });
  }
});

test('嵌套输入 · 保护稀有约束，避免同形候选被同一类分布占满',()=>{
  const row=i=>[{key:i,choices:[{a:1,b:'x'},{a:2,b:'y'}],claims:[]}];
  const primary=Array.from({length:160},(_,i)=>row(i+1));
  primary[50][0].claims=['x','y'];primary[51][0].claims=['x','y'];
  const extra=Array.from({length:64},(_,i)=>row(i+300));
  extra[62][0].choices[1].a=1;extra[63][0].claims=['x'];
  const result=selectComplement(primary,extra);
  assert.equal(result.used,20);assert.equal(result.rows.length,160);
  for(const row of [primary[50],primary[51],...primary.slice(0,8),extra[62],extra[63],...extra.slice(0,8)])
    assert.ok(result.rows.includes(row));
  assert.deepEqual(result,selectComplement(primary,extra));
});

test('生成深度上限不改变用户允许的投递长度',()=>{
  const large=traceDomain(spec,brief.replace('12','180')+' 处理消息重放。');
  assert.equal(large.depth,128);
  assert.equal(large.maxLength,180);
  assert.doesNotThrow(()=>joinHistories(large,[[Array(150).fill('x')]],[],[],[],1));
  assert.throws(()=>joinHistories(large,[[Array(181).fill('x')]],[],[],[],1),/未声明/);
});

test('版本缓存 · 容量达到时仍保留已经观测到的相邻顺序差异',()=>{
  const d=traceDomain(spec,brief+' 离线版本与缓存及确认');
  assert.ok(d.retry&&d.versioned);
  const a=exploreTraces(d,[xs=>xs],reference);
  assert.ok(a.limited && a.states===1024 && a.edges%3===0);
  assert.ok(a.rows.some(([path])=>path.join('')==='xy'));
  assert.ok(a.rows.every(([xs])=>xs.length<=12&&xs.every(e=>d.events.includes(e))));
  assert.equal(a.rows.length,new Set(a.rows.map(x=>JSON.stringify(x))).size);
});
