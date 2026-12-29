// chat type：当前办事群是哪一种，决定管家怎么说话。
// chat set <群ID> --ignore true|false：忽略或恢复一个群。没有档案行的群忽略时新建一行，水位线留空。

import { ButlerError, ErrorCode } from '../errors.js';
import { checkFlags, requireFlag, requirePositional } from '../args.js';
import { chatInfo, chatType, requireChatId } from '../chat.js';
import { shadowById } from '../shadow.js';
import { isWorkChat } from '../todo.js';

export async function run(ctx, positionals, flags) {
  if (positionals[0] === 'type') {
    checkFlags(flags, []);
    if (!isWorkChat(ctx)) throw new ButlerError(ErrorCode.INVALID_ARGS, 'chat type 只能在办事群的会话里用');
    return { chat_id: ctx.chatId, type: await chatType(ctx, ctx.chatId, Boolean(await shadowById(ctx, ctx.chatId))) };
  }
  if (positionals[0] !== 'set') throw new ButlerError(ErrorCode.INVALID_ARGS, '用法：chat set <群ID> --ignore true|false，或 chat type');
  const chatId = requireChatId(requirePositional(positionals, 1, '群ID'));
  checkFlags(flags, ['ignore']);
  const value = requireFlag(flags, 'ignore');
  if (value !== 'true' && value !== 'false') {
    throw new ButlerError(ErrorCode.INVALID_ARGS, `--ignore 只能是 true 或 false，收到：${value}`);
  }
  const ignored = value === 'true';
  await ctx.withWriteLock(async () => {
    const [row] = await ctx.tables.chats.list([['chat_id', '==', chatId]]);
    if (row) {
      if (row.ignored !== ignored) await ctx.tables.chats.update(row.record_id, { ignored });
      return;
    }
    // 群 ID 写错时在这里报 not_found，不留下没用的行
    await chatInfo(ctx.lark.user, chatId);
    if (ignored) await ctx.tables.chats.create({ chat_id: chatId, ignored });
  });
  return { chat_id: chatId, ignored };
}
