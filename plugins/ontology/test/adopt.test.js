import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, basename } from 'node:path';
import { readRow } from '../lib/objects.js';
import { loadExampleSchema, loadSystemTemplate } from '../lib/config.js';
import { mergeProposals, normalizeDefinition } from '../lib/adopt.js';
import { initBase, writeTemp, runCli } from './helpers.js';

const SYSTEM = loadSystemTemplate().tables;

const TEAM = { type: 'PSM', properties: { team: { name: '负责团队', type: 'text' } } };
const ALERT = { Alert: { name: '告警', prefix: 'alt', properties: { level: { name: '级别', type: 'select', options: ['P0', 'P1'] } } } };
const HANDLES = { handles: { from: 'Person', to: 'Alert', name: '处理告警', inverse: 'handledBy', inverse_name: '处理人' } };

/** init 一个假 base，ingest 一批提案，返回上下文和 标题 → 提案 record_id。 */
async function setup(proposals) {
  const c = await initBase();
  const { out } = await c.cli('ingest', '--file', writeTemp(c.env, 'p.json', { schema_proposals: proposals }));
  c.ids = Object.fromEntries(out.data.proposals.map((p) => [p.title, p.record_id]));
  c.schemaFile = () => JSON.parse(readFileSync(c.env.ONTOLOGY_SCHEMA, 'utf8'));
  c.configFile = () => JSON.parse(readFileSync(c.env.ONTOLOGY_CONFIG, 'utf8'));
  c.status = async () => Object.fromEntries((await c.S.proposals.list()).map((r) => {
    const v = readRow(SYSTEM.proposals.fields, r);
    return [v.title, v.status];
  }));
  c.backups = () => readdirSync(dirname(c.env.ONTOLOGY_SCHEMA)).filter((f) => f.startsWith(`${basename(c.env.ONTOLOGY_SCHEMA)}.bak.`));
  return c;
}

const prop = (title, definition) => ({ kind: '新属性', title, definition, example: '原文' });

test('schema adopt 新属性：合进 ontology.json（先备份）、补建列、写配置、提案改为已采纳', async () => {
  const c = await setup([prop('PSM 新增属性 负责团队', TEAM)]);
  const { out } = await c.cli('schema', 'adopt', c.ids['PSM 新增属性 负责团队']);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(out.data.added.map((a) => a.path), ['types.PSM.properties.team']);
  assert.deepEqual(out.data.provision_plan, { tables: [], fields: ['PSM.负责团队'] });
  assert.deepEqual(out.data.created.fields, ['PSM.负责团队']);
  assert.deepEqual(c.schemaFile().types.PSM.properties.team, TEAM.properties.team);
  assert.ok(c.configFile().types.PSM.fields['prop.team']);
  assert.equal(c.backups().length, 1);
  assert.deepEqual(JSON.parse(readFileSync(out.data.backup, 'utf8')), loadExampleSchema());
  assert.deepEqual(await c.status(), { 'PSM 新增属性 负责团队': '已采纳' });

  // 再采纳同一条：已采纳的跳过，不动 schema
  const again = await c.cli('schema', 'adopt', c.ids['PSM 新增属性 负责团队']);
  assert.equal(again.out.data.adopted.length, 0);
  assert.match(again.out.data.skipped[0].skipped, /已采纳/);
});

test('schema adopt --dry-run：新类型和引用它的新关系一起，只返回改动和建表计划，不写任何东西', async () => {
  const c = await setup([
    { kind: '新类型', title: '新增类型 告警', definition: ALERT },
    { kind: '新关系', title: '人员 处理 告警', definition: { links: HANDLES } },
  ]);
  const ids = [c.ids['新增类型 告警'], c.ids['人员 处理 告警']];
  const before = c.base.calls.length;
  const { out } = await c.cli('schema', 'adopt', ...ids, '--dry-run');
  assert.equal(out.data.dry_run, true);
  assert.deepEqual(out.data.added.map((a) => a.path), ['types.Alert', 'links.handles']);
  assert.deepEqual(out.data.provision_plan, { tables: ['告警'], fields: ['人员.处理告警', '告警.处理人'] });
  assert.ok(c.base.calls.slice(before).every((a) => !/create|update/.test(a[1])), 'dry-run 不应写表');
  assert.deepEqual(c.schemaFile(), loadExampleSchema());
  assert.equal(c.backups().length, 0);
  assert.deepEqual(Object.values(await c.status()), ['待处理', '待处理']);

  // 真采纳：建表、双向关联生成反向列
  const real = await c.cli('schema', 'adopt', ...ids);
  assert.equal(real.out.ok, true, JSON.stringify(real.out));
  const cfg = c.configFile();
  assert.ok(cfg.types.Alert.table_id);
  assert.ok(cfg.types.Person.fields['link.handles']);
  assert.ok(cfg.types.Alert.fields['link.handledBy']);
  assert.deepEqual(Object.keys(c.schemaFile().types).at(-1), 'Alert');
  assert.deepEqual(Object.values(await c.status()), ['已采纳', '已采纳']);
});

test('schema adopt：校验失败一次报出，schema、表格和提案状态都不变', async () => {
  const c = await setup([
    prop('PSM 改描述', { type: 'PSM', properties: { description: { name: '描述', type: 'number' } } }), // key 已存在且定义不同
    prop('缺类型', { team: { name: '负责团队', type: 'text' } }), // 新属性没写 type
    prop('不存在的类型', { type: 'Ghost', properties: { x: { name: 'x', type: 'text' } } }),
    { kind: '新类型', title: 'prefix 重复', definition: { Alert: { name: '告警', prefix: 'psm' } } },
  ]);
  const before = c.base.calls.length;
  const { out } = await c.cli('schema', 'adopt', ...Object.values(c.ids));
  assert.equal(out.error.code, 'invalid_schema');
  for (const part of ['types.PSM.properties.description 已存在且定义不同', '{"type": "<类型key>"', '类型「Ghost」不存在']) {
    assert.ok(out.error.message.includes(part), `缺少：${part}\n${out.error.message}`);
  }
  assert.ok(c.base.calls.slice(before).every((a) => !/create|update/.test(a[1])));
  assert.deepEqual(c.schemaFile(), loadExampleSchema());
  assert.ok(Object.values(await c.status()).every((s) => s === '待处理'));

  // 单独采纳 prefix 重复的：合并通过，整体校验报错
  const prefix = await c.cli('schema', 'adopt', c.ids['prefix 重复']);
  assert.equal(prefix.out.error.code, 'invalid_schema');
  assert.match(prefix.out.error.message, /prefix「psm」重复/);
});

test('schema adopt：provision 失败时回滚 ontology.json，提案状态不变', async () => {
  const c = await setup([prop('PSM 新增属性 负责团队', TEAM)]);
  const failing = async (args) => {
    if (args[1] === '+field-create') throw new Error('网络断了');
    return c.base.run(args);
  };
  const { out } = await runCli(['schema', 'adopt', c.ids['PSM 新增属性 负责团队']], c.env, { run: failing });
  assert.equal(out.ok, false);
  assert.match(out.error.message, /已回滚.*网络断了/);
  assert.deepEqual(c.schemaFile(), loadExampleSchema());
  assert.equal(c.backups().length, 1, '备份保留');
  assert.equal(c.configFile().types.PSM.fields['prop.team'], undefined);
  assert.deepEqual(await c.status(), { 'PSM 新增属性 负责团队': '待处理' });
});

test('schema reject：只改状态，不动 schema；未知子命令和找不到的提案报错', async () => {
  const c = await setup([prop('PSM 新增属性 负责团队', TEAM)]);
  const { out } = await c.cli('schema', 'reject', c.ids['PSM 新增属性 负责团队']);
  assert.equal(out.data.rejected.length, 1);
  assert.deepEqual(await c.status(), { 'PSM 新增属性 负责团队': '已拒绝' });
  assert.deepEqual(c.schemaFile(), loadExampleSchema());
  assert.equal((await c.cli('schema', 'drop')).out.error.code, 'invalid_args');
  assert.equal((await c.cli('schema', 'adopt', 'recNope')).out.error.code, 'not_found');
  assert.equal((await c.cli('schema', 'adopt')).out.error.code, 'invalid_args');
});

test('schema adopt 新选项：追加到已有多选属性，provision 给列补选项；之后同一个值能写入', async () => {
  const c = await setup([
    { kind: '新选项', title: 'PSM idc 新增 sgcisb', definition: { type: 'PSM', property: 'idc', options: ['sgcisb'] }, example: '部署在 sgcisb' },
  ]);
  const id = c.ids['PSM idc 新增 sgcisb'];
  const dry = await c.cli('schema', 'adopt', id, '--dry-run');
  assert.deepEqual(dry.out.data.provision_plan, { tables: [], fields: [], options: ['types.PSM.properties.idc.options: sgcisb'] });

  const { out } = await c.cli('schema', 'adopt', id);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(c.schemaFile().types.PSM.properties.idc.options, ['lf', 'hl', 'mycisb', 'sgcisa', 'sgcisb']);
  assert.deepEqual(out.data.created.options, ['PSM.idc: sgcisb']);
  assert.deepEqual(await c.status(), { 'PSM idc 新增 sgcisb': '已采纳' });

  const ing = await c.cli('ingest', '--file', writeTemp(c.env, 'x.json', {
    objects: [{ ref: 'p', type: 'PSM', name: 'pay.sg.api', match: 'new', properties: { idc: ['sgcisb'] }, confidence: 0.9 }],
  }));
  assert.deepEqual(ing.out.data.rejected, []);
  assert.equal(ing.out.data.written.objects[0].created, true);
});

test('mergeProposals 新选项：已有选项算已存在；属性不是单选/多选时报错；定义格式不对报错', () => {
  const schema = loadExampleSchema();
  const ok = mergeProposals(schema, [{ record_id: 'r1', kind: '新选项', definition: { type: 'PSM', property: 'idc', options: ['lf'] } }]);
  assert.deepEqual(ok.added, []);
  assert.deepEqual(ok.present, [{ proposal: 'r1', path: 'types.PSM.properties.idc.options' }]);
  assert.throws(() => mergeProposals(schema, [{ record_id: 'r2', kind: '新选项', definition: { type: 'PSM', property: 'description', options: ['x'] } }]), /不是已定义的单选\/多选属性/);
  assert.throws(() => normalizeDefinition('新选项', { type: 'PSM', options: ['x'] }), /新选项的「定义」/);
});

test('mergeProposals：定义相同的算已存在；定义可以是 JSON 字符串；三种写法都能解析', () => {
  const schema = loadExampleSchema();
  const existing = { type: 'PSM', properties: { description: schema.types.PSM.properties.description } };
  const r = mergeProposals(schema, [
    { record_id: 'r1', kind: '新属性', definition: JSON.stringify(existing) },
    { record_id: 'r2', kind: '新类型', definition: { types: ALERT } },
    { record_id: 'r3', kind: '新关系', definition: HANDLES },
  ]);
  assert.deepEqual(r.present, [{ proposal: 'r1', path: 'types.PSM.properties.description' }]);
  assert.deepEqual(r.added.map((a) => a.path), ['types.Alert', 'links.handles']);
  assert.equal(schema.types.Alert, undefined, '不改入参');
  assert.throws(() => normalizeDefinition('新属性', '{oops'), /不是合法 JSON/);
  assert.throws(() => normalizeDefinition('其他', {}), /无法采纳/);
});
