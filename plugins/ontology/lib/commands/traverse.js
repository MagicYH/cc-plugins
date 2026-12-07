import { requirePositional, requireFlag, intFlag } from '../args.js';
import { traverse } from '../traverse.js';

/** traverse <oid> --path <步.步...> [--limit 50] */
export async function run(ctx, positionals, flags) {
  const oid = requirePositional(positionals, 0, 'oid');
  return traverse(ctx.store, ctx.schema, oid, requireFlag(flags, 'path'), intFlag(flags, 'limit', 50));
}
