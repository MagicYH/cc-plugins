// muxboard patrol show —— 列出各群的精简信息，只读表，不调飞书消息接口。

import { assertAssistant } from '../../patrol/identity.js';

/** @type {import('../../context.js').CommandRun} */
export async function run({ flags }, ctx) {
  await assertAssistant(ctx);
  let rows = await ctx.table.listRows();
  if (flags.attention === 'true') rows = rows.filter((r) => r.attention);
  return {
    url: ctx.config.url ?? null,
    chats: rows.map((r) => ({
      chat_id: r.chat_id,
      name: r.chat_name,
      title: r.title,
      goal: r.goal,
      status: (r.progress ?? '').split('\n')[0] || null,
      attention: r.attention,
      cursor_at: r.cursor_at,
    })),
  };
}
