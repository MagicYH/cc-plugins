import { reject } from '../review.js';

/** reject <候选record_id>... */
export async function run(ctx, positionals) {
  return { results: await reject(ctx, positionals) };
}
