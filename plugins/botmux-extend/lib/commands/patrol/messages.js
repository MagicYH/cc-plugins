// muxboard patrol messages —— 读一批压缩后的消息。见设计第 3.4 节、附录 D。
//
// 续读：输出 has_more 为真时带 page_token（形如 "after:<毫秒>"），下一批传 --page-token 即可；
// 也可以直接传 --after <last_create_time>。两者等价：都从这条消息之后接着读。

import { requirePositional } from '../../args.js';
import { MuxError } from '../../errors.js';
import { PatrolErrorCode } from '../../patrol/errors.js';
import { assertAssistant } from '../../patrol/identity.js';
import { fetchBatch } from '../../patrol/messages.js';
import { loadMembers, requireRow } from '../../patrol/session.js';

const TOKEN_PREFIX = 'after:';

function parseAfter(flags) {
  if (flags['page-token'] !== undefined) {
    const t = flags['page-token'];
    if (!t.startsWith(TOKEN_PREFIX) || !/^\d+$/.test(t.slice(TOKEN_PREFIX.length))) {
      throw new MuxError(PatrolErrorCode.INVALID_ARGS, `--page-token 无效：${t}`);
    }
    return Number(t.slice(TOKEN_PREFIX.length));
  }
  if (flags.after !== undefined) {
    if (!/^\d+$/.test(flags.after)) throw new MuxError(PatrolErrorCode.INVALID_ARGS, '--after 必须是毫秒时间戳');
    return Number(flags.after);
  }
  return null;
}

/** @type {import('../../context.js').CommandRun} */
export async function run({ positionals, flags }, ctx) {
  const chatId = requirePositional(positionals, 0, 'chat_id');
  await assertAssistant(ctx);
  const row = await requireRow(ctx.table, chatId);
  const explicit = parseAfter(flags);
  const after = explicit ?? row.cursor_at ?? 0;
  // 目标为空、第一次读这个群时，第一批只读 goal_first_batch 条
  const firstGoalBatch = explicit === null && !row.goal && row.cursor_at === null;
  const { who } = await loadMembers(ctx, chatId);
  const batch = await fetchBatch(ctx.run, chatId, {
    after,
    maxMessages: firstGoalBatch ? ctx.settings.goal_first_batch : ctx.settings.batch_max_messages,
    maxChars: ctx.settings.batch_max_chars,
    who,
  });
  return {
    messages: batch.messages.map(({ mention_ids, sender, ...m }) => ({ ...m, sender: { type: sender.type, name: sender.name } })),
    last_create_time: batch.last_create_time,
    has_more: batch.has_more,
    page_token: batch.has_more && batch.last_create_time !== null ? `${TOKEN_PREFIX}${batch.last_create_time}` : null,
  };
}
