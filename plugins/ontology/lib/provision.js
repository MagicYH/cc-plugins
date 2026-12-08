// 按 schema 新建或绑定多维表格：每个类型一张对象表，加候选、schema 提案、溯源、问题记录四张系统表。只增不删。
//
// 用到的命令（lark-cli 1.0.100，沿用 feishu-inbox 的实测，关联字段按 ontology 的 P0 实测）：
// - 建 base 和首表：`base +base-create --name N --time-zone Asia/Shanghai --table-name T --fields '<字段数组>'`，
//   token 取 data.base.base_token，链接取 data.base.url。首个字段为主字段。
// - 建表：`base +table-create --base-token B --name T --fields '<字段数组>'`。
// - 查表：`base +table-list` → data.tables = [{id, name}]；查字段：`base +field-list` → data.fields =
//   [{id, name, type, link_table?, bidirectional?}]。
// - 补字段：`base +field-create --base-token B --table-id T --json '<字段数组>'`。
// - 单选列补选项：`base +field-update --base-token B --table-id T --field-id F --yes --json '<完整字段定义>'`，PUT 语义，
//   要带上已有选项；已有记录的取值不受影响（P4a 实测）。写入不在选项里的单选值会报 800030005，所以要先补选项。
// - 关联字段分两步：先建好所有表拿到 table_id，再建关联列。跨表关系建成双向关联
//   {"type":"link","link_table":<to>,"bidirectional":true,"bidirectional_link_field_name":<反向名>}，
//   飞书自动在 to 表生成反向列并双向同步；同表关系建成单向关联（同表双向不会生成反向列，P0 实测）。

import { OntologyError, ErrorCode } from './errors.js';

/** 从多维表格链接或 token 里取 base token。 */
export function parseBaseToken(input) {
  const m = /\/base\/([A-Za-z0-9]+)/.exec(input ?? '');
  if (m) return m[1];
  if (/^[A-Za-z0-9]+$/.test(input ?? '')) return input;
  throw new OntologyError(ErrorCode.INVALID_ARGS, `需要多维表格链接或 token，收到：${input}`);
}

/**
 * 纯函数：按字段名把模板字段对到已有字段。
 * @returns {{fields: Record<string,string>, missing: string[], conflicts: string[]}}
 */
export function matchFields(templateFields, existing) {
  const byName = new Map(existing.map((f) => [f.name, f]));
  const fields = {};
  const missing = [];
  const conflicts = [];
  for (const [key, def] of Object.entries(templateFields)) {
    const found = byName.get(def.name);
    if (!found) missing.push(key);
    else if (typeof found.type === 'string' && found.type !== def.type) conflicts.push(`「${def.name}」应为 ${def.type}，实际是 ${found.type}`);
    else fields[key] = found.id;
  }
  return { fields, missing, conflicts };
}

/**
 * 纯函数：模板里有、已有单选列里没有的选项（只增不删，按名称比较）。
 * @returns {object[]} 缺的选项定义
 */
export function missingOptions(def, existing) {
  if (def.type !== 'select' || existing?.type !== 'select') return [];
  const have = new Set((existing.options ?? []).map((o) => o.name));
  return (def.options ?? []).filter((o) => !have.has(o.name));
}

/**
 * 在已有 base 里确保所有表和字段都在，缺的补建；同名不同类型报错。
 * @param {ReturnType<import('./schema.js').buildTemplates>} templates
 * @returns {Promise<{types: object, system: object, created: {tables: string[], fields: string[]}}>}
 */
export async function ensureBase(run, baseToken, templates) {
  const base = ['--base-token', baseToken];
  const created = { tables: [], fields: [], options: [] };
  let tables = (await run(['base', '+table-list', ...base])).tables ?? [];
  const fieldCache = new Map();
  const listFields = async (tableId, fresh = false) => {
    if (fresh || !fieldCache.has(tableId)) {
      fieldCache.set(tableId, (await run(['base', '+field-list', ...base, '--table-id', tableId])).fields ?? []);
    }
    return fieldCache.get(tableId);
  };

  /** 确保表存在且普通字段齐全，返回 {table_id, fields}。 */
  async function ensurePlain(name, plain) {
    let table = tables.find((t) => t.name === name);
    if (!table) {
      await run(['base', '+table-create', ...base, '--name', name, '--fields', JSON.stringify(Object.values(plain))]);
      tables = (await run(['base', '+table-list', ...base])).tables ?? [];
      table = tables.find((t) => t.name === name);
      if (!table) throw new OntologyError(ErrorCode.LARK_ERROR, `新建数据表「${name}」后在 base 里找不到它`);
      created.tables.push(name);
    }
    const first = matchFields(plain, await listFields(table.id));
    if (first.conflicts.length) {
      throw new OntologyError(ErrorCode.CONFIG_INCOMPLETE, `「${name}」里的列不符合要求：${first.conflicts.join('；')}`);
    }
    await ensureOptions(name, table.id, plain);
    if (!first.missing.length) return { table_id: table.id, fields: first.fields };
    await run(['base', '+field-create', ...base, '--table-id', table.id, '--json', JSON.stringify(first.missing.map((k) => plain[k]))]);
    created.fields.push(...first.missing.map((k) => `${name}.${plain[k].name}`));
    const second = matchFields(plain, await listFields(table.id, true));
    if (second.missing.length) {
      throw new OntologyError(ErrorCode.CONFIG_INCOMPLETE, `「${name}」补建后仍缺字段：${second.missing.map((k) => plain[k].name).join('、')}`);
    }
    return { table_id: table.id, fields: second.fields };
  }

  /** 已有单选列缺的选项补上：带上已有选项整列更新。 */
  async function ensureOptions(name, tableId, plain) {
    const fields = await listFields(tableId);
    let changed = false;
    for (const def of Object.values(plain)) {
      const found = fields.find((f) => f.name === def.name);
      const missing = missingOptions(def, found);
      if (!missing.length) continue;
      const options = [...found.options.map(({ name: n, hue }) => ({ name: n, ...(hue ? { hue } : {}) })), ...missing];
      await run(['base', '+field-update', ...base, '--table-id', tableId, '--field-id', found.id, '--yes', '--json',
        JSON.stringify({ name: def.name, type: 'select', multiple: found.multiple ?? def.multiple ?? false, options })]);
      created.options.push(`${name}.${def.name}: ${missing.map((o) => o.name).join('、')}`);
      changed = true;
    }
    if (changed) await listFields(tableId, true);
  }

  const types = {};
  for (const [type, t] of Object.entries(templates.objects)) types[type] = await ensurePlain(t.name, t.plain);
  const system = {};
  for (const [key, t] of Object.entries(templates.system)) system[key] = await ensurePlain(t.name, t.fields);

  // 第二步：关联列。已存在的检查类型和指向；缺的建上。
  for (const [type, t] of Object.entries(templates.objects)) {
    const tableId = types[type].table_id;
    for (const link of t.links) {
      const toId = types[link.to].table_id;
      const fields = await listFields(tableId);
      const found = fields.find((f) => f.name === link.def.name);
      if (found) {
        if (found.type !== 'link' || (found.link_table && found.link_table !== toId)) {
          throw new OntologyError(ErrorCode.CONFIG_INCOMPLETE, `「${t.name}」的列「${link.def.name}」应为指向「${templates.objects[link.to].name}」的关联`);
        }
        continue;
      }
      if (link.def.bidirectional) {
        const clash = (await listFields(toId)).find((f) => f.name === link.def.bidirectional_link_field_name);
        if (clash) {
          throw new OntologyError(ErrorCode.CONFIG_INCOMPLETE,
            `「${templates.objects[link.to].name}」已有列「${clash.name}」，无法生成关系 ${link.linkKey} 的反向列，请改 inverse_name 或改掉这一列`);
        }
      }
      await run(['base', '+field-create', ...base, '--table-id', tableId, '--json', JSON.stringify([{ ...link.def, link_table: toId }])]);
      created.fields.push(`${t.name}.${link.def.name}`);
      await listFields(tableId, true);
      if (link.def.bidirectional) {
        await listFields(toId, true);
        created.fields.push(`${templates.objects[link.to].name}.${link.def.bidirectional_link_field_name}`);
      }
    }
  }

  // 第三步：记下关联列的字段 ID（正向列在本表，跨表反向列在 to 表上、由飞书生成）。
  for (const [type, t] of Object.entries(templates.objects)) {
    const fields = await listFields(types[type].table_id);
    const cols = [
      ...t.links.map((l) => ({ key: l.key, name: l.def.name })),
      ...t.reverse.map((r) => ({ key: r.key, name: r.name, from: r.from })),
    ];
    for (const col of cols) {
      const found = fields.find((f) => f.name === col.name && f.type === 'link');
      if (!found) {
        throw new OntologyError(ErrorCode.CONFIG_INCOMPLETE, `「${t.name}」里找不到关联列「${col.name}」${col.from ? '（应由飞书自动生成的反向列）' : ''}`);
      }
      types[type].fields[col.key] = found.id;
    }
  }
  return { types, system, created };
}

/**
 * 新建（bindTo 为空）或绑定多维表格，然后 ensureBase。
 * @returns {Promise<{base_token: string, url: string|null, types: object, system: object, created: object}>}
 */
export async function provision(run, schema, templates, { bindTo, name, url: knownUrl = null } = {}) {
  let baseToken;
  let url = knownUrl;
  if (bindTo) {
    baseToken = parseBaseToken(bindTo);
    if (/^https?:\/\//.test(bindTo)) url = bindTo;
  } else {
    const [firstType] = Object.keys(templates.objects);
    const first = templates.objects[firstType];
    const data = await run([
      'base', '+base-create', '--name', name || schema.base_name || 'Ontology', '--time-zone', 'Asia/Shanghai',
      '--table-name', first.name, '--fields', JSON.stringify(Object.values(first.plain)),
    ]);
    baseToken = data?.base?.base_token ?? data?.base?.app_token ?? data?.base_token ?? null;
    url = data?.base?.url ?? null;
    if (!baseToken) throw new OntologyError(ErrorCode.LARK_ERROR, `新建多维表格后取不到 base_token：${JSON.stringify(data)}`);
  }
  const result = await ensureBase(run, baseToken, templates);
  if (!bindTo) result.created.tables.unshift(templates.objects[Object.keys(templates.objects)[0]].name);
  return { base_token: baseToken, url, ...result };
}
