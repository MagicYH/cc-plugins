import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickAfter, fetchSince, normalizeMessage, messageText, memberNames } from '../lib/messages.js';
import { fakeLark, flag, rawMessage } from './helpers.js';

test('pickAfter 丢掉不晚于水位线（毫秒）的消息', () => {
  const items = [rawMessage('m1', 1000), rawMessage('m2', 1500), rawMessage('m3', 1501)];
  const { picked, full } = pickAfter(items, 1500, 10);
  assert.deepEqual(picked.map((i) => i.message_id), ['m3']);
  assert.equal(full, false);
});

test('pickAfter 达到上限时截断，但不在同一秒的消息中间截断', () => {
  const items = [rawMessage('m1', 1010), rawMessage('m2', 2020), rawMessage('m3', 2005), rawMessage('m4', 3030)];
  const { picked, full } = pickAfter(items, 0, 2);
  assert.deepEqual(picked.map((i) => i.message_id), ['m1', 'm2', 'm3']);
  assert.equal(full, true);
});

test('fetchSince 同一秒内毫秒乱序（实测）：整秒读完，水位线取最大时间，输出按时间排序', async () => {
  const lark = fakeLark(() => ({
    items: [rawMessage('m1', 1000), rawMessage('m2', 2843), rawMessage('m3', 2842), rawMessage('m4', 3000)],
    has_more: false,
  }));
  const r = await fetchSince(lark.run, 'oc_1', { afterMs: 0, limit: 2 });
  assert.deepEqual(r.messages.map((m) => m.id), ['m1', 'm3', 'm2']);
  assert.equal(r.last_create_time, 2843);
  assert.equal(r.has_more, true);
});

test('fetchSince 跨页读取、按上限停止，last_create_time 包含撤回消息', async () => {
  const pages = {
    first: { items: [rawMessage('m1', 2000), rawMessage('m2', 3000, { deleted: true })], has_more: true, page_token: 'p2' },
    p2: { items: [rawMessage('m3', 4000), rawMessage('m4', 5000)], has_more: true, page_token: 'p3' },
  };
  const lark = fakeLark((args) => pages[JSON.parse(flag(args, '--params')).page_token ?? 'first']);
  const r = await fetchSince(lark.run, 'oc_1', { afterMs: 1500, limit: 3, names: new Map([['ou_a', '张三']]) });
  assert.deepEqual(r.messages.map((m) => m.id), ['m1', 'm3']);
  assert.equal(r.last_create_time, 4000);
  assert.equal(r.has_more, true);
  assert.equal(r.messages[0].sender, '张三');
  const first = JSON.parse(flag(lark.calls[0], '--params'));
  assert.equal(first.start_time, '1');
  assert.equal(first.sort_type, 'ByCreateTimeAsc');
});

test('fetchSince 读到末尾时 has_more 为 false；没有新消息时 last_create_time 为 null', async () => {
  const lark = fakeLark(() => ({ items: [rawMessage('m1', 1000)], has_more: false }));
  const r = await fetchSince(lark.run, 'oc_1', { afterMs: 1000, limit: 10 });
  assert.deepEqual(r, { messages: [], last_create_time: null, has_more: false });
});

test('normalizeMessage 标出我发的、@我的消息，替换 @ 占位符', () => {
  const item = rawMessage('m1', Date.UTC(2026, 11, 5, 1, 2), {
    body: { content: JSON.stringify({ text: '@_user_1 请明天前提交周报' }) },
    mentions: [{ key: '@_user_1', id: 'ou_me', name: '我' }],
    thread_id: 'omt_1',
  });
  const msg = normalizeMessage(item, { selfOpenId: 'ou_me' });
  assert.equal(msg.text, '@我 请明天前提交周报');
  assert.equal(msg.mentions_me, true);
  assert.equal(msg.from_me, undefined);
  assert.equal(msg.time, '12-05 09:02');
  assert.equal(msg.thread_id, 'omt_1');
  assert.equal(normalizeMessage(rawMessage('m2', 1, { sender: { id: 'ou_me' } }), { selfOpenId: 'ou_me' }).from_me, true);
});

test('messageText：非文本只留类型占位，撤回返回 null', () => {
  assert.equal(messageText({ msg_type: 'image', body: { content: '{}' } }), '[图片]');
  assert.equal(messageText({ msg_type: 'file', body: { content: JSON.stringify({ file_name: 'a.pdf' }) } }), '[文件 a.pdf]');
  assert.equal(messageText({ msg_type: 'text', body: { content: 'This message was recalled' } }), null);
  assert.equal(messageText({
    msg_type: 'post',
    body: { content: JSON.stringify({ title: '标题', content: [[{ tag: 'text', text: '正文' }, { tag: 'at', user_name: '李四' }]] }) },
  }), '标题\n正文@李四');
});

test('memberNames 合并人和机器人的名字', async () => {
  const lark = fakeLark(() => ({ users: [{ member_id: 'ou_a', name: '张三' }], bots: [{ app_id: 'cli_b', name: '助手' }] }));
  const names = await memberNames(lark.run, 'oc_1');
  assert.equal(names.get('ou_a'), '张三');
  assert.equal(names.get('cli_b'), '助手');
  assert.deepEqual(lark.calls[0], ['im', '+chat-members-list', '--chat-id', 'oc_1', '--page-all']);
});
