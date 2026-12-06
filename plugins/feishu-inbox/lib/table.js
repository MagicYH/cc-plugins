// 多维表格读写。只通过注入的 LarkRunner 调用 lark-cli。
//
// 用到的命令（按 lark-cli 1.0.100 help 与源码核实；单元格格式沿用 botmux-extend 的实测结论）：
// - 列表：`base +record-list --base-token B --table-id T --format json --limit 200 --offset N [--filter-json F]`
//   返回 data = {data: [[单元格...]], field_id_list, record_id_list, has_more?}，单元格顺序同 field_id_list。
//   文本精确过滤：{"logic":"and","conditions":[["<字段ID>","==","值"]]}
// - 新建 / 更新单条：`base +record-upsert ... --json '<字段ID→值>' [--record-id R]`，
//   返回 data = {record: {record_id_list: ["recX"]}, created|updated: true}。
// - 批量新建：`base +record-batch-create ... --json '{"create_records":[...]}'`，单批最多 200 条；
//   同一张表并发写会触发 1254291，所以分批串行。

import { InboxError, ErrorCode } from './errors.js';

export const BATCH_LIMIT = 200;
const PAGE_LIMIT = 200;

/** 平台单元格格式，实测结论变化时只改这里。 */
export const CELL = Object.freeze({
  readDate(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number') return v;
    if (/^\d+$/.test(String(v))) return Number(v);
    const ms = Date.parse(v);
    return Number.isNaN(ms) ? null : ms;
  },
  writeDate: (ms) => ms,
  readNumber(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  },
  readCheckbox: (v) => v === true || v === 'true',
  readText(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'string') return v;
    // 富文本 / 链接可能以对象或数组返回，取其中的文字
    if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : x?.text ?? x?.link ?? '')).join('');
    return v.text ?? v.link ?? String(v);
  },
  readSelect: (v) => (Array.isArray(v) ? v[0] ?? null : v ?? null),
  writeSelect: (name) => [name],
  readChat: (v) => (Array.isArray(v) && v[0] ? { chat_id: v[0].id, name: v[0].name ?? null } : null),
  writeChat: (chatId) => [{ id: chatId }],
});

/** 把数组切成每段最多 size 个。 */
export function chunk(items, size = BATCH_LIMIT) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * @param {import('./lark.js').LarkRunner} run
 * @param {string} baseToken
 * @param {import('./config.js').TableConfig} table
 */
export function createTable(run, baseToken, table) {
  const base = ['--base-token', baseToken, '--table-id', table.table_id];
  const idToKey = Object.fromEntries(Object.entries(table.fields).map(([key, id]) => [id, key]));

  /** 逻辑名 → 字段 ID；值为 undefined 的键跳过。 */
  function toCells(values) {
    const cells = {};
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) continue;
      const id = table.fields[key];
      if (!id) throw new InboxError(ErrorCode.INTERNAL, `表里没有字段 ${key}`);
      cells[id] = value;
    }
    return cells;
  }

  /** 读所有行（或满足过滤条件的行），返回 {record_id, cells: {逻辑名: 原始单元格}}。 */
  async function list(filter) {
    const rows = [];
    for (let offset = 0; ; ) {
      const args = ['base', '+record-list', ...base, '--format', 'json', '--limit', String(PAGE_LIMIT), '--offset', String(offset)];
      if (filter) args.push('--filter-json', JSON.stringify(filter));
      const data = await run(args);
      const page = data?.data ?? [];
      const fieldIds = data?.field_id_list ?? [];
      page.forEach((cells, i) => {
        const row = { record_id: data.record_id_list[i], cells: {} };
        fieldIds.forEach((fid, j) => {
          if (idToKey[fid]) row.cells[idToKey[fid]] = cells[j] ?? null;
        });
        rows.push(row);
      });
      offset += page.length;
      const more = data?.has_more ?? page.length === PAGE_LIMIT;
      if (!more || page.length === 0) break;
    }
    return rows;
  }

  return {
    list: () => list(null),

    /** 按文本字段精确匹配。 */
    findBy(key, value) {
      return list({ logic: 'and', conditions: [[table.fields[key], '==', value]] });
    },

    async create(values) {
      const data = await run(['base', '+record-upsert', ...base, '--json', JSON.stringify(toCells(values))]);
      return data?.record?.record_id_list?.[0] ?? null;
    },

    async update(recordId, values) {
      const cells = toCells(values);
      if (!Object.keys(cells).length) return;
      await run(['base', '+record-upsert', ...base, '--record-id', recordId, '--json', JSON.stringify(cells)]);
    },

    /** 分批串行新建，返回新记录 ID（接口没返回时为空数组）。 */
    async batchCreate(valuesList) {
      const ids = [];
      for (const part of chunk(valuesList)) {
        const data = await run([
          'base', '+record-batch-create', ...base,
          '--json', JSON.stringify({ create_records: part.map(toCells) }),
        ]);
        ids.push(...(data?.record_id_list ?? data?.records?.map((r) => r.record_id) ?? []));
      }
      return ids;
    },
  };
}
