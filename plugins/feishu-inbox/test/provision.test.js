import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { matchFields, parseBaseToken, provision, inspectBase, discoverBase } from '../lib/provision.js';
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

/** 模拟一个 base：记录建表、建字段，按名字返回 ID。titleResolve 是 +title-resolve 的返回（Error 时抛出）。 */
function fakeBase(template, { titleResolve = new Error('{"type":"validation","message":"No Base matched this title or keyword."}'), tablesSeed = [] } = {}) {
  const tables = [];
  const fieldsOf = {};
  const addFields = (tid, defs) => defs.forEach((d) => fieldsOf[tid].push({ id: `fld_${tid}_${d.name}`, name: d.name, type: d.type }));
  const addTable = (name, defs) => {
    const id = `tbl${tables.length}`;
    tables.push({ id, name });
    fieldsOf[id] = [];
    addFields(id, defs);
  };
  tablesSeed.forEach(({ name, fields }) => addTable(name, fields));
  return fakeLark((args) => {
    switch (args[1]) {
      case '+title-resolve':
        return titleResolve;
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
  assert.equal(second.out.data.action, 'reused');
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

const authOk = async () => ({ identities: { user: { available: true, openId: 'ou_me' } } });

test('init 解析顺序：env → discovered → created，各自的 action', async () => {
  const template = loadTemplate();
  const viaEnv = fakeBase(template);
  const env = { ...tempEnv(null), FEISHU_INBOX_BASE: 'https://x.feishu.cn/base/bascnEnv' };
  let r = await runCli(['init'], env, { run: viaEnv.run, authStatus: authOk });
  assert.equal(r.out.data.action, 'env');
  assert.equal(r.out.data.base_token, 'bascnEnv');
  assert.equal(viaEnv.calls.filter((c) => ['+base-create', '+title-resolve'].includes(c[1])).length, 0);

  const found = fakeBase(template, { titleResolve: { candidates: [
    { title: '群消息助理', base_token: 'bascnFound', url: 'https://x.feishu.cn/base/bascnFound' },
    { title: '群消息助理（旧）', base_token: 'bascnOther', url: 'https://x.feishu.cn/base/bascnOther' },
  ] } });
  r = await runCli(['init'], tempEnv(null), { run: found.run, authStatus: authOk });
  assert.equal(r.out.data.action, 'discovered');
  assert.equal(r.out.data.base_token, 'bascnFound');
  assert.equal(r.out.data.url, 'https://x.feishu.cn/base/bascnFound');
  assert.equal(found.calls.filter((c) => c[1] === '+base-create').length, 0);

  const none = fakeBase(template);
  r = await runCli(['init'], tempEnv(null), { run: none.run, authStatus: authOk });
  assert.equal(r.out.data.action, 'created');
  assert.equal(r.out.data.notes, undefined);
});

test('init --bind 优先于本地配置和 FEISHU_INBOX_BASE', async () => {
  const template = loadTemplate();
  const lark = fakeBase(template);
  const env = { ...tempEnv(null), FEISHU_INBOX_BASE: 'bascnEnv' };
  await runCli(['init'], { ...env, FEISHU_INBOX_BASE: '' }, { run: lark.run, authStatus: authOk });
  const r = await runCli(['init', '--bind', 'bascnPicked'], env, { run: lark.run, authStatus: authOk });
  assert.equal(r.out.data.action, 'bound');
  assert.equal(r.out.data.base_token, 'bascnPicked');
});

test('按名称找到多个同名表格时报 ambiguous，不新建', async () => {
  const lark = fakeBase(loadTemplate(), { titleResolve: { candidates: [
    { title: '群消息助理', base_token: 'bascnA', url: 'https://x.feishu.cn/base/bascnA' },
    { title: '群消息助理', base_token: 'bascnB', url: 'https://x.feishu.cn/base/bascnB' },
  ] } });
  const { code, out } = await runCli(['init'], tempEnv(null), { run: lark.run, authStatus: authOk });
  assert.equal(code, 1);
  assert.equal(out.error.code, 'ambiguous');
  assert.match(out.error.message, /bascnA.*bascnB/);
  assert.equal(lark.calls.filter((c) => c[1] === '+base-create').length, 0);
});

test('按名称查找缺权限时跳过并提示，仍按模板新建', async () => {
  const lark = fakeBase(loadTemplate(), { titleResolve: new Error('{"type":"permission","message":"missing scope search:docs:read"}') });
  const { out } = await runCli(['init'], tempEnv(null), { run: lark.run, authStatus: authOk });
  assert.equal(out.data.action, 'created');
  assert.match(out.data.notes[0], /search:docs:read/);
});

test('discoverBase 只认标题完全相同的结果；唯一命中时 data 本身就是结果', async () => {
  const single = fakeLark(() => ({ title: '群消息助理', base_token: 'bascnOne', url: 'u' }));
  assert.deepEqual((await discoverBase(single.run, '群消息助理')).candidates, [{ title: '群消息助理', base_token: 'bascnOne', url: 'u' }]);
  const partial = fakeLark(() => ({ title: '群消息助理备份', base_token: 'bascnTwo', url: 'u' }));
  assert.deepEqual((await discoverBase(partial.run, '群消息助理')).candidates, []);
});

test('本地配置里的表格访问失败时报错，不退回新建', async () => {
  const template = loadTemplate();
  const ok = fakeBase(template);
  const env = tempEnv(null);
  await runCli(['init'], env, { run: ok.run, authStatus: authOk });
  const broken = fakeLark((args) => (args[1] === '+table-list' ? new (class extends Error { code = 'lark_error'; })('forbidden') : {}));
  const { out } = await runCli(['init'], env, { run: broken.run, authStatus: authOk });
  assert.equal(out.error.code, 'config_incomplete');
  assert.equal(broken.calls.filter((c) => c[1] === '+base-create').length, 0);
});

/** 一个改过名的历史表格：待办表叫「我的待办」，标题列叫「事项」，没有「置信度」列。 */
function legacyBase(template) {
  const tablesSeed = Object.entries(template.tables).map(([key, def]) => {
    let fields = Object.values(def.fields);
    let name = def.name;
    if (key === 'todos') {
      name = '我的待办';
      fields = fields.filter((f) => f.name !== '置信度').map((f) => (f.name === '标题' ? { ...f, name: '事项' } : f));
    }
    return { name, fields };
  });
  return fakeBase(template, { tablesSeed });
}

test('inspect 列出表和字段，给出匹配、缺失和未匹配的表', async () => {
  const template = loadTemplate();
  const lark = legacyBase(template);
  const { out } = await runCli(['inspect', 'https://x.feishu.cn/base/bascnOld'], tempEnv(null), { run: lark.run });
  const r = out.data;
  assert.equal(r.base_token, 'bascnOld');
  assert.equal(r.tables.length, 4);
  assert.equal(r.match.chats.table.name, '群组档案');
  assert.deepEqual(r.match.chats.missing, []);
  assert.equal(r.match.todos.table, null);
  assert.deepEqual(r.unmatched_tables.map((t) => t.name), ['我的待办']);

  const mapped = await inspectBase(lark.run, 'bascnOld', template, { todos: { table: '我的待办', fields: { title: '事项' } } });
  assert.equal(mapped.match.todos.matched.title, '事项');
  assert.deepEqual(mapped.match.todos.missing.map((m) => m.key), ['confidence']);
  assert.deepEqual(mapped.unmatched_tables, []);
  assert.equal(lark.calls.filter((c) => !['+table-list', '+field-list'].includes(c[1])).length, 0);
});

test('init --bind --mapping：按映射对表和列，缺的列补建，映射写入配置并在复用时沿用', async () => {
  const template = loadTemplate();
  const lark = legacyBase(template);
  const env = tempEnv(null);
  const mapping = JSON.stringify({ todos: { table: '我的待办', fields: { title: '事项' } } });
  const { out } = await runCli(['init', '--bind', 'bascnOld', '--mapping', mapping], env, { run: lark.run, authStatus: authOk });
  assert.equal(out.data.action, 'bound');
  const config = JSON.parse(readFileSync(env.FEISHU_INBOX_CONFIG, 'utf8'));
  const todoTable = config.tables.todos.table_id;
  assert.equal(config.tables.todos.fields.title, `fld_${todoTable}_事项`);
  assert.equal(config.tables.todos.fields.confidence, `fld_${todoTable}_置信度`);
  assert.deepEqual(config.mapping, JSON.parse(mapping));
  assert.equal(lark.calls.filter((c) => c[1] === '+table-create').length, 0);
  assert.deepEqual(JSON.parse(flag(lark.calls.find((c) => c[1] === '+field-create'), '--json')).map((f) => f.name), ['置信度']);

  const again = await runCli(['init'], env, { run: lark.run, authStatus: authOk });
  assert.equal(again.out.data.action, 'reused');
  assert.equal(JSON.parse(readFileSync(env.FEISHU_INBOX_CONFIG, 'utf8')).tables.todos.fields.title, `fld_${todoTable}_事项`);
});

test('mapping 生效后写待办用的是历史表的实际字段 ID', async () => {
  const template = loadTemplate();
  const lark = legacyBase(template);
  const env = tempEnv(null);
  await runCli(['init', '--bind', 'bascnOld', '--mapping', JSON.stringify({ todos: { table: '我的待办', fields: { title: '事项' } } })], env, { run: lark.run, authStatus: authOk });
  const config = JSON.parse(readFileSync(env.FEISHU_INBOX_CONFIG, 'utf8'));
  const writes = fakeLark(() => ({ record: { record_id_list: ['rec1'] } }));
  await createTable(writes.run, config.base_token, config.tables.todos).create({ title: '跟进发布' });
  const cells = JSON.parse(flag(writes.calls[0], '--json'));
  assert.deepEqual(cells, { [`fld_${config.tables.todos.table_id}_事项`]: '跟进发布' });
});

test('mapping 校验：未知的表 key、字段 key，映射到不存在的列，类型冲突都报错', async () => {
  const template = loadTemplate();
  const env = tempEnv(null);
  let r = await runCli(['init', '--bind', 'bascnOld', '--mapping', '{"tasks":{}}'], env, { run: legacyBase(template).run, authStatus: authOk });
  assert.equal(r.out.error.code, 'invalid_args');
  r = await runCli(['init', '--bind', 'bascnOld', '--mapping', '{"todos":{"fields":{"nope":"x"}}}'], env, { run: legacyBase(template).run, authStatus: authOk });
  assert.equal(r.out.error.code, 'invalid_args');
  r = await runCli(['init', '--bind', 'bascnOld', '--mapping', '{"todos":{"table":"我的待办","fields":{"title":"不存在的列"}}}'], env, { run: legacyBase(template).run, authStatus: authOk });
  assert.equal(r.out.error.code, 'config_incomplete');
  assert.match(r.out.error.message, /不存在的列/);
  r = await runCli(['init', '--bind', 'bascnOld', '--mapping', '{"todos":{"table":"我的待办","fields":{"title":"状态"}}}'], env, { run: legacyBase(template).run, authStatus: authOk });
  assert.equal(r.out.error.code, 'config_incomplete');
  assert.match(r.out.error.message, /应为 text，实际是 select/);
});
