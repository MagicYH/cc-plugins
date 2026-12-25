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
//
// 飞书的写入是异步生效的，刚写完立刻读可能还是旧值，下一个命令据此查重就会重复新建。所以新增和更新成功后，
// 在放开写锁前用同样的 +record-list 轮询，看到新值才返回，最多等 CONFIRM_MS。
// 等不到时照常返回成功，只在 stderr 提示：写入已经成功，报失败会让调用方重试、反而写重。
//
// JSON 超过 INLINE_BYTES 时写进临时文件用 `--json @文件` 传。lark-cli 只允许当前目录、/tmp、~/files 下的文件，
// 所以固定用 /tmp，不用系统临时目录（macOS 上不是 /tmp）。

// 群组字段（type 为 group_chat）只给人点击跳转用：值由同一行的群 ID 列（模板里的 mirror）自动带出，调用方不能直接写。
// 写入格式 [{"id": "oc_x"}]，读回 [{id, name}]。飞书明确拒绝时去掉群组值重写，其余内容不能因此丢失。
// 表格里还没有这一列时跳过。

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ButlerError, ErrorCode } from './errors.js';
import { formatDay, parseTime } from './time.js';

const PAGE_LIMIT = 200;
const BATCH_LIMIT = 200;
/** 每批的长度上限。单条就超过时自成一批，不截断。 */
const BATCH_BYTES = 100_000;
/** 单个命令行参数的系统上限是 128 KB，留出余量，更长的走文件。 */
const INLINE_BYTES = 110_000;
/** 写入后最多等多久看到新值，以及轮询间隔（逐次加长，之后保持最后一个）。 */
export const CONFIRM_MS = 10_000;
const CONFIRM_DELAYS_MS = [200, 400, 800, 1000];
/** 一次筛选最多带多少个条件，超过就分批。 */
const FILTER_LIMIT = 50;
/** 单独补群组值时，连续这么多行被拒绝就不再试。 */
const GROUP_GIVE_UP = 3;

/** @typedef {{now: () => number, sleep: (ms: number) => Promise<void>}} Clock */
/** @type {Clock} */
const REAL_CLOCK = { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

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
    case 'group_chat': return [v].flat()[0]?.id ?? null;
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
    if (!def || def.mirror) throw new ButlerError(ErrorCode.INTERNAL, `「${tableDef.name}」没有可写的字段 ${key}`);
    out[key] = checkValue(tableDef.name, def, value);
  }
  return out;
}

/**
 * 写这一行时要带上的群组值：群 ID 这次有改动，或者原来的行还没有群组值。
 * @param {object} [before] 写入前的行，新建时没有
 * @returns {Record<string, string|null>} 群组列的英文名 → 群 ID
 */
export function mirrorGroups(tableDef, values, before) {
  const out = {};
  for (const [key, { mirror }] of Object.entries(tableDef.fields)) {
    if (!mirror) continue;
    if (values[mirror] !== undefined) out[key] = values[mirror];
    else if (before?.[mirror] && !before[key]) out[key] = before[mirror];
  }
  return out;
}

/** 飞书明确拒绝了这次请求，内容没有写入。网络错误、限频、写冲突和服务端错误不算。 */
const rejected = (e) => ['api', 'validation', 'authorization'].includes(e.lark?.type)
  && !['rate_limit', 'conflict', 'server_error'].includes(e.lark.subtype);

function writeCell(def, v) {
  if (v === null) return null;
  if (def.type === 'group_chat') return [{ id: v }];
  return def.type === 'select' ? [v] : v;
}

/**
 * 每种字段类型支持的筛选操作。
 * 时间列只能按天筛：服务端会丢掉 ExactDate 里的时分秒，`>` 返回那天 0 点起的全部记录（lark-cli 的说明与此不符，
 * 以真实表格实测为准）。since_day 返回给定时刻所在北京日期 0 点之后的行，要更精确由调用方再比。
 */
const OPERATORS = {
  text: ['==', '!=', 'contains', 'empty', 'non_empty'],
  select: ['==', '!=', 'in', 'not_in', 'empty', 'non_empty'],
  number: ['==', '!=', '>', '>=', '<', '<=', 'empty', 'non_empty'],
  checkbox: ['=='],
  group_chat: [],
  datetime: ['since_day', 'empty', 'non_empty'],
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
      if (type === 'datetime') return [id, '>', `ExactDate(${formatDay(value)})`];
      return [id, op === 'contains' ? 'intersects' : op, value];
    }),
  };
}

/** 比较文本时忽略空白差异：服务端可能改动首尾空白和换行。 */
const looseText = (v) => v.normalize('NFC').replace(/[\s\u200b\ufeff]+/g, '');

function normalizeUrl(v) {
  try {
    return new URL(v.trim()).href;
  } catch {
    return v.trim();
  }
}

/** 读到的值是不是刚写入的值。时间按读到的精度比较：表格可能只给到秒或分。 */
function sameValue(def, actual, expected) {
  if (actual === expected) return true;
  if (actual === null || expected === null) return def.type === 'text' && !looseText(actual ?? expected);
  switch (kindOf(def)) {
    case 'datetime': return [1000, 60_000].some((unit) => actual === Math.floor(expected / unit) * unit);
    case 'url': return normalizeUrl(actual) === normalizeUrl(expected);
    case 'text': return looseText(actual) === looseText(expected);
    default: return false;
  }
}

/**
 * 一行的更新是否已经可见。一次更新是整体生效的；文本被服务端改写过、和写入的对不上时，
 * 只要已不是写入前的旧值，也说明更新生效了，避免每次都等满。
 */
function updateVisible(tableDef, row, expected, before) {
  return Object.entries(expected).every(([key, value]) => {
    const def = tableDef.fields[key];
    if (sameValue(def, row[key], value)) return true;
    return def.type === 'text' && row[key] !== null && before !== undefined && row[key] !== before[key];
  });
}

/** 切成多批：每批不超过 200 条，也不超过长度上限。 */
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
 * @param {{clock?: Clock, onGroupError?: (message: string) => void}} [options] clock 是写入后等待可见用的时钟，测试可替换；
 *   onGroupError 在群组值被飞书拒绝时调用
 */
export function createTable(run, baseToken, table, tableDef, withWriteLock, { clock = REAL_CLOCK, onGroupError = () => {} } = {}) {
  const base = ['--base-token', baseToken, '--table-id', table.table_id];
  const keys = Object.keys(tableDef.fields);
  const primary = keys[0];
  /** 本进程最近读到的行：更新只给记录 ID，靠它知道主键和写入前的旧值。 */
  const seen = new Map();

  const toCells = (values) => Object.fromEntries(
    Object.entries(values).map(([key, v]) => [table.fields[key], writeCell(tableDef.fields[key], v)]),
  );

  /** 这次写入要带的群组单元格；表格里没有这一列就不带。 */
  const groupCells = (values, recordId) => toCells(Object.fromEntries(
    Object.entries(mirrorGroups(tableDef, values, seen.get(recordId))).filter(([key]) => table.fields[key]),
  ));

  function groupRejected(e) {
    const message = `「${tableDef.name}」的群组列写不进去，其余内容已写入：${e.message.slice(0, 300)}`;
    process.stderr.write(`butler: ${message}\n`);
    onGroupError(message);
  }

  /**
   * 写一批，群组值被拒绝时去掉它重写。
   * @template T
   * @param {object[]} groups 每行的群组单元格
   * @param {(withGroups: boolean) => Promise<T>} write
   * @returns {Promise<{data: T, error: Error|null}>} error 是群组值被拒绝的原因
   */
  async function writeWithGroups(groups, write) {
    if (!groups.some((g) => Object.keys(g).length)) return { data: await write(false), error: null };
    try {
      return { data: await write(true), error: null };
    } catch (e) {
      if (!rejected(e)) throw e;
      return { data: await write(false), error: e };
    }
  }

  /** 批量写因群组值被拒后，逐行补群组值：一个群不行，不该连累其他群。 */
  async function fillGroups(items, error) {
    let last = error;
    let misses = 0;
    for (const { id, cells } of items) {
      if (!Object.keys(cells).length) continue;
      try {
        await runJson(['base', '+record-upsert', ...base, '--record-id', id], cells);
        misses = 0;
      } catch (e) {
        last = e;
        if (++misses >= GROUP_GIVE_UP) break;
      }
    }
    groupRejected(last);
  }

  /** 带 JSON 的写命令；太长时用临时文件传，用完删除。 */
  async function runJson(args, value) {
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json) <= INLINE_BYTES) return run([...args, '--json', json]);
    const dir = mkdtempSync('/tmp/butler-');
    try {
      const path = join(dir, 'body.json');
      writeFileSync(path, json, { mode: 0o600 });
      return await run([...args, '--json', `@${path}`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function toRow(recordId, fieldIds, cells) {
    const row = { record_id: recordId };
    for (const key of keys) {
      const at = fieldIds.indexOf(table.fields[key]);
      row[key] = readCell(tableDef.fields[key], at === -1 ? null : cells[at]);
    }
    return row;
  }

  async function list(where, { sort, limit = Infinity } = {}) {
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
    for (const row of rows) seen.set(row.record_id, { ...row });
    return rows;
  }

  async function listIn(key, values) {
    const wanted = [...new Set(values)];
    const rows = [];
    for (let i = 0; i < wanted.length; i += FILTER_LIMIT) {
      rows.push(...await list({ logic: 'or', conditions: wanted.slice(i, i + FILTER_LIMIT).map((v) => [key, '==', v]) }));
    }
    return rows;
  }

  /**
   * 等刚写入的行都能读到新值，按主键查，不读全表。从不抛错：写入已经成功。
   * @param {{id: string, values: object, created?: boolean}[]} written 新建的行只要读得到就算（整行一次写入）
   */
  async function confirm(written) {
    if (!written.length) return;
    const before = new Map(written.map(({ id }) => [id, seen.get(id)]));
    let pending = written;
    let problem = '还读不到新值';
    const start = clock.now();
    for (let i = 0; ; i++) {
      const names = pending.map(({ id, values }) => values[primary] ?? before.get(id)?.[primary]);
      try {
        const rows = new Map((await (names.every(Boolean) ? listIn(primary, names) : list()))
          .map((row) => [row.record_id, row]));
        pending = pending.filter(({ id, values, created }) => {
          const row = rows.get(id);
          return !row || !(created || updateVisible(tableDef, row, values, before.get(id)));
        });
        if (!pending.length) return;
      } catch (e) {
        problem = e.message;
      }
      const delay = CONFIRM_DELAYS_MS[Math.min(i, CONFIRM_DELAYS_MS.length - 1)];
      if (clock.now() - start + delay > CONFIRM_MS) break;
      await clock.sleep(delay);
    }
    process.stderr.write(`butler: 「${tableDef.name}」已写入 ${pending.length} 条，但 ${CONFIRM_MS / 1000} 秒内没能确认生效（${problem}），不要重复写入\n`);
  }

  return {
    /**
     * 读满足条件的行，条件在服务端筛选。
     * @type {(where?: Parameters<typeof normalizeWhere>[1], options?: {sort?: [string, 'asc'|'desc'][], limit?: number}) => Promise<Row[]>}
     *   省略 where 时读全表
     */
    list,

    /** 读某一列等于给定值之一的行，值多时分批查。 @type {(key: string, values: string[]) => Promise<Row[]>} */
    listIn,

    /** @returns {Promise<string>} 新记录 ID */
    async create(values) {
      const row = normalizeRow(tableDef, values);
      return withWriteLock(async () => {
        const groups = groupCells(row);
        const { data, error } = await writeWithGroups([groups], (withGroups) => runJson(['base', '+record-upsert', ...base], { ...toCells(row), ...(withGroups && groups) }));
        if (error) groupRejected(error);
        const id = data?.record?.record_id_list?.[0];
        if (!id) throw new ButlerError(ErrorCode.LARK_ERROR, `写入「${tableDef.name}」后没有返回记录 ID：${JSON.stringify(data)}`);
        await confirm([{ id, values: row, created: true }]);
        return id;
      });
    },

    /** @returns {Promise<string[]>} 新记录 ID，顺序同输入 */
    async createMany(valuesList) {
      const rows = valuesList.map((values) => normalizeRow(tableDef, values));
      return withWriteLock(async () => {
        const ids = [];
        try {
          for (const part of batches(rows.map((row) => ({ cells: toCells(row), groups: groupCells(row) })))) {
            const { data, error } = await writeWithGroups(part.map((p) => p.groups), (withGroups) => runJson(
              ['base', '+record-batch-create', ...base],
              { create_records: part.map(({ cells, groups }) => ({ ...cells, ...(withGroups && groups) })) },
            ));
            const created = data?.record_id_list ?? [];
            ids.push(...created);
            if (error) await fillGroups(created.map((id, i) => ({ id, cells: part[i].groups })), error);
          }
        } finally {
          // 中途失败时，前面几批也已写入，同样要等可见再放锁
          await confirm(ids.map((id, i) => ({ id, values: rows[i], created: true })));
        }
        return ids;
      });
    },

    /** 只改传入的字段；值为 null 表示清空。 */
    async update(recordId, values) {
      const row = normalizeRow(tableDef, values);
      if (!Object.keys(row).length) return;
      await withWriteLock(async () => {
        const groups = groupCells(row, recordId);
        const { error } = await writeWithGroups([groups], (withGroups) => runJson(['base', '+record-upsert', ...base, '--record-id', recordId], { ...toCells(row), ...(withGroups && groups) }));
        if (error) groupRejected(error);
        await confirm([{ id: recordId, values: row }]);
      });
    },

    /** @param {({record_id: string} & Record<string, any>)[]} updates 每项只改传入的字段 */
    async updateMany(updates) {
      const rows = updates.map(({ record_id: id, ...values }) => ({ id, values: normalizeRow(tableDef, values) }))
        .filter(({ values }) => Object.keys(values).length);
      await withWriteLock(async () => {
        const written = [];
        try {
          for (const part of batches(rows)) {
            const groups = part.map(({ id, values }) => groupCells(values, id));
            const { error } = await writeWithGroups(groups, (withGroups) => runJson(
              ['base', '+record-batch-update', ...base],
              { update_records: Object.fromEntries(part.map(({ id, values }, i) => [id, { ...toCells(values), ...(withGroups && groups[i]) }])) },
            ));
            written.push(...part);
            if (error) await fillGroups(part.map(({ id }, i) => ({ id, cells: groups[i] })), error);
          }
        } finally {
          await confirm(written);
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
export function createTables(run, config, template, withWriteLock, options) {
  return Object.fromEntries(Object.entries(template.tables).map(
    ([key, def]) => [key, createTable(run, config.base_token, config.tables[key], def, withWriteLock, options)],
  ));
}
