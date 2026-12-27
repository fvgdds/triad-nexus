import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NexusStore } from '../src/server/store.mjs';
import { CollabEngine } from '../src/server/orchestrator/collab-engine.mjs';
import { fileVersions } from '../src/server/orchestrator/task-files.mjs';

// Only the native agents are simulated. Planning, scheduling, isolated copies,
// Git merges, per-card checks and final Node tests run through the real engine.
async function checkout(t, { independent = true, git = false, failure } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'triad-branches-'));
  const store = new NexusStore(root);
  await store.init();
  const room = store.getRoom('room-main-collab');
  const workspace = room.workspaceDir;
  const target = file => path.join(workspace, file);
  t.after(async () => {
    await store.flush(true);
    const temp = await realpath(tmpdir());
    for (const { candidateDirectory: dir } of room.tasks) {
      if (dir && path.dirname(dir) === temp && path.basename(dir).startsWith('triad-copy-')) {
        await rm(dir, { recursive: true, force: true, maxRetries: 3 });
      }
    }
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await store.updateRoomConfig(room.id, {
    memberIds: ['codex', 'agy', 'dsh'], pinnedCommanderId: 'codex', autoPeerReview: false
  });
  const helpers = `import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    const read = file => readFileSync(file, 'utf8').trim();
    const json = file => JSON.parse(read(file));`;
  const checks = {
    rate: "assert.equal(json('rates.json').unit, 135);",
    order: "assert.equal(json('order.json').total, json('rates.json').unit * 3);",
    guide: "assert.equal(read('guide.md'), 'Prices in cents');"
  };
  await writeFile(target('rates.json'), '{"unit":110}');
  for (const [key, check] of Object.entries(checks)) {
    await writeFile(target(key + '.mjs'), helpers + '\n' + check);
  }
  await writeFile(target('checkout.test.mjs'), helpers + `
    import test from 'node:test';
    test('checkout with updated rates', () => { ${Object.values(checks).join('\n')} });`);
  if (git) {
    const run = (...args) => execFileSync('git', args, { cwd: workspace, windowsHide: true, stdio: 'ignore' });
    run('init', '-q');
    run('add', '.');
    run('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial');
  }
  const cards = [
    { key: 'rate', title: '调价', description: '更新单价。', assignee: 'codex', files: ['rates.json'] },
    { key: 'guide', title: '说明', description: '补充金额单位。', assignee: 'agy', files: ['guide.md'] },
    { key: 'order', title: '结算', description: '计算三件总价。', assignee: 'dsh', files: ['order.json'],
      dependsOn: ['rate'], independent }
  ].map(card => ({ independent: true, dependsOn: [], acceptance: 'node ' + card.key + '.mjs', ...card }));
  const task = key => room.tasks.find(item => item.requirementKey === key);
  const guideStarted = Promise.withResolvers();
  const releaseGuide = Promise.withResolvers();
  const idle = Promise.withResolvers();
  const events = [];
  // Release the slow branch on a real scheduling decision. The previous bug
  // produces a lock wait here and fails the event-order assertion immediately.
  store.on('event', event => {
    if (event.type === 'room:phase' && event.phase === 'idle') idle.resolve();
    if (event.type !== 'tasks:updated') return;
    const order = task('order');
    if (order?.waitReason?.includes('等待同一工作区')) releaseGuide.resolve('locked');
    if (['done', 'failed', 'paused', 'unknown', 'revise'].includes(order?.status)) {
      releaseGuide.resolve(order.status);
    }
  });
  const file = (file, content) => ({ text: '<FILES_JSON>' + JSON.stringify([{ file, content }]) + '</FILES_JSON>' });
  const invokeAgent = async ({ agentId, workspaceDir, prompt }) => {
    const role = room.messages.findLast(m => m.streaming && m.senderId === agentId)?.roleTag;
    if (role === '拆分任务') return { text: '<TASKS_JSON>' + JSON.stringify(cards) + '</TASKS_JSON>' };
    if (role === '执行 · 说明') {
      guideStarted.resolve();
      events.push('guide:' + await releaseGuide.promise);
      return file('guide.md', 'Prices in cents');
    }
    if (role === '执行 · 调价') {
      await guideStarted.promise;
      return file('rates.json', '{"unit":135}');
    }
    if (role === '执行 · 结算') {
      const rate = await readFile(path.join(workspaceDir, 'rates.json'), 'utf8');
      const merged = await readFile(target('rates.json'), 'utf8');
      events.push([task('rate').status, JSON.parse(merged).unit, JSON.parse(rate).unit, prompt.includes(rate)]);
      if (failure === 'user-edit') await writeFile(target('order.json'), 'user version');
      return file('order.json', JSON.stringify({ total: JSON.parse(rate).unit * (failure === 'wrong-total' ? 2 : 3) }));
    }
    if (role === '集成验收') {
      events.push('integration');
      return { text: '[[DELIVERY: pass]] [[EVIDENCE: rates.json 单价 135，order.json 三件合计 405，guide.md 标明单位]]' };
    }
    throw Error('意外调用 ' + role);
  };
  const engine = new CollabEngine({
    store, invokeAgent, arsenal: { formatSharedArsenalPrompt: () => '' },
    discoverNativeServices: () => [], researchProject: async () => ({ queries: [] })
  });
  t.signal.addEventListener('abort', () => {
    if (engine.isRoomBusy(room.id)) engine.abortRoom(room.id);
    guideStarted.resolve();
    releaseGuide.resolve('aborted');
  }, { once: true });
  await engine.handleUserMessage(room.id, {
    dispatchStyle: 'project',
    content: '交付 rates.json、order.json 和 guide.md。禁止联网。禁止转派。必须通过 node --test checkout.test.mjs。'
  });
  await idle.promise;
  assert.equal(engine.isRoomBusy(room.id), false);
  assert.equal(engine.scheduler.active.size, 0);
  assert.equal(engine.scheduler.turns.size, 0);
  return { workspace, target, task, events, run: room.lastRun };
}

test('显式独立的下游读取已合入的调价版本，无需等待无关的说明任务', { timeout: 30000 }, async t => {
  const { workspace, task, events, run } = await checkout(t, { git: true });
  assert.equal(run.result, 'verified', run.summary);
  assert.deepEqual(events, [['done', 135, 135, true], 'guide:done', 'integration']);
  assert.ok(task('rate').baseline);
  assert.equal(task('order').baseline, null);
  assert.deepEqual(task('order').inputVersions, [{ id: task('rate').id, versions: task('rate').verification.versions }]);
  const versions = await fileVersions(workspace, ['rates.json', 'order.json', 'guide.md']);
  assert.deepEqual(run.integration.versions, versions);
  assert.deepEqual(run.mandatory[0].versions, versions);
  assert.equal(run.mandatory[0].status, 'passed');
  assert.equal(run.mandatory[0].source, 'platform');
});

test('未标独立的下游仍须等同一工作区写锁释放', { timeout: 30000 }, async t => {
  const { events, run } = await checkout(t, { independent: false });
  assert.equal(run.result, 'verified', run.summary);
  assert.deepEqual(events, ['guide:locked', ['done', 135, 135, true], 'integration']);
});

for (const failure of ['wrong-total', 'user-edit']) {
  const reason = failure === 'wrong-total' ? '下游金额未通过实测' : '用户在下游执行期间改动目标文件';
  test(reason + '时不覆盖正式文件、不放行，其他分支正常交付', { timeout: 30000 }, async t => {
    const { task, target, events, run } = await checkout(t, { failure });
    assert.equal(run.result, 'incomplete', run.summary);
    assert.equal(run.integration, null);
    assert.deepEqual(events[0], ['done', 135, 135, true]);
    assert.equal(task('guide').status, 'done');
    const order = task('order');
    assert.notEqual(order.status, 'done');
    if (failure === 'wrong-total') {
      const draft = JSON.parse(await readFile(path.join(order.candidateDirectory, 'order.json'), 'utf8'));
      assert.equal(draft.total, 270);
      assert.equal(order.status,'failed');
      assert.match(order.waitReason,/node order\.mjs/);
      assert.ok(order.checks.some(c=>c.command==='node order.mjs' && c.status==='failed'));
      await assert.rejects(readFile(target('order.json')), { code: 'ENOENT' });
    } else {
      assert.equal(order.verification.command, 'node order.mjs');
      assert.match(order.waitReason, /并发变更/);
      assert.equal(await readFile(target('order.json'), 'utf8'), 'user version');
    }
  });
}
