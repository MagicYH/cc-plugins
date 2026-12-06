// commit <chat_id> --watermark-ms MS：推进群的水位线（只能往后），同时更新「最后消息时间」。
// 群必须已在群组档案里（先执行 profile save）。

import { InboxError, ErrorCode } from '../errors.js';
import { intFlag, requireFlag, requirePositional } from '../args.js';
import { CELL } from '../table.js';
import { profilesByChat } from '../scan.js';

/** 纯函数：新水位线是否需要写入；往回改抛 invalid_args。 */
export function planWatermark(current, next) {
  if (current !== null && current !== undefined && next < current) {
    throw new InboxError(ErrorCode.INVALID_ARGS, `水位线只能往后推进：当前 ${current}，传入 ${next}`);
  }
  return next !== current;
}

export async function run(ctx, positionals, flags) {
  const chatId = requirePositional(positionals, 0, 'chat_id');
  requireFlag(flags, 'watermark-ms');
  const next = intFlag(flags, 'watermark-ms', 0);
  const profile = profilesByChat(await ctx.tables.chats.findBy('chat_id', chatId)).get(chatId);
  if (!profile) {
    throw new InboxError(ErrorCode.NOT_FOUND, `群 ${chatId} 不在群组档案里，请先执行 feishu-inbox profile save ${chatId}`);
  }
  const changed = planWatermark(profile.watermark, next);
  if (changed) {
    await ctx.tables.chats.update(profile.record_id, { watermark: next, last_message_at: CELL.writeDate(next) });
  }
  return { chat_id: chatId, previous: profile.watermark, watermark: next, changed };
}
