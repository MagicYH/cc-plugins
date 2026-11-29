// muxboard patrol push —— 检查防打扰规则后，在群里 @ 目标 bot 推进。见设计第 3.5 节。
// 技能只写正文；@、【巡检推进】标记和"高危操作先等人确认"的提示由这里加。

import { requirePositional, requireFlag } from '../../args.js';
import { MuxError } from '../../errors.js';
import { assertAssistant } from '../../patrol/identity.js';
import { checkPush } from '../../patrol/rules.js';
import { PUSH_MARKER } from '../../patrol/history.js';
import { mention } from '../../workchat.js';
import { loadMembers, loadHistory, requireRow, requireCompleteHistory } from '../../patrol/session.js';
import { stripAt } from '../../patrol/text.js';

export const CAUTION = '涉及技术方案取舍或高危操作时，请先在群里说明并等人确认，不要直接执行。';

/** 推进消息全文。 */
export function formatPush(target, body) {
  const text = stripAt(body).trim();
  return `${mention(target.open_id, target.name ?? target.app_id)} ${PUSH_MARKER}\n${text}${text.includes(CAUTION) ? '' : `\n${CAUTION}`}`;
}

/** @type {import('../../context.js').CommandRun} */
export async function run({ positionals, flags }, ctx) {
  const chatId = requirePositional(positionals, 0, 'chat_id');
  const targetAppId = requireFlag(flags, 'bot');
  const body = requireFlag(flags, 'text');
  await assertAssistant(ctx);
  const row = await requireRow(ctx.table, chatId);
  const loaded = await loadMembers(ctx, chatId);
  const target = loaded.members.bots.find((b) => b.app_id === targetAppId && b.app_id !== ctx.config.assistant_app_id) ?? null;
  const history = await loadHistory(ctx, chatId, loaded);
  requireCompleteHistory(history, ctx.settings);
  const blocked = checkPush({
    target, targetAppId, selfAppId: ctx.config.assistant_app_id, attention: row.attention,
    history, settings: ctx.settings, nowMs: ctx.now().getTime(),
  });
  if (blocked) throw new MuxError(blocked.code, blocked.message);
  const message_id = await ctx.chat.send(chatId, formatPush(target, body));
  return { message_id, chat_id: chatId, target: { app_id: target.app_id, name: target.name }, today_count: history.today_count + 1 };
}
