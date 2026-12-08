import { requirePositional, requireFlag } from '../args.js';
import { merge } from '../merge.js';

/** merge <被合并的 oid> --into <保留的 oid> */
export async function run(ctx, positionals, flags) {
  return merge(ctx, requirePositional(positionals, 0, 'oid'), requireFlag(flags, 'into'));
}
