import fs from 'node:fs';
import recoveryPolicy from './recovery.cjs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DEFAULT_CHARTER } from './charter.mjs';

export class MemberSelectionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// Chat and arena progress predate the project run ID. They are never
// resumable project runs. Preserve their actual receipt without inventing one.
function decodeSnapshot(bytes) {
  let value;
  try { value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)); }
  catch { return null; }
  if(!Array.isArray(value?.rooms))return value;
  for(const room of value.rooms) {
    const item=room?.progress;
    if(!item || typeof item!=='object' || Array.isArray(item) || Object.hasOwn(item,'runId'))continue;
    const activity=typeof room.phase==='string' && /^(discussing|negotiating|arena-round-\d+)$/.test(room.phase) &&
      item.active===true && Number.isFinite(item.startedAt) && Array.isArray(item.steps) &&
      Number.isInteger(item.stepIndex) && Number.isInteger(item.totalSteps);
    const pause=Object.keys(item).length===1 && typeof item.paused==='boolean';
    if(activity || pause) {
      if(!Object.hasOwn(room,'interruptedActivity'))room.interruptedActivity=item;
      else if(Array.isArray(room.interruptedActivity))room.interruptedActivity.push(item);
      else room.interruptedActivity=[room.interruptedActivity,item];
      room.progress=null;
    }
  }
  return value;
}

const slots=[['main',''],['tmp','.tmp'],['bak','.bak'],['prev','.prev']];
async function readArchives(stateFile) {
  const data={},raw=new Map();
  for(const [slot,suffix] of slots){
    let bytes;
    try { bytes=await fsp.readFile(stateFile+suffix); }
    catch(error){ if(error.code==='ENOENT')continue; throw error; }
    raw.set(slot,bytes);
    data[slot]=decodeSnapshot(bytes);
    if(Number.isInteger(data[slot]?.version) && data[slot].version>recoveryPolicy.FORMAT)
      throw Error('检测到更新版本的存档，已保留原件，请使用兼容的三枢版本。');
  }
  if(!raw.size)return null;
  const result=recoveryPolicy.recover(data,Date.now());
  if(!result)throw Error('已有存档均无法校验，未新建或覆盖任何存档。请检查 .data 中的主档、临时档和备份。');
  const notes=[];
  for(const [key,suffix] of slots){
    if(!raw.has(key))continue;
    const file=stateFile+suffix;
    if(key===result.source && suffix)notes.push('已从 '+path.basename(file)+' 恢复');
    const bad=result.invalid.includes(key);
    if(bad)notes.push(path.basename(file)+' 损坏');
    if(!bad && key!=='tmp')continue;
    const copy=file+'.preserved-'+randomUUID();
    await fsp.writeFile(copy,raw.get(key),{flag:'wx',flush:true});
    notes.push('保留副本 '+path.basename(copy));
  }
  return {state:result.state,notes};
}

function validateSnapshot(bytes) {
  const snapshot=decodeSnapshot(bytes);
  const ok = recoveryPolicy.valid ? recoveryPolicy.valid(snapshot) : recoveryPolicy.recover({main:snapshot},0);
  if (!ok) throw Error('存档结构不完整');
}

// Avoid truncating any of the four usable slots, including a lone .tmp.
async function replaceFile(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { await fsp.rename(from, to); return; }
    catch (error) {
      if (attempt >= 4 || !['EBUSY','EPERM','EACCES'].includes(error.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 25 * (2 ** attempt)));
    }
  }
}

async function installBytes(target, bytes) {
  const scratch = target + '.new-' + randomUUID();
  const handle = await fsp.open(scratch, 'wx');
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally { await handle.close(); }
    await replaceFile(scratch, target);
  } catch (error) {
    await fsp.unlink(scratch).catch(() => {});
    throw error;
  }
}

export class NexusStore extends EventEmitter {
  constructor(rootDir) {
    super();
    this.rootDir = rootDir;
    this.dataDir = path.join(rootDir, '.data');
    this.sandboxesDir = path.join(rootDir, 'sandboxes');
    this.workspacesDir = path.join(rootDir, 'workspaces');
    this.stateFile = path.join(this.dataDir, 'nexus-state.json');
    this.runtimeFile = path.join(this.dataDir, 'runtime.json');
    this.saveChain = Promise.resolve();
    this.flushDebounceTimer = null;
    this.pendingStreamFlushes = new Map(); // msgId -> timer
    this.state = null;
  }

  async init() {
    await fsp.mkdir(this.dataDir, { recursive: true });
    await fsp.mkdir(this.sandboxesDir, { recursive: true });
    await fsp.mkdir(this.workspacesDir, { recursive: true });

    const recovered=await readArchives(this.stateFile);
    this.state=recovered?.state || null;
    const recovery=recovered?.notes || [];

    const defaultCollabWs = path.join(this.workspacesDir, 'shared-lab');
    await fsp.mkdir(defaultCollabWs, { recursive: true });

    if (!this.state) {
      const arenaCtfDir = path.join(this.sandboxesDir, 'arena-ctf-default');
      const arenaBotDir = path.join(this.sandboxesDir, 'arena-bot-default');
      await fsp.mkdir(arenaCtfDir, { recursive: true });
      await fsp.mkdir(arenaBotDir, { recursive: true });

      this.state = {
        version: 3,
        charter: structuredClone(DEFAULT_CHARTER),
        modelPrefs: {
          agy: { modelId: '@native/agy', effort: null },
          codex: { modelId: '@native/codex', effort: null },
          dsh: { modelId: '@native/dsh', effort: null }
        },
        agentRuntime: {
          agy: { status: 'idle', currentAction: null, lastActiveAt: null },
          codex: { status: 'idle', currentAction: null, lastActiveAt: null },
          dsh: { status: 'idle', currentAction: null, lastActiveAt: null }
        },
        rooms: [
          this._buildRoom({
            id: 'room-main-collab',
            name: '新对话',
            autoTitle: true,
            mode: 'collab',
            description: '三方自由交流、竞标分工、聊心得推技能、交叉抓漏',
            workspaceDir: defaultCollabWs
          }),
          this._buildRoom({
            id: 'room-arena-ctf',
            name: '红蓝代码攻防沙盒',
            autoTitle: false,
            mode: 'arena-ctf',
            description: '隔离沙盒内商议计分规则、漏洞挖掘 vs 补丁防守',
            workspaceDir: arenaCtfDir
          }),
          this._buildRoom({
            id: 'room-arena-bot',
            name: '策略脚本博弈擂台',
            autoTitle: false,
            mode: 'arena-bot',
            description: '三方共审计分裁判、编写参赛策略脚本循环对战',
            workspaceDir: arenaBotDir
          })
        ]
      };
      await this.flush();
    }

    if (recovery.length) this.state.recoveryNotice = recovery.join(' · ');
    this.state.modelPrefs = this.state.modelPrefs || {
      agy: { modelId: '@native/agy', effort: null },
      codex: { modelId: '@native/codex', effort: null },
      dsh: { modelId: '@native/dsh', effort: null }
    };

    await this.flush(true);
    return this.state;
  }

  _buildRoom({ id, name, autoTitle = true, mode, description, workspaceDir }) {
    const now = new Date().toISOString();
    return {
      id,
      name,
      autoTitle,
      mode, // 'collab' | 'arena-ctf' | 'arena-bot'
      description,
      workspaceDir,
      phase: 'idle',
      progress: null,
      commanderId: null,
      memberIds: null, // null follows the global settings in new and legacy rooms
      pinnedCommanderId: null,
      leadId:null, allowLeadHandoff:false, allMembers:false,
      autoPeerReview: true, pageArtwork: true, designDuel: false, planReview: false, parallelTests: false,
      createdAt: now,
      updatedAt: now,
      sessions: {
        agy: { sessionId: null, cwd: null },
        codex: { sessionId: null, cwd: null },
        dsh: { sessionId: null, cwd: null }
      },
      tasks: [],
      arena: mode.startsWith('arena-')
        ? {
            matchId: null,
            sandboxDir: workspaceDir,
            status: 'waiting',
            round: 0,
            maxRounds: 2,
            title: null,
            rulesSummary: null,
            roles: {},
            scores: { agy: 0, codex: 0, dsh: 0 },
            history: []
          }
        : null,
      messages: [],
      telemetry: []
    };
  }

  getSnapshot() {
    return this.state;
  }

  getRoom(roomId) {
    return this.state.rooms.find((r) => r.id === roomId) || null;
  }

  async saveModelPref(agentId, { modelId, effort }) {
    this.state.modelPrefs[agentId] = {
      modelId: modelId ?? this.state.modelPrefs[agentId]?.modelId ?? null,
      effort: effort !== undefined ? effort : this.state.modelPrefs[agentId]?.effort ?? null
    };
    await this.flush(true);
    return this.state.modelPrefs[agentId];
  }

  async createRoom({ name = '', mode = 'collab', description = '', workspaceDir = '' } = {}) {
    const id = `conv-${randomUUID().slice(0, 8)}`;
    const safeMode = ['collab', 'arena-ctf', 'arena-bot'].includes(mode) ? mode : 'collab';
    let targetDir = workspaceDir?.trim();
    if (!targetDir) {
      targetDir = safeMode.startsWith('arena-')
        ? path.join(this.sandboxesDir, id)
        : path.join(this.workspacesDir, 'shared-lab');
    }
    await fsp.mkdir(targetDir, { recursive: true });

    const hasExplicitName = Boolean(name && name.trim());
    const defaultTitle =
      safeMode === 'arena-ctf'
        ? '红蓝攻防新对局'
        : safeMode === 'arena-bot'
        ? '策略擂台新对局'
        : '新对话';

    const room = this._buildRoom({
      id,
      name: hasExplicitName ? name.trim() : defaultTitle,
      autoTitle: !hasExplicitName && safeMode === 'collab',
      mode: safeMode,
      description:
        description?.trim() ||
        (safeMode === 'collab' ? '三方群聊与协作对话' : '隔离沙盒攻防竞技'),
      workspaceDir: targetDir
    });

    this.state.rooms.unshift(room);
    await this.flush();
    this.emit('event', { type: 'room:created', room });
    return room;
  }

  async deleteRoom(roomId) {
    const idx = this.state.rooms.findIndex((r) => r.id === roomId);
    if (idx < 0) throw new Error('对话不存在');
    this.state.rooms.splice(idx, 1);

    if (this.state.rooms.length === 0) {
      await this.createRoom({ mode: 'collab' });
    } else {
      await this.flush();
    }
    this.emit('event', { type: 'room:deleted', roomId, rooms: this.state.rooms });
    return this.state.rooms;
  }

  roomMembers(room, selection = room.memberIds) {
    return Object.keys(DEFAULT_CHARTER.agents).filter(id =>
      this.state.charter.agents[id]?.enabled !== false &&
      (room.mode !== 'collab' || selection == null || selection.includes(id)));
  }

  async updateRoomConfig(roomId, patch) {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`对话不存在: ${roomId}`);

    const selecting = 'memberIds' in patch;
    if (selecting && patch.memberIds !== null) {
      const ids = patch.memberIds;
      const available = this.roomMembers(room, null);
      if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length ||
          ids.some(id => !available.includes(id))) {
        throw new MemberSelectionError('至少选择一名已启用的成员，成员不能重复');
      }
    }
    if (selecting && (room.mode !== 'collab' || (patch.mode && patch.mode !== room.mode))) {
      throw new MemberSelectionError('仅协作房间支持选择参与成员');
    }
    const switching = (patch.workspaceDir?.trim() && patch.workspaceDir.trim() !== room.workspaceDir) ||
      (patch.mode && patch.mode !== room.mode);
    const guard = () => {
      if (patch.leadId && !this.roomMembers(room,patch.memberIds).includes(patch.leadId)) {
        throw new MemberSelectionError('终稿作者必须是已选成员');
      }
      const roleChange=['leadId','allowLeadHandoff','allMembers','autoPeerReview','pageArtwork','designDuel','parallelTests','planReview','pinnedCommanderId'].some(k=>k in patch);
      if ((selecting || roleChange) && (this.isWorkspaceBusy?.(roomId) || room.progress?.active || room.messageQueue?.length)) {
        throw new MemberSelectionError('本轮及排队任务结束后可调整成员', 409);
      }
      if (patch.pinnedCommanderId && !this.roomMembers(room, patch.memberIds).includes(patch.pinnedCommanderId)) {
        throw new MemberSelectionError('负责人必须是当前参与成员');
      }
      if (switching && (this.isWorkspaceBusy?.(roomId) || room.progress?.active || room.messageQueue?.length)) {
        throw new Error('任务进行中，工作区已锁定');
      }
    };
    guard();
    if (typeof patch.name === 'string' && patch.name.trim()) {
      room.name = patch.name.trim();
      room.autoTitle = false;
    }
    if (patch.mode && ['collab', 'arena-ctf', 'arena-bot'].includes(patch.mode) && room.messages.length === 0) {
      room.mode = patch.mode;
      if (patch.mode.startsWith('arena-') && !room.arena) {
        const sb = path.join(this.sandboxesDir, room.id);
        await fsp.mkdir(sb, { recursive: true });
        room.workspaceDir = sb;
        room.arena = {
          matchId: null,
          sandboxDir: sb,
          status: 'waiting',
          round: 0,
          maxRounds: 2,
          title: null,
          rulesSummary: null,
          roles: {},
          scores: { agy: 0, codex: 0, dsh: 0 },
          history: []
        };
      } else if (patch.mode === 'collab') {
        room.arena = null;
      }
    }
    if (typeof patch.workspaceDir === 'string' && patch.workspaceDir.trim() && !room.mode.startsWith('arena-')) {
      const nextDir = patch.workspaceDir.trim();
      await fsp.mkdir(nextDir, { recursive: true });
      guard();
      if (room.workspaceDir !== nextDir) {
        room.workspaceDir = nextDir;
        room.sessions = {
          agy: { sessionId: null, cwd: null },
          codex: { sessionId: null, cwd: null },
          dsh: { sessionId: null, cwd: null }
        };
      }
    }
    if (selecting) {
      guard();
      room.memberIds = patch.memberIds === null ? null : this.roomMembers(room, patch.memberIds);
      const members = this.roomMembers(room);
      if (!members.includes(room.pinnedCommanderId)) room.pinnedCommanderId = null;
      if (!members.includes(room.leadId)) room.leadId=null;
      if (!members.includes(room.commanderId)) room.commanderId = room.pinnedCommanderId;
    }
    if ('leadId' in patch) room.leadId=patch.leadId || null;
    for(const key of ['allowLeadHandoff','allMembers','pageArtwork','designDuel','parallelTests','planReview']) if(typeof patch[key]==='boolean') room[key]=patch[key];
    if ('pinnedCommanderId' in patch) {
      room.pinnedCommanderId = patch.pinnedCommanderId || null;
      if (room.pinnedCommanderId) room.commanderId = room.pinnedCommanderId;
    }
    if (typeof patch.autoPeerReview === 'boolean') {
      room.autoPeerReview = patch.autoPeerReview;
    }
    room.updatedAt = new Date().toISOString();
    await this.flush(selecting);
    this.emit('event', { type: 'room:updated', room });
    return room;
  }

  async maybeAutoTitleRoom(roomId, userText) {
    const room = this.getRoom(roomId);
    if (!room || !room.autoTitle) return;
    const clean = String(userText || '')
      .replace(/@\S+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) return;
    room.name = clean.length > 20 ? `${clean.slice(0, 20)}...` : clean;
    room.autoTitle = false;
    room.updatedAt = new Date().toISOString();
    await this.flush();
    this.emit('event', { type: 'room:updated', room });
  }

  async updateCharter(agentId, patch) {
    const profile = this.state.charter.agents[agentId];
    if (!profile) throw new Error(`未知成员: ${agentId}`);
    if (patch.maxDifficulty && ['S', 'A', 'B', 'C'].includes(patch.maxDifficulty)) {
      profile.maxDifficulty = patch.maxDifficulty;
    }
    if (typeof patch.selfAwarenessRule === 'string') {
      profile.selfAwarenessRule = patch.selfAwarenessRule.trim();
    }
    if (Array.isArray(patch.strengths)) {
      profile.strengths = patch.strengths.map((s) => String(s).trim()).filter(Boolean);
    }
    if (typeof patch.enabled === 'boolean') {
      profile.enabled = patch.enabled;
    }
    await this.flush();
    this.emit('event', { type: 'charter:updated', charter: this.state.charter });
    return this.state.charter;
  }

  setRoomPhase(roomId, phase, extra = {}) {
    const room = this.getRoom(roomId);
    if (!room) return;
    room.phase = phase;
    if ('commanderId' in extra) room.commanderId = extra.commanderId;
    if ('progress' in extra) room.progress = extra.progress;
    else if (phase === 'idle') room.progress = null;

    room.updatedAt = new Date().toISOString();
    this.emit('event', {
      type: 'room:phase',
      roomId,
      phase,
      commanderId: room.commanderId,
      progress: room.progress || null,
      ...extra
    });
    this.flush().catch(() => {});
  }

  setAgentStatus(agentId, status, currentAction = null) {
    const prev = this.state.agentRuntime[agentId];
    if (!prev) return;
    // Deduplicate identical status updates so token streaming never floods SSE!
    if (prev.status === status && prev.currentAction === currentAction) return;

    this.state.agentRuntime[agentId] = {
      status,
      currentAction,
      lastActiveAt: new Date().toISOString()
    };
    this.emit('event', {
      type: 'agent:status',
      agentId,
      runtime: this.state.agentRuntime[agentId]
    });
  }

  recordAgentSession(roomId, agentId, sessionId, cwd) {
    const room = this.getRoom(roomId);
    if (!room || !sessionId) return;
    room.sessions[agentId] = { sessionId, cwd };
    this.flush().catch(() => {});
  }

  async addMessage(roomId, msgInput) {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`对话不存在: ${roomId}`);
    const message = {
      id: `msg-${randomUUID().slice(0, 10)}`,
      roomId,
      senderId: msgInput.senderId,
      senderName: msgInput.senderName,
      modelLabel: msgInput.modelLabel || '',
      roleTag: msgInput.roleTag || '',
      kind: msgInput.kind || 'chat',
      streaming: false,
      content: String(msgInput.content || '').trim(),
      images: Array.isArray(msgInput.images) ? msgInput.images : [],
      highlights: msgInput.highlights || [],
      toolActions: msgInput.toolActions || [],
      createdAt: new Date().toISOString()
    };
    room.messages.push(message);
    if (room.messages.length > 300) room.messages = room.messages.slice(-300);
    room.updatedAt = message.createdAt;
    await this.flush();
    this.emit('event', { type: 'message:new', roomId, message });
    return message;
  }

  startStreamingMessage(roomId, msgInput) {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`对话不存在: ${roomId}`);
    const message = {
      id: msgInput.id || `msg-${randomUUID().slice(0, 10)}`,
      roomId,
      senderId: msgInput.senderId,
      senderName: msgInput.senderName,
      modelLabel: msgInput.modelLabel || '',
      roleTag: msgInput.roleTag || '',
      kind: msgInput.kind || 'chat',
      runId: msgInput.runId || null,
      taskId: msgInput.taskId || null,
      attempt: msgInput.attempt || null,
      lastEventAt: null,
      streaming: true,
      startedAtMs: Date.now(),
      durationMs: 0,
      statusText: msgInput.statusText || '思考中...',
      thoughtText: '',
      steps: [],
      toolActions: [],
      content: '',
      highlights: [],
      createdAt: new Date().toISOString()
    };
    room.messages.push(message);
    if (room.messages.length > 300) room.messages = room.messages.slice(-300);
    this.emit('event', { type: 'message:new', roomId, message });
    return message;
  }

  /**
   * 32ms micro-batched streaming emitter: prevents high-frequency token streams
   * from saturating SSE and browser DOM layout, guaranteeing 60fps smoothness!
   */
  updateStreamingMessage(roomId, messageId, patch) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    const msg = room.messages.find((m) => m.id === messageId);
    if (!msg) return null;

    if (patch.stepUpdate || patch.toolAction || typeof patch.content === 'string' && patch.content !== msg.content) {
      msg.lastEventAt = Date.now();
    }
    if (typeof patch.statusText === 'string') msg.statusText = patch.statusText;
    if (typeof patch.content === 'string') msg.content = patch.content;
    if (typeof patch.thoughtText === 'string') msg.thoughtText = patch.thoughtText;
    if (Number.isSafeInteger(patch.tokenCount) && patch.tokenCount >= 0) msg.tokenCount = patch.tokenCount;
    if (typeof patch.durationMs === 'number') msg.durationMs = patch.durationMs;
    if ('requestedModel' in patch) msg.requestedModel = patch.requestedModel;
    if ('confirmedModel' in patch) msg.confirmedModel = patch.confirmedModel;
    if (typeof patch.modelLabel === 'string') msg.modelLabel = patch.modelLabel;
    if (typeof patch.streaming === 'boolean') {
      msg.streaming = patch.streaming;
      if (patch.streaming === false && !msg.durationMs && msg.startedAtMs) {
        msg.durationMs = Date.now() - msg.startedAtMs;
      }
      if (patch.streaming === false && Array.isArray(msg.steps)) {
        for (const s of msg.steps) {
          if (s.status === 'running') s.status = 'unknown';
        }
      }
    }
    if (typeof patch.kind === 'string') msg.kind = patch.kind;
    if (typeof patch.lesson === 'string') msg.lesson = patch.lesson;
    if (Array.isArray(patch.protocol)) msg.protocol = patch.protocol;
    if (typeof patch.roleTag === 'string') msg.roleTag = patch.roleTag;
    if (Array.isArray(patch.highlights)) msg.highlights = patch.highlights;
    if (patch.stepUpdate) {
      msg.steps = msg.steps || [];
      const idx = msg.steps.findIndex((s) => s.id === patch.stepUpdate.id);
      if (idx >= 0) msg.steps[idx] = { ...msg.steps[idx], ...patch.stepUpdate };
      else msg.steps.push({ ...patch.stepUpdate });
    }
    if (patch.toolAction) {
      msg.toolActions = msg.toolActions || [];
      msg.toolActions.push(patch.toolAction);
    }

    // Immediate flush when stream completes; 32ms coalesced flush during active token streaming!
    if (patch.streaming === false) {
      const existingTimer = this.pendingStreamFlushes.get(messageId);
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.pendingStreamFlushes.delete(messageId);
      }
      this.emit('event', { type: 'message:update', roomId, message: msg });
      room.updatedAt = new Date().toISOString();
      this.flush().catch(() => {});
    } else if (!this.pendingStreamFlushes.has(messageId)) {
      const timer = setTimeout(() => {
        this.pendingStreamFlushes.delete(messageId);
        this.emit('event', { type: 'message:update', roomId, message: msg });
      }, 32);
      this.pendingStreamFlushes.set(messageId, timer);
    }

    return msg;
  }

  pushTelemetry(roomId, entry) {
    const room = this.getRoom(roomId);
    if (!room) return;
    const item = {
      id: `tel-${randomUUID().slice(0, 8)}`,
      roomId,
      agentId: entry.agentId,
      runId: entry.runId || null,
      taskId: entry.taskId || null,
      attempt: entry.attempt || null,
      eventType: entry.eventType,
      summary: String(entry.summary || '').slice(0, 400),
      createdAt: new Date().toISOString()
    };
    room.telemetry.push(item);
    if (room.telemetry.length > 120) room.telemetry = room.telemetry.slice(-120);
    this.emit('event', { type: 'telemetry:new', roomId, item });
  }

  async setTasks(roomId, tasks) {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`对话不存在: ${roomId}`);
    room.tasks = tasks;
    room.updatedAt = new Date().toISOString();
    await this.flush();
    this.emit('event', { type: 'tasks:updated', roomId, tasks: room.tasks });
    return room.tasks;
  }

  async upsertTask(roomId, taskPatch) {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`对话不存在: ${roomId}`);
    let existing = room.tasks.find((t) => t.id === taskPatch.id);
    if (existing) {
      Object.assign(existing, taskPatch, { updatedAt: new Date().toISOString() });
    } else {
      existing = {
        ...taskPatch,
        id: taskPatch.id || `task-${randomUUID().slice(0, 6)}`,
        title: taskPatch.title || '子任务',
        description: taskPatch.description || '',
        difficulty: taskPatch.difficulty || 'B',
        assignee: taskPatch.assignee || 'dsh',
        reviewer: taskPatch.reviewer || null,
        recommendedSkills: taskPatch.recommendedSkills || [],
        status: taskPatch.status || 'pending',
        resultSummary: taskPatch.resultSummary || '',
        downgradedNote: taskPatch.downgradedNote || null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      room.tasks.push(existing);
    }
    await this.flush();
    this.emit('event', { type: 'tasks:updated', roomId, tasks: room.tasks });
    return existing;
  }

  async updateArena(roomId, arenaPatch) {
    const room = this.getRoom(roomId);
    if (!room || !room.arena) throw new Error(`竞技对话不存在: ${roomId}`);
    Object.assign(room.arena, arenaPatch);
    room.updatedAt = new Date().toISOString();
    await this.flush();
    this.emit('event', { type: 'arena:updated', roomId, arena: room.arena });
    return room.arena;
  }

  async writeRuntimeInfo(info) {
    await fsp.mkdir(this.dataDir, { recursive: true });
    await fsp.writeFile(this.runtimeFile, JSON.stringify(info, null, 2), 'utf8');
  }

  /**
   * Debounced non-blocking persistence: avoids rapid Windows NTFS rename bursts
   * (which trigger synchronous Windows Defender filter scans and UI micro-stutters).
   */
  async flush(immediate = false) {
    if (!immediate) {
      if (this.flushDebounceTimer) return Promise.resolve();
      this.flushDebounceTimer = setTimeout(() => {
        this.flushDebounceTimer = null;
        this._commitDiskWrite().catch((error) => console.error('三枢保存失败', error.code || error.name));
      }, 650);
      return Promise.resolve();
    }
    if (this.flushDebounceTimer) {
      clearTimeout(this.flushDebounceTimer);
      this.flushDebounceTimer = null;
    }
    return this._commitDiskWrite();
  }

  _commitDiskWrite() {
    this.saveChain = this.saveChain.catch(() => {})
      .then(async () => {
        if (!this.state) return;
        const tmp = `${this.stateFile}.tmp`;
        const next = JSON.stringify(this.state);
        validateSnapshot(Buffer.from(next));
        await installBytes(tmp, next);
        if (fs.existsSync(this.stateFile)) {
          const raw = await fsp.readFile(this.stateFile);
          let valid = true;
          try { validateSnapshot(raw); } catch { valid = false; }
          if (valid) {
            const backup = this.stateFile + '.prev';
            await installBytes(backup, raw);
          }
        }
        await replaceFile(tmp, this.stateFile);
        await installBytes(this.stateFile + '.bak', next);
      });
    return this.saveChain;
  }
}
