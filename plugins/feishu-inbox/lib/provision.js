// 新建或绑定多维表格「群消息助理」，确保 4 张表和模板里的字段都在。
//
// 用到的命令（按 lark-cli 1.0.100 help 与源码核实）：
// - 建 base 和首表：`base +base-create --name N --time-zone Asia/Shanghai --table-name T --fields '<字段数组>'`，
//   token 取 data.base.base_token（源码也兼容 app_token）。
// - 建表：`base +table-create --base-token B --name T --fields '<字段数组>'`，首个字段为主字段。
// - 查表：`base +table-list --base-token B` → data.tables = [{id, name}]。
// - 查字段：`base +field-list --base-token B --table-id T` → data.fields = [{id, name, type}]。
// - 补字段：`base +field-create --base-token B --table-id T --json '<字段数组>'`。
// - 链接：新建时取 +base-create 返回的 data.base.url；绑定时取 --bind 传入的链接。不调用 `+base-get`，
//   它要求额外的 base:app:read 权限。
// - 按标题查找：`base +title-resolve --title N`（user 身份，需要 search:docs:read）。唯一命中返回
//   data = {title, base_token, url}；多个命中返回 data.candidates = [{title, base_token, url, ...}]；
//   没命中时报错。它是关键词搜索，这里只认标题完全相同的结果。
//
// 映射（mapping）：历史表格的表名、列名和模板不同时，用 {<表key>: {table: <表名或 table_id>, fields: {<字段key>: <列名>}}}
// 指定对应关系；没映射的按模板名字匹配，缺的按模板补建。

import { InboxError, ErrorCode } from './errors.js';
import { TABLE_KEYS } from './config.js';

/** 从多维表格链接或 token 里取 base token。 */
export function parseBaseToken(input) {
  const m = /\/base\/([A-Za-z0-9]+)/.exec(input ?? '');
  if (m) return m[1];
  if (/^[A-Za-z0-9]+$/.test(input ?? '')) return input;
  throw new InboxError(ErrorCode.INVALID_ARGS, `需要多维表格链接或 token，收到：${input}`);
}

/**
 * 纯函数：按字段名把模板字段对到已有字段。fieldMap 指定某些字段 key 对应的已有列名，没指定的用模板名。
 * @returns {{fields: Record<string,string>, missing: string[], conflicts: string[], unknown: string[]}}
 *   unknown 是 fieldMap 里指定了、但表里找不到的列
 */
export function matchFields(templateFields, existing, fieldMap = {}) {
  const byName = new Map(existing.map((f) => [f.name, f]));
  const fields = {};
  const missing = [];
  const conflicts = [];
  const unknown = [];
  for (const [key, def] of Object.entries(templateFields)) {
    const name = fieldMap[key] ?? def.name;
    const found = byName.get(name);
    if (!found) (fieldMap[key] ? unknown : missing).push(key);
    else if (typeof found.type === 'string' && found.type !== def.type) {
      conflicts.push(`「${name}」应为 ${def.type}，实际是 ${found.type}`);
    } else fields[key] = found.id;
  }
  return { fields, missing, conflicts, unknown };
}

/** 校验 mapping 的形状：只能引用模板里有的表 key 和字段 key。 */
export function validateMapping(mapping, template) {
  if (mapping === undefined || mapping === null) return {};
  if (typeof mapping !== 'object' || Array.isArray(mapping)) {
    throw new InboxError(ErrorCode.INVALID_ARGS, '--mapping 需要 JSON 对象：{<表key>: {table, fields: {<字段key>: <列名>}}}');
  }
  for (const [key, m] of Object.entries(mapping)) {
    const def = template.tables[key];
    if (!def) throw new InboxError(ErrorCode.INVALID_ARGS, `--mapping 里的表 ${key} 不存在，可用：${TABLE_KEYS.join(', ')}`);
    for (const f of Object.keys(m?.fields ?? {})) {
      if (!def.fields[f]) {
        throw new InboxError(ErrorCode.INVALID_ARGS, `--mapping 里 ${key}.fields.${f} 不存在，可用：${Object.keys(def.fields).join(', ')}`);
      }
    }
  }
  return mapping;
}

async function listTables(run, baseToken) {
  const { tables = [] } = await run(['base', '+table-list', '--base-token', baseToken]);
  return tables;
}

async function listFields(run, baseToken, tableId) {
  const { fields = [] } = await run(['base', '+field-list', '--base-token', baseToken, '--table-id', tableId]);
  return fields;
}

/** 确保一张表的字段齐全：缺的按模板补建，同名不同类型或映射到不存在的列报错。 */
async function ensureFields(run, baseToken, table, tableDef, fieldMap = {}) {
  const first = matchFields(tableDef.fields, await listFields(run, baseToken, table.id), fieldMap);
  const problems = [
    ...first.conflicts,
    ...first.unknown.map((k) => `映射的列「${fieldMap[k]}」不存在`),
  ];
  if (problems.length) {
    throw new InboxError(ErrorCode.CONFIG_INCOMPLETE, `「${table.name}」里的列不符合要求：${problems.join('；')}`);
  }
  if (!first.missing.length) return first.fields;
  const defs = first.missing.map((key) => tableDef.fields[key]);
  await run(['base', '+field-create', '--base-token', baseToken, '--table-id', table.id, '--json', JSON.stringify(defs)]);
  const second = matchFields(tableDef.fields, await listFields(run, baseToken, table.id), fieldMap);
  if (second.missing.length) {
    throw new InboxError(ErrorCode.CONFIG_INCOMPLETE,
      `「${table.name}」补建后仍缺字段：${second.missing.map((k) => tableDef.fields[k].name).join('、')}`);
  }
  return second.fields;
}

/** 按映射（表名或 table_id）或模板表名找表。 */
function findTable(tables, def, target) {
  if (target) return tables.find((t) => t.id === target || t.name === target);
  return tables.find((t) => t.name === def.name);
}

/** 在已有 base 里确保 4 张表都在（缺的新建），返回各表的 table_id 和字段 ID。 */
export async function ensureTables(run, baseToken, template, mapping = {}) {
  let existing = await listTables(run, baseToken);
  const tables = {};
  for (const key of TABLE_KEYS) {
    const def = template.tables[key];
    const target = mapping[key]?.table;
    let table = findTable(existing, def, target);
    if (!table && target) {
      throw new InboxError(ErrorCode.CONFIG_INCOMPLETE, `映射的数据表「${target}」在多维表格里不存在`);
    }
    if (!table) {
      await run(['base', '+table-create', '--base-token', baseToken, '--name', def.name, '--fields', JSON.stringify(Object.values(def.fields))]);
      existing = await listTables(run, baseToken);
      table = findTable(existing, def);
      if (!table) throw new InboxError(ErrorCode.LARK_ERROR, `新建数据表「${def.name}」后在 base 里找不到它`);
    }
    tables[key] = { table_id: table.id, fields: await ensureFields(run, baseToken, table, def, mapping[key]?.fields) };
  }
  return tables;
}

/**
 * 只读：列出 base 里所有表和字段，并按模板（和可选 mapping）给出匹配结果，供 agent 拟映射。
 */
export async function inspectBase(run, baseToken, template, mapping = {}) {
  const tables = [];
  for (const t of await listTables(run, baseToken)) {
    tables.push({ id: t.id, name: t.name, fields: (await listFields(run, baseToken, t.id)).map((f) => ({ id: f.id, name: f.name, type: f.type })) });
  }
  const match = {};
  const used = new Set();
  for (const key of TABLE_KEYS) {
    const def = template.tables[key];
    const table = findTable(tables, def, mapping[key]?.table);
    const entry = { template_name: def.name, table: table ? { id: table.id, name: table.name } : null };
    if (table) {
      used.add(table.id);
      const r = matchFields(def.fields, table.fields, mapping[key]?.fields);
      const nameOf = Object.fromEntries(table.fields.map((f) => [f.id, f.name]));
      entry.matched = Object.fromEntries(Object.entries(r.fields).map(([k, id]) => [k, nameOf[id]]));
      entry.missing = r.missing.map((k) => ({ key: k, name: def.fields[k].name, type: def.fields[k].type }));
      entry.conflicts = r.conflicts;
      entry.unknown = r.unknown.map((k) => ({ key: k, mapped_to: mapping[key].fields[k] }));
    } else {
      entry.missing = Object.entries(def.fields).map(([k, d]) => ({ key: k, name: d.name, type: d.type }));
    }
    match[key] = entry;
  }
  return {
    base_token: baseToken,
    tables,
    match,
    unmatched_tables: tables.filter((t) => !used.has(t.id)).map((t) => ({ id: t.id, name: t.name })),
  };
}

/**
 * 按标题找已有多维表格（只认标题完全相同的）。查不了（缺 search:docs:read 权限等）时返回 skipped，不抛错。
 * @returns {Promise<{candidates: {title: string, base_token: string, url: string|null}[], skipped?: string}>}
 */
export async function discoverBase(run, title) {
  let data;
  try {
    data = await run(['base', '+title-resolve', '--title', title]);
  } catch (e) {
    const msg = String(e.message ?? e);
    if (/No Base matched/i.test(msg)) return { candidates: [] };
    if (/missing_scope|search:docs:read/.test(msg)) return { candidates: [], skipped: '缺少 search:docs:read 权限' };
    return { candidates: [], skipped: msg };
  }
  const rows = Array.isArray(data?.candidates) ? data.candidates : data?.base_token ? [data] : [];
  return {
    candidates: rows
      .filter((r) => (r.title ?? '').trim() === title && r.base_token)
      .map((r) => ({ title: r.title, base_token: r.base_token, url: r.url ?? null })),
  };
}

/**
 * 新建（bindTo 为空，名称默认取模板的 base_name）或绑定多维表格，按 mapping 对齐表和字段。
 * @returns {Promise<{base_token: string, url: string|null, tables: object}>}
 */
export async function provision(run, template, { bindTo, name, url: knownUrl = null, mapping = {} } = {}) {
  let baseToken;
  let url = knownUrl;
  if (bindTo) {
    baseToken = parseBaseToken(bindTo);
    if (/^https?:\/\//.test(bindTo)) url = bindTo;
  } else {
    const first = template.tables[TABLE_KEYS[0]];
    const created = await run([
      'base', '+base-create', '--name', name || template.base_name, '--time-zone', 'Asia/Shanghai',
      '--table-name', first.name, '--fields', JSON.stringify(Object.values(first.fields)),
    ]);
    baseToken = created?.base?.base_token ?? created?.base?.app_token ?? created?.base_token ?? null;
    url = created?.base?.url ?? null;
    if (!baseToken) {
      throw new InboxError(ErrorCode.LARK_ERROR, `新建多维表格后取不到 base_token：${JSON.stringify(created)}`);
    }
  }
  const tables = await ensureTables(run, baseToken, template, mapping);
  return { base_token: baseToken, url, tables };
}
