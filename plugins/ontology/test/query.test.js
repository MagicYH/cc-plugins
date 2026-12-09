import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTable, CELL } from '../lib/table.js';
import { fakeBase, flag, tempEnv, runCli } from './helpers.js';

/** init 一个假 base 并写入一组 PSM 领域数据，返回 {env, base, cli}。 */
async function setup() {
  const env = tempEnv();
  const base = fakeBase();
  await runCli(['init'], env, { run: base.run });
  const config = JSON.parse(readFileSync(env.ONTOLOGY_CONFIG, 'utf8'));
  const T = Object.fromEntries(Object.keys(config.types).map((t) => [t, createTable(base.run, config.base_token, config.types[t])]));
  const ok = ['有效'];
  const [li] = await T.Person.batchCreate([{ 'sys.name': '李雷', 'sys.oid': 'per_00000001', 'sys.state': ok, 'prop.feishu_user': [{ id: 'ou_1', name: '李雷' }] }]);
  const [db, cache] = await T.Resource.batchCreate([
    { 'sys.name': 'mysql:payment_db', 'sys.oid': 'res_00000001', 'sys.state': ok, 'prop.kind': ['MySQL'] },
    { 'sys.name': 'redis:risk_cache', 'sys.oid': 'res_00000002', 'sys.state': ok, 'prop.kind': ['Redis'] },
  ]);
  const [pay, risk, checkout, old, web] = await T.PSM.batchCreate([
    { 'sys.name': 'payment.core.api', 'sys.oid': 'psm_00000001', 'sys.state': ok, 'sys.aliases': '支付核心\npayment.core', 'prop.status': ['在线'], 'prop.kind': ['RPC'], 'prop.idc': ['lf', 'hl'], 'prop.region': ['cn'] },
    { 'sys.name': 'risk.gateway.api', 'sys.oid': 'psm_00000002', 'sys.state': ok, 'prop.status': ['在线'], 'prop.kind': ['RPC'], 'prop.idc': ['sgcisa'], 'prop.region': ['i18n-bd'] },
    { 'sys.name': 'checkout.web.api', 'sys.oid': 'psm_00000003', 'sys.state': ok, 'prop.status': ['下线中'], 'prop.kind': ['HTTP'] },
    { 'sys.name': 'payment.core.old', 'sys.oid': 'psm_00000004', 'sys.state': ['已合并'], 'sys.merged_into': 'psm_00000001' },
    { 'sys.name': 'mobile.web.bff', 'sys.oid': 'psm_00000005', 'sys.state': ok, 'prop.status': ['在线'], 'prop.kind': ['HTTP'] },
  ]);
  const L = CELL.writeLink;
  await T.PSM.batchUpdate({
    [pay]: { 'link.calls': L([risk]), 'link.dependsOn': L([db]) },
    [risk]: { 'link.dependsOn': L([cache]) },
    [checkout]: { 'link.calls': L([pay]) },
    [web]: { 'link.calls': L([pay, risk]) },
    [old]: { 'link.calls': L([pay]) },
  });
  await T.Person.batchUpdate({ [li]: { 'link.owns': L([pay, risk]) } });
  const prov = createTable(base.run, config.base_token, config.system.provenance);
  await prov.batchCreate([{ summary: 'psm_00000001 新建', oid: 'psm_00000001', op: ['新建'], source_kind: ['对话'], excerpt: 'payment.core 依赖 payment_db', confidence: 0.9 }]);
  base.calls.length = 0;
  const cli = (...argv) => runCli(argv, env, { run: base.run });
  return { env, base, cli };
}

test('get：属性、正反向关系（含同表反向 calledBy）、跳过已合并', async () => {
  const { cli } = await setup();
  const { code, out } = await cli('get', 'psm_00000001');
  assert.equal(code, 0, JSON.stringify(out));
  const d = out.data;
  assert.equal(d.name, 'payment.core.api');
  assert.equal(d.type, 'PSM');
  assert.deepEqual(d.aliases, ['支付核心', 'payment.core']);
  assert.equal(d.properties.status, '在线');
  assert.equal(d.record_id, undefined);
  const brief = (list) => list.map(({ oid, name }) => ({ oid, name }));
  assert.deepEqual(brief(d.links.ownedBy), [{ oid: 'per_00000001', name: '李雷' }]);
  assert.deepEqual(brief(d.links.calls), [{ oid: 'psm_00000002', name: 'risk.gateway.api' }]);
  assert.deepEqual(d.links.calledBy.map((x) => x.oid).sort(), ['psm_00000003', 'psm_00000005']);
  assert.deepEqual(brief(d.links.dependsOn), [{ oid: 'res_00000001', name: 'mysql:payment_db' }]);
  // 测试数据没有核实记录：对象和关系都标「未核实」
  assert.deepEqual(d.stale, { unverified: true });
  assert.deepEqual(d.links.calls[0].stale, { unverified: true });
  assert.equal(d.link_verified, undefined, '内部缓存不输出');
  assert.equal(d.provenance, undefined);

  const person = await cli('get', 'per_00000001');
  assert.deepEqual(person.out.data.properties.feishu_user, { id: 'ou_1', name: '李雷' });
  assert.deepEqual(person.out.data.links.owns.map((x) => x.oid), ['psm_00000001', 'psm_00000002']);
});

test('get：已合并的跟随到保留对象；--provenance 列出溯源', async () => {
  const { cli } = await setup();
  const { out } = await cli('get', 'psm_00000004', '--provenance');
  assert.equal(out.data.oid, 'psm_00000001');
  assert.deepEqual(out.data.merged_from, ['psm_00000004']);
  assert.equal(out.data.provenance.length, 1);
  assert.equal(out.data.provenance[0].excerpt, 'payment.core 依赖 payment_db');
  assert.equal(out.data.provenance[0].op, '新建');

  const missing = await cli('get', 'psm_zzzzzzzz');
  assert.equal(missing.out.error.code, 'not_found');
  const bad = await cli('get', 'payment.core.api');
  assert.equal(bad.out.error.code, 'invalid_args');
});

test('search --q：服务端按名称和别名的片段 or 粗筛，本地打分排序，跳过已合并', async () => {
  const { cli, base } = await setup();
  const { out } = await cli('search', '--type', 'PSM', '--q', 'payment.core');
  const filter = JSON.parse(flag(base.calls.find((c) => c[1] === '+record-list'), '--filter-json'));
  assert.equal(filter.logic, 'or');
  assert.deepEqual(filter.conditions.map((c) => c[2]), ['payment', 'payment', 'core', 'core']);
  assert.equal(out.data.total, 1);
  assert.deepEqual(out.data.objects.map((o) => [o.oid, o.score]), [['psm_00000001', 1]]);

  const alias = await cli('search', '--type', 'PSM', '--q', '支付核心');
  assert.equal(alias.out.data.objects[0].oid, 'psm_00000001');

  const api = await cli('search', '--type', 'PSM', '--q', 'api', '--limit', '1');
  assert.equal(api.out.data.total, 3);
  assert.equal(api.out.data.objects.length, 1);
  assert.equal(api.out.data.truncated, true);
});

test('search --where：没有 --q 时下推服务端；有 --q 时本地筛；关键词太短时全表读取后本地按子串过滤', async () => {
  const { cli, base } = await setup();
  const online = await cli('search', '--type', 'PSM', '--where', 'status=在线,kind=HTTP');
  const filter = JSON.parse(flag(base.calls.at(-1), '--filter-json'));
  assert.deepEqual(filter, { logic: 'and', conditions: [[filter.conditions[0][0], 'intersects', ['在线']], [filter.conditions[1][0], 'intersects', ['HTTP']]] });
  assert.deepEqual(online.out.data.objects.map((o) => o.oid), ['psm_00000005']);

  const mixed = await cli('search', '--type', 'PSM', '--q', 'api', '--where', 'status=下线中');
  assert.deepEqual(mixed.out.data.objects.map((o) => o.oid), ['psm_00000003']);

  base.calls.length = 0;
  const short = await cli('search', '--type', 'Person', '--q', '李');
  assert.equal(flag(base.calls[0], '--filter-json'), undefined);
  assert.deepEqual(short.out.data.objects.map((o) => o.oid), ['per_00000001']);

  // 多选属性（idc）：服务端 intersects，本地按包含判断
  const hl = await cli('search', '--type', 'PSM', '--where', 'idc=hl');
  assert.deepEqual(hl.out.data.objects.map((o) => o.oid), ['psm_00000001']);
  const sg = await cli('search', '--type', 'PSM', '--q', 'api', '--where', 'region=i18n-bd');
  assert.deepEqual(sg.out.data.objects.map((o) => o.oid), ['psm_00000002']);

  const bad = await cli('search', '--type', 'PSM', '--where', 'nope=1');
  assert.equal(bad.out.error.code, 'invalid_args');
  const badType = await cli('search', '--type', 'Service');
  assert.match(badType.out.error.message, /可用：Person、PSM/);
});

test('traverse：usedBy.calledBy 影响面分析，from 记录来源；同表反向不经过已合并对象', async () => {
  const { cli } = await setup();
  const { code, out } = await cli('traverse', 'res_00000001', '--path', 'usedBy.calledBy');
  assert.equal(code, 0, JSON.stringify(out));
  assert.deepEqual(out.data.start, { oid: 'res_00000001', type: 'Resource', name: 'mysql:payment_db' });
  const [h1, h2] = out.data.hops;
  assert.deepEqual(h1.objects.map(({ oid, name, from }) => ({ oid, name, from })), [{ oid: 'psm_00000001', name: 'payment.core.api', from: ['res_00000001'] }]);
  assert.deepEqual(h1.objects[0].edges, [{ from: 'res_00000001', verified_at: null, stale: { unverified: true } }]);
  assert.deepEqual(h2.objects.map((o) => [o.oid, o.from]).sort(), [['psm_00000003', ['psm_00000001']], ['psm_00000005', ['psm_00000001']]]);
});

test('traverse：多跳正向、limit 截断、空结果后续跳不再调用、步名不合法', async () => {
  const { cli, base } = await setup();
  const two = await cli('traverse', 'psm_00000005', '--path', 'calls.dependsOn');
  assert.deepEqual(two.out.data.hops[0].objects.map((o) => o.oid), ['psm_00000001', 'psm_00000002']);
  assert.deepEqual(two.out.data.hops[1].objects.map((o) => [o.oid, o.from]), [['res_00000001', ['psm_00000001']], ['res_00000002', ['psm_00000002']]]);

  const limited = await cli('traverse', 'per_00000001', '--path', 'owns', '--limit', '1');
  assert.equal(limited.out.data.hops[0].count, 2);
  assert.equal(limited.out.data.hops[0].truncated, true);
  assert.equal(limited.out.data.hops[0].objects.length, 1);

  base.calls.length = 0;
  const empty = await cli('traverse', 'res_00000002', '--path', 'resourceTodos.assignedTo');
  assert.deepEqual(empty.out.data.hops.map((h) => h.count), [0, 0]);
  assert.ok(!base.calls.some((c) => c[1] === '+record-get'));

  const bad = await cli('traverse', 'psm_00000001', '--path', 'usedBy');
  assert.equal(bad.out.error.code, 'invalid_args');
  const noPath = await cli('traverse', 'psm_00000001');
  assert.match(noPath.out.error.message, /--path/);
});

test('schema：输出 schema 和每个类型可走的步', async () => {
  const { cli } = await setup();
  const { out } = await cli('schema');
  assert.equal(out.data.schema.base_name, 'Ontology');
  assert.deepEqual(out.data.steps.Resource.map((s) => s.step), ['usedBy', 'resourceTodos']);
});
