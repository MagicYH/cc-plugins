import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setupEnv } from './helpers.js';
import { openDb, ingestPending, insertEvents } from '../lib/db.js';
import { summary, ranking, daily, usageIndex } from '../lib/stats.js';
import { pendingPath } from '../lib/paths.js';

const env = setupEnv();
const hook = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'hooks', 'record.js');
const run = (mode, input) => spawnSync('node', [hook, mode], { input: typeof input === 'string' ? input : JSON.stringify(input), env: process.env, encoding: 'utf8' });

test('hook 脚本写库，不输出内容，坏输入也退出 0', async () => {
  let r = run('tool', { session_id: 's1', tool_name: 'Skill', tool_input: { skill: 'a' }, tool_use_id: 't1' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
  run('tool-failure', { session_id: 's1', tool_name: 'Bash', tool_input: {}, tool_use_id: 't2' });
  run('expansion', { session_id: 's1', command_name: 'a', expansion_type: 'slash_command' });
  r = run('tool', 'not json');
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  const db = await openDb();
  const rows = ranking(db, {});
  assert.equal(rows.find((x) => x.kind === 'skill' && x.name === 'a').count, 2);
  assert.equal(rows.find((x) => x.name === 'Bash').failed, 1);
  db.close();
  assert.ok(fs.existsSync(path.join(env.root, 'stat', 'toolstat.db')));
});

test('同一 tool_use_id 只记一次，失败标记可补上', async () => {
  const db = await openDb();
  insertEvents(db, [{ id: 'dup', ts: 1, kind: 'tool', name: 'Read', source: 'hook' }]);
  insertEvents(db, [{ id: 'dup', ts: 1, kind: 'tool', name: 'Read', failed: 1, source: 'import' }]);
  const r = ranking(db, { kind: 'tool' }).find((x) => x.name === 'Read');
  assert.equal(r.count, 1);
  assert.equal(r.failed, 1);
  db.close();
});

test('pending.jsonl 兜底数据会被导入', async () => {
  fs.mkdirSync(path.dirname(pendingPath()), { recursive: true });
  fs.writeFileSync(pendingPath(), JSON.stringify({ id: 'p1', ts: Date.now(), kind: 'mcp', name: 's/t', server: 's', tool: 't', source: 'hook' }) + '\nbroken\n');
  const db = await openDb();
  assert.equal(ingestPending(db), 1);
  assert.equal(fs.existsSync(pendingPath()), false);
  assert.equal(ranking(db, { kind: 'mcp' })[0].name, 's/t');
  db.close();
});

test('按时间窗口统计', async () => {
  const db = await openDb();
  const now = Date.now();
  insertEvents(db, [
    { id: 'old', ts: now - 40 * 86400000, kind: 'subagent', name: 'old-agent', source: 'import' },
    { id: 'new', ts: now, kind: 'subagent', name: 'old-agent', source: 'import' },
  ]);
  assert.equal(ranking(db, { kind: 'subagent' })[0].count, 2);
  assert.equal(ranking(db, { kind: 'subagent', days: 30 })[0].count, 1);
  const u = usageIndex(db, { days: 30 }).get('subagent:old-agent');
  assert.equal(u.recent, 1);
  assert.equal(u.total, 2);
  assert.ok(summary(db, { days: 30 }).total < summary(db, {}).total);
  assert.ok(daily(db, { days: 7 }).length > 0);
  db.close();
});
