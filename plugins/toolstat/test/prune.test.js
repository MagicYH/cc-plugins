import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setupEnv, write, skillMd } from './helpers.js';
import { inventory, deniedBy } from '../lib/inventory.js';
import { candidates, planRemoval, applyRemoval, restore, listBatches } from '../lib/prune.js';
import { openDb, insertEvents } from '../lib/db.js';
import { main } from '../lib/cli.js';

const env = setupEnv();
const plugin = path.join(env.claude, 'plugins', 'cache', 'mkt', 'pk', '1.0.0');
const settingsFile = path.join(env.claude, 'settings.json');

write(path.join(env.claude, 'skills', 'used-skill', 'SKILL.md'), skillMd('used-skill'));
write(path.join(env.claude, 'skills', 'idle-dir', 'SKILL.md'), skillMd('idle-alias'));
write(path.join(env.claude, 'agents', 'idle-agent.md'), skillMd('idle-agent'));
write(path.join(env.project, '.claude', 'skills', 'proj-skill', 'SKILL.md'), skillMd('proj-skill'));
write(path.join(plugin, '.claude-plugin', 'plugin.json'), { name: 'pk', version: '1.0.0' });
write(path.join(plugin, 'skills', 'ps', 'SKILL.md'), skillMd('ps'));
write(path.join(plugin, 'agents', 'pa.md'), skillMd('pa'));
write(path.join(plugin, '.mcp.json'), { mcpServers: { psrv: { command: 'x' } } });
write(path.join(env.claude, 'plugins', 'installed_plugins.json'), { version: 2, plugins: { 'pk@mkt': [{ scope: 'user', installPath: plugin, version: '1.0.0' }] } });
write(path.join(env.home, '.claude.json'), { mcpServers: { usrv: {} }, projects: { [env.project]: { mcpServers: { lsrv: {} } } } });
write(path.join(env.project, '.mcp.json'), { mcpServers: { jsrv: {} } });
write(settingsFile, { model: 'opus', enabledPlugins: { 'pk@mkt': true }, permissions: { allow: ['Bash(ls)'], deny: ['Skill(old *)'] } });

test('inventory 列出各来源的 skill、subagent、MCP', () => {
  const inv = inventory({ project: env.project });
  const key = (i) => `${i.kind}:${i.name}:${i.source}`;
  const keys = inv.map(key);
  for (const k of ['skill:used-skill:user', 'skill:idle-dir:user', 'subagent:idle-agent:user', 'skill:proj-skill:project',
    'skill:pk:ps:plugin', 'subagent:pk:pa:plugin', 'mcp:psrv:plugin', 'mcp:usrv:user', 'mcp:lsrv:local', 'mcp:jsrv:project']) {
    assert.ok(keys.includes(k), `缺少 ${k}`);
  }
  assert.deepEqual(inv.find((i) => i.name === 'idle-dir').aliases, ['idle-alias']);
  assert.equal(inv.find((i) => i.name === 'jsrv').state, '待批准');
  assert.equal(inv.find((i) => i.name === 'psrv').server, 'plugin_pk_psrv');
});

test('deny 规则匹配', () => {
  assert.equal(deniedBy(['Skill(pk:ps)'], 'Skill', ['pk:ps']), 'Skill(pk:ps)');
  assert.equal(deniedBy(['Skill(old *)'], 'Skill', ['old-thing']), 'Skill(old *)');
  assert.equal(deniedBy(['Agent(x)'], '(?:Agent|Task)', ['x']), 'Agent(x)');
  assert.equal(deniedBy(['Skill(a)'], 'Skill', ['b']), null);
});

test('低频候选：按别名累计调用次数，只列出 skill 和 subagent', async () => {
  const db = await openDb();
  const now = Date.now();
  insertEvents(db, [
    ...[1, 2, 3].map((i) => ({ id: `u${i}`, ts: now - i * 1000, kind: 'skill', name: 'used-skill', source: 'hook' })),
    ...[1, 2].map((i) => ({ id: `a${i}`, ts: now - i * 1000, kind: 'skill', name: i === 1 ? 'idle-alias' : 'idle-dir', source: 'hook' })),
    { id: 'p1', ts: now, kind: 'skill', name: 'ps', source: 'hook' },
    { id: 'first', ts: now - 40 * 86400000, kind: 'tool', name: 'Bash', source: 'import' },
  ]);
  const r = candidates(db, { days: 30, maxCalls: 1, project: env.project });
  const names = r.items.map((i) => i.name);
  assert.ok(!names.includes('used-skill'));
  assert.ok(!names.includes('idle-dir'), '别名的调用也要算上（2 次 > 1）');
  assert.ok(names.includes('pk:ps'), '插件 skill 用裸名调用了 1 次，仍是候选');
  assert.ok(names.includes('idle-agent'));
  assert.ok(names.every((n) => !['psrv', 'usrv'].includes(n)));
  assert.equal(r.insufficient, false);
  db.close();
});

test('remove 不带 --confirm 只预演，不改任何东西', async () => {
  const before = fs.readFileSync(settingsFile, 'utf8');
  const out = [];
  await main(['remove', 'skill:idle-dir', 'subagent:pk:pa', '--project', env.project], (s) => out.push(s));
  assert.match(out.join('\n'), /预演/);
  assert.ok(fs.existsSync(path.join(env.claude, 'skills', 'idle-dir')));
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), before);
});

test('remove --confirm 移文件、加 deny；restore 全部还原', () => {
  const plan = planRemoval(['skill:idle-dir', 'subagent:idle-agent', 'skill:pk:ps', 'subagent:pa', 'subagent:Explore'], { project: env.project });
  assert.deepEqual(plan.map((a) => a.type), ['move', 'move', 'deny', 'deny', 'deny']);
  assert.equal(plan[3].rule, 'Agent(pk:pa)', '裸名解析到插件全名');
  assert.equal(plan[4].source, 'builtin');
  const m = applyRemoval(plan);
  assert.ok(!fs.existsSync(path.join(env.claude, 'skills', 'idle-dir')));
  assert.ok(fs.existsSync(path.join(env.root, 'stat', 'trash', m.id, 'user', 'skills', 'idle-dir', 'SKILL.md')));
  const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.deepEqual(s.permissions.deny, ['Skill(old *)', 'Skill(pk:ps)', 'Agent(pk:pa)', 'Agent(Explore)']);
  assert.equal(s.model, 'opus', '其他配置保留');
  assert.deepEqual(s.permissions.allow, ['Bash(ls)']);
  const inv = inventory({ project: env.project });
  assert.equal(inv.find((i) => i.name === 'pk:ps').enabled, false);

  const r = restore();
  assert.equal(r.id, m.id);
  assert.ok(fs.existsSync(path.join(env.claude, 'skills', 'idle-dir', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(env.claude, 'agents', 'idle-agent.md')));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).permissions.deny, ['Skill(old *)']);
  assert.equal(listBatches()[0].restored, true);
  assert.throws(() => restore(), /没有可还原的批次/);
});

test('settings.json 损坏时不做任何修改', () => {
  const plan = planRemoval(['skill:idle-dir', 'skill:pk:ps'], { project: env.project });
  const good = fs.readFileSync(settingsFile, 'utf8');
  fs.writeFileSync(settingsFile, '{ broken');
  assert.throws(() => applyRemoval(plan), /不是合法 JSON/);
  assert.ok(fs.existsSync(path.join(env.claude, 'skills', 'idle-dir')));
  fs.writeFileSync(settingsFile, good);
});

test('目标格式错误时报错', () => {
  assert.throws(() => planRemoval(['foo'], { project: env.project }), /目标格式/);
});
