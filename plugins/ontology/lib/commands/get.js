import { requirePositional } from '../args.js';
import { createTable } from '../table.js';
import { readRow } from '../objects.js';
import { OntologyError, ErrorCode } from '../errors.js';
import { requireType } from '../schema.js';
import { keySpecOf, normalizeKey, splitTypedKey } from '../key.js';

/** --key <类型>:<标识> → 对象；标识按该类型的规则归一化后精确查找。 */
async function byKey(ctx, typed) {
  const parsed = splitTypedKey(typed);
  if (!parsed) throw new OntologyError(ErrorCode.INVALID_ARGS, `--key 格式为 <类型>:<标识>，例如 Resource:mysql:payment_db，收到：${typed}`);
  requireType(ctx.schema, parsed.type);
  const spec = keySpecOf(ctx.schema, parsed.type);
  if (!spec) throw new OntologyError(ErrorCode.INVALID_ARGS, `类型 ${parsed.type} 没有声明唯一标识（key），用 oid 或 search 查找`);
  const key = normalizeKey(spec, parsed.raw);
  const hit = key ? await ctx.store.findByKey(parsed.type, key) : null;
  if (!hit) throw new OntologyError(ErrorCode.NOT_FOUND, `找不到 ${parsed.type} 标识为 ${key ?? parsed.raw} 的对象`);
  return hit;
}

/** get <oid> [--provenance] | get --key <类型>:<标识> [--provenance] */
export async function run(ctx, positionals, flags) {
  const { type, row, object, merged_from } = flags.key !== undefined
    ? await byKey(ctx, flags.key)
    : await ctx.store.findByOid(requirePositional(positionals, 0, 'oid'));
  const { record_id: _recordId, link_verified: _cache, verified_at: _verified, ...rest } = object;
  const out = { ...rest, ...ctx.store.objectFreshness(object), type_name: ctx.schema.types[type].name, links: await ctx.store.linksOf(type, row) };
  if (merged_from.length) out.merged_from = merged_from;
  if (flags.provenance) {
    const def = ctx.templates.system.provenance.fields;
    const table = createTable(ctx.run, ctx.config.base_token, ctx.config.system.provenance);
    out.provenance = (await table.findBy('oid', object.oid)).map((r) => readRow(def, r));
  }
  return out;
}
