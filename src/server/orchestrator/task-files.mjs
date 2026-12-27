import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const textFile = /\.(?:m?[jt]sx?|cjs|py|css|html|md|txt|json|vue|svelte|go|rs|java|kt|cpp|h)$/i;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function readTaskFile(workspace, relative) {
  if (!textFile.test(relative) || path.isAbsolute(relative)) return null;
  const segments = relative.split(/[\\/]/);
  if (segments.some((segment) => !segment || segment.startsWith('.') || segment.includes(':'))) return null;
  const root = await fs.realpath(workspace);
  const candidate = path.join(root, ...segments);
  const real = await fs.realpath(candidate);
  if (path.relative(root, real).split(path.sep)[0] === '..' ||
      path.relative(candidate, real) !== '') return null;
  const stat = await fs.stat(real);
  if (!stat.isFile() || stat.size > 32 * 1024 || stat.nlink !== 1) return null;
  const bytes = await fs.readFile(real);
  if (bytes.includes(0) || bytes.length > 32 * 1024) return null;
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  return { real, text, hash: digest(bytes) };
}

export async function captureTaskFiles(workspace, files) {
  const snapshots = new Map();
  for (const file of files) {
    const snapshot = await readTaskFile(workspace, file).catch(async error => {
      if (error.code !== 'ENOENT') return null;
      const real = path.resolve(await fs.realpath(workspace), file);
      return { real, text: null, hash: null };
    });
    if (snapshot) snapshots.set(file, snapshot);
  }
  return snapshots;
}

export async function compareTaskFiles(workspace, snapshots) {
  const after = await captureTaskFiles(workspace, [...snapshots.keys()]);
  return [...after].flatMap(([file, current]) => {
    const before = snapshots.get(file);
    if (!current.hash || before.hash === current.hash || before.real !== current.real) return [];
    return [{ file, before: before.text, after: current.text, afterHash: current.hash }];
  });
}

export async function revertTaskFile(workspace, change) {
  const current = await readTaskFile(workspace, change.file);
  if (!current || current.hash !== change.afterHash) throw new Error('文件在任务结束后又有变化，无法安全撤销');
  if (change.before === null) {
    await fs.unlink(current.real);
    return;
  }
  const file = await fs.open(current.real, 'r+');
  try {
    const bytes = await file.readFile();
    if (digest(bytes) !== change.afterHash) throw new Error('文件在确认后发生变化，撤销已取消');
    const original = Buffer.from(change.before, 'utf8');
    await file.write(original, 0, original.length, 0);
    await file.truncate(original.length);
  } finally {
    await file.close();
  }
}

export async function bindWorkspace(directory) {
  const root = await fs.realpath(directory);
  const identity = async file => {
    const info = await fs.stat(file, { bigint: true });
    return [info.dev, info.ino, info.birthtimeNs].join('/');
  };
  const git = await identity(path.join(root, '.git')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  return { root, identity: await identity(root), git };
}

export async function assertWorkspace(binding) {
  const current = await bindWorkspace(binding.root);
  if (current.root !== binding.root || current.identity !== binding.identity ||
      (binding.git && current.git !== binding.git)) throw new Error('工作区身份已改变，停止写入');
}

export async function fileVersions(root, files, checkedAt = Infinity) {
  const records = [];
  for (const file of [...new Set(files)].sort()) {
    const target = path.resolve(root, file);
    const relative = path.relative(root, target);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) ||
        path.relative(target, await fs.realpath(target)) !== '') throw new Error('无法确认产物路径 · ' + file);
    const info = await fs.stat(target);
    if (!info.isFile() || Math.floor(info.mtimeMs) > checkedAt) throw new Error('产物缺失或检查后已改变 · ' + file);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(target)) hash.update(chunk);
    records.push({ file, hash: hash.digest('hex') });
  }
  return records;
}

export async function matchVersions(root, versions) {
  const current = await fileVersions(root, versions.map(item => item.file));
  if (JSON.stringify(current) !== JSON.stringify(versions)) throw new Error('产物版本发生变化，请重新验证');
}

// Git for Windows can convert LF to CRLF on checkout. Preserve the actual on-disk digest.
export async function mergedVersions(root, candidate, versions) {
  const current = await fileVersions(root, versions.map(item => item.file));
  for (const [i, record] of current.entries()) {
    if (record.hash === versions[i].hash) continue;
    const [source, target] = await Promise.all([candidate, root].map(dir => fs.readFile(path.join(dir, record.file))));
    const canonical = bytes => bytes.toString('latin1').replace(/\r\n/g, '\n');
    if (digest(source) !== versions[i].hash || digest(target) !== record.hash || source.includes(0) ||
        canonical(source) !== canonical(target)) throw new Error('合入内容不匹配 · ' + record.file);
  }
  return current;
}
