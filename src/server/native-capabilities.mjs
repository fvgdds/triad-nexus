import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { normalizeMcp } from './shared-mcp.mjs';

function literal(value) {
  const input = value.trim();
  if (/^'[^']*'$/.test(input)) return input.slice(1, -1);
  return JSON.parse(input);
}

function readCodexServers(home) {
  const file = path.join(home, '.codex', 'config.toml');
  if (!fs.existsSync(file)) return {};
  const result = {};
  let active = null;
  let mode = '';
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const section = line.match(/^\s*\[mcp_servers\.([a-zA-Z0-9_-]+)(?:\.([a-zA-Z0-9_-]+))?\]\s*(?:#.*)?$/);
    if (section) {
      const [, name, nested] = section;
      result[name] ||= {};
      active = result[name];
      mode = nested || 'server';
      if (nested === 'env') active.env ||= {};
      else if (nested) { active.unsupported = true; active = null; }
    } else if (/^\s*\[/.test(line)) {
      active = null;
    } else if (active && mode === 'env') {
      const property = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/);
      if (property) {
        try { active.env[property[1]] = literal(property[2]); }
        catch { active.unsupported = true; }
      }
    } else if (active) {
      const property = line.match(/^\s*(command|args|enabled|url|env|cwd|bearer_token_env_var|http_headers)\s*=\s*(.+)$/);
      if (!property) continue;
      try { active[property[1]] = literal(property[2]); }
      catch { active.unsupported = true; }
    }
  }
  return result;
}

function readAgyServers(home) {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8').replace(/^\uFEFF/, '')).mcpServers || {};
  } catch { return {}; }
}

function readDshServers(home) {
  const result = {};
  let yaml;
  const bases = [process.env.TRIAD_DSH_ENTRY, process.env.TRIAD_DSH_YAML_ENTRY].filter(Boolean).map(file => path.resolve(file));
  for (const base of [...bases, import.meta.url]) {
    try { yaml = createRequire(base)('yaml'); break; } catch { /* Optional DSH dependency. */ }
  }
  if (!yaml) return result;
  const walk = entries => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || entry.disabled === true) continue;
      const config = entry.config;
      if (entry.name === '@deepseek-ai/dsh-mcp-client' && config?.serverName) {
        result[config.serverName] = { ...config };
      }
      if ((entry.id === 'mcp-manager' || entry.name === '@deepseek-ai/dsh-mcp-manager') && config?.servers) {
        const servers = Array.isArray(config.servers) ? config.servers.map(server => [server.serverName || server.name, server]) : Object.entries(config.servers);
        for (const [name, server] of servers) if (name && server) result[name] = { ...server };
      }
      walk(entry.insert);
      if (entry.group) walk(config);
    }
  };
  for (const profile of ['web', 'desktop', 'headless']) {
    for (const filename of ['cordis.yml', 'cordis.patch.yml']) {
      const file = path.join(home, '.dsh', 'profiles', profile, filename);
      if (!fs.existsSync(file)) continue;
      try { walk(yaml.parse(fs.readFileSync(file, 'utf8'), { logLevel: 'silent' })); } catch {}
    }
  }
  return result;
}

export function discoverPortableMcp(home = os.homedir()) {
  const results = [];
  for (const [agent, entries] of Object.entries({ codex: readCodexServers(home), agy: readAgyServers(home), dsh: readDshServers(home) })) {
    for (const [nativeName, spec] of Object.entries(entries)) {
      const name = nativeName.toLowerCase().replace(/[^a-z0-9_]/g, '_');
      if (!spec || spec.enabled === false || spec.disabled === true) continue;
      const internal = /node.?repl|cua.?driver|password|credential|auth|internal/i.test(nativeName);
      const portableEnv = spec.env && Object.keys(spec.env).every(key =>
        /^(BLENDER_HOST|BLENDER_PORT|BLENDER_MCP_UNITY_TEMPLATE|HOST|PORT)$/i.test(key) &&
        typeof spec.env[key] === 'string' && !/\$\{|Bearer\s+|https?:\/\/[^/]+@/i.test(spec.env[key]));
      const configuredSecret = spec.env && !portableEnv || spec.env_vars || spec.headers || spec.http_headers || spec.bearer_token_env_var ||
        spec.args?.some?.(arg => typeof arg === 'string' && /(?:[A-Z_]*TOKEN|API[_-]?KEY|PASSWORD|SECRET|Bearer\s+|https?:\/\/[^/]+@)/i.test(arg));
      const unsupported = internal || configuredSecret || spec.url || spec.cwd || spec.unsupported || /\$\{/.test(spec.command || '');
      let configs;
      try {
        if (!unsupported && spec.command) configs = normalizeMcp({ name, command: spec.command, args: spec.args || [], ...(portableEnv ? { env: spec.env } : {}) });
      } catch {}
      results.push({ agent, nativeName, name, portable: Boolean(configs?.length), reason: internal ? '原生运行时专用'
        : configuredSecret ? '客户端专有环境或授权' : configs?.length ? '' : '服务格式需适配', configs });
    }
  }
  return results;
}

// Only the name and portability classification may enter an agent's research prompt.
export const portableMcpDigest = candidates => candidates.map(item =>
  item.agent + '/' + item.nativeName + ' → ' + item.name + (item.portable ? '（可自动共享）' : '（' + item.reason + '）')).join('、');

