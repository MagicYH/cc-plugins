// 变更的执行（设计 12.2）：解除关系、替换、改状态，以及人工确认。
//
// - accept 采纳「变更」候选时调用 applyChange；`ontology unlink`、`ontology confirm` 是用户明确要求时的直接入口。
// - 关联单元格是整列覆盖：读出当前列表、去掉或加上目标后整列写回；跨表双向关联的反向列由飞书自动同步，
//   同表关系（calls）只有正向列。
// - 「关系核实」缓存在 from 端，和关联列同一次写回：解除时删掉这条，新加或确认时记当前时间。
// - 溯源：解除关系记「解除关系」，替换记「解除关系」+「替换」，改状态记「改状态」，确认记「人工确认」；
//   写入方式「人工采纳」。同一 run_id 下按摘要去重，中途失败后重跑不会重复记。

import { OntologyError, ErrorCode } from './errors.js';
import { CELL } from './table.js';
import { resolveStep } from './schema.js';
import { coerceProperty, isEmptyValue, sameValue } from './values.js';
import { MANUAL } from './ingest.js';
import { formatLinkCache } from './freshness.js';

const clone = (cache) => Object.fromEntries(Object.entries(cache ?? {}).map(([k, v]) => [k, { ...v }]));

/** 关系名可以写反向名：返回正向的 {key, def, swapped}；不认识时报错。 */
export function forwardLink(schema, name) {
  if (schema.links?.[name]) return { key: name, def: schema.links[name], swapped: false };
  const inv = Object.entries(schema.links ?? {}).find(([, d]) => d.inverse === name);
  if (inv) return { key: inv[0], def: inv[1], swapped: true };
  throw new OntologyError(ErrorCode.INVALID_ARGS, `关系「${name}」不在 schema 里，可用：${Object.keys(schema.links ?? {}).join('、')}（也可用反向名）`);
}

/**
 * 一批写入：按记录累积关联列、属性和缓存的改动，最后按表批量写回，再写溯源。
 * @param {{store: object, now: Function}} ctx
 */
export function createWriter(ctx, { runId, source = '手工', excerpt } = {}) {
  const { store } = ctx;
  const nowMs = ctx.now?.() ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const rows = new Map(); // record_id → {type, oid, row, values, links: {col: string[]}, cache, cacheDirty}
  const prov = [];

  /** found：store.findByOid 的结果。 */
  const touch = (found) => {
    const rec = found.row.record_id;
    if (!rows.has(rec)) rows.set(rec, { type: found.type, oid: found.object.oid, row: found.row, values: {}, links: {}, cache: clone(found.object.link_verified), cacheDirty: false });
    return rows.get(rec);
  };
  const linkList = (r, col) => (r.links[col] ??= CELL.readLink(r.row.cells[col]));

  return {
    nowMs,
    touch,
    linkList,
    /** from 端的关联列里有没有 to 端。 */
    has: (from, key, to) => linkList(touch(from), `link.${key}`).includes(to.row.record_id),
    addLink(from, key, to) {
      const r = touch(from);
      const list = linkList(r, `link.${key}`);
      if (!list.includes(to.row.record_id)) list.push(to.row.record_id);
      (r.cache[key] ??= {})[to.object.oid] = nowIso;
      r.cacheDirty = true;
    },
    removeLink(from, key, to) {
      const r = touch(from);
      const col = `link.${key}`;
      r.links[col] = linkList(r, col).filter((id) => id !== to.row.record_id);
      if (r.cache[key]) delete r.cache[key][to.object.oid];
      r.cacheDirty = true;
    },
    confirmLink(from, key, to) {
      const r = touch(from);
      (r.cache[key] ??= {})[to.object.oid] = nowIso;
      r.cacheDirty = true;
    },
    set(found, values) {
      Object.assign(touch(found).values, values);
    },
    prov(op, oid, field, value, summary) {
      prov.push({ summary, oid, op: [op], field, value: value === undefined ? undefined : String(value), source_kind: [source], excerpt: excerpt ?? undefined, confidence: 1, mode: [MANUAL], run_id: runId });
    },
    async flush() {
      const byType = {};
      for (const [rec, r] of rows) {
        const values = { ...r.values };
        for (const [col, ids] of Object.entries(r.links)) values[col] = CELL.writeLink(ids);
        if (r.cacheDirty) values['sys.link_verified'] = formatLinkCache(r.cache);
        if (Object.keys(values).length) (byType[r.type] ??= {})[rec] = values;
      }
      for (const [type, updates] of Object.entries(byType)) await store.table(type).batchUpdate(updates);
      const prev = new Set((await store.system('provenance').findBy('run_id', runId)).map((r) => store.readSystem('provenance', r).summary));
      const fresh = prov.filter((p, i) => !prev.has(p.summary) && prov.findIndex((q) => q.summary === p.summary) === i)
        .map((p) => Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)));
      if (fresh.length) await store.system('provenance').batchCreate(fresh);
      return fresh.length;
    },
  };
}

/** 按 oid 取对象（跟随合并）；不存在时报 not_found 并说明是哪一端。 */
async function find(store, end, label) {
  try {
    return await store.findByOid(end.oid ?? end);
  } catch (e) {
    if (e.code === ErrorCode.NOT_FOUND) throw new OntologyError(ErrorCode.NOT_FOUND, `${label}「${end.name ?? end.oid ?? end}」还没落地或不存在，先采纳它的对象候选`);
    throw e;
  }
}

/** keep 端当前关联着的全部对象（replace 省略 old 时用）。 */
async function currentEnds(ctx, keep, key, def, keepSide) {
  const step = resolveStep(ctx.schema, keep.type, keepSide === 'from' ? key : def.inverse);
  const { rows } = await ctx.store.stepRows(step, [keep.row]);
  return rows.map((row) => ({ type: step.target, row, object: ctx.store.toObject(step.target, row) }));
}

/**
 * 执行一条变更（候选内容 {kind: 'change', op, ...}），把改动记进 writer。
 * @returns {Promise<object>} 执行结果说明
 */
export async function planChange(ctx, w, content) {
  const { schema, store } = ctx;
  if (content.op === 'set_status') {
    const found = await find(store, content, '对象');
    const def = schema.types[found.type].properties?.[content.property];
    if (!def) throw new OntologyError(ErrorCode.INVALID_ARGS, `${found.type} 没有属性「${content.property}」`);
    const c = coerceProperty(def, content.value);
    if (!c.ok) throw new OntologyError(ErrorCode.INVALID_ARGS, `${found.type}.${content.property}：${c.message}`);
    const cur = found.object.properties[content.property];
    if (!isEmptyValue(cur) && sameValue(def, cur, c.display)) return { op: 'set_status', oid: found.object.oid, unchanged: true };
    w.set(found, { [`prop.${content.property}`]: c.write, 'sys.verified_at': w.nowMs });
    w.prov('改状态', found.object.oid, content.property, c.display, `${found.object.oid}.${content.property} = ${c.display}`);
    return { op: 'set_status', oid: found.object.oid, property: content.property, value: c.display };
  }
  const { key, def } = forwardLink(schema, content.link);
  if (content.op === 'unlink') {
    const from = await find(store, content.from, 'from 端');
    const to = await find(store, content.to, 'to 端');
    if (!w.has(from, key, to)) return { op: 'unlink', link: key, from: from.object.oid, to: to.object.oid, unchanged: true };
    w.removeLink(from, key, to);
    w.prov('解除关系', from.object.oid, key, to.object.oid, `${from.object.oid}.${key} -= ${to.object.oid}`);
    return { op: 'unlink', link: key, from: from.object.oid, to: to.object.oid };
  }
  if (content.op === 'replace') {
    const side = content.keep.side;
    const keep = await find(store, content.keep, '固定端');
    const next = await find(store, content.new, '新的一端');
    const olds = content.old ? [await find(store, content.old, '旧的一端')] : await currentEnds(ctx, keep, key, def, side);
    const pair = (other) => (side === 'from' ? [keep, other] : [other, keep]);
    const removed = [];
    for (const old of olds) {
      if (old.object.oid === next.object.oid) continue;
      const [f, t] = pair(old);
      if (!w.has(f, key, t)) continue;
      w.removeLink(f, key, t);
      w.prov('解除关系', f.object.oid, key, t.object.oid, `${f.object.oid}.${key} -= ${t.object.oid}`);
      removed.push(old.object.oid);
    }
    const [f, t] = pair(next);
    w.addLink(f, key, t);
    w.prov('替换', f.object.oid, key, t.object.oid, `${f.object.oid}.${key} 替换为 ${t.object.oid}`);
    return { op: 'replace', link: key, keep: keep.object.oid, removed, added: next.object.oid };
  }
  throw new OntologyError(ErrorCode.INVALID_ARGS, `不认识的变更操作 ${content.op}`);
}

/** 把用户给的 {link, from, to} 换成正向的 {key, from, to} 并取出两端。 */
async function linkEnds(ctx, item) {
  const { key, def, swapped } = forwardLink(ctx.schema, item.link);
  const [fromOid, toOid] = swapped ? [item.to, item.from] : [item.from, item.to];
  const from = await find(ctx.store, fromOid, 'from 端');
  const to = await find(ctx.store, toOid, 'to 端');
  if (from.type !== def.from || to.type !== def.to) {
    throw new OntologyError(ErrorCode.INVALID_ARGS, `关系 ${key} 是 ${def.from} → ${def.to}，收到 ${from.type} → ${to.type}`);
  }
  return { key, from, to };
}

const readItems = (items, label) => {
  if (!Array.isArray(items) || !items.length) throw new OntologyError(ErrorCode.INVALID_ARGS, `需要非空数组：${label}`);
  return items;
};

/**
 * 用户确认事实仍然成立：对象刷新最后核实时间，关系刷新核实缓存；都记「人工确认」溯源。
 * @param {({oid: string}|{link: string, from: string, to: string})[]} items
 */
export async function confirm(ctx, items) {
  readItems(items, '[{"oid": ...}] 或 [{"link": ..., "from": ..., "to": ...}]');
  const w = createWriter(ctx, { runId: `cfm_${new Date(ctx.now?.() ?? Date.now()).toISOString()}` });
  const results = [];
  for (const item of items) {
    try {
      if (item?.oid) {
        const found = await find(ctx.store, item.oid, '对象');
        w.set(found, { 'sys.verified_at': w.nowMs });
        w.prov('人工确认', found.object.oid, '', undefined, `${found.object.oid} 人工确认`);
        results.push({ oid: found.object.oid, confirmed: true });
      } else if (item?.link) {
        const { key, from, to } = await linkEnds(ctx, item);
        if (!w.has(from, key, to)) throw new OntologyError(ErrorCode.NOT_FOUND, `关系 ${from.object.name} —${key}→ ${to.object.name} 不存在`);
        w.confirmLink(from, key, to);
        w.prov('人工确认', from.object.oid, key, to.object.oid, `${from.object.oid}.${key} 人工确认 ${to.object.oid}`);
        results.push({ link: key, from: from.object.oid, to: to.object.oid, confirmed: true });
      } else {
        throw new OntologyError(ErrorCode.INVALID_ARGS, `需要 {"oid"} 或 {"link", "from", "to"}，收到：${JSON.stringify(item)}`);
      }
    } catch (e) {
      if (!(e instanceof OntologyError)) throw e;
      results.push({ item, error: e.message });
    }
  }
  await w.flush();
  return results;
}

/** 用户明确要求解除的关系：直接执行。 */
export async function unlink(ctx, items) {
  readItems(items, '[{"link": ..., "from": ..., "to": ...}]');
  const w = createWriter(ctx, { runId: `unl_${new Date(ctx.now?.() ?? Date.now()).toISOString()}` });
  const results = [];
  for (const item of items) {
    try {
      if (!item?.link || !item.from || !item.to) throw new OntologyError(ErrorCode.INVALID_ARGS, `需要 {"link", "from", "to"}，收到：${JSON.stringify(item)}`);
      const { key, from, to } = await linkEnds(ctx, item);
      results.push(await planChange(ctx, w, { op: 'unlink', link: key, from: { oid: from.object.oid }, to: { oid: to.object.oid } }));
    } catch (e) {
      if (!(e instanceof OntologyError)) throw e;
      results.push({ item, error: e.message });
    }
  }
  await w.flush();
  return results;
}
