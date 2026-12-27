import {designScreens} from './orchestrator/visual-review.mjs';
import {createHash} from 'node:crypto';
import { SharedMcp } from './shared-mcp.mjs';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MemberSelectionError, NexusStore } from './store.mjs';
import { SharedArsenalManager } from './arsenal.mjs';
import { discoverLocalSkillInventory, extractMessageHighlights } from './charter.mjs';
import { checkAllDriversHealth } from './drivers/registry.mjs';
import { PersistentDaemonPool } from './drivers/daemon-pool.mjs';
import { revertTaskFile, assertWorkspace } from './orchestrator/task-files.mjs';
import { CollabEngine } from './orchestrator/collab-engine.mjs';
import { ArenaEngine } from './arena/arena-engine.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = path.resolve(__dirname, '..', '..');
const RENDERER_DIR = path.join(APP_ROOT, 'src', 'renderer');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 28 * 1024 * 1024) throw new Error('上传内容超过 28MB 上限');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

export async function startNexusServer({
  port = 17890,
  host = '127.0.0.1',
  rootDir = APP_ROOT,
  enableDaemons = true
} = {}) {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('三枢仅支持本机回环地址');
  if (host === 'localhost') host = '127.0.0.1';
  const localAddress = host === '::1' ? '[::1]' : host;
  const store = new NexusStore(rootDir);
  await store.init();

  const uploadsDir = path.join(rootDir, '.data', 'uploads');
  await fsp.mkdir(uploadsDir, { recursive: true });

  const arsenal = new SharedArsenalManager(rootDir);
  await arsenal.init();
  const sharedMcp = new SharedMcp(arsenal);

  const defaultWs = path.join(rootDir, 'workspaces', 'shared-lab');
  const daemonPool = enableDaemons
    ? new PersistentDaemonPool({ defaultWorkspaceDir: defaultWs })
    : null;

  if (daemonPool) {
    // Hydrate saved user model preferences before pre-connecting daemons!
    const prefs = store.getSnapshot().modelPrefs || {};
    for (const id of ['agy', 'codex', 'dsh']) {
      if (prefs[id]?.modelId && prefs[id].modelId !== '@native/' + id) daemonPool.status[id].selectedModel = prefs[id].modelId;
      if (prefs[id]?.effort) daemonPool.status[id].selectedEffort = prefs[id].effort;
    }
    daemonPool.bootAll(store.getSnapshot().charter);
  }

  const collabEngine = new CollabEngine({ store, arsenal, daemonPool, sharedMcp });
  for (const room of store.getSnapshot().rooms) {
    const unsettled = room.tasks.find((task) => task.exclusive && !task.operatorChecked && (task.effectUnknown || task.status === 'unknown' && task.startedAt));
    if (unsettled) collabEngine.scheduler.unresolvedResources.set('external', unsettled.id);
  }
  const arenaEngine = new ArenaEngine({ store, arsenal, daemonPool });

  const sseClients = new Set();
  const eventStream = randomUUID();
  let eventNumber = 0;
  const sendEvent = (client, payload) => {
    const frame = 'id: ' + eventStream + ':' + eventNumber + '\n' +
      'data: ' + JSON.stringify(payload) + '\n\n';
    if (!client.destroyed && client.writableLength < 512 * 1024) client.write(frame);
    else {
      sseClients.delete(client);
      client.destroy();
    }
  };
  const broadcastSse = (payload) => {
    eventNumber += 1;
    for (const client of sseClients) sendEvent(client, payload);
  };
  let checkingDelivery = false;
  const checkDeliveries = async () => {
    if (checkingDelivery) return;
    checkingDelivery = true;
    try {
      for (const room of store.getSnapshot().rooms) await collabEngine.refreshDelivery(room);
    } finally {
      checkingDelivery = false;
    }
  };
  const connectionPulse = setInterval(() => {
    if (sseClients.size) checkDeliveries().catch(error => console.error('复验状态更新失败', error.message));
    for (const client of sseClients) {
      if (!client.destroyed && client.writableLength < 512 * 1024) client.write(': heartbeat\n\n');
      else client.destroy();
    }
  }, 15_000);
  connectionPulse.unref();

  store.on('event', (evt) => broadcastSse(evt));
  daemonPool?.on('status', (evt) => broadcastSse({ type: 'daemon:status', ...evt }));

  const server = http.createServer(async (req, res) => {
    try {
      const port = req.socket.localPort;
      const authority = String(req.headers.host || '').toLowerCase();
      const allowed = ['127.0.0.1', 'localhost', '[::1]'].map(name => name + (port === 80 ? '' : ':' + port));
      if (!allowed.includes(authority) || (req.headers.origin !== undefined && req.headers.origin !== 'http://' + authority) ||
          req.headers['sec-fetch-site'] === 'cross-site') {
        sendJson(res, 403, { ok: false, error: '仅接受同源的本地访问' });
        return;
      }
      const urlObj = new URL(req.url || '/', 'http://' + authority);
      const pathname = decodeURIComponent(urlObj.pathname);
      const method = req.method || 'GET';

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        });
        sendEvent(res, { type: 'snapshot', state: store.getSnapshot(), daemons: daemonPool?.getPublicStatus() || null });
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (method === 'GET' && pathname === '/api/bootstrap') {
        await checkDeliveries();
        const state = store.getSnapshot();
        const [health, inventory] = await Promise.all([
          checkAllDriversHealth(state.charter),
          Promise.resolve(discoverLocalSkillInventory())
        ]);
        sendJson(res, 200, {
          ok: true,
          state,
          health,
          daemons: daemonPool ? daemonPool.getPublicStatus() : null,
          inventory,
          arsenal: arsenal.listItems()
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/health') {
        const health = await checkAllDriversHealth(store.getSnapshot().charter);
        sendJson(res, 200, {
          ok: true,
          service: 'triad-nexus',
          health,
          daemons: daemonPool ? daemonPool.getPublicStatus() : null
        });
        return;
      }

      // Live Model & Effort Switcher + Reconnect endpoints
      const modelMatch = pathname.match(/^\/api\/models\/(agy|codex|dsh)(?:\/(reconnect))?$/);
      if (modelMatch && method === 'POST') {
        const agentId = modelMatch[1];
        const sub = modelMatch[2];
        if (sub === 'reconnect') {
          collabEngine.unavailableUntil.delete(agentId);
          daemonPool?.reconnectAgent(agentId, store.getSnapshot().charter);
          sendJson(res, 200, { ok: true, daemons: daemonPool?.getPublicStatus() });
          return;
        }
        const body = await readJsonBody(req);
        const st = daemonPool ? await daemonPool.setAgentModel(agentId, body) : null;
        await store.saveModelPref(agentId, st && agentId === 'codex'
          ? { modelId: st.selectedModel, effort: st.selectedEffort } : body);
        sendJson(res, 200, {
          ok: true,
          agentId,
          status: st,
          daemons: daemonPool?.getPublicStatus()
        });
        return;
      }

      // Image Upload & Static Serving for Group Chat Attachments
      if (method === 'POST' && pathname === '/api/upload-image') {
        const body = await readJsonBody(req);
        const dataUrl = String(body.dataUrl || '');
        const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
        if (!m) {
          sendJson(res, 400, { ok: false, error: '仅支持 PNG / JPG / WEBP / GIF 图片格式' });
          return;
        }
        const mimeType = m[1].toLowerCase();
        const extMap = {
          'image/png': '.png',
          'image/jpeg': '.jpg',
          'image/jpg': '.jpg',
          'image/webp': '.webp',
          'image/gif': '.gif'
        };
        const ext = extMap[mimeType] || '.png';
        const fileName = `img-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}${ext}`;
        const filePath = path.join(uploadsDir, fileName);
        await fsp.writeFile(filePath, Buffer.from(m[2], 'base64'));

        sendJson(res, 201, {
          ok: true,
          image: {
            id: fileName,
            name: String(body.name || fileName).slice(0, 60),
            mimeType,
            filePath,
            url: `/api/uploads/${encodeURIComponent(fileName)}`
          }
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/design-preview') {
        const params=urlObj.searchParams;
        const task=store.getRoom(params.get('room'))?.tasks?.find(t=>t.id===params.get('task'));
        const draft=task?.designDuel?.drafts?.find(d=>d.key===params.get('key'));
        const kind=params.get('device');
        if(draft?.frames && ['desktop','mobile'].includes(kind)) {
          const pair=await designScreens(store.dataDir,task,draft.key);
          const file=pair.find(image=>image.name===kind+'-viewport.png');
          const bytes=file && await fsp.readFile(file.filePath).catch(()=>null);
          if(bytes && createHash('sha256').update(bytes).digest('hex')===draft.frames[kind]) {
            res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
            res.end(bytes);
            return;
          }
        }
        sendJson(res,404,{ok:false,error:'未找到本轮已核对的预览'});
        return;
      }

      if (method === 'GET' && pathname.startsWith('/api/uploads/')) {
        const safeName = path.basename(pathname.slice('/api/uploads/'.length));
        const targetFile = path.join(uploadsDir, safeName);
        if (!fs.existsSync(targetFile)) {
          sendJson(res, 404, { ok: false, error: '图片不存在' });
          return;
        }
        const ext = path.extname(targetFile).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'image/png',
          'Cache-Control': 'public, max-age=31536000, immutable'
        });
        fs.createReadStream(targetFile).pipe(res);
        return;
      }

      // Native Workspace Inspector APIs (File Tree, Read File, Changed Files, Quick Terminal)
      if (method === 'GET' && pathname === '/api/workspace/files') {
        const roomId = urlObj.searchParams.get('roomId');
        const sub = urlObj.searchParams.get('sub') || '';
        const room = store.getRoom(roomId);
        if (!room) {
          sendJson(res, 404, { ok: false, error: '对话不存在' });
          return;
        }
        const rootWs = path.resolve(room.workspaceDir);
        const targetDir = path.resolve(rootWs, sub);
        if (!targetDir.startsWith(rootWs) || !fs.existsSync(targetDir)) {
          sendJson(res, 400, { ok: false, error: '目录不可访问' });
          return;
        }
        const entries = (await fsp.readdir(targetDir, { withFileTypes: true }))
          .filter((e) => e.name !== 'node_modules' && e.name !== '.git')
          .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
          .slice(0, 120)
          .map((e) => {
            const full = path.join(targetDir, e.name);
            let size = 0;
            let mtimeMs = 0;
            try {
              const st = fs.statSync(full);
              size = st.size;
              mtimeMs = st.mtimeMs;
            } catch {
              // ignore
            }
            return {
              name: e.name,
              relPath: path.relative(rootWs, full).replace(/\\/g, '/'),
              isDir: e.isDirectory(),
              size,
              mtimeMs
            };
          });
        sendJson(res, 200, { ok: true, root: rootWs, currentSub: sub, entries });
        return;
      }

      if (method === 'GET' && pathname === '/api/workspace/read') {
        const roomId = urlObj.searchParams.get('roomId');
        const rel = urlObj.searchParams.get('path') || '';
        const room = store.getRoom(roomId);
        if (!room) {
          sendJson(res, 404, { ok: false, error: '对话不存在' });
          return;
        }
        const rootWs = path.resolve(room.workspaceDir);
        const filePath = path.resolve(rootWs, rel);
        if (!filePath.startsWith(rootWs) || !fs.existsSync(filePath)) {
          sendJson(res, 404, { ok: false, error: '文件不存在' });
          return;
        }
        const st = await fsp.stat(filePath);
        if (st.size > 512 * 1024) {
          sendJson(res, 400, { ok: false, error: '文件超过 512KB，建议用外部编辑器查看' });
          return;
        }
        const content = await fsp.readFile(filePath, 'utf8');
        sendJson(res, 200, { ok: true, relPath: rel, size: st.size, content });
        return;
      }

      if (method === 'GET' && pathname === '/api/workspace/changes') {
        const roomId = urlObj.searchParams.get('roomId');
        const room = store.getRoom(roomId);
        if (!room) {
          sendJson(res, 404, { ok: false, error: '对话不存在' });
          return;
        }
        const rootWs = path.resolve(room.workspaceDir);
        const recentFiles = [];
        const walk = (dir, depth = 0) => {
          if (depth > 3 || recentFiles.length > 60) return;
          let list = [];
          try {
            list = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const ent of list) {
            if (ent.name === 'node_modules' || ent.name === '.git') continue;
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) walk(full, depth + 1);
            else {
              try {
                const st = fs.statSync(full);
                recentFiles.push({
                  relPath: path.relative(rootWs, full).replace(/\\/g, '/'),
                  size: st.size,
                  mtimeMs: st.mtimeMs
                });
              } catch {
                // ignore
              }
            }
          }
        };
        walk(rootWs);
        recentFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);

        const gitStatus = await new Promise((resolve) => {
          execFile('git', ['status', '--short'], { cwd: rootWs, timeout: 5000, windowsHide: true }, (err, out) => {
            resolve(err ? null : String(out || '').trim());
          });
        });

        sendJson(res, 200, {
          ok: true,
          isGit: gitStatus !== null,
          gitStatus: gitStatus || '',
          recentFiles: recentFiles.slice(0, 30)
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/workspace/exec') {
        const body = await readJsonBody(req);
        const room = store.getRoom(body.roomId);
        const cmd = String(body.command || '').trim();
        if (!room || !cmd) {
          sendJson(res, 400, { ok: false, error: '请填写要执行的命令' });
          return;
        }
        const result = await new Promise((resolve) => {
          execFile(
            'powershell.exe',
            ['-NoProfile', '-Command', cmd],
            { cwd: room.workspaceDir, timeout: 30_000, windowsHide: true, maxBuffer: 1024 * 1024 },
            (err, stdout, stderr) => {
              resolve({
                exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
                stdout: String(stdout || ''),
                stderr: String(stderr || (err ? err.message : ''))
              });
            }
          );
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      // Create New Conversation / Room
      if (method === 'POST' && pathname === '/api/rooms') {
        const body = await readJsonBody(req);
        const room = await store.createRoom(body);
        sendJson(res, 201, { ok: true, room });
        return;
      }

      // Room subroutes
      const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)(?:\/(.+))?$/);
      if (roomMatch) {
        const roomId = roomMatch[1];
        const action = roomMatch[2] || '';

        if (method === 'DELETE' && !action) {
          collabEngine.abortRoom(roomId);
          arenaEngine.abortArena(roomId);
          await daemonPool?.resetRoomSessions(roomId);
          const rooms = await store.deleteRoom(roomId);
          sendJson(res, 200, { ok: true, rooms });
          return;
        }

        if (method === 'PATCH' && !action) {
          const body = await readJsonBody(req);
          if ((body.workspaceDir || body.mode) && store.isWorkspaceBusy(roomId)) {
            sendJson(res, 409, { ok: false, error: '任务进行中，工作区已锁定' });
            return;
          }
          const room = await store.updateRoomConfig(roomId, body);
          sendJson(res, 200, { ok: true, room });
          return;
        }

        if (method === 'POST' && action === 'chat') {
          const body = await readJsonBody(req);
          const hasText = Boolean(body.content && String(body.content).trim());
          const hasImgs = Array.isArray(body.images) && body.images.length > 0;
          if (!hasText && !hasImgs) {
            sendJson(res, 400, { ok: false, error: '请输入内容或选择图片' });
            return;
          }
          const room = store.getRoom(roomId);
          if (!room) {
            sendJson(res, 404, { ok: false, error: '对话不存在' });
            return;
          }
          if (body.retryRunId && (room.lastRun?.runId!==body.retryRunId || room.phase!=='idle' ||
              !room.tasks.some(t=>t.runId===body.retryRunId && (t.checkpoint || t.issues?.some(issue=>!issue.resolution))))) {
            sendJson(res,409,{ok:false,error:'任务状态已改变，请刷新后核对原题'});
            return;
          }
          const effectiveStyle = room.mode.startsWith('arena-')
            ? 'roundtable'
            : body.dispatchStyle || 'auto';
          const result = await collabEngine.handleUserMessage(roomId, {
            content: String(body.content || '').trim(),
            images: body.images || [],
            dispatchStyle: effectiveStyle,
            delivery: body.delivery
          });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (['GET', 'POST'].includes(method) && action === 'task-changes') {
          const body = method === 'POST' ? await readJsonBody(req) : null;
          const taskId = body?.taskId ?? urlObj.searchParams.get('taskId');
          const room = store.getRoom(roomId);
          const entry = collabEngine.taskFileChanges.get(roomId + ':' + taskId);
          if (!entry || room?.workspaceDir !== entry.workspaceDir || !room.tasks.some((task) => task.id === taskId)) {
            sendJson(res, 404, { ok: false, error: '改动快照不在当前会话中' });
            return;
          }
          if (method === 'GET') {
            sendJson(res, 200, { ok: true, changes: entry.changes });
            return;
          }
          if (collabEngine.activeControllers.size || collabEngine.restoringFiles || entry.reverting) {
            sendJson(res, 409, { ok: false, error: '有协作任务在进行，请等它结束再撤销' });
            return;
          }
          const change = entry.changes.find((item) => item.file === body.file && item.afterHash === body.afterHash);
          if (!change) {
            sendJson(res, 409, { ok: false, error: '改动已更新，请重新打开审查' });
            return;
          }
          entry.reverting = true;
          collabEngine.restoringFiles = true;
          try {
            if (entry.binding) await assertWorkspace(entry.binding);
            await revertTaskFile(entry.workspaceDir, change);
            entry.changes = entry.changes.filter((item) => item !== change);
            await store.upsertTask(roomId, {
              id: taskId, status: 'unknown', verification: null, changedFiles: entry.changes.map((item) => item.file),
              resultSummary: '已撤销 ' + change.file + '，请重新核实结果'
            });
            const affected = new Set([taskId]);
            for (const item of room.tasks) {
              if (item.files?.includes(change.file)) affected.add(item.id);
            }
            let size;
            do {
              size = affected.size;
              for (const item of room.tasks) {
                if (item.dependsOn?.some(id => affected.has(id))) affected.add(item.id);
              }
            } while (size !== affected.size);
            for (const id of affected) {
              if (id !== taskId) await store.upsertTask(roomId, { id, status: 'unknown', verification: null,
                resultSummary: '关联产物已撤销，需重新验收' });
            }
            if (room.lastRun) {
              for (const check of room.lastRun.mandatory || []) Object.assign(check,{status:'stale',reason:'已撤销'});
              Object.assign(room.lastRun, { result: 'incomplete', integration: null,
                summary: '已撤销 ' + change.file + '，原验收失效，需重新核验' });
              store.emit('event', { type: 'room:run', roomId, run: room.lastRun });
            }
            await store.flush(true);
            sendJson(res, 200, { ok: true });
          } catch (error) {
            sendJson(res, 409, { ok: false, error: error.message });
          } finally {
            entry.reverting = false;
            collabEngine.restoringFiles = false;
          }
          return;
        }

        if (method === 'POST' && action === 'cancel-queued-message') {
          const { queueId } = await readJsonBody(req);
          const cancelled = collabEngine.cancelQueuedMessage(roomId, queueId);
          if (cancelled) await store.flush(true);
          sendJson(res, cancelled ? 200 : 409, cancelled ? { ok: true } : { ok: false, error: '消息已进入处理或已撤回' });
          return;
        }

        if (method === 'POST' && action === 'pause-dispatch') {
          const room = store.getRoom(roomId);
          if (room?.mode !== 'collab' || room.phase !== 'working' || !room.progress) {
            sendJson(res, 409, { ok: false, error: '当前没有可暂停派单的协作项目' });
            return;
          }
          const { paused } = await readJsonBody(req);
          if (paused) collabEngine.pausedRooms.add(roomId);
          else collabEngine.pausedRooms.delete(roomId);
          store.setRoomPhase(roomId, room.phase, { progress: { ...room.progress, paused: Boolean(paused) } });
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'POST' && action === 'confirm-external-status') {
          const { taskId } = await readJsonBody(req);
          const room = store.getRoom(roomId);
          const task = room?.mode === 'collab' && room.tasks.find((item) => item.id === taskId);
          if (!task?.exclusive || !task.effectUnknown && task.status !== 'unknown' ||
              collabEngine.scheduler.unresolvedResources.get('external') !== taskId) {
            sendJson(res, 409, { ok: false, error: '没有需确认的设备或发布操作' });
            return;
          }
          await store.upsertTask(roomId, { id: taskId, operatorChecked: true, effectUnknown: false,
            resultSummary: '用户已核对外部状态。任务原有验证结果仍保留。' });
          await store.flush(true);
          collabEngine.scheduler.unresolvedResources.delete('external');
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'POST' && action === 'verify-task') {
          const { taskId } = await readJsonBody(req);
          const room = store.getRoom(roomId);
          const task = room?.tasks.find((candidate) => candidate.id === taskId);
          if (!task || room.mode !== 'collab' || !['unknown', 'failed', 'paused', 'revise'].includes(task.status)) {
            sendJson(res, 404, { ok: false, error: '没有待核实的协作任务' });
            return;
          }
          const result = await collabEngine.handleUserMessage(roomId, {
            content: '请只核实任务 ' + task.id + '「' + task.title + '」的现有状态。查看已有回执、目标和最后成功步骤，告诉我如何继续。不要重复执行、重装、改文件或部署。',
            dispatchStyle: 'roundtable'
          });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (method === 'POST' && action === 'continue') {
          const result = await collabEngine.continueGroupBanter(roomId);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (method === 'POST' && action === 'clear') {
          const room = store.getRoom(roomId);
          if (!room) {
            sendJson(res, 404, { ok: false, error: '对话不存在' });
            return;
          }
          room.messages = [];
          room.tasks = [];
          room.telemetry = [];
          await daemonPool?.resetRoomSessions(roomId);
          await store.flush(true);
          broadcastSse({ type: 'room:updated', room });
          sendJson(res, 200, { ok: true, room });
          return;
        }

        if (method === 'POST' && action === 'external-post') {
          const body = await readJsonBody(req);
          const senderId = ['agy', 'codex', 'dsh', 'user'].includes(body.senderId)
            ? body.senderId
            : 'agy';
          const charter = store.getSnapshot().charter;
          const senderName = body.senderName || charter.agents[senderId]?.name || '外部窗口';
          const text = String(body.content || '').trim();
          if (!text) {
            sendJson(res, 400, { ok: false, error: '内容不能为空' });
            return;
          }
          const msg = await store.addMessage(roomId, {
            senderId,
            senderName,
            modelLabel: daemonPool?.getModelDisplayLabel(senderId) || '',
            roleTag: body.roleTag || '桌面直连',
            kind: body.kind || 'insight',
            content: text,
            highlights: extractMessageHighlights(text, discoverLocalSkillInventory())
          });
          sendJson(res, 201, { ok: true, message: msg });
          return;
        }

        if (method === 'POST' && action === 'abort') {
          const cAborted = collabEngine.abortRoom(roomId);
          const aAborted = arenaEngine.abortArena(roomId);
          await store.addMessage(roomId, {
            senderId: 'system',
            senderName: '群公告',
            roleTag: '停止请求',
            kind: 'system',
            content: cAborted ? '已请求停止。执行结果以最终回执为准，排队消息已清空。' : '已处理停止请求。'
          });
          if (cAborted) await store.flush(true);
          sendJson(res, 200, { ok: true, aborted: cAborted || aAborted });
          return;
        }

        if (method === 'POST' && action === 'arena/start') {
          const body = await readJsonBody(req);
          const out = await arenaEngine.startMatch(roomId, body);
          sendJson(res, 200, { ok: true, ...out });
          return;
        }

        if (method === 'POST' && action === 'arena/next-round') {
          const out = await arenaEngine.triggerNextRound(roomId);
          sendJson(res, 200, { ok: true, ...out });
          return;
        }
      }

      const charterMatch = pathname.match(/^\/api\/charter\/(agy|codex|dsh)$/);
      if (charterMatch && method === 'PATCH') {
        const body = await readJsonBody(req);
        const charter = await store.updateCharter(charterMatch[1], body);
        sendJson(res, 200, { ok: true, charter });
        return;
      }

      // Shared Arsenal routes
      if (method === 'GET' && pathname === '/api/arsenal') {
        if (urlObj.searchParams.get('refresh') === '1') await arsenal.mutate(() => arsenal.refreshIndex());
        sendJson(res, 200, {
          ok: true,
          arsenal: arsenal.listItems(),
          inventory: discoverLocalSkillInventory(urlObj.searchParams.get('refresh') === '1')
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/arsenal/share-existing') {
        const body = await readJsonBody(req);
        const item = await arsenal.mutate(() => arsenal.shareExistingAgentSkill(body));
        const inventory = discoverLocalSkillInventory(true);
        broadcastSse({ type: 'arsenal:updated', arsenal: arsenal.listItems(), inventory });
        sendJson(res, 201, { ok: true, item, arsenal: arsenal.listItems(), inventory });
        return;
      }

      if (method === 'POST' && pathname === '/api/arsenal/import-dir') {
        const body = await readJsonBody(req);
        const item = await arsenal.mutate(() => arsenal.installFromDirectory(body));
        const inventory = discoverLocalSkillInventory(true);
        broadcastSse({ type: 'arsenal:updated', arsenal: arsenal.listItems(), inventory });
        sendJson(res, 201, { ok: true, item, arsenal: arsenal.listItems(), inventory });
        return;
      }

      if (method === 'POST' && pathname === '/api/arsenal/install-git') {
        const body = await readJsonBody(req);
        const item = await arsenal.mutate(() => arsenal.installFromGitUrl(body));
        const inventory = discoverLocalSkillInventory(true);
        broadcastSse({ type: 'arsenal:updated', arsenal: arsenal.listItems(), inventory });
        sendJson(res, 201, { ok: true, item, arsenal: arsenal.listItems(), inventory });
        return;
      }

      if (method === 'POST' && pathname === '/api/arsenal/create') {
        const body = await readJsonBody(req);
        const item = await arsenal.mutate(() => arsenal.createCustomItem(body));
        const inventory = discoverLocalSkillInventory(true);
        broadcastSse({ type: 'arsenal:updated', arsenal: arsenal.listItems(), inventory });
        sendJson(res, 201, { ok: true, item, arsenal: arsenal.listItems(), inventory });
        return;
      }

      if (method === 'POST' && pathname === '/api/arsenal/check') {
        const { roomId } = await readJsonBody(req);
        const room = store.getRoom(roomId);
        const directory = room?.mode === 'collab' ? room.workspaceDir : defaultWs;
        await fsp.mkdir(directory, { recursive: true });
        const capabilities = await sharedMcp.scan(directory, true, room?.id);
        sendJson(res, 200, { ok: true, capabilities });
        return;
      }

      const arsenalItemMatch = pathname.match(/^\/api\/arsenal\/([^/]+)(?:\/(toggle|sync|mcp))?$/);
      if (arsenalItemMatch) {
        const slug = decodeURIComponent(arsenalItemMatch[1]);
        const sub = arsenalItemMatch[2] || '';
        if (method === 'POST' && sub === 'mcp') {
          const body = await readJsonBody(req);
          const item = await arsenal.mutate(() => arsenal.configureMcp(slug, body.mcp, body.active));
          broadcastSse({ type: 'arsenal:updated', arsenal: arsenal.listItems() });
          sendJson(res, 200, { ok: true, item, arsenal: arsenal.listItems() });
          return;
        }
        if (method === 'POST' && sub === 'toggle') {
          const body = await readJsonBody(req);
          const item = await arsenal.mutate(() => arsenal.toggleItem(slug, body.enabled));
          broadcastSse({ type: 'arsenal:updated', arsenal: arsenal.listItems() });
          sendJson(res, 200, { ok: true, item, arsenal: arsenal.listItems() });
          return;
        }
        if (method === 'POST' && sub === 'sync') {
          const body = await readJsonBody(req);
          const item = await arsenal.mutate(() => arsenal.syncItemToNativeClients(slug, Boolean(body.syncNative)));
          const inventory = discoverLocalSkillInventory(true);
          broadcastSse({ type: 'arsenal:updated', arsenal: arsenal.listItems(), inventory });
          sendJson(res, 200, { ok: true, item, arsenal: arsenal.listItems(), inventory });
          return;
        }
        if (method === 'DELETE' && !sub) {
          await arsenal.mutate(() => arsenal.removeItem(slug));
          const inventory = discoverLocalSkillInventory(true);
          broadcastSse({ type: 'arsenal:updated', arsenal: arsenal.listItems(), inventory });
          sendJson(res, 200, { ok: true, arsenal: arsenal.listItems(), inventory });
          return;
        }
      }

      if (method === 'GET') {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const safePath = path.resolve(RENDERER_DIR, rel);
        if (!safePath.startsWith(RENDERER_DIR + path.sep)) {
          sendJson(res, 403, { ok: false, error: '禁止访问' });
          return;
        }
        try {
          const data = await fsp.readFile(safePath);
          const ext = path.extname(safePath).toLowerCase();
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Cache-Control': 'no-cache'
          });
          res.end(data);
          return;
        } catch {
          sendJson(res, 404, { ok: false, error: '页面不存在' });
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: `未知接口: ${method} ${pathname}` });
    } catch (err) {
      sendJson(res, err instanceof MemberSelectionError ? err.status : 500, { ok: false, error: err.message || '服务内部错误' });
    }
  });

  const actualPort = await new Promise((resolve, reject) => {
    const onError = (err) => {
      if (err.code === 'EADDRINUSE' && port !== 0) {
        server.off('error', onError);
        server.listen(0, host, () => resolve(server.address().port));
      } else {
        reject(err);
      }
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve(server.address().port);
    });
  });

  await store.writeRuntimeInfo({
    host,
    port: actualPort,
    url: 'http://' + localAddress + ':' + actualPort,
    pid: process.pid,
    startedAt: new Date().toISOString()
  });

  return {
    host,
    port: actualPort,
    url: 'http://' + localAddress + ':' + actualPort,
    store,
    arsenal,
    sharedMcp,
    daemonPool,
    collabEngine,
    arenaEngine,
    close: async () => {
      clearInterval(connectionPulse);
      await store.flush(true).catch(() => {});
      await daemonPool?.shutdownAll().catch(() => {});
      await new Promise((resolve) => {
        for (const c of sseClients) {
          try {
            c.end();
          } catch {
            // ignore
          }
        }
        sseClients.clear();
        server.close(() => resolve());
      });
    }
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const port = Number(process.env.PORT) || 17890;
  startNexusServer({ port }).then((handle) => {
    console.log(`[三枢议事厅] 服务已启动: ${handle.url}`);
  });
}
