// 真实执行 bin/butler 走 scan → messages → commit → log，lark-cli 换成可执行的假程序。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sampleConfig, tempEnv } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/butler', import.meta.url));
const FAKE = fileURLToPath(new URL('./fake-lark-scan.mjs', import.meta.url));
chmodSync(FAKE, 0o755);

function world(initial) {
  const env = tempEnv(sampleConfig());
  const dir = env.BUTLER_HOME;
  const statePath = join(dir, 'lark.json');
  const tables = Object.fromEntries(Object.keys(sampleConfig().tables).map((t) => [`tbl_${t}`, []]));
  writeFileSync(statePath, JSON.stringify({ calls: [], next: 1, tables, ...initial }));
  const state = () => JSON.parse(readFileSync(statePath, 'utf8'));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [BIN, ...args], {
      encoding: 'utf8', env: { PATH: process.env.PATH, ...env, BUTLER_LARK_BIN: FAKE, FAKE_LARK_STATE: statePath },
    });
    assert.equal(r.stderr, '');
    return JSON.parse(r.stdout);
  };
  return {
    run, state,
    patch: (p) => writeFileSync(statePath, JSON.stringify({ ...state(), ...p })),
    file: (name) => join(dir, 'round', name),
    row: (chatId) => {
      const cells = state().tables.tbl_chats.find((r) => r.cells.fld_chats_chat_id === chatId)?.cells;
      return cells && { summary: cells.fld_chats_summary, watermark: cells.fld_chats_watermark_ms, unread: cells.fld_chats_unread };
    },
    runs: () => state().tables.tbl_runs.map((r) => r.cells),
  };
}

test('一轮扫描全程；读失败、提交前中断、提交写表失败、授权过期后重跑都不漏不重', () => {
  const start = Date.now() - 3600_000;
  const message = (id, at) => ({
    message_id: id, create_time: String(at), chat_id: 'oc_a', msg_type: 'text', message_position: at % 1000,
    sender: { id: 'ou_a', sender_type: 'user' }, body: { content: JSON.stringify({ text: id }) },
  });
  // 260 条，同一秒里 5 条且毫秒倒序：一次读不完（上限 200），也考验秒边界
  const all = Array.from({ length: 260 }, (_, i) => message(`om_${i}`, start + Math.floor(i / 5) * 1000 + (4 - (i % 5)) * 7));
  const w = world({
    chats: { user: [{ chat_id: 'oc_a', name: '支付重构' }, { chat_id: 'oc_b', name: '闲聊' }], bot: [{ chat_id: 'oc_a' }] },
    messages: { oc_a: all },
  });
  const read = [];
  const collect = () => read.push(...JSON.parse(readFileSync(w.file('a.json'), 'utf8')).messages.map((m) => m.id));
  const messages = () => w.run('messages', 'oc_a', '--out', w.file('a.json'));
  const commit = (...extra) => w.run('commit', 'oc_a', '--read', w.file('a.json'), ...extra);

  // 第 1 轮：读消息失败
  const first = w.run('scan').data;
  assert.deepEqual([first.chats, first.deferred, first.errors], [[{ chat_id: 'oc_a', chat_name: '支付重构', butler_in_chat: true }], 0, []]);
  const baseline = w.row('oc_a').watermark;
  w.patch({ fail: '^user api GET /open-apis/im/v1/messages' });
  assert.equal(messages().error.code, 'lark_error');
  w.patch({ fail: null });
  const error = { code: 'lark_error', chat_id: 'oc_a', message: 'request timeout' };
  writeFileSync(join(w.file('.'), '..', 'run.json'), JSON.stringify({ run_id: first.run_id, kind: '扫描', chats: 0, messages: 0, todos_added: 0, mine_added: 0, closed: 0, errors: [error] }));
  assert.deepEqual(w.run('log', '--json', `@${join(w.file('.'), '..', 'run.json')}`).data, { run_id: first.run_id });
  assert.deepEqual(w.row('oc_a'), { summary: undefined, watermark: baseline, unread: true });
  assert.ok(w.runs()[0].fld_runs_finished_at >= w.runs()[0].fld_runs_started_at);
  assert.deepEqual(JSON.parse(w.runs()[0].fld_runs_errors), [error]);

  // 第 2 轮：读到了，但写摘要前中断；再跑一次从同一起点重读
  assert.equal(w.run('scan').data.chats.length, 1);
  assert.deepEqual([messages().data.count, w.row('oc_a').watermark], [200, baseline]);
  assert.equal(w.run('scan').data.chats.length, 1);
  assert.deepEqual(messages().data, { count: 200, substantive_count: 200, has_more: true, out: w.file('a.json') });

  // 写表失败：摘要和水位线都没动，原样重试成功
  writeFileSync(w.file('s.md'), '## 关键引用\n- 开头 om_0\n- 编的 om_999');
  w.patch({ fail: 'record-upsert.*tbl_chats' });
  assert.equal(commit('--summary', `@${w.file('s.md')}`).error.code, 'lark_error');
  w.patch({ fail: null });
  assert.deepEqual(w.row('oc_a'), { summary: undefined, watermark: baseline, unread: true });
  const done = commit('--summary', `@${w.file('s.md')}`).data;
  assert.deepEqual([done.unread, done.summary_updated], [true, true]);
  assert.match(w.row('oc_a').summary, /om_0 https:\/\/applink\.feishu\.cn\/client\/chat\/open\?openChatId=oc_a&position=\d+\n- 编的 om_999$/);
  collect();

  // 授权过期的一轮：写日志，水位线不动
  w.patch({ fail: '^user ', failAuth: true });
  assert.equal(w.run('scan').error.code, 'auth_required');
  assert.ok(w.runs().at(-1).fld_runs_finished_at);
  assert.equal(JSON.parse(w.runs().at(-1).fld_runs_errors)[0].code, 'auth_required');
  w.patch({ fail: null });
  assert.equal(w.row('oc_a').watermark, done.watermark_ms);

  // 恢复后接着读；其间又来了一条
  w.patch({ messages: { oc_a: [...all, message('om_late', Date.now() - 60_000)] } });
  assert.equal(w.run('scan').data.chats.length, 1);
  assert.equal(messages().data.has_more, false);
  assert.equal(commit().data.unread, false);
  collect();
  assert.equal(read.length, 261);
  assert.equal(new Set(read).size, 261);

  // 没有新消息了；有过新消息的群始终只有一行
  assert.deepEqual(w.run('scan').data.chats, []);
  assert.equal(w.state().tables.tbl_chats.length, 1);
  assert.ok(w.state().calls.every((c) => c.includes('--profile cli_butler')));
});
