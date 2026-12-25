// 新建或绑定多维表格「管家台账」，确保模板里的表和列都在。只有 init 会用到，全部以我的身份执行。
//
// 用到的命令（按 lark-cli 1.0.101 的帮助和实际请求核实）：
// - 建表格和首表：`base +base-create --name N --time-zone Asia/Shanghai --table-name T --fields '<字段数组>'`，
//   token 取 data.base.base_token（源码也兼容 app_token），链接取 data.base.url。
// - 建表：`base +table-create --base-token B --name T --fields '<字段数组>'`，首个字段为主字段。
// - 查表：`base +table-list --base-token B` → data.tables = [{id, name}]。
// - 查列：`base +field-list --base-token B --table-id T` → data.fields = [{id, name, type}]，一次最多 300 列。
// - 补列：`base +field-create --base-token B --table-id T --json '<字段数组>'`。

import { ButlerError, ErrorCode } from './errors.js';

/** 模板里的列 → 飞书的字段定义；mirror 只给本插件看。 */
const fieldJson = ({ mirror, ...def }) => def;

/** 从多维表格链接或 token 里取 base token。 */
export function parseBaseToken(input) {
  const m = /\/base\/([A-Za-z0-9]+)/.exec(input);
  if (m) return m[1];
  if (/^[A-Za-z0-9]+$/.test(input)) return input;
  throw new ButlerError(ErrorCode.INVALID_ARGS, `需要多维表格链接或 token，收到：${input}`);
}

/**
 * 只读：对照模板检查表和列。
 * @returns {Promise<{tables: Record<string, {table_id: string|null, fields: Record<string,string>, missing: string[]}>, conflicts: string[]}>}
 *   missing 是缺的列的英文名；table_id 为 null 表示整张表都没有
 */
export async function inspectBase(run, baseToken, template) {
  const { tables: existing = [] } = await run(['base', '+table-list', '--base-token', baseToken]);
  const tables = {};
  const conflicts = [];
  for (const [key, def] of Object.entries(template.tables)) {
    const tableId = existing.find((t) => t.name === def.name)?.id ?? null;
    const entry = { table_id: tableId, fields: {}, missing: [] };
    tables[key] = entry;
    if (!tableId) {
      entry.missing = Object.keys(def.fields);
      continue;
    }
    const { fields = [] } = await run(['base', '+field-list', '--base-token', baseToken, '--table-id', tableId]);
    const byName = new Map(fields.map((f) => [f.name, f]));
    for (const [name, field] of Object.entries(def.fields)) {
      const found = byName.get(field.name);
      if (!found) entry.missing.push(name);
      else if (found.type !== field.type) conflicts.push(`${def.name}.${field.name}：应为 ${field.type}，实际是 ${found.type}`);
      else entry.fields[name] = found.id;
    }
  }
  return { tables, conflicts };
}

/** 缺的表和列的中文名：整张表缺时只列表名，否则是「表.列」。 */
export function missingNames(inspected, template) {
  return Object.entries(inspected.tables).flatMap(([key, t]) => {
    const def = template.tables[key];
    return t.table_id ? t.missing.map((f) => `${def.name}.${def.fields[f].name}`) : [def.name];
  });
}

/** 是不是本插件建的表格：第一张表和它的首列都在。新建表格时这两样随表格一起建好，后面中断也不受影响。 */
function isOurs(inspected, template) {
  const [key, def] = Object.entries(template.tables)[0];
  const table = inspected.tables[key];
  return Boolean(table.table_id) && !table.missing.includes(Object.keys(def.fields)[0]);
}

/**
 * 补齐已有表格里缺的表和列。先检查完所有表，不是本插件建的（报 invalid_args）或有任何类型冲突，就什么都不改。
 * @returns {Promise<{tables: object|null, added: string[], conflicts: string[]}>} 有冲突时 tables 为 null
 */
export async function alignBase(run, baseToken, template) {
  const before = await inspectBase(run, baseToken, template);
  if (!isOurs(before, template)) {
    const first = Object.values(template.tables)[0];
    throw new ButlerError(ErrorCode.INVALID_ARGS,
      `这个多维表格里没有带「${Object.values(first.fields)[0].name}」列的「${first.name}」表，不是本插件建的「${template.base_name}」，没有做任何改动`);
  }
  if (before.conflicts.length) return { tables: null, added: [], conflicts: before.conflicts };
  const added = missingNames(before, template);
  for (const [key, t] of Object.entries(before.tables)) {
    if (!t.missing.length) continue;
    const def = template.tables[key];
    const fields = JSON.stringify(t.missing.map((name) => fieldJson(def.fields[name])));
    await run(t.table_id
      ? ['base', '+field-create', '--base-token', baseToken, '--table-id', t.table_id, '--json', fields]
      : ['base', '+table-create', '--base-token', baseToken, '--name', def.name, '--fields', fields]);
  }
  const after = added.length ? await inspectBase(run, baseToken, template) : before;
  const still = missingNames(after, template);
  if (still.length) {
    throw new ButlerError(ErrorCode.LARK_ERROR, `补建后仍缺：${still.join('、')}。再执行一次即可继续补齐`);
  }
  const tables = Object.fromEntries(Object.entries(after.tables).map(([key, t]) => [key, { table_id: t.table_id, fields: t.fields }]));
  return { tables, added, conflicts: [] };
}

/** 新建多维表格和第一张表，其余的表由 alignBase 补。 */
export async function createBase(run, template) {
  const first = Object.values(template.tables)[0];
  const data = await run([
    'base', '+base-create', '--name', template.base_name, '--time-zone', 'Asia/Shanghai',
    '--table-name', first.name, '--fields', JSON.stringify(Object.values(first.fields).map(fieldJson)),
  ]);
  const token = data?.base?.base_token ?? data?.base?.app_token;
  if (!token) {
    throw new ButlerError(ErrorCode.LARK_ERROR, `新建多维表格后取不到 base_token：${JSON.stringify(data)}。请先在飞书里找到它，用 --bind 绑定，不要再次新建`);
  }
  return { base_token: token, url: data.base.url ?? null };
}
