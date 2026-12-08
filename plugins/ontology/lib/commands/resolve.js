import { OntologyError, ErrorCode } from '../errors.js';
import { requireType } from '../schema.js';
import { readJsonInput } from '../args.js';
import { keySpecOf, computeKey } from '../key.js';

/**
 * resolve --json '[{"type":"PSM","name":"payment.core","aliases":[],"properties":{}}]'
 * 先按唯一标识精确查找，命中时只返回这一个（score 1，match_by "key"），不再打分；
 * 算不出标识或没命中时，返回同类型里最多 5 个相似对象和匹配分，各自带上标识。
 * 人员的标识是 open_id：只有给了 properties.feishu_user 才能精确查找，人名换 open_id 在 ingest 里做。
 */
export async function run(ctx, _positionals, flags) {
  const entities = readJsonInput(flags, '实体数组');
  if (!Array.isArray(entities) || !entities.length) throw new OntologyError(ErrorCode.INVALID_ARGS, '需要非空的实体数组：[{type, name, aliases?, properties?}]');
  entities.forEach((e, i) => {
    if (typeof e?.name !== 'string' || !e.name.trim()) throw new OntologyError(ErrorCode.INVALID_ARGS, `第 ${i + 1} 个实体缺少 name`);
    requireType(ctx.schema, e.type);
  });
  const out = [];
  for (const e of entities) {
    const aliases = Array.isArray(e.aliases) ? e.aliases.filter((a) => typeof a === 'string') : [];
    const spec = keySpecOf(ctx.schema, e.type);
    const key = spec ? computeKey(spec, { name: e.name, properties: e.properties ?? {} }).key : null;
    const input = { type: e.type, name: e.name, aliases, ...(spec ? { key } : {}) };
    const hit = key ? await ctx.store.findByKey(e.type, key) : null;
    if (hit) {
      const { object } = hit;
      out.push({ input, candidates: [{ oid: object.oid, name: object.name, aliases: object.aliases, key: object.key, score: 1, exact: true, match_by: 'key' }] });
      continue;
    }
    const found = await ctx.store.similar(e.type, { name: e.name, aliases });
    out.push({
      input,
      candidates: found.map(({ record, score, exact }) => ({ oid: record.oid, name: record.name, aliases: record.aliases, ...(spec ? { key: record.key } : {}), score: Number(score.toFixed(3)), exact })),
    });
  }
  return out;
}
