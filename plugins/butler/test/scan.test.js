import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ButlerError } from '../lib/errors.js';
import { fakeLark, flag, memoryTables, runCli, sampleConfig, tempEnv } from './helpers.js';

const NOW = Date.UTC(2026, 11, 24, 2, 10);
const DAY = 24 * 3600 * 1000;
const group = (id, extra) => ({ chat_id: id, name: `群${id}`, external: false, ...extra });
const params = (args) => JSON.parse(flag(args, '--params'));

/**
 * @param {{mine: object[], butler?: object[]|Error, latest?: Record<string, number|Error>}} world
 */
function setup({ mine, butler = [], latest = {} }, seed = {}, { settings, pending, onWrite } = {}) {
  const env = tempEnv(sampleConfig({ settings }));
  if (pending) writeFileSync(join(env.BUTLER_HOME, 'pending-shadow.json'), JSON.stringify(pending));
  const world = { mine, butler, latest, now: NOW };
  const lark = fakeLark((args, as) => {
    if (args[1] === '+chat-list') {
      const chats = as === 'user' ? world.mine : world.butler;
      return Array.isArray(chats) ? { chats } : chats;
    }
    const p = params(args);
    const at = world.latest[p.container_id];
    if (at instanceof Error) return at;
    return { items: at ? [{ message_id: 'om_x', create_time: String(at) }] : [] };
  });
  const tables = memoryTables(seed, { onWrite });
  return {
    world, lark, tables,
    scan: () => runCli(['scan'], env, { lark, tables, now: () => world.now }),
    row: (id) => tables.chats.rows.find((r) => r.chat_id === id),
    probed: () => lark.calls.filter((c) => c.args[0] === 'api').map((c) => params(c.args).container_id),
  };
}
const ids = (r) => r.out.data.chats.map((c) => c.chat_id);

test('过滤忽略群、后台群、影子群、外部群；刷新「管家在群」和群名；返回的群标待续读', async () => {
  const s = setup({
    mine: [
      group('oc_a'), group('oc_ign'), group('oc_back'), group('oc_s1'), group('oc_s2'), group('oc_s3'),
      group('oc_u', { name: '[影子] 不确定' }), group('oc_ext', { external: true }), group('oc_b'), group('oc_a'),
    ],
    butler: [group('oc_a')],
    latest: { oc_a: NOW - 1000, oc_ext: NOW, oc_ign: NOW },
  }, {
    chats: [
      { chat_id: 'oc_a', chat_name: '旧名', watermark_ms: NOW - DAY },
      { chat_id: 'oc_b', chat_name: '群oc_b', watermark_ms: NOW - DAY, butler_in_chat: true },
      { chat_id: 'oc_ign', ignored: true },
    ],
    shadows: [{ shadow_chat_id: 'oc_s1', status: '使用中' }, { shadow_chat_id: 'oc_s2', status: '已失效' }],
  }, { pending: [{ key: 'x', shadow_chat_id: 'oc_s3', name: 'n' }, { key: 'y', shadow_chat_id: '', name: '[影子] 不确定' }] });
  const r = await s.scan();
  assert.deepEqual(r.out.data, {
    run_id: 'scan-20261224-1010', chats: [{ chat_id: 'oc_a', chat_name: '群oc_a', butler_in_chat: true }], deferred: 0, errors: [],
  });
  assert.deepEqual(s.probed(), ['oc_a', 'oc_b']);
  assert.deepEqual([s.row('oc_a').chat_name, s.row('oc_a').butler_in_chat, s.row('oc_a').unread], ['群oc_a', true, true]);
  assert.deepEqual([s.row('oc_b').butler_in_chat, s.row('oc_b').unread], [false, false]);
  assert.equal(s.tables.chats.rows.length, 3);
  const [run] = s.tables.runs.rows;
  assert.deepEqual([run.kind, run.started_at, run.finished_at, run.errors], ['扫描', NOW, null, null]);
  const probe = params(s.lark.calls.find((c) => c.args[0] === 'api').args);
  assert.deepEqual(probe, {
    container_id_type: 'chat', container_id: 'oc_a', only_thread_root_messages: true, sort_type: 'ByCreateTimeDesc', page_size: 1, start_time: String((NOW - DAY) / 1000),
  });
  assert.equal(flag(s.lark.calls.find((c) => c.as === 'bot').args, '--sort'), 'create_time');
});

test('include_external 打开时扫外部群', async () => {
  const s = setup({ mine: [group('oc_ext', { external: true })], latest: { oc_ext: NOW } }, {}, { settings: { include_external: true } });
  assert.deepEqual(ids(await s.scan()), ['oc_ext']);
});

test('新群的水位线第一次看到时就定好，之后不随时间后移', async () => {
  const s = setup({ mine: [group('oc_new'), group('oc_quiet')], latest: { oc_new: new Error('boom') } }, { chats: [] });
  await s.scan();
  assert.equal(s.row('oc_new').watermark_ms, NOW - 3 * DAY);
  assert.equal(s.row('oc_quiet').watermark_ms, NOW - 3 * DAY);
  assert.match(s.row('oc_new').chat_link, /openChatId=oc_new$/);
  s.world.now += 2 * DAY;
  s.world.latest = { oc_new: NOW - 2.5 * DAY };
  assert.deepEqual(ids(await s.scan()), ['oc_new']);
  assert.equal(s.row('oc_new').watermark_ms, NOW - 3 * DAY);
  assert.equal(s.tables.chats.rows.length, 2);
});

test('连续 miss_limit 个群没有新消息就停，有新消息时重新计数；探测失败不计入，标待续读并记错误', async () => {
  const s = setup({
    mine: ['oc_1', 'oc_2', 'oc_3', 'oc_4', 'oc_5', 'oc_6'].map((id) => group(id)),
    latest: { oc_2: NOW, oc_4: new ButlerError('lark_error', 'request timeout') },
  }, {}, { settings: { miss_limit: 2 } });
  const r = await s.scan();
  assert.deepEqual(s.probed(), ['oc_1', 'oc_2', 'oc_3', 'oc_4', 'oc_5']);
  assert.deepEqual(ids(r), ['oc_2']);
  const errors = [{ code: 'lark_error', chat_id: 'oc_4', message: 'request timeout' }];
  assert.deepEqual(r.out.data.errors, errors);
  assert.deepEqual(JSON.parse(s.tables.runs.rows[0].errors), errors);
  assert.equal(s.tables.runs.rows[0].finished_at, null);
  assert.deepEqual(s.tables.chats.rows.filter((x) => x.unread).map((x) => x.chat_id), ['oc_2', 'oc_4']);
});

test('待续读的群先处理，不受停止条件影响；排不上的计入 deferred 并标待续读；已读完的清掉标记', async () => {
  const old = NOW - DAY;
  const s = setup({
    mine: ['oc_1', 'oc_2', 'oc_3', 'oc_4'].map((id) => group(id)),
    latest: { oc_1: NOW, oc_2: NOW, oc_4: NOW },
  }, {
    chats: [
      { chat_id: 'oc_4', watermark_ms: old, unread: true },
      { chat_id: 'oc_3', watermark_ms: old, unread: true },
      { chat_id: 'oc_left', watermark_ms: old, unread: true },
    ],
  }, { settings: { max_chats: 2, miss_limit: 1 } });
  const r = await s.scan();
  assert.deepEqual(ids(r), ['oc_4', 'oc_1']);
  assert.equal(r.out.data.deferred, 1);
  assert.deepEqual(['oc_1', 'oc_2', 'oc_3', 'oc_4', 'oc_left'].map((id) => s.row(id).unread), [true, true, false, true, true]);
});

test('Bot 列群失败或没列全：保留原来的「管家在群」，记错误，继续扫描', async () => {
  for (const butler of [new ButlerError('lark_error', 'timeout'), { chats: [], has_more: true }]) {
    const s = setup({ mine: [group('oc_a')], butler, latest: { oc_a: NOW } }, { chats: [{ chat_id: 'oc_a', watermark_ms: 1, butler_in_chat: true }] });
    const r = await s.scan();
    assert.equal(r.out.data.chats[0].butler_in_chat, true);
    assert.equal(s.row('oc_a').butler_in_chat, true);
    assert.equal(r.out.data.errors[0].code, 'lark_error');
    assert.equal(JSON.parse(s.tables.runs.rows[0].errors).length, 1);
  }
});

test('授权失效：日志写错误和结束时间，返回失败，水位线不动', async () => {
  const expired = new ButlerError('auth_required', 'token 过期', { type: 'authentication', code: 99991677 });
  const listing = setup({ mine: expired });
  const a = await listing.scan();
  assert.deepEqual([a.code, a.out.error.code], [1, 'auth_required']);
  assert.equal(listing.tables.runs.rows[0].finished_at, NOW);
  assert.deepEqual(JSON.parse(listing.tables.runs.rows[0].errors), [{ code: 'auth_required', message: 'token 过期' }]);
  const probing = setup({ mine: [group('oc_a'), group('oc_b')], latest: { oc_a: expired } });
  assert.equal((await probing.scan()).out.error.code, 'auth_required');
  assert.deepEqual(probing.probed(), ['oc_a']);
  assert.equal(probing.tables.runs.rows[0].finished_at, NOW);
});

test('单个群不让读（230027）只跳过这个群；所有群都不让读才算授权失效', async () => {
  const denied = new ButlerError('auth_required', '无权限', { type: 'authorization', code: 230027 });
  const s = setup({ mine: [group('oc_a'), group('oc_b')], latest: { oc_a: denied, oc_b: NOW } });
  const r = await s.scan();
  assert.deepEqual(ids(r), ['oc_b']);
  assert.equal(r.out.data.errors[0].chat_id, 'oc_a');
  const all = setup({ mine: [group('oc_a')], latest: { oc_a: denied } });
  assert.equal((await all.scan()).out.error.code, 'auth_required');
});

test('同一分钟再扫一次用新的 run_id', async () => {
  const s = setup({ mine: [] });
  assert.equal((await s.scan()).out.data.run_id, 'scan-20261224-1010');
  assert.equal((await s.scan()).out.data.run_id, 'scan-20261224-1010-2');
});
