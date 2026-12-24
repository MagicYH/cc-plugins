// todo add | list | show | update：管家待办。

import { ButlerError, ErrorCode } from '../errors.js';
import { checkFlags, jsonFlag, requirePositional, textFlag } from '../args.js';
import { addTodos, listTodos, showTodo, updateTodo } from '../todo.js';

const actions = {
  async add(ctx, _positionals, flags) {
    checkFlags(flags, ['json']);
    return { items: await addTodos(ctx, jsonFlag(flags)) };
  },
  async list(ctx, _positionals, flags) {
    checkFlags(flags, ['open', 'due', 'chat-id', 'source']);
    return { todos: await listTodos(ctx, { open: Boolean(flags.open), due: Boolean(flags.due), chatId: flags['chat-id'], source: flags.source }) };
  },
  async show(ctx, positionals, flags) {
    checkFlags(flags, []);
    return showTodo(ctx, requirePositional(positionals, 1, '编号'));
  },
  async update(ctx, positionals, flags) {
    checkFlags(flags, ['status', 'progress', 'review-at', 'result', 'evidence-message', 'by-me', 'reason']);
    return updateTodo(ctx, requirePositional(positionals, 1, '编号'), {
      status: flags.status,
      progress: textFlag(flags, 'progress'),
      reviewAt: flags['review-at'],
      result: textFlag(flags, 'result'),
      evidence: flags['evidence-message'],
      byMe: Boolean(flags['by-me']),
      reason: textFlag(flags, 'reason'),
    });
  },
};

export async function run(ctx, positionals, flags) {
  const action = Object.hasOwn(actions, positionals[0]) ? actions[positionals[0]] : null;
  if (!action) throw new ButlerError(ErrorCode.INVALID_ARGS, `用法：todo ${Object.keys(actions).join(' | ')}`);
  return action(ctx, positionals, flags);
}
