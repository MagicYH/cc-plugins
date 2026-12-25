import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { CONFIRM_MS, createTables, normalizeRow } from '../lib/table.js';
import { ButlerError } from '../lib/errors.js';
import { createLark } from '../lib/lark.js';
import { loadTemplate } from '../lib/config.js';
import { parseTime } from '../lib/time.js';
import { fakeBase, fakeLark, flag, memoryTables, sampleConfig } from './helpers.js';

const template = loadTemplate();
const direct = (fn) => fn();
const setup = (route, withWriteLock = direct) => {
  const lark = fakeLark(route);
  const clock = virtualClock();
  return {
    lark, clock, tables: createTables(lark.bot, sampleConfig(), template, withWriteLock, { clock }),
    writes: () => lark.calls.map((c) => c.args).filter((a) => a[1] !== '+record-list'),
    reads: () => lark.calls.filter((c) => c.args[1] === '+record-list').length,
  };
};

/** 不真的等待的时钟：sleep 直接把时间拨快。 */
function virtualClock() {
  const clock = { t: 1_798_000_000_000, now: () => clock.t, sleep: async (ms) => { clock.t += ms; } };
  return clock;
}

/** 字段 ID 和 sampleConfig 一致的假表格；写入过 lagMs 才能读到。 */
function lagging(lagMs, change = (data) => data) {
  let clock;
  const config = sampleConfig();
  const base = fakeBase({
    lagMs,
    tables: Object.entries(config.tables).map(([key, t]) => ({
      id: t.table_id, name: key, fields: Object.values(t.fields).map((id) => ({ id })), records: [],
    })),
  }, { now: () => clock.now() });
  const s = setup((args) => (args[1] === '+record-list' ? change(base.route(args)) : base.route(args)));
  clock = s.clock;
  return { ...s, base };
}

/** 执行 fn 并收集 stderr。 */
async function withStderr(fn) {
  const original = process.stderr.write;
  let text = '';
  process.stderr.write = (s) => {
    text += s;
    return true;
  };
  try {
    return { result: await fn(), text };
  } finally {
    process.stderr.write = original;
  }
}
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
  await tables.todos.list([['status', 'in', ['待派发', '进行中']], ['chat_id', '==', 'oc_1'], ['due', 'since_day', parseTime('2026-12-24 00:30')], ['mine_id', 'empty']],
    { sort: [['dispatched_at', 'desc']], limit: 5 });
  await tables.todos.list({ logic: 'or', conditions: [['message_ids', 'contains', 'om_1'], ['status', '!=', '已完成']] });
  const [first, second] = lark.calls.map((c) => c.args);
  assert.deepEqual(JSON.parse(flag(first, '--filter-json')), { logic: 'and', conditions: [
    ['fld_todos_status', 'intersects', ['待派发', '进行中']],
    ['fld_todos_chat_id', '==', 'oc_1'],
    ['fld_todos_due', '>', 'ExactDate(2026-12-24)'],
    ['fld_todos_mine_id', 'empty'],
  ] });
  assert.deepEqual(JSON.parse(flag(first, '--sort-json')), [{ field: 'fld_todos_dispatched_at', desc: true }]);
  assert.equal(flag(first, '--limit'), '5');
  assert.deepEqual(JSON.parse(flag(second, '--filter-json')).conditions, [['fld_todos_message_ids', 'intersects', 'om_1'], ['fld_todos_status', 'disjoint', ['已完成']]]);
  await assert.rejects(tables.todos.list([['due', '==', 1]]), { code: 'internal' });
  await assert.rejects(tables.todos.list([['due', '>', 1]]), { code: 'internal' });
});

test('写：单选包成数组，undefined 跳过，null 和空串清空，不合法的值不写', async () => {
  const { tables, writes } = lagging(0);
  const id = await tables.todos.create({ id: 'B-1', status: '待派发', detail: undefined, decision: '', due: null });
  await tables.todos.update(id, { dispatched_at: 123, mine_id: null });
  await tables.todos.update(id, {});
  assert.deepEqual(writes().map((a) => JSON.parse(flag(a, '--json'))), [
    { fld_todos_id: 'B-1', fld_todos_status: ['待派发'], fld_todos_decision: null, fld_todos_due: null },
    { fld_todos_dispatched_at: 123, fld_todos_mine_id: null },
  ]);
  assert.equal(flag(writes()[1], '--record-id'), id);
  await assert.rejects(tables.todos.update(id, { status: '不存在' }), { code: 'invalid_args' });
  await assert.rejects(tables.todos.update(id, { due: '2026-12-24' }), { code: 'invalid_args' });
  await assert.rejects(tables.todos.update(id, { nope: 1 }), { code: 'internal' });
  assert.equal(writes().length, 2);
});

test('批量写按 200 条和长度分批，全程只加一次锁', async () => {
  let locks = 0;
  const { lark, tables, writes } = lagging(0);
  const locked = createTables(lark.bot, sampleConfig(), template, (fn) => {
    locks++;
    return fn();
  }, { clock: virtualClock() });
  assert.equal((await locked.runs.createMany(Array.from({ length: 401 }, () => ({ run_id: 'x' })))).length, 401);
  assert.deepEqual(writes().map((a) => JSON.parse(flag(a, '--json')).create_records.length), [200, 200, 1]);
  assert.equal(locks, 1);
  const ids = await tables.chats.createMany(Array.from({ length: 5 }, (_, i) => ({ chat_id: `oc_${i}` })));
  lark.calls.length = 0;
  await tables.chats.updateMany(ids.map((id) => ({ record_id: id, summary: 'x'.repeat(30_000) })));
  assert.deepEqual(writes().map((a) => Object.keys(JSON.parse(flag(a, '--json')).update_records).length), [3, 2]);
});

test('写入延迟可见：新增、更新、批量写都等到能读到新值才返回，批量一次查完', async () => {
  const s = lagging(2000);
  const elapsed = async (fn) => {
    const start = s.clock.now();
    const reads = s.reads();
    const result = await fn();
    return { result, ms: s.clock.now() - start, reads: s.reads() - reads };
  };
  const { result: id, ms } = await elapsed(() => s.tables.todos.create({ id: 'B-1', status: '待派发' }));
  assert.ok(ms >= 2000 && ms < 4000, `${ms}`);
  assert.equal((await s.tables.todos.list([['id', '==', 'B-1']])).length, 1);

  assert.ok((await elapsed(() => s.tables.todos.update(id, { status: '进行中', progress: '第一步' }))).ms >= 2000);
  const [row] = await s.tables.todos.list([['status', '==', '进行中']]);
  assert.equal(row.progress, '第一步');

  const many = await elapsed(() => s.tables.chats.createMany(Array.from({ length: 30 }, (_, i) => ({ chat_id: `oc_${i}` }))));
  assert.ok(many.ms >= 2000 && many.reads <= 5, `${many.reads}`);
  const patch = await elapsed(() => s.tables.chats.updateMany(many.result.map((r) => ({ record_id: r, unread: true }))));
  assert.ok(patch.ms >= 2000 && patch.reads <= 5, `${patch.reads}`);
  assert.equal((await s.tables.chats.list([['unread', '==', true]])).length, 30);
  // 记录 ID 不是本进程读到的，也能确认
  const other = createTables(s.lark.bot, sampleConfig(), template, direct, { clock: s.clock });
  assert.equal((await withStderr(() => other.todos.update(id, { status: '等别人' }))).text, '');
  assert.equal((await s.tables.todos.list([['id', '==', 'B-1']]))[0].status, '等别人');
});

test('服务端改写了格式也能认出新值，不会等满', async () => {
  const config = sampleConfig().tables.mine.fields;
  const s = lagging(0, (data) => ({ ...data, data: data.data.map((cells) => cells.map((v, i) => {
    if (v === null) return null;
    switch (data.field_id_list[i]) {
      case config.due: return '2026-12-24 10:09';
      case config.link: return `[打开](${v})`;
      case config.reason: return v.trim().replace(/\n/g, '\r\n');
      case config.draft: return v.replace('*', '\\*');
      default: return v;
    }
  })) }));
  const { text } = await withStderr(async () => {
    const id = await s.tables.mine.create({ id: 'M-1', draft: '旧' });
    await s.tables.mine.update(id, {
      due: parseTime('2026-12-24 10:09') + 42_123, link: 'https://a.b', reason: ' 第一行\n第二行 \n', draft: '1*2', result: '', decision: undefined,
    });
    await s.tables.chats.updateMany([{ record_id: await s.tables.chats.create({ chat_id: 'oc_1' }), ignored: false, summary: null }]);
  });
  assert.equal(text, '');
  assert.equal(s.clock.now(), virtualClock().now());
});

test('一直读不到新值或查询失败：写入仍算成功，只在 stderr 提示，且不会重写', async () => {
  for (const broken of [lagging(3600_000), lagging(0, () => { throw new Error('断网'); })]) {
    const start = broken.clock.now();
    const { result, text } = await withStderr(() => broken.tables.todos.create({ id: 'B-1' }));
    assert.match(result, /^rec/);
    assert.match(text, /已写入 1 条.*不要重复写入/);
    assert.ok(broken.clock.now() - start <= CONFIRM_MS);
    assert.equal(broken.writes().length, 1);
  }
});

test('批量写中途失败：先等已写入的那几批可见，再报错', async () => {
  const s = lagging(2000);
  let batches = 0;
  const lark = fakeLark((args) => (args[1] === '+record-batch-create' && ++batches === 2 ? new Error('断网') : s.base.route(args)));
  const { runs } = createTables(lark.bot, sampleConfig(), template, direct, { clock: s.clock });
  const start = s.clock.now();
  await assert.rejects(runs.createMany(Array.from({ length: 201 }, (_, i) => ({ run_id: `r${i}` }))), /断网/);
  assert.ok(s.clock.now() - start >= 2000);
});

test('超长内容改用 /tmp 下的 0600 临时文件传，内容完整，用完删除', async () => {
  const long = '进'.repeat(45_000);
  const files = [];
  const s = lagging(0);
  const lark = fakeLark((args) => {
    const json = flag(args, '--json');
    if (json?.startsWith('@')) files.push({ path: json.slice(1), mode: statSync(json.slice(1)).mode & 0o777, bytes: readFileSync(json.slice(1)).length });
    return s.base.route(args);
  });
  const { todos } = createTables(lark.bot, sampleConfig(), template, direct, { clock: virtualClock() });
  const id = await todos.create({ id: 'B-1', progress: long });
  await todos.update(id, { detail: long });
  await todos.updateMany([{ record_id: id, evidence: long }]);
  await todos.createMany([{ id: 'B-2', progress: long }]);
  const [row, second] = await todos.list();
  assert.ok([row.progress, row.detail, row.evidence, second.progress].every((v) => v === long));
  assert.equal(files.length, 4);
  for (const f of files) {
    assert.ok(f.path.startsWith('/tmp/') && f.mode === 0o600 && f.bytes > 128 * 1024 && !existsSync(f.path));
  }
  // 真实起进程：命令行放得下，不报 E2BIG
  const real = createTables(createLark({ appId: 'cli_x', bin: '/bin/echo' }).bot, sampleConfig(), template, direct, { clock: virtualClock() });
  await assert.rejects(real.todos.update('r', { progress: long }), (e) => !/E2BIG/.test(e.message) && /@\/tmp\//.test(e.message));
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

test('群组列：由群 ID 自动带出，旧行更新时补上；不能直接写；表格里没有这一列时跳过', async () => {
  const s = lagging(0);
  const id = await s.tables.chats.create({ chat_id: 'oc_a', chat_name: 'A' });
  assert.equal(JSON.parse(flag(s.writes()[0], '--json')).fld_chats_chat_group[0].id, 'oc_a');
  const { records } = s.base.state.tables.find((t) => t.id === 'tbl_chats');
  records[0].cells.fld_chats_chat_group = [{ id: 'oc_a', name: 'A' }];
  assert.equal((await s.tables.chats.list())[0].chat_group, 'oc_a');
  await s.tables.chats.update(id, { chat_name: 'B' });
  assert.deepEqual(JSON.parse(flag(s.writes()[1], '--json')), { fld_chats_chat_name: 'B' });
  delete records[0].cells.fld_chats_chat_group;
  await s.tables.chats.list();
  await s.tables.chats.updateMany([{ record_id: id, chat_name: 'C' }]);
  assert.deepEqual(records[0].cells.fld_chats_chat_group, [{ id: 'oc_a' }]);
  await assert.rejects(s.tables.chats.update(id, { chat_group: 'oc_b' }), { code: 'internal' });

  const config = sampleConfig();
  delete config.tables.chats.fields.chat_group;
  const old = createTables(s.lark.bot, config, template, direct, { clock: s.clock });
  await old.chats.create({ chat_id: 'oc_old' });
  assert.deepEqual(JSON.parse(flag(s.writes().at(-1), '--json')), { fld_chats_chat_id: 'oc_old' });
  assert.equal((await old.chats.listIn('chat_id', ['oc_old']))[0].chat_group, null);
});

test('群组值被飞书拒绝：其余内容照常写入且不重复，一个群不行不连累其他群，原因能看到', async () => {
  const errors = [];
  let base;
  const hasBad = (args) => (flag(args, '--json') ?? '').includes('[{"id":"oc_bad"}]');
  const s = lagging(0);
  base = s.base;
  const lark = fakeLark((args) => (hasBad(args) ? new ButlerError('lark_error', '群不可用', { type: 'api', subtype: 'invalid_parameters', code: 1 }) : base.route(args)));
  const { chats } = createTables(lark.bot, sampleConfig(), template, direct, { clock: s.clock, onGroupError: (m) => errors.push(m) });
  const { text } = await withStderr(async () => {
    const id = await chats.create({ chat_id: 'oc_bad', chat_name: 'x' });
    await chats.list();
    await chats.update(id, { summary: '摘要' });
    await chats.createMany([{ chat_id: 'oc_1' }, { chat_id: 'oc_bad' }, { chat_id: 'oc_2' }]);
  });
  const rows = await chats.list();
  assert.deepEqual(rows.map((r) => [r.chat_id, r.chat_group, r.summary]), [['oc_bad', null, '摘要'], ['oc_1', 'oc_1', null], ['oc_bad', null, null], ['oc_2', 'oc_2', null]]);
  assert.equal(errors.length, 3);
  assert.match(errors[0], /群档案.*群组列写不进去.*群不可用/);
  assert.match(text, /其余内容已写入/);
});

test('网络错误、限频时不去掉群组值重写：可能已经写入，重写会重复', async () => {
  for (const error of [{ type: 'network', subtype: 'timeout' }, { type: 'api', subtype: 'rate_limit' }, { type: 'network', subtype: 'server_error' }]) {
    const lark = fakeLark(() => new ButlerError('lark_error', 'x', error));
    const { chats } = createTables(lark.bot, sampleConfig(), template, direct, { clock: virtualClock() });
    await assert.rejects(chats.create({ chat_id: 'oc_a' }));
    assert.equal(lark.calls.length, 1);
  }
});
