import { stepsOf } from '../schema.js';
import { adopt, rejectProposals } from '../adopt.js';
import { OntologyError, ErrorCode } from '../errors.js';

/**
 * schema：输出 schema 和每个类型上可走的步，供 Claude 提取和查询前读取。
 * schema adopt <提案record_id>... [--dry-run] / schema reject <提案record_id>...：采纳或拒绝 schema 提案。
 */
export async function run(ctx, positionals, flags) {
  const [sub, ...ids] = positionals;
  if (sub === 'adopt') return adopt(ctx, ids, { dryRun: Boolean(flags['dry-run']) });
  if (sub === 'reject') return rejectProposals(ctx, ids);
  if (sub) throw new OntologyError(ErrorCode.INVALID_ARGS, `未知子命令 schema ${sub}，可用：adopt、reject`);
  const steps = Object.fromEntries(Object.keys(ctx.schema.types).map((t) => [
    t, stepsOf(ctx.schema, t).map((s) => ({ step: s.step, direction: s.direction, target: s.target })),
  ]));
  return { schema_path: ctx.schemaPath, schema: ctx.schema, steps };
}
