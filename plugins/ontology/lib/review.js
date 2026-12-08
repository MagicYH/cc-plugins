// 候选审核和 schema 提案列表。
//
// accept 把候选的「内容」还原成一条 ingest 输入，走同一套计划和写入（ingest.js），置信度记 1、写入方式记
// 「人工采纳」：
// - 对象候选：按原提取项写入；新对象沿用候选里记下的 oid，不再查重（--as <oid> 时改为并入这个已有对象）；
//   已有属性和新值不同时仍进属性候选，不覆盖。
// - 属性候选：覆盖成候选里的新值。
// - 关系候选：两端必须都已落地（对象候选先采纳），取并集写入。
// run_id 为 acc_<候选 record_id>，重跑同一个采纳是幂等的。

import { OntologyError, ErrorCode } from './errors.js';
import { planIngest, executePlan, MANUAL } from './ingest.js';

export const PENDING = '待确认';
const KIND_ORDER = ['对象', '属性', '关系'];

const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** 待确认的候选：对象在前、关系在后，同类按创建时间。 */
export async function listPending(store, runId) {
  const conditions = [['status', 'intersects', [PENDING]]];
  if (runId) conditions.push(['run_id', '==', runId]);
  const rows = await store.system('candidates').list({ logic: 'and', conditions });
  return rows
    .map((r) => store.readSystem('candidates', r))
    .map(({ content, created_at: createdAt, ...c }) => ({ ...c, content: parse(content), created_at: createdAt }))
    .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || String(a.created_at).localeCompare(String(b.created_at)));
}

/** 按 record_id 取候选，缺的报 not_found；顺序按 对象 → 属性 → 关系，让端点先落地。 */
async function loadCandidates(store, ids) {
  if (!ids.length) throw new OntologyError(ErrorCode.INVALID_ARGS, '缺少候选 record_id');
  const rows = await store.system('candidates').getMany(ids);
  const found = new Set(rows.map((r) => r.record_id));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) throw new OntologyError(ErrorCode.NOT_FOUND, `找不到候选：${missing.join('、')}`);
  return rows
    .map((r) => store.readSystem('candidates', r))
    .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
}

/** 候选内容 → ingest 输入和选项。 */
async function toIngest(ctx, c, content, as) {
  const source = { kind: content.source?.kind ?? '对话', url: content.source?.url ?? null };
  const opts = { runId: `acc_${c.record_id}`, threshold: 0, mode: MANUAL };
  if (as && content.kind !== 'object') throw new OntologyError(ErrorCode.INVALID_ARGS, '--as 只能用于对象候选');
  switch (content.kind) {
    case 'object': {
      const item = { ...content.item, confidence: 1 };
      if (as) item.match = as;
      if (item.match === 'new') opts.plannedOids = { [item.ref]: content.oid };
      opts.skipDuplicateCheck = true;
      return { input: { source, objects: [item] }, opts };
    }
    case 'property': {
      const { object } = await ctx.store.findByOid(content.oid);
      opts.overwrite = true;
      const item = { ref: 'p', type: content.type, name: object.name, match: object.oid, properties: { [content.property]: content.value }, confidence: 1, evidence: c.excerpt ?? undefined };
      return { input: { source, objects: [item] }, opts };
    }
    case 'link': {
      for (const end of [content.from, content.to]) {
        try {
          await ctx.store.findByOid(end.oid);
        } catch (e) {
          if (e.code !== ErrorCode.NOT_FOUND && e.code !== ErrorCode.INVALID_ARGS) throw e;
          throw new OntologyError(ErrorCode.NOT_FOUND, `端点「${end.name ?? end.oid}」还没落地，先采纳它的对象候选`);
        }
      }
      const link = { type: content.link, from: content.from.oid, to: content.to.oid, confidence: 1, evidence: c.excerpt ?? undefined };
      return { input: { source, links: [link] }, opts };
    }
    default:
      throw new OntologyError(ErrorCode.INVALID_ARGS, `候选 ${c.record_id} 的内容无法识别`);
  }
}

/**
 * 采纳候选。逐条处理，单条失败不影响其他条，结果里写明。
 * @returns {Promise<object[]>}
 */
export async function accept(ctx, ids, { as } = {}) {
  const { store } = ctx;
  const out = [];
  for (const c of await loadCandidates(store, ids)) {
    if (c.status !== PENDING) {
      out.push({ record_id: c.record_id, summary: c.summary, skipped: `状态是「${c.status}」` });
      continue;
    }
    try {
      const content = parse(c.content);
      if (!content) throw new OntologyError(ErrorCode.INVALID_ARGS, `候选 ${c.record_id} 的内容不是合法 JSON`);
      const { input, opts } = await toIngest(ctx, c, content, as);
      const result = await executePlan(ctx, await planIngest(ctx, input, opts));
      if (result.rejected.length) {
        out.push({ record_id: c.record_id, summary: c.summary, error: result.rejected.map((r) => r.message).join('；'), result });
        continue;
      }
      await store.system('candidates').batchUpdate({ [c.record_id]: { status: ['已采纳'] } });
      out.push({ record_id: c.record_id, summary: c.summary, accepted: true, result });
    } catch (e) {
      if (!(e instanceof OntologyError)) throw e;
      out.push({ record_id: c.record_id, summary: c.summary, error: e.message });
    }
  }
  return out;
}

/** 拒绝候选：只改状态，不写对象表。 */
export async function reject(ctx, ids) {
  const { store } = ctx;
  const out = [];
  const updates = {};
  for (const c of await loadCandidates(store, ids)) {
    if (c.status !== PENDING) {
      out.push({ record_id: c.record_id, summary: c.summary, skipped: `状态是「${c.status}」` });
      continue;
    }
    updates[c.record_id] = { status: ['已拒绝'] };
    out.push({ record_id: c.record_id, summary: c.summary, rejected: true });
  }
  await store.system('candidates').batchUpdate(updates);
  return out;
}

/** 待处理的 schema 提案，出现次数多的在前。 */
export async function listProposals(store) {
  const rows = await store.system('proposals').list({ logic: 'and', conditions: [['status', 'intersects', ['待处理']]] });
  return rows
    .map((r) => store.readSystem('proposals', r))
    .map((p) => ({ ...p, definition: parse(p.definition) ?? p.definition }))
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0));
}

