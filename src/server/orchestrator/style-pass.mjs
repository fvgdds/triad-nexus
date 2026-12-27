import path from 'node:path';
import {readFile} from 'node:fs/promises';
import {fileVersions,matchVersions} from './task-files.mjs';

// A targeted visual iteration keeps the accepted behavior, script and image
// bytes. Only the page owner may submit a stylesheet and exact visible copy.
export function styleOnly(task) {
  return !!task.entry && !task.readOnly && !task.exclusive &&
    /(?:只|仅)(?:做|调整|修改|优化|改动|改)?(?:页面|网页|前端|界面)?(?:视觉|样式|排版|版式)|视觉精修|样式精修/.test(task.originalRequest || '') &&
    !/禁止.{0,6}(?:修改|调整)(?:样式|视觉)|仅审查|只读|不改(?:动)?界面/.test(task.originalRequest);
}

const tag='<style id="triad-appearance">';
export function styleResponse(html,raw,append=false) {
  if(append && /<TRIAD_COPY>/i.test(raw))throw Error('局部返工仅接受样式');
  const css=[...raw.matchAll(/<TRIAD_STYLE>([\s\S]*?)<\/TRIAD_STYLE>/g)];
  if(css.length!==1 || raw.includes('<TRIAD_FILE') || raw.includes('<FILES_JSON>'))throw Error('请只返回一份完整样式');
  let rules=css[0][1].replace(/\/\*[\s\S]*?\*\//g,'').trim();
  if(!rules || rules.length>28000 || !rules.includes('{') || /[<\\\0]|@import\b|url\s*\(|image-set\s*\(|expression\s*\(|\/\*/i.test(rules))
    throw Error('样式必须是完整的本地 CSS，不能加入外部资源、转义或标记');
  const segments=raw.replace(css[0][0],'');
  const changes=[...segments.matchAll(/<TRIAD_COPY>([^\n<>|]+)\|([^\n<>|]+)<\/TRIAD_COPY>/g)];
  if(changes.length>12 || changes.length!==(segments.match(/<TRIAD_COPY>/g)||[]).length)throw Error('文案替换格式无效');
  for(const [,a,b] of changes) {
    const orig=a.trim(),next=b.trim();
    const plain=s=>s.length>0 && s.length<=80 && /^[\p{L}\p{N} .,!?:·—，。；、：！？（）()\-]+$/u.test(s) && /\p{Script=Han}/u.test(s);
    const matches=[...html.matchAll(/>([^<>]*)</g)].filter(m=>m[1].trim()===orig);
    if(!plain(orig) || !plain(next) || matches.length!==1)throw Error('找不到唯一的可见文案 · '+orig.slice(0,50));
    const offset=matches[0].index+1+matches[0][1].indexOf(orig);
    html=html.slice(0,offset)+next+html.slice(offset+orig.length);
  }
  const at=html.indexOf(tag);
  if(append && at<0)throw Error('入选稿缺少可追加样式');
  if(at>=0) {
    const end=html.indexOf('</style>',at);
    if(end<0 || html.indexOf(tag,at+1)>=0)throw Error('原样式边界不唯一');
    if(append) {
      const prior=html.slice(at+tag.length,end).trim();
      if(!prior || rules.length>5000 || prior.length+rules.length>38000)throw Error('局部样式超过限制');
      rules=prior+'\n'+rules;
    }
    html=html.slice(0,at)+html.slice(end+'</style>'.length);
  }
  if((html.match(/<\/head\s*>/gi)||[]).length!==1)throw Error('需要唯一的 head 结束标签');
  return html.replace(/<\/head\s*>/i,tail=>tag+'\n'+rules+'\n</style>\n'+tail);
}

export async function styleFile(root,entry,raw,append=false) {
  const before=await fileVersions(root,[entry]);
  const original=await readFile(path.join(root,entry),'utf8');
  if(Buffer.byteLength(original)>200000 || original.includes('\0'))throw Error('页面过大或非文本，不能做局部精修');
  const content=styleResponse(original,raw,append);
  await matchVersions(root,before);
  return '<FILES_JSON>'+JSON.stringify([{file:entry,content}])+'</FILES_JSON>';
}

export const styleGuide=[
  '这次是已有网页的视觉精修。平台保留现有 HTML、脚本、离线图稿和功能。你提供完整的覆盖样式和必要的可见文案更正。',
  '输出 <TRIAD_STYLE>纯 CSS</TRIAD_STYLE>，平台会替换上次同名精修样式或在 head 末尾添加。不要返回文件块、注释、外部资源、url()、反斜杠、左尖括号或解释。可用 CSS 子选择器 > 限定直接子元素，检查选择器是否误伤同类嵌套元素。不得隐藏操作、明细或伪造状态。',
  '样式建议约 5000 字符，聚焦图文构图、用色和交互。可另写 <TRIAD_COPY>原文|新文</TRIAD_COPY>，原文必须是 HTML 标签之间仅出现一次的整段文本，也适用于脚本中拼接的静态 HTML。优先只改跨设备方向误导和主按钮文案。请勿改动含有子标签的文本、价格、促销和实际业务数据。只用汉字、数字、字母、空格和常见中文标点。',
  '遵守原始风格与素材要求。用字体、字重、对齐和间距区分标题、可操作项和辅助信息。避免多个金额或次要操作与核心结果争用最高强调色，不能用 CSS 补造业务状态。先找出当前画面上最明显的设计问题，把最值得记住的场景真正融入页面。大图若左侧留白，可让标题与右侧主景共用一幅宽画，去掉相框、上下白边和多余的分隔线。展示内容重视物件大小与形体，控件区用稳定的对齐、色彩层级和舒服的热区取代重边框。不要排成表格皮肤。保留独有的细节，适当设计选中、按下、空单、焦点与禁用状态。',
  '手机和桌面要各自完成构图。手机仍要能认出主题和每幅近景，优先利用屏内闲置空间扩大主体并保住主操作，重点区域避免裁掉主体。检查隐藏属性、文本换行、小屏重排和键盘焦点，不更改操作顺序。'
].join('\n');
