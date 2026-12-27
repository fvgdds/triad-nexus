import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,writeFile,readFile,rm,mkdir} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {NexusStore} from '../src/server/store.mjs';
import {CollabEngine} from '../src/server/orchestrator/collab-engine.mjs';
import {reviewObservations,repairFinding,collaborationEvidence} from '../src/server/orchestrator/review-proof.mjs';
import {browserCheck,pageSpec} from '../src/server/orchestrator/browser-check.mjs';
import {routePageReviews} from '../src/server/orchestrator/review-plan.mjs';
import {reviewScreens,visualBrief} from '../src/server/orchestrator/visual-review.mjs';

test('复核只附当前版本的受支持截图，离线优先用可内嵌插图，尊重纯文字和禁传要求',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'triad-images-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:2}));
  const task={id:'T-3',runId:'run-ha',entry:'index.html',originalRequest:'手机成品，离线'};
  const folder=path.join(root,'browser-checks',task.runId,task.id,'1');
  await mkdir(folder,{recursive:true});
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRMEAAAAASUVORK5CYII=','base64');
  for(const file of ['mobile-order.png','mobile.png','desktop.png'])await writeFile(path.join(folder,file),png);
  assert.deepEqual((await reviewScreens(root,task,1,true)).map(f=>f.name),['desktop.png','mobile-order.png']);
  assert.deepEqual(await reviewScreens(root,task,2,true),[]);
  assert.deepEqual(await reviewScreens(root,task,1,false),[]);
  assert.deepEqual(await reviewScreens(root,{...task,id:'../T-3'},1,true),[]);
  assert.deepEqual(await reviewScreens(root,{...task,originalRequest:'禁止上传截图'},1,true),[]);
  assert.match(visualBrief(task,true),/SVG/);
  assert.doesNotMatch(visualBrief({...task,originalRequest:'手机成品，纯文字'},true),/SVG/);
  await writeFile(path.join(folder,'desktop.png'),'ordinary text');
  assert.ok(!(await reviewScreens(root,task,1,true)).find(x=>x.name==='desktop.png'));
});

test('首屏要求只在任务明确指定时拦截，优惠说明中的数字不能冒充金额',{skip:process.env.TRIAD_TEST_BROWSER!=='1'},async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'triad-phone-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:2}));
  const goal='收银台，菜单为茶 13 元。用手机导出 UTF-8 小票含三项汇总。';
  const page='<meta charset="utf-8"><button onclick="add()">增加茶</button><p id="a">原价 ¥0</p>'+
    '<p>优惠（满39减6） -¥0.00</p><p id="b">应付 ¥0</p><div style="height:920px"></div>'+
    '<a href="data:text/plain;charset=utf-8,'+encodeURIComponent('原价 ¥13\n满减优惠 -¥0.00\n应付 ¥13')+
    '" download="t.txt">导出</a><script>let n=0;function add(){n++;a.textContent="原价 ¥"+13*n;b.textContent="应付 ¥"+13*n}</script>';
  await writeFile(path.join(root,'index.html'),page);
  const audit=async text=>browserCheck(pageSpec(root,'index.html',text,root));
  const soft=await audit(goal);
  assert.equal(soft.status,'passed',soft.reason);
  assert.equal(soft.checks.mobileAction.visible,false);
  const strict=await audit(goal+'首屏完整看到导出');
  assert.equal(strict.status,'failed');
  assert.match(strict.reason,/下沿/);
  await writeFile(path.join(root,'index.html'),page.replace('920px','40px'));
  const ok=await audit(goal+'首屏完整看到导出');
  assert.equal(ok.status,'passed',ok.reason);
  assert.equal(ok.checks.mobileAction.visible,true);
  assert.equal(ok.checks.ticketTotals,true);
});

test('同一离线产品的两张重复验收卡保留各自职责，不吞独立工具、报告和新命令',()=>{
  const ctx={requireAll:true,autoPeerReview:true,members:['agy','codex','dsh'],goal:'制作单页工具',
    commands:['node check.cjs'],eligible:()=>true,workspace:tmpdir()};
  const author={id:'work',assignee:'agy',files:['index.html'],reviewer:'codex',dependsOn:[]};
  const audit={id:'audit',assignee:'codex',title:'只读审计',readOnly:true,files:['index.html'],
    dependsOn:['work'],description:'清空边界',acceptance:'核对状态机'};
  const final={...audit,id:'end',title:'验收',description:'小票核对',assignee:'dsh',acceptance:'node check.cjs'};
  const rows=routePageReviews([author,audit,final],ctx);
  assert.equal(rows.length,1);
  assert.equal(rows[0].reviewPlan.peer.description,'清空边界');
  assert.equal(rows[0].reviewPlan.integration.description,'小票核对');
  for(const extra of [{requiredTools:['tool/a']},{description:'独立报告'},{acceptance:'node independent.cjs'},
    {files:['other.js']},{dependsOn:[]},{assignee:'agy'}]){
    assert.equal(routePageReviews([author,audit,{...final,...extra}],ctx).length,3);
  }
  assert.equal(routePageReviews([author,audit,final],{...ctx,goal:'分别出具报告'}).length,3);
});

test('真实下载需要正确的 UTF-8、同屏三项金额和不同文件名',{skip:process.env.TRIAD_TEST_BROWSER!=='1'},async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'triad-receipt-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:2}));
  const goal='收银台，菜单为果茶 13 元。导出 UTF-8 文本小票，三项汇总，连续导出文件名不同。';
  const spec=pageSpec(root,'index.html',goal);
  assert.ok(spec.uniqueDownloads && spec.downloadTotals);
  for(const mode of ['valid','wrong','duplicate','encoding']){
    const url=mode==='encoding'?'data:text/plain;base64,/w==':'data:text/plain;charset=utf-8,'+
      encodeURIComponent('原价 ¥13.00\n满减优惠 -¥0.00\n应付 ¥'+(mode==='wrong'?17:13));
    await writeFile(path.join(root,'index.html'),'<meta charset="utf-8"><button onclick="add()">增加果茶</button>'+
      '<p id="a">原价 ¥0</p><p>满减优惠 -¥0.00</p><p id="b">应付 ¥0</p>'+
      '<a href="'+url+'" download="0.txt" onclick="this.download=String('+(mode==='duplicate'?'0':'++seq')+')+\'.txt\'">导出</a>'+
      '<script>let n=0,seq=0;function add(){n++;a.textContent="原价 ¥"+13*n;b.textContent="应付 ¥"+13*n}</script>');
    const report=await browserCheck(spec);
    assert.equal(report.status,mode==='valid'?'passed':'failed',mode+': '+report.reason);
    if(mode==='valid')assert.equal(report.checks.uniqueDownloads,true);
    else assert.match(report.reason,{encoding:/UTF-8/,wrong:/不一致/,duplicate:/文件名相同/}[mode]);
  }
});

const trial=(overrides={})=>reviewObservations({items:[{input:'UI:+桂花糕*3,清空,撤销,刷新,应付',expected:'33元'}],
  actual:['33元'],steps:[],scenarios:[{index:0}],browserCases:[],reportStatus:'observed',...overrides})[0];

test('回执缺失、歧义、未测和测试环境错误均无法用复核者口述的正确答案替代',()=>{
  const ok={index:0,status:'observed',actual:'33.00元'};
  for(const opts of [{},{scenarios:[]},{browserCases:[ok,ok]},{browserCases:[{index:0,status:'pending'}]},
    {browserCases:[ok],reportStatus:'environment'},{browserCases:[{...ok,actual:'33分'}]}]) {
    assert.equal(trial(opts).status,'pending');
  }
  const mismatch=trial({browserCases:[{index:0,status:'observed',actual:'39元'}]});
  assert.equal(mismatch.status,'mismatch');
  assert.equal(repairFinding([mismatch]).verdict,'revise');
  const wrong=trial({browserCases:[{index:0,status:'failed',action:'clear',expected:'0元',actual:'33元'}],reportStatus:'failed'});
  assert.equal(wrong.status,'mismatch');
  assert.match(repairFinding([wrong]).evidence,/清空后应为 0元/);
  assert.equal(trial({browserCases:[ok]}).status,'observed');
});

test('照抄数值、重复消费一次输出及无关命令不能作为独立实测',()=>{
  const obs={items:['9件','10件'].map(input=>({input,expected:'900分'})),actual:['900分','900分'],scenarios:[],browserCases:[]};
  const verify=(output,command='node points.cjs',exitCode=0)=>reviewObservations({...obs,
    steps:[{id:'p',status:'done',exitCode,command,output}]}).map(o=>o.source);
  assert.deepEqual(verify(''),['pending','pending']);
  assert.deepEqual(verify('900分'),['command','pending']);
  assert.deepEqual(verify('900分,900分','echo 900分'),['pending','pending']);
  assert.deepEqual(verify('900分,900分','node points.cjs',1),['pending','pending']);
  assert.deepEqual(verify('900分\n900分'),['command','command']);
  obs.items[1].expected=obs.actual[1]='1000分';
  assert.deepEqual(verify('1000分,900分'),['pending','pending']);
  assert.deepEqual(verify('900分,1000分'),['command','command']);
  obs.actual[0]='未测';
  assert.deepEqual(verify('1000分,900分'),['pending','pending']);
});

test('旧版本意见、同版改口、其他题和静态审阅不算独立修复',()=>{
  const versions=[{file:'a.js',hash:'new'}];
  const old=[{file:'a.js',hash:'old'}];
  const row={input:'x',expected:'9元',actual:'9元',status:'observed',source:'Chromium',comparable:true,stepId:'p'};
  const good={agent:'codex',trusted:true,steps:['p'],versions,verdict:'pass',observations:[row]};
  const bad={...good,verdict:'revise',versions:old,observations:[{...row,status:'mismatch',actual:'10元'}]};
  const task={id:'calc',status:'done',assignee:'agy',verification:{versions},firstDraft:{versions:old},
    appliedFiles:['a.js'],issues:[{key:JSON.stringify(['x','9元']),resolution:{versions}}]};
  task.finalPeer={status:'passed',versions,observations:[row]};
  const show=(...feedback)=>collaborationEvidence([{...task,feedback}],versions,[],true);
  const script=(record,command)=>({...record,observations:record.observations.map(o=>({...o,source:'command',command}))});
  const unrelated=show(script(bad,'node a.cjs'),script(good,'node unrelated.cjs'));
  assert.equal(unrelated.tested,0);
  assert.equal(unrelated.improvements.length,0);
  assert.deepEqual(unrelated.contributors,['agy']);
  assert.equal(unrelated.cards[0].commandReceipts.length,1);
  assert.equal(show(bad,good).improvements.length,1);
  assert.equal(show({...bad,versions},good).improvements.length,0);
  assert.equal(show({...bad,observations:[{...bad.observations[0],input:'y'}]},good).improvements.length,0);
  for(const record of [{...good,versions:old},{...good,verdict:'unknown'},{...good,trusted:false},{...good,observations:[{...row,source:'static'}]}]){
    assert.deepEqual(show(record).contributors,['agy']);
    assert.equal(show(bad,record).improvements.length,0);
  }
});

async function exercise(t,mode) {
  const root=await mkdtemp(path.join(tmpdir(),'triad-assess-'));
  const store=new NexusStore(root);
  await store.init();
  const room=store.getRoom('room-main-collab');
  t.after(async()=>{
    await store.flush(true);
    await rm(root,{recursive:true,force:true,maxRetries:2});
  });
  const page=['browser','regression','multiline','broken'].includes(mode);
  const requireAll=['multiline','broken'].includes(mode);
  const files=page?['index.html','price.cjs']:['price.cjs'];
  const owner=room.workspaceDir;
  await store.updateRoomConfig(room.id,{memberIds:requireAll?['agy','codex','dsh']:['agy','codex'],pinnedCommanderId:'agy',autoPeerReview:true,allMembers:requireAll});
  await writeFile(path.join(owner,'base.cjs'),"require('node:assert/strict').equal(require('./price.cjs')(1),100)");
  await writeFile(path.join(owner,'edge.cjs'),"require('node:assert/strict').equal(require('./price.cjs')(10),900)");
  await writeFile(path.join(owner,'small.cjs'),"const price=require('./price.cjs');console.log([price(1),price(9)].join(','))");
  let writes=0;
  const bad='module.exports=n=>n>10?n*90:n*100';
  const good=bad.replace('>10','>=10');
  const run=(cwd,script)=>spawnSync(process.execPath,[script],{cwd,encoding:'utf8',windowsHide:true});
  const engine=new CollabEngine({store,arsenal:{formatSharedArsenalPrompt:()=>''},discoverNativeServices:()=>[],
    researchProject:async()=>({queries:[]}),
    checkBrowser:async spec=>{
      if(!spec.scenarios)return {status:'passed',checks:{desktop:1280}};
      assert.ok(spec.scenarios.every(s=>!('expected' in s)));
      const current=await readFile(path.join(spec.root,'price.cjs'),'utf8');
      const actual=mode==='regression' && spec.root===owner ? '110元' : current===good?'9元':'10元';
      return {status:'observed',cases:[{index:0,status:'observed',actual}]};
    },
    invokeAgent:async o=>{
      const role=room.messages.findLast(m=>m.senderId===o.agentId && m.streaming)?.roleTag;
      const check=script=>{
        const p=run(o.workspaceDir,script);
        o.onStreamUpdate({stepUpdate:{id:script,command:'node '+script,exitCode:p.status,status:p.status?'error':'done',output:p.stdout}});
        return p.status;
      };
      if(role==='拆分任务')return {text:'<TASKS_JSON>'+JSON.stringify([{key:'calc',title:'计价',description:'实现计价',
        files,assignee:'agy',reviewer:'codex',acceptance:'node base.cjs'}])+'</TASKS_JSON>'};
      if(role.startsWith('独立出题'))return {text:page?'[[CASE: UI:+单品*10,刷新,应付 | 9元]] [[CASE: 标题 | 有]]':'[[CASE: 1件 | 100]] [[CASE: 9件 | 900]]'};
      if(/^(执行|修改)/.test(role)){
        writes++;
        const code=requireAll?good:writes===1 || mode==='same'?bad:mode==='comment'?bad+' // fixed':good;
        if(requireAll)return {text:'<FILES_JSON>'+JSON.stringify([{file:'price.cjs',content:code},{file:'index.html',content:'<h1>标题</h1>'}])+'</FILES_JSON>'};
        if(page)await writeFile(path.join(o.workspaceDir,'index.html'),'<h1>标题</h1>');
        await writeFile(path.join(o.workspaceDir,'price.cjs'),code);
        check('base.cjs');
        return {text:'[[RESULT: verified]] [[VERIFY: node base.cjs]]'};
      }
      if(role.startsWith('复核') || role.startsWith('接力复核')){
        if(page)return {text:'[[REVIEW: pass]] [[ACTUAL: 9元]] [[ACTUAL: 有]]'};
        check('small.cjs');
        return {text:'[[REVIEW: pass]] [[ACTUAL: 100]] [[ACTUAL: 900]]'};
      }
      if(role.startsWith('回应复核') || role==='核对集成问题')return {text:'[[RESPONSE: accept]] [[EVIDENCE: 十件应打九折]]'};
      if(role==='集成验收') {
        if(requireAll)return {text:mode==='multiline'?'[[DELIVERY: pass]]\n[[EVIDENCE: price.cjs 达到临界值时\n十件只收 900 分。]]':'[[DELIVERY: pass]] [[EVIDENCE: 通过]]'};
        if(writes===1 && check('edge.cjs'))return {text:'[[DELIVERY: revise]] [[FINDING: price.cjs 漏掉等号]] [[EVIDENCE: 十件收了1000分]] [[OWNER: calc]]'};
        check('base.cjs');return {text:'[[DELIVERY: pass]] [[VERIFY: node base.cjs]]'};
      }
      throw Error(role);
    }});
  await engine.handleUserMessage(room.id,{content:'交付 '+files.join(' 和 ')+'。满十件打九折。必须通过 node base.cjs。'+(requireAll?'禁止联网。':''),dispatchStyle:'project'});
  for(let i=0;i<1000 && engine.isRoomBusy(room.id);i++)await wait(20);
  assert.equal(engine.isRoomBusy(room.id),false);
  return {room,run:room.lastRun,engine,writes,edge:run(owner,'edge.cjs').status};
}

test('集成失败后仅加注释或原样提交均不算修复，原题在最终目录必须通过',async t=>{
  for(const variant of ['same','comment','correct']){
    const {run,writes,edge}=await exercise(t,variant);
    assert.equal(writes,2,run.summary);
    assert.equal(run.result,variant==='correct'?'verified':'incomplete',run.summary);
    assert.equal(edge,variant==='correct'?0:1);
    assert.equal(run.integrationChecks[0].command,'node edge.cjs');
    if(variant==='correct') {
      assert.equal(run.integrationChecks[0].exitCode,0);
      assert.equal(run.cooperation.improvements.length,1);
    } else assert.ok(!run.cooperation && !run.summary.includes('已修复并复测'));
  }
});

test('平台实测推翻口头通过，触发修复并复验。正式目录回归或人工改动后撤回改进声明',async t=>{
  for(const variant of ['browser','regression']){
    const {room,engine,run,writes}=await exercise(t,variant);
    assert.equal(writes,2,run.summary);
    assert.equal(run.result,variant==='browser'?'verified':'incomplete',run.summary);
    if(variant==='browser'){
      assert.equal(run.cooperation.improvements.length,1);
      assert.equal(run.cooperation.improvements[0].before,'10元');
      assert.equal(run.cooperation.improvements[0].after,'9元');
      await writeFile(path.join(room.workspaceDir,'price.cjs'),'module.exports=()=>0');
      await engine.refreshDelivery(room);
      assert.equal(run.result,'incomplete');
    }
    assert.equal(run.cooperation,null);
  }
});

test('三人组保留跨行集成证据，空泛的通过不算第三席独立核验',async t=>{
  const {run}=await exercise(t,'multiline');
  assert.equal(run.result,'verified',run.summary);
  assert.equal(run.integration.verifier,'dsh');
  assert.match(run.integration.evidence,/十件只收/);
  const missing=await exercise(t,'broken');
  assert.equal(missing.run.result,'incomplete',missing.run.summary);
});
