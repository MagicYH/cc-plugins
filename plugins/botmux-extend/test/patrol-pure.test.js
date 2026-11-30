// 巡检纯函数：免打扰、推进规则、提醒去重、问目标、写表约定、聊天记录统计、身份、配置。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDnd, checkPush, checkEscalate, shouldAskGoal, boardTaskOf, limitChats } from '../lib/patrol/rules.js';
import { summarizeHistory, startOfDayUtc8, parseOwnMessage } from '../lib/patrol/history.js';
import { planUpdate, attentionLine } from '../lib/patrol/table.js';
import { identityProblem } from '../lib/patrol/identity.js';
import { mergeSettings, checkPatrolConfig, loadPatrolTemplate, DEFAULT_SETTINGS } from '../lib/patrol/config.js';
import { matchFields, parseBaseToken } from '../lib/patrol/provision.js';
import { patrolProfile } from '../lib/patrol/runner.js';
import { parsePatrolArgs } from '../lib/patrol/args.js';
import { NOW, MIN, HOUR, DAY, row } from './patrol-helpers.js';

const at = (y, mo, d, h, mi = 0) => Date.UTC(y, mo - 1, d, h - 8, mi); // 东八区时间 → 毫秒
const settings = mergeSettings({ dnd: { hours: '', weekends: false } });
const msg = (create_time, type, extra = {}) => ({ create_time, sender: { type, id: extra.id ?? null }, text: extra.text ?? 'x', mention_ids: extra.mention_ids ?? [] });
const bots = [{ app_id: 'cli_beta', open_id: 'ou_beta', name: 'Beta' }];

// ---- 免打扰 ----
test('免打扰：跨零点的时段、周末、空时段', () => {
  const dnd = { hours: '22:00-08:00', weekends: true };
  assert.equal(isDnd(at(2026, 11, 30, 23), dnd), true);
  assert.equal(isDnd(at(2026, 11, 30, 7, 59), dnd), true);
  assert.equal(isDnd(at(2026, 11, 30, 8), dnd), false);
  assert.equal(isDnd(at(2026, 11, 30, 21, 59), dnd), false);
  assert.equal(isDnd(at(2026, 11, 29, 12), dnd), true, '周日');
  assert.equal(isDnd(at(2026, 11, 28, 12), { hours: '', weekends: false }), false);
  assert.equal(isDnd(at(2026, 11, 30, 13), { hours: '12:00-14:00', weekends: false }), true);
});

// ---- 聊天记录统计 ----
test('统计：认出推进和提醒，当天次数按东八区自然日，跨天归零', () => {
  const yesterday = startOfDayUtc8(NOW) - HOUR;
  const h = summarizeHistory([
    msg(yesterday, 'self', { text: '@Beta 【巡检推进】\n目标', mention_ids: ['ou_beta'] }),
    msg(NOW - 5 * HOUR, 'bot', { id: 'cli_beta' }),
    msg(NOW - 4 * HOUR, 'self', { text: '@Beta 【巡检推进】\n目标', mention_ids: ['ou_beta'] }),
    msg(NOW - 3 * HOUR, 'self', { text: '@老板 【需要决策】选型 #选型-消息队列\n背景' }),
  ], { nowMs: NOW, bots });
  assert.equal(h.today_count, 1);
  assert.deepEqual(h.escalations.map((e) => [e.kind, e.key]), [['decision', '选型-消息队列']]);
  assert.deepEqual(h.awaiting_reply, { app_id: 'cli_beta', name: 'Beta', at: NOW - 4 * HOUR });
  assert.equal(h.activity_since_push, false);
});

test('统计：对象回应过就不算等待，系统消息不算有人说话', () => {
  const h = summarizeHistory([
    msg(NOW - 4 * HOUR, 'self', { text: '@Beta 【巡检推进】', mention_ids: ['ou_beta'] }),
    msg(NOW - 3 * HOUR, 'system'),
    msg(NOW - 2 * HOUR, 'bot', { id: 'cli_beta' }),
  ], { nowMs: NOW, bots });
  assert.equal(h.awaiting_reply, null);
  assert.equal(h.activity_since_push, true);
  assert.equal(h.last_other_at, NOW - 2 * HOUR);
});

test('统计：只认助理自己发的标记消息', () => {
  assert.equal(parseOwnMessage(msg(1, 'self', { text: '普通消息' })), null);
  const h = summarizeHistory([msg(NOW - HOUR, 'user', { text: '@Beta 【巡检推进】' })], { nowMs: NOW, bots });
  assert.equal(h.today_count, 0);
});

// ---- 推进规则 ----
const okHistory = { today_count: 0, last_push: null, awaiting_reply: null, activity_since_push: true, last_other_at: NOW - 3 * HOUR, escalations: [] };
const push = (over = {}) => checkPush({
  target: bots[0], targetAppId: 'cli_beta', selfAppId: 'cli_self', attention: false,
  history: okHistory, settings, nowMs: NOW, ...over,
});

test('推进规则：全部通过返回 null', () => assert.equal(push(), null));

test('推进规则：逐条拦截', () => {
  assert.equal(push({ targetAppId: 'cli_self' }).code, 'invalid_target');
  assert.equal(push({ target: null, targetAppId: 'cli_x' }).code, 'bot_unresolved');
  assert.equal(push({ attention: true }).code, 'needs_attention');
  assert.equal(push({ history: { ...okHistory, last_push: { at: 1 }, awaiting_reply: { app_id: 'cli_beta', name: 'Beta', at: 1 } } }).code, 'push_awaiting_reply');
  assert.equal(push({ history: { ...okHistory, last_push: { at: 1 }, activity_since_push: false } }).code, 'push_no_new_activity');
  assert.equal(push({ history: { ...okHistory, last_other_at: NOW - 119 * MIN } }).code, 'push_too_soon');
  assert.equal(push({ history: { ...okHistory, last_other_at: NOW - 121 * MIN } }), null);
  assert.equal(push({ history: { ...okHistory, today_count: 2 } }).code, 'push_limit_reached');
  assert.equal(push({ settings: mergeSettings({ dnd: { hours: '00:00-23:59', weekends: false } }) }).code, 'dnd_deferred');
});

test('推进规则：静默时长设成 0 时不拦', () => {
  assert.equal(push({ settings: mergeSettings({ quiet_minutes: 0, dnd: { hours: '' , weekends: false } }), history: { ...okHistory, last_other_at: NOW } }), null);
});

// ---- 提醒去重 ----
test('提醒：7 天内同一标识只发一次，超过 7 天再发', () => {
  const h = (atMs) => ({ ...okHistory, escalations: [{ kind: 'decision', key: 'k', at: atMs }] });
  assert.equal(checkEscalate({ key: 'k', history: h(NOW - 6 * DAY), settings, nowMs: NOW }).code, 'already_escalated');
  assert.equal(checkEscalate({ key: 'k', history: h(NOW - 8 * DAY), settings, nowMs: NOW }), null);
  assert.equal(checkEscalate({ key: 'other', history: h(NOW - DAY), settings, nowMs: NOW }), null);
});

test('问目标：目标为空、满 3 天、没问过', () => {
  const base = { goal: '', earliestAt: NOW - 4 * DAY, history: okHistory, settings, nowMs: NOW };
  assert.equal(shouldAskGoal(base), true);
  assert.equal(shouldAskGoal({ ...base, goal: '有目标' }), false);
  assert.equal(shouldAskGoal({ ...base, earliestAt: NOW - 2 * DAY }), false);
  assert.equal(shouldAskGoal({ ...base, history: { ...okHistory, escalations: [{ kind: 'ask_goal', key: '明确目标', at: NOW - DAY }] } }), false);
});

test('关联任务和数量截断', () => {
  assert.equal(boardTaskOf('muxboard task=recAbc123 upper=oc_x'), 'recAbc123');
  assert.equal(boardTaskOf(''), '');
  const { selected, overflow } = limitChats([{ chat_id: 'a', last_msg_at: 1 }, { chat_id: 'b', last_msg_at: 3 }, { chat_id: 'c', last_msg_at: null }], 2);
  assert.deepEqual(selected.map((c) => c.chat_id), ['b', 'a']);
  assert.deepEqual(overflow.map((c) => c.chat_id), ['c']);
  const prio = limitChats([{ chat_id: 'old', last_msg_at: 9, has_new: false }, { chat_id: 'new', last_msg_at: 1, has_new: true }], 1);
  assert.deepEqual(prio.selected.map((c) => c.chat_id), ['new']);
});

// ---- 写表约定 ----
test('写表：目标只在为空时写', () => {
  assert.deepEqual(planUpdate(row({ goal: '' }), { goal: '新目标', title: '新标题' }), { goal: '新目标', title: '新标题' });
  assert.throws(() => planUpdate(row({ goal: '旧' }), { goal: '新' }), { code: 'goal_already_set' });
  assert.deepEqual(planUpdate(row({ goal: '旧' }), { goal: '旧' }), {});
});

test('写表：时间只往前走，空游标不更新', () => {
  assert.deepEqual(planUpdate(row({ cursor_at: 100 }), { cursor: 200 }), { cursor_at: 200 });
  assert.deepEqual(planUpdate(row({ cursor_at: 100 }), { cursor: 100 }), {});
  assert.deepEqual(planUpdate(row({ cursor_at: 100 }), { cursor: undefined }), {});
  assert.throws(() => planUpdate(row({ cursor_at: 100 }), { cursor: 50 }), { code: 'invalid_args' });
});

test('写表：需人工关注只勾选不取消，勾选期间保留原因行', () => {
  assert.throws(() => planUpdate(row(), { attention: false }), { code: 'invalid_args' });
  assert.deepEqual(planUpdate(row(), { attention: true, reason: '推进无回应', progress: '现状：阻塞' }), {
    attention: true, progress: '现状：阻塞\n【需人工关注】推进无回应',
  });
  const marked = row({ attention: true, progress: '旧进展\n【需人工关注】助理不在群里' });
  assert.deepEqual(planUpdate(marked, { progress: '新进展' }), { progress: '新进展\n【需人工关注】助理不在群里' });
  assert.equal(attentionLine('a\n【需人工关注】x'), '【需人工关注】x');
});

// ---- 身份 ----
test('身份：botmux 内要求会话 bot 就是助理；whoami 不一致时报错', () => {
  assert.equal(identityProblem({ assistantAppId: 'cli_a', sessionAppId: 'cli_a', managed: true, actualAppId: 'cli_a' }), null);
  assert.match(identityProblem({ assistantAppId: 'cli_a', sessionAppId: 'cli_b', managed: true, actualAppId: 'cli_b' }), /不是助理 bot/);
  assert.equal(identityProblem({ assistantAppId: 'cli_a', sessionAppId: 'cli_b', managed: false, actualAppId: 'cli_a' }), null);
  assert.match(identityProblem({ assistantAppId: 'cli_a', managed: false, actualAppId: 'cli_env' }), /LARKSUITE_CLI_APP_ID/);
});

test('身份：botmux 托管入口不加 --profile，其余用助理 app_id', () => {
  assert.equal(patrolProfile({ BOTMUX_LARK_TOOL_BINDING: '1' }, 'cli_a'), undefined);
  assert.equal(patrolProfile({ BOTMUX_LARK_TOOL_BINDING: '1', MUXBOARD_LARK_BIN: '/x' }, 'cli_a'), 'cli_a');
  assert.equal(patrolProfile({}, 'cli_a'), 'cli_a');
});

// ---- 配置 ----
test('配置：默认值合并，dnd 单独合并', () => {
  const s = mergeSettings({ quiet_minutes: 0, dnd: { weekends: false } });
  assert.equal(s.quiet_minutes, 0);
  assert.equal(s.daily_push_limit, DEFAULT_SETTINGS.daily_push_limit);
  assert.deepEqual(s.dnd, { hours: '22:00-08:00', weekends: false });
});

test('配置：缺字段或缺助理时报 patrol_config_incomplete', () => {
  const template = loadPatrolTemplate();
  const fields = Object.fromEntries(Object.keys(template.fields).map((k) => [k, `fld_${k}`]));
  const ok = { base_token: 'b', table_id: 't', fields, assistant_app_id: 'cli_a' };
  checkPatrolConfig(ok, template, '/p');
  assert.throws(() => checkPatrolConfig({ ...ok, fields: { title: 'f' } }, template, '/p'), { code: 'patrol_config_incomplete' });
  assert.throws(() => checkPatrolConfig({ ...ok, assistant_app_id: '' }, template, '/p'), /assistant_app_id/);
});

test('绑表：按列名对字段，区分缺失和类型冲突', () => {
  const template = loadPatrolTemplate();
  const r = matchFields(template, [
    { id: 'f1', name: '任务标题', type: 'text' },
    { id: 'f2', name: '工作群', type: 'text' },
    { id: 'f3', name: '工作目标' },
  ]);
  assert.deepEqual(r.fields, { title: 'f1', goal: 'f3' });
  assert.deepEqual(r.missing, ['progress', 'attention', 'cursor_at']);
  assert.equal(r.conflicts.length, 1);
  assert.equal(parseBaseToken('https://x.feishu.cn/base/BasAbc?table=tbl'), 'BasAbc');
  assert.throws(() => parseBaseToken('not a/url'), { code: 'invalid_args' });
});

test('参数：--attention 作为开关', () => {
  assert.deepEqual(parsePatrolArgs(['update', 'oc_a', '--attention', '--cursor', '5']).flags, { attention: 'true', cursor: '5' });
  assert.deepEqual(parsePatrolArgs(['show', '--attention']).flags, { attention: 'true' });
  assert.deepEqual(parsePatrolArgs(['update', 'oc_a', '--attention', 'false']).flags, { attention: 'false' });
});
