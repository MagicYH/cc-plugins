import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readRow } from '../lib/objects.js';
import { loadSystemTemplate } from '../lib/config.js';
import { initBase } from './helpers.js';

const SYSTEM = loadSystemTemplate().tables;
const OK = ['有效'];

/**
 * 假 base：P4a 之前写入、唯一标识为空的对象，覆盖正常、fallback、人员无账号、已合并、与已有标识冲突、同批冲突、算不出标识。
 */
async function setup() {
  const c = await initBase();
  const { T } = c;
  await T.PSM.batchCreate([
    { 'sys.name': 'Payment.Core.API', 'sys.oid': 'psm_00000001', 'sys.state': OK, 'sys.source_count': 2 },
    { 'sys.name': 'risk.gateway.api', 'sys.oid': 'psm_00000002', 'sys.key': 'risk.gateway.api', 'sys.state': OK },
    { 'sys.name': 'Risk.Gateway.API', 'sys.oid': 'psm_00000003', 'sys.state': OK },
    { 'sys.name': 'billing.ledger.rpc', 'sys.oid': 'psm_00000004', 'sys.state': OK },
    { 'sys.name': 'BILLING.ledger.rpc', 'sys.oid': 'psm_00000005', 'sys.state': OK },
    { 'sys.name': 'old.service', 'sys.oid': 'psm_00000006', 'sys.state': ['已合并'], 'sys.merged_into': 'psm_00000001' },
  ]);
  await T.Person.batchCreate([
    { 'sys.name': '李雷', 'sys.oid': 'per_00000001', 'prop.feishu_user': [{ id: 'ou_li' }], 'sys.state': OK },
    { 'sys.name': '无账号', 'sys.oid': 'per_00000002', 'sys.state': OK },
  ]);
  await T.Resource.batchCreate([
    { 'sys.name': 'mysql:payment_db', 'sys.oid': 'res_00000001', 'sys.state': OK },
    { 'sys.name': '支付库', 'sys.oid': 'res_00000002', 'prop.kind': ['Redis'], 'prop.identifier': 'pay_cache', 'sys.state': OK },
    { 'sys.name': '说不清的库', 'sys.oid': 'res_00000003', 'sys.state': OK },
  ]);
  await T.Pipeline.batchCreate([
    { 'sys.name': 'deploy-123', 'sys.oid': 'pipe_00000001', 'sys.state': OK },
    { 'sys.name': '上线流水线', 'sys.oid': 'pipe_00000002', 'prop.url': 'https://ci.example.com/p/9/', 'sys.state': OK },
  ]);
  c.key = async (type, oid) => (await T[type].findBy('sys.oid', oid))[0].cells['sys.key'] ?? null;
  c.row = async (type, oid) => (await T[type].findBy('sys.oid', oid))[0];
  c.rows = async (key) => (await c.S[key].list()).map((r) => ({ record_id: r.record_id, ...readRow(SYSTEM[key].fields, r) }));
  return c;
}

test('check --backfill-keys --dry-run：按类型报告写入、fallback、跳过和冲突，不写任何东西', async () => {
  const c = await setup();
  const before = c.base.calls.length;
  const r = await c.cli('check', '--backfill-keys', '--dry-run');
  assert.equal(r.code, 0, JSON.stringify(r.out));
  const d = r.out.data;
  assert.equal(d.dry_run, true);
  assert.deepEqual(Object.keys(d.types).sort(), ['Person', 'Pipeline', 'PSM', 'Resource'].sort(), '待办没有天然标识，不回填');
  assert.equal(d.types.PSM.write, 1);
  assert.deepEqual(d.types.PSM.skipped.merged.items, [{ oid: 'psm_00000006', name: 'old.service' }]);
  assert.deepEqual(d.types.PSM.conflicts.map((x) => [x.key, x.holders, x.oids]).sort(), [
    ['billing.ledger.rpc', [], ['psm_00000004', 'psm_00000005']],
    ['risk.gateway.api', ['psm_00000002'], ['psm_00000003']],
  ]);
  assert.equal(d.types.Person.write, 1);
  assert.deepEqual(d.types.Person.skipped.no_key.items, [{ oid: 'per_00000002', name: '无账号', reason: '没有飞书账号' }]);
  assert.deepEqual([d.types.Resource.write, d.types.Resource.fallback], [2, 1], 'mysql:payment_db 从名称拆出，算 fallback');
  assert.equal(d.types.Resource.skipped.no_key.total, 1);
  assert.deepEqual([d.types.Pipeline.write, d.types.Pipeline.fallback], [2, 1], 'deploy-123 没有链接，按名称当 ID');
  const writes = c.base.calls.slice(before).filter((a) => /batch-(create|update)/.test(a[1]));
  assert.deepEqual(writes, [], 'dry-run 不写');
  assert.equal(await c.key('PSM', 'psm_00000001'), null);
});

test('check --backfill-keys：写标识和溯源、冲突记疑似重复候选；重跑幂等；--type 只处理一个类型', async () => {
  const c = await setup();
  const only = await c.cli('check', '--backfill-keys', '--type', 'Pipeline');
  assert.equal(only.code, 0, JSON.stringify(only.out));
  assert.deepEqual(Object.keys(only.out.data.types), ['Pipeline']);
  assert.equal(await c.key('Pipeline', 'pipe_00000001'), 'id:deploy-123');
  assert.equal(await c.key('Pipeline', 'pipe_00000002'), 'https://ci.example.com/p/9');
  assert.equal(await c.key('PSM', 'psm_00000001'), null);

  const r = await c.cli('check', '--backfill-keys');
  assert.equal(r.code, 0, JSON.stringify(r.out));
  assert.equal(await c.key('PSM', 'psm_00000001'), 'payment.core.api');
  assert.equal((await c.row('PSM', 'psm_00000001')).cells['sys.source_count'], 3, '来源数 +1');
  assert.equal((await c.row('PSM', 'psm_00000001')).cells['sys.verified_at'] ?? null, null, '回填不刷新核实时间');
  for (const oid of ['psm_00000003', 'psm_00000004', 'psm_00000005', 'psm_00000006']) assert.equal(await c.key('PSM', oid), null, `${oid} 不写`);
  assert.equal(await c.key('Person', 'per_00000001'), 'ou_li');
  assert.equal(await c.key('Person', 'per_00000002'), null);
  assert.equal(await c.key('Resource', 'res_00000001'), 'mysql:payment_db');
  assert.equal(await c.key('Resource', 'res_00000002'), 'redis:pay_cache');
  assert.equal(await c.key('Resource', 'res_00000003'), null);
  assert.equal(r.out.data.types.PSM.candidates_created, 2);
  assert.equal(r.out.data.types.Pipeline.write, 0, '已有标识的跳过');

  const cands = await c.rows('candidates');
  assert.deepEqual(cands.map((x) => [x.reason, x.suspect, x.run_id]).sort(), [['疑似重复', 'psm_00000002', 'bfk_PSM'], ['疑似重复', 'psm_00000004', 'bfk_PSM']]);
  const content = JSON.parse(cands.find((x) => x.suspect === 'psm_00000002').content);
  assert.deepEqual([content.kind, content.key, content.holders, content.oids], ['duplicate_key', 'risk.gateway.api', ['psm_00000002'], ['psm_00000003']]);
  const prov = await c.rows('provenance');
  assert.equal(prov.length, 6);
  assert.deepEqual(prov.find((p) => p.oid === 'psm_00000001'), {
    ...prov.find((p) => p.oid === 'psm_00000001'),
    op: '设属性', field: 'key', value: 'payment.core.api', source_kind: '手工', mode: '自动', run_id: 'bfk_PSM',
  });

  // 重跑：什么都不新增
  const again = await c.cli('check', '--backfill-keys');
  assert.equal(again.code, 0);
  for (const t of Object.values(again.out.data.types)) assert.deepEqual([t.write, t.candidates_created, t.provenance_created], [0, 0, 0]);
  assert.equal((await c.rows('candidates')).length, 2);
  assert.equal((await c.rows('provenance')).length, 6);

  // 冲突候选不能直接采纳，提示用 merge
  const acc = await c.cli('accept', cands[0].record_id);
  assert.match(acc.out.data.results[0].error, /merge/);

  // 合并后重跑：保留对象补上标识
  await c.cli('merge', 'psm_00000005', '--into', 'psm_00000004');
  const after = await c.cli('check', '--backfill-keys', '--type', 'PSM');
  assert.equal(after.out.data.types.PSM.write, 1);
  assert.equal(await c.key('PSM', 'psm_00000004'), 'billing.ledger.rpc');
});

test('check --backfill-keys：中途失败（溯源已写、标识没写）后重跑补齐标识，不重复记溯源', async () => {
  const c = await setup();
  await c.S.provenance.batchCreate([{ summary: 'psm_00000001.唯一标识 = payment.core.api（回填）', oid: 'psm_00000001', op: ['设属性'], run_id: 'bfk_PSM' }]);
  const r = await c.cli('check', '--backfill-keys', '--type', 'PSM');
  assert.equal(r.out.data.types.PSM.provenance_created, 0);
  assert.equal(await c.key('PSM', 'psm_00000001'), 'payment.core.api');
  assert.equal((await c.rows('provenance')).length, 1);
});

test('check --backfill-keys 参数校验：没有 key 的类型、和 --stale 混用', async () => {
  const c = await setup();
  const todo = await c.cli('check', '--backfill-keys', '--type', 'Todo');
  assert.equal(todo.code, 1);
  assert.match(todo.out.error.message, /没有声明 key/);
  const mixed = await c.cli('check', '--backfill-keys', '--stale');
  assert.equal(mixed.code, 1);
});
