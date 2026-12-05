import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { planWatermark } from '../lib/commands/commit.js';
import { profileValues } from '../lib/commands/profile.js';
import { fakeLark, flag, tempEnv, runCli, recordPage } from './helpers.js';

const profileRow = (cells) => recordPage([{ record_id: 'recChat', cells: { fld_chats_chat_id: 'oc_1', fld_chats_follow: true, ...cells } }]);

test('水位线只进不退', () => {
  assert.equal(planWatermark(null, 10), true);
  assert.equal(planWatermark(10, 10), false);
  assert.equal(planWatermark(10, 11), true);
  assert.throws(() => planWatermark(10, 9), { code: 'invalid_args' });
});

test('commit 推进水位线并更新最后消息时间；往回改被拒绝', async () => {
  const lark = fakeLark((args) => (args[1] === '+record-list' ? profileRow({ fld_chats_watermark: 1000 }) : { record: {} }));
  const ok = await runCli(['commit', 'oc_1', '--watermark-ms', '2000'], tempEnv(), { run: lark.run });
  assert.deepEqual(ok.out.data, { chat_id: 'oc_1', previous: 1000, watermark: 2000, changed: true });
  const upsert = lark.calls.find((c) => c[1] === '+record-upsert');
  assert.equal(flag(upsert, '--record-id'), 'recChat');
  assert.deepEqual(JSON.parse(flag(upsert, '--json')), { fld_chats_watermark: 2000, fld_chats_last_message_at: 2000 });

  const back = await runCli(['commit', 'oc_1', '--watermark-ms', '500'], tempEnv(), { run: lark.run });
  assert.equal(back.out.error.code, 'invalid_args');
});

test('commit 群不在档案里时报 not_found', async () => {
  const lark = fakeLark(() => recordPage([]));
  const { out } = await runCli(['commit', 'oc_9', '--watermark-ms', '1'], tempEnv(), { run: lark.run });
  assert.equal(out.error.code, 'not_found');
});

test('profile save：新群建行并勾选关注，缺群名时查飞书', async () => {
  const lark = fakeLark((args) => {
    if (args[1] === '+record-list') return recordPage([]);
    if (args[0] === 'im') return { name: '项目群', description: '描述', external: true };
    return { record: { record_id_list: ['recNew'] } };
  });
  const { out } = await runCli(['profile', 'save', 'oc_1', '--json', JSON.stringify({ positioning: '负责发版', topics: ['发版', '测试'], activity: '高' })], tempEnv(), { run: lark.run });
  assert.deepEqual(out.data, { chat_id: 'oc_1', record_id: 'recNew', created: true });
  const cells = JSON.parse(flag(lark.calls.find((c) => c[1] === '+record-upsert'), '--json'));
  assert.equal(cells.fld_chats_name, '项目群');
  assert.equal(cells.fld_chats_follow, true);
  assert.equal(cells.fld_chats_external, true);
  assert.equal(cells.fld_chats_topics, '发版、测试');
  assert.deepEqual(cells.fld_chats_activity, ['高']);
  assert.deepEqual(cells.fld_chats_chat, [{ id: 'oc_1' }]);
});

test('profile save：已有行只更新给出的字段，不改关注和水位线', async () => {
  const lark = fakeLark((args) => (args[1] === '+record-list' ? profileRow({ fld_chats_follow: false }) : { record: {} }));
  await runCli(['profile', 'save', 'oc_1', '--json', '{"positioning":"新定位"}'], tempEnv(), { run: lark.run });
  const upsert = lark.calls.find((c) => c[1] === '+record-upsert');
  assert.equal(flag(upsert, '--record-id'), 'recChat');
  assert.deepEqual(JSON.parse(flag(upsert, '--json')), { fld_chats_positioning: '新定位' });
});

test('profileValues 校验活跃度', () => {
  assert.throws(() => profileValues({ activity: '很高' }), { code: 'invalid_args' });
});

test('digest add 写一行摘要，列表转成多行文本', async () => {
  const lark = fakeLark((args) => (args[1] === '+record-list' ? profileRow({ fld_chats_name: '项目群' }) : { record: { record_id_list: ['recD'] } }));
  const { out } = await runCli(['digest', 'add', 'oc_1', '--json', JSON.stringify({ summary: '本周推进发版', decisions: ['周五发版'], message_count: 12 })], tempEnv(), { run: lark.run, now: () => 7 });
  assert.equal(out.data.record_id, 'recD');
  const upsert = lark.calls.find((c) => c[1] === '+record-upsert');
  assert.equal(flag(upsert, '--table-id'), 'tbl_digests');
  const cells = JSON.parse(flag(upsert, '--json'));
  assert.equal(cells.fld_digests_name, '项目群');
  assert.equal(cells.fld_digests_decisions, '- 周五发版');
  assert.equal(cells.fld_digests_message_count, 12);
  assert.equal(cells.fld_digests_created_at, 7);
});

test('messages 默认从档案水位线读，--out 时消息写文件', async () => {
  const lark = fakeLark((args) => {
    if (args[1] === '+record-list') return profileRow({ fld_chats_watermark: 1000 });
    if (args[1] === '+chat-members-list') return { users: [{ member_id: 'ou_a', name: '张三' }] };
    return { items: [{ message_id: 'm1', create_time: '1500', msg_type: 'text', sender: { id: 'ou_a' }, body: { content: '{"text":"hi"}' } }], has_more: false };
  });
  const env = tempEnv();
  const out = env.FEISHU_INBOX_CONFIG.replace('config.json', 'msgs/oc_1.json');
  const r = await runCli(['messages', 'oc_1', '--out', out], env, { run: lark.run });
  assert.equal(r.out.data.since_ms, 1000);
  assert.equal(r.out.data.count, 1);
  assert.equal(r.out.data.last_create_time, 1500);
  assert.equal(r.out.data.messages, undefined);
  assert.ok(existsSync(out));
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).messages[0].sender, '张三');
});

test('profile get 返回旧画像；没有时为 null', async () => {
  const lark = fakeLark(() => profileRow({ fld_chats_positioning: '发版群', fld_chats_activity: ['中'], fld_chats_watermark: 5 }));
  const { out } = await runCli(['profile', 'get', 'oc_1'], tempEnv(), { run: lark.run });
  assert.equal(out.data.profile.positioning, '发版群');
  assert.equal(out.data.profile.activity, '中');
  assert.equal(out.data.profile.watermark_ms, 5);
  const empty = await runCli(['profile', 'get', 'oc_2'], tempEnv(), { run: fakeLark(() => recordPage([])).run });
  assert.equal(empty.out.data.profile, null);
});
