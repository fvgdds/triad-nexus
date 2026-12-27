import planner from './wave.cjs';
import { deliveryContract, operations } from './delivery-contract.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const externalAction = /adb|推包|装包|装到|安装到|安装\s*apk|部署|发布到|刷机|上传到|外部设备/i;
export const readOnlyIntent = /只读|只提建议|不(?:修改|更改|改动|写入|删除)(?:任何|原|源|已有|项目|工作区|文件|代码)|只讨论|只解释|仅讨论|请只核实|仅(?:查看|分析|检查|审查)|只(?:看|检查|分析|审查)(?:一下|下)?[，。,\s]|(?:禁止|勿|不要|不得|不允许|严禁|别|无需|不准|不能)\s*(?:任何|进行|做|再|直接|实际|对[^，。\n]{1,18})?\s*(?:修[改订]|写入|更改|改动|动手|改|执行|部署|安装|发布|删除)|\bread[- ]only\b|\b(?:do not|don't|no) (?:edit|write|change|modify)/i;
export function requiresReadOnly(text) {
  let goal = deliveryContract(text).instructions;
  // An immutability requirement on function arguments is not a file policy.
  // Only discard complete argument clauses in an explicit programming request.
  if (/(?:函数|function\b)/i.test(goal) && /交付|实现|编写|创建|开发|生成/.test(goal)) {
    if(/(?:具名|命名)导出\s*(?:async\s+function|异步函数)\s*\w+\s*\([^)]*\brequest\b/i.test(goal) &&
        /注入(?:的)?(?:异步)?内存(?:存储|适配器|仓库)/.test(goal) && /(?:直接修改|修复)/.test(goal)){
      goal=goal.replace(/(?:^|[，。；\n])\s*(?:不得|禁止|不可|不要|不允许|不能)(?:修改|更改|改动)请求(?:对象)?(?:或|和|与)(?:读到的|读取的|原始)?快照\s*(?=[，。；\n]|$)/g,'。')
        .replace(/(?:^|[。；\n])\s*(?:不得|禁止|不可|不要|不允许|不能)(?:原地)?(?:修改|更改|改动)(?:传入的?)?请求(?:对象|参数)?\s*(?=[。；\n]|$)/g,'。')
        .replace(/(?:^|[。；\n])\s*(?:预检|校验|读取|验证)(?:阶段|本身)(?:不能|不得|禁止)(?:修改|改动|改|写入)文件\s*(?=[。；\n]|$)/g,'。');
    }
    goal=goal.replace(/(?:^|[。；\n])\s*(?:该函数|函数)?(?:不得|禁止|不可|不要|不允许|不能)(?:原地)?(?:修改|更改|改动)(?:传入的?|原始)?(?:输入(?:数组|参数|对象)?|实参|参数数组)\s*(?=[。；\n]|$)/g,'。');
  }
  if (!readOnlyIntent.test(goal)) return false;
  // A test specification can mention restricted commands as input data.
  if (/新增|编写|添加|生成|创建/.test(goal) && /测试文件|测试用例|单元测试/.test(goal)) {
    if (/禁止修改|禁止写入|只读检查|仅查看|只读审查|不允许修改|不要写入|不要改动/.test(goal)) return true;
    const instructions = goal.replace(/(?:验证|覆盖|断言|测试场景)[^。\n]+/g, '')
      .replace(/(?:不要|无需|禁止)安装依赖/g, '');
    return readOnlyIntent.test(instructions);
  }
  return true;
}
const agentIds = ['codex', 'agy', 'dsh'];
const compact = (value, length) => typeof value === 'string' ? value.trim().slice(0, length) : '';
const safePath = (file) => typeof file === 'string' && file.length <= 260 &&
  !path.win32.isAbsolute(file) && !path.posix.isAbsolute(file) &&
  !file.split(/[\\/]/).some((part) => !part || part === '.' || part === '..' || /[:*?"<>|]|[ .]$/.test(part));

export function parseTaskGraph(proposals, { members, coordinator, runId, userText }) {
  const tasks = [];
  const keys = new Map();
  const duplicates = new Set();
  if (proposals?.length > 128) throw new Error('计划超过 128 项，请按阶段拆分并保留需求清单');
  const restricted = requiresReadOnly(userText);
  const testSpec = /测试文件|单元测试|测试用例/.test(userText);
  const requested=deliveryContract(userText);
  const deviceOperation = !testSpec && externalAction.test(requested.instructions);
  for (const [index, draft] of (proposals || []).entries()) {
    const title = compact(draft?.title, 100);
    const description = compact(draft?.description, 1200);
    if (!title || !description) throw new Error('任务缺少标题或执行说明');
    const signature = (title + '\n' + description).toLowerCase();
    if (duplicates.has(signature)) throw new Error('计划重复安排了同一个步骤');
    duplicates.add(signature);
    const key = compact(draft.key, 40) || String(index + 1);
    if (keys.has(key)) throw new Error('任务编号重复');
    const declared = draft.files ?? [];
    if (!Array.isArray(declared) || !declared.every(safePath)) throw new Error('任务文件路径无效 · ' + title);
    const files = [...new Set(declared.map(file => file.replace(/\\/g, '/')))];
    const tools = draft.requiredTools ?? [];
    if (!Array.isArray(tools) || !tools.every(value => typeof value === 'string' &&
        /^[a-zA-Z][\w.-]*\/(?:[\w.-]{1,100}|\*)$/.test(value))) throw new Error('必需工具格式错误 · ' + title);
    const local=deliveryContract(title+'。'+description);
    const denied=Object.fromEntries(Object.keys(requested.denied).map(k=>[k,requested.denied[k] || local.denied[k]]));
    const authorInstructions=description.replace(
      /(?:dsh|agy|codex|反重力|DeepSeek|复核者|审查者|审阅者)\s*(?:负责|进行)?(?:独立)?只读(?:复核|审查|验收)/gi,'独立复核');
    const readOnly = restricted || draft.readOnly === true || requiresReadOnly(authorInstructions);
    const proposedAction=operations(title+'。'+description+'。'+(draft.acceptance || '')).instructions;
    if(!readOnly && !testSpec) {
      if(denied.install && /安装(?:依赖|软件|包|到)|\b(?:npm|pnpm|pip|yarn|bun)\s+(?:i|install|add|ci)\b/i.test(proposedAction)) throw Error('禁止安装，改用已有依赖 · '+title);
      if(denied.publish && /(?:发布|部署|推送|上传)(?:到|上线|软件|网页|生产|项目|服务|[。！]|$)|\b(?:npm publish|git push|deploy)\b/i.test(proposedAction)) throw Error('禁止发布，只能本地交付 · '+title);
      if(denied.network && /联网(?:获取|查询|下载)|在线下载|\b(?:curl|wget|git clone)\b/i.test(proposedAction)) throw Error('禁止联网，请使用本地资料 · '+title);
    }
    const difficulty = String(draft.difficulty || 'B').toUpperCase();
    if (!/^[SABC]$/.test(difficulty)) throw new Error('任务难度无效 · ' + title);
    const assignee = members.includes(draft.assignee) ? draft.assignee : coordinator;
    const reviewer = members.includes(draft.reviewer) && draft.reviewer !== assignee ? draft.reviewer : null;
    const exclusive = !readOnly && (!testSpec && externalAction.test(local.instructions) ||
      (deviceOperation && (proposals.length === 1 || !files.length && draft.readOnly !== true)));
    if (!readOnly && Object.values(denied).some(Boolean) && (exclusive || tools.length)) throw Error('操作受限，需拆为本地文件任务 · '+title);
    const task = {
      id: 'T-' + randomUUID().slice(0, 8), runId, title, description, assignee, reviewer, files,
      readOnly, difficulty, requirementKey: key, denied, protectedFiles:[...new Set([...requested.protectedFiles,...local.protectedFiles])], allowed:local.allowed,
      recommendedSkills: Array.isArray(draft.recommendedSkills) ? [...new Set(draft.recommendedSkills.filter(value =>
        typeof value === 'string' && value.trim() && value.length <= 100))].slice(0, 5) : [],
      recommendedPlugins: Array.isArray(draft.recommendedPlugins) ? [...new Set(draft.recommendedPlugins.filter(value =>
        typeof value === 'string' && value.trim() && value.length <= 100))].slice(0, 4) : [],
      requiredTools: [...new Set(tools)],
      exclusive, independent: draft.independent === true && !exclusive,
      acceptance: compact(draft.acceptance, 600) || '提供可复现的验证结果和产物',
      status: 'pending', keys: Array.isArray(draft.dependsOn) ? draft.dependsOn.map(String) : []
    };
    // Existing plans without explicit dependencies retain their ordered, non-independent steps.
    if (!Array.isArray(draft.dependsOn) && !task.independent && index > 0) task.keys.push([...keys.keys()].at(-1));
    keys.set(key, task.id);
    tasks.push(task);
  }
  const graph = new Map(tasks.map((task) => [task.id, task]));
  for (const task of tasks) {
    task.dependsOn = [...new Set(task.keys.map((key) => {
      if (!keys.has(key)) throw new Error('任务引用了不存在的前置步骤');
      return keys.get(key);
    }))];
    delete task.keys;
  }
  const visited = new Set();
  const visiting = new Set();
  function visit(id) {
    if (visiting.has(id)) throw new Error('任务依赖存在循环');
    if (visited.has(id)) return;
    visiting.add(id);
    graph.get(id).dependsOn.forEach(visit);
    visiting.delete(id);
    visited.add(id);
  }
  graph.forEach((_, id) => visit(id));
  return tasks;
}

const fullPath = (value) => path.resolve(value).toLowerCase();
const overlaps = (a, b) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);

export class CollaborationScheduler {
  constructor() {
    this.active = new Map();
    this.turns = new Map();
    this.unresolvedResources = new Map();
  }

  async withAgent(agent, signal, callback) {
    const preceding = this.turns.get(agent);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    this.turns.set(agent, held);
    if (preceding) await preceding;
    try {
      signal?.throwIfAborted();
      return await callback();
    } finally {
      release();
      if (this.turns.get(agent) === held) this.turns.delete(agent);
    }
  }

  _waitReason(task, workspace) {
    const root = fullPath(workspace);
    const files = task.files.map((file) => fullPath(path.join(workspace, file)));
    if (task.exclusive && this.unresolvedResources.has('external')) return '上一次设备或发布操作的结果待核实';
    for (const current of this.active.values()) {
      if (current.agent === task.assignee) return '该成员正在办理另一项任务';
      if (task.exclusive && current.task.exclusive) return '另一项任务正在使用设备或发布资源';
      if ((task.mcpResources || []).some(service => (current.task.mcpResources || []).includes(service))) {
        return '等待共享 MCP 完成可能改变状态的操作';
      }
      if (!overlaps(root, current.root) || task.readOnly || current.task.readOnly) continue;
      if (!task.independent || !current.task.independent || !files.length || !current.files.length ||
          files.some((file) => current.files.some((other) => overlaps(file, other)))) {
        return '等待同一工作区的写入结束';
      }
    }
    return this.turns.has(task.assignee) ? '该成员的会话正在使用' : '';
  }

  _planReady(pending, graph, workspace, candidatesFor, impacts) {
    // This is a ranking hint, never a lease. Eligibility is rechecked at launch.
    const ready = [];
    const actors = new Set();
    for (const task of pending) {
      if (task.dependsOn.some(id => graph.get(id)?.status !== 'done')) continue;
      let seats = candidatesFor(task);
      if (!seats.length) continue;
      if ((!task.independent || task.exclusive) && seats.includes(task.assignee)) seats = [task.assignee];
      seats = seats.filter(agent => !this._waitReason({ ...task, assignee: agent }, workspace));
      if (!seats.length) continue;
      for (const agent of seats) actors.add(agent);
      ready.push({
        id: task.id, seats, owner: task.assignee, judge: task.reviewer,
        files: task.files.map(f => f.replaceAll('\\', '/')), services: task.mcpResources || [],
        read: Boolean(task.readOnly), device: Boolean(task.exclusive),
        serial: !task.independent, weight: impacts.get(task.id) || 0
      });
      // Outside the bounded planner contract keep the original greedy ordering.
      if (ready.length > 12 || actors.size > 3) return new Map();
    }
    return ready.length > 1 ? new Map(planner.dispatch(ready, [])) : new Map();
  }

  async run(tasks, { workspace, signal, execute, update, onProgress, members = [], getCandidates = (task) => members.length ? members : [task.assignee], isPaused = () => false }) {
    const graph = new Map(tasks.map((task) => [task.id, task]));
    const pending = new Set(tasks.filter(t=>!t.reuseVerified));
    const active = new Set();
    const terminal = (task) => !['pending', 'in_progress', 'review'].includes(task.status);
    const transition = async (task, patch) => {
      const changed = Object.entries(patch).some(([key, value]) => task[key] !== value);
      if (!changed) return;
      Object.assign(task, patch);
      await update(task, patch);
      onProgress();
    };
    try {
      while (pending.size || active.size) {
        let launched = false;
        const impacts = new Map();
        for (const job of pending) for (const dep of job.dependsOn) impacts.set(dep, (impacts.get(dep) || 0) + 1);
        const choices = task => {
          const seats = [...new Set(getCandidates(task))];
          return task.lockAuthor || task.resumeReview ? seats.filter(id=>id===task.assignee) : seats;
        };
        const selected = signal.aborted || isPaused() ? new Map() :
          this._planReady(pending, graph, workspace, choices, impacts);
        const eligible = [...pending].sort((a, b) => {
          if (selected.has(a.id) || selected.has(b.id)) return Number(selected.has(b.id)) - Number(selected.has(a.id));
          return choices(a).length - choices(b).length || (impacts.get(b.id)||0) - (impacts.get(a.id)||0);
        });
        for (const task of eligible) {
          const dependencies = task.dependsOn.map((id) => graph.get(id));
          const blocker = dependencies.find((entry) => terminal(entry) && entry.status !== 'done');
          if (signal.aborted || blocker || (task.exclusive && this.unresolvedResources.has('external'))) {
            pending.delete(task);
            const waitReason = signal.aborted ? '本轮已请求停止' : blocker
              ? '前置任务未通过 · ' + blocker.title : '上一次设备或发布操作的结果待核实';
            await transition(task, { status: 'paused', waitReason });
            continue;
          }
          const waiting = dependencies.find((entry) => entry.status !== 'done');
          const candidates = choices(task);
          if (!waiting && !candidates.length) {
            pending.delete(task);
            await transition(task, { status: 'paused',
              waitReason: task.requiredTools?.length ? '候选成员当前不能使用所需工具 · ' + task.requiredTools.join('、') : '没有可用且满足难度上限的成员 · ' + (task.difficulty || 'B') });
            continue;
          }
          let reason = waiting ? '等待 · ' + waiting.title : isPaused() ? '派单已暂停' : this._waitReason(task, workspace);
          const suggested = selected.get(task.id);
          const reroute = !waiting && !isPaused() && task.independent && !task.exclusive &&
            suggested && suggested !== task.assignee && candidates.includes(suggested) &&
            !this._waitReason({ ...task, assignee: suggested }, workspace);
          const canMove = !waiting && !isPaused() && (!candidates.includes(task.assignee) ||
            (reason && task.independent && !task.exclusive));
          let transfer;
          if (reroute || canMove) {
            const ordered = [...candidates].sort((a, b) => Number(a === task.reviewer) - Number(b === task.reviewer));
            const free = reroute ? suggested : ordered.find(agent => !this._waitReason({ ...task, assignee: agent }, workspace));
            if (free) {
              transfer = { assignedFrom: task.assignee, assignee: free,
                dispatchReason: reroute ? '按整批可并行任务数分配空闲成员' :
                  task.requiredTools?.length ? '根据已发现的工具派单' : '由空闲成员接手' };
              reason = '';
            } else if (!candidates.includes(task.assignee)) {
              reason = '等待具备所需工具的成员';
            }
          }
          if (reason) {
            await transition(task, { waitReason: reason });
            continue;
          }
          pending.delete(task);
          // Reserve synchronously before any asynchronous UI notification. A
          // concurrent room must already see the final assignee and file lease.
          const lease = { agent: transfer?.assignee || task.assignee, task, root: fullPath(workspace),
            files: task.files.map((file) => fullPath(path.join(workspace, file))) };
          this.active.set(task.id, lease);
          const promise = (async () => {
            try {
              await transition(task, { ...transfer, status: 'in_progress', waitReason: '', startedAt: Date.now() });
              const result = await execute(task, lease);
              if (task.exclusive && result.status !== 'done' && result.effectUnknown) {
                this.unresolvedResources.set('external', task.id);
              }
              await transition(task, { ...result, finishedAt: Date.now() });
            } catch (error) {
              if (task.exclusive) this.unresolvedResources.set('external', task.id);
              await transition(task, { status: 'unknown', resultSummary: error.message, finishedAt: Date.now() });
            } finally {
              this.active.delete(task.id);
              active.delete(promise);
            }
          })();
          active.add(promise);
          launched = true;
        }
        if (!pending.size && !active.size) break;
        if (!launched) await Promise.race([...active, delay(80)]);
      }
    } finally {
      await Promise.allSettled([...active]);
    }
  }
}

export function selectMembers(text, enabled) {
  const named = [];
  for (const match of text.matchAll(/@(反重力|antigravity|gemini|agy|codex|gpt|deepseek|dsh)/gi)) {
    const alias = match[1].toLowerCase();
    const id = ['反重力', 'antigravity', 'gemini', 'agy'].includes(alias) ? 'agy'
      : ['codex', 'gpt'].includes(alias) ? 'codex' : 'dsh';
    if (agentIds.includes(id) && !named.includes(id)) named.push(id);
  }
  return { named, members: named.length ? named.filter((id) => enabled.includes(id)) : enabled };
}

