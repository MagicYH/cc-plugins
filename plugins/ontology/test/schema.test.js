import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateSchema, buildTemplates, stepsOf, resolveStep, toFieldDef } from '../lib/schema.js';
import { loadExampleSchema, loadSystemTemplate } from '../lib/config.js';

const system = loadSystemTemplate();
const clone = () => structuredClone(loadExampleSchema());

test('示例 schema 通过校验', () => {
  assert.doesNotThrow(() => validateSchema(clone(), system));
});

test('校验：一次报出所有问题', () => {
  const s = clone();
  s.types.Pipeline.prefix = 'psm'; // prefix 重复
  s.types.PSM.properties.oops = { name: '记录状态', type: 'text' }; // 和系统列同名
  s.types.PSM.properties.bad = { name: '坏', type: 'formula' }; // 类型不支持
  s.links.ghost = { from: 'Ghost', to: 'PSM', name: 'x', inverse: 'calledBy', inverse_name: 'y' }; // 类型不存在、反向名重复
  assert.throws(() => validateSchema(s, system), (e) => {
    assert.equal(e.code, 'invalid_schema');
    for (const part of ['prefix「psm」重复', '「记录状态」重复', 'PSM.bad 的 type', 'from「Ghost」', '「calledBy」重复']) {
      assert.ok(e.message.includes(part), `缺少：${part}\n${e.message}`);
    }
    return true;
  });
});

test('校验：反向列名和目标表已有列冲突', () => {
  const s = clone();
  s.links.owns.inverse_name = '描述'; // PSM 已有属性「描述」
  assert.throws(() => validateSchema(s, system), /表「PSM」里列名「描述」重复/);
});

test('校验：同表关系的反向名不占列名', () => {
  const s = clone();
  s.links.calls.inverse_name = '描述';
  assert.doesNotThrow(() => validateSchema(s, system));
});

test('toFieldDef：单选选项可写成字符串，默认单选', () => {
  assert.deepEqual(toFieldDef({ name: '环境', type: 'select', options: ['BOE', { name: '线上', hue: 'Red' }] }), {
    name: '环境', type: 'select', multiple: false, options: [{ name: 'BOE' }, { name: '线上', hue: 'Red' }],
  });
  assert.deepEqual(toFieldDef({ name: '账号', type: 'user' }), { name: '账号', type: 'user', multiple: false });
  assert.deepEqual(toFieldDef({ name: '仓库', type: 'text', style: { type: 'url' } }), { name: '仓库', type: 'text', style: { type: 'url' } });
});

test('buildTemplates：主字段在首位；跨表双向、同表单向；反向列挂在目标表', () => {
  const t = buildTemplates(clone(), system);
  assert.equal(Object.keys(t.objects.PSM.plain)[0], 'sys.name');
  assert.equal(t.objects.PSM.plain['sys.name'].name, '名称');
  const calls = t.objects.PSM.links.find((l) => l.linkKey === 'calls');
  assert.deepEqual(calls.def, { name: '调用下游', type: 'link', bidirectional: false });
  const owns = t.objects.Person.links.find((l) => l.linkKey === 'owns');
  assert.deepEqual(owns.def, { name: '负责PSM', type: 'link', bidirectional: true, bidirectional_link_field_name: '负责人' });
  assert.deepEqual(t.objects.PSM.reverse.map((r) => r.key).sort(), ['link.ownedBy', 'link.psmTodos']);
  assert.ok(!t.objects.PSM.keys.includes('link.calledBy'));
  assert.ok(t.objects.PSM.keys.includes('link.calls'));
  assert.deepEqual(Object.keys(t.system), ['candidates', 'proposals', 'provenance', 'questions']);
});

test('stepsOf / resolveStep：正向、跨表反向、同表反向', () => {
  const s = clone();
  assert.deepEqual(resolveStep(s, 'Resource', 'usedBy'), { step: 'usedBy', linkKey: 'dependsOn', direction: 'inverse', target: 'PSM', column: 'link.usedBy' });
  assert.deepEqual(resolveStep(s, 'PSM', 'calledBy'), { step: 'calledBy', linkKey: 'calls', direction: 'inverse', target: 'PSM', column: null, via: 'link.calls' });
  assert.deepEqual(resolveStep(s, 'PSM', 'calls').column, 'link.calls');
  assert.deepEqual(stepsOf(s, 'Pipeline').map((x) => x.step), ['deploys']);
  assert.throws(() => resolveStep(s, 'PSM', 'usedBy'), { code: 'invalid_args', message: /可走：ownedBy、calls、calledBy/ });
});
