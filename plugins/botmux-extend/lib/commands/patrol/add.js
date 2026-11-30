// muxboard patrol add —— 登记一个群，已登记时返回现有行。

import { requirePositional } from '../../args.js';
import { assertAssistant } from '../../patrol/identity.js';

/** @type {import('../../context.js').CommandRun} */
export async function run({ positionals, flags }, ctx) {
  const chatId = requirePositional(positionals, 0, 'chat_id');
  await assertAssistant(ctx);
  const existing = await ctx.table.findByChat(chatId);
  if (existing) return { record_id: existing.record_id, chat_id: chatId, title: existing.title, created: false };
  let title = flags.title;
  if (!title) {
    try {
      title = (await ctx.im.getChatInfo(chatId)).name ?? '';
    } catch {
      title = '';
    }
  }
  const record_id = await ctx.table.createRow({ title, chat_id: chatId });
  return { record_id, chat_id: chatId, title, created: true };
}
