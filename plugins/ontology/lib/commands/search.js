import { requireFlag, intFlag } from '../args.js';
import { OntologyError, ErrorCode } from '../errors.js';
import { requireType } from '../schema.js';
import { fragments, normalize, rankCandidates } from '../resolve.js';

/** --where 支持的属性类型和对应的服务端条件。 */
const WHERE = {
  text: (key, v) => [key, '==', v],
  number: (key, v) => [key, '==', Number(v)],
  select: (key, v) => [key, 'intersects', [v]],
};

/** 解析 --where a=1,b=2 → [{key, prop, def, value}]。 */
export function parseWhere(raw, schema, type) {
  if (!raw) return [];
  const props = schema.types[type].properties ?? {};
  return raw.split(',').map((pair) => {
    const eq = pair.indexOf('=');
    const prop = eq > 0 ? pair.slice(0, eq).trim() : '';
    const value = eq > 0 ? pair.slice(eq + 1).trim() : '';
    const def = props[prop];
    if (!def || value === '') {
      throw new OntologyError(ErrorCode.INVALID_ARGS, `--where 格式为 属性key=值，${type} 的属性：${Object.keys(props).join('、')}，收到：${pair}`);
    }
    if (!WHERE[def.type]) {
      throw new OntologyError(ErrorCode.INVALID_ARGS, `--where 只支持文本、数字、单选属性，${prop} 是 ${def.type}`);
    }
    if (def.type === 'number' && !Number.isFinite(Number(value))) {
      throw new OntologyError(ErrorCode.INVALID_ARGS, `${prop} 是数字，收到：${value}`);
    }
    return { key: `prop.${prop}`, prop, def, value };
  });
}

function matches(obj, conds) {
  return conds.every(({ prop, def, value }) => {
    const v = obj.properties[prop];
    if (def.type === 'number') return v === Number(value);
    if (Array.isArray(v)) return v.includes(value);
    return v === value;
  });
}

/** search --type <类型> [--q 关键词] [--where 属性key=值,...] [--limit 20] */
export async function run(ctx, _positionals, flags) {
  const type = requireFlag(flags, 'type');
  requireType(ctx.schema, type);
  const limit = intFlag(flags, 'limit', 20);
  const q = flags.q?.trim() || null;
  const where = parseWhere(flags.where, ctx.schema, type);

  // 服务端只能一层 and / or：有 --q 时按名称和别名的片段 or 粗筛，--where 在本地再筛；没有 --q 时 --where 下推。
  const frags = q ? fragments(q) : [];
  let filter = null;
  if (frags.length) {
    filter = { logic: 'or', conditions: frags.flatMap((f) => [['sys.name', 'intersects', f], ['sys.aliases', 'intersects', f]]) };
  } else if (!q && where.length) {
    filter = { logic: 'and', conditions: where.map((w) => WHERE[w.def.type](w.key, w.value)) };
  }
  const rows = await ctx.store.table(type).list(filter);
  let objects = rows.map((r) => ctx.store.toObject(type, r)).filter((o) => ctx.store.active(o) && matches(o, where));
  // 切不出片段（关键词太短）时是全表读取，本地按子串过滤
  if (q && !frags.length) {
    const nq = normalize(q);
    objects = objects.filter((o) => [o.name, ...o.aliases].some((n) => normalize(n).includes(nq)));
  }
  const summary = (o) => ({ oid: o.oid, name: o.name, aliases: o.aliases, properties: o.properties, ...ctx.store.objectFreshness(o) });
  const results = q
    ? rankCandidates({ name: q }, objects, { min: 0, top: limit }).map((c) => ({ ...summary(c.record), score: Number(c.score.toFixed(3)) }))
    : objects.slice(0, limit).map(summary);
  return { type, total: objects.length, truncated: objects.length > results.length, objects: results };
}
