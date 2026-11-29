// 推进规则和免打扰判断，全部是纯函数。见设计第 3.5～3.7 节。

import { PatrolErrorCode } from './errors.js';
import { escalatedSince } from './history.js';

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

/** 问目标用的固定事项标识。 */
export const ASK_GOAL_KEY = '明确目标';

function parseHm(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** 是否在免打扰时段（东八区）。dnd.hours 形如 "22:00-08:00"，可跨零点；空串只看周末。 */
export function isDnd(nowMs, dnd = {}) {
  const t = new Date(nowMs + 8 * 3600 * 1000);
  const weekday = t.getUTCDay();
  if (dnd.weekends && (weekday === 0 || weekday === 6)) return true;
  if (!dnd.hours) return false;
  const [startS, endS] = dnd.hours.split('-');
  const start = parseHm(startS ?? '');
  const end = parseHm(endS ?? '');
  if (start === null || end === null || start === end) return false;
  const minutes = t.getUTCHours() * 60 + t.getUTCMinutes();
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

/**
 * 推进前的规则检查，按顺序返回第一条不通过的错误码；全部通过返回 null。
 * @param {{
 *   target: {app_id: string}|null, selfAppId: string, attention: boolean,
 *   history: ReturnType<import('./history.js').summarizeHistory>,
 *   settings: import('./config.js').PatrolSettings, nowMs: number,
 * }} p
 * @returns {{code: string, message: string}|null}
 */
export function checkPush({ target, targetAppId, selfAppId, attention, history, settings, nowMs }) {
  if (targetAppId === selfAppId) return { code: PatrolErrorCode.INVALID_TARGET, message: '不能推进助理自己' };
  if (!target) return { code: PatrolErrorCode.BOT_UNRESOLVED, message: `bot ${targetAppId} 不在这个群里` };
  if (attention) return { code: PatrolErrorCode.NEEDS_ATTENTION, message: '这个群已勾选需人工关注，等 owner 处理后再推进' };
  if (history.awaiting_reply) {
    const who = history.awaiting_reply.name ?? history.awaiting_reply.app_id ?? '上次推进的对象';
    return { code: PatrolErrorCode.PUSH_AWAITING_REPLY, message: `${who} 还没回应上次的推进，不重复催，请改为提醒 owner` };
  }
  if (history.last_push && !history.activity_since_push) {
    return { code: PatrolErrorCode.PUSH_NO_NEW_ACTIVITY, message: '上次推进之后群里没人说过话' };
  }
  if (history.last_other_at && nowMs - history.last_other_at < settings.quiet_minutes * MINUTE) {
    return { code: PatrolErrorCode.PUSH_TOO_SOON, message: `最后一条消息在 ${settings.quiet_minutes} 分钟内，有人正在讨论，不插话` };
  }
  if (history.today_count >= settings.daily_push_limit) {
    return { code: PatrolErrorCode.PUSH_LIMIT_REACHED, message: `今天已推进 ${history.today_count} 次，达到上限 ${settings.daily_push_limit}` };
  }
  if (isDnd(nowMs, settings.dnd)) return { code: PatrolErrorCode.DND_DEFERRED, message: '免打扰时段，没有发送' };
  return null;
}

/** 提醒 owner 前的检查：同一事项在去重窗口内只提醒一次；免打扰时段不发。 */
export function checkEscalate({ key, history, settings, nowMs }) {
  if (escalatedSince(history, key, nowMs - settings.escalate_dedup_days * DAY)) {
    return { code: PatrolErrorCode.ALREADY_ESCALATED, message: `事项「${key}」${settings.escalate_dedup_days} 天内已提醒过` };
  }
  if (isDnd(nowMs, settings.dnd)) return { code: PatrolErrorCode.DND_DEFERRED, message: '免打扰时段，没有发送' };
  return null;
}

/** 目标为空、最早一条消息已满 goal_ask_days 天、去重窗口内没问过 → 该问 owner 目标了。 */
export function shouldAskGoal({ goal, earliestAt, history, settings, nowMs }) {
  if (goal) return false;
  if (!earliestAt || nowMs - earliestAt < settings.goal_ask_days * DAY) return false;
  return !escalatedSince(history, ASK_GOAL_KEY, nowMs - settings.escalate_dedup_days * DAY);
}

/** 群描述里 split 写下的任务 ID（`muxboard task=rec...`），没有返回空串。 */
export function boardTaskOf(description) {
  return /muxboard task=(rec[A-Za-z0-9]+)/.exec(description ?? '')?.[1] ?? '';
}

/** 有新消息的群优先，同类按最后消息时间从新到旧排，取前 max 个；只为问目标选上的群排在后面。 */
export function limitChats(chats, max) {
  const sorted = [...chats].sort((a, b) =>
    Number(Boolean(b.has_new)) - Number(Boolean(a.has_new)) || (b.last_msg_at ?? 0) - (a.last_msg_at ?? 0));
  return { selected: sorted.slice(0, max), overflow: sorted.slice(max) };
}
