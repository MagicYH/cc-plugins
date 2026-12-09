import { intFlag } from '../args.js';
import { OntologyError, ErrorCode } from '../errors.js';
import { checkStale, rebuildVerified } from '../check.js';
import { backfillKeys } from '../backfill.js';

/** check [--stale] [--type <类型>] [--link <关系>] [--limit 100] | check --rebuild-verified | check --backfill-keys [--type <类型>] [--dry-run] */
export async function run(ctx, _positionals, flags) {
  if (flags['backfill-keys']) {
    if (flags.stale || flags.link || flags['rebuild-verified']) throw new OntologyError(ErrorCode.INVALID_ARGS, '--backfill-keys 只能和 --type、--dry-run 一起用');
    return backfillKeys(ctx, { type: flags.type, dryRun: !!flags['dry-run'] });
  }
  if (flags['rebuild-verified']) {
    if (flags.stale || flags.type || flags.link) throw new OntologyError(ErrorCode.INVALID_ARGS, '--rebuild-verified 不能和 --stale、--type、--link 一起用');
    return rebuildVerified(ctx);
  }
  return checkStale(ctx, { type: flags.type, link: flags.link, limit: intFlag(flags, 'limit', 100) });
}
