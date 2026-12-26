import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadTemplate } from '../lib/config.js';
import { ButlerError } from '../lib/errors.js';
import { createGroup } from '../lib/botmux.js';
import { fakeBase, fakeLark, fakeMute, isMuteCall, runCli, sampleConfig, tempEnv } from './helpers.js';

const template = loadTemplate();
const P2P = { BOTMUX_CHAT_TYPE: 'p2p', BOTMUX_CHAT_ID: 'oc_p2p', BOTMUX_LARK_APP_ID: 'cli_butler' };
const PRIVATE = { users: [{ member_id: 'ou_me' }], bots: [{ app_id: 'cli_butler' }], truncations: [] };
const config = (env) => JSON.parse(readFileSync(join(env.BUTLER_HOME, 'config.json'), 'utf8'));
const checksOf = (out) => Object.fromEntries(out.data.checks.map((c) => [c.name, c.ok]));

/** 表格 + 群：chats 是管家所在的群，members 按群 ID 给成员。 */
function world({ chats = [], members = {}, base = fakeBase() } = {}) {
  const lark = fakeLark((args) => {
    if (args[1] === '+chat-list') return { chats };
    if (args[1] === '+chat-members-list') return members[args[args.indexOf('--chat-id') + 1]] ?? PRIVATE;
    return base.route(args);
  });
  const groups = [];
  const botmux = async (args) => {
    groups.push(args);
    return { stdout: 'oc_new\n{"success":true,"chatId":"oc_new"}\n', stderr: '', exitCode: 0 };
  };
  return { base, lark, chats, groups, botmux };
}

/** 五张表都按模板建好的表格；change 可以在返回前改动。 */
async function builtBase(change = () => {}) {
  const base = fakeBase();
  await runCli(['init', '--app-id', 'cli_butler', '--create'], tempEnv(null), { lark: fakeLark(base.route) });
  change(Object.fromEntries(Object.entries(template.tables).map(([k, d]) => [k, base.state.tables.find((t) => t.name === d.name)])));
  base.state.writes.length = 0;
  return base;
}

test('--create：以我的身份建五张表，写配置，试写用 Bot 身份且不留行；重复执行不再建', async () => {
  const w = world();
  const env = tempEnv(null, P2P);
  const { out } = await runCli(['init', '--app-id', 'cli_butler', '--create'], env, w);
  assert.equal(out.data.action, 'created');
  assert.deepEqual([out.data.added, out.data.conflicts], [[], []]);
  assert.deepEqual(checksOf(out), { user_auth: true, tables: true, bot_write_base: true, p2p_chat: true, backstage: false });
  assert.deepEqual(w.base.state.tables.map((t) => t.name), Object.values(template.tables).map((t) => t.name));
  assert.ok(w.base.state.tables.every((t) => !t.records.length));
  for (const c of w.lark.calls) assert.equal(c.as, c.args[1].startsWith('+record-') ? 'bot' : 'user');
  const saved = config(env);
  assert.deepEqual([saved.open_id, saved.p2p_chat_id, saved.app_id, saved.url], ['ou_me', 'oc_p2p', 'cli_butler', out.data.url]);
  assert.deepEqual(Object.keys(saved.tables.mine.fields), Object.keys(template.tables.mine.fields));

  const again = await runCli(['init', '--create'], env, w);
  assert.equal(again.out.data.action, 'reused');
  assert.equal(w.base.state.writes.filter((x) => x === '+base-create').length, 1);
  assert.equal(w.base.state.tables.length, 5);
});

test('--create 中途失败：重跑接着补表，不会另建一个表格', async () => {
  const base = fakeBase();
  let broken = true;
  const lark = fakeLark((args) => {
    if (broken && args[1] === '+table-create') return new ButlerError('lark_error', '断网');
    return base.route(args);
  });
  const env = tempEnv(null);
  assert.equal((await runCli(['init', '--app-id', 'cli_butler', '--create'], env, { lark })).out.error.code, 'lark_error');
  assert.equal((await runCli(['chat', 'set', 'oc_1', '--ignore', 'true'], env, { lark })).out.error.code, 'not_initialized');
  broken = false;
  const { out } = await runCli(['init', '--create'], env, { lark });
  assert.equal(out.data.action, 'reused');
  assert.deepEqual(out.data.added, ['影子群', '管家待办', '我的待办', '运行日志']);
  assert.equal(base.state.writes.filter((x) => x === '+base-create').length, 1);
});

test('--bind：缺列和缺表自动补齐，列在 added', async () => {
  const base = await builtBase((t) => {
    t.shadows.fields = t.shadows.fields.filter((f) => f.name !== '代码目录');
    t.runs.name = '改了名的表';
  });
  const env = tempEnv(null);
  const { out } = await runCli(['init', '--app-id', 'cli_butler', '--bind', 'https://x.feishu.cn/base/bascnOld?table=tbl1'], env, world({ base }));
  assert.equal(out.data.action, 'bound');
  assert.equal(out.data.url, 'https://x.feishu.cn/base/bascnOld?table=tbl1');
  assert.deepEqual(out.data.added, ['影子群.代码目录', '运行日志']);
  assert.equal(config(env).base_token, 'bascnOld');
  assert.ok(config(env).tables.shadows.fields.code_dir);
});

test('--bind：有类型冲突时什么都不改，也不写配置', async () => {
  const base = await builtBase((t) => {
    t.todos.fields.find((f) => f.name === '状态').type = 'text';
    t.shadows.fields.pop();
  });
  const env = tempEnv(null);
  const { code, out } = await runCli(['init', '--app-id', 'cli_butler', '--bind', 'bascnOld'], env, world({ base }));
  assert.equal(code, 0);
  assert.equal(out.data.action, 'conflict');
  assert.deepEqual(out.data.conflicts, ['管家待办.状态：应为 select，实际是 text']);
  assert.deepEqual([out.data.added, out.data.checks, base.state.writes], [[], [], []]);
  assert.throws(() => config(env), { code: 'ENOENT' });
});

test('--bind：不是本插件建的表格直接拒绝，不往里加表', async () => {
  const table = (name, ...columns) => ({ id: `tbl_${name}`, name, fields: columns.map((c) => ({ id: `fld_${c}`, name: c, type: 'text' })), records: [] });
  // 别人的表格也可能有「运行日志」这类常见表名，或者恰好有张「群档案」
  for (const tables of [[table('客户')], [table('运行日志', '服务')], [table('群档案', '群名称'), table('运行日志', '运行ID')]]) {
    const base = fakeBase({ tables });
    const env = tempEnv(null);
    const { out } = await runCli(['init', '--app-id', 'cli_butler', '--bind', 'bascnOther'], env, world({ base }));
    assert.equal(out.error?.code, 'invalid_args');
    assert.deepEqual(base.state.writes, []);
    assert.throws(() => config(env), { code: 'ENOENT' });
  }
});

test('参数检查：首次缺 --app-id、--create 与 --bind 同时给、授权属于别的应用', async () => {
  const w = world();
  const err = async (...argv) => (await runCli(['init', ...argv], tempEnv(null), w)).out.error.code;
  assert.equal(await err('--create'), 'invalid_args');
  assert.equal(await err('--app-id', 'cli_butler', '--create', '--bind', 'x'), 'invalid_args');
  assert.equal(await err('--app-id', 'cli_other', '--create'), 'auth_required');
  assert.equal(await err('--backstage'), 'not_initialized');
  for (const argv of [['--bind', ''], ['--bind='], ['--app-id', '', '--create'], ['--create=false']]) {
    assert.equal(await err('--app-id', 'cli_butler', ...argv), 'invalid_args', argv.join(' '));
  }
  assert.equal(w.base.state.writes.length, 0);
});

test('自检：Bot 写不了表格时给出加文档应用的提示；单聊只认管家自己的 p2p 会话', async () => {
  const base = fakeBase();
  const lark = fakeLark((args, as) => (as === 'bot' ? new ButlerError('auth_required', 'no permission') : base.route(args)));
  const env = tempEnv(null, { ...P2P, BOTMUX_CHAT_TYPE: 'group' });
  await runCli(['init', '--app-id', 'cli_butler', '--create'], env, { lark });
  const { out } = await runCli(['init'], env, { lark });
  assert.equal(out.data.action, 'checked');
  assert.deepEqual(checksOf(out), { user_auth: true, tables: true, bot_write_base: false, p2p_chat: false, backstage: false });
  assert.match(out.data.checks.find((c) => c.name === 'bot_write_base').hint, /添加文档应用/);
  assert.equal(base.state.writes.filter((x) => x === '+base-create').length, 1);
});

test('--backstage：没有就建并记住；已有就复用；同名但有别人的不用也不另建', async () => {
  const w = world();
  const env = tempEnv(null);
  await runCli(['init', '--app-id', 'cli_butler', '--create'], env, w);
  const first = await runCli(['init', '--backstage'], env, w);
  assert.equal(checksOf(first.out).backstage, true);
  assert.equal(config(env).backstage_chat_id, 'oc_new');
  assert.deepEqual(w.groups, [['create-group', '--bot', 'cli_butler', '--name', '[管家后台]', '--json-status']]);
  w.chats.push({ chat_id: 'oc_new', name: '我改过名' });
  await runCli(['init', '--backstage'], env, w);
  assert.equal(w.groups.length, 1);

  const members = { oc_a: { users: [{ member_id: 'ou_me' }, { member_id: 'ou_other' }], bots: [] } };
  const taken = world({ base: w.base, members, chats: [{ chat_id: 'oc_a', name: '[管家后台]' }] });
  const env2 = tempEnv({ ...config(env), backstage_chat_id: undefined });
  assert.equal((await runCli(['init', '--backstage'], env2, taken)).out.error.code, 'shadow_not_private');
  taken.chats.push({ chat_id: 'oc_b', name: '[管家后台]' });
  await runCli(['init', '--backstage'], env2, taken);
  assert.equal(config(env2).backstage_chat_id, 'oc_b');
  assert.equal(taken.groups.length, 0);
});

test('后台群：已知群 ID 先按 ID 查；查询失败不当成不存在；列群按创建时间', async () => {
  const base = await builtBase();
  const run = async (state, chats = []) => {
    const groups = [];
    const lark = fakeLark((args) => {
      if (args[1] === 'chats') return state;
      if (args[1] === '+chat-list') return { chats: args.includes('create_time') ? chats : [] };
      return args[1] === '+chat-members-list' ? PRIVATE : base.route(args);
    });
    const env = tempEnv(sampleConfig({ backstage_chat_id: 'oc_back' }));
    const botmux = async (args) => {
      groups.push(args);
      return { stdout: 'oc_new\n', stderr: '', exitCode: 0 };
    };
    const { out } = await runCli(['init', '--backstage'], env, { lark, botmux });
    return { error: out.error?.code, id: config(env).backstage_chat_id, built: groups.length };
  };
  const failed = (code) => new ButlerError('lark_error', 'x', { type: 'api', code });
  assert.deepEqual(await run({ chat_status: 'normal' }), { error: undefined, id: 'oc_back', built: 0 });
  assert.deepEqual(await run(new ButlerError('lark_error', '超时')), { error: 'lark_error', id: 'oc_back', built: 0 });
  assert.deepEqual(await run(failed(232011)), { error: 'shadow_left', id: 'oc_back', built: 0 });
  for (const gone of [{ chat_status: 'dissolved' }, failed(232006), failed(232009)]) {
    assert.deepEqual(await run(gone, [{ chat_id: 'oc_other', name: '[管家后台]' }]), { error: undefined, id: 'oc_other', built: 0 });
    assert.deepEqual(await run(gone), { error: undefined, id: 'oc_new', built: 1 });
  }
});

test('createGroup：有群 ID 就算建成；明确失败和不能确定分开', async () => {
  const make = (r) => createGroup(async () => ({ stdout: '', stderr: '', exitCode: 1, notFound: false, ...r }), { appId: 'cli_x', name: 'n' });
  assert.equal(await make({ stdout: 'oc_1\n{"success":false}\n' }), 'oc_1');
  assert.equal(await make({ stdout: 'oc_1\n', exitCode: null }), 'oc_1');
  for (const r of [
    { notFound: true, exitCode: null },
    { stderr: '无法解析的 --bot 引用: cli_x' },
    { stderr: '建群失败: Request failed with status code 400' },
  ]) await assert.rejects(make(r), { code: 'lark_error' });
  for (const r of [
    { exitCode: null },
    { exitCode: 0 },
    { stderr: '建群失败: timeout of 30000ms exceeded' },
    { stderr: '建群失败: Request failed with status code 502' },
  ]) await assert.rejects(make(r), { code: 'shadow_unknown' });
});

test('0.1 建的表格没有群组列：命令照常能用；自检提示补列，--create 只补列，不动旧的群链接列和已有内容', async () => {
  const removed = [];
  const base = await builtBase((tables) => {
    for (const t of Object.values(tables)) {
      const [kept, gone] = [t.fields.filter((f) => f.type !== 'group_chat'), t.fields.filter((f) => f.type === 'group_chat')];
      removed.push(...gone);
      t.fields = kept;
    }
    tables.chats.fields.push({ id: 'fldLink', name: '群链接', type: 'text' });
    tables.chats.records.push({ id: 'recOld', cells: { [tables.chats.fields[0].id]: 'oc_1', fldLink: '[a](https://a)' } });
  });
  assert.equal(removed.length, 6);
  const env = tempEnv(null, P2P);
  const lark = fakeLark(base.route);
  const url = `https://x.feishu.cn/base/${base.state.base}`;
  await runCli(['init', '--app-id', 'cli_butler', '--bind', url], env, { lark });
  // 换成升级前的配置和表格：没有群组列
  const old = config(env);
  for (const [key, def] of Object.entries(template.tables)) {
    for (const [name, field] of Object.entries(def.fields)) if (field.mirror) delete old.tables[key].fields[name];
  }
  writeFileSync(join(env.BUTLER_HOME, 'config.json'), JSON.stringify(old));
  for (const t of base.state.tables) t.fields = t.fields.filter((f) => f.type !== 'group_chat');
  base.state.writes.length = 0;

  assert.equal((await runCli(['chat', 'set', 'oc_1', '--ignore', 'true'], env, { lark })).out.ok, true);
  const check = (await runCli(['init'], env, { lark })).out.data.checks.find((c) => c.name === 'tables');
  assert.match(check.hint, /缺 群档案\.群组.*butler init --create/);
  const { out } = await runCli(['init', '--create'], env, { lark });
  assert.deepEqual([out.data.action, out.data.added.sort()], ['reused', ['影子群.影子群', '影子群.绑定源群', '我的待办.源群', '管家待办.办事群', '管家待办.源群', '群档案.群组']]);
  assert.ok(!base.state.writes.includes('+table-create'));
  assert.ok(lark.calls.every((c) => !c.args.some((a) => a.includes('mirror'))));
  const { chats } = Object.fromEntries(Object.entries(template.tables).map(([k, d]) => [k, base.state.tables.find((t) => t.name === d.name)]));
  assert.equal(chats.records[0].cells.fldLink, '[a](https://a)');
});

// ---------- 精简旧表格的列 ----------

const VISIBLE = Object.fromEntries(Object.values(template.tables).filter((d) => d.visible).map((d) => [d.name, d.visible.map((f) => d.fields[f].name)]));

/**
 * 旧版本建的表格：带多余的列，群组列缺着，群档案有 rows 行。left 是我已不在的群，denied 是写入时才被拒的群。
 * calls(名字) 是某个命令的调用次数，fail 可以让某些调用出错。
 */
async function oldBase({ rows = 3, left = [], denied = [] } = {}) {
  const id = (i) => `oc_${i}`;
  const base = await builtBase((t) => {
    for (const table of Object.values(t)) table.fields = table.fields.filter((f) => f.type !== 'group_chat');
    for (const key of ['chats', 'todos', 'mine']) t[key].fields.push({ id: `old_${key}`, name: '群名称', type: 'text' });
    t.chats.fields.push({ id: 'old_link', name: '群链接', type: 'text' }, { id: 'my_note', name: '我的备注', type: 'text' });
    t.shadows.fields.push({ id: 'old_shadow', name: '群名', type: 'text' });
    t.todos.fields.push({ id: 'old_place', name: '处理位置', type: 'select' });
    t.chats.records = Array.from({ length: rows }, (_, i) => ({ id: `rec_${i}`, cells: { [t.chats.fields[0].id]: id(i), old_chats: `群${i}` } }));
  });
  base.state.views = {};
  base.state.denied = denied;
  const w = { base, fail: () => null };
  w.lark = fakeLark((args, as) => {
    const error = w.fail(args, as);
    if (error) return error;
    if (isMuteCall(args)) return fakeMute(args, { left });
    return args[1] === '+chat-list' ? { chats: [] } : args[1] === '+chat-members-list' ? PRIVATE : base.route(args);
  });
  w.env = tempEnv(null, P2P);
  w.run = async (...argv) => (await runCli(['init', ...argv], w.env, { lark: w.lark })).out;
  w.table = (name) => base.state.tables.find((t) => t.name === name);
  w.columns = (name) => w.table(name).fields.map((f) => f.name);
  w.calls = (name) => w.lark.calls.filter((c) => c.args[1] === name).length;
  /** 已补上群组的群 ID */
  w.grouped = () => {
    const column = w.table('群档案').fields.find((f) => f.name === '群组').id;
    return w.table('群档案').records.map((r) => r.cells[column]?.[0].id).filter(Boolean);
  };
  await w.run('--app-id', 'cli_butler', '--bind', 'bascnOld');
  base.state.writes.length = 0;
  w.lark.calls.length = 0;
  // 群组列在绑定时已补上，去掉才是升级前的样子
  for (const t of base.state.tables) t.fields = t.fields.filter((f) => f.type !== 'group_chat');
  return w;
}

const OLD_COLUMNS = ['群档案.群名称', '群档案.群链接', '影子群.群名', '管家待办.群名称', '管家待办.处理位置', '我的待办.群名称'];

test('--create 新建的表格直接设好显示列；失败不影响建表，重跑接着设，设过的不再动', async () => {
  const w = world();
  const route = w.base.route;
  let broken = true;
  w.lark = fakeLark((args) => (broken && args[1] === '+view-set-visible-fields' && args.includes(w.base.state.tables[1]?.id)
    ? new ButlerError('lark_error', '视图改不了') : route(args)));
  const env = tempEnv(null, P2P);
  const { out } = await runCli(['init', '--app-id', 'cli_butler', '--create'], env, w);
  assert.equal(out.data.action, 'created');
  assert.deepEqual([out.data.view_errors.length, out.data.removable, config(env).views_set], [1, [], ['chats', 'todos', 'mine']]);
  assert.match(out.data.view_errors[0], /影子群.*视图改不了/);
  broken = false;
  w.base.state.views = {};
  assert.equal((await runCli(['init', '--create'], env, w)).out.data.view_errors, undefined);
  assert.deepEqual(w.base.state.views, { 影子群: VISIBLE['影子群'] });
  assert.ok(!w.lark.calls.some((c) => c.args[1] === '+field-delete'));
  for (const def of Object.values(template.tables)) if (def.visible) assert.equal(def.visible[0], Object.keys(def.fields)[0]);
});

test('--tidy：补列、补群组值、删旧列、设显示列；重跑不再改；--create、--bind 和自检都不删列', async () => {
  const w = await oldBase({ left: ['oc_1'] });
  assert.deepEqual((await w.run()).data.removable, OLD_COLUMNS);
  assert.deepEqual((await w.run('--create')).data.removable, OLD_COLUMNS);
  assert.deepEqual([w.calls('+field-delete'), w.base.state.views], [0, {}]);
  for (const t of w.base.state.tables) t.fields = t.fields.filter((f) => f.type !== 'group_chat');

  const { data } = await w.run('--tidy');
  assert.deepEqual([data.action, data.added.length, data.groups, data.deleted, data.removable], ['tidied', 6, { filled: 2, unfilled: 1 }, OLD_COLUMNS, []]);
  assert.deepEqual(w.grouped(), ['oc_0', 'oc_2']);
  assert.ok(w.columns('群档案').includes('我的备注'));
  assert.deepEqual(w.base.state.views, VISIBLE);
  assert.ok(w.lark.calls.every((c) => c.args[1] !== '+field-delete' || (c.as === 'user' && c.args.includes('--yes'))));

  w.base.state.views = {};
  const again = (await w.run('--tidy')).data;
  assert.deepEqual([again.action, again.groups, again.deleted, w.base.state.views], ['tidied', { filled: 0, unfilled: 1 }, [], {}]);
});

test('--tidy：只删名称和类型都对得上的列；类型冲突、绑错表格、授权换了人时什么都不改', async () => {
  const w = await oldBase();
  w.table('管家待办').fields.find((f) => f.name === '处理位置').type = 'text';
  const { data } = await w.run('--tidy');
  assert.ok(!data.deleted.includes('管家待办.处理位置') && w.columns('管家待办').includes('处理位置'));

  const cases = [
    [(o) => { o.table('管家待办').fields.find((f) => f.name === '状态').type = 'text'; }, (out) => out.data.action, 'conflict'],
    [(o) => { o.table('群档案').fields.shift(); }, (out) => out.error.code, 'invalid_args'],
    [(o) => { o.lark.whoami = async () => ({ appId: 'cli_butler', available: true, onBehalfOf: { openId: 'ou_other' } }); }, (out) => out.error.code, 'auth_required'],
  ];
  for (const [change, read, expected] of cases) {
    const o = await oldBase();
    change(o);
    assert.equal(read(await o.run('--tidy')), expected);
    assert.deepEqual(o.base.state.writes, []);
  }
  assert.equal((await w.run('--tidy', '--create')).error.code, 'invalid_args');
});

test('--tidy：补群组值出错就停，不删列；重跑接着补', async () => {
  const w = await oldBase({ rows: 250 });
  let batches = 0;
  w.fail = (args) => (args[1] === '+record-batch-update' && ++batches === 2 ? new ButlerError('lark_error', '断网') : null);
  assert.match((await w.run('--tidy')).error.message, /断网/);
  assert.deepEqual([w.grouped().length, w.calls('+field-delete'), w.calls('+view-set-visible-fields')], [200, 0, 0]);
  const { data } = await w.run('--tidy');
  assert.deepEqual([data.groups, data.deleted], [{ filled: 50, unfilled: 0 }, OLD_COLUMNS]);

  // 删到一半断了，重跑只删剩下的
  const o = await oldBase();
  let deletes = 0;
  o.fail = (args) => (args[1] === '+field-delete' && ++deletes === 3 ? new ButlerError('lark_error', '断网') : null);
  assert.equal((await o.run('--tidy')).error.code, 'lark_error');
  assert.deepEqual((await o.run('--tidy')).data.deleted, OLD_COLUMNS.slice(2));
});

test('--tidy：5200 行只要一百多次调用；写入被拒时对半找出坏的行；被拒太多就停，不删列', async () => {
  const w = await oldBase({ rows: 5200, left: ['oc_7', 'oc_4000'], denied: ['oc_9', 'oc_3333'] });
  const { data } = await w.run('--tidy');
  assert.deepEqual(data.groups, { filled: 5196, unfilled: 4 });
  assert.ok(!w.grouped().includes('oc_9'));
  assert.ok(w.lark.calls.length < 200, `调用了 ${w.lark.calls.length} 次`);

  const bad = await oldBase({ rows: 100, denied: Array.from({ length: 100 }, (_, i) => `oc_${i}`) });
  assert.match((await bad.run('--tidy')).error.message, /太多行/);
  assert.equal(bad.calls('+field-delete'), 0);
  assert.ok(bad.lark.calls.length < 100);
});
