// 找出有新消息的群（设计文档第 8.1 节）。
//
// 我可能在几千个群里，每次调 lark-cli 约 2 秒，所以不列全部群、不读整张群档案表：
// 按活跃时间一页一页看，连续 miss_limit 个群没有新消息就停，最多看 MAX_PAGES 页；
// 群档案只给有新消息或探测失败的群建行。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ErrorCode } from './errors.js';
import { activeChats, chatInfo, chatNames, muteStates } from './chat.js';
import { hasNewer } from './messages.js';

const DAY_MS = 24 * 3600 * 1000;
/** 每轮最多看多少页群（每页 100 个），避免免打扰的群很多时一直翻。实测 5000 多个群时，近 3 天有消息的排在前 600 个。 */
const MAX_PAGES = 10;
/** 同时探测几个群。 */
const PROBE_CONCURRENCY = 5;

/** 飞书错误码：无权进行本次操作。可能只是这一个群不让读，不代表整个授权失效。 */
export const NO_PERMISSION = 230027;

/** 日志和返回值里的一条错误。原文可能很长，截断后再存。 */
export const errorEntry = (e, chatId) => ({
  code: e.code ?? ErrorCode.INTERNAL,
  ...(chatId && { chat_id: chatId }),
  message: e.message.slice(0, 500),
});

/** 影子群已建好、还没写进表格的记录。 */
function pendingShadows(home) {
  let text;
  try {
    text = readFileSync(join(home, 'pending-shadow.json'), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  return Object.values(JSON.parse(text));
}

/** 判断一个群是不是管家自己的：后台群、影子群。byName 表示有的影子群只能按群名认。 */
async function ownChats(ctx) {
  const pending = pendingShadows(ctx.home);
  const ids = new Set([
    ctx.config.backstage_chat_id,
    ...(await ctx.tables.shadows.list()).map((s) => s.shadow_chat_id),
    ...pending.map((p) => p.shadow_chat_id),
  ]);
  // 不确定是否建成的影子群还没有群 ID，只能按群名排除
  const names = new Set(pending.filter((p) => !p.shadow_chat_id).map((p) => p.name));
  return { byName: names.size > 0, isOwn: (id, name) => ids.has(id) || names.has(name) };
}

/** 群档案的按需缓存：群 ID → 行，没有行的是 null。重复的行取最早的一条。 */
function profileCache(table) {
  const rows = new Map();
  const add = (list) => list.forEach((row) => rows.get(row.chat_id) || rows.set(row.chat_id, row));
  return {
    rows,
    add,
    async load(ids) {
      const missing = ids.filter((id) => !rows.has(id));
      if (missing.length) add(await table.listIn('chat_id', missing));
      for (const id of missing) if (!rows.has(id)) rows.set(id, null);
    },
  };
}

/**
 * 找出有新消息的群。只读，不写表。
 *
 * 回看起点 since：待续读的群用它的水位线；其余的群最多回看到 baseline，也就是 lookback_days 天前，
 * 停扫超过这么久时是上次成功扫描的时间。更早的消息要么以前扫描时处理过，要么是免打扰、忽略期间积压的。
 *
 * @param {Set<string>|null} butlerIn 管家所在的群；null 表示这次没拿到
 * @returns {Promise<{picked: object[], deferred: object[], failed: object[], cleared: string[], rows: object[], errors: object[]}>}
 *   picked、deferred、failed 每项 {chat_id, name, since}：要处理的、有新消息但排不上的、探测失败的；
 *   cleared 是不用再续读的群 ID；rows 是读到过的群档案行
 */
export async function findChats(ctx, butlerIn) {
  const { max_chats: maxChats, miss_limit: missLimit, include_external: includeExternal, lookback_days: lookback } = ctx.settings;
  const lark = ctx.lark.user;
  const baseline = Math.min(ctx.now() - lookback * DAY_MS, ctx.state.read().last_scan_at ?? Infinity);
  const { byName, isOwn } = await ownChats(ctx);
  const cache = profileCache(ctx.tables.chats);
  cache.add(await ctx.tables.chats.list({
    logic: 'or', conditions: [['unread', '==', true], ['ignored', '==', true], ['butler_in_chat', '==', true]],
  }));
  if (butlerIn) await cache.load([...butlerIn]);

  const listed = new Map();
  const found = { picked: [], deferred: [], failed: [], cleared: [], errors: [] };
  let answered = 0;
  let denied = null;

  async function nextPage(token) {
    const { chats, next } = await activeChats(lark, token);
    // 翻页期间排序会变，同一个群可能出现两次
    const fresh = [...new Map(chats.map((c) => [c.chat_id, c])).values()].filter((c) => !listed.has(c.chat_id));
    fresh.forEach((c) => listed.set(c.chat_id, c));
    return { fresh, next };
  }

  /** @returns {Promise<'hit'|'miss'|'external'>} */
  async function probe({ chat_id: id, since }) {
    // 欠着的群可能不在已列出的页里，单独查一次
    if (!includeExternal && (listed.get(id) ?? await chatInfo(lark, id)).external) return 'external';
    return (await hasNewer(lark, id, since)) ? 'hit' : 'miss';
  }

  /** 按顺序分组探测；onResult 返回 false 时停止。同一组里已经探测的照常算数。 */
  async function probeAll(chats, onResult) {
    for (let i = 0; i < chats.length; i += PROBE_CONCURRENCY) {
      const group = chats.slice(i, i + PROBE_CONCURRENCY);
      const results = await Promise.all(group.map((c) => probe(c).catch((e) => e)));
      let go = true;
      results.forEach((result, k) => {
        const chat = group[k];
        if (result instanceof Error) {
          if (result.code === ErrorCode.AUTH_REQUIRED) {
            if (result.lark?.code !== NO_PERMISSION) throw result;
            denied = result;
          }
          found.failed.push(chat);
          found.errors.push(errorEntry(result, chat.chat_id));
          return;
        }
        answered++;
        if (result === 'hit') (found.picked.length < maxChats ? found.picked : found.deferred).push(chat);
        if (!onResult(result, chat)) go = false;
      });
      if (!go) return false;
    }
    return true;
  }

  let page = await nextPage();

  // 欠着的群先处理；水位线最旧的在前，欠的群多于名额时每个群都能轮到
  const unread = [...cache.rows.values()].filter((row) => row?.unread && !row.ignored)
    .map((row) => ({ chat_id: row.chat_id, name: listed.get(row.chat_id)?.name || row.chat_name, since: row.watermark_ms ?? baseline }));
  if (byName) {
    const names = await chatNames(ctx, unread.filter((c) => !c.name).map((c) => c.chat_id));
    for (const c of unread) c.name ||= names.get(c.chat_id);
  }
  const owed = unread.filter((c) => !isOwn(c.chat_id, c.name))
    .sort((a, b) => a.since - b.since);
  const owedMuted = await muteStates(lark, owed.map((c) => c.chat_id));
  // 设了免打扰的、查不到状态的（我已不在群里）都不再欠着
  found.cleared.push(...owed.filter((c) => owedMuted.get(c.chat_id) !== false).map((c) => c.chat_id));
  const waiting = owed.filter((c) => owedMuted.get(c.chat_id) === false);
  while (waiting.length && found.picked.length < maxChats) {
    await probeAll(waiting.splice(0, maxChats - found.picked.length), (result, chat) => {
      if (result !== 'hit') found.cleared.push(chat.chat_id);
      return true;
    });
  }
  // 名额满了，剩下的不用探测，本来就标着待续读
  found.deferred.push(...waiting);

  const seen = new Set(owed.map((c) => c.chat_id));
  let misses = 0;
  let unknown = 0;
  for (let n = 1; ; n++) {
    const chats = page.fresh.filter((c) => !seen.has(c.chat_id) && !isOwn(c.chat_id, c.name) && (includeExternal || !c.external));
    await cache.load(chats.map((c) => c.chat_id));
    const candidates = chats.filter((c) => !cache.rows.get(c.chat_id)?.ignored);
    const muted = await muteStates(lark, candidates.map((c) => c.chat_id));
    unknown += candidates.filter((c) => !muted.has(c.chat_id)).length;
    const active = candidates.filter((c) => muted.get(c.chat_id) === false)
      .map((c) => ({ chat_id: c.chat_id, name: c.name, since: Math.max(cache.rows.get(c.chat_id)?.watermark_ms ?? 0, baseline) }));
    const go = await probeAll(active, (result) => {
      misses = result === 'hit' ? 0 : misses + 1;
      return misses < missLimit;
    });
    if (!go || !page.next || n >= MAX_PAGES) break;
    page = await nextPage(page.next);
  }
  if (unknown) found.errors.push(errorEntry({ code: ErrorCode.LARK_ERROR, message: `${unknown} 个群查不到是否免打扰，本轮没有扫` }));
  // 一个群都读不到，就是我的授权本身有问题
  if (denied && !answered) throw denied;
  return {
    ...found,
    rows: [...cache.rows.values()].filter(Boolean),
  };
}

/**
 * 把结果写进群档案。返回的群、排不上的群、探测失败的群都标「待续读」，commit 读完才清除：
 * 中途失败的群下一轮自动优先。没有行的群在这里建行，水位线就此定好，之后重试不会往后移。
 * @param {Awaited<ReturnType<typeof findChats>>} found
 */
export async function saveProfiles(ctx, found, butlerIn) {
  const lost = [];
  const table = ctx.tables.chats;
  const owed = new Map([...found.picked, ...found.deferred, ...found.failed].map((c) => [c.chat_id, c]));
  const cleared = new Set(found.cleared);
  await ctx.withWriteLock(async () => {
    // 探测花了一段时间，期间可能有人提交或忽略了群，所以重新读要改的行
    const current = profileCache(table);
    await current.load([...owed.keys(), ...cleared]);
    for (const row of found.rows) if (!current.rows.has(row.chat_id)) current.rows.set(row.chat_id, row);

    const updates = [];
    for (const row of current.rows.values()) {
      if (!row || row.ignored) continue;
      const id = row.chat_id;
      const wanted = { butler_in_chat: butlerIn ? butlerIn.has(id) : row.butler_in_chat };
      if (row.butler_in_chat && !wanted.butler_in_chat) lost.push(id);
      if (owed.has(id)) Object.assign(wanted, { unread: true, watermark_ms: Math.max(row.watermark_ms ?? 0, owed.get(id).since) });
      else if (cleared.has(id)) wanted.unread = false;
      const changed = Object.entries(wanted).filter(([key, value]) => row[key] !== value);
      if (changed.length) updates.push({ record_id: row.record_id, ...Object.fromEntries(changed) });
    }
    if (updates.length) await table.updateMany(updates);
    const creates = [...owed.values()].filter((c) => !current.rows.get(c.chat_id)).map((c) => ({
      chat_id: c.chat_id, watermark_ms: c.since, unread: true, butler_in_chat: butlerIn?.has(c.chat_id) ?? false,
    }));
    if (creates.length) await table.createMany(creates);
  });
  return lost;
}
