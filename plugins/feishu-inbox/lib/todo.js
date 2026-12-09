// 待办：校验、去重键、组装成「待办」表的一行。
//
// 飞书没有公开的单条消息直达链接，「来源消息链接」用群的 AppLink（与 lark-cli 的 chat_app_link 相同形式），
// 配合「来源消息ID」和「原文证据」定位原消息。

import { createHash } from 'node:crypto';
import { InboxError, ErrorCode } from './errors.js';
import { CELL } from './table.js';

export const DEFAULT_STATUS = '待处理';

/** 执行方：必须由人做，还是可以交给群里的 Bot 做（Bot 群里由巡检机器人推进）。 */
export const EXECUTOR = Object.freeze({ HUMAN: '人', BOT: 'Bot' });

const EXECUTOR_ALIASES = { '人': EXECUTOR.HUMAN, human: EXECUTOR.HUMAN, bot: EXECUTOR.BOT };

/** 规范化执行方；缺省返回 undefined，非法值报错。 */
export function parseExecutor(value, where = '') {
  if (value === undefined || value === null || value === '') return undefined;
  const v = EXECUTOR_ALIASES[String(value).trim().toLowerCase()];
  if (!v) throw new InboxError(ErrorCode.INVALID_ARGS, `${where}executor 只能是 人 或 Bot，收到：${value}`);
  return v;
}

/**
 * 归属依据：为什么这件事的下一步动作人是我。只有这四种才记待办；
 * 我给别人或 Bot 下的指令、广播、派给别人的事都不记（规则见 feishu-todo-extract 技能）。
 */
export const OWNER_BASIS = Object.freeze(['@我请求', '点名请求', '我的承诺', '等我决策']);

/** 校验归属依据：必填，且只能是 OWNER_BASIS 之一。 */
export function parseOwnerBasis(value, where = '') {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v) throw new InboxError(ErrorCode.INVALID_ARGS, `${where}缺少 owner_basis（${OWNER_BASIS.join(' / ')}）；说不出依据的不是我的待办，不要写入`);
  if (!OWNER_BASIS.includes(v)) throw new InboxError(ErrorCode.INVALID_ARGS, `${where}的 owner_basis 只能是 ${OWNER_BASIS.join(' / ')}，收到：${value}`);
  return v;
}

/** 群的 AppLink：点开直接进入群聊。 */
export function chatLink(chatId) {
  return `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`;
}

/** 规范化标题：去首尾空白、合并空白、去掉末尾标点、英文转小写。 */
export function normalizeTitle(title) {
  return String(title ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[。.!！?？;；,，、\s]+$/u, '')
    .toLowerCase();
}

/** todo_id = sha1(chat_id + message_id + 规范化标题)，同一条消息里的同一件事只记一次。 */
export function todoId({ chat_id, message_id, title }) {
  return createHash('sha1').update(`${chat_id}\n${message_id}\n${normalizeTitle(title)}`).digest('hex');
}

/** 截止时间：YYYY-MM-DD（按东八区当天 00:00）、ISO 时间或毫秒数 → 毫秒。 */
export function parseDue(due) {
  if (due === undefined || due === null || due === '') return undefined;
  if (typeof due === 'number' || /^\d{10,13}$/.test(String(due))) {
    const n = Number(due);
    return n < 1e12 ? n * 1000 : n;
  }
  const s = String(due);
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00+08:00`) : Date.parse(s);
  if (Number.isNaN(ms)) throw new InboxError(ErrorCode.INVALID_ARGS, `截止时间格式不对：${due}，应为 YYYY-MM-DD`);
  return ms;
}

/** 校验一条待办输入，返回规范化后的对象。 */
export function validateTodo(input, index = 0) {
  const where = `第 ${index + 1} 条待办`;
  if (!input || typeof input !== 'object') throw new InboxError(ErrorCode.INVALID_ARGS, `${where}不是对象`);
  for (const key of ['chat_id', 'message_id', 'title']) {
    if (typeof input[key] !== 'string' || !input[key].trim()) {
      throw new InboxError(ErrorCode.INVALID_ARGS, `${where}缺少 ${key}`);
    }
  }
  let confidence;
  if (input.confidence !== undefined && input.confidence !== null && input.confidence !== '') {
    confidence = Number(input.confidence);
    if (!(confidence >= 0 && confidence <= 1)) {
      throw new InboxError(ErrorCode.INVALID_ARGS, `${where}的 confidence 应在 0~1 之间`);
    }
  }
  return {
    chat_id: input.chat_id.trim(),
    message_id: input.message_id.trim(),
    title: input.title.trim(),
    detail: input.detail || undefined,
    due: parseDue(input.due),
    evidence: input.evidence || undefined,
    proposer: input.proposer || undefined,
    confidence,
    chat_name: input.chat_name || undefined,
    executor: parseExecutor(input.executor, where + '的 '),
    executor_reason: input.executor_reason || undefined,
    owner_basis: parseOwnerBasis(input.owner_basis, where),
  };
}

/** 组装「待办」表的一行（逻辑名 → 单元格值）。 */
export function todoValues(todo, { chatName, now }) {
  const link = chatLink(todo.chat_id);
  return {
    title: todo.title,
    detail: todo.detail,
    status: CELL.writeSelect(DEFAULT_STATUS),
    due: todo.due === undefined ? undefined : CELL.writeDate(todo.due),
    chat: CELL.writeChat(todo.chat_id),
    chat_name: chatName ?? undefined,
    chat_link: link,
    message_link: link,
    message_id: todo.message_id,
    evidence: todo.evidence,
    proposer: todo.proposer,
    confidence: todo.confidence,
    todo_id: todoId(todo),
    created_at: CELL.writeDate(now),
    executor: todo.executor === undefined ? undefined : CELL.writeSelect(todo.executor),
    executor_reason: todo.executor_reason,
    owner_basis: CELL.writeSelect(todo.owner_basis),
  };
}
