import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { NexusStore } from '../src/server/store.mjs';
import { CollabEngine } from '../src/server/orchestrator/collab-engine.mjs';

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'triad-queued-'));
  t.after(() => fs.rm(root, {recursive:true, force:true, maxRetries:3}));
  const store = new NexusStore(root);
  await store.init();
  const id = store.state.rooms[0].id;
  const engine = new CollabEngine({store});
  const ctrl = new AbortController();
  engine.activeControllers.set(id, ctrl);
  const reboot = async () => {
    const copy = new NexusStore(root);
    await copy.init();
    return copy.getRoom(id);
  };
  return {engine, store, id, ctrl, reboot};
}

test('真实队列重启 · 长文本和附图保留原件，事件只含摘要，不重放', async t => {
  const {engine,store,id,reboot} = await setup(t);
  let brief;
  store.on('event',evt=>{if(evt.type==='room:queue') brief=evt.items;});
  const body = {content:'一'.repeat(150)+'🥚 保留结尾',dispatchStyle:'project',images:[{file:'example.png'}]};
  assert.equal((await engine.handleUserMessage(id,body)).queued,true);
  assert.deepEqual(Object.keys(brief[0]).sort(),['excerpt','id','imageCount']);
  assert.equal(brief[0].excerpt.length,110);
  const restored = await reboot();
  assert.deepEqual(restored.interruptedQueue,[{...brief[0],...body}]);
  assert.deepEqual(restored.messageQueue,[]);
  assert.deepEqual((await reboot()).interruptedQueue,restored.interruptedQueue);
  assert.equal(restored.messages.some(m=>m.content===body.content),false);
});

test('真实队列重启 · 写盘失败不能回复已接收',async t=>{
  const {engine,store,id}=await setup(t);
  store.flush=async()=>{throw Error('no space');};
  await assert.rejects(engine.handleUserMessage(id,{content:'failed'}),/no space/);
  assert.deepEqual(store.getRoom(id).messageQueue,[]);
  assert.equal(engine.pendingMessages.get(id)?.length||0,0);
});

test('真实队列重启 · 撤回和已派发的内容不会回到待发列表',async t=>{
  const {engine,store,id,ctrl,reboot}=await setup(t);
  await engine.handleUserMessage(id,{content:'first'});
  await engine.handleUserMessage(id,{content:'second'});
  assert.ok(engine.cancelQueuedMessage(id,store.getRoom(id).messageQueue[0].id));
  await store.flush(true);
  assert.deepEqual(JSON.parse(await fs.readFile(store.stateFile,'utf8')).rooms[0].messageQueue.map(q=>q.content),['second']);
  const started=Promise.withResolvers();
  engine._runOrchestration=async()=>started.resolve(await reboot());
  engine._finishRoom(id,ctrl);
  const room=await started.promise;
  await new Promise(resolve=>setImmediate(resolve));
  await store.flush(true);
  assert.deepEqual(room.messageQueue,[]);
  assert.ok(!room.interruptedQueue?.length);
  assert.deepEqual(room.messages.filter(m=>m.senderId==='user').map(m=>m.content),['second']);
});
