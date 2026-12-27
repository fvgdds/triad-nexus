import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {browserCheck} from '../src/server/orchestrator/browser-check.mjs';

const options={skip:process.env.TRIAD_TEST_BROWSER!=='1',timeout:85000};

async function fixture(t,html) {
  const root=await mkdtemp(path.join(tmpdir(),'triad-visual-check-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  await writeFile(path.join(root,'index.html'),'<meta charset="UTF-8">'+html);
  return {root,entry:'index.html',screens:path.join(root,'checks')};
}
async function shot(spec,name,width,height) {
  const data=await readFile(path.join(spec.screens,name+'.png'));
  assert.equal(data.readUInt32BE(16),width,name);
  assert.equal(data.readUInt32BE(20),height,name);
  return data;
}

test('真实 Chromium 记录首屏图形和触控区域，裁切提示不阻止交付，也不记录表单内容',options,async t=>{
  const spec=await fixture(t,`
    <style>
      *{margin:0;padding:0}
      svg,canvas,img,button{display:block}
      svg{width:18px;height:18px}
      canvas{width:140px;height:80px}
      button{width:30px;height:22px}
      p{width:50px;white-space:nowrap;overflow:hidden}
      img{width:100px;height:84px}
      @media(max-width:500px){canvas{width:52px;height:72px}}
    </style>
    <svg><circle cx="8" cy="8" r="8"/></svg>
    <img alt="海岸" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='100' height='84'%3E%3Crect width='100' height='84'/%3E%3C/svg%3E">
    <canvas></canvas>
    <div style="width:13px;overflow:hidden"><canvas></canvas></div>
    <div hidden><canvas></canvas></div>
    <div style="opacity:0"><svg></svg></div>
    <p>这行长标题被截断</p><button>试</button>
    <input type="password" value="confidential-1"><textarea>confidential-2</textarea>
    <div style="height:1200px"></div><canvas></canvas>
  `);
  const r=await browserCheck(spec);
  assert.equal(r.status,'passed',r.reason);
  const layout=r.checks.visualLayout;
  assert.ok(layout);
  for(const [device,width,height] of [['desktop',1280,812],['mobile',390,844]]) {
    const v=layout[device];
    assert.equal(v.state,'initial');
    assert.deepEqual(v.viewport,{width,height});
    assert.deepEqual(v.graphics.byType,{svg:1,img:1,canvas:2});
    assert.equal(v.graphics.count,4);
    assert.equal(v.graphics.largeCount,device==='desktop'?2:1);
    assert.ok(v.graphics.largest.some(g=>g.type==='img'&&g.width===100&&g.height===84));
    assert.ok(v.graphics.largest.some(g=>g.type==='canvas'&&g.visibleWidth===13));
    assert.ok(v.controls.under24>=1 && v.controls.under44>=1);
    assert.equal(v.clippedText.count,1);
    assert.doesNotMatch(JSON.stringify(v),/confidential|这行长标题|password/);
    await shot(spec,device+'-viewport',width,height);
    await readFile(path.join(spec.screens,device+'.png'));
  }
  const compare=await browserCheck({...spec,screens:undefined,compare:true});
  assert.equal(compare.status,'passed');
  assert.equal(compare.checks.visualLayout,undefined);
  const original=await shot(spec,'mobile-viewport',390,844);
  const entry=path.join(spec.root,spec.entry);
  await writeFile(entry,(await readFile(entry,'utf8')).replaceAll('confidential','different'));
  const changed=await browserCheck(spec);
  assert.equal(changed.status,'passed');
  assert.deepEqual(await shot(spec,'mobile-viewport',390,844),original);
});

test('首屏取自已实际加购的桌面和手机，下载重置不会覆盖满单取证',options,async t=>{
  const spec=await fixture(t,`
    <button onclick="add()">添加温茶</button>
    <button onclick="add()">添加冰茶</button>
    <button onclick="add()">添加冷饮</button>
    <p id="total">¥0</p><div id="items"></div>
    <a download="receipt.txt" href="data:text/plain,ok" onclick="items.replaceChildren()">下载小票</a>
    <script>
    let n=0;
    function add(){
      document.getElementById("total").textContent="¥"+(++n*18);
      document.getElementById("items").insertAdjacentHTML("beforeend",'<svg width="90" height="80"><rect width="90" height="80" fill="teal"/></svg>');
    }
    </script>
  `);
  const r=await browserCheck({...spec,order:{name:'温茶',cents:1800},mobile:true,
    mobileSample:['温茶','冰茶','冷饮'],download:true});
  assert.equal(r.status,'passed',r.reason);
  assert.ok(r.checks.downloadBytes>0);
  assert.equal(r.checks.visualLayout.desktop.state,'order');
  assert.equal(r.checks.visualLayout.mobile.state,'sampled');
  for(const v of Object.values(r.checks.visualLayout)) {
    assert.equal(v.flow.taps,3);
    assert.equal(v.flow.visible,3);
    assert.ok(v.flow.pathPx>50);
    assert.equal(v.controls.covered,0);
    assert.equal(v.flow.clearBelowAdd,undefined);
  }
  assert.equal(r.checks.visualLayout.desktop.graphics.largeCount,2);
  assert.equal(r.checks.visualLayout.mobile.graphics.largeCount,3);
  const mobile=await shot(spec,'mobile-viewport',390,844);
  assert.notDeepEqual(mobile,await shot(spec,'mobile',390,844));
  assert.deepEqual(mobile,await shot(spec,'mobile-order',390,844));
  assert.notDeepEqual(await shot(spec,'desktop-viewport',1280,812),await shot(spec,'desktop',1280,812));
  const entry=path.join(spec.root,spec.entry);
  await writeFile(entry,(await readFile(entry,'utf8'))+'<style>@media(max-width:500px){button{display:none}}</style>');
  const missing=await browserCheck({...spec,order:{name:'温茶',cents:1800},mobile:true});
  assert.equal(missing.status,'pending');
  assert.equal(missing.checks.visualLayout.desktop.state,'order');
  assert.equal(missing.checks.visualLayout.mobile.state,'initial');
});

test('内嵌 SVG 只给出首屏实际显示的前八项摘要，去掉隐藏、裁掉、屏外或普通图片',options,async t=>{
  const src=i=>'data:image/svg+xml;base64,'+Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="70"><rect width="80" height="70" fill="rgb(0,80,'+i+')"/></svg>'
  ).toString('base64');
  const digest=i=>createHash('sha256').update(src(i),'utf8').digest('hex');
  const img=i=>'<img src="'+src(i)+'">';
  const spec=await fixture(t,`
    <style>
    img{width:84px;height:70px}
    @media(max-width:500px){img{width:42px;height:35px}#wide{display:none}}
    </style>
    <div style="display:none">${img(88)}</div>
    <div style="opacity:0">${img(89)}</div>
    <div style="overflow:hidden;width:0;height:0">${img(90)}</div>
    <div style="position:absolute;top:1200px">${img(91)}</div>
    <span id="wide">${img(0)}</span>
    ${Array.from({length:9},(_,i)=>img(i+1)).join('')}`);
  const r=await browserCheck(spec);
  assert.equal(r.status,'passed',r.reason);
  const {desktop,mobile}=r.checks.visualLayout;
  for(const v of [desktop,mobile]){
    const narrow=v===mobile;
    assert.equal(v.graphics.count,narrow?9:10);
    assert.equal(v.graphics.largeCount,narrow?0:10);
    assert.deepEqual(v.artwork,Array.from({length:8},(_,i)=>({
      digest:digest(i+(narrow?1:0)),width:narrow?42:84,height:narrow?35:70
    })));
    assert.doesNotMatch(JSON.stringify(v),/data:image|PHN2Z|base64/);
  }
});

test('真实 Chromium 记录移动端连续按钮与下方清空，点击列错开后解除提示',options,async t=>{
  const spec=await fixture(t,[
    '<style>button{display:block;width:90px;height:44px}#clear{margin-top:10px}#export{margin-top:80px}</style>',
    '<button onclick="add()">添加温茶</button><button onclick="add()">添加冷饮</button>',
    '<button id="clear">清空订单</button><button id="export" onclick="dl.click()">导出小票</button>',
    '<a download="receipt.txt" id="dl" href="data:text/plain,ok" hidden></a>',
    '<p id="total">¥0</p><script>let n=0;function add(){total.textContent="¥"+(++n*18)}</script>'
  ].join(''));
  const input={...spec,order:{name:'温茶',cents:1800},mobile:true,mobileSample:['温茶','冷饮'],download:true};
  const original=await browserCheck(input);
  assert.equal(original.status,'passed',original.reason);
  const before=original.checks.visualLayout.mobile.flow;
  assert.equal(before.clearBelowAdd,true);
  assert.equal(before.clearOffsetPx,0);
  assert.equal(before.smallest,44);
  const entry=path.join(spec.root,spec.entry);
  await writeFile(entry,(await readFile(entry,'utf8'))+'<style>#clear{margin-left:125px}</style>');
  const after=await browserCheck(input);
  assert.equal(after.status,'passed',after.reason);
  assert.equal(after.checks.visualLayout.mobile.flow.clearBelowAdd,false);
  assert.equal(after.checks.visualLayout.mobile.flow.clearOffsetPx,125);
});

test('双稿过渡宽度检查定位 1024 上沿越界和 320 溢出，不附带文字内容',options,async t=>{
  const spec=await fixture(t,'<style>@media(min-width:821px) and (max-width:1080px){div{position:absolute;top:-3px}} @media(max-width:340px){div{width:401px}}</style><div>不可转存的印章文案</div>');
  const result=await browserCheck({...spec,designWidths:true});
  assert.equal(result.status,'passed',result.reason);
  const scan=result.checks.widthScan;
  assert.deepEqual(scan.map(v=>v.width),[320,768,1024]);
  assert.deepEqual(scan.map(v=>v.topCut),[0,0,1]);
  assert.ok(scan[0].overflow>0);
  assert.doesNotMatch(JSON.stringify(scan),/不可转存/);
});
