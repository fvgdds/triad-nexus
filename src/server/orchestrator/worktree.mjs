import { execFile } from 'node:child_process';
import { mkdtemp, rmdir, writeFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const invokeGit = promisify(execFile);
async function git(cwd, args, encoding = "utf8") {
  const { stdout } = await invokeGit('git', ['--literal-pathspecs', ...args], {
    cwd, encoding, timeout: 30_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
  });
  return stdout;
}
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const safeRelative = (file) => file && !path.isAbsolute(file) && !file.startsWith('.') &&
  file.split('/').every((part) => part && part !== '..' && !/[\\:\u0000]/.test(part));
const allowedPath = (file, declared) => declared.some((entry) => {
  return file.toLowerCase() === entry.toLowerCase() || file.toLowerCase().startsWith(entry.toLowerCase() + '/');
});

export async function findCleanGitBaseline(workspace) {
  try {
    const root = (await git(workspace, ['rev-parse', '--show-toplevel'])).trim();
    if (!samePath(root, workspace)) return null;
    if (await git(workspace, ['status', '--porcelain', '-z', '--untracked-files=all'])) return null;
    const commit = (await git(workspace, ['rev-parse', 'HEAD'])).trim();
    return /^[a-f0-9]{40,64}$/.test(commit) ? commit : null;
  } catch {
    return null;
  }
}

// Git links and unlinks worktrees in shared repository metadata. Only serialize
// these short operations in one workspace. Model work remains concurrent.
const registrations = new Map();
async function withRegistration(workspace, action) {
  const key = path.resolve(workspace).toLowerCase();
  const previous = registrations.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(action);
  registrations.set(key, current);
  try { return await current; }
  finally { if (registrations.get(key) === current) registrations.delete(key); }
}

export async function createTaskWorktree(workspace, commit) {
  const container = await mkdtemp(path.join(os.tmpdir(), 'triad-worktree-'));
  // Git picks its bookkeeping name from the leaf directory. Concurrent adds
  // with the same leaf can race even when their parent directories differ.
  const directory = path.join(container, 'candidate-'+path.basename(container));
  try {
    await withRegistration(workspace, () => git(workspace, [
      '-c', 'core.hooksPath=' + path.join(container, 'disabled-hooks'),
      'worktree', 'add', '--detach', directory, commit]));
  } catch (error) {
    await rmdir(container).catch(() => {});
    throw error;
  }
  return { directory, container, commit, workspace: path.resolve(workspace) };
}

export async function applyTaskWorktree(workspace, worktree, files) {
  async function checkTarget() {
    if (!samePath(workspace, worktree.workspace) ||
        (await git(workspace, ['rev-parse', 'HEAD'])).trim() !== worktree.commit ||
        !samePath((await git(workspace, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim(),
          (await git(worktree.directory, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim())) {
      throw new Error('目标仓库或基线已变更，候选保留待复核');
    }
  }
  await checkTarget();
  const directory = worktree.directory;
  const [tracked, untracked] = await Promise.all([
    git(directory, ['diff', '--name-only', '-z', '--no-renames', worktree.commit]),
    git(directory, ['ls-files', '--others', '--exclude-standard', '-z'])
  ]);
  const changed = [...new Set((tracked + untracked).split('\0').filter(Boolean))];
  const outside = changed.find((file) => !safeRelative(file) || !allowedPath(file, files));
  if (outside) throw new Error('候选改动超出任务范围 · ' + outside);
  if (!changed.length) return [];
  const originalChanges = await git(workspace, ['status', '--porcelain', '-z', '--untracked-files=all', '--', ...changed]);
  if (originalChanges) throw new Error('原工作区的对应文件已有新改动，请审查候选差异');
  const newFiles = untracked.split('\0').filter(Boolean);
  if (newFiles.length) await git(directory, ['add', '--intent-to-add', '--', ...newFiles]);
  const patch = await git(directory, ['diff', '--binary', '--no-renames', '--no-ext-diff', '--no-textconv', worktree.commit, '--', ...changed], 'buffer');
  if (!patch.length) return [];
  const patchFile = path.join(worktree.container, 'candidate.patch');
  // Keep Git's patch generation and application separate from model-produced text.
  await writeFile(patchFile, patch);
  await git(workspace, ['apply', '--check', patchFile]);
  await checkTarget();
  await git(workspace, ['apply', patchFile]);
  return changed;
}


export async function disposeTaskWorktree(workspace, worktree) {
  if (path.basename(worktree.directory) !== 'candidate-'+path.basename(worktree.container) ||
      path.dirname(worktree.directory) !== worktree.container ||
      !path.basename(worktree.container).startsWith('triad-worktree-')) {
    throw new Error('候选工作区路径无法确认');
  }
  await withRegistration(workspace, () => git(workspace, ['worktree', 'remove', '--force', worktree.directory]));
  await unlink(path.join(worktree.container, 'candidate.patch')).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  await rmdir(worktree.container);
}
