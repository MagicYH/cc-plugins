// 原消息的直达链接。
//
// 不用 `im +messages-mget`：它要求读单聊、读表情回复等额外权限。这里用原始接口取单条：
//   lark-cli api GET /open-apis/im/v1/messages/<消息ID>，返回 data = {items: [消息]}（合并转发时还带子消息）。
// 拼法照 lark-cli 1.0.101 源码 shortcuts/im/convert_lib/content_convert.go 的 assembleMessageAppLink：
// 接口给了 message_app_link 就用它，否则用 message_position / thread_message_position 拼。
// 这几个字段在公开接口文档里没有列出，没返回时视为拼不出来。

import { chatLink } from './chat.js';

const APP_LINK = 'https://applink.feishu.cn/client';

const position = (v) => (/^-?\d+$/.test(String(v ?? '')) ? String(v) : null);

/** 原始消息 → 直达链接；没有可用字段时返回 null。 */
export function linkOf(item) {
  const given = typeof item.message_app_link === 'string' ? item.message_app_link.trim() : '';
  if (given) return given;
  const { chat_id: chatId, thread_id: threadId } = item;
  if (!chatId) return null;
  const inThread = position(item.thread_message_position);
  if (threadId && inThread !== null) {
    // 两种写法的键都带上，电脑和手机客户端各认一种
    const q = new URLSearchParams({
      openthreadid: threadId, openchatid: chatId, open_thread_id: threadId, open_chat_id: chatId, thread_position: inThread,
    });
    return `${APP_LINK}/thread/open?${q}`;
  }
  const inChat = position(item.message_position);
  return inChat === null ? null : `${APP_LINK}/chat/open?${new URLSearchParams({ openChatId: chatId, position: inChat })}`;
}

/**
 * 按消息 ID 取一条原始消息；没有返回 null。
 * @param {import('./lark.js').LarkRunner} run
 */
export async function fetchMessage(run, messageId) {
  const data = await run(['api', 'GET', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`]);
  return data?.items?.find((item) => item.message_id === messageId) ?? null;
}

/**
 * 能断定消息 ID 不对的飞书错误码：
 * - 99992354「these ids not existed / message_id 不存在」，见开放平台「通用错误码」。
 * - 230001「参数错误」，见「获取指定消息的内容」；这个请求只有消息 ID 一个参数，所以错的就是它。
 * 230110 是消息已被删除，说明它存在过，不算在内。
 */
const NO_SUCH_MESSAGE = [99992354, 230001];
const DELETED = 230110;

/** 这条消息肯定读不到了，再试也没用：不存在，或已被删除。 */
export const isGone = (e) => [...NO_SUCH_MESSAGE, DELETED].includes(e.lark?.code);

/**
 * 核对一条消息，并取它的直达链接。先用我的身份取，失败再用 Bot 身份。不抛错。
 * @param {import('./cli.js').Context} ctx
 * @param {string|null} chatId 消息应该在的群；没有就只核对消息是否存在
 * @returns {Promise<{problem: string|null, link: string|null, parent_id: string|null, created_at: number|null, sender_id: string|null, error: Error|null}>}
 *   problem 是能断定的问题：消息不存在，或不在这个群。网络、限频、无权限等查不到结论时为 null，链接退回群链接，
 *   error 是用我的身份取时的错误。
 */
export async function checkMessage(ctx, chatId, messageId) {
  const fallback = chatId ? chatLink(chatId) : null;
  let error = null;
  const result = (problem, item) => ({
    problem, link: (item && linkOf(item)) || fallback, parent_id: item?.parent_id || null, created_at: Number(item?.create_time) || null,
    sender_id: item?.sender?.id ?? null, error,
  });
  for (const run of [ctx.lark.user, ctx.lark.bot]) {
    try {
      const item = await fetchMessage(run, messageId);
      if (!item) return result(`消息 ${messageId} 不存在`);
      if (chatId && item.chat_id && item.chat_id !== chatId) return result(`消息 ${messageId} 不在群 ${chatId} 里`);
      return result(null, item);
    } catch (e) {
      if (NO_SUCH_MESSAGE.includes(e.lark?.code)) return result(`消息 ${messageId} 不存在`);
      error ??= e;
    }
  }
  return result(null);
}
