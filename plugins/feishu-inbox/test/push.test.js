import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyMembers, isQuietTime, checkTodo, checkGroup, checkTiming, summarizeHistory,
  normalizePushText, composePushText, historySince, PUSH_MARKER, PUSH_FOOTER,
} from '../lib/push.js';
import { mergeSettings } from '../lib/config.js';
import { validateTodo, todoValues } from '../lib/todo.js';
import { fakeLark, flag, tempEnv, runCli, recordPage, rawMessage } from './helpers.js';

const settings = mergeSettings();
const at = (s) => Date.parse(`${s}+08:00`);
const TUE_10 = at('2026-12-08T10:00:00');
const SELF = { app_id: 'cli_self', open_id: 'ou_self' };

const membersData = ({ users = [{ member_id: 'ou_me', name: '我' }], bots = [], truncations = [] } = {}) => ({
  users,
  bots: [{ app_id: 'cli_self', member_id: 'ou_self', name: '巡检' }, ...bots],
  truncations,
  has_more: false,
});
const BETA = { app_id: 'cli_beta', member_id: 'ou_beta', name: 'Beta' };
const botGroup = () => classifyMembers(membersData({ bots: [BETA] }), SELF);

const pushMsg = (id, ct) => rawMessage(id, ct, {
  sender: { id: 'cli_self', sender_type: 'app' },
  body: { content: JSON.stringify({ text: `@_user_1 ${PUSH_MARKER}\n继续` }) },
});
const humanMsg = (id, ct) => rawMessage(id, ct);
const history = (itemsDesc, complete = true) => ({ ...summarizeHistory(itemsDesc, 'cli_self'), complete });

test('Bot 群判定：恰好 1 个人且至少 1 个其他 Bot', () => {
  const g = botGroup();
  assert.equal(g.is_bot_group, true);
  assert.equal(g.self_bot_in_group, true);
  assert.equal(g.human_count, 1);
  assert.equal(g.bot_count, 2);
  assert.deepEqual(g.bots, [{ app_id: 'cli_beta', open_id: 'ou_beta', name: 'Beta' }]);

  assert.equal(classifyMembers(membersData({ users: [{ member_id: 'ou_me' }, { member_id: 'ou_b' }], bots: [BETA] }), SELF).is_bot_group, false);
  assert.equal(classifyMembers(membersData(), SELF).is_bot_group, false, '只有巡检机器人不算');
  const truncated = classifyMembers(membersData({ bots: [BETA], truncations: [{ member_type: 'user' }] }), SELF);
  assert.equal(truncated.is_bot_group, false);
  assert.equal(truncated.truncated, true);
  const noSelf = classifyMembers({ users: [{ member_id: 'ou_me' }], bots: [BETA] }, SELF);
  assert.equal(noSelf.self_bot_in_group, false);
  assert.equal(noSelf.is_bot_group, true);
});

test('只推进执行方为 Bot、待处理、没推进过的待办', () => {
  const ok = { executor: 'Bot', status: '待处理', push_status: null };
  assert.equal(checkTodo(ok).allowed, true);
  assert.equal(checkTodo({ ...ok, push_status: '已跳过' }).allowed, true, '跳过的可以重试');
  assert.equal(checkTodo({ ...ok, executor: '人' }).code, 'executor_not_bot');
  assert.equal(checkTodo({ ...ok, executor: null }).code, 'executor_not_bot');
  assert.equal(checkTodo({ ...ok, status: '进行中' }).code, 'status_not_pending');
  assert.equal(checkTodo({ ...ok, push_status: '已推进' }).code, 'already_pushed');
});

test('群和目标：巡检Bot不在群、不是 Bot 群、推自己、目标不是本群 Bot', () => {
  assert.equal(checkGroup(botGroup(), 'cli_beta').allowed, true);
  assert.equal(checkGroup(botGroup(), 'ou_beta').allowed, true, 'open_id 也认');
  assert.equal(checkGroup(botGroup(), 'cli_self').code, 'target_is_self');
  assert.equal(checkGroup(botGroup(), 'ou_self').code, 'target_is_self');
  assert.equal(checkGroup(botGroup(), 'cli_other').code, 'target_not_in_group');
  assert.equal(checkGroup(botGroup(), 'ou_me').code, 'target_not_in_group', '人不能当目标');
  const noSelf = classifyMembers({ users: [{ member_id: 'ou_me' }], bots: [BETA] }, SELF);
  const r = checkGroup(noSelf, 'cli_beta');
  assert.equal(r.code, 'self_not_in_group');
  assert.equal(r.reason, '巡检Bot不在群');
  const twoHumans = classifyMembers(membersData({ users: [{ member_id: 'ou_me' }, { member_id: 'ou_b' }], bots: [BETA] }), SELF);
  assert.equal(checkGroup(twoHumans, 'cli_beta').code, 'not_bot_group');
  const truncated = classifyMembers(membersData({ bots: [BETA], truncations: [{}] }), SELF);
  assert.equal(checkGroup(truncated, 'cli_beta').code, 'members_truncated');
});

test('免打扰：22:00~08:00 与周末', () => {
  assert.equal(isQuietTime(TUE_10, settings), false);
  assert.equal(isQuietTime(at('2026-12-08T22:00:00'), settings), true);
  assert.equal(isQuietTime(at('2026-12-08T07:59:00'), settings), true);
  assert.equal(isQuietTime(at('2026-12-08T08:00:00'), settings), false);
  assert.equal(isQuietTime(at('2026-12-12T10:00:00'), settings), true, '周六');
  assert.equal(isQuietTime(at('2026-12-12T10:00:00'), { ...settings, quiet_weekends: false }), false);
  assert.equal(isQuietTime(at('2026-12-08T13:00:00'), { ...settings, quiet_start_hour: 12, quiet_end_hour: 14 }), true, '不跨零点的时段');
  assert.equal(checkTiming(at('2026-12-08T23:00:00'), settings, history([])).code, 'quiet_hours');
});

test('防循环：最后一条是自己的推进、静默期、每日上限、历史不全', () => {
  assert.equal(checkTiming(TUE_10, settings, history([humanMsg('h', TUE_10 - 1000)])).allowed, true);
  assert.equal(checkTiming(TUE_10, settings, history([])).allowed, true, '没有历史也能推');

  const awaiting = history([pushMsg('p', TUE_10 - 2 * 3600e3), humanMsg('h', TUE_10 - 3 * 3600e3)]);
  assert.equal(checkTiming(TUE_10, settings, awaiting).code, 'awaiting_reply');

  const system = rawMessage('s', TUE_10 - 1000, { msg_type: 'system', sender: { id: '', sender_type: '' } });
  assert.equal(checkTiming(TUE_10, settings, history([system, pushMsg('p', TUE_10 - 3600e3)])).code, 'awaiting_reply', '系统消息不算回应');

  const soon = history([humanMsg('h', TUE_10 - 60e3), pushMsg('p', TUE_10 - 10 * 60e3)]);
  assert.equal(checkTiming(TUE_10, settings, soon).code, 'too_soon');
  assert.equal(checkTiming(TUE_10, { ...settings, push_silence_minutes: 5 }, soon).allowed, true);

  const three = history([
    humanMsg('h', TUE_10 - 60e3), pushMsg('p3', TUE_10 - 40 * 60e3), pushMsg('p2', TUE_10 - 80 * 60e3), pushMsg('p1', TUE_10 - 120 * 60e3),
  ]);
  assert.equal(checkTiming(TUE_10, settings, three).code, 'daily_limit');
  const yesterday = history([humanMsg('h', TUE_10 - 60e3), pushMsg('p1', at('2026-12-07T20:00:00')), pushMsg('p0', at('2026-12-07T19:00:00')), pushMsg('px', at('2026-12-07T18:00:00'))]);
  assert.equal(checkTiming(TUE_10, settings, yesterday).allowed, true, '跨天归零');

  const otherBot = rawMessage('o', TUE_10 - 3600e3, { sender: { id: 'cli_beta', sender_type: 'app' }, body: { content: JSON.stringify({ text: `${PUSH_MARKER} 别人的` }) } });
  assert.equal(checkTiming(TUE_10, settings, history([otherBot])).allowed, true, '别的 Bot 带标记不算我的推进');

  assert.equal(checkTiming(TUE_10, settings, history([humanMsg('h', TUE_10 - 1000)], false)).code, 'history_truncated');
});

test('历史起点取当天 00:00 与静默期起点中更早的', () => {
  assert.equal(historySince(TUE_10, settings), at('2026-12-08T00:00:00'));
  const early = at('2026-12-08T00:10:00');
  assert.equal(historySince(early, settings), early - 30 * 60e3);
});

test('正文：加 @、标记和结尾提示；拒绝自带 @、空和超长', () => {
  const body = normalizePushText(`${PUSH_MARKER} 请继续联调\n${PUSH_FOOTER}`);
  assert.equal(body, '请继续联调');
  assert.equal(composePushText({ open_id: 'ou_beta', name: 'Be<ta>' }, body),
    `<at user_id="ou_beta">Beta</at> ${PUSH_MARKER}\n请继续联调\n${PUSH_FOOTER}`);
  assert.throws(() => normalizePushText('<at user_id="ou_x">x</at> 继续'), { code: 'invalid_args' });
  assert.throws(() => normalizePushText('  '), { code: 'invalid_args' });
  assert.throws(() => normalizePushText('长'.repeat(1001)), { code: 'invalid_args' });
});

test('todo add 写入执行方和判定理由，非法值报错', () => {
  const todo = validateTodo({ chat_id: 'oc_1', message_id: 'om_1', title: '跑回归', owner_basis: '等我决策', executor: 'bot', executor_reason: 'Bot 能完成' });
  assert.equal(todo.executor, 'Bot');
  const values = todoValues(todo, { chatName: '群', now: 1 });
  assert.deepEqual(values.executor, ['Bot']);
  assert.equal(values.executor_reason, 'Bot 能完成');
  assert.equal(todoValues(validateTodo({ chat_id: 'oc_1', message_id: 'om_1', title: 't', owner_basis: '@我请求' }), { now: 1 }).executor, undefined);
  assert.throws(() => validateTodo({ chat_id: 'oc_1', message_id: 'om_1', title: 't', owner_basis: '@我请求', executor: '机器' }), { code: 'invalid_args' });
});

// ---- 命令 ----

const todoRow = (cells = {}) => recordPage([{
  record_id: 'recTodo',
  cells: {
    fld_todos_todo_id: 'tid1',
    fld_todos_title: '跑回归',
    fld_todos_chat: [{ id: 'oc_1', name: '群' }],
    fld_todos_status: ['待处理'],
    fld_todos_executor: ['Bot'],
    ...cells,
  },
}]);

/** 假的用户身份 runner：待办表、群组档案、成员、消息。 */
function userLark({ todo = todoRow(), members = membersData({ bots: [BETA] }), messages = [] } = {}) {
  return fakeLark((args) => {
    if (args[1] === '+record-list') return flag(args, '--table-id') === 'tbl_todos' ? todo : recordPage([{ record_id: 'recChat', cells: { fld_chats_chat_id: 'oc_1', fld_chats_follow: true } }]);
    if (args[1] === '+record-upsert') return { record: {} };
    if (args[1] === '+chat-members-list') return members;
    if (args[0] === 'api') return { items: messages, has_more: false };
    throw new Error(`unexpected ${args.join(' ')}`);
  });
}
function botLark() {
  return fakeLark((args) => {
    if (args[0] === 'api') return { app_name: '巡检', open_id: 'ou_self' };
    if (args[1] === '+messages-send') return { message_id: 'om_sent' };
    throw new Error(`unexpected ${args.join(' ')}`);
  });
}
const deps = (user, bot, now = TUE_10) => ({ run: user.run, botRun: bot.run, whoami: async () => ({ appId: 'cli_self' }), now: () => now });
const pushArgs = (...extra) => ['push', '--chat', 'oc_1', '--todo-id', 'tid1', '--bot', 'cli_beta', '--text', '请继续联调', ...extra];

test('members 输出 Bot 群判定并回写群组档案', async () => {
  const user = userLark();
  const { out } = await runCli(['members', 'oc_1'], tempEnv(), deps(user, botLark()));
  assert.equal(out.data.is_bot_group, true);
  assert.equal(out.data.self_bot_in_group, true);
  assert.deepEqual(out.data.bots, [{ app_id: 'cli_beta', open_id: 'ou_beta', name: 'Beta' }]);
  assert.equal(out.data.written, true);
  const upsert = user.calls.find((c) => c[1] === '+record-upsert');
  assert.equal(flag(upsert, '--record-id'), 'recChat');
  assert.deepEqual(JSON.parse(flag(upsert, '--json')), { fld_chats_human_count: 1, fld_chats_bot_count: 2, fld_chats_bot_group: true });
});

test('push 默认预演：不发送、不写表', async () => {
  const user = userLark({ messages: [humanMsg('h', TUE_10 - 3600e3)] });
  const bot = botLark();
  const { out } = await runCli(pushArgs(), tempEnv(), deps(user, bot));
  assert.equal(out.ok, true);
  assert.equal(out.data.result, 'dry_run');
  assert.equal(out.data.allowed, true);
  assert.equal(out.data.text, `<at user_id="ou_beta">Beta</at> ${PUSH_MARKER}\n请继续联调\n${PUSH_FOOTER}`);
  assert.equal(bot.calls.some((c) => c[1] === '+messages-send'), false);
  assert.equal(user.calls.some((c) => c[1] === '+record-upsert'), false);
});

test('push --send 发送并回写已推进', async () => {
  const user = userLark({ messages: [humanMsg('h', TUE_10 - 3600e3)] });
  const bot = botLark();
  const { out } = await runCli(pushArgs('--send'), tempEnv(), deps(user, bot));
  assert.equal(out.data.result, 'pushed');
  assert.equal(out.data.message_id, 'om_sent');
  const send = bot.calls.find((c) => c[1] === '+messages-send');
  assert.equal(flag(send, '--chat-id'), 'oc_1');
  assert.equal(flag(send, '--idempotency-key'), 'tid1');
  assert.ok(flag(send, '--text').startsWith('<at user_id="ou_beta">Beta</at> 【巡检推进】'));
  const cells = JSON.parse(flag(user.calls.find((c) => c[1] === '+record-upsert'), '--json'));
  assert.deepEqual(cells, {
    fld_todos_push_status: ['已推进'],
    fld_todos_push_target: 'Beta（cli_beta）',
    fld_todos_pushed_at: TUE_10,
    fld_todos_push_note: 'message_id=om_sent',
  });
});

test('push --send 被规则拦下时不发送，写已跳过和原因', async () => {
  const user = userLark({ messages: [pushMsg('p', TUE_10 - 3600e3)] });
  const bot = botLark();
  const { out } = await runCli(pushArgs('--send'), tempEnv(), deps(user, bot));
  assert.equal(out.data.result, 'skipped');
  assert.equal(out.data.code, 'awaiting_reply');
  assert.equal(bot.calls.some((c) => c[1] === '+messages-send'), false);
  const cells = JSON.parse(flag(user.calls.find((c) => c[1] === '+record-upsert'), '--json'));
  assert.deepEqual(cells.fld_todos_push_status, ['已跳过']);
  assert.match(cells.fld_todos_push_note, /^awaiting_reply：/);
});

test('push：人做的待办不读群也不发送；已推进的不改写', async () => {
  const human = userLark({ todo: todoRow({ fld_todos_executor: ['人'] }) });
  const bot = botLark();
  const r1 = await runCli(pushArgs('--send'), tempEnv(), deps(human, bot));
  assert.equal(r1.out.data.code, 'executor_not_bot');
  assert.equal(human.calls.some((c) => c[1] === '+chat-members-list'), false);
  assert.equal(bot.calls.length, 0);

  const done = userLark({ todo: todoRow({ fld_todos_push_status: ['已推进'] }) });
  const r2 = await runCli(pushArgs('--send'), tempEnv(), deps(done, botLark()));
  assert.equal(r2.out.data.code, 'already_pushed');
  assert.equal(done.calls.some((c) => c[1] === '+record-upsert'), false);
});

test('push：巡检Bot不在群时跳过；待办不属于该群时报错；找不到待办报 not_found', async () => {
  const user = userLark({ members: { users: [{ member_id: 'ou_me' }], bots: [BETA] } });
  const { out } = await runCli(pushArgs('--send'), tempEnv(), deps(user, botLark()));
  assert.equal(out.data.code, 'self_not_in_group');
  assert.equal(out.data.reason, '巡检Bot不在群');

  const other = await runCli(['push', '--chat', 'oc_2', '--todo-id', 'tid1', '--bot', 'cli_beta', '--text', 'x'], tempEnv(), deps(userLark(), botLark()));
  assert.equal(other.out.error.code, 'invalid_args');

  const missing = await runCli(pushArgs(), tempEnv(), deps(userLark({ todo: recordPage([]) }), botLark()));
  assert.equal(missing.out.error.code, 'not_found');
});

test('push：免打扰时段不发送', async () => {
  const user = userLark();
  const bot = botLark();
  const { out } = await runCli(pushArgs('--send'), tempEnv(), deps(user, bot, at('2026-12-12T10:00:00')));
  assert.equal(out.data.code, 'quiet_hours');
  assert.equal(bot.calls.some((c) => c[1] === '+messages-send'), false);
});

test('push：历史翻页超过上限视为读不全，不推进', async () => {
  const user = fakeLark((args) => {
    if (args[1] === '+record-list') return flag(args, '--table-id') === 'tbl_todos' ? todoRow() : recordPage([]);
    if (args[1] === '+chat-members-list') return membersData({ bots: [BETA] });
    if (args[0] === 'api') return { items: [humanMsg('h', TUE_10 - 1000)], has_more: true, page_token: 'next' };
    return { record: {} };
  });
  const { out } = await runCli(pushArgs(), tempEnv(), deps(user, botLark()));
  assert.equal(out.data.code, 'history_truncated');
});

test('todo list --pushable 只列执行方 Bot、待处理、没推进过的，按创建时间正序', async () => {
  const row = (id, cells) => ({ record_id: id, cells: { fld_todos_todo_id: id, fld_todos_status: ['待处理'], fld_todos_executor: ['Bot'], fld_todos_chat: [{ id: 'oc_1' }], ...cells } });
  const lark = fakeLark(() => recordPage([
    row('r2', { fld_todos_created_at: 2 }),
    row('r1', { fld_todos_created_at: 1, fld_todos_push_status: ['已跳过'] }),
    row('rHuman', { fld_todos_executor: ['人'] }),
    row('rDone', { fld_todos_status: ['已完成'] }),
    row('rPushed', { fld_todos_push_status: ['已推进'] }),
    row('rOther', { fld_todos_chat: [{ id: 'oc_2' }] }),
  ]));
  const { out } = await runCli(['todo', 'list', '--pushable', '--chat-id', 'oc_1'], tempEnv(), { run: lark.run });
  assert.deepEqual(out.data.todos.map((t) => t.todo_id), ['r1', 'r2']);
  const all = await runCli(['todo', 'list', '--pushable'], tempEnv(), { run: lark.run });
  assert.equal(all.out.data.count, 3);
});
