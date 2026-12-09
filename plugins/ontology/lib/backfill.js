// 唯一标识回填（check --backfill-keys，设计 12.8）：给 P4a 之前写入、「唯一标识」为空的有效对象按 schema 的 key 规则补上标识。
//
// - 只处理声明了 key 的类型（待办没有天然标识，跳过）；已合并的对象跳过；已有标识的不动。
// - 算不出标识的跳过并报告：人员没有飞书账号；资源名称拆不出 `类型:标识`、流水线既没有链接也不是 ID 时，按 key 的
//   fallback 也算不出。按 fallback 从名称算出的单独计数（fallback）。
// - 冲突：算出的标识已被另一个有效对象占用，或本次多个对象算出同一个标识，都不写入，每组记一条「疑似重复」候选，
//   内容列出各方 oid，由用户用 merge 合并后再回填。
// - 写入：每类型先写溯源（设属性 / 唯一标识 / 来源类型 手工 / 写入方式 自动），再每 200 条批量写标识，来源数 +1；
//   不刷新最后核实时间（标识是从已有字段推出来的，不是事实被再次确认）。
// - 幂等：run_id 固定为 bfk_<类型>，候选和溯源按 (run_id, 摘要) 去重；已有标识的对象重跑时跳过。
//   先写溯源再写标识，中途失败重跑时会补齐标识，不会重复记溯源。

import { OntologyError, ErrorCode } from './errors.js';
import { requireType } from './schema.js';
import { keySpecOf, computeKey } from './key.js';
import { REASON } from './ingest.js';

const LIST_LIMIT = 50;
const page = (list) => ({ total: list.length, items: list.slice(0, LIST_LIMIT) });
const isEmpty = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);

/** 这个对象的标识是不是按 fallback 从名称算出的。 */
function usedFallback(spec, obj, computed) {
  if (spec.fallback !== 'name') return false;
  if (spec.template) return !!computed.parsed;
  return spec.from !== 'name' && isEmpty(obj.properties[spec.from]);
}

/** 一个类型的回填计划。 */
function planType(schema, store, type, rows) {
  const spec = keySpecOf(schema, type);
  const objects = rows.map((row) => store.toObject(type, row));
  const holders = new Map(); // 标识 → 已有标识的有效对象 oid
  for (const o of objects) if (o.key && store.active(o)) holders.set(o.key, [...(holders.get(o.key) ?? []), o.oid]);

  const skipped = { merged: [], no_key: [] };
  const computed = new Map(); // 标识 → [{obj, fallback}]
  for (const o of objects) {
    if (o.key) continue;
    if (!store.active(o)) {
      skipped.merged.push({ oid: o.oid, name: o.name });
      continue;
    }
    const c = computeKey(spec, o);
    if (!c.key) {
      const why = spec.resolve ? '没有飞书账号' : '名称和属性都算不出标识';
      skipped.no_key.push({ oid: o.oid, name: o.name, reason: why });
      continue;
    }
    computed.set(c.key, [...(computed.get(c.key) ?? []), { obj: o, fallback: usedFallback(spec, o, c) }]);
  }

  const writes = [];
  const conflicts = [];
  for (const [key, list] of computed) {
    const held = holders.get(key) ?? [];
    if (!held.length && list.length === 1) writes.push({ ...list[0], key });
    else conflicts.push({ key, holders: held, oids: list.map((x) => x.obj.oid), names: list.map((x) => x.obj.name) });
  }
  return { spec, writes, conflicts, skipped };
}

/**
 * @param {{schema: object, store: object}} ctx
 * @param {{type?: string, dryRun?: boolean}} opts
 */
export async function backfillKeys(ctx, { type, dryRun = false } = {}) {
  const { schema, store } = ctx;
  let types = Object.keys(schema.types).filter((t) => keySpecOf(schema, t));
  if (type) {
    requireType(schema, type);
    if (!keySpecOf(schema, type)) throw new OntologyError(ErrorCode.INVALID_ARGS, `类型 ${type} 没有声明 key，无从回填`);
    types = [type];
  }

  const out = { ...(dryRun ? { dry_run: true } : {}), types: {} };
  for (const t of types) {
    const rows = await store.table(t).list();
    const plan = planType(schema, store, t, rows);
    const runId = `bfk_${t}`;
    const typeName = schema.types[t].name ?? t;
    const candidates = plan.conflicts.map((c) => ({
      summary: `唯一标识重复 ${typeName} ${c.key}：${[...c.holders, ...c.oids].join('、')}（回填）`,
      kind: ['对象'], reason: [REASON.DUP], suspect: c.holders[0] ?? c.oids[0],
      content: JSON.stringify({ kind: 'duplicate_key', type: t, key: c.key, holders: c.holders, oids: c.oids, source: { kind: '手工', url: null } }),
      status: ['待确认'], run_id: runId,
    }));
    const report = {
      scanned: rows.length,
      write: plan.writes.length,
      fallback: plan.writes.filter((w) => w.fallback).length,
      skipped: { merged: page(plan.skipped.merged), no_key: page(plan.skipped.no_key) },
      conflicts: plan.conflicts.map(({ key, holders, oids, names }) => ({ key, holders, oids, names })),
    };
    out.types[t] = report;
    if (dryRun) continue;

    // 候选：同一 run 已经记过的不重复记
    const prevCand = new Set((await store.system('candidates').findBy('run_id', runId)).map((r) => store.readSystem('candidates', r).summary));
    const freshCand = candidates.filter((c) => !prevCand.has(c.summary));
    report.candidates_created = freshCand.length ? (await store.system('candidates').batchCreate(freshCand)).length : 0;

    // 溯源先写（按摘要去重），再写标识
    const prevProv = new Set((await store.system('provenance').findBy('run_id', runId)).map((r) => store.readSystem('provenance', r).summary));
    const prov = plan.writes
      .map((w) => ({
        summary: `${w.obj.oid}.唯一标识 = ${w.key}（回填）`, oid: w.obj.oid, op: ['设属性'], field: 'key', value: w.key,
        source_kind: ['手工'], confidence: 1, mode: ['自动'], run_id: runId,
      }))
      .filter((p) => !prevProv.has(p.summary));
    if (prov.length) await store.system('provenance').batchCreate(prov);
    // 来源数和标识在同一次写入里更新：要写标识的对象都还没计过这条溯源（含中途失败后重跑的）
    const updates = Object.fromEntries(plan.writes.map((w) => [w.obj.record_id, { 'sys.key': w.key, 'sys.source_count': (w.obj.source_count ?? 0) + 1 }]));
    await store.table(t).batchUpdate(updates);
    report.written = plan.writes.length;
    report.provenance_created = prov.length;
  }
  return out;
}
