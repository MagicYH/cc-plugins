// members <chat_id>：列群成员，判断是否 Bot 群（人类成员恰好 1 个、除巡检机器人外至少 1 个 Bot），
// 并回写群组档案的「人类成员数」「Bot成员数」「Bot群」。群不在档案里时不回写（written: false）。
// 成员以用户身份读；巡检机器人（当前应用的机器人）以机器人身份查。

import { requirePositional } from '../args.js';
import { InboxError, ErrorCode } from '../errors.js';
import { classifyMembers } from '../push.js';

/** 巡检机器人：app_id 取自 `whoami --as bot`，open_id 和名字取自 /open-apis/bot/v3/info。 */
export async function selfBot(ctx) {
  let info;
  try {
    info = await ctx.botRun(['api', 'GET', '/open-apis/bot/v3/info']);
  } catch (e) {
    throw new InboxError(ErrorCode.AUTH_REQUIRED, `机器人身份不可用（${e.message}），确认 lark-cli 已配置应用密钥且应用启用了机器人能力`);
  }
  const who = await ctx.whoami().catch(() => ({}));
  return { app_id: who?.appId ?? null, open_id: info?.open_id ?? null, name: info?.app_name ?? null };
}

/** 读成员并判定；返回 classifyMembers 的结果。 */
export async function loadMembers(ctx, chatId, self) {
  const data = await ctx.run(['im', '+chat-members-list', '--chat-id', chatId, '--page-all']);
  return classifyMembers(data, self);
}

export async function run(ctx, positionals) {
  const chatId = requirePositional(positionals, 0, 'chat_id');
  const self = await selfBot(ctx);
  const members = await loadMembers(ctx, chatId, self);
  const [row] = await ctx.tables.chats.findBy('chat_id', chatId);
  if (row) {
    await ctx.tables.chats.update(row.record_id, {
      human_count: members.human_count,
      bot_count: members.bot_count,
      bot_group: members.is_bot_group,
    });
  }
  return {
    chat_id: chatId,
    is_bot_group: members.is_bot_group,
    self_bot_in_group: members.self_bot_in_group,
    human_count: members.human_count,
    bot_count: members.bot_count,
    humans: members.humans,
    bots: members.bots,
    self_bot: { ...self, in_group: members.self_bot_in_group },
    truncated: members.truncated,
    written: Boolean(row),
  };
}
