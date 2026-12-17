// 清理低频 skill、subagent：候选（只读）、移除（默认预演）、还原。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { inventory, readJson, namesOf, SOURCE_LABEL } from './inventory.js';
import { usageIndex, summary } from './stats.js';
import { trashDir, userSettingsPath } from './paths.js';

const DAY = 86400000;

export function candidates(db, { days = 30, maxCalls = 1, project, now = Date.now() } = {}) {
  const usage = usageIndex(db, { days });
  const items = inventory({ project }).filter((i) => (i.kind === 'skill' || i.kind === 'subagent') && i.enabled);
  const list = [];
  for (const it of items) {
    let recent = 0; let total = 0; let last = 0;
    for (const n of new Set(namesOf(it))) {
      const u = usage.get(`${it.kind}:${n}`);
      if (!u) continue;
      recent += u.recent; total += u.total; last = Math.max(last, u.last_ts || 0);
    }
    if (recent <= maxCalls) list.push({ ...it, recent, total, last_ts: last || null });
  }
  list.sort((a, b) => a.recent - b.recent || (a.last_ts || 0) - (b.last_ts || 0) || a.name.localeCompare(b.name));
  const s = summary(db);
  const coveredDays = s.firstTs ? Math.floor((now - s.firstTs) / DAY) : 0;
  return { days, maxCalls, coveredDays, insufficient: coveredDays < days, items: list };
}

function parseTarget(t) {
  const m = /^(skill|subagent):(.+)$/.exec(String(t).trim());
  if (!m) throw Object.assign(new Error(`目标格式应为 skill:<名称> 或 subagent:<名称>：${t}`), { code: 'bad_target' });
  return { kind: m[1], name: m[2].trim() };
}

export function planRemoval(targets, { project } = {}) {
  const inv = inventory({ project });
  const actions = [];
  for (const raw of targets) {
    const { kind, name } = parseTarget(raw);
    let matches = inv.filter((i) => i.kind === kind && i.name === name);
    if (!matches.length) matches = inv.filter((i) => i.kind === kind && namesOf(i).includes(name));
    if (matches.length > 1) throw Object.assign(new Error(`${kind}:${name} 匹配到多项，请用完整名称：${matches.map((m) => m.name).join(', ')}`), { code: 'ambiguous' });
    const it = matches[0];
    const tool = kind === 'skill' ? 'Skill' : 'Agent';
    if (it && (it.source === 'user' || it.source === 'project')) {
      actions.push({ type: 'move', kind, name, source: it.source, from: it.path, desc: `把${SOURCE_LABEL[it.source]} ${kind} 移到回收目录：${it.path}` });
    } else {
      const rule = `${tool}(${it ? it.name : name})`;
      const label = it ? `插件 ${it.plugin} 的 ${kind}` : `未在磁盘上找到，按内置 ${kind} 处理`;
      actions.push({ type: 'deny', kind, name: it ? it.name : name, source: it ? 'plugin' : 'builtin', settingsPath: userSettingsPath(), rule, desc: `${label}：在 ${userSettingsPath()} 的 permissions.deny 加 ${rule}` });
    }
  }
  return actions;
}

function loadSettingsStrict(file) {
  if (!fs.existsSync(file)) return {};
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
    throw Object.assign(new Error(`${file} 不是合法 JSON，未做任何修改`), { code: 'bad_settings' });
  }
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.toolstat-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function move(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try { fs.renameSync(from, to); } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

function batchId(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${crypto.randomBytes(2).toString('hex')}`;
}

export function applyRemoval(actions) {
  // 先校验 settings 能解析，避免移了一半才失败。
  const settingsCache = new Map();
  for (const a of actions) if (a.type === 'deny' && !settingsCache.has(a.settingsPath)) settingsCache.set(a.settingsPath, loadSettingsStrict(a.settingsPath));
  for (const a of actions) if (a.type === 'move' && !fs.existsSync(a.from)) throw Object.assign(new Error(`路径不存在：${a.from}`), { code: 'not_found' });

  const id = batchId();
  const dir = path.join(trashDir(), id);
  fs.mkdirSync(dir, { recursive: true });
  const done = [];
  for (const a of actions) {
    if (a.type === 'move') {
      const to = path.join(dir, a.source, a.kind === 'skill' ? 'skills' : 'agents', path.basename(a.from));
      move(a.from, to);
      done.push({ ...a, to });
    } else {
      const s = settingsCache.get(a.settingsPath);
      s.permissions = s.permissions || {};
      s.permissions.deny = Array.isArray(s.permissions.deny) ? s.permissions.deny : [];
      const added = !s.permissions.deny.includes(a.rule);
      if (added) s.permissions.deny.push(a.rule);
      done.push({ ...a, added });
    }
  }
  for (const [file, obj] of settingsCache) writeJson(file, obj);
  const manifest = { id, created_at: new Date().toISOString(), restored: false, actions: done };
  writeJson(path.join(dir, 'manifest.json'), manifest);
  return manifest;
}

export function listBatches() {
  let names = [];
  try { names = fs.readdirSync(trashDir()); } catch { return []; }
  return names.map((n) => readJson(path.join(trashDir(), n, 'manifest.json'), null)).filter(Boolean)
    .sort((a, b) => b.id.localeCompare(a.id));
}

export function restore(id) {
  const batches = listBatches();
  const m = id ? batches.find((b) => b.id === id) : batches.find((b) => !b.restored);
  if (!m) throw Object.assign(new Error(id ? `找不到批次 ${id}` : '没有可还原的批次'), { code: 'not_found' });
  if (m.restored) throw Object.assign(new Error(`批次 ${m.id} 已还原过`), { code: 'already_restored' });
  const results = [];
  for (const a of m.actions) {
    if (a.type === 'move') {
      if (fs.existsSync(a.from)) { results.push({ ok: false, desc: `原位置已存在，跳过：${a.from}` }); continue; }
      move(a.to, a.from);
      results.push({ ok: true, desc: `已还原：${a.from}` });
    } else if (a.added) {
      const s = loadSettingsStrict(a.settingsPath);
      const deny = s.permissions?.deny;
      if (Array.isArray(deny) && deny.includes(a.rule)) {
        s.permissions.deny = deny.filter((r) => r !== a.rule);
        writeJson(a.settingsPath, s);
      }
      results.push({ ok: true, desc: `已删除 deny 规则：${a.rule}` });
    } else {
      results.push({ ok: true, desc: `deny 规则 ${a.rule} 在移除前就存在，保留不动` });
    }
  }
  m.restored = true;
  m.restored_at = new Date().toISOString();
  writeJson(path.join(trashDir(), m.id, 'manifest.json'), m);
  return { id: m.id, results };
}
