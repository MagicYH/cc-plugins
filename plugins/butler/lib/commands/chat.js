// chat set <群ID> --ignore true|false：忽略或恢复一个群。没有档案行的群忽略时新建一行，水位线留空。

import { ButlerError, ErrorCode } from '../errors.js';
import { checkFlags, requireFlag, requirePositional } from '../args.js';
import { chatInfo, chatLink, requireChatId } from '../chat.js';

export async function run(ctx, positionals, flags) {
  if (positionals[0] !== 'set') throw new ButlerError(ErrorCode.INVALID_ARGS, '用法：chat set <群ID> --ignore true|false');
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
    const { name } = await chatInfo(ctx.lark.user, chatId);
    if (ignored) await ctx.tables.chats.create({ chat_id: chatId, chat_name: name, chat_link: chatLink(chatId), ignored });
  });
  return { chat_id: chatId, ignored };
}
