// 群信息和群链接。

import { ButlerError, ErrorCode } from './errors.js';

/** 飞书错误码：群 ID 无效、群已解散、调用者不在群里。 */
const INVALID_CHAT = 232006;
const DISSOLVED = 232009;
const NOT_IN_CHAT = 232011;

export const chatLink = (chatId) => `https://applink.feishu.cn/client/chat/open?openChatId=${chatId}`;

export function requireChatId(value) {
  if (/^oc_\w+$/.test(value)) return value;
  throw new ButlerError(ErrorCode.INVALID_ARGS, `群 ID 要以 oc_ 开头，收到：${value}`);
}

/**
 * `im chats get`。调用身份要在群里才有完整信息。
 * @param {import('./lark.js').LarkRunner} run
 * @returns {Promise<{name: string|null, external: boolean}>}
 */
export async function chatInfo(run, chatId) {
  try {
    const data = await run(['im', 'chats', 'get', '--chat-id', chatId]);
    return { name: data?.name || null, external: Boolean(data?.external) };
  } catch (e) {
    if (e.lark?.code === INVALID_CHAT) throw new ButlerError(ErrorCode.NOT_FOUND, `群 ${chatId} 不存在`);
    throw e;
  }
}

/**
 * 按 ID 查一个已知的群还能不能用。只有飞书明确说不存在或已解散才算 gone，其他查询失败照常抛错。
 * @returns {Promise<'ok'|'gone'|'left'>} left 表示群还在但当前身份不在里面
 */
export async function chatState(run, chatId) {
  try {
    const data = await run(['im', 'chats', 'get', '--chat-id', chatId]);
    return data?.chat_status?.startsWith('dissolved') ? 'gone' : 'ok';
  } catch (e) {
    if ([INVALID_CHAT, DISSOLVED].includes(e.lark?.code)) return 'gone';
    if (e.lark?.code === NOT_IN_CHAT) return 'left';
    throw e;
  }
}

/**
 * 列出当前身份所在的全部群（不含单聊）。没有列全时抛错，不返回残缺的名单。
 * @param {'active_time'|'create_time'} [sort] active_time 是活跃的在前，但翻页期间有群变活跃会漏群；要名单完整时用 create_time
 */
export async function listChats(run, sort = 'active_time') {
  const data = await run(['im', '+chat-list', '--sort', sort, '--page-size', '100', '--page-all', '--page-limit', '1000']);
  if (data?.has_more) throw new ButlerError(ErrorCode.LARK_ERROR, '群列表没有列全');
  return data?.chats ?? [];
}

/**
 * 群里是否只有我和管家。以 Bot 身份调用。
 * @returns {Promise<{private: boolean, owner_in: boolean}>} 成员名单被服务端截断时按不私密处理
 */
export async function chatPrivacy(run, chatId, { openId, appId }) {
  const data = await run(['im', '+chat-members-list', '--chat-id', chatId, '--page-all', '--page-limit', '0']);
  const users = data?.users ?? [];
  const bots = data?.bots ?? [];
  const ownerIn = users.some((u) => u.member_id === openId);
  const others = users.some((u) => u.member_id !== openId) || bots.some((b) => b.app_id !== appId) || Boolean(data?.truncations?.length);
  return { private: ownerIn && !others, owner_in: ownerIn };
}
