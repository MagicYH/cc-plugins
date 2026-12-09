// todo add：创建待办的独立脚本。写入多维表格「待办」表，按 todo_id 去重，已存在的跳过。
//   单条：todo add --chat-id oc_x --message-id om_x --title 标题 [--detail] [--due YYYY-MM-DD]
//                  [--evidence 原文] [--proposer 提出人] [--confidence 0~1] [--chat-name 群名]
//                  [--executor 人|Bot] [--executor-reason 判定理由] --owner-basis @我请求|点名请求|我的承诺|等我决策
//   批量：todo add --json '[{chat_id, message_id, title, detail, due, evidence, proposer, confidence, chat_name,
//                            executor, executor_reason, owner_basis}, ...]'
//         （支持 --json @file），按 200 条一批串行写入。
//   owner_basis（归属依据）必填：只记下一步动作人是我的事，缺失或取值不对报 invalid_args，整批不写入。
//   列出待推进：todo list --pushable [--chat-id oc_x]
//         执行方为 Bot、状态待处理、没推进过的待办（含上次被规则跳过的），按创建时间正序；不含已拉黑群的待办。
//   群已拉黑时 todo add 报 chat_ignored，整批不写入。

import { InboxError, ErrorCode } from '../errors.js';
import { jsonFlag } from '../args.js';
import { validateTodo, todoId, todoValues } from '../todo.js';
import { createChatNameResolver } from '../chat.js';
import { checkTodo, readTodoRow } from '../push.js';
import { CELL } from '../table.js';
import { profilesByChat } from '../scan.js';
import { isIgnoredRow, ignoredError } from '../ignore.js';

function inputsFrom(flags) {
  if (flags.json !== undefined) {
    const parsed = jsonFlag(flags);
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  return [{
    chat_id: flags['chat-id'],
    message_id: flags['message-id'],
    title: flags.title,
    detail: flags.detail,
    due: flags.due,
    evidence: flags.evidence,
    proposer: flags.proposer,
    confidence: flags.confidence,
    chat_name: flags['chat-name'],
    executor: flags.executor,
    executor_reason: flags['executor-reason'],
    owner_basis: flags['owner-basis'],
  }];
}

async function listPushable(ctx, flags) {
  if (flags.pushable !== 'true') throw new InboxError(ErrorCode.INVALID_ARGS, '用法：todo list --pushable [--chat-id oc_x]');
  const rows = await ctx.tables.todos.list();
  const ignored = new Set([...profilesByChat(await ctx.tables.chats.list())].filter(([, p]) => !p.follow).map(([id]) => id));
  const todos = rows
    .map((row) => ({ ...readTodoRow(row), created_at: CELL.readDate(row.cells.created_at) }))
    .filter((t) => checkTodo(t).allowed && !ignored.has(t.chat_id) && (!flags['chat-id'] || t.chat_id === flags['chat-id']))
    .sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
  return { count: todos.length, todos };
}

export async function run(ctx, positionals, flags) {
  if (positionals[0] === 'list') return listPushable(ctx, flags);
  if (positionals[0] !== 'add') throw new InboxError(ErrorCode.INVALID_ARGS, '用法：todo add --chat-id --message-id --title …，todo add --json <数组>，或 todo list --pushable');
  const todos = inputsFrom(flags).map(validateTodo);
  const table = ctx.tables.todos;
  const resolveName = createChatNameResolver({ run: ctx.run, chats: ctx.tables.chats });
  const ignored = [];
  for (const chatId of new Set(todos.map((t) => t.chat_id))) {
    if (isIgnoredRow(await resolveName.profileRow(chatId))) ignored.push(chatId);
  }
  if (ignored.length) throw ignoredError(ignored);
  const now = ctx.now();

  const seen = new Set();
  const toCreate = [];
  const skipped = [];
  for (const todo of todos) {
    const id = todoId(todo);
    if (seen.has(id) || (await table.findBy('todo_id', id)).length) {
      skipped.push({ todo_id: id, title: todo.title, reason: 'duplicate' });
      continue;
    }
    seen.add(id);
    const chatName = await resolveName(todo.chat_id, todo.chat_name);
    toCreate.push({ id, title: todo.title, chat_name: chatName, values: todoValues(todo, { chatName, now }) });
  }
  const recordIds = toCreate.length ? await table.batchCreate(toCreate.map((t) => t.values)) : [];
  return {
    created: toCreate.length,
    skipped,
    todos: toCreate.map((t, i) => ({ todo_id: t.id, title: t.title, chat_name: t.chat_name, record_id: recordIds[i] ?? null })),
  };
}
