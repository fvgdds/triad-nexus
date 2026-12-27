import {styleResponse} from '../src/server/orchestrator/style-pass.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {mkdir,mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import {readBallot,measureDraft,decide,duelEligibility} from '../src/server/orchestrator/design-duel.mjs';
import {designScreens,screenSharingAllowed} from '../src/server/orchestrator/visual-review.mjs';
import {NexusStore} from '../src/server/store.mjs';
import {CollabEngine} from '../src/server/orchestrator/collab-engine.mjs';

const devices=['desktop','mobile'];
const base={desktop:1280,mobile:390,mobileAction:{visible:true,bottom:770},
  visualLayout:Object.fromEntries(devices.map(d=>[d,{viewport:{width:d==='mobile'?390:1280,height:844},
    controls:{count:8,under44:0,under24:0,covered:0},state:'sampled',artwork:[{digest:'1'}],
    flow:{visible:3,taps:3,labels:[2,2,2],smallest:44,clearVisible:true,exportVisible:true,pathPx:240,gapPx:135,clearBelowAdd:false}}]))};
const blank=()=>structuredClone(base);
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRMEAAAAASUVORK5CYII=','base64');
async function folder(t) {
  const dir=await mkdtemp(path.join(tmpdir(),'triad-poll-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}));
  return dir;
}

test('双稿受成员、锁定、开关、交叉验收和截图禁令约束',async t=>{
  const opt={room:{autoPeerReview:true,designDuel:true},authors:['agy','codex'],task:{stylePassOnly:true},baseline:base};
  assert.equal(duelEligibility(opt),'ready');
  for(const p of [{pinned:true},{images:[{}]},{authors:['agy']},{authors:['agy','agy']},{baseline:{}},
      {room:{...opt.room,leadId:'agy'}},{room:{autoPeerReview:true}},{room:{designDuel:true}},
      {task:{stylePassOnly:true,resumeReview:true}},{task:{stylePassOnly:true,originalRequest:'只做一稿'}}])
    assert.notEqual(duelEligibility({...opt,...p}),'ready');
  for(const originalRequest of ['不要发送截图','禁止上传截图','不许截屏','截图不能外发','no screenshots','do not share screenshots'])
    assert.equal(screenSharingAllowed({originalRequest}),false);
  const task={id:'t',runId:'r',entry:'index.html'},root=await folder(t);
  const key='design-'+'e'.repeat(32),dir=path.join(root,'browser-checks/r/t',key);
  await mkdir(dir,{recursive:true});
  await writeFile(path.join(dir,'desktop-viewport.png'),png);
  await writeFile(path.join(dir,'mobile.png'),png);
  assert.deepEqual(await designScreens(root,task,key),[]);
  await writeFile(path.join(dir,'mobile-viewport.png'),png);
  assert.equal((await designScreens(root,task,key)).length,2);
  assert.deepEqual(await designScreens(root,{...task,originalRequest:'禁止传图'},key),[]);
  assert.deepEqual(await designScreens(root,task,'../'+key),[]);
});

test('交换次序还原作者，残缺、双选、未完成和工具票全部无效',()=>{
  const response={rawText:'[[PICK: B]] [[WHY: 标题与金额层级更清晰]]'};
  assert.equal(readBallot(response,['codex','agy']).pick,'agy');
  assert.equal(readBallot(response,['agy','codex']).pick,'codex');
  for(const v of [{error:Error()},{unconfirmed:true},{steps:[{}]},{rawText:'[[PICK: A]]'},
    {rawText:response.rawText.repeat(2)},{rawText:'[[PICK: C]] [[WHY: 看得清楚多了]]'}])
    assert.equal(readBallot({...response,...v},['a','b']),null);
});

test('原图、明细、热区、首屏与清空间距不得靠投票豁免',()=>{
  assert.deepEqual(measureDraft(blank(),base).problems,[]);
  for(const change of [m=>m.flow.labels[0]=1,m=>m.flow.clearVisible=false,m=>m.flow.gapPx=5,m=>m.flow.clearBelowAdd=true,
    m=>m.flow.smallest=28,m=>m.flow=null,m=>m.controls.count--,m=>m.controls.under44++,
    m=>m.controls.covered++,m=>m.artwork=[],m=>m.state='initial',m=>m.viewport.width=360]){
    const sample=blank();change(sample.visualLayout.mobile);
    assert.ok(measureDraft(sample,base).problems.length);
  }
  const a=blank(),b=blank();
  a.widthScan=[{width:1024,topCut:0,overflow:0}];
  b.widthScan=[{width:1024,topCut:1,overflow:0}];
  assert.match(measureDraft(b,a).problems.join(),/1024px/);
  assert.deepEqual(measureDraft(a,b).problems,[]);
  const sample=blank();sample.mobileAction.visible=false;
  assert.ok(measureDraft(sample,base).problems.length);
});

test('平票时先检查操作，再比较有效距离，微小差异和无效票不冒称一致胜出',()=>{
  const drafts=['x','y'].map(agent=>({agent,accepted:true,metrics:measureDraft(blank(),base).metrics,
    frames:{desktop:agent,mobile:agent}}));
  const split=[{pick:'x'},{pick:'y'}];
  drafts[1].metrics.mobile.flow.clearBelowAdd=true;
  assert.match(decide(drafts,split).reason,/避开/);
  drafts[1].metrics.mobile.flow.clearBelowAdd=false;
  drafts[1].metrics.mobile.flow.pathPx=236;
  assert.equal(decide(drafts,split).selected,'x');
  drafts[1].metrics.mobile.flow.pathPx=178;
  assert.equal(decide(drafts,split).selected,'y');
  assert.match(decide(drafts,[{pick:null},{pick:'x'}]).reason,/票据不完整/);
  assert.equal(decide(drafts,[{pick:'x'},{pick:'x'}]).selected,'x');
  drafts[0].accepted=false;
  assert.equal(decide(drafts,[]).selected,'y');
  drafts[1].accepted=false;
  assert.equal(decide(drafts,[]).selected,undefined);
});

async function project(t,mode) {
  const store=new NexusStore(await folder(t));
  await store.init();
  const room=store.getRoom('room-main-collab');
  assert.ok(!room.designDuel);
  await store.updateRoomConfig(room.id,{memberIds:['agy','codex'],pinnedCommanderId:'agy',autoPeerReview:true,
    designDuel:true,leadId:mode==='locked'?'agy':null});
  const file=f=>path.join(room.workspaceDir,f);
  const html='<html><head></head><body><h1>夜航报名</h1><p>日期与场次</p><script src="model.js"></script></body></html>';
  await writeFile(file('index.html'),html);
  await writeFile(file('model.js'),'globalThis.price=880');
  await writeFile(file('check.cjs'),'require("./model.js");require("node:assert/strict").equal(price,880)');
  const trace=[];
  const engine=new CollabEngine({store,arsenal:{formatSharedArsenalPrompt:()=>''},researchProject:async()=>({queries:[]}),
    checkBrowser:async spec=>{
      if(spec.probe)return {status:'passed'};
      const source=await readFile(path.join(spec.root,spec.entry),'utf8');
      const checks=blank();
      if(mode==='repair' && source.includes('plum') && !source.includes('object-fit:contain'))
        checks.visualLayout.desktop.cropped=[{lossPercent:33}];
      if(mode==='cropped' && source.includes('plum'))checks.visualLayout.mobile.clippedText={count:3};
      if(spec.screens) {
        await mkdir(spec.screens,{recursive:true});
        for(const d of devices)await writeFile(path.join(spec.screens,d+'-viewport.png'),
          Buffer.concat([png,Buffer.from(source.includes('plum')?'x':'y')]));
      }
      return {status:'passed',checks};
    }});
  engine.daemonPool={capabilities:{codex:{image:true},agy:{image:true}},getModelDisplayLabel:id=>id,
    resetRoomSessions:async()=>{},runTurn:async o=>{
      const role=room.messages.findLast(m=>m.senderId===o.agentId && m.streaming)?.roleTag;
      trace.push({...o,role});
      if(role.startsWith('独立设计') || role.startsWith('执行')){
        if(mode==='bad')return {text:'<TRIAD_STYLE>h1{color:green}</TRIAD_STYLE><TRIAD_COPY>夜航报名|不应出现</TRIAD_COPY>'};
        return {text:'<TRIAD_STYLE>h1{color:'+(o.agentId==='codex'?'plum':'teal')+'}</TRIAD_STYLE>'};
      }
      if(role.startsWith('双稿盲选')){
        const first=await readFile(o.images[0].filePath);
        return {text:'[[PICK: '+(first.at(-1)===120?'A':'B')+']] [[WHY: 字号对比更清晰直观]]'};
      }
      if(role.startsWith('独立出题'))return {text:'[[CASE: 日期 | 可见]]\n[[CASE: 场次 | 可见]]'};
      if(role.startsWith('修改'))return {text:'<TRIAD_STYLE>img{object-fit:contain}</TRIAD_STYLE>'};
      if(role.startsWith('复核') && mode==='repair' && trace.filter(r=>r.role.startsWith('复核')).length===1)
        return {text:'[[REVIEW: revise]] [[FINDING: 桌面裁切主图]] [[EVIDENCE: 桌面横幅裁切33%]] [[ACTUAL: 可见]] [[ACTUAL: 可见]]'};
      if(role.startsWith('复核'))return {text:'[[REVIEW: pass]] [[ACTUAL: 可见]] [[ACTUAL: 可见]]'};
      throw Error(role);
    }};
  await engine.handleUserMessage(room.id,{content:'网页视觉精修，交付 index.html 和 model.js。只修改 index.html。禁止联网。必须通过 node check.cjs。',dispatchStyle:'project'});
  for(let i=0;i<800 && engine.isRoomBusy(room.id);i++)await wait(15);
  assert.ok(!engine.isRoomBusy(room.id));
  await store.flush(true);
  assert.equal(await readFile(file('model.js'),'utf8'),'globalThis.price=880');
  return {room,trace,card:room.tasks.at(-1),source:await readFile(file('index.html'),'utf8'),html};
}

test('两张相反顺序的四图票选择次席，落盘摘要与入选版一致，原作者另开会话复核',async t=>{
  const {room,trace,card,source}=await project(t,'ok');
  assert.equal(room.lastRun?.result,'verified',room.lastRun?.summary);
  assert.equal(card.assignee,'codex');
  assert.equal(card.reviewer,'agy');
  assert.equal(card.designDuel.reason,'两票一致');
  assert.deepEqual(card.verification.versions,card.designDuel.drafts[1].versions);
  assert.deepEqual(card.appliedFiles,['index.html']);
  assert.match(source,/plum/);
  const votes=trace.filter(o=>o.role.startsWith('双稿盲选'));
  assert.equal(votes.length,2);
  assert.deepEqual(votes[0].images.slice(0,2),votes[1].images.slice(2));
  assert.deepEqual(votes[0].images.slice(2),votes[1].images.slice(0,2));
  for(const o of votes) {
    assert.equal(o.images.length,4);
    assert.doesNotMatch(o.prompt,/teal|plum|群聊记录|独立设计/);
  }
  const review=trace.find(o=>o.role.startsWith('复核'));
  assert.match(review.roomId,/^design-audit-/);
  assert.doesNotMatch(review.prompt,/PICK:|群聊记录/);
});

test('只剩一稿合格时沿用合格者，禁止伪造盲选票',async t=>{
  const {room,trace,card,source}=await project(t,'cropped');
  assert.equal(room.lastRun?.result,'verified');
  assert.match(source,/teal/);
  assert.equal(card.designDuel.votes.length,0);
  assert.match(card.designDuel.drafts[1].reason,/裁切/);
  assert.ok(!trace.some(o=>o.role.startsWith('双稿盲选')));
});
test('两稿越界时不得覆盖原件',async t=>{
  const {room,source,card,html}=await project(t,'bad');
  assert.notEqual(room.lastRun?.result,'verified');
  assert.equal(source,html);
  assert.equal(card.designDuel.selected,undefined);
});
test('指定终稿作者只走原有单稿路径',async t=>{
  const {room,trace,card}=await project(t,'locked');
  assert.equal(room.lastRun.result,'verified');
  assert.ok(card.designDuel.skipped);
  assert.equal(card.assignee,'agy');
  assert.ok(!trace.some(o=>o.role.startsWith('独立设计')||o.role.startsWith('双稿盲选')));
});


test('桌面实测支持复核发现的裁切，保留初选样式，追加局部修订并再次独立复核',async t=>{
  const {room,trace,source,card}=await project(t,'repair');
  assert.equal(room.lastRun?.result,'verified',room.lastRun?.summary);
  assert.equal(trace.filter(o=>o.role.startsWith('独立设计')).length,2);
  assert.equal(trace.filter(o=>o.role.startsWith('回应复核')).length,0);
  const audits=trace.filter(o=>o.role.startsWith('复核'));
  assert.equal(audits.length,2);
  assert.notEqual(audits[0].roomId,audits[1].roomId);
  assert.equal(card.assignee,'codex');
  assert.equal(card.designDuel.repairs[0].reviewer,'agy');
  assert.match(card.designDuel.repairs[0].measurement,/33%/);
  assert.equal(card.browserHistory.length,2);
  assert.match(source,/color:plum/);
  assert.match(source,/object-fit:contain/);
  assert.notDeepEqual(card.firstDraft.versions,card.verification.versions);
  assert.equal(card.unresolved.length,0);
});
test('只在已验证的已有样式上追加局部返工，拒绝外链和文案',()=>{
  const html='<html><head></head><body><h1>茶点</h1></body></html>';
  const css='<TRIAD_STYLE>h1{color:teal}</TRIAD_STYLE>';
  assert.throws(()=>styleResponse(html,css,true));
  const input=styleResponse(html,css);
  assert.throws(()=>styleResponse(input,css+'<TRIAD_COPY>茶点|饮品</TRIAD_COPY>',true));
  assert.throws(()=>styleResponse(input,'<TRIAD_STYLE>h1{background:url(x)}</TRIAD_STYLE>',true));
});
