// 真实执行 bin/butler，lark-cli 和 botmux 换成可执行的假程序。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/butler', import.meta.url));
const FAKE_LARK = fileURLToPath(new URL('./fake-lark-cli.mjs', import.meta.url));

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'butler-e2e-'));
  const statePath = join(dir, 'lark.json');
  writeFileSync(statePath, JSON.stringify({ chats: [], members: { oc_back1: { users: [{ member_id: 'ou_me' }], bots: [{ app_id: 'cli_butler' }], truncations: [] } } }));
  // 假 botmux：建群成功但后续步骤失败，按真实协议先写群 ID 再以 1 退出
  writeFileSync(join(dir, 'botmux'), `#!${process.execPath}
const fs = require('fs');
const s = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, 'utf8'));
s.chats.push({ chat_id: 'oc_back1', name: process.argv[process.argv.indexOf('--name') + 1] });
fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(s));
console.log('oc_back1');
console.error('群主转让失败');
process.exitCode = 1;
`);
  chmodSync(join(dir, 'botmux'), 0o755);
  const run = (home, ...args) => {
    const r = spawnSync(process.execPath, [BIN, ...args], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}${delimiter}${process.env.PATH}`, BUTLER_HOME: join(dir, home), BUTLER_LARK_BIN: FAKE_LARK, FAKE_LARK_STATE: statePath,
        LARKSUITE_CLI_APP_ID: 'cli_wrong', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'u-secret',
        BOTMUX_CHAT_TYPE: 'p2p', BOTMUX_CHAT_ID: 'oc_p2p', BOTMUX_LARK_APP_ID: 'cli_butler',
      },
    });
    assert.equal(r.stderr, '');
    return { status: r.status, out: JSON.parse(r.stdout) };
  };
  return {
    run,
    state: () => JSON.parse(readFileSync(statePath, 'utf8')),
    setState: (patch) => writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, 'utf8')), ...patch })),
    config: (home) => JSON.parse(readFileSync(join(dir, home, 'config.json'), 'utf8')),
  };
}

test('初始化全程：建表 → 加文档应用 → 后台群 → 换机器绑定', () => {
  const w = world();
  assert.deepEqual(w.run('a', 'chat', 'set', 'oc_1', '--ignore', 'true').out.error.code, 'not_initialized');

  w.setState({ botDenied: true });
  const created = w.run('a', 'init', '--app-id', 'cli_butler', '--create');
  assert.equal(created.status, 0);
  assert.equal(created.out.data.action, 'created');
  assert.match(created.out.data.checks.find((c) => c.name === 'bot_write_base').hint, /添加文档应用/);

  w.setState({ botDenied: false });
  const backstage = w.run('a', 'init', '--backstage');
  assert.deepEqual(backstage.out.data.checks.filter((c) => !c.ok), []);
  assert.equal(w.config('a').backstage_chat_id, 'oc_back1');
  assert.equal(w.config('a').p2p_chat_id, 'oc_p2p');

  const state = w.state();
  state.tables[1].fields = state.tables[1].fields.filter((f) => f.name !== '代码目录');
  w.setState({ tables: state.tables });
  const bound = w.run('b', 'init', '--app-id', 'cli_butler', '--bind', created.out.data.url, '--backstage');
  assert.equal(bound.out.data.action, 'bound');
  assert.deepEqual(bound.out.data.added, ['影子群.代码目录']);
  assert.deepEqual(bound.out.data.checks.filter((c) => !c.ok), []);
  assert.equal(w.config('b').backstage_chat_id, 'oc_back1');
  assert.deepEqual(w.config('b').tables.mine, w.config('a').tables.mine);

  const after = w.state();
  assert.equal(after.writes.filter((x) => x === '+base-create').length, 1);
  assert.equal(after.chats.length, 1);
  assert.ok(after.calls.every((c) => c.profile === 'cli_butler' && ['user', 'bot'].includes(c.as) && !c.leaked.length));
});
