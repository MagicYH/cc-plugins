// report list：列出还没告诉我的事。report done：通知发出后标记。没有配置时也能运行。

import { ButlerError, ErrorCode } from '../errors.js';
import { checkFlags } from '../args.js';
import { listReport, markReported } from '../report.js';

const KINDS = ['new', 'closed', 'ask', 'errors'];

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
    default:
      throw new ButlerError(ErrorCode.INVALID_ARGS, '用法：report list | done');
  }
}
