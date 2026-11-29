// muxboard patrol begin —— 核对身份，选出本轮要处理的群。见设计第 3.3 节、附录 D。

import { assertAssistant } from '../../patrol/identity.js';
import { planUpdate } from '../../patrol/table.js';
import { latestMessage, earliestMessage } from '../../patrol/messages.js';
import { isDnd, shouldAskGoal, boardTaskOf, limitChats } from '../../patrol/rules.js';
import { loadMembers, loadHistory } from '../../patrol/session.js';

const DAY = 24 * 3600 * 1000;
const NOT_MEMBER_REASON = '助理不在这个群里（或群已解散），请把助理拉进群';

/** @type {import('../../context.js').CommandRun} */
export async function run(_args, ctx) {
  await assertAssistant(ctx);
  const nowMs = ctx.now().getTime();
  const { settings } = ctx;
  const rows = await ctx.table.listRows();
  const candidates = [];
  const skipped = [];
  let attentionMarked = 0;

  for (const row of rows) {
    if (!row.chat_id) {
      skipped.push({ record_id: row.record_id, reason: 'no_work_chat' });
      continue;
    }
    try {
      const result = await inspect(ctx, row, nowMs);
      if (result.skip) {
        skipped.push({ chat_id: row.chat_id, reason: result.skip });
        if (result.marked) attentionMarked++;
      } else candidates.push(result.chat);
    } catch (err) {
      skipped.push({ chat_id: row.chat_id, reason: 'error', message: err.message });
    }
  }

  const { selected, overflow } = limitChats(candidates, settings.max_chats_per_round);
  for (const chat of overflow) skipped.push({ chat_id: chat.chat_id, reason: 'round_limit' });

  // 推进统计和群内 bot 只为选中的群读，避免为跳过的群多翻聊天记录
  const chats = [];
  for (const chat of selected) {
    try {
      const { members, bots, who } = chat._members;
      const history = await loadHistory(ctx, chat.chat_id, { members, who });
      const { _members, _earliestAt, ...rest } = chat;
      const ask_goal = shouldAskGoal({ goal: chat.goal, earliestAt: _earliestAt, history, settings, nowMs });
      if (!rest.has_new && !ask_goal) {
        skipped.push({ chat_id: chat.chat_id, reason: 'no_new_messages' });
        continue;
      }
      chats.push({
        ...rest,
        bots: bots.map((b) => ({ app_id: b.app_id, name: b.name })),
        push: { today_count: history.today_count, awaiting_reply: history.awaiting_reply },
        ask_goal,
      });
    } catch (err) {
      skipped.push({ chat_id: chat.chat_id, reason: 'error', message: err.message });
    }
  }
  for (const c of chats) delete c.has_new;

  return { dnd: isDnd(nowMs, settings.dnd), chats, skipped, attention_marked: attentionMarked };
}

/** 检查一行：返回 {skip, marked} 或 {chat}。 */
async function inspect(ctx, row, nowMs) {
  let info;
  try {
    info = await ctx.im.getChatInfo(row.chat_id);
  } catch {
    info = null;
  }
  if (!info?.chat_mode) {
    if (row.attention) return { skip: 'not_member' };
    await ctx.table.updateRow(row.record_id, planUpdate(row, { attention: true, reason: NOT_MEMBER_REASON }));
    return { skip: 'not_member', marked: true };
  }
  if (info.chat_mode !== 'group' || info.group_message_type === 'thread') return { skip: 'thread_mode' };

  if (!row.title && info.name) {
    await ctx.table.updateRow(row.record_id, { title: info.name });
    row.title = info.name;
  }

  const latest = await latestMessage(ctx.run, row.chat_id, nowMs - ctx.settings.scan_days * DAY);
  const hasNew = Boolean(latest && (row.cursor_at === null || latest.create_time > row.cursor_at));
  let earliestAt = null;
  if (!hasNew) {
    // 没有新消息时，只有"目标为空、可能该问 owner"的群还要继续看
    if (row.goal) return { skip: 'no_new_messages' };
    earliestAt = (await earliestMessage(ctx.run, row.chat_id))?.create_time ?? null;
    if (!earliestAt || nowMs - earliestAt < ctx.settings.goal_ask_days * DAY) return { skip: 'no_new_messages' };
  } else if (!row.goal) {
    earliestAt = (await earliestMessage(ctx.run, row.chat_id))?.create_time ?? null;
  }

  return {
    chat: {
      chat_id: row.chat_id,
      name: info.name ?? row.chat_name,
      record_id: row.record_id,
      title: row.title,
      goal: row.goal ?? '',
      progress: row.progress ?? '',
      attention: row.attention,
      cursor_at: row.cursor_at,
      last_msg_at: latest?.create_time ?? null,
      board_task: boardTaskOf(info.description),
      has_new: hasNew,
      _earliestAt: earliestAt,
      _members: await loadMembers(ctx, row.chat_id),
    },
  };
}
