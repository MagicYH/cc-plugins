import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLarkRunner, isRateLimited } from '../lib/lark.js';

/** 按顺序返回预设结果的假 exec；记录调用参数。 */
function script(results) {
  const calls = [];
  const exec = async (_bin, args) => {
    calls.push(args);
    return results[Math.min(calls.length - 1, results.length - 1)];
  };
  return { exec, calls };
}
const okResult = { err: null, stdout: JSON.stringify({ ok: true, data: { n: 1 } }), stderr: '' };
const limited = { err: new Error('exit 1'), stdout: '', stderr: JSON.stringify({ ok: false, error: { type: 'api', code: 99991400, message: 'request trigger frequency limit' } }) };
const http429 = { err: new Error('exit 1'), stdout: '', stderr: 'Error: HTTP 429 Too Many Requests' };
const other = { err: new Error('exit 1'), stdout: '', stderr: JSON.stringify({ ok: false, error: { code: 1254291, message: 'conflict' } }) };

test('isRateLimited：99991400、HTTP 429 算限流，其他错误码不算', () => {
  assert.ok(isRateLimited('{"code":99991400}'));
  assert.ok(isRateLimited('HTTP 429 Too Many Requests'));
  assert.ok(isRateLimited('{"status":429}'));
  assert.ok(!isRateLimited('{"code":1254291}'));
  assert.ok(!isRateLimited('{"code":4290001}'));
});

test('限流时按 1s、2s 退避重试，成功后返回数据；固定追加 --as user', async () => {
  const { exec, calls } = script([limited, http429, okResult]);
  const sleeps = [];
  const run = createLarkRunner('lark-cli', { exec, sleep: async (ms) => sleeps.push(ms) });
  assert.deepEqual(await run(['base', '+record-list']), { n: 1 });
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [1000, 2000]);
  assert.deepEqual(calls[0].slice(-2), ['--as', 'user']);
});

test('重试 3 次仍被限流就报错；非限流错误不重试', async () => {
  const limitedOnly = script([limited]);
  const sleeps = [];
  const run = createLarkRunner('lark-cli', { exec: limitedOnly.exec, sleep: async (ms) => sleeps.push(ms) });
  await assert.rejects(run(['base', '+record-list']), (e) => e.code === 'lark_error' && /99991400/.test(e.message));
  assert.equal(limitedOnly.calls.length, 4);
  assert.deepEqual(sleeps, [1000, 2000, 4000]);

  const failing = script([other]);
  const run2 = createLarkRunner('lark-cli', { exec: failing.exec, sleep: async () => assert.fail('不应重试') });
  await assert.rejects(run2(['base', '+record-batch-create']), /1254291/);
  assert.equal(failing.calls.length, 1);
});
