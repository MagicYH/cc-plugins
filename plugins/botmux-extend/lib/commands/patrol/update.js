// muxboard patrol update —— 写表，只有主 agent 调用。规则见 lib/patrol/table.js planUpdate。

import { requirePositional } from '../../args.js';
import { MuxError } from '../../errors.js';
import { PatrolErrorCode } from '../../patrol/errors.js';
import { assertAssistant } from '../../patrol/identity.js';
import { planUpdate } from '../../patrol/table.js';
import { requireRow } from '../../patrol/session.js';

/** --cursor 为空串或 null 时不更新游标（没读到新消息的群）。 */
function parseCursor(value) {
  if (value === undefined || value === '' || value === 'null') return undefined;
  if (!/^\d+$/.test(value)) throw new MuxError(PatrolErrorCode.INVALID_ARGS, '--cursor 必须是毫秒时间戳');
  return Number(value);
}

/** @type {import('../../context.js').CommandRun} */
export async function run({ positionals, flags }, ctx) {
  const chatId = requirePositional(positionals, 0, 'chat_id');
  await assertAssistant(ctx);
  const row = await requireRow(ctx.table, chatId);
  if (flags.attention !== undefined && flags.attention !== 'true') {
    throw new MuxError(PatrolErrorCode.INVALID_ARGS, '--attention 不带取值；需人工关注只能勾选，取消由 owner 在表里操作');
  }
  const patch = planUpdate(row, {
    title: flags.title,
    goal: flags.goal,
    progress: flags.progress,
    attention: flags.attention === 'true' ? true : undefined,
    reason: flags.reason,
    cursor: parseCursor(flags.cursor),
  });
  await ctx.table.updateRow(row.record_id, patch);
  return { record_id: row.record_id, chat_id: chatId, written: Object.keys(patch) };
}
