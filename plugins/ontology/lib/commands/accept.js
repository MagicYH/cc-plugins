import { accept } from '../review.js';

/** accept <候选record_id>... [--as <oid>] [--open-id <ou_...>] */
export async function run(ctx, positionals, flags) {
  return { results: await accept(ctx, positionals, { as: flags.as, openId: flags['open-id'] }) };
}
