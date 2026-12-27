import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,writeFile,rm,stat} from 'node:fs/promises';
import {browserCheck,pageSpec,checkPages} from '../src/server/orchestrator/browser-check.mjs';
import {reviewScenario,reviewScenarios,retryableProbe} from '../src/server/orchestrator/browser-steps.mjs';

test('复核工具同名不抵销失败，只有已声明接口、完整原题和重试证据才允许补测',()=>{
  const questions=[{input:'globalThis.quote(3,3,1).total'},{input:'UI:+温茶*2,刷新,应付'}];
  const scenarios=reviewScenarios(questions,'globalThis.quote(a,b,c) 返回整数分');
  assert.deepEqual(scenarios[0].quote,{args:[3,3,1],field:'total'});
  assert.equal(reviewScenarios(questions,'普通页面').length,1);
  const fail={status:'error',mcpServer:'node_repl',mcpTool:'js',output:'globalThis.quote is not a function'};
  const retry={...fail,status:'done',output:'8700'};
  assert.equal(retryableProbe([fail,retry],scenarios,2),true);
  for(const error of [{...fail,exitCode:1},{...fail,output:'AssertionError'},{...fail,output:fail.output+'\nERR_ASSERTION'},{...fail,mcpServer:'other'}]){
    assert.equal(retryableProbe([error,retry],scenarios,2),false);
  }
  assert.equal(retryableProbe([fail],scenarios,2),false);
  assert.equal(retryableProbe([fail,retry],scenarios,3),false);
});

test('解析原题，不把答案、任意脚本或未识别的步骤发送给页面',()=>{
  const natural='添加美式2杯、拿铁1杯，减去1杯美式后刷新页面，读取应付金额';
  const parsed=reviewScenario('UI:+美式*2,+拿铁*1,-美式*1,刷新,应付金额');
  assert.deepEqual(reviewScenario(natural),parsed);
  assert.deepEqual(parsed.steps.map(s=>s.action),['plus','plus','minus','reload']);
  assert.equal(parsed.steps[2].times,1);
  assert.equal(reviewScenario('UI:+热饮*28,刷新,应付'),null);
  assert.equal(reviewScenario('UI:+热饮*2,再打半折,刷新,应付'),null);
  assert.equal(reviewScenario('UI:+热饮*2,刷新,应付;alert()'),null);
  const row=reviewScenarios([{input:natural,expected:'77元'}]);
  assert.deepEqual(row,[{index:0,...parsed}]);
});

test('商品验收随题面变化，避免将折扣门槛当成商品',()=>{
  const make=goal=>pageSpec('.','index.html',goal,'screens');
  const config=make('云间收银台。温茶18元，冰茶 22 元。刷新后恢复，下载 UTF-8 文本小票。');
  assert.deepEqual(config.order,{name:'温茶',cents:1800,persistence:true});
  assert.equal(config.download,true);
  assert.equal(make('购物车满40元立减5元，只要页面，不需要导出文件。').order,undefined);
  assert.equal(make('购物车，无需下载小票。').download,false);
  assert.equal(make('买一杯温茶 18 元的介绍页').order,undefined);
  assert.equal(make('收银台，商品为吐司 7.50元').order.cents,750);
});

test('同一张卡的次页错误不会被主页的通过回执覆盖',async()=>{
  const task={files:['index.html','styles.css','help.html'],entry:'index.html'};
  const seen=[];
  const report=await checkPages(async spec=>{
    seen.push(spec);
    return spec.entry==='index.html'?{status:'passed',files:['index.html']}:{status:'failed',reason:'资源不可读 help.js'};
  },task,'.','手机收银台，温茶18元，下载小票','screens');
  assert.equal(report.status,'failed');
  assert.equal(report.entry,'help.html');
  assert.equal(seen[1].mobile,true);
  assert.equal(seen[1].order,undefined);
  assert.equal(seen[1].download,undefined);
});

test('真实 Chromium 区分计价丢焦、坏资源、白屏和正常下载',{skip:process.env.TRIAD_TEST_BROWSER!=='1',timeout:100000},async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'triad-render-check-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:2}));
  const run=async (html,goal)=>{
    await writeFile(path.join(dir,'index.html'),'<meta charset="utf-8">'+html);
    return browserCheck(pageSpec(dir,'index.html',goal));
  };
  const goal='北岸收银台，温茶 18 元，购物车刷新恢复。';
  const fail=await run('<button aria-label="增加温茶" onclick="this.outerHTML=this.outerHTML">+</button><p>应付 ¥0.00</p>',goal);
  assert.equal(fail.status,'failed',fail.reason);
  assert.equal(fail.checks.keyboard,false);
  assert.equal(fail.checks.storageWarning,false);
  const missing=await run('<script src="missing.js"></script><button disabled>下载</button>','可下载文件');
  assert.equal(missing.status,'failed');
  assert.match(missing.reason,/missing\.js/);
  const blank=await run('<title>标题</title>','单页工具');
  assert.equal(blank.status,'pending');
  const pass=await run('<button aria-label="增加温茶" onclick="add()">+</button><p id="due">¥0</p><span id="warn"></span>'+
    '<a href="data:text/plain,OK" download="receipt.txt">下载</a><script>let n=0;function add(){due.textContent="¥"+(++n*18);try{localStorage.setItem("n",n)}catch{warn.textContent="保存失败"}}</script>',goal+'下载 UTF-8 小票');
  assert.equal(pass.status,'passed',pass.reason);
  assert.ok(pass.checks.downloadBytes>0);
  assert.equal(pass.checks.keyboard,true);
  assert.equal(pass.checks.storageWarning,true);
  const entry='index.html';
  await writeFile(path.join(dir,entry),'<meta charset="utf-8"><button aria-label="增加柠茶" onclick="change(1)">+</button>'+
    '<button aria-label="减少柠茶" onclick="change(-1)">−</button><p>应付 <span id="sum"></span></p>'+
    '<script>function change(d){let n=Number(localStorage.getItem("cart"))+d;localStorage.setItem("cart",n);sum.innerText="¥"+n*16}change(0)</script>');
  const scenarios=reviewScenarios([{input:'UI:+柠茶*3,-柠茶*1,刷新,应付',expected:'99元'},{input:'UI:+柠茶*1,刷新,应付'}]);
  const actual=await browserCheck({root:dir,entry,scenarios,screens:path.join(dir,'evidence')});
  assert.equal(actual.status,'observed',JSON.stringify(actual));
  assert.deepEqual(actual.cases.map(row=>row.actual),['32元','16元']);
});

test('清空和撤销为明确的订单操作，不吞掉不支持的步骤',()=>{
  const direct=reviewScenario('UI:+柠茶*2,清空,撤销,刷新,应付');
  assert.deepEqual(direct,{steps:[
    {action:'plus',name:'柠茶',times:2},{action:'clear'},{action:'undo'},{action:'reload'}
  ],target:'应付'});
  assert.deepEqual(reviewScenario('操作：添加2杯柠茶，清空购物车，撤销清空后刷新，查看应付'),direct);
  assert.equal(reviewScenario('UI:+柠茶*2,清空订单,应付').steps[1].action,'clear');
  assert.equal(pageSpec('.','index.html','购物车，柠茶 16 元，清空后可撤销').scenarios,undefined);
  for(const s of ['清空,应付','+柠茶,撤销,应付','+柠茶,清空,撤销,撤销,应付',
    '+柠茶,清空,刷新,撤销,应付','+柠茶,清空,清空,应付','+柠茶,清空数据,应付',
    '+柠茶,清空,撤销支付,应付','+柠茶,清空,+柠茶,撤销,应付','+柠茶,清空*2,应付',
    '+柠茶,清空,撤销,https://example.org,应付']){
    assert.equal(reviewScenario('UI:'+s),null,s);
  }
});

test('Chromium 对清空和撤销保留逐步证据，不能凭相同的终值推断成功',
  {skip:process.env.TRIAD_TEST_BROWSER!=='1',timeout:120000},async t=>{
    const root=await mkdtemp(path.join(tmpdir(),'triad-clear-'));
    t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
    const entry='index.html';
    const cases=names=>reviewScenarios(names.map(name=>({input:'UI:+'+name+'*2,清空,撤销,刷新,应付',expected:'77元'})));
    const run=async (html,scenarios)=> {
      await writeFile(path.join(root,entry),'<meta charset="utf-8">'+html);
      return browserCheck({root,entry,scenarios,screens:path.join(root,'evidence')});
    };
    const menu=['茶','柠茶','绿茶','红茶','白茶','青茶','果茶','花茶','冰茶','黑茶','奶茶'];
    const html=menu.map(name=>'<button aria-label="加一杯'+name+'" onclick="add(this)">'+name+'</button>').join('')+
      '<p>应付金额：<strong id="due">￥0.00</strong></p><div id="tools"></div>'+
      '<script>let n=Number(localStorage.n||0),prev=0;function set(v){n=v;localStorage.n=v;due.textContent="￥"+(n*16).toFixed(2)}set(n);'+
      'function add(btn){let name=btn.textContent;if(name!=="红茶")set(n+1);'+
      'let clear="<button id=clear>清空购物车</button>";let undo="<button id=undo aria-label=撤销清空>↩</button>";'+
      'tools.innerHTML=clear+(name==="白茶"?"":undo)+(name==="青茶"?clear:"")+(name==="果茶"?undo:"");'+
      'const c=document.getElementById("clear"),u=document.getElementById("undo");'+
      'c.disabled=name==="花茶";if(u){u.disabled=name==="冰茶";u.onclick=()=>set(name==="绿茶"?1:prev)}'+
      'c.onclick=()=>{prev=n;if(name!=="柠茶")set(0);if(name==="黑茶")tools.innerHTML="<button>撤销付款</button>";'+
      'if(name==="奶茶")tools.innerHTML="<a role=button href=/other.html>撤销</a>"}}</script>';
    const first=await run(html,cases(menu.slice(0,6)));
    const [ok,noop,wrong,stale,missing,duplicate]=first.cases || [];
    assert.equal(ok?.status,'observed',JSON.stringify(first));
    assert.equal(ok.actual,'32.00元');
    assert.deepEqual(ok.transitions.map(x=>x.action),['plus','plus','clear','undo','reload']);
    assert.equal(noop.status,'failed');
    assert.equal(noop.actual,'32.00元');
    assert.equal(noop.expected,'0元');
    assert.equal(noop.action,'clear');
    assert.equal(wrong.status,'failed');
    assert.equal(wrong.actual,'16.00元');
    assert.equal(wrong.expected,'32.00元');
    assert.equal(wrong.action,'undo');
    for (const c of [stale,missing,duplicate]) {
      assert.equal(c.status,'pending',JSON.stringify(c));
      assert.equal(c.actual,undefined);
    }
    assert.match(stale.reason,/金额/);
    assert.match(missing.reason,/撤销/);
    assert.ok(missing.cleared && missing.after && wrong.before && wrong.after);
    for(const file of [missing.cleared,missing.after,wrong.before,wrong.after])assert.ok((await stat(file)).size);
    const second=await run(html,cases(menu.slice(6)));
    for(const c of second.cases){
      assert.equal(c.status,'pending',JSON.stringify(c));
      assert.equal(c.actual,undefined);
    }
    assert.match(second.cases[0].reason,/唯一/);
    assert.match(second.cases[1].reason,/禁用/);
    assert.match(second.cases[2].reason,/禁用/);
    assert.ok(!second.files.includes('other.html'));
    const bonus=await run('<button onclick="x.textContent=1600">添加柠茶</button><button onclick="x.textContent=0">一键清空</button>'+
      '<button onclick="x.textContent=1600">撤销上一步</button><p>应付 <span id="x">0</span>分</p>',
      reviewScenarios([{input:'UI:+柠茶,清空,应付'},{input:'UI:+柠茶,清空,撤销,应付'}]));
    assert.deepEqual(bonus.cases.map(c=>c.actual),['0分','1600分']);
    const ambiguous=await run('<button>增加果茶</button><button>增加果茶</button><button>添加青柠茶</button>'+
      '<button onclick="if(confirm(1))x.textContent=10">添加红茶</button><p>应付 <span id="x">0</span>元</p>',
      cases(['果茶','柠茶','红茶']));
    assert.equal(ambiguous.status,'pending');
    assert.match(ambiguous.cases[0].reason,/唯一/);
    assert.match(ambiguous.cases[1].reason,/唯一/);
    assert.match(ambiguous.cases[2].reason,/确认/);
    const downloads=await run('<button>下载甲</button><button>下载乙</button>',[]);
    assert.equal(downloads.status,'passed'); // No download was requested.
    const requested=await browserCheck({root,entry,download:true});
    assert.equal(requested.status,'pending');
    assert.match(requested.reason,/唯一/);
});
