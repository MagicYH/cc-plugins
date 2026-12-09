import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coerceProperty, isEmptyValue, sameValue, displayOf, coveredBy, unionValue } from '../lib/values.js';

const select = { type: 'select', options: ['在线', '下线中'] };

test('coerceProperty：按类型校验并转成写入格式', () => {
  assert.deepEqual(coerceProperty({ type: 'text' }, ' 值班 '), { ok: true, write: '值班', display: '值班' });
  assert.deepEqual(coerceProperty({ type: 'number' }, '3'), { ok: true, write: 3, display: 3 });
  assert.deepEqual(coerceProperty(select, '在线'), { ok: true, write: ['在线'], display: '在线' });
  assert.equal(coerceProperty(select, '维护中').ok, false);
  assert.equal(coerceProperty(select, ['在线']).ok, false, '单选不接受数组');
  assert.deepEqual(coerceProperty({ type: 'select', multiple: true, options: [{ name: 'a' }, { name: 'b' }] }, ['a', 'b']).write, ['a', 'b']);
  const date = coerceProperty({ type: 'datetime' }, '2026-12-20');
  assert.equal(date.write, Date.parse('2026-12-20T00:00:00+08:00'));
  assert.equal(date.display, '2026-12-19T16:00:00.000Z');
  assert.equal(coerceProperty({ type: 'datetime' }, '下周').ok, false);
  assert.deepEqual(coerceProperty({ type: 'user' }, 'ou_abc').write, [{ id: 'ou_abc' }]);
  assert.equal(coerceProperty({ type: 'user' }, '李雷').ok, false);
  assert.equal(coerceProperty({ type: 'text' }, '').ok, false);
  assert.equal(coerceProperty({ type: 'checkbox' }, 'yes').ok, false);
});

test('isEmptyValue / sameValue：按读回格式比较', () => {
  assert.ok(isEmptyValue(null) && isEmptyValue('') && isEmptyValue([]) && !isEmptyValue('x'));
  assert.ok(sameValue(select, '在线', '在线'));
  assert.ok(!sameValue(select, '在线', '下线中'));
  assert.ok(sameValue({ type: 'user' }, { id: 'ou_1', name: '李雷' }, 'ou_1'));
  assert.ok(sameValue({ type: 'datetime' }, '2026-12-19T16:00:00.000Z', coerceProperty({ type: 'datetime' }, '2026-12-20').display));
  assert.ok(sameValue({ type: 'select', multiple: true }, ['b', 'a'], ['a', 'b']));
  assert.equal(displayOf({ type: 'user' }, { id: 'ou_1', name: '李雷' }), 'ou_1');
});

test('coveredBy / unionValue：多选按子集判断和并集，其余类型同 sameValue', () => {
  const multi = { type: 'select', multiple: true, options: ['lf', 'hl', 'mycisb'] };
  assert.ok(coveredBy(multi, ['lf', 'hl'], ['hl']));
  assert.ok(coveredBy(multi, ['lf', 'hl'], 'lf'));
  assert.ok(!coveredBy(multi, ['lf'], ['lf', 'mycisb']));
  assert.ok(coveredBy(select, '在线', '在线') && !coveredBy(select, '在线', '下线中'));
  assert.deepEqual(unionValue(multi, ['lf', 'hl'], ['mycisb', 'lf']), ['lf', 'hl', 'mycisb']);
  assert.equal(unionValue(select, '在线', '下线中'), '下线中');
});
