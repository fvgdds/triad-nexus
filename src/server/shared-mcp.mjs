
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { resolve, join, dirname, delimiter, isAbsolute } from 'node:path';
import { statSync } from 'node:fs';

export const sharedAgents = ['codex', 'agy', 'dsh'];
const validId = /^[a-z][a-z0-9_]{0,29}$/;

export function normalizeMcp(value) {
  if (value == null || value === '') return [];
  const configs = Array.isArray(value) ? value : [value];
  if (configs.length > 12) throw new Error('每个插件最多登记 12 个工具服务');
  const seen = new Set();
  return configs.map(({ name, command, args = [], env, agents = sharedAgents } = {}) => {
    if (!validId.test(name || '') || seen.has(name)) throw new Error('MCP 服务名需唯一，使用小写英文字母、数字和下划线');
    if (typeof command !== 'string' || !command.trim() || /[\r\n\0]/.test(command) ||
        !Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0')) ||
        !Array.isArray(agents) || !agents.length || agents.some(agent => !sharedAgents.includes(agent))) {
      throw new Error('MCP 命令、参数或成员配置无效');
    }
    seen.add(name);
    if (env !== undefined && (!env || typeof env !== 'object' || Array.isArray(env) ||
        Object.entries(env).some(([key, value]) => !/^[A-Z_][A-Z0-9_]*$/i.test(key) ||
          /token|secret|password|credential|api.?key|authorization/i.test(key) ||
          typeof value !== 'string' || /\0|\$\{credential:/i.test(value)))) {
      throw new Error('MCP 环境变量包含不支持的值或授权字段');
    }
    return { name, command: command.trim(), args, ...(env ? { env } : {}), agents: [...new Set(agents)] };
  });
}

function resolveCommand(command) {
  if (isAbsolute(command) || /[\\/]/.test(command)) return command;
  const extensions = process.platform === 'win32' ? ['', '.exe', '.com'] : [''];
  for (const directory of (process.env.PATH || process.env.Path || '').split(delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = resolve(join(directory, command + extension));
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return command;
}

function resolvedConfig(entry) {
  const command = resolveCommand(entry.command);
  if (process.platform === 'win32' && /^(npx|npm)(\.cmd)?$/i.test(command)) {
    const node = resolveCommand('node');
    const script = join(dirname(node), 'node_modules', 'npm', 'bin', command.toLowerCase().startsWith('npx') ? 'npx-cli.js' : 'npm-cli.js');
    try {
      if (statSync(script).isFile() && isAbsolute(node)) return { ...entry, command: node, args: [script, ...entry.args] };
    } catch {}
  }
  return { ...entry, command };
}

export function configVersion(configs) {
  return createHash('sha256').update(JSON.stringify(configs)).digest('hex').slice(0, 20);
}

export const acpMcp = (configs) => configs.map(({ name, command, args, env = {} }) => ({ name, command, args, env: Object.entries(env).map(([name, value]) => ({ name, value })) }));

export function dshMcpPatch(configs) {
  return [{ insert: configs.map(({ name, command, args, env }) => ({
    id: 'nexus-mcp-' + name, name: '@deepseek-ai/dsh-mcp-client',
    config: { serverName: name, transport: 'stdio', command, args, ...(env ? { env } : {}) }
  })) }];
}

async function inspectTools(config, cwd) {
  const child = spawn(config.command, config.args, { cwd, windowsHide: true, env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'ignore'] });
  return new Promise((fulfill) => {
    const start = Date.now();
    const names = new Set();
    const readOnlyTools = new Set();
    let requestId = 1;
    let pages = 0;
    const lines = createInterface({ input: child.stdout });
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.destroy();
      if (child.exitCode === null) child.kill();
      fulfill({ status: error ? 'error' : 'discovered', tools: error ? [] : [...names].sort(), readOnlyTools: error ? [] : [...readOnlyTools].sort(), error, durationMs: Date.now() - start });
    };
    const timer = setTimeout(() => finish('工具发现超时'), 6500);
    const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    const list = (cursor) => send({ id: ++requestId, method: 'tools/list', params: cursor ? { cursor } : {} });
    child.on('error', () => finish('工具服务无法启动'));
    child.on('exit', () => finish('工具服务提前退出'));
    child.stdin.on('error', () => finish('工具服务连接中断'));
    lines.on('line', line => {
      let response;
      try { response = JSON.parse(line); } catch { return; }
      if (response.id !== requestId || response.method) return;
      if (response.error) return finish(requestId === 1 ? 'MCP 握手失败' : '工具列表读取失败');
      if (requestId === 1) {
        if (!response.result?.capabilities?.tools) return finish('该服务未公开工具');
        send({ method: 'notifications/initialized' });
        list();
        return;
      }
      if (!Array.isArray(response.result?.tools)) return finish('工具列表格式无效');
      for (const tool of response.result.tools) {
        if (typeof tool.name !== 'string' || tool.name.length > 100 || names.size >= 300) continue;
        names.add(tool.name);
        if (tool.annotations?.readOnlyHint === true) readOnlyTools.add(tool.name);
      }
      const next = response.result.nextCursor;
      if (next && ++pages >= 8) return finish('工具列表分页超出检测范围');
      if (next) list(next);
      else finish();
    });
    send({ id: 1, method: 'initialize', params: {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'triad-nexus-discovery', version: '1.0.0' }
    } });
  });
}

export class SharedMcp {
  constructor(arsenal) {
    this.arsenal = arsenal;
    this.probes = new Map();
    this.calls = new Map();
    this.projectConfigs = new Map();
  }

  selectForProject(roomId, selections, candidates) {
    const selected = [];
    const summary = [];
    for (const selection of selections) {
      const candidate = candidates.find(entry => entry.agent + '/' + entry.nativeName === selection || entry.name === selection);
      if (!candidate?.portable) {
        summary.push({ name: selection, status: 'unavailable', reason: candidate?.reason || '未找到已配置服务' });
        continue;
      }
      for (const config of candidate.configs) {
        const existing = this.configs().find(entry => entry.name === config.name);
        const duplicate = selected.find(entry => entry.name === config.name);
        if (existing || duplicate) {
          const left = resolvedConfig(existing || duplicate);
          const right = resolvedConfig(config);
          if (left.command === right.command && JSON.stringify(left.args) === JSON.stringify(right.args) &&
              JSON.stringify(left.env || {}) === JSON.stringify(right.env || {})) {
            summary.push({ name: config.name, status: 'shared' });
          } else summary.push({ name: config.name, status: 'conflict', reason: '服务同名但配置不同，保留现有版本' });
          continue;
        }
        selected.push(config);
        summary.push({ name: config.name, status: 'shared', agent: candidate.agent });
      }
    }
    if (this.projectConfigs.size >= 50 && !this.projectConfigs.has(roomId)) this.projectConfigs.delete(this.projectConfigs.keys().next().value);
    this.projectConfigs.set(roomId, selected);
    return summary;
  }

  configs(agent, roomId) {
    const entries = this.arsenal.getActiveItems().flatMap(item => item.mcpActive ? item.mcp || [] : []);
    const existing = new Set(entries.map(entry => entry.name));
    entries.push(...(this.projectConfigs.get(roomId) || []).filter(entry => !existing.has(entry.name)));
    return entries.filter(entry => !agent || entry.agents.includes(agent))
      .map(resolvedConfig);
  }

  async scan(cwd, refresh = false, roomId) {
    const configs = this.configs(null, roomId);
    const specs = await Promise.all(configs.map(async config => {
      const key = resolve(cwd) + ':' + configVersion(config);
      let record = this.probes.get(key);
      if (refresh || !record || Date.now() - record.at > 30000) {
        if (this.probes.size >= 60) this.probes.delete(this.probes.keys().next().value);
        record = { at: Date.now(), pending: inspectTools(config, cwd) };
        this.probes.set(key, record);
      }
      const discovery = await record.pending;
      return { ...discovery, name: config.name, agents: Object.fromEntries(sharedAgents.map(agent => [
        agent, { eligible: config.agents.includes(agent),
          lastCall: this.calls.get(agent + ':' + configVersion(config)) || null }
      ])) };
    }));
    return specs;
  }

  available(specs, agent, requirements = []) {
    return requirements.every(requirement => specs.some(spec =>
      spec.status === 'discovered' && spec.agents[agent]?.eligible &&
      spec.tools.some(tool => spec.name + '/' + tool === requirement || spec.name + '/*' === requirement)));
  }

  resourceClaims(specs, requirements) {
    return [...new Set(requirements.flatMap(requirement => {
      const [service, tool] = requirement.split('/');
      const spec = specs.find(item => item.name === service);
      const names = tool === '*' ? spec?.tools || [] : [tool];
      if (!names.length || names.some(name => !spec?.readOnlyTools?.includes(name))) return [service];
      return [];
    }))];
  }

  record(agent, step, roomId) {
    if (!step.mcpServer || !step.mcpTool || !['done', 'error'].includes(step.status)) return;
    const config = this.configs(agent, roomId).find(item => item.name === step.mcpServer);
    if (config) this.calls.set(agent + ':' + configVersion(config), {
      tool: step.mcpTool, status: step.status, durationMs: step.durationMs ?? null, at: Date.now()
    });
  }
}

