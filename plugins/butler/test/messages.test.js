import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fetchAround, fetchSince, messageText } from '../lib/messages.js';
import { ButlerError } from '../lib/errors.js';
import { checkMessage, linkOf } from '../lib/message-link.js';
import { fakeLark, flag, memoryTables, runCli, tempEnv } from './helpers.js';

const NOW = Date.UTC(2026, 11, 24, 2, 10);
const raw = (id, at, extra = {}) => ({
  message_id: id, create_time: String(at), chat_id: 'oc_1', msg_type: 'text', deleted: false,
  sender: { id: 'ou_a', id_type: 'open_id', sender_type: 'user' }, body: { content: JSON.stringify({ text: `文本${id}` }) }, ...extra,
});

/** 模拟消息接口：按秒筛选，按秒排序（同一秒保持给定顺序），分页。 */
function messagesApi(items, size = 50) {
  const sec = (v) => Math.floor(Number(v) / 1000);
  return (args) => {
    const p = JSON.parse(flag(args, '--params'));
    const dir = p.sort_type === 'ByCreateTimeAsc' ? 1 : -1;
    const all = items
      .filter((m) => (!p.start_time || sec(m.create_time) >= Number(p.start_time)) && (!p.end_time || sec(m.create_time) <= Number(p.end_time)))
      .sort((a, b) => dir * (sec(a.create_time) - sec(b.create_time)));
    const from = Number(p.page_token ?? 0);
    const to = from + Math.min(size, p.page_size);
    return { items: all.slice(from, to), has_more: to < all.length, ...(to < all.length && { page_token: String(to) }) };
  };
}
const since = async (items, afterMs, options) => {
  const r = await fetchSince(fakeLark(messagesApi(items, options?.size)).user, 'oc_1', afterMs, { now: NOW, ...options });
  return { ids: r.items.map((m) => m.message_id), ...r.cursor };
};

test('按毫秒去掉已读的；同一秒里毫秒乱序也不漏', async () => {
  const items = [raw('m1', 1500), raw('m3', 1900), raw('m2', 1501)];
  assert.deepEqual(await since(items, 1500), { ids: ['m2', 'm3'], watermark_ms: 1900, has_more: false });
  assert.deepEqual(await since(items, 1900), { ids: [], watermark_ms: 1900, has_more: false });
});

test('到上限时整秒读完再停，跨页也一样；接着读不漏不重', async () => {
  const items = [raw('m1', 1010), raw('m2', 2020), raw('m3', 2005), raw('m4', 2020), raw('m5', 3030)];
  const first = await since(items, 0, { limit: 2, size: 2 });
  assert.deepEqual(first, { ids: ['m1', 'm3', 'm2', 'm4'], watermark_ms: 2020, has_more: true });
  assert.deepEqual(await since(items, first.watermark_ms, { limit: 2, size: 2 }), { ids: ['m5'], watermark_ms: 3030, has_more: false });
});

test('最近几秒的消息留给下一轮，避免同一毫秒晚到的消息被越过', async () => {
  const items = [raw('m1', NOW - 60_000), raw('m2', NOW - 1000)];
  assert.deepEqual(await since(items, 0), { ids: ['m1'], watermark_ms: NOW - 60_000, has_more: true });
  assert.deepEqual(await since(items, NOW - 60_000), { ids: [], watermark_ms: NOW - 60_000, has_more: true });
  assert.deepEqual((await since([...items, raw('m3', NOW - 1000)], NOW - 60_000, { now: NOW + 60_000 })).ids, ['m2', 'm3']);
});

test('分页标记缺失时报错，不当成读完', async () => {
  await assert.rejects(fetchSince(fakeLark(() => ({ items: [], has_more: true })).user, 'oc_1', 0, { now: NOW }), { code: 'lark_error' });
});

test('--around 取前后各 20 条，同一秒按毫秒排', async () => {
  const items = Array.from({ length: 60 }, (_, i) => raw(`m${i}`, 10_000 + i * 300));
  const api = messagesApi(items);
  const lark = fakeLark((args) => (args[2].endsWith('/m30') ? { items: [items[30]] } : args[2].endsWith('/nope') ? { items: [] } : api(args)));
  assert.deepEqual((await fetchAround(lark.user, 'oc_1', 'm30')).map((m) => m.message_id), items.slice(10, 51).map((m) => m.message_id));
  await assert.rejects(fetchAround(lark.user, 'oc_2', 'm30'), { code: 'not_found' });
  await assert.rejects(fetchAround(lark.user, 'oc_1', 'nope'), { code: 'not_found' });
});

test('正文：富文本、卡片、占位、撤回', () => {
  const text = (msg_type, content, extra) => messageText({ msg_type, body: { content: JSON.stringify(content) }, ...extra });
  assert.equal(text('post', { title: '标题', content: [[{ tag: 'text', text: '看' }, { tag: 'a', text: '文档', href: 'https://a.b' }, { tag: 'at', user_id: '@_user_1' }]] },
    { mentions: [{ key: '@_user_1', name: '李四' }] }), '标题\n看文档（https://a.b）@李四');
  assert.equal(text('interactive', { header: { title: '告警' }, elements: [[{ tag: 'text', text: '磁盘满' }]] }), '告警\n磁盘满');
  assert.equal(text('file', { file_name: 'a.pdf' }), '[文件 a.pdf]');
  assert.equal(text('text', { text: '@_all 开会' }), '@所有人 开会');
  assert.equal(text('text', { text: 'x' }, { deleted: true }), '[已撤回]');
  assert.equal(text('location', {}), '[location]');
});

test('链接：优先用接口给的；话题和普通消息分别拼；没有位置返回 null', () => {
  assert.equal(linkOf({ chat_id: 'oc_1', message_position: '12' }), 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1&position=12');
  assert.match(linkOf({ chat_id: 'oc_1', thread_id: 'omt_1', thread_message_position: -1, message_position: 3 }), /\/client\/thread\/open\?openthreadid=omt_1&openchatid=oc_1&open_thread_id=omt_1&open_chat_id=oc_1&thread_position=-1$/);
  assert.match(linkOf({ chat_id: 'oc_1', thread_id: 'omt_1', message_position: 3 }), /position=3$/);
  assert.equal(linkOf({ chat_id: 'oc_1', message_app_link: 'https://x' }), 'https://x');
  assert.equal(linkOf({ chat_id: 'oc_1' }), null);
});

test('核对消息：不存在、不在这个群能断定；查不到结论时退回群链接', async () => {
  const group = 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1';
  const check = async (route, chatId = 'oc_1') => {
    const lark = fakeLark(route);
    const { problem, link } = await checkMessage({ lark }, chatId, 'om_1');
    return [problem ?? link, lark.calls.map((c) => c.as).join()];
  };
  const fail = (code) => new ButlerError('lark_error', '失败', { code });
  const item = { message_id: 'om_1', chat_id: 'oc_1', message_position: 5 };
  assert.deepEqual(await check(() => ({ items: [item] })), [`${group}&position=5`, 'user']);
  assert.deepEqual(await check((_, as) => (as === 'user' ? new Error('denied') : { items: [item] })), [`${group}&position=5`, 'user,bot']);
  assert.equal((await check(() => ({ items: [{ ...item, message_position: null }] })))[0], group);
  // 已撤回的算存在
  assert.equal((await check(() => ({ items: [{ ...item, deleted: true, body: { content: 'This message was recalled' } }] })))[0], `${group}&position=5`);
  // 超时、不在群里、限频、不可见、已删除：没有结论
  for (const error of [new Error('timeout'), ...[230002, 230020, 230050, 230110].map(fail)]) assert.deepEqual(await check(() => error), [group, 'user,bot']);
  for (const code of [99992354, 230001]) assert.deepEqual(await check(() => fail(code)), ['消息 om_1 不存在', 'user']);
  assert.deepEqual(await check((_, as) => fail(as === 'user' ? 230027 : 99992354)), ['消息 om_1 不存在', 'user,bot']);
  assert.equal((await check(() => ({ items: [] })))[0], '消息 om_1 不存在');
  assert.equal((await check(() => ({ items: [{ ...item, chat_id: 'oc_9' }] })))[0], '消息 om_1 不在群 oc_1 里');
  assert.equal((await check(() => ({ items: [{ ...item, chat_id: 'oc_9' }] }), null))[0], `${group.replace('oc_1', 'oc_9')}&position=5`);
});

function command(items, row, { api = messagesApi(items) } = {}) {
  const out = join(mkdtempSync(join(tmpdir(), 'butler-msg-')), 'sub', 'dir', 'a.json');
  const lark = fakeLark((args) => {
    if (args[1] === '+chat-members-list') return { users: [{ member_id: 'ou_a', name: '李强' }], bots: [{ app_id: 'cli_butler', name: '管家' }] };
    if (args[2] === '/open-apis/bot/v3/info') return { open_id: 'ou_butler', app_name: '管家' };
    if (args[2].startsWith('/open-apis/im/v1/messages/')) return { items: items.filter((m) => args[2].endsWith(`/${m.message_id}`)) };
    return api(args);
  });
  const tables = memoryTables({ chats: row ? [{ chat_id: 'oc_1', ...row }] : [] });
  return {
    out, lark, tables,
    run: (...extra) => runCli(['messages', 'oc_1', '--out', out, ...extra], tempEnv(), { lark, tables, now: () => NOW }),
    file: () => JSON.parse(readFileSync(out, 'utf8')),
  };
}

test('命令：输出文件的字段、标记、权限；标准输出只给统计', async () => {
  const mention = (...ids) => ({ mentions: ids.map((id, i) => ({ key: `@_user_${i + 1}`, id, id_type: 'open_id', name: id })) });
  const c = command([
    raw('om_1', NOW - 90_000, { ...mention('ou_me'), body: { content: '{"text":"@_user_1 在吗"}' }, message_position: 7 }),
    raw('om_2', NOW - 80_000, { sender: { id: 'ou_me', sender_type: 'user' }, ...mention('ou_butler'), parent_id: 'om_1' }),
    raw('om_3', NOW - 70_000, { sender: { id: 'cli_butler', sender_type: 'app' }, body: { content: '{"text":"查到了"}' } }),
    raw('om_4', NOW - 60_000, { msg_type: 'system' }),
    raw('om_5', NOW - 50_000, { deleted: true }),
  ], { watermark_ms: NOW - 100_000, summary: '旧摘要' });
  const r = await c.run();
  assert.deepEqual(r.out, { ok: true, data: { count: 5, substantive_count: 2, has_more: false, out: c.out } });
  const file = c.file();
  assert.deepEqual([file.chat_id, file.summary, file.cursor], ['oc_1', '旧摘要', { watermark_ms: NOW - 50_000, has_more: false }]);
  assert.deepEqual(file.messages[0], {
    id: 'om_1', time: '2026-12-24 10:08', sender: '李强', sender_type: 'user', text: '@ou_me 在吗', mentions_me: true,
    link: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1&position=7',
  });
  const { from_me, mentions_butler, reply_to, mentions_me } = file.messages[1];
  assert.deepEqual([from_me, mentions_butler, reply_to, mentions_me], [true, true, 'om_1', undefined]);
  // 管家自己发的有标记，不算实质内容
  assert.deepEqual([file.messages[2].sender, file.messages[2].sender_type, file.messages[2].from_butler, file.messages[0].from_butler], ['管家', 'app', true, undefined]);
  assert.equal(statSync(c.out).mode & 0o777, 0o600);
  assert.equal(statSync(join(c.out, '..')).mode & 0o777, 0o700);
  const list = c.lark.calls.filter((x) => x.args.includes('--params'));
  assert.ok(list.every((x) => x.as === 'user' && JSON.parse(flag(x.args, '--params')).only_thread_root_messages === true));
});

test('命令：已有的输出文件权限也收紧到 0600', async () => {
  const c = command([], { watermark_ms: 1 });
  await c.run();
  writeFileSync(c.out, 'x', { mode: 0o644 });
  await c.run();
  assert.equal(statSync(c.out).mode & 0o777, 0o600);
});

test('命令：忽略的群、没有水位线的群、参数错误', async () => {
  assert.equal((await command([], { ignored: true, watermark_ms: 1 }).run()).out.error.code, 'chat_ignored');
  assert.equal((await command([], { ignored: true }).run('--around', 'om_1')).out.error.code, 'chat_ignored');
  assert.equal((await command([], null).run()).out.error.code, 'not_found');
  assert.equal((await command([], {}).run()).out.error.code, 'not_found');
  assert.equal((await runCli(['messages', 'oc_1'], tempEnv(), { lark: fakeLark(), tables: memoryTables() })).out.error.code, 'invalid_args');
});

test('命令 --around：管家在群时用 Bot 身份，不动水位线，输出没有 cursor', async () => {
  const items = [raw('om_1', NOW - 90_000), raw('om_2', NOW - 80_000)];
  const c = command(items, { watermark_ms: 5, butler_in_chat: true });
  assert.equal((await c.run('--around', 'om_2')).out.data.count, 2);
  assert.ok(c.lark.calls.every((x) => x.as === 'bot'));
  assert.equal(c.file().cursor, undefined);
  assert.equal(c.tables.chats.rows[0].watermark_ms, 5);
  const user = command(items, null);
  await user.run('--around', 'om_2');
  assert.ok(user.lark.calls.every((x) => x.as === 'user'));
});
