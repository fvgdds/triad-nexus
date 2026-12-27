// Declarative input only. Review messages cannot inject JavaScript, URLs or selectors.
const amount = /^(?:读取|查看|核对|读)?(?:页面|订单)?(应付金额|应付|实付|原价合计|原价|优惠金额|优惠|小计|总计|合计|总价)$/u;
const change = /^(添加|加入|增加|减去|减少|移除|\+|-)?(?:(\d{1,2})[杯份件个张瓶盒]|)([\p{L}·]{1,20}?)(?:[×*x]?(\d{1,2})[杯份件个张瓶盒次]?)?$/u;
export function reviewScenario(input) {
  // Each step must be understood; never discard a condition and report a partial test as successful.
  const parts=input.normalize('NFKC').replace(/\s/g,'').replace(/^(?:UI|操作):/i,'')
    .replace(/后刷新(?:页面)?/g,',刷新').replace(/[。.]$/,'').split(/[、,;→]/u);
  const target=amount.exec(parts.pop())?.[1];
  if(!target || !parts.length || parts.length>10)return null;
  const steps=[];
  let direction, count=0, hasAddition=false;
  for (const part of parts) {
    if (/^刷新(?:页面)?$/.test(part)) {
      steps.push({action:'reload'});
      direction=null;
      continue;
    }
    if (/^(?:一键)?清空(?:当前)?(?:购物车|订单|本单|全部)?$/.test(part)) {
      if(!hasAddition)return null;
      steps.push({action:'clear'});
      direction=null;
      hasAddition=false;
      continue;
    }
    if (/^撤销(?:清空|上一步|上次清空)?$/.test(part)) {
      if(steps.at(-1)?.action!=='clear')return null;
      steps.push({action:'undo'});
      hasAddition=true;
      continue;
    }
    // Do not interpret unsupported actions such as 清空*2 as a repeated product.
    if (/^(?:一键清空|清空|撤销|刷新)/.test(part))return null;
    const match=change.exec(part);
    if(!match)return null;
    const [,verb,lead,name,tail]=match;
    if(verb) direction=['-','减少','减去','移除'].includes(verb)?'minus':'plus';
    if(!direction || (lead && tail) || (!verb && !lead && !tail))return null;
    const times=Number(lead||tail||1);
    if(!times || (count+=times)>24)return null;
    if(direction==='plus')hasAddition=true;
    steps.push({action:direction,name,times});
  }
  return count ? {steps,target} : null;
}

// Only the declared pricing interface is callable. Arguments and returned
// fields are data, never strings to evaluate as JavaScript.
export function reviewScenarios(cases, goal='') {
  const pricing=/\bglobalThis\.quote\s*\(/.test(goal) && /整数分|以分为单位|单位为分/.test(goal);
  return cases.map(({input},index)=>{
    if(pricing){
      const call=/^(?:调用)?(?:globalThis\.)?quote\((\d{1,4}),(\d{1,4}),(\d{1,4})\)\.(subtotal|discount|total)$/.exec(input.replace(/\s/g,''));
      if(call)return {index,quote:{args:call.slice(1,4).map(Number),field:call[4]}};
    }
    const parsed=reviewScenario(input);
    return parsed && {index,...parsed};
  }).filter(Boolean).slice(0,6);
}

// A REPL label identifies the tool, not a failed shell assertion. Only a
// missing binding for the declared API is recoverable, and only following a
// successful tool retry and a fresh, version-checked replay of every case.
export function retryableProbe(steps, scenarios, count) {
  if (!count || scenarios.length!==count || !scenarios.some(s=>s.quote)) return false;
  const failed=steps.filter(s=>s.status==='error' || Number(s.exitCode)>0);
  return failed.length>0 && failed.every(step=>step.mcpServer==='node_repl' &&
    step.mcpTool==='js' && step.exitCode==null &&
    /^(?:(?:Type|Reference)Error:\s*)?(?:globalThis\.)?quote is not (?:a function|defined)\s*$/i.test(
      String(step.output||'').split(/\r?\n/)[0]) &&
    !/AssertionError|ERR_ASSERTION|expected\s*[:=]|测试失败/i.test(step.output) &&
    steps.slice(steps.indexOf(step)+1).some(s=>s.mcpServer===step.mcpServer &&
      s.mcpTool===step.mcpTool && s.status==='done' && s.exitCode==null));
}
