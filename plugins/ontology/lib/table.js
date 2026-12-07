// 多维表格读写。只通过注入的 LarkRunner 调用 lark-cli。复制自 feishu-inbox，按 ontology 的 P0 实测补充。
//
// 用到的命令（lark-cli 1.0.100，P0 实测）：
// - 列表：`base +record-list --base-token B --table-id T --format json --limit 200 --offset N [--filter-json F]`
//   返回 data = {data: [[单元格...]], field_id_list, record_id_list, has_more}，单元格顺序同 field_id_list。
//   json 格式每页最多 200 条。筛选条件用字段 ID：
//   文本精确 ["fld","==","值"]；文本子串（不区分大小写）["fld","intersects","值"]，值只能是单个字符串；
//   单选 ["fld","intersects",["选项"]]；关联 ["fld","intersects",[{"id":"rec"}...]] 命中任一。
// - 按 ID 取：`base +record-get ... --format json --json '{"record_id_list":[...]}'`，单次最多 200 个；
//   返回结构同列表，不存在的 ID 也占一行（全为 null），并列在 data.record_not_found 里。
// - 批量新建：`base +record-batch-create ... --json '{"create_records":[...]}'`，返回 data.record_id_list。
// - 批量更新：`base +record-batch-update ... --json '{"update_records":{"recA":{...}}}'`；不校验 record_id 是否存在。
// - 批量接口单次最多 200 条，超出直接报错；同一张表并发写可能报 1254291，所以分批串行。

import { OntologyError, ErrorCode } from './errors.js';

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
  readNumber(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  },
  readCheckbox: (v) => v === true || v === 'true',
  readText(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'string') {
      // URL 样式的文本字段读回是 markdown 链接 "[u](u)"（P2 实测），还原成 u，避免和写入的值比较时误判冲突
      const m = /^\[([^\]]*)\]\(([^)]*)\)$/.exec(v);
      return m && m[1] === m[2] ? m[1] : v;
    }
    // 富文本 / 链接可能以对象或数组返回，取其中的文字
    if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : x?.text ?? x?.link ?? '')).join('');
    return v.text ?? v.link ?? String(v);
  },
  /** 单选读回是数组 ["选项"]；多选返回数组。 */
  readSelect: (v, multiple = false) => {
    const arr = v === null || v === undefined ? [] : Array.isArray(v) ? v : [v];
    return multiple ? arr : arr[0] ?? null;
  },
  /** 关联读回 [{id: record_id}]，不带名称。 */
  readLink: (v) => (Array.isArray(v) ? v.map((x) => x?.id).filter(Boolean) : []),
  writeLink: (recordIds) => recordIds.map((id) => ({ id })),
  /** 人员读回 [{id: open_id, name}]。 */
  readUser: (v) => (Array.isArray(v) ? v.filter((x) => x?.id).map((x) => ({ id: x.id, name: x.name ?? null })) : []),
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
      if (!id) throw new OntologyError(ErrorCode.INTERNAL, `表里没有字段 ${key}`);
      cells[id] = value;
    }
    return cells;
  }

  /** 把一页矩阵转成 {record_id, cells: {逻辑名: 原始单元格}}，跳过 skip 里的 record_id。 */
  function rowsOf(data, skip = new Set()) {
    const fieldIds = data?.field_id_list ?? [];
    const rows = [];
    (data?.data ?? []).forEach((cells, i) => {
      const recordId = data.record_id_list[i];
      if (skip.has(recordId)) return;
      const row = { record_id: recordId, cells: {} };
      fieldIds.forEach((fid, j) => {
        if (idToKey[fid]) row.cells[idToKey[fid]] = cells[j] ?? null;
      });
      rows.push(row);
    });
    return rows;
  }

  /** 读所有行（或满足过滤条件的行）。条件里的字段写逻辑名，这里换成字段 ID。 */
  async function list(filter) {
    const rows = [];
    for (let offset = 0; ; ) {
      const args = ['base', '+record-list', ...base, '--format', 'json', '--limit', String(PAGE_LIMIT), '--offset', String(offset)];
      if (filter) {
        const conditions = filter.conditions.map(([key, ...rest]) => {
          if (!table.fields[key]) throw new OntologyError(ErrorCode.INTERNAL, `表里没有字段 ${key}`);
          return [table.fields[key], ...rest];
        });
        args.push('--filter-json', JSON.stringify({ logic: filter.logic, conditions }));
      }
      const data = await run(args);
      const page = rowsOf(data);
      rows.push(...page);
      offset += data?.data?.length ?? 0;
      const more = data?.has_more ?? page.length === PAGE_LIMIT;
      if (!more || !data?.data?.length) break;
    }
    return rows;
  }

  return {
    /** @param {{logic: 'and'|'or', conditions: any[][]}|null} [filter] */
    list: (filter = null) => list(filter),

    /** 按文本字段精确匹配。 */
    findBy(key, value) {
      return list({ logic: 'and', conditions: [[key, '==', value]] });
    },

    /** 按 record_id 批量取（每批 200 个），不存在的跳过，结果顺序同输入。 */
    async getMany(recordIds) {
      const ids = [...new Set(recordIds)];
      const byId = new Map();
      for (const part of chunk(ids)) {
        const data = await run(['base', '+record-get', ...base, '--format', 'json', '--json', JSON.stringify({ record_id_list: part })]);
        for (const row of rowsOf(data, new Set(data?.record_not_found ?? []))) byId.set(row.record_id, row);
      }
      return ids.map((id) => byId.get(id)).filter(Boolean);
    },

    /** 分批串行新建，返回新记录 ID。 */
    async batchCreate(valuesList) {
      const ids = [];
      for (const part of chunk(valuesList)) {
        const data = await run(['base', '+record-batch-create', ...base, '--json', JSON.stringify({ create_records: part.map(toCells) })]);
        ids.push(...(data?.record_id_list ?? []));
      }
      return ids;
    },

    /** 分批串行更新：updates 为 {record_id: {逻辑名: 值}}。关联列是整列覆盖，调用方先读后写。 */
    async batchUpdate(updates) {
      const entries = Object.entries(updates).map(([id, values]) => [id, toCells(values)]).filter(([, c]) => Object.keys(c).length);
      for (const part of chunk(entries)) {
        await run(['base', '+record-batch-update', ...base, '--json', JSON.stringify({ update_records: Object.fromEntries(part) })]);
      }
    },
  };
}
