// 读消息：压缩规则、增量读取、条数/字数上限。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMessage, fetchBatch, latestMessage, earliestMessage, formatTime } from '../lib/patrol/messages.js';
import { raw, routerRun, SELF, OWNER, NOW } from './patrol-helpers.js';

const who = { selfAppId: SELF, ownerOpenId: OWNER, names: new Map([['cli_beta', 'Beta'], ['ou_user', '张三'], [OWNER, '老板']]) };
const norm = (r) => normalizeMessage(r, who);

test('压缩：文本里的 @ 占位符换成名字，发送人分类', () => {
  const m = norm(raw({ at: NOW, text: '@_user_1 请看下', mentions: [{ key: '@_user_1', id: 'ou_beta', name: 'Beta' }] }));
  assert.equal(m.text, '@Beta 请看下');
  assert.deepEqual(m.mentions, ['Beta']);
  assert.deepEqual(m.mention_ids, ['ou_beta']);
  assert.deepEqual(m.sender, { type: 'user', id: 'ou_user', name: '张三' });
  assert.equal(norm(raw({ at: NOW, from: OWNER })).sender.type, 'owner');
  assert.equal(norm(raw({ at: NOW, who: 'bot', from: 'cli_beta' })).sender.type, 'bot');
  assert.equal(norm(raw({ at: NOW, who: 'self' })).sender.type, 'self');
  assert.equal(m.create_time, NOW);
  assert.equal(m.time, formatTime(NOW));
});

test('压缩：富文本、卡片、图片、文件、系统消息', () => {
  const post = raw({ at: 1, msg_type: 'post', content: JSON.stringify({ title: '周报', content: [[{ tag: 'text', text: '完成 A' }, { tag: 'at', user_name: 'Beta' }]] }) });
  assert.equal(norm(post).text, '周报\n完成 A@Beta');
  const card = raw({ at: 1, msg_type: 'interactive', content: JSON.stringify({ header: { title: { content: '派发任务' } }, elements: [{ tag: 'div', text: { content: '请处理 recX' } }] }) });
  assert.equal(norm(card).text, '派发任务\n请处理 recX');
  assert.equal(norm(raw({ at: 1, msg_type: 'image', content: '{"image_key":"img"}' })).text, '[图片]');
  assert.equal(norm(raw({ at: 1, msg_type: 'file', content: '{"file_name":"a.pdf"}' })).text, '[文件 a.pdf]');
  const sys = raw({ at: 1, who: 'system', content: JSON.stringify({ template: '{from_user} invited {to_chatters} to the chat.', from_user: ['甲'], to_chatters: ['乙', '丙'] }) });
  assert.equal(norm(sys).text, '[系统] 甲 invited 乙、丙 to the chat.');
});

test('压缩：撤回和删除的消息跳过，超长消息保留首尾', () => {
  assert.equal(norm(raw({ at: 1, content: 'This message was recalled' })), null);
  assert.equal(norm(raw({ at: 1, deleted: true })), null);
  const long = norm(raw({ at: 1, text: 'a'.repeat(1500) + 'b'.repeat(1500) }));
  assert.ok(long.text.length < 2000);
  assert.match(long.text, /^a+…（中间省略 1200 字）…b+$/);
});

test('增量读：从 after 之后读，同一秒内早于 after 的不重复', async () => {
  const items = [raw({ at: 5000 }), raw({ at: 5400 }), raw({ at: 5600 }), raw({ at: 7000 })];
  const { run, calls } = routerRun(items);
  const r = await fetchBatch(run, 'oc_a', { after: 5400, maxMessages: 10, maxChars: 1000, who });
  assert.deepEqual(r.messages.map((m) => m.create_time), [5600, 7000]);
  assert.equal(JSON.parse(calls[0][4]).start_time, '5');
  assert.equal(r.has_more, false);
  assert.equal(r.last_create_time, 7000);
});

test('增量读：条数上限、字数上限各自生效，跨页读取', async () => {
  const items = Array.from({ length: 120 }, (_, i) => raw({ at: 1000 + i * 1000, text: `第${i}条` }));
  const { run } = routerRun(items);
  const byCount = await fetchBatch(run, 'oc_a', { after: 0, maxMessages: 70, maxChars: 100000, who });
  assert.equal(byCount.messages.length, 70);
  assert.equal(byCount.has_more, true);
  const next = await fetchBatch(run, 'oc_a', { after: byCount.last_create_time, maxMessages: 70, maxChars: 100000, who });
  assert.equal(next.messages[0].text, '第70条');
  assert.equal(next.messages.length, 50);
  assert.equal(next.has_more, false);
  const byChars = await fetchBatch(run, 'oc_a', { after: 0, maxMessages: 200, maxChars: 7, who });
  assert.equal(byChars.messages.length, 2);
  assert.equal(byChars.has_more, true);
});

test('增量读：连续系统消息合并成一条', async () => {
  const items = [raw({ at: 1000, who: 'system', text: '甲入群' }), raw({ at: 2000, who: 'system', text: '乙入群' }), raw({ at: 3000, text: '你好' })];
  const { run } = routerRun(items);
  const r = await fetchBatch(run, 'oc_a', { after: 0, maxMessages: 10, maxChars: 1000, who });
  assert.deepEqual(r.messages.map((m) => m.text), ['[系统] 甲入群；乙入群', '你好']);
});

test('最新、最早一条消息', async () => {
  const { run } = routerRun([raw({ at: 1000 }), raw({ at: 9000 }), raw({ at: 10000, deleted: true })]);
  assert.equal((await latestMessage(run, 'oc_a', 0)).create_time, 9000);
  assert.equal((await earliestMessage(run, 'oc_a')).create_time, 1000);
  assert.equal(await latestMessage(run, 'oc_a', 20000), null);
});

test('增量读：不在同一毫秒的连续消息中间截断', async () => {
  const items = [raw({ id: 'a', at: 1000 }), raw({ id: 'b', at: 2000 }), raw({ id: 'c', at: 2000 }), raw({ id: 'd', at: 3000 })];
  const { run } = routerRun(items);
  const first = await fetchBatch(run, 'oc_a', { after: 0, maxMessages: 2, maxChars: 1000, who });
  assert.deepEqual(first.messages.map((m) => m.id), ['a', 'b', 'c']);
  const next = await fetchBatch(run, 'oc_a', { after: first.last_create_time, maxMessages: 2, maxChars: 1000, who });
  assert.deepEqual(next.messages.map((m) => m.id), ['d']);
});

test('压缩：@_user_1 不会误匹配 @_user_10', () => {
  const mentions = Array.from({ length: 10 }, (_, i) => ({ key: `@_user_${i + 1}`, id: `ou_${i + 1}`, name: `人${i + 1}` }));
  assert.equal(norm(raw({ at: 1, text: '@_user_1 和 @_user_10', mentions })).text, '@人1 和 @人10');
});
