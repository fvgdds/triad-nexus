import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = path.resolve(__dirname, '..', '..');
const RUNTIME_FILE = path.join(APP_ROOT, '.data', 'runtime.json');

function getBaseUrl() {
  try {
    if (fs.existsSync(RUNTIME_FILE)) {
      const info = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
      if (info?.url) {
        const target = new URL(info.url);
        if (target.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname) &&
            !target.username && !target.password) return target.origin;
      }
    }
  } catch {
    // fallback
  }
  return 'http://127.0.0.1:17890';
}

async function callNexusApi(apiPath, method = 'GET', body = null) {
  const res = await fetch(`${getBaseUrl()}${apiPath}`, {
    method,
    redirect: 'error',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  return res.json();
}

const TOOLS = [
  {
    name: 'nexus_list_rooms_and_arsenal',
    description: '列出三枢战情室所有群聊/竞技房间状态，以及三方共享的 Skill 与插件列表',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'nexus_read_room',
    description: '读取指定群聊房间的最近交流消息、能力分工任务卡与攻防实时比分',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: '房间 ID，默认 room-main-collab' }
      }
    }
  },
  {
    name: 'nexus_post_chat',
    description: '从当前桌面 Agent 窗口向三枢战情室群聊发送成果、实战心得、推荐的 Skill/插件或帮队友抓遗漏',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: '目标房间 ID，例如 room-main-collab' },
        senderId: { type: 'string', enum: ['agy', 'codex', 'dsh'], description: '你的身份 ID' },
        roleTag: { type: 'string', description: '发言标签，如 桌面窗口直连 / 抓漏补充 / 心得分享' },
        content: { type: 'string', description: '群聊发言内容' }
      },
      required: ['senderId', 'content']
    }
  }
];

function sendRpc(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (req.method === 'initialize') {
    sendRpc({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'triad-nexus-mcp', version: '1.0.0' }
      }
    });
    return;
  }

  if (req.method === 'notifications/initialized') {
    return;
  }

  if (req.method === 'tools/list') {
    sendRpc({
      jsonrpc: '2.0',
      id: req.id,
      result: { tools: TOOLS }
    });
    return;
  }

  if (req.method === 'tools/call') {
    const name = req.params?.name;
    const args = req.params?.arguments || {};
    try {
      let textOut = '';
      if (name === 'nexus_list_rooms_and_arsenal') {
        const data = await callNexusApi('/api/bootstrap');
        const rooms = (data.state?.rooms || []).map((r) => ({
          id: r.id,
          name: r.name,
          mode: r.mode,
          phase: r.phase,
          commanderId: r.commanderId,
          workspaceDir: r.workspaceDir
        }));
        textOut = JSON.stringify({ rooms, sharedArsenal: data.arsenal }, null, 2);
      } else if (name === 'nexus_read_room') {
        const roomId = args.roomId || 'room-main-collab';
        const data = await callNexusApi('/api/bootstrap');
        const room = (data.state?.rooms || []).find((r) => r.id === roomId);
        if (!room) throw new Error(`未找到房间: ${roomId}`);
        textOut = JSON.stringify(
          {
            id: room.id,
            name: room.name,
            commanderId: room.commanderId,
            tasks: room.tasks,
            arena: room.arena,
            recentMessages: room.messages.slice(-20)
          },
          null,
          2
        );
      } else if (name === 'nexus_post_chat') {
        const roomId = args.roomId || 'room-main-collab';
        const out = await callNexusApi(`/api/rooms/${encodeURIComponent(roomId)}/external-post`, 'POST', {
          senderId: args.senderId,
          roleTag: args.roleTag || 'MCP 桌面直连',
          content: args.content
        });
        textOut = JSON.stringify(out, null, 2);
      } else {
        throw new Error(`Unknown tool: ${name}`);
      }

      sendRpc({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{ type: 'text', text: textOut }]
        }
      });
    } catch (err) {
      sendRpc({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Triad Nexus MCP Error: ${err.message}` }]
        }
      });
    }
  }
});
