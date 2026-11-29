// 从聊天记录统计助理的推进和提醒，代替在表里存状态。见设计第 2.2 节。
//
// 助理发的消息开头带固定标记：
//   推进：@<bot> 【巡检推进】…            （@ 的对象即推进对象）
//   提醒：@<owner> 【需要决策】<事项> #<事项标识>   （另有【请明确目标】【推进无回应】）

export const PUSH_MARKER = '【巡检推进】';

/** 提醒类型 → 标记。kind 也是 escalate --kind 的取值。 */
export const ESCALATE_MARKERS = Object.freeze({
  decision: '【需要决策】',
  ask_goal: '【请明确目标】',
  no_response: '【推进无回应】',
});

const KEY_RE = /#([^\s#]+)\s*$/;

/** 东八区当天 0 点（毫秒）。 */
export function startOfDayUtc8(nowMs) {
  const offset = 8 * 3600 * 1000;
  const day = 24 * 3600 * 1000;
  return Math.floor((nowMs + offset) / day) * day - offset;
}

/** 解析助理自己发的一条消息：推进、提醒，或都不是。 */
export function parseOwnMessage(msg) {
  const firstLine = msg.text.split('\n')[0];
  if (firstLine.includes(PUSH_MARKER)) {
    return { type: 'push', at: msg.create_time, target_open_id: msg.mention_ids[0] ?? null };
  }
  for (const [kind, marker] of Object.entries(ESCALATE_MARKERS)) {
    if (firstLine.includes(marker)) {
      const key = firstLine.match(KEY_RE)?.[1] ?? null;
      return { type: 'escalate', kind, key, at: msg.create_time };
    }
  }
  return null;
}

/**
 * 纯函数：统计一个群的推进与提醒情况。
 * @param {Array} messages 压缩后的消息（任意顺序）
 * @param {{nowMs: number, bots: {app_id: string, open_id: string, name: string|null}[]}} opts
 */
export function summarizeHistory(messages, { nowMs, bots = [] }) {
  const sorted = [...messages].sort((a, b) => a.create_time - b.create_time);
  const dayStart = startOfDayUtc8(nowMs);
  const pushes = [];
  const escalations = [];
  let lastOtherAt = null;
  for (const msg of sorted) {
    if (msg.sender.type === 'self') {
      const own = parseOwnMessage(msg);
      if (own?.type === 'push') pushes.push(own);
      else if (own?.type === 'escalate') escalations.push(own);
    } else if (msg.sender.type !== 'system') {
      lastOtherAt = msg.create_time;
    }
  }
  const lastPush = pushes[pushes.length - 1] ?? null;
  let awaitingReply = null;
  let activitySincePush = true;
  if (lastPush) {
    const after = sorted.filter((m) => m.create_time > lastPush.at && m.sender.type !== 'self' && m.sender.type !== 'system');
    activitySincePush = after.length > 0;
    const target = bots.find((b) => b.open_id === lastPush.target_open_id) ?? null;
    const replied = target ? after.some((m) => m.sender.id === target.app_id) : after.some((m) => m.sender.type === 'bot');
    if (!replied) {
      awaitingReply = { app_id: target?.app_id ?? null, name: target?.name ?? null, at: lastPush.at };
    }
  }
  return {
    today_count: pushes.filter((p) => p.at >= dayStart).length,
    last_push: lastPush,
    awaiting_reply: awaitingReply,
    activity_since_push: activitySincePush,
    last_other_at: lastOtherAt,
    escalations,
  };
}

/** 某事项标识在 since（毫秒）之后是否已提醒过。 */
export function escalatedSince(history, key, sinceMs) {
  return history.escalations.some((e) => e.key === key && e.at >= sinceMs);
}
