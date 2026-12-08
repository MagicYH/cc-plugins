import { intFlag, readJsonInput } from '../args.js';
import { OntologyError, ErrorCode } from '../errors.js';
import { listGaps, proposeGaps, resolveGaps } from '../questions.js';

/**
 * gaps [--since 30d] [--min 1]：汇总待处理的缺口。
 * gaps propose --json '[...]'：缺类型或关系的组转 schema 提案。
 * gaps resolve <记录record_id>... --status 已补充|已忽略：标记缺口已处理。
 */
export async function run(ctx, positionals, flags) {
  const [sub, ...ids] = positionals;
  if (sub === 'propose') return { results: await proposeGaps(ctx, readJsonInput(flags, '提案列表')) };
  if (sub === 'resolve') return { results: await resolveGaps(ctx, ids, flags.status) };
  if (sub) throw new OntologyError(ErrorCode.INVALID_ARGS, `未知子命令 gaps ${sub}，可用：propose、resolve`);
  return listGaps(ctx, { since: flags.since, min: intFlag(flags, 'min', 1) });
}
