const states = {
  waiting: '等待', idle: '待命', running: '执行中', analysis: '分析中',
  review: '复核中', blocked: '受阻', unknown: '待核实', done: '已验证',
  offline: '未连接', excluded: '未参与', connecting: '连接中'
};
const formatTime = (ms) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds >= 60 ? Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') : seconds + ' 秒';
};
const findLast = (items, predicate) => items?.findLast(predicate);
const setText = (node, value) => { if (node.textContent !== value) node.textContent = value; };
const put = (parent, tag, cls, text = '') => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.textContent = text;
  parent.append(node);
  return node;
};

function duration(ms) {
  if (ms > 0 && ms < 1000) return Math.ceil(ms) + ' 毫秒';
  const tenths = Math.max(0, Math.round(ms / 100));
  const minutes = Math.floor(tenths / 600);
  return (minutes ? minutes + ' 分 ' : '') + (tenths % 600) / 10 + ' 秒';
}

function renderTiming(parent, timing) {
  const { elapsedMs, overlapMs, totalTurnMs, turns, activeMs, peakAgents } = timing;
  const panel = put(parent, 'section', 'workbench-handoff');
  put(panel, 'strong', '', '本轮耗时 ' + duration(elapsedMs) + ' · 多席并行 ' + duration(overlapMs));
  put(panel, 'p', '', '模型调用 ' + turns + ' 轮，累计 ' + duration(totalTurnMs) +
    (peakAgents > 1 ? '，最多 ' + peakAgents + ' 席同时调用' : '') + '。');
  put(panel, 'p', 'workbench-lesson', '单席运行 ' + duration(activeMs - overlapMs) +
    ' · 无模型调用 ' + duration(elapsedMs - activeMs) + '（含本地检查等环节）');
  if (peakAgents > 1) {
    put(panel, 'p', 'workbench-lesson', '两席及以上同时调用的时段只计一次。累计时长按每次调用分别相加。');
  }
}

function repairStatus(task,run) {
  const record=task.regression || {};
  if(task.assertionDispute) return {label:'测试预期有争议，待核实'};
  if(run?.mandatory?.some(check=>check.status==='stale') || task.verificationState==='conflict' ||
     task.status==='stale' || run?.result==='stale') return {label:'版本已变化，需重新验收'};
  if(record.stage==='blocked' || (record.recount && record.recount.status!=='confirmed') || record.preserved===false || ['failed','revise'].includes(task.status)) {
    return {label:'修复受阻'};
  }
  const accepted=run?.result==='verified' && run.integration?.accepted && task.status==='done' && task.jointFinal?.ok &&
    (!task.nodeTeam?.helperFile || (task.jointFinal?.helperCalled===true &&
      [task.nodeTeam.moduleFile,task.nodeTeam.testFile,task.nodeTeam.helperFile].every(file=>
        task.jointFinal.versions?.some(v=>v.file===file && v.hash && task.verification?.versions?.some(o=>o.file===file && o.hash===v.hash))))) &&
    record.stage==='passed' && record.preserved===true && ['passed','failed'].includes(record.legacy) && record.originalWithTests==='failed' &&
    record.finalWithTests==='passed' && record.originalWitness==='failed' && record.fixedWitness==='passed' &&
    record.fixedLegacy==='passed' && record.witnesses?.some(w=>w && (!task.nodeTeam?.peer || w.agent===task.nodeTeam.peer)) &&
    !task.unresolved?.length && !task.issues?.some(issue=>!issue.resolution) &&
    !run.mandatory?.some(check=>check.status!=='passed') && !run.integrationChecks?.some(check=>check.status!=='passed');
  if(accepted) return {label:'历史故障已修复',accepted:true};
  if(run?.result==='stopped' || task.status==='paused') return {label:'修复已暂停'};
  if(run?.result || record.stage==='passed') return {label:'修复待验收'};
  return {label:record.stage==='tested' ? '正在复验修订版' : '正在核对旧版'};
}

function renderRepair(list,task,agents,status) {
  const spec=task.nodeTeam, record=task.regression || {};
  const name=id=>agents[id]?.shortName || id || '待分配';
  const author=record.authors?.implementation || task.assignee;
  const tester=record.authors?.tests || spec.peer || author;
  const panel=put(list,'section','workbench-handoff repair-panel');
  panel.dataset.accepted=String(!!status.accepted);
  put(panel,'strong','',status.label);
  const roles=spec.parallelTests ? name(author)+' 修正实现 · '+name(author)+' 和 '+name(tester)+' 各写一套测试' : author===tester ? name(author)+' 修正实现并补测试' : name(author)+' 修正实现 · '+name(tester)+' 补回归测试';
  put(panel,'p','',roles+(spec.challenger?' · '+name(spec.challenger)+' 补边界用例':''));
  if(spec.helperFile)put(panel,'p','workbench-lesson',name(author)+' · '+spec.moduleFile+' → '+spec.helperFile+' ／ '+name(tester)+' · '+spec.testFile);
  if(spec.helperFile && status.accepted && task.jointFinal?.helperCalled)
    put(panel,'p','workbench-lesson','已实测入口调用 '+spec.helperFn+'，两份原接口均保留。');
  const outcome=value=>value==='passed'?'通过':value==='failed'?'失败':'待核实';
  const bytes=Number.isSafeInteger(record.prefixBytes) && record.prefixBytes>0 ? '（'+record.prefixBytes+' 字节）' : '';
  const original=record.preserved===true ? '原测试原样保留'+bytes : record.preserved===false && record.originalWithTests ? '原测试有改动' : '原测试待核对';
  put(panel,'p','workbench-lesson',original+' · 旧版跑原测试'+outcome(record.legacy));
  const final=status.accepted || record.finalWithTests==='failed' ? outcome(record.finalWithTests) : '待核实';
  put(panel,'p','cooperation-fix','追加测试后 · 旧版'+outcome(record.originalWithTests)+' → 终版'+final);
  if(status.accepted && spec.matrix && record.receiptState?.[0]==='verified')
    put(panel,'p','workbench-lesson','测试与同伴反例通过 → 已合入 → 正式目录复验通过');
  const reference=spec.parallelTests?'两套参考算法交叉':spec.selfCheck?'单席参考算法':'独立裁判';
  if(record.oracleReview){
    const items=record.oracleReview.decisions||[];
    put(panel,'p','workbench-lesson','裁判隔离复核 · '+items.map(d=>name(d.agent)+(d.changed?'修订':'维持原判')).join('，')+
       (record.oracleReview.verified?' · 1024 组一致':' · 未能达成一致'));
  }
  for(const x of record.generatorRepairs||[]){
    put(panel,'p','workbench-lesson',name(x.agent)+' · '+(x.checked?'生成器越界点已修正并在空模块复验':'生成器自检失败'));
  }
  if(record.adjustedOffsets?.length){
    put(panel,'p','workbench-lesson','补充数据中有 '+record.adjustedOffsets.length+' 个选区端点越界，已按来源草稿的有效边界重建。');
    for(const {origin,field,side,at,next}of record.adjustedOffsets.slice(0,6))
      put(panel,'p','workbench-lesson',origin+' · '+side+' '+field+' · '+at+' → '+next);
  }
  if(spec.witnessMode)for(const c of record.controlCorrections||[]){
    put(panel,'p','workbench-lesson',name(c.agent)+' · 正例自检 '+(c.passed?'已修正 '+c.keptNegatives+' 处，原答案保留作反例':'有分歧，暂未通过'));
  }
  if(spec.witnessMode && status.accepted){
    for(const r of task.jointFinal?.reports||[]){
      if(!r.ok || !Number.isInteger(r.controls) || !Number.isInteger(r.unique))continue;
      put(panel,'p','workbench-lesson',name(r.agent)+' · 生成 '+r.unique+' 组不同输入 · 联合验证 '+r.checks+' 个结果 · 正反对照 '+r.controls+' 份');
    }
  }
  if(spec.injected && status.accepted){
    for(const r of task.jointFinal?.reports||[]){
      if(!r.ok||!Number.isInteger(r.calls)||!Number.isInteger(r.checks))continue;
      put(panel,'p','workbench-lesson',name(r.agent)+' · 调用 '+r.calls+' 次 · 断言 '+r.checks+' 次'+
        (r.fired?' · 平台触发故障或干预 '+r.fired+' 次':'')+(r.peak>1?' · 同时在途最多 '+r.peak+' 次':''));
    }
    put(panel,'p','workbench-lesson','分席与合并测试均通过，次数只统计本次正式复验。');
  }
  const coverage=task.jointFinal?.coverage;
  if(status.accepted && coverage && coverage.count===record.matrix?.count){
    put(panel,'p','workbench-lesson',reference+'复算 '+coverage.count+' 次 · 不重复输入 '+coverage.distinct+' 组');
    if(coverage.varied)put(panel,'p','workbench-lesson',(spec.parallelTests?'跨席交叉构造 ':'单席变换 ')+coverage.varied+' 个新输入，已计入本轮总数。');
    if(coverage.reserveLimited)put(panel,'p','workbench-lesson','备选池有 '+coverage.reserveLimited+' 个输入超出常用规模，保留明确反例并从其余样本补足。');
    if(coverage.trace){
        const {sources,states,edges,planned,limited,fused=0}=coverage.trace;
        const normal=coverage.trace.envelopes;
        if(normal)for(const i of [0,1])if(normal[i]){
          const id=i===1&&spec.parallelTests?spec.peer:task.assignee;
          put(panel,'p','workbench-lesson',name(id)+' · 还原完整种子的实参外层 '+normal[i]+' 次，首条编号 '+normal[i+2]);
        }
        if(fused)put(panel,'p','workbench-lesson','延迟重投 · 从两组输入组合出 '+fused+' 组新轨迹，已在正式目录复验。');
        put(panel,'p','workbench-lesson',!sources?'未提供内部状态键 · 无状态图推演':
          limited && !states?'内部状态超出探索限额 · 使用常规样本':
          '流程推演 · '+sources+' 份状态描述 · 探索 '+states+' 个状态、'+edges+' 条转移 · 实测新增路径 '+(planned-fused)+' 组'+(limited?' · 已达探索限额':''));
      }
      if(spec.parallelTests && Number.isInteger(coverage.selected))put(panel,'p','workbench-lesson',
      '保留主创稀有组合 · 选用 '+name(tester)+' 的 '+coverage.selected+' 组补充输入 · 总额度不变');
    if(coverage.supplement)put(panel,'p','workbench-lesson',name(author)+' 补充 '+coverage.supplement+' 组输入，其中 '+coverage.additional+' 组未在生成样本中出现。此处仅统计输入。');
  }else if(status.accepted && task.jointFinal?.traversal && record.matrix?.contributors>0)
    put(panel,'p','workbench-lesson',reference+'已复算 '+task.jointFinal.traversal.paths+' 条事件链 · 手算样例来自 '+record.matrix.contributors+' 位成员');
  else if(status.accepted && record.matrix?.count===record.differential && record.matrix?.contributors>0)
      put(panel,'p','workbench-lesson','独立裁判已复算 '+record.matrix.count+' 次 · 手算样例来自 '+record.matrix.contributors+' 位成员');
    else if(status.accepted && Number.isSafeInteger(record.differential) && record.differential>0)
    put(panel,'p','workbench-lesson','独立参考差分通过 '+record.differential+' 组，未计入旧版错例。');
  // Keep actual failures visible. The breakdown of generated checks is
  // useful for inspection but is not an additional count of fixed defects.
  if(status.accepted && (record.crossInputs || record.scenarios || record.forks ||
     record.retained || record.identity || record.contrasts || record.orders || record.neighbors)) {
    const info=put(panel,'details','cooperation-versions repair-breakdown');
    const summary=['检查来源'];
    if(record.crossInputs>0)summary.push('跨席组合 '+record.crossInputs+' 组');
    if(record.orders>0)summary.push('顺序对照 '+record.orders+' 对');
    put(info,'summary','',summary.join(' · '));
    if(record.crossInputs>0)
      put(info,'p','workbench-lesson','其中 '+record.crossInputs+' 组由两席的实参交叉组合。');
    if((record.scenarios>0 || record.forks>0))
      put(info,'p','workbench-lesson','含作者设计的复杂输入 '+(record.scenarios||0)+' 组，平台另做关联变化 '+(record.forks||0)+' 组。');
    if(record.retained>0)
      put(info,'p','workbench-lesson','合并后保留 '+record.retained+' 组各席独有的检查，另计的跨席组合均已去重。');
    if(record.identity>0)
      put(info,'p','workbench-lesson','逐字段检查和多字段区分 '+record.identity+' 组。');
    if(record.contrasts>0)
      put(info,'p','workbench-lesson','保留原场景并追加 '+record.contrasts+' 组对照，检查顺序、组合和边界变化。');
    if(record.orders>0) {
      const source=record.crossOrders>0?'其中 '+record.crossOrders+' 对来自不同成员。':'';
      put(info,'p','workbench-lesson','交换两步后结果确实改变，正反顺序均通过 '+record.orders+' 对。'+source);
    }
    if(record.neighbors>0)
      put(info,'p','workbench-lesson','按参考结果筛选，追加 '+record.neighbors+' 组有效场景变化。');
  }
  if(record.invalidSample){
    const {agent,index,position,reason}=record.invalidSample;
    put(panel,'p','workbench-lesson',name(agent)+' 的生成样本待核实 · 编号 '+index+' · 位置 '+position+' · '+reason);
  }
  if(record.format?.length)
    put(panel,'p','workbench-lesson',record.format.every(x=>x.confirmed) ?
      record.format.some(x=>x.kind==='extra-envelope')?'手算题实参多包一层数组，已按题面还原。分片、顺序及预期均保留，独立参考复验通过。':
      '独立反例含单处格式错误，保留原值并经参考算法核实。' : '反例格式有误，尚未核实。');
  if(record.challenge) {
    const proven=status.accepted && task.jointFinal?.challenge?.ok;
    put(panel,'p','workbench-lesson',proven ? '首稿与参考结果不符，经独立复算、修订及正式重跑，结果已一致。' :
      '首稿与参考结果不符，尚未核实最终结果。');
  }
  const reason=task.assertionDispute?.claim || record.reason || task.waitReason;
  if(!status.accepted && reason)put(panel,'p','workbench-lesson',reason);
  const display=value=>value===undefined?'未记录':JSON.stringify(value);
  if(spec.council) {
    const audit=put(panel,'details','cooperation-versions plan-review');
    const plans=spec.debate?.plans||[], reviews=spec.debate?.reviews||[];
    const complete=status.accepted && plans.length===2 && reviews.length===2 &&
      task.jointFinal?.reviews?.length===2 && reviews.every(issue=>
        task.jointFinal.reviews.some(r=>r.agent===issue.agent && r.target===issue.target && r.ok));
    put(audit,'summary','', '双案互审 · '+plans.length+' 份方案 · '+reviews.length+' 条质疑 · '+(complete?'已复验':'待核实'));
    const board=put(audit,'div','plan-board');
    for(const item of plans) {
      const lane=put(board,'section','plan-lane');
      lane.dataset.seat=item.agent;
      put(lane,'strong','plan-author',name(item.agent)+' 的方案');
      put(lane,'p','plan-brief',item.plan);
      put(lane,'p','workbench-lesson','自查风险 · '+item.risk);
      const issue=reviews.find(row=>row.target===item.agent);
      if(!issue)continue;
      const challenge=put(lane,'div','plan-critique');
      challenge.dataset.seat=issue.agent;
      put(challenge,'b','plan-author',name(issue.agent)+' 质疑');
      put(challenge,'p','',issue.critique);
      const get=rows=>rows?.find(r=>r.agent===issue.agent && r.target===item.agent);
      const prior=get(record.reviewBaseline), final=get(task.jointFinal?.reviews);
      const result=complete && final?.ok ? (prior?.ok?'原版与正式版均通过':
        prior?.ok===false && !prior.error?'原版不符，正式版通过':'正式版通过，原版缺少可比结果'):'待正式复验';
      put(lane,'p','plan-outcome',result);
      const row=put(lane,'div','repair-example');
      const pair=(label,value)=>{put(row,'span','',label);put(row,'code','',value);};
      pair('入口实参',display(issue.args));
      pair('返回位置',issue.path.length?display(issue.path):'完整返回值');
      pair('期望值',display(issue.expected));
      pair('原版',prior?.error||display(prior?.actual));
      if(complete)pair('正式版',display(final?.actual));
    }
  }
  if(record.fixture) {
    const item=record.fixture;
    const audit=put(panel,'details','cooperation-versions repair-fixture');
    const corrected=item.status==='confirmed' && Array.isArray(item.corrected);
    const title=corrected?'新增测试预期已复算':'新增测试预期有分歧';
    put(audit,'summary','',title+' · '+name(item.agent)+(item.line?' · 新增第 '+item.line+' 行':''));
    const row=put(audit,'div','repair-example');
    put(row,'span','','入口实参');
    put(row,'code','',display(item.args));
    put(row,'span','','结果位置');
    put(row,'code','',display(item.path));
    put(row,'span','','原预期');
    put(row,'code','',display(item.prior));
    if(corrected) {
      put(row,'span','','复算结果');
      put(row,'code','',display(item.corrected));
      put(row,'small','workbench-lesson',status.accepted?'保留断言并复验完整返回值，未计为业务代码修正。':'等待正式验收。');
    }
  }
  const recount=record.recount;
  if(recount?.changes?.length) {
    const audit=put(panel,'details','cooperation-versions repair-recount');
    const state=recount.status==='confirmed'?'独立复算通过':'预期待核实';
    put(audit,'summary','',state+' · '+name(recount.agent)+' · '+recount.changes.length+' 组');
    for(const item of recount.changes) {
      const row=put(audit,'div','repair-example');
      put(row,'span','','输入');
      put(row,'code','',item.fn+'('+item.args.map(display).join(', ')+')');
      put(row,'span','','原预期');
      put(row,'code','',display(item.prior));
      put(row,'span','','重新推算');
      put(row,'code','',display(item.recounted));
    }
  }
  const examples=record.witnesses || [];
  if(examples.length) {
    const details=put(panel,'details','cooperation-versions');
    put(details,'summary','','查看旧版错例 · '+examples.length+' 组');
    for(const [index,item] of examples.entries()) {
      const row=put(details,'div','repair-example');
      if(item.asyncCheck || item.witnessCheck){
        put(row,'strong','',name(item.agent)+(item.witnessCheck?' · 最优性与可行性':' · 异步故障回归'));
        put(row,'span','','旧版断言失败');
        put(row,'code','',item.actual);
        const passed=status.accepted && task.jointFinal?.reports?.some(r=>r.agent===item.agent && r.ok);
        if(passed)put(row,'span','','终版实测通过');
        continue;
      }
      const args=Array.isArray(item.args) ? item.args.map(display).join(', ') : '未记录';
      put(row,'strong','', '输入 '+(index+1));
      put(row,'code','',(item.fn || spec.fn || '')+'('+args+')');
      put(row,'span','','修前实际');
      put(row,'code','',display(item.actual));
      put(row,'span','','期望结果');
      put(row,'code','',display(item.expected));
      const report=status.accepted && task.jointFinal?.reports?.find(r=>r.agent===item.agent && r.ok);
      const measured=report && report.results?.find(p=>p.ok && p.fn===item.fn && display(p.args)===display(item.args));
      if(measured && Object.hasOwn(measured,'actual')) {
        put(row,'span','','终版实测');
        put(row,'code','',display(measured.actual));
      }
      if(item.agent) put(row,'small','workbench-lesson',name(item.agent)+' 提供');
    }
  }
}

function renderNodeTeam(list,task,agents,verified) {
  const spec=task.nodeTeam;
  const name=id=>agents[id]?.shortName || id;
  const panel=put(list,'section','workbench-handoff');
  const owner=name(task.assignee);
  const tester=spec.peer ? name(spec.peer) : owner;
  put(panel,'strong','',spec.peer ? owner+' 写实现 · '+tester+' 写测试' : owner+' 写实现和测试');
  if(spec.challenger)put(panel,'p','',name(spec.challenger)+' 独立补充边界输入');
  const history=task.jointChecks || [];
  if(verified && task.jointFinal?.ok) {
    put(panel,'p','',spec.command+' 通过 · 正式版复跑 '+spec.cases.length+' 道'+(spec.peer?'独立题':'自测题'));
    if(spec.boundaryReport)put(panel,'p','',spec.boundaryReport.inputs+' 组边界输入展开为 '+spec.boundaryReport.count+' 组，均与参考算法一致。');
    if(spec.control)put(panel,'p','workbench-lesson','用每次调用都报错的替身复测，确认测试确实会失败。');
  }else if(task.waitReason)put(panel,'p','',task.waitReason);
  if(history.length>1)put(panel,'p','workbench-lesson','仅返工实现，保留首轮测试和预期。');
}

function renderDuel(parent,room,task,agents,proof) {
  const duel=task.designDuel;
  const name=id=>agents[id]?.shortName || id;
  const block=put(parent,'section','workbench-handoff duel-entry');
  if(duel.skipped) {
    put(block,'strong','','双稿盲选未启用 · '+duel.reason);
    return;
  }
  const chosen=duel.drafts.find(row=>row.agent===duel.selected);
  const delivered=proof?.cards.some(c=>c.id===task.id && c.active);
  const kept=delivered && chosen?.versions.every(v=>task.verification?.versions?.some(f=>f.file===v.file && f.hash===v.hash));
  const status=kept?'已按原稿交付':delivered?'交付版另有修订':'尚未确认交付';
  put(block,'strong','',chosen?'入选 · '+name(duel.selected)+' · '+duel.reason:'双稿盲选 · '+duel.reason);
  put(block,'p','workbench-lesson',status+' · 设计及比选 '+formatTime(duel.elapsed));
  if(!duel.drafts.some(d=>d.frames)) {
    for(const d of duel.drafts)put(block,'p','',name(d.agent)+' · '+d.reason);
    return;
  }
  const btn=put(block,'button','workbench-button','查看双稿与票据');
  btn.type='button';
  btn.addEventListener('click',()=>{
    const modal=put(document.body,'dialog','workbench-dialog design-compare');
    modal.setAttribute('aria-label','双稿盲选实拍');
    const head=put(modal,'div','workbench-dialog-head');
    put(head,'h2','','双稿盲选');
    const tabs=put(head,'div','duel-tabs');
    const close=put(head,'button','workbench-button','关闭');
    close.onclick=()=>modal.close();
    modal.addEventListener('close',()=>modal.remove(),{once:true});
    const body=put(modal,'div','duel-body');
    const pair=put(body,'div','duel-pair');
    const controls=[];
    function display(device) {
      for(const b of controls)b.setAttribute('aria-pressed',String(b.dataset.device===device));
      pair.dataset.device=device;
      pair.replaceChildren();
      for(const d of duel.drafts) {
        const fig=put(pair,'figure','');
        const cap=put(fig,'figcaption','');
        put(cap,'strong','',name(d.agent)+' · '+d.direction);
        put(cap,'span','',d.agent===duel.selected?'入选':d.accepted?'备选':'未通过');
        if(d.frames){
          const img=put(fig,'img','');
          img.alt=name(d.agent)+(device==='mobile'?'手机':'桌面')+'实拍';
          img.onerror=()=>img.replaceWith('图片缺失或已改变，请重新实测');
          img.src='/api/design-preview?'+new URLSearchParams({room:room.id,task:task.id,key:d.key,device});
        }
        if(d.metrics?.widthScan?.length) {
          const scan=d.metrics.widthScan;
          const hit=scan.filter(r=>r.topCut || r.overflow>1);
          put(fig,'p','',hit.length ? '检查初始布局 · '+hit.map(r=>r.width+'px 上沿越界 '+r.topCut+' 处，横向溢出 '+r.overflow+'px').join(' · ')
            : scan.map(r=>r.width).join(' / ')+' px 初始布局未见越过上沿的文字或横向溢出');
        }
        if(d.reason)put(fig,'p','',d.reason);
        else if(d.metrics?.[device]) {
          const m=d.metrics[device],action=d.metrics.action;
          put(fig,'p','',m.controls+' 个首屏控件'+(m.flow?.taps>=2?' · 连点 '+m.flow.pathPx+'px':'')+(m.flow?.gapPx!=null?' · 清空距导出 '+m.flow.gapPx+'px':'')+(device==='mobile' && m.flow?.clearBelowAdd?' · 清空紧邻加号下方':'')+' · '+m.covered+' 处中心遮挡'+
            (device==='mobile'?' · '+m.under44+' 个小于 44px'+(action?' · 主操作下沿 '+action.bottom+'px':''):''));
        }
      }
    }
    for(const [key,label] of [['desktop','桌面'],['mobile','手机']]){
      const tab=put(tabs,'button','workbench-button',label);
      tab.dataset.device=key;
      tab.onclick=()=>display(key);
      controls.push(tab);
    }
    display('desktop');
    put(body,'h3','',duel.reason+' · '+status);
    for(const fix of duel.repairs || [])put(body,'p','duel-vote',name(fix.reviewer)+' 复核提出 · '+fix.measurement+' · 以下为初选票，图片为修订前原稿');
    for(const v of duel.votes) {
      const text=v.reason.replace(/(?:^|(?<=[^a-zA-Z]))([AB])(?=[^a-zA-Z]|$)/g,letter=>name(v.order[letter==='A'?0:1]));
      put(body,'p','duel-vote',name(v.judge)+(v.pick?' 选择 '+name(v.pick):' 未投有效票')+'　'+text);
    }
    if(duel.votes.length)put(body,'p','duel-note','两位作者分别在新会话看图，展示顺序相反。票据反映模型偏好，交付仍需交叉验收。');
    modal.showModal();
  });
}

export function createWorkbench(agents, openTrace) {
  const members = document.getElementById('workbenchMembers');
  const cards = new Map();
  let roomKey = '';
  let stageSignature = '';
  let handoffSignature = '';
  for (const id of ['codex', 'agy', 'dsh']) {
    const agent = agents[id];
    const card = put(members, 'button', 'workbench-member');
    card.type = 'button';
    card.style.setProperty('--member-accent', agent.color);
    const head = put(card, 'span', 'workbench-member-head');
    const image = put(head, 'img', 'workbench-avatar');
    image.alt = '';
    image.src = agent.avatar;
    const name = put(head, 'strong', 'workbench-name', agent.shortName);
    const badge = put(head, 'span', 'workbench-badge');
    const title = put(card, 'span', 'workbench-task');
    const detail = put(card, 'span', 'workbench-action');
    const last = put(card, 'span', 'workbench-last');
    card.addEventListener('click', () => openTrace(card.dataset.message, id));
    cards.set(id, { card, name, badge, title, detail, last });
  }

  return function update(room, charter, daemons, connected) {
    const panel = document.getElementById('collabWorkbench');
    panel.hidden = room?.mode !== 'collab';
    if (panel.hidden) return;
    if (roomKey !== room.id) {
      roomKey = room.id;
      for (const { card } of cards.values()) delete card.dataset.status;
    }
    const prog = room.progress;
    const busy = Boolean(room.phase && room.phase !== 'idle');
    const run = busy ? prog : room.lastRun;
    const link = document.getElementById('workbenchLink');
    setText(link, connected ? '实时连接' : connected === false ? '连接中断 · 正在重连' : '正在连接');
    link.dataset.online = String(connected === true);
    const queue = document.getElementById('btnWorkQueue');
    const recovered = Array.isArray(room.interruptedQueue) ? room.interruptedQueue.filter(q => typeof q?.id === 'string').length : 0;
    const queued = room.messageQueue?.length || 0;
    queue.hidden = !queued && !recovered;
    setText(queue, [queued && '队列 ' + queued, recovered && '中断待发 ' + recovered].filter(Boolean).join(' · '));
    const timer = document.getElementById('workbenchTimer');
    setText(timer, run?.startedAt ? formatTime((run.finishedAt || Date.now()) - run.startedAt) : '');
    document.getElementById('btnStopCollab').hidden = !busy;
    const pause = document.getElementById('btnPauseCollab');
    pause.hidden = room.phase !== 'working';
    setText(pause, prog?.paused ? '继续派单' : '暂停派单');
    setText(document.getElementById('workbenchStage'), prog?.headline ||
      ({ verified: '上轮已验收', incomplete: '上轮有待处理项', stopped: '上轮已停止', interrupted: '上轮已中断' }[run?.result]) ||
      (busy ? '正在建立工作会话' : '等待新任务'));
    const goal = document.getElementById('workbenchGoal');
    setText(goal, (run?.goal || '').replace(/\s+/g, ' '));
    goal.title = goal.textContent;
    const outcome = document.getElementById('workbenchOutcome');
    const summary = !busy ? run?.summary || '' : '';
    outcome.hidden = !summary;
    const artifacts = run?.artifacts?.length ? '本轮改动 ' + run.artifacts.join('、') + ' · ' : '';
    setText(outcome, artifacts + summary.split('\n').slice(0, 3).join('　·　'));
    outcome.title = summary;
    const phaseBar = document.getElementById('workbenchStages');
    const phaseLabels = prog?.runId ? prog.steps : ['拆分任务', '并行执行', '验收交付'];
    const phaseIndex = prog?.runId ? prog.stepIndex - 1 : run?.result === 'verified' ? phaseLabels.length : -1;
    const phaseKey = JSON.stringify([phaseLabels, phaseIndex]);
    if (stageSignature !== phaseKey) {
      stageSignature = phaseKey;
      phaseBar.replaceChildren();
      phaseLabels.forEach((label, i) => {
        const stage = put(phaseBar, 'span', 'workbench-stage', label);
        stage.dataset.phase = i < phaseIndex ? 'passed' : i === phaseIndex ? 'current' : 'next';
      });
    }
    const handoffs = document.getElementById('workbenchHandoffs');
    const runTasks = (room.tasks || []).filter(task => run?.runId && run.runId === task.runId);
    const research = run?.research || (!busy ? room.lastResearch : null);
    const unresolvedCount = runTasks.reduce((total,task)=>total+(task.issues || []).filter(item=>!item.resolution).length,0);
    const repairs=new Map(runTasks.filter(t=>t.nodeTeam?.repair===true).map(t=>[t.id,repairStatus(t,run)]));
    const repair=[...repairs.values()].find(item=>!item.accepted) || repairs.values().next().value;
    const proof=run?.result==='verified' && (!repair || repair.accepted) && run.members?.length>1 && run.cooperation?.verified ? run.cooperation : null;
    const outstanding=(run?.integrationChecks || []).filter(c=>c.status!=='passed').length;
    const measuredCount=proof?.tested || 0, fixedCount=proof?.improvements.length || 0;
    const stats = !busy && run?.timing;
    const timing = stats && [stats.elapsedMs, stats.overlapMs, stats.totalTurnMs, stats.turns, stats.activeMs, stats.peakAgents]
      .every(Number.isFinite) ? stats : null;
    handoffs.hidden = !runTasks.length && !research && !run?.contract?.required?.length && !timing;
    const handoffLabel = unresolvedCount+outstanding
      ? '仍有 '+(unresolvedCount+outstanding)+' 项待核实 · 查看原题与交接记录'
      : repair ? '查看回归验证 · '+repair.label
      : runTasks.some(t=>t.designDuel && !t.designDuel.skipped) ? '查看双稿盲选与验收记录'
      : proof ? '查看协作结果 · 终稿实测 '+measuredCount+' 项 · 证实修复 '+fixedCount+' 项'
      : timing ? '查看协作记录' : '开源调研、任务依赖与成员交流';
    setText(handoffs.querySelector('summary'), handoffLabel + (timing ? ' · 多席并行 ' + duration(timing.overlapMs) : ''));
    const signature = JSON.stringify([run?.runId, run?.integration, run?.mandatory,run?.browserReady,run?.plans?.length, run?.result, research?.checkedAt, run?.researchDecision, run?.selectedSkills, run?.selectedPlugins, runTasks.map(task => [task.id, task.updatedAt, task.feedback?.length, task.lessons?.length, repairs.get(task.id), task.regression?.stage, task.regression?.receiptState, task.regression?.matrix, task.jointFinal?.traversal, task.jointFinal?.coverage, task.nodeTeam?.injected && task.jointFinal?.reports, task.nodeTeam?.matrix, task.nodeTeam?.debate, task.regression?.reviewBaseline, task.jointFinal?.reviews, task.regression?.reason, task.regression?.fixture, task.regression?.contrasts, task.regression?.orders, task.regression?.crossOrders, task.assertionDispute?.claim]), run?.metrics, timing]);
    if (signature !== handoffSignature) {
      handoffSignature = signature;
      const list = document.getElementById('workbenchHandoffList');
      list.replaceChildren();
      for(const task of runTasks)if(repairs.has(task.id))renderRepair(list,task,agents,repairs.get(task.id));
      if (timing) renderTiming(list, timing);
      for(const task of runTasks)if(task.nodeTeam && !repairs.has(task.id))renderNodeTeam(list,task,agents,run?.result==='verified');
      for(const task of runTasks)if(task.designDuel)renderDuel(list,room,task,agents,proof);
      if(proof) {
        const panel=put(list,'section','workbench-handoff cooperation-report');
        const name=id=>agents[id]?.shortName || id || '平台';
        const version=files=>files?.map(f=>f.file+' @ '+f.hash.slice(0,8)).join('、') || '未记录';
        const designed=runTasks.some(t=>t.stylePass || t.artwork?.visible);
        put(panel,'strong','',repair ? (fixedCount ? '本轮首稿 · 队友指出并复验的修正' : '本轮首稿 · 暂无队友指出并复验的修正')
          : fixedCount ? '经队友发现并复验的修复' : designed ? '视觉交付与实测' : '本轮未记录到由队友发现并复验的修复');
        for(const task of runTasks) {
          if(!task.stylePass || !proof.cards.some(c=>c.id===task.id && c.active))continue;
          put(panel,'p','cooperation-fix',name(task.stylePass.agent)+' · 视觉精修 · '+task.stylePass.entry);
        }
        for(const task of runTasks) {
          const before=task.layoutBaseline?.action, after=task.finalBrowser?.checks?.mobileAction;
          if(!before || !after || before.height!==after.height || before.width!==after.width ||
            JSON.stringify(before.items)!==JSON.stringify(after.items) ||
            !proof.cards.some(c=>c.active && c.id===task.id))continue;
          put(panel,'p','cooperation-fix',name(task.assignee)+' · '+after.width+'×'+after.height+
            ' · 导出按钮下沿 '+before.bottom+' → '+after.bottom+'px · '+(after.visible?'首屏完整可见':'需复查位置'));
        }
        for(const task of runTasks) {
          const art=task.artwork;
          if(!art || !proof.cards.some(c=>c.id===task.id && c.active))continue;
          const block=put(panel,'details','artwork-credits');
          put(block,'summary','',art.pieces.length ? name(art.agent)+' 绘制 · '+name(task.assignee)+' 排版 · 首屏可见 '+
            art.visible+'/'+art.pieces.length+' 幅'+(art.partial?' · 绘图超时，沿用完整画幅':'') : '未取得可用图稿，主创独立完成');
          if(art.direction)put(block,'p','workbench-lesson',art.direction);
          for(const p of art.pieces) {
            const sizes=['desktop','mobile'].map(key=>{
              const size=p.sizes?.[key];
              return (key==='desktop'?'桌面 ':'手机 ')+(size ? size.width+'×'+size.height : '首屏未测到');
            });
            put(block,'p','',p.subject+' · '+sizes.join(' · '));
          }
          put(block,'p','workbench-lesson','图稿用时 '+Math.round(art.elapsed/1000)+' 秒。按交付页面两种首屏已加载图像的内容核对，尺寸为 CSS 像素。');
        }
        if(repair)put(panel,'p','workbench-lesson','旧版错例与首稿修正分别记录。仅凭次数无法判断协作是否比单人更快或更好。');
        else if(!fixedCount)put(panel,'p','workbench-lesson','共同创作和复核修复分别统计。仅凭验收通过，无法判定成品优于单人。');
        for(const change of proof.improvements) {
          put(panel,'p','cooperation-fix',name(change.agent)+' 发现 · '+name(change.author)+' 修正 · '+change.input+
            '　'+change.before+' → '+change.after);
          put(panel,'p','workbench-lesson',version(change.failedVersions)+' → '+version(change.versions));
        }
        for(const card of proof.cards.filter(c=>c.active)) {
          const details=put(panel,'details','cooperation-versions');
          put(details,'summary','',card.title+' · '+(card.draft.length ? card.changed?'已修订':'沿用本轮首次提交':'无初稿对照')+
            ' · 实测 '+card.tests.length+' 项');
          put(details,'p','workbench-lesson','初稿 '+version(card.draft));
          put(details,'p','workbench-lesson','终稿 '+version(card.final));
          for(const check of card.tests)put(details,'p','',name(check.agent)+' · '+
            (check.source==='Chromium'?'终稿浏览器复跑':check.source==='Node'?'终稿函数复跑':'同版命令回执')+' · '+check.input+' → '+check.actual);
          if(card.commandReceipts?.length)put(details,'p','workbench-lesson',card.commandReceipts.length+' 条命令回执未绑定输入，未计入终稿实测。');
          if(card.staticChecks)put(details,'p','workbench-lesson','另有 '+card.staticChecks+' 项静态审阅，未计入实测。');
        }
      }
      for(const check of run?.integrationChecks || []) {
        put(list,'p',check.status==='passed'?'workbench-metric':'issue-panel','集成原题 · '+check.command+
          (check.status==='passed'?' · 复验通过':check.status==='failed'?' · 复验失败':' · 等待复验'));
      }
      if (run?.workspaceDir) put(list, 'p', 'workbench-metric', '正式目录 · ' + run.workspaceDir);
      if (run?.browserReady) put(list,'p','workbench-metric',run.browserReady.status==='passed'
        ? 'Chromium 预检通过 · 开页、触控与临时下载可用' : '浏览器环境待恢复 · '+run.browserReady.reason);
      const denied=run?.contract?.denied;
      const limits=[denied?.install && '禁止安装',denied?.network && '禁止联网',denied?.publish && '禁止发布'].filter(Boolean);
      if(limits.length) put(list,'p','workbench-metric',limits.join(' · '));
      if(run?.plans?.length) {
        const details=put(list,'details','workbench-handoff');
        put(details,'summary','','派单记录 · '+run.plans.length+' 次');
        for (const plan of run.plans) {
          if(plan.rejected) put(details,'p','',plan.rejected);
          put(details,'pre','clean-pre',JSON.stringify(plan,null,2));
        }
      }
      for(const [label,files] of [['应交付',run?.contract?.required],['限写',run?.contract?.allowed],['保护',run?.contract?.protectedFiles],['参考',run?.contract?.references],['可选',run?.contract?.optional]]) {
        if(files?.length) put(list,'p','workbench-metric',label+' · '+files.join('、'));
      }
      if (run?.coordinator) put(list, 'p', 'workbench-metric', '总指挥 · ' + (agents[run.coordinator]?.shortName || run.coordinator));
      if (run?.lead) put(list,'p','workbench-metric','指定终稿作者 · '+(agents[run.lead]?.shortName || run.lead));
      for (const item of run?.mandatory || []) {
        const panel = put(list, 'details', 'workbench-handoff');
        const label = {passed:'必验通过',pending:'待核验',failed:'必验失败',stale:'已失效'}[item.status] || '待核验';
        put(panel,'summary','',label + ' · ' + item.command);
        put(panel,'p','',[item.workspace, item.reason, item.executed, item.exitCode == null ? '' : '退出码 ' + item.exitCode].filter(Boolean).join(' · '));
        if (item.output) put(panel,'pre','clean-pre',item.output);
        for (const version of item.versions || []) put(panel,'p','workbench-lesson',version.file + ' @ ' + version.hash.slice(0,12));
      }
      const describeBrowser = (checks,pages)=>[
        checks.desktop && '桌面内容宽度 '+checks.desktop+'px',
        checks.mobile && '手机内容宽度 '+checks.mobile+'px',
        checks.keyboard!=null && (checks.testedProduct || '加购')+'连续回车'+(checks.keyboard?'通过':'未确认'),
        checks.storageWarning!=null && (checks.storageWarning?'已提醒保存失败':'未发现存储异常提醒'),
        checks.downloadBytes!=null && '下载 '+checks.downloadBytes+' 字节',
        checks.utf8!=null && (checks.utf8?'UTF-8 文本有效':'文本编码错误'),
        checks.ticketTotals!=null && (checks.ticketTotals?'小票三项金额一致':'小票金额不符'),
        checks.uniqueDownloads!=null && (checks.uniqueDownloads?'连续导出未重名':'文件名重复'),
        checks.mobileAction && ('手机主操作'+(checks.mobileAction.visible?'首屏可见':'首屏未完整显示')+
          '，下沿 '+checks.mobileAction.bottom+' / '+checks.mobileAction.height+'px'),
        pages && '已检查 '+pages.length+' 个入口'
      ].filter(Boolean).join(' · ');
      if (run?.integration) {
        const check = run.integration;
        const nodeTeam = runTasks.some(task=>task.nodeTeam);
        let summary='';
        if(check.verifier==='platform' && !nodeTeam && check.evidence) {
          try { summary=describeBrowser(JSON.parse(check.evidence)); }
          catch { /* Preserve plain text evidence. */ }
        }
        put(list, 'p', 'workbench-metric', ['集成复核', check.verifier === 'node' ? 'Node 独立复跑' : check.verifier==='platform' ? (nodeTeam ? 'Node 联合复验' : 'Chromium') : agents[check.verifier]?.shortName,
          check.accepted ? '通过' : '待复查', check.executedBy==='platform' ? '平台执行命令' : '', check.command, summary || check.evidence].filter(Boolean).join(' · '));
        if(summary) {
          const details=put(list,'details','workbench-handoff');
          put(details,'summary','','查看原始浏览器回执');
          put(details,'pre','clean-pre',check.evidence);
        }
      }
      if (research) {
        const section = put(list, 'section', 'workbench-handoff workbench-research');
        put(section, 'strong', '', research.offline ? '按要求仅使用本地资料' : '已检索的公开方案');
        for (const query of research.queries || []) {
          put(section, 'p', '', query.query + ' · ' + (query.status === 'ok'
            ? query.repositories.length + ' 个候选' + (query.stale ? ' · 历史缓存' : query.cached ? ' · 近期缓存' : '') : '搜索受阻 · ' + (query.error || '未知原因')));
          for (const repo of query.repositories || []) {
            if (!/^https:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo.url)) continue;
            const row = put(section, 'p', 'workbench-repo');
            const link = put(row, 'a', '', repo.name);
            link.href = repo.url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.title = repo.description || repo.name;
            put(row, 'small', '', ' · ★ ' + repo.stars.toLocaleString() + ' · ' + repo.license);
          }
        }
        if (run.researchDecision) put(section, 'p', 'workbench-lesson', run.researchDecision);
        const names = { shared: '已准备', conflict: '同名冲突', unavailable: '受阻', missing: '未发现' };
        for (const item of [...run.selectedSkills || [], ...run.selectedPlugins || []]) {
          put(section, 'p', '', '自动能力 · ' + item.name + ' · ' + (names[item.status] || item.status) +
            (item.reason ? ' · ' + item.reason : ''));
        }
      }
      const statusLabels = { pending: '待执行', in_progress: '执行中', review: '复核中', done: '已验收',
        failed: '受阻', paused: '等待', unknown: '待核实', revise: '待修改' };
      const verdictLabels = { revise: '提出问题', pass: '通过', accept: '同意修正', dispute: '提出反证',
        retain: '保留方案', repair: '确认修正', unknown: '待核实' };
      for (const task of runTasks) {
        const card = put(list, 'section', 'workbench-handoff');
        const title=put(card, 'strong', '', (agents[task.assignee]?.shortName || task.assignee) + ' · ' + task.title);
        const previous=task.layoutBaseline?.action, current=task.finalBrowser?.checks?.mobileAction;
        if(!proof && previous && current && previous.height===current.height && previous.width===current.width &&
            JSON.stringify(previous.items)===JSON.stringify(current.items)) {
          put(card,'p','cooperation-fix','同一手机视口 '+current.width+'×'+current.height+' · 导出按钮下沿 '+
            previous.bottom+' → '+current.bottom+'px · '+(current.visible?'首屏完整可见':'需复查位置'));
        }
        if(task.reviewPlan)for(const [key,value] of Object.entries(task.reviewPlan)){
          if(value) put(card,'p','workbench-lesson',(agents[value.agent]?.shortName || value.agent)+
            (key==='peer'?' · 独立复核 · ':' · 终稿验收 · ')+value.title);
        }
        const open=(task.issues || []).filter(issue=>!issue.resolution);
        if(open.length) {
          put(title,'span','issue-count',open.length+' 项待核实');
          const panel=put(card,'div','issue-panel');
          for(const issue of open) {
            const {expectedMeasure:e,actualMeasure:a}=issue;
            const delta=issue.status==='mismatch' && e && a && ['分','元'].includes(e.unit)
              ? ' · '+(a.value>e.value?'多收':'少收')+Number(Math.abs(a.value-e.value).toPrecision(12))+e.unit : '';
            put(panel,'strong','',issue.input+delta);
            put(panel,'p','',issue.reason || '预期 '+(issue.stepExpected || issue.expected)+' · 实测 '+issue.actual+' · '+(agents[issue.first.agent]?.shortName || issue.first.agent));
          }
          if(!busy && !runTasks.some(item=>item.exclusive)) {
            const retry=put(panel,'button','workbench-button','修复并重跑原题');
            retry.type='button';
            retry.dataset.retryIssues=run.runId;
            retry.title='让本组继续处理未决项，并重新验收本轮交付';
          }
        }
        for(const transfer of task.handoffs || []) {
          const author=runTasks.find(t=>t.id===transfer.from);
          put(card,'p','workbench-lesson','接续 '+(author?.title || transfer.from)+' · '+transfer.file+' @ '+transfer.prior.slice(0,10)+' · 原检查已通过');
        }
        if(task.reviewRequired && task.reviewer) put(card,'p','workbench-lesson','独立复核 · '+(agents[task.reviewer]?.shortName || task.reviewer)+(task.reviewerReason?' · '+task.reviewerReason:''));
        if(task.replayMode) put(card,'p','workbench-lesson','依赖变更时 · '+task.replayMode);
        if (task.acceptance) put(card, 'p', '', '验收 · ' + task.acceptance);
        const versions = task.verification?.versions || [];
        if (versions.length) put(card, 'p', 'workbench-lesson', versions.map(item => item.file + ' @ ' + item.hash.slice(0, 10)).join('、'));
        if (task.changedFiles?.length && !task.snapshotExpired) {
          const review = put(card, 'button', 'workbench-button', '查看改动 · ' + task.changedFiles.length + ' 个文件');
          review.type = 'button';
          review.dataset.taskChanges = task.id;
        }
        if (task.cleanupPending && task.cleanupDirectory) {
          put(card,'p','workbench-lesson','文件已合入，临时目录占用，待清理 · '+task.cleanupDirectory);
        }
        if (task.candidateDirectory) {
          put(card,'p','','候选目录 · '+task.candidateDirectory);
          const view=put(card,'button','workbench-button','查看候选');
          view.type='button';
          view.dataset.candidate=task.id;
        }
        if (task.checkpoint && !busy && !runTasks.some(t=>t.exclusive)) {
          const resume=put(card,'button','workbench-button','恢复环境并只补验');
          resume.type='button';
          resume.dataset.retryIssues=run.runId;
        }
        const states={failed:'成品有误',environment:'环境未就绪',pending:'证据不足',passed:'通过',deferred:'待集成',conflict:'版本已改变'};
        for (const [index,report] of (task.browserHistory || []).entries()) {
          const detail=put(card,'details','workbench-feedback');
          put(detail,'summary','','候选 '+(index+1)+' · '+states[report.status]);
          const checks=report.checks || {};
          put(detail,'p','',report.reason || describeBrowser(checks,report.pages) || '已记录页面检查结果');
          put(detail,'p','workbench-lesson','版本 '+report.versions.map(v=>v.hash.slice(0,10)).join('、')+' · '+report.screens);
        }
        if(task.finalBrowser) put(card,'p','','正式目录复验 · '+states[task.finalBrowser.status]);
        const dependencies = (task.dependsOn || []).map(id => runTasks.find(candidate => candidate.id === id)?.title || id);
        put(card, 'p', '', [statusLabels[task.status] || task.status, open.length ? '' : task.waitReason, task.dispatchReason, task.workspaceMode,
          task.recheck?.command ? '依赖复验 ' + task.recheck.command + ' · ' + ({passed:'通过',failed:'失败',pending:'待核验'}[task.recheck.status] || '待核验') : '',
          task.status !== 'done' && task.resultSummary!==task.waitReason ? task.resultSummary : '',
          dependencies.length ? '前置任务 ' + dependencies.join('、') : '',
          task.recommendedSkills?.length ? '技能 ' + task.recommendedSkills.join('、') : '',
          task.recommendedPlugins?.length ? '插件 ' + task.recommendedPlugins.join('、') : '',
          task.requiredTools?.length ? '所需工具 ' + task.requiredTools.join('、') : ''].filter(Boolean).join(' · '));
        for(const item of task.replays || []) put(card,'p','workbench-lesson','原反例复验 · '+item.command+' · '+(item.status==='passed'?'通过':'待处理'));
        for(const source of task.inputVersions || []) for(const v of source.versions || []) put(card,'p','workbench-lesson','依据 · '+v.file+' @ '+v.hash.slice(0,10));
        for (const challenge of task.challenges || []) {
          const group = put(card,'details','workbench-feedback');
          put(group,'summary','', (agents[challenge.agent]?.shortName || challenge.agent) + ' · 独立出题与复测');
          if (!challenge.cases.length) put(group,'p','','未收到结构化用例，请查看复核消息');
          for (const [i,example] of challenge.cases.entries()) {
            put(group,'p','',example.input + ' → 预期 ' + example.expected);
            for (const record of task.feedback || []) {
              if (record.agent !== challenge.agent || !record.observations?.[i]) continue;
              const measured=record.browserCases?.find(c=>c.index===i);
              put(group,'p','workbench-lesson','第 ' + record.attempt + ' 轮 · ' +
                ({Chromium:'浏览器实测 ',command:'独立命令 ',static:'静态审阅 ',pending:'待核实 '}[record.observations[i].source] || '') + record.observations[i].actual +
                ' · ' + (record.versions || []).map(v=>v.hash.slice(0,10)).join('、'));
              if(measured?.cleared) put(group,'p','','清空后截图 · '+measured.cleared);
              if(measured?.after) put(group,'p','','操作后截图 · '+measured.after);
              if(measured?.reason) put(group,'p','',(measured.status==='failed'?'操作未通过 · ':'浏览器待核实 · ')+measured.reason);
              if(record.observations[i].explanation) put(group,'p','','复核说明 · '+record.observations[i].explanation);
            }
          }
        }
        for (const item of task.feedback || []) {
          if(item.reviewImages?.length)put(card,'p','workbench-lesson',(agents[item.agent]?.shortName || item.agent)+
            ' · 复核请求附 '+item.reviewImages.length+' 张截图 · '+item.reviewImages.join('、'));
          put(card, 'p', 'workbench-feedback', [agents[item.agent]?.shortName, verdictLabels[item.verdict] || item.verdict,
            item.finding, item.evidence].filter(Boolean).join(' · '));
        }
        for (const item of task.lessons || []) {
          put(card, 'p', 'workbench-lesson', [agents[item.agent]?.shortName, '心得', item.text].filter(Boolean).join(' · '));
        }
      }
      const references = list.querySelector('.workbench-research');
      if (references) list.append(references);
      for (const [id, metric] of Object.entries(run?.metrics || {})) {
        put(list, 'p', 'workbench-metric', [agents[id]?.shortName, metric.completedTasks + ' 项验收',
          metric.turns + ' 轮', formatTime(metric.ms),
          metric.tokenReports ? metric.tokens.toLocaleString() + ' tokens（' + metric.tokenReports + ' 轮有回报）' : '用量未回报'].join(' · '));
      }
    }
    const roster = busy && prog?.members ? prog.members : room.memberIds;
    for (const [id, ui] of cards) {
      const messages = room.messages || [];
      const current = findLast(messages, (message) => message.senderId === id && message.streaming);
      const latest = current || findLast(messages, (message) => message.senderId === id && run?.runId && message.runId === run.runId);
      const tasks = (room.tasks || []).filter((task) => Boolean(run?.runId) && task.runId === run.runId && task.assignee === id);
      const task = tasks.find((item) => item.id === current?.taskId) ||
        tasks.find((item) => ['in_progress', 'review'].includes(item.status)) ||
        tasks.find((item) => ['failed', 'revise', 'unknown'].includes(item.status)) ||
        tasks.find((item) => ['pending', 'paused'].includes(item.status)) || tasks.at(-1);
      const enabled = charter?.agents?.[id]?.enabled !== false;
      const connection = daemons?.[id]?.state;
      let state = 'idle';
      let action = '暂无分配的任务';
      const activeStep = findLast(current?.steps, (step) => step.status === 'running');
      const latestStep = current?.steps?.at(-1);
      const eventAt = current?.lastEventAt || latest?.lastEventAt;
      if (!enabled || (roster && !roster.includes(id))) {
        state = 'excluded';
        action = enabled ? '未参与当前协作' : '已在设置中停用';
      } else if (current) {
        state = current.kind === 'review' ? 'review' : current.kind === 'result' ? 'running' : 'analysis';
        const step = activeStep || latestStep;
        action = step?.mcpServer ? 'MCP · ' + step.mcpServer + '/' + step.mcpTool
          : step?.skillName ? '技能 · ' + step.skillName
          : activeStep?.detail || activeStep?.tool || latestStep?.tool || current.statusText || '等待首次事件';
        if (Date.now() - (eventAt || current.startedAtMs) > 90_000) {
          state = 'unknown';
          action = activeStep ? '工具尚未返回 · ' + action : '超过 90 秒未收到新的动作输出';
        }
      } else if (task) {
        state = ({ pending: 'waiting', paused: 'waiting', review: 'waiting', in_progress: 'waiting',
          failed: 'blocked', revise: 'blocked', unknown: 'unknown', done: 'done' })[task.status] || 'idle';
        action = task.waitReason || task.resultSummary ||
          (task.status === 'in_progress' ? '等待执行器发出首个事件' : '等待分配执行时段');
      } else if (connection === 'error' || connection === 'offline') {
        state = 'offline';
        action = daemons[id].detail || '原生通道不可用';
      } else if (connection === 'connecting') {
        state = 'connecting';
        action = '等待原生通道完成握手';
      } else if (connection === 'ready') {
        action = '连接就绪 · 尚无分配任务';
      }
      const { card, badge, title, detail, last } = ui;
      if (card.dataset.status !== state) card.dataset.status = state;
      card.dataset.message = latest?.id || task?.messageId || '';
      setText(badge, states[state]);
      setText(title, task?.title || current?.roleTag || '');
      title.hidden = !title.textContent;
      setText(detail, action.replace(/\s+/g, ' '));
      detail.title = action;
      const elapsed = eventAt ? '最近活动 · ' + formatTime(Date.now() - eventAt) + '前' :
        current ? '已等候 ' + formatTime(Date.now() - current.startedAtMs) + ' · 无工具回执' :
        latest?.modelLabel || '';
      setText(last, elapsed);
    }
  };
}

