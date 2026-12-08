// 对象表的读取：原始行 → 对象视图，按 oid 或唯一标识查对象（跟随「合并到」），批量取关系两端的名称，按名称查相似对象；
// 以及四张系统表（候选、schema 提案、溯源、问题记录）的读写入口。

import { OntologyError, ErrorCode } from './errors.js';
import { createTable, CELL } from './table.js';
import { typeOfOid } from './oid.js';
import { stepsOf } from './schema.js';
import { fragments, rankCandidates } from './resolve.js';
import { parseLinkCache, linkVerifiedAt, annotate, ttlDays } from './freshness.js';

export const MERGED = '已合并';
export const ACTIVE = '有效';

/** 按字段定义把原始单元格转成可读值；时间转成 ISO 字符串。 */
export function readValue(def, raw) {
  switch (def.type) {
    case 'number':
      return CELL.readNumber(raw);
    case 'select':
      return CELL.readSelect(raw, def.multiple);
    case 'datetime':
    case 'created_at':
    case 'updated_at': {
      const ms = CELL.readDate(raw);
      return ms === null ? null : new Date(ms).toISOString();
    }
    case 'user': {
      const users = CELL.readUser(raw);
      return def.multiple ? users : users[0] ?? null;
    }
    case 'checkbox':
      return CELL.readCheckbox(raw);
    default:
      return CELL.readText(raw);
  }
}

/** 按模板把一行转成 {字段key: 可读值}。 */
export function readRow(fieldDefs, row) {
  return Object.fromEntries(Object.entries(fieldDefs).map(([k, def]) => [k, readValue(def, row.cells[k])]));
}

/**
 * @param {{run: Function, config: import('./config.js').OntologyConfig, schema: object, templates: object}} ctx
 */
export function createStore({ run, config, schema, templates, now = Date.now }) {
  const cache = new Map();
  const table = (type) => {
    if (!cache.has(type)) cache.set(type, createTable(run, config.base_token, config.types[type]));
    return cache.get(type);
  };
  /** 系统表：candidates / proposals / provenance / questions。 */
  const system = (key) => {
    if (!cache.has(`system.${key}`)) cache.set(`system.${key}`, createTable(run, config.base_token, config.system[key]));
    return cache.get(`system.${key}`);
  };
  /** 系统表的原始行 → {record_id, 字段key: 可读值}。 */
  const readSystem = (key, row) => ({ record_id: row.record_id, ...readRow(templates.system[key].fields, row) });

  /** 原始行 → 对象视图。 */
  function toObject(type, row) {
    const plain = templates.objects[type].plain;
    const v = readRow(plain, row);
    const properties = {};
    for (const key of Object.keys(schema.types[type].properties ?? {})) properties[key] = v[`prop.${key}`];
    return {
      oid: v['sys.oid'],
      key: v['sys.key'] || null,
      type,
      name: v['sys.name'],
      aliases: (v['sys.aliases'] ?? '').split('\n').map((s) => s.trim()).filter(Boolean),
      state: v['sys.state'],
      merged_into: v['sys.merged_into'] || null,
      confidence: v['sys.confidence'],
      source_count: v['sys.source_count'],
      verified_at: v['sys.verified_at'],
      link_verified: parseLinkCache(v['sys.link_verified']),
      created_at: v['sys.created_at'],
      updated_at: v['sys.updated_at'],
      properties,
      record_id: row.record_id,
    };
  }

  const active = (obj) => obj.state !== MERGED;

  /**
   * 按 oid 找对象；已合并的沿「合并到」跟随，最多 5 跳。
   * @returns {Promise<{type: string, row: object, object: object, merged_from: string[]}>}
   */
  async function findByOid(oid) {
    const mergedFrom = [];
    let current = oid;
    for (let hop = 0; hop <= 5; hop++) {
      const type = typeOfOid(schema, current);
      const [row] = await table(type).findBy('sys.oid', current);
      if (!row) throw new OntologyError(ErrorCode.NOT_FOUND, mergedFrom.length ? `${mergedFrom.at(-1)} 合并到的 ${current} 不存在` : `找不到对象 ${current}`);
      const object = toObject(type, row);
      if (active(object) || !object.merged_into) return { type, row, object, merged_from: mergedFrom };
      mergedFrom.push(current);
      current = object.merged_into;
    }
    throw new OntologyError(ErrorCode.INTERNAL, `${oid} 的「合并到」链超过 5 跳，可能成环：${mergedFrom.join(' → ')}`);
  }

  /**
   * 按唯一标识找对象（设计 12.1），有多条时优先取有效的；已合并的沿「合并到」跟随。找不到返回 null。
   * @returns {Promise<{type: string, row: object, object: object, merged_from: string[]}|null>}
   */
  async function findByKey(type, key) {
    const objects = (await table(type).findBy('sys.key', key)).map((r) => toObject(type, r));
    const hit = objects.find(active) ?? objects[0];
    return hit ? findByOid(hit.oid) : null;
  }

  /**
   * 一步的目标行。column 有值时读关联列再按 ID 取；同表反向（column 为 null）时在正向列 via 上筛 intersects。
   * @returns {Promise<{rows: object[], edges: Map<string, Set<string>>}>} edges：目标 record_id → 来源 record_id 集合
   */
  async function stepRows(step, fromRows) {
    const target = table(step.target);
    const edges = new Map();
    const addEdge = (to, from) => {
      if (!edges.has(to)) edges.set(to, new Set());
      edges.get(to).add(from);
    };
    let rows;
    if (step.column) {
      for (const r of fromRows) for (const id of CELL.readLink(r.cells[step.column])) addEdge(id, r.record_id);
      rows = edges.size ? await target.getMany([...edges.keys()]) : [];
    } else {
      const fromIds = new Set(fromRows.map((r) => r.record_id));
      rows = [];
      for (let i = 0; i < fromRows.length; i += 100) {
        const part = fromRows.slice(i, i + 100).map((r) => ({ id: r.record_id }));
        for (const r of await target.list({ logic: 'and', conditions: [[step.via, 'intersects', part]] })) {
          const hits = CELL.readLink(r.cells[step.via]).filter((id) => fromIds.has(id));
          if (!hits.length) continue;
          if (!edges.has(r.record_id)) rows.push(r);
          hits.forEach((h) => addEdge(r.record_id, h));
        }
      }
    }
    return { rows, edges };
  }

  /** 对象的核实时间和过期标注（设计 12.2）。 */
  const objectFreshness = (obj) => annotate(obj.verified_at, ttlDays(schema, 'types', obj.type), now());

  /** 一条关系（从 self 走 step 到 other）的核实时间和过期标注。 */
  const linkFreshness = (step, self, other) => annotate(linkVerifiedAt(step, self, other), ttlDays(schema, 'links', step.linkKey), now());

  /** 对象的全部关系：{步名: [{oid, name, verified_at, stale?}]}，跳过已合并的目标。 */
  async function linksOf(type, row) {
    const self = toObject(type, row);
    const out = {};
    for (const step of stepsOf(schema, type)) {
      const { rows } = await stepRows(step, [row]);
      out[step.step] = rows.map((r) => toObject(step.target, r)).filter(active)
        .map((o) => ({ oid: o.oid, name: o.name, ...linkFreshness(step, self, o) }));
    }
    return out;
  }

  /**
   * 同类型里和 query 相似的有效对象（5.1）：服务端按名称和别名的片段 intersects 粗筛，切不出片段时全表读取，
   * 再在本地打分。
   * @param {{name: string, aliases?: string[]}} query
   * @returns {Promise<{record: object, score: number, exact: boolean}[]>} record 是对象视图
   */
  async function similar(type, query, { min = 0.6, top = 5 } = {}) {
    const frags = [...new Set([query.name, ...(query.aliases ?? [])].flatMap(fragments))];
    const filter = frags.length
      ? { logic: 'or', conditions: frags.flatMap((f) => [['sys.name', 'intersects', f], ['sys.aliases', 'intersects', f]]) }
      : null;
    const objects = (await table(type).list(filter)).map((r) => toObject(type, r)).filter(active);
    return rankCandidates(query, objects, { min, top });
  }

  return { table, system, readSystem, toObject, active, findByOid, findByKey, stepRows, linksOf, similar, objectFreshness, linkFreshness, now };
}
