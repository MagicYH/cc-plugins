// 时效性（设计 12.2）：过期天数、过期判定、关系核实缓存。纯函数。
//
// - 对象的核实时间存在对象表的「最后核实时间」（sys.verified_at）。
// - 关系挂不了属性，核实记录的权威来源是溯源表；为了查询时不扫溯源表，起点对象（关系 from 端）上的
//   「关系核实」（sys.link_verified）存一份 JSON 缓存：{"<关系key>": {"<to 端 oid>": "<ISO 时间>"}}，
//   可由 `check --rebuild-verified` 从溯源表重建。缓存里没有的关系按「未核实」处理。
// - 过期天数在 ontology.json 的 freshness 里按类型和关系声明，没写的用 default_days（缺省 180）。

export const DEFAULT_TTL_DAYS = 180;
const DAY = 24 * 60 * 60 * 1000;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const days = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** 溯源里算作「这条关系被确认过」的操作。 */
export const LINK_CONFIRM_OPS = ['加关系', '再确认', '采纳候选', '人工确认', '替换'];

/** 校验 freshness 声明，返回问题列表。 */
export function validateFreshness(schema) {
  const f = schema.freshness;
  if (f === undefined) return [];
  if (!isObj(f)) return ['freshness 需要对象'];
  const problems = [];
  if (f.default_days !== undefined && !days(f.default_days)) problems.push('freshness.default_days 需要非负数字');
  for (const [group, defs, label] of [['types', schema.types ?? {}, '类型'], ['links', schema.links ?? {}, '关系']]) {
    if (f[group] === undefined) continue;
    if (!isObj(f[group])) {
      problems.push(`freshness.${group} 需要对象`);
      continue;
    }
    for (const [k, v] of Object.entries(f[group])) {
      if (!defs[k]) problems.push(`freshness.${group}.${k}：不是已定义的${label}`);
      else if (!days(v)) problems.push(`freshness.${group}.${k} 需要非负数字`);
    }
  }
  return problems;
}

/** 某类型（kind 'types'）或关系（kind 'links'）的过期天数。 */
export function ttlDays(schema, kind, key) {
  const f = isObj(schema.freshness) ? schema.freshness : {};
  return f[kind]?.[key] ?? f.default_days ?? DEFAULT_TTL_DAYS;
}

/**
 * 过期判定：未核实返回 {unverified: true}；超过过期天数返回 {age_days, ttl_days}；没过期返回 null。
 * @param {string|null} verifiedAt ISO 时间
 * @param {number} now 毫秒
 */
export function staleness(verifiedAt, ttl, now) {
  const ms = verifiedAt ? Date.parse(verifiedAt) : NaN;
  if (Number.isNaN(ms)) return { unverified: true };
  const age = now - ms;
  return age > ttl * DAY ? { age_days: Math.floor(age / DAY), ttl_days: ttl } : null;
}

/** verified_at 加上过期标注；没过期时不带 stale。 */
export function annotate(verifiedAt, ttl, now) {
  const stale = staleness(verifiedAt, ttl, now);
  return { verified_at: verifiedAt ?? null, ...(stale ? { stale } : {}) };
}

/** 「关系核实」单元格 → 缓存对象；不是合法 JSON 时当作空缓存。 */
export function parseLinkCache(text) {
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    return isObj(v) ? v : {};
  } catch {
    return {};
  }
}

/** 缓存 → 单元格文本：去掉空的关系项，同样的内容总是同样的文本。 */
export function formatLinkCache(cache) {
  return JSON.stringify(Object.fromEntries(Object.entries(cache ?? {}).filter(([, v]) => isObj(v) && Object.keys(v).length)));
}

/**
 * 一条关系的核实时间。forward 步时缓存在本端（from），inverse 步时缓存在目标端（目标是 from）。
 * @param {{direction: string, linkKey: string}} step
 * @param {{oid: string, link_verified: object}} self 走这一步的起点对象
 * @param {{oid: string, link_verified: object}} other 这一步到达的对象
 */
export function linkVerifiedAt(step, self, other) {
  const [from, to] = step.direction === 'forward' ? [self, other] : [other, self];
  return from.link_verified?.[step.linkKey]?.[to.oid] ?? null;
}
