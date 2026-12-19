// 待办推进：Bot 群判定、群历史统计、推进规则。规则是纯函数，命令只负责取数和发送。
//
// 为什么规则写在 CLI 里：Bot 之间互相 @ 会唤醒对方，规则只写在提示词里，模型判断失误就可能形成循环
// （沿用 botmux-extend docs/botmux-extend/patrol-design.md 第 3.5 节）。
//
// 用到的接口（lark-cli 1.0.100 源码与实测）：
// - 成员：`im +chat-members-list --chat-id oc_x --page-all --as user` → data.users[] = {member_id, name}，
//   data.bots[] = {app_id, member_id（open_id）, name}，data.truncations[] 非空表示名单被截断。
// - 巡检机器人自身：`api GET /open-apis/bot/v3/info --as bot` → data = {app_name, open_id}；
//   `whoami --as bot` → 顶层 appId（本地读取，不走信封）。
// - 历史消息：GET /open-apis/im/v1/messages，sender = {id, sender_type}；机器人发的消息 sender_type 为 app、id 为 app_id。
// - @ 机器人：text 消息里写 `<at user_id="<open_id>">名字</at>`，open_id 取成员列表里机器人的 member_id。

import { InboxError, ErrorCode } from './errors.js';
import { fetchPage, messageText } from './messages.js';
import { EXECUTOR, DEFAULT_STATUS } from './todo.js';
import { CELL } from './table.js';

export const PUSH_MARKER = '【巡检推进】';
export const PUSH_FOOTER = '涉及技术方案取舍或高危操作时，请先在群里说明并等人确认。';
export const PUSH_STATUS = Object.freeze({ NONE: '未推进', PUSHED: '已推进', SKIPPED: '已跳过' });
export const MAX_TEXT_CHARS = 1000;
/** 统计推进记录最多翻几页（每页 50 条）；翻不完视为历史不全，不推进。 */
export const HISTORY_MAX_PAGES = 10;

const DAY_MS = 24 * 3600 * 1000;
const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;

/** 北京时间的星期（0=周日）、小时、当天 00:00 的毫秒时间戳。 */
export function shanghaiClock(ms) {
  const t = new Date(ms + SHANGHAI_OFFSET_MS);
  const dayStart = Math.floor((ms + SHANGHAI_OFFSET_MS) / DAY_MS) * DAY_MS - SHANGHAI_OFFSET_MS;
  return { weekday: t.getUTCDay(), hour: t.getUTCHours(), dayStart };
}

/** 是否在免打扰时段：周末全天（可关），或 quiet_start_hour ~ quiet_end_hour（可跨零点）。 */
export function isQuietTime(ms, settings) {
  const { weekday, hour } = shanghaiClock(ms);
  if (settings.quiet_weekends && (weekday === 0 || weekday === 6)) return true;
  const { quiet_start_hour: start, quiet_end_hour: end } = settings;
  if (start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

/**
 * 纯函数：成员列表 → Bot 群判定。
 * Bot 群 = 人类成员恰好 1 个（就是我），且除巡检机器人外至少还有 1 个 Bot；名单被截断时不判为 Bot 群。
 * @param {object} data +chat-members-list 的 data
 * @param {{app_id?: string|null, open_id?: string|null}} self 巡检机器人
 */
export function classifyMembers(data, self = {}) {
  const humans = (data?.users ?? []).map((u) => ({ open_id: u.member_id, name: u.name ?? null }));
  const allBots = (data?.bots ?? []).map((b) => ({ app_id: b.app_id ?? null, open_id: b.member_id ?? null, name: b.name ?? null }));
  const isSelf = (b) => Boolean((self.app_id && b.app_id === self.app_id) || (self.open_id && b.open_id === self.open_id));
  const selfBot = allBots.find(isSelf) ?? null;
  const bots = allBots.filter((b) => !isSelf(b));
  const truncated = Boolean(data?.truncations?.length) || Boolean(data?.has_more);
  return {
    humans,
    bots,
    self_bot: selfBot,
    self_bot_in_group: Boolean(selfBot),
    human_count: humans.length,
    bot_count: allBots.length,
    truncated,
    is_bot_group: !truncated && humans.length === 1 && bots.length >= 1,
  };
}

/** 在本群（非巡检机器人）的 Bot 里按 app_id 或 open_id 找目标。 */
export function findTarget(members, botId) {
  return members.bots.find((b) => b.app_id === botId || b.open_id === botId) ?? null;
}

function isSelfPush(item, selfAppId) {
  if (item.sender?.sender_type !== 'app' || !selfAppId || item.sender?.id !== selfAppId) return false;
  return (messageText(item) ?? '').includes(PUSH_MARKER);
}

/** 有效消息：不是系统消息，没撤回或删除。 */
function isMeaningful(item) {
  return item.msg_type !== 'system' && messageText(item) !== null;
}

/**
 * 纯函数：按时间倒序的原始消息 → 推进记录统计。
 * @returns {{last: {create_time: number, self_push: boolean}|null, pushes: number[]}}
 *   last 是最近一条有效消息；pushes 是巡检机器人推进消息的时间（倒序）
 */
export function summarizeHistory(itemsDesc, selfAppId) {
  let last = null;
  const pushes = [];
  for (const item of itemsDesc) {
    const ct = Number(item.create_time);
    if (!last && isMeaningful(item)) last = { create_time: ct, self_push: isSelfPush(item, selfAppId) };
    if (isSelfPush(item, selfAppId)) pushes.push(ct);
  }
  return { last, pushes };
}

/**
 * 读判定所需的群历史（用户身份）：sinceMs 之后的全部消息，外加最近一条有效消息。
 * 翻页超过 HISTORY_MAX_PAGES 时 complete 为 false。
 */
export async function fetchPushHistory(run, chatId, { sinceMs, selfAppId, maxPages = HISTORY_MAX_PAGES }) {
  const items = [];
  let pageToken = null;
  let pages = 0;
  let complete = true;
  do {
    const page = await fetchPage(run, chatId, { startMs: sinceMs, order: 'desc', pageToken });
    items.push(...page.items);
    pages++;
    pageToken = page.hasMore ? page.pageToken : null;
    if (pageToken && pages >= maxPages) complete = false;
  } while (pageToken && complete);
  let summary = summarizeHistory(items, selfAppId);
  if (!summary.last && complete) {
    // 时间窗内没有有效消息：往前看最近一页，找最后一条有效消息
    const page = await fetchPage(run, chatId, { order: 'desc' });
    const older = summarizeHistory(page.items, selfAppId);
    if (older.last) summary = { ...summary, last: older.last };
    else if (page.hasMore) complete = false;
  }
  return { ...summary, complete };
}

/** 统计历史需要回看的起点：当天 00:00 与静默期起点取更早者。 */
export function historySince(now, settings) {
  return Math.min(shanghaiClock(now).dayStart, now - settings.push_silence_minutes * 60 * 1000);
}

/** 待办行 → 推进判定需要的字段。 */
export function readTodoRow(row) {
  const c = row.cells;
  return {
    record_id: row.record_id,
    todo_id: CELL.readText(c.todo_id),
    title: CELL.readText(c.title),
    detail: CELL.readText(c.detail),
    proposer: CELL.readText(c.proposer),
    chat_id: CELL.readChat(c.chat)?.chat_id ?? null,
    chat_name: CELL.readText(c.chat_name),
    status: CELL.readSelect(c.status),
    executor: CELL.readSelect(c.executor),
    push_status: CELL.readSelect(c.push_status),
  };
}

const block = (code, reason) => ({ allowed: false, code, reason });

/** 纯函数：待办本身是否允许推进（不需要读群）。 */
export function checkTodo(todo) {
  if (todo.push_status === PUSH_STATUS.PUSHED) return block('already_pushed', '这条待办已经推进过');
  if (todo.executor !== EXECUTOR.BOT) return block('executor_not_bot', `执行方是「${todo.executor ?? '未判定'}」，只推进执行方为 Bot 的待办`);
  if (todo.status !== DEFAULT_STATUS) return block('status_not_pending', `状态是「${todo.status ?? '空'}」，只推进待处理的待办`);
  return { allowed: true };
}

/** 纯函数：群和目标是否允许推进。 */
export function checkGroup(members, botId) {
  if (!members.self_bot_in_group) return block('self_not_in_group', '巡检Bot不在群');
  if (members.truncated) return block('members_truncated', '群成员名单不完整，无法确认是 Bot 群');
  if (!members.is_bot_group) {
    return block('not_bot_group', `不是 Bot 群（人类成员 ${members.human_count} 个、其他 Bot ${members.bots.length} 个；要求恰好 1 个人且至少 1 个其他 Bot）`);
  }
  if (members.self_bot && (botId === members.self_bot.app_id || botId === members.self_bot.open_id)) {
    return block('target_is_self', '不能推进巡检Bot自己');
  }
  if (!findTarget(members, botId)) return block('target_not_in_group', `${botId} 不是本群的 Bot`);
  return { allowed: true };
}

/** 纯函数：防打扰与防循环。history 为 fetchPushHistory 的结果。 */
export function checkTiming(now, settings, history) {
  if (isQuietTime(now, settings)) return block('quiet_hours', '免打扰时段（夜间或周末）不推进');
  if (!history.complete) return block('history_truncated', '群消息太多，读不全判定所需的历史，本轮不推进');
  if (history.last?.self_push) return block('awaiting_reply', '群里最后一条消息是巡检推进，还没有新进展');
  const lastPush = history.pushes[0];
  const silenceMs = settings.push_silence_minutes * 60 * 1000;
  if (lastPush !== undefined && now - lastPush < silenceMs) {
    return block('too_soon', `距上次推进不到 ${settings.push_silence_minutes} 分钟`);
  }
  const { dayStart } = shanghaiClock(now);
  const today = history.pushes.filter((t) => t >= dayStart).length;
  if (today >= settings.push_daily_limit) return block('daily_limit', `今天已推进 ${today} 次，达到上限 ${settings.push_daily_limit}`);
  return { allowed: true };
}

/** 校验并规范化推进正文：不能为空、不能自带 @、不超长；去掉重复的标记和结尾提示。 */
export function normalizePushText(text) {
  let body = String(text ?? '').trim();
  if (/<at\b/i.test(body)) throw new InboxError(ErrorCode.INVALID_ARGS, '--text 里不能带 <at>，@ 由命令按 --bot 添加，一次只 @ 一个 Bot');
  body = body.split(PUSH_MARKER).join('').split(PUSH_FOOTER).join('').trim();
  if (!body) throw new InboxError(ErrorCode.INVALID_ARGS, '--text 不能为空');
  if (body.length > MAX_TEXT_CHARS) throw new InboxError(ErrorCode.INVALID_ARGS, `--text 不能超过 ${MAX_TEXT_CHARS} 字`);
  return body;
}

/** 组装推进消息：@目标 + 标记 + 正文 + 固定结尾提示。 */
export function composePushText(target, body) {
  const name = String(target.name ?? '').replace(/[<>]/g, '');
  return `<at user_id="${target.open_id}">${name}</at> ${PUSH_MARKER}\n${body}\n${PUSH_FOOTER}`;
}
