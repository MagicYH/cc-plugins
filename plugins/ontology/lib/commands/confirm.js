import { readJsonInput } from '../args.js';
import { confirm } from '../changes.js';

/** confirm --json '[{"oid": ...}, {"link": "owns", "from": ..., "to": ...}]'：用户确认事实仍然成立。 */
export async function run(ctx, _positionals, flags) {
  return { results: await confirm(ctx, readJsonInput(flags, '要确认的事实')) };
}
