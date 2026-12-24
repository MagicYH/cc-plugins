// 多维表格读写。对外按 config/tables.json 的英文名读写普通对象，调用方不接触字段 ID 和单元格格式。
//
// 用到的命令（按 lark-cli 1.0.101 的帮助、内嵌说明和实际请求核实）：
// - 列表：`base +record-list --format json --limit 200 --offset N [--filter-json F] [--sort-json S]`
//   返回 data = {data: [[单元格...]], field_id_list, record_id_list, has_more}，单元格顺序同 field_id_list。
// - 单条新建 / 更新：`base +record-upsert [--record-id R] --json '<字段ID→值>'`，
//   新建返回 data = {record: {record_id_list: ["recX"]}, created: true}。
// - 批量新建：`base +record-batch-create --json '{"create_records":[...]}'`，返回 data.record_id_list。
// - 批量更新：`base +record-batch-update --json '{"update_records":{"<记录ID>":{...}}}'`，不检查记录是否存在。
// - 删除：`base +record-delete --record-id R --yes`。
// 每批最多 200 条。同一张表并行写会报 1254291，所以每次写都持有写锁，批次之间串行。
// 飞书的写入是异步生效的，刚写完立刻读可能还是旧值，不要靠马上读回来确认。

import { ButlerError, ErrorCode } from './errors.js';
import { formatExact, parseTime } from './time.js';

const PAGE_LIMIT = 200;
const BATCH_LIMIT = 200;
/** 单个命令行参数的系统上限是 128 KB，留出余量。 */
const BATCH_BYTES = 100_000;

/** 字段类型：url 是 text 的一种样式，单独区分是因为读出来的格式不同。 */
const kindOf = (def) => (def.style?.type === 'url' ? 'url' : def.type);

function readText(v) {
  if (typeof v === 'string') return v;
  // 富文本 / 链接可能以对象或数组返回，取其中的文字
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : x?.text ?? x?.link ?? '')).join('');
  return v.text ?? v.link ?? String(v);
}

function readUrl(v) {
  const item = Array.isArray(v) ? v[0] : v;
  if (item && typeof item === 'object') return item.link ?? item.text ?? '';
  const text = String(item ?? '');
  return /^\[.*\]\((.*)\)$/s.exec(text)?.[1] ?? text;
}

function readDate(v) {
  if (typeof v === 'number') return v;
  return /^\d+$/.test(v) ? Number(v) : parseTime(v);
}

/** 平台单元格 → 普通值。空单元格是 null；复选框没有空状态，没勾就是 false。 */
export function readCell(def, v) {
  const kind = kindOf(def);
  if (kind === 'checkbox') return v === true || v === 'true';
  if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) return null;
  switch (kind) {
    case 'number': return Number.isFinite(Number(v)) ? Number(v) : null;
    case 'datetime': return readDate(v);
    case 'select': return Array.isArray(v) ? v[0] : v;
    case 'url': return readUrl(v) || null;
    default: return readText(v) || null;
  }
}

/** 校验一个要写入的值，返回规范化后的普通值；空串当作 null。不合法时抛 invalid_args。 */
function checkValue(tableName, def, value) {
  const bad = (need) => new ButlerError(ErrorCode.INVALID_ARGS, `「${tableName}」的「${def.name}」需要${need}，收到：${JSON.stringify(value)}`);
  if (value === null || value === '') return def.type === 'checkbox' ? false : null;
  switch (def.type) {
    case 'number':
      if (!Number.isFinite(value)) throw bad('数字');
      return value;
    case 'datetime':
      if (!Number.isFinite(value)) throw bad('毫秒时间戳');
      return value;
    case 'checkbox':
      if (typeof value !== 'boolean') throw bad('布尔值');
      return value;
    case 'select': {
      const names = def.options.map((o) => o.name);
      if (!names.includes(value)) throw bad(` ${names.join(' / ')} 之一`);
      return value;
    }
    default:
      if (typeof value !== 'string') throw bad('文本');
      return value;
  }
}

/**
 * 校验并规范化一行要写入的值：undefined 的键跳过，null 和空串表示清空，不认识的键报错。
 * @param {{name: string, fields: object}} tableDef 模板里的表定义
 */
export function normalizeRow(tableDef, values) {
  const out = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    const def = tableDef.fields[key];
    if (!def) throw new ButlerError(ErrorCode.INTERNAL, `「${tableDef.name}」没有字段 ${key}`);
    out[key] = checkValue(tableDef.name, def, value);
  }
  return out;
}

const writeCell = (def, v) => (def.type === 'select' && v !== null ? [v] : v);

/** 每种字段类型支持的筛选操作。 */
const OPERATORS = {
  text: ['==', '!=', 'contains', 'empty', 'non_empty'],
  select: ['==', '!=', 'in', 'not_in', 'empty', 'non_empty'],
  number: ['==', '!=', '>', '>=', '<', '<=', 'empty', 'non_empty'],
  checkbox: ['=='],
  datetime: ['>', '<', 'empty', 'non_empty'],
};

/**
 * 规范化筛选条件。
 * @typedef {[string, string, any?]} Condition [英文名, 操作, 值]
 * @param {Condition[]|{logic: 'and'|'or', conditions: Condition[]}} where 数组表示全部满足
 */
export function normalizeWhere(tableDef, where) {
  const { logic, conditions } = Array.isArray(where) ? { logic: 'and', conditions: where } : where;
  for (const [key, op] of conditions) {
    const def = tableDef.fields[key];
    if (!def) throw new ButlerError(ErrorCode.INTERNAL, `「${tableDef.name}」没有字段 ${key}`);
    if (!OPERATORS[def.type].includes(op)) {
      throw new ButlerError(ErrorCode.INTERNAL, `「${def.name}」不支持筛选操作 ${op}，可用：${OPERATORS[def.type].join(' ')}`);
    }
  }
  return { logic, conditions };
}

/** 普通筛选条件 → 平台的 tuple 条件。 */
function toFilter(tableDef, fieldIds, where) {
  const { logic, conditions } = normalizeWhere(tableDef, where);
  return {
    logic,
    conditions: conditions.map(([key, op, value]) => {
      const id = fieldIds[key];
      const { type } = tableDef.fields[key];
      if (op === 'empty' || op === 'non_empty') return [id, op];
      if (type === 'select') {
        return [id, op === '==' || op === 'in' ? 'intersects' : 'disjoint', Array.isArray(value) ? value : [value]];
      }
      if (type === 'datetime') return [id, op, `ExactDate(${formatExact(value)})`];
      return [id, op === 'contains' ? 'intersects' : op, value];
    }),
  };
}

/** 切成多批：每批不超过 200 条，也不超过命令行参数的长度上限。 */
function batches(items) {
  const out = [];
  let size = Infinity;
  for (const item of items) {
    const bytes = Buffer.byteLength(JSON.stringify(item));
    if (size + bytes > BATCH_BYTES || out.at(-1)?.length >= BATCH_LIMIT) {
      out.push([]);
      size = 0;
    }
    out.at(-1).push(item);
    size += bytes;
  }
  return out;
}

/**
 * 一行：{record_id, ...模板里的全部英文名}，空单元格为 null。
 * @typedef {{record_id: string} & Record<string, any>} Row
 */

/**
 * @param {import('./lark.js').LarkRunner} run
 * @param {string} baseToken
 * @param {import('./config.js').TableConfig} table
 * @param {{name: string, fields: object}} tableDef 模板里的表定义
 * @param {(fn: () => any) => Promise<any>} withWriteLock
 */
export function createTable(run, baseToken, table, tableDef, withWriteLock) {
  const base = ['--base-token', baseToken, '--table-id', table.table_id];
  const keys = Object.keys(tableDef.fields);

  const toCells = (values) => Object.fromEntries(
    Object.entries(normalizeRow(tableDef, values)).map(([key, v]) => [table.fields[key], writeCell(tableDef.fields[key], v)]),
  );

  function toRow(recordId, fieldIds, cells) {
    const row = { record_id: recordId };
    for (const key of keys) {
      const at = fieldIds.indexOf(table.fields[key]);
      row[key] = readCell(tableDef.fields[key], at === -1 ? null : cells[at]);
    }
    return row;
  }

  return {
    /**
     * 读满足条件的行，条件在服务端筛选。
     * @param {Parameters<typeof normalizeWhere>[1]} [where] 省略时读全表
     * @param {{sort?: [string, 'asc'|'desc'][], limit?: number}} [options]
     * @returns {Promise<Row[]>}
     */
    async list(where, { sort, limit = Infinity } = {}) {
      const extra = [];
      if (where) extra.push('--filter-json', JSON.stringify(toFilter(tableDef, table.fields, where)));
      if (sort) extra.push('--sort-json', JSON.stringify(sort.map(([key, dir]) => ({ field: table.fields[key], desc: dir === 'desc' }))));
      const rows = [];
      while (rows.length < limit) {
        const size = Math.min(PAGE_LIMIT, limit - rows.length);
        const data = await run(['base', '+record-list', ...base, '--format', 'json', '--limit', String(size), '--offset', String(rows.length), ...extra]);
        const page = data?.data ?? [];
        page.forEach((cells, i) => rows.push(toRow(data.record_id_list[i], data.field_id_list, cells)));
        if (!page.length || !(data.has_more ?? page.length === size)) break;
      }
      return rows;
    },

    /** @returns {Promise<string>} 新记录 ID */
    async create(values) {
      const json = JSON.stringify(toCells(values));
      const data = await withWriteLock(() => run(['base', '+record-upsert', ...base, '--json', json]));
      const id = data?.record?.record_id_list?.[0];
      if (!id) throw new ButlerError(ErrorCode.LARK_ERROR, `写入「${tableDef.name}」后没有返回记录 ID：${JSON.stringify(data)}`);
      return id;
    },

    /** @returns {Promise<string[]>} 新记录 ID，顺序同输入 */
    async createMany(valuesList) {
      const records = valuesList.map(toCells);
      return withWriteLock(async () => {
        const ids = [];
        for (const part of batches(records)) {
          const data = await run(['base', '+record-batch-create', ...base, '--json', JSON.stringify({ create_records: part })]);
          ids.push(...(data?.record_id_list ?? []));
        }
        return ids;
      });
    },

    /** 只改传入的字段；值为 null 表示清空。 */
    async update(recordId, values) {
      const cells = toCells(values);
      if (!Object.keys(cells).length) return;
      await withWriteLock(() => run(['base', '+record-upsert', ...base, '--record-id', recordId, '--json', JSON.stringify(cells)]));
    },

    /** @param {({record_id: string} & Record<string, any>)[]} updates 每项只改传入的字段 */
    async updateMany(updates) {
      const entries = updates.map(({ record_id: id, ...values }) => [id, toCells(values)]).filter(([, cells]) => Object.keys(cells).length);
      await withWriteLock(async () => {
        for (const part of batches(entries)) {
          await run(['base', '+record-batch-update', ...base, '--json', JSON.stringify({ update_records: Object.fromEntries(part) })]);
        }
      });
    },

    async remove(recordId) {
      await withWriteLock(() => run(['base', '+record-delete', ...base, '--record-id', recordId, '--yes']));
    },
  };
}

/**
 * 表格仓库：{chats, shadows, todos, mine, runs}，每项接口见 createTable。
 * @param {import('./lark.js').LarkRunner} run 业务命令传 Bot 身份的 runner
 */
export function createTables(run, config, template, withWriteLock) {
  return Object.fromEntries(Object.entries(template.tables).map(
    ([key, def]) => [key, createTable(run, config.base_token, config.tables[key], def, withWriteLock)],
  ));
}
