import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTable, CELL, chunk } from '../lib/table.js';
import { flag } from './helpers.js';

const config = { table_id: 'tblA', fields: { 'sys.name': 'fldN', 'link.calls': 'fldL' } };

/** 记录调用的假 runner：route(args) 返回 data。 */
function fake(route) {
  const calls = [];
  return { calls, run: async (args) => (calls.push(args), route(args)) };
}

test('CELL：关联、人员、单选的读写格式（P0 实测）', () => {
  assert.deepEqual(CELL.readLink([{ id: 'rec1' }, { id: 'rec2' }]), ['rec1', 'rec2']);
  assert.deepEqual(CELL.readLink(null), []);
  assert.deepEqual(CELL.writeLink(['rec1']), [{ id: 'rec1' }]);
  assert.deepEqual(CELL.readUser([{ id: 'ou_1', name: '李雷' }]), [{ id: 'ou_1', name: '李雷' }]);
  assert.deepEqual(CELL.readUser(null), []);
  assert.equal(CELL.readSelect(['在线']), '在线');
  assert.equal(CELL.readSelect(null), null);
  assert.deepEqual(CELL.readSelect(['a', 'b'], true), ['a', 'b']);
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.equal(CELL.readText('[https://x.com/a](https://x.com/a)'), 'https://x.com/a', 'URL 字段读回的 markdown 链接还原');
  assert.equal(CELL.readText('[文档](https://x.com/a)'), '[文档](https://x.com/a)');
});

test('list：筛选条件里的逻辑名换成字段 ID，按 has_more 翻页', async () => {
  const { run, calls } = fake((args) => {
    const offset = Number(flag(args, '--offset'));
    return {
      data: offset === 0 ? [['a', null]] : [['b', [{ id: 'rec1' }]]],
      field_id_list: ['fldN', 'fldL'],
      record_id_list: [offset === 0 ? 'rec1' : 'rec2'],
      has_more: offset === 0,
    };
  });
  const rows = await createTable(run, 'B', config).list({ logic: 'or', conditions: [['sys.name', 'intersects', 'pay'], ['link.calls', 'intersects', [{ id: 'rec9' }]]] });
  assert.deepEqual(rows, [
    { record_id: 'rec1', cells: { 'sys.name': 'a', 'link.calls': null } },
    { record_id: 'rec2', cells: { 'sys.name': 'b', 'link.calls': [{ id: 'rec1' }] } },
  ]);
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(flag(calls[0], '--filter-json')), {
    logic: 'or', conditions: [['fldN', 'intersects', 'pay'], ['fldL', 'intersects', [{ id: 'rec9' }]]],
  });
});

test('getMany：每批 200 个，跳过 record_not_found，结果按输入顺序', async () => {
  const ids = Array.from({ length: 201 }, (_, i) => `rec${i}`);
  const { run, calls } = fake((args) => {
    const list = JSON.parse(flag(args, '--json')).record_id_list;
    return {
      data: list.map((id) => [id === 'rec5' ? null : `name-${id}`]),
      field_id_list: ['fldN'],
      record_id_list: list,
      record_not_found: list.filter((id) => id === 'rec5'),
    };
  });
  const rows = await createTable(run, 'B', config).getMany([...ids].reverse());
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(flag(calls[0], '--json')).record_id_list.length, 200);
  assert.equal(rows.length, 200);
  assert.equal(rows[0].record_id, 'rec200');
  assert.ok(!rows.some((r) => r.record_id === 'rec5'));
});

test('batchCreate / batchUpdate：分批串行，逻辑名换字段 ID，空更新跳过', async () => {
  const { run, calls } = fake((args) => (args[1] === '+record-batch-create' ? { record_id_list: JSON.parse(flag(args, '--json')).create_records.map((_, i) => `r${i}`) } : {}));
  const t = createTable(run, 'B', config);
  const ids = await t.batchCreate(Array.from({ length: 201 }, (_, i) => ({ 'sys.name': `n${i}` })));
  assert.equal(ids.length, 201);
  assert.equal(calls.length, 2);
  const updates = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`rec${i}`, { 'link.calls': CELL.writeLink(['recX']) }]));
  updates.recEmpty = { 'sys.name': undefined };
  await t.batchUpdate(updates);
  const batches = calls.slice(2).map((c) => JSON.parse(flag(c, '--json')).update_records);
  assert.deepEqual(batches.map((b) => Object.keys(b).length), [200, 1]);
  assert.deepEqual(batches[0].rec0, { fldL: [{ id: 'recX' }] });
  await assert.rejects(t.batchCreate([{ nope: 1 }]), { code: 'internal' });
});
