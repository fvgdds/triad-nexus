import { spawn, execFile } from 'node:child_process';
import readline from 'node:readline';

export function killProcessTree(pid) {
  if (!pid) return Promise.resolve();
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], () => resolve());
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
      resolve();
    }
  });
}

/**
 * Spawns an official native CLI process cleanly WITHOUT reverse-proxying or touching credentials.
 * Feeds UTF-8 prompt via stdin so long group-chat transcripts never hit Windows cmd length limits.
 */
export function runStreamingCli({
  executable,
  args = [],
  cwd,
  env = {},
  stdinText = '',
  timeoutMs = 240_000,
  abortSignal,
  onStdoutLine,
  onStderrLine
}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    const rawStdout = [];
    const rawStderr = [];

    const child = spawn(executable, args, {
      cwd,
      env: {
        ...process.env,
        ...env,
        FORCE_COLOR: '0',
        NO_COLOR: '1'
      },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (abortSignal && onAbort) {
        abortSignal.removeEventListener('abort', onAbort);
      }
      if (err) reject(err);
      else resolve(result);
    };

    const onAbort = () => {
      aborted = true;
      killProcessTree(child.pid).finally(() => {
        finish(new Error('任务已被用户中断 (Aborted)'));
      });
    };

    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid).finally(() => {
        finish(new Error(`原生 CLI 响应超时 (${Math.round(timeoutMs / 1000)}s)`));
      });
    }, timeoutMs);

    child.on('error', (err) => {
      finish(err);
    });

    const outRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    outRl.on('line', (line) => {
      rawStdout.push(line);
      if (onStdoutLine) {
        try {
          onStdoutLine(line);
        } catch {
          // ignore parser error on individual line
        }
      }
    });

    const errRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
    errRl.on('line', (line) => {
      rawStderr.push(line);
      if (onStderrLine) {
        try {
          onStderrLine(line);
        } catch {
          // ignore
        }
      }
    });

    child.on('close', (code) => {
      outRl.close();
      errRl.close();
      if (aborted || timedOut) return;
      finish(null, {
        exitCode: code ?? 0,
        stdout: rawStdout.join('\n'),
        stderr: rawStderr.join('\n')
      });
    });

    if (stdinText !== null && stdinText !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.write(String(stdinText), 'utf8');
      child.stdin.end();
    } else {
      child.stdin.end();
    }
  });
}
