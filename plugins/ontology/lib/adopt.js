// schema 提案的一键采纳和拒绝（P3）。
//
// 提案「定义」是 ingest 时原样写进提案表的 JSON（见 ontology-extract 技能），按种类有三种写法：
// - 新类型：{"<类型key>": {name, prefix, properties}}，也可以外面包一层 {"types": {...}}
// - 新属性：{"type": "<已有或同批新增的类型key>", "properties": {"<属性key>": {name, type, ...}}}
// - 新关系：{"<关系key>": {from, to, name, inverse, inverse_name}}，也可以外面包一层 {"links": {...}}
// - 新选项：{"type": "<类型key>", "property": "<单选/多选属性key>", "options": ["新选项", ...]}，给已有选项列追加选项
//
// adopt 的步骤：读提案 → 解析定义 → 合并进 schema（只加不改：key 已存在且定义相同算已存在，不同报冲突）→
// 整体 validateSchema → 备份并原子写入 ontology.json → provision 补建表、字段、关联 → 提案状态改为「已采纳」。
// provision 失败时把 ontology.json 写回原样，提案状态不变；飞书里已经建好的表或列保留（只增不删），修正后重跑会复用。
// 一次采纳多条提案时全部成功或全部不改。

import { readFileSync, writeFileSync, renameSync, copyFileSync } from 'node:fs';
import { OntologyError, ErrorCode } from './errors.js';
import { validateSchema, buildTemplates } from './schema.js';
import { apply } from './commands/init.js';

const PENDING = '待处理';
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * 提案定义 → 统一结构 {types: {key: def}, properties: [{type, key, def}], links: {key: def}}。
 * 格式不对时抛 invalid_args。
 */
export function normalizeDefinition(kind, definition) {
  let def = definition;
  if (typeof def === 'string') {
    try {
      def = JSON.parse(def);
    } catch {
      throw new OntologyError(ErrorCode.INVALID_ARGS, '「定义」不是合法 JSON');
    }
  }
  if (!isObj(def)) throw new OntologyError(ErrorCode.INVALID_ARGS, '「定义」需要 JSON 对象');
  const entries = (obj, what) => {
    if (!isObj(obj) || !Object.keys(obj).length) throw new OntologyError(ErrorCode.INVALID_ARGS, `「定义」里没有${what}`);
    for (const [k, v] of Object.entries(obj)) if (!isObj(v)) throw new OntologyError(ErrorCode.INVALID_ARGS, `${what}「${k}」的定义需要对象`);
    return obj;
  };
  switch (kind) {
    case '新类型':
      return { types: entries(def.types ?? def, '类型'), properties: [], links: {}, options: [] };
    case '新属性':
      if (typeof def.type !== 'string' || !isObj(def.properties)) {
        throw new OntologyError(ErrorCode.INVALID_ARGS, '新属性的「定义」需要写成 {"type": "<类型key>", "properties": {"<属性key>": {...}}}');
      }
      return {
        types: {},
        properties: Object.entries(entries(def.properties, '属性')).map(([key, d]) => ({ type: def.type, key, def: d })),
        links: {},
        options: [],
      };
    case '新关系':
      return { types: {}, properties: [], links: entries(def.links ?? def, '关系'), options: [] };
    case '新选项': {
      const opts = Array.isArray(def.options) ? def.options.map((o) => (typeof o === 'string' ? o.trim() : '')) : [];
      if (typeof def.type !== 'string' || typeof def.property !== 'string' || !opts.length || opts.some((o) => !o)) {
        throw new OntologyError(ErrorCode.INVALID_ARGS, '新选项的「定义」需要写成 {"type": "<类型key>", "property": "<属性key>", "options": ["选项", ...]}');
      }
      return { types: {}, properties: [], links: {}, options: [{ type: def.type, property: def.property, names: opts }] };
    }
    default:
      throw new OntologyError(ErrorCode.INVALID_ARGS, `种类「${kind}」无法采纳，只能是 新类型 / 新属性 / 新关系 / 新选项`);
  }
}

/**
 * 纯函数：把多条提案合进 schema 的副本，返回 {schema, added, present}；冲突一次报出。
 * 合并顺序：先类型，再属性，最后关系，同一批里的新属性和新关系可以引用同批新增的类型。
 * @param {{record_id: string, kind: string, definition: any}[]} proposals
 */
export function mergeProposals(schema, proposals) {
  const merged = structuredClone(schema);
  merged.links ??= {};
  const added = [];
  const present = [];
  const problems = [];
  const parsed = [];
  for (const p of proposals) {
    try {
      parsed.push({ p, n: normalizeDefinition(p.kind, p.definition) });
    } catch (e) {
      if (!(e instanceof OntologyError)) throw e;
      problems.push(`提案 ${p.record_id}：${e.message}`);
    }
  }
  const put = (p, path, container, key, def) => {
    if (container[key] === undefined) {
      container[key] = def;
      added.push({ proposal: p.record_id, path, definition: def });
    } else if (same(container[key], def)) {
      present.push({ proposal: p.record_id, path });
    } else {
      problems.push(`提案 ${p.record_id}：${path} 已存在且定义不同（一键采纳只加不改，要改已有定义请手动编辑 ontology.json）`);
    }
  };
  for (const { p, n } of parsed) for (const [k, d] of Object.entries(n.types)) put(p, `types.${k}`, merged.types, k, d);
  for (const { p, n } of parsed) {
    for (const { type, key, def } of n.properties) {
      const t = merged.types[type];
      if (!t) {
        problems.push(`提案 ${p.record_id}：类型「${type}」不存在，可用：${Object.keys(merged.types).join('、')}`);
        continue;
      }
      t.properties ??= {};
      put(p, `types.${type}.properties.${key}`, t.properties, key, def);
    }
  }
  for (const { p, n } of parsed) for (const [k, d] of Object.entries(n.links)) put(p, `links.${k}`, merged.links, k, d);
  // 新选项：追加到已有单选/多选属性的 options 末尾；都已存在算已存在
  for (const { p, n } of parsed) {
    for (const { type, property, names } of n.options) {
      const def = merged.types[type]?.properties?.[property];
      if (def?.type !== 'select') {
        problems.push(`提案 ${p.record_id}：${type}.${property} 不是已定义的单选/多选属性`);
        continue;
      }
      const path = `types.${type}.properties.${property}.options`;
      const have = new Set(def.options.map((o) => (typeof o === 'string' ? o : o.name)));
      const fresh = [...new Set(names)].filter((o) => !have.has(o));
      if (!fresh.length) {
        present.push({ proposal: p.record_id, path });
        continue;
      }
      def.options.push(...fresh);
      added.push({ proposal: p.record_id, path, definition: fresh });
    }
  }
  if (problems.length) throw new OntologyError(ErrorCode.INVALID_SCHEMA, problems.join('；'));
  return { schema: merged, added, present };
}

/**
 * 纯函数：新模板对照现有配置，列出 provision 要建的表和列（列名，跨表关系的反向列记在目标表上）。
 */
export function provisionPlan(templates, config) {
  const tables = [];
  const fields = [];
  for (const [type, t] of Object.entries(templates.objects)) {
    const names = {
      ...Object.fromEntries(Object.entries(t.plain).map(([k, d]) => [k, d.name])),
      ...Object.fromEntries(t.links.map((l) => [l.key, l.def.name])),
      ...Object.fromEntries(t.reverse.map((r) => [r.key, r.name])),
    };
    const existing = config.types?.[type];
    if (!existing) {
      tables.push(t.name);
      fields.push(...[...t.links.map((l) => l.key), ...t.reverse.map((r) => r.key)].map((k) => `${t.name}.${names[k]}`));
      continue;
    }
    for (const k of t.keys) if (!existing.fields?.[k]) fields.push(`${t.name}.${names[k]}`);
  }
  return { tables, fields };
}

/** 先写临时文件再改名，避免写到一半留下坏文件。 */
function writeAtomic(path, text) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/** 按 record_id 取提案；缺的报 not_found，非「待处理」的放进 skipped。 */
async function loadProposals(store, ids) {
  if (!ids.length) throw new OntologyError(ErrorCode.INVALID_ARGS, '缺少提案 record_id');
  const rows = await store.system('proposals').getMany(ids);
  const found = new Set(rows.map((r) => r.record_id));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) throw new OntologyError(ErrorCode.NOT_FOUND, `找不到提案：${missing.join('、')}`);
  const all = rows.map((r) => store.readSystem('proposals', r));
  return {
    pending: all.filter((p) => p.status === PENDING),
    skipped: all.filter((p) => p.status !== PENDING).map((p) => ({ record_id: p.record_id, title: p.title, skipped: `状态是「${p.status}」` })),
  };
}

/**
 * schema adopt <提案record_id>... [--dry-run]
 * @param {{schema: object, schemaPath: string, system: object, config: object, store: object}} ctx
 */
export async function adopt(ctx, ids, { dryRun = false } = {}) {
  const { pending, skipped } = await loadProposals(ctx.store, ids);
  if (!pending.length) return { adopted: [], skipped };
  const { schema, added, present } = mergeProposals(ctx.schema, pending);
  validateSchema(schema, ctx.system);
  const templates = buildTemplates(schema, ctx.system);
  const plan = provisionPlan(templates, ctx.config);
  const options = added.filter((a) => a.path.endsWith('.options')).map((a) => `${a.path}: ${a.definition.join('、')}`);
  if (options.length) plan.options = options;
  const summary = { added, already_present: present, provision_plan: plan, skipped };
  if (dryRun) return { dry_run: true, ...summary };

  let backup = null;
  const original = readFileSync(ctx.schemaPath, 'utf8');
  if (added.length) {
    backup = `${ctx.schemaPath}.bak.${new Date().toISOString().replace(/[:.]/g, '-')}`;
    copyFileSync(ctx.schemaPath, backup);
    writeAtomic(ctx.schemaPath, JSON.stringify(schema, null, 2) + '\n');
  }
  let provisioned;
  try {
    provisioned = await apply(ctx, { schema, templates }, { bindTo: ctx.config.base_token, url: ctx.config.url, previous: ctx.config });
  } catch (e) {
    if (backup) writeAtomic(ctx.schemaPath, original);
    const message = `provision 失败，ontology.json 已回滚，提案状态未改：${e.message}。飞书里可能已建好部分表或列（只增不删），修正后重跑 schema adopt 会复用它们`;
    throw new OntologyError(e instanceof OntologyError ? e.code : ErrorCode.LARK_ERROR, message);
  }
  await ctx.store.system('proposals').batchUpdate(Object.fromEntries(pending.map((p) => [p.record_id, { status: ['已采纳'] }])));
  return {
    adopted: pending.map((p) => ({ record_id: p.record_id, title: p.title })),
    ...summary,
    backup,
    created: provisioned.created,
  };
}

/** schema reject <提案record_id>...：只改状态，不动 schema。 */
export async function rejectProposals(ctx, ids) {
  const { pending, skipped } = await loadProposals(ctx.store, ids);
  await ctx.store.system('proposals').batchUpdate(Object.fromEntries(pending.map((p) => [p.record_id, { status: ['已拒绝'] }])));
  return { rejected: pending.map((p) => ({ record_id: p.record_id, title: p.title })), skipped };
}
