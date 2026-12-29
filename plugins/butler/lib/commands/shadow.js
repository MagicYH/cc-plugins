// shadow list | update：影子群。

import { ButlerError, ErrorCode } from '../errors.js';
import { checkFlags, requirePositional, textFlag } from '../args.js';
import { listShadows, updateShadow } from '../shadow.js';

export async function run(ctx, positionals, flags) {
  switch (positionals[0]) {
    case 'list':
      checkFlags(flags, []);
      return { shadows: await listShadows(ctx) };
    case 'update':
      checkFlags(flags, ['purpose', 'code-dir']);
      return updateShadow(ctx, requirePositional(positionals, 1, '影子群ID'), { purpose: textFlag(flags, 'purpose'), codeDir: flags['code-dir'] });
    default:
      throw new ButlerError(ErrorCode.INVALID_ARGS, '用法：shadow list | update');
  }
}
