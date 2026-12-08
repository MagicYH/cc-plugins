// 唯一标识（设计 12.1）：按 ontology.json 里每个类型的 `key` 声明算出归一化的标识。纯函数。
//
// 声明形式：
// - {"from": "name" | <属性key>, "normalize": "lower" | "url", "fallback": "name", "id_prefix": "id:"}
// - {"template": "{属性key}:{属性key}", "fallback": "name", "normalize": "lower"}：缺属性时按 fallback 从名称解析，
//   名称按模板里的分隔符拆开，例如 "mysql:payment_db" → {kind: "mysql", identifier: "payment_db"}
// - {"from": <人员属性>, "resolve": "feishu_user_search"}：标识是 open_id，人名由 ingest 调飞书用户搜索换成 open_id
// - {"none": true, "dedupe": {"similar_on": "name", "min": 0.8, "same_link": <关系>}}：没有天然标识（待办）
// 没有声明 key 的类型退回一期的「名称 + 别名」查重。
//
// 归一化：lower 是 NFKC、去首尾空白、转小写，保留 `.` `:` 等符号（和 resolve.js 查重用的 normalize 不同）；
// url 去掉 query、fragment 和末尾 `/`；不是 http(s) 链接时，只由字母、数字、`-`、`_` 组成的值视为 ID，记 id_prefix + ID。

const NORMALIZERS = ['lower', 'url'];
const ID = /^[A-Za-z0-9_-]+$/;
const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;

const str = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).normalize('NFKC').trim() : '');
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 类型的 key 声明；没有声明或 none 时返回 null。 */
export function keySpecOf(schema, type) {
  const spec = schema.types[type]?.key;
  return isObject(spec) && !spec.none ? spec : null;
}

/** 待办这类「没有天然标识、按相似度查重」的声明；没有时返回 null。 */
export function dedupeSpecOf(schema, type) {
  const spec = schema.types[type]?.key;
  return isObject(spec) && spec.none && isObject(spec.dedupe) ? spec.dedupe : null;
}

/** 人员这类「标识要靠飞书用户搜索」的声明。 */
export const needsUserSearch = (spec) => spec?.resolve === 'feishu_user_search';

/** 校验一个类型的 key 声明，返回问题列表。 */
export function validateKeySpec(schema, type, spec) {
  const at = `类型 ${type} 的 key`;
  if (!isObject(spec)) return [`${at} 需要对象`];
  const props = schema.types[type].properties ?? {};
  const problems = [];
  if (spec.none) {
    const d = spec.dedupe;
    if (d === undefined) return problems;
    if (!isObject(d)) return [`${at}.dedupe 需要对象`];
    if (d.similar_on !== undefined && d.similar_on !== 'name') problems.push(`${at}.dedupe.similar_on 只支持 name`);
    if (d.min !== undefined && !(typeof d.min === 'number' && d.min > 0 && d.min <= 1)) problems.push(`${at}.dedupe.min 需要 (0, 1] 的数字`);
    const link = schema.links?.[d.same_link];
    if (d.same_link !== undefined && !(link && link.from === type)) problems.push(`${at}.dedupe.same_link「${d.same_link}」需要是从 ${type} 出发的关系`);
    return problems;
  }
  if ((spec.from === undefined) === (spec.template === undefined)) problems.push(`${at} 需要 from 或 template 二选一`);
  if (spec.from !== undefined && spec.from !== 'name' && !props[spec.from]) problems.push(`${at}.from「${spec.from}」需要是 name 或 ${type} 的属性`);
  if (spec.template !== undefined) {
    const names = typeof spec.template === 'string' ? [...spec.template.matchAll(PLACEHOLDER)].map((m) => m[1]) : [];
    if (!names.length) problems.push(`${at}.template 需要包含 {属性key}`);
    for (const n of names) if (!props[n]) problems.push(`${at}.template 里的「${n}」不是 ${type} 的属性`);
  }
  if (spec.normalize !== undefined && !NORMALIZERS.includes(spec.normalize)) problems.push(`${at}.normalize 只能是 ${NORMALIZERS.join(' / ')}`);
  if (spec.fallback !== undefined && spec.fallback !== 'name') problems.push(`${at}.fallback 只支持 name`);
  if (spec.id_prefix !== undefined && typeof spec.id_prefix !== 'string') problems.push(`${at}.id_prefix 需要字符串`);
  if (spec.resolve !== undefined) {
    if (spec.resolve !== 'feishu_user_search') problems.push(`${at}.resolve 只支持 feishu_user_search`);
    else if (props[spec.from]?.type !== 'user' || props[spec.from]?.multiple) problems.push(`${at}.resolve 需要 from 指向单人的人员属性`);
  }
  return problems;
}

/** 按声明归一化一个原始值；算不出时返回 null。 */
export function normalizeKey(spec, value) {
  const s = str(value);
  if (!s) return null;
  if (spec.normalize === 'lower') return s.toLowerCase();
  if (spec.normalize === 'url') {
    if (/^https?:\/\//i.test(s)) {
      try {
        const u = new URL(s);
        return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
      } catch {
        return null;
      }
    }
    const prefix = spec.id_prefix ?? '';
    if (prefix && s.startsWith(prefix) && ID.test(s.slice(prefix.length))) return s;
    return ID.test(s) ? `${prefix}${s}` : null;
  }
  return s;
}

/** 按模板从名称拆出各个属性，例如 "{kind}:{identifier}" + "mysql:payment_db"；拆不开时返回 null。 */
export function parseTemplate(template, name) {
  const keys = [];
  const pattern = template.replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === '{' || c === '}' ? c : `\\${c}`))
    .replace(PLACEHOLDER, (_, k) => {
      keys.push(k);
      return '(.+?)';
    });
  const m = new RegExp(`^${pattern}$`, 's').exec(str(name));
  if (!m) return null;
  const out = Object.fromEntries(keys.map((k, i) => [k, m[i + 1].trim()]));
  return Object.values(out).every(Boolean) ? out : null;
}

/** 属性值 → 用于拼标识的字符串（单选取选项名，人员取 open_id）。 */
function plainOf(v) {
  if (Array.isArray(v)) return plainOf(v[0]);
  if (isObject(v)) return v.id ?? v.name ?? '';
  return str(v);
}

/**
 * 算一个对象的唯一标识。
 * @param {object} spec keySpecOf 的结果
 * @param {{name: string, properties?: object}} item 提取项或对象视图
 * @returns {{key: string|null, parsed?: object}} parsed：按模板从名称拆出的属性（供 ingest 补空属性）
 */
export function computeKey(spec, item) {
  const props = item.properties ?? {};
  if (spec.template) {
    let values = {};
    let parsed;
    const names = [...spec.template.matchAll(PLACEHOLDER)].map((m) => m[1]);
    for (const n of names) values[n] = plainOf(props[n]);
    if (names.some((n) => !values[n]) && spec.fallback === 'name') {
      parsed = parseTemplate(spec.template, item.name);
      if (parsed) values = { ...parsed, ...Object.fromEntries(names.filter((n) => values[n]).map((n) => [n, values[n]])) };
    }
    if (names.some((n) => !values[n])) return { key: null };
    const raw = spec.template.replace(PLACEHOLDER, (_, k) => values[k]);
    return { key: normalizeKey(spec, raw), ...(parsed ? { parsed } : {}) };
  }
  const raw = spec.from === 'name' ? item.name : plainOf(props[spec.from]);
  const key = normalizeKey(spec, raw);
  if (key || spec.fallback !== 'name' || spec.from === 'name') return { key };
  return { key: normalizeKey(spec, item.name) };
}

/**
 * `get --key` 的参数 "<类型>:<标识>" → {type, key}。类型名里没有冒号，标识里可以有。
 * 返回 null 表示格式不对。
 */
export function splitTypedKey(input) {
  const s = String(input ?? '');
  const i = s.indexOf(':');
  return i > 0 && i < s.length - 1 ? { type: s.slice(0, i), raw: s.slice(i + 1) } : null;
}
