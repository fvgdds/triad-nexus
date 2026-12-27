import test from 'node:test';
import assert from 'node:assert/strict';
import { turnTiming } from '../src/server/orchestrator/turn-timing.mjs';

const call = (agentId, start, end) => ({ agentId, roleTag: '执行', start, end });
const empty = { elapsedMs: 0, overlapMs: 0, totalTurnMs: 0, turns: 0, activeMs: 0, peakAgents: 0 };

test('三席交叠时每段实际并行只计一次，累计调用时长逐轮相加', () => {
  const calls = [
    call('dsh', 5000, 8000), call('codex', 1000, 9000), call('agy', 3000, 7000)
  ];
  assert.deepEqual(turnTiming(calls, 0, 10000), {
    elapsedMs: 10000, overlapMs: 5000, totalTurnMs: 15000, turns: 3, activeMs: 8000, peakAgents: 3
  });
});

test('仅统计本轮范围，排除完全落在边界之外的调用', () => {
  const calls = [
    call('agy', 1, 10), call('agy', 20, 30), call('codex', 3, 17), call('dsh', 12, 30)
  ];
  assert.deepEqual(turnTiming(calls, 10, 20), {
    elapsedMs: 10, overlapMs: 5, totalTurnMs: 15, turns: 2, activeMs: 10, peakAgents: 2
  });
});

test('同席多轮重叠只占一席，单轮结束后仍有其他调用在执行', () => {
  const calls = [call('codex', 1, 7), call('codex', 3, 9)];
  assert.deepEqual(turnTiming(calls, 0, 10), {
    elapsedMs: 10, overlapMs: 0, totalTurnMs: 12, turns: 2, activeMs: 8, peakAgents: 1
  });
  assert.equal(turnTiming([...calls, call('agy', 6, 9)], 0, 10).overlapMs, 3);
});

test('首尾相接和中间空档均不增加并行时长或峰值席数', () => {
  const calls = [call('agy', 5, 8), call('codex', 1, 5), call('dsh', 9, 10)];
  assert.deepEqual(turnTiming(calls, 0, 10), {
    elapsedMs: 10, overlapMs: 0, totalTurnMs: 8, turns: 3, activeMs: 8, peakAgents: 1
  });
});

test('忽略无效席位、未结束和时间异常的调用，保留真实的整轮耗时', () => {
  const calls = [
    null, {}, call(' ', 0, 1), call(123, 0, 2), call('agy', 5, 4), call('dsh', 4, 4),
    call('dsh', '0', 2), call('agy', 0, Infinity), call('codex', NaN, 1), call('codex', 1)
  ];
  assert.deepEqual(turnTiming(calls, 0, 10), { ...empty, elapsedMs: 10 });
  assert.deepEqual(turnTiming(null, 0, 10), { ...empty, elapsedMs: 10 });
  for (const [start, end] of [[10, 1], [1, 1], [undefined, 1], [0, NaN], [0, Infinity]]) {
    assert.deepEqual(turnTiming([call('agy', 0, 7)], start, end), empty);
  }
});
