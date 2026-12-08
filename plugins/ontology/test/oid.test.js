import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newOid, typeOfOid } from '../lib/oid.js';
import { loadExampleSchema } from '../lib/config.js';

test('newOid：前缀 + 8 位 base36', () => {
  assert.equal(newOid('psm', () => Uint8Array.from([0, 1, 10, 35, 36, 71, 255, 100])), 'psm_01az0z3s');
  assert.match(newOid('res'), /^res_[0-9a-z]{8}$/);
  assert.notEqual(newOid('res'), newOid('res'));
});

test('typeOfOid：按前缀找类型，格式不对或前缀未知报 invalid_args', () => {
  const s = loadExampleSchema();
  assert.equal(typeOfOid(s, 'psm_k3m9x2a7'), 'PSM');
  assert.equal(typeOfOid(s, 'todo_k3m9x2a7'), 'Todo');
  assert.throws(() => typeOfOid(s, 'xyz_k3m9x2a7'), { code: 'invalid_args' });
  assert.throws(() => typeOfOid(s, 'psm_short'), { code: 'invalid_args' });
  assert.throws(() => typeOfOid(s, 'payment.core.api'), { code: 'invalid_args', message: /psm（PSM）/ });
});
