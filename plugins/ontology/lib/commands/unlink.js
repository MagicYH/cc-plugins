import { readJsonInput } from '../args.js';
import { unlink } from '../changes.js';

/** unlink --json '[{"link": ..., "from": ..., "to": ...}]'：用户明确要求解除的关系，直接执行。 */
export async function run(ctx, _positionals, flags) {
  return { results: await unlink(ctx, readJsonInput(flags, '要解除的关系')) };
}
