// 命令共用：读一个群的表行、成员和聊天记录统计。

import { MuxError } from '../errors.js';
import { PatrolErrorCode } from './errors.js';
import { requireRow } from './table.js';
import { namesFromMembers, fetchRecent } from './messages.js';
import { summarizeHistory } from './history.js';

const DAY = 24 * 3600 * 1000;

/** owner 的 open_id：配置里的 owner_open_id 优先（助理应用下的），否则用 BOTMUX_OWNER_OPEN_ID。 */
export function ownerOpenId(ctx, { required = false } = {}) {
  const id = ctx.config?.owner_open_id || ctx.env.ownerOpenId || null;
  if (!id && required) {
    throw new MuxError(PatrolErrorCode.INVALID_ARGS, '不知道 owner 是谁：缺少 BOTMUX_OWNER_OPEN_ID，也没有在配置里写 owner_open_id');
  }
  return id;
}

/** 群成员及消息解析所需的身份信息。bots 不含助理自己。 */
export async function loadMembers(ctx, chatId) {
  const self = ctx.config.assistant_app_id;
  const members = await ctx.chat.listMembers(chatId);
  return {
    members,
    bots: members.bots.filter((b) => b.app_id !== self),
    who: { selfAppId: self, ownerOpenId: ownerOpenId(ctx), names: namesFromMembers(members) },
  };
}

/** 读最近 escalate_dedup_days 天的聊天记录并统计推进与提醒。 */
export async function loadHistory(ctx, chatId, { members, who }) {
  const nowMs = ctx.now().getTime();
  const messages = await fetchRecent(ctx.run, chatId, {
    sinceMs: nowMs - ctx.settings.escalate_dedup_days * DAY,
    maxPages: ctx.settings.history_max_pages,
    who,
  });
  return summarizeHistory(messages, { nowMs, bots: members.bots });
}

export { requireRow };
