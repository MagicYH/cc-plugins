import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLarkRunner, runRaw, userOpenIdFromStatus } from '../lib/lark.js';
import { runCli, tempEnv, fakeLark } from './helpers.js';

// 假的 lark-cli：记录参数，把给定 JSON 写到 stdout（出错时同真实 lark-cli，写 stderr 并以 3 退出）
function fakeBin(output, { stderr = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-inbox-lark-'));
  const bin = join(dir, 'lark-cli');
  const log = join(dir, 'args.json');
  writeFileSync(bin, `#!/usr/bin/env node
require('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
process.${stderr ? 'stderr' : 'stdout'}.write(${JSON.stringify(JSON.stringify(output))});
${stderr ? 'process.exitCode = 3;' : ''}
`);
  chmodSync(bin, 0o755);
  return { bin, args: () => JSON.parse(readFileSync(log, 'utf8')) };
}

test('runner 以用户身份调用 lark-cli，返回 data', async () => {
  const { bin, args } = fakeBin({ ok: true, data: { x: 1 } });
  assert.deepEqual(await createLarkRunner(bin)(['base', '+base-get']), { x: 1 });
  assert.deepEqual(args(), ['base', '+base-get', '--as', 'user']);
});

test('runner 把 stderr 里的错误转成 lark_error', async () => {
  const { bin } = fakeBin({ ok: false, error: { code: 99991672, message: 'scope missing' } }, { stderr: true });
  await assert.rejects(createLarkRunner(bin)(['im', '+chat-list']), (e) => {
    assert.equal(e.code, 'lark_error');
    assert.match(e.message, /99991672/);
    return true;
  });
});

test('runRaw 不加 --as，直接返回原始 JSON；从 auth status 取 open_id', async () => {
  const status = { identity: 'user', identities: { user: { available: true, openId: 'ou_me' }, bot: {} } };
  const { bin, args } = fakeBin(status);
  assert.deepEqual(await runRaw(['auth', 'status'], bin), status);
  assert.deepEqual(args(), ['auth', 'status']);
  assert.equal(userOpenIdFromStatus(status), 'ou_me');
  assert.throws(() => userOpenIdFromStatus({ identities: { user: { available: false, hint: '请登录' } } }), { code: 'auth_required' });
});

test('成功输出 {ok:true,data}，退出码 0', async () => {
  const lark = fakeLark(() => ({ record: { record_id_list: ['recLog'] } }));
  const { code, out } = await runCli(['log', '--json', '{"scanned":3,"hits":1}'], tempEnv(), { run: lark.run, now: () => 99 });
  assert.equal(code, 0);
  assert.deepEqual(out, { ok: true, data: { run_id: '99', record_id: 'recLog' } });
});

test('失败输出 {ok:false,error:{code,message}}，退出码非 0', async () => {
  const { code, out } = await runCli(['commit', 'oc_1'], tempEnv(), { run: async () => ({}) });
  assert.equal(code, 1);
  assert.deepEqual(Object.keys(out), ['ok', 'error']);
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'invalid_args');
  assert.match(out.error.message, /--watermark-ms/);
});

test('未初始化时提示先 init；lark 报错原样透出', async () => {
  const missing = await runCli(['scan'], tempEnv(null));
  assert.equal(missing.out.error.code, 'not_initialized');
  const failing = await runCli(['scan'], tempEnv(), { run: async () => { throw new (await import('../lib/errors.js')).InboxError('lark_error', 'boom'); } });
  assert.equal(failing.code, 1);
  assert.deepEqual(failing.out.error, { code: 'lark_error', message: 'boom' });
});
