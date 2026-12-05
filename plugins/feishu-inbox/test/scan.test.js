import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanChats, profilesByChat, listChatPage } from '../lib/scan.js';
import { latestAfter } from '../lib/messages.js';
import { fakeLark, flag } from './helpers.js';

const NOW = Date.UTC(2026, 11, 5, 4, 0);
const DAY = 24 * 3600 * 1000;
const chat = (id) => ({ chat_id: id, name: `群${id}`, description: '', external: false });

function deps(pages, latest) {
  const probes = [];
  return {
    probes,
    listPage: async (token) => pages[token ?? 'first'],
    probe: async (chatId, since) => {
      probes.push([chatId, since]);
      const v = latest[chatId];
      if (v instanceof Error) throw v;
      return v ?? null;
    },
  };
}

const base = { profiles: new Map(), maxChats: 30, missLimit: 3, lookbackDays: 7, now: NOW };

test('连续 miss_limit 个群没有新消息时停止，不再探测后面的群', async () => {
  const d = deps({ first: { chats: ['a', 'b', 'c', 'd', 'e', 'f'].map(chat) } }, { a: NOW - 1 });
  const r = await scanChats(d, base);
  assert.deepEqual(r.candidates.map((c) => c.chat_id), ['a']);
  assert.equal(r.stopped, 'miss_limit');
  assert.equal(r.scanned, 4);
  assert.deepEqual(d.probes.map((p) => p[0]), ['a', 'b', 'c', 'd']);
});

test('命中会把未命中计数清零；候选达到 max_chats 时停止', async () => {
  const d = deps({ first: { chats: ['a', 'b', 'c', 'd', 'e'].map(chat) } }, { a: 1, c: 1, e: 1 });
  const r = await scanChats(d, { ...base, maxChats: 2, missLimit: 2 });
  assert.deepEqual(r.candidates.map((c) => c.chat_id), ['a', 'c']);
  assert.equal(r.stopped, 'max_chats');
});

test('跨页扫描，直到列表结束', async () => {
  const d = deps({
    first: { chats: [chat('a')], has_more: true, page_token: 'p2' },
    p2: { chats: [chat('b')], has_more: false },
  }, { a: 1, b: 2 });
  const r = await scanChats(d, base);
  assert.deepEqual(r.candidates.map((c) => c.chat_id), ['a', 'b']);
  assert.equal(r.stopped, 'exhausted');
});

test('取消关注的群跳过且不计入未命中；新群回看 lookback 天，老群从水位线开始', async () => {
  const profiles = new Map([
    ['muted', { record_id: 'r1', follow: false, watermark: 100, name: null }],
    ['old', { record_id: 'r2', follow: true, watermark: 5000, name: null }],
  ]);
  const d = deps({ first: { chats: ['muted', 'old', 'new'].map(chat) } }, { old: 6000, new: NOW - 10 });
  const r = await scanChats(d, { ...base, profiles, missLimit: 1 });
  assert.deepEqual(r.skipped, ['muted']);
  assert.deepEqual(d.probes, [['old', 5000], ['new', NOW - 7 * DAY]]);
  const [old, fresh] = r.candidates;
  assert.equal(old.is_new, false);
  assert.equal(old.watermark_ms, 5000);
  assert.equal(fresh.is_new, true);
  assert.equal(fresh.since_ms, NOW - 7 * DAY);
});

test('探测出错的群记入 errors，不算未命中', async () => {
  const d = deps({ first: { chats: ['x', 'y', 'z'].map(chat) } }, { x: new Error('no permission'), z: 1 });
  const r = await scanChats(d, { ...base, missLimit: 2 });
  assert.deepEqual(r.errors.map((e) => e.chat_id), ['x']);
  assert.deepEqual(r.candidates.map((c) => c.chat_id), ['z']);
});

test('profilesByChat 读出关注、水位线', () => {
  const map = profilesByChat([
    { record_id: 'r1', cells: { chat_id: 'oc_1', follow: true, watermark: '123', name: '群一' } },
    { record_id: 'r2', cells: { chat_id: null, chat: [{ id: 'oc_2', name: '群二' }], follow: false, watermark: null } },
    { record_id: 'r3', cells: {} },
  ]);
  assert.deepEqual(map.get('oc_1'), { record_id: 'r1', follow: true, watermark: 123, name: '群一' });
  assert.equal(map.get('oc_2').follow, false);
  assert.equal(map.size, 2);
});

test('listChatPage 按活跃时间倒序、每页 100，可排除免打扰', async () => {
  const lark = fakeLark(() => ({ chats: [chat('a')], has_more: true, page_token: 't' }));
  const page = await listChatPage(lark.run, 'tok', { excludeMuted: true });
  assert.deepEqual(lark.calls[0], ['im', '+chat-list', '--sort', 'active_time', '--page-size', '100', '--page-token', 'tok', '--exclude-muted']);
  assert.equal(page.page_token, 't');
});

test('latestAfter 用秒级 start_time、倒序取 1 条，并按毫秒判断是否真的更新', async () => {
  const lark = fakeLark((args) => {
    const p = JSON.parse(flag(args, '--params'));
    return { items: [{ create_time: p.start_time === '1700000000' ? '1700000000500' : '0' }] };
  });
  assert.equal(await latestAfter(lark.run, 'oc_1', 1700000000400), 1700000000500);
  assert.equal(await latestAfter(lark.run, 'oc_1', 1700000000500), null);
  const p = JSON.parse(flag(lark.calls[0], '--params'));
  assert.deepEqual(p, { container_id_type: 'chat', container_id: 'oc_1', sort_type: 'ByCreateTimeDesc', page_size: 1, start_time: '1700000000' });
  assert.deepEqual(lark.calls[0].slice(0, 3), ['api', 'GET', '/open-apis/im/v1/messages']);
});

test('外部群默认跳过、不探测；includeExternal 为 true 时才探测', async () => {
  const chats = [chat('a'), { ...chat('x'), external: true }];
  const d1 = deps({ first: { chats } }, { a: 1, x: 1 });
  const r1 = await scanChats(d1, base);
  assert.deepEqual(r1.candidates.map((c) => c.chat_id), ['a']);
  assert.deepEqual(r1.skipped, ['x']);
  assert.deepEqual(d1.probes.map((p) => p[0]), ['a']);
  const d2 = deps({ first: { chats } }, { a: 1, x: 1 });
  const r2 = await scanChats(d2, { ...base, includeExternal: true });
  assert.deepEqual(r2.candidates.map((c) => c.chat_id), ['a', 'x']);
});
