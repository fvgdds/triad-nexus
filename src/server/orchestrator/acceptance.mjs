import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { assertWorkspace, matchVersions } from './task-files.mjs';

const run = promisify(execFile);
const supported = /\b(?:(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:run\s+)?test(?:[:_-][\w-]+)?|(?:python3?\s+-m\s+)?pytest|node\s+(?:--test\b|(?:\.\/)?[\w./-]+\.[cm]?js\b)|(?:cargo|go|bun)\s+test\b|mvn\s+test\b|gradlew?\s+test\b)(?![\w-])/gi;
const option = /^(?:--?[\w-]+(?:=[\w./:-]+)?|--|(?:\.\/)?[\w./-]+\.(?:[cm]?js|tsx?|py)(?:::[\w:]+)?|\.\/[\w./-]+|\.\/?|tests?\/?)$/;
const clean = value => value.replace(/^(npm|pnpm|yarn)\.cmd\b/i, '$1').trim().replace(/[ \t]+/g, ' ');

export function requiredChecks(text, workspace) {
  const result = new Map();
  const add = (command, reason = '') => {
    command = clean(command);
    const [program, ...args] = command.split(' ');
    if (!result.has(command)) result.set(command, { workspace, program, args, command, status:'pending', reason });
  };
  for (const line of String(text || '').split(/[\n，。；！？]/)) {
    for (const match of line.matchAll(supported)) {
      const prefix = line.slice(0,match.index);
      if (/(?:不要|禁止|无需|不用|别|do not|skip)\s*(?:执行|运行|使用|跑)?\s*[\x60"']?\s*$/i.test(prefix)) continue;
      const rest = line.slice(match.index + match[0].length);
      const tokens = rest.split(/[\x60"'\n,，。；！？、]/)[0].trim().split(/\s+/);
      const args = [];
      for (const token of tokens) {
        if (!option.test(token)) break;
        args.push(token);
      }
      const command = [match[0], ...args].join(' ');
      const ambiguous = /^(?:[|;&><$]|--?[\w-]+|[\w./-]+\.[a-z]+|[\w/-]+\/)/i.test(tokens[args.length] || '') ||
        /^--?(?:k|m|filter|config|pattern|test-name-pattern)$/.test(args.at(-1) || '') ||
        /^(?:\s+["'])/.test(rest);
      add(command, ambiguous ? '参数或组合命令无法安全解析' : '');
    }
    for (const literal of line.matchAll(/(?:必须通过|验收命令|必测|必须运行|必须执行|required check)\s*[:：]?\s*\x60([^\x60]+)\x60/gi)) {
      if (!result.has(clean(literal[1]))) add(literal[1], '无法识别指定验收命令');
    }
    const unknown = line.match(/(?:必须通过|验收命令|必测|必须运行|必须执行|required check)\s*[:：]?\s*([a-zA-Z][\w.-]*(?:[ \t]+[\w./:-]+)+)/i);
    if (unknown && !result.has(clean(unknown[1])) && !supported.test(unknown[1])) add(unknown[1], '无法识别指定验收命令');
    supported.lastIndex = 0;
  }
  return [...result.values()];
}

export function verifySteps(steps, checks) {
  return checks.map(check => {
    const matched = steps.findLast(step => clean(String(step.command || step.detail || '')
      .replace(/^"?(?:[a-z]:[\\/][^";|&\n]+[\\/])?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-NoProfile\s+)?-Command\s+/i, '')
      .replace(/^"(.+)"$/, '$1')) === check.command);
    const passed = matched?.status === 'done' && matched.exitCode === 0;
    return { ...check, stepId: matched?.id, exitCode: matched?.exitCode ?? null,
      status: passed && !check.reason ? 'passed' : matched?.exitCode ? 'failed' : 'pending',
      reason: check.reason || (passed ? '' : matched ? '未取得成功退出码' : '缺少指定命令的回执') };
  });
}

function runner(check) {
  const { program, args } = check;
  if (check.reason || args.some(arg => arg.includes('..') || path.isAbsolute(arg))) return null;
  if (program === 'node' && args.length === 1 && /^[\w./-]+\.[cm]?js$/.test(args[0])) {
    return [process.execPath, args];
  }
  if (program === 'node' && args[0] === '--test' && args.slice(1).every(arg => /^[\w./-]+\.[cm]?js$/.test(arg))) {
    return [process.execPath, args];
  }
  if (['npm','pnpm','yarn'].includes(program) && /^(?:run )?test(?:[:_-][\w-]+)?$/.test(args.join(' '))) {
    const win = process.platform === 'win32';
    if (program === 'npm' && win) {
      const cli = path.join(path.dirname(process.execPath),'node_modules','npm','bin','npm-cli.js');
      if (existsSync(cli)) return [process.execPath,[cli,...args]];
    }
    // No shell substitution. Only fixed script names are supported on Windows.
    if (win) {
      const bin = (process.env.PATH || '').split(';').filter(path.isAbsolute)
        .map(dir=>path.join(dir,program+'.cmd')).find(candidate=>existsSync(candidate) && !/[&|%!"^<>]/.test(candidate));
      if (!bin) return null;
      return [path.join(process.env.SystemRoot,'System32','cmd.exe'), ['/d','/c',bin,...args]];
    }
    return [program,args];
  }
  if (['pytest','python','python3'].includes(program)) {
    const options = program === 'pytest' ? args : args.slice(2);
    if (options.every(arg=>/^(?:-q|-v|-x|--quiet|--verbose|tests?\/?|[\w./-]+\.py(?:::[\w:]+)?)$/.test(arg))) return [program,args];
  }
  if (['cargo','go','bun','mvn','gradle'].includes(program) && args.join(' ')==='test') return [program,args];
  return null;
}

export async function rerunChecks(binding, checks, versions, signal, redact) {
  const reports = [];
  for (const check of checks) {
    signal?.throwIfAborted();
    const invocation = runner(check);
    const report = { ...check, versions, exitCode:null, status:'pending', source:'platform' };
    reports.push(report);
    if (!invocation || check.workspace !== binding.root) {
      report.reason ||= '平台无法独立执行此命令或参数';
      continue;
    }
    await assertWorkspace(binding);
    await matchVersions(binding.root, versions);
    try {
      const [executable, args] = invocation;
      const {stdout,stderr} = await run(executable,args,{
        cwd:binding.root,signal,timeout:60000,windowsHide:true,maxBuffer:1500000,
        env:{...process.env,CI:'1',NO_COLOR:'1',npm_config_offline:'true',npm_config_audit:'false'}
      });
      report.exitCode = 0;
      report.output = redact((stdout + stderr).slice(-650),650);
      report.status = 'passed';
      if (programHasNoTests(check,stdout)) {
        report.status = 'pending';
        report.reason = '未发现实际通过的测试';
      }
    } catch (error) {
      report.exitCode = Number.isInteger(error.code) ? error.code : null;
      report.status = report.exitCode === null ? 'pending' : 'failed';
      report.reason = report.exitCode === null ? '启动受阻或超时 · ' + (error.code || '中断') : '退出码 ' + report.exitCode;
      report.output = redact([error.stdout,error.stderr].filter(Boolean).join('\n').slice(-650),650);
    }
    await assertWorkspace(binding);
    await matchVersions(binding.root, versions);
  }
  return reports;
}

function programHasNoTests(check,stdout) {
  return check.program === 'node' && check.args.includes('--test') && /\b(?:pass|tests) 0\b/.test(stdout);
}
