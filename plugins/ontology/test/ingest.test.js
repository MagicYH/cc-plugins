import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CELL } from '../lib/table.js';
import { readRow } from '../lib/objects.js';
import { loadSystemTemplate } from '../lib/config.js';
import { initBase, writeTemp, runCli, PEOPLE } from './helpers.js';

const SYSTEM = loadSystemTemplate().tables;
const OK = ['有效'];

/** 假 base + 一组已有数据：李雷、payment.core.api（依赖 payment_db）、risk.gateway.api、mysql:payment_db。 */
async function setup() {
  const ctx = await initBase();
  const { T } = ctx;
  ctx.base.state.people.push(...PEOPLE);
  const [li] = await T.Person.batchCreate([{ 'sys.name': '李雷', 'sys.oid': 'per_00000001', 'sys.key': 'ou_li', 'prop.feishu_user': [{ id: 'ou_li' }], 'sys.state': OK, 'sys.source_count': 1, 'sys.confidence': 0.9 }]);
  const [db] = await T.Resource.batchCreate([{ 'sys.name': 'mysql:payment_db', 'sys.oid': 'res_00000001', 'sys.key': 'mysql:payment_db', 'sys.state': OK }]);
  const [pay, risk] = await T.PSM.batchCreate([
    { 'sys.name': 'payment.core.api', 'sys.oid': 'psm_00000001', 'sys.key': 'payment.core.api', 'sys.state': OK, 'sys.aliases': 'payment.core', 'prop.status': ['在线'], 'prop.kind': ['RPC'], 'sys.source_count': 1, 'sys.confidence': 0.9 },
    { 'sys.name': 'risk.gateway.api', 'sys.oid': 'psm_00000002', 'sys.key': 'risk.gateway.api', 'sys.state': OK, 'prop.status': ['在线'] },
  ]);
  await T.PSM.batchUpdate({ [pay]: { 'link.dependsOn': CELL.writeLink([db]) } });
  ctx.ids = { li, db, pay, risk };
  ctx.ingest = async (input, ...extra) => ctx.cli('ingest', '--file', writeTemp(ctx.env, `in-${Math.random()}.json`, input), ...extra);
  ctx.rows = async (key) => (await ctx.S[key].list()).map((r) => ({ record_id: r.record_id, ...readRow(SYSTEM[key].fields, r) }));
  ctx.objectRow = async (type, oid) => (await ctx.T[type].findBy('sys.oid', oid))[0];
  ctx.base.calls.length = 0;
  return ctx;
}

const writes = (calls) => calls.filter((c) => ['+record-batch-create', '+record-batch-update'].includes(c[1]));

test('直接写入：新建对象、已有对象补别名和空属性、关系取并集、记溯源和来源数', async () => {
  const c = await setup();
  const { code, out } = await c.ingest({
    source: { kind: '对话' },
    objects: [
      { ref: 'o1', type: 'Person', name: '韩梅梅', match: 'new', properties: { title: '风控负责人' }, confidence: 0.9, evidence: '韩梅梅负责风控网关' },
      { ref: 'o2', type: 'PSM', name: 'risk.gateway.api', aliases: ['风控网关'], match: 'psm_00000002', properties: { kind: 'RPC' }, confidence: 0.95, evidence: '风控网关是 RPC 服务' },
      { ref: 'o3', type: 'PSM', name: 'payment.core.api', match: 'psm_00000001', confidence: 0.9 },
    ],
    links: [
      { type: 'owns', from: 'o1', to: 'o2', confidence: 0.9, evidence: '韩梅梅负责风控网关' },
      { type: 'dependsOn', from: 'o2', to: 'res_00000001', confidence: 0.85 },
      { type: 'calls', from: 'o3', to: 'o2', confidence: 0.9 },
      { type: 'dependsOn', from: 'o3', to: 'res_00000001', confidence: 0.9 },
    ],
  });
  assert.equal(code, 0, JSON.stringify(out));
  const d = out.data;
  assert.match(d.run_id, /^ing_[0-9a-f]{12}$/);
  const [han] = d.written.objects.filter((o) => o.created);
  assert.match(han.oid, /^per_[0-9a-z]{8}$/);
  assert.deepEqual(d.written.objects.find((o) => o.ref === 'o2').changes, ['aliases', 'kind']);
  assert.deepEqual(d.unchanged.map((o) => o.ref), ['o3']);
  assert.equal(d.written.links.length, 3, '已有的 dependsOn 不重复写');
  assert.deepEqual(d.candidates, []);
  assert.deepEqual(d.rejected, []);

  const hanRow = await c.objectRow('Person', han.oid);
  assert.equal(hanRow.cells['sys.name'], '韩梅梅');
  assert.equal(hanRow.cells['prop.title'], '风控负责人');
  assert.deepEqual(hanRow.cells['sys.state'], OK);
  assert.equal(hanRow.cells['sys.confidence'], 0.9);
  assert.equal(hanRow.cells['sys.source_count'], 2, '新建 + 加关系');
  assert.deepEqual(CELL.readLink(hanRow.cells['link.owns']), [c.ids.risk]);

  const risk = await c.objectRow('PSM', 'psm_00000002');
  assert.equal(risk.cells['sys.aliases'], '风控网关');
  assert.deepEqual(risk.cells['prop.kind'], ['RPC']);
  assert.deepEqual(CELL.readLink(risk.cells['link.ownedBy']), [hanRow.record_id], '双向关联反向列同步');
  assert.deepEqual(CELL.readLink(risk.cells['link.dependsOn']), [c.ids.db]);
  assert.equal(risk.cells['sys.source_count'], 3, '别名 + 属性 + 加关系');
  assert.equal(risk.cells['sys.confidence'], 0.95);

  const pay = await c.objectRow('PSM', 'psm_00000001');
  assert.deepEqual(CELL.readLink(pay.cells['link.calls']), [c.ids.risk], '同表 calls 写正向列');
  assert.deepEqual(CELL.readLink(pay.cells['link.dependsOn']), [c.ids.db]);

  const prov = await c.rows('provenance');
  // payment.core.api 被再次提到、它和 payment_db 的依赖已存在：各记一条再确认
  assert.deepEqual(prov.map((p) => p.op).sort(), ['再确认', '再确认', '加关系', '加关系', '加关系', '新建', '设属性', '设属性']);
  assert.deepEqual(d.reconfirmed, { objects: [{ ref: 'o3', oid: 'psm_00000001', name: 'payment.core.api' }], links: [{ item: 'links[3]', type: 'dependsOn', from: 'psm_00000001', to: 'res_00000001' }] });
  assert.ok(prov.every((p) => p.mode === '自动' && p.source_kind === '对话' && p.run_id === d.run_id));
  assert.equal(prov.find((p) => p.op === '新建').excerpt, '韩梅梅负责风控网关');
});

test('强制进候选：标了 new、标识没命中，但名称或别名和已有对象完全相同', async () => {
  const c = await setup();
  const { out } = await c.ingest({
    objects: [{ ref: 'b', type: 'PSM', name: 'Payment.Core', match: 'new', confidence: 0.9 }],
  });
  assert.deepEqual(out.data.candidates.map((x) => [x.item, x.reason, x.suspect]), [['b', '疑似重复', 'psm_00000001']]);
  assert.equal((await c.T.PSM.list()).length, 2);
  const [cand] = await c.rows('candidates');
  assert.equal(cand.status, '待确认');
  assert.equal(cand.kind, '对象');
  assert.match(JSON.parse(cand.content).oid, /^psm_/);
});

test('低置信：对象和关系都进候选，不写对象表', async () => {
  const c = await setup();
  const { out } = await c.ingest({
    objects: [{ ref: 'a', type: 'Person', name: '王五', match: 'new', confidence: 0.5, evidence: '好像是王五在管' }],
    links: [{ type: 'owns', from: 'per_00000001', to: 'psm_00000002', confidence: 0.6 }],
  });
  assert.deepEqual(out.data.candidates.map((x) => [x.item, x.reason]), [['a', '低置信'], ['links[0]', '低置信']]);
  assert.deepEqual(out.data.written, { objects: [], links: [] });
  assert.equal((await c.T.Person.list()).length, 1);
  const cands = await c.rows('candidates');
  assert.equal(cands[0].excerpt, '好像是王五在管');
  assert.equal(cands[0].confidence, 0.5);
  assert.equal(cands[1].summary, '关系 李雷 —负责PSM→ risk.gateway.api');
});

test('属性冲突：不覆盖已有值，进候选并附旧值和新值', async () => {
  const c = await setup();
  const { out } = await c.ingest({
    objects: [{ ref: 'p', type: 'PSM', name: 'payment.core.api', match: 'psm_00000001', properties: { status: '已下线', kind: 'RPC' }, confidence: 0.9 }],
  });
  assert.deepEqual(out.data.candidates.map((x) => [x.item, x.reason]), [['p.status', '属性冲突']]);
  assert.deepEqual(out.data.unchanged.map((o) => o.oid), ['psm_00000001'], 'kind 相同不算改动');
  const pay = await c.objectRow('PSM', 'psm_00000001');
  assert.deepEqual(pay.cells['prop.status'], ['在线']);
  const [cand] = await c.rows('candidates');
  assert.equal(cand.kind, '属性');
  assert.deepEqual(JSON.parse(cand.content), { kind: 'property', oid: 'psm_00000001', type: 'PSM', property: 'status', old: '在线', value: '已下线', source: { kind: '对话', url: null } });
});

test('多选属性（idc / region）：空值直接写；新值是已有值的子集算再确认；有新选项时进候选，候选值是并集', async () => {
  const c = await setup();
  const first = await c.ingest({
    objects: [{ ref: 'p', type: 'PSM', name: 'payment.core.api', match: 'psm_00000001', properties: { idc: ['lf', 'hl'], region: 'cn' }, confidence: 0.9 }],
  });
  assert.deepEqual(first.out.data.written.objects.map((o) => o.changes), [['idc', 'region']]);
  let pay = await c.objectRow('PSM', 'psm_00000001');
  assert.deepEqual(pay.cells['prop.idc'], ['lf', 'hl']);
  assert.deepEqual(pay.cells['prop.region'], ['cn']);

  const sub = await c.ingest({
    source: { kind: '对话', excerpt_default: '再次提到' },
    objects: [{ ref: 'p', type: 'PSM', name: 'payment.core.api', match: 'psm_00000001', properties: { idc: 'lf' }, confidence: 0.9 }],
  });
  assert.deepEqual(sub.out.data.candidates, []);
  assert.deepEqual(sub.out.data.unchanged.map((o) => o.oid), ['psm_00000001'], '子集算已有');

  const more = await c.ingest({
    objects: [{ ref: 'p', type: 'PSM', name: 'payment.core.api', match: 'psm_00000001', properties: { idc: ['mycisb'] }, confidence: 0.9 }],
  });
  assert.deepEqual(more.out.data.candidates.map((x) => [x.item, x.reason]), [['p.idc', '属性冲突']]);
  pay = await c.objectRow('PSM', 'psm_00000001');
  assert.deepEqual(pay.cells['prop.idc'], ['lf', 'hl'], '不覆盖');
  const cand = (await c.rows('candidates')).find((r) => r.kind === '属性');
  const content = JSON.parse(cand.content);
  assert.deepEqual([content.old, content.value], [['lf', 'hl'], ['lf', 'hl', 'mycisb']]);

  // 采纳候选按并集写入
  const acc = await c.cli('accept', cand.record_id);
  assert.equal(acc.out.ok, true, JSON.stringify(acc.out));
  pay = await c.objectRow('PSM', 'psm_00000001');
  assert.deepEqual(pay.cells['prop.idc'], ['lf', 'hl', 'mycisb']);

  // 不在选项里的 idc：拒绝并提示走「新选项」提案
  const bad = await c.ingest({
    objects: [{ ref: 'p', type: 'PSM', name: 'payment.core.api', match: 'psm_00000001', properties: { idc: ['xyz1'] }, confidence: 0.9 }],
  });
  assert.equal(bad.out.data.rejected[0].code, 'schema_violation');
  assert.match(bad.out.data.rejected[0].message, /新选项/);
});

test('关系端点未落地：一端进了候选，或者引用的 oid 不存在', async () => {
  const c = await setup();
  const { out } = await c.ingest({
    objects: [{ ref: 'w', type: 'Person', name: '王五', match: 'new', confidence: 0.5 }],
    links: [
      { type: 'owns', from: 'w', to: 'psm_00000001', confidence: 0.9 },
      { type: 'calls', from: 'psm_00000001', to: 'psm_zzzzzzzz', confidence: 0.9 },
    ],
  });
  assert.deepEqual(out.data.candidates.map((x) => [x.item, x.reason]), [['w', '低置信'], ['links[0]', '端点未落地'], ['links[1]', '端点未落地']]);
  const link = JSON.parse((await c.rows('candidates'))[1].content);
  assert.equal(link.from.oid, JSON.parse((await c.rows('candidates'))[0].content).oid, '关系候选记下对象候选的 oid，采纳时能接上');
});

test('超出 schema：类型、属性、选项、关系不在 schema 里的逐项拒绝，其余照常写入', async () => {
  const c = await setup();
  const { code, out } = await c.ingest({
    objects: [
      { ref: 'x', type: 'Alert', name: 'CPU 告警', match: 'new', confidence: 0.9 },
      { ref: 'y', type: 'PSM', name: 'risk.gateway.api', match: 'psm_00000002', properties: { sla: '99.9', status: '维护中', repo: 'git@x' }, confidence: 0.9 },
    ],
    links: [
      { type: 'alerts', from: 'x', to: 'y', confidence: 0.9 },
      { type: 'dependsOn', from: 'x', to: 'res_00000001', confidence: 0.9 },
      { type: 'dependsOn', from: 'res_00000001', to: 'y', confidence: 0.9 },
      { type: 'calls', from: 'nope', to: 'y', confidence: 0.9 },
    ],
  });
  assert.equal(code, 0);
  assert.deepEqual(out.data.rejected.map((r) => [r.item, r.field ?? null, r.code]), [
    ['objects[0]', null, 'schema_violation'],
    ['objects[1]', 'sla', 'schema_violation'],
    ['objects[1]', 'status', 'schema_violation'],
    ['links[0]', null, 'schema_violation'],
    ['links[1]', null, 'endpoint_rejected'],
    ['links[2]', null, 'schema_violation'],
    ['links[3]', null, 'invalid_args'],
  ]);
  assert.match(out.data.rejected[0].message, /schema_proposals/);
  assert.deepEqual(out.data.written.objects.map((o) => [o.oid, o.changes]), [['psm_00000002', ['repo']]]);
});

test('反向名也能用：ownedBy 自动换成 owns 并交换两端', async () => {
  const c = await setup();
  const { out } = await c.ingest({ links: [{ type: 'ownedBy', from: 'psm_00000002', to: 'per_00000001', confidence: 0.9 }] });
  assert.deepEqual(out.data.written.links, [{ item: 'links[0]', type: 'owns', from: 'per_00000001', to: 'psm_00000002' }]);
  assert.deepEqual(CELL.readLink((await c.objectRow('Person', 'per_00000001')).cells['link.owns']), [c.ids.risk]);
});

test('schema 提案：写进提案表；同一输入重跑不重复计数；别的输入再提同一标题时次数加 1', async () => {
  const c = await setup();
  const input = { schema_proposals: [{ kind: '新属性', title: 'PSM 新增属性 SLA 等级', definition: { sla: { name: 'SLA 等级', type: 'text' } }, reason: '对话里多次提到', example: 'payment 的 SLA 是 99.99' }] };
  const first = await c.ingest(input);
  assert.deepEqual(first.out.data.proposals.map((p) => [p.action, p.count]), [['created', 1]]);
  const again = await c.ingest(input);
  assert.deepEqual(again.out.data.proposals.map((p) => [p.action, p.count]), [['unchanged', 1]]);
  const other = await c.ingest({ ...input, source: { kind: '手工' } });
  assert.deepEqual(other.out.data.proposals.map((p) => [p.action, p.count]), [['counted', 2]]);
  const [row] = await c.rows('proposals');
  assert.equal(row.status, '待处理');
  assert.equal(row.examples.split('\n').length, 2);
  assert.deepEqual(JSON.parse(row.definition), { sla: { name: 'SLA 等级', type: 'text' } });
});

test('幂等：同一输入重跑不新建对象、不重复写候选和溯源', async () => {
  const c = await setup();
  const input = {
    objects: [
      { ref: 'h', type: 'Person', name: '韩梅梅', match: 'new', confidence: 0.9 },
      { ref: 'l', type: 'Person', name: '王五', match: 'new', confidence: 0.3 },
    ],
    links: [{ type: 'owns', from: 'h', to: 'psm_00000002', confidence: 0.9 }],
  };
  const first = await c.ingest(input);
  const second = await c.ingest(input);
  assert.equal(second.out.data.run_id, first.out.data.run_id);
  assert.equal((await c.T.Person.list()).length, 2);
  assert.equal((await c.rows('candidates')).length, 1);
  assert.equal((await c.rows('provenance')).length, 2);
  assert.deepEqual(second.out.data.written.links, []);
  assert.deepEqual(second.out.data.unchanged.map((o) => o.oid), [first.out.data.written.objects[0].oid]);
  assert.equal(second.out.data.candidates[0].record_id, first.out.data.candidates[0].record_id);
});

test('中途失败：报出失败步骤；重跑认出已建对象，补记新建溯源', async () => {
  const c = await setup();
  const provTable = c.config.system.provenance.table_id;
  const original = c.base.run;
  let fail = true;
  const flaky = async (args) => {
    if (fail && args[1] === '+record-batch-create' && args.includes(provTable)) throw new Error('网络断了');
    return original(args);
  };
  const input = { objects: [{ ref: 'h', type: 'Person', name: '韩梅梅', match: 'new', confidence: 0.9 }] };
  const path = writeTemp(c.env, 'flaky.json', input);
  const broken = await runCli(['ingest', '--file', path], c.env, { run: flaky });
  assert.equal(broken.code, 1);
  assert.match(broken.out.error.message, /写溯源.*已完成：新建对象、更新对象、写关系、写候选/);
  fail = false;
  const retry = await runCli(['ingest', '--file', path], c.env, { run: flaky });
  assert.equal(retry.code, 0);
  assert.equal((await c.T.Person.list()).length, 2, '没有重复新建');
  assert.deepEqual((await c.rows('provenance')).map((p) => p.op), ['新建']);
});

test('--dry-run 只读不写；结构不合法时一次报出所有问题且不调用飞书', async () => {
  const c = await setup();
  const dry = await c.ingest({ objects: [{ ref: 'h', type: 'Person', name: '韩梅梅', match: 'new', confidence: 0.9 }] }, '--dry-run');
  assert.equal(dry.out.data.dry_run, true);
  assert.equal(dry.out.data.written.objects.length, 1);
  assert.deepEqual(writes(c.base.calls), []);

  c.base.calls.length = 0;
  const bad = await c.ingest({ objects: [{ ref: 'a', type: 'Person', match: 'new', confidence: 2 }, { ref: 'a', type: 'PSM', name: 'x', match: 'new', confidence: 1 }], links: {} });
  assert.equal(bad.out.error.code, 'invalid_args');
  assert.match(bad.out.error.message, /links 需要数组.*缺少 name.*confidence.*ref「a」重复/);
  assert.deepEqual(c.base.calls, []);
});
