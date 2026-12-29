import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseTime } from '../lib/time.js';
import { scanTimeBetween } from '../lib/report.js';
import { fakeLark, memoryTables, runCli, tempEnv } from './helpers.js';

const at = (text) => parseTime(`2026-12-${text}`);
const NOW = at('24 10:40');
/** 正常的最近一次扫描，免得每个用例都报 scan_overdue */
const SCAN = { run_id: 'scan-1', kind: '扫描', started_at: at('24 09:10'), finished_at: at('24 09:14') };

function world(seed = {}, { state, env = tempEnv(), onWrite, lark = fakeLark() } = {}) {
  const tables = memoryTables({ runs: [SCAN], ...seed }, { onWrite });
  const statePath = join(env.BUTLER_HOME, 'state.json');
  if (state) writeFileSync(statePath, JSON.stringify(state));
  const w = {
    now: NOW,
    env,
    tables,
    state: () => JSON.parse(readFileSync(statePath, 'utf8')),
    run: async (...argv) => {
      const { out } = await runCli(['report', ...argv], env, { lark, tables, now: () => w.now });
      return out.ok ? out.data : out.error;
    },
  };
  return w;
}

const ids = (list) => list.map((x) => x.id);
const keys = async (w) => (await w.run('list')).errors.map((e) => e.key);

test('new 和 closed：只列没告诉过的；M 和 B 都结束时只列 B', async () => {
  const w = world({
    todos: [
      { id: 'B-2222', title: '甲', status: '已完成', result: 'r' }, { id: 'B-3333', title: '乙', status: '已完成', closed_reported_at: 1 },
      { id: 'B-4444', title: '丙', status: '等别人' }, { id: 'B-6666', title: '丁', status: '待派发', source: '我直接派的' },
    ],
    mine: [
      { id: 'M-2222', title: '新', kind: '待回复', status: '待处理' }, { id: 'M-3333', title: '旧', kind: '亲自办', status: '待处理', reported_at: 1 },
      { id: 'M-4444', title: 'B 也结束', kind: '待回复', status: '已完成', from_todo: 'B-2222' },
      { id: 'M-6666', title: 'B 继续', kind: '待回复', status: '已完成', from_todo: 'B-4444', close_evidence: 'om_7' },
      { id: 'M-7777', title: '没有 B', kind: '亲自办', status: '已取消' },
      { id: 'M-8888', title: '报过了', kind: '亲自办', status: '已取消', closed_reported_at: 1 },
    ],
  });
  const out = await w.run('list');
  assert.deepEqual(out.new, [{ id: 'M-2222', kind: '待回复', title: '新' }]);
  assert.deepEqual(ids(out.closed), ['B-2222', 'M-6666', 'M-7777']);
  assert.deepEqual(out.closed[1], { id: 'M-6666', status: '已完成', title: 'B 继续', result: null, close_evidence: 'om_7', evidence_link: null });
  assert.deepEqual([out.ask, out.errors], [[], []]);

  const args = ['done', '--new', 'M-2222', '--closed', 'B-2222,M-6666,B-4444'];
  // B-4444 没有结束，不标
  assert.deepEqual(await w.run(...args), { new: 1, closed: 2, ask: 0, joined: 0, errors: 0 });
  assert.deepEqual(await w.run(...args), { new: 0, closed: 0, ask: 0, joined: 0, errors: 0 });
  const after = await w.run('list');
  assert.deepEqual([ids(after.new), ids(after.closed)], [[], ['M-7777']]);
});

test('report done：编号写错时一条都不标', async () => {
  const w = world({ mine: [{ id: 'M-2222', title: '新', kind: '待回复', status: '待处理' }] });
  assert.equal((await w.run('done', '--new', 'M-2222,M-9999', '--errors', 'x')).code, 'not_found');
  assert.equal((await w.run('done', '--new', 'B-2222')).code, 'invalid_args');
  assert.equal((await w.run('push')).code, 'invalid_args');
  assert.equal(w.tables.mine.rows[0].reported_at, null);
  assert.deepEqual(await w.run('done'), { new: 0, closed: 0, ask: 0, joined: 0, errors: 0 });
});

test('ask：关了没写结论的 M、问过但没定群的 B，每天一次', async () => {
  const w = world({
    todos: [
      { id: 'B-2222', title: 'x', status: '等我处理', mine_id: 'M-2222' },
      { id: 'B-9D4K', title: '列服务', status: '待派发', source: '我直接派的' }, { id: 'B-3333', title: '没问过', status: '待派发', source: '我直接派的' },
    ],
    mine: [{ id: 'M-2222', title: '选哪个', kind: '待决定', status: '已完成', from_todo: 'B-2222', closed_reported_at: 1 }],
  }, { state: { asked: { 'B-9D4K': '2026-12-23' }, error_reported: {} } });
  const out = await w.run('list');
  assert.deepEqual([ids(out.ask), out.closed], [['M-2222', 'B-9D4K'], []]);
  assert.ok(out.ask.every((a) => a.title && a.message));
  assert.equal((await w.run('done', '--ask', 'M-2222,B-9D4K')).ask, 2);
  assert.deepEqual((await w.run('list')).ask, []);
  w.now = at('25 09:40');
  assert.deepEqual(ids((await w.run('list')).ask), ['M-2222', 'B-9D4K']);
  w.tables.todos.rows[1].work_chat_id = 'oc_shadow';
  w.tables.mine.rows[0].result = '选 A';
  assert.deepEqual((await w.run('list')).ask, []);
});

test('errors：昨晚最后一次巡检之后的错误，第二天补报一次；昨晚报过的不再报', async () => {
  const errors = JSON.stringify([{ code: 'lark_error', chat_id: 'oc_a', message: 'x' }]);
  const runs = [{ ...SCAN, started_at: at('23 19:10'), errors }, SCAN];
  const w = world({ runs });
  assert.deepEqual(await keys(w), ['oc_a:lark_error']);
  await w.run('done', '--errors', 'oc_a:lark_error');
  assert.deepEqual(await keys(w), []);

  const reported = { state: { asked: {}, error_reported: { 'oc_a:lark_error': '2026-12-23' } } };
  assert.deepEqual(await keys(world({ runs }, reported)), []);
  // 今天又出了同一种错误，照常报
  assert.deepEqual(await keys(world({ runs: [runs[0], { ...SCAN, errors }] }, reported)), ['oc_a:lark_error']);
});

test('重开 B 之后不再报旧的 M；标记写到一半崩溃后重跑能补完', async () => {
  const seed = () => ({
    todos: [{ id: 'B-2222', title: '甲', status: '已完成' }],
    mine: [{ id: 'M-2222', title: '旧', kind: '待回复', status: '已完成', from_todo: 'B-2222' }],
  });
  const reopen = (w) => runCli(['todo', 'update', 'B-2222', '--status', '进行中', '--reason', 'x'], w.env, { lark: fakeLark(), tables: w.tables, now: () => NOW });
  const w = world(seed());
  assert.deepEqual(await w.run('done', '--closed', 'B-2222'), { new: 0, closed: 1, ask: 0, joined: 0, errors: 0 });
  await reopen(w);
  assert.deepEqual((await w.run('list')).closed, []);

  for (const step of [1, 2]) {
    let writes = 0;
    const c = world(seed(), { onWrite: () => { if (++writes === step) throw new Error('崩溃'); } });
    assert.equal((await c.run('done', '--closed', 'B-2222')).code, 'internal');
    assert.deepEqual(ids((await c.run('list')).closed), ['B-2222']);
    assert.equal((await c.run('done', '--closed', 'B-2222')).closed, 1);
    await reopen(c);
    assert.deepEqual((await c.run('list')).closed, []);
  }

  // 我亲口说结束的 B 不经过 report done
  const said = seed();
  said.todos[0].closed_reported_at = 1;
  const s = world(said);
  await reopen(s);
  assert.deepEqual((await s.run('list')).closed, []);
});

test('errors：只看近 24 小时的日志，同一个群的同一种错误每天一次', async () => {
  const error = (message, chat = 'oc_pay') => ({ code: 'lark_error', chat_id: chat, message });
  const w = world({
    chats: [{ chat_id: 'oc_pay', chat_name: '支付重构' }],
    runs: [
      { ...SCAN, started_at: at('23 10:39'), finished_at: 1, errors: JSON.stringify([error('昨天的', 'oc_old')]) },
      { ...SCAN, started_at: at('24 00:00'), errors: JSON.stringify([error('第一次'), { code: 'auth_required', message: '授权失效' }]) },
      { ...SCAN, errors: JSON.stringify([error('第二次')]) },
      { run_id: 'p', kind: '巡检', started_at: at('24 09:40'), errors: '手工改坏了' },
    ],
  });
  assert.deepEqual((await w.run('list')).errors, [
    { key: 'oc_pay:lark_error', message: '「支付重构」：第二次' }, { key: 'auth_required', message: '授权失效' }, { key: 'internal', message: '手工改坏了' },
  ]);
  assert.equal((await w.run('done', '--errors', 'oc_pay:lark_error,auth_required')).errors, 2);
  assert.equal((await w.run('done', '--errors', 'oc_pay:lark_error')).errors, 0);
  assert.deepEqual(await keys(w), ['internal']);
  assert.deepEqual(w.state().error_reported, { 'oc_pay:lark_error': '2026-12-24', auth_required: '2026-12-24' });
});

test('scan_overdue：只累计 9 到 20 点，早上第一次扫描前不误报', async () => {
  assert.equal(scanTimeBetween(at('23 19:10'), at('24 09:40')) / 60_000, 90);
  assert.equal(scanTimeBetween(at('22 08:00'), at('24 23:00')) / 3600_000, 33);
  const w = world({ runs: [{ ...SCAN, started_at: at('23 19:10') }] });
  for (const [now, expected] of [['23 23:30', []], ['24 08:00', []], ['24 09:40', []], ['24 10:40', []], ['24 11:40', ['scan_overdue']]]) {
    w.now = at(now);
    assert.deepEqual(await keys(w), expected, now);
  }
  await w.run('done', '--errors', 'scan_overdue');
  w.now = at('24 12:40');
  assert.deepEqual(await keys(w), []);
  w.now = at('25 09:40');
  assert.deepEqual(await keys(w), ['scan_overdue']);
});

test('从没扫描过：从第一次巡检算起', async () => {
  assert.deepEqual(await keys(world({ runs: [] })), []);
  assert.deepEqual(await keys(world({ runs: [{ kind: '巡检', started_at: at('23 18:00') }, { kind: '巡检', started_at: at('24 10:00') }] })), ['scan_overdue']);
});

test('scan_unfinished：最近一次扫描超过 1 小时没结束', async () => {
  const run = (started, finished = null) => ({ run_id: `scan-${started}`, kind: '扫描', started_at: at(started), finished_at: finished });
  assert.deepEqual(await keys(world({ runs: [run('24 09:10')] })), ['scan_unfinished']);
  assert.deepEqual(await keys(world({ runs: [run('24 10:00')] })), []);
  assert.deepEqual(await keys(world({ runs: [run('24 07:00'), run('24 09:10', 1)] })), []);
});

test('没有配置：只报 not_initialized，当天一次；report done 不依赖配置', async () => {
  const w = world({}, { env: tempEnv(null) });
  const out = await w.run('list');
  assert.deepEqual(out.errors.map((e) => e.key), ['not_initialized']);
  assert.match(out.errors[0].message, /初始化管家/);
  assert.equal((await w.run('done', '--errors', 'not_initialized')).errors, 1);
  assert.deepEqual(await w.run('list'), { new: [], closed: [], ask: [], joined: [], errors: [] });
  assert.equal((await w.run('done', '--new', 'M-2222')).code, 'not_initialized');
  // 北京时间 25 日 00:30，UTC 还是 24 日
  w.now = at('25 00:30');
  assert.deepEqual(await keys(w), ['not_initialized']);
});

test('closed 带依据：自动关的有结果和依据链接，取不到用群链接；我说的、手工关的没有链接', async () => {
  const ended = (id, values) => ({ id, title: id, kind: '待回复', status: '已完成', chat_id: 'oc_pay', ...values });
  const lark = fakeLark((args) => (args[2].endsWith('/om_9')
    ? { items: [{ message_id: 'om_9', chat_id: 'oc_pay', thread_id: 'omt_1', thread_message_position: 2 }] } : new Error('timeout')));
  const w = world({ mine: [
    ended('M-2222', { result: '已回复', close_evidence: 'om_9', created_at: 1 }), ended('M-3333', { close_evidence: 'om_8', created_at: 2 }),
    ended('M-4444', { close_evidence: '我说的；om_9', created_at: 3 }), ended('M-6666', { created_at: 4 }),
  ] }, { lark });
  const { closed } = await w.run('list');
  assert.deepEqual(closed[0].result, '已回复');
  assert.match(closed[0].evidence_link, /thread\/open\?openthreadid=omt_1&.*thread_position=2$/);
  assert.deepEqual(closed.slice(1).map((c) => c.evidence_link), ['https://applink.feishu.cn/client/chat/open?openChatId=oc_pay', null, null]);
  assert.equal(lark.calls.filter((c) => c.args[2].endsWith('/om_9')).length, 1);
});
