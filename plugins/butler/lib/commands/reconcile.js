// reconcile：修复两张待办表不一致。

import { checkFlags } from '../args.js';
import { reconcile } from '../reconcile.js';

export async function run(ctx, _positionals, flags) {
  checkFlags(flags, []);
  return reconcile(ctx);
}
