// 列出当前可用的 skill、subagent、MCP 服务器（从磁盘和配置文件读取）。
// Claude Code 内置的 skill、subagent 不在磁盘上，这里列不出来。
import fs from 'node:fs';
import path from 'node:path';
import { claudeDir, claudeJsonPath, userSettingsPath } from './paths.js';

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function frontmatter(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return {}; }
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim();
  }
  return out;
}

function listDirs(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; }
}

function walkMd(dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkMd(p));
    else if (e.isFile() && e.name.endsWith('.md')) out.push(p);
  }
  return out;
}

function scanSkills(dir) {
  const out = [];
  for (const d of listDirs(dir)) {
    const file = path.join(dir, d, 'SKILL.md');
    if (!fs.existsSync(file)) continue;
    const fm = frontmatter(file);
    // 调用名取目录名；frontmatter 里的 name 作为别名。
    out.push({ name: d, alias: fm.name && fm.name !== d ? fm.name : '', path: path.join(dir, d), description: fm.description || '' });
  }
  return out;
}

function scanAgents(dir) {
  return walkMd(dir).map((file) => {
    const fm = frontmatter(file);
    const base = path.basename(file, '.md');
    return { name: fm.name || base, alias: fm.name && fm.name !== base ? base : '', path: file, description: fm.description || '' };
  }).filter((a) => a.name);
}

// 某一项的所有名称（调用名 + 别名）。
export const namesOf = (it) => [it.name, ...(it.aliases || [])];

// 各级 settings：用户级、项目共享、项目本地。
export function settingsFiles(project) {
  return [
    { scope: 'user', path: userSettingsPath() },
    { scope: 'project', path: path.join(project, '.claude', 'settings.json') },
    { scope: 'local', path: path.join(project, '.claude', 'settings.local.json') },
  ];
}

function collectSettings(project) {
  const deny = [];
  const enabledPlugins = {};
  const disabledMcp = new Set();
  const enabledMcp = new Set();
  let enableAllMcp = false;
  for (const s of settingsFiles(project)) {
    const j = readJson(s.path, {}) || {};
    for (const r of j.permissions?.deny || []) deny.push(String(r));
    Object.assign(enabledPlugins, j.enabledPlugins || {});
    for (const n of j.disabledMcpjsonServers || []) disabledMcp.add(n);
    for (const n of j.enabledMcpjsonServers || []) enabledMcp.add(n);
    if (j.enableAllProjectMcpServers) enableAllMcp = true;
  }
  return { deny, enabledPlugins, disabledMcp, enabledMcp, enableAllMcp };
}

// deny 规则是否覆盖某个名称：`Tool(name)` 精确匹配，`Tool(prefix *)` 前缀匹配。
export function deniedBy(deny, tool, names) {
  for (const rule of deny) {
    const m = new RegExp(`^${tool}\\((.*)\\)$`).exec(rule.trim());
    if (!m) continue;
    const pat = m[1].trim();
    for (const n of names) {
      if (pat === n) return rule;
      if (pat.endsWith(' *') && n.startsWith(pat.slice(0, -2))) return rule;
    }
  }
  return null;
}

export function installedPlugins() {
  const base = path.join(claudeDir(), 'plugins');
  const j = readJson(path.join(base, 'installed_plugins.json'), null);
  const out = [];
  const seen = new Set();
  if (j?.plugins && typeof j.plugins === 'object') {
    for (const [key, val] of Object.entries(j.plugins)) {
      const list = Array.isArray(val) ? val : [val];
      for (const v of list) {
        if (!v?.installPath || seen.has(key)) continue;
        seen.add(key);
        out.push({ key, name: key.split('@')[0], marketplace: key.split('@')[1] || '', installPath: v.installPath, version: v.version || '' });
      }
    }
  }
  return out;
}

function pluginMcp(installPath) {
  const servers = {};
  const fromFile = (file) => {
    const j = readJson(file, null);
    if (j && typeof j === 'object') Object.assign(servers, j.mcpServers && typeof j.mcpServers === 'object' ? j.mcpServers : j);
  };
  fromFile(path.join(installPath, '.mcp.json'));
  const manifest = readJson(path.join(installPath, '.claude-plugin', 'plugin.json'), {}) || {};
  if (typeof manifest.mcpServers === 'string') fromFile(path.resolve(installPath, manifest.mcpServers));
  else if (manifest.mcpServers && typeof manifest.mcpServers === 'object') Object.assign(servers, manifest.mcpServers);
  return Object.keys(servers);
}

function pluginDirs(installPath, manifest, key, def) {
  const v = manifest?.[key];
  const list = typeof v === 'string' ? [v] : Array.isArray(v) ? v : [];
  return [path.join(installPath, def), ...list.map((p) => path.resolve(installPath, p))];
}

export function inventory({ project = process.cwd() } = {}) {
  const cfg = collectSettings(project);
  const items = [];
  const add = (it) => {
    it.aliases = [...new Set((it.aliases || []).filter((n) => n && n !== it.name))];
    const names = [it.name, ...it.aliases];
    if (it.kind === 'skill' || it.kind === 'subagent') {
      const rule = deniedBy(cfg.deny, it.kind === 'skill' ? 'Skill' : '(?:Agent|Task)', names);
      if (rule) { it.enabled = false; it.state = `已禁用（deny: ${rule}）`; }
    }
    items.push(it);
  };

  for (const [source, root] of [['user', claudeDir()], ['project', path.join(project, '.claude')]]) {
    for (const s of scanSkills(path.join(root, 'skills'))) add({ kind: 'skill', name: s.name, aliases: [s.alias], source, path: s.path, description: s.description, enabled: true, state: '启用' });
    for (const a of scanAgents(path.join(root, 'agents'))) add({ kind: 'subagent', name: a.name, aliases: [a.alias], source, path: a.path, description: a.description, enabled: true, state: '启用' });
  }

  for (const p of installedPlugins()) {
    const flag = cfg.enabledPlugins[p.key];
    const pluginOn = flag !== false;
    const state = pluginOn ? '启用' : '插件已关闭';
    const manifest = readJson(path.join(p.installPath, '.claude-plugin', 'plugin.json'), {}) || {};
    for (const dir of pluginDirs(p.installPath, manifest, 'skills', 'skills')) {
      for (const s of scanSkills(dir)) add({ kind: 'skill', name: `${p.name}:${s.name}`, aliases: [s.name, s.alias, s.alias && `${p.name}:${s.alias}`], source: 'plugin', plugin: p.key, path: s.path, description: s.description, enabled: pluginOn, state });
    }
    for (const dir of pluginDirs(p.installPath, manifest, 'agents', 'agents')) {
      for (const a of scanAgents(dir)) add({ kind: 'subagent', name: `${p.name}:${a.name}`, aliases: [a.name], source: 'plugin', plugin: p.key, path: a.path, description: a.description, enabled: pluginOn, state });
    }
    for (const srv of pluginMcp(p.installPath)) {
      add({ kind: 'mcp', name: srv, server: `plugin_${p.name}_${srv}`, source: 'plugin', plugin: p.key, enabled: pluginOn, state });
    }
  }

  const cj = readJson(claudeJsonPath(), {}) || {};
  for (const n of Object.keys(cj.mcpServers || {})) add({ kind: 'mcp', name: n, server: n, source: 'user', path: claudeJsonPath(), enabled: true, state: '启用' });
  for (const n of Object.keys(cj.projects?.[project]?.mcpServers || {})) add({ kind: 'mcp', name: n, server: n, source: 'local', path: claudeJsonPath(), enabled: true, state: '启用' });
  const projMcp = readJson(path.join(project, '.mcp.json'), {}) || {};
  const projCfg = cj.projects?.[project] || {};
  const disabled = new Set([...cfg.disabledMcp, ...(projCfg.disabledMcpjsonServers || [])]);
  const enabled = new Set([...cfg.enabledMcp, ...(projCfg.enabledMcpjsonServers || [])]);
  for (const n of Object.keys(projMcp.mcpServers || {})) {
    const on = !disabled.has(n) && (cfg.enableAllMcp || enabled.has(n));
    add({ kind: 'mcp', name: n, server: n, source: 'project', path: path.join(project, '.mcp.json'), enabled: on, state: disabled.has(n) ? '已关闭' : on ? '启用' : '待批准' });
  }
  return items;
}

export const SOURCE_LABEL = { user: '用户级', project: '项目级', local: '项目本地', plugin: '插件', builtin: '内置' };
