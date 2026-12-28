import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseTime } from '../lib/time.js';
import { fakeLark, memoryTables, minuteOf, runCli, tempEnv } from './helpers.js';

/** actual 里这几个字段的值要和 expected 一致。 */
function assertHas(actual, expected) {
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, actual[key]])), expected);
}

const NOW = parseTime('2026-12-24 10:09');
const OPTIONS = [{ key: 'A', text: '唯一索引', effect: '要改表', recommended: true }, { key: 'B', text: 'Redis 锁', effect: '要处理锁过期' }];
const REPLY = { kind: '待回复', title: '回复李强', reason: '已查清', from_todo: 'B-7K2M', draft: '渠道超时' };
const DECIDE = { kind: '待决定', title: '幂等怎么做', reason: '要你拍板', from_todo: 'B-7K2M', options: OPTIONS };
const FROM_CHAT = { kind: '亲自办', title: '审批退款权限', reason: '要你点同意', chat_id: 'oc_pay', message_id: 'om_1', evidence: '@我 批一下', owner_basis: '@我请求' };

function world({ seed = {}, chatId } = {}) {
  let crashAt = 0;
  let writes = 0;
  const tables = memoryTables(seed, { onWrite: () => { if (++writes === crashAt) throw new Error('崩溃'); } });
  const env = tempEnv(undefined, chatId ? { BOTMUX_CHAT_ID: chatId } : {});
  // om_none 不存在，om_other 在别的群，其余都在 oc_pay
  const lark = fakeLark((args) => {
    const id = args[2]?.split('/').at(-1);
    return args[0] === 'api' ? { items: id === 'om_none' ? [] : [{ message_id: id, chat_id: id === 'om_other' ? 'oc_other' : 'oc_pay', create_time: minuteOf(id) }] } : {};
  });
  const deps = { lark, tables, now: () => NOW };
  const run = async (...argv) => {
    const { code, out } = await runCli(['mine', ...argv], env, deps);
    assert.equal(code, out.ok ? 0 : 1);
    return out.ok ? out.data : out.error;
  };
  const w = {
    tables, env, deps, run, todos: tables.todos.rows, mine: tables.mine.rows,
    add: (item) => {
      const path = join(env.BUTLER_HOME, 'in.json');
      writeFileSync(path, JSON.stringify(item));
      return run('add', '--json', `@${path}`);
    },
    /** 第 n 次写入时崩溃 */
    crash: async (n, fn) => {
      [crashAt, writes] = [n, 0];
      assert.equal((await fn()).code, 'internal');
      crashAt = 0;
    },
  };
  return w;
}

const todo = (values = {}) => ({
  id: 'B-7K2M', title: '排查退款失败', source: '群消息', status: '进行中', chat_id: 'oc_pay', chat_name: '支付重构', owner_basis: '@我请求',
  message_ids: 'om_1', link: 'https://x/1', evidence: '什么原因', dispatch_count: 2, dispatched_at: 1, review_count: 2, ...values,
});
const mine = (values = {}) => ({ id: 'M-4T9X', title: '回复李强', kind: '待回复', status: '待处理', from_todo: 'B-7K2M', after_done: '完成', ...values });
const waiting = (mineValues, todoValues) => ({ todos: [todo({ status: '等我处理', mine_id: 'M-4T9X', ...todoValues })], mine: [mine(mineValues)] });

test('mine add：由管家待办转来，来源信息带过去，B 改为等我处理', async () => {
  for (const status of ['待派发', '进行中', '等别人']) {
    const w = world({ seed: { todos: [todo({ status })] } });
    const out = await w.add({ ...REPLY, after_done: '等别人', review_at: '2026-12-26 10:00' });
    assert.deepEqual(out, { result: 'created', id: w.mine[0].id, from_todo: 'B-7K2M', todo_status: '等我处理', existing: [] });
    assert.match(out.id, /^M-/);
    assertHas(w.mine[0], {
      status: '待处理', from_todo: 'B-7K2M', source: '群消息', chat_id: 'oc_pay', message_ids: 'om_1', link: 'https://x/1',
      evidence: '什么原因', owner_basis: '@我请求', draft: '渠道超时', after_done: '等别人', review_at: parseTime('2026-12-26 10:00'), reported_at: null,
    });
    assertHas(w.todos[0], { status: '等我处理', mine_id: out.id });
    assert.deepEqual(await w.add(REPLY), { ...out, result: 'existed' });
    assert.equal(w.mine.length, 1);
  }
});

test('mine add：参数和状态不对都不写', async () => {
  const cases = [
    [{ ...REPLY, draft: '' }], [{ ...REPLY, kind: '转交' }], [{ ...REPLY, reason: undefined }], [{ ...REPLY, chat_id: 'oc_pay' }], [{ ...REPLY, merge_into: 'B-7K2M' }],
    [{ ...REPLY, after_done: '等别人' }], [{ ...REPLY, review_at: '2026-12-26' }],
    [{ ...DECIDE, options: undefined }], [{ ...DECIDE, options: OPTIONS.slice(1) }], [{ ...DECIDE, options: [OPTIONS[1], OPTIONS[1]] }],
    [{ ...DECIDE, options: [OPTIONS[0], { ...OPTIONS[1], recommended: true }] }], [{ ...DECIDE, options: [OPTIONS[0], { ...OPTIONS[1], effect: '' }] }],
    [{ ...DECIDE, after_done: '等别人', review_at: '2026-12-26' }],
    [{ ...FROM_CHAT, evidence: '' }], [{ ...FROM_CHAT, kind: '待决定', options: OPTIONS }], [{ ...FROM_CHAT, after_done: '等别人', review_at: '2026-12-26' }], [[FROM_CHAT]],
    [REPLY, { source: '我直接派的' }],
    [REPLY, { status: '已完成' }, 'invalid_transition'], [REPLY, { status: '等我处理' }, 'invalid_transition'],
    [{ ...REPLY, from_todo: 'B-9999' }, {}, 'not_found'],
  ];
  for (const [input, values, code = 'invalid_args'] of cases) {
    const w = world({ seed: { todos: [todo(values)] } });
    assert.equal((await w.add(input)).code, code, JSON.stringify(input));
    assert.equal(w.mine.length, 0);
    assert.equal(w.todos[0].status, values?.status ?? '进行中');
  }
});

test('待决定的选项存成能直接读的文本；我直接派的可以转成待决定', async () => {
  const w = world({ seed: { todos: [todo({ source: '我直接派的', chat_id: null, message_ids: null })] } });
  await w.add(DECIDE);
  assertHas(w.mine[0], { source: '我直接派的', options: 'A 唯一索引（推荐）：要改表\nB Redis 锁：要处理锁过期' });
});

test('扫描直接记给我的：新建、去重、并入', async () => {
  const w = world({ seed: { todos: [todo({ message_ids: 'om_7' })] } });
  const created = await w.add(FROM_CHAT);
  assert.deepEqual(created, { result: 'created', id: w.mine[0].id, from_todo: null, todo_status: null, existing: [] });
  assertHas(w.mine[0], { source: '群消息', message_ids: 'om_1', from_todo: null, after_done: '完成', status: '待处理' });
  assert.deepEqual(await w.add(FROM_CHAT), { ...created, result: 'similar', id: null, existing: [{ id: created.id, title: '审批退款权限', status: '待处理' }] });
  assert.deepEqual((await w.add({ ...FROM_CHAT, message_id: 'om_7' })).existing.map((e) => e.id), ['B-7K2M']);
  for (let i = 0; i < 2; i++) assert.deepEqual(await w.add({ ...FROM_CHAT, message_id: 'om_2', merge_into: created.id }), { ...created, result: 'merged' });
  assert.equal(w.mine[0].message_ids, 'om_1\nom_2');
  assert.equal((await w.add({ ...FROM_CHAT, title: '另一件', new_reason: '同一条消息的另一件' })).result, 'created');
});

test('来源和依据的消息不存在、不在源群：不写', async () => {
  for (const id of ['om_none', 'om_other']) {
    const w = world({ seed: waiting({ chat_id: 'oc_pay', message_ids: 'om_1' }) });
    const before = structuredClone([w.todos, w.mine]);
    for (const out of [await w.add({ ...FROM_CHAT, message_id: id }), await w.run('update', 'M-4T9X', '--status', '已完成', '--evidence-message', id)]) {
      assert.equal(out.code, 'invalid_args');
      assert.match(out.message, new RegExp(id));
    }
    assert.deepEqual([w.todos, w.mine], before);
  }
});

test('转我中途崩溃：留下对账表第 1 行的状态，重跑补完', async () => {
  const w = world({ seed: { todos: [todo()] } });
  await w.crash(1, () => w.add(REPLY));
  assert.deepEqual([w.mine.length, w.todos[0].status], [0, '进行中']);
  await w.crash(2, () => w.add(REPLY));
  assert.deepEqual([w.mine[0].status, w.todos[0].status, w.todos[0].mine_id], ['待处理', '进行中', null]);
  const out = await w.add(REPLY);
  assert.deepEqual([out.result, out.id, w.mine.length], ['existed', w.mine[0].id, 1]);
  assertHas(w.todos[0], { status: '等我处理', mine_id: out.id });
});

test('mine update：四种结果', async () => {
  const cases = [
    [{}, ['--status', '已完成', '--result', '已回复'], { status: '已完成', result: '已回复', closed_reported_at: null }, { result: '已回复', closed_reported_at: NOW }],
    [{}, ['--status', '已完成', '--by-me'], { status: '已完成', close_evidence: '我说的', closed_reported_at: NOW }, { closed_reported_at: NOW }],
    [{ after_done: '等别人', review_at: 99, chat_id: 'oc_pay', message_ids: 'om_1' }, ['--status', '已完成', '--evidence-message', 'om_9'], { status: '等别人', review_at: 99, review_count: 0 }, { close_evidence: 'om_9', closed_reported_at: null }],
    [{ kind: '待决定' }, ['--status', '已完成', '--decision', '选 A', '--by-me'],
      { status: '进行中', decision: '选 A', dispatched_at: null, dispatch_count: 0, review_count: 0, closed_reported_at: null, progress: '2026-12-24 10:09 我的决定（M-4T9X）：选 A' },
      { result: '选 A', closed_reported_at: NOW }],
    [{ kind: '待决定' }, ['--status', '已取消', '--reason', '不做了'], { status: '已取消', result: '不做了', closed_reported_at: null }, { status: '已取消', result: '不做了', closed_reported_at: NOW }],
  ];
  for (const [values, args, wantTodo, wantMine] of cases) {
    const w = world({ seed: waiting(values) });
    const out = await w.run('update', 'M-4T9X', ...args);
    assert.deepEqual(out, { id: 'M-4T9X', status: w.mine[0].status, from_todo: 'B-7K2M', todo_status: wantTodo.status, reopened_from: null });
    assertHas(w.todos[0], wantTodo);
    assertHas(w.mine[0], { status: '已完成', ...wantMine });
  }
});

test('mine update：没有管家待办的，由 M 自己记汇报时间', async () => {
  for (const [flags, at] of [[[], null], [['--by-me'], NOW]]) {
    const w = world({ seed: { mine: [mine({ from_todo: null, kind: '亲自办' })] } });
    assertHas(await w.run('update', 'M-4T9X', '--status', '已完成', ...flags), { from_todo: null, todo_status: null });
    assert.equal(w.mine[0].closed_reported_at, at);
  }
});

test('mine update：参数和状态不对都不写', async () => {
  const cases = [
    [{ kind: '待决定' }, ['--status', '已完成'], 'invalid_args'],
    [{}, ['--status', '已完成', '--decision', '选 A'], 'invalid_args'],
    [{}, ['--status', '已完成', '--reason', 'x'], 'invalid_args'],
    [{}, ['--status', '已取消'], 'invalid_args'],
    [{}, ['--result', 'x'], 'invalid_args'],
    [{}, ['--status', '待处理'], 'invalid_transition'],
    [{ status: '已完成' }, ['--status', '已完成'], 'invalid_transition', { status: '已完成' }],
  ];
  for (const [values, args, code, todoValues] of cases) {
    const w = world({ seed: waiting(values, todoValues) });
    const before = structuredClone([w.todos, w.mine]);
    assert.equal((await w.run('update', 'M-4T9X', ...args)).code, code, args.join(' '));
    assert.deepEqual([w.todos, w.mine], before);
  }
});

test('处理完中途崩溃：留下对账表第 2 行的状态，重跑只补 M', async () => {
  for (const [values, args] of [
    [{ kind: '待决定' }, ['--status', '已完成', '--decision', '选 A']],
    [{}, ['--status', '已完成']],
    [{ after_done: '等别人', review_at: 99 }, ['--status', '已完成']],
    [{}, ['--status', '已取消', '--reason', '不用了']],
  ]) {
    const w = world({ seed: waiting(values) });
    const run = () => w.run('update', 'M-4T9X', ...args);
    await w.crash(1, run);
    assert.equal(w.todos[0].status, '等我处理');
    await w.crash(2, run);
    assert.equal(w.mine[0].status, '待处理');
    assert.notEqual(w.todos[0].status, '等我处理');
    assert.equal(w.todos[0].mine_id, 'M-4T9X');
    const after = structuredClone(w.todos[0]);
    assert.equal((await run()).status, args[1]);
    assert.deepEqual(w.todos[0], after);
    assert.equal(w.mine[0].status, args[1]);
  }
});

test('决定只写了一半时再转我：先补完旧的 M，再新建', async () => {
  const w = world({ seed: waiting({ kind: '待决定' }) });
  await w.crash(2, () => w.run('update', 'M-4T9X', '--status', '已完成', '--decision', '选 A'));
  const out = await w.add(REPLY);
  assert.equal(out.result, 'created');
  assertHas(w.mine[0], { status: '已完成', result: '选 A' });
  assert.equal(w.todos[0].mine_id, out.id);
});

test('转我只写了一半就处理 M：按已转给我处理', async () => {
  const w = world({ seed: { todos: [todo()], mine: [mine()] } });
  assert.equal((await w.run('update', 'M-4T9X', '--status', '已完成')).todo_status, '已完成');
  assert.equal(w.todos[0].mine_id, 'M-4T9X');
});

test('我在表格里关了待决定却没写结论：可以补上结论，崩溃后也能重跑', async () => {
  const w = world({ seed: waiting({ kind: '待决定', status: '已完成' }) });
  const run = () => w.run('update', 'M-4T9X', '--status', '已完成', '--decision', '选 A', '--by-me');
  await w.crash(2, run);
  assertHas(w.todos[0], { status: '进行中', decision: '选 A' });
  assert.equal((await run()).todo_status, '进行中');
  assertHas(w.mine[0], { result: '选 A', closed_reported_at: NOW });
  assert.equal((await run()).code, 'invalid_transition');
});

test('mine reopen：没有管家待办的直接改回；有的恢复 B 并新建一条', async () => {
  const alone = world({ seed: { mine: [mine({ from_todo: null, status: '已完成', result: 'x', reported_at: 5, closed_reported_at: 5 })] } });
  assert.deepEqual(await alone.run('reopen', 'M-4T9X', '--reason', '没解决'), { id: 'M-4T9X', status: '待处理', from_todo: null, todo_status: null, reopened_from: null });
  assertHas(alone.mine[0], { status: '待处理', result: null, closed_reported_at: null, reason: '2026-12-24 10:09 重开：没解决' });

  // B 已结束、B 还在办、我在表格里关了 M 而 B 停在等我处理
  for (const status of ['已完成', '进行中', '等别人', '等我处理']) {
    const w = world({ seed: waiting({ status: '已完成', draft: '拟稿', result: '回了', message_ids: 'om_1' }, { status, closed_reported_at: 5 }) });
    const out = await w.run('reopen', 'M-4T9X', '--reason', '没解决');
    assert.deepEqual(out, { id: w.mine[1].id, status: '待处理', from_todo: 'B-7K2M', todo_status: '等我处理', reopened_from: 'M-4T9X' });
    assertHas(w.mine[1], { title: '回复李强', kind: '待回复', draft: '拟稿', message_ids: 'om_1', result: null, reported_at: null });
    assertHas(w.mine[0], { status: '已完成', result: '回了' });
    assertHas(w.todos[0], { status: '等我处理', mine_id: out.id });
    if (status === '已完成') assert.equal(w.todos[0].closed_reported_at, null);
  }
});

test('自动关闭：重开之后，之前的消息不能再用，不管重开记在 M 还是 B', async () => {
  const from = { chat_id: 'oc_pay', message_ids: 'om_1' };
  const close = (w, id, message) => w.run('update', id, '--status', '已完成', '--evidence-message', message);
  // 没有 B
  const alone = world({ seed: { mine: [mine({ from_todo: null, kind: '亲自办', ...from })] } });
  assert.equal((await close(alone, 'M-4T9X', 'om_9')).status, '已完成');
  assert.equal((await close(alone, 'M-4T9X', 'om_9')).status, '已完成');
  assert.equal((await close(alone, 'M-4T9X', 'om_10')).code, 'invalid_transition');
  await alone.run('reopen', 'M-4T9X', '--reason', '没解决');
  for (const id of ['om_9', 'om_10']) assert.equal((await close(alone, 'M-4T9X', id)).code, 'invalid_args');
  assert.equal((await close(alone, 'M-4T9X', 'om_610')).status, '已完成');

  // 有 B：重开生成新编号；对 B 执行也一样
  for (const status of ['等我处理', '等别人']) {
    const w = world({ seed: waiting(from, from) });
    await close(w, 'M-4T9X', 'om_9');
    w.todos[0].status = status === '等别人' ? '等别人' : w.todos[0].status;
    const { id } = await w.run('reopen', 'M-4T9X', '--reason', '没解决');
    assert.equal((await close(w, id, 'om_9')).code, 'invalid_args');
    const { out } = await runCli(['todo', 'update', 'B-7K2M', '--status', '已取消', '--evidence-message', 'om_9'], w.env, w.deps);
    assert.equal(out.error.code, 'invalid_args');
    assert.equal((await close(w, id, 'om_610')).status, '已完成');
  }

  // 重开的是 B，之后才转成新的 M
  const later = world({ seed: { todos: [todo({ ...from, progress: '2026-12-24 10:09 重开：没解决' })] } });
  const { id } = await later.add(REPLY);
  assert.equal((await close(later, id, 'om_9')).code, 'invalid_args');
  assert.equal((await close(later, id, 'om_610')).status, '已完成');
});

test('自动关闭：待决定在群里给了结论，B 继续；崩溃后同一条依据重跑只补 M', async () => {
  const from = { chat_id: 'oc_pay', message_ids: 'om_1' };
  const w = world({ seed: waiting({ kind: '待决定', ...from }, from) });
  const run = () => w.run('update', 'M-4T9X', '--status', '已完成', '--decision', '选 A', '--evidence-message', 'om_9');
  await w.crash(2, run);
  assert.equal((await run()).todo_status, '进行中');
  assertHas(w.mine[0], { status: '已完成', result: '选 A', close_evidence: 'om_9', closed_reported_at: null });
  const after = structuredClone([w.todos, w.mine]);
  assert.equal((await run()).status, '已完成');
  assert.deepEqual([w.todos, w.mine], after);
});

test('mine reopen：没结束的、B 另有未结束 M 的都不行', async () => {
  assert.equal((await world({ seed: waiting() }).run('reopen', 'M-4T9X', '--reason', 'x')).code, 'invalid_transition');
  for (const status of ['等我处理', '已完成', '进行中']) {
    const seed = waiting({ status: '已完成' }, { status, mine_id: 'M-2F8H' });
    seed.mine.push(mine({ id: 'M-2F8H', title: '另一条' }));
    assert.equal((await world({ seed }).run('reopen', 'M-4T9X', '--reason', 'x')).code, 'invalid_transition');
  }
});

test('重开中途崩溃：每一步留下的状态都能接着跑完', async () => {
  const seed = waiting({ status: '已完成' }, { status: '已完成', dispatched_at: 5 });
  const run = (w) => w.run('reopen', 'M-4T9X', '--reason', '没解决');
  for (const [step, check] of [
    [2, (w) => assert.deepEqual([w.todos[0].status, w.todos[0].dispatched_at, w.mine.length], ['进行中', null, 1])],
    // 对账表第 1 行：M 待处理，B 未结束，B 的编号不是它
    [3, (w) => assert.deepEqual([w.todos[0].status, w.todos[0].mine_id, w.mine[1].status], ['进行中', 'M-4T9X', '待处理'])],
  ]) {
    const w = world({ seed });
    await w.crash(step, () => run(w));
    check(w);
    const out = await run(w);
    assert.equal(w.mine.length, 2);
    assert.deepEqual([out.id, out.reopened_from], [w.mine[1].id, 'M-4T9X']);
    assertHas(w.todos[0], { status: '等我处理', mine_id: out.id });
    assert.equal(w.todos[0].progress.match(/重开/g).length, 1);
  }
});

test('mine list：--open、--chat-id', async () => {
  const w = world({ seed: { mine: [mine({ chat_id: 'oc_pay', due: NOW }), mine({ id: 'M-2F8H', status: '已完成', chat_id: 'oc_pay' }), mine({ id: 'M-9C3D' })] } });
  const ids = async (...flags) => (await w.run('list', ...flags)).items.map((i) => i.id);
  assert.deepEqual(await ids(), ['M-4T9X', 'M-2F8H', 'M-9C3D']);
  assert.deepEqual(await ids('--open', '--chat-id', 'oc_pay'), ['M-4T9X']);
  const [item] = (await w.run('list')).items;
  assert.deepEqual([item.due, 'draft' in item], ['2026-12-24 10:09', false]);
});

test('办事群会话不能动别的群的待办', async () => {
  const seed = waiting({}, { work_chat_id: 'oc_shadow' });
  const w = world({ seed, chatId: 'oc_other' });
  assert.equal((await w.run('update', 'M-4T9X', '--status', '已完成')).code, 'not_work_chat');
  assert.equal((await w.run('reopen', 'M-4T9X', '--reason', 'x')).code, 'not_work_chat');
  assert.equal((await w.add(REPLY)).code, 'not_work_chat');
  assert.equal((await world({ seed, chatId: 'oc_shadow' }).run('update', 'M-4T9X', '--status', '已完成')).status, '已完成');
});
