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

import { InboxError, ErrorCode } from './errors.js';
import { TABLE_KEYS } from './config.js';

/** 从多维表格链接或 token 里取 base token。 */
export function parseBaseToken(input) {
  const m = /\/base\/([A-Za-z0-9]+)/.exec(input ?? '');
  if (m) return m[1];
  if (/^[A-Za-z0-9]+$/.test(input ?? '')) return input;
  throw new InboxError(ErrorCode.INVALID_ARGS, `--bind 需要多维表格链接或 token，收到：${input}`);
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
    else if (typeof found.type === 'string' && found.type !== def.type) {
      conflicts.push(`「${def.name}」应为 ${def.type}，实际是 ${found.type}`);
    } else fields[key] = found.id;
  }
  return { fields, missing, conflicts };
}

async function listTables(run, baseToken) {
  const { tables = [] } = await run(['base', '+table-list', '--base-token', baseToken]);
  return tables;
}

async function listFields(run, baseToken, tableId) {
  const { fields = [] } = await run(['base', '+field-list', '--base-token', baseToken, '--table-id', tableId]);
  return fields;
}

/** 确保一张表的字段齐全：缺的补建，同名不同类型报错。 */
async function ensureFields(run, baseToken, tableId, tableDef) {
  const first = matchFields(tableDef.fields, await listFields(run, baseToken, tableId));
  if (first.conflicts.length) {
    throw new InboxError(ErrorCode.CONFIG_INCOMPLETE, `「${tableDef.name}」里的列类型不对：${first.conflicts.join('；')}`);
  }
  if (!first.missing.length) return first.fields;
  const defs = first.missing.map((key) => tableDef.fields[key]);
  await run(['base', '+field-create', '--base-token', baseToken, '--table-id', tableId, '--json', JSON.stringify(defs)]);
  const second = matchFields(tableDef.fields, await listFields(run, baseToken, tableId));
  if (second.missing.length) {
    throw new InboxError(ErrorCode.CONFIG_INCOMPLETE,
      `「${tableDef.name}」补建后仍缺字段：${second.missing.map((k) => tableDef.fields[k].name).join('、')}`);
  }
  return second.fields;
}

/** 在已有 base 里确保 4 张表都在（缺的新建），返回各表的 table_id 和字段 ID。 */
export async function ensureTables(run, baseToken, template) {
  let existing = await listTables(run, baseToken);
  const tables = {};
  for (const key of TABLE_KEYS) {
    const def = template.tables[key];
    let table = existing.find((t) => t.name === def.name);
    if (!table) {
      await run(['base', '+table-create', '--base-token', baseToken, '--name', def.name, '--fields', JSON.stringify(Object.values(def.fields))]);
      existing = await listTables(run, baseToken);
      table = existing.find((t) => t.name === def.name);
      if (!table) throw new InboxError(ErrorCode.LARK_ERROR, `新建数据表「${def.name}」后在 base 里找不到它`);
    }
    tables[key] = { table_id: table.id, fields: await ensureFields(run, baseToken, table.id, def) };
  }
  return tables;
}

/**
 * 新建（bindTo 为空，名称默认取模板的 base_name）或绑定多维表格。
 * @returns {Promise<{base_token: string, url: string|null, tables: object}>}
 */
export async function provision(run, template, { bindTo, name } = {}) {
  let baseToken;
  let url = null;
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
  const tables = await ensureTables(run, baseToken, template);
  return { base_token: baseToken, url, tables };
}
