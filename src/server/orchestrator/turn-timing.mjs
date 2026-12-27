// Calls can overlap, even on the same seat. Sum call time separately from
// wall-clock time, counting each distinct seat only once per time segment.
export function turnTiming(intervals, start, end) {
  const timing = { elapsedMs: 0, overlapMs: 0, totalTurnMs: 0, turns: 0, activeMs: 0, peakAgents: 0 };
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !Number.isFinite(end - start)) {
    return timing;
  }
  timing.elapsedMs = end - start;
  const events = [];
  for (const turn of Array.isArray(intervals) ? intervals : []) {
    const id = typeof turn?.agentId === 'string' && turn.agentId.trim();
    if (!id || !Number.isFinite(turn.start) || !Number.isFinite(turn.end)) continue;
    const from = Math.max(start, turn.start);
    const to = Math.min(end, turn.end);
    if (from >= to) continue;
    timing.turns++;
    timing.totalTurnMs += to - from;
    events.push({ at: from, id, delta: 1 }, { at: to, id, delta: -1 });
  }

  events.sort((a, b) => a.at - b.at);
  const active = new Map();
  let previous = start;
  for (const { at, id, delta } of events) {
    // Ignore zero-length segments when calls start and end at the same time.
    if (at > previous && active.size) {
      timing.activeMs += at - previous;
      if (active.size >= 2) timing.overlapMs += at - previous;
      timing.peakAgents = Math.max(timing.peakAgents, active.size);
    }
    const count = (active.get(id) || 0) + delta;
    if (count) active.set(id, count);
    else active.delete(id);
    previous = at;
  }
  return timing;
}
