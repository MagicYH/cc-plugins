import { OntologyError, ErrorCode } from '../errors.js';
import { requireType } from '../schema.js';
import { readJsonInput } from '../args.js';

/** resolve --json '[{"type":"PSM","name":"payment.core","aliases":[]}]'：每个实体最多 5 个候选和匹配分。 */
export async function run(ctx, _positionals, flags) {
  const entities = readJsonInput(flags, '实体数组');
  if (!Array.isArray(entities) || !entities.length) throw new OntologyError(ErrorCode.INVALID_ARGS, '需要非空的实体数组：[{type, name, aliases?}]');
  entities.forEach((e, i) => {
    if (typeof e?.name !== 'string' || !e.name.trim()) throw new OntologyError(ErrorCode.INVALID_ARGS, `第 ${i + 1} 个实体缺少 name`);
    requireType(ctx.schema, e.type);
  });
  const out = [];
  for (const e of entities) {
    const aliases = Array.isArray(e.aliases) ? e.aliases.filter((a) => typeof a === 'string') : [];
    const found = await ctx.store.similar(e.type, { name: e.name, aliases });
    out.push({
      input: { type: e.type, name: e.name, aliases },
      candidates: found.map(({ record, score, exact }) => ({ oid: record.oid, name: record.name, aliases: record.aliases, score: Number(score.toFixed(3)), exact })),
    });
  }
  return out;
}
