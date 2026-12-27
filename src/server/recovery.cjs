'use strict';

const FORMAT = 3;
const has = Object.hasOwn;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function field(object, key) {
  return has(object, key) ? object[key] : undefined;
}

function validList(items, kind) {
  if (!Array.isArray(items)) return false;

  const ids = new Set();
  for (const item of items) {
    if (!isObject(item)) return false;
    const id = field(item, 'id');
    if (!isText(id) || ids.has(id)) return false;
    ids.add(id);

    if (kind === 'messages') {
      if (has(item, 'streaming') && typeof item.streaming !== 'boolean') {
        return false;
      }
      if (has(item, 'steps')) {
        if (!Array.isArray(item.steps)) return false;
        for (const step of item.steps) {
          if (!isObject(step)) return false;
        }
      }
    }

    if (kind === 'tasks' && has(item, 'changedFiles') &&
        !Array.isArray(item.changedFiles)) {
      return false;
    }
  }
  return true;
}

function valid(value) {
  if (!isObject(value)) return false;
  if (has(value, 'version') && ![1, 2, 3].includes(value.version)) {
    return false;
  }

  const charter = field(value, 'charter');
  if (!isObject(charter) || !isObject(field(charter, 'agents')) ||
      !isObject(field(value, 'agentRuntime')) ||
      !Array.isArray(field(value, 'rooms'))) {
    return false;
  }
  if (has(value, 'modelPrefs') && !isObject(value.modelPrefs)) return false;

  const roomIds = new Set();
  for (const room of value.rooms) {
    if (!isObject(room)) return false;
    const id = field(room, 'id');
    if (!isText(id) || roomIds.has(id) ||
        !isText(field(room, 'workspaceDir'))) {
      return false;
    }
    roomIds.add(id);

    if (has(room, 'sessions') && !isObject(room.sessions)) return false;
    if (has(room, 'telemetry') && !Array.isArray(room.telemetry)) return false;

    if (has(room, 'progress') && room.progress !== null) {
      if (!isObject(room.progress) ||
          !isText(field(room.progress, 'runId'))) {
        return false;
      }
    }

    for (const kind of ['messages', 'tasks', 'messageQueue']) {
      if (has(room, kind) && !validList(room[kind], kind)) return false;
    }
  }
  return true;
}

function cloneJSON(value) {
  const result = Array.isArray(value) ? [] : {};
  const pending = [[value, result]];

  while (pending.length > 0) {
    const [input, output] = pending.pop();
    for (const key of Object.keys(input)) {
      const original = input[key];
      let copy = original;
      if (original !== null && typeof original === 'object') {
        copy = Array.isArray(original) ? [] : {};
        pending.push([original, copy]);
      }
      Object.defineProperty(output, key, {
        value: copy,
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
  }
  return result;
}

function recoverRoom(room, now) {
  const progress = field(room, 'progress');
  if (isObject(progress)) {
    room.lastRun = {
      ...progress,
      result: 'interrupted',
      finishedAt: now,
      summary: '服务中断。保留已有回执，执行中的任务需先核实。'
    };
  }

  room.phase = 'idle';
  room.progress = null;

  if (!has(room, 'sessions')) room.sessions = {};
  if (!has(room, 'telemetry')) room.telemetry = [];

  if (has(room, 'messageQueue') && room.messageQueue.length > 0) {
    room.interruptedQueue = room.messageQueue;
  }
  room.messageQueue = [];

  if (!has(room, 'tasks')) room.tasks = [];
  for (const task of room.tasks) {
    const status = field(task, 'status');
    if (status === 'in_progress' || status === 'review' || status === 'pending') {
      task.status = status === 'pending' ? 'paused' : 'unknown';
      task.resultSummary = '服务中断，需核实已有结果';
    }
    if (has(task, 'changedFiles') && task.changedFiles.length > 0) {
      task.snapshotExpired = true;
    }
  }

  if (!has(room, 'messages')) room.messages = [];
  for (const message of room.messages) {
    if (field(message, 'streaming') !== true) continue;
    message.streaming = false;
    message.statusText = '服务中断 · 结果待核实';
    if (!has(message, 'steps')) message.steps = [];
    for (const step of message.steps) {
      if (field(step, 'status') === 'running') step.status = 'unknown';
    }
  }
}

function recover(files, now) {
  if (!isObject(files) || !Number.isSafeInteger(now) || now < 0) return null;

  const invalid = [];
  let source;
  for (const key of ['main', 'tmp', 'bak', 'prev']) {
    if (!has(files, key)) continue;
    if (!valid(files[key])) {
      invalid.push(key);
    } else if (source === undefined) {
      source = key;
    }
  }

  if (source === undefined) return null;

  const state = cloneJSON(files[source]);
  state.version = FORMAT;

  for (const key of ['agy', 'codex', 'dsh']) {
    const record = field(state.agentRuntime, key);
    state.agentRuntime[key] = {
      status: 'idle',
      currentAction: null,
      lastActiveAt: isObject(record) && has(record, 'lastActiveAt')
        ? record.lastActiveAt
        : null
    };
  }

  for (const room of state.rooms) recoverRoom(room, now);

  return { source, state, invalid };
}

module.exports = { FORMAT, recover, valid };