import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { matchFields, parseBaseToken, provision } from '../lib/provision.js';
import { loadTemplate } from '../lib/config.js';
import { createTable } from '../lib/table.js';
import { fakeLark, flag, tempEnv, runCli, recordPage } from './helpers.js';

test('parseBaseToken 支持链接和 token', () => {
  assert.equal(parseBaseToken('https://x.feishu.cn/base/BascnAbc123?table=tbl'), 'BascnAbc123');
  assert.equal(parseBaseToken('BascnAbc123'), 'BascnAbc123');
  assert.throws(() => parseBaseToken('not a/token'), { code: 'invalid_args' });
});

test('matchFields 按名字对字段，报告缺失和类型冲突', () => {
  const r = matchFields(
    { a: { name: 'A', type: 'text' }, b: { name: 'B', type: 'number' }, c: { name: 'C', type: 'text' } },
    [{ id: 'f1', name: 'A', type: 'text' }, { id: 'f2', name: 'B', type: 'text' }],
  );
  assert.deepEqual(r.fields, { a: 'f1' });
  assert.deepEqual(r.missing, ['c']);
  assert.equal(r.conflicts.length, 1);
});

/** 模拟一个 base：记录建表、建字段，按名字返回 ID。 */
function fakeBase(template) {
  const tables = [];
  const fieldsOf = {};
  const addFields = (tid, defs) => defs.forEach((d) => fieldsOf[tid].push({ id: `fld_${tid}_${d.name}`, name: d.name, type: d.type }));
  const addTable = (name, defs) => {
    const id = `tbl${tables.length}`;
    tables.push({ id, name });
    fieldsOf[id] = [];
    addFields(id, defs);
  };
  return fakeLark((args) => {
    switch (args[1]) {
      case '+base-create':
        addTable(flag(args, '--table-name'), JSON.parse(flag(args, '--fields')));
        return { base: { base_token: 'bascnNew', url: 'https://x.feishu.cn/base/bascnNew' }, created: true };
      case '+table-create':
        addTable(flag(args, '--name'), JSON.parse(flag(args, '--fields')));
        return { table: {} };
      case '+table-list':
        return { tables };
      case '+field-list':
        return { fields: fieldsOf[flag(args, '--table-id')] };
      case '+field-create':
        addFields(flag(args, '--table-id'), JSON.parse(flag(args, '--json')));
        return {};
      default:
        throw new Error(`unexpected ${args.join(' ')}`);
    }
  });
}

test('新建：建 base 和 4 张表，返回所有字段 ID', async () => {
  const template = loadTemplate();
  const lark = fakeBase(template);
  const r = await provision(lark.run, template);
  assert.equal(r.base_token, 'bascnNew');
  assert.equal(r.url, 'https://x.feishu.cn/base/bascnNew');
  assert.deepEqual(Object.keys(r.tables), ['chats', 'digests', 'todos', 'runs']);
  assert.equal(r.tables.todos.fields.chat, `fld_${r.tables.todos.table_id}_来源群`);
  const create = lark.calls.find((c) => c[1] === '+base-create');
  assert.equal(flag(create, '--table-name'), '群组档案');
  assert.equal(flag(create, '--time-zone'), 'Asia/Shanghai');
  assert.equal(flag(create, '--name'), '群消息助理');
  assert.equal(lark.calls.filter((c) => c[1] === '+table-create').length, 3);
  assert.equal(lark.calls.filter((c) => c[1] === '+field-create').length, 0);
});

test('init 写入配置（含 open_id）；已有配置时复用 base、只补缺的字段', async () => {
  const template = loadTemplate();
  const lark = fakeBase(template);
  const env = tempEnv(null);
  const authStatus = async () => ({ identities: { user: { available: true, openId: 'ou_me' } } });
  const first = await runCli(['init'], env, { run: lark.run, authStatus });
  assert.equal(first.out.data.action, 'created');
  const config = JSON.parse(readFileSync(env.FEISHU_INBOX_CONFIG, 'utf8'));
  assert.equal(config.open_id, 'ou_me');
  assert.equal(config.base_token, 'bascnNew');

  const second = await runCli(['init'], env, { run: lark.run, authStatus });
  assert.equal(second.out.data.action, 'bound');
  assert.equal(second.out.data.url, 'https://x.feishu.cn/base/bascnNew');
  assert.equal(lark.calls.filter((c) => c[1] === '+base-create').length, 1);
});

test('init --name 自定义名称；--bind 传链接时用它作为表格链接', async () => {
  const template = loadTemplate();
  const authStatus = async () => ({ identities: { user: { available: true, openId: 'ou_me' } } });
  const created = fakeBase(template);
  await runCli(['init', '--name', '群消息助理（测试）'], tempEnv(null), { run: created.run, authStatus });
  assert.equal(flag(created.calls.find((c) => c[1] === '+base-create'), '--name'), '群消息助理（测试）');

  const bound = fakeBase(template);
  const { out } = await runCli(['init', '--bind', 'https://x.feishu.cn/base/bascnOld'], tempEnv(null), { run: bound.run, authStatus });
  assert.equal(out.data.base_token, 'bascnOld');
  assert.equal(out.data.url, 'https://x.feishu.cn/base/bascnOld');
  assert.equal(bound.calls.filter((c) => c[1] === '+base-create').length, 0);
});

test('init 用户未登录时报 auth_required', async () => {
  const { out } = await runCli(['init'], tempEnv(null), {
    run: async () => ({}),
    authStatus: async () => ({ identities: { user: { available: false } } }),
  });
  assert.equal(out.error.code, 'auth_required');
});

test('record-list 按 offset 翻页直到 has_more 为假', async () => {
  const pages = [
    recordPage([{ record_id: 'r1', cells: { f_name: 'a' } }], { hasMore: true }),
    recordPage([{ record_id: 'r2', cells: { f_name: 'b' } }]),
  ];
  const lark = fakeLark(() => pages.shift());
  const table = createTable(lark.run, 'bascn', { table_id: 'tbl', fields: { name: 'f_name' } });
  const rows = await table.list();
  assert.deepEqual(rows, [{ record_id: 'r1', cells: { name: 'a' } }, { record_id: 'r2', cells: { name: 'b' } }]);
  assert.deepEqual(lark.calls.map((c) => flag(c, '--offset')), ['0', '1']);
});
