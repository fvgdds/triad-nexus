import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { NexusStore } from '../src/server/store.mjs';

// Every boot uses a new store rooted in a disposable directory.
async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'nexus-restart-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const data = path.join(root, '.data');
  await mkdir(data);
  const file = (suffix = '') => path.join(data, 'nexus-state.json' + suffix);
  const save = (origin, room = {}) => ({
    version: 2,
    origin,
    charter: { agents: {}, notes: [origin] },
    agentRuntime: {},
    rooms: [{ id: origin, workspaceDir: path.join(root, 'lab'), ...room }]
  });
  async function put(suffix, value) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
    await writeFile(file(suffix), bytes);
    return bytes;
  }
  async function preserved(suffix, bytes) {
    const prefix = path.basename(file(suffix)) + '.preserved-';
    const copies = (await readdir(data)).filter(name => name.startsWith(prefix));
    assert.ok(copies.length, 'missing preserved copy of ' + path.basename(file(suffix)));
    for (const name of copies) {
      assert.match(name.slice(prefix.length), /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
      assert.deepEqual(await readFile(path.join(data, name)), bytes);
    }
  }
  async function boot() {
    const store = new NexusStore(root);
    await store.init();
    const state = store.getSnapshot();
    for (const suffix of ['', '.bak']) {
      assert.deepEqual(JSON.parse(await readFile(file(suffix), 'utf8')), state);
    }
    assert.deepEqual((await readdir(data)).filter(name => /\.(tmp|new)$/.test(name)), []);
    return state;
  }
  return { root, file, save, put, preserved, boot };
}

test('a fresh store persists its defaults and a legacy file without modelPrefs gets the same defaults', async t => {
  const { save, put, boot } = await fixture(t);
  const fresh = await boot();
  assert.ok(fresh.rooms.length);
  for (const id of ['agy', 'codex', 'dsh']) assert.ok(fresh.modelPrefs[id].modelId);
  const legacy = save('legacy');
  delete legacy.version;
  await put('', legacy);
  const recovered = await boot();
  assert.equal(recovered.version, 3);
  assert.deepEqual(recovered.modelPrefs, fresh.modelPrefs);
  assert.deepEqual(recovered.rooms, [{
    ...legacy.rooms[0], phase: 'idle', progress: null, sessions: {}, telemetry: [],
    messages: [], tasks: [], messageQueue: []
  }]);
});

test('duplicate message IDs in a second room invalidate the whole main file, leaving a good prev intact', async t => {
  const { save, put, boot, preserved, file } = await fixture(t);
  const main = save('main');
  main.rooms.push(save('other', { messages: [{ id: 'x' }, { id: 'x' }] }).rooms[0]);
  main.onlyOnMain = true;
  const bad = await put('', Buffer.from('\uFEFF' + JSON.stringify(main, null, 2) + '\r\n'));
  const torn = await put('.tmp', Buffer.from([0x7b, 0x22, 0xff, 0x00]));
  const backup = save('backup', { messages: [{ id: 'receipt', content: '已收回执' }] });
  await put('.bak', backup);
  const previous = await put('.prev', save('previous'));
  const state = await boot();
  assert.equal(state.origin, 'backup');
  assert.deepEqual(state.charter, backup.charter);
  assert.equal(Object.hasOwn(state, 'onlyOnMain'), false);
  assert.equal(state.rooms.length, 1);
  assert.deepEqual(state.rooms[0].messages, backup.rooms[0].messages);
  await preserved('', bad);
  await preserved('.tmp', torn);
  assert.deepEqual(await readFile(file('.prev')), previous);
});

test('a complete BOM-prefixed tmp wins over bak and prev when main is truncated', async t => {
  const { save, put, boot, preserved } = await fixture(t);
  const bad = await put('', Buffer.from('{"rooms":['));
  await put('.tmp', Buffer.from('\uFEFF' + JSON.stringify(save('tmp'))));
  await put('.bak', save('backup'));
  await put('.prev', save('previous'));
  assert.equal((await boot()).origin, 'tmp');
  await preserved('', bad);
  assert.equal((await boot()).origin, 'tmp');
});

test('main wins over tmp while corrupt lower-priority backups are preserved byte for byte', async t => {
  const { save, put, boot, preserved } = await fixture(t);
  await put('', save('main'));
  await put('.tmp', save('tmp'));
  const badBak = await put('.bak', save('bak', { tasks: [{ id: 't', changedFiles: 'one.txt' }] }));
  const badPrev = await put('.prev', save('prev', { messages: [{ id: 'm', streaming: 1 }] }));
  assert.equal((await boot()).origin, 'main');
  await preserved('.bak', badBak);
  await preserved('.prev', badPrev);
});

test('invalid steps, progress and queue entries force recovery from prev', async t => {
  const { save, put, boot, preserved } = await fixture(t);
  const main = await put('', save('main', { messages: [{ id: 'm', steps: [null] }] }));
  const tmp = await put('.tmp', save('tmp', { progress: { runId: '  ' } }));
  const bak = await put('.bak', save('bak', { messageQueue: [{ id: '   ' }] }));
  await put('.prev', save('prev'));
  assert.equal((await boot()).origin, 'prev');
  await preserved('', main);
  await preserved('.tmp', tmp);
  await preserved('.bak', bak);
});

test('two boots preserve interrupted work and receipts without replaying requests or rewriting the finish time', async t => {
  const { save, put, boot } = await fixture(t);
  const progress = { runId: 'job', result: 'running', summary: 'old', finishedAt: 1, receipts: [{ exitCode: 0 }] };
  const messageQueue = [{ id: 'a', content: 'first', options: { files: ['a.txt'] } }, { id: 'b', content: 'second' }];
  const stream = { id: 'a', streaming: true, content: 'partial', steps: [
    { status: 'running', command: 'check' }, { status: 'done', output: 'ok' }
  ] };
  const settled = { id: 'b', streaming: false, statusText: 'keep', steps: [{ status: 'running' }] };
  const tasks = [
    { id: 'a', status: 'in_progress', changedFiles: ['x'], snapshotExpired: false },
    { id: 'b', status: 'review', resultSummary: 'old' },
    { id: 'c', status: 'pending', changedFiles: [] },
    { id: 'd', status: 'done', changedFiles: [{ path: 'y' }], resultSummary: 'ok' }
  ];
  const input = save('active', {
    phase: 'working', progress, messageQueue, interruptedQueue: [{ id: 'stale' }],
    messages: [stream, settled, { id: 'c', streaming: true }], tasks,
    sessions: { codex: { sessionId: 'sid' } }, telemetry: [{ elapsed: 2 }], extension: { x: false }
  });
  await put('', input);
  const start = Date.now();
  const first = await boot();
  const { finishedAt } = first.rooms[0].lastRun;
  assert.ok(Number.isSafeInteger(finishedAt) && finishedAt >= start && finishedAt <= Date.now());
  const statusText = '服务中断 · 结果待核实';
  const resultSummary = '服务中断，需核实已有结果';
  assert.deepEqual(first.rooms, [{
    ...input.rooms[0], phase: 'idle', progress: null, messageQueue: [], interruptedQueue: messageQueue,
    lastRun: { ...progress, finishedAt, result: 'interrupted', summary: '服务中断。保留已有回执，执行中的任务需先核实。' },
    messages: [
      { ...stream, streaming: false, statusText, steps: [{ status: 'unknown', command: 'check' }, stream.steps[1]] },
      settled, { id: 'c', streaming: false, statusText, steps: [] }
    ],
    tasks: [
      { ...tasks[0], status: 'unknown', resultSummary, snapshotExpired: true },
      { ...tasks[1], status: 'unknown', resultSummary },
      { ...tasks[2], status: 'paused', resultSummary },
      { ...tasks[3], snapshotExpired: true }
    ]
  }]);
  await delay(20);
  assert.deepEqual((await boot()).rooms, first.rooms);
});

test('extensions, scoped IDs, inactive history and falsy activity times survive disk round trips', async t => {
  const { save, put, boot } = await fixture(t);
  const input = save('__proto__', {
    lastRun: { result: 'done', finishedAt: 42 }, interruptedQueue: [{ id: 'saved' }],
    messages: [{ id: 'constructor', vendor: { value: null } }], tasks: [{ id: 'constructor' }]
  });
  input.rooms.push(save('constructor', { messages: [{ id: 'constructor' }] }).rooms[0]);
  input.agentRuntime = {
    agy: { lastActiveAt: 0 }, codex: { lastActiveAt: false }, dsh: { lastActiveAt: '' },
    custom: { status: 'busy', extra: [1, 2] }
  };
  input.modelPrefs = { custom: { name: 'keep' } };
  input.extension = { ['__proto__']: { flag: true }, nested: [false, ''] };
  await put('', input);
  const first = await boot();
  assert.deepEqual(first.extension, input.extension);
  assert.deepEqual(first.modelPrefs, input.modelPrefs);
  assert.deepEqual(first.agentRuntime.custom, input.agentRuntime.custom);
  for (const id of ['agy', 'codex', 'dsh']) {
    assert.deepEqual(first.agentRuntime[id], { status: 'idle', currentAction: null, lastActiveAt: input.agentRuntime[id].lastActiveAt });
  }
  assert.deepEqual(first.rooms, input.rooms.map(room => ({
    phase: 'idle', progress: null, sessions: {}, telemetry: [], tasks: [], messageQueue: [], ...room
  })));
  assert.deepEqual(await boot(), first);
});

test('if all four archives are corrupt, init rejects without replacing any original', async t => {
  const { root, file, put, save } = await fixture(t);
  const originals = new Map([
    ['', await put('', Buffer.from('{"version":'))],
    ['.tmp', await put('.tmp', Buffer.from([0xff, 0, 1]))],
    ['.bak', await put('.bak', null)],
    ['.prev', await put('.prev', save('prev', { sessions: [] }))]
  ]);
  await assert.rejects(new NexusStore(root).init());
  for (const [suffix, bytes] of originals) assert.deepEqual(await readFile(file(suffix)), bytes);
});

test('a lone corrupt backup is not a first launch', async t => {
  const { root, file, put } = await fixture(t);
  const bytes = await put('.bak', Buffer.from('{'));
  await assert.rejects(new NexusStore(root).init());
  assert.deepEqual(await readFile(file('.bak')), bytes);
  await assert.rejects(readFile(file()), { code: 'ENOENT' });
});

test('non-project chat and arena events survive a restart without inventing a run',async t=>{
  const {save,put,boot}=await fixture(t);
  const state=save('meeting');
  for(const phase of ['discussing','negotiating','arena-round-3']){
    state.rooms.push({id:phase,workspaceDir:'work',phase,lastRun:{runId:'earlier'},
      progress:{active:true,startedAt:42,stepIndex:1,totalSteps:2,steps:['first','second']}});
  }
  await put('',state);
  const first=await boot();
  for(const [i,room] of first.rooms.entries()){
    if(!i)continue;
    assert.deepEqual(room.interruptedActivity,state.rooms[i].progress);
    assert.equal(room.progress,null);
    assert.equal(room.lastRun.runId,'earlier');
  }
  assert.deepEqual((await boot()).rooms,first.rooms);
});

test('future version is never silently replaced even when a readable backup exists',async t=>{
  const {root,put,save,file}=await fixture(t);
  const main=await put('',{...save('future'),version:4});
  const backup=await put('.bak',save('older'));
  await assert.rejects(new NexusStore(root).init(),/更新版本/);
  assert.deepEqual(await readFile(file()),main);
  assert.deepEqual(await readFile(file('.bak')),backup);
});

test('malformed UTF-8 within syntactically valid JSON retains its original bytes',async t=>{
  const {save,put,boot,preserved}=await fixture(t);
  const bytes=Buffer.from(JSON.stringify(save('marker')));
  bytes[bytes.indexOf('marker')]=255;
  await put('',bytes);
  await put('.bak',save('safe'));
  assert.equal((await boot()).origin,'safe');
  await preserved('',bytes);
});

test('refuse an invalid outgoing snapshot, then allow a corrected one',async t=>{
  const {root,file}=await fixture(t);
  const store=new NexusStore(root);
  await store.init();
  const backup=await readFile(file('.bak'));
  const main=await readFile(file());
  store.state.rooms[0].tasks=[{id:'same'},{id:'same'}];
  await assert.rejects(store.flush(true),/不完整/);
  assert.deepEqual(await readFile(file('.bak')),backup);
  assert.deepEqual(await readFile(file()),main);
  store.state.rooms[0].tasks=[{id:'ok'}];
  await store.flush(true);
  const next=new NexusStore(root);
  await next.init();
  assert.equal(next.state.rooms[0].tasks[0].id,'ok');
});


import fsp from 'node:fs/promises';

test('a second interrupted write leaves the only valid tmp recoverable',async t=>{
  const {root,file,put,save,boot}=await fixture(t);
  const bytes=await put('.tmp',save('only'));
  const open=fsp.open;
  fsp.open=async (p,...rest)=>{
    const h=await open(p,...rest);
    if(String(p).startsWith(file('.tmp')+'.new-')){
      const partial=h.writeFile.bind(h);
      h.writeFile=async()=>{await partial('{');throw Object.assign(Error('disk full'),{code:'ENOSPC'});};
    }
    return h;
  };
  try {await assert.rejects(new NexusStore(root).init(),{code:'ENOSPC'});}
  finally {fsp.open=open;}
  assert.deepEqual(await readFile(file('.tmp')),bytes);
  assert.equal((await boot()).origin,'only');
});

test('malformed phase cannot trick chat migration or prevent backup recovery',async t=>{
  const {put,save,boot}=await fixture(t);
  const progress={active:true,startedAt:56,steps:[],stepIndex:1,totalSteps:1};
  await put('',save('bad',{phase:{toString:null},progress}));
  await put('.tmp',save('alsoBad',{phase:['discussing'],progress}));
  await put('.bak',save('ok'));
  assert.equal((await boot()).origin,'ok');
});

test('a transient file lock retries without unlinking the destination',async t=>{
  const {file,save,put,boot}=await fixture(t);
  const bytes=await put('',save('old'));
  const rename=fsp.rename;
  let attempts=0;
  fsp.rename=async (p,to)=>{
    if(to===file()){
      assert.deepEqual(await readFile(to),bytes);
      if(++attempts<=2)throw Object.assign(Error('busy'),{code:'EBUSY'});
    }
    return rename(p,to);
  };
  try {assert.equal((await boot()).origin,'old');}
  finally {fsp.rename=rename;}
  assert.equal(attempts,3);
});
