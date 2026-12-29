import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ButlerError } from '../lib/errors.js';
import { parseTime } from '../lib/time.js';
import { fakeLark, fakeMessages, fakeMute, isMuteCall, memoryTables, minuteOf, runCli, sampleConfig, tempEnv } from './helpers.js';

const NOW = parseTime('2026-12-24 12:00');
const message = (id, values = {}) => ({
  message_id: id, chat_id: 'oc_pay', create_time: minuteOf(id), msg_type: 'text', sender: { id: 'ou_li', sender_type: 'user' }, body: { content: JSON.stringify({ text: id }) }, ...values,
});
/** 话题 omt_<根消息> 里的一条回复 */
const reply = (id, root, values) => message(id, { thread_id: `omt_${root}`, thread_message_position: 1, sender: { id: 'ou_me', sender_type: 'user' }, ...values });
const root = (id, values) => message(id, { thread_id: `omt_${id}`, ...values });
const todo = (id, messages, values = {}) => ({ id, title: id, status: '待派发', chat_id: 'oc_pay', message_ids: messages, ...values });
const mine = (id, messages, values = {}) => todo(id, messages, { status: '待处理', kind: '待回复', ...values });

/** fail：消息 ID、话题 ID 或群 ID → 错误 */
function world({ seed, messages = [], muted, left, external = [], fail = {}, settings = {} }) {
  const env = tempEnv(sampleConfig({ settings }));
  const tables = memoryTables(seed);
  const lark = fakeLark((args) => {
    if (isMuteCall(args)) return fakeMute(args, { muted, left });
    if (args[1] === '+chat-members-list') return { users: [{ member_id: 'ou_me', name: '我' }], bots: [] };
    if (args[1] === 'chats') return fail[args.at(-1)] ?? { name: '支付重构', external: external.includes(args.at(-1)) };
    if (args[2] === '/open-apis/im/v1/messages') {
      const params = JSON.parse(args.at(-1));
      return fail[params.container_id] ?? fakeMessages(messages, params);
    }
    const id = args[2].split('/').at(-1);
    return fail[id] ?? { items: messages.filter((m) => m.message_id === id) };
  });
  const out = join(env.BUTLER_HOME, 'round');
  const w = {
    now: NOW, tables, lark, messages, fail, out,
    run: async (...argv) => {
      const { out: result } = await runCli(['threads', ...argv], env, { lark, tables, now: () => w.now });
      return result.ok ? result.data : result.error;
    },
    /** 读一轮，返回 {data, calls}：calls 是取了哪些消息、读了哪些话题 */
    read: async () => {
      lark.calls.length = 0;
      const data = await w.run('--out', out);
      const calls = lark.calls.filter((c) => c.args[2]?.startsWith('/open-apis/im/v1/messages'))
        .map((c) => (c.args[2].endsWith('/messages') ? JSON.parse(c.args.at(-1)).container_id : c.args[2].split('/').at(-1)));
      return { data, calls };
    },
    file: (chatId = 'oc_pay') => join(out, `${chatId}-threads.json`),
    content: (chatId) => JSON.parse(readFileSync(w.file(chatId), 'utf8')),
    state: () => JSON.parse(readFileSync(join(env.BUTLER_HOME, 'state.json'), 'utf8')).threads,
  };
  return w;
}

test('读话题新回复：B 和 M 共用的只读一次；处理完才推进，之后只给更新的', async () => {
  const w = world({
    seed: {
      todos: [todo('B-2222', 'om_1', { status: '等我处理' }), todo('B-3333', 'om_2'), todo('B-4444', 'om_3', { status: '已完成' }), todo('B-6666', null, { chat_id: null })],
      mine: [mine('M-2222', 'om_1', { from_todo: 'B-2222' })],
    },
    messages: [root('om_1'), reply('om_10', 'om_1'), reply('om_11', 'om_1', { msg_type: 'sticker' }), message('om_2'), root('om_3'), reply('om_12', 'om_3')],
  });
  const first = await w.read();
  assert.deepEqual(first.data, { chats: [{ chat_id: 'oc_pay', chat_name: '支付重构', replies: 2, out: w.file() }], checked: 2, deferred: 0, errors: [] });
  assert.deepEqual(first.calls, ['om_1', 'om_2', 'omt_om_1']);
  assert.ok(w.lark.calls.every((c) => c.as === 'user'));
  const [thread] = w.content().threads;
  assert.deepEqual([thread.source_id, thread.todos, thread.messages.map((m) => m.id)], ['om_1', ['B-2222', 'M-2222'], ['om_10', 'om_11']]);
  assert.deepEqual([thread.messages[0].sender, thread.messages[0].from_me], ['我', true]);
  assert.match(thread.messages[0].link, /thread_position=1$/);

  // 没标记处理完：下一轮原样再给
  assert.equal((await w.read()).data.chats[0].replies, 2);
  assert.deepEqual(await w.run('--done', w.file()), { chat_id: 'oc_pay', threads: 1 });
  const seen = await w.read();
  assert.deepEqual([seen.data.chats, [...seen.calls].sort()], [[], ['om_2', 'omt_om_1']]);

  w.messages.push(reply('om_20', 'om_1'), reply('om_720', 'om_1'));
  const later = await w.read();
  // om_720 是刚刚发的，留给下一轮
  assert.deepEqual(w.content().threads[0].messages.map((m) => m.id), ['om_20']);
  assert.equal(later.data.chats[0].replies, 1);
  const old = JSON.parse(readFileSync(w.file(), 'utf8'));
  await w.run('--done', w.file());
  old.threads[0].seen_ms = 1;
  writeFileSync(w.file(), JSON.stringify(old));
  await w.run('--done', w.file());
  assert.equal(w.state().om_1.seen_ms, Number(minuteOf('om_20')));
  w.now += 60_000;
  await w.read();
  assert.deepEqual(w.content().threads[0].messages.map((m) => m.id), ['om_720']);
});

test('只有表情、系统消息、管家自己回复的话题不交给模型，直接算看过；长话题翻页，最多留最新 100 条', async () => {
  const replies = Array.from({ length: 130 }, (_, i) => reply(`om_${i + 10}`, 'om_2'));
  const w = world({ seed: { mine: [mine('M-2222', 'om_1'), mine('M-3333', 'om_2'), mine('M-4444', 'om_3')] }, messages: [root('om_3'), reply('om_8', 'om_3', { sender: { id: 'cli_butler', sender_type: 'app' } }), root('om_1'), reply('om_9', 'om_1', { msg_type: 'sticker' }), root('om_2'), ...replies] });
  await w.read();
  assert.equal(w.state().om_1.seen_ms, Number(minuteOf('om_9')));
  assert.equal(w.state().om_3.seen_ms, Number(minuteOf('om_8')));
  const { threads } = w.content();
  assert.deepEqual([threads.length, threads[0].truncated, threads[0].messages.length, threads[0].messages.at(-1).id], [1, true, 100, 'om_139']);
});

test('免打扰、忽略、我已退出、外部的群不读', async () => {
  const chats = ['oc_muted', 'oc_ignored', 'oc_left', 'oc_ext'];
  const options = {
    seed: { mine: chats.map((id, i) => mine(`M-${i}${i}${i}${i}`, `om_${i + 1}`, { chat_id: id })), chats: [{ chat_id: 'oc_ignored', ignored: true }] },
    messages: chats.flatMap((id, i) => [root(`om_${i + 1}`, { chat_id: id }), reply(`om_${i + 10}`, `om_${i + 1}`, { chat_id: id })]),
    muted: ['oc_muted'], left: ['oc_left'], external: ['oc_ext'],
  };
  const w = world(options);
  const { data, calls } = await w.read();
  assert.deepEqual([data, calls], [{ chats: [], checked: 1, deferred: 0, errors: [] }, ['om_4']]);
  const open = world({ ...options, settings: { include_external: true } });
  assert.deepEqual((await open.read()).data.chats.map((c) => c.chat_id), ['oc_ext']);
});

test('每轮最多看 100 条，最久没看的先看；失败的不会一直占名额', async () => {
  const ids = Array.from({ length: 130 }, (_, i) => `om_${i + 1}`);
  const w = world({ seed: { mine: ids.map((id, i) => mine(`M-${1000 + i}`, id)) }, messages: ids.map((id) => message(id)), fail: { om_1: new Error('timeout') } });
  const first = await w.read();
  assert.deepEqual([first.data.checked, first.data.deferred, first.calls.length], [100, 30, 100]);
  w.now += 1000;
  const { calls } = await w.read();
  assert.deepEqual(calls.slice(0, 30), ids.slice(100));
  assert.equal(calls.length, 100);
});

test('单条失败只记错误，同群同种只记一条；已删除、看不到的话题不算错误；授权失效整个失败', async () => {
  const timeout = new ButlerError('lark_error', 'request timeout');
  const gone = (code) => new ButlerError('lark_error', '没了', { code });
  const w = world({
    seed: { mine: ['om_1', 'om_2', 'om_3', 'om_4', 'om_5'].map((id, i) => mine(`M-${i}${i}${i}${i}`, id)) },
    messages: [root('om_1'), reply('om_10', 'om_1'), root('om_2'), root('om_5')],
    fail: { omt_om_2: timeout, om_3: timeout, om_4: gone(230110), omt_om_5: gone(230073) },
  });
  const { data } = await w.read();
  assert.deepEqual([data.chats.length, data.errors], [1, [{ code: 'lark_error', chat_id: 'oc_pay', message: '读话题失败：request timeout' }]]);
  w.fail.oc_pay = timeout;
  assert.deepEqual((await w.read()).data.chats, []);
  w.fail.om_3 = new ButlerError('auth_required', '过期');
  assert.equal((await w.read()).data.code, 'auth_required');
});

test('没有要看的不建文件；参数和文件不对时报错', async () => {
  const w = world({ seed: {} });
  assert.deepEqual((await w.read()).data, { chats: [], checked: 0, deferred: 0, errors: [] });
  assert.ok(!existsSync(w.out));
  writeFileSync(join(w.out, '..', 'bad.json'), '{"threads": [{}]}');
  for (const args of [[], ['--out', w.out, '--done', 'x'], ['--done', join(w.out, 'none.json')], ['--done', join(w.out, '..', 'bad.json')]]) {
    assert.equal((await w.run(...args)).code, 'invalid_args');
  }
});
