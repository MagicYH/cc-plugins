// 读未结束待办所在话题里的新回复，用来找关闭证据。读群消息只取话题的第一条，话题里的回复只有这里能看到。
//
// - 只看来源是群消息的未结束待办。B 和它转来的 M 来源相同，只读一次。
// - 先按消息 ID 取来源消息，返回里有 thread_id 说明有话题；再读这个话题。记住 thread_id 后每条只要一次调用。
// - 看到哪记在 state.json 的 threads 里，模型处理完（markSeen）才往前推，中途失败下一轮会重看。

import { NO_PERMISSION, errorEntry } from './scan.js';
import { ErrorCode } from './errors.js';
import { chatInfo, muteStates } from './chat.js';
import { fetchMessage, isGone } from './message-link.js';
import { compactMessage, fetchReplies, isFromButler, isSubstantive, memberNames } from './messages.js';
import { ENDED, messageIds } from './todo.js';

/** 每轮最多看多少条来源消息，超出的下一轮再看。 */
const MAX_SOURCES = 100;
const CONCURRENCY = 5;
/** 这么久没再看过的记录删掉。重开的待办要接着用，所以不能一结束就删。 */
const KEEP_MS = 90 * 24 * 3600 * 1000;
/** 飞书错误码：话题对我不可见。我进群前就有的话题可能这样，再试也没用。 */
const THREAD_INVISIBLE = 230073;

/** 按 CONCURRENCY 分组执行。单个失败时把错误交给 onError，授权整个失效时抛出。 */
async function eachOf(items, fn, onError) {
  for (let i = 0; i < items.length; i += CONCURRENCY) {
    await Promise.all(items.slice(i, i + CONCURRENCY).map((item) => fn(item).catch((e) => {
      if (e.code === ErrorCode.AUTH_REQUIRED && e.lark?.code !== NO_PERMISSION) throw e;
      onError(e, item);
    })));
  }
}

/** 要看的来源消息：{id, chat_id, todos: 编号[]}，去掉忽略的、免打扰的、我已不在的群。 */
async function openSources(ctx) {
  const sources = new Map();
  const rows = [
    ...await ctx.tables.todos.list([['status', 'not_in', ENDED]]),
    ...await ctx.tables.mine.list([['status', '==', '待处理']]),
  ];
  for (const row of rows) {
    if (!row.chat_id) continue;
    for (const id of messageIds(row)) {
      if (!sources.has(id)) sources.set(id, { id, chat_id: row.chat_id, todos: [] });
      sources.get(id).todos.push(row.id);
    }
  }
  const chatIds = [...new Set([...sources.values()].map((s) => s.chat_id))];
  if (!chatIds.length) return [];
  const ignored = new Set((await ctx.tables.chats.listIn('chat_id', chatIds)).filter((c) => c.ignored).map((c) => c.chat_id));
  const muted = await muteStates(ctx.lark.user, chatIds.filter((id) => !ignored.has(id)));
  return [...sources.values()].filter((s) => muted.get(s.chat_id) === false);
}

/**
 * 读各话题的新回复，不推进「看到哪」。
 * @returns {Promise<{chats: {chat_id: string, chat_name: string, threads: object[]}[], checked: number, deferred: number, errors: object[]}>}
 */
export async function readThreads(ctx) {
  const run = ctx.lark.user;
  const now = ctx.now();
  const { threads: known } = ctx.state.read();
  // 最久没看的在前；有新回复但还没处理完的不更新 checked_at，所以会排在前面
  const all = (await openSources(ctx)).sort((a, b) => (known[a.id]?.checked_at ?? 0) - (known[b.id]?.checked_at ?? 0));
  const sources = all.slice(0, MAX_SOURCES);
  const errors = new Map();
  const seen = {};
  const checked = (source, values) => {
    seen[source.id] = { ...known[source.id], ...values, checked_at: now };
  };
  // 失败的也算看过，否则会一直占着名额；同一个群的同一种错误只记一条
  const failed = (e, source) => {
    checked(source, {});
    const entry = errorEntry(e, source.chat_id);
    errors.set(`${entry.chat_id}:${entry.code}`, { ...entry, message: `读话题失败：${entry.message}` });
  };

  const found = [];
  await eachOf(sources, async (source) => {
    let { thread_id: threadId, seen_ms: since } = known[source.id] ?? {};
    if (!threadId) {
      const item = await fetchMessage(run, source.id).catch((e) => {
        if (isGone(e)) return null;
        throw e;
      });
      threadId = item?.thread_id;
      since = Number(item?.create_time) || 0;
    }
    if (threadId) found.push({ ...source, thread_id: threadId, since });
    else checked(source, {});
  }, failed);

  // 外部群不读回复
  const names = new Map();
  await eachOf([...new Set(found.map((s) => s.chat_id))], async (chatId) => {
    const { name, external } = await chatInfo(run, chatId);
    if (!external || ctx.settings.include_external) names.set(chatId, name || chatId);
  }, (e, chatId) => found.filter((s) => s.chat_id === chatId).forEach((s) => failed(e, s)));

  const fresh = [];
  await eachOf(found, async (source) => {
    if (!names.has(source.chat_id)) return checked(source, {});
    const { items, truncated } = await fetchReplies(run, source.thread_id, source.since, { now }).catch((e) => {
      if (e.lark?.code === THREAD_INVISIBLE) return { items: [] };
      throw e;
    });
    const upTo = Math.max(source.since, ...items.map((item) => Number(item.create_time)));
    if (items.some((item) => isSubstantive(item) && !isFromButler(item, ctx.config.app_id))) return fresh.push({ ...source, items, truncated, upTo });
    return checked(source, { thread_id: source.thread_id, seen_ms: upTo });
  }, failed);

  await ctx.state.update((state) => {
    Object.assign(state.threads, seen);
    for (const [id, { checked_at: at }] of Object.entries(state.threads)) if (now - at > KEEP_MS) delete state.threads[id];
  });

  const chats = [];
  for (const chatId of new Set(fresh.map((s) => s.chat_id))) {
    // 取不到成员名就显示 ID
    const who = { names: await memberNames(run, chatId).catch(() => new Map()), myId: ctx.config.open_id, appId: ctx.config.app_id };
    chats.push({
      chat_id: chatId,
      chat_name: names.get(chatId),
      threads: fresh.filter((s) => s.chat_id === chatId).map((s) => ({
        source_id: s.id, todos: s.todos, thread_id: s.thread_id, seen_ms: s.upTo, ...(s.truncated && { truncated: true }),
        messages: s.items.map((item) => compactMessage(item, who)),
      })),
    });
  }
  return { chats, checked: sources.length, deferred: all.length - sources.length, errors: [...errors.values()] };
}

/** 话题处理完了：看到哪往前推，只进不退。 */
export async function markSeen(ctx, threads) {
  await ctx.state.update((state) => {
    for (const { source_id: id, thread_id: threadId, seen_ms: seenMs } of threads) {
      state.threads[id] = { thread_id: threadId, seen_ms: Math.max(state.threads[id]?.seen_ms ?? 0, seenMs), checked_at: ctx.now() };
    }
  });
}
