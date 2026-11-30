// 巡检子命令：选群、读消息、写表、推进、提醒、汇总、初始化、身份。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run as begin } from '../lib/commands/patrol/begin.js';
import { run as messages } from '../lib/commands/patrol/messages.js';
import { run as update } from '../lib/commands/patrol/update.js';
import { run as push } from '../lib/commands/patrol/push.js';
import { run as escalate } from '../lib/commands/patrol/escalate.js';
import { run as report } from '../lib/commands/patrol/report.js';
import { run as show } from '../lib/commands/patrol/show.js';
import { run as add } from '../lib/commands/patrol/add.js';
import { run as init } from '../lib/commands/patrol/init.js';
import { loadPatrolTemplate } from '../lib/patrol/config.js';
import { patrolCtx, raw, row, SELF, OWNER, NOW, HOUR, DAY, MIN } from './patrol-helpers.js';

const args = (positionals = [], flags = {}) => ({ positionals, flags });
const pushMsg = (at) => raw({ at, who: 'self', text: '@_user_1 【巡检推进】\n目标', mentions: [{ key: '@_user_1', id: 'ou_beta', name: 'Beta' }] });

// ---- begin ----
test('begin：只处理表内有新消息的群，带上群内 bot 和推进统计', async () => {
  const { ctx } = patrolCtx({
    rows: [row({ cursor_at: NOW - 5 * HOUR })],
    items: [raw({ at: NOW - 6 * HOUR }), raw({ at: NOW - 3 * HOUR, text: '进展如何' })],
  });
  const r = await begin(args(), ctx);
  assert.equal(r.dnd, false);
  assert.equal(r.chats.length, 1);
  const c = r.chats[0];
  assert.equal(c.chat_id, 'oc_a');
  assert.equal(c.last_msg_at, NOW - 3 * HOUR);
  assert.deepEqual(c.bots, [{ app_id: 'cli_beta', name: 'Beta' }]);
  assert.deepEqual(c.push, { today_count: 0, awaiting_reply: null, reliable: true });
  assert.equal(c.ask_goal, false);
  assert.equal('has_new' in c, false);
  assert.equal('_members' in c, false);
});

test('begin：没有新消息、7 天无消息时跳过', async () => {
  const stale = patrolCtx({ rows: [row({ cursor_at: NOW - HOUR })], items: [raw({ at: NOW - 2 * HOUR })] });
  assert.deepEqual((await begin(args(), stale.ctx)).skipped, [{ chat_id: 'oc_a', reason: 'no_new_messages' }]);
  const old = patrolCtx({ rows: [row()], items: [raw({ at: NOW - 8 * DAY })] });
  assert.deepEqual((await begin(args(), old.ctx)).chats, []);
});

test('begin：助理不在群里时勾选需人工关注并写明原因', async () => {
  const { ctx, table } = patrolCtx({ rows: [row()], chatInfo: new Error('{"code":99992356,"message":"chat not found"}') });
  const r = await begin(args(), ctx);
  assert.equal(r.attention_marked, 1);
  assert.deepEqual(r.skipped, [{ chat_id: 'oc_a', reason: 'not_member' }]);
  assert.equal(table.updates[0].patch.attention, true);
  assert.match(table.updates[0].patch.progress, /^【需人工关注】助理不在这个群里/);
  // 已勾选过的不重复写
  const again = await begin(args(), ctx);
  assert.equal(again.attention_marked, 0);
  assert.equal(table.updates.length, 1);
});

test('begin：跳过话题群；没有工作群的行跳过；读出关联任务；标题为空时填群名', async () => {
  const thread = patrolCtx({ rows: [row()], chatInfo: { group_message_type: 'thread' } });
  assert.deepEqual((await begin(args(), thread.ctx)).skipped, [{ chat_id: 'oc_a', reason: 'thread_mode' }]);
  const { ctx, table } = patrolCtx({
    rows: [row({ title: '' }), row({ record_id: 'recB', chat_id: null })],
    items: [raw({ at: NOW - 3 * HOUR })],
    chatInfo: { description: 'muxboard task=recTask1 upper=oc_up' },
  });
  const r = await begin(args(), ctx);
  assert.equal(r.chats[0].board_task, 'recTask1');
  assert.equal(r.chats[0].title, '支付重构群');
  assert.deepEqual(table.updates[0].patch, { title: '支付重构群' });
  assert.deepEqual(r.skipped, [{ record_id: 'recB', reason: 'no_work_chat' }]);
});

test('begin：目标为空、建群满 3 天的群即使没有新消息也选上，问过就不再选', async () => {
  const items = [raw({ at: NOW - 5 * DAY }), raw({ at: NOW - 2 * HOUR })];
  const fresh = patrolCtx({ rows: [row({ goal: '', cursor_at: NOW - 2 * HOUR })], items });
  const r = await begin(args(), fresh.ctx);
  assert.equal(r.chats.length, 1);
  assert.equal(r.chats[0].ask_goal, true);
  const asked = patrolCtx({
    rows: [row({ goal: '', cursor_at: NOW - HOUR })],
    items: [...items, raw({ at: NOW - HOUR, who: 'self', text: '@_user_1 【请明确目标】请说一下目标 #明确目标' })],
  });
  assert.deepEqual((await begin(args(), asked.ctx)).chats, []);
});

test('begin：按最后消息时间排序并截断数量', async () => {
  const rows = [row({ record_id: 'r1', chat_id: 'oc_1' }), row({ record_id: 'r2', chat_id: 'oc_2' })];
  const { ctx } = patrolCtx({ rows, items: [raw({ at: NOW - HOUR })], settings: { max_chats_per_round: 1 } });
  const r = await begin(args(), ctx);
  assert.equal(r.chats.length, 1);
  assert.deepEqual(r.skipped.map((s) => s.reason), ['round_limit']);
});

test('begin：上次推进后对象没回应时给出 awaiting_reply', async () => {
  const { ctx } = patrolCtx({ rows: [row({ cursor_at: NOW - 5 * HOUR })], items: [pushMsg(NOW - 4 * HOUR), raw({ at: NOW - 3 * HOUR })] });
  const c = (await begin(args(), ctx)).chats[0];
  assert.deepEqual(c.push, { today_count: 1, awaiting_reply: { app_id: 'cli_beta', name: 'Beta', at: NOW - 4 * HOUR }, reliable: true });
});

test('begin：身份不一致时报 assistant_mismatch', async () => {
  const { ctx } = patrolCtx({ whoamiId: 'cli_other' });
  await assert.rejects(begin(args(), ctx), { code: 'assistant_mismatch' });
  const wrongSession = patrolCtx({ env: { appId: 'cli_other' } });
  await assert.rejects(begin(args(), wrongSession.ctx), { code: 'assistant_mismatch' });
});

// ---- messages ----
test('messages：缺省从最后更新时间读，has_more 时给出 page_token', async () => {
  const items = Array.from({ length: 5 }, (_, i) => raw({ at: 1000 * (i + 1), text: `m${i}` }));
  const { ctx } = patrolCtx({ rows: [row({ cursor_at: 2000 })], items, settings: { batch_max_messages: 2 } });
  const r = await messages(args(['oc_a']), ctx);
  assert.deepEqual(r.messages.map((m) => m.text), ['m2', 'm3']);
  assert.deepEqual(r.messages[0].sender, { type: 'user', name: '张三' });
  assert.equal(r.page_token, 'after:4000');
  const next = await messages(args(['oc_a'], { 'page-token': r.page_token }), ctx);
  assert.deepEqual(next.messages.map((m) => m.text), ['m4']);
  assert.equal(next.has_more, false);
  assert.equal(next.page_token, null);
});

test('messages：目标为空的群第一次只读 goal_first_batch 条', async () => {
  const items = Array.from({ length: 15 }, (_, i) => raw({ at: 1000 * (i + 1) }));
  const { ctx } = patrolCtx({ rows: [row({ goal: '' })], items });
  const r = await messages(args(['oc_a']), ctx);
  assert.equal(r.messages.length, 10);
  assert.equal(r.has_more, true);
});

test('messages：群不在表里报 not_registered', async () => {
  const { ctx } = patrolCtx();
  await assert.rejects(messages(args(['oc_none']), ctx), { code: 'not_registered' });
});

// ---- update ----
test('update：写进展、目标和游标；空游标不更新；目标已有时报错', async () => {
  const { ctx, table } = patrolCtx({ rows: [row({ goal: '', cursor_at: 100 })] });
  const r = await update(args(['oc_a'], { goal: '目标', title: '标题', progress: '进展', cursor: '200' }), ctx);
  assert.deepEqual(r.written.sort(), ['cursor_at', 'goal', 'progress', 'title']);
  await update(args(['oc_a'], { progress: '进展2', cursor: '' }), ctx);
  assert.deepEqual(table.updates[1].patch, { progress: '进展2' });
  await assert.rejects(update(args(['oc_a'], { goal: '别的' }), ctx), { code: 'goal_already_set' });
  await assert.rejects(update(args(['oc_a'], { cursor: '150' }), ctx), { code: 'invalid_args' });
});

test('update：--attention 勾选并保留原因', async () => {
  const { ctx, table } = patrolCtx({ rows: [row()] });
  await update(args(['oc_a'], { attention: 'true', reason: '推进无回应', progress: '现状：阻塞' }), ctx);
  assert.deepEqual(table.updates[0].patch, { attention: true, progress: '现状：阻塞\n【需人工关注】推进无回应' });
  await assert.rejects(update(args(['oc_a'], { attention: 'false' }), ctx), { code: 'invalid_args' });
});

// ---- push ----
const quiet = [raw({ at: NOW - 3 * HOUR, text: '下一步联调' })];

test('push：规则通过后 @ 目标 bot，CLI 加标记和高危提示', async () => {
  const { ctx, sent } = patrolCtx({ items: quiet });
  const r = await push(args(['oc_a'], { bot: 'cli_beta', text: '目标：完成重构\n建议下一步：联调' }), ctx);
  assert.deepEqual(r.target, { app_id: 'cli_beta', name: 'Beta' });
  assert.equal(r.today_count, 1);
  assert.equal(sent[0].chatId, 'oc_a');
  assert.equal(sent[0].text, '<at user_id="ou_beta">Beta</at> 【巡检推进】\n目标：完成重构\n建议下一步：联调\n涉及技术方案取舍或高危操作时，请先在群里说明并等人确认，不要直接执行。');
});

test('push：不推自己、不推不在群里的 bot', async () => {
  const { ctx, sent } = patrolCtx({ items: quiet });
  await assert.rejects(push(args(['oc_a'], { bot: SELF, text: 'x' }), ctx), { code: 'invalid_target' });
  await assert.rejects(push(args(['oc_a'], { bot: 'cli_gone', text: 'x' }), ctx), { code: 'bot_unresolved' });
  assert.equal(sent.length, 0);
});

test('push：有人 2 小时内说过话时不插话；静默时长为 0 时可推', async () => {
  const items = [raw({ at: NOW - 30 * MIN })];
  await assert.rejects(push(args(['oc_a'], { bot: 'cli_beta', text: 'x' }), patrolCtx({ items }).ctx), { code: 'push_too_soon' });
  const { ctx, sent } = patrolCtx({ items, settings: { quiet_minutes: 0 } });
  await push(args(['oc_a'], { bot: 'cli_beta', text: 'x' }), ctx);
  assert.equal(sent.length, 1);
});

test('push：当天达到上限、对象没回应、勾选需人工关注、免打扰时都不发', async () => {
  const replied = (at) => raw({ at, who: 'bot', from: 'cli_beta', text: '好的' });
  const limit = patrolCtx({ items: [pushMsg(NOW - 9 * HOUR), replied(NOW - 8 * HOUR), pushMsg(NOW - 7 * HOUR), replied(NOW - 6 * HOUR), ...quiet] });
  await assert.rejects(push(args(['oc_a'], { bot: 'cli_beta', text: 'x' }), limit.ctx), { code: 'push_limit_reached' });
  const waiting = patrolCtx({ items: [pushMsg(NOW - 5 * HOUR), raw({ at: NOW - 3 * HOUR })] });
  await assert.rejects(push(args(['oc_a'], { bot: 'cli_beta', text: 'x' }), waiting.ctx), { code: 'push_awaiting_reply' });
  const marked = patrolCtx({ rows: [row({ attention: true })], items: quiet });
  await assert.rejects(push(args(['oc_a'], { bot: 'cli_beta', text: 'x' }), marked.ctx), { code: 'needs_attention' });
  const dnd = patrolCtx({ items: quiet, settings: { dnd: { hours: '00:00-23:59', weekends: false } } });
  await assert.rejects(push(args(['oc_a'], { bot: 'cli_beta', text: 'x' }), dnd.ctx), { code: 'dnd_deferred' });
  assert.equal(dnd.sent.length, 0);
});

// ---- escalate ----
test('escalate：@owner、加标记和事项标识，7 天内只发一次', async () => {
  const { ctx, sent } = patrolCtx({ items: quiet });
  const r = await escalate(args(['oc_a'], { kind: 'decision', key: '选型-消息队列', text: '【需要决策】消息队列选型\n选项：A / B' }), ctx);
  assert.deepEqual(r, { message_id: 'om_sent1', chat_id: 'oc_a', kind: 'decision', key: '选型-消息队列' });
  assert.equal(sent[0].text, `<at user_id="${OWNER}">老板</at> 【需要决策】消息队列选型 #选型-消息队列\n选项：A / B`);
  const again = patrolCtx({ items: [...quiet, raw({ at: NOW - DAY, who: 'self', text: sent[0].text.replace(/<at[^>]*>[^<]*<\/at>/, '@_user_1') })] });
  await assert.rejects(escalate(args(['oc_a'], { key: '选型-消息队列', text: 'x' }), again.ctx), { code: 'already_escalated' });
});

test('escalate：ask_goal 和 no_response 自动生成事项标识', async () => {
  const { ctx, sent } = patrolCtx({ items: quiet });
  assert.equal((await escalate(args(['oc_a'], { kind: 'ask_goal', text: '请说一下目标' }), ctx)).key, '明确目标');
  assert.match(sent[0].text, /【请明确目标】请说一下目标 #明确目标$/);
  const waiting = patrolCtx({ items: [pushMsg(NOW - 5 * HOUR), raw({ at: NOW - 3 * HOUR })] });
  assert.equal((await escalate(args(['oc_a'], { kind: 'no_response', text: 'Beta 没回应' }), waiting.ctx)).key, '推进无回应-Beta');
  await assert.rejects(escalate(args(['oc_a'], { kind: 'decision', text: 'x' }), ctx), { code: 'invalid_args' });
  await assert.rejects(escalate(args(['oc_a'], { kind: 'bad', text: 'x' }), ctx), { code: 'invalid_args' });
});

test('escalate：免打扰时不发；不知道 owner 时报错', async () => {
  const dnd = patrolCtx({ items: quiet, settings: { dnd: { hours: '', weekends: true } } });
  dnd.ctx.now = () => new Date(NOW - DAY); // 周日
  await assert.rejects(escalate(args(['oc_a'], { key: 'k', text: 'x' }), dnd.ctx), { code: 'dnd_deferred' });
  const noOwner = patrolCtx({ items: quiet, env: { ownerOpenId: undefined } });
  await assert.rejects(escalate(args(['oc_a'], { key: 'k', text: 'x' }), noOwner.ctx), { code: 'invalid_args' });
});

// ---- report / show / add ----
test('report：单聊发给 owner，配置里的 owner_open_id 优先；免打扰时不发', async () => {
  const { ctx, dms } = patrolCtx();
  ctx.config.owner_open_id = 'ou_cfg';
  await report(args([], { text: '汇总' }), ctx);
  assert.deepEqual(dms, [{ openId: 'ou_cfg', text: '汇总' }]);
  const dnd = patrolCtx({ settings: { dnd: { hours: '00:00-23:59' } } });
  await assert.rejects(report(args([], { text: '汇总' }), dnd.ctx), { code: 'dnd_deferred' });
});

test('show：列出精简信息，可只看需人工关注', async () => {
  const { ctx } = patrolCtx({ rows: [row({ progress: '[11-30 09:00] 现状：进行中\n已完成：A' }), row({ record_id: 'recB', chat_id: 'oc_b', attention: true })] });
  const all = await show(args(), ctx);
  assert.equal(all.chats.length, 2);
  assert.equal(all.chats[0].status, '[11-30 09:00] 现状：进行中');
  assert.deepEqual((await show(args([], { attention: 'true' }), ctx)).chats.map((c) => c.chat_id), ['oc_b']);
});

test('add：已登记时返回现有行，否则用群名建行', async () => {
  const { ctx, table } = patrolCtx({ rows: [row()] });
  assert.equal((await add(args(['oc_a']), ctx)).created, false);
  const r = await add(args(['oc_new']), ctx);
  assert.equal(r.created, true);
  assert.deepEqual(table.created, [{ title: '支付重构群', chat_id: 'oc_new' }]);
});

// ---- init ----
function initCtx({ config = null, handlers = {}, env } = {}) {
  const p = patrolCtx({ env, handlers });
  const written = [];
  p.ctx.config = config;
  p.ctx.template = loadPatrolTemplate();
  p.ctx.writeConfig = (c) => written.push(c);
  return { ...p, written };
}
const allFields = (template) => Object.values(template.fields).map((f, i) => ({ id: `fld${i}`, name: f.name, type: f.type }));

test('init：没有配置时按模板新建表、授权 owner、写配置', async () => {
  const template = loadPatrolTemplate();
  const { ctx, calls, written } = initCtx({
    handlers: {
      'base +base-create': () => ({ base: { base_token: 'basNew' } }),
      'base +table-list': () => ({ tables: [{ id: 'tblNew', name: '工作群' }] }),
      'base +field-list': () => ({ fields: allFields(template) }),
      'base +base-get': () => ({ base: { url: 'https://x/base/basNew' } }),
      'drive +member-add': () => ({}),
    },
  });
  const r = await init(args(), ctx);
  assert.equal(r.status, 'created');
  assert.equal(r.url, 'https://x/base/basNew');
  assert.equal(written[0].assistant_app_id, SELF);
  assert.equal(written[0].fields.attention, 'fld4');
  assert.ok(calls.some((c) => c[0] === 'drive' && c.includes(OWNER)));
  assert.equal(r.guide.length, 5);
});

test('init：绑定已有表时补建缺的列，类型冲突报错', async () => {
  const template = loadPatrolTemplate();
  let listed = 0;
  const { ctx, calls, written } = initCtx({
    handlers: {
      'base +field-list': () => (listed++ === 0 ? { fields: [{ id: 'f1', name: '任务标题', type: 'text' }] } : { fields: allFields(template) }),
      'base +field-create': () => ({}),
      'base +base-get': () => ({ base: { url: 'https://x/base/basOld' } }),
      'drive +member-add': () => ({}),
    },
  });
  const r = await init(args([], { bind: 'https://x.feishu.cn/base/basOld', table: 'tblOld' }), ctx);
  assert.equal(r.status, 'bound');
  assert.equal(written[0].base_token, 'basOld');
  const created = JSON.parse(calls.find((c) => c[1] === '+field-create').at(-1));
  assert.equal(created.length, 5);
  const conflict = initCtx({ handlers: { 'base +field-list': () => ({ fields: [{ id: 'f1', name: '需人工关注', type: 'text' }] }) } });
  await assert.rejects(init(args([], { bind: 'basOld', table: 't' }), conflict.ctx), { code: 'patrol_config_incomplete' });
  await assert.rejects(init(args([], { bind: 'basOld' }), conflict.ctx), { code: 'invalid_args' });
});

test('init：不在 botmux、助理不是当前会话 bot 时报错', async () => {
  await assert.rejects(init(args(), initCtx({ env: { appId: undefined } }).ctx), { code: 'not_in_botmux' });
  await assert.rejects(init(args([], { assistant: 'cli_other' }), initCtx().ctx), { code: 'assistant_mismatch' });
});

test('init：已有配置时只校验，缺读消息权限时报 permission_missing', async () => {
  const template = loadPatrolTemplate();
  const fields = Object.fromEntries(Object.keys(template.fields).map((k, i) => [k, `fld${i}`]));
  const config = { base_token: 'b', table_id: 't', fields, url: 'u', assistant_app_id: SELF };
  const ok = initCtx({ config, handlers: {
    'base +field-list': () => ({ fields: allFields(template) }),
    'base +record-list': () => ({ data: [], field_id_list: [], record_id_list: [] }),
  } });
  assert.equal((await init(args(), ok.ctx)).status, 'existing');
  const noPerm = initCtx({ config, handlers: { 'base +field-list': () => ({ fields: allFields(template) }) } });
  noPerm.ctx.run = async (a) => {
    if (a[0] === 'base') return { fields: allFields(template), data: [[[{ id: 'oc_a' }]]], field_id_list: ['fld1'], record_id_list: ['recA'] };
    const { MuxError } = await import('../lib/errors.js');
    throw new MuxError('lark_error', '{"code":99991672,"message":"Access denied, scope im:message.group_msg required"}');
  };
  await assert.rejects(init(args(), noPerm.ctx), { code: 'permission_missing' });
});

// ---- 审查修复 ----
test('begin：查群信息的未知错误记为 error，不勾选需人工关注', async () => {
  const { ctx, table } = patrolCtx({ rows: [row()], chatInfo: new Error('{"code":500,"message":"timeout"}') });
  const r = await begin(args(), ctx);
  assert.deepEqual(r.skipped.map((s) => s.reason), ['error']);
  assert.equal(r.attention_marked, 0);
  assert.equal(table.updates.length, 0);
});

test('begin：已问过目标的无新消息群不占名额，有新消息的群优先', async () => {
  const asked = raw({ at: NOW - HOUR, who: 'self', text: '@_user_1 【请明确目标】请说目标 #明确目标' });
  const items = [raw({ at: NOW - 5 * DAY }), asked, raw({ at: NOW - 2 * HOUR })];
  const rows = [
    row({ record_id: 'r1', chat_id: 'oc_1', goal: '', cursor_at: NOW }),
    row({ record_id: 'r2', chat_id: 'oc_2', cursor_at: NOW - 3 * HOUR }),
  ];
  const { ctx } = patrolCtx({ rows, items, settings: { max_chats_per_round: 1 } });
  const r = await begin(args(), ctx);
  assert.deepEqual(r.chats.map((c) => c.chat_id), ['oc_2']);
  assert.deepEqual(r.skipped, [{ chat_id: 'oc_1', reason: 'no_new_messages' }]);
});

test('聊天记录没读完时：begin 标 reliable=false，push/escalate 失败关闭', async () => {
  const many = Array.from({ length: 60 }, (_, i) => raw({ at: NOW - 3 * HOUR - i * MIN }));
  const opts = { rows: [row({ cursor_at: NOW - DAY })], items: many, settings: { history_max_pages: 1 } };
  assert.equal((await begin(args(), patrolCtx(opts).ctx)).chats[0].push.reliable, false);
  const p = patrolCtx(opts);
  await assert.rejects(push(args(['oc_a'], { bot: 'cli_beta', text: 'x' }), p.ctx), { code: 'history_truncated' });
  await assert.rejects(escalate(args(['oc_a'], { key: 'k', text: 'x' }), p.ctx), { code: 'history_truncated' });
  assert.equal(p.sent.length, 0);
});

test('push/escalate：正文里的 <at> 标签被剥掉，只留 CLI 自己加的 @', async () => {
  const { ctx, sent } = patrolCtx({ items: quiet });
  await push(args(['oc_a'], { bot: 'cli_beta', text: '请 <at user_id="ou_zero">Zero</at> 也看下 <at user_id="all"></at>' }), ctx);
  assert.equal((sent[0].text.match(/<at /g) ?? []).length, 1);
  assert.match(sent[0].text, /请 Zero 也看下/);
  await escalate(args(['oc_a'], { key: 'k', text: '<at user_id="ou_zero">Zero</at> 决策' }), ctx);
  assert.equal((sent[1].text.match(/<at /g) ?? []).length, 1);
  assert.match(sent[1].text, /【需要决策】Zero 决策 #k/);
});

test('update：--attention false 经参数解析后报 invalid_args', async () => {
  const { parsePatrolArgs } = await import('../lib/patrol/args.js');
  const { flags } = parsePatrolArgs(['update', 'oc_a', '--attention', 'false']);
  assert.equal(flags.attention, 'false');
  await assert.rejects(update(args(['oc_a'], flags), patrolCtx().ctx), { code: 'invalid_args' });
});

test('show：身份不一致时报 assistant_mismatch', async () => {
  await assert.rejects(show(args(), patrolCtx({ whoamiId: 'cli_other' }).ctx), { code: 'assistant_mismatch' });
});
