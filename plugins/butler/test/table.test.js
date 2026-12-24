import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTables, normalizeRow } from '../lib/table.js';
import { loadTemplate } from '../lib/config.js';
import { parseTime } from '../lib/time.js';
import { fakeLark, flag, memoryTables, sampleConfig } from './helpers.js';

const template = loadTemplate();
const direct = (fn) => fn();
const setup = (route, withWriteLock = direct) => {
  const lark = fakeLark(route);
  return { lark, tables: createTables(lark.bot, sampleConfig(), template, withWriteLock) };
};
const page = (rows, hasMore = false) => ({
  field_id_list: ['fld_todos_id', 'fld_todos_status', 'fld_todos_link', 'fld_todos_due', 'fld_todos_dispatch_count', 'fld_unknown'],
  data: rows.map((r) => r.cells),
  record_id_list: rows.map((r) => r.id),
  has_more: hasMore,
});

test('五张表的英文名在各表内唯一，中文名也唯一，首列是逻辑主键', () => {
  assert.deepEqual(Object.values(template.tables).map((t) => t.name), ['群档案', '影子群', '管家待办', '我的待办', '运行日志']);
  for (const def of Object.values(template.tables)) {
    const names = Object.values(def.fields).map((f) => f.name);
    assert.equal(new Set(names).size, names.length);
    assert.equal(Object.values(def.fields)[0].type, 'text');
  }
});

test('读：按类型还原，空单元格是 null，没返回的列也补上，翻到最后一页', async () => {
  const pages = [
    page([{ id: 'r1', cells: ['B-1', ['进行中'], '[打开](https://a/b?x=1)', '2026-12-24 10:09:00', 0, 'x'] }], true),
    page([{ id: 'r2', cells: ['', [], null, null, null, null] }]),
  ];
  const { lark, tables } = setup(() => pages.shift());
  const [a, b] = await tables.todos.list();
  assert.equal(a.record_id, 'r1');
  assert.deepEqual([a.id, a.status, a.link, a.due, a.dispatch_count, a.decision], ['B-1', '进行中', 'https://a/b?x=1', parseTime('2026-12-24 10:09'), 0, null]);
  assert.deepEqual([b.id, b.status, b.link, b.due, b.dispatch_count], [null, null, null, null, null]);
  assert.deepEqual(Object.keys(a), ['record_id', ...Object.keys(template.tables.todos.fields)]);
  assert.deepEqual(lark.calls.map((c) => [c.as, flag(c.args, '--offset')]), [['bot', '0'], ['bot', '1']]);
});

test('筛选和排序转成服务端条件', async () => {
  const { lark, tables } = setup(() => page([]));
  await tables.todos.list([['status', 'in', ['待派发', '进行中']], ['chat_id', '==', 'oc_1'], ['due', '<', parseTime('2026-12-24 10:09')], ['mine_id', 'empty']],
    { sort: [['dispatched_at', 'desc']], limit: 5 });
  await tables.todos.list({ logic: 'or', conditions: [['message_ids', 'contains', 'om_1'], ['status', '!=', '已完成']] });
  const [first, second] = lark.calls.map((c) => c.args);
  assert.deepEqual(JSON.parse(flag(first, '--filter-json')), { logic: 'and', conditions: [
    ['fld_todos_status', 'intersects', ['待派发', '进行中']],
    ['fld_todos_chat_id', '==', 'oc_1'],
    ['fld_todos_due', '<', 'ExactDate(2026-12-24 10:09:00.000)'],
    ['fld_todos_mine_id', 'empty'],
  ] });
  assert.deepEqual(JSON.parse(flag(first, '--sort-json')), [{ field: 'fld_todos_dispatched_at', desc: true }]);
  assert.equal(flag(first, '--limit'), '5');
  assert.deepEqual(JSON.parse(flag(second, '--filter-json')).conditions, [['fld_todos_message_ids', 'intersects', 'om_1'], ['fld_todos_status', 'disjoint', ['已完成']]]);
  await assert.rejects(tables.todos.list([['due', '==', 1]]), { code: 'internal' });
});

test('写：单选包成数组，undefined 跳过，null 和空串清空，不合法的值不写', async () => {
  const { lark, tables } = setup(() => ({ record: { record_id_list: ['r9'] } }));
  assert.equal(await tables.todos.create({ id: 'B-1', status: '待派发', detail: undefined, decision: '', due: null }), 'r9');
  await tables.todos.update('r9', { dispatched_at: 123, mine_id: null });
  await tables.todos.update('r9', {});
  assert.deepEqual(lark.calls.map((c) => JSON.parse(flag(c.args, '--json'))), [
    { fld_todos_id: 'B-1', fld_todos_status: ['待派发'], fld_todos_decision: null, fld_todos_due: null },
    { fld_todos_dispatched_at: 123, fld_todos_mine_id: null },
  ]);
  assert.equal(flag(lark.calls[1].args, '--record-id'), 'r9');
  await assert.rejects(tables.todos.update('r9', { status: '不存在' }), { code: 'invalid_args' });
  await assert.rejects(tables.todos.update('r9', { due: '2026-12-24' }), { code: 'invalid_args' });
  await assert.rejects(tables.todos.update('r9', { nope: 1 }), { code: 'internal' });
  assert.equal(lark.calls.length, 2);
});

test('批量写按 200 条和长度分批，全程只加一次锁', async () => {
  let locks = 0;
  const { lark, tables } = setup((args) => ({ record_id_list: JSON.parse(flag(args, '--json')).create_records?.map((_, i) => `r${i}`) }), (fn) => {
    locks++;
    return fn();
  });
  assert.equal((await tables.runs.createMany(Array.from({ length: 401 }, () => ({ run_id: 'x' })))).length, 401);
  assert.deepEqual(lark.calls.map((c) => JSON.parse(flag(c.args, '--json')).create_records.length), [200, 200, 1]);
  assert.equal(locks, 1);
  lark.calls.length = 0;
  await tables.chats.updateMany(Array.from({ length: 5 }, (_, i) => ({ record_id: `r${i}`, summary: 'x'.repeat(30_000) })));
  assert.deepEqual(lark.calls.map((c) => Object.keys(JSON.parse(flag(c.args, '--json')).update_records).length), [3, 2]);
});

test('内存版仓库和真实仓库用同一套校验', async () => {
  const tables = memoryTables({ todos: [{ id: 'B-1', status: '进行中' }, { id: 'B-2', status: '已完成' }] });
  const [row] = await tables.todos.list([['status', 'in', ['进行中']]]);
  assert.equal(row.id, 'B-1');
  assert.equal(row.due, null);
  await tables.todos.update(row.record_id, { status: '等别人' });
  assert.equal(tables.todos.rows[0].status, '等别人');
  await assert.rejects(tables.todos.create({ status: '乱写' }), { code: 'invalid_args' });
  assert.deepEqual(normalizeRow(template.tables.chats, { ignored: null, chat_name: '' }), { ignored: false, chat_name: null });
});
