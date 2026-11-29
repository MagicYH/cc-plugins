// 巡检表读写。见设计第 2.1 节。
//
// 单元格格式（2026-11 实测，平台相关的部分集中在 CELL 里）：
//   text → "字符串" 或 null
//   group_chat → 读 [{"id":"oc_x","name":"群名"}]，写 [{"id":"oc_x"}]；按群过滤用 intersects
//   checkbox → 读写 true / false
//   datetime → 写毫秒数；读回带时区的 ISO 字符串（如 2026-10-25T18:51:02.307+08:00），比较前 Date.parse
// 命令同任务看板：base +record-list / +record-upsert（见 lib/board.js 顶部说明）。

import { MuxError } from '../errors.js';
import { PatrolErrorCode } from './errors.js';

export const ATTENTION_PREFIX = '【需人工关注】';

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
  readCheckbox: (v) => v === true || v === 'true',
  writeCheckbox: (b) => Boolean(b),
  readChat: (v) => (Array.isArray(v) && v[0] ? { chat_id: v[0].id, name: v[0].name ?? null } : null),
  writeChat: (chatId) => [{ id: chatId }],
});

/**
 * @typedef {Object} PatrolRow
 * @property {string} record_id
 * @property {string|null} title
 * @property {string|null} chat_id
 * @property {string|null} chat_name
 * @property {string|null} goal
 * @property {string|null} progress
 * @property {boolean} attention
 * @property {number|null} cursor_at 毫秒
 */

/** 进展里的"需人工关注"行，没有时返回 null。 */
export function attentionLine(progress) {
  return (progress ?? '').split('\n').find((l) => l.startsWith(ATTENTION_PREFIX)) ?? null;
}

/**
 * 纯函数：把一次写表请求换算成要写的字段，并执行三条约定（设计第 2.1 节）：
 * 目标只在为空时写；时间只往前走；需人工关注只勾选不取消，勾选期间进展里保留原因行。
 * @param {PatrolRow} row
 * @param {{title?: string, goal?: string, progress?: string, attention?: boolean, reason?: string, cursor?: number|null}} input
 * @returns {{title?: string, goal?: string, progress?: string, attention?: boolean, cursor_at?: number}}
 */
export function planUpdate(row, input) {
  const patch = {};
  if (input.goal !== undefined && input.goal !== '') {
    if (row.goal && row.goal !== input.goal) {
      throw new MuxError(PatrolErrorCode.GOAL_ALREADY_SET, `这个群已经有目标「${row.goal}」，目标只写一次，请去掉 --goal（和 --title）后重试`);
    }
    if (!row.goal) patch.goal = input.goal;
  }
  if (input.title !== undefined && input.title !== '' && input.title !== row.title) patch.title = input.title;
  if (input.cursor !== undefined && input.cursor !== null) {
    if (!Number.isFinite(input.cursor) || input.cursor < 0) {
      throw new MuxError(PatrolErrorCode.INVALID_ARGS, `--cursor 必须是毫秒时间戳`);
    }
    if (row.cursor_at !== null && input.cursor < row.cursor_at) {
      throw new MuxError(PatrolErrorCode.INVALID_ARGS, `最后更新时间只能往后改：当前 ${row.cursor_at}，传入 ${input.cursor}`);
    }
    if (input.cursor !== row.cursor_at) patch.cursor_at = input.cursor;
  }
  if (input.attention === false) {
    throw new MuxError(PatrolErrorCode.INVALID_ARGS, '需人工关注只能勾选，取消由 owner 在表里操作');
  }
  if (input.attention && !row.attention) patch.attention = true;

  const attentionOn = row.attention || Boolean(input.attention);
  let progress = input.progress ?? row.progress ?? '';
  if (attentionOn && !attentionLine(progress)) {
    const line = input.reason ? `${ATTENTION_PREFIX}${input.reason}` : attentionLine(row.progress);
    if (line) progress = progress ? `${progress}\n${line}` : line;
  }
  if (progress !== (row.progress ?? '')) patch.progress = progress;
  return patch;
}

/**
 * @param {import('../lark.js').LarkRunner} run
 * @param {import('./config.js').PatrolConfig} config
 */
export function createPatrolTable(run, config) {
  const { base_token, table_id, fields } = config;
  const base = ['--base-token', base_token, '--table-id', table_id];
  const idToName = Object.fromEntries(Object.entries(fields).map(([name, id]) => [id, name]));

  function toRow(recordId, cells, fieldIdList) {
    const row = { record_id: recordId, title: null, chat_id: null, chat_name: null, goal: null, progress: null, attention: false, cursor_at: null };
    fieldIdList.forEach((fid, i) => {
      const name = idToName[fid];
      const cell = cells[i];
      if (name === 'work_chat') {
        const chat = CELL.readChat(cell);
        row.chat_id = chat?.chat_id ?? null;
        row.chat_name = chat?.name ?? null;
      } else if (name === 'attention') row.attention = CELL.readCheckbox(cell);
      else if (name === 'cursor_at') row.cursor_at = CELL.readDate(cell);
      else if (name) row[name] = cell ?? null;
    });
    return row;
  }

  function toCells(patch) {
    const cells = {};
    if ('title' in patch) cells[fields.title] = patch.title;
    if ('goal' in patch) cells[fields.goal] = patch.goal;
    if ('progress' in patch) cells[fields.progress] = patch.progress;
    if ('attention' in patch) cells[fields.attention] = CELL.writeCheckbox(patch.attention);
    if ('cursor_at' in patch) cells[fields.cursor_at] = CELL.writeDate(patch.cursor_at);
    if ('chat_id' in patch) cells[fields.work_chat] = CELL.writeChat(patch.chat_id);
    return cells;
  }

  async function list(filter) {
    const args = ['base', '+record-list', ...base, '--format', 'json', '--limit', '200'];
    if (filter) args.push('--filter-json', JSON.stringify(filter));
    const data = await run(args);
    return (data.data ?? []).map((cells, i) => toRow(data.record_id_list[i], cells, data.field_id_list));
  }

  return {
    /** @returns {Promise<PatrolRow[]>} */
    listRows: () => list(null),

    /** @returns {Promise<PatrolRow|null>} */
    async findByChat(chatId) {
      const rows = await list({ logic: 'and', conditions: [[fields.work_chat, 'intersects', [{ id: chatId }]]] });
      return rows.find((r) => r.chat_id === chatId) ?? null;
    },

    async createRow({ title, chat_id }) {
      const data = await run(['base', '+record-upsert', ...base, '--json', JSON.stringify(toCells({ title, chat_id }))]);
      return data.record.record_id_list[0];
    },

    async updateRow(recordId, patch) {
      if (!Object.keys(patch).length) return;
      await run(['base', '+record-upsert', ...base, '--record-id', recordId, '--json', JSON.stringify(toCells(patch))]);
    },
  };
}

/** 找到群对应的行，不在表里时抛 not_registered。 */
export async function requireRow(table, chatId) {
  const row = await table.findByChat(chatId);
  if (!row) throw new MuxError(PatrolErrorCode.NOT_REGISTERED, `群 ${chatId} 不在巡检表里`);
  return row;
}
