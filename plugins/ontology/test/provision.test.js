import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { matchFields, parseBaseToken } from '../lib/provision.js';
import { loadExampleSchema } from '../lib/config.js';
import { fakeBase, flag, tempEnv, runCli } from './helpers.js';

test('parseBaseToken 支持链接和 token', () => {
  assert.equal(parseBaseToken('https://x.feishu.cn/base/BascnAbc123?table=tbl'), 'BascnAbc123');
  assert.equal(parseBaseToken('BascnAbc123'), 'BascnAbc123');
  assert.throws(() => parseBaseToken('not a/token'), { code: 'invalid_args' });
});

test('matchFields 按名字对字段，报告缺失和类型冲突', () => {
  const r = matchFields(
    { a: { name: 'A', type: 'text' }, b: { name: 'B', type: 'number' }, c: { name: 'C', type: 'text' } },
    [{ id: 'f1', name: 'A', type: 'text' }, { id: 'f2', name: 'B', type: 'text' }],
  );
  assert.deepEqual(r.fields, { a: 'f1' });
  assert.deepEqual(r.missing, ['c']);
  assert.equal(r.conflicts.length, 1);
});

test('init：没有 schema 时复制示例；建 5 张对象表 + 4 张系统表；跨表双向、同表单向；配置齐全', async () => {
  const env = tempEnv(null);
  const base = fakeBase();
  const { code, out } = await runCli(['init'], env, { run: base.run });
  assert.equal(code, 0, JSON.stringify(out));
  assert.equal(out.data.action, 'created');
  assert.equal(out.data.schema_created, true);
  assert.deepEqual(JSON.parse(readFileSync(env.ONTOLOGY_SCHEMA, 'utf8')), loadExampleSchema());
  assert.deepEqual(base.state.tables.map((t) => t.name), ['人员', 'PSM', '部署流水线', '依赖资源', '待办', '候选', 'schema 提案', '溯源', '问题记录']);

  const linkCreates = base.calls.filter((c) => c[1] === '+field-create').map((c) => JSON.parse(flag(c, '--json'))).flat().filter((d) => d.type === 'link');
  const calls = linkCreates.find((d) => d.name === '调用下游');
  assert.equal(calls.bidirectional, false);
  assert.equal(calls.bidirectional_link_field_name, undefined);
  const owns = linkCreates.find((d) => d.name === '负责PSM');
  assert.equal(owns.bidirectional, true);
  assert.equal(owns.bidirectional_link_field_name, '负责人');

  const config = JSON.parse(readFileSync(env.ONTOLOGY_CONFIG, 'utf8'));
  const psmTable = base.state.tables.find((t) => t.name === 'PSM').id;
  assert.equal(config.types.PSM.table_id, psmTable);
  const psmFields = base.state.fields[psmTable];
  assert.equal(config.types.PSM.fields['link.ownedBy'], psmFields.find((f) => f.name === '负责人').id);
  assert.equal(config.types.PSM.fields['link.calls'], psmFields.find((f) => f.name === '调用下游').id);
  assert.equal(config.types.PSM.fields['link.calledBy'], undefined);
  assert.equal(config.auto_accept_threshold, 0.8);
  assert.ok(config.system.provenance.fields.oid);
  assert.ok(out.data.created.fields.includes('PSM.负责人'));

  // 再次执行：复用，不建任何东西
  const again = await runCli(['init'], env, { run: base.run });
  assert.equal(again.out.data.action, 'reused');
  assert.deepEqual(again.out.data.created, { tables: [], fields: [], options: [] });
});

test('provision：schema 新增属性和关系后只补建缺的', async () => {
  const env = tempEnv();
  const base = fakeBase();
  await runCli(['init'], env, { run: base.run });
  const schema = loadExampleSchema();
  schema.types.PSM.properties.sla = { name: 'SLA 等级', type: 'select', options: ['S1', 'S2'] };
  schema.links.onCall = { from: 'Person', to: 'PSM', name: '值班PSM', inverse: 'onCallBy', inverse_name: '值班人' };
  const { writeFileSync } = await import('node:fs');
  writeFileSync(env.ONTOLOGY_SCHEMA, JSON.stringify(schema));

  // 未 provision 前其他命令报 config_incomplete
  const stale = await runCli(['get', 'psm_k3m9x2a7'], env, { run: base.run });
  assert.equal(stale.out.error.code, 'config_incomplete');
  assert.match(stale.out.error.message, /ontology provision/);

  const { code, out } = await runCli(['provision'], env, { run: base.run });
  assert.equal(code, 0, JSON.stringify(out));
  assert.deepEqual(out.data.created, { tables: [], fields: ['PSM.SLA 等级', '人员.值班PSM', 'PSM.值班人'], options: [] });
  const config = JSON.parse(readFileSync(env.ONTOLOGY_CONFIG, 'utf8'));
  assert.ok(config.types.PSM.fields['prop.sla']);
  assert.ok(config.types.PSM.fields['link.onCallBy']);
});

test('provision：同名不同类型、反向列名被占用时报错', async () => {
  const env = tempEnv();
  const base = fakeBase();
  await runCli(['init'], env, { run: base.run });
  const psm = base.state.tables.find((t) => t.name === 'PSM').id;
  base.state.fields[psm].find((f) => f.name === '描述').type = 'number';
  const r1 = await runCli(['provision'], env, { run: base.run });
  assert.equal(r1.out.error.code, 'config_incomplete');
  assert.match(r1.out.error.message, /「描述」应为 text，实际是 number/);

  base.state.fields[psm].find((f) => f.name === '描述').type = 'text';
  base.state.fields[psm].push({ id: 'fldManual', name: '值班人', type: 'text' });
  const { writeFileSync } = await import('node:fs');
  const schema = loadExampleSchema();
  schema.links.onCall = { from: 'Person', to: 'PSM', name: '值班PSM', inverse: 'onCallBy', inverse_name: '值班人' };
  writeFileSync(env.ONTOLOGY_SCHEMA, JSON.stringify(schema));
  const r2 = await runCli(['provision'], env, { run: base.run });
  assert.equal(r2.out.error.code, 'config_incomplete');
  assert.match(r2.out.error.message, /已有列「值班人」/);
});

test('init --bind：绑定已有 base；未 init 时其他命令报 not_initialized', async () => {
  const env = tempEnv(null);
  const r0 = await runCli(['search', '--type', 'PSM'], env, { run: async () => ({}) });
  assert.equal(r0.out.error.code, 'not_initialized');
  assert.ok(!existsSync(env.ONTOLOGY_CONFIG));

  const base = fakeBase();
  base.state.tables.push({ id: 'tblOld', name: '旧表' });
  base.state.fields.tblOld = [];
  base.state.records.tblOld = [];
  const { out } = await runCli(['init', '--bind', 'https://x.feishu.cn/base/BascnOld'], env, { run: base.run });
  assert.equal(out.data.action, 'bound');
  assert.equal(out.data.base_token, 'BascnOld');
  assert.equal(out.data.url, 'https://x.feishu.cn/base/BascnOld');
  assert.ok(!base.calls.some((c) => c[1] === '+base-create'));
  assert.equal(base.state.tables.length, 10);
});
