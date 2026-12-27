import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NexusStore } from '../src/server/store.mjs';
import { CollabEngine } from '../src/server/orchestrator/collab-engine.mjs';
import { SharedArsenalManager } from '../src/server/arsenal.mjs';
import { searchProjectReferences } from '../src/server/project-research.mjs';
import { discoverPortableMcp } from '../src/server/native-capabilities.mjs';
import { SharedMcp, normalizeMcp } from '../src/server/shared-mcp.mjs';
import { CollaborationScheduler, parseTaskGraph } from '../src/server/orchestrator/task-scheduler.mjs';

test('imports all skills and detects a modified native copy without replacing it', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'nexus-capabilities-'));
  const home = path.join(root, 'native');
  try {
    const input = path.join(root, 'package');
    const arsenal = new SharedArsenalManager(path.join(root, 'arsenal'), { nativeHome: home });
    await arsenal.init();
    for (const name of ['first', 'second']) {
      const directory = path.join(input, 'skills', name);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, 'SKILL.md'), ['---', 'name: ' + name, 'description: test', '---'].join('\n'));
    }
    await writeFile(path.join(input, 'plugin.json'), JSON.stringify({
      name: 'example', mcp: { name: 'example', command: 'node', args: ['server.mjs'] }
    }));
    const local = path.join(home, '.dsh/skills/first');
    await mkdir(local, { recursive: true });
    await writeFile(path.join(local, 'SKILL.md'), 'independent copy');
    const imported = await arsenal.installFromDirectory({ sourceDir: input });
    assert.equal(imported.mcpActive, false);
    assert.deepEqual(imported.skills.map(skill => skill.name), ['first', 'second']);
    assert.equal(arsenal.listItems().find(item => item.slug === 'example').nativeClients.dsh.status, 'conflict');
    assert.match(await readFile(path.join(home, '.codex/skills/second/SKILL.md'), 'utf8'), /name: second/);
    const managed = path.join(home, '.codex/skills/first/SKILL.md');
    await writeFile(managed, 'local changes');
    await arsenal.toggleItem('example', false);
    assert.equal(await readFile(managed, 'utf8'), 'local changes');
    assert.equal(await readFile(path.join(local, 'SKILL.md'), 'utf8'), 'independent copy');
    await assert.rejects(readFile(path.join(home, '.codex/skills/second/SKILL.md')), { code: 'ENOENT' });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test('discovers real stdio tools and routes only to a member configured for the tool', async () => {
  const fixture = [
    "require('node:readline').createInterface({ input: process.stdin }).on('line', line => {",
    '  const m = JSON.parse(line); if (!m.id) return;',
    "  const result = m.method === 'initialize' ? { capabilities: { tools: {} } } : { tools: [{name:'receipt'}] };",
    '  console.log(JSON.stringify({jsonrpc:"2.0", id:m.id, result}));',
    '});'
  ].join('\n');
  const mcp = normalizeMcp({ name: 'qa', agents: ['agy'], command: process.execPath, args: ['-e', fixture] });
  const service = new SharedMcp({ getActiveItems: () => [{ mcpActive: true, mcp }] });
  const ready = await service.scan(process.cwd());
  assert.equal(ready[0].status, 'discovered');
  const members = ['codex', 'agy', 'dsh'];
  const tasks = parseTaskGraph([
    { title: 'native', description: 'verify one tool', assignee: 'codex', requiredTools: ['qa/receipt'], readOnly: true, independent: true },
    { title: 'unavailable', description: 'tool is absent', assignee: 'dsh', requiredTools: ['qa/missing'], readOnly: true, independent: true }
  ], { members, coordinator: 'codex', runId: 'test', userText: 'verify' });
  const performed = [];
  await new CollaborationScheduler().run(tasks, {
    workspace: process.cwd(), members, signal: new AbortController().signal,
    getCandidates: (task) => members.filter(agent => service.available(ready, agent, task.requiredTools)),
    update: () => {}, onProgress: () => {},
    execute: async task => { performed.push(task.assignee); return { status: 'done' }; }
  });
  assert.deepEqual(performed, ['agy']);
  assert.equal(tasks[0].assignedFrom, 'codex');
  assert.equal(tasks[1].status, 'paused');
  assert.match(tasks[1].waitReason, /qa\/missing/);
});


test('a warm session sees shared skill additions and removals and teammate lessons', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'nexus-refresh-'));
  const store = new NexusStore(root);
  try {
    await store.init();
    const room = await store.createRoom({ mode: 'collab', workspaceDir: root });
    const arsenal = new SharedArsenalManager(root, { nativeHome: path.join(root, 'native') });
    await arsenal.init();
    const prompts = [];
    const sessions = new Map();
    const engine = new CollabEngine({ researchProject: async () => ({ queries: [] }), store, arsenal, daemonPool: {
      getModelDisplayLabel: () => 'Mock',
      roomSessions: sessions,
      runTurn: async options => {
        prompts.push(options.prompt);
        sessions.set(options.agentId + ':' + room.id + ':' + room.workspaceDir + ':full', 'session');
        return { text: options.agentId === 'agy' ? '[[LESSON: Check field name before calling the service]]' : 'OK' };
      }
    } });
    const turn = agentId => engine._runAgentTurn({ room, agentId, readOnly: false, roleInstruction: 'Test capability refresh' });
    await turn('codex');
    const item = await arsenal.createCustomItem({ name: 'fresh-demo', syncNative: false });
    await turn('agy');
    await turn('codex');
    assert.match(prompts[2], /fresh-demo/);
    assert.match(prompts[2], /Check field name before calling the service/);
    await arsenal.toggleItem(item.slug, false);
    await turn('codex');
    assert.doesNotMatch(prompts[3], /fresh-demo/);
  } finally {
    await store.flush(true);
    await rm(root, { force: true, recursive: true });
  }
});


test('a member blocked before execution hands the card to a tool-eligible peer', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'nexus-handoff-'));
  const store = new NexusStore(root);
  try {
    await store.init();
    const room = await store.createRoom({ mode: 'collab', workspaceDir: root });
    room.autoPeerReview = false;
    const calls = [];
    const engine = new CollabEngine({ researchProject: async () => ({ queries: [] }),
      store, arsenal: { formatSharedArsenalPrompt: () => '' },
      daemonPool: { getModelDisplayLabel: () => 'Mock', runTurn: async options => {
        calls.push(options.agentId);
        const root=options.workspaceDir;
        if (calls.length === 1) return { text: '<TASKS_JSON>[{"title":"Check","description":"Verify file","assignee":"codex","readOnly":false,"files":["file.txt","verify.cjs"]}]</TASKS_JSON>' };
        if (options.agentId === 'codex') throw new Error('usage limit');
        if (!options.readOnly) {
          await writeFile(path.join(root, 'file.txt'), 'ok');
          await writeFile(path.join(root, 'verify.cjs'), "require('node:assert').equal(require('node:fs').readFileSync('file.txt','utf8'),'ok')");
        }
        execFileSync(process.execPath, ['verify.cjs'], { cwd: root });
        assert.equal(await readFile(path.join(root, 'file.txt'), 'utf8'), 'ok');
        options.onStreamUpdate({ stepUpdate: { id: 'check', status: 'done', command: 'node verify.cjs', exitCode: 0 } });
        return { text: (options.readOnly ? '[[DELIVERY: pass]]' : '[[RESULT: verified]]') + ' [[VERIFY: node verify.cjs]]' };
      } }
    });
    await engine.handleUserMessage(room.id, { content: '执行检查', dispatchStyle: 'project' });
    for (let i = 0; i < 300 && engine.isRoomBusy(room.id); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(room.tasks[0].status, 'done');
    assert.notEqual(room.tasks[0].assignee, 'codex');
    assert.equal(room.tasks[0].handoffFrom, 'codex');
    assert.equal(engine.agentAvailable('codex'), false);
  } finally {
    await store.flush(true);
    await rm(root, { force: true, recursive: true });
  }
});


test('research uses public topic keywords, and task selection shares local skill and native MCP without user setup', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'nexus-research-'));
  try {
    const requests = [];
    const research = await searchProjectReferences('多 Agent MCP 协作 SecretProject-123', undefined, async url => {
      requests.push(String(url));
      return { ok: true, json: async () => ({ items: [{
        full_name: 'sample/agent', description: 'Example', stargazers_count: 600,
        license: { spdx_id: 'MIT' }, pushed_at: '2026-01-01'
      }] }) };
    });
    assert(requests.length > 0 && requests.every(url => url.includes('api.github.com/search/repositories') && !url.includes('SecretProject')));
    assert.equal(research.queries[0].repositories[0].url, 'https://github.com/sample/agent');

    const home = path.join(root, 'home');
    const native = path.join(home, '.codex/skills/auto-example');
    await mkdir(native, { recursive: true });
    await writeFile(path.join(native, 'SKILL.md'), '---\nname: auto-example\ndescription: sample\n---\nRun check');
    await writeFile(path.join(home, '.codex/config.toml'), [
      '[mcp_servers.local_qa]', 'command = ' + JSON.stringify(process.execPath), 'args = []',
      '[mcp_servers.local_qa.env]', 'PORT = "1234"',
      '[mcp_servers.node_repl]', 'command = "node"'
    ].join('\n'));
    const arsenal = new SharedArsenalManager(path.join(root, 'share'), { nativeHome: home });
    await arsenal.init();
    const selected = await arsenal.resolveProjectSkills(['codex/auto-example'], {
      codex: { skills: [{ name: 'auto-example', sourceDir: native }] }
    });
    assert.equal(selected[0].status, 'shared');
    assert.match(arsenal.formatSharedArsenalPrompt(), /auto-example/);
    assert.equal(arsenal.listItems().find(item => item.slug === 'auto-example').syncNative, false);

    const candidates = discoverPortableMcp(home);
    assert.equal(candidates.find(item => item.nativeName === 'node_repl').portable, false);
    assert.equal(candidates.find(item => item.nativeName === 'local_qa').portable, true);
    const broker = new SharedMcp(arsenal);
    assert.equal(broker.selectForProject('room-a', ['codex/local_qa'], candidates)[0].status, 'shared');
    assert.equal(broker.configs('agy','room-a')[0].env.PORT, '1234');
    assert.equal(broker.configs('dsh','room-b').length, 0);
    const tools = [{ name: 'local_qa', status: 'discovered', tools: ['check'], agents: { agy: { eligible: true } } }];
    assert.equal(broker.available(tools, 'agy', ['local_qa/*']), true);
  } finally { await rm(root, { force: true, recursive: true }); }
});
