import { intFlag } from '../args.js';
import { OntologyError, ErrorCode } from '../errors.js';
import { checkStale, rebuildVerified } from '../check.js';

/** check [--stale] [--type <类型>] [--link <关系>] [--limit 100] | check --rebuild-verified */
export async function run(ctx, _positionals, flags) {
  if (flags['rebuild-verified']) {
    if (flags.stale || flags.type || flags.link) throw new OntologyError(ErrorCode.INVALID_ARGS, '--rebuild-verified 不能和 --stale、--type、--link 一起用');
    return rebuildVerified(ctx);
  }
  return checkStale(ctx, { type: flags.type, link: flags.link, limit: intFlag(flags, 'limit', 100) });
}
