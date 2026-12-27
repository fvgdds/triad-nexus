import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { normalizeMcp } from './shared-mcp.mjs';

const MANAGED_MARKER = '.triad-nexus-shared.json';

function slugify(input) {
  const clean = String(input || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean || `skill-${Date.now().toString(36)}`;
}

function getNativeSkillTargets(home) {
  return {
    agy: path.join(home, '.gemini', 'config', 'skills'),
    codex: path.join(home, '.codex', 'skills'),
    dsh: path.join(home, '.dsh', 'skills')
  };
}

function fingerprint(directory, includeMarker = false) {
  const hash = createHash('sha256');
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === MANAGED_MARKER && !includeMarker) continue;
      const current = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error('共享目录包含链接');
      if (entry.isDirectory()) walk(current);
      else if (entry.isFile()) {
        hash.update(JSON.stringify(path.relative(directory, current)));
        hash.update(createHash('sha256').update(fs.readFileSync(current)).digest());
      }
    }
  }
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('共享目录是链接');
  walk(directory);
  return hash.digest('hex');
}

function mountSources(item) {
  const mounts = new Map();
  for (const skill of item.skills || []) {
    const source = path.dirname(skill.file);
    const slug = source === item.dirPath ? item.slug : slugify(skill.name);
    if (!mounts.has(slug)) mounts.set(slug, source);
  }
  if (!mounts.size) mounts.set(item.slug, item.dirPath);
  return [...mounts].map(([slug, source]) => ({ slug, source }));
}

function targetDetails(dest, sourceHash, owner) {
  try {
    const hash = fingerprint(dest);
    let marker;
    try { marker = JSON.parse(fs.readFileSync(path.join(dest, MANAGED_MARKER), 'utf8')); } catch {}
    const managed = marker?.managedBy === 'triad-nexus' && marker.slug === owner;
    return { status: sourceHash && hash === sourceHash ? (managed ? 'synced' : 'identical') : 'conflict',
      managed, hash, lastSynced: marker?.hash };
  } catch (error) {
    return { status: error.code === 'ENOENT' ? 'missing' : 'conflict' };
  }
}

function nativeDetails(item, home) {
  const sources = mountSources(item).map(({ slug, source }) => {
    let sourceHash;
    try { sourceHash = fingerprint(source); } catch {}
    return { slug, sourceHash };
  });
  return Object.fromEntries(Object.entries(getNativeSkillTargets(home)).map(([agent, base]) => {
    const entries = sources.map(({ slug, sourceHash }) => ({
      slug, ...targetDetails(path.join(base, slug), sourceHash, item.slug)
    }));
    const status = entries.some(entry => entry.status === 'conflict') ? 'conflict'
      : entries.some(entry => entry.status === 'missing') ? 'missing'
      : entries.some(entry => entry.managed) ? 'synced' : 'identical';
    return [agent, { status, entries: entries.map(({ slug, status }) => ({ slug, status })) }];
  }));
}

function readOptionalJson(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function skillsIn(dir) {
  const files = [];
  const root = path.join(dir, 'SKILL.md');
  if (fs.existsSync(root)) files.push(root);
  const nested = path.join(dir, 'skills');
  if (fs.existsSync(nested)) for (const entry of fs.readdirSync(nested, { withFileTypes: true })) {
    const file = path.join(nested, entry.name, 'SKILL.md');
    if (entry.isDirectory() && fs.existsSync(file)) files.push(file);
  }
  return files.map(file => {
    const header = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] || '';
    const field = key => header.match(new RegExp('^' + key + ':[ \\t]*(.*)$', 'm'))?.[1]?.trim();
    return { file, name: field('name') || path.basename(path.dirname(file)),
      description: field('description')?.slice(0, 160) || '按需读取技能说明' };
  });
}

export class SharedArsenalManager {
  constructor(rootDir, { nativeHome = os.homedir() } = {}) {
    this.rootDir = rootDir;
    this.nativeHome = nativeHome;
    this.arsenalDir = path.join(rootDir, 'shared-arsenal');
    this.skillsDir = path.join(this.arsenalDir, 'skills');
    this.pluginsDir = path.join(this.arsenalDir, 'plugins');
    this.registryFile = path.join(this.arsenalDir, 'registry.json');
    this.items = [];
    this.revision = 0;
    this.writes = Promise.resolve();
  }

  async init() {
    await fsp.mkdir(this.skillsDir, { recursive: true });
    await fsp.mkdir(this.pluginsDir, { recursive: true });

    let found = false;
    let damaged = false;
    for (const suffix of ['', '.tmp', '.bak']) {
      const file = this.registryFile + suffix;
      if (!fs.existsSync(file)) continue;
      const raw = await fsp.readFile(file, 'utf8');
      try {
        const entries = JSON.parse(raw);
        if (!Array.isArray(entries) || entries.some(item => typeof item?.slug !== 'string')) throw new Error('清单无效');
        this.items = entries;
        found = true;
        if (suffix) await this._saveRegistry();
        break;
      } catch (error) {
        if (found) throw error;
        await fsp.copyFile(file, file + '.preserved-' + Date.now(), fs.constants.COPYFILE_EXCL);
        damaged = true;
      }
    }

    for (const item of this.items) {
      try {
        item.mcp = normalizeMcp(item.mcp && !Array.isArray(item.mcp)
          ? { name: item.slug.replace(/[^a-z0-9_]/g, '_'), ...item.mcp } : item.mcp);
      } catch { item.mcp = []; }
      if (!item.skills) item.skills = skillsIn(item.dirPath);
    }
    if (!found && !damaged) {
      await this._seedDefaults();
    }
    return this.items;
  }

  async _seedDefaults() {
    await this.createCustomItem({
      name: 'triad-gap-hunter',
      kind: 'skill',
      description: '三方共享交叉抓漏与边界审计技能：专项排查空值、异步竞态、路径转义与遗漏分支',
      content: [
        '---',
        'name: triad-gap-hunter',
        'description: 三方共享交叉抓漏与边界审计技能：专项排查空值、异步竞态、Windows 路径转义与需求遗漏分支。',
        '---',
        '',
        '# Triad Gap Hunter（三枢交叉抓漏清单）',
        '',
        '在复核队友交付成果或在群聊中交叉审查时，逐项核对以下高发遗漏点：',
        '1. **输入与空态边界**：空字符串、`null/undefined`、空数组、超大输入或非 UTF-8 字符是否会导致崩溃。',
        '2. **异步与并发竞态**：未捕获的 Promise rejection、超时未清理的子进程或句柄、重复点击重入。',
        '3. **Windows 平台兼容**：路径分隔符、含空格路径引号、命令长度上限、文件占用锁。',
        '4. **需求闭环核对**：对照原始群聊指令，明确指出哪条细分要求被漏掉，给出可直接落地的修补建议。'
      ].join('\n'),
      syncNative: false
    });

    await this.createCustomItem({
      name: 'triad-arena-kit',
      kind: 'plugin',
      description: '三方共享攻防沙盒与策略擂台辅助插件：提供快速协议自检与标准回合模拟脚本',
      content: [
        '---',
        'name: triad-arena-kit',
        'description: 三方共享攻防沙盒与策略擂台辅助插件：提供 Bot 标准协议自检与沙盒断言辅助脚本。',
        '---',
        '',
        '# Triad Arena Kit（三枢攻防辅助套件）',
        '',
        '所有参赛 Agent 均可直接调用本插件目录下的 `scripts/test-bot-io.mjs` 自测自己的参赛 Bot 是否符合标准 JSON 输入输出协议：',
        '```bash',
        'node "<pluginDir>/scripts/test-bot-io.mjs" ./bots/my-bot.mjs',
        '```'
      ].join('\n'),
      scriptName: 'test-bot-io.mjs',
      scriptContent: [
        'import { spawnSync } from "node:child_process";',
        'const botPath = process.argv[2];',
        'if (!botPath) { console.error("Usage: node test-bot-io.mjs <bot.mjs>"); process.exit(1); }',
        'const sample = JSON.stringify({ round: 1, history: [], scores: { self: 0, opponents: [0, 0] } });',
        'const res = spawnSync(process.execPath, [botPath], { input: sample, encoding: "utf8", timeout: 5000 });',
        'if (res.status !== 0) { console.error("Bot exited non-zero:", res.stderr); process.exit(1); }',
        'try {',
        '  const parsed = JSON.parse(res.stdout.trim());',
        '  console.log("OK! Valid JSON move:", parsed);',
        '} catch (e) {',
        '  console.error("Invalid JSON stdout:", res.stdout);',
        '  process.exit(1);',
        '}'
      ].join('\n'),
      syncNative: false
    });
  }

  listItems() {
    return this.items.map(item => {
      const clients = item.syncNative ? nativeDetails(item, this.nativeHome) : {};
      return { ...item, nativeClients: clients, syncedClients: Object.keys(clients).filter(agent =>
        ['synced', 'identical'].includes(clients[agent].status)) };
    });
  }

  mutate(action) {
    const current = this.writes.then(action);
    this.writes = current.catch(() => {});
    return current;
  }

  getActiveItems() {
    return this.items.filter((it) => it.enabled !== false);
  }

  formatSharedArsenalPrompt() {
    const active = this.getActiveItems();
    if (!active.length) return '';
    const lines = ['', '【当前三枢共享技能索引，按需读取对应 SKILL.md。只使用本轮需要的技能。】'];
    for (const item of active) {
      for (const skill of item.skills || []) {
        lines.push('- ' + skill.name + ' — ' + skill.description + ' (' + skill.file + ')');
      }
    }
    return lines.length > 2 ? lines.join('\n') : '';
  }

  async _saveRegistry() {
    const tmp = `${this.registryFile}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(this.items, null, 2), 'utf8');
    await fsp.rename(tmp, this.registryFile);
    const backup = this.registryFile + '.bak';
    await fsp.copyFile(this.registryFile, backup + '.new');
    await fsp.rename(backup + '.new', backup);
    this.revision++;
  }

  /**
   * Syncs a shared item into Antigravity (~/.gemini/config/skills), Codex (~/.codex/skills),
   * and DSH Desktop (~/.dsh/skills) so all 3 native agents share it globally too!
   * Never overwrites pre-existing non-managed user folders.
   */
  async syncItemToNativeClients(slug, enableSync = true) {
    const item = this.items.find((x) => x.slug === slug);
    if (!item) throw new Error(`未找到共享项: ${slug}`);

    const notes = [];
    for (const { slug: nativeSlug, source } of mountSources(item)) {
      let sourceHash;
      try { sourceHash = fingerprint(source); }
      catch (error) { if (enableSync) throw error; }
      for (const [agent, base] of Object.entries(getNativeSkillTargets(this.nativeHome))) {
        const dest = path.join(base, nativeSlug);
        const current = targetDetails(dest, sourceHash, item.slug);
        const owned = current.managed && (current.status === 'synced' || current.hash === current.lastSynced);
        if (!enableSync) {
          if (owned && fingerprint(dest) === current.hash) await fsp.rm(dest, { recursive: true, force: true });
          else if (current.managed) notes.push(agent + ' 保留了修改过的文件');
          continue;
        }
        if (['identical', 'synced'].includes(current.status)) continue;
        if (current.status !== 'missing' && !owned) {
          notes.push(agent + ' 保留现有同名文件');
          continue;
        }
        await fsp.mkdir(base, { recursive: true });
        const staging = await fsp.mkdtemp(path.join(base, '.triad-stage-'));
        const candidate = path.join(staging, 'item');
        const previous = path.join(staging, 'previous');
        let movedPrevious = false;
        let preserve = false;
        try {
          await fsp.cp(source, candidate, { recursive: true, filter: file => path.basename(file) !== MANAGED_MARKER });
          await fsp.writeFile(path.join(candidate, MANAGED_MARKER), JSON.stringify({
            managedBy: 'triad-nexus', slug: item.slug, hash: sourceHash, syncedAt: new Date().toISOString()
          }), 'utf8');
          if (owned) {
            if (fingerprint(dest) !== current.hash) throw new Error('目录在同步期间发生修改');
            await fsp.rename(dest, previous);
            movedPrevious = true;
          }
          await fsp.rename(candidate, dest);
        } catch (error) {
          if (movedPrevious) {
            try { await fsp.rename(previous, dest); } catch { preserve = true; }
          }
          notes.push(agent + ' 同步失败 ' + (error.code || error.message) + (preserve ? '，备份位于 ' + previous : ''));
        } finally {
          if (!preserve) await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
    item.syncNative = enableSync;
    item.syncNotes = notes;
    item.updatedAt = new Date().toISOString();
    await this._saveRegistry();
    return item;
  }

  async createCustomItem({
    name,
    kind = 'skill',
    description = '',
    content = '',
    scriptName = '',
    scriptContent = '',
    mcpCommand = '',
    mcpArgs = [],
    mcp = null,
    source = '平台内建/手动创建',
    syncNative = true
  }) {
    const safeKind = kind === 'plugin' ? 'plugin' : 'skill';
    const slug = slugify(name);
    if (this.items.some(item => item.slug === slug)) throw new Error('已存在同名共享项，请先移除旧项');
    const servers = normalizeMcp(mcp ?? (mcpCommand ? [{ name: slug.replace(/[^a-z0-9_]/g, '_'), command: mcpCommand, args: mcpArgs }] : []));
    const baseDir = safeKind === 'plugin' ? this.pluginsDir : this.skillsDir;
    const dirPath = path.join(baseDir, slug);
    await fsp.mkdir(dirPath, { recursive: true });

    const skillMdPath = path.join(dirPath, 'SKILL.md');
    const finalMd =
      content && content.trim()
        ? content.trim()
        : [
            '---',
            `name: ${slug}`,
            `description: ${description || name}`,
            '---',
            '',
            `# ${name}`,
            '',
            description || '由 Triad Nexus 共享给 Antigravity、Codex 与 DeepSeek 三方共同使用的技能/插件。'
          ].join('\n');

    await fsp.writeFile(skillMdPath, finalMd + '\n', 'utf8');

    if (scriptName && scriptContent) {
      const scriptsDir = path.join(dirPath, 'scripts');
      await fsp.mkdir(scriptsDir, { recursive: true });
      await fsp.writeFile(path.join(scriptsDir, path.basename(scriptName)), scriptContent, 'utf8');
    }

    if (safeKind === 'plugin') {
      const pluginManifest = {
        name: slug,
        displayName: name,
        description,
        mcp: servers,
        createdAt: new Date().toISOString()
      };
      await fsp.writeFile(path.join(dirPath, 'plugin.json'), JSON.stringify(pluginManifest, null, 2), 'utf8');
    }

    const now = new Date().toISOString();
    const record = {
      slug,
      name: name.trim() || slug,
      kind: safeKind,
      description: description.trim() || '三方共享能力扩展',
      source,
      dirPath,
      skillMdPath,
      mcp: servers,
      mcpActive: false,
      skills: skillsIn(dirPath),
      enabled: true,
      syncNative: false,
      syncedClients: [],
      syncNotes: [],
      installedAt: now,
      updatedAt: now
    };

    const existingIdx = this.items.findIndex((x) => x.slug === slug);
    if (existingIdx >= 0) {
      this.items[existingIdx] = { ...this.items[existingIdx], ...record };
    } else {
      this.items.unshift(record);
    }
    await this._saveRegistry();

    if (syncNative) {
      return this.syncItemToNativeClients(slug, true);
    }
    return record;
  }

  /**
   * Imports a folder from local disk (or from one of the 3 agents' native skill/plugin folders)
   * into the Shared Arsenal and syncs it so all 3 agents share it!
   */
  async installFromDirectory({ sourceDir, kind = 'skill', sourceLabel = '本地目录导入', syncNative = true }) {
    if (!sourceDir || !fs.existsSync(sourceDir)) {
      throw new Error(`源目录不存在: ${sourceDir}`);
    }
    const stat = await fsp.stat(sourceDir);
    const actualDir = stat.isDirectory() ? sourceDir : path.dirname(sourceDir);
    const folderName = path.basename(actualDir);

    // Detect if folder has SKILL.md or nested skills/<name>/SKILL.md or plugin.json
    let skillMdFile = path.join(actualDir, 'SKILL.md');
    let detectedKind = ['plugin.json', '.codex-plugin/plugin.json', '.mcp.json'].some(file =>
      fs.existsSync(path.join(actualDir, file))) ? 'plugin' : kind;
    const manifest = readOptionalJson(path.join(actualDir, 'plugin.json')) ||
      readOptionalJson(path.join(actualDir, '.codex-plugin', 'plugin.json'));
    const discovered = skillsIn(actualDir);
    let name = folderName;
    let description = `从 ${folderName} 导入的三方共享${detectedKind === 'plugin' ? '插件' : '技能'}`;

    if (!fs.existsSync(skillMdFile)) {
      const nestedSkills = path.join(actualDir, 'skills');
      if (fs.existsSync(nestedSkills)) {
        const subs = fs.readdirSync(nestedSkills, { withFileTypes: true }).filter((d) => d.isDirectory());
        if (subs.length > 0 && fs.existsSync(path.join(nestedSkills, subs[0].name, 'SKILL.md'))) {
          skillMdFile = path.join(nestedSkills, subs[0].name, 'SKILL.md');
          detectedKind = 'plugin';
        }
      }
    }

    if (fs.existsSync(skillMdFile)) {
      const raw = await fsp.readFile(skillMdFile, 'utf8');
      const nMatch = raw.match(/^name:\s*["']?([^\r\n"']+)["']?/m);
      const dMatch = raw.match(/^description:\s*>?-?\s*["']?([^\r\n"']+)/m);
      if (nMatch?.[1]) name = nMatch[1].trim();
      if (dMatch?.[1]) description = dMatch[1].trim().slice(0, 120);
    }

    if (detectedKind === 'plugin' && manifest?.name) name = manifest.name;
    const slug = slugify(name);
    if (this.items.some(item => item.slug === slug)) throw new Error('已存在同名共享项，请先移除旧项');
    const mcps = readOptionalJson(path.join(actualDir, '.mcp.json'))?.mcpServers;
    const bundled = mcps ? Object.entries(mcps).map(([name, server]) => ({ ...server, name })) : manifest?.mcp;
    const candidates = Array.isArray(bundled) ? bundled : bundled?.command ? [{ name: slug.replace(/[^a-z0-9_]/g, '_'), ...bundled }] : [];
    const importNotes = [];
    const servers = candidates.flatMap(server => {
      if (!server?.command || server.env || server.cwd || /\$\{/.test(JSON.stringify(server))) {
        importNotes.push('服务 ' + (server?.name || slug) + ' 需手动配置：当前支持本地 stdio 命令与参数');
        return [];
      }
      try {
        const anchored = candidate => {
          if (typeof candidate !== 'string' || path.isAbsolute(candidate)) return candidate;
          const input = path.resolve(actualDir, candidate);
          return input.startsWith(path.resolve(actualDir) + path.sep) && fs.existsSync(input)
            ? path.join(this.pluginsDir, slug, path.relative(actualDir, input)) : candidate;
        };
        return normalizeMcp({ ...server, command: anchored(server.command), args: (server.args || []).map(anchored) });
      } catch (error) {
        importNotes.push(error.message);
        return [];
      }
    });
    const baseDir = detectedKind === 'plugin' ? this.pluginsDir : this.skillsDir;
    const destDir = path.join(baseDir, slug);

    if (fs.existsSync(destDir) || actualDir === baseDir || path.resolve(destDir).startsWith(path.resolve(actualDir) + path.sep)) {
      throw new Error('导入目录和共享目录重叠或目标已存在');
    }
    await fsp.cp(actualDir, destDir, {
      recursive: true,
      filter: src => !['node_modules', '.git', MANAGED_MARKER].includes(path.basename(src)) && !fs.lstatSync(src).isSymbolicLink()
    });

    // Ensure top-level SKILL.md exists in destDir so all 3 native agents recognize it immediately
    const destSkillMd = path.join(destDir, 'SKILL.md');
    if (!fs.existsSync(destSkillMd) && !discovered.length) {
      if (fs.existsSync(skillMdFile)) {
        await fsp.copyFile(skillMdFile, destSkillMd);
      } else {
        await fsp.writeFile(
          destSkillMd,
          `---\nname: ${slug}\ndescription: ${description}\n---\n\n# ${name}\n\n${description}\n`,
          'utf8'
        );
      }
    }

    const now = new Date().toISOString();
    const record = {
      slug,
      name,
      kind: detectedKind,
      description,
      source: sourceLabel,
      dirPath: destDir,
      skillMdPath: discovered.length ? path.join(destDir, path.relative(actualDir, discovered[0].file)) : destSkillMd,
      mcp: servers,
      mcpActive: false,
      importNotes,
      skills: discovered.length ? discovered.map(skill => ({ ...skill, file: path.join(destDir, path.relative(actualDir, skill.file)) })) : skillsIn(destDir),
      enabled: true,
      syncNative: false,
      syncedClients: [],
      syncNotes: [],
      installedAt: now,
      updatedAt: now
    };

    const idx = this.items.findIndex((x) => x.slug === slug);
    if (idx >= 0) this.items[idx] = record;
    else this.items.unshift(record);
    await this._saveRegistry();

    if (syncNative) {
      return this.syncItemToNativeClients(slug, true);
    }
    return record;
  }

  /**
   * One-click share an existing skill/plugin owned by one agent (e.g., Antigravity's frontend-design)
   * across all 3 agents!
   */
  async shareExistingAgentSkill({ skillName, fromAgent = 'agy', syncNative = true }) {
    const home = this.nativeHome;
    const roots = {
      agy: [path.join(home, '.agents', 'skills'), ...['skills', 'plugins'].map(dir => path.join(home, '.gemini', 'config', dir)),
        path.join(home, '.gemini', 'antigravity', 'builtin', 'skills')],
      codex: [path.join(home, '.codex', 'skills'), path.join(home, '.agents', 'skills'), path.join(home, '.codex', 'plugins')],
      dsh: ['skills', 'plugins'].map(dir => path.join(home, '.dsh', dir))
    };
    if (!roots[fromAgent] || typeof skillName !== 'string' || !skillName || /[\\/:]/.test(skillName) || /^\.{1,2}$/.test(skillName)) {
      throw new Error('技能来源或名称无效');
    }
    const searchRoots = roots[fromAgent];

    let foundDir = null;
    for (const root of searchRoots) {
      if (!fs.existsSync(root)) continue;
      const direct = path.join(root, skillName);
      if (fs.existsSync(direct)) {
        foundDir = direct;
        break;
      }
      // Also check plugin nested skills/<skillName> or matching SKILL.md frontmatter name
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const nested = path.join(root, ent.name, 'skills', skillName);
        if (fs.existsSync(nested)) {
          foundDir = nested;
          break;
        }
        const md = path.join(root, ent.name, 'SKILL.md');
        if (fs.existsSync(md)) {
          try {
            const head = fs.readFileSync(md, 'utf8').slice(0, 600);
            const m = head.match(/^name:\s*["']?([^\r\n"']+)["']?/m);
            if (m?.[1]?.trim() === skillName) {
              foundDir = path.join(root, ent.name);
              break;
            }
          } catch {
            // ignore
          }
        }
      }
      if (foundDir) break;
    }

    if (!foundDir) {
      throw new Error(`未在本机目录中找到技能或插件: ${skillName}`);
    }

    return this.installFromDirectory({
      sourceDir: foundDir,
      kind: 'skill',
      sourceLabel: `从 ${fromAgent.toUpperCase()} 本机库共享`,
      syncNative
    });
  }

  /**
   * Clones a Git repository containing skill(s) or a plugin and installs into Shared Arsenal.
   */
  async installFromGitUrl({ gitUrl, subpath = '', syncNative = true }) {
    const cleanUrl = String(gitUrl || '').trim();
    if (!/^https?:\/\/|^git@/i.test(cleanUrl)) {
      throw new Error('请输入有效的 Git 仓库地址 (https://... 或 git@...)');
    }

    const tmpClone = path.join(os.tmpdir(), `triad-git-${Date.now().toString(36)}`);
    try {
      await new Promise((resolve, reject) => {
        execFile('git', ['clone', '--depth', '1', cleanUrl, tmpClone], { timeout: 60_000, windowsHide: true }, (err, _out, stderr) => {
          if (err) reject(new Error(`Git 克隆失败: ${stderr || err.message}`));
          else resolve();
        });
      });

      const targetDir = subpath ? path.join(tmpClone, subpath) : tmpClone;
      return await this.installFromDirectory({
        sourceDir: targetDir,
        kind: 'skill',
        sourceLabel: `Git: ${cleanUrl}`,
        syncNative
      });
    } finally {
      await fsp.rm(tmpClone, { recursive: true, force: true }).catch(() => {});
    }
  }

  async resolveProjectSkills(requested, inventory) {
    const results = [];
    for (const selection of requested) {
      const [sourceAgent, ...rest] = selection.split('/');
      const name = rest.length ? rest.join('/') : selection;
      const existing = this.getActiveItems().find(item => item.name.toLowerCase() === name.toLowerCase() ||
        item.skills?.some(skill => skill.name.toLowerCase() === name.toLowerCase()));
      if (existing) {
        results.push({ name, status: 'shared', slug: existing.slug });
        continue;
      }
      const order = rest.length ? [sourceAgent] : ['codex', 'agy', 'dsh'];
      const source = order.map(agent => [agent, inventory[agent]?.skills?.find(skill => skill.name.toLowerCase() === name.toLowerCase())])
        .find(([, skill]) => skill?.sourceDir);
      if (!source) {
        results.push({ name, status: 'missing' });
        continue;
      }
      const [agent, skill] = source;
      try {
        const item = await this.mutate(async () => {
          const prior = this.getActiveItems().find(entry => entry.name === skill.name || entry.skills?.some(value => value.name === skill.name));
          return prior || this.installFromDirectory({ sourceDir: skill.sourceDir, sourceLabel: '项目自动共享 · ' + agent, syncNative: false });
        });
        results.push({ name, agent, status: 'shared', slug: item.slug });
      } catch (error) {
        results.push({ name, agent, status: 'unavailable', reason: error.message });
      }
    }
    return results;
  }

  async refreshIndex() {
    let changed = false;
    for (const item of this.items) {
      let skills = [];
      let version = null;
      try {
        skills = skillsIn(item.dirPath);
        version = fingerprint(item.dirPath);
      } catch {}
      if (JSON.stringify(item.skills || []) !== JSON.stringify(skills) || item.contentVersion !== version) {
        item.skills = skills;
        item.contentVersion = version;
        changed = true;
      }
    }
    if (changed) await this._saveRegistry();
    return changed;
  }

  async configureMcp(slug, config, active) {
    const item = this.items.find(candidate => candidate.slug === slug);
    if (!item || item.kind !== 'plugin') throw new Error('请先创建共享插件');
    const servers = config === undefined ? item.mcp || [] : normalizeMcp(config);
    const names = new Set(this.items.filter(other => other !== item && other.mcpActive)
      .flatMap(other => other.mcp.map(server => server.name)));
    if (active && (!servers.length || servers.some(server => names.has(server.name)))) {
      throw new Error('启用 MCP 需要至少一个服务，服务名不能与已启用的服务重复');
    }
    item.mcp = servers;
    item.mcpActive = Boolean(active);
    item.updatedAt = new Date().toISOString();
    await this._saveRegistry();
    return item;
  }

  async toggleItem(slug, enabled) {
    const item = this.items.find((x) => x.slug === slug);
    if (!item) throw new Error(`未找到共享项: ${slug}`);
    item.enabled = Boolean(enabled);
    item.updatedAt = new Date().toISOString();
    if (!item.enabled && item.syncNative) {
      item.restoreNativeOnEnable = true;
      await this.syncItemToNativeClients(slug, false);
    } else if (item.enabled && item.restoreNativeOnEnable) {
      await this.syncItemToNativeClients(slug, true);
      item.restoreNativeOnEnable = false;
    }
    await this._saveRegistry();
    return item;
  }

  async removeItem(slug) {
    const item = this.items.find((x) => x.slug === slug);
    if (!item) throw new Error(`未找到共享项: ${slug}`);
    await this.syncItemToNativeClients(slug, false);
    await fsp.rm(item.dirPath, { recursive: true, force: true });
    this.items = this.items.filter((x) => x.slug !== slug);
    await this._saveRegistry();
    return { removed: slug };
  }
}
