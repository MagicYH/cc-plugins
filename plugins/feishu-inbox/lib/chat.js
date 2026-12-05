// 群信息：`im chats get --chat-id oc_x --as user` → data.name、data.description、data.external。
// 调用方需在群里（lark-cli help 原文："the caller must be in the target chat to get full details"）。

import { CELL } from './table.js';

/** @param {import('./lark.js').LarkRunner} run */
export async function chatInfo(run, chatId) {
  const data = await run(['im', 'chats', 'get', '--chat-id', chatId]);
  return {
    name: data?.name ?? null,
    description: data?.description ?? '',
    external: Boolean(data?.external),
  };
}

/**
 * 依次从：调用方给的名字 → 群组档案表 → 飞书接口 取群名，并缓存。
 * @param {{run: Function, chats: ReturnType<import('./table.js').createTable>}} deps
 */
export function createChatNameResolver({ run, chats }) {
  const cache = new Map();
  return async (chatId, given) => {
    if (given) return given;
    if (cache.has(chatId)) return cache.get(chatId);
    const rows = await chats.findBy('chat_id', chatId);
    let name = rows[0] ? CELL.readText(rows[0].cells.name) : null;
    if (!name) name = (await chatInfo(run, chatId)).name;
    cache.set(chatId, name ?? null);
    return name ?? null;
  };
}
