// mine add | list | update | reopen：我的待办。

import { ButlerError, ErrorCode } from '../errors.js';
import { checkFlags, jsonFlag, requireFlag, requirePositional, textFlag } from '../args.js';
import { addMine, listMine, reopenMine, updateMine } from '../mine.js';

const actions = {
  async add(ctx, _positionals, flags) {
    checkFlags(flags, ['json']);
    return addMine(ctx, jsonFlag(flags));
  },
  async list(ctx, _positionals, flags) {
    checkFlags(flags, ['open', 'chat-id']);
    return { items: await listMine(ctx, { open: Boolean(flags.open), chatId: flags['chat-id'] }) };
  },
  async update(ctx, positionals, flags) {
    checkFlags(flags, ['status', 'decision', 'result', 'reason', 'evidence-message', 'by-me']);
    return updateMine(ctx, requirePositional(positionals, 1, '编号'), {
      status: requireFlag(flags, 'status'),
      decision: textFlag(flags, 'decision'),
      result: textFlag(flags, 'result'),
      reason: textFlag(flags, 'reason'),
      evidence: flags['evidence-message'],
      byMe: Boolean(flags['by-me']),
    });
  },
  async reopen(ctx, positionals, flags) {
    checkFlags(flags, ['reason']);
    requireFlag(flags, 'reason');
    return reopenMine(ctx, requirePositional(positionals, 1, '编号'), textFlag(flags, 'reason'));
  },
};

export async function run(ctx, positionals, flags) {
  const action = Object.hasOwn(actions, positionals[0]) ? actions[positionals[0]] : null;
  if (!action) throw new ButlerError(ErrorCode.INVALID_ARGS, `用法：mine ${Object.keys(actions).join(' | ')}`);
  return action(ctx, positionals, flags);
}
