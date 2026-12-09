// ingest：校验提取结果 → 读现状、查重、按设计 4.3 节的规则分流成计划 → 串行写入。
//
// 写入顺序：新建对象 → 更新对象 → 关系 → 候选 → 溯源 → schema 提案。没有事务，中途失败时重跑同一输入是幂等的：
// - run_id 由输入内容的哈希得出，新对象的 oid 由 run_id 和 ref 得出，重跑时能认出本次已经建好的对象；
// - 属性只填空、关系取并集，已经写进去的不会重复写；
// - 候选和溯源按 (run_id, 摘要) 去重；schema 提案的「例子」里记了 [run_id]，同一个 run 不重复计数。
// 限制：在写溯源之前中断时，重跑不会为已经写进去的属性和关系补记溯源（新建对象的溯源会补记）。
//
// accept（人工采纳候选）复用同一套计划和写入：置信度记 1、写入方式记「人工采纳」、溯源操作记「采纳候选」。
//
// 唯一标识（设计 12.1、12.4）：声明了 key 的类型以标识为准——标识命中已有对象就当作这个对象（即使标了 new）；
// match 指向的对象标识不同进候选（标识冲突）；新对象算不出标识进候选（缺唯一标识 / 人员未消歧）；
// 标识没命中时仍做「名称或别名完全相同」查重（人员除外，同名不同人以 open_id 区分）。
// 人工采纳时以人的判断为准：不再因缺标识或标识冲突拦下（标识冲突时按 match 写入，标识不变）。
// 声明了 key.none + dedupe 的类型（待办）按「标题相似 + 关联同一个对象」查重，放在其他对象之后处理。
//
// 时效性（设计 12.2、12.4）：
// - 再确认：已存在的事实（对象被提到、关系已存在）以 ≥ 阈值的置信度再次出现，且溯源里没有当前 run_id 时，
//   写一条「再确认」溯源；同一 run 重跑时溯源按 (run_id, 摘要) 去重，什么都不写。
// - 核实时间：对象有新的对象级溯源（新建、设属性、再确认）时刷新「最后核实时间」；关系有新的「加关系」或
//   「再确认」溯源时刷新 from 端「关系核实」缓存里这条关系的时间。都跟着去重后剩下的溯源走，重跑不刷新。
// - 变更操作 ops（unlink / replace / set_status）一律进候选（种类「变更」，原因「变更待确认」），
//   accept 后由 changes.js 执行。

import { createHash } from 'node:crypto';
import { OntologyError, ErrorCode } from './errors.js';
import { CELL } from './table.js';
import { newOid, typeOfOid } from './oid.js';
import { ACTIVE } from './objects.js';
import { coerceProperty, isEmptyValue, displayOf, sameValue, coveredBy, unionValue } from './values.js';
import { normalize, rankCandidates } from './resolve.js';
import { keySpecOf, dedupeSpecOf, needsUserSearch, computeKey } from './key.js';
import { searchPeople } from './people.js';
import { formatLinkCache } from './freshness.js';

export const REASON = Object.freeze({
  LOW: '低置信', DUP: '疑似重复', CONFLICT: '属性冲突', ENDPOINT: '端点未落地',
  KEY_CONFLICT: '标识冲突', NO_KEY: '缺唯一标识', PERSON: '人员未消歧', CHANGE: '变更待确认',
});
const AUTO = '自动';
export const MANUAL = '人工采纳';
const SOURCE_KINDS = ['对话', '手工'];
const PROPOSAL_KINDS = ['新类型', '新属性', '新关系', '新选项'];
const OP_KINDS = ['unlink', 'replace', 'set_status'];

const sha = (s) => createHash('sha256').update(s).digest();
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const fmt = (v) => (Array.isArray(v) ? v.join('、') : v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v));
/** 去掉 null / undefined，避免把空值写进表格。 */
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));

/** run_id：输入内容的哈希，同一输入重跑得到同一个 run_id。 */
export const runIdOf = (input) => `ing_${sha(JSON.stringify(input)).toString('hex').slice(0, 12)}`;

/** 新对象的 oid：由 run_id 和 ref 决定，重跑时不变。 */
const plannedOid = (prefix, runId, ref) => newOid(prefix, (n) => sha(`${runId}:${ref}`).subarray(0, n));

/** 校验输入结构（不涉及 schema），结构问题一次报出；schema 层面的问题在计划里逐项拒绝。 */
function validateInput(input) {
  if (!isObj(input)) throw new OntologyError(ErrorCode.INVALID_ARGS, 'ingest 输入需要 JSON 对象：{source, objects, links, ops, schema_proposals}');
  const problems = [];
  const list = (key) => {
    const v = input[key] ?? [];
    if (!Array.isArray(v)) problems.push(`${key} 需要数组`);
    return Array.isArray(v) ? v : [];
  };
  const objects = list('objects');
  const links = list('links');
  const proposals = list('schema_proposals');
  const ops = list('ops');
  const conf = (v, at) => {
    if (typeof v !== 'number' || v < 0 || v > 1) problems.push(`${at}.confidence 需要 0～1 的数字`);
  };
  const refs = new Set();
  const newNames = new Set();
  objects.forEach((o, i) => {
    const at = `objects[${i}]`;
    if (!isObj(o)) return problems.push(`${at} 需要对象`);
    if (!nonEmpty(o.ref)) problems.push(`${at} 缺少 ref`);
    else if (refs.has(o.ref)) problems.push(`ref「${o.ref}」重复`);
    else refs.add(o.ref);
    if (!nonEmpty(o.type)) problems.push(`${at} 缺少 type`);
    if (!nonEmpty(o.name)) problems.push(`${at} 缺少 name`);
    if (!nonEmpty(o.match)) problems.push(`${at} 缺少 match（已有对象的 oid，或 "new"）`);
    conf(o.confidence, at);
    if (o.aliases !== undefined && !(Array.isArray(o.aliases) && o.aliases.every((a) => typeof a === 'string'))) problems.push(`${at}.aliases 需要字符串数组`);
    if (o.properties !== undefined && !isObj(o.properties)) problems.push(`${at}.properties 需要对象`);
    if (o.evidence !== undefined && typeof o.evidence !== 'string') problems.push(`${at}.evidence 需要字符串`);
    if (o.match === 'new' && nonEmpty(o.name)) {
      const key = `${o.type}\n${normalize(o.name)}`;
      if (newNames.has(key)) problems.push(`${at}：同一输入里有两个同名的新 ${o.type}「${o.name}」，合并成一项`);
      newNames.add(key);
    }
  });
  links.forEach((l, i) => {
    const at = `links[${i}]`;
    if (!isObj(l)) return problems.push(`${at} 需要对象`);
    for (const k of ['type', 'from', 'to']) if (!nonEmpty(l[k])) problems.push(`${at} 缺少 ${k}`);
    conf(l.confidence, at);
  });
  ops.forEach((o, i) => {
    const at = `ops[${i}]`;
    if (!isObj(o)) return problems.push(`${at} 需要对象`);
    if (!OP_KINDS.includes(o.op)) return problems.push(`${at}.op 只能是 ${OP_KINDS.join(' / ')}`);
    conf(o.confidence, at);
    if (o.evidence !== undefined && typeof o.evidence !== 'string') problems.push(`${at}.evidence 需要字符串`);
    if (o.op === 'unlink') for (const k of ['type', 'from', 'to']) if (!nonEmpty(o[k])) problems.push(`${at} 缺少 ${k}`);
    if (o.op === 'replace') {
      if (!nonEmpty(o.type)) problems.push(`${at} 缺少 type`);
      if (!isObj(o.keep) || nonEmpty(o.keep.from) === nonEmpty(o.keep.to)) problems.push(`${at}.keep 需要 {"from": ...} 或 {"to": ...} 二选一`);
      if (!nonEmpty(o.new)) problems.push(`${at} 缺少 new`);
      if (o.old !== undefined && !nonEmpty(o.old)) problems.push(`${at}.old 需要 oid 或 ref`);
    }
    if (o.op === 'set_status') {
      if (!nonEmpty(o.oid)) problems.push(`${at} 缺少 oid`);
      if (o.property !== undefined && !nonEmpty(o.property)) problems.push(`${at}.property 需要字符串`);
      if (o.value === undefined || o.value === null || o.value === '') problems.push(`${at} 缺少 value`);
    }
  });
  proposals.forEach((p, i) => {
    const at = `schema_proposals[${i}]`;
    if (!isObj(p)) return problems.push(`${at} 需要对象`);
    if (!nonEmpty(p.title)) problems.push(`${at} 缺少 title`);
    if (!PROPOSAL_KINDS.includes(p.kind)) problems.push(`${at}.kind 只能是 ${PROPOSAL_KINDS.join(' / ')}`);
  });
  const src = input.source ?? {};
  if (!isObj(src)) problems.push('source 需要对象');
  else if (src.kind !== undefined && !SOURCE_KINDS.includes(src.kind)) problems.push(`source.kind 只能是 ${SOURCE_KINDS.join(' / ')}`);
  if (problems.length) throw new OntologyError(ErrorCode.INVALID_ARGS, `ingest 输入不合法：${problems.join('；')}`);
  return {
    objects,
    links,
    ops,
    proposals,
    source: { kind: src.kind ?? '对话', url: src.url ?? null, excerpt: src.excerpt_default ?? null },
  };
}

/**
 * 读现状、查重、分流，得到写入计划。只读不写。
 * @param {{schema: object, store: ReturnType<import('./objects.js').createStore>}} ctx
 * @param {object} input ingest 输入
 * @param {{runId: string, threshold: number, mode?: string, overwrite?: boolean, skipDuplicateCheck?: boolean,
 *          plannedOids?: Record<string,string>}} opts
 *   overwrite：属性已有不同值时覆盖（采纳属性候选时用）；skipDuplicateCheck：新对象不查重（采纳疑似重复候选时用）；
 *   plannedOids：ref → 新对象 oid（采纳对象候选时沿用候选里记下的 oid）。
 */
export async function planIngest(ctx, input, opts) {
  const { schema, store } = ctx;
  const { objects, links, ops, proposals, source } = validateInput(input);
  const { runId, threshold } = opts;
  const mode = opts.mode ?? AUTO;
  const working = new Map(); // oid → 本次涉及的对象（含将要新建的）
  const states = new Map(); // ref → {status: landed|candidate|rejected, type, oid, name}
  const candidates = [];
  const rejected = [];
  const reject = (r) => rejected.push(compact(r));
  const typeName = (t) => schema.types[t]?.name ?? t;

  const entryOf = (found) => {
    const { object, row, type } = found;
    if (!working.has(object.oid)) {
      working.set(object.oid, {
        type, oid: object.oid, record_id: row.record_id, row, created: false, values: {}, prov: [], links: {}, confidence: null,
        verifies: new Set(), linkVerifies: [],
        obj: { ...object, aliases: [...object.aliases], properties: { ...object.properties } },
      });
    }
    return working.get(object.oid);
  };
  const newEntry = (type, oid, name, key) => {
    const e = { type, oid, record_id: null, row: null, created: true, values: key ? { 'sys.key': key } : {}, prov: [], links: {}, confidence: null,
      verifies: new Set(), linkVerifies: [],
      obj: { oid, name, key: key ?? null, aliases: [], properties: {}, confidence: null, source_count: 0, link_verified: {} } };
    working.set(oid, e);
    return e;
  };
  /** 记一条溯源；kind 为 'object' 时这条溯源刷新对象的核实时间，为 {link, to} 时刷新这条关系的核实时间。 */
  const addProv = (entry, op, field, value, summary, confidence, evidence, verify = 'object') => {
    if (verify === 'object') entry.verifies.add(summary);
    else if (verify) entry.linkVerifies.push({ ...verify, summary });
    entry.prov.push(compact({
      summary, oid: entry.oid, op: [mode === MANUAL ? '采纳候选' : op], field, value: value === undefined ? undefined : fmt(value),
      source_kind: [source.kind], source_url: source.url, excerpt: evidence, confidence, mode: [mode], run_id: runId,
    }));
    entry.confidence = Math.max(entry.confidence ?? 0, confidence);
  };
  const addCandidate = (c) => candidates.push(c);
  const candidateRow = ({ summary, kind, reason, suspect, content, confidence, evidence }) => compact({
    summary, kind: [kind], reason: [reason], suspect, confidence, excerpt: evidence, source_url: source.url,
    content: JSON.stringify({ ...content, source: { kind: source.kind, url: source.url } }), status: ['待确认'], run_id: runId,
  });
  /** 按 oid 读对象；不存在时返回 null。 */
  const load = async (oid) => {
    if (working.has(oid)) return working.get(oid);
    try {
      return entryOf(await store.findByOid(oid));
    } catch (e) {
      if (e.code === ErrorCode.NOT_FOUND) return null;
      throw e;
    }
  };

  /**
   * 待办查重（设计 12.1）：输入里这一项经 dedupe.same_link 关联的对象（ref 或 oid）都已落地时，
   * 在同样关联了它们的已有对象里找标题相似度 ≥ min 的；没有关联对象时不查重。
   */
  async function similarByLink(o, dedupe) {
    const def = schema.links?.[dedupe.same_link];
    const ends = links.flatMap((l) => {
      if (l?.type === dedupe.same_link && l.from === o.ref) return [l.to];
      if (l?.type === def?.inverse && l.to === o.ref) return [l.from];
      return [];
    });
    const ids = [];
    for (const x of ends) {
      const st = states.get(x);
      const e = st ? (st.status === 'landed' ? working.get(st.oid) : null) : /^[a-z]{2,8}_[0-9a-z]{8}$/.test(x) ? await load(x) : null;
      if (e?.record_id) ids.push({ id: e.record_id });
    }
    if (!ids.length) return null;
    const rows = await store.table(o.type).list({ logic: 'and', conditions: [[`link.${dedupe.same_link}`, 'intersects', ids]] });
    const [best] = rankCandidates({ name: o.name, aliases: o.aliases ?? [] }, rows.map((r) => store.toObject(o.type, r)).filter(store.active), { min: dedupe.min ?? 0.8, top: 1 });
    return best?.record ?? null;
  }

  // 本 run 之前已经写过的溯源摘要（重跑同一输入时用来去重）
  const prevProv = new Set((await store.system('provenance').findBy('run_id', runId)).map((r) => store.readSystem('provenance', r).summary));
  const report = { objects: [], unchanged: [], links: [] };
  const reconfirms = []; // {entry, summary, item}：去重后还在的才算再确认
  const keysInRun = new Map(); // 类型 + 标识 → 本次新建的 oid，同一输入里两项算出同一个标识时只建一个

  // 人员消歧：要新建、没给 open_id 的人员，一次批量搜索（每次最多 20 个名字）
  const people = new Map();
  const toSearch = [];
  for (const o of objects) {
    const spec = keySpecOf(schema, o?.type);
    if (!needsUserSearch(spec) || o.match !== 'new' || o.properties?.[spec.from] !== undefined) continue;
    if (!(await load(opts.plannedOids?.[o.ref] ?? plannedOid(schema.types[o.type].prefix, runId, o.ref)))) toSearch.push(o.name);
  }
  if (toSearch.length) for (const [n, r] of await searchPeople(ctx.run, toSearch)) people.set(n, r);

  // 一、对象：按相似度查重的类型（待办）放在最后，它要用到关联对象的落地结果
  const order = [...objects.entries()].sort(([, a], [, b]) => Number(!!dedupeSpecOf(schema, a.type)) - Number(!!dedupeSpecOf(schema, b.type)));
  const position = new Map(objects.map((o, i) => [o.ref, i]));
  for (const [i, o] of order) {
    const at = `objects[${i}]`;
    const typeDef = schema.types[o.type];
    if (!typeDef) {
      reject({ item: at, ref: o.ref, code: 'schema_violation', message: `类型「${o.type}」不在 schema 里，可用：${Object.keys(schema.types).join('、')}；需要新类型时写进 schema_proposals` });
      states.set(o.ref, { status: 'rejected', type: o.type, oid: null, name: o.name });
      continue;
    }
    const evidence = o.evidence ?? source.excerpt;
    const props = {};
    for (const [k, v] of Object.entries(o.properties ?? {})) {
      const def = typeDef.properties?.[k];
      if (!def) {
        reject({ item: at, ref: o.ref, field: k, code: 'schema_violation', message: `${o.type} 没有属性「${k}」，可用：${Object.keys(typeDef.properties ?? {}).join('、') || '无'}；需要时写进 schema_proposals` });
        continue;
      }
      const c = coerceProperty(def, v);
      if (!c.ok) {
        reject({ item: at, ref: o.ref, field: k, code: def.type === 'select' ? 'schema_violation' : 'invalid_value', message: `${o.type}.${k}：${c.message}${def.type === 'select' ? '；确实是新选项时写进 schema_proposals（kind 新选项）' : ''}` });
        continue;
      }
      props[k] = { def, raw: v, ...c };
    }

    // 唯一标识
    const spec = keySpecOf(schema, o.type);
    let itemKey = null;
    let person = null; // 人员搜索没有唯一命中时的结果
    if (needsUserSearch(spec)) {
      const def = typeDef.properties[spec.from];
      if (props[spec.from]) itemKey = props[spec.from].display;
      else if (o.match === 'new' && people.has(o.name.trim())) {
        const r = people.get(o.name.trim());
        if (r.open_id) {
          itemKey = r.open_id;
          props[spec.from] = { def, raw: r.open_id, ...coerceProperty(def, r.open_id) };
        } else person = r;
      }
    } else if (spec) {
      const { key, parsed } = computeKey(spec, { name: o.name, properties: Object.fromEntries(Object.entries(props).map(([k, p]) => [k, p.display])) });
      itemKey = key;
      // 按模板从名称拆出的属性（如 mysql:payment_db 的资源类型和标识）补进空属性；单选按选项名不区分大小写对上
      for (const [k, v] of Object.entries(parsed ?? {})) {
        const def = typeDef.properties?.[k];
        if (!def || props[k]) continue;
        const value = def.type === 'select' ? (def.options ?? []).map((x) => (typeof x === 'string' ? x : x.name)).find((n) => n.toLowerCase() === v.toLowerCase()) : v;
        const c = value === undefined ? { ok: false } : coerceProperty(def, value);
        if (c.ok) props[k] = { def, raw: value, ...c };
      }
    }
    const validProps = Object.fromEntries(Object.entries(props).map(([k, p]) => [k, p.raw]));
    const item = { ...o, properties: validProps };

    // 目标对象：已有 oid，或本次（含之前中断的同一 run）新建的对象
    let target = null;
    let oid;
    let matchByKey = false;
    if (o.match === 'new') {
      oid = opts.plannedOids?.[o.ref] ?? plannedOid(typeDef.prefix, runId, o.ref);
      target = await load(oid);
      if (!target && itemKey) {
        const inRun = keysInRun.get(`${o.type}\n${itemKey}`);
        const hit = inRun ? working.get(inRun) : await store.findByKey(o.type, itemKey).then((h) => h && entryOf(h));
        if (hit) {
          target = hit;
          oid = hit.oid;
          matchByKey = true;
          item.match = oid;
        }
      }
      if (!target && spec && !itemKey && mode !== MANUAL) {
        const reason = person ? REASON.PERSON : REASON.NO_KEY;
        const note = person
          ? person.error ? `人员搜索失败：${person.error}` : person.hits.length ? `同名 ${person.hits.length}${person.more ? '+' : ''} 人，待选` : '飞书里搜不到同名的人'
          : '算不出唯一标识';
        addCandidate({ ref: o.ref, row: candidateRow({ summary: `新建 ${typeName(o.type)}：${o.name}（${note}）`, kind: '对象', reason, content: { kind: 'object', oid, item, ...(person ? { people: person } : {}) }, confidence: o.confidence, evidence }) });
        states.set(o.ref, { status: 'candidate', type: o.type, oid, name: o.name });
        continue;
      }
    } else {
      let matchType;
      try {
        matchType = typeOfOid(schema, o.match);
      } catch (e) {
        reject({ item: at, ref: o.ref, code: 'invalid_args', message: e.message });
        states.set(o.ref, { status: 'rejected', type: o.type, oid: null, name: o.name });
        continue;
      }
      if (matchType !== o.type) {
        reject({ item: at, ref: o.ref, code: 'invalid_args', message: `match ${o.match} 是 ${matchType}，和 type ${o.type} 不符` });
        states.set(o.ref, { status: 'rejected', type: o.type, oid: null, name: o.name });
        continue;
      }
      target = await load(o.match);
      if (!target) {
        reject({ item: at, ref: o.ref, code: 'not_found', message: `找不到对象 ${o.match}` });
        states.set(o.ref, { status: 'rejected', type: o.type, oid: o.match, name: o.name });
        continue;
      }
      oid = target.oid;
      if (itemKey && mode !== MANUAL) {
        const holder = target.obj.key ? null : await store.findByKey(o.type, itemKey);
        if ((target.obj.key && target.obj.key !== itemKey) || (holder && holder.object.oid !== oid)) {
          const other = target.obj.key ? `${oid} 的标识是 ${target.obj.key}` : `标识 ${itemKey} 属于 ${holder.object.oid}`;
          addCandidate({ ref: o.ref, row: candidateRow({ summary: `对象 ${typeName(o.type)}：${o.name}（标识冲突：算出 ${itemKey}，${other}）`, kind: '对象', reason: REASON.KEY_CONFLICT, suspect: holder?.object.oid ?? oid, content: { kind: 'object', oid, item, key: itemKey, existing_key: target.obj.key ?? null, key_holder: holder?.object.oid ?? null }, confidence: o.confidence, evidence }) });
          states.set(o.ref, { status: 'candidate', type: o.type, oid, name: o.name });
          continue;
        }
      }
    }

    if (o.confidence < threshold) {
      addCandidate({ ref: o.ref, row: candidateRow({ summary: `对象 ${typeName(o.type)}：${o.name}`, kind: '对象', reason: REASON.LOW, suspect: o.match === 'new' ? null : oid, content: { kind: 'object', oid, item }, confidence: o.confidence, evidence }) });
      states.set(o.ref, { status: 'candidate', type: o.type, oid, name: o.name });
      continue;
    }
    const dedupe = dedupeSpecOf(schema, o.type);
    if (!target && !opts.skipDuplicateCheck && dedupe) {
      const dup = await similarByLink(o, dedupe);
      if (dup) {
        addCandidate({ ref: o.ref, row: candidateRow({ summary: `新建 ${typeName(o.type)}：${o.name}（疑似重复 ${dup.oid}）`, kind: '对象', reason: REASON.DUP, suspect: dup.oid, content: { kind: 'object', oid, item }, confidence: o.confidence, evidence }) });
        states.set(o.ref, { status: 'candidate', type: o.type, oid, name: o.name });
        continue;
      }
    }
    // 「名称或别名完全相同」查重：没有声明 key 的类型，以及标识没命中的 PSM、资源这类（口头说法撞上已有对象的别名，
    // 多半是同一个对象）；人员以 open_id 为准（同名不同人很常见），待办走上面的相似度查重
    if (!target && !opts.skipDuplicateCheck && !dedupe && !needsUserSearch(spec)) {
      const dup = (await store.similar(o.type, { name: o.name, aliases: o.aliases ?? [] })).find((c) => c.exact);
      if (dup) {
        addCandidate({ ref: o.ref, row: candidateRow({ summary: `新建 ${typeName(o.type)}：${o.name}（疑似重复 ${dup.record.oid}）`, kind: '对象', reason: REASON.DUP, suspect: dup.record.oid, content: { kind: 'object', oid, item }, confidence: o.confidence, evidence }) });
        states.set(o.ref, { status: 'candidate', type: o.type, oid, name: o.name });
        continue;
      }
    }

    const created = !target;
    // 之前中断的同一 run 已经建好的对象：补记新建溯源（已记过的去重时丢掉）
    const createdInRun = !created && o.match === 'new' && !matchByKey;
    if (!target) {
      target = newEntry(o.type, oid, o.name, itemKey);
      if (itemKey) keysInRun.set(`${o.type}\n${itemKey}`, oid);
    }
    const changes = [];
    // 已有对象还没有标识（P4a 之前建的）时补上；标识冲突已在前面拦下
    if (!created && itemKey && !target.obj.key) {
      target.obj.key = itemKey;
      target.values['sys.key'] = itemKey;
      changes.push('key');
      addProv(target, '设属性', 'key', itemKey, `${oid}.key = ${itemKey}`, o.confidence, evidence);
    }
    // 别名：名称不同的说法都并入别名，查重时更准
    const known = new Set([target.obj.name, ...target.obj.aliases].map(normalize));
    const added = [o.name, ...(o.aliases ?? [])].map((a) => a.trim()).filter((a) => {
      const n = normalize(a);
      if (!n || known.has(n)) return false;
      known.add(n);
      return true;
    });
    if (added.length) {
      target.obj.aliases.push(...added);
      target.values['sys.aliases'] = target.obj.aliases.join('\n');
      changes.push('aliases');
      if (!created) addProv(target, '设属性', 'aliases', added, `${oid}.aliases += ${added.join('、')}`, o.confidence, evidence);
    }
    // 属性：只填空；已有不同值时进候选（采纳属性候选时覆盖）。多选：新值是已有值的子集算已有，否则候选里给并集
    for (const [k, p] of Object.entries(props)) {
      const cur = target.obj.properties[k];
      if (!isEmptyValue(cur) && coveredBy(p.def, cur, p.display)) continue;
      if (!isEmptyValue(cur) && !opts.overwrite) {
        const old = displayOf(p.def, cur);
        const value = unionValue(p.def, cur, p.display);
        addCandidate({ ref: `${o.ref}.${k}`, row: candidateRow({ summary: `属性 ${oid}.${k}：${fmt(old)} → ${fmt(value)}`, kind: '属性', reason: REASON.CONFLICT, suspect: oid, content: { kind: 'property', oid, type: o.type, property: k, old, value: p.def.type === 'select' && p.def.multiple ? value : p.raw }, confidence: o.confidence, evidence }) });
        continue;
      }
      target.obj.properties[k] = p.display;
      target.values[`prop.${k}`] = p.write;
      changes.push(k);
      if (!created) addProv(target, '设属性', k, p.display, `${oid}.${k} = ${fmt(p.display)}`, o.confidence, evidence);
    }
    if (created || createdInRun) {
      const shown = target.obj.properties;
      addProv(target, '新建', '', Object.keys(shown).length ? shown : target.obj.name, `${oid} 新建 ${typeName(o.type)}：${target.obj.name}`, o.confidence, evidence);
    }
    target.confidence = Math.max(target.confidence ?? 0, o.confidence);
    states.set(o.ref, { status: 'landed', type: o.type, oid, name: target.obj.name });
    const by = matchByKey ? { match_by: 'key' } : {};
    if (created) report.objects.push({ ref: o.ref, oid, name: target.obj.name, created: true });
    else if (changes.length) report.objects.push({ ref: o.ref, oid, name: target.obj.name, created: false, changes, ...by });
    else {
      report.unchanged.push({ ref: o.ref, oid, name: target.obj.name, ...by });
      // 已存在的对象被再次提到：再确认（本 run 新建的对象不算，重跑时也不会多写）
      const summary = `${oid} 再确认`;
      if (!createdInRun && !target.created && !target.prov.some((p) => p.summary === summary)) {
        addProv(target, '再确认', '', undefined, summary, o.confidence, evidence);
        reconfirms.push({ entry: target, summary, item: { ref: o.ref, oid, name: target.obj.name } });
      }
    }
  }
  const byInput = (a, b) => position.get(a.ref) - position.get(b.ref);
  report.objects.sort(byInput);
  report.unchanged.sort(byInput);

  // 二、关系
  for (const [i, l] of links.entries()) {
    const at = `links[${i}]`;
    let key = l.type;
    let ends = [l.from, l.to];
    if (!schema.links?.[key]) {
      const inv = Object.entries(schema.links ?? {}).find(([, d]) => d.inverse === key);
      if (inv) {
        key = inv[0];
        ends = [l.to, l.from];
      }
    }
    const def = schema.links?.[key];
    if (!def) {
      reject({ item: at, code: 'schema_violation', message: `关系「${l.type}」不在 schema 里，可用：${Object.keys(schema.links ?? {}).join('、')}（也可用反向名）；需要时写进 schema_proposals` });
      continue;
    }
    const resolved = [];
    let bad = null;
    for (const x of ends) {
      const st = states.get(x);
      if (st) {
        resolved.push(st);
        continue;
      }
      let t;
      try {
        t = typeOfOid(schema, x);
      } catch {
        bad = `「${x}」既不是本次输入的 ref，也不是有效的 oid`;
        break;
      }
      const e = await load(x);
      resolved.push(e ? { status: 'landed', type: e.type, oid: e.oid, name: e.obj.name } : { status: 'missing', type: t, oid: x, name: null });
    }
    if (bad) {
      reject({ item: at, code: 'invalid_args', message: bad });
      continue;
    }
    const [from, to] = resolved;
    const dropped = resolved.find((e) => e.status === 'rejected');
    if (dropped) {
      reject({ item: at, code: 'endpoint_rejected', message: `端点「${dropped.name}」本身被拒绝了，关系不写` });
      continue;
    }
    if (from.type !== def.from || to.type !== def.to) {
      reject({ item: at, code: 'schema_violation', message: `关系 ${key} 是 ${def.from} → ${def.to}，收到 ${from.type} → ${to.type}` });
      continue;
    }
    if (from.oid && from.oid === to.oid) {
      reject({ item: at, code: 'invalid_args', message: `关系 ${key} 的两端是同一个对象 ${from.oid}` });
      continue;
    }
    const evidence = l.evidence ?? source.excerpt;
    const end = (e) => ({ type: e.type, oid: e.oid, name: e.name });
    const summary = `关系 ${from.name ?? from.oid} —${def.name}→ ${to.name ?? to.oid}`;
    const content = { kind: 'link', link: key, from: end(from), to: end(to) };
    if (from.status !== 'landed' || to.status !== 'landed') {
      addCandidate({ ref: at, row: candidateRow({ summary, kind: '关系', reason: REASON.ENDPOINT, content, confidence: l.confidence, evidence }) });
      continue;
    }
    if (l.confidence < threshold) {
      addCandidate({ ref: at, row: candidateRow({ summary, kind: '关系', reason: REASON.LOW, content, confidence: l.confidence, evidence }) });
      continue;
    }
    const source_ = working.get(from.oid);
    const target = working.get(to.oid);
    const col = `link.${key}`;
    const current = new Set(CELL.readLink(source_.row?.cells[col]));
    source_.links[col] ??= [];
    if (source_.links[col].includes(to.oid)) continue;
    if (target.record_id && current.has(target.record_id)) {
      // 已存在的关系：再确认；本 run 加上的关系（重跑时）不算
      const summ = `${from.oid}.${key} 再确认 ${to.oid}`;
      if (prevProv.has(`${from.oid}.${key} += ${to.oid}`) || source_.prov.some((p) => p.summary === summ)) continue;
      addProv(source_, '再确认', key, to.oid, summ, l.confidence, evidence, { link: key, to: to.oid });
      reconfirms.push({ entry: source_, summary: summ, item: { item: at, type: key, from: from.oid, to: to.oid } });
      continue;
    }
    source_.links[col].push(to.oid);
    addProv(source_, '加关系', key, to.oid, `${from.oid}.${key} += ${to.oid}`, l.confidence, evidence, { link: key, to: to.oid });
    report.links.push({ item: at, type: key, from: from.oid, to: to.oid });
  }

  // 三、变更操作：一律进候选，accept 后执行（设计 12.2）
  /** ref 或 oid → {status, type, oid, name, entry}；不认识时返回 {bad}。 */
  const resolveEnd = async (x) => {
    const st = states.get(x);
    if (st) return { ...st, entry: st.status === 'landed' ? working.get(st.oid) : null };
    try {
      typeOfOid(schema, x);
    } catch {
      return { bad: `「${x}」既不是本次输入的 ref，也不是有效的 oid` };
    }
    const e = await load(x);
    return e ? { status: 'landed', type: e.type, oid: e.oid, name: e.obj.name, entry: e } : { status: 'missing', oid: x };
  };
  /** 关系名可以写反向名：返回正向的 {key, def, swapped}。 */
  const linkDef = (type) => {
    if (schema.links?.[type]) return { key: type, def: schema.links[type], swapped: false };
    const inv = Object.entries(schema.links ?? {}).find(([, d]) => d.inverse === type);
    return inv ? { key: inv[0], def: inv[1], swapped: true } : null;
  };
  /** from 端当前是否关联着 to 端（都已落地时）。 */
  const linked = (fromEnd, toEnd, key) => !!(fromEnd.entry?.row && toEnd.entry?.record_id
    && CELL.readLink(fromEnd.entry.row.cells[`link.${key}`]).includes(toEnd.entry.record_id));
  const endView = (e) => ({ type: e.type, oid: e.oid, name: e.name });
  for (const [i, op] of ops.entries()) {
    const at = `ops[${i}]`;
    const evidence = op.evidence ?? source.excerpt;
    const fail = (code, message) => reject({ item: at, code, message });
    const ends = async (list) => {
      const out = [];
      for (const x of list) {
        const e = await resolveEnd(x);
        if (e.bad) return fail('invalid_args', e.bad), null;
        if (e.status === 'rejected') return fail('endpoint_rejected', `端点「${e.name}」本身被拒绝了，变更不写`), null;
        if (e.status === 'missing') return fail('not_found', `找不到对象 ${e.oid}`), null;
        out.push(e);
      }
      return out;
    };
    const change = (summary, suspect, content) => addCandidate({ ref: at, row: candidateRow({ summary, kind: '变更', reason: REASON.CHANGE, suspect, content: { kind: 'change', ...content }, confidence: op.confidence, evidence }) });

    if (op.op === 'set_status') {
      const [e] = (await ends([op.oid])) ?? [];
      if (!e) continue;
      if (e.status !== 'landed') {
        fail('not_found', `对象「${e.name}」还没落地，不能改状态`);
        continue;
      }
      const property = op.property ?? 'status';
      const def = schema.types[e.type].properties?.[property];
      if (!def || def.type !== 'select') {
        fail('schema_violation', `${e.type} 没有单选属性「${property}」`);
        continue;
      }
      const c = coerceProperty(def, op.value);
      if (!c.ok) {
        fail('schema_violation', `${e.type}.${property}：${c.message}`);
        continue;
      }
      const cur = e.entry.obj.properties[property];
      if (!isEmptyValue(cur) && sameValue(def, cur, c.display)) {
        fail('no_change', `${e.name} 的${def.name}已经是「${fmt(c.display)}」，不用改`);
        continue;
      }
      const old = displayOf(def, cur);
      change(`改状态 ${e.name}.${def.name}：${old === null ? '空' : fmt(old)} → ${fmt(c.display)}`, e.oid,
        { op: 'set_status', oid: e.oid, type: e.type, property, old, value: c.display });
      continue;
    }

    const ld = linkDef(op.type);
    if (!ld) {
      fail('schema_violation', `关系「${op.type}」不在 schema 里，可用：${Object.keys(schema.links ?? {}).join('、')}（也可用反向名）`);
      continue;
    }
    const { key, def, swapped } = ld;
    if (op.op === 'unlink') {
      const got = await ends(swapped ? [op.to, op.from] : [op.from, op.to]);
      if (!got) continue;
      const [from, to] = got;
      if (from.type !== def.from || to.type !== def.to) {
        fail('schema_violation', `关系 ${key} 是 ${def.from} → ${def.to}，收到 ${from.type} → ${to.type}`);
        continue;
      }
      if (!linked(from, to, key)) {
        fail('not_found', `关系 ${from.name} —${def.name}→ ${to.name} 不存在，不用解除`);
        continue;
      }
      change(`解除关系 ${from.name} —${def.name}→ ${to.name}`, from.oid, { op: 'unlink', link: key, from: endView(from), to: endView(to) });
      continue;
    }

    // replace：固定 keep 一端，把另一端从 old（省略时为现有全部）换成 new
    let keepSide = op.keep.from ? 'from' : 'to';
    if (swapped) keepSide = keepSide === 'from' ? 'to' : 'from';
    const varSide = keepSide === 'from' ? 'to' : 'from';
    const got = await ends([op.keep.from ?? op.keep.to, op.new, ...(op.old ? [op.old] : [])]);
    if (!got) continue;
    const [keep, next, old] = got;
    if (keep.status !== 'landed') {
      fail('not_found', `固定端「${keep.name}」还没落地，不能替换`);
      continue;
    }
    const wrong = [[keep, keepSide], [next, varSide], ...(old ? [[old, varSide]] : [])].find(([e, side]) => e.type !== def[side]);
    if (wrong) {
      fail('schema_violation', `关系 ${key} 是 ${def.from} → ${def.to}，「${wrong[0].name}」是 ${wrong[0].type}，不能放在 ${wrong[1]} 端`);
      continue;
    }
    if (old && !(keepSide === 'from' ? linked(keep, old, key) : linked(old, keep, key))) {
      fail('not_found', `「${keep.name}」和「${old.name}」之间没有关系 ${key}，不用替换`);
      continue;
    }
    const role = keepSide === 'from' ? def.name : def.inverse_name;
    change(`替换 ${keep.name} 的${role}：${old ? old.name : '现有全部'} → ${next.name}`, keep.oid,
      { op: 'replace', link: key, keep: { side: keepSide, ...endView(keep) }, old: old ? endView(old) : null, new: endView(next) });
  }

  // 四、schema 提案：按标题找已有提案，同一 run 不重复计数
  const proposalPlan = [];
  const proposalsTable = store.system('proposals');
  const byTitle = new Map();
  for (const p of proposals) {
    const example = `[${runId}] ${p.example ?? p.evidence ?? source.excerpt ?? ''}`.trim();
    let entry = byTitle.get(p.title);
    if (!entry) {
      const [row] = await proposalsTable.findBy('title', p.title);
      entry = row
        ? { record_id: row.record_id, existing: store.readSystem('proposals', row), values: null, add: [] }
        : { record_id: null, existing: null, values: compact({ title: p.title, kind: [p.kind], definition: p.definition === undefined ? undefined : fmt(p.definition), reason: p.reason, status: ['待处理'] }), add: [] };
      byTitle.set(p.title, entry);
      proposalPlan.push(entry);
    }
    if (!(entry.existing?.examples ?? '').includes(`[${runId}]`) && !entry.add.some((e) => e.startsWith(`[${runId}]`))) entry.add.push(example);
  }

  // 五、去重（重跑同一 run）并定稿
  const prevCand = new Map((await store.system('candidates').findBy('run_id', runId)).map((r) => [store.readSystem('candidates', r).summary, r.record_id]));
  const creates = {};
  const updates = {};
  const linkWrites = {};
  const provenance = [];
  const nowMs = ctx.now?.() ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  for (const e of working.values()) {
    e.prov = e.prov.filter((p) => !prevProv.has(p.summary));
    provenance.push(...e.prov);
    const fresh = new Set(e.prov.map((p) => p.summary));
    // 核实时间：只跟着去重后还在的溯源刷新，重跑同一 run 不刷新
    if (e.created || [...e.verifies].some((s) => fresh.has(s))) e.values['sys.verified_at'] = nowMs;
    const linkVerifies = e.linkVerifies.filter((v) => fresh.has(v.summary));
    if (linkVerifies.length) {
      const cache = Object.fromEntries(Object.entries(e.obj.link_verified ?? {}).map(([k, v]) => [k, { ...v }]));
      for (const v of linkVerifies) (cache[v.link] ??= {})[v.to] = nowIso;
      e.values['sys.link_verified'] = formatLinkCache(cache);
    }
    const touched = e.prov.length || Object.keys(e.values).length;
    if (e.created) {
      (creates[e.type] ??= []).push({
        oid: e.oid,
        values: compact({ 'sys.name': e.obj.name, 'sys.oid': e.oid, 'sys.state': [ACTIVE], ...e.values, 'sys.confidence': e.confidence, 'sys.source_count': e.prov.length }),
      });
    } else if (touched) {
      (updates[e.type] ??= {})[e.record_id] = {
        ...e.values,
        'sys.confidence': Math.max(e.obj.confidence ?? 0, e.confidence ?? 0),
        'sys.source_count': (e.obj.source_count ?? 0) + e.prov.length,
      };
    }
    for (const [col, oids] of Object.entries(e.links)) if (oids.length) (linkWrites[e.type] ??= []).push({ oid: e.oid, col, oids });
  }
  const candidateRows = candidates.map((c) => ({ ...c, record_id: prevCand.get(c.row.summary) ?? null }));
  const recordOf = new Map([...working.values()].filter((e) => e.record_id).map((e) => [e.oid, e.record_id]));
  const kept = new Set(provenance.map((p) => p.summary));
  const reconfirmed = { objects: [], links: [] };
  for (const r of reconfirms) if (kept.has(r.summary)) (r.item.type ? reconfirmed.links : reconfirmed.objects).push(r.item);

  return {
    run_id: runId,
    creates, updates, linkWrites, recordOf,
    candidates: candidateRows,
    provenance,
    proposals: proposalPlan,
    report: { ...report, reconfirmed, rejected },
  };
}

/**
 * 按计划串行写入。任何一步失败都停下，报出失败的步骤和已完成的步骤。
 * @returns {Promise<object>} 输出给调用方的结果
 */
export async function executePlan(ctx, plan) {
  const { store } = ctx;
  const done = [];
  const step = async (name, fn) => {
    try {
      await fn();
    } catch (e) {
      throw new OntologyError(e.code ?? ErrorCode.LARK_ERROR, `写入在「${name}」这一步失败：${e.message}。已完成：${done.join('、') || '无'}。重跑同一输入是幂等的`);
    }
    done.push(name);
  };
  const recordOf = new Map(plan.recordOf);

  await step('新建对象', async () => {
    for (const [type, list] of Object.entries(plan.creates)) {
      const ids = await store.table(type).batchCreate(list.map((x) => x.values));
      list.forEach((x, i) => recordOf.set(x.oid, ids[i]));
    }
  });
  await step('更新对象', async () => {
    for (const [type, map] of Object.entries(plan.updates)) await store.table(type).batchUpdate(map);
  });
  await step('写关系', async () => {
    // 关联单元格是整列覆盖：写前重新读一次当前列表，取并集后写回
    for (const [type, list] of Object.entries(plan.linkWrites)) {
      const table = store.table(type);
      const rows = new Map((await table.getMany(list.map((x) => recordOf.get(x.oid)))).map((r) => [r.record_id, r]));
      const updates = {};
      for (const { oid, col, oids } of list) {
        const rec = recordOf.get(oid);
        const ids = new Set(CELL.readLink(rows.get(rec)?.cells[col]));
        for (const t of oids) ids.add(recordOf.get(t));
        (updates[rec] ??= {})[col] = CELL.writeLink([...ids]);
      }
      await table.batchUpdate(updates);
    }
  });
  const fresh = plan.candidates.filter((c) => !c.record_id);
  await step('写候选', async () => {
    const ids = fresh.length ? await store.system('candidates').batchCreate(fresh.map((c) => c.row)) : [];
    fresh.forEach((c, i) => (c.record_id = ids[i]));
  });
  await step('写溯源', async () => {
    if (plan.provenance.length) await store.system('provenance').batchCreate(plan.provenance);
  });
  await step('写 schema 提案', async () => {
    const table = store.system('proposals');
    for (const p of plan.proposals) {
      if (!p.add.length) continue;
      if (p.record_id) {
        const examples = [p.existing.examples, ...p.add].filter(Boolean).join('\n');
        await table.batchUpdate({ [p.record_id]: { count: (p.existing.count ?? 0) + p.add.length, examples } });
      } else {
        [p.record_id] = await table.batchCreate([{ ...p.values, examples: p.add.join('\n'), count: p.add.length }]);
      }
    }
  });
  return summarize(plan, false);
}

/** 计划或写入结果 → 输出。 */
export function summarize(plan, dryRun) {
  const { objects, unchanged, links, reconfirmed, rejected } = plan.report;
  return {
    run_id: plan.run_id,
    ...(dryRun ? { dry_run: true } : {}),
    written: { objects, links },
    unchanged,
    reconfirmed,
    candidates: plan.candidates.map((c) => compact({ item: c.ref, reason: c.row.reason[0], summary: c.row.summary, suspect: c.row.suspect, record_id: c.record_id })),
    proposals: plan.proposals.map((p) => compact({
      title: p.existing?.title ?? p.values.title,
      record_id: p.record_id,
      count: (p.existing?.count ?? 0) + p.add.length,
      action: !p.add.length ? 'unchanged' : p.existing ? 'counted' : 'created',
    })),
    rejected,
  };
}
