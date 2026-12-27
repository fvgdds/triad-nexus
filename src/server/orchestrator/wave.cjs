'use strict';
const FORMAT = 1;

function own(task, key, fallback) {
  return Object.prototype.hasOwnProperty.call(task, key) ? task[key] : fallback;
}

function clash(a, b) {
  if (a.device && b.device) return true;
  if (a.services.some(s => b.services.includes(s))) return true;
  if (a.read || b.read) return false;
  if (a.serial || b.serial || !a.files.length || !b.files.length) return true;
  return a.files.some(x => b.files.some(y =>
    x === y || x.startsWith(y + '/') || y.startsWith(x + '/')
  ));
}

function better(candidate, best) {
  if (candidate.indices.length !== best.indices.length) {
    return candidate.indices.length > best.indices.length;
  }
  if (candidate.weight !== best.weight) return candidate.weight > best.weight;
  if (candidate.owners !== best.owners) return candidate.owners > best.owners;
  if (candidate.judges !== best.judges) return candidate.judges < best.judges;
  for (const key of ['indices', 'seats']) {
    for (let i = 0; i < candidate[key].length; i++) {
      if (candidate[key][i] !== best[key][i]) {
        return candidate[key][i] < best[key][i];
      }
    }
  }
  return false;
}

function dispatch(jobs, busy) {
  const tasks = jobs.map(task => ({
    id: task.id,
    seats: task.seats,
    owner: own(task, 'owner', undefined),
    judge: own(task, 'judge', undefined),
    weight: own(task, 'weight', 0),
    files: own(task, 'files', []).map(path => path.toLowerCase()),
    services: own(task, 'services', []),
    read: own(task, 'read', false),
    serial: own(task, 'serial', false),
    device: own(task, 'device', false)
  }));

  const conflicts = tasks.map((task, i) =>
    tasks.slice(0, i).map(other => clash(task, other))
  );
  const taken = new Set(busy);
  const indices = [];
  const seats = [];
  let best = { indices: [], seats: [], weight: 0, owners: 0, judges: 0 };

  function search(start, weight, owners, judges) {
    const candidate = { indices, seats, weight, owners, judges };
    if (better(candidate, best)) {
      best = { ...candidate, indices: indices.slice(), seats: seats.slice() };
    }
    if (indices.length === 3) return;

    for (let i = start; i < tasks.length; i++) {
      if (indices.length + tasks.length - i < best.indices.length) break;
      if (indices.some(j => conflicts[i][j])) continue;
      const task = tasks[i];
      for (let s = 0; s < task.seats.length; s++) {
        const member = task.seats[s];
        if (taken.has(member)) continue;
        taken.add(member);
        indices.push(i);
        seats.push(s);
        search(
          i + 1,
          weight + task.weight,
          owners + Number(member === task.owner),
          judges + Number(member === task.judge)
        );
        seats.pop();
        indices.pop();
        taken.delete(member);
      }
    }
  }

  search(0, 0, 0, 0);
  return best.indices.map((i, k) => [tasks[i].id, tasks[i].seats[best.seats[k]]]);
}

module.exports = { FORMAT, dispatch };