// 软合并（设计 5.2）：把被合并对象并入保留对象，不删记录。
//
// 1. 引用方改指向：对每个指向该类型的关联列，用 intersects 筛出引用了被合并对象的记录，把列表里的
//    record_id 换成保留对象（整列覆盖），批量写回；跨表双向关联的反向列由飞书自动同步。
// 2. 被合并对象自己的正向关联并入保留对象，原列清空。同表关系（calls）去掉指向自己的项。
// 3. 名称和别名并入保留对象的别名；保留对象为空的属性用被合并对象的值补上，两边不同的进候选。
// 4. 被合并对象「记录状态」改为已合并、「合并到」填保留对象的 oid；记一条溯源。
// 「关系核实」缓存（设计 12.2）随关系一起搬：引用方缓存里指向被合并对象的项改指向保留对象，被合并对象自己的
// 缓存并入保留对象；同一条关系两边都有时间时取较新的。保留对象的最后核实时间取两者较新的。
// 中途失败时重跑同一命令即可：被合并对象在最后一步才标记为已合并，前面的步骤重跑不会重复改动。

import { OntologyError, ErrorCode } from './errors.js';
import { CELL } from './table.js';
import { MERGED } from './objects.js';
import { coerceProperty, isEmptyValue, displayOf, sameValue } from './values.js';
import { normalize } from './resolve.js';
import { REASON, MANUAL } from './ingest.js';
import { parseLinkCache, formatLinkCache } from './freshness.js';

const unique = (ids) => [...new Set(ids)];
const later = (a, b) => (!a ? b : !b ? a : a > b ? a : b);

/** 把 add 并入 base（都是 {关系key: {oid: 时间}}），oid 经 remap 换掉，remap 返回 null 的丢掉。 */
function mergeCache(base, add, remap = (oid) => oid) {
  const out = Object.fromEntries(Object.entries(base).map(([k, v]) => [k, { ...v }]));
  for (const [key, entries] of Object.entries(add)) {
    for (const [oid, time] of Object.entries(entries)) {
      const to = remap(oid);
      if (!to) continue;
      (out[key] ??= {})[to] = later(out[key][to], time);
    }
  }
  return out;
}

/**
 * @param {{schema: object, store: ReturnType<import('./objects.js').createStore>}} ctx
 */
export async function merge(ctx, loserOid, keeperOid) {
  const { schema, store } = ctx;
  if (loserOid === keeperOid) throw new OntologyError(ErrorCode.INVALID_ARGS, '不能把对象合并到自己');
  const loser = await store.findByOid(loserOid);
  if (loser.merged_from.length) {
    throw new OntologyError(ErrorCode.INVALID_ARGS, `${loserOid} 已经合并到 ${loser.object.oid}`);
  }
  const keeper = await store.findByOid(keeperOid);
  if (keeper.object.oid === loserOid) throw new OntologyError(ErrorCode.INVALID_ARGS, `${keeperOid} 已经合并到 ${loserOid}，不能反过来合并`);
  if (keeper.type !== loser.type) {
    throw new OntologyError(ErrorCode.INVALID_ARGS, `只能合并同类型的对象：${loserOid} 是 ${loser.type}，${keeper.object.oid} 是 ${keeper.type}`);
  }
  const type = loser.type;
  const L = loser.row.record_id;
  const K = keeper.row.record_id;
  const K_OID = keeper.object.oid;
  const table = store.table(type);

  // 1. 引用方改指向
  let referencesUpdated = 0;
  for (const [key, def] of Object.entries(schema.links ?? {})) {
    if (def.to !== type) continue;
    const col = `link.${key}`;
    const from = store.table(def.from);
    const updates = {};
    for (const r of await from.list({ logic: 'and', conditions: [[col, 'intersects', [{ id: L }]]] })) {
      if (def.from === type && r.record_id === L) continue;
      let next = unique(CELL.readLink(r.cells[col]).map((id) => (id === L ? K : id)));
      if (def.from === type) next = next.filter((id) => id !== r.record_id);
      updates[r.record_id] = { [col]: CELL.writeLink(next) };
      const cache = parseLinkCache(CELL.readText(r.cells['sys.link_verified']));
      if (cache[key]?.[loserOid]) {
        const { [key]: entries, ...rest } = cache;
        const { [loserOid]: time, ...others } = entries;
        updates[r.record_id]['sys.link_verified'] = formatLinkCache(mergeCache({ ...rest, [key]: others }, { [key]: { [K_OID]: time } }));
      }
    }
    referencesUpdated += Object.keys(updates).length;
    await from.batchUpdate(updates);
  }

  // 2. 被合并对象自己的正向关联并入保留对象（重新读，第 1 步可能改过这两行）
  const rows = new Map((await table.getMany([K, L])).map((r) => [r.record_id, r]));
  const keeperUpdate = {};
  const loserUpdate = {};
  const linksMoved = {};
  for (const [key, def] of Object.entries(schema.links ?? {})) {
    if (def.from !== type) continue;
    const col = `link.${key}`;
    const loserIds = CELL.readLink(rows.get(L)?.cells[col]);
    if (!loserIds.length) continue;
    const keeperIds = CELL.readLink(rows.get(K)?.cells[col]);
    let next = unique([...keeperIds, ...loserIds.map((id) => (id === L ? K : id))]);
    if (def.to === type) next = next.filter((id) => id !== K);
    keeperUpdate[col] = CELL.writeLink(next);
    loserUpdate[col] = CELL.writeLink([]);
    linksMoved[key] = next.length - keeperIds.length;
  }

  // 被合并对象自己的「关系核实」缓存并入保留对象；同表关系指向自己的项丢掉
  const keeperCache = parseLinkCache(CELL.readText(rows.get(K)?.cells['sys.link_verified']));
  const loserCache = parseLinkCache(CELL.readText(rows.get(L)?.cells['sys.link_verified']));
  if (Object.keys(loserCache).length) {
    const merged = mergeCache(keeperCache, loserCache, (oid) => (oid === loserOid || oid === K_OID ? null : oid));
    keeperUpdate['sys.link_verified'] = formatLinkCache(merged);
    loserUpdate['sys.link_verified'] = formatLinkCache({});
  }

  // 3. 别名和属性
  const k = keeper.object;
  const l = loser.object;
  const known = new Set([k.name, ...k.aliases].map(normalize));
  // 被合并对象的唯一标识也并入别名，保留对象的标识不变（设计 12.1）
  const aliasesAdded = [l.name, ...l.aliases, ...(l.key && l.key !== k.key ? [l.key] : [])].filter((a) => {
    const n = normalize(a);
    if (!n || known.has(n)) return false;
    known.add(n);
    return true;
  });
  if (aliasesAdded.length) keeperUpdate['sys.aliases'] = [...k.aliases, ...aliasesAdded].join('\n');
  const filled = [];
  const conflicts = [];
  for (const [prop, def] of Object.entries(schema.types[type].properties ?? {})) {
    const lv = l.properties[prop];
    if (isEmptyValue(lv)) continue;
    const kv = k.properties[prop];
    const shown = displayOf(def, lv);
    if (isEmptyValue(kv)) {
      const c = coerceProperty(def, shown);
      if (c.ok) {
        keeperUpdate[`prop.${prop}`] = c.write;
        filled.push(prop);
      }
    } else if (!sameValue(def, kv, shown)) {
      conflicts.push({ prop, old: displayOf(def, kv), value: shown });
    }
  }
  keeperUpdate['sys.source_count'] = (k.source_count ?? 0) + 1;
  const verified = later(k.verified_at, l.verified_at);
  if (verified && verified !== k.verified_at) keeperUpdate['sys.verified_at'] = Date.parse(verified);
  keeperUpdate['sys.confidence'] = Math.max(k.confidence ?? 0, l.confidence ?? 0) || undefined;
  loserUpdate['sys.state'] = [MERGED];
  loserUpdate['sys.merged_into'] = K_OID;

  // 4. 冲突进候选、记溯源，最后标记已合并
  const runId = `mrg_${loserOid}`;
  const fmt = (v) => (Array.isArray(v) ? v.join('、') : String(v));
  const existing = new Set((await store.system('candidates').findBy('run_id', runId)).map((r) => store.readSystem('candidates', r).summary));
  for (const c of conflicts) c.summary = `属性 ${K_OID}.${c.prop}：${fmt(c.old)} → ${fmt(c.value)}（合并自 ${loserOid}）`;
  const candidateRows = conflicts
    .map(({ prop, old, value, summary }) => ({
      summary,
      kind: ['属性'], reason: [REASON.CONFLICT], suspect: K_OID,
      content: JSON.stringify({ kind: 'property', oid: K_OID, type, property: prop, old, value, source: { kind: '手工', url: null } }),
      status: ['待确认'], run_id: runId,
    }))
    .filter((c) => !existing.has(c.summary));
  const candidateIds = candidateRows.length ? await store.system('candidates').batchCreate(candidateRows) : [];
  const candidateOf = new Map(candidateRows.map((c, i) => [c.summary, candidateIds[i]]));
  await table.batchUpdate({ [K]: keeperUpdate });
  await store.system('provenance').batchCreate([{
    summary: `${loserOid} 合并到 ${K_OID}`, oid: K_OID, op: ['合并'], field: '', value: loserOid,
    source_kind: ['手工'], confidence: 1, mode: [MANUAL], run_id: runId,
  }]);
  await table.batchUpdate({ [L]: loserUpdate });

  return {
    merged: loserOid,
    into: K_OID,
    type,
    references_updated: referencesUpdated,
    links_moved: linksMoved,
    aliases_added: aliasesAdded,
    properties_filled: filled,
    conflicts: conflicts.map((c) => ({ property: c.prop, keeper: c.old, merged: c.value, candidate: candidateOf.get(c.summary) ?? null })),
  };
}
