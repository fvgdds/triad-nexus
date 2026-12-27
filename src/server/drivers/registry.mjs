import { dshMcpPatch } from '../shared-mcp.mjs';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { runStreamingCli } from './base-cli.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function prepareDshPatch() {
  // An explicit patch stays outside this project, including any local settings.
  if (process.env.TRIAD_DSH_PATCH) {
    const configured = path.resolve(process.env.TRIAD_DSH_PATCH);
    if (!(await fsp.stat(configured)).isFile()) throw Error('DSH 补丁必须是文件');
    return configured;
  }
  const root = path.resolve(__dirname, '../../../.data/isolated-sessions');
  await fsp.mkdir(root, { recursive: true });
  const destination = path.join(root, 'desktop.patch.yml');
  const contents = '[]\n'; // No overrides. Keep the native DSH profile.
  if (await fsp.readFile(destination, 'utf8').catch(() => null) !== contents) {
    const temporary = destination + '.' + randomUUID();
    await fsp.writeFile(temporary, contents, 'utf8');
    await fsp.rename(temporary, destination);
  }
  return destination;
}

function firstExisting(candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

export function localizeCliError(rawMessage, agentName = '成员') {
  const msg = String(rawMessage || '').trim();
  if (/Insufficient Balance|status["']?\s*:\s*402|QUOTA/i.test(msg)) {
    return `${agentName} 官方账户余额不足（HTTP 402）：你本机 DSH Desktop 保存的 DeepSeek 官方 API 额度已用完，充值或在 DSH Desktop 切换可用模型后即可恢复；当前不影响反重力与 Codex 继续协作。`;
  }
  if (/MISSING_CREDENTIAL|no API key/i.test(msg)) {
    return `${agentName} 未检测到登录凭据：请先在 DSH Desktop 客户端「模型设置」中保存官方密钥或登录账号。`;
  }
  if (/ACCOUNT_SIGN_IN_REQUIRED/i.test(msg)) {
    return `${agentName} 需要先在 DSH Desktop 客户端登录官方账号。`;
  }
  if (/Authentication required|visit the URL to log in/i.test(msg)) {
    return `${agentName} 命令行首次使用需要官方授权：请点击「账号与能力设置」里的「官方登录终端」完成一次登录。`;
  }
  if (/not supported when using Codex with a ChatGPT account|model_not_found/i.test(msg)) {
    return `${agentName} 模型配置与当前 ChatGPT 登录态不匹配：建议安装/更新官方 Codex 桌面版或在 ~/.codex/config.toml 切换账号支持的模型。`;
  }
  if (/超时|timed out/i.test(msg)) {
    return `${agentName} 本轮思考或调用工具耗时过长已超时，你可以缩小任务范围或直接重试。`;
  }
  if (/中断|Aborted/i.test(msg)) {
    return `${agentName} 已按你的指令停止当前操作。`;
  }
  // Strip noisy English prefixes if any remain
  const cleaned = msg
    .replace(/^dsh:\s*[A-Z_]+:\s*/i, '')
    .replace(/\(request_id:[^)]+\)/gi, '')
    .trim();
  return `${agentName} 调用提示：${cleaned.slice(0, 220)}`;
}

export function localizeToolName(rawTool) {
  const t = String(rawTool || '').toLowerCase();
  if (t === 'imageview') return '查看图片';
  if (t.includes('read') || t.includes('view_file')) return '读取文件';
  if (t.includes('write') || t.includes('edit') || t.includes('replace') || t.includes('file_change')) return '编写修改代码';
  if (t.includes('search') || t.includes('grep') || t.includes('glob') || t.includes('find')) return '搜索代码库';
  if (t.includes('command') || t.includes('bash') || t.includes('pwsh') || t.includes('shell')) return '执行终端验证';
  if (t.includes('list_dir')) return '查看目录结构';
  if (t.includes('web')) return '查阅技术资料';
  return '调用本地工具';
}

export function resolveSystemNode() {
  const candidates = [
    process.env.NEXUS_NODE_EXE,
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'nodejs', 'node.exe'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'nodejs', 'node.exe')
  ];
  const found = firstExisting(candidates);
  if (found) {
    return { executable: found, extraEnv: {} };
  }
  return {
    executable: process.execPath,
    extraEnv: { ELECTRON_RUN_AS_NODE: '1' }
  };
}

/**
 * Finds the latest official OpenAI Codex Desktop native binary (`codex.exe` inside WindowsApps)
 * before falling back to the official npm entry.
 */
function findOfficialCodexDesktopExe() {
  if (process.platform !== 'win32') return null;
  const desktopPath = dir => path.join(dir, 'app', 'resources', 'codex.exe');
  const winApps = path.join(process.env.ProgramFiles || path.resolve(path.parse(process.execPath).root, 'Program Files'), 'WindowsApps');
  const cache = path.resolve(__dirname, '../../../.data/codex-desktop-package.txt');
  const packageName = /^OpenAI\.Codex_[0-9.]+_(?:x64|arm64)__2p2nqsd0c76g0$/i;
  const fromPackage = name => {
    if (!packageName.test(name)) return null;
    const file = desktopPath(path.join(winApps, name));
    return fs.existsSync(file) ? file : null;
  };
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const pkg = path.resolve(dir, '../..');
    if (path.relative(winApps, path.dirname(pkg)) !== '') continue;
    const installed = fromPackage(path.basename(pkg));
    if (installed) return installed;
  }
  try {
    const previous = fromPackage(fs.readFileSync(cache, 'utf8').trim());
    if (previous) return previous;
  } catch { /* First use or package update. */ }
  try {
    // Package registration is readable even when WindowsApps cannot be enumerated.
    const powershell = path.join(process.env.SystemRoot || path.resolve(path.parse(process.execPath).root, 'Windows'), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const location = execFileSync(powershell, ['-NoProfile','-NonInteractive','-Command',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1 -ExpandProperty InstallLocation'
    ], { windowsHide:true, encoding:'utf8', timeout:20000 }).trim();
    if (path.isAbsolute(location) && fs.existsSync(desktopPath(location))) {
      if (path.relative(winApps, path.dirname(location)) === '' && packageName.test(path.basename(location))) {
        try {
          fs.mkdirSync(path.dirname(cache), {recursive:true});
          fs.writeFileSync(cache, path.basename(location), 'utf8');
        } catch { /* A read-only installation can still use this package. */ }
      }
      return desktopPath(location);
    }
  } catch { /* Fall back to readable package directories. */ }
  try {
    return fs.readdirSync(winApps).filter(name => name.startsWith('OpenAI.Codex_'))
      .sort((a,b) => b.localeCompare(a, 'en', {numeric:true}))
      .map(name => desktopPath(path.join(winApps,name))).find(file => fs.existsSync(file)) || null;
  } catch { return null; }
}

let cachedAppxCodexExe;
function resolveCodexBinarySync(customPath) {
  if (customPath && fs.existsSync(customPath)) {
    return { kind: customPath.endsWith('.js') ? 'node-script' : 'exe', path: customPath };
  }
  if (cachedAppxCodexExe === undefined || (cachedAppxCodexExe && !fs.existsSync(cachedAppxCodexExe))) {
    cachedAppxCodexExe = findOfficialCodexDesktopExe();
  }
  if (cachedAppxCodexExe) return { kind: 'exe', path: cachedAppxCodexExe };

  const home = os.homedir();
  const npmJs = firstExisting([
    path.join(home, 'AppData', 'Roaming', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
  ]);
  if (npmJs) return { kind: 'node-script', path: npmJs };
  return null;
}

export function detectNativeBinaries(charter = null) {
  const home = os.homedir();
  const sysNode = resolveSystemNode();

  // 1. Antigravity official CLI (agy.exe)
  const agyExe = firstExisting([
    charter?.agents?.agy?.cliPath,
    process.env.TRIAD_AGY_EXE,
    path.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe')
  ]);

  // 2. Official Codex Desktop native exe (preferred) or npm codex.js
  const codexResolved = resolveCodexBinarySync(charter?.agents?.codex?.cliPath || process.env.TRIAD_CODEX_EXE);

  // 3. DSH Desktop official CLI
  const dshNode = firstExisting([
    process.env.TRIAD_DSH_NODE,
    sysNode.executable
  ]);
  const dshBinJs = firstExisting([
    charter?.agents?.dsh?.cliPath,
    process.env.TRIAD_DSH_ENTRY
  ]);

  return {
    sysNode,
    agy: {
      available: Boolean(agyExe),
      executable: agyExe,
      displayPath: agyExe || '未检测到反重力 agy.exe'
    },
    codex: {
      available: Boolean(codexResolved),
      kind: codexResolved?.kind || 'exe',
      executable: codexResolved?.kind === 'exe' ? codexResolved.path : sysNode.executable,
      entryScript: codexResolved?.kind === 'node-script' ? codexResolved.path : null,
      extraEnv: codexResolved?.kind === 'node-script' ? sysNode.extraEnv : {},
      displayPath: codexResolved?.path || '未检测到官方 Codex'
    },
    dsh: {
      available: Boolean(dshNode && dshBinJs),
      executable: dshNode,
      entryScript: dshBinJs,
      extraEnv: dshNode === process.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : {},
      displayPath: dshBinJs ? dshBinJs : '未检测到 DSH Desktop'
    }
  };
}

function probeVersion(executable, args, env = {}) {
  return new Promise((resolve) => {
    if (!executable) {
      resolve({ ok: false, version: null, error: '未检测到本地程序' });
      return;
    }
    execFile(
      executable,
      args,
      { timeout: 10_000, windowsHide: true, env: { ...process.env, ...env } },
      (err, stdout, stderr) => {
        const out = `${stdout || ''}\n${stderr || ''}`.trim().split(/\r?\n/)[0] || '';
        if (err && !out) {
          resolve({ ok: false, version: null, error: err.message });
        } else {
          resolve({ ok: true, version: out.slice(0, 80) || '已就绪', error: null });
        }
      }
    );
  });
}

export async function checkAllDriversHealth(charter = null) {
  const bins = detectNativeBinaries(charter);
  const codexArgs = bins.codex.entryScript ? [bins.codex.entryScript, '--version'] : ['--version'];

  const [agyProbe, codexProbe, dshProbe] = await Promise.all([
    bins.agy.available
      ? probeVersion(bins.agy.executable, ['--help'])
      : Promise.resolve({ ok: false, error: '未找到 agy.exe' }),
    bins.codex.available
      ? probeVersion(bins.codex.executable, codexArgs, bins.codex.extraEnv)
      : Promise.resolve({ ok: false, error: '未找到 Codex' }),
    bins.dsh.available
      ? probeVersion(bins.dsh.executable, [bins.dsh.entryScript, '--version'], bins.dsh.extraEnv)
      : Promise.resolve({ ok: false, error: '未找到 DSH Desktop' })
  ]);

  return {
    checkedAt: new Date().toISOString(),
    complianceMode: '官方原生客户端直连（零反代 · 零密钥提取）',
    drivers: {
      agy: {
        id: 'agy',
        name: '反重力 · Gemini',
        available: bins.agy.available && agyProbe.ok,
        path: bins.agy.displayPath,
        version: '官方原生已就绪',
        error: agyProbe.error
      },
      codex: {
        id: 'codex',
        name: 'Codex · GPT',
        available: bins.codex.available && codexProbe.ok,
        path: bins.codex.displayPath,
        version: codexProbe.version || '官方原生已就绪',
        error: codexProbe.error
      },
      dsh: {
        id: 'dsh',
        name: 'DeepSeek · DSH',
        available: bins.dsh.available && dshProbe.ok,
        path: bins.dsh.displayPath,
        version: dshProbe.version ? `DSH ${dshProbe.version}` : '官方原生已就绪',
        error: dshProbe.error
      }
    }
  };
}

export async function invokeNativeAgent({
  agentId,
  prompt,
  workspaceDir,
  extraDirs = [],
  mcpConfigs = [],
  readOnly = false,
  fastChat = false,
  fullAccess = false,
  effort,
  sessionState = null,
  charter = null,
  timeoutMs = 180_000,
  abortSignal,
  onStreamUpdate,
  onTelemetry
}) {
  const bins = detectNativeBinaries(charter);
  await fsp.mkdir(workspaceDir, { recursive: true });

  if (agentId === 'dsh') {
    return runDshTurn({
      bin: bins.dsh,
      prompt,
      workspaceDir,
      fullAccess,
      mcpConfigs,
      sessionState,
      timeoutMs,
      abortSignal,
      onStreamUpdate,
      onTelemetry
    });
  }

  if (agentId === 'codex') {
    return runCodexTurn({
      bin: bins.codex,
      prompt,
      workspaceDir,
      extraDirs,
      readOnly,
      fastChat,
      fullAccess,
      effort,
      sessionState,
      timeoutMs,
      abortSignal,
      onStreamUpdate,
      onTelemetry
    });
  }

  if (agentId === 'agy') {
    return runAgyTurn({
      bin: bins.agy,
      prompt,
      workspaceDir,
      extraDirs,
      readOnly,
      fastChat,
      fullAccess,
      sessionState,
      timeoutMs,
      abortSignal,
      onStreamUpdate,
      onTelemetry
    });
  }

  throw new Error(`未知成员标识: ${agentId}`);
}

async function runDshTurn({
  bin,
  prompt,
  workspaceDir,
  fullAccess,
  mcpConfigs = [],
  sessionState,
  timeoutMs,
  abortSignal,
  onStreamUpdate,
  onTelemetry
}) {
  if (!bin.available) throw new Error('本机未检测到 DSH Desktop 官方客户端');

  const args = [
    bin.entryScript,
    '--profile',
    'headless',
    '--patch',
    await prepareDshPatch(),
    '--json',
    '--approval-policy',
    'never'
  ];
  let mcpFile;
  if (mcpConfigs.length) {
    mcpFile = path.join(os.tmpdir(), 'nexus-mcp-' + randomUUID() + '.yml');
    await fsp.writeFile(mcpFile, JSON.stringify(dshMcpPatch(mcpConfigs)), 'utf8');
    args.splice(5, 0, '--patch', mcpFile);
  }
  args.push('--permission-mode', fullAccess ? 'danger-full-access' : 'read-only');
  if (sessionState?.sessionId && sessionState?.cwd === workspaceDir) {
    args.push('--session-id', sessionState.sessionId);
  }
  args.push('-');

  let capturedSessionId = sessionState?.cwd === workspaceDir ? sessionState?.sessionId : null;
  let finalText = '';
  let explicitError = null;
  const textChunks = [];
  let toolCount = 0;
  let tokenCount = 0;
  let completeUsage = true;
  const steps = new Map();

  onStreamUpdate?.({ statusText: '正在连接 DSH 原生引擎...', deltaText: '', fullText: '' });

  const res = await runStreamingCli({
    executable: bin.executable,
    args,
    cwd: workspaceDir,
    env: bin.extraEnv,
    stdinText: prompt,
    timeoutMs,
    abortSignal,
    onStdoutLine: (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const evt = JSON.parse(trimmed);
        if (evt.type === 'session' && evt.sessionId) {
          capturedSessionId = evt.sessionId;
        } else if (evt.type === 'status' && evt.phase === 'step_start') {
          onStreamUpdate?.({ statusText: '正在思考分析...' });
        } else if (evt.type === 'status' && evt.phase === 'step_end') {
          const tokens = evt.usage?.totalTokens ?? (evt.usage?.inputTokens + evt.usage?.outputTokens);
          if (!Number.isSafeInteger(tokens)) completeUsage = false;
          if (completeUsage) {
            tokenCount += tokens;
            onStreamUpdate?.({ tokenCount });
          }
        } else if (evt.type === 'thinking' && evt.text) {
          onStreamUpdate?.({ statusText: '模型正在分析' });
        } else if (evt.type === 'tool_call' && evt.callId) {
          const input = evt.input || {};
          const value = input.command ?? input.cmd ?? input.path ?? input.filePath ?? input.file_path ??
            (typeof input === 'string' ? input : '');
          const command = Array.isArray(value) ? value.join(' ') : typeof value === 'string' ? value : '';
          const mcp = String(evt.tool || '').match(/^mcp__(.+?)__(.+)$/);
          const step = { id: evt.callId, mcpServer: mcp?.[1], mcpTool: mcp?.[2], index: ++toolCount, tool: localizeToolName(evt.tool),
            detail: command.slice(0, 300), command: (mcp ? mcp[1] + '/' + mcp[2] : command).slice(0, 1800), startedAt: Date.now(),
            status: 'running', output: '' };
          steps.set(evt.callId, step);
          onStreamUpdate?.({ statusText: step.tool, stepUpdate: step });
          onTelemetry?.({ eventType: step.tool, summary: step.detail });
        } else if (evt.type === 'tool_result' && steps.has(evt.callId)) {
          const step = steps.get(evt.callId);
          step.output = String(evt.result || evt.error?.message || '').slice(-1800);
          const exit = evt.exitCode ?? evt.result?.exitCode ?? step.output.match(/\b(?:exit code|exitCode|退出码)\s*[:=]?\s*(-?\d+)/i)?.[1];
          if (exit !== undefined) step.exitCode = Number(exit);
          step.status = evt.status === 'error' || (step.exitCode !== undefined && step.exitCode !== 0)
            ? 'error' : evt.status === 'completed' ? 'done' : 'unknown';
          step.durationMs = Date.now() - step.startedAt;
          onStreamUpdate?.({ stepUpdate: { ...step } });
        } else if (evt.type === 'text' && evt.text) {
          textChunks.push(evt.text);
          const joined = textChunks.join('');
          onStreamUpdate?.({ statusText: '正在发言...', fullText: joined });
        } else if (evt.type === 'final') {
          if (evt.sessionId) capturedSessionId = evt.sessionId;
          if (evt.reason?.kind === 'error') {
            explicitError = evt.reason.error?.message || evt.reason.error?.code || 'DSH 调用失败';
          }
          if (evt.text) {
            finalText = evt.text;
            onStreamUpdate?.({ statusText: '发言完成', fullText: finalText });
          }
        } else if (evt.type === 'error' && evt.message) {
          explicitError = evt.message;
        }
      } catch {
        // Ignore non-JSON diagnostic lines from the native client.
      }
    }
  }).finally(() => mcpFile ? fsp.rm(mcpFile, { force: true }).catch(() => {}) : undefined);

  if (explicitError) {
    throw new Error(localizeCliError(explicitError, 'DeepSeek'));
  }

  const reply = (finalText || textChunks.join('\n')).trim();
  if (res.exitCode !== 0) {
    throw new Error(localizeCliError(res.stderr || `退出码 ${res.exitCode}`, 'DeepSeek'));
  }
  return {
    text: reply || '已按要求在目录中完成操作。',
    sessionId: capturedSessionId,
    cwd: workspaceDir,
    toolCount
  };
}

async function runCodexTurn({
  bin,
  prompt,
  workspaceDir,
  extraDirs = [],
  readOnly,
  fastChat,
  fullAccess,
  effort,
  sessionState,
  timeoutMs,
  abortSignal,
  onStreamUpdate,
  onTelemetry
}) {
  if (!bin.available) throw new Error('本机未检测到官方 Codex 程序');

  const tmpOut = path.join(os.tmpdir(), `nexus-codex-last-${randomUUID()}.txt`);
  const canResume = Boolean(sessionState?.sessionId && sessionState?.cwd === workspaceDir && !readOnly);
  const args = bin.entryScript ? [bin.entryScript, 'exec'] : ['exec'];

  args.push('-c', 'approval_policy="never"');
  if (['low', 'medium', 'high', 'xhigh'].includes(effort)) {
    args.push('-c', 'model_reasoning_effort=' + JSON.stringify(effort));
  } else if (fastChat) {
    args.push('-c', 'model_reasoning_effort="low"');
  }
  if (fullAccess) args.push('-c', 'sandbox_mode="danger-full-access"');

  if (canResume) {
    args.push('resume', sessionState.sessionId, '--json', '--skip-git-repo-check', '-o', tmpOut, '-');
  } else {
    args.push(
      '--ephemeral',
      '--json',
      '--skip-git-repo-check',
      '-C',
      workspaceDir,
      '-s',
      fullAccess ? 'danger-full-access' : readOnly ? 'read-only' : 'workspace-write'
    );
    for (const d of extraDirs) {
      if (d && fs.existsSync(d)) args.push('--add-dir', d);
    }
    args.push('-o', tmpOut, '-');
  }

  let capturedSessionId = sessionState?.sessionId || null;
  let explicitError = null;
  let streamedText = '';
  let toolCount = 0;

  onStreamUpdate?.({ statusText: '正在唤醒 Codex 原生引擎...' });

  try {
    const res = await runStreamingCli({
      executable: bin.executable,
      args,
      cwd: workspaceDir,
      env: bin.extraEnv,
      stdinText: prompt,
      timeoutMs,
      abortSignal,
      onStdoutLine: (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const evt = JSON.parse(trimmed);
          if (evt.thread_id) capturedSessionId = evt.thread_id;

          if (evt.type === 'turn.started') {
            onStreamUpdate?.({ statusText: 'Codex 正在思考...' });
            return;
          }
          if (evt.type === 'turn.failed' || evt.type === 'error') {
            const rawErr = evt.error?.message || evt.message || '';
            if (rawErr && !rawErr.includes('Under-development features')) {
              explicitError = rawErr;
            }
            return;
          }

          const item = evt.item || evt.msg;
          if (!item) return;
          const kind = item.type || '';

          if (kind.includes('reasoning') || kind === 'thinking') {
            const txt = item.text || item.summary || '';
            onStreamUpdate?.({ statusText: '正在梳理逻辑与细节...' });
            if (txt) onTelemetry?.({ eventType: '逻辑推演', summary: txt.slice(0, 160) });
          } else if (
            kind.includes('command_execution') ||
            kind.includes('tool_call') ||
            kind.includes('mcp_tool_call') ||
            kind.includes('file_change')
          ) {
            toolCount += 1;
            const cnTool = localizeToolName(kind);
            onStreamUpdate?.({ statusText: `正在${cnTool}（第 ${toolCount} 步）...`, toolAction: cnTool });
            onTelemetry?.({
              eventType: cnTool,
              summary: String(item.command || item.name || cnTool).slice(0, 160)
            });
          } else if (kind === 'agent_message' || kind === 'assistant_message' || kind === 'message') {
            const txt =
              item.text ||
              (Array.isArray(item.content) ? item.content.map((c) => c.text || '').join('') : '');
            if (txt) {
              streamedText = txt;
              onStreamUpdate?.({ statusText: '正在输出回复...', fullText: streamedText });
            }
          }
        } catch {
          // ignore non-json warning banners
        }
      }
    });

    if (explicitError) {
      throw new Error(localizeCliError(explicitError, 'Codex'));
    }

    let lastFileText = '';
    if (fs.existsSync(tmpOut)) {
      lastFileText = (await fsp.readFile(tmpOut, 'utf8')).trim();
    }

    const reply = (lastFileText || streamedText).trim();
    if (!reply && res.exitCode !== 0) {
      throw new Error(localizeCliError(res.stderr || `退出码 ${res.exitCode}`, 'Codex'));
    }
    return {
      text: reply || '已完成代码处理与检查。',
      sessionId: capturedSessionId,
      cwd: workspaceDir,
      toolCount
    };
  } finally {
    if (fs.existsSync(tmpOut)) {
      fsp.unlink(tmpOut).catch(() => {});
    }
  }
}

async function runAgyTurn({
  bin,
  prompt,
  workspaceDir,
  extraDirs = [],
  readOnly,
  fastChat,
  fullAccess,
  sessionState,
  timeoutMs,
  abortSignal,
  onStreamUpdate,
  onTelemetry
}) {
  if (!bin.available) throw new Error('本机未检测到反重力官方 CLI (agy.exe)');

  let promptArg = prompt;
  let briefFile = null;
  if (prompt.length > 10_000) {
    briefFile = path.join(os.tmpdir(), `nexus-agy-brief-${randomUUID()}.md`);
    await fsp.writeFile(briefFile, prompt, 'utf8');
    promptArg = `请完整阅读文件 "${briefFile}" 中的群聊上下文与本轮任务，直接按要求用中文给出你的群聊发言或执行操作。`;
  }

  // Note: do NOT combine --disable-slash-commands with --mode plan (triggers agy warning).
  const args = ['--mode', readOnly ? 'plan' : 'accept-edits'];
  if (fullAccess) args.push('--dangerously-skip-permissions');
  if (fastChat && !fullAccess) {
    args.push('--effort', 'low');
  }
  args.push('--add-dir', workspaceDir);
  for (const d of extraDirs) {
    if (d && fs.existsSync(d)) args.push('--add-dir', d);
  }
  if (briefFile) {
    args.push('--add-dir', path.dirname(briefFile));
  }
  if (sessionState?.sessionId && sessionState?.cwd === workspaceDir) {
    args.push('--resume', sessionState.sessionId);
  }
  args.push('--output-format', 'stream-json', `--print=${promptArg}`);

  let capturedSessionId = sessionState?.sessionId || null;
  let finalResultText = '';
  let liveStreamed = '';
  let authRequired = false;
  let toolCount = 0;

  const internalAbort = new AbortController();
  const onOuterAbort = () => internalAbort.abort();
  abortSignal?.addEventListener('abort', onOuterAbort, { once: true });

  onStreamUpdate?.({ statusText: '正在唤醒反重力 Gemini 引擎...' });

  try {
    const res = await runStreamingCli({
      executable: bin.executable,
      args,
      cwd: workspaceDir,
      stdinText: '',
      timeoutMs,
      abortSignal: internalAbort.signal,
      onStdoutLine: (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (/Authentication required\. Please visit the URL to log in/i.test(trimmed)) {
          authRequired = true;
          internalAbort.abort();
          return;
        }
        try {
          const evt = JSON.parse(trimmed);
          const sid =
            evt.conversation_id ||
            evt.step_update?.conversation_id ||
            evt.result?.conversation_id ||
            evt.session_id;
          if (sid) capturedSessionId = sid;

          // Actual agy.exe stream-json format uses `evt.event`: init | step_update | result
          if (evt.event === 'init') {
            onStreamUpdate?.({ statusText: '反重力已连接，正在阅读群聊...' });
            return;
          }

          if (evt.event === 'step_update' && evt.step_update) {
            const su = evt.step_update;
            if (su.step_type === 'agent_response') {
              if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
                liveStreamed += su.text_delta;
                onStreamUpdate?.({
                  statusText: '正在实时发言...',
                  fullText: liveStreamed
                });
              } else if (su.state === 'ACTIVE') {
                onStreamUpdate?.({ statusText: '正在构思回复...' });
              }
            } else if (su.step_type && su.step_type !== 'user_input') {
              if (su.state === 'ACTIVE') {
                toolCount += 1;
                const cnTool = localizeToolName(su.tool_name || su.step_type);
                onStreamUpdate?.({
                  statusText: `正在${cnTool}（第 ${toolCount} 步）...`,
                  toolAction: cnTool
                });
                onTelemetry?.({
                  eventType: cnTool,
                  summary: String(su.tool_name || su.step_type)
                });
              }
            }
            return;
          }

          if (evt.event === 'result' && evt.result) {
            if (typeof evt.result.response === 'string' && evt.result.response.trim()) {
              finalResultText = evt.result.response;
              onStreamUpdate?.({ statusText: '发言完成', fullText: finalResultText.trim() });
            }
            return;
          }

          // Fallback compatibility if another version uses `type`
          if (typeof evt.response === 'string' && evt.response.trim()) {
            finalResultText = evt.response;
          }
        } catch {
          // ignore non-json noise
        }
      },
      onStderrLine: (line) => {
        if (/Authentication required\. Please visit the URL to log in/i.test(line)) {
          authRequired = true;
          internalAbort.abort();
        }
      }
    });

    const reply = (finalResultText || liveStreamed).trim();
    if (!reply && res.exitCode !== 0) {
      throw new Error(localizeCliError(res.stderr || `退出码 ${res.exitCode}`, '反重力'));
    }

    return {
      text: reply || '已完成本轮操作。',
      sessionId: capturedSessionId,
      cwd: workspaceDir,
      toolCount
    };
  } catch (err) {
    if (authRequired) {
      throw new Error(localizeCliError('Authentication required', '反重力'));
    }
    throw new Error(localizeCliError(err.message, '反重力'));
  } finally {
    abortSignal?.removeEventListener('abort', onOuterAbort);
    if (briefFile && fs.existsSync(briefFile)) {
      fsp.unlink(briefFile).catch(() => {});
    }
  }
}
