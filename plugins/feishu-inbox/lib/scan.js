// 找出有新消息的群（技术方案第二节的增量扫描算法）。
//
// 群列表：`im +chat-list --sort active_time --page-size 100 [--page-token T] [--exclude-muted] --as user`
//   返回 data = {chats: [{chat_id, name, description, external, chat_app_link, ...}], has_more, page_token}。
// 群列表不带"最后一条消息时间"，所以按活跃时间倒序逐群探测 1 条消息：
//   连续 miss_limit 个群没有新消息（越往后越不活跃）或候选达到 max_chats 时停止。
// 外部群默认跳过（隐私考虑，技术方案第四节），includeExternal 为 true 时才探测。

import { CELL } from './table.js';

const DAY_MS = 24 * 3600 * 1000;
const MAX_LIST_PAGES = 50;

/**
 * 群组档案表 → chat_id 到档案的映射。
 * @returns {Map<string, {record_id: string, follow: boolean, watermark: number|null, name: string|null}>}
 */
export function profilesByChat(rows) {
  const map = new Map();
  for (const row of rows) {
    const chatId = CELL.readText(row.cells.chat_id) || CELL.readChat(row.cells.chat)?.chat_id;
    if (!chatId) continue;
    map.set(chatId, {
      record_id: row.record_id,
      follow: CELL.readCheckbox(row.cells.follow),
      watermark: CELL.readNumber(row.cells.watermark),
      name: CELL.readText(row.cells.name),
    });
  }
  return map;
}

/**
 * 扫描逻辑本身，依赖注入便于测试。
 * @param {{listPage: (pageToken: string|null) => Promise<{chats: object[], has_more?: boolean, page_token?: string}>,
 *          probe: (chatId: string, sinceMs: number) => Promise<number|null>}} deps
 * @param {{profiles: Map, maxChats: number, missLimit: number, lookbackDays: number, now: number, includeExternal?: boolean}} opts
 */
export async function scanChats(deps, { profiles, maxChats, missLimit, lookbackDays, now, includeExternal = false }) {
  const candidates = [];
  const skipped = [];
  const errors = [];
  let scanned = 0;
  let misses = 0;
  let stopped = 'exhausted';
  let pageToken = null;
  let pages = 0;
  outer: do {
    const page = await deps.listPage(pageToken);
    pages++;
    for (const chat of page.chats ?? []) {
      const profile = profiles.get(chat.chat_id);
      if ((profile && !profile.follow) || (chat.external && !includeExternal)) {
        skipped.push(chat.chat_id);
        continue;
      }
      scanned++;
      const isNew = profile?.watermark == null;
      const since = isNew ? now - lookbackDays * DAY_MS : profile.watermark;
      let latest;
      try {
        latest = await deps.probe(chat.chat_id, since);
      } catch (e) {
        errors.push({ chat_id: chat.chat_id, name: chat.name ?? null, message: e.message });
        continue;
      }
      if (latest !== null) {
        misses = 0;
        candidates.push({
          chat_id: chat.chat_id,
          name: chat.name ?? null,
          description: chat.description || '',
          external: Boolean(chat.external),
          chat_link: chat.chat_app_link ?? null,
          is_new: isNew,
          watermark_ms: profile?.watermark ?? null,
          since_ms: since,
          latest_ms: latest,
        });
        if (candidates.length >= maxChats) {
          stopped = 'max_chats';
          break outer;
        }
      } else if (++misses >= missLimit) {
        stopped = 'miss_limit';
        break outer;
      }
    }
    pageToken = page.has_more ? page.page_token || null : null;
  } while (pageToken && pages < MAX_LIST_PAGES);
  return { candidates, scanned, skipped, errors, stopped };
}

/** 群列表的一页。 */
export async function listChatPage(run, pageToken, { excludeMuted = false } = {}) {
  const args = ['im', '+chat-list', '--sort', 'active_time', '--page-size', '100'];
  if (pageToken) args.push('--page-token', pageToken);
  if (excludeMuted) args.push('--exclude-muted');
  const data = await run(args);
  return { chats: data?.chats ?? [], has_more: Boolean(data?.has_more), page_token: data?.page_token || null };
}
