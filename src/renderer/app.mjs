import { createWorkbench } from './workbench.mjs';
const PREFS_KEY = 'triad_nexus_ui_prefs_v1';

function loadUiPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    return {
      theme: raw.theme || 'paper',
      fontSize: raw.fontSize || 'md',
      sendKey: raw.sendKey || 'ctrl-enter', // 'ctrl-enter' | 'enter'
      leftCollapsed: Boolean(raw.leftCollapsed),
      rightCollapsed: Boolean(raw.rightCollapsed),
      pinnedRooms: Array.isArray(raw.pinnedRooms) ? raw.pinnedRooms : [],
      customUserRule: typeof raw.customUserRule === 'string' ? raw.customUserRule : ''
    };
  } catch {
    return {
      theme: 'paper',
      fontSize: 'md',
      sendKey: 'ctrl-enter',
      leftCollapsed: false,
      rightCollapsed: false,
      pinnedRooms: [],
      customUserRule: ''
    };
  }
}

function saveUiPrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota
  }
}

const SLASH_COMMANDS = [
  { cmd: '/new', desc: '立即开启一个空白新对话' },
  { cmd: '/skills', desc: '让参与成员互推好用的技能与插件并聊踩坑心得' },
  { cmd: '/review', desc: '让参与成员一起审查当前工作目录代码并抓遗漏' },
  { cmd: '/project', desc: '切入竞标写代码模式并派发一个新任务' },
  { cmd: '/continue', desc: '不插话，让参与成员顺着刚才的话题接着聊两句' },
  { cmd: '/export', desc: '将当前对话记录导出为 Markdown 文件' },
  { cmd: '/clear', desc: '清空当前对话气泡并重置上下文记忆' },
  { cmd: '/theme', desc: '在浅色纸墨 / 护眼柔灰 / 深邃暗夜间切换主题' },
  { cmd: '/settings', desc: '打开系统设置与能力自知宪章中心' }
];

const store = {
  prefs: loadUiPrefs(),
  state: null,
  health: null,
  daemons: null,
  inventory: null,
  arsenal: [],
  currentRoomId: null,
  currentView: 'chat',
  currentRightTab: 'team',
  currentSettingsTab: 'general',
  roomSearch: '',
  dispatchStyle: 'auto',
  timerHandle: null,
  streamConnected: null,
  progressFrame: null,
  activePopoverAgent: null,
  draftImages: [],
  quotedText: '',
  fileTreeSub: ''
};

const domFeed = {
  renderedRoomId: null,
  nodes: new Map(),
  pendingUpdates: new Map(),
  rafScheduled: false,
  stickToBottom: true
};

const AGENT_META = {
  agy: { cnName: 'Antigravity', shortName: '反重力', sub: 'Gemini', monogram: '反', avatar: '/assets/avatars/agy.svg', color: 'var(--agy)' },
  codex: { cnName: 'Codex', shortName: 'Codex', sub: 'GPT', monogram: 'C', avatar: '/assets/avatars/codex.svg', color: 'var(--codex)' },
  dsh: { cnName: 'DeepSeek', shortName: 'DeepSeek', sub: 'DSH', monogram: '深', avatar: '/assets/avatars/dsh.svg', color: 'var(--dsh)' },
  user: { cnName: '你', shortName: '你', sub: '主理人', monogram: '你', avatar: null, color: 'var(--ink)' }
};

const LEVEL_NAMES = {
  S: 'S级 · 统帅',
  A: 'A级 · 主力',
  B: 'B级 · 辅助',
  C: 'C级 · 轻量'
};

const EFFORT_LABELS = { low: '快速', medium: '均衡', high: '深度', xhigh: '超深', max: 'Max', ultra: 'Ultra', persistent: '持续' };
const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderCleanMarkdown(raw) {
  if (!raw) return '';
  const parts = String(raw).split(/(```[\s\S]*?```)/g);
  return parts
    .map((part) => {
      if (part.startsWith('```') && part.endsWith('```')) {
        const inner = part.slice(3, -3).replace(/^[a-zA-Z0-9_-]+\r?\n/, '');
        return `<div class="code-wrap"><button type="button" class="code-copy-btn">复制代码</button><pre><code>${escapeHtml(
          inner
        )}</code></pre></div>`;
      }
      return escapeHtml(part)
        .replace(/`([^`\n]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/@(反重力|Antigravity|Gemini)/gi, '<span class="mention-tag m-agy">@$1</span>')
        .replace(/@(Codex|GPT)/gi, '<span class="mention-tag m-codex">@$1</span>')
        .replace(/@(DeepSeek|DSH)/gi, '<span class="mention-tag m-dsh">@$1</span>');
    })
    .join('');
}

function showToast(text) {
  const el = document.createElement('div');
  el.className = 'toast-msg';
  el.textContent = text;
  $('toastStack').appendChild(el);
  setTimeout(() => el.remove(), 2800);
}

async function api(path, method = 'GET', body = null) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({ ok: false, error: `接口未激活 (${res.status})` }));
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || `请求失败 (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function getCurrentRoom() {
  if (!store.state?.rooms?.length) return null;
  return store.state.rooms.find((r) => r.id === store.currentRoomId) || store.state.rooms[0];
}

function formatTime(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function getAgentCurrentModelLabel(agentId) {
  const d = store.daemons?.[agentId];
  if (!d) return '默认模型';
  const found = (d.models || []).find((m) => m.id === d.selectedModel);
  let label = found ? found.label : d.selectedModel || '默认模型';
  if (label.startsWith('[')) {
    try {
      label = JSON.parse(label)[1] || label;
    } catch {
      // ignore
    }
  }
  if (agentId === 'codex' && d.selectedEffort) {
    label = `${label} · ${EFFORT_LABELS[d.selectedEffort] || d.selectedEffort}`;
  }
  return label;
}

/* ---------------- 主题 / 字号 / 侧边栏折叠即时生效 ---------------- */
function applyUiPrefs() {
  document.documentElement.dataset.theme = store.prefs.theme;
  document.documentElement.dataset.fontsize = store.prefs.fontSize;
  $('workspaceShell').classList.toggle('hide-left', store.prefs.leftCollapsed);
  $('workspaceShell').classList.toggle('hide-right', store.prefs.rightCollapsed);
  $('btnToggleLeftRail').classList.toggle('active', !store.prefs.leftCollapsed);
  $('btnToggleRightRail').classList.toggle('active', !store.prefs.rightCollapsed);

  const hint =
    store.prefs.sendKey === 'enter'
      ? '发消息、输入 / 呼出快捷指令，或 Ctrl+V 粘贴截图（Enter 发送，Shift+Enter 换行）...'
      : '发消息、输入 / 呼出快捷指令，或 Ctrl+V 粘贴截图（Ctrl + Enter 发送）...';
  $('chatInput').placeholder = hint;

  document.querySelectorAll('[data-theme-val]').forEach((b) => {
    b.classList.toggle('active', b.dataset.themeVal === store.prefs.theme);
  });
  document.querySelectorAll('[data-font-val]').forEach((b) => {
    b.classList.toggle('active', b.dataset.fontVal === store.prefs.fontSize);
  });
  document.querySelectorAll('[data-sendkey]').forEach((b) => {
    b.classList.toggle('active', b.dataset.sendkey === store.prefs.sendKey);
  });
  if ($('inputCustomUserRule')) {
    $('inputCustomUserRule').value = store.prefs.customUserRule || '';
  }
}

/* ---------------- 桌面窗口控制 ---------------- */
let mcpEntry = './src/mcp/nexus-mcp-server.mjs';
async function initDesktopControls() {
  if (!window.nexusDesktop?.isDesktop) return;
  const info = await window.nexusDesktop.getRuntimeInfo?.().catch(() => null);
  if (info?.appRoot) mcpEntry = info.appRoot.replaceAll('\\', '/') + '/src/mcp/nexus-mcp-server.mjs';
  $('winControls').hidden = false;
  $('btnPinWindow').hidden = false;
  $('btnCreateShortcut').hidden = false;

  $('btnMin').addEventListener('click', () => window.nexusDesktop.minimize());
  $('btnMax').addEventListener('click', () => window.nexusDesktop.toggleMaximize());
  $('btnClose').addEventListener('click', () => window.nexusDesktop.close());
  $('btnPinWindow').addEventListener('click', async () => {
    const r = await window.nexusDesktop.togglePin();
    $('btnPinWindow').classList.toggle('pinned', Boolean(r?.pinned));
    showToast(r?.pinned ? '窗口已置顶' : '已取消置顶');
  });
  $('btnCreateShortcut').addEventListener('click', async () => {
    const r = await window.nexusDesktop.createShortcut();
    if (r?.ok) showToast('已在桌面生成快捷图标！');
    else showToast(`生成失败：${r?.error || '未知错误'}`);
  });
}

/* ---------------- 顶部常驻连接状态 ---------------- */
function renderDaemonStrip() {
  const wrap = $('daemonStatusStrip');
  const daemons = store.daemons || {};

  wrap.innerHTML = ['agy', 'codex', 'dsh']
    .map((id) => {
      const meta = AGENT_META[id];
      const st = daemons[id] || { state: 'connecting', detail: '预热中...' };
      const stateText =
        st.state === 'ready' ? '已连好' : st.state === 'connecting' ? '预热中...' : '异常';
      const reconBtn =
        st.state === 'error'
          ? `<button type="button" class="daemon-reconnect" data-reconnect="${id}">重连</button>`
          : '';
      return `<span class="daemon-pill ${escapeHtml(st.state)}" title="${escapeHtml(st.detail || '')}">
        <span class="daemon-dot"></span>
        ${meta.avatar ? `<img class="mini-avatar" src="${meta.avatar}" alt="" />` : ''}
        <span>${escapeHtml(meta.shortName || meta.cnName)} · ${stateText}</span>
        ${reconBtn}
      </span>`;
    })
    .join('');

  wrap.querySelectorAll('[data-reconnect]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.reconnect;
      showToast(`正在重连 ${AGENT_META[id].cnName}...`);
      const r = await api(`/api/models/${id}/reconnect`, 'POST');
      if (r.daemons) store.daemons = r.daemons;
      renderDaemonStrip();
    });
  });
}

/* ---------------- 模型胶囊 & 弹出菜单 ---------------- */
const memberSaves = new Map();

function activeMembers(room) {
  return ['agy', 'codex', 'dsh'].filter(id => store.state.charter.agents[id]?.enabled !== false &&
    (room.mode !== 'collab' || room.memberIds == null || room.memberIds.includes(id)));
}

function syncMembers(room) {
  const collab = room.mode === 'collab';
  const members = activeMembers(room);
  const locked = room.phase !== 'idle' || room.progress?.active || room.messageQueue?.length || memberSaves.has(room.id);
  const bar = $('composerModelBar');
  if (!bar.querySelector('[data-team-count]')) return;
  bar.classList.toggle('team-picker', collab);
  bar.querySelector('[data-team-count]').hidden = !collab;
  bar.querySelector('[data-team-count]').textContent = '参与 ' + members.length;
  for (const toggle of bar.querySelectorAll('[data-member]')) {
    toggle.checked = members.includes(toggle.dataset.member);
    toggle.disabled = Boolean(locked || (toggle.checked && members.length === 1));
    toggle.closest('label').hidden = !collab;
    toggle.closest('label').title = locked ? '任务及队列结束后可调整组合' :
      toggle.disabled ? '至少保留一名参与成员' : '勾选参与本房间的成员';
    toggle.closest('.model-member').classList.toggle('off', !toggle.checked);
  }
  const commander = $('selectPinnedCommander');
  for (const option of commander.options) option.disabled = !!option.value && !members.includes(option.value);
  commander.disabled = locked;
  $('teamOptions').disabled=locked;
  $('teamOptions').textContent=room.leadId ? '终稿 · '+AGENT_META[room.leadId]?.cnName : room.allMembers ? '全员参与' : '分工';
  $('btnContinueBanter').disabled = memberSaves.has(room.id);
  commander.value = members.includes(room.pinnedCommanderId) ? room.pinnedCommanderId : '';
  const review = $('chkAutoReview');
  review.disabled = locked || members.length < 2;
  review.checked = members.length>=2 && room.autoPeerReview !== false;
  review.closest('label').title = review.disabled ? '至少两位成员才能交叉验收' : '';
  for (const button of document.querySelectorAll('[data-mention]')) {
    button.disabled = collab && !members.includes(button.dataset.agent);
    button.title = button.disabled ? '请先勾选这位成员' : '';
  }
}

async function chooseMember(toggle) {
  const room = getCurrentRoom();
  if (!room || room.mode !== 'collab' || memberSaves.has(room.id)) return;
  const ids = activeMembers(room).filter(id => id !== toggle.dataset.member);
  if (toggle.checked) ids.push(toggle.dataset.member);
  if (!ids.length) return syncMembers(room);
  const saving = api('/api/rooms/' + encodeURIComponent(room.id), 'PATCH', { memberIds: ids });
  memberSaves.set(room.id, saving);
  $('selectPinnedCommander').disabled = true;
  $('btnContinueBanter').disabled = true;
  $('composerModelBar').querySelectorAll('[data-member]').forEach(input => { input.disabled = true; });
  try {
    const response = await saving;
    Object.assign(room, response.room);
  } catch (error) {
    showToast(error.message);
  } finally {
    memberSaves.delete(room.id);
    if (getCurrentRoom()?.id === room.id) {
      renderHeaderAndProgress();
      renderRightRail();
    }
  }
}

function renderComposerModelBar() {
  const bar = $('composerModelBar');
  const charter = store.state?.charter;
  if (!charter) return;

  bar.innerHTML = '<span data-team-count class="team-count"></span>' + ['agy', 'codex', 'dsh']
    .filter((id) => charter.agents[id]?.enabled !== false)
    .map((id) => {
      const meta = AGENT_META[id];
      return `<div class="model-member" style="--member-color:${meta.color}">
        <label class="team-switch"><input type="checkbox" data-member="${id}" aria-label="${meta.shortName} 参与协作"></label>
        <button type="button" class="model-selector-pill" data-open-model="${id}" title="${escapeHtml(getAgentCurrentModelLabel(id))} · 切换模型">
        ${meta.avatar ? `<img class="mini-avatar" src="${meta.avatar}" alt="" />` : ''}
        <span class="model-pill-agent" style="color:${meta.color}">${escapeHtml(meta.shortName || meta.cnName)}</span>
        <span class="model-pill-name">${escapeHtml(getAgentCurrentModelLabel(id))}</span>
        <span style="color:var(--ink-3);font-size:10px">▾</span>
      </button></div>`;
    })
    .join('');

  if (getCurrentRoom()) syncMembers(getCurrentRoom());
  bar.querySelectorAll('[data-member]').forEach(input => {
    input.addEventListener('change', () => chooseMember(input));
  });
  bar.querySelectorAll('[data-open-model]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openModelPopover(btn.dataset.openModel, btn);
    });
  });
}

function openModelPopover(agentId, anchorEl) {
  const pop = $('modelPopover');
  const d = store.daemons?.[agentId];
  if (!d) return;

  store.activePopoverAgent = agentId;
  $('popoverTitle').textContent = `${AGENT_META[agentId].cnName} · 切换模型`;

  if (Array.isArray(d.efforts) && d.efforts.length > 0) {
    $('popoverEffortBox').hidden = false;
    $('popoverEffortPills').innerHTML = d.efforts
      .map(
        (ef) =>
          `<button type="button" class="effort-btn ${
            d.selectedEffort === ef.id ? 'active' : ''
          }" data-set-effort="${escapeHtml(ef.id)}">${escapeHtml(EFFORT_LABELS[ef.id] || ef.label)}</button>`
      )
      .join('');

    $('popoverEffortPills').querySelectorAll('[data-set-effort]').forEach((b) => {
      b.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const r = await api('/api/models/' + agentId, 'POST', { effort: b.dataset.setEffort })
          .catch(error => { showToast(error.message); return null; });
        if (!r) return;
        if (r.daemons) store.daemons = r.daemons;
        renderComposerModelBar();
        renderRightRail();
        if (store.currentView === 'settings') renderSettingsView();
        openModelPopover(agentId, anchorEl);
      });
    });
  } else {
    $('popoverEffortBox').hidden = true;
  }

  $('popoverModelList').innerHTML = (d.models || [])
    .map((m) => {
      const sel = m.id === d.selectedModel;
      return `<button type="button" class="model-opt-btn ${sel ? 'selected' : ''}" data-pick-model="${escapeHtml(
        m.id
      )}">
        <span>${escapeHtml(m.label)}</span>
        <span>${sel ? '✓' : ''}</span>
      </button>`;
    })
    .join('');

  const preferred = store.state?.modelPrefs?.[agentId]?.modelId;
  if (preferred && d.modelUnavailable) {
    const notice = document.createElement('p');
    notice.className = 'workbench-metric';
    notice.setAttribute('role', 'status');
    notice.textContent = '客户端未列出已保存的 ' + preferred + '。请选择可用型号后再发送。';
    $('popoverModelList').prepend(notice);
  }

  $('popoverModelList').querySelectorAll('[data-pick-model]').forEach((b) => {
    b.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      let r;
      b.disabled = true;
      try {
        r = await api('/api/models/' + agentId, 'POST', { modelId: b.dataset.pickModel });
      } catch (error) {
        showToast('切换失败 · ' + error.message);
        return;
      } finally {
        b.disabled = false;
      }
      store.state.modelPrefs ||= {};
      store.state.modelPrefs[agentId] = { ...store.state.modelPrefs[agentId], modelId: b.dataset.pickModel };
      if (r.daemons) store.daemons = r.daemons;
      pop.hidden = true;
      renderComposerModelBar();
      renderRightRail();
      if (store.currentView === 'settings') renderSettingsView();
      showToast(`${AGENT_META[agentId].cnName} 已切至 ${getAgentCurrentModelLabel(agentId)}`);
    });
  });

  pop.hidden = false;
  const rect = anchorEl.getBoundingClientRect();
  const popHeight = Math.min(400, pop.offsetHeight || 340);
  const top = rect.top > popHeight + 48 ? rect.top - popHeight - 8 : rect.bottom + 6;
  const left = Math.min(window.innerWidth - 332, Math.max(12, rect.left));
  pop.style.top = `${Math.max(48, top)}px`;
  pop.style.left = `${left}px`;
}

/* ---------------- 左侧边栏（搜索 + 置顶分组 + 对话列表） ---------------- */
function renderRooms() {
  const allRooms = store.state?.rooms || [];
  const current = getCurrentRoom();
  if (current) store.currentRoomId = current.id;

  const q = store.roomSearch.trim().toLowerCase();
  const filtered = q
    ? allRooms.filter(
        (r) =>
          (r.name || '').toLowerCase().includes(q) ||
          (r.messages || []).some((m) => (m.content || '').toLowerCase().includes(q))
      )
    : allRooms;

  const pinSet = new Set(store.prefs.pinnedRooms);
  const pinned = filtered.filter((r) => pinSet.has(r.id));
  const collabs = filtered.filter((r) => !pinSet.has(r.id) && r.mode === 'collab');
  const arenas = filtered.filter((r) => !pinSet.has(r.id) && r.mode.startsWith('arena-'));

  const renderGroup = (title, items) => {
    if (!items.length) return '';
    return (
      `<div class="room-group-label">${title}</div>` +
      items
        .map((r) => {
          const isPinned = pinSet.has(r.id);
          const sub =
            r.mode === 'arena-ctf'
              ? '红蓝代码攻防'
              : r.mode === 'arena-bot'
              ? '策略脚本擂台'
              : `${(r.messages || []).length} 条消息`;
          return `<div class="room-entry ${r.id === store.currentRoomId ? 'active' : ''}" data-room-id="${escapeHtml(
            r.id
          )}">
            <div class="room-entry-info">
              <div class="room-entry-title">${escapeHtml(r.name)}</div>
              <div class="room-entry-sub" id="room-sub-${escapeHtml(r.id)}">${escapeHtml(sub)}</div>
            </div>
            <div class="room-entry-actions">
              <button type="button" class="mini-icon-btn ${isPinned ? 'starred' : ''}" data-pin-room="${escapeHtml(
            r.id
          )}" title="${isPinned ? '取消置顶' : '置顶对话'}">${isPinned ? '★' : '☆'}</button>
              <button type="button" class="mini-icon-btn" data-rename-room="${escapeHtml(r.id)}" title="重命名">&#9998;</button>
              <button type="button" class="mini-icon-btn del" data-delete-room="${escapeHtml(r.id)}" title="删除">&#10005;</button>
            </div>
          </div>`;
        })
        .join('')
    );
  };

  $('roomList').innerHTML =
    renderGroup('已置顶', pinned) +
      renderGroup('对话历史', collabs) +
      renderGroup('攻防与擂台', arenas) ||
    '<div class="empty-state">没有匹配的对话</div>';

  $('roomList').querySelectorAll('.room-entry').forEach((el) => {
    el.addEventListener('click', () => {
      store.currentRoomId = el.dataset.roomId;
      store.fileTreeSub = '';
      switchView('chat');
      renderAll();
    });
  });

  $('roomList').querySelectorAll('[data-pin-room]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const rid = btn.dataset.pinRoom;
      const set = new Set(store.prefs.pinnedRooms);
      if (set.has(rid)) set.delete(rid);
      else set.add(rid);
      store.prefs.pinnedRooms = [...set];
      saveUiPrefs(store.prefs);
      renderRooms();
    });
  });

  $('roomList').querySelectorAll('[data-rename-room]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const rid = btn.dataset.renameRoom;
      const room = store.state.rooms.find((x) => x.id === rid);
      if (!room) return;
      const next = window.prompt('输入新的对话名称：', room.name);
      if (!next || !next.trim()) return;
      const r = await api(`/api/rooms/${encodeURIComponent(rid)}`, 'PATCH', { name: next.trim() });
      Object.assign(room, r.room);
      renderRooms();
      if (rid === store.currentRoomId) renderHeaderAndProgress();
    });
  });

  $('roomList').querySelectorAll('[data-delete-room]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const rid = btn.dataset.deleteRoom;
      try {
        const r = await api(`/api/rooms/${encodeURIComponent(rid)}`, 'DELETE');
        store.state.rooms = r.rooms;
        if (store.currentRoomId === rid) store.currentRoomId = store.state.rooms[0]?.id || null;
        renderAll();
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

/* ---------------- 60fps 增量消息流 + 复制/引用/代码复制 ---------------- */
function updateWelcomeVisibility(room) {
  const empty = !room?.messages || room.messages.length === 0;
  $('welcomeHero').hidden = !empty;
  if (empty && room) {
    document.querySelectorAll('.w-mode-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.setMode === room.mode);
    });
  }
}

function formatDurationSec(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  return `${s}s`;
}

function getMessageElapsedSec(m) {
  if (m.streaming) {
    const start = m.startedAtMs || (m.createdAt ? new Date(m.createdAt).getTime() : Date.now());
    return Math.max(0, Math.floor((Date.now() - start) / 1000));
  }
  if (typeof m.durationMs === 'number' && m.durationMs > 0) {
    return Math.max(1, Math.round(m.durationMs / 1000));
  }
  return 0;
}

function normalizeMessageSteps(m) {
  if (Array.isArray(m.steps) && m.steps.length > 0) return m.steps;
  if (Array.isArray(m.toolActions) && m.toolActions.length > 0) {
    return m.toolActions.map((txt, idx, arr) => ({
      id: `legacy-${idx}`,
      index: idx + 1,
      tool: '执行步骤',
      detail: String(txt || ''),
      status: m.streaming && idx === arr.length - 1 ? 'running' : 'done',
      output: '',
      durationMs: 0
    }));
  }
  return [];
}

function buildTraceContentHtml(m) {
  const parts = [];
  const steps = normalizeMessageSteps(m);

  if (steps.length > 0) {
    const cards = steps
      .map((s) => {
        const st = s.status === 'error' ? 'error' : s.status === 'running' ? 'running' : s.status === 'done' ? 'done' : 'unknown';
        const icon = st === 'running' ? '⟳' : st === 'error' ? '✕' : st === 'done' ? '✓' : '?';
        const dur = s.durationMs ? `<span class="trace-step-dur">${(s.durationMs / 1000).toFixed(1)}s</span>` : '';
        const out = s.output ? `<pre class="trace-step-output">${escapeHtml(String(s.output).slice(-600))}</pre>` : '';
        return `<div class="trace-step-card ${st}">
          <div class="trace-step-head">
            <div class="trace-step-main">
              <span class="trace-step-badge ${st}">${icon}</span>
              <span class="trace-step-verb">${escapeHtml(s.tool || '调用工具')}</span>
              ${s.detail ? `<span class="trace-step-detail" title="${escapeHtml(s.detail)}">${escapeHtml(s.detail)}</span>` : ''}
            </div>
            ${dur}
          </div>
          ${out}
          ${s.diff ? `<details><summary>查看这一步的代码差异</summary><pre class="trace-step-output">${escapeHtml(s.diff)}</pre></details>` : ""}
        </div>`;
      })
      .join('');
    parts.push(`<div class="trace-steps-list">${cards}</div>`);
  }

  return parts.join('');
}

function syncTraceDrawer(rec, m) {
  if (!rec.traceDrawerEl) return;
  const steps = normalizeMessageSteps(m);
  const hasDetails = steps.length > 0;
  const shouldShow = Boolean(m.streaming || hasDetails);

  rec.traceDrawerEl.hidden = !shouldShow;
  if (!shouldShow) return;

  rec.traceDrawerEl.classList.toggle('is-active', Boolean(m.streaming));

  const elapsedSec = getMessageElapsedSec(m);
  const runningStep = steps.find((s) => s.status === 'running') || steps[steps.length - 1];

  if (m.streaming) {
    rec.traceOrbEl.hidden = false;
    rec.traceDoneIconEl.hidden = true;
    rec.traceLabelEl.classList.add('shimmer-text');
    const liveAction = runningStep && runningStep.status === 'running'
      ? `${runningStep.tool}${runningStep.detail ? ` · ${runningStep.detail}` : ''}`
      : m.statusText || '等待执行事件';
    rec.traceLabelEl.textContent = liveAction;
    rec.traceMetaEl.textContent = steps.length
      ? `${elapsedSec}s · 工具调用 ${steps.length}`
      : `${elapsedSec}s`;
  } else {
    rec.traceOrbEl.hidden = true;
    rec.traceDoneIconEl.hidden = false;
    rec.traceLabelEl.classList.remove('shimmer-text');
    const summaryParts = [];
    if (Number.isSafeInteger(m.tokenCount)) summaryParts.push(m.tokenCount.toLocaleString() + ' tokens');
    if (elapsedSec > 0) summaryParts.push(`已思考 ${elapsedSec} 秒`);
    if (m.statusText && m.statusText !== '回复结束') summaryParts.push(m.statusText);
    if (steps.length > 0) summaryParts.push(`记录了 ${steps.length} 个步骤`);
    if (!summaryParts.length) summaryParts.push('思考过程');
    rec.traceLabelEl.textContent = summaryParts.join(' · ');
    rec.traceMetaEl.textContent = steps.length ? `工具调用 ${steps.length}` : '';
  }

  const bodyHtml = buildTraceContentHtml(m);
  if (rec.traceBodyEl.dataset.lastHtml !== bodyHtml) {
    rec.traceBodyEl.dataset.lastHtml = bodyHtml;
    rec.traceBodyEl.innerHTML = bodyHtml;
  }
  rec.traceBodyEl.hidden = !hasDetails;
  rec.traceChevronEl.hidden = !hasDetails;

  if (!rec.userToggledTrace) {
    rec.traceDrawerEl.open = Boolean(m.streaming && hasDetails);
  }
}

function buildTagsHtml(m) {
  const tags = [];
  if (m.lesson && !['心得', '可复用心得', '经验', '可复用经验'].includes(m.lesson)) {
    tags.push('<span class="b-tag tag-skill lesson-tag">' + escapeHtml('心得 · ' + m.lesson) + '</span>');
  }
  for (const h of m.highlights || []) {
    const cls = h.type === 'catch' ? 'tag-catch' : 'tag-skill';
    const label = h.type === 'skill' ? `推荐技能 · ${h.label}` : h.label;
    tags.push(`<span class="b-tag ${cls}">${escapeHtml(label)}</span>`);
  }
  return tags.join('');
}

function wireCodeCopyButtons(container) {
  container.querySelectorAll('.code-copy-btn').forEach((btn) => {
    if (btn.dataset.wired) return;
    btn.dataset.wired = '1';
    btn.addEventListener('click', () => {
      const code = btn.nextElementSibling?.textContent || '';
      navigator.clipboard?.writeText(code);
      btn.textContent = '已复制';
      setTimeout(() => (btn.textContent = '复制代码'), 1400);
    });
  });
}

function createMessageDomRecord(m) {
  if (m.senderId === 'system') {
    const root = document.createElement('div');
    root.className = 'notice-row';
    root.textContent = m.content;
    return { root, isSystem: true };
  }

  const meta = AGENT_META[m.senderId] || AGENT_META.agy;
  const isUser = m.senderId === 'user';

  const root = document.createElement('div');
  root.className = `chat-row ${isUser ? 'from-user' : ''}`;

  const avatar = document.createElement('div');
  avatar.className = `avatar avatar-${m.senderId}`;
  if (meta.avatar) {
    const img = document.createElement('img');
    img.src = meta.avatar;
    img.alt = meta.cnName;
    avatar.appendChild(img);
  } else {
    avatar.textContent = meta.monogram;
  }

  const col = document.createElement('div');
  col.className = 'bubble-col';

  const metaRow = document.createElement('div');
  metaRow.className = 'bubble-meta';

  const nameEl = document.createElement('span');
  nameEl.className = 'bubble-name';
  nameEl.textContent = isUser ? '你' : meta.cnName;
  metaRow.appendChild(nameEl);

  let modelEl = null;
  let roleEl = null;
  if (!isUser) {
    modelEl = document.createElement('span');
    modelEl.className = 'bubble-model-pill';
    modelEl.textContent = m.confirmedModel || m.modelLabel || '型号未记录';
    modelEl.title = m.confirmedModel ? '客户端回报 · ' + m.confirmedModel : '请求设置 · 客户端未回报实际型号';
    modelEl.hidden = !modelEl.textContent;
    metaRow.appendChild(modelEl);

    roleEl = document.createElement('span');
    roleEl.className = 'bubble-role';
    roleEl.textContent = m.roleTag || '';
    roleEl.hidden = !m.roleTag;
    metaRow.appendChild(roleEl);
  }

  const timeEl = document.createElement('span');
  timeEl.textContent = formatTime(m.createdAt);
  metaRow.appendChild(timeEl);

  // 悬浮操作：复制 & 引用
  const acts = document.createElement('span');
  acts.className = 'bubble-hover-acts';
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'bubble-mini-act';
  copyBtn.textContent = '复制';
  copyBtn.addEventListener('click', () => {
    const latest = getCurrentRoom()?.messages?.find((x) => x.id === m.id) || m;
    navigator.clipboard?.writeText(latest.content || '');
    showToast('已复制该条发言');
  });

  const quoteBtn = document.createElement('button');
  quoteBtn.type = 'button';
  quoteBtn.className = 'bubble-mini-act';
  quoteBtn.textContent = '引用';
  quoteBtn.addEventListener('click', () => {
    const latest = getCurrentRoom()?.messages?.find((x) => x.id === m.id) || m;
    const who = isUser ? '你' : meta.cnName;
    store.quotedText = `引用 ${who}：「${(latest.content || '').slice(0, 120)}」`;
    $('quoteTextPreview').textContent = store.quotedText;
    $('quoteBanner').hidden = false;
    $('chatInput').focus();
  });

  acts.append(copyBtn, quoteBtn);
  metaRow.appendChild(acts);

  const boxEl = document.createElement('div');
  boxEl.className = `bubble-box ${m.kind === 'error-note' ? 'is-error-note' : ''}`;

  let traceDrawerEl = null;
  let traceOrbEl = null;
  let traceDoneIconEl = null;
  let traceLabelEl = null;
  let traceMetaEl = null;
  let traceChevronEl = null;
  let traceBodyEl = null;

  if (!isUser) {
    traceDrawerEl = document.createElement('details');
    traceDrawerEl.className = 'trace-drawer';

    const summaryEl = document.createElement('summary');
    summaryEl.className = 'trace-summary';

    const leftEl = document.createElement('span');
    leftEl.className = 'trace-summary-left';

    traceOrbEl = document.createElement('span');
    traceOrbEl.className = 'trace-orb';

    traceDoneIconEl = document.createElement('span');
    traceDoneIconEl.className = 'trace-done-icon';
    traceDoneIconEl.textContent = '✦';

    traceLabelEl = document.createElement('span');
    traceLabelEl.className = 'trace-summary-label';

    leftEl.append(traceOrbEl, traceDoneIconEl, traceLabelEl);

    const rightEl = document.createElement('span');
    rightEl.className = 'trace-summary-right';

    traceMetaEl = document.createElement('span');
    traceChevronEl = document.createElement('span');
    traceChevronEl.className = 'trace-chevron';
    traceChevronEl.textContent = '›';

    rightEl.append(traceMetaEl, traceChevronEl);
    summaryEl.append(leftEl, rightEl);

    traceBodyEl = document.createElement('div');
    traceBodyEl.className = 'trace-body';

    traceDrawerEl.append(summaryEl, traceBodyEl);
  }

  const contentEl = document.createElement('div');
  contentEl.className = 'msg-text';
  if (m.streaming) {
    contentEl.textContent = m.content || '';
  } else {
    contentEl.innerHTML = renderCleanMarkdown(m.content || '');
    wireCodeCopyButtons(contentEl);
  }

  if (Array.isArray(m.images) && m.images.length > 0) {
    const imgWrap = document.createElement('div');
    imgWrap.className = 'bubble-images';
    for (const img of m.images) {
      const el = document.createElement('img');
      el.className = 'bubble-img-thumb';
      el.src = img.url;
      el.alt = img.name || '图片';
      el.loading = 'lazy';
      el.addEventListener('click', () => {
        $('lightboxImg').src = img.url;
        $('imageLightbox').hidden = false;
      });
      imgWrap.appendChild(el);
    }
    if (traceDrawerEl) boxEl.append(traceDrawerEl, imgWrap, contentEl);
    else boxEl.append(imgWrap, contentEl);
  } else if (traceDrawerEl) {
    boxEl.append(traceDrawerEl, contentEl);
  } else {
    boxEl.append(contentEl);
  }

  const tagsEl = document.createElement('div');
  tagsEl.className = 'bubble-tags';
  const tagsHtml = buildTagsHtml(m);
  tagsEl.innerHTML = tagsHtml;
  tagsEl.hidden = !tagsHtml;

  col.append(metaRow, boxEl, tagsEl);
  root.append(avatar, col);

  const rec = {
    root,
    isSystem: false,
    msgId: m.id,
    boxEl,
    traceDrawerEl,
    traceOrbEl,
    traceDoneIconEl,
    traceLabelEl,
    traceMetaEl,
    traceChevronEl,
    traceBodyEl,
    userToggledTrace: false,
    contentEl,
    modelEl,
    roleEl,
    tagsEl
  };

  if (traceDrawerEl) {
    traceDrawerEl.querySelector('summary')?.addEventListener('click', () => {
      rec.userToggledTrace = true;
    });
    syncTraceDrawer(rec, m);
  }

  return rec;
}

function patchMessageDomRecord(rec, m) {
  if (rec.isSystem) {
    rec.root.textContent = m.content;
    return;
  }
  rec.boxEl.classList.toggle('is-error-note', m.kind === 'error-note');
  if (rec.modelEl && m.modelLabel) {
    rec.modelEl.textContent = m.confirmedModel || m.modelLabel;
    rec.modelEl.title = m.confirmedModel ? '客户端回报 · ' + m.confirmedModel : '请求设置 · 客户端未回报实际型号';
    rec.modelEl.hidden = false;
  }
  if (rec.roleEl && m.roleTag) {
    rec.roleEl.textContent = m.roleTag;
    rec.roleEl.hidden = false;
  }

  syncTraceDrawer(rec, m);

  if (m.streaming) {
    if (rec.contentEl.textContent !== (m.content || '')) {
      rec.contentEl.textContent = m.content || '';
    }
  } else {
    rec.contentEl.innerHTML = renderCleanMarkdown(m.content || '');
    wireCodeCopyButtons(rec.contentEl);
  }

  const tagsHtml = buildTagsHtml(m);
  rec.tagsEl.innerHTML = tagsHtml;
  rec.tagsEl.hidden = !tagsHtml;
}

function scrollFeedToBottom() {
  const feed = $('chatFeed');
  feed.scrollTop = feed.scrollHeight;
  domFeed.stickToBottom = true;
  $('btnScrollBottom').hidden = true;
}

function renderRoomMessagesFull() {
  const room = getCurrentRoom();
  const mount = $('messagesMount');
  mount.innerHTML = '';
  domFeed.nodes.clear();
  domFeed.pendingUpdates.clear();
  domFeed.renderedRoomId = room?.id || null;

  updateWelcomeVisibility(room);
  if (!room) return;

  const frag = document.createDocumentFragment();
  for (const m of room.messages || []) {
    const rec = createMessageDomRecord(m);
    domFeed.nodes.set(m.id, rec);
    frag.appendChild(rec.root);
  }
  mount.appendChild(frag);
  scrollFeedToBottom();
}

function appendSingleMessageToDom(m) {
  const room = getCurrentRoom();
  if (!room || m.roomId !== room.id) return;
  if (domFeed.renderedRoomId !== room.id) {
    renderRoomMessagesFull();
    return;
  }
  updateWelcomeVisibility(room);
  if (domFeed.nodes.has(m.id)) {
    queueMessageDomPatch(m);
    return;
  }
  const rec = createMessageDomRecord(m);
  domFeed.nodes.set(m.id, rec);
  $('messagesMount').appendChild(rec.root);
  if (domFeed.stickToBottom || m.senderId === 'user') scrollFeedToBottom();
}

function queueMessageDomPatch(m) {
  const room = getCurrentRoom();
  if (!room || m.roomId !== room.id) return;
  domFeed.pendingUpdates.set(m.id, m);

  if (!domFeed.rafScheduled) {
    domFeed.rafScheduled = true;
    requestAnimationFrame(() => {
      domFeed.rafScheduled = false;
      for (const [id, msg] of domFeed.pendingUpdates) {
        const rec = domFeed.nodes.get(id);
        if (rec) patchMessageDomRecord(rec, msg);
        else appendSingleMessageToDom(msg);
      }
      domFeed.pendingUpdates.clear();
      if (domFeed.stickToBottom) {
        const feed = $('chatFeed');
        feed.scrollTop = feed.scrollHeight;
      }
    });
  }
}

/* ---------------- 顶栏、悬浮半透明多搭档状态舱 & 右侧任务进度卡 ---------------- */
function getActiveWorkersSnapshot(room) {
  const runtime = store.state?.agentRuntime || {};
  const streamingMsgs = (room?.messages || []).filter((m) => m.streaming);
  const workers = [];
  const seen = new Set();

  for (const m of streamingMsgs) {
    const id = m.senderId;
    if (!AGENT_META[id]) continue;
    seen.add(id);
    const steps = normalizeMessageSteps(m);
    const runningStep = steps.find((s) => s.status === 'running') || steps[steps.length - 1];
    const action =
      runningStep && runningStep.status === 'running'
        ? `${runningStep.tool}${runningStep.detail ? ` · ${runningStep.detail}` : ''}`
        : m.statusText || '正在思考...';
    workers.push({
      agentId: id,
      msgId: m.id,
      action,
      stepCount: steps.length,
      elapsedSec: getMessageElapsedSec(m)
    });
  }

  for (const id of ['agy', 'codex', 'dsh']) {
    if (seen.has(id)) continue;
    const rt = runtime[id];
    if (rt && (rt.status === 'working' || rt.status === 'thinking')) {
      workers.push({
        agentId: id,
        msgId: null,
        action: rt.currentAction || '正在思考...',
        stepCount: 0,
        elapsedSec: rt.lastActiveAt
          ? Math.max(0, Math.floor((Date.now() - new Date(rt.lastActiveAt).getTime()) / 1000))
          : 0
      });
    }
  }

  return workers;
}

function openWorkTrace(messageId, agentId) {
  const room = getCurrentRoom();
  if (!room) return;
  const messages = room.messages.filter((message) =>
    (!agentId || message.senderId === agentId) && (message.streaming || message.runId || normalizeMessageSteps(message).length));
  const selected = messages.find((m) => m.id === messageId) || messages.at(-1);
  const list = selected && messageId ? [selected] : messages.slice(-24).reverse();
  const dialog = document.createElement('dialog');
  dialog.className = 'workbench-dialog';
  const head = document.createElement('div');
  head.className = 'workbench-dialog-head';
  const title = document.createElement('h2');
  title.textContent = agentId ? AGENT_META[agentId].cnName + ' · 活动记录' : '房间活动记录';
  const close = document.createElement('button');
  close.className = 'workbench-button';
  close.type = 'button';
  close.textContent = '关闭';
  close.addEventListener('click', () => dialog.close());
  head.append(title, close);
  const body = document.createElement('div');
  body.className = 'workbench-dialog-body';
  dialog.append(head, body);
  const display = () => {
    const live = getCurrentRoom()?.id === room.id ? getCurrentRoom().messages : room.messages;
    const records = list.map((entry) => live.find((m) => m.id === entry.id) || entry);
    const html = records.map((m) =>
      `<section class="workbench-record"><strong>${escapeHtml(m.senderName)} · ${escapeHtml(m.roleTag || '工作记录')}</strong>
        <p>${escapeHtml(m.statusText || '已有结果')} · ${escapeHtml(formatTime(m.createdAt))}</p>
        ${buildTraceContentHtml(m)}
        ${m.protocol?.length ? '<details><summary>调试详情</summary><pre>'+escapeHtml(m.protocol.join('\n'))+'</pre></details>' : ''}
        <p class="workbench-record-text">${escapeHtml(m.content || '等待可展示的输出')}</p></section>`).join('') ||
      '<p>该成员在当前房间还没有可查看的活动。</p>';
    if (html === body.dataset.html) return;
    const scroll = body.scrollTop;
    const opened = [...body.querySelectorAll('details')].map((el) => el.open);
    body.innerHTML = html;
    body.querySelectorAll('details').forEach((el, i) => { el.open = Boolean(opened[i]); });
    body.dataset.html = html;
    body.scrollTop = scroll;
  };
  display();
  const timer = setInterval(display, 1200);
  dialog.addEventListener('close', () => { clearInterval(timer); dialog.remove(); });
  document.body.append(dialog);
  dialog.showModal();
}
const renderWorkbench = createWorkbench(AGENT_META, openWorkTrace);

function syncProgressSoon() {
  if (store.progressFrame != null) return;
  store.progressFrame = requestAnimationFrame(() => {
    store.progressFrame = null;
    renderFloatingStatusAndRailProgress();
  });
}

function renderFloatingStatusAndRailProgress() {
  const room = getCurrentRoom();
  if (!room) return;
  const isArena = room.mode.startsWith('arena-');
  renderWorkbench(room, store.state?.charter, store.daemons, store.streamConnected);
  if (!isArena) {
    const busy = room.phase !== 'idle' || room.messages.some((message) => message.streaming);
    $('floatingLiveDock').hidden = true;
    $('floatingIdleBar').hidden = true;
    $('railProgressCard').hidden = true;
    $('btnContinueBanter').hidden = busy || !room.messages.length;
    $('btnSteerChat').hidden = !busy || !activeMembers(room).includes('codex');
    if ((busy || room.lastRun) && !store.timerHandle) {
      store.timerHandle = setInterval(() => {
        if (!document.hidden) syncProgressSoon();
      }, 1000);
    } else if (!busy && !room.lastRun && store.timerHandle) {
      clearInterval(store.timerHandle);
      store.timerHandle = null;
    }
    return;
  }
  $('railProgressCard').hidden = false;
  const workers = getActiveWorkersSnapshot(room);
  const busy = Boolean((room.phase && room.phase !== 'idle') || workers.length > 0);
  $('btnSteerChat').hidden = !busy || room.mode !== 'collab';
  const hasMsgs = (room.messages || []).length > 0;

  // 1. 悬浮半透明多搭档闪烁状态舱
  $('floatingLiveDock').hidden = !busy;
  $('floatingIdleBar').hidden = busy || !hasMsgs;
  $('btnQuickStartBuild').hidden = busy || !hasMsgs || isArena;
  $('btnContinueBanter').hidden = busy || !hasMsgs || isArena;

  if (busy) {
    const prog = room.progress || {
      stepIndex: 1,
      totalSteps: 1,
      steps: ['协同处理'],
      headline: '正在处理中...',
      startedAt: Date.now()
    };

    let dockHtml = '';
    if (workers.length > 0) {
      dockHtml = workers
        .map((w) => {
          const meta = AGENT_META[w.agentId];
          const stepTag = w.stepCount > 0 ? ` · ${w.stepCount}步` : '';
          return `<div class="floating-agent-chip" data-focus-msg="${escapeHtml(w.msgId || '')}" title="${escapeHtml(
            `${meta.cnName}：${w.action}`
          )}">
            <span class="chip-dot" style="background:${meta.color}"></span>
            ${meta.avatar ? `<img class="mini-avatar" src="${meta.avatar}" alt="" />` : ''}
            <span class="chip-text shimmer-text">${escapeHtml(meta.shortName)} ${escapeHtml(w.action)}</span>
            <span class="chip-sec">${w.elapsedSec}s${stepTag}</span>
          </div>`;
        })
        .join('');
    } else {
      dockHtml = `<div class="floating-agent-chip">
        <span class="chip-dot" style="background:var(--agy)"></span>
        <span class="chip-text shimmer-text">${escapeHtml(prog.headline || '正在协同调度...')}</span>
      </div>`;
    }

    const dockContainer = $('floatingDockAgents');
    if (dockContainer.dataset.lastHtml !== dockHtml) {
      dockContainer.dataset.lastHtml = dockHtml;
      dockContainer.innerHTML = dockHtml;
      dockContainer.querySelectorAll('[data-focus-msg]').forEach((chip) => {
        chip.addEventListener('click', () => {
          const mid = chip.dataset.focusMsg;
          const rec = mid ? domFeed.nodes.get(mid) : null;
          if (rec?.root) {
            rec.root.scrollIntoView({ behavior: 'smooth', block: 'center' });
            if (rec.traceDrawerEl) {
              rec.userToggledTrace = true;
              rec.traceDrawerEl.open = true;
            }
          }
        });
      });
    }

    const stepsRowHtml = (prog.steps || [])
      .map((s, idx) => {
        const n = idx + 1;
        const cls = n < prog.stepIndex ? 'done' : n === prog.stepIndex ? 'current' : '';
        return `<span class="step-chip ${cls}">${n}. ${escapeHtml(s)}</span>`;
      })
      .join('');
    const stepsRowEl = $('progressStepsRow');
    if (stepsRowEl.dataset.lastHtml !== stepsRowHtml) {
      stepsRowEl.dataset.lastHtml = stepsRowHtml;
      stepsRowEl.innerHTML = stepsRowHtml;
    }

    const totalSec = Math.max(0, Math.floor((Date.now() - (prog.startedAt || Date.now())) / 1000));
    const totalSecStr = `${totalSec}s`;
    if ($('progressTimer').textContent !== totalSecStr) {
      $('progressTimer').textContent = totalSecStr;
    }
  }

  // 2. 右侧栏「任务进度」实时追踪卡（仿反重力侧边任务卡）
  const totalTools =
    (room.telemetry || []).length ||
    (room.messages || []).reduce((acc, m) => acc + normalizeMessageSteps(m).length, 0);
  const toolsJumpText = `工具调用 ${totalTools} ›`;
  if ($('btnJumpActivity').textContent !== toolsJumpText) {
    $('btnJumpActivity').textContent = toolsJumpText;
  }
  $('railProgressCard').classList.toggle('is-busy', busy);

  let railBodyHtml = '';
  if (busy) {
    if (workers.length > 0) {
      railBodyHtml = workers
        .map((w) => {
          const meta = AGENT_META[w.agentId];
          return `<div class="rail-working-item">
            <div class="rail-orb-ring" style="border-color:${meta.color}">
              ${meta.avatar ? `<img src="${meta.avatar}" alt="" />` : ''}
            </div>
            <div class="rail-working-info">
              <div class="rail-working-title shimmer-text">${escapeHtml(meta.shortName)} 正在工作 (${w.elapsedSec}s)</div>
              <div class="rail-working-sub">${escapeHtml(w.action)}</div>
            </div>
          </div>`;
        })
        .join('');
    } else {
      const headline = room.progress?.headline || '正在协同思考...';
      const sec = Math.max(0, Math.floor((Date.now() - (room.progress?.startedAt || Date.now())) / 1000));
      railBodyHtml = `<div class="rail-working-item">
        <div class="rail-orb-ring"></div>
        <div class="rail-working-info">
          <div class="rail-working-title shimmer-text">正在思考 (${sec}s)</div>
          <div class="rail-working-sub">${escapeHtml(headline)}</div>
        </div>
      </div>`;
    }
  } else {
    railBodyHtml = `<div class="rail-idle-line">
      <span class="idle-dot"></span>
      <span>${hasMsgs ? '上轮已结束 · 三位搭档待命中' : '三位搭档均已就绪待命'}</span>
    </div>`;
  }

  const railBodyEl = $('railProgressBody');
  if (railBodyEl.dataset.lastHtml !== railBodyHtml) {
    railBodyEl.dataset.lastHtml = railBodyHtml;
    railBodyEl.innerHTML = railBodyHtml;
  }

  // 3. 同步刷新正在流式输出的气泡计时器
  for (const m of room.messages || []) {
    if (m.streaming) {
      const rec = domFeed.nodes.get(m.id);
      if (rec) syncTraceDrawer(rec, m);
    }
  }

  if (busy) {
    if (!store.timerHandle) {
      store.timerHandle = setInterval(() => renderFloatingStatusAndRailProgress(), 1000);
    }
  } else if (store.timerHandle) {
    clearInterval(store.timerHandle);
    store.timerHandle = null;
  }
}

function renderHeaderAndProgress() {
  const room = getCurrentRoom();
  if (!room) return;
  const isArena = room.mode.startsWith('arena-');

  $('roomTitle').textContent = room.name;
  $('roomModeTag').textContent =
    room.mode === 'arena-ctf' ? '红蓝代码攻防' : room.mode === 'arena-bot' ? '策略脚本擂台' : '三方群聊协作';
  $('roomWsPath').textContent = room.workspaceDir;
  $('roomWsPath').title = room.workspaceDir;

  $('collabTopControls').hidden = isArena;
  $('btnChangeWs').hidden = isArena;
  const locked = Boolean(room.progress?.active || room.messageQueue?.length || room.phase !== 'idle');
  $('btnChangeWs').disabled = locked;
  $('btnChangeWs').title = locked ? '本轮结束后可更换工作区' : '更换工作区';
  $('dispatchSelectorWrap').hidden = isArena;
  $('dispatchSep').hidden = isArena;

  if (!isArena) {
    $('roomModeTag').textContent = ['待选成员','单人执行','双人协作','三人协作'][activeMembers(room).length];
  }

  syncMembers(room);
  $('kanbanPanel').hidden = isArena;
  $('arenaPanel').hidden = !isArena;

  renderFloatingStatusAndRailProgress();
}

/* ---------------- 右侧多标签工作台渲染 ---------------- */
function switchRightTab(tab) {
  store.currentRightTab = tab;
  document.querySelectorAll('.rtab').forEach((b) => b.classList.toggle('active', b.dataset.rtab === tab));
  document.querySelectorAll('.rtab-pane').forEach((p) => p.classList.toggle('active', p.id === `rtab-${tab}`));

  if (tab === 'files') loadWorkspaceFiles();
  else if (tab === 'changes') loadWorkspaceChanges();
  else if (tab === 'activity') renderActivityTab();
}

async function loadWorkspaceFiles(sub = store.fileTreeSub) {
  const room = getCurrentRoom();
  if (!room) return;
  store.fileTreeSub = sub;
  $('fileTreeBreadcrumb').textContent = sub ? `目录 / ${sub}` : '工作区根目录';
  $('btnFileUp').hidden = !sub;

  try {
    const r = await api(`/api/workspace/files?roomId=${encodeURIComponent(room.id)}&sub=${encodeURIComponent(sub)}`);
    $('fileTreeList').innerHTML = r.entries.length
      ? r.entries
          .map(
            (e) => `<div class="file-row" data-fpath="${escapeHtml(e.relPath)}" data-isdir="${e.isDir ? '1' : '0'}">
              <span class="file-row-name">${e.isDir ? '📁' : '📄'} ${escapeHtml(e.name)}</span>
              <span class="file-row-size">${e.isDir ? '目录' : `${(e.size / 1024).toFixed(1)}K`}</span>
            </div>`
          )
          .join('')
      : '<div class="empty-state">当前目录暂无文件</div>';

    $('fileTreeList').querySelectorAll('.file-row').forEach((row) => {
      row.addEventListener('click', async () => {
        if (row.dataset.isdir === '1') {
          loadWorkspaceFiles(row.dataset.fpath);
        } else {
          try {
            const f = await api(
              `/api/workspace/read?roomId=${encodeURIComponent(room.id)}&path=${encodeURIComponent(row.dataset.fpath)}`
            );
            $('filePreviewName').textContent = f.relPath;
            $('filePreviewCode').textContent = f.content;
            $('filePreviewBox').hidden = false;
          } catch (err) {
            showToast(err.message);
          }
        }
      });
    });
  } catch (err) {
    $('fileTreeList').innerHTML =
      err.status === 404
        ? '<div class="empty-state">你正在跑测试，后台未强制重启；等测完下次重开软件时，实时文件树与代码预览会自动激活！</div>'
        : `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

async function loadWorkspaceChanges() {
  const room = getCurrentRoom();
  if (!room) return;
  try {
    const r = await api(`/api/workspace/changes?roomId=${encodeURIComponent(room.id)}`);
    let html = '';
    if (r.isGit && r.gitStatus) {
      html += `<div class="item-card"><strong>Git 改动清单</strong><pre class="clean-pre">${escapeHtml(
        r.gitStatus
      )}</pre></div>`;
    }
    if (r.recentFiles?.length) {
      html += `<div class="item-card"><strong>最近写入的文件</strong>${r.recentFiles
        .map(
          (f) =>
            `<div style="display:flex;justify-content:space-between;font-size:12px;"><span>${escapeHtml(
              f.relPath
            )}</span><span style="color:var(--ink-3)">${formatTime(f.mtimeMs)}</span></div>`
        )
        .join('')}</div>`;
    }
    $('changesList').innerHTML = html || '<div class="empty-state">当前工作目录暂无文件改动</div>';
  } catch (err) {
    $('changesList').innerHTML =
      err.status === 404
        ? '<div class="empty-state">你正在跑测试，后台未重启；测完下次重开应用即可启用实时改动追踪！</div>'
        : `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

function renderActivityTab() {
  const room = getCurrentRoom();
  const filter = $('selectActivityFilter').value || 'all';
  const items = (room?.telemetry || []).filter((it) => filter === 'all' || it.agentId === filter);
  $('activityList').innerHTML = items.length
    ? items
        .slice(-40)
        .reverse()
        .map(
          (it) => `<div class="activity-item">
            <div style="display:flex;justify-content:space-between;margin-bottom:2px;">
              <strong style="color:${AGENT_META[it.agentId]?.color || 'var(--ink)'}">${escapeHtml(
            AGENT_META[it.agentId]?.cnName || it.agentId
          )} · ${escapeHtml(it.eventType)}</strong>
              <span style="font-size:11px;color:var(--ink-3)">${formatTime(it.createdAt)}</span>
            </div>
            <div style="color:var(--ink-2);word-break:break-all;">${escapeHtml(it.summary)}</div>
          </div>`
        )
        .join('')
    : '<div class="empty-state">成员在思考或调用读写/终端工具时，动作记录会实时汇集在这里。</div>';
}

function renderRightRail() {
  const room = getCurrentRoom();
  const charter = store.state?.charter;
  const runtime = store.state?.agentRuntime || {};
  if (!room || !charter) return;

  const seats = room.mode === 'collab' ? activeMembers(room) : ['agy', 'codex', 'dsh'];
  const assigned = room.pinnedCommanderId || room.commanderId;
  const cmdId = seats.includes(assigned) ? assigned : null;
  $('commanderBanner').textContent = cmdId
    ? `总指挥：${AGENT_META[cmdId]?.cnName || cmdId}`
    : room.mode.startsWith('arena-')
    ? '沙盒自动裁判'
    : '总指挥：自由推举';

  $('agentSeatsList').classList.toggle('compact-seats', room.mode === 'collab');
  $('agentSeatsList').innerHTML = seats
    .map((id) => {
      const a = charter.agents[id];
      const meta = AGENT_META[id];
      const rt = runtime[id] || { status: 'idle' };
      const isCmd = cmdId === id && !room.mode.startsWith('arena-');
      const busy = rt.status === 'working' || rt.status === 'thinking';
      const statusStr =
        a.enabled === false ? '已在设置中关闭' : busy ? rt.currentAction || '正在打字...' : '常驻待命';

      return `<div class="member-card ${isCmd ? 'is-leader' : ''}">
        <div class="member-top">
          <span class="member-name" style="color:${meta.color};display:inline-flex;align-items:center;gap:6px;">
            ${meta.avatar ? `<img class="seat-avatar" src="${meta.avatar}" alt="" />` : ''}
            <span>${escapeHtml(meta.cnName)} ${isCmd ? '· 总指挥' : ''}</span>
          </span>
          <span class="level-pill">${escapeHtml(LEVEL_NAMES[a.maxDifficulty] || a.maxDifficulty)}</span>
        </div>
        <div class="member-model-row">
          <button type="button" class="member-model-btn" data-rail-model="${id}" title="点击切换模型">${escapeHtml(
        getAgentCurrentModelLabel(id)
      )} ▾</button>
        </div>
        <div class="member-activity ${busy ? 'busy' : ''}" id="seat-status-${id}">${escapeHtml(statusStr)}</div>
      </div>`;
    })
    .join('');

  $('agentSeatsList').querySelectorAll('[data-rail-model]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openModelPopover(btn.dataset.railModel, btn);
    });
  });

  if (!room.mode.startsWith('arena-')) {
    const runId = room.progress?.runId || room.lastRun?.runId;
    const tasks = (room.tasks || []).filter((task) => !runId || task.runId === runId);
    $('taskCountLabel').textContent = tasks.length ? `${tasks.length} 项` : '暂无任务';
    const statusCn = { pending: '待执行', in_progress: '执行中...', review: '待抓漏', done: '有验证回执', failed: '执行受阻', unknown: '待核实', paused: '已暂停', revise: '需要修改' };
    $('kanbanList').innerHTML = tasks.length
      ? tasks
          .map(
            (t) => `<div class="task-item ${t.status === 'in_progress' ? 'active' : ''}">
              <div class="task-item-head">
                <span>${escapeHtml(t.id)} · ${escapeHtml(t.title)}${t.issues?.some(i=>!i.resolution) ? '<span class="issue-count">'+t.issues.filter(i=>!i.resolution).length+' 项待核实</span>' : ''}</span>
                <span class="level-pill">${escapeHtml(t.difficulty)}级</span>
              </div>
              <div class="task-item-desc">${escapeHtml(t.description)}</div>
              <div class="task-item-foot">
                <span>执行：<strong>${escapeHtml(AGENT_META[t.assignee]?.cnName || t.assignee)}</strong></span>
                <span>${statusCn[t.status] || '处理中'}</span>
              </div>
              ${t.changedFiles?.length && !t.snapshotExpired ? `<button type="button" class="outline-btn" data-task-changes="${escapeHtml(t.id)}">审查本轮文件</button>` : ''}
              ${t.candidateDirectory ? `<div class="task-wait" title="${escapeHtml(t.candidateDirectory)}">${t.cleanupPending ? '已合入，临时副本仍被占用' : '候选文件已保留'} · ${escapeHtml(t.candidateDirectory)}</div>` : ''}
              ${t.waitReason ? `<div class="task-wait">${escapeHtml(t.waitReason)}</div>` : ''}
              ${t.verification ? `<details class="task-verification"><summary>验证回执</summary><pre>${escapeHtml(t.verification.command + '\n' + (t.verification.output || ''))}</pre></details>` : ''}
              ${t.exclusive && (t.effectUnknown || t.status === 'unknown') && !t.operatorChecked ? `<button type="button" class="outline-btn" data-confirm-external="${escapeHtml(t.id)}">我已核实外部状态</button>` : ''}
              ${t.resultSummary && t.resultSummary!==t.waitReason ? `<div class="task-item-desc">${escapeHtml(t.resultSummary)}</div>` : ''}
              ${['unknown', 'failed', 'paused', 'revise'].includes(t.status) ? `<button type="button" class="outline-btn" data-verify-task="${escapeHtml(t.id)}">核实进度</button>` : ''}
              ${t.downgradedNote ? `<div class="guard-tip">${escapeHtml(t.downgradedNote)}</div>` : ''}
            </div>`
          )
          .join('')
      : '<div class="empty-state">执行任务时在这里查看认领人、进度和回执。</div>';
  } else {
    const arena = room.arena || {};
    $('arenaRoundLabel').textContent =
      arena.status === 'playing'
        ? `第 ${arena.round}/${arena.maxRounds} 回合`
        : arena.status === 'finished'
        ? '已完赛'
        : arena.status === 'negotiating'
        ? '赛前定规中'
        : '等待开局';

    $('btnNextArenaRound').disabled =
      !arena.matchId || arena.status === 'finished' || (room.phase && room.phase !== 'idle');

    const scores = arena.scores || { agy: 0, codex: 0, dsh: 0 };
    const maxVal = Math.max(100, scores.agy || 0, scores.codex || 0, scores.dsh || 0);

    $('scoreboardBars').innerHTML = ['agy', 'codex', 'dsh']
      .map((id) => {
        const val = scores[id] || 0;
        const pct = Math.min(100, Math.round((val / maxVal) * 100));
        let roleCn = '';
        if (room.mode === 'arena-ctf' && arena.roles) {
          if (arena.roles.red === id) roleCn = '（红方）';
          else if (arena.roles.blue === id) roleCn = '（蓝方）';
          else if (arena.roles.scout === id) roleCn = '（紫方）';
        }
        return `<div class="score-item">
          <div class="score-line">
            <span style="color:${AGENT_META[id].color}">${escapeHtml(AGENT_META[id].cnName)}${roleCn}</span>
            <span>${val} 分</span>
          </div>
          <div class="score-bar-bg">
            <div class="score-bar-fill" style="width:${pct}%;background:${AGENT_META[id].color}"></div>
          </div>
        </div>`;
      })
      .join('');

    $('arenaRulesSummary').textContent =
      arena.rulesSummary || '点击「开启新攻防」，三方将在隔离沙盒内商定计分细则并自动对决。';

    const hist = arena.history || [];
    $('arenaHistoryList').innerHTML = hist.length
      ? hist
          .slice()
          .reverse()
          .map((h) => `<div class="item-card" style="font-size:12px;"><strong>第 ${h.round} 回合：</strong>${escapeHtml(h.summary)}</div>`)
          .join('')
      : '<div class="empty-state">开局后展示每回合战报</div>';
  }

  if (store.currentRightTab === 'activity') renderActivityTab();
}

/* ---------------- 共享技能仓 & 完整设置中心渲染 ---------------- */
function mcpDetails(item) {
  if (!item.mcp?.length) return '';
  if (!item.mcpActive || item.enabled === false) return '<p class="muted-p">已登记 MCP，当前未启用</p>';
  const labels = { codex: 'Codex', agy: '反重力', dsh: 'DeepSeek' };
  return item.mcp.map(server => {
    const spec = store.mcpDiscovery?.find(entry => entry.name === server.name);
    const detail = !spec ? '等待检测' : spec.error || ('已发现 ' + spec.tools.length + ' 个工具');
    const statuses = server.agents.map(agent => {
      const call = spec?.agents?.[agent]?.lastCall;
      return labels[agent] + ' · ' + (call ? (call.status === 'done' ? '调用成功' : '上次调用失败') +
        (call.durationMs != null ? ' ' + (call.durationMs / 1000).toFixed(1) + ' 秒' : '') : '待原生调用');
    });
    return '<div class="arsenal-service"><strong>' + escapeHtml(server.name) + '</strong> · ' + escapeHtml(detail) +
      '<div>' + escapeHtml(statuses.join('　')) + '</div>' +
      (spec?.tools?.length ? '<small>' + escapeHtml(spec.tools.join('、')) + '</small>' : '') + '</div>';
  }).join('');
}

function nativeSkillDetails(item) {
  if (!item.syncNative) return '';
  const names = { codex: 'Codex', agy: '反重力', dsh: 'DeepSeek' };
  const labels = { synced: '已同步', identical: '已有相同版本', conflict: '保留同名版本', missing: '缺少副本' };
  const clients = Object.entries(item.nativeClients || {});
  return '<div class="arsenal-seats">' + clients.map(([agent, data]) =>
    '<span data-state="' + escapeHtml(data.status) + '" title="' +
    escapeHtml((data.entries || []).map(entry => entry.slug + ' · ' + (labels[entry.status] || entry.status)).join('\n')) +
    '">' + escapeHtml(names[agent] + ' · ' + (labels[data.status] || data.status)) + '</span>').join('') + '</div>';
}

function renderArsenalView() {
  const arsenal = store.arsenal || [];
  const query = $('arsenalSearch').value.trim().toLowerCase();
  const registered = new Set(arsenal.flatMap(item => (item.mcp || []).map(server => server.name)));
  $('arsenalAutoServices').innerHTML = (store.mcpDiscovery || []).filter(spec => !registered.has(spec.name)).map(spec =>
    '<div class="arsenal-service"><strong>' + escapeHtml(spec.name) + '</strong> · 项目自动接入<div>' +
    escapeHtml(spec.error || spec.tools.join('、') || '无工具') + '</div></div>').join('');

  const list = arsenal.filter(item => !query || [item.name, item.description, ...item.skills?.map(skill => skill.name) || [],
    ...item.mcp?.map(server => server.name) || []].join(' ').toLowerCase().includes(query));
  $('arsenalCountPill').textContent = String(arsenal.filter(item => item.enabled !== false).length);

  $('sharedArsenalList').innerHTML = list.length
    ? list
        .map(
          (item) => `<div class="item-card">
            <div class="arsenal-item-head">
              <strong>${escapeHtml(item.name)}</strong>
              <span class="level-pill">${item.kind === 'plugin' ? '共享插件' : '共享技能'} · ${
            item.enabled === false ? '已停用' : item.syncNative ? '已配置目录同步' : '会话内共享'
          }</span>
            </div>
            <div style="font-size:12.5px;color:var(--ink-2)">${escapeHtml(item.description)}</div>
            ${nativeSkillDetails(item)}
            ${mcpDetails(item)}
            ${item.skills?.length > 1 ? '<small>' + escapeHtml([...new Set(item.skills.map(skill => skill.name))].join('、')) + '</small>' : ''}
            ${[...item.syncNotes || [], ...item.importNotes || []].map(note => '<small class="arsenal-note">' + escapeHtml(note) + '</small>').join('')}
            <div class="arsenal-item-footer">
              <span>${escapeHtml(item.source || '平台共享')}</span>
              <div class="arsenal-item-buttons">
                ${item.kind === 'plugin' ? '<button class="link-btn" data-act="mcp" data-slug="' + escapeHtml(item.slug) + '">原生 MCP…</button>' : ''}
                ${item.syncNative ? '<button class="link-btn" data-act="sync" data-next="1" data-slug="' + escapeHtml(item.slug) + '">重新同步</button>' : ''}
                <button class="link-btn" data-act="sync" data-slug="${escapeHtml(item.slug)}" data-next="${
            item.syncNative ? '0' : '1'
          }">${item.syncNative ? '取消挂载' : '挂载到三方目录'}</button>
                <button class="link-btn" data-act="toggle" data-slug="${escapeHtml(item.slug)}" data-next="${
            item.enabled === false ? '1' : '0'
          }">${item.enabled === false ? '启用' : '停用'}</button>
                <button class="link-btn" style="color:var(--danger)" data-act="remove" data-slug="${escapeHtml(
                  item.slug
                )}">移除</button>
              </div>
            </div>
          </div>`
        )
        .join('')
    : '<div class="empty-state">暂无共享技能</div>';

  $('sharedArsenalList').querySelectorAll('button[data-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const { slug, act, next } = btn.dataset;
      try {
        if (act === 'mcp') {
          const item = store.arsenal.find(entry => entry.slug === slug);
          $('arsenalMcpDialog').dataset.slug = slug;
          $('arsenalMcpTitle').textContent = item.name + ' · 原生 MCP';
          $('arsenalMcpConfigs').value = JSON.stringify(item.mcp?.length ? item.mcp : [
            { name: '', command: '', args: [], agents: ['codex', 'agy', 'dsh'] }
          ], null, 2);
          $('arsenalMcpActive').checked = item.mcpActive === true;
          $('arsenalMcpError').textContent = '';
          $('arsenalMcpDialog').showModal();
          return;
        }
        if (act === 'toggle') {
          const r = await api(`/api/arsenal/${encodeURIComponent(slug)}/toggle`, 'POST', { enabled: next === '1' });
          store.arsenal = r.arsenal;
        } else if (act === 'sync') {
          const r = await api(`/api/arsenal/${encodeURIComponent(slug)}/sync`, 'POST', { syncNative: next === '1' });
          store.arsenal = r.arsenal;
          if (r.inventory) store.inventory = r.inventory;
          showToast(next === '1' ? '已同步写入三方本地技能目录！' : '已取消挂载');
        } else if (act === 'remove') {
          const r = await api(`/api/arsenal/${encodeURIComponent(slug)}`, 'DELETE');
          store.arsenal = r.arsenal;
          if (r.inventory) store.inventory = r.inventory;
        }
        renderArsenalView();
      } catch (e) {
        showToast(e.message);
      }
    });
  });

  const chips = [];
  for (const id of ['agy', 'codex', 'dsh']) {
    for (const s of store.inventory?.[id]?.skills || []) {
      const matching = arsenal.find(item => item.name.toLowerCase() === s.name.toLowerCase() ||
        item.skills?.some(skill => skill.name.toLowerCase() === s.name.toLowerCase()));
      const shared = Boolean(matching);
      chips.push(`<div class="skill-chip" title="${escapeHtml(s.description || s.name)}">
        <strong style="color:${AGENT_META[id].color}">${escapeHtml(AGENT_META[id].cnName)}</strong>
        <span>${escapeHtml(s.name)}</span>
        ${
          shared
            ? '<span style="font-size:11px;">' + (matching.nativeClients?.[id]?.status === 'conflict' ? '同名版本有差异' : '仓内有同名技能') + '</span>'
            : `<button data-share-skill="${escapeHtml(s.name)}" data-from="${id}">共享给三方</button>`
        }
      </div>`);
    }
  }
  $('discoveredNativeSkills').innerHTML = chips.length ? chips.join('') : '<div class="empty-state">未发现额外技能</div>';

  $('discoveredNativeSkills').querySelectorAll('button[data-share-skill]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const r = await api('/api/arsenal/share-existing', 'POST', {
          skillName: btn.dataset.shareSkill,
          fromAgent: btn.dataset.from,
          syncNative: true
        });
        store.arsenal = r.arsenal;
        store.inventory = r.inventory;
        renderArsenalView();
        showToast('共享项已导入，三端同步状态见详情');
      } catch (e) {
        showToast(e.message);
        btn.disabled = false;
      }
    });
  });
}

function renderSettingsView() {
  const charter = store.state?.charter;
  if (!charter) return;

  // Models tab
  $('settingsModelsGrid').innerHTML = ['agy', 'codex', 'dsh']
    .map((id) => {
      const meta = AGENT_META[id];
      const d = store.daemons?.[id] || { models: [] };
      return `<div class="setting-card">
        <strong style="color:${meta.color};font-size:15px;">${escapeHtml(meta.cnName)}（${escapeHtml(meta.sub)}）</strong>
        <div style="font-size:12px;color:var(--ink-2)">当前使用：<code>${escapeHtml(
          getAgentCurrentModelLabel(id)
        )}</code></div>
        <div style="font-size:11.5px;color:var(--ink-3)">已探测可用模型数：${(d.models || []).length} 个</div>
        <button type="button" class="outline-btn" data-settings-pick-model="${id}">更换模型 / 思考深度 ▾</button>
      </div>`;
    })
    .join('');

  $('settingsModelsGrid').querySelectorAll('[data-settings-pick-model]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openModelPopover(btn.dataset.settingsPickModel, btn);
    });
  });

  // Charter tab
  $('charterCardsGrid').innerHTML = ['agy', 'codex', 'dsh']
    .map((id) => {
      const a = charter.agents[id];
      const meta = AGENT_META[id];
      return `<div class="setting-card">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="font-size:15px;color:${meta.color}">${escapeHtml(meta.cnName)}（${escapeHtml(meta.sub)}）</strong>
          <label class="inline-check">
            <input type="checkbox" data-charter-enabled="${id}" ${a.enabled !== false ? 'checked' : ''} />
            <span>启用</span>
          </label>
        </div>
        <label class="field-group">
          <span>能力难度上限</span>
          <select data-charter-diff="${id}">
            <option value="S" ${a.maxDifficulty === 'S' ? 'selected' : ''}>S级 · 统帅主攻</option>
            <option value="A" ${a.maxDifficulty === 'A' ? 'selected' : ''}>A级 · 主力攻坚</option>
            <option value="B" ${a.maxDifficulty === 'B' ? 'selected' : ''}>B级 · 稳妥辅助</option>
            <option value="C" ${a.maxDifficulty === 'C' ? 'selected' : ''}>C级 · 轻量配合</option>
          </select>
        </label>
        <label class="field-group">
          <span>擅长方向</span>
          <input type="text" data-charter-strengths="${id}" value="${escapeHtml(a.strengths.join('，'))}" />
        </label>
        <label class="field-group">
          <span>能力自知与群聊守则</span>
          <textarea rows="4" data-charter-rule="${id}">${escapeHtml(a.selfAwarenessRule)}</textarea>
        </label>
        <button class="solid-btn" data-save-charter="${id}">保存设定</button>
      </div>`;
    })
    .join('');

  $('charterCardsGrid').querySelectorAll('button[data-save-charter]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.saveCharter;
      const enabled = document.querySelector(`[data-charter-enabled="${id}"]`).checked;
      const maxDifficulty = document.querySelector(`[data-charter-diff="${id}"]`).value;
      const strengths = document
        .querySelector(`[data-charter-strengths="${id}"]`)
        .value.split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const selfAwarenessRule = document.querySelector(`[data-charter-rule="${id}"]`).value;

      const r = await api(`/api/charter/${id}`, 'PATCH', { enabled, maxDifficulty, strengths, selfAwarenessRule });
      store.state.charter = r.charter;
      renderComposerModelBar();
      renderRightRail();
      showToast(`已保存 ${AGENT_META[id].cnName} 宪章`);
    });
  });

  // Slash docs tab
  $('slashDocsList').innerHTML = SLASH_COMMANDS.map(
    (c) => `<div class="item-card" style="flex-direction:row;justify-content:space-between;align-items:center;">
      <span class="slash-cmd">${escapeHtml(c.cmd)}</span>
      <span class="slash-desc">${escapeHtml(c.desc)}</span>
    </div>`
  ).join('');

  // Connections tab
  $('connectionsStatusGrid').innerHTML = ['agy', 'codex', 'dsh']
    .map((id) => {
      const d = store.daemons?.[id] || { state: 'connecting', detail: '' };
      const meta = AGENT_META[id];
      return `<div class="setting-card">
        <strong style="color:${meta.color}">${escapeHtml(meta.cnName)}（${escapeHtml(meta.sub)}）</strong>
        <div style="font-size:12px;color:var(--ink-2)">状态：${
          d.state === 'ready' ? '✅ 已常驻连接' : d.state === 'connecting' ? '⏳ 正在预热' : '⚠️ 连接异常'
        }</div>
        <div style="font-size:11.5px;color:var(--ink-3)">${escapeHtml(d.detail || '')}</div>
        <div style="display:flex;gap:7px;">
          <button type="button" class="outline-btn" style="flex:1" data-conn-reconnect="${id}">重连</button>
          <button type="button" class="outline-btn" data-open-login="${id}">官方登录</button>
        </div>
      </div>`;
    })
    .join('');

  $('connectionsStatusGrid').querySelectorAll('[data-conn-reconnect]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.connReconnect;
      showToast(`正在重连 ${AGENT_META[id].cnName}...`);
      const r = await api(`/api/models/${id}/reconnect`, 'POST');
      if (r.daemons) store.daemons = r.daemons;
      renderDaemonStrip();
      renderSettingsView();
    });
  });

  $('connectionsStatusGrid').querySelectorAll('[data-open-login]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (window.nexusDesktop?.openLoginTerminal) {
        const result = await window.nexusDesktop.openLoginTerminal(btn.dataset.openLogin);
        showToast(result?.ok ? '已弹出官方原生登录终端' : result?.error || '请在终端登录');
      }
    });
  });

  $('mcpConfigSnippet').textContent = JSON.stringify(
    {
      mcpServers: {
        'triad-nexus': {
          command: 'node',
          args: [mcpEntry]
        }
      }
    },
    null,
    2
  );
}

/* ---------------- 导出当前对话为 Markdown ---------------- */
function exportCurrentRoomMarkdown() {
  const room = getCurrentRoom();
  if (!room) return;
  const lines = [
    `# ${room.name}`,
    ``,
    `- 工作目录：\`${room.workspaceDir}\``,
    `- 导出时间：${new Date().toLocaleString('zh-CN')}`,
    ``,
    `---`,
    ``
  ];
  for (const m of room.messages || []) {
    const who = m.senderId === 'user' ? '你' : m.senderName || m.senderId;
    const mod = m.modelLabel ? ` (${m.modelLabel})` : '';
    lines.push(`### ${who}${mod} · ${formatTime(m.createdAt)}`, '', m.content || '', '');
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${room.name.replace(/[\\/:*?"<>|]/g, '_')}.md`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast('已导出 Markdown 对话记录！');
}

/* ---------------- 斜杠命令 / 弹出菜单与执行 ---------------- */
function updateSlashMenu() {
  const val = $('chatInput').value;
  const menu = $('slashMenu');
  if (!val.startsWith('/')) {
    menu.hidden = true;
    return;
  }
  const token = val.split(/\s/)[0].toLowerCase();
  const matched = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(token));
  if (!matched.length) {
    menu.hidden = true;
    return;
  }
  menu.innerHTML = matched
    .map(
      (c) => `<button type="button" class="slash-item" data-run-slash="${escapeHtml(c.cmd)}">
        <span class="slash-cmd">${escapeHtml(c.cmd)}</span>
        <span class="slash-desc">${escapeHtml(c.desc)}</span>
      </button>`
    )
    .join('');
  menu.hidden = false;

  menu.querySelectorAll('[data-run-slash]').forEach((btn) => {
    btn.addEventListener('click', () => {
      menu.hidden = true;
      executeSlashCommand(btn.dataset.runSlash);
    });
  });
}

async function executeSlashCommand(rawCmd) {
  const cmd = rawCmd.trim().split(/\s+/)[0].toLowerCase();
  $('chatInput').value = '';
  autoResizeTextarea();

  if (cmd === '/new') {
    await instantCreateNewChat('collab');
  } else if (cmd === '/skills') {
    $('chatInput').value = '聊聊你们各自本机和咱们共享库里哪个技能或插件最好用，互相推荐一下顺便聊聊踩坑心得！';
    sendChatNow('roundtable');
  } else if (cmd === '/review') {
    $('chatInput').value = '请你们一起检查一下当前工作目录里的代码，看看哪里有遗漏的边界问题或潜在 Bug！';
    sendChatNow('roundtable');
  } else if (cmd === '/project') {
    store.dispatchStyle = 'project';
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.style === 'project'));
    $('chatInput').focus();
    showToast('已切换到「竞标写代码」模式，直接输入需求即可');
  } else if (cmd === '/continue') {
    $('btnContinueBanter').click();
  } else if (cmd === '/export') {
    exportCurrentRoomMarkdown();
  } else if (cmd === '/clear') {
    $('btnClearCurrentRoom').click();
  } else if (cmd === '/theme') {
    const order = ['paper', 'slate', 'dark'];
    store.prefs.theme = order[(order.indexOf(store.prefs.theme) + 1) % order.length];
    saveUiPrefs(store.prefs);
    applyUiPrefs();
    showToast(`已切换主题：${store.prefs.theme === 'dark' ? '深邃暗夜' : store.prefs.theme === 'slate' ? '护眼柔灰' : '浅色纸墨'}`);
  } else if (cmd === '/settings') {
    switchView('settings');
  }
}

/* ---------------- 视图切换与通用渲染 ---------------- */
function renderAll() {
  applyUiPrefs();
  renderDaemonStrip();
  renderComposerModelBar();
  renderRooms();
  renderHeaderAndProgress();
  renderRoomMessagesFull();
  renderRightRail();
  renderArsenalView();
  renderSettingsView();
}

function switchView(viewName) {
  store.currentView = viewName;
  document.querySelectorAll('.nav-item').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === viewName);
  });
  $('viewChat').classList.toggle('active', viewName === 'chat');
  $('viewArsenal').classList.toggle('active', viewName === 'arsenal');
  $('viewSettings').classList.toggle('active', viewName === 'settings');
  if (viewName === 'settings') renderSettingsView();
}

function autoResizeTextarea() {
  const inp = $('chatInput');
  inp.style.height = 'auto';
  inp.style.height = `${Math.min(160, Math.max(46, inp.scrollHeight))}px`;
}

async function instantCreateNewChat(mode = 'collab') {
  try {
    const r = await api('/api/rooms', 'POST', { mode });
    store.state.rooms.unshift(r.room);
    store.currentRoomId = r.room.id;
    switchView('chat');
    renderRooms();
    renderHeaderAndProgress();
    renderRoomMessagesFull();
    renderRightRail();
    $('chatInput').focus();
  } catch (e) {
    showToast(e.message);
  }
}

/* ---------------- 图片上传预览 ---------------- */
function renderDraftImages() {
  const strip = $('imageDraftStrip');
  if (!store.draftImages.length) {
    strip.hidden = true;
    strip.innerHTML = '';
    return;
  }
  strip.hidden = false;
  strip.innerHTML = store.draftImages
    .map(
      (img, idx) => `<div class="draft-thumb" title="${escapeHtml(img.name)}">
        <img src="${escapeHtml(img.url)}" alt="" />
        <button type="button" class="draft-thumb-del" data-del-img="${idx}">&#10005;</button>
      </div>`
    )
    .join('');

  strip.querySelectorAll('[data-del-img]').forEach((btn) => {
    btn.addEventListener('click', () => {
      store.draftImages.splice(Number(btn.dataset.delImg), 1);
      renderDraftImages();
    });
  });
}

async function uploadImageFiles(fileList) {
  const files = [...(fileList || [])].filter((f) => f && f.type && f.type.startsWith('image/'));
  if (!files.length) return;
  for (const file of files.slice(0, 6)) {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('图片读取失败'));
      reader.readAsDataURL(file);
    });
    try {
      const r = await api('/api/upload-image', 'POST', { name: file.name || '截图.png', dataUrl });
      if (r.image) {
        store.draftImages.push(r.image);
        renderDraftImages();
      }
    } catch (e) {
      showToast(e.message);
    }
  }
}

async function sendChatNow(overrideStyle = null, delivery = "queue") {
  const room = getCurrentRoom();
  if (!room) return;
  if (memberSaves.has(room.id)) {
    try { await memberSaves.get(room.id); } catch { return; }
    if (getCurrentRoom()?.id !== room.id) return;
  }
  let content = $('chatInput').value.trim();

  // Execute exact slash commands cleanly
  if (content.startsWith('/') && SLASH_COMMANDS.some((c) => c.cmd === content.split(/\s+/)[0].toLowerCase())) {
    $('slashMenu').hidden = true;
    await executeSlashCommand(content);
    return;
  }

  const images = [...store.draftImages];
  if (!content && images.length === 0) return;

  if (store.quotedText) {
    content = `${store.quotedText}\n\n${content}`;
    store.quotedText = '';
    $('quoteBanner').hidden = true;
  }

  if (store.prefs.customUserRule?.trim()) {
    content = `${content}\n（附加偏好：${store.prefs.customUserRule.trim()}）`;
  }

  $('btnSendChat').disabled = true;
  $('slashMenu').hidden = true;
  try {
    $('chatInput').value = '';
    store.draftImages = [];
    renderDraftImages();
    autoResizeTextarea();
    domFeed.stickToBottom = true;
    const sent = await api(`/api/rooms/${encodeURIComponent(room.id)}/chat`, 'POST', {
      content,
      images,
      dispatchStyle: overrideStyle || store.dispatchStyle,
      delivery
    });
    if (sent.steered) showToast('已送达 Codex');
    if (sent.queued) showToast('已排队 · 第 ' + sent.position + ' 条');
  } catch (e) {
    if (getCurrentRoom()?.id === room.id && !$('chatInput').value) {
      $('chatInput').value = content;
      store.draftImages = images;
      renderDraftImages();
      autoResizeTextarea();
    }
    showToast(e.message);
  } finally {
    $('btnSendChat').disabled = false;
  }
}

/* ---------------- 事件总绑定 ---------------- */
async function openTaskChanges(roomId, taskId) {
  const endpoint = `/api/rooms/${encodeURIComponent(roomId)}/task-changes`;
  const result = await api(endpoint + '?taskId=' + encodeURIComponent(taskId));
  const dialog = document.createElement('dialog');
  dialog.className = 'workbench-dialog file-review';
  dialog.style.cssText = 'width:min(820px,94vw);max-height:80vh;overflow:auto;padding:18px';
  dialog.innerHTML = `<div class="page-head"><h2>本轮文件改动</h2><button type="button" class="outline-btn" data-close>关闭</button></div>
    ${result.changes.map((change, index) => `<details class="item-card">
      <summary>${escapeHtml(change.file)}</summary>
      <h3>执行前</h3><pre class="clean-pre">${escapeHtml(change.before ?? '本轮新增文件')}</pre>
      ${change.draft != null ? '<h3>作者初稿</h3><pre class="clean-pre">' + escapeHtml(change.draft) + '</pre>' : ''}
      <h3>最终版本</h3><pre class="clean-pre">${escapeHtml(change.after)}</pre>
      <button type="button" class="outline-btn" data-revert="${index}">撤销此文件的本轮改动</button>
    </details>`).join('')}`;
  for (const [index, change] of result.changes.entries()) {
    const panel = dialog.querySelectorAll('details')[index];
    if (!index) panel.open = true;
    if (!/\.html?$/i.test(change.file)) continue;
    const preview = document.createElement('iframe');
    preview.sandbox = '';
    preview.title = '静态成品预览 · ' + change.file;
    preview.srcdoc = '<meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;; style-src &apos;unsafe-inline&apos;; img-src data:">' + change.after;
    panel.querySelector('summary').after(preview);
  }
  dialog.addEventListener('close', () => dialog.remove());
  dialog.addEventListener('click', async (event) => {
    if (event.target.closest('[data-close]')) dialog.close();
    const button = event.target.closest('[data-revert]');
    if (!button) return;
    const change = result.changes[Number(button.dataset.revert)];
    if (!window.confirm('撤销这一轮对 ' + change.file + ' 的改动？')) return;
    button.disabled = true;
    try {
      await api(endpoint, 'POST', { taskId, file: change.file, afterHash: change.afterHash });
      button.closest('details').remove();
      showToast('已撤销 ' + change.file);
    } catch (error) {
      showToast(error.message);
      button.disabled = false;
    }
  });
  document.body.append(dialog);
  dialog.showModal();
}

function bindEvents() {
  $('btnOpenWorkActivity').addEventListener('click', () => openWorkTrace());
  $('btnWorkQueue').addEventListener('click', () => {
    const room = getCurrentRoom();
    const interrupted = Array.isArray(room?.interruptedQueue)
      ? room.interruptedQueue.filter(q => typeof q?.id === 'string') : [];
    if (!room?.messageQueue?.length && !interrupted.length) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'workbench-dialog';
    dialog.innerHTML = '<div class="workbench-dialog-head"><h2>待处理消息</h2><button type="button" class="workbench-button" data-close>关闭</button></div>' +
      '<div class="workbench-dialog-body">' + (room.messageQueue || []).map((item, position) =>
        '<section class="workbench-record"><strong>' + (position + 1) + '. ' + escapeHtml(item.excerpt || '图片消息') +
        '</strong><p><button type="button" class="workbench-button" data-cancel-queued="' +
        escapeHtml(item.id) + '">撤回这条消息</button></p></section>').join('') + '</div>';
    if (interrupted.length) {
      const container = dialog.querySelector('.workbench-dialog-body');
      const heading = document.createElement('h3');
      heading.textContent = '中断前待发 · 未自动重发';
      container.append(heading);
      for (const item of interrupted) {
        const section = document.createElement('section');
        section.className = 'workbench-record';
        const body = document.createElement('p');
        const complete = typeof item.content === 'string';
        const text = complete ? item.content : typeof item.excerpt === 'string' ? item.excerpt : '';
        body.textContent = text || '图片消息';
        body.style.whiteSpace = 'pre-wrap';
        body.style.overflowWrap = 'anywhere';
        section.append(body);
        const n = Array.isArray(item.images) ? item.images.length : Number.isInteger(item.imageCount) ? item.imageCount : 0;
        const caption = document.createElement('p');
        caption.textContent = [complete ? '' : '旧版仅保留摘要', n ? '原附图 ' + n + ' 张，复制时不含图片' : ''].filter(Boolean).join(' · ');
        if (caption.textContent) section.append(caption);
        if (text) {
          const copy = document.createElement('button');
          copy.type = 'button';
          copy.className = 'workbench-button';
          copy.textContent = complete ? '复制原文' : '复制摘要';
          copy.addEventListener('click', async () => {
            try { await navigator.clipboard.writeText(text); showToast('已复制，未发送'); }
            catch { showToast('请选中上面的文字手动复制'); }
          });
          section.append(copy);
        }
        container.append(section);
      }
    }
    dialog.addEventListener('click', async (event) => {
      if (event.target.closest('[data-close]')) dialog.close();
      const button = event.target.closest('[data-cancel-queued]');
      if (!button) return;
      try {
        await api('/api/rooms/' + encodeURIComponent(room.id) + '/cancel-queued-message', 'POST', { queueId: button.dataset.cancelQueued });
        button.closest('section').remove();
        showToast('已撤回排队消息');
        if (!dialog.querySelector('section')) dialog.close();
      } catch (error) { showToast(error.message); }
    });
    dialog.addEventListener('close', () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !document.querySelector('dialog[open]')) {
      $('workspaceShell').classList.remove('narrow-nav-open', 'narrow-rail-open');
    }
  });
  $('btnPauseCollab').addEventListener('click', async () => {
    const room = getCurrentRoom();
    if (!room) return;
    try {
      await api('/api/rooms/' + encodeURIComponent(room.id) + '/pause-dispatch', 'POST', { paused: !room.progress?.paused });
    } catch (error) { showToast(error.message); }
  });
  $('btnStopCollab').addEventListener('click', async () => {
    const room = getCurrentRoom();
    if (!room) return;
    const button = $('btnStopCollab');
    button.disabled = true;
    try {
      await api('/api/rooms/' + encodeURIComponent(room.id) + '/abort', 'POST');
      showToast('已请求停止，等待执行回执');
    } catch (error) { showToast(error.message); }
    finally { button.disabled = false; }
  });
  $('workbenchHandoffList').addEventListener('click', async event => {
    const candidate=event.target.closest('[data-candidate]');
    if(candidate) {
      const folder=getCurrentRoom()?.tasks.find(t=>t.id===candidate.dataset.candidate)?.candidateDirectory;
      if(!folder) return;
      if(window.nexusDesktop?.openPath) {
        const result=await window.nexusDesktop.openPath(folder);
        if(result?.error) showToast(result.error);
      } else {
        try { await navigator.clipboard.writeText(folder); showToast('已复制候选目录'); }
        catch { showToast(folder); }
      }
      return;
    }
    const retry=event.target.closest('[data-retry-issues]');
    if(retry) {
      const room=getCurrentRoom();
      if(room?.phase!=='idle' || retry.dataset.retryIssues!==room.lastRun?.runId || retry.disabled) return;
      retry.disabled=true;
      try {
        await api('/api/rooms/'+encodeURIComponent(room.id)+'/chat','POST',{
          content:'继续',images:[],dispatchStyle:'project',retryRunId:room.lastRun.runId
        });
      } catch(error) { showToast(error.message); retry.disabled=false; }
      return;
    }
    const button = event.target.closest('[data-task-changes]');
    if (button) openTaskChanges(getCurrentRoom().id, button.dataset.taskChanges).catch(error => showToast(error.message));
  });
  $('kanbanList').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-verify-task]');
    const room = getCurrentRoom();
    const external = event.target.closest('[data-confirm-external]');
    if (external && room) {
      if (!window.confirm('已核对设备或发布状态，可以解除等待？')) return;
      try {
        await api('/api/rooms/' + encodeURIComponent(room.id) + '/confirm-external-status', 'POST', {
          taskId: external.dataset.confirmExternal
        });
        showToast('已记录你核实的状态');
      } catch (error) { showToast(error.message); }
      return;
    }
    const changes = event.target.closest('[data-task-changes]');
    if (changes && room) {
      await openTaskChanges(room.id, changes.dataset.taskChanges).catch((error) => showToast(error.message));
      return;
    }
    if (!button || !room) return;
    button.disabled = true;
    try {
      const result = await api(`/api/rooms/${encodeURIComponent(room.id)}/verify-task`, 'POST', {
        taskId: button.dataset.verifyTask
      });
      showToast(result.queued ? '已排队，当前任务结束后核实' : '已开始核实');
    } catch (error) {
      showToast(error.message);
    } finally {
      button.disabled = false;
    }
  });

  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  // 侧边栏折叠与设置快捷按钮
  $('btnToggleLeftRail').addEventListener('click', () => {
    if (matchMedia('(max-width: 850px)').matches) {
      $('workspaceShell').classList.remove('narrow-rail-open');
      const expanded = $('workspaceShell').classList.toggle('narrow-nav-open');
      $('btnToggleLeftRail').setAttribute('aria-expanded', String(expanded));
      return;
    }
    store.prefs.leftCollapsed = !store.prefs.leftCollapsed;
    saveUiPrefs(store.prefs);
    applyUiPrefs();
  });
  $('btnToggleRightRail').addEventListener('click', () => {
    if (matchMedia('(max-width: 850px)').matches) {
      $('workspaceShell').classList.remove('narrow-nav-open');
      const expanded = $('workspaceShell').classList.toggle('narrow-rail-open');
      $('btnToggleRightRail').setAttribute('aria-expanded', String(expanded));
      return;
    }
    store.prefs.rightCollapsed = !store.prefs.rightCollapsed;
    saveUiPrefs(store.prefs);
    applyUiPrefs();
  });
  $('btnOpenSettingsTop').addEventListener('click', () => {
    switchView(store.currentView === 'settings' ? 'chat' : 'settings');
  });

  // 右侧 5 标签切换
  document.querySelectorAll('.rtab').forEach((btn) => {
    btn.addEventListener('click', () => switchRightTab(btn.dataset.rtab));
  });

  // 设置中心 5 标签切换
  document.querySelectorAll('.snav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      store.currentSettingsTab = btn.dataset.stab;
      document.querySelectorAll('.snav-btn').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.stab-pane').forEach((p) => p.classList.toggle('active', p.id === `stab-${btn.dataset.stab}`));
    });
  });

  // 外观、字号、发送快捷键实时切换
  document.querySelectorAll('[data-theme-val]').forEach((btn) => {
    btn.addEventListener('click', () => {
      store.prefs.theme = btn.dataset.themeVal;
      saveUiPrefs(store.prefs);
      applyUiPrefs();
    });
  });
  document.querySelectorAll('[data-font-val]').forEach((btn) => {
    btn.addEventListener('click', () => {
      store.prefs.fontSize = btn.dataset.fontVal;
      saveUiPrefs(store.prefs);
      applyUiPrefs();
    });
  });
  document.querySelectorAll('[data-sendkey]').forEach((btn) => {
    btn.addEventListener('click', () => {
      store.prefs.sendKey = btn.dataset.sendkey;
      saveUiPrefs(store.prefs);
      applyUiPrefs();
      showToast('发送快捷键习惯已更新');
    });
  });

  $('btnHotReloadUi').addEventListener('click', () => window.location.reload());
  $('btnSaveCustomRule').addEventListener('click', () => {
    store.prefs.customUserRule = $('inputCustomUserRule').value.trim();
    saveUiPrefs(store.prefs);
    showToast('个人偏好规则已保存');
  });
  $('btnCopyMcpJson').addEventListener('click', () => {
    navigator.clipboard?.writeText($('mcpConfigSnippet').textContent || '');
    showToast('已复制 MCP 配置 JSON');
  });

  // 左侧搜索框
  $('inputRoomSearch').addEventListener('input', (e) => {
    store.roomSearch = e.target.value;
    renderRooms();
  });

  // 右侧文件树、改动、终端、动态事件
  $('btnRefreshFiles').addEventListener('click', () => loadWorkspaceFiles(store.fileTreeSub));
  $('btnFileUp').addEventListener('click', () => {
    const parts = store.fileTreeSub.split('/').filter(Boolean);
    parts.pop();
    loadWorkspaceFiles(parts.join('/'));
  });
  $('btnCloseFilePreview').addEventListener('click', () => ($('filePreviewBox').hidden = true));
  $('btnRefreshChanges').addEventListener('click', () => loadWorkspaceChanges());
  $('selectActivityFilter').addEventListener('change', () => renderActivityTab());
  $('btnClearTerm').addEventListener('click', () => ($('termOutput').textContent = '终端已清屏。'));

  const runTerminalCommand = async () => {
    const room = getCurrentRoom();
    const cmd = $('inputTermCmd').value.trim();
    if (!room || !cmd) return;
    $('inputTermCmd').value = '';
    const out = $('termOutput');
    out.textContent += `\n> ${cmd}\n`;
    out.scrollTop = out.scrollHeight;
    try {
      const r = await api('/api/workspace/exec', 'POST', { roomId: room.id, command: cmd });
      out.textContent += `${r.stdout || ''}${r.stderr ? `\n${r.stderr}` : ''}\n[退出码 ${r.exitCode}]\n`;
    } catch (err) {
      out.textContent +=
        err.status === 404
          ? '提示：你正在跑测试，后台未重启；测完下次重开软件后即可直接使用内置终端！\n'
          : `错误：${err.message}\n`;
    }
    out.scrollTop = out.scrollHeight;
  };
  $('btnRunTermCmd').addEventListener('click', runTerminalCommand);
  $('inputTermCmd').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') runTerminalCommand();
  });

  // 导出与清空对话
  $('btnExportMd').addEventListener('click', exportCurrentRoomMarkdown);
  $('btnSettingsExportMd').addEventListener('click', exportCurrentRoomMarkdown);
  $('btnClearCurrentRoom').addEventListener('click', async () => {
    const room = getCurrentRoom();
    if (!room) return;
    try {
      const r = await api(`/api/rooms/${encodeURIComponent(room.id)}/clear`, 'POST');
      Object.assign(room, r.room);
      renderAll();
      showToast('已清空当前对话记录');
    } catch (err) {
      showToast(err.status === 404 ? '可点左上角「＋ 开启新对话」直接开启干净新会话！' : err.message);
    }
  });

  // 模型弹框关闭
  $('btnClosePopover').addEventListener('click', () => ($('modelPopover').hidden = true));
  document.addEventListener('click', (e) => {
    const pop = $('modelPopover');
    if (!pop.hidden && !pop.contains(e.target)) pop.hidden = true;
    const sm = $('slashMenu');
    if (!sm.hidden && !sm.contains(e.target) && e.target !== $('btnTriggerSlash') && e.target !== $('chatInput')) {
      sm.hidden = true;
    }
  });

  // 全局原生快捷键（Ctrl+N 新对话 / Ctrl+B 左侧栏 / Ctrl+J 右侧栏 / Ctrl+, 设置）
  $('btnInstantNewChat').addEventListener('click', () => instantCreateNewChat('collab'));
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    const k = e.key.toLowerCase();
    if (k === 'n') {
      e.preventDefault();
      instantCreateNewChat('collab');
    } else if (k === 'b') {
      e.preventDefault();
      $('btnToggleLeftRail').click();
    } else if (k === 'j') {
      e.preventDefault();
      $('btnToggleRightRail').click();
    } else if (k === ',') {
      e.preventDefault();
      $('btnOpenSettingsTop').click();
    }
  });

  // 引用条 & 斜杠指令按钮
  $('btnClearQuote').addEventListener('click', () => {
    store.quotedText = '';
    $('quoteBanner').hidden = true;
  });
  $('btnTriggerSlash').addEventListener('click', () => {
    $('chatInput').value = '/';
    updateSlashMenu();
    $('chatInput').focus();
  });

  // 图片灯箱、选择、粘贴、拖拽
  $('imageLightbox').addEventListener('click', () => {
    $('imageLightbox').hidden = true;
    $('lightboxImg').src = '';
  });
  $('btnPickImage').addEventListener('click', () => $('imageFileInput').click());
  $('imageFileInput').addEventListener('change', async (e) => {
    await uploadImageFiles(e.target.files);
    e.target.value = '';
  });
  $('chatInput').addEventListener('paste', async (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imgs = [];
    for (const it of items) {
      if (it.kind === 'file' && it.type.startsWith('image/')) {
        const f = it.getAsFile();
        if (f) imgs.push(f);
      }
    }
    if (imgs.length) {
      e.preventDefault();
      await uploadImageFiles(imgs);
    }
  });

  const dropZone = $('composerDropZone');
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('drag-over');
  });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    if (e.dataTransfer?.files?.length) await uploadImageFiles(e.dataTransfer.files);
  });

  // 欢迎页模式与卡片
  document.querySelectorAll('.w-mode-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const room = getCurrentRoom();
      if (!room) return;
      const r = await api(`/api/rooms/${encodeURIComponent(room.id)}`, 'PATCH', { mode: btn.dataset.setMode });
      Object.assign(room, r.room);
      renderRooms();
      renderHeaderAndProgress();
      renderRoomMessagesFull();
      renderRightRail();
    });
  });

  $('cardStartSkills').addEventListener('click', () => {
    $('chatInput').value = '聊聊你们各自本机和咱们共享库里哪个技能或插件最好用？互相推荐一下，顺便聊聊平时最容易遗漏哪些地方！';
    autoResizeTextarea();
    $('chatInput').focus();
  });
  $('cardStartProject').addEventListener('click', () => {
    $('chatInput').value =
      '帮我在当前工作目录做一个清爽精致的「今日待办与专注计时单页网页」，请按当前参与成员分工，完成后实际验证并说明结果。';
    store.dispatchStyle = 'project';
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.style === 'project'));
    autoResizeTextarea();
    $('chatInput').focus();
  });
  $('cardStartReview').addEventListener('click', () => {
    $('chatInput').value = '请检查一下当前工作目录里的文件，看看有没有遗漏的边界情况或潜在问题！';
    autoResizeTextarea();
    $('chatInput').focus();
  });

  // 滚动跟随
  const feed = $('chatFeed');
  feed.addEventListener('scroll', () => {
    const dist = feed.scrollHeight - feed.scrollTop - feed.clientHeight;
    domFeed.stickToBottom = dist < 90;
    $('btnScrollBottom').hidden = domFeed.stickToBottom;
  });
  $('btnScrollBottom').addEventListener('click', scrollFeedToBottom);

  // 输入与发送
  $('chatInput').addEventListener('input', () => {
    autoResizeTextarea();
    updateSlashMenu();
  });

  $('chatInput').addEventListener('keydown', (e) => {
    if (store.prefs.sendKey === 'enter') {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendChatNow();
      }
    } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      sendChatNow();
    }
  });

  $('btnSendChat').addEventListener('click', () => sendChatNow());
  $('btnSteerChat').addEventListener('click', () => sendChatNow(null, 'now'));
  $('btnQuickStartBuild').addEventListener('click', () => {
    $('chatInput').value = '请按照刚才讨论好的方案，立刻分工并行开始写代码，不要再问了！';
    sendChatNow('project');
  });
  $('btnJumpActivity').addEventListener('click', () => switchRightTab('activity'));
  $('btnContinueBanter').addEventListener('click', async () => {
    const room = getCurrentRoom();
    if (!room) return;
    try {
      await api(`/api/rooms/${encodeURIComponent(room.id)}/continue`, 'POST');
    } catch (e) {
      showToast(e.message);
    }
  });

  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      store.dispatchStyle = btn.dataset.style;
      document.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  document.querySelectorAll('[data-mention]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('chatInput').value += btn.dataset.mention;
      autoResizeTextarea();
      $('chatInput').focus();
    });
  });

  $('btnAbortRun').addEventListener('click', async () => {
    const room = getCurrentRoom();
    if (!room) return;
    await api(`/api/rooms/${encodeURIComponent(room.id)}/abort`, 'POST');
  });

  $('teamOptions').addEventListener('click',()=>{
    const room=getCurrentRoom();
    const dialog=$('roleDialog');
    dialog.dataset.room=room.id;
    dialog.returnValue='';
    for(const option of $('selectLead').options) option.disabled=!!option.value && !activeMembers(room).includes(option.value);
    $('selectLead').value=room.leadId || '';
    $('leadRelay').checked=!!room.allowLeadHandoff;
    $('allMembers').checked=!!room.allMembers;
    $('pageArtwork').checked=room.pageArtwork!==false;
    $('designDuel').checked=room.designDuel===true;
    $('planReview').checked=room.planReview===true;
    $('parallelTests').checked=room.parallelTests===true;
    dialog.showModal();
  });
  $('roleDialog').addEventListener('close',async e=>{
    const room=getCurrentRoom();
    if(e.target.returnValue!=='save' || e.target.dataset.room!==room?.id) return;
    try {
      const response=await api('/api/rooms/'+encodeURIComponent(room.id),'PATCH',{
        leadId:$('selectLead').value || null,allowLeadHandoff:$('leadRelay').checked,allMembers:$('allMembers').checked,
        pageArtwork:$('pageArtwork').checked,designDuel:$('designDuel').checked,planReview:$('planReview').checked,parallelTests:$('parallelTests').checked
      });
      Object.assign(room,response.room);
      syncMembers(room);
    } catch(error) { showToast(error.message); }
  });
  $('selectPinnedCommander').addEventListener('change', async (e) => {
    const room = getCurrentRoom();
    if (!room) return;
    try {
      const r = await api(`/api/rooms/${encodeURIComponent(room.id)}`, 'PATCH', {
        pinnedCommanderId: e.target.value || null
      });
      Object.assign(room, r.room);
      renderRightRail();
    } catch (error) {
      showToast(error.message);
      renderHeaderAndProgress();
    }
  });

  $('chkAutoReview').addEventListener('change', async (e) => {
    const room = getCurrentRoom();
    if (!room) return;
    const r = await api(`/api/rooms/${encodeURIComponent(room.id)}`, 'PATCH', {
      autoPeerReview: e.target.checked
    });
    Object.assign(room, r.room);
  });

  $('btnChangeWs').addEventListener('click', async () => {
    const room = getCurrentRoom();
    if (!room) return;
    let nextPath = null;
    if (window.nexusDesktop?.pickDirectory) {
      const picked = await window.nexusDesktop.pickDirectory(room.workspaceDir);
      if (!picked.canceled) nextPath = picked.path;
    } else {
      nextPath = window.prompt('输入工作文件夹路径：', room.workspaceDir);
    }
    if (!nextPath) return;
    const r = await api(`/api/rooms/${encodeURIComponent(room.id)}`, 'PATCH', { workspaceDir: nextPath });
    Object.assign(room, r.room);
    store.fileTreeSub = '';
    renderHeaderAndProgress();
    if (store.currentRightTab === 'files') loadWorkspaceFiles('');
    showToast('已切换工作目录');
  });

  $('btnOpenWs').addEventListener('click', async () => {
    const room = getCurrentRoom();
    if (room && window.nexusDesktop?.openPath) await window.nexusDesktop.openPath(room.workspaceDir);
  });

  // 攻防按钮
  $('btnStartArenaMatch').addEventListener('click', async () => {
    const room = getCurrentRoom();
    if (!room) return;
    try {
      await api(`/api/rooms/${encodeURIComponent(room.id)}/arena/start`, 'POST', {
        theme: $('inputArenaTheme').value.trim(),
        maxRounds: 2
      });
      $('inputArenaTheme').value = '';
      showToast('新攻防沙盒对局已开启！');
    } catch (e) {
      showToast(e.message);
    }
  });

  $('btnNextArenaRound').addEventListener('click', async () => {
    const room = getCurrentRoom();
    if (!room) return;
    try {
      await api(`/api/rooms/${encodeURIComponent(room.id)}/arena/next-round`, 'POST');
    } catch (e) {
      showToast(e.message);
    }
  });

  // 共享技能库
  $('btnBrowseSkillDir').addEventListener('click', async () => {
    if (window.nexusDesktop?.pickDirectory) {
      const res = await window.nexusDesktop.pickDirectory();
      if (!res.canceled && res.path) $('inputImportDir').value = res.path;
    }
  });
  $('btnImportDir').addEventListener('click', async () => {
    const sourceDir = $('inputImportDir').value.trim();
    if (!sourceDir) return showToast('请选择文件夹');
    try {
      const r = await api('/api/arsenal/import-dir', 'POST', { sourceDir, syncNative: true });
      store.arsenal = r.arsenal;
      store.inventory = r.inventory;
      $('inputImportDir').value = '';
      renderArsenalView();
      showToast(`已导入并共享「${r.item.name}」！`);
    } catch (e) {
      showToast(e.message);
    }
  });
  $('btnInstallGit').addEventListener('click', async () => {
    const gitUrl = $('inputGitUrl').value.trim();
    const subpath = $('inputGitSubpath').value.trim();
    if (!gitUrl) return showToast('请填写仓库地址');
    $('btnInstallGit').disabled = true;
    try {
      const r = await api('/api/arsenal/install-git', 'POST', { gitUrl, subpath, syncNative: true });
      store.arsenal = r.arsenal;
      store.inventory = r.inventory;
      $('inputGitUrl').value = '';
      $('inputGitSubpath').value = '';
      renderArsenalView();
      showToast(`已安装并共享「${r.item.name}」！`);
    } catch (e) {
      showToast(e.message);
    } finally {
      $('btnInstallGit').disabled = false;
    }
  });
  $('btnCreateSharedSkill').addEventListener('click', async () => {
    const name = $('inputNewSkillName').value.trim();
    const kind = $('selectNewSkillKind').value;
    const description = $('inputNewSkillDesc').value.trim();
    const content = $('inputNewSkillContent').value.trim();
    const syncNative = $('chkSyncNativeOnCreate').checked;
    if (!name) return showToast('请输入技能名称');
    try {
      const r = await api('/api/arsenal/create', 'POST', { name, kind, description, content, syncNative });
      store.arsenal = r.arsenal;
      store.inventory = r.inventory;
      $('inputNewSkillName').value = '';
      $('inputNewSkillDesc').value = '';
      $('inputNewSkillContent').value = '';
      renderArsenalView();
      showToast(`已创建并共享「${r.item.name}」！`);
    } catch (e) {
      showToast(e.message);
    }
  });
  $('arsenalSearch').addEventListener('input', renderArsenalView);
  $('btnCancelMcp').addEventListener('click', () => $('arsenalMcpDialog').close());
  $('arsenalMcpForm').addEventListener('submit', async event => {
    event.preventDefault();
    const button = event.submitter;
    if (button) button.disabled = true;
    try {
      const mcp = JSON.parse($('arsenalMcpConfigs').value);
      const slug = encodeURIComponent($('arsenalMcpDialog').dataset.slug);
      const result = await api('/api/arsenal/' + slug + '/mcp', 'POST', { mcp, active: $('arsenalMcpActive').checked });
      store.arsenal = result.arsenal;
      store.mcpDiscovery = [];
      $('arsenalMcpStatus').hidden = true;
      $('arsenalMcpDialog').close();
      renderArsenalView();
    } catch (error) {
      $('arsenalMcpError').textContent = error.message;
    } finally {
      if (button) button.disabled = false;
    }
  });
  $('btnCheckMcp').addEventListener('click', async () => {
    const button = $('btnCheckMcp');
    const status = $('arsenalMcpStatus');
    button.disabled = true;
    status.hidden = false;
    status.textContent = '正在读取工具列表…';
    try {
      const { capabilities } = await api('/api/arsenal/check', 'POST', { roomId: store.currentRoomId });
      store.mcpDiscovery = capabilities;
      const ready = capabilities.filter(entry => entry.status === 'discovered').length;
      status.textContent = capabilities.length ? ready + '/' + capabilities.length + ' 个服务已发现工具' : '暂无启用的 MCP 服务';
      renderArsenalView();
    } catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  });
  $('btnRefreshArsenal').addEventListener('click', async () => {
    const r = await api('/api/arsenal?refresh=1');
    store.arsenal = r.arsenal;
    store.inventory = r.inventory;
    renderArsenalView();
    showToast('技能列表已刷新');
  });
  $('btnRecheckHealth').addEventListener('click', async () => {
    const r = await api('/api/health');
    store.health = r.health;
    if (r.daemons) store.daemons = r.daemons;
    renderDaemonStrip();
    renderSettingsView();
    showToast('连接状态已刷新');
  });

  // 新建擂台弹窗
  $('btnOpenNewRoom').addEventListener('click', () => ($('modalNewRoom').hidden = false));
  $('btnCancelNewRoom').addEventListener('click', () => ($('modalNewRoom').hidden = true));
  $('newRoomMode').addEventListener('change', (e) => {
    $('newRoomWsField').hidden = e.target.value.startsWith('arena-');
  });
  $('btnPickNewRoomWs').addEventListener('click', async () => {
    if (window.nexusDesktop?.pickDirectory) {
      const res = await window.nexusDesktop.pickDirectory();
      if (!res.canceled && res.path) $('newRoomWs').value = res.path;
    }
  });
  $('btnConfirmNewRoom').addEventListener('click', async () => {
    const name = $('newRoomName').value.trim();
    const mode = $('newRoomMode').value;
    const workspaceDir = mode.startsWith('arena-') ? '' : $('newRoomWs').value.trim();
    const r = await api('/api/rooms', 'POST', { name, mode, workspaceDir });
    store.state.rooms.unshift(r.room);
    store.currentRoomId = r.room.id;
    $('modalNewRoom').hidden = true;
    $('newRoomName').value = '';
    $('newRoomWs').value = '';
    switchView('chat');
    renderAll();
  });
}

function connectSse() {
  const es = new EventSource('/api/events');
  let lastId;
  es.onerror = () => {
    store.streamConnected = false;
    syncProgressSoon();
  };
  es.onmessage = (ev) => {
    try {
      const evt = JSON.parse(ev.data);
      if (!store.state) return;

      if (ev.lastEventId && ev.lastEventId === lastId && evt.type !== 'snapshot') return;
      lastId = ev.lastEventId;
      if (evt.type === 'snapshot') {
        const feed = $('chatFeed');
        const oldTop = feed.scrollTop;
        const stick = domFeed.stickToBottom;
        store.state = evt.state;
        store.daemons = evt.daemons;
        store.streamConnected = true;
        if (!getCurrentRoom()) store.currentRoomId = store.state.rooms[0]?.id || null;
        renderAll();
        if (!stick) {
          domFeed.stickToBottom = false;
          feed.scrollTop = oldTop;
        }
        syncProgressSoon();
      } else if (evt.type === 'room:queue') {
        const room = store.state.rooms.find((item) => item.id === evt.roomId);
        if (room) room.messageQueue = evt.items;
        if (room && room.id === store.currentRoomId) syncMembers(room);
        syncProgressSoon();
      } else if (evt.type === 'room:run') {
        const room = store.state.rooms.find((item) => item.id === evt.roomId);
        if (room) room.lastRun = evt.run;
        syncProgressSoon();
      } else if (evt.type === 'daemon:status') {
        if (evt.all) store.daemons = evt.all;
        else if (store.daemons && evt.agentId) store.daemons[evt.agentId] = evt.status;
        renderDaemonStrip();
        renderComposerModelBar();
        renderRightRail();
        if (store.currentView === 'settings') renderSettingsView();
      } else if (evt.type === 'message:new') {
        const room = store.state.rooms.find((r) => r.id === evt.roomId);
        if (room) {
          const prior = room.messages.findIndex((m) => m.id === evt.message.id);
          if (prior < 0) room.messages.push(evt.message);
          else room.messages[prior] = evt.message;
          if (room.id === store.currentRoomId) {
            appendSingleMessageToDom(evt.message);
            syncProgressSoon();
          }
          const subEl = document.getElementById(`room-sub-${room.id}`);
          if (subEl && room.mode === 'collab') subEl.textContent = `${room.messages.length} 条消息`;
        }
      } else if (evt.type === 'message:update') {
        const room = store.state.rooms.find((r) => r.id === evt.roomId);
        if (room) {
          const idx = room.messages.findIndex((m) => m.id === evt.message.id);
          if (idx >= 0) room.messages[idx] = evt.message;
          else room.messages.push(evt.message);
          if (room.id === store.currentRoomId) {
            queueMessageDomPatch(evt.message);
            syncProgressSoon();
          }
        }
      } else if (evt.type === 'room:updated') {
        const idx = store.state.rooms.findIndex((r) => r.id === evt.room.id);
        if (idx >= 0) Object.assign(store.state.rooms[idx], evt.room);
        renderRooms();
        if (evt.room.id === store.currentRoomId) {
          renderHeaderAndProgress();
          renderRightRail();
          renderRoomMessagesFull();
        }
      } else if (evt.type === 'room:deleted') {
        store.state.rooms = evt.rooms;
        if (!store.state.rooms.some((r) => r.id === store.currentRoomId)) {
          store.currentRoomId = store.state.rooms[0]?.id || null;
          renderAll();
        } else {
          renderRooms();
        }
      } else if (evt.type === 'room:phase') {
        const room = store.state.rooms.find((r) => r.id === evt.roomId);
        if (room) {
          room.phase = evt.phase;
          room.progress = evt.progress || null;
          if ('commanderId' in evt) room.commanderId = evt.commanderId;
          if (room.id === store.currentRoomId) {
            renderHeaderAndProgress();
            renderRightRail();
          }
        }
      } else if (evt.type === 'agent:status') {
        store.state.agentRuntime[evt.agentId] = evt.runtime;
        if (getCurrentRoom()?.mode === 'collab') { syncProgressSoon(); return; }
        const statusEl = document.getElementById(`seat-status-${evt.agentId}`);
        if (statusEl) {
          const rt = evt.runtime || { status: 'idle' };
          const busy = rt.status === 'working' || rt.status === 'thinking';
          statusEl.className = `member-activity ${busy ? 'busy' : ''}`;
          statusEl.textContent = busy ? rt.currentAction || '正在打字...' : '常驻待命';
        }
        syncProgressSoon();
      } else if (evt.type === 'tasks:updated') {
        const room = store.state.rooms.find((r) => r.id === evt.roomId);
        if (room) {
          room.tasks = evt.tasks;
          if (room.id === store.currentRoomId) { renderRightRail(); syncProgressSoon(); }
        }
      } else if (evt.type === 'arena:updated') {
        const room = store.state.rooms.find((r) => r.id === evt.roomId);
        if (room) {
          room.arena = evt.arena;
          room.workspaceDir = evt.arena.sandboxDir || room.workspaceDir;
          if (room.id === store.currentRoomId) {
            renderHeaderAndProgress();
            renderRightRail();
          }
        }
      } else if (evt.type === 'telemetry:new') {
        const room = store.state.rooms.find((r) => r.id === evt.roomId);
        if (room) {
          room.telemetry = room.telemetry || [];
          room.telemetry.push(evt.item);
          if (room.telemetry.length > 120) room.telemetry.shift();
          if (room.id === store.currentRoomId) {
            syncProgressSoon();
            if (store.currentRightTab === 'activity') renderActivityTab();
          }
        }
      } else if (evt.type === 'arsenal:updated') {
        if (evt.arsenal) store.arsenal = evt.arsenal;
        if (evt.inventory) store.inventory = evt.inventory;
        renderArsenalView();
      } else if (evt.type === 'charter:updated') {
        store.state.charter = evt.charter;
        renderComposerModelBar();
        renderHeaderAndProgress();
        renderRightRail();
      }
    } catch {
      // ignore
    }
  };
}

async function boot() {
  applyUiPrefs();
  await initDesktopControls();
  bindEvents();
  const data = await api('/api/bootstrap');
  store.state = data.state;
  if (data.state.recoveryNotice) showToast(data.state.recoveryNotice);
  store.health = data.health;
  store.daemons = data.daemons;
  store.inventory = data.inventory;
  store.arsenal = data.arsenal || [];
  if (store.state.rooms?.length) {
    store.currentRoomId = store.state.rooms[0].id;
  }
  renderAll();
  connectSse();
}

boot().catch((err) => showToast(`启动失败：${err.message}`));
