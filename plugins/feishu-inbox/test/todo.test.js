import { test } from 'node:test';
import assert from 'node:assert/strict';
import { todoId, normalizeTitle, parseDue, validateTodo, todoValues, chatLink, OWNER_BASIS } from '../lib/todo.js';
import { fakeLark, flag, tempEnv, runCli, recordPage } from './helpers.js';

const base = { chat_id: 'oc_1', message_id: 'om_1', title: '提交周报', owner_basis: '@我请求' };

test('todo_id 对空白、末尾标点、大小写不敏感，对群和消息敏感', () => {
  assert.equal(normalizeTitle('  Review  PR。 '), 'review pr');
  assert.equal(todoId(base), todoId({ ...base, title: ' 提交周报！' }));
  assert.notEqual(todoId(base), todoId({ ...base, message_id: 'om_2' }));
  assert.notEqual(todoId(base), todoId({ ...base, chat_id: 'oc_2' }));
  assert.match(todoId(base), /^[0-9a-f]{40}$/);
});

test('parseDue 支持日期（东八区 0 点）、秒、毫秒', () => {
  assert.equal(parseDue('2026-12-08'), Date.parse('2026-12-08T00:00:00+08:00'));
  assert.equal(parseDue('1765000000'), 1765000000000);
  assert.equal(parseDue(1765000000123), 1765000000123);
  assert.equal(parseDue(''), undefined);
  assert.throws(() => parseDue('下周一'), { code: 'invalid_args' });
});

test('validateTodo 校验必填项和置信度', () => {
  assert.throws(() => validateTodo({ chat_id: 'oc_1', title: 'x', owner_basis: '@我请求' }), /缺少 message_id/);
  assert.throws(() => validateTodo({ ...base, confidence: 2 }), /0~1/);
  assert.equal(validateTodo({ ...base, confidence: '0.9' }).confidence, 0.9);
});

test('owner_basis 必填且只能取四个值，写入「归属依据」单选', () => {
  const { owner_basis: _, ...noBasis } = base;
  assert.throws(() => validateTodo(noBasis), { code: 'invalid_args', message: /缺少 owner_basis/ });
  assert.throws(() => validateTodo({ ...base, owner_basis: '' }), { code: 'invalid_args' });
  assert.throws(() => validateTodo({ ...base, owner_basis: '我给 Bot 的指令' }), { code: 'invalid_args', message: /只能是/ });
  for (const b of OWNER_BASIS) {
    const v = todoValues(validateTodo({ ...base, owner_basis: ` ${b} ` }), { now: 1 });
    assert.deepEqual(v.owner_basis, [b]);
  }
});

test('todoValues 带上来源群、群链接、消息 ID 和默认状态', () => {
  const v = todoValues(validateTodo({ ...base, evidence: '原话', due: '2026-12-08' }), { chatName: '项目群', now: 42 });
  assert.deepEqual(v.chat, [{ id: 'oc_1' }]);
  assert.equal(v.chat_name, '项目群');
  assert.equal(v.chat_link, chatLink('oc_1'));
  assert.equal(v.chat_link, 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1');
  assert.equal(v.message_id, 'om_1');
  assert.deepEqual(v.status, ['待处理']);
  assert.equal(v.created_at, 42);
  assert.equal(v.todo_id, todoId(base));
});

function todoLark({ existing = [] } = {}) {
  return fakeLark((args) => {
    const table = flag(args, '--table-id');
    if (args[1] === '+record-list') {
      const filter = JSON.parse(flag(args, '--filter-json'));
      const [field, , value] = filter.conditions[0];
      if (table === 'tbl_todos') {
        const rows = existing.includes(value) ? [{ record_id: 'recOld', cells: { [field]: value } }] : [];
        return recordPage(rows);
      }
      return recordPage([{ record_id: 'recChat', cells: { fld_chats_chat_id: value, fld_chats_name: '项目群', fld_chats_follow: true } }]);
    }
    if (args[1] === '+record-batch-create') {
      const n = JSON.parse(flag(args, '--json')).create_records.length;
      return { record_id_list: Array.from({ length: n }, (_, i) => `rec${i}`) };
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  });
}

test('todo add 单条：补全群名并写入待办表', async () => {
  const lark = todoLark();
  const { code, out } = await runCli(
    ['todo', 'add', '--chat-id', 'oc_1', '--message-id', 'om_1', '--title', '提交周报', '--evidence', '@我 明天前交周报', '--owner-basis', '@我请求'],
    tempEnv(), { run: lark.run, now: () => 1000 },
  );
  assert.equal(code, 0);
  assert.equal(out.data.created, 1);
  assert.equal(out.data.todos[0].chat_name, '项目群');
  const create = lark.calls.find((c) => c[1] === '+record-batch-create');
  const [record] = JSON.parse(flag(create, '--json')).create_records;
  assert.equal(record.fld_todos_title, '提交周报');
  assert.equal(record.fld_todos_chat_name, '项目群');
  assert.deepEqual(record.fld_todos_chat, [{ id: 'oc_1' }]);
  assert.equal(record.fld_todos_evidence, '@我 明天前交周报');
  assert.equal(record.fld_todos_todo_id, todoId(base));
  assert.equal(flag(create, '--table-id'), 'tbl_todos');
});

test('todo add 批量：已存在和批内重复的跳过', async () => {
  const lark = todoLark({ existing: [todoId(base)] });
  const items = [base, { ...base, message_id: 'om_2' }, { ...base, message_id: 'om_2', title: '提交周报。' }];
  const { out } = await runCli(['todo', 'add', '--json', JSON.stringify(items)], tempEnv(), { run: lark.run, now: () => 1 });
  assert.equal(out.data.created, 1);
  assert.deepEqual(out.data.skipped.map((s) => s.reason), ['duplicate', 'duplicate']);
});

test('todo add 超过 200 条时分批串行写入', async () => {
  const lark = todoLark();
  const items = Array.from({ length: 450 }, (_, i) => ({ ...base, message_id: `om_${i}`, chat_name: '项目群' }));
  const { out } = await runCli(['todo', 'add', '--json', JSON.stringify(items)], tempEnv(), { run: lark.run, now: () => 1 });
  assert.equal(out.data.created, 450);
  const sizes = lark.calls.filter((c) => c[1] === '+record-batch-create').map((c) => JSON.parse(flag(c, '--json')).create_records.length);
  assert.deepEqual(sizes, [200, 200, 50]);
  assert.equal(out.data.todos[449].record_id, 'rec49');
});

test('todo add 批量里有一条缺 owner_basis：整批不写入', async () => {
  const lark = todoLark();
  const { owner_basis: _, ...noBasis } = base;
  const items = [base, { ...noBasis, message_id: 'om_2' }];
  const { out } = await runCli(['todo', 'add', '--json', JSON.stringify(items)], tempEnv(), { run: lark.run, now: () => 1 });
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'invalid_args');
  assert.match(out.error.message, /第 2 条待办/);
  assert.equal(lark.calls.filter((c) => c[1] === '+record-batch-create').length, 0);
});
