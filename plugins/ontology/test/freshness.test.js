import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CELL } from '../lib/table.js';
import { readRow } from '../lib/objects.js';
import { loadSystemTemplate } from '../lib/config.js';
import { staleness, ttlDays, validateFreshness } from '../lib/freshness.js';
import { initBase, writeTemp, runCli, PEOPLE } from './helpers.js';

const SYSTEM = loadSystemTemplate().tables;
const OK = ['有效'];
const L = CELL.writeLink;
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-08-01T10:00:00Z');

/**
 * 假 base：李雷（负责 payment.core.api）、韩梅梅、payment.core.api（依赖 payment_db、调用 risk.gateway.api）、
 * risk.gateway.api、mysql:payment_db、redis:pay_cache。cli(at, ...argv) 在指定时间运行命令。
 */
async function setup() {
  const c = await initBase();
  const { T } = c;
  c.base.state.people.push(...PEOPLE);
  const [li, han] = await T.Person.batchCreate([
    { 'sys.name': '李雷', 'sys.oid': 'per_00000001', 'sys.key': 'ou_li', 'prop.feishu_user': [{ id: 'ou_li' }], 'sys.state': OK },
    { 'sys.name': '韩梅梅', 'sys.oid': 'per_00000002', 'sys.key': 'ou_han', 'prop.feishu_user': [{ id: 'ou_han' }], 'sys.state': OK },
  ]);
  const [db, cache] = await T.Resource.batchCreate([
    { 'sys.name': 'mysql:payment_db', 'sys.oid': 'res_00000001', 'sys.key': 'mysql:payment_db', 'sys.state': OK },
    { 'sys.name': 'redis:pay_cache', 'sys.oid': 'res_00000002', 'sys.key': 'redis:pay_cache', 'sys.state': OK },
  ]);
  const [pay, risk] = await T.PSM.batchCreate([
    { 'sys.name': 'payment.core.api', 'sys.oid': 'psm_00000001', 'sys.key': 'payment.core.api', 'sys.state': OK, 'prop.status': ['在线'] },
    { 'sys.name': 'risk.gateway.api', 'sys.oid': 'psm_00000002', 'sys.key': 'risk.gateway.api', 'sys.state': OK, 'prop.status': ['在线'] },
  ]);
  await T.PSM.batchUpdate({ [pay]: { 'link.dependsOn': L([db]), 'link.calls': L([risk]) } });
  await T.Person.batchUpdate({ [li]: { 'link.owns': L([pay]) } });
  c.ids = { li, han, db, cache, pay, risk };
  c.at = (ms, ...argv) => runCli(argv, c.env, { run: c.base.run, now: () => ms });
  c.ingestAt = (ms, input) => c.at(ms, 'ingest', '--file', writeTemp(c.env, `in-${Math.random()}.json`, input));
  c.rows = async (key) => (await c.S[key].list()).map((r) => ({ record_id: r.record_id, ...readRow(SYSTEM[key].fields, r) }));
  c.row = async (type, oid) => (await T[type].findBy('sys.oid', oid))[0];
  c.cache = async (type, oid) => JSON.parse((await c.row(type, oid)).cells['sys.link_verified'] ?? '{}');
  return c;
}

const mention = (evidence, confidence = 0.9) => ({
  objects: [{ ref: 'p', type: 'PSM', name: 'payment.core.api', match: 'psm_00000001', confidence, evidence }],
  links: [{ type: 'dependsOn', from: 'p', to: 'res_00000001', confidence, evidence }],
});

test('freshness：校验声明、按类型和关系取过期天数、过期判定', () => {
  const schema = { types: { PSM: {} }, links: { owns: {} }, freshness: { default_days: 30, types: { PSM: 10 }, links: { owns: 5 } } };
  assert.deepEqual(validateFreshness(schema), []);
  assert.equal(ttlDays(schema, 'types', 'PSM'), 10);
  assert.equal(ttlDays(schema, 'links', 'owns'), 5);
  assert.equal(ttlDays(schema, 'types', 'Other'), 30);
  assert.equal(ttlDays({}, 'types', 'PSM'), 180, '没有 freshness 时缺省 180 天');
  assert.deepEqual(validateFreshness({ ...schema, freshness: { types: { Nope: 1 }, links: { owns: -1 } } }), ['freshness.types.Nope：不是已定义的类型', 'freshness.links.owns 需要非负数字']);
  assert.deepEqual(staleness(null, 10, T0), { unverified: true });
  assert.equal(staleness(new Date(T0).toISOString(), 10, T0 + 10 * DAY), null);
  assert.deepEqual(staleness(new Date(T0).toISOString(), 10, T0 + 12.5 * DAY), { age_days: 12, ttl_days: 10 });
});

test('再确认：新 run 再次提到已有对象和关系时刷新核实时间；同一 run 重跑不变；低置信不续期', async () => {
  const c = await setup();
  const first = await c.ingestAt(T0, mention('payment.core.api 依赖 payment_db'));
  assert.equal(first.code, 0, JSON.stringify(first.out));
  assert.deepEqual(first.out.data.reconfirmed, {
    objects: [{ ref: 'p', oid: 'psm_00000001', name: 'payment.core.api' }],
    links: [{ item: 'links[0]', type: 'dependsOn', from: 'psm_00000001', to: 'res_00000001' }],
  });
  assert.equal((await c.row('PSM', 'psm_00000001')).cells['sys.verified_at'], T0);
  assert.deepEqual(await c.cache('PSM', 'psm_00000001'), { dependsOn: { res_00000001: new Date(T0).toISOString() } });
  assert.deepEqual((await c.rows('provenance')).map((p) => [p.op, p.field, p.value]), [['再确认', '', null], ['再确认', 'dependsOn', 'res_00000001']]);

  // 同一输入重跑：什么都不写
  const again = await c.ingestAt(T0 + DAY, mention('payment.core.api 依赖 payment_db'));
  assert.deepEqual(again.out.data.reconfirmed, { objects: [], links: [] });
  assert.equal((await c.rows('provenance')).length, 2);
  assert.equal((await c.row('PSM', 'psm_00000001')).cells['sys.verified_at'], T0);

  // 新的对话再次提到：刷新
  const T1 = T0 + 30 * DAY;
  const later = await c.ingestAt(T1, mention('支付核心还在用 payment_db'));
  assert.equal(later.out.data.reconfirmed.links.length, 1);
  assert.equal((await c.row('PSM', 'psm_00000001')).cells['sys.verified_at'], T1);
  assert.deepEqual(await c.cache('PSM', 'psm_00000001'), { dependsOn: { res_00000001: new Date(T1).toISOString() } });
  assert.equal((await c.row('PSM', 'psm_00000001')).cells['sys.source_count'], 4);

  // 含糊的一句话（低置信）：进候选，不续期
  const vague = await c.ingestAt(T1 + DAY, mention('好像 payment 还连着那个库', 0.5));
  assert.deepEqual(vague.out.data.reconfirmed, { objects: [], links: [] });
  assert.equal((await c.row('PSM', 'psm_00000001')).cells['sys.verified_at'], T1);
});

test('新建对象和新关系记核实时间；查询标注过期：对象、关系、traverse 的边、search', async () => {
  const c = await setup();
  const { out } = await c.ingestAt(T0, {
    objects: [{ ref: 'w', type: 'Person', name: '王五', match: 'new', confidence: 0.9 }],
    links: [{ type: 'owns', from: 'w', to: 'psm_00000002', confidence: 0.9 }],
  });
  const wang = out.data.written.objects[0].oid;
  assert.equal((await c.row('Person', wang)).cells['sys.verified_at'], T0);
  assert.deepEqual(await c.cache('Person', wang), { owns: { psm_00000002: new Date(T0).toISOString() } });

  // owns 过期天数 90（示例 schema），PSM 默认 180：100 天后关系过期、对象没过期
  const fresh = await c.at(T0 + 10 * DAY, 'get', wang);
  assert.equal(fresh.out.data.verified_at, new Date(T0).toISOString());
  assert.equal(fresh.out.data.stale, undefined);
  assert.equal(fresh.out.data.links.owns[0].stale, undefined);
  const now = T0 + 100 * DAY;
  const g = await c.at(now, 'get', wang);
  assert.equal(g.out.data.stale, undefined);
  assert.deepEqual(g.out.data.links.owns[0], { oid: 'psm_00000002', name: 'risk.gateway.api', verified_at: new Date(T0).toISOString(), stale: { age_days: 100, ttl_days: 90 } });
  // 反向看同一条关系：缓存在 from 端（王五）
  const psm = await c.at(now, 'get', 'psm_00000002');
  assert.deepEqual(psm.out.data.links.ownedBy[0].stale, { age_days: 100, ttl_days: 90 });
  assert.deepEqual(psm.out.data.stale, { unverified: true }, '测试数据里的 PSM 没有核实记录');

  const t = await c.at(now, 'traverse', wang, '--path', 'owns');
  assert.deepEqual(t.out.data.hops[0].objects[0].edges, [{ from: wang, verified_at: new Date(T0).toISOString(), stale: { age_days: 100, ttl_days: 90 } }]);
  const s = await c.at(now, 'search', '--type', 'Person', '--q', '王五');
  assert.equal(s.out.data.objects[0].verified_at, new Date(T0).toISOString());
  const s2 = await c.at(T0 + 200 * DAY, 'search', '--type', 'Person', '--q', '王五');
  assert.deepEqual(s2.out.data.objects[0].stale, { age_days: 200, ttl_days: 180 });
});

test('变更操作：unlink / replace / set_status 一律进候选，不改对象表；不成立的直接拒绝', async () => {
  const c = await setup();
  const { code, out } = await c.ingestAt(T0, {
    objects: [{ ref: 'h', type: 'Person', name: '韩梅梅', match: 'per_00000002', confidence: 0.9 }],
    ops: [
      { op: 'unlink', type: 'dependsOn', from: 'psm_00000001', to: 'res_00000001', confidence: 0.9, evidence: 'payment.core.api 已经不依赖 payment_db 了' },
      { op: 'replace', type: 'owns', keep: { to: 'psm_00000001' }, new: 'h', confidence: 0.9, evidence: 'payment.core.api 转给了韩梅梅' },
      { op: 'set_status', oid: 'psm_00000002', value: '已下线', confidence: 0.95, evidence: 'risk.gateway.api 已经下线了' },
      { op: 'unlink', type: 'usedBy', from: 'res_00000002', to: 'psm_00000001', confidence: 0.9 },
      { op: 'set_status', oid: 'psm_00000001', value: '在线', confidence: 0.9 },
      { op: 'set_status', oid: 'psm_00000001', value: '没了', confidence: 0.9 },
      { op: 'replace', type: 'owns', keep: { to: 'psm_00000001' }, old: 'per_00000002', new: 'h', confidence: 0.9 },
    ],
  });
  assert.equal(code, 0, JSON.stringify(out));
  assert.deepEqual(out.data.candidates.map((x) => [x.item, x.reason, x.summary]), [
    ['ops[0]', '变更待确认', '解除关系 payment.core.api —依赖资源→ mysql:payment_db'],
    ['ops[1]', '变更待确认', '替换 payment.core.api 的负责人：现有全部 → 韩梅梅'],
    ['ops[2]', '变更待确认', '改状态 risk.gateway.api.状态：在线 → 已下线'],
  ]);
  assert.deepEqual(out.data.rejected.map((r) => [r.item, r.code]), [
    ['ops[3]', 'not_found'], ['ops[4]', 'no_change'], ['ops[5]', 'schema_violation'], ['ops[6]', 'not_found'],
  ]);
  const cands = await c.rows('candidates');
  assert.ok(cands.every((x) => x.kind === '变更' && x.status === '待确认'));
  assert.deepEqual(CELL.readLink((await c.row('PSM', 'psm_00000001')).cells['link.dependsOn']), [c.ids.db], '没执行');
  assert.deepEqual(JSON.parse(cands[1].content), {
    kind: 'change', op: 'replace', link: 'owns',
    keep: { side: 'to', type: 'PSM', oid: 'psm_00000001', name: 'payment.core.api' }, old: null,
    new: { type: 'Person', oid: 'per_00000002', name: '韩梅梅' }, source: { kind: '对话', url: null },
  });
});

test('accept 变更候选：解除关系（反向列同步、缓存删除）、替换负责人、改状态；溯源记对应操作', async () => {
  const c = await setup();
  await c.at(T0, 'confirm', '--json', JSON.stringify([{ link: 'owns', from: 'per_00000001', to: 'psm_00000001' }, { link: 'dependsOn', from: 'psm_00000001', to: 'res_00000001' }]));
  const { out } = await c.ingestAt(T0, {
    ops: [
      { op: 'unlink', type: 'dependsOn', from: 'psm_00000001', to: 'res_00000001', confidence: 0.9 },
      { op: 'replace', type: 'ownedBy', keep: { from: 'psm_00000001' }, new: 'per_00000002', confidence: 0.9, evidence: '转给了韩梅梅' },
      { op: 'set_status', oid: 'psm_00000002', value: '已下线', confidence: 0.95 },
    ],
  });
  const ids = out.data.candidates.map((x) => x.record_id);
  const T1 = T0 + DAY;
  const acc = await c.at(T1, 'accept', ...ids);
  assert.equal(acc.code, 0, JSON.stringify(acc.out));
  assert.ok(acc.out.data.results.every((r) => r.accepted), JSON.stringify(acc.out.data.results));

  const pay = await c.row('PSM', 'psm_00000001');
  assert.deepEqual(CELL.readLink(pay.cells['link.dependsOn']), []);
  assert.deepEqual(CELL.readLink((await c.row('Resource', 'res_00000001')).cells['link.usedBy']), [], '反向列同步');
  assert.equal(JSON.parse(pay.cells['sys.link_verified']).dependsOn, undefined, '缓存删除');
  assert.deepEqual(CELL.readLink(pay.cells['link.ownedBy']), [c.ids.han], '负责人换成韩梅梅');
  assert.deepEqual(CELL.readLink((await c.row('Person', 'per_00000001')).cells['link.owns']), []);
  assert.deepEqual(await c.cache('Person', 'per_00000001'), {});
  assert.deepEqual(await c.cache('Person', 'per_00000002'), { owns: { psm_00000001: new Date(T1).toISOString() } });
  const risk = await c.row('PSM', 'psm_00000002');
  assert.deepEqual(risk.cells['prop.status'], ['已下线']);
  assert.equal(risk.cells['sys.verified_at'], T1);

  const prov = (await c.rows('provenance')).filter((p) => p.run_id.startsWith('acc_'));
  assert.deepEqual(prov.map((p) => [p.op, p.oid, p.field, p.value]).sort(), [
    ['替换', 'per_00000002', 'owns', 'psm_00000001'],
    ['解除关系', 'per_00000001', 'owns', 'psm_00000001'],
    ['解除关系', 'psm_00000001', 'dependsOn', 'res_00000001'],
    ['改状态', 'psm_00000002', 'status', '已下线'],
  ].sort());
  assert.ok(prov.every((p) => p.mode === '人工采纳'));
  assert.equal(prov.find((p) => p.op === '替换').excerpt, '转给了韩梅梅');
  assert.ok((await c.rows('candidates')).every((x) => x.status === '已采纳'));
});

test('unlink 命令：同表 calls 和跨表关系、反向名、不存在的关系报错；confirm 刷新对象和关系', async () => {
  const c = await setup();
  const u = await c.at(T0, 'unlink', '--json', JSON.stringify([
    { link: 'calledBy', from: 'psm_00000002', to: 'psm_00000001' },
    { link: 'owns', from: 'per_00000001', to: 'psm_00000001' },
    { link: 'owns', from: 'per_00000002', to: 'psm_00000001' },
    { link: 'nope', from: 'per_00000002', to: 'psm_00000001' },
  ]));
  assert.equal(u.code, 0, JSON.stringify(u.out));
  const [calls, owns, absent, bad] = u.out.data.results;
  assert.deepEqual(calls, { op: 'unlink', link: 'calls', from: 'psm_00000001', to: 'psm_00000002' });
  assert.equal(owns.op, 'unlink');
  assert.equal(absent.unchanged, true);
  assert.match(bad.error, /关系「nope」不在 schema 里/);
  assert.deepEqual(CELL.readLink((await c.row('PSM', 'psm_00000001')).cells['link.calls']), []);
  assert.deepEqual(CELL.readLink((await c.row('PSM', 'psm_00000001')).cells['link.ownedBy']), []);
  assert.deepEqual((await c.rows('provenance')).map((p) => p.op), ['解除关系', '解除关系']);

  const T1 = T0 + 5 * DAY;
  const cf = await c.at(T1, 'confirm', '--json', JSON.stringify([
    { oid: 'psm_00000002' },
    { link: 'usedBy', from: 'res_00000001', to: 'psm_00000001' },
    { link: 'calls', from: 'psm_00000001', to: 'psm_00000002' },
  ]));
  const [o, l, missing] = cf.out.data.results;
  assert.deepEqual(o, { oid: 'psm_00000002', confirmed: true });
  assert.deepEqual(l, { link: 'dependsOn', from: 'psm_00000001', to: 'res_00000001', confirmed: true });
  assert.match(missing.error, /不存在/);
  assert.equal((await c.row('PSM', 'psm_00000002')).cells['sys.verified_at'], T1);
  assert.deepEqual(await c.cache('PSM', 'psm_00000001'), { dependsOn: { res_00000001: new Date(T1).toISOString() } });
  assert.deepEqual((await c.rows('provenance')).filter((p) => p.op === '人工确认').map((p) => p.mode), ['人工采纳', '人工采纳']);
});

test('check --stale：过期和未核实的对象与关系、--type / --link 过滤、--limit、重复唯一标识', async () => {
  const c = await setup();
  await c.at(T0, 'confirm', '--json', JSON.stringify([{ oid: 'psm_00000001' }, { link: 'owns', from: 'per_00000001', to: 'psm_00000001' }]));
  await c.T.PSM.batchCreate([{ 'sys.name': 'Payment.Core.API', 'sys.oid': 'psm_00000009', 'sys.key': 'payment.core.api', 'sys.state': OK }]);
  const now = T0 + 100 * DAY;
  const all = await c.at(now, 'check');
  assert.equal(all.code, 0, JSON.stringify(all.out));
  const d = all.out.data;
  assert.ok(!d.stale_objects.items.some((x) => x.oid === 'psm_00000001'), '100 天没超过 PSM 的 180 天');
  assert.ok(d.stale_objects.items.every((x) => x.stale.unverified));
  // 未核实的排在前面，其余按过期天数
  assert.deepEqual(d.stale_links.items.at(-1), { link: 'owns', from: { oid: 'per_00000001', name: '李雷' }, to: { oid: 'psm_00000001', name: 'payment.core.api' }, verified_at: new Date(T0).toISOString(), stale: { age_days: 100, ttl_days: 90 } });
  assert.deepEqual(d.stale_links.items.slice(0, -1).map((x) => [x.link, x.stale.unverified]).sort(), [['calls', true], ['dependsOn', true]]);
  assert.deepEqual(d.duplicate_keys, [{ type: 'PSM', key: 'payment.core.api', oids: ['psm_00000001', 'psm_00000009'] }]);

  const onlyLink = await c.at(now, 'check', '--stale', '--link', 'ownedBy');
  assert.deepEqual(onlyLink.out.data.stale_objects.total, 0);
  assert.deepEqual(onlyLink.out.data.stale_links.items.map((x) => x.link), ['owns']);
  const byType = await c.at(now, 'check', '--type', 'Resource', '--limit', '1');
  assert.deepEqual(byType.out.data.stale_objects, { total: 2, truncated: true, items: [byType.out.data.stale_objects.items[0]] });
  assert.deepEqual(byType.out.data.stale_links.items.map((x) => x.link), ['dependsOn']);
  const bad = await c.at(now, 'check', '--rebuild-verified', '--stale');
  assert.equal(bad.code, 1);
});

test('check --rebuild-verified：按溯源里每条现有关系最近一次被确认的时间重建缓存，跟随合并链', async () => {
  const c = await setup();
  await c.S.provenance.batchCreate([
    { summary: 'a', oid: 'per_00000001', op: ['加关系'], field: 'owns', value: 'psm_00000001', time: T0 },
    { summary: 'b', oid: 'per_00000001', op: ['再确认'], field: 'owns', value: 'psm_00000001', time: T0 + DAY },
    { summary: 'c', oid: 'psm_00000001', op: ['设属性'], field: 'status', value: '在线', time: T0 + 2 * DAY },
    // 指向已合并对象的确认记录，按合并链算到保留对象上
    { summary: 'd', oid: 'psm_00000001', op: ['加关系'], field: 'dependsOn', value: 'res_00000008', time: T0 + 3 * DAY },
    { summary: 'e', oid: 'psm_00000001', op: ['解除关系'], field: 'calls', value: 'psm_00000002', time: T0 + 4 * DAY },
  ]);
  await c.T.Resource.batchCreate([{ 'sys.name': 'payment_db', 'sys.oid': 'res_00000008', 'sys.state': ['已合并'], 'sys.merged_into': 'res_00000001' }]);
  await c.T.PSM.batchUpdate({ [c.ids.pay]: { 'sys.link_verified': '{"calls":{"psm_00000002":"2020-01-01T00:00:00.000Z"}}' } });
  const { code, out } = await c.at(T0, 'check', '--rebuild-verified');
  assert.equal(code, 0, JSON.stringify(out));
  assert.deepEqual(out.data, { objects_updated: 2, links_verified: 2, links_unverified: 1 });
  assert.deepEqual(await c.cache('Person', 'per_00000001'), { owns: { psm_00000001: new Date(T0 + DAY).toISOString() } });
  assert.deepEqual(await c.cache('PSM', 'psm_00000001'), { dependsOn: { res_00000001: new Date(T0 + 3 * DAY).toISOString() } }, '只解除过的 calls 按未核实');
  const again = await c.at(T0, 'check', '--rebuild-verified');
  assert.equal(again.out.data.objects_updated, 0);
});

test('merge 搬「关系核实」缓存：引用方改指向保留对象，被合并对象自己的缓存并入', async () => {
  const c = await setup();
  const [dup] = await c.T.PSM.batchCreate([{ 'sys.name': 'payment.core', 'sys.oid': 'psm_00000003', 'sys.state': OK, 'sys.verified_at': T0 + 9 * DAY,
    'link.dependsOn': L([c.ids.cache]), 'sys.link_verified': JSON.stringify({ dependsOn: { res_00000002: new Date(T0).toISOString() } }) }]);
  await c.T.Person.batchUpdate({ [c.ids.han]: { 'link.owns': L([dup]), 'sys.link_verified': JSON.stringify({ owns: { psm_00000003: new Date(T0 + DAY).toISOString() } }) } });
  const { code, out } = await c.at(T0, 'merge', 'psm_00000003', '--into', 'psm_00000001');
  assert.equal(code, 0, JSON.stringify(out));
  assert.deepEqual(await c.cache('Person', 'per_00000002'), { owns: { psm_00000001: new Date(T0 + DAY).toISOString() } });
  assert.deepEqual(await c.cache('PSM', 'psm_00000001'), { dependsOn: { res_00000002: new Date(T0).toISOString() } });
  assert.equal((await c.row('PSM', 'psm_00000001')).cells['sys.verified_at'], T0 + 9 * DAY);
});

test('示例 schema 带 freshness 默认值', () => {
  const schema = JSON.parse(readFileSync(new URL('../config/ontology.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(schema.freshness, { default_days: 180, types: { Pipeline: 365 }, links: { owns: 90, dependsOn: 180, calls: 180, deployedBy: 365 } });
});
