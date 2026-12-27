import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

const script=fileURLToPath(new URL('./browser-check.py',import.meta.url));
export async function browserCheck(spec,signal) {
  if (spec.screens) await mkdir(spec.screens,{recursive:true});
  return new Promise(resolve=>{
    const child=execFile(process.platform==='win32'?'python':'python3',['-I','-X','utf8',script],
      {cwd:path.dirname(script),windowsHide:true,timeout:35000,signal,maxBuffer:1024*1024},
      (error,stdout,stderr)=>{
        if(!error) {
          try { return resolve(JSON.parse(stdout)); } catch {}
        }
        resolve({status:'environment',reason:String(stderr || error?.message || '未收到浏览器回执').slice(-250)});
      });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify(spec));
  });
}

// Use an explicit menu item and its currency from the request. Never infer a
// price from the page being graded, or a multiplier from a project name.
function orderExample(goal) {
  if (!/收银|点单|购物车|下单|加购/.test(goal)) return;
  for (const match of goal.matchAll(/([\p{L}][\p{L}\d·\-]{0,30}?)\s*[：:￥¥]?\s*(\d+(?:\.\d{1,2})?)\s*(元|分)(?!钟)/gu)) {
    const name=match[1].replace(/^.*(?:菜单固定为|菜单为|商品为|分别为|商品包括|包含|提供|售卖|销售|每份|支持购买)/u,'')
      .replace(/(?:售价|单价|价格|每份|每杯|为)$/u,'');
    if (!name || /满|减|折扣|合计|优惠|应付|起送|门槛|免单|总价|实收|单价|每单|最高|至少|低于|上限/.test(name)) continue;
    const cents=Math.round(Number(match[2])*(match[3]==='元'?100:1));
    if (!Number.isSafeInteger(cents) || cents<=0) continue;
    return {name,cents,persistence:/刷新.{0,12}(?:恢复|保留|仍|记住|不丢)|持久化|本地存储|自动保存|localStorage/i.test(goal)};
  }
}

export function pageSpec(root,entry,goal,screens) {
  const wantsDownload=goal.split(/[，。；、\n]/).some(clause=>
    !/(?:无需|不需要|不支持|禁止|不要|不用)(?:提供)?(?:下载|导出)/.test(clause) &&
    /(?:下载|导出).{0,22}(?:小票|文件|清单|报表|票据|账单|收据|明细|文本|[ct]sv|txt|json|pdf)|可下载|download/i.test(clause));
  const order=orderExample(goal);
  const mobile=/手机|移动端|响应式|mobile/i.test(goal);
  const mobileSample=mobile && wantsDownload && order ? [...new Set([order.name,...goal.split(/[、,，]/)
    .map(s=>orderExample('点单，'+s)?.name).filter(Boolean)])].slice(0,3) : [];
  const textDownload=wantsDownload && /utf[ -]?8.{0,16}(?:文本|小票|收据|txt|csv)|(?:文本|小票|收据|txt|csv).{0,18}utf[ -]?8/i.test(goal);
  const uniqueDownloads=wantsDownload && /(?:文件名|命名).{0,12}(?:不重复|不重名|唯一|不同|不相同|不得重复)|(?:导出|下载).{0,18}(?:不能重名|不重名|不同的文件名)/.test(goal);
  return {root,entry,screens,mobile,mobileSample,requireVisibleDownload:mobile && wantsDownload &&
    /(?:首屏|无需滚动|无需下滑).{0,22}(?:导出|下载)|(?:导出|下载).{0,22}(?:首屏完整可见|无需下滑|无需滚动)/.test(goal) &&
    !/(?:不要求|不必|不用|无需).{0,5}首屏/.test(goal),
    download:wantsDownload,order,textDownload,uniqueDownloads,
    downloadTotals:!!(order && textDownload && /(?:小票|收据).{0,65}(?:三项汇总|原价.{0,5}优惠.{0,5}应付)/.test(goal))};
}

// Verify the declared document set. Interaction steps belong to the entry point,
// while secondary pages must render and load their own resources successfully.
export async function checkPages(check, task, root, goal, screens, signal) {
  const spec=pageSpec(root,task.entry,goal,screens);
  if(task.stylePassOnly && task.designWidths)spec.designWidths=true;
  const others=[...new Set(task.files.filter(f=>/\.html?$/i.test(f) && f!==task.entry))];
  const primary=await check(spec,signal);
  if (!others.length || primary.status!=='passed') return primary;
  const pages=[{entry:task.entry,status:primary.status,checks:primary.checks}];
  const files=new Set(primary.files || []);
  for (const [i,entry] of others.entries()) {
    signal?.throwIfAborted();
    const report=await check({root,entry,mobile:spec.mobile,screens:path.join(screens,'page-'+(i+2))},signal);
    pages.push({entry,status:report.status,checks:report.checks});
    for(const file of report.files||[]) files.add(file);
    if (report.status!=='passed') return {...report,entry,pages,files:[...files]};
  }
  return {...primary,pages,files:[...files]};
}
