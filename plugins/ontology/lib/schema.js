// ontology.json 的校验、派生的表模板，以及关系「步」（正向 / 反向）的解析。
//
// 对象表的字段 key 带前缀，三类互不冲突：
// - sys.<key>：系统字段（名称、oid、别名、记录状态……），见 config/system-tables.json 的 object_fields
// - prop.<key>：schema 里定义的属性
// - link.<步名>：关联列。正向列在 from 表上，key 为关系名（link.owns）；跨表关系的反向列由飞书在 to 表上
//   自动生成，key 为反向名（link.ownedBy）。同表关系（calls）飞书不生成反向列（P0 实测），只有正向列，
//   反向（calledBy）由 CLI 在正向列上用 intersects 筛选。

import { OntologyError, ErrorCode } from './errors.js';
import { validateKeySpec } from './key.js';
import { validateFreshness } from './freshness.js';

const PROP_TYPES = ['text', 'number', 'select', 'datetime', 'user', 'checkbox'];
const KEY = /^[A-Za-z][A-Za-z0-9_]*$/;
const PREFIX = /^[a-z]{2,8}$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';

/**
 * 校验 schema，所有问题一次报出。
 * @param {object} schema ontology.json 的内容
 * @param {object} system config/system-tables.json 的内容（用于检查列名、表名冲突）
 */
export function validateSchema(schema, system) {
  const problems = [];
  if (!isObject(schema)) throw new OntologyError(ErrorCode.INVALID_SCHEMA, 'schema 需要 JSON 对象');
  const types = schema.types;
  const links = schema.links ?? {};
  if (!isObject(types) || !Object.keys(types).length) problems.push('types 不能为空');
  if (!isObject(links)) problems.push('links 需要对象');
  if (problems.length) throw new OntologyError(ErrorCode.INVALID_SCHEMA, problems.join('；'));

  const tableNames = new Set(Object.values(system.tables).map((t) => t.name));
  const prefixes = new Set();
  const columns = {};
  for (const [key, t] of Object.entries(types)) {
    if (!KEY.test(key)) problems.push(`类型 key「${key}」只能用字母、数字、下划线，且以字母开头`);
    if (!isObject(t)) {
      problems.push(`类型 ${key} 需要对象`);
      continue;
    }
    if (!nonEmpty(t.name)) problems.push(`类型 ${key} 缺少 name`);
    else if (tableNames.has(t.name)) problems.push(`类型 ${key} 的表名「${t.name}」重复`);
    else tableNames.add(t.name);
    if (!PREFIX.test(t.prefix ?? '')) problems.push(`类型 ${key} 的 prefix 需要 2～8 个小写字母`);
    else if (prefixes.has(t.prefix)) problems.push(`prefix「${t.prefix}」重复`);
    else prefixes.add(t.prefix);
    columns[key] = Object.values(system.object_fields).map((f) => f.name);
    for (const [pk, p] of Object.entries(t.properties ?? {})) {
      if (!KEY.test(pk)) problems.push(`${key}.${pk}：属性 key 只能用字母、数字、下划线，且以字母开头`);
      if (!nonEmpty(p?.name)) problems.push(`${key}.${pk} 缺少 name`);
      if (!PROP_TYPES.includes(p?.type)) problems.push(`${key}.${pk} 的 type 只能是 ${PROP_TYPES.join(' / ')}`);
      if (p?.type === 'select' && !(Array.isArray(p.options) && p.options.length)) problems.push(`${key}.${pk} 是单选，需要 options`);
      if (nonEmpty(p?.name)) columns[key].push(p.name);
    }
  }

  const steps = new Set();
  for (const [lk, l] of Object.entries(links)) {
    if (!isObject(l)) {
      problems.push(`关系 ${lk} 需要对象`);
      continue;
    }
    for (const [label, step] of [['关系', lk], ['反向名', l.inverse]]) {
      if (!KEY.test(step ?? '')) problems.push(`关系 ${lk} 的${label}「${step ?? ''}」只能用字母、数字、下划线，且以字母开头`);
      else if (steps.has(step)) problems.push(`关系名或反向名「${step}」重复`);
      else steps.add(step);
    }
    if (!types?.[l.from]) problems.push(`关系 ${lk} 的 from「${l.from}」不是已定义的类型`);
    if (!types?.[l.to]) problems.push(`关系 ${lk} 的 to「${l.to}」不是已定义的类型`);
    if (!nonEmpty(l.name)) problems.push(`关系 ${lk} 缺少 name`);
    if (!nonEmpty(l.inverse_name)) problems.push(`关系 ${lk} 缺少 inverse_name`);
    if (columns[l.from] && nonEmpty(l.name)) columns[l.from].push(l.name);
    if (l.from !== l.to && columns[l.to] && nonEmpty(l.inverse_name)) columns[l.to].push(l.inverse_name);
  }

  for (const [key, t] of Object.entries(types)) {
    if (isObject(t) && t.key !== undefined) problems.push(...validateKeySpec(schema, key, t.key));
  }

  problems.push(...validateFreshness(schema));

  for (const [key, names] of Object.entries(columns)) {
    const seen = new Set();
    for (const n of names) {
      if (seen.has(n)) problems.push(`表「${types[key].name}」里列名「${n}」重复（系统列、属性、关系列不能同名）`);
      seen.add(n);
    }
  }
  if (problems.length) throw new OntologyError(ErrorCode.INVALID_SCHEMA, problems.join('；'));
  return schema;
}

/** 属性定义 → lark-cli 字段定义：单选选项允许写成字符串。 */
export function toFieldDef(p) {
  const def = { name: p.name, type: p.type };
  if (p.type === 'select') {
    def.multiple = p.multiple ?? false;
    def.options = p.options.map((o) => (typeof o === 'string' ? { name: o } : o));
  }
  if (p.type === 'user') def.multiple = p.multiple ?? false;
  if (p.style) def.style = p.style;
  return def;
}

/**
 * 由 schema 派生每张表的模板。
 * objects[类型] = {name, plain: {key: 字段定义}, links: [{key, linkKey, def, to}], reverse: [{key, linkKey, name, from}], keys}
 * plain 的第一个字段是主字段「名称」；links 是本表上要建的正向关联列；reverse 是飞书自动生成的反向列；
 * keys 是配置里应有的全部字段 key。
 */
export function buildTemplates(schema, system) {
  const objects = {};
  for (const [type, t] of Object.entries(schema.types)) {
    const plain = {};
    for (const [k, def] of Object.entries(system.object_fields)) plain[`sys.${k}`] = def;
    for (const [k, p] of Object.entries(t.properties ?? {})) plain[`prop.${k}`] = toFieldDef(p);
    objects[type] = { name: t.name, plain, links: [], reverse: [] };
  }
  for (const [linkKey, l] of Object.entries(schema.links ?? {})) {
    const bidirectional = l.from !== l.to;
    objects[l.from].links.push({
      key: `link.${linkKey}`,
      linkKey,
      to: l.to,
      def: { name: l.name, type: 'link', bidirectional, ...(bidirectional ? { bidirectional_link_field_name: l.inverse_name } : {}) },
    });
    if (bidirectional) objects[l.to].reverse.push({ key: `link.${l.inverse}`, linkKey, name: l.inverse_name, from: l.from });
  }
  for (const o of Object.values(objects)) {
    o.keys = [...Object.keys(o.plain), ...o.links.map((x) => x.key), ...o.reverse.map((x) => x.key)];
  }
  return { objects, system: system.tables };
}

/**
 * 某类型上可走的全部「步」。
 * - forward：沿关系正向走，读本表的 link.<关系名> 列。
 * - inverse：沿关系反向走。跨表时读本表的反向列 link.<反向名>；同表时 column 为 null，
 *   改为在目标表（就是本表）的正向列 via 上筛选 intersects。
 * @returns {{step: string, linkKey: string, direction: 'forward'|'inverse', target: string, column: string|null, via?: string}[]}
 */
export function stepsOf(schema, type) {
  const out = [];
  for (const [linkKey, l] of Object.entries(schema.links ?? {})) {
    if (l.from === type) out.push({ step: linkKey, linkKey, direction: 'forward', target: l.to, column: `link.${linkKey}` });
    if (l.to === type) {
      const same = l.from === l.to;
      out.push({
        step: l.inverse, linkKey, direction: 'inverse', target: l.from,
        column: same ? null : `link.${l.inverse}`,
        ...(same ? { via: `link.${linkKey}` } : {}),
      });
    }
  }
  return out;
}

export function resolveStep(schema, type, step) {
  const all = stepsOf(schema, type);
  const found = all.find((s) => s.step === step);
  if (!found) {
    throw new OntologyError(ErrorCode.INVALID_ARGS, `类型 ${type} 上没有关系「${step}」，可走：${all.map((s) => s.step).join('、') || '无'}`);
  }
  return found;
}

export function requireType(schema, type) {
  if (!schema.types[type]) {
    throw new OntologyError(ErrorCode.INVALID_ARGS, `未知类型 ${type}，可用：${Object.keys(schema.types).join('、')}`);
  }
  return schema.types[type];
}
