import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {CollaborationScheduler} from '../src/server/orchestrator/task-scheduler.mjs';

const job=(id,patch={})=>({id,title:id,assignee:'codex',status:'pending',
  dependsOn:[],independent:true,files:[id],seats:['codex','agy'],...patch});

async function waves(tasks, scheduler=new CollaborationScheduler(),extra={}) {
  const batches=[];
  let wave;
  await scheduler.run(tasks,{
    workspace:process.cwd(),signal:new AbortController().signal,getCandidates:t=>t.seats,
    update:async()=>{},onProgress(){},execute:async t=>{
      if(!wave)batches.push(wave=[]);
      wave.push(t.id+'@'+t.assignee);
      await setImmediate();
      wave=null;
      return {status:'done'};
    },...extra
  });
  return batches;
}
test('批量派单 · 两席避开占用父目录的单人任务',async()=>{
  const tasks=[job('src',{seats:['codex']}),job('src/a'),job('src/b')];
  const batches=await waves(tasks);
  assert.deepEqual(batches,[['src/a@codex','src/b@agy'],['src@codex']]);
});
test('批量派单 · 三席预留唯一能接第一件的替补，解锁三件',async()=>{
  const a=job('a'),b=job('b',{seats:['codex','dsh']}),c=job('c',{assignee:'dsh',seats:b.seats});
  assert.deepEqual(await waves([a,b,c]),[['a@agy','b@codex','c@dsh']]);
  assert.equal(a.assignedFrom,'codex');
});
test('批量派单 · 转派前再次检查候选，保留锁定作者及待恢复复核',async()=>{
  for(const key of ['lockAuthor','resumeReview']){
    const no=job('no',{[key]:true,seats:['agy']});
    const dependent=job('dep',{dependsOn:[no.id]});
    assert.deepEqual(await waves([no,dependent,job('ok')]),[['ok@codex']]);
    assert.equal(no.status,'paused');
    assert.equal(dependent.status,'paused');
  }
  const allowed=['codex','agy'];
  const fixed=job('fixed',{seats:['codex']});
  const x=job('x',{seats:allowed});
  const batches=await waves([fixed,x],undefined,{update:async t=>{if(t===fixed)allowed.length=1;}});
  assert.deepEqual(batches,[['fixed@codex'],['x@codex']]);
});
test('批量派单 · 写入范围、同一设备和共享服务仍须串行',async()=>{
  for(const [a,b] of [
    [{files:['Docs']},{files:['docs/a']}],
    [{exclusive:true},{exclusive:true,assignee:'agy'}],
    [{mcpResources:['db'],readOnly:true},{mcpResources:['db']}],
    [{independent:false},{}],[{files:[]},{}]
  ])assert.equal((await waves([job('a',a),job('b',b)])).length,2);
});
test('批量派单 · 13 个就绪任务回退，仍全部完成',async()=>{
  const tasks=Array.from({length:13},(_,i)=>job('job'+i));
  const scheduler=new CollaborationScheduler();
  const map=scheduler._planReady(tasks,new Map(),process.cwd(),t=>t.seats,new Map());
  assert.equal(map.size,0);
  assert.equal((await waves(tasks,scheduler)).flat().length,13);
  assert.ok(tasks.every(t=>t.status==='done'));
});
test('批量派单 · 通知还没写完，也不允许另一个房间抢占写入范围',async()=>{
  const scheduler=new CollaborationScheduler();
  const hold=Promise.withResolvers(),started=Promise.withResolvers();
  const first=waves([job('src')],scheduler,{update:async t=>{
    if(t.status==='in_progress'){started.resolve();await hold.promise;}
  }});
  await started.promise;
  const reason=scheduler._waitReason(job('src/a',{assignee:'agy'}),process.cwd());
  hold.resolve();
  await first;
  assert.match(reason,/写入/);
  assert.equal(scheduler.active.size,0);
});

