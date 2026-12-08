import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readRow } from '../lib/objects.js';
import { loadSystemTemplate } from '../lib/config.js';
import { groupKeyOf, sinceMs } from '../lib/questions.js';
import { initBase } from './helpers.js';

const SYSTEM = loadSystemTemplate().tables;
const ALERT_LINK = { from: 'PSM', to: 'Alert', hint: '触发告警' };
const ALERT_DEF = { links: { raises: { from: 'PSM', to: 'Alert', name: '触发告警', inverse: 'raisedBy', inverse_name: '来源PSM' } } };
const ALERT_TYPE = { Alert: { name: '告警', prefix: 'alt', properties: {} } };

const q = (question, extra = {}) => ({ question, path: ['search PSM payment'], result: '无法回答', ...extra });
const missingLink = (question) => q(question, { gap: { kind: '缺关系', ...ALERT_LINK } });

async function setup() {
  const c = await initBase();
  c.log = async (input) => (await c.cli('log-question', '--json', JSON.stringify(input))).out;
  c.rows = async (key) => (await c.S[key].list()).map((r) => ({ record_id: r.record_id, ...readRow(SYSTEM[key].fields, r) }));
  return c;
}

test('log-question：校验输入，只做一次新建调用、不读表，写入分组键', async () => {
  const c = await setup();
  const before = c.base.calls.length;
  const out = await c.log({ ...missingLink('payment.core.api 最近有哪些告警？'), objects: ['psm_k3m9x2a7'] });
  assert.equal(out.ok, true, JSON.stringify(out));
  const calls = c.base.calls.slice(before);
  assert.deepEqual(calls.map((a) => a[1]), ['+record-batch-create']);
  assert.equal(out.data.group, '缺关系:PSM→Alert:触发告警');
  const [row] = await c.rows('questions');
  assert.equal(row.question, 'payment.core.api 最近有哪些告警？');
  assert.equal(row.path, 'search PSM payment');
  assert.equal(row.result, '无法回答');
  assert.equal(row.gap_kind, '缺关系');
  assert.deepEqual(JSON.parse(row.gap), { kind: '缺关系', ...ALERT_LINK });
  assert.equal(row.objects, 'psm_k3m9x2a7');
  assert.equal(row.status, '待处理');

  // 已回答：不需要 gap
  const answered = await c.log({ question: '谁负责 payment.core.api？', result: '已回答' });
  assert.equal(answered.ok, true);
  assert.equal(answered.data.group, null);
});

test('log-question：不合法的输入一次报出', async () => {
  const c = await setup();
  const cases = [
    [{ result: '无法回答' }, /缺少 question/],
    [{ question: 'x', result: '答了' }, /result 只能是/],
    [{ question: 'x', result: '无法回答' }, /需要 gap/],
    [{ question: 'x', result: '已回答', gap: { kind: '缺类型', hint: '告警' } }, /不要填 gap/],
    [{ question: 'x', result: '部分回答', gap: { kind: '缺属性' } }, /gap.kind 只能是/],
    [{ question: 'x', result: '部分回答', gap: { kind: '缺数据', oid: 'psm_1' } }, /gap.field/],
    [{ question: 'x', result: '部分回答', gap: { kind: '缺关系', from: 'PSM' } }, /gap.to/],
    [{ question: 'x', result: '已回答', path: 'traverse' }, /path 需要字符串数组/],
  ];
  const before = c.base.calls.length;
  for (const [input, re] of cases) {
    const out = await c.log(input);
    assert.equal(out.ok, false);
    assert.equal(out.error.code, 'invalid_args');
    assert.match(out.error.message, re);
  }
  assert.equal(c.base.calls.length, before, '校验失败时不调用飞书');
});

test('分组键：hint 归一化后比较，缺数据按 oid.field', () => {
  assert.equal(groupKeyOf({ kind: '缺类型', hint: ' 告警 ' }), groupKeyOf({ kind: '缺类型', hint: '告警' }));
  assert.equal(groupKeyOf({ kind: '缺关系', from: 'PSM', to: 'Alert' }), '缺关系:PSM→Alert');
  assert.equal(groupKeyOf({ kind: '缺数据', oid: 'psm_1', field: 'calledBy' }), '缺数据:psm_1.calledBy');
  const now = Date.parse('2026-12-08T00:00:00Z');
  assert.equal(sinceMs('30d', now), now - 30 * 86400000);
  assert.equal(sinceMs('12h', now), now - 12 * 3600000);
  assert.equal(sinceMs(undefined, now), null);
  assert.throws(() => sinceMs('上周', now), /--since/);
});

test('gaps：按缺口归并、按次数排序，跳过已回答和已处理的，--min 过滤，--since 按提问时间过滤', async () => {
  const c = await setup();
  for (const text of ['payment.core.api 最近有哪些告警？', 'risk.gateway.api 有告警吗？', '哪些服务在报警？']) await c.log(missingLink(text));
  await c.log(q('payment.core.api 的上游是谁？', { result: '部分回答', gap: { kind: '缺数据', oid: 'psm_k3m9x2a7', field: 'calledBy' } }));
  await c.log({ question: '谁负责 payment.core.api？', result: '已回答' });
  const ignored = (await c.log(q('支付团队有几个人？', { gap: { kind: '缺类型', hint: '团队' } }))).data.record_id;
  await c.cli('gaps', 'resolve', ignored, '--status', '已忽略');

  const { out } = await c.cli('gaps');
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(out.data.groups.map((g) => [g.group, g.kind, g.count]), [
    ['缺关系:PSM→Alert:触发告警', '缺关系', 3],
    ['缺数据:psm_k3m9x2a7.calledBy', '缺数据', 1],
  ]);
  const [alerts] = out.data.groups;
  assert.equal(alerts.rows.length, 3);
  assert.equal(alerts.samples.length, 3);
  assert.deepEqual(alerts.gap, { kind: '缺关系', ...ALERT_LINK });

  const min = (await c.cli('gaps', '--min', '2')).out;
  assert.deepEqual(min.data.groups.map((g) => g.group), ['缺关系:PSM→Alert:触发告警']);

  // --since：把告警那组的提问时间改到 40 天前（假 base 不自动填创建时间）
  const asked = c.config.system.questions.fields.asked_at;
  const old = Date.now() - 40 * 86400000;
  for (const rec of c.base.state.records[c.config.system.questions.table_id]) {
    rec.cells[asked] = alerts.rows.includes(rec.record_id) ? old : Date.now();
  }
  const recent = (await c.cli('gaps', '--since', '30d')).out;
  assert.deepEqual(recent.data.groups.map((g) => g.group), ['缺数据:psm_k3m9x2a7.calledBy']);
});

test('gaps propose：缺关系的组生成提案（出现次数 = 问题数），记录改为已转提案；能被 schema adopt --dry-run 解析', async () => {
  const c = await setup();
  for (const text of ['payment.core.api 最近有哪些告警？', 'risk.gateway.api 有告警吗？', '哪些服务在报警？']) await c.log(missingLink(text));
  const group = '缺关系:PSM→Alert:触发告警';
  const items = [
    { group, kind: '新类型', title: '新增类型 告警', definition: ALERT_TYPE },
    { group, kind: '新关系', title: 'PSM 触发 告警', definition: ALERT_DEF, reason: '用户常问服务的告警' },
  ];
  const { out } = await c.cli('gaps', 'propose', '--json', JSON.stringify(items));
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(out.data.results.map((r) => [r.title, r.action, r.count]), [['新增类型 告警', 'created', 3], ['PSM 触发 告警', 'created', 3]]);

  const proposals = await c.rows('proposals');
  const link = proposals.find((p) => p.title === 'PSM 触发 告警');
  assert.equal(link.kind, '新关系');
  assert.equal(link.count, 3);
  assert.equal(link.status, '待处理');
  assert.equal(link.reason, '用户常问服务的告警');
  assert.match(link.examples, /\[q:rec\d+\] payment\.core\.api 最近有哪些告警？/);
  assert.deepEqual((await c.rows('questions')).map((r) => r.status), ['已转提案', '已转提案', '已转提案']);
  assert.equal((await c.cli('gaps')).out.data.total, 0);

  const dry = (await c.cli('schema', 'adopt', ...proposals.map((p) => p.record_id), '--dry-run')).out;
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.deepEqual(dry.data.added.map((a) => a.path).sort(), ['links.raises', 'types.Alert']);

  // 又来一条同类问题：再 propose 只累加新问题
  await c.log(missingLink('billing.ledger.rpc 告警多吗？'));
  const again = (await c.cli('gaps', 'propose', '--json', JSON.stringify([items[1]]))).out;
  assert.deepEqual(again.data.results.map((r) => [r.action, r.count, r.questions]), [['counted', 4, 1]]);
});

test('gaps propose：重跑不重复计数；缺数据的组、不存在的组、不合法的定义被拦下', async () => {
  const c = await setup();
  await c.log(missingLink('payment.core.api 最近有哪些告警？'));
  await c.log(q('payment.core.api 的上游是谁？', { result: '部分回答', gap: { kind: '缺数据', oid: 'psm_k3m9x2a7', field: 'calledBy' } }));
  const group = '缺关系:PSM→Alert:触发告警';
  const item = { group, kind: '新关系', title: 'PSM 触发 告警', definition: ALERT_DEF };

  // 模拟中途失败：提案已写、记录状态没改 —— 先手工建一条带 [q:...] 的同名提案
  const [rec] = (await c.rows('questions')).filter((r) => r.group === group);
  await c.S.proposals.batchCreate([{ title: 'PSM 触发 告警', kind: ['新关系'], definition: JSON.stringify(ALERT_DEF), examples: `[q:${rec.record_id}] x`, count: 1, status: ['待处理'] }]);
  const rerun = (await c.cli('gaps', 'propose', '--json', JSON.stringify([item]))).out;
  assert.deepEqual(rerun.data.results.map((r) => [r.action, r.count]), [['unchanged', 1]]);
  assert.equal((await c.rows('questions')).find((r) => r.group === group).status, '已转提案');

  const blocked = (await c.cli('gaps', 'propose', '--json', JSON.stringify([
    { group: '缺数据:psm_k3m9x2a7.calledBy', kind: '新关系', definition: ALERT_DEF },
    { group: '缺类型:不存在', kind: '新类型', definition: ALERT_TYPE },
  ]))).out;
  assert.match(blocked.data.results[0].error, /缺数据的分组不转提案/);
  assert.match(blocked.data.results[1].error, /没有这个待处理的分组/);

  const bad = (await c.cli('gaps', 'propose', '--json', JSON.stringify([{ group, kind: '新属性', definition: { properties: {} } }]))).out;
  assert.equal(bad.ok, false);
  assert.match(bad.error.message, /definition/);
});

test('gaps resolve：标记已补充或已忽略，已处理的跳过，状态和 record_id 都校验', async () => {
  const c = await setup();
  const id = (await c.log(q('payment.core.api 的上游是谁？', { result: '部分回答', gap: { kind: '缺数据', oid: 'psm_k3m9x2a7', field: 'calledBy' } }))).data.record_id;
  const { out } = await c.cli('gaps', 'resolve', id, '--status', '已补充');
  assert.deepEqual(out.data.results, [{ record_id: id, question: 'payment.core.api 的上游是谁？', status: '已补充' }]);
  assert.equal((await c.rows('questions'))[0].status, '已补充');

  const again = (await c.cli('gaps', 'resolve', id, '--status', '已忽略')).out;
  assert.match(again.data.results[0].skipped, /已补充/);

  assert.match((await c.cli('gaps', 'resolve', id, '--status', '已转提案')).out.error.message, /--status 只能是/);
  assert.equal((await c.cli('gaps', 'resolve', 'recNope', '--status', '已忽略')).out.error.code, 'not_found');
  assert.match((await c.cli('gaps', 'resolve', '--status', '已忽略')).out.error.message, /缺少问题记录/);
  assert.match((await c.cli('gaps', 'oops')).out.error.message, /未知子命令/);
});
