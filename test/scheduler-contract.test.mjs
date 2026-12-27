import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTaskGraph } from '../src/server/orchestrator/task-scheduler.mjs';

const baseContext = {
  members: ['agy', 'codex', 'dsh'],
  coordinator: 'agy',
  runId: 'run-test-01',
  userText: '为当前 task-scheduler.mjs 添加测试'
};

test('reject a direct self-loop and a missing key alongside a valid dependency', () => {
  const row = key => ({key, title:'Task '+key, description:'Work '+key});
  assert.throws(() => parseTaskGraph([{...row('A'), dependsOn:['A']}],baseContext), /循环/);
  const eight = Array.from({length:8},(_,i)=>row(String(i+1)));
  assert.throws(() => parseTaskGraph([...eight,{...row('9'),dependsOn:['1','missing']}],baseContext), /不存在/);
});

test('keep each requirement key, title, single tool and implicit predecessor', () => {
  const drafts = Array.from({length:9},(_,i)=>({
    key:'work-'+i,title:'Title '+i,description:'Step '+i,requiredTools:['demo/*']
  }));
  const tasks = parseTaskGraph(drafts,baseContext);
  for (const [i,task] of tasks.entries()) {
    assert.equal(task.requirementKey,drafts[i].key);
    assert.equal(task.title,drafts[i].title);
    assert.deepEqual(task.requiredTools,['demo/*']);
    assert.deepEqual(task.dependsOn,i ? [tasks[i-1].id] : []);
  }
});

test('parseTaskGraph 保留九项任务、第九项依赖及合法工具声明', () => {
  const proposals = Array.from({ length: 9 }, (_, index) => {
    const num = index + 1;
    const draft = {
      key: `step-${num}`,
      title: `步骤 ${num}`,
      description: `执行第 ${num} 项任务`,
      assignee: 'agy',
      files: ['schedule.test.mjs']
    };
    if (num === 1) {
      draft.requiredTools = ['demo/*', 'chrome-devtools/list_pages'];
    }
    if (num === 9) {
      draft.dependsOn = ['step-1', 'step-8'];
    }
    return draft;
  });

  const tasks = parseTaskGraph(proposals, baseContext);

  assert.equal(tasks.length, 9);
  assert.deepEqual(tasks[0].requiredTools, ['demo/*', 'chrome-devtools/list_pages']);
  assert.deepEqual(tasks[8].dependsOn, [tasks[0].id, tasks[7].id]);
});

test('parseTaskGraph 在引用不存在的依赖或存在循环依赖时报错', () => {
  assert.throws(
    () =>
      parseTaskGraph(
        [
          {
            key: 't1',
            title: '缺失依赖测试',
            description: '引用不存在的前置任务',
            dependsOn: ['non-existent']
          }
        ],
        baseContext
      ),
    /任务引用了不存在的前置步骤/
  );

  assert.throws(
    () =>
      parseTaskGraph(
        [
          {
            key: 'a',
            title: '循环依赖 A',
            description: '依赖 B',
            dependsOn: ['b']
          },
          {
            key: 'b',
            title: '循环依赖 B',
            description: '依赖 A',
            dependsOn: ['a']
          }
        ],
        baseContext
      ),
    /任务依赖存在循环/
  );
});

test('nine cards keep dependencies, difficulty and exact service names even under read-only policy', () => {
  const config = {members:['codex'],coordinator:'codex',runId:'qa',userText:'@Codex 只读检查部署文档，禁止修改'};
  const draft = {title:'检查',description:'部署',difficulty:'S',requiredTools:['chrome-devtools/list_pages','demo/*','demo/*']};
  const cards = parseTaskGraph(Array.from({length:9}, (_, i) => ({...draft,title:'检查'+i})), config);
  assert.equal(cards.length,9);
  assert.deepEqual(cards[8].dependsOn,[cards[7].id]);
  assert.ok(cards.every(card => card.readOnly && !card.exclusive && card.difficulty === 'S'));
  assert.deepEqual(cards[0].requiredTools,['chrome-devtools/list_pages','demo/*']);
  assert.throws(() => parseTaskGraph([{...draft,requiredTools:['invalid']}],config));
  assert.throws(() => parseTaskGraph([{...draft,files:['../sibling']}],config));
});

