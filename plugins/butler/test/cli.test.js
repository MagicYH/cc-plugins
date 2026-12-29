import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildContext } from '../lib/cli.js';
import { checkFlags, jsonFlag, parseArgs, textFlag } from '../lib/args.js';
import { formatDay, formatTime, parseTime } from '../lib/time.js';
import { fakeBase, fakeLark, memoryTables, runCli, sampleConfig, tempEnv } from './helpers.js';

test('参数：取值、等号、开关、@文件、未知参数', () => {
  const dir = mkdtempSync(join(tmpdir(), 'butler-args-'));
  writeFileSync(join(dir, 'a.json'), '[1]');
  const { positionals, flags } = parseArgs(['B-1', '--by-me', '--status', '已完成', '--result=a=b', '--json', `@${join(dir, 'a.json')}`]);
  assert.deepEqual(positionals, ['B-1']);
  assert.deepEqual([flags['by-me'], flags.status, flags.result], ['true', '已完成', 'a=b']);
  assert.deepEqual(jsonFlag(flags), [1]);
  assert.equal(textFlag({ summary: '文本' }, 'summary'), '文本');
  assert.throws(() => jsonFlag({ json: '@/nonexistent' }), { code: 'invalid_args' });
  assert.throws(() => jsonFlag({ json: '{' }), { code: 'invalid_args' });
  assert.throws(() => parseArgs(['--status']), { code: 'invalid_args' });
  assert.throws(() => checkFlags({ app_id: 'x' }, ['app-id']), { code: 'invalid_args' });
});

test('时间按北京时间', () => {
  assert.equal(formatTime(parseTime('2026-12-24 10:09')), '2026-12-24 10:09');
  assert.equal(parseTime('2026-12-24'), Date.UTC(2026, 11, 23, 16));
  assert.equal(parseTime('2026-12-24T02:09:00Z'), parseTime('2026-12-24 10:09'));
  assert.equal(formatDay(Date.UTC(2026, 11, 23, 16)), '2026-12-24');
  assert.equal(parseTime('2026-02-31'), null);
  assert.equal(parseTime('明天'), null);
});

test('没有配置：除 init 外的命令都不建表、不调飞书', async () => {
  const lark = fakeLark();
  const env = tempEnv(null);
  for (const command of ['chat', 'init']) {
    const { code, out } = await runCli([command], env, { lark });
    assert.equal(code, 1);
    assert.equal(out.error.code, 'not_initialized', command);
  }
  for (const command of ['scan', 'messages', 'commit', 'log', 'todo', 'mine']) {
    assert.throws(() => buildContext(command, env, { lark }), { code: 'not_initialized' });
  }
  assert.equal(buildContext('report', env, { lark }).config, null);
  assert.equal(lark.calls.length, 0);
});

test('配置不完整时按没初始化处理；完整时补默认参数', () => {
  const broken = sampleConfig();
  delete broken.tables.mine.fields.draft;
  assert.throws(() => buildContext('todo', tempEnv(broken)), { code: 'not_initialized', message: /tables\.mine\.fields\.draft/ });
  const ctx = buildContext('todo', tempEnv(sampleConfig({ settings: { max_chats: 5 } }), { BOTMUX_CHAT_ID: 'oc_1' }), { lark: fakeLark() });
  assert.deepEqual([ctx.settings.max_chats, ctx.settings.lookback_days, ctx.chatId], [5, 3, 'oc_1']);
});

test('未知命令和坏 JSON 配置都给出错误信封', async () => {
  assert.equal((await runCli(['nope'], tempEnv())).out.error.code, 'invalid_args');
  const env = tempEnv();
  writeFileSync(join(env.BUTLER_HOME, 'config.json'), '{');
  assert.equal((await runCli(['chat', 'set', 'oc_1', '--ignore', 'true'], env)).out.error.code, 'not_initialized');
});

test('state.json：读不出来当空的，更新是加锁读改写', async () => {
  const env = tempEnv();
  const { state, home } = buildContext('report', env, { lark: fakeLark() });
  assert.deepEqual(state.read(), { asked: {}, error_reported: {}, last_scan_at: null, threads: {}, dispatch_failed: {}, joins: {}, join_errors: {} });
  await Promise.all([state.update((s) => { s.asked['B-1'] = '2026-12-24'; }), state.update((s) => { s.error_reported.auth_required = '2026-12-24'; })]);
  assert.deepEqual(state.read(), { asked: { 'B-1': '2026-12-24' }, error_reported: { auth_required: '2026-12-24' }, last_scan_at: null, threads: {}, dispatch_failed: {}, joins: {}, join_errors: {} });
  assert.equal(statSync(join(home, 'state.json')).mode & 0o777, 0o600);
  writeFileSync(join(home, 'state.json'), '坏的');
  assert.deepEqual(state.read(), { asked: {}, error_reported: {}, last_scan_at: null, threads: {}, dispatch_failed: {}, joins: {}, join_errors: {} });
});

test('chat set：已有行只改「忽略」，没有行时新建，恢复没记录的群不建行', async () => {
  const tables = memoryTables({ chats: [{ chat_id: 'oc_1', summary: '旧' }] });
  const lark = fakeLark(() => ({ name: '闲聊群', chat_mode: 'group' }));
  const set = (id, v) => runCli(['chat', 'set', id, '--ignore', v], tempEnv(), { lark, tables });
  assert.deepEqual((await set('oc_1', 'true')).out, { ok: true, data: { chat_id: 'oc_1', ignored: true } });
  assert.equal(tables.chats.rows[0].ignored, true);
  assert.equal(tables.chats.rows[0].summary, '旧');
  await set('oc_1', 'false');
  assert.equal(tables.chats.rows[0].ignored, false);
  await set('oc_2', 'false');
  assert.equal(tables.chats.rows.length, 1);
  await set('oc_2', 'true');
  assert.deepEqual([tables.chats.rows[1].chat_group, tables.chats.rows[1].ignored], ['oc_2', true]);
  assert.equal(lark.calls[0].as, 'user');
  assert.equal((await set('oc_2', '1')).out.error.code, 'invalid_args');
  assert.equal((await set('支付群', 'true')).out.error.code, 'invalid_args');
});

test('配置文件权限 0600，且能被读回', async () => {
  const env = tempEnv(null);
  const base = fakeBase();
  await runCli(['init', '--app-id', 'cli_butler', '--create'], env, { lark: fakeLark(base.route) });
  const path = join(env.BUTLER_HOME, 'config.json');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).app_id, 'cli_butler');
});
