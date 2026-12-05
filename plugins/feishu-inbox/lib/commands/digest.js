// digest add <chat_id> --json '{"summary","decisions","risks","window","message_count","run_id","name"}'：写一行群摘要。

import { InboxError, ErrorCode } from '../errors.js';
import { jsonFlag, requirePositional } from '../args.js';
import { CELL } from '../table.js';
import { createChatNameResolver } from '../chat.js';

const asText = (v) => (Array.isArray(v) ? v.map((x) => `- ${x}`).join('\n') : v ?? undefined);

export async function run(ctx, positionals, flags) {
  if (positionals[0] !== 'add') throw new InboxError(ErrorCode.INVALID_ARGS, '用法：digest add <chat_id> --json <JSON>');
  const chatId = requirePositional(positionals, 1, 'chat_id');
  const input = jsonFlag(flags);
  if (!input.summary) throw new InboxError(ErrorCode.INVALID_ARGS, '--json 缺少 summary');
  const name = await createChatNameResolver({ run: ctx.run, chats: ctx.tables.chats })(chatId, input.name);
  let count;
  if (input.message_count !== undefined) {
    count = Number(input.message_count);
    if (!Number.isInteger(count) || count < 0) throw new InboxError(ErrorCode.INVALID_ARGS, 'message_count 需要非负整数');
  }
  const recordId = await ctx.tables.digests.create({
    name: name ?? undefined,
    chat: CELL.writeChat(chatId),
    chat_id: chatId,
    window: input.window,
    message_count: count,
    summary: asText(input.summary),
    decisions: asText(input.decisions),
    risks: asText(input.risks),
    run_id: input.run_id,
    created_at: CELL.writeDate(ctx.now()),
  });
  return { chat_id: chatId, record_id: recordId };
}
