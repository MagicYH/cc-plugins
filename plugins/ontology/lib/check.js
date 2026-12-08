// check（设计 12.2）：
// - 过期清单：扫描对象表的「最后核实时间」和「关系核实」缓存，列出过期和未核实的对象与关系，顺带列出重复的唯一标识
//   （多维表格不强制唯一）。只读。
// - 重建关系核实缓存（--rebuild-verified）：从溯源表找每条现有关系最近一次被确认的时间（加关系、再确认、采纳候选、
//   人工确认、替换），按合并链把 oid 换成保留对象，整列重写每个对象的「关系核实」。

import { CELL } from './table.js';
import { requireType } from './schema.js';
import { forwardLink } from './changes.js';
import { staleness, ttlDays, LINK_CONFIRM_OPS, parseLinkCache, formatLinkCache } from './freshness.js';

/** 读一个类型的全部行：[{row, obj}]。 */
async function scan(store, type) {
  return (await store.table(type).list()).map((row) => ({ row, obj: store.toObject(type, row) }));
}

/** 未核实的排最前，其余按过期天数从大到小。 */
const byAge = (a, b) => Number(!!b.stale.unverified) - Number(!!a.stale.unverified) || (b.stale.age_days ?? 0) - (a.stale.age_days ?? 0);

/**
 * @param {{type?: string, link?: string, limit?: number}} opts
 */
export async function checkStale(ctx, { type, link, limit = 100 } = {}) {
  const { schema, store } = ctx;
  const now = ctx.now?.() ?? Date.now();
  if (type) requireType(schema, type);
  const linkKeys = link
    ? [forwardLink(schema, link).key]
    : Object.entries(schema.links ?? {}).filter(([, d]) => !type || d.from === type || d.to === type).map(([k]) => k);
  const objectTypes = link && !type ? [] : type ? [type] : Object.keys(schema.types);
  const needed = new Set([...objectTypes, ...linkKeys.flatMap((k) => [schema.links[k].from, schema.links[k].to])]);
  const rows = {};
  for (const t of needed) rows[t] = await scan(store, t);

  const staleObjects = [];
  const duplicates = [];
  for (const t of objectTypes) {
    const active = rows[t].filter((x) => store.active(x.obj));
    for (const { obj } of active) {
      const stale = staleness(obj.verified_at, ttlDays(schema, 'types', t), now);
      if (stale) staleObjects.push({ type: t, oid: obj.oid, name: obj.name, verified_at: obj.verified_at ?? null, stale });
    }
    const byKey = new Map();
    for (const { obj } of active) if (obj.key) byKey.set(obj.key, [...(byKey.get(obj.key) ?? []), obj.oid]);
    for (const [key, oids] of byKey) if (oids.length > 1) duplicates.push({ type: t, key, oids });
  }

  const staleLinks = [];
  for (const key of linkKeys) {
    const def = schema.links[key];
    const targets = new Map(rows[def.to].map((x) => [x.row.record_id, x.obj]));
    for (const { row, obj } of rows[def.from]) {
      if (!store.active(obj)) continue;
      for (const id of CELL.readLink(row.cells[`link.${key}`])) {
        const to = targets.get(id);
        if (!to || !store.active(to)) continue;
        const verifiedAt = obj.link_verified?.[key]?.[to.oid] ?? null;
        const stale = staleness(verifiedAt, ttlDays(schema, 'links', key), now);
        if (stale) staleLinks.push({ link: key, from: { oid: obj.oid, name: obj.name }, to: { oid: to.oid, name: to.name }, verified_at: verifiedAt, stale });
      }
    }
  }
  staleObjects.sort(byAge);
  staleLinks.sort(byAge);
  const page = (list) => ({ total: list.length, truncated: list.length > limit, items: list.slice(0, limit) });
  return { stale_objects: page(staleObjects), stale_links: page(staleLinks), duplicate_keys: duplicates };
}

/** 从溯源表重建所有对象的「关系核实」缓存。 */
export async function rebuildVerified(ctx) {
  const { schema, store } = ctx;
  const rows = {};
  for (const t of Object.keys(schema.types)) rows[t] = await scan(store, t);

  // 合并链：被合并的 oid → 最终保留的 oid
  const mergedInto = new Map();
  for (const list of Object.values(rows)) for (const { obj } of list) if (obj.merged_into) mergedInto.set(obj.oid, obj.merged_into);
  const final = (oid) => {
    let cur = oid;
    for (let i = 0; i < 5 && mergedInto.has(cur); i++) cur = mergedInto.get(cur);
    return cur;
  };

  // 每条关系 (from, key, to) 最近一次被确认的时间
  const latest = new Map();
  const linkKeys = new Set(Object.keys(schema.links ?? {}));
  for (const r of await store.system('provenance').list()) {
    const p = store.readSystem('provenance', r);
    if (!LINK_CONFIRM_OPS.includes(p.op) || !linkKeys.has(p.field) || !p.value || !p.time) continue;
    const id = `${final(p.oid)}\n${p.field}\n${final(p.value)}`;
    if (!latest.has(id) || latest.get(id) < p.time) latest.set(id, p.time);
  }

  let updated = 0;
  let verified = 0;
  let unverified = 0;
  for (const [type, list] of Object.entries(rows)) {
    const forward = Object.entries(schema.links ?? {}).filter(([, d]) => d.from === type);
    if (!forward.length) continue;
    const targetsOf = Object.fromEntries(forward.map(([key, def]) => [key, new Map(rows[def.to].map((x) => [x.row.record_id, x.obj]))]));
    const updates = {};
    for (const { row, obj } of list) {
      if (!store.active(obj)) continue;
      const cache = {};
      for (const [key] of forward) {
        const targets = targetsOf[key];
        for (const id of CELL.readLink(row.cells[`link.${key}`])) {
          const to = targets.get(id);
          if (!to) continue;
          const time = latest.get(`${obj.oid}\n${key}\n${to.oid}`);
          if (time) {
            (cache[key] ??= {})[to.oid] = time;
            verified++;
          } else unverified++;
        }
      }
      const text = formatLinkCache(cache);
      if (text !== formatLinkCache(parseLinkCache(CELL.readText(row.cells['sys.link_verified'])))) updates[row.record_id] = { 'sys.link_verified': text };
    }
    updated += Object.keys(updates).length;
    await store.table(type).batchUpdate(updates);
  }
  return { objects_updated: updated, links_verified: verified, links_unverified: unverified };
}
