import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CollabEngine, taskWaves } from '../src/server/orchestrator/collab-engine.mjs';
import { captureTaskFiles, compareTaskFiles, revertTaskFile } from '../src/server/orchestrator/task-files.mjs';
import { CollaborationScheduler, parseTaskGraph } from '../src/server/orchestrator/task-scheduler.mjs';
import { findCleanGitBaseline, createTaskWorktree, applyTaskWorktree, disposeTaskWorktree } from '../src/server/orchestrator/worktree.mjs';
import { NexusStore } from '../src/server/store.mjs';
import { PersistentDaemonPool } from '../src/server/drivers/daemon-pool.mjs';

test('file overlap, device steps and same member cannot share a wave', () => {
  const task = (id, files, assignee) => ({ id, files, assignee, independent: true });
  const tasks = [
    task('A', ['src/a.mjs'], 'codex'), task('B', ['src/b.mjs'], 'agy'),
    task('C', ['SRC/a.mjs'], 'dsh'), task('D', [], 'agy'), task('E', ['src'], 'codex'),
    task('F', ['src/lib/c.mjs'], 'agy'), task('G', ['readme.md'], 'agy')
  ];
  assert.deepEqual(taskWaves(tasks, 'workspace').map((wave) => wave.map((entry) => entry.id)),
    [['A', 'B'], ['C'], ['D'], ['E'], ['F'], ['G']]);
});

test('Codex execution and discussion use separate sandbox sessions at selected effort', async () => {
  const pool = Object.create(PersistentDaemonPool.prototype);
  pool.roomSessions = new Map();
  pool.codexThreadModels = new Map();
  pool.codexTurnListeners = new Map();
  pool.activeCodexTurns = new Map();
  pool.status = { codex: { selectedModel: 'mock', selectedEffort: 'high', models: [] } };
  const calls = [];
  const client = {
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'thread/start') return { model: params.model, thread: { id: 'thread-' + calls.length } };
      if (method === 'turn/start') {
        setImmediate(() => pool.codexTurnListeners.get(params.threadId)('turn/completed', { turn: { status: 'completed' } }));
        return { turn: { id: 'turn' } };
      }
    }
  };
  for (const fullAccess of [false, true, true]) {
    await pool._runCodexServerTurn({ client, roomId: 'R', prompt: 'test', workspaceDir: '.', collaboration: true, fullAccess });
  }
  assert.deepEqual(calls.filter((call) => call.method === 'thread/start').map(({ params }) => params.sandbox),
    ['read-only', 'danger-full-access']);
  assert.deepEqual(calls.filter((call) => call.method === 'turn/start').map(({ params }) => params.effort),
    ['high', 'high', 'high']);
  for (const call of calls.filter(c => c.method === 'turn/start')) {
    assert.match(call.params.input[0].text, /已返回会话型号 mock/);
  }
});

test('a queued message survives an active turn and a blocked task is not marked done', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'nexus-collab-'));
  const store = new NexusStore(base);
  try {
    await store.init();
    const room = await store.createRoom({ mode: 'collab' });
    const calls = [];
    const daemonPool = {
      getModelDisplayLabel: () => 'Mock',
      async runTurn(options) {
        calls.push(options);
        if (calls.length === 1) {
          await delay(25);
          return { text: '<TASKS_JSON>[{"title":"装包","description":"装包并核验","assignee":"codex"}]</TASKS_JSON>' };
        }
        if (calls.length === 2) {
          options.onStreamUpdate({ stepUpdate: { id: 'usb', status: 'error', detail: '设备查询', output: 'blocked' } });
          return { text: '未启动 [[RESULT: blocked]]' };
        }
        return { text: '收到。[[NEXT: done]]' };
      }
    };
    const engine = new CollabEngine({ researchProject: async () => ({ queries: [] }),
      store, daemonPool, arsenal: { formatSharedArsenalPrompt: () => '' }
    });
    await engine.handleUserMessage(room.id, { content: '把 APK 装到手机' });
    const queued = await engine.handleUserMessage(room.id, { content: '补充说明', dispatchStyle: 'roundtable' });
    assert.equal(queued.queued, true);
    for (let count = 0; engine.isRoomBusy(room.id) && count < 250; count++) await delay(10);
    assert.equal(engine.isRoomBusy(room.id), false);
    assert.equal(room.tasks[0]?.status, 'failed');
    assert.deepEqual(calls.map((call) => call.fullAccess), [false, true, false, false, false, false]);
    assert.equal(new Set(calls.slice(2, 5).map((call) => call.agentId)).size, 3);
    assert.match(calls[5].prompt, /综合有效观点/);
    assert.ok(room.messages.some((message) => message.content === '补充说明'));
    assert.ok(room.messages.some((message) => message.statusText === '工具执行失败'));
  } finally {
    await store.flush(true);
    await rm(base, { recursive: true, force: true });
  }
});

test('file rollback restores the snapshot and rejects newer user edits', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'nexus-file-change-'));
  try {
    const file = path.join(base, 'feature.js');
    await writeFile(file, 'original\n');
    const before = await captureTaskFiles(base, ['feature.js', '../unrelated.js']);
    assert.equal(before.size, 1);
    await writeFile(file, 'agent edit\n');
    const [change] = await compareTaskFiles(base, before);
    await writeFile(file, 'user edit after task\n');
    await assert.rejects(revertTaskFile(base, change), /又有变化/);
    assert.equal(await readFile(file, 'utf8'), 'user edit after task\n');
    await writeFile(file, 'agent edit\n');
    await revertTaskFile(base, change);
    assert.equal(await readFile(file, 'utf8'), 'original\n');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('task scheduler overlaps three independent seats, skips failed dependencies, and continues unaffected work', async () => {
  const scheduler = new CollaborationScheduler();
  const graph = parseTaskGraph([
    { key: 'logic', title: 'Logic', description: 'logic', files: ['logic.js'], independent: true, assignee: 'codex' },
    { key: 'ui', title: 'UI', description: 'UI', files: ['ui.js'], independent: true, assignee: 'agy' },
    { key: 'test', title: 'Tests', description: 'fixture tests', files: ['test.js'], independent: true, assignee: 'dsh' },
    { key: 'needsUI', title: 'Integration', description: 'browser integration', dependsOn: ['ui'], assignee: 'agy' },
    { key: 'next', title: 'Trace', description: 'logic trace', dependsOn: ['logic'], assignee: 'codex', readOnly: true }
  ], { members: ['codex', 'agy', 'dsh'], coordinator: 'codex', runId: 'R', userText: 'implement dashboard' });
  const log = [];
  await scheduler.run(graph, {
    workspace: '.', signal: new AbortController().signal, update: async () => {}, onProgress: () => {},
    execute: async (task) => {
      log.push('start ' + task.title);
      await delay(task.title === 'UI' ? 70 : task.title === 'Tests' ? 100 : 8);
      log.push('end ' + task.title);
      return { status: task.title === 'UI' ? 'failed' : 'done' };
    }
  });
  assert.deepEqual(graph.map((task) => task.status), ['done', 'failed', 'done', 'paused', 'done']);
  assert.ok(log.indexOf('start Tests') < log.indexOf('end Logic'));
  assert.ok(log.indexOf('start Trace') < log.indexOf('end Tests'));
  assert.ok(!log.includes('start Integration'));
});

test('invalid plans reject cycles and duplicate work before sending any execution', () => {
  const choices = { members: ['codex'], coordinator: 'codex', runId: 'R', userText: 'build a view' };
  assert.throws(() => parseTaskGraph([
    { key: 'a', title: 'A', description: 'A', dependsOn: ['b'] },
    { key: 'b', title: 'B', description: 'B', dependsOn: ['a'] }
  ], choices), /循环/);
  assert.throws(() => parseTaskGraph([
    { title: 'A', description: 'same' }, { title: 'A', description: 'same' }
  ], choices), /重复/);
});

test('a rejected peer review causes a bounded repair and successful recheck', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'nexus-review-'));
  const store = new NexusStore(base);
  try {
    await store.init();
    const room = await store.createRoom({ mode: 'collab', workspaceDir: base });
    const calls = [];
    const carrier = {
      getModelDisplayLabel: () => 'Mock',
      async runTurn(options) {
        if (options.prompt.includes('先根据原始需求构造两条')) {
          assert.equal(options.readOnly,true);
          assert.ok(!options.prompt.includes('执行回执'));
          assert.notEqual(options.workspaceDir,base);
          return {text:'[[CASE: empty | no crash]]\n[[CASE: single | first value]]'};
        }
        calls.push({ agentId: options.agentId, readOnly: options.readOnly });
        if (calls.length === 1) return { text: '<TASKS_JSON>[{"title":"UI","description":"Write view JS","files":["view.js"],"assignee":"codex","reviewer":"agy"}]</TASKS_JSON>' };
        if (options.prompt.includes('核对当前工作区的最终集成版本')) {
          const output = execFileSync(process.execPath, ['view.js'], { cwd: options.workspaceDir, encoding: 'utf8' });
          options.onStreamUpdate({ stepUpdate: { id: 'final', command: 'node view.js', status: 'done', exitCode: 0, output } });
          return { text: '[[DELIVERY: pass]] [[VERIFY: node view.js]]' };
        }
        if (!options.readOnly) {
          await writeFile(path.join(options.workspaceDir, 'view.js'), "require('node:assert').equal([].at(0) ?? 'empty', 'empty')");
          execFileSync(process.execPath, ['--check', 'view.js'], { cwd: options.workspaceDir });
          options.onStreamUpdate({ stepUpdate: { id: 'check', detail: 'node --check view.js', status: 'done', exitCode: 0, output: '' } });
          return { text: 'Verified [[RESULT: verified]] [[VERIFY: node --check view.js]]' };
        }
        if (calls.length === 3) return { text: '[[REVIEW: revise]] [[FINDING: Empty view crashes]] [[EVIDENCE: view.js accesses the first value without a guard]]' };
        if (calls.length === 4) return { text: '[[RESPONSE: accept]] [[EVIDENCE: Reproduced on empty input]]' };
        return { text: '[[ACTUAL: no crash]] [[ACTUAL: first value]] [[REVIEW: pass]] [[LESSON: Check empty data with the same handler]]' };
      }
    };
    const engine = new CollabEngine({ researchProject: async () => ({ queries: [] }), store, daemonPool: carrier, arsenal: { formatSharedArsenalPrompt: () => '' } });
    await engine.handleUserMessage(room.id, { content: '完成 UI', dispatchStyle: 'project' });
    for (let i = 0; engine.isRoomBusy(room.id) && i < 250; i++) await delay(10);
    assert.equal(room.tasks[0].status, 'done');
    assert.equal(room.tasks[0].attempt, 2);
    assert.equal(room.tasks[0].challenges[0].cases.length,2);
    assert.equal(room.tasks[0].feedback.at(-1).observations[0].input,'empty');
    assert.equal(room.lastRun.result, 'verified');
    assert.equal(calls.length, 7);
    assert.equal(room.lastRun.lessons[0].agent, "agy");
  } finally {
    await store.flush(true);
    await rm(base, { force: true, recursive: true });
  }
});

test('independent counterevidence preserves an implementation after a third opinion', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'nexus-review-'));
  const store = new NexusStore(base);
  try {
    await store.init();
    const room = await store.createRoom({ mode: 'collab', workspaceDir: base });
    const calls = [];
    const carrier = {
      getModelDisplayLabel: () => 'Mock',
      async runTurn(options) {
        if (options.prompt.includes('先根据原始需求构造两条')) {
          assert.equal(options.readOnly,true);
          assert.ok(!options.prompt.includes('执行回执'));
          assert.notEqual(options.workspaceDir,base);
          return {text:'[[CASE: empty | no crash]]\n[[CASE: single | first value]]'};
        }
        calls.push({ agentId: options.agentId, readOnly: options.readOnly });
        if (calls.length === 1) return { text: '<TASKS_JSON>[{"title":"UI","description":"Write view JS","files":["view.js"],"assignee":"codex","reviewer":"agy"}]</TASKS_JSON>' };
        if (options.prompt.includes('核对当前工作区的最终集成版本')) {
          const output = execFileSync(process.execPath, ['view.js'], { cwd: options.workspaceDir, encoding: 'utf8' });
          options.onStreamUpdate({ stepUpdate: { id: 'final', command: 'node view.js', status: 'done', exitCode: 0, output } });
          return { text: '[[DELIVERY: pass]] [[VERIFY: node view.js]]' };
        }
        if (!options.readOnly) {
          await writeFile(path.join(options.workspaceDir, 'view.js'), "require('node:assert').equal([].at(0) ?? 'empty', 'empty')");
          execFileSync(process.execPath, ['--check', 'view.js'], { cwd: options.workspaceDir });
          options.onStreamUpdate({ stepUpdate: { id: 'check', detail: 'node --check view.js', status: 'done', exitCode: 0, output: '' } });
          return { text: 'Verified [[RESULT: verified]] [[VERIFY: node --check view.js]]' };
        }
        if (calls.length === 3) return { text: '[[REVIEW: revise]] [[FINDING: Empty view crashes]] [[EVIDENCE: view.js accesses the first value without a guard]]' };
        if (calls.length === 4) return { text: '[[RESPONSE: dispute]] [[EVIDENCE: Entry guard prevents the empty call]]' };
        return { text: '[[DECISION: retain]] [[EVIDENCE: Entry guard meets acceptance criteria]]' };
      }
    };
    const engine = new CollabEngine({ researchProject: async () => ({ queries: [] }), store, daemonPool: carrier, arsenal: { formatSharedArsenalPrompt: () => '' } });
    await engine.handleUserMessage(room.id, { content: '完成 UI', dispatchStyle: 'project' });
    for (let i = 0; engine.isRoomBusy(room.id) && i < 250; i++) await delay(10);
    assert.equal(room.tasks[0].status, 'done');
    assert.equal(room.tasks[0].attempt, 1);
    assert.equal(room.lastRun.result, 'verified');
    assert.equal(calls.length, 6);
    assert.equal(calls[4].agentId, 'dsh');
    assert.deepEqual(room.tasks[0].feedback.map(entry => entry.verdict), ['revise', 'dispute', 'retain']);
  } finally {
    await store.flush(true);
    await rm(base, { force: true, recursive: true });
  }
});

test('parallel task worktrees have distinct Git bookkeeping names',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'nexus-worktrees-'));
  const git=(...args)=>execFileSync('git',args,{cwd:root,windowsHide:true,stdio:'ignore'});
  const trees=[];
  t.after(async()=>{
    for(const tree of trees)await disposeTaskWorktree(root,tree);
    await rm(root,{recursive:true,force:true});
  });
  git('init','-q');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','initial');
  const sha=await findCleanGitBaseline(root);
  // A failed registration must not poison subsequent concurrent requests.
  const miss=assert.rejects(createTaskWorktree(root,'0'.repeat(40)));
  const result=await Promise.allSettled(Array.from({length:3},async()=>trees.push(await createTaskWorktree(root,sha))));
  await miss;
  for(const r of result)if(r.status==='rejected')throw r.reason;
  assert.equal(new Set(trees.map(tree=>path.basename(tree.directory))).size,3);
});

test('worktree applies only declared changes and preserves a user edit made during execution', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'nexus-git-'));
  const git = (...args) => execFileSync('git', args, { cwd: base, windowsHide: true, stdio: 'ignore' });
  let worktree;
  try {
    git('init', '-q');
    await writeFile(path.join(base, 'feature.js'), 'base\n');
    git('add', 'feature.js');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'test');
    const baseline = await findCleanGitBaseline(base);
    assert.ok(baseline);
    worktree = await createTaskWorktree(base, baseline);
    await writeFile(path.join(worktree.directory, 'feature.js'), 'candidate\n');
    await writeFile(path.join(worktree.directory, 'other.js'), 'outside\n');
    await assert.rejects(applyTaskWorktree(base, worktree, ['feature.js']), /超出任务范围/);
    await rm(path.join(worktree.directory, 'other.js'));
    await writeFile(path.join(base, 'feature.js'), 'user changed\n');
    await assert.rejects(applyTaskWorktree(base, worktree, ['feature.js']), /已有新改动/);
    assert.equal(await readFile(path.join(base, 'feature.js'), 'utf8'), 'user changed\n');
    await writeFile(path.join(base, 'feature.js'), 'base\n');
    assert.deepEqual(await applyTaskWorktree(base, worktree, ['feature.js']), ['feature.js']);
    assert.match(await readFile(path.join(base, 'feature.js'), 'utf8'), /candidate/);
  } finally {
    if (worktree) await disposeTaskWorktree(base, worktree);
    await rm(base, { recursive: true, force: true });
  }
});

test('pause holds queued cards and an idle member can claim independent work', async () => {
  const scheduler = new CollaborationScheduler();
  const graph = parseTaskGraph([
    { key: 'a', title: 'A', description: 'first', files: ['a.js'], independent: true, assignee: 'codex' },
    { key: 'b', title: 'B', description: 'second', files: ['b.js'], independent: true, assignee: 'codex' }
  ], { members: ['codex', 'dsh'], coordinator: 'codex', runId: 'R', userText: 'build' });
  let paused = true;
  const claimed = [];
  const run = scheduler.run(graph, {
    workspace: '.', signal: new AbortController().signal, update: async () => {}, onProgress: () => {},
    members: ['codex', 'dsh'], isPaused: () => paused,
    execute: async (task) => {
      claimed.push(task.assignee);
      await delay(20);
      return { status: 'done' };
    }
  });
  await delay(10);
  assert.equal(graph[0].waitReason, '派单已暂停');
  assert.equal(claimed.length, 0);
  paused = false;
  await run;
  assert.deepEqual(claimed, ['codex', 'dsh']);
});
