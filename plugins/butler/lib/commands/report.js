// report list：列出还没告诉我的事。report done：通知发出后标记。这两个没有配置时也能运行。
// report push：办事群把我直接派的任务的结果直接发到我的单聊。

import { ButlerError, ErrorCode } from '../errors.js';
import { checkFlags, requirePositional } from '../args.js';
import { listReport, markReported, pushReport } from '../report.js';

const KINDS = ['new', 'closed', 'ask', 'joined', 'errors'];

export async function run(ctx, positionals, flags) {
  switch (positionals[0]) {
    case 'list':
      checkFlags(flags, []);
      return listReport(ctx);
    case 'done':
      checkFlags(flags, KINDS);
      return markReported(ctx, Object.fromEntries(
        KINDS.map((kind) => [kind, (flags[kind] ?? '').split(',').map((s) => s.trim()).filter(Boolean)]),
      ));
    case 'push':
      checkFlags(flags, []);
      return pushReport(ctx, requirePositional(positionals, 1, '编号'));
    default:
      throw new ButlerError(ErrorCode.INVALID_ARGS, '用法：report list | done | push');
  }
}
