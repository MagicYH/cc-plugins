import { accept } from '../review.js';

/** accept <候选record_id>... [--as <oid>] */
export async function run(ctx, positionals, flags) {
  return { results: await accept(ctx, positionals, { as: flags.as }) };
}
