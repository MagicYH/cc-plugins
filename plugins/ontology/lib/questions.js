// 问题采集（设计 12.3）：记录查询时答不上来的问题，汇总高频缺口，缺类型或关系转 schema 提案，缺数据交给用户补。
//
// - log-question：校验后只做一次 +record-batch-create，不读任何表（每个问题多一次飞书调用）。
//   分组键在写入时算好存进「缺口分组」，gaps 直接按它归并。
// - gaps：读「结果」不是已回答、「处理状态」为待处理的记录，按分组键归并，按出现次数降序。
// - gaps propose：把缺类型或缺关系的组转成 schema 提案，出现次数加上组里的记录数；记录改为「已转提案」。
//   提案「例子」里每条原问题带 [q:<记录 record_id>]，重跑同一组不重复计数。
// - gaps resolve：缺数据补上后记「已补充」，用户说不需要的记「已忽略」。

import { OntologyError, ErrorCode } from './errors.js';
import { normalize } from './resolve.js';
import { normalizeDefinition } from './adopt.js';

export const RESULTS = ['已回答', '部分回答', '无法回答'];
export const GAP_KINDS = ['缺类型', '缺关系', '缺数据'];
const PENDING = '待处理';
const PROPOSED = '已转提案';
const RESOLVE_STATUSES = ['已补充', '已忽略'];
const PROPOSAL_KINDS = ['新类型', '新属性', '新关系'];
const SAMPLE_LIMIT = 3;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** 缺口 → 分组键：缺类型按 hint，缺关系按 from/to/hint，缺数据按 oid.field。hint 归一化后比较。 */
export function groupKeyOf(gap) {
  switch (gap.kind) {
    case '缺类型':
      return `缺类型:${normalize(gap.hint)}`;
    case '缺关系':
      return `缺关系:${gap.from}→${gap.to}${nonEmpty(gap.hint) ? `:${normalize(gap.hint)}` : ''}`;
    case '缺数据':
      return `缺数据:${gap.oid}.${gap.field}`;
    default:
      throw new OntologyError(ErrorCode.INVALID_ARGS, `未知缺口类型 ${gap.kind}`);
  }
}

/** 校验 log-question 的输入，问题一次报出。 */
export function validateQuestion(input) {
  if (!isObj(input)) throw new OntologyError(ErrorCode.INVALID_ARGS, 'log-question 输入需要 JSON 对象：{question, path, result, gap, objects}');
  const problems = [];
  if (!nonEmpty(input.question)) problems.push('缺少 question（用户原话）');
  if (input.path !== undefined && !(Array.isArray(input.path) && input.path.every(nonEmpty))) problems.push('path 需要字符串数组');
  if (!RESULTS.includes(input.result)) problems.push(`result 只能是 ${RESULTS.join(' / ')}`);
  if (input.objects !== undefined && !(Array.isArray(input.objects) && input.objects.every(nonEmpty))) problems.push('objects 需要 oid 字符串数组');
  const gap = input.gap;
  if (input.result === '已回答') {
    if (gap !== undefined) problems.push('result 为已回答时不要填 gap');
  } else if (RESULTS.includes(input.result)) {
    if (!isObj(gap)) problems.push(`result 为${input.result}时需要 gap：{"kind": "${GAP_KINDS.join(' / ')}", ...}`);
    else if (!GAP_KINDS.includes(gap.kind)) problems.push(`gap.kind 只能是 ${GAP_KINDS.join(' / ')}`);
    else {
      const need = { 缺类型: ['hint'], 缺关系: ['from', 'to'], 缺数据: ['oid', 'field'] }[gap.kind];
      for (const k of need) if (!nonEmpty(gap[k])) problems.push(`gap.kind 为${gap.kind}时需要 gap.${k}`);
      if (gap.kind === '缺类型' && nonEmpty(gap.hint) && !normalize(gap.hint)) problems.push('gap.hint 需要包含文字');
    }
  }
  if (problems.length) throw new OntologyError(ErrorCode.INVALID_ARGS, `log-question 输入不合法：${problems.join('；')}`);
}

/** 写一条问题记录：只调用一次飞书（新建一行），不读表。 */
export async function logQuestion(ctx, input) {
  validateQuestion(input);
  const gap = input.gap ?? null;
  const values = {
    question: input.question.trim(),
    path: (input.path ?? []).join('\n') || undefined,
    result: [input.result],
    gap_kind: gap ? [gap.kind] : undefined,
    gap: gap ? JSON.stringify(gap) : undefined,
    group: gap ? groupKeyOf(gap) : undefined,
    objects: (input.objects ?? []).join('\n') || undefined,
    status: [PENDING],
  };
  const [recordId] = await ctx.store.system('questions').batchCreate([values]);
  return { record_id: recordId, group: values.group ?? null };
}

/** --since：30d / 12h / ISO 日期 → 起始毫秒；不给返回 null。 */
export function sinceMs(since, now) {
  if (since === undefined) return null;
  const m = /^(\d+)([dh])$/.exec(String(since));
  if (m) return now - Number(m[1]) * (m[2] === 'd' ? 86400000 : 3600000);
  const ms = Date.parse(since);
  if (Number.isNaN(ms)) throw new OntologyError(ErrorCode.INVALID_ARGS, `--since 需要 30d、12h 这样的时长或日期，收到：${since}`);
  return ms;
}

/** 待处理且没答全的记录。 */
async function pendingRows(store) {
  const rows = await store.system('questions').list({ logic: 'and', conditions: [['status', 'intersects', [PENDING]]] });
  return rows.map((r) => store.readSystem('questions', r)).filter((q) => q.result !== '已回答' && q.group);
}

/** 记录 → 分组（按出现次数降序，同次数按最近提问时间）。 */
export function groupRows(rows) {
  const groups = new Map();
  for (const q of rows) {
    let g = groups.get(q.group);
    if (!g) {
      g = { group: q.group, kind: q.gap_kind, count: 0, rows: [], samples: [], gap: parse(q.gap), last_asked: null };
      groups.set(q.group, g);
    }
    g.count += 1;
    g.rows.push(q.record_id);
    if (g.samples.length < SAMPLE_LIMIT && !g.samples.includes(q.question)) g.samples.push(q.question);
    if (q.asked_at && (!g.last_asked || q.asked_at > g.last_asked)) g.last_asked = q.asked_at;
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || String(b.last_asked ?? '').localeCompare(String(a.last_asked ?? '')));
}

/** gaps：汇总待处理的缺口。没有提问时间的记录（刚写入、还没回读到）不被 --since 过滤掉。 */
export async function listGaps(ctx, { since, min = 1 } = {}) {
  const from = sinceMs(since, ctx.now?.() ?? Date.now());
  const rows = (await pendingRows(ctx.store)).filter((q) => from === null || !q.asked_at || Date.parse(q.asked_at) >= from);
  const groups = groupRows(rows).filter((g) => g.count >= min);
  return { total: groups.length, groups };
}

/** 校验 gaps propose 的输入项。 */
function validatePropose(items) {
  if (!Array.isArray(items) || !items.length) {
    throw new OntologyError(ErrorCode.INVALID_ARGS, 'gaps propose 需要数组：[{"group", "kind", "title", "definition", "reason"}]');
  }
  const problems = [];
  items.forEach((p, i) => {
    const at = `[${i}]`;
    if (!isObj(p)) return problems.push(`${at} 需要对象`);
    if (!nonEmpty(p.group)) problems.push(`${at} 缺少 group（gaps 输出里的分组键）`);
    if (!PROPOSAL_KINDS.includes(p.kind)) problems.push(`${at}.kind 只能是 ${PROPOSAL_KINDS.join(' / ')}`);
    else {
      try {
        normalizeDefinition(p.kind, p.definition);
      } catch (e) {
        problems.push(`${at}.definition：${e.message}`);
      }
    }
    if (p.title !== undefined && !nonEmpty(p.title)) problems.push(`${at}.title 需要字符串`);
  });
  if (problems.length) throw new OntologyError(ErrorCode.INVALID_ARGS, `gaps propose 输入不合法：${problems.join('；')}`);
}

/**
 * gaps propose：缺类型或缺关系的组 → schema 提案。按标题找已有提案；出现次数加上本组里还没记过的记录数。
 * 写入顺序：提案 → 记录状态。中途失败重跑时，提案「例子」里的 [q:<record_id>] 保证不重复计数。
 */
export async function proposeGaps(ctx, items) {
  validatePropose(items);
  const { store } = ctx;
  const pending = await pendingRows(store);
  const textOf = new Map(pending.map((q) => [q.record_id, q.question]));
  const groups = new Map(groupRows(pending).map((g) => [g.group, g]));
  const proposals = store.system('proposals');
  const out = [];
  const statusUpdates = {};
  for (const p of items) {
    const g = groups.get(p.group);
    if (!g) {
      out.push({ group: p.group, error: '没有这个待处理的分组（先运行 ontology gaps 看分组键）' });
      continue;
    }
    if (g.kind === '缺数据') {
      out.push({ group: p.group, error: '缺数据的分组不转提案：在对话里问用户补数据，补上后 gaps resolve --status 已补充' });
      continue;
    }
    const title = p.title ?? `${p.kind} ${g.group}`;
    const [row] = await proposals.findBy('title', title);
    const existing = row ? store.readSystem('proposals', row) : null;
    const add = g.rows.filter((id) => !(existing?.examples ?? '').includes(`[q:${id}]`)).map((id) => `[q:${id}] ${textOf.get(id)}`);
    let recordId = row?.record_id ?? null;
    if (add.length) {
      if (existing) {
        if (existing.status !== '待处理') {
          out.push({ group: p.group, title, error: `同名提案的状态是「${existing.status}」，换一个标题或先处理那条提案` });
          continue;
        }
        await proposals.batchUpdate({ [recordId]: { count: (existing.count ?? 0) + add.length, examples: [existing.examples, ...add].filter(Boolean).join('\n') } });
      } else {
        [recordId] = await proposals.batchCreate([{
          title, kind: [p.kind], definition: JSON.stringify(p.definition), reason: p.reason ?? `问题采集：${g.count} 个问题因${g.kind}答不上来`,
          examples: add.join('\n'), count: add.length, status: ['待处理'],
        }]);
      }
    }
    for (const id of g.rows) statusUpdates[id] = { status: [PROPOSED] };
    out.push({ group: p.group, title, record_id: recordId, count: (existing?.count ?? 0) + add.length, action: !add.length ? 'unchanged' : existing ? 'counted' : 'created', questions: g.rows.length });
  }
  await store.system('questions').batchUpdate(statusUpdates);
  return out;
}

/** gaps resolve：把问题记录标为已补充或已忽略；不是待处理的跳过。 */
export async function resolveGaps(ctx, ids, status) {
  if (!ids.length) throw new OntologyError(ErrorCode.INVALID_ARGS, '缺少问题记录 record_id');
  if (!RESOLVE_STATUSES.includes(status)) throw new OntologyError(ErrorCode.INVALID_ARGS, `--status 只能是 ${RESOLVE_STATUSES.join(' / ')}`);
  const { store } = ctx;
  const rows = (await store.system('questions').getMany(ids)).map((r) => store.readSystem('questions', r));
  const found = new Set(rows.map((r) => r.record_id));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) throw new OntologyError(ErrorCode.NOT_FOUND, `找不到问题记录：${missing.join('、')}`);
  const out = [];
  const updates = {};
  for (const q of rows) {
    if (q.status !== PENDING) {
      out.push({ record_id: q.record_id, question: q.question, skipped: `状态是「${q.status}」` });
      continue;
    }
    updates[q.record_id] = { status: [status] };
    out.push({ record_id: q.record_id, question: q.question, status });
  }
  await store.system('questions').batchUpdate(updates);
  return out;
}
