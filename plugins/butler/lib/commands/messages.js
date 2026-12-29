// messages <群ID> --out <文件> [--around <消息ID>]：读水位线之后的消息，写进文件；标准输出只给统计。
// 带 --around 时改为读这条前后各 20 条，输出文件里没有 cursor，不能拿去 commit。

import { resolve } from 'node:path';
import { ButlerError, ErrorCode } from '../errors.js';
import { checkFlags, requireFlag, requirePositional } from '../args.js';
import { requireChatId } from '../chat.js';
import { writeJsonFile } from '../files.js';
import { butlerOpenId, compactMessage, fetchAround, fetchSince, isFromButler, isSubstantive, memberNames, mentionIds } from '../messages.js';

export async function run(ctx, positionals, flags) {
  const chatId = requireChatId(requirePositional(positionals, 0, '群ID'));
  checkFlags(flags, ['out', 'around']);
  const out = resolve(requireFlag(flags, 'out'));
  const around = flags.around === undefined ? null : requireFlag(flags, 'around');

  const [row] = await ctx.tables.chats.list([['chat_id', '==', chatId]]);
  if (row?.ignored) throw new ButlerError(ErrorCode.CHAT_IGNORED, `群 ${chatId} 已标为忽略，不读它的消息`);
  // 不能临时算一个回看起点：失败重试时它会往后漂，漏掉中间的消息。起点由 scan 定好并写进表格
  if (!around && row?.watermark_ms == null) {
    throw new ButlerError(ErrorCode.NOT_FOUND, `群档案里没有群 ${chatId} 的水位线，请先执行 butler scan`);
  }

  // 办事群里可能有同事参与，那种回合拿不到我的授权，所以管家在群时用 Bot 身份
  // 管家是我拉进去的群里只有我和 Bot，用我的身份：新成员可能看不到进群前的消息
  const lark = around && row?.butler_in_chat && !ctx.state.read().joins[chatId] ? ctx.lark.bot : ctx.lark.user;
  const { items, cursor } = around
    ? { items: await fetchAround(lark, chatId, around) }
    : await fetchSince(lark, chatId, row.watermark_ms, { now: ctx.now() });

  const { open_id: myId, app_id: appId } = ctx.config;
  // 取不到成员名就显示 ID，不影响读消息
  const names = items.length ? await memberNames(lark, chatId).catch(() => new Map()) : new Map();
  const mentionsOthers = items.some((item) => mentionIds(item).some((id) => id !== myId));
  const butlerId = mentionsOthers ? await butlerOpenId(ctx.lark.bot) : null;

  writeJsonFile(out, {
    chat_id: chatId,
    summary: row?.summary ?? '',
    cursor,
    messages: items.map((item) => compactMessage(item, { names, myId, butlerId, appId })),
  });
  return {
    count: items.length,
    substantive_count: items.filter((item) => isSubstantive(item) && !isFromButler(item, appId)).length,
    has_more: cursor?.has_more ?? false,
    out,
  };
}
