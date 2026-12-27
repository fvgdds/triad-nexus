import {requiredChecks} from './acceptance.mjs';

// Only consolidate redundant leaf audits on the same small offline web product.
// Preserve each assignment, task description, acceptance criteria and project
// checks. Explicit deliverables, tools, dependencies and additional commands win.
export function routePageReviews(tasks,{requireAll,members,autoPeerReview,goal,commands,workspace,lead,eligible}) {
  if(!requireAll || !autoPeerReview || members.length!==3 || tasks.length<2 || tasks.length>3 ||
     /(?:分别|单独|独立).{0,12}(?:出具|输出|提交|交付|撰写|报告|审计卡|验收卡)|(?:每人|每位).{0,8}(?:文件|报告|任务卡)|另附/.test(goal))return tasks;
  const authors=tasks.filter(t=>!t.readOnly);
  if(authors.length!==1)return tasks;
  const writer=authors[0];
  if(writer.exclusive || writer.dependsOn.length || writer.files.length>4 || !writer.files.some(f=>/\.html?$/i.test(f)) ||
    (lead && lead!==writer.assignee) || !commands.length || !commands.every(c=>/^node (?:--test )?[\w./-]+\.[cm]?js$/.test(c)))return tasks;
  const allowed=new Set([...writer.files,...commands.map(c=>c.split(' ').at(-1))].map(f=>f.replace(/^\.\//,'').toLowerCase()));
  const audits=tasks.filter(t=>t!==writer);
  const byAgent=new Set(audits.map(t=>t.assignee));
  if(byAgent.size!==audits.length || byAgent.has(writer.assignee))return tasks;
  for(const t of audits) {
    if(!members.includes(t.assignee) || !eligible(t.assignee,t) || t.exclusive || t.requiredTools?.length ||
       t.recommendedPlugins?.length || t.files.some(f=>!allowed.has(f.replace(/^\.\//,'').toLowerCase())) ||
       t.dependsOn.length!==1 || t.dependsOn[0]!==writer.id ||
       !/验收|核验|审计|审阅|复核|检查|审查|测试|验证|review|audit|verify/i.test(t.title) ||
       /(?:报告|部署|发布包|另交|录屏|截图文件)/.test(t.description+' '+t.acceptance))return tasks;
    const checks=requiredChecks(t.acceptance,workspace);
    if(checks.some(c=>c.reason || !commands.includes(c.command)))return tasks;
  }
  const role=t=>({agent:t.assignee,title:t.title,description:t.description,acceptance:t.acceptance});
  const reviewer=writer.reviewer && writer.reviewer!==writer.assignee ? writer.reviewer : audits[0].assignee;
  const peer=audits.find(t=>t.assignee===reviewer);
  const integration=audits.find(t=>t.assignee!==reviewer);
  if(!members.includes(reviewer) || ![peer,integration].filter(Boolean).length)return tasks;
  return [{...writer,reviewer,reviewPlan:{peer:peer && role(peer),integration:integration && role(integration)},
    recommendedSkills:[...new Set(tasks.flatMap(t=>t.recommendedSkills || []))]}];
}

