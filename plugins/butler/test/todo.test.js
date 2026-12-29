import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseTime } from '../lib/time.js';
import { buildContext } from '../lib/cli.js';
import { ButlerError } from '../lib/errors.js';
import { TRANSITIONS, checkTransition, newIds } from '../lib/todo.js';
import { fakeLark, memoryTables, minuteOf, runCli, tempEnv } from './helpers.js';

/** actual 里这几个字段的值要和 expected 一致。 */
function assertHas(actual, expected) {
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, actual[key]])), expected);
}

const NOW = parseTime('2026-12-24 10:09');
const STATUSES = ['待派发', '进行中', '等别人', '等我处理', '已完成', '已取消'];
const GROUP = {
  source: '群消息', chat_id: 'oc_pay', message_id: 'om_1', title: '排查退款失败', evidence: '@我 是什么原因？', owner_basis: '@我请求', proposer: '李强',
};
const DIRECT = { source: '我直接派的', title: '列出没迁完的服务', detail: '查下还差哪些服务' };

/** @param {{seed?: object, replies?: Record<string,string>, chatId?: string, onWrite?: Function}} [options] replies：消息 → 它引用的消息 */
function world({ seed = {}, replies = {}, chatId, onWrite, now = NOW, api } = {}) {
  const tables = memoryTables(seed, { onWrite });
  const env = tempEnv(undefined, chatId ? { BOTMUX_CHAT_ID: chatId } : {});
  const lark = fakeLark((args) => {
    const id = args[2]?.split('/').at(-1);
    if (args[0] === 'api' && api) return api(id);
    return args[0] === 'api' ? { items: [{ message_id: id, chat_id: 'oc_pay', create_time: minuteOf(id), message_position: 318, parent_id: replies[id] }] } : { name: '支付重构' };
  });
  const run = async (...argv) => {
    const { code, out } = await runCli(['todo', ...argv], env, { lark, tables, now: () => now });
    assert.equal(code, out.ok ? 0 : 1);
    return out.ok ? out.data : out.error;
  };
  const add = (...items) => {
    const path = join(env.BUTLER_HOME, 'in.json');
    writeFileSync(path, JSON.stringify(items));
    return run('add', '--json', `@${path}`);
  };
  return { tables, env, lark, run, add, todos: tables.todos.rows, mine: tables.mine.rows };
}

const todo = (values = {}) => ({ id: 'B-7K2M', title: '排查退款失败', source: '群消息', status: '进行中', dispatch_count: 2, review_count: 1, ...values });
const mine = (values = {}) => ({ id: 'M-4T9X', title: '回复李强', kind: '待回复', status: '待处理', from_todo: 'B-7K2M', ...values });

test('状态机：只有表里列出的流转合法', () => {
  const legal = {
    update: ['待派发→已完成', '待派发→已取消', '进行中→等别人', '进行中→已完成', '进行中→已取消', '等别人→待派发', '等别人→已完成', '等别人→已取消', '等我处理→已完成', '等我处理→已取消'],
    reopen: ['已完成→进行中', '已取消→进行中'],
    transfer: ['待派发→等我处理', '进行中→等我处理', '等别人→等我处理'],
    mine_closed: ['等我处理→进行中', '等我处理→等别人', '等我处理→已完成', '等我处理→已取消'],
    dispatch: ['待派发→进行中', '进行中→进行中', '等别人→进行中'],
    dispatch_failed: ['进行中→待派发', '进行中→进行中', '进行中→等别人'],
  };
  assert.deepEqual(Object.keys(TRANSITIONS).sort(), Object.keys(legal).sort());
  for (const [action, pairs] of Object.entries(legal)) {
    for (const from of STATUSES) {
      for (const to of STATUSES) {
        const check = () => checkTransition({ id: 'B-7K2M', status: from }, action, to);
        if (pairs.includes(`${from}→${to}`)) check();
        else assert.throws(check, { code: 'invalid_transition' }, `${action} ${from}→${to}`);
      }
    }
  }
});

test('todo add：群消息和直接派的都新建', async () => {
  const w = world();
  const { items } = await w.add({ ...GROUP, due: '2026-12-25' }, DIRECT);
  assert.deepEqual(items.map((i) => [i.result, i.existing]), [['created', []], ['created', []]]);
  assert.deepEqual(items.map((i) => i.id), w.todos.map((r) => r.id));
  assertHas(w.todos[0], {
    status: '待派发', chat_id: 'oc_pay', chat_group: 'oc_pay', message_ids: 'om_1', due: parseTime('2026-12-25'), dispatch_count: 0, created_at: NOW,
    link: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_pay&position=318',
  });
  assertHas(w.todos[1], { source: '我直接派的', detail: '查下还差哪些服务', chat_id: null, link: null });
});

test('todo add：任何一项不合法，整批不写', async () => {
  const bad = [
    { ...GROUP, evidence: '' }, { ...GROUP, source: '邮件' }, { ...GROUP, owner_basis: '猜的' }, { ...GROUP, message_id: 'x' }, { ...GROUP, chat_id: 'x' },
    { ...GROUP, due: '明天' }, { ...GROUP, due: '2026-12-25 10:00' }, { ...GROUP, reply_to: 'om_9' }, { ...GROUP, title: 3 },
    { ...GROUP, merge_into: 'B-7K2M', new_reason: '不同' }, { ...DIRECT, detail: undefined }, { ...DIRECT, chat_id: 'oc_pay' }, { ...DIRECT, proposer: '李强' }, null,
  ];
  for (const item of bad) {
    const w = world();
    assert.equal((await w.add(DIRECT, item)).code, 'invalid_args', JSON.stringify(item));
    assert.equal(w.todos.length, 0);
  }
  const w = world({ seed: { todos: [todo({ status: '已完成' })] } });
  assert.equal((await w.add(DIRECT, { ...GROUP, merge_into: 'B-7K2M' })).code, 'invalid_transition');
  assert.equal((await w.add(DIRECT, { ...GROUP, merge_into: 'B-9999' })).code, 'not_found');
  assert.equal((await w.add()).code, 'invalid_args');
  assert.equal(w.todos.length, 1);
});

test('来源和依据的消息不存在、不在源群：整批不写；查不到结论的，新增放行，自动关闭不放行', async () => {
  const other = { om_other: { items: [{ message_id: 'om_other', chat_id: 'oc_other' }] }, om_none: new ButlerError('lark_error', 'x', { code: 99992354 }), om_limit: new ButlerError('lark_error', 'x', { code: 99991400 }) };
  const api = (id) => other[id] ?? { items: [{ message_id: id, chat_id: 'oc_pay', create_time: minuteOf(id) }] };
  const seed = { todos: [todo({ chat_id: 'oc_pay', message_ids: 'om_1' }), todo({ id: 'B-9D4K', source: '我直接派的' })] };
  for (const id of ['om_other', 'om_none']) {
    const w = world({ seed, api });
    const before = structuredClone(w.todos);
    for (const extra of [{}, { merge_into: 'B-7K2M' }]) {
      const error = await w.add(GROUP, { ...GROUP, message_id: id, ...extra });
      assert.equal(error.code, 'invalid_args');
      assert.match(error.message, new RegExp(`第 2 项.*${id}`));
    }
    assert.equal((await w.run('update', 'B-7K2M', '--status', '已取消', '--evidence-message', id)).code, 'invalid_args');
    assert.deepEqual(w.todos, before);
  }
  const w = world({ seed, api });
  assert.equal((await w.add({ ...GROUP, message_id: 'om_limit' })).items[0].result, 'created');
  assert.equal(w.todos.at(-1).link, 'https://applink.feishu.cn/client/chat/open?openChatId=oc_pay');
  assert.equal((await w.run('update', 'B-7K2M', '--status', '已取消', '--evidence-message', 'om_limit')).code, 'lark_error');
  assert.equal(w.todos[0].status, '进行中');
  assert.equal((await w.run('update', 'B-7K2M', '--status', '已取消', '--by-me', '--evidence-message', 'om_limit')).status, '已取消');
  // 管家自己发的不能当依据；我亲口说的不受影响
  const own = world({ seed, api: (id) => ({ items: [{ message_id: id, chat_id: 'oc_pay', create_time: minuteOf(id), sender: { id: 'cli_butler', sender_type: 'app' } }] }) });
  assert.match((await own.run('update', 'B-7K2M', '--status', '已完成', '--result', '好了', '--evidence-message', 'om_9')).message, /管家自己发的/);
  assert.equal(own.todos[0].status, '进行中');
  // 直接派的没有源群，不能靠群消息关闭；我亲口说的只核对依据存在
  assert.equal((await w.run('update', 'B-9D4K', '--status', '已取消', '--evidence-message', 'om_2')).code, 'invalid_args');
  assert.equal((await w.run('update', 'B-9D4K', '--status', '已取消', '--by-me', '--evidence-message', 'om_none')).code, 'invalid_args');
  assert.equal((await w.run('update', 'B-9D4K', '--status', '已取消', '--by-me', '--evidence-message', 'om_other')).status, '已取消');
});

test('去重：同一条消息查两张表，不论是否结束；消息 ID 精确匹配', async () => {
  const w = world({ seed: {
    todos: [todo({ status: '已完成', message_ids: 'om_10\nom_1' }), todo({ id: 'B-9D4K', message_ids: 'om_12' })],
    mine: [mine({ message_ids: 'om_1' }), mine({ id: 'M-2F8H', from_todo: null, message_ids: 'om_3', status: '已取消' })],
  } });
  // M-4T9X 是 B-7K2M 转来的，只列 B
  assert.deepEqual((await w.add(GROUP)).items, [{ result: 'similar', id: null, existing: [{ id: 'B-7K2M', title: '排查退款失败', status: '已完成' }] }]);
  assert.deepEqual((await w.add({ ...GROUP, message_id: 'om_3' })).items[0].existing.map((e) => e.id), ['M-2F8H']);
  assert.equal((await w.add({ ...GROUP, message_id: 'om_2' })).items[0].result, 'created');
  assert.equal(w.todos.length, 3);
});

test('去重：引用回复查被引用消息对应的未结束待办；查不到引用关系不拦写入', async () => {
  const seed = { todos: [todo({ message_ids: 'om_1' }), todo({ id: 'B-9D4K', status: '已取消', message_ids: 'om_5' })] };
  const w = world({ seed, replies: { om_2: 'om_1', om_6: 'om_5' } });
  assert.deepEqual((await w.add({ ...GROUP, message_id: 'om_2' })).items[0].existing.map((e) => e.id), ['B-7K2M']);
  assert.equal((await w.add({ ...GROUP, message_id: 'om_6' })).items[0].result, 'created');
  w.lark.user = w.lark.bot = async () => { throw new Error('没有权限'); };
  const { items: [created] } = await w.add({ ...GROUP, message_id: 'om_7' });
  assert.equal(created.result, 'created');
  assertHas(w.todos.at(-1), { chat_id: 'oc_pay', link: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_pay' });
});

test('去重：直接派的查同标题未结束；new_reason 跳过提示，但原样重跑不会重复建', async () => {
  const w = world({ seed: { todos: [todo({ title: DIRECT.title, source: '我直接派的' }), todo({ id: 'B-9D4K', title: '已结束的', status: '已完成' })] } });
  assert.equal((await w.add(DIRECT)).items[0].result, 'similar');
  assert.equal((await w.add({ ...DIRECT, title: '已结束的' })).items[0].result, 'created');
  const other = { ...DIRECT, new_reason: '这次是查测试环境' };
  assert.equal((await w.add(other)).items[0].result, 'created');
  assert.equal((await w.add(other)).items[0].result, 'similar');
  const second = { ...GROUP, title: '补退款监控', new_reason: '同一条消息里的另一件事' };
  assert.deepEqual((await w.add(GROUP, second, second)).items.map((i) => i.result), ['created', 'created', 'similar']);
});

test('去重：同一批里互相去重，包括刚并入的', async () => {
  const w = world({ seed: { todos: [todo({ id: 'B-9D4K', title: '另一件' })] }, replies: { om_2: 'om_1' } });
  const { items } = await w.add(GROUP, { ...GROUP, title: '换个说法' }, { ...GROUP, message_id: 'om_2' }, DIRECT, DIRECT,
    { ...GROUP, message_id: 'om_8', merge_into: 'B-9D4K' }, { ...GROUP, message_id: 'om_8' });
  assert.deepEqual(items.map((i) => i.result), ['created', 'similar', 'similar', 'created', 'similar', 'merged', 'similar']);
  assert.equal(items[2].existing[0].id, items[0].id);
  assert.equal(items[6].existing[0].id, 'B-9D4K');
});

test('并入：追加来源消息和进展，重复执行不重复追加；也能并入我的待办', async () => {
  const w = world({ seed: { todos: [todo({ message_ids: 'om_1', progress: '2026-12-24 09:00 开始查' })], mine: [mine({ id: 'M-2F8H', from_todo: null, reason: '要你答复', message_ids: 'om_4' })] } });
  const batch = [{ ...GROUP, message_id: 'om_2', evidence: '查到了吗', merge_into: 'B-7K2M' }, { ...GROUP, message_id: 'om_3', evidence: '急', merge_into: 'B-7K2M' },
    { ...DIRECT, merge_into: 'B-7K2M' }, { ...GROUP, message_id: 'om_5', merge_into: 'M-2F8H' }];
  for (let i = 0; i < 2; i++) assert.deepEqual((await w.add(...batch)).items.map((r) => [r.result, r.id]), [['merged', 'B-7K2M'], ['merged', 'B-7K2M'], ['merged', 'B-7K2M'], ['merged', 'M-2F8H']]);
  assertHas(w.todos[0], {
    message_ids: 'om_1\nom_2\nom_3', dispatch_count: 0,
    progress: '2026-12-24 09:00 开始查\n2026-12-24 10:09 新消息（李强）：查到了吗\n2026-12-24 10:09 新消息（李强）：急\n2026-12-24 10:09 补充：查下还差哪些服务',
  });
  assertHas(w.mine[0], { message_ids: 'om_4\nom_5', reason: '要你答复\n2026-12-24 10:09 新消息（李强）：@我 是什么原因？' });
});

test('同时 add 同一件事只成功一条', async () => {
  const w = world();
  const ctx = () => buildContext('todo', w.env, { lark: w.lark, tables: w.tables, now: () => NOW });
  const { addTodos } = await import('../lib/todo.js');
  const results = await Promise.all([1, 2, 3].map(() => addTodos(ctx(), [GROUP])));
  assert.deepEqual(results.map(([r]) => r.result).sort(), ['created', 'similar', 'similar']);
  assert.equal(w.todos.length, 1);
});

test('编号：不含易混字符，写入前查重', async () => {
  const w = world();
  const ctx = buildContext('todo', w.env, { lark: w.lark, tables: w.tables });
  const ids = await newIds(ctx, 'B', 500);
  assert.equal(new Set(ids).size, 500);
  assert.ok(ids.every((id) => /^B-[2-9ACDEFGHJKMNPQRTWXY]{4}$/.test(id)));
  assert.match('7K2M4T9X9D4K2F8H6R2W9C3D3F6T', /^[2-9ACDEFGHJKMNPQRTWXY]+$/);
  // 第一次查重时谎报全部已占用
  let calls = 0;
  const taken = [];
  const list = async ({ conditions }) => (calls++ ? [] : conditions.map(([, , id]) => (taken.push(id), { id })));
  const [id] = await newIds({ tables: { todos: { list } } }, 'B', 1);
  assert.equal(calls, 2);
  assert.ok(!taken.includes(id));
});

test('todo list：--open、--due、--chat-id、--source，时间是北京时间文本，不含空字段', async () => {
  const at = (text) => parseTime(`2026-12-24 ${text}`);
  const w = world({ seed: { todos: [
    todo({ id: 'B-2222', status: '待派发', chat_id: 'oc_pay', due: parseTime('2026-12-25'), created_at: 1 }),
    todo({ id: 'B-3333', dispatched_at: null, updated_at: at('10:00'), created_at: 2 }),
    todo({ id: 'B-4444', dispatched_at: at('05:00'), updated_at: at('06:00'), created_at: 3 }),
    todo({ id: 'B-6666', dispatched_at: at('05:00'), updated_at: at('08:00'), created_at: 4 }),
    todo({ id: 'B-7777', status: '等别人', review_at: at('10:00'), source: '我直接派的', created_at: 5 }),
    todo({ id: 'B-8888', status: '等别人', review_at: at('11:00'), created_at: 6 }),
    todo({ id: 'B-9999', status: '等我处理', created_at: 7 }),
    todo({ id: 'B-AAAA', status: '已完成', chat_id: 'oc_pay', created_at: 8 }),
  ] } });
  const ids = async (...flags) => (await w.run('list', ...flags)).todos.map((t) => t.id.slice(2, 3)).join('');
  assert.equal(await ids(), '2346789A');
  assert.equal(await ids('--open'), '2346789');
  // 每轮最多 3 条，B-7777 留给下一轮
  assert.equal(await ids('--due'), '234');
  assert.equal((await w.run('list', '--due')).deferred, 1);
  assert.equal(await ids('--chat-id', 'oc_pay'), '2A');
  assert.equal(await ids('--open', '--source', '我直接派的'), '7');
  assert.equal((await w.run('list', '--source', '邮件')).code, 'invalid_args');
  const [first] = (await w.run('list', '--due')).todos;
  assert.deepEqual([first.due, 'detail' in first, 'record_id' in first], ['2026-12-25', false, false]);
});

test('todo show：该不该办、群摘要、代码目录', async () => {
  const seed = {
    todos: [todo({ chat_id: 'oc_pay', work_chat_id: 'oc_shadow', dispatched_at: NOW }), todo({ id: 'B-9D4K', status: '待派发' })],
    chats: [{ chat_id: 'oc_pay', summary: '摘要' }],
    shadows: [{ shadow_chat_id: 'oc_shadow', name: '[影子] 支付重构', code_dir: '/data/code/pay' }],
  };
  const shown = await world({ seed, chatId: 'oc_shadow' }).run('show', 'B-7K2M');
  assert.deepEqual([shown.should_work, shown.chat_summary, shown.code_dir], [true, '摘要', '/data/code/pay']);
  assertHas(shown.todo, { id: 'B-7K2M', dispatched_at: '2026-12-24 10:09', decision: null });
  for (const chatId of [undefined, 'oc_other']) assert.equal((await world({ seed, chatId }).run('show', 'B-7K2M')).should_work, false);
  assertHas(await world({ seed }).run('show', 'B-9D4K'), { should_work: false, chat_summary: null, code_dir: null });
  assert.equal((await world({ seed }).run('show', 'B-2222')).code, 'not_found');
  assert.equal((await world({ seed }).run('show', 'M-4T9X')).code, 'invalid_args');
});

test('todo update：参数和状态规则', async () => {
  const cases = [
    // 当前状态, 参数, 期望的错误码
    ['进行中', [], 'invalid_args'],
    ['进行中', ['--status', '不存在'], 'invalid_args'],
    ['进行中', ['--status', '等别人'], 'invalid_args'],
    ['进行中', ['--status', '等别人', '--review-at', '后天'], 'invalid_args'],
    ['进行中', ['--status', '已完成'], 'invalid_args'],
    ['进行中', ['--progress', 'x', '--review-at', '2026-12-26'], 'invalid_args'],
    ['进行中', ['--progress', 'x', '--by-me'], 'invalid_args'],
    ['进行中', ['--status', '已取消', '--evidence-message', 'x'], 'invalid_args'],
    ['等别人', ['--status', '待派发'], 'invalid_args'],
    ['已完成', ['--status', '进行中'], 'invalid_args'],
    ['待派发', ['--status', '进行中', '--reason', 'x'], 'invalid_transition'],
    ['进行中', ['--status', '等我处理'], 'invalid_transition'],
    ['待派发', ['--status', '等别人', '--review-at', '2026-12-26'], 'invalid_transition'],
    ['等我处理', ['--status', '进行中', '--reason', 'x'], 'invalid_transition'],
    ['等我处理', ['--status', '等别人', '--review-at', '2026-12-26'], 'invalid_transition'],
    ['等我处理', ['--status', '待派发', '--evidence-message', 'om_9'], 'invalid_transition'],
    ['已完成', ['--status', '已完成', '--result', 'x'], 'invalid_transition'],
    ['已取消', ['--progress', 'x'], 'invalid_transition'],
  ];
  for (const [status, args, code] of cases) {
    const w = world({ seed: { todos: [todo({ status })] } });
    const before = { ...w.todos[0] };
    assert.equal((await w.run('update', 'B-7K2M', ...args)).code, code, `${status} ${args}`);
    assert.deepEqual(w.todos[0], before);
  }
});

test('todo update：进展、等别人、收到材料、重开', async () => {
  const w = world({ seed: { todos: [todo({ chat_id: 'oc_pay', message_ids: 'om_1' })] } });
  await w.run('update', 'B-7K2M', '--progress', '查到 28 笔');
  assertHas(w.todos[0], { progress: '2026-12-24 10:09 查到 28 笔', dispatch_count: 0, status: '进行中', updated_at: NOW });
  await w.run('update', 'B-7K2M', '--status', '等别人', '--review-at', '2026-12-25 10:00');
  assertHas(w.todos[0], { status: '等别人', review_at: parseTime('2026-12-25 10:00'), review_count: 1 });
  await w.run('update', 'B-7K2M', '--status', '待派发', '--evidence-message', 'om_9', '--progress', '小王给了数据');
  assertHas(w.todos[0], { status: '待派发', review_count: 0 });
  assert.match(w.todos[0].progress, /小王给了数据\n.*收到材料：om_9$/);
  await w.run('update', 'B-7K2M', '--status', '已完成', '--result', '渠道超时', '--evidence-message', 'om_10');
  assertHas(w.todos[0], { status: '已完成', result: '渠道超时', close_evidence: 'om_10', closed_reported_at: null });
  Object.assign(w.todos[0], { closed_reported_at: NOW, dispatched_at: NOW, dispatch_count: 3 });
  await w.run('update', 'B-7K2M', '--status', '进行中', '--reason', '还有两笔');
  assertHas(w.todos[0], { status: '进行中', dispatched_at: null, dispatch_count: 0, closed_reported_at: null, result: null, close_evidence: null });
  assert.match(w.todos[0].progress, /重开：还有两笔（之前的结果：渠道超时）$/);
  assert.deepEqual((await w.run('list', '--due')).todos.map((t) => t.id), ['B-7K2M']);
});

test('自动关闭：依据要晚于最后一条来源消息；查不到时间就不关', async () => {
  const seed = { todos: [todo({ chat_id: 'oc_pay', message_ids: 'om_1\nom_5' })] };
  const w = world({ seed });
  const close = (id) => w.run('update', 'B-7K2M', '--status', '已完成', '--result', '李强说解决了', '--evidence-message', id);
  for (const id of ['om_3', 'om_5']) assert.equal((await close(id)).code, 'invalid_args', id);
  assert.equal(w.todos[0].status, '进行中');
  assert.equal((await close('om_6')).status, '已完成');

  // 已删除的消息再试也没用，是 invalid_args；其他失败可以重试，原样报错误码
  for (const [broken, code, expected] of [['om_6', 230110, 'invalid_args'], ['om_5', 230110, 'invalid_args'], ['om_5', 99991400, 'lark_error']]) {
    const bad = world({ seed, api: (id) => (id === broken ? new ButlerError('lark_error', '限频', { code }) : { items: [{ message_id: id, chat_id: 'oc_pay', create_time: minuteOf(id) }] }) });
    assert.equal((await bad.run('update', 'B-7K2M', '--status', '已取消', '--evidence-message', 'om_6')).code, expected);
    assert.equal(bad.todos[0].status, '进行中');
  }
});

test('自动关闭：同一条依据重跑返回成功，中途崩溃能补完；重开后只认重开之后的消息', async () => {
  let crash = true;
  const w = world({
    seed: { todos: [todo({ status: '等我处理', mine_id: 'M-4T9X', chat_id: 'oc_pay', message_ids: 'om_1' })], mine: [mine({ chat_id: 'oc_pay', message_ids: 'om_1' })] },
    onWrite: (table) => { if (crash && table === 'mine') throw new Error('崩溃'); },
  });
  const close = (id) => w.run('update', 'B-7K2M', '--status', '已取消', '--result', '李强说不用了', '--evidence-message', id);
  assert.equal((await close('om_9')).code, 'internal');
  crash = false;
  assert.deepEqual(await close('om_9'), { id: 'B-7K2M', status: '已取消', closed_mine: 'M-4T9X' });
  const after = structuredClone([w.todos, w.mine]);
  assert.deepEqual(await close('om_9'), { id: 'B-7K2M', status: '已取消', closed_mine: null });
  assert.deepEqual([w.todos, w.mine], after);
  assert.equal((await close('om_10')).code, 'invalid_transition');

  await w.run('update', 'B-7K2M', '--status', '进行中', '--reason', '还要做');
  // 重开在 10:09，也就是第 609 分钟
  for (const id of ['om_9', 'om_10', 'om_609']) assert.match((await close(id)).message, /早于 B-7K2M 最近一次重开/);
  assert.equal((await close('om_610')).status, '已取消');
  // 在表格里直接改回来的没有重开记录，看留下的依据
  w.todos[0].status = '待派发';
  assert.equal((await close('om_610')).code, 'invalid_args');
});

test('复查次数满了不能再等', async () => {
  const w = world({ seed: { todos: [todo({ review_count: 2 })] } });
  assert.equal((await w.run('update', 'B-7K2M', '--status', '等别人', '--review-at', '2026-12-26')).code, 'review_limit');
});

test('结束时一并结束 M；中途崩溃后重跑补完', async () => {
  const seed = { todos: [todo({ status: '等我处理', mine_id: 'M-4T9X' })], mine: [mine()] };
  const args = ['update', 'B-7K2M', '--status', '已取消', '--by-me'];
  let crash = true;
  const w = world({ seed, onWrite: (table) => { if (crash && table === 'mine') throw new Error('崩溃'); } });
  assert.equal((await w.run(...args)).code, 'internal');
  // 第 8.8 节对账表第 2 行：M 待处理，B 已结束
  assert.deepEqual([w.todos[0].status, w.mine[0].status], ['已取消', '待处理']);
  assert.equal((await w.run('update', 'B-7K2M', '--status', '进行中', '--reason', 'x')).code, 'invalid_transition');
  crash = false;
  assert.deepEqual(await w.run(...args), { id: 'B-7K2M', status: '已取消', closed_mine: 'M-4T9X' });
  assertHas(w.todos[0], { close_evidence: '我说的', closed_reported_at: NOW });
  assertHas(w.mine[0], { status: '已取消', close_evidence: '我说的', closed_reported_at: NOW });
});

test('办事群会话只能改自己的管家待办；单聊、后台群、本机终端不限', async () => {
  const seed = {
    todos: [todo({ work_chat_id: 'oc_shadow' }), todo({ id: 'B-9D4K', status: '待派发' })],
    shadows: [{ shadow_chat_id: 'oc_shadow', name: '[影子] 支付网关' }],
  };
  for (const chatId of [undefined, 'oc_p2p', 'oc_back', 'oc_shadow']) {
    assert.equal((await world({ seed, chatId }).run('update', 'B-7K2M', '--progress', 'x')).status, '进行中', chatId);
  }
  const w = world({ seed, chatId: 'oc_other' });
  assert.deepEqual(await w.run('update', 'B-7K2M', '--progress', 'x'), { code: 'not_work_chat', message: 'B-7K2M 已转到「[影子] 支付网关」，本群不要再处理' });
  assert.equal((await w.run('update', 'B-9D4K', '--progress', 'x')).code, 'not_work_chat');
  assert.equal((await w.add({ ...GROUP, merge_into: 'B-7K2M' })).code, 'not_work_chat');
  assert.equal((await w.add(DIRECT)).items[0].result, 'created');
});

test('群名：来自群组列；为空时按群 ID 查，同一个群只查一次，已结束的不查，查不到用群 ID', async () => {
  const w = world({ seed: { todos: [
    todo({ chat_id: 'oc_pay', chat_name: '群组列里的名字' }), todo({ id: 'B-2', chat_id: 'oc_a' }), todo({ id: 'B-3', chat_id: 'oc_a' }),
    todo({ id: 'B-4', chat_id: 'oc_gone' }), todo({ id: 'B-5', chat_id: 'oc_done', status: '已完成' }), todo({ id: 'B-6', source: '我直接派的' }),
  ] } });
  const asked = [];
  w.lark.user = async (args) => {
    asked.push(args.at(-1));
    if (args.at(-1) === 'oc_gone') throw new Error('不在群里');
    return { name: '查来的名字' };
  };
  const { todos: listed } = await w.run('list');
  assert.deepEqual(Object.fromEntries(listed.map((t) => [t.id, t.chat_name])), {
    'B-7K2M': '群组列里的名字', 'B-2': '查来的名字', 'B-3': '查来的名字', 'B-4': 'oc_gone', 'B-5': 'oc_done', 'B-6': undefined,
  });
  assert.deepEqual(asked, ['oc_a', 'oc_gone']);
});
