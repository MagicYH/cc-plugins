// todo add：创建待办的独立脚本。写入多维表格「待办」表，按 todo_id 去重，已存在的跳过。
//   单条：todo add --chat-id oc_x --message-id om_x --title 标题 [--detail] [--due YYYY-MM-DD]
//                  [--evidence 原文] [--proposer 提出人] [--confidence 0~1] [--chat-name 群名]
//   批量：todo add --json '[{chat_id, message_id, title, detail, due, evidence, proposer, confidence, chat_name}, ...]'
//         （支持 --json @file），按 200 条一批串行写入。

import { InboxError, ErrorCode } from '../errors.js';
import { jsonFlag } from '../args.js';
import { validateTodo, todoId, todoValues } from '../todo.js';
import { createChatNameResolver } from '../chat.js';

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
  }];
}

export async function run(ctx, positionals, flags) {
  if (positionals[0] !== 'add') throw new InboxError(ErrorCode.INVALID_ARGS, '用法：todo add --chat-id --message-id --title …，或 todo add --json <数组>');
  const todos = inputsFrom(flags).map(validateTodo);
  const table = ctx.tables.todos;
  const resolveName = createChatNameResolver({ run: ctx.run, chats: ctx.tables.chats });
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
