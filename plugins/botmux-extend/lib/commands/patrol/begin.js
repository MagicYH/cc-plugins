// muxboard patrol begin —— 核对身份，选出本轮要处理的群。见设计第 3.3 节、附录 D。

import { assertAssistant } from '../../patrol/identity.js';
import { planUpdate } from '../../patrol/table.js';
import { latestMessage, earliestMessage } from '../../patrol/messages.js';
import { isDnd, shouldAskGoal, boardTaskOf, limitChats } from '../../patrol/rules.js';
import { isNotMemberError } from '../../patrol/im.js';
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

  // 有新消息的群在截断之后才读推进统计，避免为不处理的群多翻聊天记录
  const chats = [];
  for (const chat of selected) {
    try {
      const { _members, _earliestAt, _history, has_new, ...rest } = chat;
      const history = _history ?? await loadHistory(ctx, chat.chat_id, _members);
      const ask_goal = _history ? true : shouldAskGoal({ goal: chat.goal, earliestAt: _earliestAt, history, settings, nowMs });
      chats.push({
        ...rest,
        bots: _members.bots.map((b) => ({ app_id: b.app_id, name: b.name })),
        // reliable 为假：聊天记录没读完，次数和回应情况可能不准，这个群本轮不要推进或提醒
        push: { today_count: history.today_count, awaiting_reply: history.awaiting_reply, reliable: history.complete },
        ask_goal,
      });
    } catch (err) {
      skipped.push({ chat_id: chat.chat_id, reason: 'error', message: err.message });
    }
  }

  return { dnd: isDnd(nowMs, settings.dnd), chats, skipped, attention_marked: attentionMarked };
}

/** 检查一行：返回 {skip, marked} 或 {chat}。 */
async function inspect(ctx, row, nowMs) {
  const { settings } = ctx;
  let info;
  try {
    info = await ctx.im.getChatInfo(row.chat_id);
  } catch (err) {
    // 只有已知的"群不存在/不在群"错误才勾选需人工关注；其他错误交给外层记为 error，不写表
    if (!isNotMemberError(err)) throw err;
    info = null;
  }
  // 助理不在群里或群已解散时，接口可能只返回少量字段，读不到群模式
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

  const latest = await latestMessage(ctx.run, row.chat_id, nowMs - settings.scan_days * DAY);
  const hasNew = Boolean(latest && (row.cursor_at === null || latest.create_time > row.cursor_at));
  let earliestAt = null;
  let history = null;
  let members;
  if (!hasNew) {
    // 没有新消息时，只有"目标为空、该问 owner"的群还要处理；在截断名额之前就判断是否已问过
    if (row.goal) return { skip: 'no_new_messages' };
    earliestAt = (await earliestMessage(ctx.run, row.chat_id))?.create_time ?? null;
    if (!earliestAt || nowMs - earliestAt < settings.goal_ask_days * DAY) return { skip: 'no_new_messages' };
    members = await loadMembers(ctx, row.chat_id);
    history = await loadHistory(ctx, row.chat_id, members);
    if (!shouldAskGoal({ goal: row.goal, earliestAt, history, settings, nowMs })) return { skip: 'no_new_messages' };
  } else {
    if (!row.goal) earliestAt = (await earliestMessage(ctx.run, row.chat_id))?.create_time ?? null;
    members = await loadMembers(ctx, row.chat_id);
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
      _members: members,
      _history: history,
    },
  };
}
