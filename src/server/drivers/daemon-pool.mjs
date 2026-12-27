import {turnBudget} from './turn-budget.mjs';
import { acpMcp, configVersion } from '../shared-mcp.mjs';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { spawn, execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { prepareDshPatch, detectNativeBinaries, localizeCliError, localizeToolName } from './registry.mjs';
import { killProcessTree } from './base-cli.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Generic newline-delimited JSON-RPC 2.0 stdio transport for persistent native agent daemons.
 */
class JsonRpcStdioClient extends EventEmitter {
  constructor({ name, executable, args, cwd, env = {} }) {
    super();
    this.name = name;
    this.executable = executable;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.alive = false;
  }

  start() {
    if (this.proc) return;
    this.proc = spawn(this.executable, this.args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env, FORCE_COLOR: '0', NO_COLOR: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.alive = true;

    const rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      // Response to a client request
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
        const waiter = this.pending.get(msg.id);
        if (waiter) {
          this.pending.delete(msg.id);
          clearTimeout(waiter.timer);
          if (msg.error) {
            const errText =
              typeof msg.error === 'string'
                ? msg.error
                : msg.error.message || JSON.stringify(msg.error);
            waiter.reject(new Error(errText));
          } else {
            waiter.resolve(msg.result);
          }
        }
        return;
      }

      // Server-to-client RPC request (e.g., tool permission approval)
      if (msg.id !== undefined && msg.method) {
        this.emit('serverRequest', msg);
        return;
      }

      // Server notification
      if (msg.method) {
        this.emit('notification', msg);
      }
    });

    const errRl = readline.createInterface({ input: this.proc.stderr, crlfDelay: Infinity });
    errRl.on('line', (line) => {
      if (line.trim()) this.emit('stderr', line.trim());
    });

    this.proc.on('exit', (code) => {
      this.alive = false;
      rl.close();
      errRl.close();
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`${this.name} 持久连接已断开 (code ${code ?? 0})`));
      }
      this.pending.clear();
      this.proc = null;
      this.emit('exit', code);
    });

    this.proc.on('error', (err) => {
      this.alive = false;
      this.emit('error', err);
    });
  }

  request(method, params = {}, timeoutMs = 60_000) {
    if (!this.proc || !this.alive) {
      return Promise.reject(new Error(`${this.name} 守护进程未就绪`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.name} 请求超时 (${method})`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', 'utf8');
    });
  }

  notify(method, params = {}) {
    if (!this.proc || !this.alive) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n', 'utf8');
  }

  respond(id, result = {}) {
    if (!this.proc || !this.alive) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n', 'utf8');
  }

  async stop() {
    if (!this.proc) return;
    const pid = this.proc.pid;
    this.alive = false;
    this.proc = null;
    await killProcessTree(pid);
  }
}

/**
 * Ensures the `triad-acp` profile exists in `~/.dsh/profiles/triad-acp` so DSH can run as a persistent ACP server.
 */
async function ensureDshAcpProfile(dshBin) {
  const profileDir = path.join(os.homedir(), '.dsh', 'profiles', 'triad-acp');
  if (fs.existsSync(path.join(profileDir, 'package.json'))) return true;
  return new Promise((resolve) => {
    execFile(
      dshBin.executable,
      [dshBin.entryScript, '--profile', 'triad-acp', '--from-default-profile', 'acp', '--help'],
      { timeout: 25_000, windowsHide: true, env: { ...process.env, ...dshBin.extraEnv } },
      (err) => resolve(!err)
    );
  });
}

/**
 * Persistent Pre-Connected Native Agent Pool:
 * Boots and maintains hot persistent connections to Antigravity ACP, Codex App-Server, and DSH ACP
 * immediately when Triad Nexus starts, providing:
 * 1) 0ms cold-boot latency when sending chat messages
 * 2) Live model & reasoning effort discovery and instant model switching
 * 3) True character-by-character streaming deltas
 */
// Only for item/completed events with a matching item/started entry.
// Codex ThreadItem.imageView has id and path, but no status or exitCode.
export function codexCompletedStatus(item,started) {
  if (['failed','declined','cancelled','interrupted'].includes(item.status) ||
      (Number.isInteger(item.exitCode) && item.exitCode!==0) || item.error) return 'error';
  if (item.status==='completed') return 'done';
  if (item.type==='imageView' && started.itemType==='imageView' && item.id && item.id===started.id &&
      item.status===undefined && item.exitCode===undefined && typeof item.path==='string' &&
      item.path.trim() && item.path===started.command) return 'done';
  return 'unknown';
}

export class PersistentDaemonPool extends EventEmitter {
  constructor({ defaultWorkspaceDir }) {
    super();
    this.defaultWorkspaceDir = defaultWorkspaceDir;
    this.clients = { agy: null, codex: null, dsh: null };
    // Map `${agentId}:${roomId}:${cwd}` -> native sessionId / threadId
    this.roomSessions = new Map();
    this.codexThreadModels = new Map();
    this.writableSessions = new Set();
    this.modelChanges = new Map();
    // Active in-flight turn listeners
    this.acpTurnListeners = { agy: new Map(), dsh: new Map() };
    this.codexTurnListeners = new Map();
    this.activeCodexTurns = new Map();

    this.capabilities = {
      agy: { image: true },
      codex: { image: true },
      dsh: { image: false }
    };

    this.status = {
      agy: {
        state: 'connecting', // connecting | ready | error | offline
        detail: '正在建立反重力持久连接...',
        latencyMs: null,
        selectedModel: null,
        selectedEffort: null,
        models: [],
        efforts: []
      },
      codex: {
        state: 'connecting',
        detail: '正在建立 Codex 持久连接...',
        latencyMs: null,
        selectedModel: null,
        selectedEffort: null,
        models: [],
        efforts: [
          { id: 'low', label: '快速思考 (Low)' },
          { id: 'medium', label: '均衡思考 (Medium)' },
          { id: 'high', label: '深度思考 (High)' },
          { id: 'xhigh', label: '超深推演 (XHigh)' }
        ]
      },
      dsh: {
        state: 'connecting',
        detail: '正在预热 DeepSeek 引擎（首次约需10秒）...',
        latencyMs: null,
        selectedModel: null,
        selectedEffort: null,
        models: [],
        efforts: []
      }
    };
  }

  getPublicStatus() {
    return this.status;
  }

  getModelDisplayLabel(agentId) {
    const st = this.status[agentId];
    if (!st) return '';
    const found = st.models.find((m) => m.id === st.selectedModel);
    let label = found ? found.label : st.selectedModel || '客户端默认';
    // Clean up JSON array model id if raw
    if (label && label.startsWith('[')) {
      try {
        const arr = JSON.parse(label);
        label = arr[1] || label;
      } catch {
        // ignore
      }
    }
    if (agentId === 'codex' && st.selectedEffort) {
      const effMap = { low: '快速', medium: '均衡', high: '深度', xhigh: '超深', max: 'Max', ultra: 'Ultra', persistent: '持续' };
      label = `${label} · ${effMap[st.selectedEffort] || st.selectedEffort}`;
    }
    return label;
  }

  _updateStatus(agentId, patch) {
    Object.assign(this.status[agentId], patch);
    this.emit('status', { agentId, status: this.status[agentId], all: this.status });
  }

  async bootAll(charter = null) {
    await fsp.mkdir(this.defaultWorkspaceDir, { recursive: true });
    const isoRoot = path.resolve(__dirname, '..', '..', '..', '.data', 'isolated-sessions');
    await fsp.mkdir(path.join(isoRoot, 'dsh-sessions'), { recursive: true });
    await fsp.mkdir(path.join(isoRoot, 'dsh-storages'), { recursive: true });
    // Boot all 3 persistent daemons concurrently without blocking HTTP startup!
    Promise.allSettled([
      this.bootAgy(charter),
      this.bootCodex(charter),
      this.bootDsh(charter)
    ]);
  }

  async reconnectAgent(agentId, charter = null) {
    if (this.clients[agentId]) {
      await this.clients[agentId].stop().catch(() => {});
      this.clients[agentId] = null;
    }
    for (const key of [...this.roomSessions.keys()]) {
      if (key.startsWith(`${agentId}:`)) {
        this.codexThreadModels.delete(this.roomSessions.get(key));
        this.roomSessions.delete(key);
      }
    }
    if (agentId === 'agy') return this.bootAgy(charter);
    if (agentId === 'codex') return this.bootCodex(charter);
    if (agentId === 'dsh') return this.bootDsh(charter);
  }

  /* ---------------- 1. Antigravity Persistent ACP Daemon ---------------- */
  async bootAgy(charter = null) {
    const bins = detectNativeBinaries(charter);
    if (!bins.agy.available) {
      this._updateStatus('agy', { state: 'offline', detail: '未检测到反重力 agy.exe' });
      return;
    }

    const t0 = Date.now();
    this._updateStatus('agy', { state: 'connecting', detail: '正在连接反重力持久服务...' });

    const client = new JsonRpcStdioClient({
      name: '反重力',
      executable: bins.agy.executable,
      args: ['acp', '--app-data-dir', 'triad-nexus-agy'],
      cwd: this.defaultWorkspaceDir
    });

    client.on('serverRequest', (req) => {
      if (req.method === 'session/request_permission' || req.method === 'session/requestPermission') {
        if (!this.writableSessions.has(req.params?.sessionId)) {
          client.respond(req.id, { outcome: { outcome: 'cancelled' } });
          return;
        }
        const allowOpt = req.params?.options?.find((o) => o.kind?.includes('allow'))?.optionId || 'allow-once';
        client.respond(req.id, { outcome: { outcome: 'selected', optionId: allowOpt } });
      } else {
        client.respond(req.id, {});
      }
    });

    client.on('notification', (msg) => {
      if (msg.method === 'session/update' && msg.params?.sessionId) {
        const listener = this.acpTurnListeners.agy.get(msg.params.sessionId);
        listener?.(msg.params.update);
      }
    });

    client.on('exit', () => {
      if (this.clients.agy === client) {
        this._updateStatus('agy', { state: 'error', detail: '连接已断开，点此可一键重连' });
      }
    });

    try {
      client.start();
      await client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'triad-nexus', version: '3.0.0' }
      }, 20_000);

      // Pre-warm initial session & fetch live model list!
      const warm = await client.request('session/new', {
        cwd: this.defaultWorkspaceDir,
        mcpServers: []
      }, 25_000);

      this.clients.agy = client;
      const avail = warm?.models?.availableModels || [];
      const parsedModels = avail.map((m) => ({
        id: m.modelId,
        label: m.name || m.modelId
      }));

      // Use the client's live catalog. No developer-specific fallback IDs.
      const currentDefault =
        parsedModels.find((m) => m.id === this.status.agy.selectedModel)?.id ||
        warm?.models?.currentModelId ||
        parsedModels[0]?.id || null;

      if (warm?.sessionId) {
        this.roomSessions.set(`agy:warm:${this.defaultWorkspaceDir}`, warm.sessionId);
        if (currentDefault && currentDefault !== warm?.models?.currentModelId) {
          await client.request('session/set_model', { sessionId: warm.sessionId, modelId: currentDefault });
        }
      }

      this._updateStatus('agy', {
        state: 'ready',
        latencyMs: Date.now() - t0,
        detail: '已在线就绪（零冷启动）',
        models: parsedModels.length ? parsedModels : this.status.agy.models,
        selectedModel: currentDefault
      });
    } catch (err) {
      await client.stop().catch(() => {});
      this._updateStatus('agy', {
        state: 'error',
        detail: localizeCliError(err.message, '反重力')
      });
    }
  }

  /* ---------------- 2. Codex Persistent App-Server Daemon ---------------- */
  async bootCodex(charter = null) {
    const bins = detectNativeBinaries(charter);
    if (!bins.codex.available) {
      this._updateStatus('codex', { state: 'offline', detail: '未检测到官方 Codex 客户端' });
      return;
    }

    const t0 = Date.now();
    this._updateStatus('codex', { state: 'connecting', detail: '正在连接 Codex 常驻服务...' });

    const args = bins.codex.entryScript ? [bins.codex.entryScript, 'app-server'] : ['app-server'];
    const client = new JsonRpcStdioClient({
      name: 'Codex',
      executable: bins.codex.executable,
      args,
      cwd: this.defaultWorkspaceDir,
      env: bins.codex.extraEnv
    });

    client.on('serverRequest', (req) => {
      const allowed = this.writableSessions.has(req.params?.threadId);
      client.respond(req.id, { decision: allowed ? 'accept' : 'decline', approved: allowed });
    });

    client.on('notification', (msg) => {
      const threadId = msg.params?.threadId || msg.params?.turn?.threadId;
      if (threadId) {
        const handler = this.codexTurnListeners.get(threadId);
        handler?.(msg.method, msg.params);
      } else if (msg.method === 'error') {
        // Broadcast to any active codex listener if threadId omitted
        for (const [, h] of this.codexTurnListeners) h('error', msg.params);
      }
    });

    client.on('exit', () => {
      if (this.clients.codex === client) {
        this._updateStatus('codex', { state: 'error', detail: '连接已断开，点此重连' });
      }
    });

    try {
      client.start();
      await client.request('initialize', {
        clientInfo: { name: 'triad-nexus', version: '3.0.0' }
      }, 15_000);
      client.notify('initialized', {});

      const models = new Map();
      const cursors = new Set();
      let cursor;
      do {
        const page = await client.request('model/list', cursor ? { cursor } : {}, 15_000);
        for (const model of page?.data || []) {
          const id = model.id || model.model;
          if (!id || model.hidden) continue;
          models.set(id, {
            id, label: model.displayName || id, isDefault: Boolean(model.isDefault),
            defaultEffort: model.defaultReasoningEffort,
            efforts: (model.supportedReasoningEfforts || []).map(item => ({
              id: item.reasoningEffort, label: item.reasoningEffort, description: item.description
            })).filter(item => item.id)
          });
        }
        cursor = page?.nextCursor;
        if (cursor && cursors.has(cursor)) throw new Error('客户端模型列表分页异常');
        cursors.add(cursor);
      } while (cursor);
      if (!models.size) throw new Error('未获取到可用模型，请检查 Codex 登录状态');
      this.clients.codex = client;
      const preferred = this.status.codex.selectedModel ||
        [...models.values()].find(item => item.isDefault)?.id || models.keys().next().value;
      const selected = models.get(preferred);
      const efforts = selected?.efforts || [];
      const previousEffort = this.status.codex.selectedEffort;
      this._updateStatus('codex', {
        state: 'ready', latencyMs: Date.now() - t0,
        detail: selected ? '已连接 · ' + models.size + ' 个可用模型' : '已保存的型号当前不可用，请重新选择',
        models: [...models.values()], catalogLoaded: true, executable: bins.codex.displayPath,
        selectedModel: preferred, modelUnavailable: !selected, efforts,
        selectedEffort: efforts.some(item => item.id === previousEffort) ? previousEffort :
          selected?.defaultEffort || efforts[0]?.id || previousEffort
      });
    } catch (err) {
      await client.stop().catch(() => {});
      this._updateStatus('codex', {
        state: 'error',
        detail: localizeCliError(err.message, 'Codex')
      });
    }
  }

  /* ---------------- 3. DeepSeek / DSH Persistent ACP Daemon ---------------- */
  async bootDsh(charter = null) {
    const bins = detectNativeBinaries(charter);
    if (!bins.dsh.available) {
      this._updateStatus('dsh', { state: 'offline', detail: '未检测到 DSH Desktop 客户端' });
      return;
    }

    const t0 = Date.now();
    this._updateStatus('dsh', {
      state: 'connecting',
      detail: '正在后台预热 DSH 插件树（只预热一次，发消息不再等待）...'
    });

    await ensureDshAcpProfile(bins.dsh);

    const client = new JsonRpcStdioClient({
      name: 'DeepSeek',
      executable: bins.dsh.executable,
      args: [bins.dsh.entryScript, '--profile', 'triad-acp', '--patch', await prepareDshPatch()],
      cwd: this.defaultWorkspaceDir,
      env: bins.dsh.extraEnv
    });

    client.on('serverRequest', (req) => {
      if (req.method === 'session/request_permission' || req.method === 'session/requestPermission') {
        if (!this.writableSessions.has(req.params?.sessionId)) {
          client.respond(req.id, { outcome: { outcome: 'cancelled' } });
          return;
        }
        const allowOpt = req.params?.options?.find((o) => o.kind?.includes('allow'))?.optionId || 'allow-once';
        client.respond(req.id, { outcome: { outcome: 'selected', optionId: allowOpt } });
      } else {
        client.respond(req.id, {});
      }
    });

    client.on('notification', (msg) => {
      if (msg.method === 'session/update' && msg.params?.sessionId) {
        const listener = this.acpTurnListeners.dsh.get(msg.params.sessionId);
        listener?.(msg.params.update);
      }
    });

    client.on('exit', () => {
      if (this.clients.dsh === client) {
        this._updateStatus('dsh', { state: 'error', detail: '连接已断开，点此重连' });
      }
    });

    try {
      client.start();
      const initRes = await client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'triad-nexus', version: '3.0.0' }
      }, 40_000);
      this.capabilities.dsh.image = Boolean(initRes?.agentCapabilities?.promptCapabilities?.image);

      const warm = await client.request('session/new', {
        cwd: this.defaultWorkspaceDir,
        mcpServers: []
      }, 30_000);

      this.clients.dsh = client;

      // Extract flattened model options from ACP configOptions
      const modelOpt = (warm?.configOptions || []).find((o) => o.id === 'model');
      const parsedModels = [];
      if (modelOpt?.options) {
        for (const groupOrItem of modelOpt.options) {
          if (Array.isArray(groupOrItem.options)) {
            for (const sub of groupOrItem.options) {
              parsedModels.push({
                id: sub.value,
                label: groupOrItem.name ? `${sub.name} (${groupOrItem.name})` : sub.name
              });
            }
          } else if (groupOrItem.value) {
            parsedModels.push({ id: groupOrItem.value, label: groupOrItem.name || groupOrItem.value });
          }
        }
      }

      const currentVal = modelOpt?.currentValue || parsedModels[0]?.id || this.status.dsh.selectedModel;
      if (warm?.sessionId) {
        this.roomSessions.set(`dsh:warm:${this.defaultWorkspaceDir}`, warm.sessionId);
      }

      this._updateStatus('dsh', {
        state: 'ready',
        latencyMs: Date.now() - t0,
        detail: '已在线就绪（零冷启动）',
        models: parsedModels.length ? parsedModels : this.status.dsh.models,
        selectedModel: parsedModels.some(item => item.id === this.status.dsh.selectedModel) ? this.status.dsh.selectedModel : currentVal
      });
    } catch (err) {
      await client.stop().catch(() => {});
      this._updateStatus('dsh', {
        state: 'error',
        detail: localizeCliError(err.message, 'DeepSeek')
      });
    }
  }

  /**
   * Instantaneously switches an agent's active model (and reasoning effort for Codex)
   * across existing warm sessions and future turns!
   */
  async setAgentModel(agentId, { modelId, effort }) {
    const st = this.status[agentId];
    if (!st) throw new Error('未知成员');
    if (this.modelChanges.has(agentId)) throw new Error('正在切换模型，请稍后重试');
    const change = this._switchModel(agentId, modelId, effort);
    this.modelChanges.set(agentId, change);
    try { return await change; }
    finally { this.modelChanges.delete(agentId); }
  }

  async _switchModel(agentId, modelId, effort) {
    const st = this.status[agentId];
    const client = this.clients[agentId];
    if (agentId === 'codex' && st.catalogLoaded) {
      const selected = st.models.find(item => item.id === (modelId || st.selectedModel));
      if (!selected) throw new Error('客户端当前未列出该模型');
      const supported = value => selected.efforts.some(item => item.id === value);
      if (effort && !supported(effort)) throw new Error('所选模型不支持此思考强度');
      effort ||= supported(st.selectedEffort) ? st.selectedEffort : selected.defaultEffort || selected.efforts[0]?.id;
      st.efforts = selected.efforts;
      st.modelUnavailable = false;
      st.detail = '已连接 · ' + st.models.length + ' 个可用模型';
    }
    if (agentId !== 'codex' && modelId && client?.alive) {
      if (this.acpTurnListeners[agentId].size) throw new Error('请等当前回复结束再切换模型');
      const changed = [];
      try {
        for (const [key, sid] of this.roomSessions) {
          if (!key.startsWith(agentId + ':')) continue;
          await this._applyModel(agentId, client, sid, modelId);
          changed.push([key, sid]);
        }
      } catch (error) {
        for (const [key, sid] of changed) {
          try { await this._applyModel(agentId, client, sid, st.selectedModel); }
          catch { this.roomSessions.delete(key); }
        }
        throw error;
      }
    }
    if (agentId === 'codex' && modelId && modelId !== st.selectedModel) {
      if (this.codexTurnListeners?.size) throw new Error('请等当前回复结束再切换模型');
      for (const [key, id] of this.roomSessions || []) {
        if (!key.startsWith('codex:')) continue;
        this.roomSessions.delete(key);
        this.codexThreadModels?.delete(id);
        client?.request('thread/archive', {threadId:id}).catch(() => {});
      }
    }
    if (modelId) st.selectedModel = modelId;
    if (effort !== undefined) st.selectedEffort = effort;
    this._updateStatus(agentId, {});
    return st;
  }

  async _applyModel(agentId, client, sessionId, modelId) {
    const result = agentId === 'agy'
      ? await client.request('session/set_model', { sessionId, modelId })
      : await client.request('session/set_config_option', { sessionId, configId: 'model', value: modelId });
    const actual = result?.currentModelId || result?.configOptions?.find(item => item.id === 'model')?.currentValue;
    if (actual && actual !== modelId) throw new Error('客户端未接受所选模型');
  }

  /**
   * Resets room-specific persistent sessions when the user starts a fresh conversation or clears history.
   */
  async resetRoomSessions(roomId) {
    for (const [key, sid] of [...this.roomSessions.entries()]) {
      if (key.includes(`:${roomId}:`)) {
        this.roomSessions.delete(key);
        this.codexThreadModels.delete(sid);
        const agentId = key.split(':')[0];
        const client = this.clients[agentId];
        if (client?.alive && (agentId === 'agy' || agentId === 'dsh')) {
          client.request('session/close', { sessionId: sid }).catch(() => {});
        }
      }
    }
  }

  /**
   * Runs a turn over the ALREADY-CONNECTED persistent daemon with true real-time streaming deltas!
   */
  async runTurn({
    agentId,
    roomId,
    prompt,
    artworkTurn = false,
    solverDraft = false,
    images = [],
    workspaceDir,
    readOnly = false,
    fullAccess = false,
    collaboration = false,
    mcpConfigs = [],
    abortSignal,
    onStreamUpdate,
    onTelemetry
  }) {
    await fsp.mkdir(workspaceDir, { recursive: true });

    abortSignal?.throwIfAborted();

    // If daemon is still in initial boot or disconnected, wait briefly or auto-reconnect
    if (this.status[agentId]?.state === 'connecting') {
      onStreamUpdate?.({ statusText: '正在等待后台预热完成...' });
      for (let i = 0; i < 35; i++) {
        if (this.status[agentId].state !== 'connecting' || abortSignal?.aborted) break;
        await new Promise((r) => setTimeout(r, 400));
      }
    }

    if (!this.clients[agentId]?.alive) {
      await this.reconnectAgent(agentId);
    }

    abortSignal?.throwIfAborted();
    const client = this.clients[agentId];
    if (!client?.alive) {
      const error = new Error(this.status[agentId]?.detail || agentId + ' 持久服务未就绪');
      error.notDispatched = true;
      throw error;
    }

    if (agentId === 'agy' || agentId === 'dsh') {
      return this._runAcpTurn({
        agentId,
        client,
        roomId,
        artworkTurn,
        solverDraft,
        prompt,
        images,
        workspaceDir,
        readOnly,
        mcpConfigs,
        abortSignal,
        onStreamUpdate,
        onTelemetry
      });
    }

    if (agentId === 'codex') {
      return this._runCodexServerTurn({
        client,
        roomId,
        artworkTurn,
        solverDraft,
        prompt,
        images,
        workspaceDir,
        readOnly,
        fullAccess,
        collaboration,
        mcpConfigs,
        abortSignal,
        onStreamUpdate,
        onTelemetry
      });
    }

    throw new Error(`不支持的成员: ${agentId}`);
  }

  configuredSessionKey(base, configs, agent) {
    const prefix = base + ':cap:';
    const key = prefix + configVersion(configs);
    for (const [prior, id] of this.roomSessions) {
      if (!prior.startsWith(prefix) || prior === key) continue;
      this.roomSessions.delete(prior);
      this.codexThreadModels?.delete(id);
      const client = this.clients[agent];
      if (agent === 'codex') client?.request('thread/archive', { threadId: id }).catch(() => {});
      else client?.request('session/close', { sessionId: id }).catch(() => {});
    }
    return key;
  }

  async _getOrCreateAcpSession(agentId, client, roomId, workspaceDir, mcpConfigs, readOnly, modelId) {
    const base = agentId + ':' + roomId + ':' + workspaceDir + (readOnly ? ':read' : ':full');
    const key = this.configuredSessionKey(base, mcpConfigs, agentId);
    if (this.roomSessions.has(key)) {
      return this.roomSessions.get(key);
    }

    // Reuse pre-warmed idle session if workspace matches!
    const warmKey = `${agentId}:warm:${workspaceDir}`;
    let sid = null;
    if (!mcpConfigs.length && this.roomSessions.has(warmKey)) {
      sid = this.roomSessions.get(warmKey);
      this.roomSessions.delete(warmKey);
    } else {
      const created = await client.request('session/new', {
        cwd: workspaceDir,
        mcpServers: acpMcp(mcpConfigs)
      }, 30_000);
      sid = created.sessionId;
    }

    if (modelId) await this._applyModel(agentId, client, sid, modelId);
    this.roomSessions.set(key, sid);
    return sid;
  }

  async _runAcpTurn({
    agentId,
    client,
    roomId,
    artworkTurn = false,
    solverDraft = false,
    prompt,
    images = [],
    workspaceDir,
    readOnly = false,
    mcpConfigs = [],
    abortSignal,
    onStreamUpdate,
    onTelemetry
  }) {
    const cnAgent = agentId === 'agy' ? '反重力' : 'DeepSeek';
    if (this.modelChanges.has(agentId)) await this.modelChanges.get(agentId);
    const requestedModel = this.status[agentId].selectedModel;
    const modelLabel = this.getModelDisplayLabel(agentId);
    const sessionId = await this._getOrCreateAcpSession(agentId, client, roomId, workspaceDir, readOnly ? [] : mcpConfigs, readOnly, requestedModel);
    if (requestedModel !== this.status[agentId].selectedModel || this.modelChanges.has(agentId)) {
      throw new Error('客户端正在切换模型，请重新发送');
    }
    abortSignal?.throwIfAborted();

    let fullText = '';
    let thoughtText = '';
    let toolCount = 0;
    const turnStartedAt = Date.now();
    const stepMap = new Map(); // toolCallId -> step obj

    onStreamUpdate?.({ statusText: '思考中...', thoughtText: '' });

    const onAbort = () => {
      client.notify('session/cancel', { sessionId });
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    const formatRawInputDetail = (raw) => {
      if (!raw) return '';
      if (typeof raw === 'string') return raw.slice(0, 120);
      const picked =
        raw.path ||
        raw.file_path ||
        raw.filePath ||
        raw.Path ||
        raw.TargetFile ||
        raw.command ||
        raw.CommandLine ||
        raw.pattern ||
        raw.query ||
        raw.url;
      if (picked) return String(picked).slice(0, 120);
      try {
        return JSON.stringify(raw).slice(0, 120);
      } catch {
        return '';
      }
    };

    this.acpTurnListeners[agentId].set(sessionId, (upd) => {
      if (!upd) return;
      const kind = upd.sessionUpdate;
      if (kind === 'agent_thought_chunk') {
        const t = upd.content?.text || '';
        if (t) {
          thoughtText += t;
          onStreamUpdate?.({ statusText: '思考中...', thoughtText });
          onTelemetry?.({ eventType: '思考', summary: t.slice(0, 160) });
        }
      } else if (kind === 'agent_message_chunk') {
        const chunk = upd.content?.text || '';
        if (chunk) {
          fullText += chunk;
          onStreamUpdate?.({ statusText: '正在回复...', fullText });
        }
      } else if (kind === 'tool_call') {
        toolCount += 1;
        const callId = upd.toolCallId || `step-${toolCount}`;
        const rawTitle = String(upd.title || upd.kind || '');
        const cnTool = localizeToolName(rawTitle);
        const inputDetail =
          formatRawInputDetail(upd.rawInput) ||
          (Array.isArray(upd.locations) && upd.locations[0]?.path ? upd.locations[0].path : '') ||
          (rawTitle && rawTitle !== cnTool ? rawTitle.slice(0, 100) : '');
        const step = {
          id: callId,
          index: toolCount,
          tool: cnTool,
          detail: inputDetail,
          command: typeof upd.rawInput?.command === 'string' ? upd.rawInput.command.slice(0, 1800) : inputDetail,
          status: 'running',
          output: '',
          startedAt: Date.now(),
          mcpServer: upd.rawInput?.ServerName || upd.rawInput?.serverName,
          mcpTool: upd.rawInput?.ToolName || upd.rawInput?.toolName
        };
        if (step.mcpServer && step.mcpTool) step.command = step.mcpServer + '/' + step.mcpTool;
        stepMap.set(callId, step);
        onStreamUpdate?.({
          statusText: `第 ${toolCount} 步：${cnTool}${inputDetail ? ` (${inputDetail.slice(0, 36)})` : ''}`,
          stepUpdate: step
        });
        onTelemetry?.({ eventType: cnTool, summary: inputDetail || rawTitle || cnTool });
      } else if (kind === 'tool_call_update') {
        const callId = upd.toolCallId;
        const existing = stepMap.get(callId);
        if (existing) {
          if (upd.status === 'completed' || upd.status === 'done') {
            existing.status = 'done';
            existing.durationMs = Date.now() - existing.startedAt;
          } else if (upd.status === 'failed' || upd.status === 'error') {
            existing.status = 'error';
            existing.durationMs = Date.now() - existing.startedAt;
          }
          if (Array.isArray(upd.content) && upd.content.length > 0) {
            const snippet = upd.content
              .map((c) => c?.content?.text || c?.text || '')
              .filter(Boolean)
              .join('\n')
              .slice(0, 260);
            if (snippet) existing.output = snippet;
          }
          const exitCode = upd.rawOutput?.exitCode ?? upd.rawOutput?.exit_code;
          if (Number.isInteger(exitCode)) {
            existing.exitCode = exitCode;
            if (exitCode !== 0) existing.status = 'error';
          }
          onStreamUpdate?.({ stepUpdate: { ...existing } });
        }
      }
    });

    try {
      const promptBlocks = [];
      let effectivePrompt = prompt;
      const validImages = (images || []).filter((img) => img?.filePath && fs.existsSync(img.filePath));

      if (validImages.length > 0) {
        if (this.capabilities[agentId]?.image) {
          for (const img of validImages) {
            const b64 = await fsp.readFile(img.filePath, 'base64');
            promptBlocks.push({
              type: 'image',
              data: b64,
              mimeType: img.mimeType || 'image/png'
            });
          }
          effectivePrompt += `\n\n[附带图片共 ${validImages.length} 张，已直接传给你查看，本地路径：${validImages.map((i) => i.filePath).join('、')}]`;
        } else {
          effectivePrompt += `\n\n[提示：群里刚发了 ${validImages.length} 张图片，你当前模型暂不支持直接看图，请坦诚说明并结合能看图的反重力/Codex 队友的描述接着聊！]`;
        }
      }

      promptBlocks.push({ type: 'text', text: effectivePrompt });

      const turnTimeoutMs = turnBudget({readOnly,artworkTurn,solverDraft});
      if (!readOnly) this.writableSessions.add(sessionId);
      const response = await client.request(
        'session/prompt',
        {
          sessionId,
          prompt: promptBlocks
        },
        turnTimeoutMs
      );

      if (abortSignal?.aborted) {
        throw new Error('已停止当前轮次');
      }

      return {
        text: fullText.trim() || '已完成操作。',
        thoughtText: thoughtText.trim(),
        durationMs: Date.now() - turnStartedAt,
        sessionId,
        cwd: workspaceDir,
        toolCount,
        modelLabel, requestedModel, confirmedModel: response?.modelId || null
      };
    } catch (err) {
      throw new Error(localizeCliError(err.message, cnAgent));
    } finally {
      abortSignal?.removeEventListener('abort', onAbort);
      this.writableSessions.delete(sessionId);
      this.acpTurnListeners[agentId].delete(sessionId);
    }
  }

  async steerCodexTurn(roomId, content) {
    const active = this.activeCodexTurns.get(roomId);
    if (!active || active.abortSignal?.aborted) return false;
    await active.client.request('turn/steer', {
      threadId: active.threadId,
      expectedTurnId: active.turnId,
      input: [{ type: 'text', text: content, text_elements: [] }]
    }, 10_000);
    return true;
  }

  async _runCodexServerTurn({
    client,
    roomId,
    artworkTurn = false,
    solverDraft = false,
    prompt,
    images = [],
    workspaceDir,
    readOnly,
    fullAccess,
    collaboration,
    mcpConfigs = [],
    abortSignal,
    onStreamUpdate,
    onTelemetry
  }) {
    if (readOnly) {
      fullAccess = false;
      collaboration = true;
      mcpConfigs = [];
    }
    if (this.status.codex.modelUnavailable) {
      const error = new Error('当前客户端未提供已保存型号，请在模型菜单重新选择');
      error.notDispatched = true;
      throw error;
    }
    const modelLabel = this.getModelDisplayLabel('codex');
    const key = `codex:${roomId}:${workspaceDir}`;
    const baseKey = fullAccess ? key + ':full' : collaboration ? key + ':discussion' : key;
    const sessionKey = this.configuredSessionKey(baseKey, mcpConfigs, 'codex');
    let threadId = this.roomSessions.get(sessionKey);
    const selectedModel = this.status.codex.selectedModel;
    if (!selectedModel) {
      const error = new Error('Codex 客户端尚未返回可用型号，请连接后再发送');
      error.notDispatched = true;
      throw error;
    }
    const selectedEffort = this.status.codex.selectedEffort || 'medium';

    if (!threadId) {
      // Always enable workspace-write scoped to the room's workspace folder so Codex can seamlessly
      // transition from chatting to hands-on coding without ever hitting "当前工作区只读"!
      const started = await client.request('thread/start', {
        cwd: workspaceDir,
        model: selectedModel,
        ephemeral: true,
        ...(mcpConfigs.length ? { config: Object.fromEntries(mcpConfigs.flatMap(({ name, command, args, env }) => [
          ['mcp_servers.' + name + '.command', command], ['mcp_servers.' + name + '.args', args],
          ...(env ? [['mcp_servers.' + name + '.env', env]] : [])
        ])) } : {}),
        approvalPolicy: 'never',
        sandbox: fullAccess ? 'danger-full-access' : collaboration ? 'read-only' : 'workspace-write'
      }, 20_000);
      threadId = started?.thread?.id || started?.threadId;
      if (!threadId) throw new Error('未能创建 Codex 会话线程');
      if (started.model && started.model !== selectedModel) {
        await client.request('thread/archive', {threadId}).catch(() => {});
        throw new Error('Codex 返回的会话型号与选择不一致 · ' + started.model);
      }
      if (started.model) this.codexThreadModels.set(threadId, started.model);
      this.roomSessions.set(sessionKey, threadId);
    }

    let fullText = '';
    let thoughtText = '';
    let toolCount = 0;
    let activeTurnId = null;
    let turnError = null;
    let timeout;
    const turnStartedAt = Date.now();
    const stepMap = new Map(); // itemId -> step obj

    onStreamUpdate?.({ statusText: '思考中...', thoughtText: '' });

    let finishTurn;
    const turnCompletedPromise = new Promise((resolve) => {
      finishTurn = resolve;
    });

    this.codexTurnListeners.set(threadId, (method, params) => {
      if (method === 'turn/started') {
        activeTurnId = params?.turn?.id || activeTurnId;
      } else if (method === 'thread/tokenUsage/updated' && params?.turnId === activeTurnId) {
        const tokenCount = params.tokenUsage?.last?.totalTokens;
        if (Number.isSafeInteger(tokenCount)) onStreamUpdate?.({ tokenCount });
      } else if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
        const delta = params?.delta || '';
        if (delta) {
          thoughtText += delta;
          onStreamUpdate?.({ statusText: '思考推演中...', thoughtText });
          onTelemetry?.({ eventType: '思考', summary: delta.slice(0, 140) });
        }
      } else if (method === 'item/started') {
        const item = params?.item || {};
        const itType = item.type || '';
        if (itType && itType !== 'agentMessage' && itType !== 'userMessage' && itType !== 'reasoning') {
          toolCount += 1;
          const itemId = item.id || `codex-step-${toolCount}`;
          const cnTool = localizeToolName(itType);
          const command = String(
            (item.server && item.tool ? item.server + '/' + item.tool : '') ||
              item.command || item.path ||
              item.name ||
              (Array.isArray(item.changes) ? item.changes.map((c) => c.path).join(', ') : '') ||
              itType
          ).slice(0, 1800);
          const detail = command.slice(0, 300);
          const step = {
            id: itemId,
            index: toolCount,
            itemType: itType,
            tool: cnTool,
            detail,
            command,
            status: 'running',
            output: '',
            startedAt: Date.now(),
            mcpServer: item.server, mcpTool: item.tool
          };
          stepMap.set(itemId, step);
          onStreamUpdate?.({
            statusText: `第 ${toolCount} 步：${cnTool}${detail ? ` (${detail.slice(0, 36)})` : ''}`,
            stepUpdate: step
          });
          onTelemetry?.({ eventType: cnTool, summary: detail });
        }
      } else if (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') {
        const itemId = params?.itemId;
        const step = stepMap.get(itemId);
        if (step && params?.delta) {
          step.output = (step.output + params.delta).slice(-280);
          onStreamUpdate?.({ stepUpdate: { ...step } });
        }
      } else if (method === 'item/agentMessage/delta') {
        const delta = params?.delta || '';
        if (delta) {
          fullText += delta;
          onStreamUpdate?.({ statusText: '正在回复...', fullText });
        }
      } else if (method === 'item/completed') {
        const item = params?.item || {};
        const itemId = item.id;
        const existing = stepMap.get(itemId);
        if (existing) {
          existing.status = codexCompletedStatus(item,existing);
          existing.durationMs = Date.now() - existing.startedAt;
          if (Number.isInteger(item.exitCode)) existing.exitCode = item.exitCode;
          if (item.type === 'fileChange' && Array.isArray(item.changes)) {
            const changes = item.changes.filter((change) => typeof change.diff === 'string' && change.diff.trim());
            if (changes.length) existing.diff = changes.map((change) => change.path + '\n' + change.diff).join('\n\n').slice(0, 16000);
          }
          if (item.result && existing.mcpTool && !existing.output) {
            const result = item.result;
            existing.output = (result.content || []).map(value => value.text || '').filter(Boolean).join('\n').slice(-1800);
          }
          if (item.aggregatedOutput && !existing.output) {
            existing.output = String(item.aggregatedOutput).slice(-280);
          }
          onStreamUpdate?.({ stepUpdate: { ...existing } });
        }
        if ((item?.type === 'agentMessage' || item?.type === 'agent_message') && item?.text && !fullText) {
          fullText = item.text;
          onStreamUpdate?.({ statusText: '正在回复...', fullText });
        }
      } else if (method === 'error') {
        const msg = params?.error?.message || params?.message;
        if (msg) turnError = msg;
      } else if (method === 'turn/completed') {
        const st = params?.turn?.status;
        if (st === 'failed' && params?.turn?.error?.message) {
          turnError = params.turn.error.message;
        }
        finishTurn();
      }
    });

    const onAbort = () => {
      if (activeTurnId) {
        client.request('turn/interrupt', { threadId, turnId: activeTurnId }).catch(() => {});
      }
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    try {
      const threadModel = this.codexThreadModels.get(threadId);
      const context = threadModel && threadModel === selectedModel
        ? '三枢运行信息：Codex 客户端 thread/start 已返回会话型号 ' + threadModel +
          '，本次 turn/start 指定同一型号，思考强度 ' + selectedEffort + '。\n'
        : '';
      const inputItems = [{ type: 'text', text: context + prompt, text_elements: [] }];
      const validImages = (images || []).filter((img) => img?.filePath && fs.existsSync(img.filePath));
      for (const img of validImages) {
        inputItems.push({ type: 'localImage', path: img.filePath });
      }

      if (fullAccess) this.writableSessions?.add(threadId);
      const startRes = await client.request(
        'turn/start',
        {
          threadId,
          cwd: workspaceDir,
          model: selectedModel,
          effort: selectedEffort,
          approvalPolicy: 'never',
          input: inputItems
        },
        30_000
      );
      activeTurnId = startRes?.turn?.id || activeTurnId;
      if (collaboration && fullAccess && activeTurnId) {
        this.activeCodexTurns.set(roomId, { threadId, turnId: activeTurnId, client, abortSignal });
      }
      if (abortSignal?.aborted) onAbort();

      const turnTimeoutMs = turnBudget({readOnly,artworkTurn,solverDraft});
      await Promise.race([
        turnCompletedPromise,
        new Promise((_, reject) => {
          timeout = setTimeout(() => {
            onAbort();
            reject(new Error('Codex 回合超时，执行结果待核实'));
          }, turnTimeoutMs);
        })
      ]);

      if (abortSignal?.aborted) {
        throw new Error('已停止当前轮次');
      }
      if (turnError) {
        throw new Error(turnError);
      }

      return {
        text: fullText.trim() || '已完成处理。',
        thoughtText: thoughtText.trim(),
        durationMs: Date.now() - turnStartedAt,
        sessionId: threadId,
        cwd: workspaceDir,
        toolCount,
        modelLabel, requestedModel: selectedModel, confirmedModel: startRes?.turn?.model || null
      };
    } catch (err) {
      throw new Error(localizeCliError(err.message, 'Codex'));
    } finally {
      abortSignal?.removeEventListener('abort', onAbort);
      clearTimeout(timeout);
      if (this.activeCodexTurns.get(roomId)?.threadId === threadId) this.activeCodexTurns.delete(roomId);
      this.writableSessions?.delete(threadId);
      this.codexTurnListeners.delete(threadId);
    }
  }

  async shutdownAll() {
    await Promise.allSettled(
      Object.values(this.clients)
        .filter(Boolean)
        .map((c) => c.stop())
    );
  }
}
