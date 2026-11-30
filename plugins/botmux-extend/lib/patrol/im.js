// 巡检用到的群信息和单聊发送。群成员、群消息发送复用 lib/chat.js。
//
// - 群信息：`im chats get --chat-id oc_x`，取 name、description、chat_mode、group_message_type。
//   chat_id 不存在报 99992356；助理不在群里的错误码未测到，按通用失败处理。
// - 单聊：`im +messages-send --user-id ou_x --text '...'`，ou_x 必须是助理应用下的 open_id。

/** 群不存在。 */
export const CHAT_NOT_FOUND_CODES = Object.freeze([99992356]);
// TODO: 助理不在群里时 im chats get 的错误码还没测到，测到后加进来
export const NOT_MEMBER_CODES = Object.freeze([]);

/** lark-cli 报错是否表示"群不存在或助理不在群里"。错误信息是飞书错误 JSON，code 在其中。 */
export function isNotMemberError(err) {
  const codes = [...CHAT_NOT_FOUND_CODES, ...NOT_MEMBER_CODES];
  let code = null;
  try {
    code = JSON.parse(err?.message ?? '').code ?? null;
  } catch {
    code = Number(/"code"\s*:\s*(\d+)/.exec(err?.message ?? '')?.[1]) || null;
  }
  return codes.includes(Number(code));
}

/** @param {import('../lark.js').LarkRunner} run */
export function createIm(run) {
  return {
    async getChatInfo(chatId) {
      const data = await run(['im', 'chats', 'get', '--chat-id', chatId]);
      return {
        name: data?.name ?? null,
        description: data?.description ?? '',
        chat_mode: data?.chat_mode ?? null,
        group_message_type: data?.group_message_type ?? null,
      };
    },

    async sendToUser(openId, text) {
      const data = await run(['im', '+messages-send', '--user-id', openId, '--text', text]);
      return data?.message_id ?? null;
    },
  };
}
