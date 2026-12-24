import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLark, userOpenId } from '../lib/lark.js';
import { fakeLark } from './helpers.js';

/** 假的 lark-cli：记录参数和 LARKSUITE_CLI_* 变量，再按给定内容输出。 */
function setup({ stdout = '', stderr = '', exit = 0 }, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'butler-lark-'));
  const bin = join(dir, 'lark-cli');
  const log = join(dir, 'log.json');
  writeFileSync(bin, `#!${process.execPath}
require('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify({
  args: process.argv.slice(2), env: Object.keys(process.env).filter((k) => k.startsWith('LARKSUITE_CLI_')).sort() }));
process.stdout.write(${JSON.stringify(stdout)});
process.stderr.write(${JSON.stringify(stderr)});
process.exitCode = ${exit};
`);
  chmodSync(bin, 0o755);
  return { lark: createLark({ appId: 'cli_x', env: { PATH: process.env.PATH, BUTLER_LARK_BIN: bin, ...env } }), log: () => JSON.parse(readFileSync(log, 'utf8')) };
}

const failure = (error) => ({ stderr: `botmux: 本轮没有真人发起\n${JSON.stringify({ ok: false, error }, null, 2)}\n`, exit: 1 });

test('每次调用都带 --profile 和 --as，并去掉四个凭证变量', async () => {
  const secrets = { LARKSUITE_CLI_APP_ID: 'a', LARKSUITE_CLI_APP_SECRET: 's', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'u', LARKSUITE_CLI_TENANT_ACCESS_TOKEN: 't', LARKSUITE_CLI_BRAND: 'feishu' };
  const { lark, log } = setup({ stdout: '{"ok":true,"data":{"x":1}}' }, secrets);
  assert.deepEqual(await lark.user(['im', '+chat-list']), { x: 1 });
  assert.deepEqual(log(), { args: ['im', '+chat-list', '--profile', 'cli_x', '--as', 'user'], env: ['LARKSUITE_CLI_BRAND'] });
  await lark.bot(['base', '+table-list']);
  assert.deepEqual(log().args.slice(-2), ['--as', 'bot']);
});

test('授权类错误转成 auth_required，其他是 lark_error 并附原文；stderr 前面的提示不影响解析', async () => {
  for (const error of [
    { type: 'config', subtype: 'not_configured' },
    { type: 'authentication', subtype: 'token_expired', code: 99991677 },
    { type: 'authorization', subtype: 'missing_scope', code: 99991679 },
    { type: 'api', subtype: 'unknown', code: 1254302 },
  ]) {
    await assert.rejects(setup(failure(error)).lark.user(['im', 'x']), { code: 'auth_required' });
  }
  await assert.rejects(setup(failure({ type: 'api', code: 230002, message: 'not in chat' })).lark.bot(['im', 'x']), (e) => {
    assert.equal(e.code, 'lark_error');
    assert.match(e.message, /230002.*not in chat/);
    assert.equal(e.lark.code, 230002);
    return true;
  });
});

test('botmux 包装器拒绝给身份（退出码 77）是 auth_required；没有输出时不带出命令行内容', async () => {
  await assert.rejects(setup({ stderr: 'botmux: lark_tool_identity_unavailable\n', exit: 77 }).lark.user(['im', 'x']), { code: 'auth_required' });
  await assert.rejects(setup({ exit: 2 }).lark.bot(['base', '+record-upsert', '--json', '机密内容']), (e) => {
    assert.equal(e.code, 'lark_error');
    assert.doesNotMatch(e.message, /机密内容/);
    return true;
  });
  await assert.rejects(createLark({ appId: 'cli_x', bin: '/nonexistent/lark-cli' }).bot(['im', 'x']), { code: 'lark_error', message: /找不到 lark-cli/ });
});

test('open_id 只认管家应用下的授权', async () => {
  assert.equal(await userOpenId(fakeLark(), 'cli_butler'), 'ou_me');
  await assert.rejects(userOpenId(fakeLark(), 'cli_other'), { code: 'auth_required', message: /cli_butler/ });
  await assert.rejects(userOpenId(fakeLark(null, { whoami: { appId: 'cli_butler', available: false, hint: '请登录' } }), 'cli_butler'), { code: 'auth_required', message: /请登录/ });
});
