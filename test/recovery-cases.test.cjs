'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {FORMAT,recover} = require('../src/server/recovery.cjs');
const blank = () => ({version:3,rooms:[],charter:{agents:{}},agentRuntime:{}});
test('state format',()=>assert.equal(FORMAT,3));
test('absent state',()=>assert.equal(recover({},100),null));
test('old empty snapshot remains accessible',()=>{
  const r=recover({main:null,bak:blank()},100);
  assert.equal(r.source,'bak');
  assert.deepEqual(r.invalid,['main']);
  assert.deepEqual(r.state.rooms,[]);
});
test('restart after interruption',()=>{
  const s=blank();
  s.rooms.push({id:'one',workspaceDir:'lab',progress:{runId:'run'},tasks:[{id:'id',status:'review'}]});
  const r=recover({main:s},123);
  assert.equal(r.state.rooms[0].lastRun.finishedAt,123);
  assert.equal(r.state.rooms[0].tasks[0].status,'unknown');
  assert.equal(s.rooms[0].tasks[0].status,'review');
});


// 按同一组输入复现原有行为差异
;{
  const test = require('node:test');
  const assert = require('node:assert/strict');
  const api = require("../src/server/recovery.cjs");
  assert.ok(Object.hasOwn(api, "recover"), "缺少具名导出");
  test("回归 · recover · 1", () => {
    const args = JSON.parse("[{\"main\":{\"charter\":{\"agents\":{}},\"agentRuntime\":{\"agy\":{\"lastActiveAt\":0},\"codex\":{\"lastActiveAt\":false},\"dsh\":{\"lastActiveAt\":\"\"}},\"rooms\":[]},\"tmp\":null,\"prev\":{\"version\":4,\"charter\":{\"agents\":{}},\"agentRuntime\":{},\"rooms\":[]}},0]");
    const input = structuredClone(args);
    const actual = api["recover"](...input);
    assert.deepStrictEqual(actual, JSON.parse("{\"source\":\"main\",\"state\":{\"charter\":{\"agents\":{}},\"agentRuntime\":{\"agy\":{\"status\":\"idle\",\"currentAction\":null,\"lastActiveAt\":0},\"codex\":{\"status\":\"idle\",\"currentAction\":null,\"lastActiveAt\":false},\"dsh\":{\"status\":\"idle\",\"currentAction\":null,\"lastActiveAt\":\"\"}},\"rooms\":[],\"version\":3},\"invalid\":[\"tmp\",\"prev\"]}"));
    assert.deepStrictEqual(input, args, '输入被修改');
  });
  test("回归 · recover · 2", () => {
    const args = JSON.parse("[{\"main\":{\"charter\":{\"agents\":{}},\"agentRuntime\":{},\"rooms\":[{\"id\":\"r\",\"workspaceDir\":\"w\",\"tasks\":null}]},\"bak\":{\"version\":1,\"charter\":{\"agents\":{}},\"agentRuntime\":{},\"rooms\":[{\"id\":\"__proto__\",\"workspaceDir\":\" 实验室 \",\"progress\":{\"runId\":\"a\",\"extra\":0},\"messageQueue\":[{\"id\":\"q\",\"body\":\"请求\"}],\"interruptedQueue\":[{\"id\":\"old\"}]}]},\"prev\":false},25]");
    const input = structuredClone(args);
    const actual = api["recover"](...input);
    assert.deepStrictEqual(actual, JSON.parse("{\"source\":\"bak\",\"state\":{\"version\":3,\"charter\":{\"agents\":{}},\"agentRuntime\":{\"agy\":{\"status\":\"idle\",\"currentAction\":null,\"lastActiveAt\":null},\"codex\":{\"status\":\"idle\",\"currentAction\":null,\"lastActiveAt\":null},\"dsh\":{\"status\":\"idle\",\"currentAction\":null,\"lastActiveAt\":null}},\"rooms\":[{\"id\":\"__proto__\",\"workspaceDir\":\" 实验室 \",\"progress\":null,\"messageQueue\":[],\"interruptedQueue\":[{\"id\":\"q\",\"body\":\"请求\"}],\"lastRun\":{\"runId\":\"a\",\"extra\":0,\"result\":\"interrupted\",\"finishedAt\":25,\"summary\":\"服务中断。保留已有回执，执行中的任务需先核实。\"},\"phase\":\"idle\",\"sessions\":{},\"telemetry\":[],\"tasks\":[],\"messages\":[]}]},\"invalid\":[\"main\",\"prev\"]}"));
    assert.deepStrictEqual(input, args, '输入被修改');
  });
  test("回归 · recover · 3", () => {
    const args = JSON.parse("[{\"tmp\":{\"charter\":{\"agents\":{}},\"agentRuntime\":{},\"rooms\":[{\"id\":\"r\",\"workspaceDir\":\"w\",\"tasks\":[{\"id\":\"x\",\"status\":\"pending\",\"changedFiles\":[null]},{\"id\":\"y\",\"status\":\"done\",\"changedFiles\":[]}],\"messages\":[{\"id\":\"x\",\"streaming\":true,\"steps\":[{\"status\":\"running\"},{\"status\":\"done\"}]},{\"id\":\"y\",\"streaming\":false,\"steps\":[{\"status\":\"running\"}]}],\"lastRun\":{\"finishedAt\":7},\"interruptedQueue\":[{\"id\":\"saved\"}],\"messageQueue\":[]}]}},9007199254740991]");
    const input = structuredClone(args);
    const actual = api["recover"](...input);
    assert.deepStrictEqual(actual, JSON.parse("{\"source\":\"tmp\",\"state\":{\"charter\":{\"agents\":{}},\"agentRuntime\":{\"agy\":{\"status\":\"idle\",\"currentAction\":null,\"lastActiveAt\":null},\"codex\":{\"status\":\"idle\",\"currentAction\":null,\"lastActiveAt\":null},\"dsh\":{\"status\":\"idle\",\"currentAction\":null,\"lastActiveAt\":null}},\"rooms\":[{\"id\":\"r\",\"workspaceDir\":\"w\",\"tasks\":[{\"id\":\"x\",\"status\":\"paused\",\"changedFiles\":[null],\"resultSummary\":\"服务中断，需核实已有结果\",\"snapshotExpired\":true},{\"id\":\"y\",\"status\":\"done\",\"changedFiles\":[]}],\"messages\":[{\"id\":\"x\",\"streaming\":false,\"steps\":[{\"status\":\"unknown\"},{\"status\":\"done\"}],\"statusText\":\"服务中断 · 结果待核实\"},{\"id\":\"y\",\"streaming\":false,\"steps\":[{\"status\":\"running\"}]}],\"lastRun\":{\"finishedAt\":7},\"interruptedQueue\":[{\"id\":\"saved\"}],\"messageQueue\":[],\"phase\":\"idle\",\"progress\":null,\"sessions\":{},\"telemetry\":[]}],\"version\":3},\"invalid\":[]}"));
    assert.deepStrictEqual(input, args, '输入被修改');
  });
  test("回归 · recover · 4", () => {
    const args = JSON.parse("[{\"main\":{\"charter\":{\"agents\":{}},\"agentRuntime\":{},\"rooms\":[{\"id\":\"a\",\"workspaceDir\":\"x\"},{\"id\":\"a\",\"workspaceDir\":\"y\"}]},\"bak\":{\"charter\":{\"agents\":{}},\"agentRuntime\":{},\"rooms\":[{\"id\":\"x\",\"workspaceDir\":\"w\",\"messages\":[{\"id\":\"m\",\"steps\":[null]}]}]}},1]");
    const input = structuredClone(args);
    const actual = api["recover"](...input);
    assert.deepStrictEqual(actual, JSON.parse("null"));
    assert.deepStrictEqual(input, args, '输入被修改');
  });
  test("回归 · recover · 5", () => {
    const args = JSON.parse("[{\"main\":{\"charter\":{\"agents\":{}},\"agentRuntime\":{},\"rooms\":[]}},9007199254740992]");
    const input = structuredClone(args);
    const actual = api["recover"](...input);
    assert.deepStrictEqual(actual, JSON.parse("null"));
    assert.deepStrictEqual(input, args, '输入被修改');
  });
}

// 新增回归测试
;{
{
  const test = require('node:test');
  const assert = require('node:assert/strict');
  const { FORMAT, recover } = require('../src/server/recovery.cjs');

  const room = (extra = {}) => ({ id: 'r', workspaceDir: 'lab', ...extra });
  const archive = (rooms = [], extra = {}) => ({
    charter: { agents: {} }, agentRuntime: {}, rooms, ...extra
  });
  const idle = (lastActiveAt = null) => ({
    status: 'idle', currentAction: null, lastActiveAt
  });
  const clone = value => JSON.parse(JSON.stringify(value));

  test('recovery rejects invalid arguments and accepts both safe time endpoints', () => {
    assert.equal(FORMAT, 3);
    for (const files of [null, undefined, false, true, 0, '', 'main', [], () => {}, 1n, Symbol()]) {
      assert.equal(recover(files, 0), null);
    }
    const files = { main: archive([room({ progress: { runId: 'x' } })]) };
    for (const now of [undefined, null, true, false, '0', [], {}, -1, 0.5, NaN,
      Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, 1n, Symbol()]) {
      assert.equal(recover(files, now), null);
    }
    for (const now of [0, Number.MAX_SAFE_INTEGER]) {
      assert.equal(recover(files, now).state.rooms[0].lastRun.finishedAt, now);
    }
    assert.equal(recover({ other: archive(), main: null, tmp: [], prev: 0 }, 1), null);
    assert.equal(recover({ main: {}, tmp: { charter: { agents: {} } },
      bak: { rooms: [], agentRuntime: {} } }, 0), null);
  });

  test('first complete archive wins and all supplied corrupt archives are reported', () => {
    const files = {
      prev: archive([room({ tasks: [{ id: 'a' }, { id: 'a' }] })]),
      bak: archive([], { marker: 'later', modelPrefs: { extra: 1 } }),
      tmp: archive([room()], { version: 1, marker: 'chosen' }),
      main: archive([room(), room({ id: 'bad', messages: [{ id: 'x', steps: [null] }] })]),
      other: null
    };
    const before = clone(files);
    const result = recover(files, 9);
    assert.deepEqual(Object.keys(result).sort(), ['invalid', 'source', 'state']);
    assert.equal(result.source, 'tmp');
    assert.deepEqual(result.invalid, ['main', 'prev']);
    assert.equal(result.state.marker, 'chosen');
    assert.equal(result.state.version, 3);
    assert.equal(Object.hasOwn(result.state, 'modelPrefs'), false);
    assert.deepEqual(result.state.rooms, [{
      id: 'r', workspaceDir: 'lab', phase: 'idle', progress: null,
      sessions: {}, telemetry: [], messageQueue: [], tasks: [], messages: []
    }]);
    assert.deepEqual(files, before);
    assert.deepEqual(recover({ main: archive(), bak: null, prev: false }, 9).invalid, ['bak', 'prev']);
    assert.equal(recover({ prev: archive() }, 0).source, 'prev');
    assert.equal(recover({ main: archive(), tmp: archive(), bak: archive(), prev: archive() }, 0).source, 'main');
  });

  test('archive fields require their specified types and version is never coerced', () => {
    for (const version of [1, 2, 3]) {
      assert.equal(recover({ main: archive([], { version }) }, 0).state.version, 3);
    }
    for (const version of [null, true, false, 0, -1, 1.5, 4, '1', '3', [], {}]) {
      assert.equal(recover({ main: archive([], { version }) }, 0), null);
    }
    for (const key of ['charter', 'agentRuntime', 'rooms']) {
      const state = archive();
      delete state[key];
      assert.equal(recover({ main: state }, 0), null);
    }
    assert.equal(recover({ main: archive([], { charter: {} }) }, 0), null);
    for (const bad of [null, false, true, 0, 1, '', 'x', []]) {
      for (const extra of [{ charter: bad }, { charter: { agents: bad } },
        { agentRuntime: bad }, { modelPrefs: bad }]) {
        assert.equal(recover({ main: archive([], extra) }, 0), null);
      }
      assert.equal(recover({ main: archive([bad]) }, 0), null);
    }
    for (const bad of [null, false, 0, 'x', {}]) {
      assert.equal(recover({ main: archive([], { rooms: bad }) }, 0), null);
    }
    assert.deepEqual(recover({ main: archive([], { modelPrefs: {} }) }, 0).state.modelPrefs, {});
  });

  test('room shapes, optional collections and progress reject malformed data', () => {
    const reject = value => assert.equal(recover({ main: archive([value]) }, 0), null);
    reject({ id: 'r' });
    reject({ workspaceDir: 'w' });
    for (const bad of ['', ' \t\r\n', '\u3000\u00a0', null, false, 3, [], {}]) {
      reject(room({ id: bad }));
      reject(room({ workspaceDir: bad }));
      reject(room({ progress: { runId: bad } }));
      for (const key of ['messages', 'tasks', 'messageQueue']) {
        reject(room({ [key]: [{ id: bad }] }));
      }
    }
    for (const key of ['messages', 'tasks', 'messageQueue', 'telemetry']) {
      for (const bad of [null, false, 0, '', {}]) reject(room({ [key]: bad }));
    }
    for (const bad of [null, false, 0, 'x', []]) reject(room({ sessions: bad }));
    for (const bad of [false, 0, 'x', [], {}, { id: 'x' }]) reject(room({ progress: bad }));
    for (const key of ['messages', 'tasks', 'messageQueue']) {
      for (const bad of [null, false, 0, 'x', [], {}]) reject(room({ [key]: [bad] }));
      reject(room({ [key]: [{ id: 'same' }, { id: 'same' }] }));
    }
    assert.equal(recover({ main: archive([room(), room({ workspaceDir: 'different' })]) }, 0), null);
    for (const bad of [null, 0, 1, 'true', [], {}]) {
      reject(room({ messages: [{ id: 'm', streaming: bad }] }));
    }
    for (const bad of [null, false, 0, '', {}]) {
      reject(room({ messages: [{ id: 'm', steps: bad }] }));
      reject(room({ tasks: [{ id: 't', changedFiles: bad }] }));
    }
    for (const bad of [null, false, 0, '', []]) {
      reject(room({ messages: [{ id: 'm', streaming: false, steps: [bad] }] }));
    }
  });

  test('raw text, reserved names and independent uniqueness scopes survive recovery', () => {
    const ids = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', ' x ', 'x',
      '雪', '雪\t', '\\n', 'a\nb', 'a\\nb', 'é', 'e\u0301', '\u0000'];
    const rooms = ids.map(id => room({
      id, workspaceDir: '  实验室\\n\n ',
      messages: ids.map(id => ({ id })),
      tasks: ids.map(id => ({ id })),
      messageQueue: ids.map(id => ({ id, streaming: 'opaque', steps: 1 })),
      progress: { runId: ' \t运行\n ' }
    }));
    const state = recover({ main: archive(rooms) }, 0).state;
    assert.deepEqual(state.rooms.map(r => r.id), ids);
    for (const r of state.rooms) {
      assert.equal(r.workspaceDir, '  实验室\\n\n ');
      assert.equal(r.lastRun.runId, ' \t运行\n ');
      assert.deepEqual(r.messages.map(m => m.id), ids);
      assert.deepEqual(r.tasks.map(t => t.id), ids);
      assert.deepEqual(r.interruptedQueue, rooms[0].messageQueue);
    }
  });

  test('runtime replacement preserves falsy timestamps and unrelated nested JSON', () => {
    const extra = JSON.parse('{"__proto__":{"safe":true},"constructor":{"n":1},"toString":0}');
    const state = archive([], {
      version: 2, modelPrefs: { custom: [extra] }, extra,
      agentRuntime: {
        agy: { lastActiveAt: 0, status: 'busy', remove: true },
        codex: { lastActiveAt: false, currentAction: 'run' },
        dsh: { lastActiveAt: '', arbitrary: 1 },
        other: { status: 'busy', nested: [1, 2] }
      }
    });
    const before = clone(state);
    const result = recover({ main: state }, 123);
    assert.deepEqual(result.state.agentRuntime, {
      agy: idle(0), codex: idle(false), dsh: idle(''),
      other: { status: 'busy', nested: [1, 2] }
    });
    assert.deepEqual(result.state.extra, extra);
    assert.equal(Object.hasOwn(result.state.extra, '__proto__'), true);
    assert.equal(Object.getPrototypeOf(result.state.extra), Object.prototype);
    assert.deepEqual(result.state.modelPrefs, state.modelPrefs);
    result.state.extra.__proto__.safe = false;
    result.state.modelPrefs.custom[0].constructor.n = 8;
    result.state.agentRuntime.other.nested.push(3);
    assert.deepEqual(state, before);
    const second = recover({ main: archive([], {
      agentRuntime: { agy: [], codex: 'bad', dsh: { lastActiveAt: { t: [0] } } }
    }) }, 0);
    assert.deepEqual(second.state.agentRuntime, {
      agy: idle(), codex: idle(), dsh: idle({ t: [0] })
    });
    assert.deepEqual(recover({ main: archive() }, 1).state.agentRuntime,
      { agy: idle(), codex: idle(), dsh: idle() });
  });

  test('interruption replaces stale receipts, isolates queued requests and is idempotent', () => {
    const progress = {
      runId: 'run', result: 'old', finishedAt: 51, summary: 'old',
      receipts: [{ path: '文件', detail: [1, false] }]
    };
    const queue = [{ id: 'q', body: { text: '请求', args: [0] } }, { id: 'q2', extra: null }];
    const original = archive([
      room({
        phase: 'busy', progress, lastRun: { runId: 'obsolete' },
        messageQueue: queue, interruptedQueue: [{ id: 'old' }],
        sessions: { a: { token: 1 } }, telemetry: [null, false, 3, ['x']]
      }),
      room({ id: 'b', progress: null, lastRun: { finishedAt: 7 },
        messageQueue: [], interruptedQueue: [{ id: 'saved' }] }),
      room({ id: 'c', interruptedQueue: { opaque: true }, lastRun: false }),
      room({ id: 'd' })
    ]);
    const before = clone(original);
    const first = recover({ main: original }, 0);
    const [a, b, c, d] = first.state.rooms;
    assert.deepEqual(a.lastRun, {
      runId: 'run', result: 'interrupted', finishedAt: 0,
      summary: '服务中断。保留已有回执，执行中的任务需先核实。',
      receipts: [{ path: '文件', detail: [1, false] }]
    });
    assert.deepEqual(a.interruptedQueue, queue);
    assert.deepEqual(a.sessions, { a: { token: 1 } });
    assert.deepEqual(a.telemetry, [null, false, 3, ['x']]);
    assert.deepEqual(b.lastRun, { finishedAt: 7 });
    assert.deepEqual(b.interruptedQueue, [{ id: 'saved' }]);
    assert.equal(c.lastRun, false);
    assert.deepEqual(c.interruptedQueue, { opaque: true });
    assert.equal(Object.hasOwn(d, 'lastRun'), false);
    assert.equal(Object.hasOwn(d, 'interruptedQueue'), false);
    for (const r of first.state.rooms) {
      assert.equal(r.phase, 'idle');
      assert.equal(r.progress, null);
      assert.deepEqual(r.messageQueue, []);
    }
    const second = recover({ main: first.state }, Number.MAX_SAFE_INTEGER);
    assert.deepEqual(second, first);
    assert.notEqual(second.state.rooms[0].lastRun, a.lastRun);
    assert.notEqual(second.state.rooms[0].interruptedQueue, a.interruptedQueue);
    a.lastRun.receipts[0].detail.push(2);
    a.interruptedQueue[0].body.args[0] = 9;
    a.sessions.a.token = 5;
    a.telemetry[3].push('y');
    assert.deepEqual(original, before);
    assert.equal(second.state.rooms[0].lastRun.finishedAt, 0);
    assert.deepEqual(second.state.rooms[0].interruptedQueue, queue);
  });

  test('task transitions and snapshot expiry apply independently', () => {
    const tasks = [
      { id: 'a', status: 'in_progress', resultSummary: 'old', changedFiles: [], snapshotExpired: false },
      { id: 'b', status: 'review', changedFiles: [null], snapshotExpired: false },
      { id: 'c', status: 'pending', detail: { done: false } },
      { id: 'd', status: 'done', changedFiles: ['x'], resultSummary: 'kept' },
      { id: 'e', status: 'paused', changedFiles: [], snapshotExpired: true },
      { id: 'f', status: 'unknown', resultSummary: null },
      { id: 'g', changedFiles: [false, {}] },
      { id: 'h', status: ' review ', snapshotExpired: 'keep' },
      { id: 'i', status: ['pending'] }
    ];
    const before = clone(tasks);
    const result = recover({ main: archive([room({ tasks })]) }, 12);
    const summary = '服务中断，需核实已有结果';
    assert.deepEqual(result.state.rooms[0].tasks, [
      { id: 'a', status: 'unknown', resultSummary: summary, changedFiles: [], snapshotExpired: false },
      { id: 'b', status: 'unknown', changedFiles: [null], snapshotExpired: true, resultSummary: summary },
      { id: 'c', status: 'paused', detail: { done: false }, resultSummary: summary },
      { id: 'd', status: 'done', changedFiles: ['x'], resultSummary: 'kept', snapshotExpired: true },
      before[4], before[5],
      { id: 'g', changedFiles: [false, {}], snapshotExpired: true },
      before[7], before[8]
    ]);
    assert.deepEqual(tasks, before);
    assert.deepEqual(recover({ main: result.state }, 99).state, result.state);
  });

  test('only actively streaming messages and their running steps are interrupted', () => {
    const messages = [
      { id: 'a', streaming: true, statusText: 'old', status: 'running',
        steps: [{ status: 'running', n: 1 }, { status: 'done' }, {}, { status: ' running ' }] },
      { id: 'b', streaming: true },
      { id: 'c', streaming: false, statusText: 'ok', steps: [{ status: 'running' }] },
      { id: 'd', steps: [{ status: 'running' }] },
      { id: 'e' }
    ];
    const before = clone(messages);
    const result = recover({ main: archive([room({ messages })]) }, 1);
    const statusText = '服务中断 · 结果待核实';
    assert.deepEqual(result.state.rooms[0].messages, [
      { id: 'a', streaming: false, statusText, status: 'running',
        steps: [{ status: 'unknown', n: 1 }, { status: 'done' }, {}, { status: ' running ' }] },
      { id: 'b', streaming: false, statusText, steps: [] },
      before[2], before[3], before[4]
    ]);
    assert.deepEqual(messages, before);
    result.state.rooms[0].messages[2].steps[0].status = 'changed';
    assert.deepEqual(messages, before);
  });

  test('inherited fields do not supply archives, required fields or optional state', () => {
    const files = Object.create({ main: archive() });
    files.bak = archive();
    assert.equal(recover(files, 0).source, 'bak');
    const inheritedState = Object.create({ rooms: [] });
    inheritedState.charter = { agents: {} };
    inheritedState.agentRuntime = {};
    assert.equal(recover({ main: inheritedState }, 0), null);
    const inheritedRoom = Object.assign(Object.create({ id: 'inherited' }), { workspaceDir: 'w' });
    assert.equal(recover({ main: archive([inheritedRoom]) }, 0), null);
    const inheritedAgent = Object.create({ agents: {} });
    assert.equal(recover({ main: archive([], { charter: inheritedAgent }) }, 0), null);
    const inheritedItem = Object.create({ id: 'x' });
    assert.equal(recover({ main: archive([room({ tasks: [inheritedItem] })]) }, 0), null);
    const optional = Object.assign(Object.create({
      messages: null, tasks: false, progress: { runId: 'x' }, messageQueue: [{ id: 'q' }]
    }), room());
    const restored = recover({ main: archive([optional]) }, 0).state.rooms[0];
    assert.deepEqual(restored.messages, []);
    assert.deepEqual(restored.tasks, []);
    assert.equal(Object.hasOwn(restored, 'lastRun'), false);
    assert.equal(Object.hasOwn(restored, 'interruptedQueue'), false);
  });

  test('fixed-seed differential selection and restart against generated known-valid fixtures', () => {
    let seed = 0x63a57a;
    function random(limit) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 0x100000000) * limit);
    }
    const pick = values => values[random(values.length)];
    const sources = ['main', 'tmp', 'bak', 'prev'];
    const statuses = ['pending', 'review', 'in_progress', 'done', 'unknown', 'paused', null];
    const transitions = new Map([
      ['pending', 'paused'], ['review', 'unknown'], ['in_progress', 'unknown']
    ]);

    function fixture(marker) {
      const rooms = Array.from({ length: random(4) }, (_, i) => {
        const r = room({ id: `房间${i}`, phase: 'busy', tag: marker });
        if (random(2)) r.progress = pick([null, { runId: `run${i}`, extra: [marker] }]);
        if (random(2)) r.lastRun = { finishedAt: 17, result: 'old' };
        if (random(2)) r.interruptedQueue = [{ id: 'previous' }];
        if (random(2)) r.messageQueue = random(2) ? [] : [{ id: 'q', body: [marker] }];
        if (random(2)) r.sessions = { a: [marker] };
        if (random(2)) r.telemetry = [null, marker];
        if (random(2)) r.tasks = Array.from({ length: random(5) }, (_, j) => ({
          id: String(j), status: pick(statuses), resultSummary: 'before',
          changedFiles: random(2) ? [] : [false], snapshotExpired: false
        }));
        if (random(2)) r.messages = Array.from({ length: random(5) }, (_, j) => ({
          id: String(j), streaming: Boolean(random(2)), statusText: 'before',
          steps: [{ status: pick(['running', 'done', 'unknown']), j }, {}]
        }));
        return r;
      });
      return archive(rooms, {
        version: pick([1, 2, 3]), marker,
        agentRuntime: {
          agy: { lastActiveAt: pick([0, false, '', null, marker]), status: 'busy' },
          codex: null, custom: [marker]
        }
      });
    }

    function reference(input, now) {
      const s = clone(input);
      s.version = 3;
      s.agentRuntime = {
        agy: idle(s.agentRuntime.agy.lastActiveAt), codex: idle(), dsh: idle(),
        custom: s.agentRuntime.custom
      };
      s.rooms = s.rooms.map(r => {
        const out = {
          sessions: {}, telemetry: [], ...r,
          phase: 'idle', progress: null, messageQueue: [],
          tasks: (r.tasks || []).map(t => ({
            ...t,
            ...(transitions.has(t.status) ? {
              status: transitions.get(t.status), resultSummary: '服务中断，需核实已有结果'
            } : {}),
            ...(t.changedFiles.length ? { snapshotExpired: true } : {})
          })),
          messages: (r.messages || []).map(m => !m.streaming ? m : {
            ...m, streaming: false, statusText: '服务中断 · 结果待核实',
            steps: m.steps.map(step => step.status === 'running' ?
              { ...step, status: 'unknown' } : step)
          })
        };
        if (r.progress) out.lastRun = {
          ...r.progress, result: 'interrupted', finishedAt: now,
          summary: '服务中断。保留已有回执，执行中的任务需先核实。'
        };
        if (r.messageQueue && r.messageQueue.length) out.interruptedQueue = r.messageQueue;
        return out;
      });
      return s;
    }

    const corruptions = [
      s => { s.version = '3'; },
      s => { s.charter.agents = []; },
      s => { s.agentRuntime = null; },
      s => { s.modelPrefs = false; },
      s => { s.rooms.push(room({ id: ' ' })); },
      s => { s.rooms.push(room(), room()); },
      s => { s.rooms.push(room({ progress: { runId: '\n' } })); },
      s => { s.rooms.push(room({ messages: [{ id: 'm', streaming: 1 }] })); },
      s => { s.rooms.push(room({ messages: [{ id: 'm', steps: [[]] }] })); },
      s => { s.rooms.push(room({ tasks: [{ id: 't', changedFiles: {} }] })); },
      s => { s.rooms.push(room({ messageQueue: [{ id: 'q' }, { id: 'q' }] })); },
      s => { s.rooms.push(room({ telemetry: null })); },
      s => { s.rooms.push(room({ sessions: [] })); }
    ];
    for (let n = 0; n < 160; n++) {
      const files = { ignored: null };
      const good = [];
      const invalid = [];
      for (const key of sources) {
        const mode = random(5);
        if (mode === 0) continue;
        const s = fixture(`${n}-${key}`);
        if (mode === 1) {
          files[key] = null;
          invalid.push(key);
        } else if (mode === 2) {
          pick(corruptions)(s);
          files[key] = s;
          invalid.push(key);
        } else {
          files[key] = s;
          good.push(key);
        }
      }
      const now = pick([0, 1, 123456, Number.MAX_SAFE_INTEGER]);
      const before = clone(files);
      const expected = good.length ? {
        source: good[0], state: reference(files[good[0]], now), invalid
      } : null;
      const actual = recover(files, now);
      assert.deepEqual(actual, expected, `fixture ${n}`);
      assert.deepEqual(files, before, `input ${n}`);
      if (actual) {
        assert.deepEqual(recover({ main: actual.state }, 42).state, expected.state, `restart ${n}`);
      }
    }
  });
}
}

;{
  const check=require('node:assert/strict');
  const fn=require("../src/server/recovery.cjs")["recover"];
  const reviews=JSON.parse("[[[{\"main\":{\"charter\":{\"agents\":{}},\"agentRuntime\":{},\"rooms\":[]},\"prev\":{\"charter\":{\"agents\":{}},\"agentRuntime\":{},\"rooms\":[{\"id\":\"a\",\"workspaceDir\":\"w\",\"tasks\":null}]}},0],[\"invalid\"],[\"prev\"]],[[{\"main\":{\"version\":1,\"charter\":{\"agents\":{}},\"agentRuntime\":{\"agy\":{\"lastActiveAt\":0}},\"rooms\":[{\"id\":\"__proto__\",\"workspaceDir\":\"w\",\"messageQueue\":[{\"id\":\"a\"},{\"id\":\" a \"}],\"interruptedQueue\":[{\"id\":\"old\"}],\"tasks\":[{\"id\":\"a\",\"status\":\"pending\",\"changedFiles\":[\"f\"]}],\"messages\":[{\"id\":\"a\",\"streaming\":true}]}]}},500],[\"state\",\"agentRuntime\",\"agy\",\"lastActiveAt\"],0]]");
  for(const [index,[args,keys,expected]] of reviews.entries()) require('node:test')('双案互审 · '+(index+1),()=>{
    const input=structuredClone(args);
    let value=fn(...input);
    check.deepStrictEqual(input,args);
    for(const key of keys){check.ok(value!=null&&Object.hasOwn(value,key));value=value[key];}
    check.deepStrictEqual(value,expected);
  });
}

// Additional integration regressions. These did not participate in timed scoring.
test('editing recovered preferences and room extensions cannot change the original', () => {
  const source=blank();
  source.charter.agents.a={settings:['x']};
  source.rooms.push({id:'a',workspaceDir:'.',ext:{order:[1]}});
  const {state}=recover({main:source},123);
  state.charter.agents.a.settings.push('y');
  state.rooms[0].ext.order[0]=2;
  assert.deepEqual(source.charter.agents.a.settings,['x']);
  assert.deepEqual(source.rooms[0].ext.order,[1]);
});
test('interrupted progress replaces all previous run fields', () => {
  const source=blank();
  source.rooms.push({id:'a',workspaceDir:'.',lastRun:{runId:'obsolete',receipt:'old'},progress:{runId:'current'}});
  const {lastRun}=recover({main:source},123).state.rooms[0];
  assert.equal(lastRun.runId,'current');
  assert.equal(Object.hasOwn(lastRun,'receipt'),false);
});
test('pending and review are legitimate pending steps inside a streamed message', () => {
  const source=blank();
  const steps=['pending','running','review'].map((status,n)=>({status,n}));
  source.rooms.push({id:'a',workspaceDir:'.',messages:[{id:'m',streaming:true,steps}]});
  const m=recover({main:source},123).state.rooms[0].messages[0];
  assert.deepEqual(m.steps,[{status:'pending',n:0},{status:'unknown',n:1},{status:'review',n:2}]);
});
