// 对象表的读取：原始行 → 对象视图，按 oid 查对象（跟随「合并到」），批量取关系两端的名称。

import { OntologyError, ErrorCode } from './errors.js';
import { createTable, CELL } from './table.js';
import { typeOfOid } from './oid.js';
import { stepsOf } from './schema.js';

export const MERGED = '已合并';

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
export function createStore({ run, config, schema, templates }) {
  const cache = new Map();
  const table = (type) => {
    if (!cache.has(type)) cache.set(type, createTable(run, config.base_token, config.types[type]));
    return cache.get(type);
  };

  /** 原始行 → 对象视图。 */
  function toObject(type, row) {
    const plain = templates.objects[type].plain;
    const v = readRow(plain, row);
    const properties = {};
    for (const key of Object.keys(schema.types[type].properties ?? {})) properties[key] = v[`prop.${key}`];
    return {
      oid: v['sys.oid'],
      type,
      name: v['sys.name'],
      aliases: (v['sys.aliases'] ?? '').split('\n').map((s) => s.trim()).filter(Boolean),
      state: v['sys.state'],
      merged_into: v['sys.merged_into'] || null,
      confidence: v['sys.confidence'],
      source_count: v['sys.source_count'],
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

  /** 对象的全部关系：{步名: [{oid, name}]}，跳过已合并的目标。 */
  async function linksOf(type, row) {
    const out = {};
    for (const step of stepsOf(schema, type)) {
      const { rows } = await stepRows(step, [row]);
      out[step.step] = rows.map((r) => toObject(step.target, r)).filter(active).map((o) => ({ oid: o.oid, name: o.name }));
    }
    return out;
  }

  return { table, toObject, active, findByOid, stepRows, linksOf };
}
