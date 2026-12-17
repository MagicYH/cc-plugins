import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { setupEnv, write } from './helpers.js';
import { parseTranscript, importTranscripts } from '../lib/transcripts.js';
import { openDb, insertEvents } from '../lib/db.js';
import { ranking } from '../lib/stats.js';

const env = setupEnv();
const T = '2026-12-17T10:00:00.000Z';
const lines = [
  { type: 'user', uuid: 'u1', sessionId: 's1', cwd: '/p', timestamp: T, message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>' } },
  { type: 'system', subtype: 'local_command', parentUuid: 'u1' },
  { type: 'user', uuid: 'u2', sessionId: 's1', cwd: '/p', timestamp: T, message: { role: 'user', content: '<command-name>/toolkit:tech-doc</command-name>\n<command-args>x</command-args>' } },
  { type: 'user', uuid: 'u3', sessionId: 's1', cwd: '/p', timestamp: T, message: { role: 'user', content: [{ type: 'text', text: '<command-name>/my-cmd</command-name>' }] } },
  { type: 'system', subtype: 'local_command', parentUuid: 'u3' },
  { type: 'assistant', sessionId: 's1', cwd: '/p', timestamp: T, message: { content: [
    { type: 'text', text: 'hi' },
    { type: 'tool_use', id: 'tu1', name: 'Skill', input: { skill: 'dataviz' } },
    { type: 'tool_use', id: 'tu2', name: 'Agent', input: { subagent_type: 'Explore' } },
    { type: 'tool_use', id: 'tu3', name: 'mcp__srv__go', input: {} },
    { type: 'tool_use', id: 'tu4', name: 'Bash', input: {} },
  ] } },
  { type: 'user', sessionId: 's1', timestamp: T, message: { content: [{ type: 'tool_result', tool_use_id: 'tu4', is_error: true, content: 'x' }] } },
  'not json',
];
const text = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n');

test('解析会话记录：工具调用、失败、斜杠命令', () => {
  const ev = parseTranscript(text);
  const by = Object.fromEntries(ev.map((e) => [e.id, e]));
  assert.equal(by.tu1.kind, 'skill');
  assert.equal(by.tu1.name, 'dataviz');
  assert.equal(by.tu2.name, 'Explore');
  assert.equal(by.tu3.name, 'srv/go');
  assert.equal(by.tu4.failed, 1);
  assert.equal(by['cmd:u2'].name, 'toolkit:tech-doc');
  assert.equal(by['cmd:u1'], undefined, '内置命令 /clear 不计入');
  assert.equal(by['cmd:u3'], undefined, '有本地输出的命令视为内置');
  assert.equal(by.tu1.session_id, 's1');
  assert.equal(by.tu1.ts, Date.parse(T));
});

test('导入去重：重复导入不加数；hook 已记的斜杠命令不重复', async () => {
  write(path.join(env.claude, 'projects', 'p', 's1.jsonl'), text);
  write(path.join(env.claude, 'projects', 'p', 's1', 'subagents', 'agent-x.jsonl'),
    JSON.stringify({ type: 'assistant', sessionId: 's1', timestamp: T, message: { content: [{ type: 'tool_use', id: 'tu9', name: 'Read', input: {} }] } }));
  const db = await openDb();
  insertEvents(db, [{ id: 'exp:abc', ts: Date.parse(T) + 500, session_id: 's1', kind: 'skill', name: 'toolkit:tech-doc', source: 'hook' }]);
  const r1 = importTranscripts(db);
  assert.equal(r1.files, 2);
  assert.equal(r1.added, 5);
  const r2 = importTranscripts(db);
  assert.equal(r2.added, 0);
  assert.equal(ranking(db, { kind: 'skill' }).find((x) => x.name === 'toolkit:tech-doc').count, 1);
  db.close();
});
