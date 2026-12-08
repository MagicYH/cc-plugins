import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CELL } from '../lib/table.js';
import { readRow } from '../lib/objects.js';
import { loadSystemTemplate } from '../lib/config.js';
import { initBase, writeTemp } from './helpers.js';

const SYSTEM = loadSystemTemplate().tables;
const OK = ['有效'];
const L = CELL.writeLink;

async function setup() {
  const ctx = await initBase();
  const { T } = ctx;
  // 假通讯录：王五唯一；李雷同名两人（「李雷」新建时进「人员未消歧」候选）
  ctx.base.state.people.push(
    { open_id: 'ou_wang', localized_name: '王五', department: '账务' },
    { open_id: 'ou_li1', localized_name: '李雷', department: '支付' },
    { open_id: 'ou_li2', localized_name: '李雷', department: '电商' },
  );
  const [li, han] = await T.Person.batchCreate([
    { 'sys.name': '李雷', 'sys.oid': 'per_00000001', 'sys.state': OK },
    { 'sys.name': '韩梅梅', 'sys.oid': 'per_00000002', 'sys.state': OK },
  ]);
  const [db, cache] = await T.Resource.batchCreate([
    { 'sys.name': 'mysql:payment_db', 'sys.oid': 'res_00000001', 'sys.state': OK },
    { 'sys.name': 'redis:pay_cache', 'sys.oid': 'res_00000002', 'sys.state': OK },
  ]);
  const [pay, old, web, risk] = await T.PSM.batchCreate([
    { 'sys.name': 'payment.core.api', 'sys.oid': 'psm_00000001', 'sys.state': OK, 'prop.status': ['在线'], 'sys.source_count': 2, 'sys.confidence': 0.9 },
    { 'sys.name': 'payment.core.v1', 'sys.oid': 'psm_00000002', 'sys.state': OK, 'sys.aliases': '老支付', 'prop.status': ['下线中'], 'prop.kind': ['RPC'] },
    { 'sys.name': 'mobile.web.bff', 'sys.oid': 'psm_00000003', 'sys.state': OK },
    { 'sys.name': 'risk.gateway.api', 'sys.oid': 'psm_00000004', 'sys.state': OK },
  ]);
  await T.PSM.batchUpdate({
    [pay]: { 'link.dependsOn': L([db]), 'link.calls': L([old]) },
    [old]: { 'link.dependsOn': L([db, cache]), 'link.calls': L([pay, risk]) },
    [web]: { 'link.calls': L([old, pay]) },
  });
  await T.Person.batchUpdate({ [han]: { 'link.owns': L([old]) } });
  ctx.ids = { li, han, db, cache, pay, old, web, risk };
  ctx.ingest = (input) => ctx.cli('ingest', '--file', writeTemp(ctx.env, `in-${Math.random()}.json`, input));
  ctx.rows = async (key) => (await ctx.S[key].list()).map((r) => ({ record_id: r.record_id, ...readRow(SYSTEM[key].fields, r) }));
  ctx.objectRow = async (type, oid) => (await ctx.T[type].findBy('sys.oid', oid))[0];
  return ctx;
}

/** 一次 ingest 产出四种候选：低置信新对象、端点未落地的关系、属性冲突、人员未消歧（dup）。 */
async function withCandidates(c) {
  const { out } = await c.ingest({
    objects: [
      { ref: 'w', type: 'Person', name: '王五', match: 'new', properties: { title: '值班' }, confidence: 0.5, evidence: '王五好像在值班' },
      { ref: 'p', type: 'PSM', name: 'payment.core.api', match: 'psm_00000001', properties: { status: '已下线' }, confidence: 0.9 },
      { ref: 'd', type: 'Person', name: '李雷', aliases: ['Lei'], match: 'new', confidence: 0.9 },
    ],
    links: [{ type: 'owns', from: 'w', to: 'psm_00000004', confidence: 0.9 }],
  });
  const by = Object.fromEntries(out.data.candidates.map((x) => [x.item, x.record_id]));
  return { run: out.data.run_id, low: by.w, conflict: by['p.status'], dup: by.d, link: by['links[0]'] };
}

test('review：只列待确认的，对象在前关系在后；--run 按批次筛选；内容解析成 JSON', async () => {
  const c = await setup();
  const ids = await withCandidates(c);
  await c.ingest({ objects: [{ ref: 'z', type: 'Person', name: '赵六', match: 'new', confidence: 0.2 }] });
  const all = await c.cli('review');
  assert.equal(all.out.data.total, 5);
  assert.deepEqual(all.out.data.candidates.map((x) => x.kind), ['对象', '对象', '对象', '属性', '关系']);
  const one = await c.cli('review', '--run', ids.run);
  assert.equal(one.out.data.total, 4);
  assert.equal(one.out.data.candidates.find((x) => x.record_id === ids.conflict).content.value, '已下线');
  await c.cli('reject', ids.dup);
  assert.equal((await c.cli('review', '--run', ids.run)).out.data.total, 3);
});

test('accept：关系候选要等端点落地；对象候选按记下的 oid 新建，置信度记 1，溯源记人工采纳', async () => {
  const c = await setup();
  const ids = await withCandidates(c);
  const early = await c.cli('accept', ids.link);
  assert.match(early.out.data.results[0].error, /端点「王五」还没落地/);

  const { out } = await c.cli('accept', ids.link, ids.low);
  assert.deepEqual(out.data.results.map((r) => [r.record_id, r.accepted]), [[ids.low, true], [ids.link, true]], '对象先于关系处理');
  const planned = JSON.parse((await c.rows('candidates')).find((r) => r.record_id === ids.low).content).oid;
  const wang = await c.objectRow('Person', planned);
  assert.equal(wang.cells['sys.name'], '王五');
  assert.equal(wang.cells['prop.title'], '值班');
  assert.equal(wang.cells['sys.confidence'], 1);
  assert.deepEqual(CELL.readLink(wang.cells['link.owns']), [c.ids.risk]);
  const statuses = Object.fromEntries((await c.rows('candidates')).map((r) => [r.record_id, r.status]));
  assert.equal(statuses[ids.low], '已采纳');
  assert.equal(statuses[ids.link], '已采纳');
  const prov = (await c.rows('provenance')).filter((p) => p.oid === planned);
  assert.ok(prov.length >= 2 && prov.every((p) => p.op === '采纳候选' && p.mode === '人工采纳' && p.confidence === 1));

  const again = await c.cli('accept', ids.low);
  assert.match(again.out.data.results[0].skipped, /已采纳/);
});

test('accept：属性候选覆盖旧值；人员未消歧用 --as 并入已有对象；reject 只改状态', async () => {
  const c = await setup();
  const ids = await withCandidates(c);
  await c.cli('accept', ids.conflict);
  assert.deepEqual((await c.objectRow('PSM', 'psm_00000001')).cells['prop.status'], ['已下线']);

  const wrong = await c.cli('accept', ids.conflict, '--as', 'per_00000001');
  assert.match(wrong.out.data.results[0].skipped, /已采纳/);
  const asLi = await c.cli('accept', ids.dup, '--as', 'per_00000001');
  assert.equal(asLi.out.data.results[0].accepted, true);
  assert.equal((await c.T.Person.list()).length, 2, '没有新建');
  assert.equal((await c.objectRow('Person', 'per_00000001')).cells['sys.aliases'], 'Lei');

  const rejected = await c.cli('reject', ids.low);
  assert.equal(rejected.out.data.results[0].rejected, true);
  assert.equal((await c.rows('candidates')).find((r) => r.record_id === ids.low).status, '已拒绝');
  assert.equal((await c.T.Person.list()).length, 2);
  const missing = await c.cli('accept', 'recNope');
  assert.equal(missing.out.error.code, 'not_found');
});

test('merge：引用改指向、正向关系并入（去掉自环）、别名和空属性补上、冲突进候选、不删记录', async () => {
  const c = await setup();
  const { code, out } = await c.cli('merge', 'psm_00000002', '--into', 'psm_00000001');
  assert.equal(code, 0, JSON.stringify(out));
  const d = out.data;
  assert.deepEqual(d.aliases_added, ['payment.core.v1', '老支付']);
  assert.deepEqual(d.properties_filled, ['kind']);
  assert.deepEqual(d.conflicts.map((x) => [x.property, x.keeper, x.merged]), [['status', '在线', '下线中']]);
  assert.ok(d.conflicts[0].candidate);

  const { pay, old, db, cache, risk, han } = c.ids;
  const keeper = await c.objectRow('PSM', 'psm_00000001');
  assert.deepEqual(CELL.readLink(keeper.cells['link.calls']), [risk], '原来互相调用的变成自环，去掉');
  assert.deepEqual(CELL.readLink(keeper.cells['link.dependsOn']).sort(), [cache, db].sort());
  assert.deepEqual(CELL.readLink(keeper.cells['link.ownedBy']), [han], '跨表反向列由飞书同步');
  assert.equal(keeper.cells['sys.aliases'], 'payment.core.v1\n老支付');
  assert.deepEqual(keeper.cells['prop.kind'], ['RPC']);
  assert.deepEqual(keeper.cells['prop.status'], ['在线']);
  assert.equal(keeper.cells['sys.source_count'], 3);

  const loser = await c.objectRow('PSM', 'psm_00000002');
  assert.deepEqual(loser.cells['sys.state'], ['已合并']);
  assert.equal(loser.cells['sys.merged_into'], 'psm_00000001');
  assert.deepEqual(CELL.readLink(loser.cells['link.calls']), []);
  assert.deepEqual(CELL.readLink(loser.cells['link.ownedBy']), []);
  assert.deepEqual(CELL.readLink((await c.objectRow('PSM', 'psm_00000003')).cells['link.calls']), [pay], '上游去重');
  assert.deepEqual(CELL.readLink((await c.objectRow('Person', 'per_00000002')).cells['link.owns']), [pay]);
  assert.ok(!CELL.readLink((await c.objectRow('Resource', 'res_00000002')).cells['link.usedBy']).includes(old));

  const prov = await c.rows('provenance');
  assert.deepEqual(prov.map((p) => [p.op, p.oid, p.value]), [['合并', 'psm_00000001', 'psm_00000002']]);
  const got = await c.cli('get', 'psm_00000002');
  assert.equal(got.out.data.oid, 'psm_00000001');

  const twice = await c.cli('merge', 'psm_00000002', '--into', 'psm_00000001');
  assert.match(twice.out.error.message, /已经合并到/);
  const crossType = await c.cli('merge', 'per_00000001', '--into', 'psm_00000001');
  assert.match(crossType.out.error.message, /同类型/);
  const self = await c.cli('merge', 'psm_00000001', '--into', 'psm_00000001');
  assert.equal(self.out.error.code, 'invalid_args');
});

test('resolve：每个实体返回同类型里最多 5 个候选，完全匹配标 exact', async () => {
  const c = await setup();
  const { out } = await c.cli('resolve', '--json', JSON.stringify([
    { type: 'PSM', name: 'payment.core' },
    { type: 'Person', name: '李雷' },
    { type: 'Resource', name: 'kafka:events' },
  ]));
  const [psm, person, res] = out.data;
  assert.deepEqual(psm.candidates.map((x) => [x.oid, x.score, x.exact]), [['psm_00000002', 0.833, false], ['psm_00000001', 0.769, false]]);
  assert.deepEqual(person.candidates.map((x) => [x.oid, x.score, x.exact]), [['per_00000001', 1, true]]);
  assert.deepEqual(res.candidates, []);
  const bad = await c.cli('resolve', '--json', '[{"type":"Alert","name":"x"}]');
  assert.equal(bad.out.error.code, 'invalid_args');
});

test('proposals：列出待处理的提案，出现次数多的在前', async () => {
  const c = await setup();
  const p = (title, example) => ({ kind: '新属性', title, definition: { x: 1 }, example });
  await c.ingest({ schema_proposals: [p('PSM 新增属性 SLA', 'a'), p('人员 新增属性 城市', 'b')] });
  await c.ingest({ schema_proposals: [p('人员 新增属性 城市', 'c')] });
  const { out } = await c.cli('proposals');
  assert.deepEqual(out.data.proposals.map((x) => [x.title, x.count]), [['人员 新增属性 城市', 2], ['PSM 新增属性 SLA', 1]]);
  assert.deepEqual(out.data.proposals[0].definition, { x: 1 });
});
