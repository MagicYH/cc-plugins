import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadTemplate } from '../lib/config.js';
import { ButlerError } from '../lib/errors.js';
import { createGroup } from '../lib/botmux.js';
import { fakeBase, fakeLark, runCli, tempEnv } from './helpers.js';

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
  const base = fakeBase({ tables: [{ id: 'tblA', name: '客户', fields: [], records: [] }] });
  const { out } = await runCli(['init', '--app-id', 'cli_butler', '--bind', 'bascnOther'], tempEnv(null), world({ base }));
  assert.equal(out.error.code, 'invalid_args');
  assert.deepEqual(base.state.writes, []);
});

test('参数检查：首次缺 --app-id、--create 与 --bind 同时给、授权属于别的应用', async () => {
  const w = world();
  const err = async (...argv) => (await runCli(['init', ...argv], tempEnv(null), w)).out.error.code;
  assert.equal(await err('--create'), 'invalid_args');
  assert.equal(await err('--app-id', 'cli_butler', '--create', '--bind', 'x'), 'invalid_args');
  assert.equal(await err('--app-id', 'cli_other', '--create'), 'auth_required');
  assert.equal(await err('--backstage'), 'not_initialized');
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
