// push --chat <chat_id> --todo-id <id> --bot <app_id|open_id> --text <正文> [--send]
// 以当前应用的机器人身份，在 Bot 群里 @ 一个等待指示的 Bot，推进一条执行方为 Bot 的待办。
//
// 默认只预演：输出将发送的内容和规则判定，不发送、不写表。带 --send 才发送，并回写待办的
// 推进状态 / 推进对象 / 推进时间 / 推进备注；被规则拦下时写「已跳过」和原因（已推进过的不改）。
// 规则（全部在这里强制，见 lib/push.js）：待办执行方为 Bot、状态待处理、没推进过；Bot 群；巡检机器人在群里；
// 目标是本群的其他 Bot；不在免打扰时段；群里最后一条消息不是巡检推进；距上次推进超过静默期；当天未达上限；历史读得全。
// 群已拉黑时直接报 chat_ignored，不读群、不发送、不写表。

import { requireFlag } from '../args.js';
import { InboxError, ErrorCode } from '../errors.js';
import {
  checkTodo, checkGroup, checkTiming, fetchPushHistory, historySince, findTarget,
  normalizePushText, composePushText, readTodoRow, PUSH_STATUS,
} from '../push.js';
import { CELL } from '../table.js';
import { selfBot, loadMembers } from './members.js';
import { assertNotIgnored } from '../ignore.js';

/** 依次检查：待办 → 群和目标 → 时段和历史。前一步不通过就不再读后面需要的数据。 */
async function decide(ctx, { chatId, botId, todo }) {
  const t = checkTodo(todo);
  if (!t.allowed) return { decision: t };
  const self = await selfBot(ctx);
  const members = await loadMembers(ctx, chatId, self);
  const g = checkGroup(members, botId);
  if (!g.allowed) return { decision: g, members };
  const now = ctx.now();
  const history = await fetchPushHistory(ctx.run, chatId, { sinceMs: historySince(now, ctx.settings), selfAppId: members.self_bot.app_id });
  return { decision: checkTiming(now, ctx.settings, history), members, history };
}

const targetLabel = (target, botId) => (target ? `${target.name ?? ''}（${target.app_id ?? target.open_id}）` : botId);

export async function run(ctx, positionals, flags) {
  const chatId = requireFlag(flags, 'chat');
  const todoIdValue = requireFlag(flags, 'todo-id');
  const botId = requireFlag(flags, 'bot');
  const body = normalizePushText(requireFlag(flags, 'text'));
  const send = flags.send === 'true';

  const [row] = await ctx.tables.todos.findBy('todo_id', todoIdValue);
  if (!row) throw new InboxError(ErrorCode.NOT_FOUND, `待办表里没有 todo_id=${todoIdValue}`);
  const todo = readTodoRow(row);
  if (todo.chat_id && todo.chat_id !== chatId) {
    throw new InboxError(ErrorCode.INVALID_ARGS, `这条待办来自 ${todo.chat_id}，不是 --chat ${chatId}`);
  }
  await assertNotIgnored(ctx.tables.chats, chatId);

  const { decision, members, history } = await decide(ctx, { chatId, botId, todo });
  const target = members ? findTarget(members, botId) : null;
  const text = target ? composePushText(target, body) : null;
  const result = {
    chat_id: chatId,
    todo_id: todoIdValue,
    title: todo.title,
    target: target ? { app_id: target.app_id, open_id: target.open_id, name: target.name } : null,
    allowed: decision.allowed,
    ...(decision.allowed ? {} : { code: decision.code, reason: decision.reason }),
    text,
    ...(history ? { recent_pushes: history.pushes.length } : {}),
  };
  if (!send) return { ...result, result: 'dry_run', sent: false };

  if (!decision.allowed) {
    if (decision.code !== 'already_pushed') {
      await ctx.tables.todos.update(todo.record_id, {
        push_status: CELL.writeSelect(PUSH_STATUS.SKIPPED),
        push_target: targetLabel(target, botId),
        push_note: `${decision.code}：${decision.reason}`,
      });
    }
    return { ...result, result: 'skipped', sent: false };
  }

  const sent = await ctx.botRun([
    'im', '+messages-send', '--chat-id', chatId, '--text', text, '--idempotency-key', todoIdValue.slice(0, 50),
  ]);
  const messageId = sent?.message_id ?? null;
  await ctx.tables.todos.update(todo.record_id, {
    push_status: CELL.writeSelect(PUSH_STATUS.PUSHED),
    push_target: targetLabel(target, botId),
    pushed_at: CELL.writeDate(ctx.now()),
    push_note: messageId ? `message_id=${messageId}` : '已发送',
  });
  return { ...result, result: 'pushed', sent: true, message_id: messageId };
}
