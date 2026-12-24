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
 * 一条消息的直达链接。先用我的身份取，失败再用 Bot 身份；都取不到、拼不出或消息不在这个群时返回群链接，不抛错。
 * @param {import('./cli.js').Context} ctx
 */
export async function messageLink(ctx, chatId, messageId) {
  for (const run of [ctx.lark.user, ctx.lark.bot]) {
    try {
      const item = await fetchMessage(run, messageId);
      return (item?.chat_id === chatId && linkOf(item)) || chatLink(chatId);
    } catch { /* 换一个身份，或退回群链接 */ }
  }
  return chatLink(chatId);
}
