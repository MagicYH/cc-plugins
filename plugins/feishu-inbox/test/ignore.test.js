import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanChats, profilesByChat } from '../lib/scan.js';
import { fakeLark, flag, tempEnv, runCli, recordPage } from './helpers.js';

const chatRow = (id, follow, cells = {}) => ({ record_id: `rec_${id}`, cells: { fld_chats_chat_id: id, fld_chats_name: `群${id}`, fld_chats_follow: follow, ...cells } });

/** 群组档案按 chat_id 过滤；待办表返回 todos；其余写操作返回新记录。 */
function lark({ chats = [], todos = [] } = {}) {
  return fakeLark((args) => {
    if (args[1] === '+record-list') {
      if (flag(args, '--table-id') === 'tbl_todos') return recordPage(todos);
      const filter = flag(args, '--filter-json');
      if (!filter) return recordPage(chats);
      const value = JSON.parse(filter).conditions[0][2];
      return recordPage(chats.filter((r) => r.cells.fld_chats_chat_id === value));
    }
    if (args[0] === 'im' && args[1] === 'chats') return { name: '新群', description: '描述', external: false };
    if (args[1] === '+record-upsert') return { record: { record_id_list: ['recNew'] } };
    if (args[1] === '+record-batch-create') return { record_id_list: ['recTodo'] };
    throw new Error(`unexpected ${args.join(' ')}`);
  });
}
const upserts = (l) => l.calls.filter((c) => c[1] === '+record-upsert').map((c) => ({ id: flag(c, '--record-id'), cells: JSON.parse(flag(c, '--json')) }));

test('ignore add：已有行取消勾选；没有行查飞书建行且不勾选；已拉黑的不重复写', async () => {
  const l = lark({ chats: [chatRow('oc_a', true), chatRow('oc_c', false)] });
  const { out } = await runCli(['ignore', 'add', 'oc_a', 'oc_b', 'oc_c'], tempEnv(), { run: l.run });
  assert.deepEqual(out.data.chats.map((c) => [c.chat_id, c.result, c.created]), [
    ['oc_a', 'ignored', false], ['oc_b', 'ignored', true], ['oc_c', 'already_ignored', false],
  ]);
  const [existing, created] = upserts(l);
  assert.deepEqual(existing, { id: 'rec_oc_a', cells: { fld_chats_follow: false } });
  assert.equal(created.id, undefined);
  assert.equal(created.cells.fld_chats_follow, false);
  assert.equal(created.cells.fld_chats_name, '新群');
  assert.equal(created.cells.fld_chats_chat_id, 'oc_b');
  assert.deepEqual(created.cells.fld_chats_chat, [{ id: 'oc_b' }]);
  assert.equal(created.cells.fld_chats_watermark, undefined);
  assert.equal(upserts(l).length, 2);
});

test('ignore remove 勾选关注；没拉黑的不写；list 只列未勾选的群', async () => {
  const l = lark({ chats: [chatRow('oc_a', false), chatRow('oc_b', true), chatRow('oc_c', null)] });
  const { out } = await runCli(['ignore', 'remove', 'oc_a', 'oc_b', 'oc_x'], tempEnv(), { run: l.run });
  assert.deepEqual(out.data.chats.map((c) => c.result), ['restored', 'not_ignored', 'not_ignored']);
  assert.deepEqual(upserts(l), [{ id: 'rec_oc_a', cells: { fld_chats_follow: true } }]);

  const list = await runCli(['ignore', 'list'], tempEnv(), { run: l.run });
  assert.deepEqual(list.out.data.chats.map((c) => c.chat_id), ['oc_a', 'oc_c']);
});

test('ignore 参数校验：只收 oc_ 开头的 chat_id', async () => {
  const l = lark();
  assert.equal((await runCli(['ignore', 'add', '生活群'], tempEnv(), { run: l.run })).out.error.code, 'invalid_args');
  assert.equal((await runCli(['ignore', 'add'], tempEnv(), { run: l.run })).out.error.code, 'invalid_args');
  assert.equal((await runCli(['ignore', 'clear'], tempEnv(), { run: l.run })).out.error.code, 'invalid_args');
  assert.equal(l.calls.length, 0);
});

test('messages 拒绝已拉黑的群，不读消息', async () => {
  const l = lark({ chats: [chatRow('oc_a', false)] });
  const { out } = await runCli(['messages', 'oc_a', '--since-ms', '0'], tempEnv(), { run: l.run });
  assert.equal(out.error.code, 'chat_ignored');
  assert.equal(l.calls.some((c) => c[0] === 'api' || c[1] === '+chat-members-list'), false);
});

test('todo add 拒绝已拉黑的群，整批不写入', async () => {
  const l = lark({ chats: [chatRow('oc_a', true), chatRow('oc_b', false)] });
  const items = [{ chat_id: 'oc_a', message_id: 'om_1', title: '甲', owner_basis: '@我请求' }, { chat_id: 'oc_b', message_id: 'om_2', title: '乙', chat_name: '群b', owner_basis: '@我请求' }];
  const { out } = await runCli(['todo', 'add', '--json', JSON.stringify(items)], tempEnv(), { run: l.run, now: () => 1 });
  assert.equal(out.error.code, 'chat_ignored');
  assert.match(out.error.message, /oc_b/);
  assert.equal(l.calls.some((c) => c[1] === '+record-batch-create'), false);
});

test('push 拒绝已拉黑的群：不读成员、不发送、不写表', async () => {
  const todo = { record_id: 'recT', cells: { fld_todos_todo_id: 'tid1', fld_todos_chat: [{ id: 'oc_a' }], fld_todos_status: ['待处理'], fld_todos_executor: ['Bot'] } };
  const l = lark({ chats: [chatRow('oc_a', false)], todos: [todo] });
  const bot = fakeLark(() => ({}));
  const { out } = await runCli(['push', '--chat', 'oc_a', '--todo-id', 'tid1', '--bot', 'cli_beta', '--text', 'x', '--send'], tempEnv(), { run: l.run, botRun: bot.run, whoami: async () => ({}) });
  assert.equal(out.error.code, 'chat_ignored');
  assert.equal(bot.calls.length, 0);
  assert.equal(l.calls.some((c) => c[1] === '+chat-members-list' || c[1] === '+record-upsert'), false);
});

test('todo list --pushable 排除已拉黑群的待办', async () => {
  const todo = (id, chat) => ({ record_id: id, cells: { fld_todos_todo_id: id, fld_todos_chat: [{ id: chat }], fld_todos_status: ['待处理'], fld_todos_executor: ['Bot'] } });
  const l = lark({ chats: [chatRow('oc_a', true), chatRow('oc_b', false)], todos: [todo('t1', 'oc_a'), todo('t2', 'oc_b'), todo('t3', 'oc_new')] });
  const { out } = await runCli(['todo', 'list', '--pushable'], tempEnv(), { run: l.run });
  assert.deepEqual(out.data.todos.map((t) => t.todo_id).sort(), ['t1', 't3']);
});

test('scan 跳过预先拉黑的新群（有行、没水位线、没勾选），不探测', async () => {
  const profiles = profilesByChat([{ record_id: 'r1', cells: { chat_id: 'oc_pre', follow: false, watermark: null } }]);
  const probes = [];
  const r = await scanChats({
    listPage: async () => ({ chats: [{ chat_id: 'oc_pre' }, { chat_id: 'oc_new' }] }),
    probe: async (id) => { probes.push(id); return 1; },
  }, { profiles, maxChats: 10, missLimit: 5, lookbackDays: 7, now: 100 });
  assert.deepEqual(r.skipped, ['oc_pre']);
  assert.deepEqual(probes, ['oc_new']);
});
