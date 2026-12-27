import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {writeFile, readFile, mkdtemp, mkdir, rm} from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import {NexusStore} from '../src/server/store.mjs';
import {CollabEngine} from '../src/server/orchestrator/collab-engine.mjs';
import {artIntent,artPartner,artReceipt,parseArtwork,staticSvg,embedArtwork,compactArtwork} from '../src/server/orchestrator/page-art.mjs';
import {reviewScreens,layoutGuidance} from '../src/server/orchestrator/visual-review.mjs';
import {retainArtwork} from '../src/server/orchestrator/page-art.mjs';
import {applyFileResponse} from '../src/server/orchestrator/candidate.mjs';
import {browserCheck} from '../src/server/orchestrator/browser-check.mjs';
import {styleOnly,styleResponse,styleFile} from '../src/server/orchestrator/style-pass.mjs';

const svg='<svg viewBox="0 0 144 100"><defs><linearGradient id="h"><stop offset="0%" stop-color="#416795"/><stop offset="1" stop-color="#0f1a4e"/></linearGradient></defs><path fill="url(#h)" d="M0 0 H144 V100 H0 Z"/></svg>';
const proposal='<DIRECTION>午夜蓝，星轨横穿页首</DIRECTION><ART key="sky" subject="观星台">'+svg+'</ART>';
const goal='做一张天文馆活动预约网页成品，交付 index.html。禁止联网。';
const task={entry:'index.html',files:['index.html'],originalRequest:goal,reviewer:'codex',browserReady:{status:'passed'}};
const input={room:{autoPeerReview:true},members:['codex','agy'],author:'agy',available:()=>true,task};
const art=parseArtwork(proposal,'codex');
async function directory(t) {
  const root=await mkdtemp(path.join(tmpdir(),'triad-art-test-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  return root;
}

test('视觉共创沿用名单、禁令和交付范围，普通修复、纯文字、单人不加轮次',()=>{
  assert.equal(artPartner(input),'codex');
  assert.equal(artPartner({...input,members:['agy','dsh'],available:id=>id==='codex'}),null);
  for(const override of [{members:['agy']},{available:()=>false},{existing:true},{images:[{}]},
    {room:{autoPeerReview:false}},{room:{autoPeerReview:true,pageArtwork:false}}])assert.equal(artPartner({...input,...override}),null);
  for(const override of [{readOnly:true},{exclusive:true},{checkpoint:{}},{repairIssue:'逻辑失误'},{resumeReview:true},
    {requiredTools:['tool']},{browserReady:{status:'environment'}},{files:['a.html','b.html']}])
    assert.equal(artPartner({...input,task:{...task,...override}}),null);
  for(const goal of ['纯文字成品','不要配图，做成品','品牌成品，禁止使用SVG','照原图优化视觉','好看的摄影网站','只修复功能','图片生成，精美成品'])
    assert.notEqual(artIntent({...task,originalRequest:goal}),'illustration');
  assert.equal(artPartner({...input,existing:true,task:{...task,originalRequest:'重新设计视觉'}}),'codex');
});

test('图稿只能是静态矢量，拒收外链、非绘制内容、损坏标签和越限数据',()=>{
  assert.ok(staticSvg(svg).includes('xmlns='));
  for(const data of ['<svg/>',svg+svg,svg.slice(0,-2),svg.replace('url(#h)','url(#bad)'),
      svg.replace('url(#h)','url(https://example.org)'),svg.replace('<path','<path style="display:none"'),
      svg.replace('<path','<image href="other.png"'),svg.replace('<path','<script/> <path'),
      svg.replace('<path','<path onload="test()"'),svg.replace('d="M','d="'+'1'.repeat(26000)+'M')])
    assert.equal(staticSvg(data),null);
  assert.equal(parseArtwork(proposal+proposal,'agy').pieces.length,1);
  assert.equal(parseArtwork(proposal.replace('sky','../sample'),'agy').pieces.length,0);
});

test('限定 HTML 中的标记映射可逆，不接收额外文件，无效引用不会留下半份交付',async t=>{
  const root=await directory(t);
  const html='<img alt="" src="{{art:sky}}">';
  const body='<FILES_JSON>'+JSON.stringify([{file:'index.html',content:html}])+'</FILES_JSON>';
  const apply=data=>applyFileResponse(root,['index.html'],data,(_,s)=>embedArtwork(s,art));
  await assert.rejects(apply(body.replace('sky','missing')),/插图标识/);
  await assert.rejects(readFile(path.join(root,'index.html')),/ENOENT/);
  await assert.rejects(apply(body.replace('index.html','item.html')),/未获准/);
  await apply(body);
  const written=await readFile(path.join(root,'index.html'),'utf8');
  assert.match(written,/src="data:image\/svg\+xml;base64,/);
  assert.equal(compactArtwork(written,art),html);
});

test('首屏按图稿摘要计一次，过期或未呈现的图像不算贡献，记录不含图片字节',()=>{
  const image={digest:art.pieces[0].digest,width:144,height:100};
  const a=artReceipt(art,{desktop:{artwork:[image]},mobile:{artwork:[image]}});
  assert.equal(a.visible,1);
  assert.equal(a.pieces[0].sizes.mobile.width,144);
  assert.doesNotMatch(JSON.stringify(a),/base64/);
  assert.equal(artReceipt(a,{desktop:{artwork:[{...image,digest:'other'}]}}).visible,0);
});

test('改已有大页面可无损还原图稿，保留素材不会改变新图署名',()=>{
  const media={pieces:[]};
  const html=' '.repeat(36000)+'<img src="'+art.pieces[0].url+'">';
  const compact=retainArtwork(html,media);
  assert.match(compact,/\{\{art:kept-/);
  assert.equal(embedArtwork(compact,media),html);
  assert.equal(media.pieces[0].kept,true);
  const js='const image="'+art.pieces[0].url+'"';
  const js2=retainArtwork(js,media);
  assert.equal(media.pieces.length,1);
  assert.equal(embedArtwork(js2,media),js);
  assert.equal(art.pieces[0].kept,undefined);
});

test('实测指向主操作和裁切位置，功能请求不会收到擅自改版指令',()=>{
  const report={status:'passed',checks:{mobileAction:{visible:false,items:['甲','乙'],width:390,height:844,bottom:1092},
    visualLayout:{mobile:{cropped:[{x:20,y:15,lossPercent:53}]}}}};
  assert.match(layoutGuidance(task,report),/1092px.*260px/);
  assert.match(layoutGuidance(task,report),/lossPercent.*53/);
  assert.equal(layoutGuidance({...task,originalRequest:'只改逻辑，保留原有设计'},report),'');
});

test('仅在视觉精修指令下应用局部 CSS，脚本与图像保留，不重复叠写样式',async t=>{
  const root=await directory(t);
  assert.equal(styleOnly({...task,originalRequest:'只做视觉精修，保留原逻辑'}),true);
  assert.equal(styleOnly(task),false);
  const html='<html><head></head><body><img src="'+art.pieces[0].url+'"><p>请在左侧点单</p><script>let total=3300</script></body></html>';
  const css='<TRIAD_STYLE>p{color:#345}</TRIAD_STYLE>';
  const next=styleResponse(html,css+'\n<TRIAD_COPY>请在左侧点单|请点单</TRIAD_COPY>');
  const nested=styleResponse('<head></head><span>满减礼遇：原价满 <strong>39 元</strong> 每单立减 <b>6 元</b></span>',
    css+'\n<TRIAD_COPY>满减礼遇：原价满|单笔满</TRIAD_COPY>');
  assert.match(nested,/单笔满 <strong>39 元<\/strong>/);
  assert.ok(next.includes(art.pieces[0].url));
  assert.match(next,/<p>请点单<\/p><script>let total=3300/);
  const last=styleResponse(next,css.replace('#345','#333'));
  assert.equal(last.split('triad-appearance').length,2);
  assert.doesNotMatch(last,/#345/);
  await writeFile(path.join(root,'index.html'),html);
  await applyFileResponse(root,['index.html'],await styleFile(root,'index.html',css));
  assert.equal(await readFile(path.join(root,'index.html'),'utf8'),styleResponse(html,css));
  for(const bad of ['<script>','@import "a"','url(https://example.org)','</style>',String.raw`\@hidden`])
    assert.throws(()=>styleResponse(html,css.replace('#345',bad)));
  assert.throws(()=>styleResponse(html,css+'<TRIAD_COPY>找不到|测试</TRIAD_COPY>'));
});

test('每个设备只传一张当前版本首屏，禁传要求优先',async t=>{
  const root=await directory(t);
  const info={...task,runId:'r',id:'test'};
  const dir=path.join(root,'browser-checks','r','test','1');
  await mkdir(dir,{recursive:true});
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRMEAAAAASUVORK5CYII=','base64');
  for(const name of ['mobile-order','desktop','desktop-viewport','mobile-viewport'])await writeFile(path.join(dir,name+'.png'),png);
  assert.deepEqual((await reviewScreens(root,info,1,true)).map(x=>x.name),['desktop-viewport.png','mobile-viewport.png']);
  assert.deepEqual(await reviewScreens(root,{...info,originalRequest:'不要上传截图'},1,true),[]);
});

async function project(t,mode) {
  const root=await directory(t),store=new NexusStore(root);
  await store.init();
  const room=store.getRoom('room-main-collab');
  const calls=[];
  await store.updateRoomConfig(room.id,{memberIds:['agy','codex'],pinnedCommanderId:'agy',autoPeerReview:true,pageArtwork:mode!=='off'});
  const engine=new CollabEngine({store,arsenal:{formatSharedArsenalPrompt:()=>''},discoverNativeServices:()=>[],
    researchProject:async()=>({queries:[]}),checkBrowser:async spec=>{
      if(spec.probe)return {status:'passed'};
      const real=(await readFile(path.join(spec.root,'index.html'),'utf8')).includes(art.pieces[0].url);
      const images=real && (mode!=='stale' || spec.root!==room.workspaceDir) ?
        [{digest:art.pieces[0].digest,width:144,height:100}]:[];
      return {status:'passed',checks:{visualLayout:{desktop:{artwork:images}}}};
    }});
  engine.daemonPool={capabilities:{codex:{image:true}},getModelDisplayLabel:id=>id,resetRoomSessions:async()=>{},
    runTurn:async o=>{
    const role=room.messages.findLast(m=>m.senderId===o.agentId && m.streaming)?.roleTag;
      calls.push({role,...o});
      if(role==='拆分任务')return {text:'<TASKS_JSON>'+JSON.stringify([{key:'ui',title:'预约活动',description:'观星预约页面',
        files:['index.html'],assignee:'agy',reviewer:'codex',acceptance:'预约日期和场次可见'}])+'</TASKS_JSON>'};
      if(role.startsWith('视觉共创')) {
        if(mode==='slow') {
          o.onStreamUpdate({fullText:proposal+'<ART key="tiny" subject="半幅"><svg'});
          throw Error('客户端回合超时');
        }
        if(mode==='failure')throw Error('暂不能返回');
        return {text:proposal};
      }
      if(role.startsWith('独立出题'))return {text:'[[CASE: 日期 | 可见]]\n[[CASE: 场次 | 可见]]'};
      if(role.startsWith('执行')) {
        const artTag=o.prompt.includes('{{art:sky}}')?'<img src="{{art:sky}}" alt="">':'';
        return {text:'<TRIAD_FILE path="index.html">\n<h1>观星预约 · 日期与场次</h1>'+artTag+'\n</TRIAD_FILE>'};
      }
      if(role.startsWith('复核'))return {text:'[[REVIEW: pass]] [[ACTUAL: 可见]] [[ACTUAL: 可见]]'};
      throw Error(role);
    }};
  await engine.handleUserMessage(room.id,{content:goal,dispatchStyle:'project'});
  for(let i=0;i<800 && engine.isRoomBusy(room.id);i++)await wait(15);
  await store.flush(true);
  assert.equal(room.lastRun?.result,'verified',room.lastRun?.summary);
  const html=await readFile(path.join(room.workspaceDir,'index.html'),'utf8');
  return {calls,html,room,task:room.tasks.at(-1)};
}

test('队友交付图稿，主创排版，出题隔离，终稿按实际展示统计且不冒称修复',async t=>{
  const {room,task,calls,html}=await project(t,'ok');
  const draw=calls.find(c=>c.artworkTurn),write=calls.find(c=>c.role.startsWith('执行'));
  assert.equal(draw.agentId,'codex');
  assert.equal(draw.readOnly,true);
  assert.deepEqual(draw.mcpConfigs,[]);
  assert.equal(write.agentId,'agy');
  assert.notEqual(draw.workspaceDir,write.workspaceDir);
  assert.match(write.prompt,/午夜蓝/);
  assert.doesNotMatch(calls.find(c=>c.role.startsWith('独立出题')).prompt,/午夜蓝|base64,/);
  assert.match(html,/data:image\/svg\+xml;base64,/);
  assert.equal(task.artwork.visible,1);
  assert.equal(room.lastRun.cooperation.improvements.length,0);
  assert.doesNotMatch(JSON.stringify(task.artwork),/base64/);
});

test('绘图关掉和调用失败时保留主创，超时仅使用已结束的有效画幅',async t=>{
  for(const mode of ['off','failure','slow','stale']){
    const {calls,task,html}=await project(t,mode);
    assert.equal(calls.filter(c=>c.artworkTurn).length,mode==='off'?0:1);
    assert.equal(task.artwork?.visible || 0,mode==='slow'?1:0);
    if(mode==='slow'){
      assert.equal(task.artwork.partial,true);
      assert.equal(task.artwork.pieces.length,1);
    }
    assert.doesNotMatch(html,/\{\{art:|半幅/);
  }
});

test('真实 Chromium 区分唯一应收、同时出现两种金额和顾客实收',{skip:process.env.TRIAD_TEST_BROWSER!=='1'},async t=>{
  const root=await directory(t);
  for(const [text,status] of [['应收金额 ¥12','observed'],['应收 ¥12<br>应付 ¥9','pending'],['实收 ¥12','pending']]){
    await writeFile(path.join(root,'index.html'),'<meta charset="UTF-8"><p>'+text+'</p><button>测试</button>');
    const result=await browserCheck({root,entry:'index.html',screens:path.join(root,'test'),
      scenarios:[{index:0,steps:[{action:'reload'}],target:'应付'}]});
    assert.equal(result.cases[0].status,status,JSON.stringify(result));
  }
});

test('已有网页精修只改入口，脚本随交付验收但不能被替换',async t=>{
  const root=await directory(t),store=new NexusStore(root);
  await store.init();
  const room=store.getRoom('room-main-collab');
  await store.updateRoomConfig(room.id,{memberIds:['agy','codex'],leadId:'codex',autoPeerReview:true});
  const file=name=>path.join(room.workspaceDir,name);
  const source='<html><head></head><body><h1>夜间观测</h1><p>左侧报名</p><script src="model.js"></script></body></html>';
  await writeFile(file('index.html'),source);
  await writeFile(file('model.js'),'globalThis.price=880');
  await writeFile(file('check.cjs'),'require("./model.js");require("node:assert/strict").equal(price,880)');
  const roles=[];
  const engine=new CollabEngine({store,arsenal:{formatSharedArsenalPrompt:()=>''},researchProject:async()=>({queries:[]}),
    checkBrowser:async()=>({status:'passed',checks:{visualLayout:{mobile:{artwork:[]}}}}),
    invokeAgent:async o=>{
      const role=room.messages.findLast(m=>m.senderId===o.agentId && m.streaming)?.roleTag;
      roles.push(role);
      if(role.startsWith('执行')){
        assert.equal(o.agentId,'codex');
        assert.match(o.prompt,/TRIAD_STYLE/);
        return {text:'<TRIAD_STYLE>h1 {color: teal}</TRIAD_STYLE>\n<TRIAD_COPY>左侧报名|立即报名</TRIAD_COPY>'};
      }
      if(role.startsWith('独立出题'))return {text:'[[CASE: 标题 | 可见]]\n[[CASE: 报名 | 可见]]'};
      if(role.startsWith('复核'))return {text:'[[REVIEW: pass]] [[ACTUAL: 可见]] [[ACTUAL: 可见]]'};
      throw Error(role);
    }});
  await engine.handleUserMessage(room.id,{content:'网页视觉精修，交付 index.html 和 model.js。只修改 index.html。禁止联网。必须通过 node check.cjs。',dispatchStyle:'project'});
  for(let i=0;i<1000 && engine.isRoomBusy(room.id);i++)await wait(15);
  await store.flush(true);
  assert.equal(room.lastRun?.result,'verified',room.lastRun?.summary+roles);
  assert.equal(roles.includes('拆分任务'),false);
  assert.equal(await readFile(file('model.js'),'utf8'),'globalThis.price=880');
  assert.match(await readFile(file('index.html'),'utf8'),/立即报名/);
  assert.deepEqual(room.tasks.at(-1).appliedFiles,['index.html']);
  assert.equal(room.tasks.at(-1).stylePass.agent,'codex');
});
