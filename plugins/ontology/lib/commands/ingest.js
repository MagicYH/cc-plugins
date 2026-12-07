import { readJsonInput } from '../args.js';
import { planIngest, executePlan, summarize, runIdOf } from '../ingest.js';
import { DEFAULT_THRESHOLD } from '../config.js';

/** ingest --file <提取结果.json> [--dry-run] */
export async function run(ctx, _positionals, flags) {
  const input = readJsonInput(flags, '提取结果');
  const threshold = ctx.config.auto_accept_threshold ?? DEFAULT_THRESHOLD;
  const plan = await planIngest(ctx, input, { runId: runIdOf(input), threshold });
  return flags['dry-run'] ? summarize(plan, true) : executePlan(ctx, plan);
}
