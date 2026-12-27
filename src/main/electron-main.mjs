import { app, BrowserWindow, ipcMain, dialog, shell } from 'electron';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_ENTRY = path.join(APP_ROOT, 'src', 'server', 'index.mjs');

let mainWindow = null;
let backendProc = null;
let backendPort = 17890;

function resolveNodeExe() {
  const candidates = [
    process.env.NEXUS_NODE_EXE,
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'nodejs', 'node.exe'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'nodejs', 'node.exe')
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return { exe: c, env: {} };
  }
  return { exe: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
}

async function isServerAlive(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1500), redirect: 'error'
    });
    return res.ok && (await res.json())?.service === 'triad-nexus';
  } catch {
    return false;
  }
}

/**
 * Spawns the backend & persistent AI daemon pool in a dedicated Node.js worker process,
 * keeping Electron's UI & compositor process 100% free of JSON-RPC & file I/O load!
 */
async function ensureBackendProcess(preferredPort = 17890) {
  if (await isServerAlive(preferredPort)) {
    backendPort = preferredPort;
    return backendPort;
  }

  const nodeBin = resolveNodeExe();
  backendProc = spawn(nodeBin.exe, [SERVER_ENTRY], {
    cwd: APP_ROOT,
    env: {
      ...process.env,
      ...nodeBin.env,
      PORT: String(preferredPort)
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  // Wait for runtime.json / health endpoint readiness
  const runtimeFile = path.join(APP_ROOT, '.data', 'runtime.json');
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 150));
    try {
      if (fs.existsSync(runtimeFile)) {
        const info = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
        if (Number.isInteger(info?.port) && info.port > 0 && info.port <= 65535 && (await isServerAlive(info.port))) {
          backendPort = info.port;
          return backendPort;
        }
      }
    } catch {
      // retry
    }
    if (await isServerAlive(preferredPort)) {
      backendPort = preferredPort;
      return backendPort;
    }
  }
  throw new Error('本机三枢服务没有就绪，请检查 Node 安装与端口占用。');
}

function stopBackendProcess() {
  if (!backendProc?.pid) return Promise.resolve();
  const pid = backendProc.pid;
  backendProc = null;
  return new Promise((resolve) => {
    execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], () => resolve());
  });
}

function registerIpcHandlers() {
  ipcMain.handle('nexus:window-minimize', () => {
    mainWindow?.minimize();
    return { ok: true };
  });

  ipcMain.handle('nexus:window-maximize', () => {
    if (!mainWindow) return { ok: false, maximized: false };
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return { ok: true, maximized: mainWindow.isMaximized() };
  });

  ipcMain.handle('nexus:window-close', () => {
    mainWindow?.close();
    return { ok: true };
  });

  ipcMain.handle('nexus:window-pin', () => {
    if (!mainWindow) return { ok: false, pinned: false };
    const next = !mainWindow.isAlwaysOnTop();
    mainWindow.setAlwaysOnTop(next);
    return { ok: true, pinned: next };
  });

  ipcMain.handle('nexus:pick-directory', async (_evt, defaultPath) => {
    if (!mainWindow) return { canceled: true };
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择工作文件夹',
      defaultPath: defaultPath && fs.existsSync(defaultPath) ? defaultPath : app.getPath('home'),
      properties: ['openDirectory', 'createDirectory']
    });
    return {
      canceled: res.canceled,
      path: res.filePaths?.[0] || null
    };
  });

  ipcMain.handle('nexus:open-path', async (_evt, targetPath) => {
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { ok: false, error: '目标目录不存在' };
    }
    const err = await shell.openPath(targetPath);
    return { ok: !err, error: err || null };
  });

  ipcMain.handle('nexus:create-shortcut', async () => {
    const desktopDir = app.getPath('desktop') || path.join(os.homedir(), 'Desktop');
    const shortcutPath = path.join(desktopDir, 'Triad Nexus · 三枢战情室.lnk');
    const electronExe = process.execPath;

    const psScript = [
      '$ws = New-Object -ComObject WScript.Shell',
      `$s = $ws.CreateShortcut('${shortcutPath.replace(/'/g, "''")}')`,
      `$s.TargetPath = '${electronExe.replace(/'/g, "''")}'`,
      `$s.Arguments = '.'`,
      `$s.WorkingDirectory = '${APP_ROOT.replace(/'/g, "''")}'`,
      `$s.IconLocation = '${electronExe.replace(/'/g, "''")},0'`,
      `$s.Description = '三枢议事厅 - 反重力 / Codex / DeepSeek 原生群聊与攻防平台'`,
      '$s.Save()'
    ].join('; ');

    return new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-Command', psScript], (error) => {
        if (error) resolve({ ok: false, error: error.message });
        else resolve({ ok: true, shortcutPath });
      });
    });
  });

  ipcMain.handle('nexus:open-login-terminal', async (_evt, agentId) => {
    if (process.platform !== 'win32') return { ok: false, error: '请在系统终端登录原生客户端' };
    const { detectNativeBinaries } = await import('../server/drivers/registry.mjs');
    const bins = detectNativeBinaries();
    if (!['agy', 'codex', 'dsh'].includes(agentId)) return { ok: false, error: '未知客户端' };
    const bin = bins[agentId];
    if (!bin?.available) return { ok: false, error: '未找到对应客户端，请设置入口路径或在终端登录' };
    const args = [bin.executable, bin.entryScript, agentId === 'dsh' ? 'tui' : 'login'].filter(Boolean);
    const cmd = '& ' + args.map(arg => "'" + String(arg).replaceAll("'", "''") + "'").join(' ');
    const ps = path.join(process.env.SystemRoot || path.parse(process.execPath).root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const proc = spawn(ps, ['-NoProfile', '-NoExit', '-EncodedCommand', Buffer.from(cmd, 'utf16le').toString('base64')], {
      detached: true, stdio: 'ignore', windowsHide: false, env: { ...process.env, ...(bin.extraEnv || {}) }
    });
    return new Promise(resolve => {
      proc.once('error', e => resolve({ ok: false, error: e.message }));
      proc.once('spawn', () => { proc.unref(); resolve({ ok: true }); });
    });
  });

  ipcMain.handle('nexus:runtime-info', () => ({
    isElectron: true,
    appRoot: APP_ROOT,
    port: backendPort,
    electronVersion: process.versions.electron
  }));
}

async function createMainWindow() {
  const port = await ensureBackendProcess(17890);

  mainWindow = new BrowserWindow({
    width: 1460,
    height: 900,
    minWidth: 1080,
    minHeight: 700,
    frame: false,
    backgroundColor: '#F6F6F3',
    title: '三枢议事厅',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    mainWindow?.setAlwaysOnTop(true);
    mainWindow?.focus();
    setTimeout(() => mainWindow?.setAlwaysOnTop(false), 250);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const localOrigin = 'http://127.0.0.1:' + port;
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (!target.startsWith(localOrigin + '/')) event.preventDefault();
  });
  await mainWindow.loadURL(localOrigin);
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    registerIpcHandlers();
    await createMainWindow();
  });

  app.on('window-all-closed', async () => {
    await stopBackendProcess();
    app.quit();
  });
}
