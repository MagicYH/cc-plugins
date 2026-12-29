import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { muteStates } from '../lib/chat.js';
import { ButlerError } from '../lib/errors.js';
import { fakeLark, fakeMute, flag, isMuteCall, memoryTables, runCli, sampleConfig, tempEnv } from './helpers.js';

const NOW = Date.UTC(2026, 11, 24, 2, 10);
const DAY = 24 * 3600 * 1000;
const group = (id, extra) => ({ chat_id: id, name: `群${id}`, external: false, ...extra });
const params = (args) => JSON.parse(flag(args, '--params'));

/**
 * @param {{mine: object[], butler?: object[]|Error, latest?: Record<string, number|Error>, muted?: string[]|Error, left?: string[]}} world
 */
function setup({ mine, butler = [], latest = {}, muted = [], left = [] }, seed = {}, { settings, pending, onWrite, config } = {}) {
  const env = tempEnv(sampleConfig({ settings, ...config }));
  if (pending) writeFileSync(join(env.BUTLER_HOME, 'pending-shadow.json'), JSON.stringify(pending));
  const world = { mine, butler, latest, muted, left, now: NOW };
  const lark = fakeLark((args, as) => {
    if (args[1] === '+chat-list') {
      const chats = as === 'user' ? world.mine : world.butler;
      if (!Array.isArray(chats)) return chats;
      if (args.includes('--page-all')) return { chats };
      const from = Number(flag(args, '--page-token') ?? 0);
      const to = from + Number(flag(args, '--page-size'));
      return { chats: chats.slice(from, to), has_more: to < chats.length, page_token: to < chats.length ? String(to) : '' };
    }
    if (args[1] === 'chats') return { external: world.external?.includes(flag(args, '--chat-id')) ?? false };
    if (isMuteCall(args)) return world.muted instanceof Error ? world.muted : fakeMute(args, world);
    const p = params(args);
    const at = world.latest[p.container_id];
    if (at instanceof Error) return at;
    return { items: at ? [{ message_id: 'om_x', create_time: String(at) }] : [] };
  });
  const tables = memoryTables(seed, { onWrite });
  return {
    world, lark, tables,
    state: () => JSON.parse(readFileSync(join(env.BUTLER_HOME, 'state.json'), 'utf8')),
    saveState: (state) => writeFileSync(join(env.BUTLER_HOME, 'state.json'), JSON.stringify(state)),
    scan: () => runCli(['scan'], env, { lark, tables, now: () => world.now }),
    row: (id) => tables.chats.rows.find((r) => r.chat_id === id),
    probed: () => lark.calls.filter((c) => c.args[1] === 'GET').map((c) => params(c.args).container_id),
  };
}
const ids = (r) => r.out.data.chats.map((c) => c.chat_id);

test('过滤忽略群、后台群、影子群、外部群；刷新「管家在群」；返回的群标待续读', async () => {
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
  assert.deepEqual([s.row('oc_a').butler_in_chat, s.row('oc_a').unread], [true, true]);
  assert.deepEqual([s.row('oc_b').butler_in_chat, s.row('oc_b').unread], [false, false]);
  assert.equal(s.tables.chats.rows.length, 3);
  const [run] = s.tables.runs.rows;
  assert.deepEqual([run.kind, run.started_at, run.finished_at, run.errors], ['扫描', NOW, null, null]);
  const probe = params(s.lark.calls.find((c) => c.args[1] === 'GET').args);
  assert.deepEqual(probe, {
    container_id_type: 'chat', container_id: 'oc_a', only_thread_root_messages: true, sort_type: 'ByCreateTimeDesc', page_size: 1, start_time: String((NOW - DAY) / 1000),
  });
  assert.equal(flag(s.lark.calls.find((c) => c.as === 'bot').args, '--sort'), 'create_time');
});

test('include_external 打开时扫外部群', async () => {
  const s = setup({ mine: [group('oc_ext', { external: true })], latest: { oc_ext: NOW } }, {}, { settings: { include_external: true } });
  assert.deepEqual(ids(await s.scan()), ['oc_ext']);
});

test('只给有新消息或探测失败的群建行；水位线建行时就定好，之后不随时间后移', async () => {
  const s = setup({ mine: [group('oc_new'), group('oc_quiet')], latest: { oc_new: new Error('boom') } }, { chats: [] });
  await s.scan();
  assert.equal(s.row('oc_new').watermark_ms, NOW - 3 * DAY);
  assert.equal(s.row('oc_new').chat_group, 'oc_new');
  assert.equal(s.row('oc_quiet'), undefined);
  s.world.now += 2 * DAY;
  s.world.latest = { oc_new: NOW - 2.5 * DAY };
  assert.deepEqual(ids(await s.scan()), ['oc_new']);
  assert.equal(s.row('oc_new').watermark_ms, NOW - 3 * DAY);
  assert.equal(s.tables.chats.rows.length, 1);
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

test('待续读的群先处理，不受停止条件影响；排不上的计入 deferred 并标待续读；已读完的、已退出的清掉标记', async () => {
  const old = NOW - DAY;
  const s = setup({
    mine: ['oc_1', 'oc_2', 'oc_3', 'oc_4'].map((id) => group(id)),
    latest: { oc_1: NOW, oc_2: NOW, oc_4: NOW },
    left: ['oc_left'],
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
  assert.deepEqual(['oc_1', 'oc_2', 'oc_3', 'oc_4', 'oc_left'].map((id) => s.row(id).unread), [true, true, false, true, false]);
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

test('免打扰的群整个跳过：不探测、不建行，欠着的也不再续读；忽略的群不查', async () => {
  const s = setup({
    mine: [group('oc_m1'), group('oc_m2'), group('oc_a'), group('oc_ign')],
    latest: { oc_m1: NOW, oc_m2: NOW, oc_a: NOW, oc_ign: NOW },
    muted: ['oc_m1', 'oc_m2'],
  }, { chats: [{ chat_id: 'oc_m2', watermark_ms: NOW - 9 * DAY, unread: true }, { chat_id: 'oc_ign', ignored: true, unread: true }] }, { settings: { miss_limit: 1 } });
  assert.deepEqual(ids(await s.scan()), ['oc_a']);
  assert.deepEqual(s.probed(), ['oc_a']);
  assert.deepEqual([s.row('oc_m1'), s.row('oc_m2').unread, s.row('oc_ign').unread], [undefined, false, true]);
  assert.ok(s.lark.calls.filter((c) => isMuteCall(c.args)).every((c) => c.as === 'user' && !flag(c.args, '--data').includes('oc_ign')));

  // 取消免打扰：最多回看 3 天，不翻出静音期间的积压
  s.world.muted = [];
  s.world.latest = { oc_m2: NOW };
  assert.deepEqual(ids(await s.scan()), ['oc_m2']);
  assert.equal(s.row('oc_m2').watermark_ms, NOW - 3 * DAY);
});

test('查免打扰失败：本轮失败、什么群都不读；查不到状态的群跳过并记错误', async () => {
  const s = setup({ mine: [group('oc_a')], latest: { oc_a: NOW }, muted: new ButlerError('lark_error', '限频') });
  assert.equal((await s.scan()).out.error.code, 'lark_error');
  assert.deepEqual([s.probed(), s.tables.chats.rows, s.tables.runs.rows[0].finished_at], [[], [], NOW]);
  const odd = setup({ mine: [group('oc_a'), group('oc_b')], latest: { oc_a: NOW, oc_b: NOW }, left: ['oc_a'] });
  const r = await odd.scan();
  assert.deepEqual([ids(r), odd.probed()], [['oc_b'], ['oc_b']]);
  assert.match(r.out.data.errors[0].message, /1 个群查不到是否免打扰/);
});

test('查免打扰时批里有无效的群 ID：去掉它重查其余的；没点名是哪个时照常报错', async () => {
  const lark = fakeLark((args) => {
    const ids = JSON.parse(flag(args, '--data')).chat_ids;
    const bad = ids.filter((id) => id.includes('bad'));
    if (bad.length) return new ButlerError('lark_error', 'x', { type: 'api', code: 99992356, message: `not a valid {open_chat_id}. Invalid ids: [${bad.slice(0, 2).join(' ')}] .` });
    if (ids.includes('oc_vague')) return new ButlerError('lark_error', 'x', { type: 'api', code: 99992356, message: 'not a valid {open_chat_id}' });
    return { items: ids.map((id) => ({ chat_id: id, is_muted: false })) };
  });
  assert.deepEqual([...(await muteStates(lark.user, ['oc_a', 'oc_bad1', 'oc_b', 'x-bad', 'oc_bad2'])).keys()], ['oc_a', 'oc_b']);
  assert.equal((await muteStates(lark.user, ['oc_bad1'])).size, 0);
  await assert.rejects(muteStates(lark.user, ['oc_vague']));
});

test('5000 个群：没有新消息时只看第一页；免打扰的很多时最多看 10 页；飞书调用次数有上限', async () => {
  const many = Array.from({ length: 5000 }, (_, i) => group(`oc_${i}`));
  const rows = many.map((c) => ({ chat_id: c.chat_id, watermark_ms: NOW - DAY }));
  const quiet = setup({ mine: many, latest: { oc_3: NOW } }, { chats: rows });
  assert.deepEqual(ids(await quiet.scan()), ['oc_3']);
  assert.equal(quiet.probed().length, 15);
  assert.equal(quiet.lark.calls.length, 1 + 1 + 1 + 15);
  const muted = setup({ mine: many, muted: many.map((c) => c.chat_id) }, { chats: rows });
  assert.deepEqual(ids(await muted.scan()), []);
  assert.equal(muted.lark.calls.length, 1 + 10 + 10);
});

test('欠着的群多于名额：满了就不再探测，仍标着待续读', async () => {
  const chats = Array.from({ length: 50 }, (_, i) => ({ chat_id: `oc_${i}`, watermark_ms: NOW - DAY + i, unread: true }));
  const s = setup({ mine: chats.map((c) => group(c.chat_id)), latest: Object.fromEntries(chats.map((c) => [c.chat_id, NOW])) }, { chats }, { settings: { max_chats: 7 } });
  const r = await s.scan();
  assert.deepEqual(ids(r), chats.slice(0, 7).map((c) => c.chat_id));
  assert.deepEqual([r.out.data.deferred, s.probed().length, s.tables.chats.rows.filter((x) => x.unread).length], [43, 7, 50]);
});

test('停扫超过 3 天后恢复：没有行的群从上次成功扫描的时间往回看', async () => {
  const s = setup({ mine: [group('oc_a')] });
  await s.scan();
  s.world.now = NOW + 10 * DAY;
  s.world.latest = { oc_a: NOW + DAY };
  assert.deepEqual(ids(await s.scan()), ['oc_a']);
  assert.equal(s.row('oc_a').watermark_ms, NOW);
});

test('欠着的群不在活跃的前几页时，单独核对是不是外部群', async () => {
  const s = setup({ mine: [], latest: { oc_x: NOW, oc_y: NOW } }, { chats: [
    { chat_id: 'oc_x', chat_name: 'X', watermark_ms: NOW - DAY, unread: true }, { chat_id: 'oc_y', chat_name: 'Y', watermark_ms: NOW - DAY, unread: true },
  ] });
  s.world.external = ['oc_x'];
  const r = await s.scan();
  assert.deepEqual([ids(r), s.probed(), s.row('oc_x').unread, r.out.data.chats[0].chat_name], [['oc_y'], ['oc_y'], false, 'Y']);
});

test('探测期间被提交或忽略的群：水位线不回退，忽略不被改掉', async () => {
  const s = setup({ mine: [group('oc_a'), group('oc_b')], latest: { oc_a: NOW, oc_b: NOW } }, {
    chats: [{ chat_id: 'oc_a', watermark_ms: NOW - DAY }, { chat_id: 'oc_b', watermark_ms: NOW - DAY }],
  });
  const { listIn } = s.tables.chats;
  let calls = 0;
  s.tables.chats.listIn = (...args) => {
    if (++calls === 2) {
      s.row('oc_a').watermark_ms = NOW - 5;
      s.row('oc_b').ignored = true;
    }
    return listIn(...args);
  };
  await s.scan();
  assert.equal(s.row('oc_a').watermark_ms, NOW - 5);
  assert.equal(s.row('oc_b').unread, false);
});

test('表格还没有群组列：照常扫描，并提示去补', async () => {
  const { tables } = sampleConfig();
  delete tables.chats.fields.chat_group;
  const s = setup({ mine: [group('oc_a')], latest: { oc_a: NOW } }, {}, { config: { tables } });
  const r = await s.scan();
  assert.deepEqual(ids(r), ['oc_a']);
  assert.equal(r.out.data.errors[0].code, 'table_outdated');
  assert.match(r.out.data.errors[0].message, /群档案\.群组.*初始化管家/);
});

test('待续读的群不在活跃列表、群组列也空着：按群 ID 查到群名，仍认得出是影子群', async () => {
  const s = setup({ mine: [], latest: { oc_s: NOW, oc_x: NOW } }, {
    chats: [{ chat_id: 'oc_s', watermark_ms: NOW - DAY, unread: true }, { chat_id: 'oc_x', watermark_ms: NOW - DAY, unread: true }],
  }, { pending: [{ key: 'y', shadow_chat_id: '', name: '[影子] 不确定' }] });
  const user = s.lark.user;
  s.lark.user = async (args) => (args[1] === 'chats' ? { name: args.at(-1) === 'oc_s' ? '[影子] 不确定' : '支付' } : user(args));
  const r = await s.scan();
  assert.deepEqual([ids(r), r.out.data.chats[0].chat_name], [['oc_x'], '支付']);
});

test('进群记录：审批通过的要告诉我；被移出去的以后不再拉', async () => {
  const s = setup({
    mine: [group('oc_new'), group('oc_out'), group('oc_old')], butler: [group('oc_new')],
  }, { chats: [{ chat_id: 'oc_old', watermark_ms: 1, butler_in_chat: true }] });
  const record = (status) => ({ status, at: NOW - 1000, reported: true });
  s.saveState({ joins: { oc_new: record('pending'), oc_out: record('joined'), oc_wait: record('pending') } });
  await s.scan();
  const { joins } = s.state();
  assert.deepEqual(Object.fromEntries(Object.entries(joins).map(([k, v]) => [k, [v.status, v.reported]])), {
    oc_new: ['joined', false], oc_out: ['left', true], oc_wait: ['pending', true], oc_old: ['left', true],
  });
});
