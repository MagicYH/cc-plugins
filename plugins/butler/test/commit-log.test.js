import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fakeLark, memoryTables, runCli, tempEnv } from './helpers.js';

const NOW = Date.UTC(2026, 11, 24, 2, 10);
const LINK = 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1';
const tmp = (content) => {
  const path = join(mkdtempSync(join(tmpdir(), 'butler-commit-')), 'f');
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
};
const read = (extra) => ({ chat_id: 'oc_1', summary: '', cursor: { watermark_ms: 200, has_more: false }, messages: [], ...extra });

function setup(row = { watermark_ms: 100, unread: true }) {
  const writes = [];
  const tables = memoryTables({ chats: row ? [{ chat_id: 'oc_1', ...row }] : [] }, { onWrite: (t, op, v) => writes.push(v) });
  const run = (...args) => runCli(args, tempEnv(), { lark: fakeLark(), tables, now: () => NOW });
  return {
    tables, writes, run,
    row: () => tables.chats.rows[0],
    commit: (file, ...extra) => run('commit', 'oc_1', '--read', tmp(file), ...extra),
  };
}

test('commit：摘要、水位线、待续读、处理时间一次写入；引用补链接，编造的 ID 不补', async () => {
  const s = setup({ watermark_ms: 100, unread: true, summary: `旧引用 om_old ${LINK}&position=1\n没链接的 om_bare` });
  const summary = `- 甲：om_new，om_nolink\n- 乙 om_old\n- 丙 om_old ${LINK}&position=1。\n- 假 om_fake ${LINK}&position=9\n- om_bare\n`;
  const r = await s.commit(read({ messages: [{ id: 'om_new', link: `${LINK}&position=5` }, { id: 'om_nolink' }] }), '--summary', `@${tmp(summary)}`);
  assert.deepEqual(r.out, { ok: true, data: { chat_id: 'oc_1', watermark_ms: 200, unread: false, summary_updated: true } });
  assert.equal(s.writes.length, 1);
  assert.equal(s.row().summary, [
    `- 甲：om_new ${LINK}&position=5，om_nolink ${LINK}`, `- 乙 om_old ${LINK}&position=1`, `- 丙 om_old ${LINK}&position=1。`, '- 假 om_fake', '- om_bare',
  ].join('\n'));
  assert.deepEqual([s.row().watermark_ms, s.row().unread, s.row().processed_at], [200, false, NOW]);
});

test('commit：不带摘要时不动旧摘要；has_more 时保留待续读', async () => {
  const s = setup({ watermark_ms: 100, summary: '旧' });
  const r = await s.commit(read({ cursor: { watermark_ms: 150, has_more: true } }));
  assert.deepEqual([r.out.data.summary_updated, s.row().summary, s.row().unread, s.row().watermark_ms], [false, '旧', true, 150]);
});

test('commit：水位线不回退，过时的读取不覆盖较新的摘要', async () => {
  const s = setup({ watermark_ms: 300, unread: false, summary: '新' });
  const r = await s.commit(read({ cursor: { watermark_ms: 200, has_more: true } }), '--summary', '旧的');
  assert.deepEqual(r.out.data, { chat_id: 'oc_1', watermark_ms: 300, unread: false, summary_updated: false });
  assert.equal(s.writes.length, 0);
});

test('commit：别的群的文件、--around 的文件、坏文件、空摘要、没有档案行都拒绝', async () => {
  const s = setup();
  for (const file of [read({ chat_id: 'oc_2' }), read({ cursor: undefined }), read({ cursor: { watermark_ms: '1', has_more: false } }), '坏的', 'null']) {
    assert.equal((await s.commit(file)).out.error.code, 'invalid_args');
  }
  assert.equal((await s.commit(read(), '--summary', `@${tmp(' \n')}`)).out.error.code, 'invalid_args');
  assert.equal(s.writes.length, 0);
  assert.equal((await setup(null).commit(read())).out.error.code, 'not_found');
});

test('log：补全 scan 的行，errors 追加；重复执行不重复建行也不重复加错误', async () => {
  const s = setup();
  const scanError = { code: 'lark_error', chat_id: 'oc_9', message: 'timeout' };
  await s.tables.runs.create({ run_id: 'scan-1', kind: '扫描', started_at: 5, errors: JSON.stringify([scanError]) });
  const mine = { code: 'subagent_failed', chat_id: 'oc_1', message: '没有交回' };
  const input = { run_id: 'scan-1', kind: '扫描', chats: 2, messages: 25, todos_added: 1, mine_added: 1, closed: 0, errors: [mine] };
  for (let i = 0; i < 2; i++) assert.deepEqual((await s.run('log', '--json', `@${tmp(input)}`)).out.data, { run_id: 'scan-1' });
  assert.equal(s.tables.runs.rows.length, 1);
  const { record_id: _, errors, ...row } = s.tables.runs.rows[0];
  assert.deepEqual(row, { run_id: 'scan-1', kind: '扫描', started_at: 5, finished_at: NOW, chats: 2, messages: 25, todos_added: 1, mine_added: 1, closed: 0 });
  assert.deepEqual(JSON.parse(errors), [scanError, mine]);
});

test('log：巡检新写一行，时间接受带时区的 ISO 和毫秒', async () => {
  const s = setup();
  const log = (v) => s.run('log', '--json', JSON.stringify(v));
  const input = { run_id: 'patrol-1', kind: '巡检', started_at: '2026-12-24T10:40:05+08:00', finished_at: 1798080072000, errors: [] };
  await log(input);
  await log(input);
  assert.equal(s.tables.runs.rows.length, 1);
  const row = s.tables.runs.rows[0];
  assert.deepEqual([row.started_at, row.finished_at, row.errors], [Date.UTC(2026, 11, 24, 2, 40, 5), 1798080072000, null]);
});

test('log：参数错误', async () => {
  const s = setup();
  const bad = [
    [], { kind: '巡检' }, { run_id: 'x' }, { run_id: 'x', kind: '巡检', foo: 1 }, { run_id: 'x', kind: '巡检', chats: -1 }, { run_id: 'x', kind: '巡检', chats: '2' },
    { run_id: 'x', kind: '巡检', started_at: '昨天' }, { run_id: 'x', kind: '巡检', errors: [{ code: 'a' }] }, { run_id: 'x', kind: '巡检', errors: [{ code: 'a', message: { text: 'b' } }] }, { run_id: 'x', kind: '别的' },
  ];
  for (const v of bad) assert.equal((await s.run('log', '--json', JSON.stringify(v))).out.error.code, 'invalid_args', JSON.stringify(v));
  assert.equal(s.tables.runs.rows.length, 0);
});
