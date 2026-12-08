import { listPending } from '../review.js';

/** review [--run <run_id>]：列出待确认的候选。 */
export async function run(ctx, _positionals, flags) {
  const candidates = await listPending(ctx.store, flags.run);
  return { total: candidates.length, candidates };
}
