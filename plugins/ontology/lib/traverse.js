// 沿关系逐跳走：每跳一次取回同一目标表的所有对象（飞书不支持 join），跳过已合并的对象，每跳最多保留 limit 个。
// 每个对象和到达它的每条关系都带核实时间，过期的加 stale（设计 12.2）。

import { OntologyError, ErrorCode } from './errors.js';
import { resolveStep } from './schema.js';

/**
 * @param {ReturnType<import('./objects.js').createStore>} store
 * @param {string} path 用 . 连接的步名，例如 usedBy.calledBy
 */
export async function traverse(store, schema, startOid, path, limit) {
  const steps = path.split('.').map((s) => s.trim());
  if (steps.some((s) => !s)) throw new OntologyError(ErrorCode.INVALID_ARGS, `--path 格式为 步名.步名，收到：${path}`);
  const start = await store.findByOid(startOid);
  let type = start.type;
  let rows = [start.row];
  let objOf = new Map([[start.row.record_id, start.object]]);
  const hops = [];
  for (const name of steps) {
    const step = resolveStep(schema, type, name);
    const { rows: found, edges } = rows.length ? await store.stepRows(step, rows) : { rows: [], edges: new Map() };
    const objects = found.map((r) => ({ row: r, obj: store.toObject(step.target, r) })).filter((x) => store.active(x.obj));
    const kept = objects.slice(0, limit);
    hops.push({
      step: name,
      type: step.target,
      count: objects.length,
      truncated: objects.length > kept.length,
      objects: kept.map(({ row, obj }) => {
        const prev = [...(edges.get(row.record_id) ?? [])].map((id) => objOf.get(id)).filter(Boolean);
        return {
          oid: obj.oid,
          name: obj.name,
          ...store.objectFreshness(obj),
          from: prev.map((p) => p.oid),
          // 到达这个对象的每条关系的核实时间（设计 12.2）
          edges: prev.map((p) => ({ from: p.oid, ...store.linkFreshness(step, p, obj) })),
        };
      }),
    });
    type = step.target;
    rows = kept.map((x) => x.row);
    objOf = new Map(kept.map((x) => [x.row.record_id, x.obj]));
  }
  return {
    start: { oid: start.object.oid, type: start.type, name: start.object.name, ...(start.merged_from.length ? { merged_from: start.merged_from } : {}) },
    path: steps,
    hops,
  };
}
