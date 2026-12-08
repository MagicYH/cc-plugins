// 群黑名单：群组档案里有这个群的行，且「是否关注」没勾选。没有档案行的群不算拉黑。
// 被拉黑的群：scan 跳过；messages / todo add / push 报 chat_ignored；todo list --pushable 不列出。

import { InboxError, ErrorCode } from './errors.js';
import { CELL } from './table.js';

/** 档案行是否表示已拉黑。 */
export const isIgnoredRow = (row) => Boolean(row) && !CELL.readCheckbox(row.cells.follow);

export function ignoredError(chatIds) {
  return new InboxError(
    ErrorCode.CHAT_IGNORED,
    `群 ${chatIds.join(', ')} 已拉黑（群组档案里「是否关注」未勾选）：不读消息、不提取待办、不推进。要恢复用 ignore remove <chat_id>`,
  );
}

/** 读群组档案行；群被拉黑时抛 chat_ignored。返回档案行，没有时为 null。 */
export async function assertNotIgnored(chats, chatId) {
  const [row] = await chats.findBy('chat_id', chatId);
  if (isIgnoredRow(row)) throw ignoredError([chatId]);
  return row ?? null;
}
