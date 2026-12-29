// 派活和影子群：假飞书、假 botmux，触发接口是真的本机 HTTP 服务。
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ButlerError } from '../lib/errors.js';
import { TRANSITIONS } from '../lib/todo.js';
import { parseTime } from '../lib/time.js';
import { fakeLark, flag, memoryTables, runCli, sampleConfig, tempEnv } from './helpers.js';

const NOW = parseTime('2026-12-24 10:40');
const HOUR = 3600_000;
const TOKEN = 'bmx_Secret-1_x';
const SRC = 'oc_5ad11d72b830411d72b836c20';
const OLD = 100;

const servers = [];
after(() => servers.forEach((s) => s.close()));

/**
 * chats：群 ID → {name, users, bots, gone, left, more, info}。left 是管家不在里面，more、info 是成员名单、群信息里多返回的字段。
 * join(群) 是拉管家进群的接口：默认拉进去，返回值当作响应。
 * reply(请求, 第几次) 返回 [状态码, 正文]，'hang' 表示一直不回应，'reset' 表示断开。
 */
async function world({ todos = [], shadows = [], chats = {}, archive = [], mine = [], env = {}, create, join: enter, reply = () => [200, { ok: true, triggerId: 'trg_1', action: 'queued' }], onWrite, token = TOKEN, settings = {} } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (d) => { text += d; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: text && JSON.parse(text) });
      const out = reply(requests.at(-1), requests.length);
      if (out === 'hang') return;
      if (out === 'reset') { req.socket.destroy(); return; }
      res.writeHead(out[0]).end(JSON.stringify(out[1]));
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  servers.push(server);

  const full = tempEnv(sampleConfig({ botmux_url: `http://127.0.0.1:${server.address().port}`, settings }), { BOTMUX_CHAT_ID: 'oc_p2p', http_proxy: 'http://127.0.0.1:1', NODE_USE_ENV_PROXY: '1', ...env });
  const tokenFile = join(full.BUTLER_HOME, 'trigger-token');
  if (token) writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  const all = { [SRC]: { name: '支付重构' }, ...chats };
  const joins = [];
  const lark = fakeLark((args, as) => {
    const id = flag(args, '--chat-id');
    const chat = all[id];
    const denied = (code) => new ButlerError('lark_error', `飞书 ${code}`, { type: 'api', code });
    if (args[1] === '+chat-list') return { chats: Object.entries(all).filter(([, c]) => c.bots && !c.gone && !c.left).map(([k, c]) => ({ chat_id: k, name: c.name })) };
    if (chat?.fail) return new ButlerError('lark_error', '网络不通');
    if (args[1] === 'chat.members') {
      joins.push([as, id, flag(args, '--member-id-type'), flag(args, '--data')]);
      if (enter) return enter(chat, joins.length);
      chat.bots.push(...JSON.parse(flag(args, '--data')).id_list);
      return { invalid_id_list: [], not_existed_id_list: [], pending_approval_id_list: [] };
    }
    if (args[1] === 'chats') {
      if (!chat || chat.gone) return denied(232009);
      return chat.left && as === 'bot' ? denied(232011) : { name: chat.name, chat_status: 'normal', chat_mode: 'group', external: false, ...chat.info };
    }
    if (args[1] === '+chat-members-list') {
      if (chat.gone || chat.left) return denied(232011);
      return { users: (chat.users ?? ['ou_me']).map((u) => ({ member_id: u })), bots: chat.bots.map((b) => ({ app_id: b })), truncations: [], ...chat.more };
    }
    if (args[1] === '+messages-send') return { message_id: 'om_sent' };
    throw new Error(`没想到的调用 ${args.join(' ')}`);
  });
  const groups = [];
  const botmux = async (args) => {
    groups.push(flag(args, '--name'));
    const custom = create?.(groups.length);
    if (custom) return { stdout: '', stderr: '', exitCode: 1, notFound: false, ...custom };
    const id = `oc_new${groups.length}`;
    all[id] = { name: flag(args, '--name'), bots: ['cli_butler'] };
    return { stdout: `${id}\n{"success":true,"chatCreated":true,"chatId":"${id}"}\n`, stderr: '', exitCode: 0 };
  };
  const tables = memoryTables({
    chats: [{ chat_id: SRC, chat_name: '支付重构', butler_in_chat: false, summary: '## 群用途\n支付' }, ...archive],
    shadows: shadows.map((s) => ({ status: '使用中', ...s })),
    todos: todos.map((t) => ({ title: '排查', status: '待派发', source: '群消息', chat_id: SRC, dispatch_count: 0, review_count: 0, created_at: OLD, updated_at: OLD, ...t })),
    mine,
  }, { onWrite });
  const w = {
    env: full, tokenFile, requests, groups, joins, tables, all, lark,
    state: () => JSON.parse(readFileSync(join(full.BUTLER_HOME, 'state.json'), 'utf8')),
    cli: async (argv, chatId) => {
      const { out } = await runCli(argv, { ...full, ...(chatId && { BOTMUX_CHAT_ID: chatId }) }, { lark, tables, botmux, now: () => NOW, triggerTimeoutMs: 150, joinRetryMs: 1 });
      assert.ok(!JSON.stringify(out).includes('Secret'), '输出里不能有凭证');
      return out.ok ? out.data : out.error;
    },
    todo: (id = 'B-2222') => tables.todos.rows.find((r) => r.id === id),
    pending: () => (existsSync(join(full.BUTLER_HOME, 'pending-shadow.json')) ? JSON.parse(readFileSync(join(full.BUTLER_HOME, 'pending-shadow.json'), 'utf8')) : []),
  };
  w.dispatch = (...args) => w.cli(['dispatch', 'B-2222', ...args]);
  return w;
}

const B = { id: 'B-2222' };
const DIRECT = { id: 'B-2222', source: '我直接派的', chat_id: null };
const shadowOf = (id, chatId = SRC, more = {}) => ({ shadow_chat_id: id, chat_id: chatId, name: `[影子] ${id}`, ...more });
const room = (more = {}) => ({ name: '影子', bots: ['cli_butler'], ...more });
const pick = (row, ...keys) => keys.map((k) => row[k]);

test('群消息来的：新建影子群、登记、改状态、触发；同群第二件复用', async () => {
  const w = await world({ todos: [B, { id: 'B-3333' }] });
  assert.deepEqual(await w.dispatch(), {
    id: 'B-2222', work_chat_id: 'oc_new1', work_chat_name: '[影子] 支付重构 836c20', shadow_created: true, previous_work_chat_id: null, trigger_id: 'trg_1',
  });
  assert.deepEqual(pick(w.todo(), 'status', 'work_chat_id', 'dispatch_count', 'dispatched_at'), ['进行中', 'oc_new1', 1, NOW]);
  assert.deepEqual(w.tables.shadows.rows.map((r) => pick(r, 'shadow_chat_id', 'chat_id', 'status')), [['oc_new1', SRC, '使用中']]);
  assert.deepEqual(w.pending(), []);
  const [{ method, url, auth, body }] = w.requests;
  assert.deepEqual([method, url, auth], ['POST', '/api/trigger', `Bearer ${TOKEN}`]);
  assert.deepEqual([body.target, body.options, body.envelope.trusted], [{ kind: 'turn', botId: 'cli_butler', chatId: 'oc_new1' }, { suppressFinalOutput: true }, false]);
  assert.match(body.instruction, /butler-work 技能处理管家待办 B-2222.*--no-mention/);

  const second = await w.cli(['dispatch', 'B-3333']);
  assert.deepEqual([second.work_chat_id, second.shadow_created, w.groups.length], ['oc_new1', false, 1]);
});

test('管家在源群：在源群办，不建群；已有有效办事群的沿用；办事群失效的重新定', async () => {
  const w = await world({ todos: [B], reply: () => [200, { ok: true, triggerId: 't', action: 'delivered' }] });
  w.tables.chats.rows[0].butler_in_chat = true;
  assert.deepEqual(pick(await w.dispatch(), 'work_chat_id', 'work_chat_name', 'trigger_id'), [SRC, '支付重构', 't']);
  assert.equal(w.groups.length, 0);

  // 管家后来进了源群，已经在影子群办的继续
  const kept = await world({ todos: [{ ...B, work_chat_id: 'oc_s' }], shadows: [shadowOf('oc_s')], chats: { oc_s: room() } });
  kept.tables.chats.rows[0].butler_in_chat = true;
  assert.equal((await kept.dispatch()).work_chat_id, 'oc_s');

  const stale = await world({ todos: [{ ...B, work_chat_id: 'oc_s' }], shadows: [shadowOf('oc_s', SRC, { status: '已失效' }), shadowOf('oc_t')], chats: { oc_t: room() } });
  assert.deepEqual(pick(await stale.dispatch(), 'work_chat_id', 'previous_work_chat_id'), ['oc_t', 'oc_s']);
});

test('直接派的：没选群返回 need_target；--to 派过去；--new 新建，重跑不重建', async () => {
  const w = await world({ todos: [DIRECT], shadows: [shadowOf('oc_s')], chats: { oc_s: room() } });
  assert.equal((await w.dispatch()).code, 'need_target');
  assert.equal(w.todo().status, '待派发');
  assert.equal((await w.dispatch('--to', 'oc_nope')).code, 'not_found');
  assert.equal((await w.dispatch('--to', 'oc_s')).work_chat_id, 'oc_s');

  // 群建好后写表格失败
  let broken = true;
  const n = await world({ todos: [DIRECT], onWrite: (table) => { if (broken && table === 'shadows') throw new Error('写表失败'); } });
  const args = ['--new', '日志平台\n迁移', '--purpose', '迁移跟进'];
  assert.equal((await n.dispatch(...args)).code, 'internal');
  assert.deepEqual(n.pending().map((p) => pick(p, 'key', 'shadow_chat_id', 'name')), [['B-2222', 'oc_new1', '[影子] 日志平台 迁移 2222']]);
  broken = false;
  assert.equal((await n.dispatch('--new', '换个说法', '--purpose', 'x')).work_chat_id, 'oc_new1');
  assert.deepEqual([n.groups.length, n.pending(), n.tables.shadows.rows[0].purpose], [1, [], '迁移跟进']);

  assert.equal((await (await world({ todos: [B] })).dispatch(...args)).code, 'invalid_args');
  assert.equal((await n.dispatch('--new', 'x')).code, 'invalid_args');
  assert.equal((await n.dispatch('--here', '--to', 'oc_s')).code, 'invalid_args');
});

test('按群名末尾编号找回已建的群：跳过已失效、绑定别的源群的；里面有别人的报错不重建', async () => {
  const name = '[影子] 旧名字 836c20';
  const w = await world({
    todos: [B], shadows: [shadowOf('oc_dead', SRC, { status: '已失效' }), shadowOf('oc_else', 'oc_elsewhere')],
    chats: { oc_dead: room({ name }), oc_else: room({ name }), oc_found: room({ name }), oc_name: room({ name: '同事的群 836c20' }) },
  });
  assert.deepEqual(pick(await w.dispatch(), 'work_chat_id', 'shadow_created'), ['oc_found', false]);
  assert.equal(w.groups.length, 0);

  const taken = await world({ todos: [B], chats: { oc_x: room({ name, users: ['ou_me', 'ou_other'] }) } });
  assert.equal((await taken.dispatch()).code, 'shadow_not_private');
  assert.equal(taken.groups.length, 0);
});

test('建群：不能确定时留空记录，下轮先找再建；明确失败不留记录', async () => {
  const w = await world({ todos: [B], create: (n) => (n === 1 ? { exitCode: null } : null) });
  assert.equal((await w.dispatch()).code, 'shadow_unknown');
  assert.deepEqual(w.pending().map((p) => p.shadow_chat_id), [null]);
  w.all.oc_late = room({ name: '[影子] 支付重构 836c20' });
  assert.equal((await w.dispatch()).work_chat_id, 'oc_late');
  assert.deepEqual([w.groups.length, w.pending()], [1, []]);

  const again = await world({ todos: [B], create: (n) => (n === 1 ? { exitCode: null } : null) });
  await again.dispatch();
  assert.equal((await again.dispatch()).work_chat_id, 'oc_new2');

  const failed = await world({ todos: [B], create: () => ({ stderr: '建群失败: Request failed with status code 400' }) });
  assert.equal((await failed.dispatch()).code, 'lark_error');
  assert.deepEqual([failed.pending(), failed.todo().status, failed.requests.length], [[], '待派发', 0]);
});

test('同一源群的两件事同时派：只建一个群', async () => {
  const w = await world({ todos: [B, { id: 'B-3333' }] });
  const run = await Promise.all(['B-2222', 'B-3333'].map(async (id) => {
    const { buildContext } = await import('../lib/cli.js');
    const { dispatch } = await import('../lib/dispatch.js');
    const ctx = buildContext('dispatch', w.env, {
      lark: w.lark, tables: w.tables, now: () => NOW,
      botmux: async (args) => {
        await new Promise((r) => { setTimeout(r, 80); });
        w.groups.push(flag(args, '--name'));
        w.all.oc_one = room();
        return { stdout: 'oc_one\n', stderr: '', exitCode: 0 };
      },
    });
    return dispatch(ctx, id, {});
  }));
  assert.deepEqual([run.map((r) => r.work_chat_id), w.groups.length, w.tables.shadows.rows.length], [['oc_one', 'oc_one'], 1, 1]);
});

test('影子群成员不对：不派，状态不动', async () => {
  for (const [chat, code] of [
    [{ users: ['ou_me', 'ou_x'] }, 'shadow_not_private'], [{ bots: ['cli_butler', 'cli_x'] }, 'shadow_not_private'],
    [{ users: [] }, 'shadow_owner_left'], [{ left: true }, 'shadow_left'], [{ fail: true }, 'lark_error'],
  ]) {
    const w = await world({ todos: [{ ...B, work_chat_id: 'oc_s' }], shadows: [shadowOf('oc_s')], chats: { oc_s: room(chat) } });
    const error = await w.dispatch();
    assert.equal(error.code, code);
    if (code.startsWith('shadow')) assert.match(error.message, /oc_s/);
    assert.deepEqual([...pick(w.todo(), 'status', 'work_chat_id', 'updated_at'), w.requests.length, w.tables.shadows.rows[0].status], ['待派发', 'oc_s', OLD, 0, '使用中']);
  }
});

test('影子群已不存在：标为失效，有源群的换新群，直接派的重新选', async () => {
  const w = await world({ todos: [{ ...B, work_chat_id: 'oc_s' }], shadows: [shadowOf('oc_s')], chats: { oc_s: room({ gone: true }) } });
  assert.deepEqual(pick(await w.dispatch(), 'work_chat_id', 'shadow_created', 'previous_work_chat_id'), ['oc_new1', true, 'oc_s']);
  assert.deepEqual(w.tables.shadows.rows.map((r) => r.status), ['已失效', '使用中']);
  assert.equal(w.todo().dispatch_count, 1);

  const d = await world({ todos: [DIRECT], shadows: [shadowOf('oc_s', null)], chats: { oc_s: room({ gone: true }) } });
  assert.equal((await d.dispatch('--to', 'oc_s')).code, 'need_target');
  assert.deepEqual(pick(d.todo(), 'status', 'work_chat_id', 'dispatch_count'), ['待派发', null, 0]);
});

const NOT_IN = [403, { ok: false, errorCode: 'bot_not_in_chat', error: 'x' }];

test('触发时管家不在群：源群改走影子群，次数只算一次；影子群报 shadow_left 或重走；最多重走一次', async () => {
  const w = await world({ todos: [B], reply: (req, n) => (n === 1 ? NOT_IN : [200, { ok: true, triggerId: 't2' }]) });
  w.tables.chats.rows[0].butler_in_chat = true;
  assert.deepEqual(pick(await w.dispatch(), 'work_chat_id', 'trigger_id'), ['oc_new1', 't2']);
  assert.deepEqual([w.tables.chats.rows[0].butler_in_chat, w.todo().dispatch_count, w.requests.length], [false, 1, 2]);

  const left = await world({ todos: [{ ...B, status: '进行中', dispatch_count: 1, dispatched_at: 7 }], shadows: [shadowOf('oc_s')], chats: { oc_s: room() }, reply: () => NOT_IN });
  assert.equal((await left.dispatch()).code, 'shadow_left');
  assert.deepEqual(pick(left.todo(), 'status', 'dispatch_count', 'dispatched_at', 'updated_at'), ['进行中', 1, 7, OLD]);

  const lost = await world({ todos: [B], chats: { oc_s: room() }, shadows: [shadowOf('oc_s')], reply: () => { for (const c of Object.values(lost.all)) if (c.bots) c.gone = true; return NOT_IN; } });
  assert.equal((await lost.dispatch()).code, 'trigger_failed');
  assert.deepEqual([lost.requests.length, ...pick(lost.todo(), 'status', 'dispatch_count', 'work_chat_id')], [2, '待派发', 0, null]);
});

test('触发明确失败：退回原状态、次数、派发时间和更新时间，下一轮照样会派；改派的恢复原来的群', async () => {
  const seen = [];
  const cases = [
    [[400, { ok: false, errorCode: 'bad_request', error: '坏请求' }], /坏请求/], [[200, { ok: false, error: '没有派出' }], /没有派出/], [[503, { error: '不可用' }], /不可用/],
    [[401, { error: `bad ${TOKEN}` }], /不接受触发凭证.*token create/], [[403, { error: 'scope' }], /不接受触发凭证/],
  ];
  for (const [answer, message] of cases) {
    const before = { status: '等别人', review_at: NOW - 1, review_count: 1, dispatch_count: 2, dispatched_at: 5, work_chat_id: 'oc_s' };
    const w = await world({ todos: [{ ...B, ...before }], shadows: [shadowOf('oc_s'), shadowOf('oc_t', null)], chats: { oc_s: room(), oc_t: room() }, reply: () => { seen.push(w.todo().status, w.todo().review_count); return answer; } });
    const error = await w.dispatch('--to', 'oc_t');
    assert.equal(error.code, 'trigger_failed');
    assert.match(error.message, message);
    assert.deepEqual(pick(w.todo(), ...Object.keys(before), 'updated_at'), [...Object.values(before), OLD]);
    assert.equal((await w.cli(['todo', 'list', '--due'])).todos.length, 1);
  }
  assert.deepEqual(seen.slice(0, 2), ['进行中', 2]);

  const down = await world({ todos: [B], shadows: [shadowOf('oc_s')], chats: { oc_s: room() } });
  servers.at(-1).close();
  const refused = await down.dispatch();
  assert.equal(refused.code, 'trigger_failed');
  assert.match(refused.message, /ECONNREFUSED/);
  assert.equal(down.todo().status, '待派发');
});

test('不知道有没有送到：保持进行中', async () => {
  for (const answer of ['hang', 'reset', [502, { error: '断了' }]]) {
    const w = await world({ todos: [B], shadows: [shadowOf('oc_s')], chats: { oc_s: room() }, reply: () => answer });
    assert.equal((await w.dispatch()).code, 'trigger_unknown');
    assert.deepEqual(pick(w.todo(), 'status', 'dispatch_count', 'dispatched_at'), ['进行中', 1, NOW]);
  }
});

test('触发凭证：缺失、权限过宽、内容不对都先报错，不建群；自检单列，不算问题', async () => {
  const w = await world({ todos: [B], token: null });
  const missing = await w.dispatch();
  assert.equal(missing.code, 'trigger_failed');
  assert.match(missing.message, /botmux token create --name butler --scopes trigger/);
  writeFileSync(w.tokenFile, 'Secret 不是凭证', { mode: 0o600 });
  assert.match((await w.dispatch()).message, /内容不对/);
  writeFileSync(w.tokenFile, TOKEN);
  chmodSync(w.tokenFile, 0o644);
  assert.match((await w.dispatch()).message, /chmod 600/);
  assert.deepEqual([w.groups.length, w.todo().status, w.todo().work_chat_id], [0, '待派发', null]);

  const check = async (status, token) => {
    const c = await world({ token, reply: () => [status, {}] });
    const { checks, dispatch } = await c.cli(['init']);
    return { ok: dispatch.ok, hint: dispatch.hint, requests: c.requests, names: checks.map((x) => x.name) };
  };
  const good = await check(404);
  assert.deepEqual([good.ok, good.requests.map((r) => `${r.method} ${r.url}`)], [true, ['GET /api/sessions/butler-check/trigger-result']]);
  assert.match((await check(401)).hint, /不接受触发凭证/);
  assert.match((await check(200, null)).hint, /还没有触发凭证/);
});

test('状态不允许的不派；次数已满返回 dispatch_limit；等别人没到时间不派', async () => {
  for (const [row, code] of [
    [{ status: '已完成' }, 'invalid_transition'], [{ status: '等我处理' }, 'invalid_transition'],
    [{ dispatch_count: 3 }, 'dispatch_limit'], [{ status: '等别人', review_at: NOW + 1 }, 'invalid_transition'],
  ]) {
    const w = await world({ todos: [{ ...B, ...row }] });
    assert.equal((await w.dispatch()).code, code);
    assert.deepEqual([w.groups.length, w.requests.length], [0, 0]);
  }
  assert.deepEqual(TRANSITIONS.dispatch.等我处理, undefined);
});

test('等我处理的改派：只换群，不触发；目标群不能用时不动', async () => {
  const w = await world({ todos: [{ ...B, status: '等我处理', work_chat_id: 'oc_s' }], shadows: [shadowOf('oc_s'), shadowOf('oc_t'), shadowOf('oc_u')], chats: { oc_t: room(), oc_u: room({ users: [] }) } });
  assert.equal((await w.dispatch('--to', 'oc_u')).code, 'shadow_owner_left');
  assert.deepEqual(pick(await w.dispatch('--to', 'oc_t'), 'work_chat_id', 'previous_work_chat_id', 'trigger_id'), ['oc_t', 'oc_s', null]);
  assert.deepEqual([...pick(w.todo(), 'status', 'work_chat_id'), w.requests.length], ['等我处理', 'oc_t', 0]);
});

test('改派后旧群写不了；办事群里不能派发别的，只能 --here', async () => {
  const w = await world({ todos: [{ ...B, status: '进行中', work_chat_id: 'oc_s' }], shadows: [shadowOf('oc_s'), shadowOf('oc_t')], chats: { oc_s: room(), oc_t: room() } });
  assert.equal((await w.cli(['todo', 'show', 'B-2222'], 'oc_s')).should_work, true);
  assert.equal((await w.cli(['dispatch', 'B-2222', '--to', 'oc_t'], 'oc_s')).code, 'not_work_chat');
  assert.equal((await w.dispatch('--to', 'oc_t')).previous_work_chat_id, 'oc_s');
  assert.equal((await w.cli(['todo', 'show', 'B-2222'], 'oc_s')).should_work, false);
  assert.equal((await w.cli(['todo', 'update', 'B-2222', '--progress', 'x'], 'oc_s')).code, 'not_work_chat');
  assert.equal((await w.cli(['todo', 'show', 'B-2222'], 'oc_t')).should_work, true);
});

test('--here：源群或影子群就地开工，不触发不计次数；别的群、已在别处办的不行', async () => {
  const w = await world({ todos: [{ ...B, dispatch_count: 3, dispatched_at: null, status: '进行中' }, { id: 'B-3333', work_chat_id: 'oc_t' }, { id: 'B-4444' }], shadows: [shadowOf('oc_s')] });
  assert.deepEqual(await w.cli(['dispatch', 'B-2222', '--here'], 'oc_s'), {
    id: 'B-2222', work_chat_id: 'oc_s', work_chat_name: '[影子] oc_s', shadow_created: false, previous_work_chat_id: null, trigger_id: null,
  });
  assert.deepEqual(pick(w.todo(), 'status', 'dispatch_count', 'dispatched_at'), ['进行中', 3, NOW]);
  assert.equal((await w.cli(['dispatch', 'B-4444', '--here'], SRC)).work_chat_id, SRC);
  assert.equal((await w.cli(['dispatch', 'B-3333', '--here'], 'oc_s')).code, 'not_work_chat');
  assert.equal((await w.cli(['dispatch', 'B-3333', '--here'], 'oc_other')).code, 'not_work_chat');
  assert.equal((await w.cli(['dispatch', 'B-3333', '--here'])).code, 'not_work_chat');
  assert.equal(w.requests.length, 0);
});

test('触发前崩溃：停在进行中，超过 4 小时后又会被列出', async () => {
  const w = await world({ todos: [B], shadows: [shadowOf('oc_s')], chats: { oc_s: room() } });
  // 状态写完、触发之前进程没了时表里就是这样
  Object.assign(w.todo(), { status: '进行中', dispatched_at: NOW - 5 * HOUR, updated_at: NOW - 5 * HOUR, work_chat_id: 'oc_s', dispatch_count: 1 });
  assert.deepEqual((await w.cli(['todo', 'list', '--due'])).todos.map((t) => t.id), ['B-2222']);
  await w.dispatch();
  assert.deepEqual([w.todo().dispatch_count, (await w.cli(['todo', 'list', '--due'])).todos], [2, []]);
});

test('todo list --due：每轮最多 3 条，按截止、创建时间；没派出去的排到后面', async () => {
  const make = (n, more) => ({ id: `B-${String(n).repeat(4)}`, created_at: n, ...DIRECT_ROW, ...more });
  const DIRECT_ROW = { source: '我直接派的', chat_id: null };
  const w = await world({ todos: [make(2), make(3), make(4), make(6, { due: NOW }), make(7, { status: '已完成' })] });
  const due = async () => { const { todos, deferred } = await w.cli(['todo', 'list', '--due']); return [todos.map((t) => t.id[2]).join(''), deferred]; };
  assert.deepEqual(await due(), ['623', 1]);
  assert.equal((await w.cli(['dispatch', 'B-6666'])).code, 'need_target');
  assert.deepEqual(await due(), ['234', 1]);
  assert.equal((await w.cli(['todo', 'list', '--open'])).deferred, undefined);
  const more = await world({ todos: [make(2), make(3)], settings: { due_limit: 1 } });
  assert.equal((await more.cli(['todo', 'list', '--due'])).deferred, 1);
});

test('shadow list / update', async () => {
  const w = await world({
    todos: [{ ...B, work_chat_id: 'oc_t', dispatched_at: 9 }, { id: 'B-3333', title: '乙', work_chat_id: 'oc_t', dispatched_at: 10 }],
    shadows: [shadowOf('oc_s', null, { purpose: '杂事' }), shadowOf('oc_t', SRC, { purpose: '支付' }), shadowOf('oc_x', null, { status: '已失效' })],
  });
  const { shadows } = await w.cli(['shadow', 'list']);
  assert.deepEqual(shadows, [
    { shadow_chat_id: 'oc_t', name: '[影子] oc_t', purpose: '支付', chat_name: '支付重构', chat_summary: '## 群用途\n支付', recent: ['B-3333 乙', 'B-2222 排查'] },
    { shadow_chat_id: 'oc_s', name: '[影子] oc_s', purpose: '杂事', chat_name: null, chat_summary: null, recent: [] },
  ]);
  const updated = await w.cli(['shadow', 'update', 'oc_t', '--purpose', '新用途', '--code-dir', '/data/x'], 'oc_t');
  assert.deepEqual(pick(updated, 'shadow_chat_id', 'purpose', 'chat_id', 'code_dir', 'status'), ['oc_t', '新用途', SRC, '/data/x', '使用中']);
  for (const [args, chat, code] of [[['oc_t'], 'oc_t', 'invalid_args'], [['oc_t', '--code-dir', 'x'], 'oc_t', 'invalid_args'], [['oc_t', '--purpose', 'x'], 'oc_s', 'not_work_chat'], [['oc_x', '--purpose', 'x'], undefined, 'not_found']]) {
    assert.equal((await w.cli(['shadow', 'update', ...args], chat)).code, code);
  }
});

test('report push：只发直接派的，发一次；标记失败重跑用同一个幂等键', async () => {
  let broken = true;
  const w = await world({
    todos: [{ ...DIRECT, status: '已完成', result: '还差 3 个服务', work_chat_id: 'oc_s' }, { ...DIRECT, id: 'B-3333', status: '等我处理', mine_id: 'M-3333', work_chat_id: 'oc_s' }, { ...DIRECT, id: 'B-4444', status: '进行中' }, { id: 'B-6666', status: '已完成' }],
    mine: [{ id: 'M-3333', from_todo: 'B-3333', kind: '待决定', title: '选哪个', reason: '两种都行', options: 'A 甲\nB 乙', status: '待处理' }],
    shadows: [shadowOf('oc_s')],
    onWrite: (_t, _o, v) => { if (broken && v.closed_reported_at) throw new Error('断了'); },
  });
  const push = (id, chat = 'oc_s') => w.cli(['report', 'push', id], chat);
  const sent = () => w.lark.calls.filter((c) => c.args[1] === '+messages-send');
  assert.equal((await push('B-2222')).code, 'internal');
  broken = false;
  assert.deepEqual(await push('B-2222'), { id: 'B-2222', message_id: 'om_sent' });
  assert.deepEqual(await push('B-2222'), { id: 'B-2222', message_id: null });
  assert.equal(sent().length, 2);
  assert.equal(new Set(sent().map((c) => flag(c.args, '--idempotency-key'))).size, 1);
  assert.deepEqual([sent()[0].as, flag(sent()[0].args, '--user-id')], ['bot', 'ou_me']);
  assert.match(flag(sent()[0].args, '--text'), /^【B-2222】已完成：排查\n还差 3 个服务\n办事群：https/);

  await push('B-3333');
  assert.match(flag(sent().at(-1).args, '--text'), /^【M-3333】待决定：选哪个\n两种都行\nA 甲\nB 乙\n回复「M-3333 选/);
  assert.equal(w.tables.mine.rows[0].reported_at, NOW);
  assert.equal((await push('B-2222', 'oc_other')).code, 'not_work_chat');
  assert.equal((await push('B-4444', 'oc_p2p')).code, 'invalid_transition');
  assert.equal((await push('B-6666', 'oc_p2p')).code, 'invalid_args');
});

test('reconcile：设计 8.8 表里每一种情况，再跑一次没有可修的', async () => {
  const b = (n, status, more) => ({ id: `B-${n}`, status, ...more });
  const m = (n, status, more) => ({ id: `M-${n}`, from_todo: `B-${n}`, title: n, kind: '待回复', status, ...more });
  const w = await world({
    todos: [
      b('AAAA', '进行中'), b('CCCC', '已取消', { mine_id: 'M-CCCC', result: '不用了' }), b('DDDD', '进行中', { mine_id: 'M-DDDD', decision: '选 A' }),
      b('EEEE', '等我处理', { mine_id: 'M-EEEE' }), b('FFFF', '等我处理', { mine_id: 'M-FFFF' }), b('GGGG', '等我处理', { mine_id: 'M-GGGG', dispatched_at: 5 }),
      b('HHHH', '等我处理', { mine_id: 'M-HHHH' }), b('JJJJ', '等我处理', { mine_id: 'M-JJJJ' }), b('KKKK', '等我处理', { mine_id: 'M-KKKK' }),
    ],
    mine: [
      m('AAAA', '待处理'), m('CCCC', '待处理', { created_at: 1 }), m('DDDD', '待处理', { kind: '待决定' }),
      m('EEEE', '已完成', { after_done: '完成', result: '回了' }), m('FFFF', '已完成', { after_done: '等别人', review_at: 77 }),
      m('GGGG', '已完成', { kind: '待决定', result: '选 B' }), m('HHHH', '已完成', { kind: '待决定' }), m('JJJJ', '已取消', { result: '算了' }),
      m('KKKK', '待处理'), { ...m('KKKK', '待处理'), id: 'M-KKK2' },
    ],
  });
  const { fixed } = await w.cli(['reconcile']);
  assert.deepEqual(fixed.map((f) => f.todo[2]).sort(), [...'ACDEFGJ']);
  const row = (id) => w.tables[id[0] === 'B' ? 'todos' : 'mine'].rows.find((r) => r.id === id);
  assert.deepEqual(pick(row('B-AAAA'), 'status', 'mine_id'), ['等我处理', 'M-AAAA']);
  assert.deepEqual(pick(row('M-CCCC'), 'status', 'result'), ['已取消', '不用了']);
  assert.deepEqual(pick(row('M-DDDD'), 'status', 'result'), ['已完成', '选 A']);
  assert.deepEqual([...pick(row('B-EEEE'), 'status', 'result'), row('M-EEEE').closed_reported_at], ['已完成', '回了', NOW]);
  assert.deepEqual(pick(row('B-FFFF'), 'status', 'review_at'), ['等别人', 77]);
  assert.deepEqual(pick(row('B-GGGG'), 'status', 'decision', 'dispatched_at'), ['进行中', '选 B', null]);
  assert.equal(row('B-HHHH').status, '等我处理');
  assert.deepEqual(pick(row('B-JJJJ'), 'status', 'result'), ['已取消', '算了']);
  assert.equal(row('B-KKKK').mine_id, 'M-KKKK');
  assert.deepEqual((await w.cli(['reconcile'])).fixed, []);
  assert.equal((await w.cli(['reconcile'], 'oc_other')).code, 'not_work_chat');
  rmSync(w.env.BUTLER_HOME, { recursive: true });
});

// ---------- 只有我和 Bot 的源群：把管家拉进去，直接在群里办 ----------

/** 源群里除了我只有一个部署 Bot。 */
const botOnly = (more = {}) => ({ [SRC]: { name: '部署群', users: ['ou_me'], bots: ['cli_deploy'], ...more } });
const NOT_IN_CHAT = [403, { ok: false, error: 'bot_not_in_chat' }];
const joinedList = async (w) => (await w.cli(['report', 'list'])).joined;
const errorKeys = async (w) => (await w.cli(['report', 'list'])).errors.map((e) => e.key).filter((k) => k.includes('join'));

test('只有我和 Bot 的源群：用我的身份拉管家进群，在群里开工，单聊只告诉一次；第二件不再拉', async () => {
  const w = await world({ todos: [B, { id: 'B-3333' }], chats: botOnly() });
  assert.deepEqual(await w.dispatch(), {
    id: 'B-2222', work_chat_id: SRC, work_chat_name: '支付重构', shadow_created: false, joined: true, previous_work_chat_id: null, trigger_id: 'trg_1',
  });
  assert.deepEqual(w.joins, [['user', SRC, 'app_id', '{"id_list":["cli_butler"]}']]);
  assert.deepEqual([w.groups.length, w.requests[0].body.target.chatId, w.tables.chats.rows[0].butler_in_chat], [0, SRC, true]);
  assert.deepEqual(pick(w.todo(), 'status', 'work_chat_id', 'dispatch_count'), ['进行中', SRC, 1]);

  // 没标记之前一直列着，不会漏
  for (let i = 0; i < 2; i += 1) assert.deepEqual((await joinedList(w)).map((j) => j.chat_id), [SRC]);
  assert.equal((await w.cli(['report', 'done', '--joined', SRC])).joined, 1);
  assert.equal((await w.cli(['report', 'done', '--joined', SRC])).joined, 0);
  assert.deepEqual(await joinedList(w), []);

  const second = await w.cli(['dispatch', 'B-3333']);
  assert.deepEqual([second.work_chat_id, second.joined, w.joins.length], [SRC, undefined, 1]);
});

test('不算只有 Bot 的群：有真人、名单不全、外部群、话题群、我不在、查不到，都走影子群，不拉', async () => {
  const cases = {
    有真人: { users: ['ou_me', 'ou_li'] },
    被截断: { more: { truncations: ['users'] } },
    还有下一页: { more: { has_more: true } },
    总数对不上: { more: { user_total: 2 } },
    没有Bot名单: { more: { bots: undefined } },
    外部群: { info: { external: true } },
    话题群: { info: { chat_mode: 'topic' } },
    话题形式: { info: { group_message_type: 'thread' } },
    没有群类型: { info: { chat_mode: undefined } },
    我不在: { users: [] },
    查不到: { left: true },
  };
  for (const [label, more] of Object.entries(cases)) {
    const w = await world({ todos: [B], chats: botOnly(more) });
    assert.deepEqual(pick(await w.dispatch(), 'work_chat_id', 'joined'), ['oc_new1', undefined], label);
    assert.deepEqual([w.joins.length, await errorKeys(w)], [0, []], label);
  }
  const ignored = await world({ todos: [B], chats: botOnly() });
  ignored.tables.chats.rows[0].ignored = true;
  assert.equal((await ignored.dispatch()).work_chat_id, 'oc_new1');
  assert.equal(ignored.joins.length, 0);
});

test('管家已经在群里但档案没记：直接用源群，不拉也不通知', async () => {
  const w = await world({ todos: [B], chats: botOnly({ bots: ['cli_deploy', 'cli_butler'] }) });
  assert.deepEqual(pick(await w.dispatch(), 'work_chat_id', 'joined'), [SRC, undefined]);
  assert.deepEqual([w.joins.length, w.tables.chats.rows[0].butler_in_chat, await joinedList(w)], [0, true, []]);
});

test('已有有效影子群在办的不搬；同群新派的走源群；直接派的和 --to 不拉', async () => {
  const w = await world({
    todos: [{ ...B, work_chat_id: 'oc_s' }, { id: 'B-3333' }, { ...DIRECT, id: 'B-4444' }, { id: 'B-6666' }],
    shadows: [shadowOf('oc_s')], chats: { ...botOnly(), oc_s: room() },
  });
  assert.equal((await w.dispatch()).work_chat_id, 'oc_s');
  assert.equal((await w.cli(['dispatch', 'B-4444'])).code, 'need_target');
  assert.equal((await w.cli(['dispatch', 'B-6666', '--to', 'oc_s'])).work_chat_id, 'oc_s');
  assert.equal(w.joins.length, 0);
  assert.deepEqual(pick(await w.cli(['dispatch', 'B-3333']), 'work_chat_id', 'joined'), [SRC, true]);
});

test('拉群失败：改用影子群并说明原因，每天最多一次；接口报错但其实进去了的照常', async () => {
  const auth = await world({ todos: [B, { id: 'B-3333' }], chats: botOnly(), join: () => new ButlerError('auth_required', '没有授权') });
  assert.equal((await auth.dispatch()).work_chat_id, 'oc_new1');
  const [error] = (await auth.cli(['report', 'list'])).errors.filter((e) => e.key === 'join_auth');
  assert.match(error.message, /部署群|支付重构/);
  assert.match(error.message, /im:chat.members:write_only/);
  await auth.cli(['report', 'done', '--errors', 'join_auth']);
  assert.equal((await auth.cli(['dispatch', 'B-3333'])).work_chat_id, 'oc_new1');
  assert.deepEqual([auth.joins.length, await errorKeys(auth)], [2, []]);

  for (const join of [() => new ButlerError('lark_error', '只有群主能加'), () => ({ invalid_id_list: ['cli_butler'] }), () => ({ not_existed_id_list: ['cli_butler'] })]) {
    const w = await world({ todos: [B], chats: botOnly(), join });
    assert.equal((await w.dispatch()).work_chat_id, 'oc_new1');
    assert.deepEqual([await errorKeys(w), await joinedList(w), w.tables.chats.rows[0].butler_in_chat], [[`${SRC}:join_failed`], [], false]);
  }

  const odd = await world({ todos: [B], chats: botOnly(), join: (chat) => { chat.bots.push('cli_butler'); return new ButlerError('lark_error', '超时'); } });
  assert.deepEqual(pick(await odd.dispatch(), 'work_chat_id', 'joined'), [SRC, true]);
  assert.deepEqual(await errorKeys(odd), []);
});

test('要审批：只申请一次；通过后下次派活直接用源群并告诉我', async () => {
  const w = await world({ todos: [B, { id: 'B-3333' }, { id: 'B-4444' }], chats: botOnly(), join: () => ({ pending_approval_id_list: ['cli_butler'] }) });
  assert.equal((await w.dispatch()).work_chat_id, 'oc_new1');
  assert.equal((await w.cli(['dispatch', 'B-3333'])).work_chat_id, 'oc_new1');
  assert.deepEqual([w.joins.length, await errorKeys(w), await joinedList(w)], [1, [`${SRC}:join_pending`], []]);
  w.all[SRC].bots.push('cli_butler');
  assert.deepEqual(pick(await w.cli(['dispatch', 'B-4444']), 'work_chat_id', 'joined'), [SRC, true]);
  assert.deepEqual((await joinedList(w)).length, 1);
});

test('拉完群就崩溃：重跑不再拉，仍会告诉我；同时派两件只拉一次', async () => {
  const w = await world({ todos: [B], chats: botOnly({ bots: ['cli_deploy', 'cli_butler'] }) });
  writeFileSync(join(w.env.BUTLER_HOME, 'state.json'), JSON.stringify({ joins: { [SRC]: { status: 'unsure', at: 1, reported: false } } }));
  assert.equal((await w.dispatch()).joined, true);
  assert.deepEqual([w.joins.length, (await joinedList(w)).length], [0, 1]);

  const both = await world({ todos: [B, { id: 'B-3333' }], chats: botOnly() });
  const { buildContext } = await import('../lib/cli.js');
  const { dispatch } = await import('../lib/dispatch.js');
  // 每次调用飞书都让出一会儿，两边才会真的交错
  const lark = { user: async (args) => { await new Promise((r) => { setTimeout(r, 10); }); return both.lark.user(args); }, bot: both.lark.bot };
  const out = await Promise.all(['B-2222', 'B-3333'].map((id) => dispatch(buildContext('dispatch', both.env, { lark, tables: both.tables, now: () => NOW }), id, {})));
  assert.deepEqual([out.map((o) => o.work_chat_id), out.filter((o) => o.joined).length, both.joins.length, both.groups.length], [[SRC, SRC], 1, 1, 0]);
});

test('我把管家移出去：改用影子群，以后不再拉；我自己加回来就恢复', async () => {
  const w = await world({
    todos: [B, { id: 'B-3333' }, { id: 'B-4444' }], chats: botOnly(),
    reply: (req) => (w?.all[req.body.target.chatId]?.bots.includes('cli_butler') ? [200, { ok: true, triggerId: 't', action: 'queued' }] : NOT_IN_CHAT),
  });
  await w.dispatch();
  w.all[SRC].bots = ['cli_deploy'];
  // 档案还写着管家在，触发才发现不在
  assert.equal((await w.cli(['dispatch', 'B-3333'])).work_chat_id, 'oc_new1');
  assert.deepEqual([w.tables.chats.rows[0].butler_in_chat, w.state().joins[SRC].status, await joinedList(w)], [false, 'left', []]);
  assert.equal((await w.cli(['dispatch', 'B-4444'])).work_chat_id, 'oc_new1');
  assert.equal(w.joins.length, 1);
  w.all[SRC].bots.push('cli_butler');
  w.tables.todos.rows.push({ ...w.todo('B-4444'), record_id: 'rec_new', id: 'B-6666', status: '待派发', work_chat_id: null, dispatch_count: 0 });
  assert.equal((await w.cli(['dispatch', 'B-6666'])).work_chat_id, SRC);
  assert.equal(w.joins.length, 1);
});

test('刚进群就触发返回不在群：隔一会儿再试一次；仍不行走影子群，不当成被移出', async () => {
  const ok = [200, { ok: true, triggerId: 't', action: 'queued' }];
  const w = await world({ todos: [B], chats: botOnly(), reply: (_, n) => (n === 1 ? NOT_IN_CHAT : ok) });
  assert.deepEqual(pick(await w.dispatch(), 'work_chat_id', 'joined'), [SRC, true]);
  assert.deepEqual([w.requests.length, w.todo().dispatch_count], [2, 1]);

  const never = await world({ todos: [B], chats: botOnly(), reply: ({ body }) => (body.target.chatId === SRC ? NOT_IN_CHAT : ok) });
  assert.deepEqual(pick(await never.dispatch(), 'work_chat_id', 'joined', 'shadow_created'), ['oc_new1', undefined, true]);
  assert.deepEqual([never.requests.length, never.joins.length, never.state().joins[SRC].status, never.tables.chats.rows[0].butler_in_chat], [3, 1, 'joined', true]);
  assert.equal((await joinedList(never)).length, 1);
});

test('办事群的种类：影子群、只有 Bot 的群、源群；后来有真人就变回源群，查不出来按源群', async () => {
  const bots = { bots: ['cli_deploy', 'cli_butler'] };
  const w = await world({
    todos: [{ ...B, status: '进行中', work_chat_id: SRC }, { id: 'B-3333', status: '进行中', work_chat_id: 'oc_s' }, { id: 'B-4444' }],
    shadows: [shadowOf('oc_s')], chats: { ...botOnly(bots), oc_s: room() },
  });
  const type = async (id, chat) => (await w.cli(['todo', 'show', id], chat)).work_chat_type;
  assert.deepEqual([await type('B-2222', SRC), await type('B-3333', 'oc_s'), await type('B-4444', SRC)], ['只有 Bot 的群', '影子群', null]);
  assert.deepEqual(await w.cli(['chat', 'type'], SRC), { chat_id: SRC, type: '只有 Bot 的群' });
  assert.deepEqual(await w.cli(['chat', 'type'], 'oc_s'), { chat_id: 'oc_s', type: '影子群' });
  assert.equal((await w.cli(['chat', 'type'], 'oc_p2p')).code, 'invalid_args');
  w.all[SRC].users.push('ou_li');
  assert.deepEqual([await type('B-2222', SRC), (await w.cli(['chat', 'type'], SRC)).type], ['源群', '源群']);
  w.all[SRC].fail = true;
  assert.equal(await type('B-2222', SRC), '源群');
});
