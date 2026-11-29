// 巡检用到的群信息和单聊发送。群成员、群消息发送复用 lib/chat.js。
//
// - 群信息：`im chats get --chat-id oc_x`，取 name、description、chat_mode、group_message_type。
//   chat_id 不存在报 99992356；助理不在群里的错误码未测到，按通用失败处理。
// - 单聊：`im +messages-send --user-id ou_x --text '...'`，ou_x 必须是助理应用下的 open_id。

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
