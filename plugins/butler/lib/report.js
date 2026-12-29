// 要告诉我的事：新的、结束的、要问的、出错的。前两类的「已告诉」写在表里，后两类按天记在 state.json。
// 没有配置时也能用：report list 只提醒去初始化，report done 照样记日期。

import { ButlerError, ErrorCode } from './errors.js';
import { requireConfig } from './config.js';
import { formatDay, parseTime } from './time.js';
import { chatLink, chatNames, requireChatId } from './chat.js';
import { lacksDecision } from './mine.js';
import { checkMessage } from './message-link.js';
import { DIRECT, ENDED, assertWorkChat, getById, isEnded, markMineReported, requireId, tableOf } from './todo.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** 扫描开始超过这么久仍没有结束时间，就当中途死了。 */
const UNFINISHED_MS = HOUR;
/** 扫描只在 9 点到 20 点之间跑，算「多久没扫描」时夜里不计，否则每天早上都会误报。 */
const SCAN_HOURS = [9, 20];

/** from 到 to 之间落在扫描时段内的毫秒数。 */
export function scanTimeBetween(from, to) {
  let total = 0;
  for (let day = parseTime(formatDay(from)); day < to; day += DAY) {
    total += Math.max(0, Math.min(to, day + SCAN_HOURS[1] * HOUR) - Math.max(from, day + SCAN_HOURS[0] * HOUR));
  }
  return total;
}

function parseErrors(text) {
  try {
    const list = JSON.parse(text);
    if (Array.isArray(list)) return list;
  } catch { /* 被手工改过 */ }
  return [{ code: ErrorCode.INTERNAL, message: text }];
}

/** 近 24 小时的运行日志里记下的错误，day 是那一轮的日期。带上前一天，否则最后一次巡检之后才记下的会漏报。 */
async function loggedErrors(ctx, now) {
  const runs = (await ctx.tables.runs.list(
    [['started_at', 'since_day', now - DAY], ['errors', 'non_empty']],
    { sort: [['started_at', 'asc']] },
  )).filter((row) => row.started_at > now - DAY);
  const errors = runs.flatMap((row) => parseErrors(row.errors).map((e) => ({ ...e, day: formatDay(row.started_at) })));
  const chatIds = [...new Set(errors.map((e) => e.chat_id).filter(Boolean))];
  const chats = chatIds.length
    ? await ctx.tables.chats.listIn('chat_id', chatIds)
    : [];
  const names = new Map(chats.filter((c) => c.chat_name).map((c) => [c.chat_id, c.chat_name]));
  const looked = await chatNames(ctx, chats.filter((c) => !c.chat_name).map((c) => c.chat_id));
  return errors.map(({ code, chat_id: chatId, message, day }) => {
    const name = names.get(chatId) ?? looked.get(chatId);
    return { day, key: chatId ? `${chatId}:${code}` : code, message: name && !message.includes(name) ? `「${name}」：${message}` : message };
  });
}

/** 扫描有没有按时跑、最近一轮有没有跑完。 */
async function scanErrors(ctx, now) {
  const [last] = await ctx.tables.runs.list([['kind', '==', '扫描']], { sort: [['started_at', 'desc']], limit: 1 });
  // 从没扫描过时，从第一条日志算起；日志也没有说明刚初始化
  const [first] = last ? [] : await ctx.tables.runs.list(undefined, { sort: [['started_at', 'asc']], limit: 1 });
  const since = (last ?? first)?.started_at;
  if (!since) return [];
  const errors = [];
  const hours = ctx.settings.scan_overdue_hours;
  if (scanTimeBetween(since, now) > hours * HOUR) {
    errors.push({ key: 'scan_overdue', message: `超过 ${hours} 小时没有新的扫描，请检查「管家扫描」定时任务` });
  }
  if (last && !last.finished_at && now - since > UNFINISHED_MS) {
    errors.push({ key: 'scan_unfinished', message: `扫描 ${last.run_id} 开始超过 1 小时仍没有结束，没处理完的群下一轮会重读` });
  }
  return errors;
}

/** 同时核对几条依据的链接。 */
const LINK_CONCURRENCY = 5;

/** 结束的事项加上依据消息的直达链接；取不到就用群链接，我亲口说的和在表格里手工关的没有链接。 */
async function closedItems(ctx, rows) {
  const items = [];
  for (let i = 0; i < rows.length; i += LINK_CONCURRENCY) {
    items.push(...await Promise.all(rows.slice(i, i + LINK_CONCURRENCY).map(async (row) => {
      const { id, status, title, result, close_evidence: evidence, chat_id: chatId } = row;
      const auto = /^om_\w+$/.test(evidence ?? '');
      return { id, status, title, result, close_evidence: evidence, evidence_link: auto ? (await checkMessage(ctx, chatId, evidence)).link : null };
    })));
  }
  return items;
}

/** 编号 → 管家待办。 */
async function todosById(ctx, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  const rows = unique.length ? await ctx.tables.todos.listIn('id', unique) : [];
  return new Map(rows.map((row) => [row.id, row]));
}

export async function listReport(ctx) {
  const now = ctx.now();
  const today = formatDay(now);
  const { asked, error_reported: reported, joins, join_errors: joinErrors } = ctx.state.read();
  /** 同一种错误只留最后一次的说明；它发生的当天或之后已经报过的去掉。没写 day 的是今天的。 */
  const freshErrors = (errors) => [...new Map(errors.map((e) => [e.key, e])).values()]
    .filter(({ key, day = today }) => !(reported[key] >= day))
    .map(({ key, message }) => ({ key, message }));

  if (!ctx.config) {
    const message = notInitialized(ctx).message;
    return { new: [], closed: [], ask: [], joined: [], errors: freshErrors([{ key: ErrorCode.NOT_INITIALIZED, message }]) };
  }

  const { todos, mine } = ctx.tables;
  const unreported = [['status', 'in', ENDED], ['closed_reported_at', 'empty']];
  const byAge = { sort: [['created_at', 'asc']] };
  const added = await mine.list([['status', '==', '待处理'], ['reported_at', 'empty']], byAge);
  const closedTodos = await todos.list(unreported, byAge);
  const closedMine = await mine.list(unreported, byAge);
  // 已经问过我但还没定下结论的不看「结束汇报时间」，否则报过一次就不再问了
  const undecided = (await mine.list([['kind', '==', '待决定'], ['status', '==', '已完成'], ['result', 'empty']], byAge)).filter(lacksDecision);
  const linked = await todosById(ctx, [...closedMine, ...undecided].map((m) => m.from_todo));

  const waiting = undecided.filter((m) => {
    const todo = linked.get(m.from_todo);
    return todo?.mine_id === m.id && todo.status === '等我处理';
  });
  // 派到哪个群由单聊会话先问我，问过就记在 asked 里；之后没定下来的每天再问一次
  const unplaced = (await todos.list([['status', '==', '待派发'], ['source', '==', DIRECT], ['work_chat_id', 'empty']], byAge)).filter((t) => asked[t.id]);

  // 管家进了哪些群。已经被移出去的不用说
  const entered = Object.keys(joins).filter((id) => joins[id].status === 'joined' && !joins[id].reported);
  const names = await chatNames(ctx, entered);

  return {
    new: added.map(({ id, kind, title }) => ({ id, kind, title })),
    closed: await closedItems(ctx, [
      ...closedTodos,
      ...closedMine.filter((m) => !waiting.some((w) => w.id === m.id) && !(linked.has(m.from_todo) && isEnded(linked.get(m.from_todo)))),
    ]),
    ask: [
      ...waiting.map(({ id, title }) => ({ id, title, message: '你在表格里关了这条待决定，但没写结论，结论是什么？' })),
      ...unplaced.map(({ id, title }) => ({ id, title, message: '有几个相近的群，还没定派到哪个' })),
    ].filter(({ id }) => asked[id] !== today),
    joined: entered.map((id) => ({ chat_id: id, chat_name: names.get(id), link: chatLink(id) })),
    errors: freshErrors([
      ...await loggedErrors(ctx, now), ...await scanErrors(ctx, now), ...Object.entries(joinErrors).map(([key, e]) => ({ key, ...e })),
    ]),
  };
}

/** 没有可用配置的原因。 */
function notInitialized(ctx) {
  try {
    requireConfig(ctx.home, ctx.template);
  } catch (e) {
    return e;
  }
  return new ButlerError(ErrorCode.NOT_INITIALIZED, '没有可用的配置');
}

/**
 * 通知发出后标记。已经标记过的不重复写，返回各类这次实际写了几条。
 * @param {{new?: string[], closed?: string[], ask?: string[], joined?: string[], errors?: string[]}} ids
 */
export async function markReported(ctx, { new: added = [], closed = [], ask = [], joined = [], errors = [] }) {
  added.forEach((id) => requireId(id, 'M'));
  [...closed, ...ask].forEach((id) => requireId(id));
  joined.forEach(requireChatId);
  if ((added.length || closed.length) && !ctx.config) throw notInitialized(ctx);
  const now = ctx.now();
  const today = formatDay(now);
  return ctx.withWriteLock(async () => {
    const read = async (ids) => {
      const rows = [];
      for (const id of new Set(ids)) rows.push(await getById(ctx, id));
      return rows;
    };
    // 先全部查到再写，编号写错时一条都不标
    const newRows = (await read(added)).filter((row) => !row.reported_at);
    // 通知之后又被重开的不标，否则它下次结束就不会再报
    const endedRows = (await read(closed)).filter(isEnded);
    const closedRows = endedRows.filter((row) => !row.closed_reported_at);
    for (const row of newRows) await ctx.tables.mine.update(row.record_id, { reported_at: now });
    // 先标 B 名下的 M 再标 B：中途中断时 B 还会再报，重跑能补完
    for (const row of endedRows) if (tableOf(row.id) === 'todos') await markMineReported(ctx, row.id);
    for (const row of closedRows) await ctx.tables[tableOf(row.id)].update(row.record_id, { closed_reported_at: now });
    const count = { new: newRows.length, closed: closedRows.length, ask: 0, joined: 0, errors: 0 };
    if (ask.length || joined.length || errors.length) {
      await ctx.state.update((state) => {
        const mark = (record, keys) => {
          const fresh = [...new Set(keys)].filter((key) => record[key] !== today);
          for (const key of fresh) record[key] = today;
          return fresh.length;
        };
        count.ask = mark(state.asked, ask);
        count.errors = mark(state.error_reported, errors);
        for (const key of errors) delete state.join_errors[key];
        for (const id of new Set(joined)) {
          if (!state.joins[id] || state.joins[id].reported) continue;
          state.joins[id].reported = true;
          count.joined += 1;
        }
      });
    }
    return count;
  });
}

/** 单聊消息里每段文字最多多长，全文在表格里。 */
const MAX_TEXT = 2000;

function pushText(ctx, todo, mine) {
  const cut = (text) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}……（全文见表格）` : text);
  const lines = mine
    ? [`【${mine.id}】${mine.kind}：${mine.title}`, mine.reason, mine.options, mine.kind === '待决定' ? `回复「${mine.id} 选 …」即可，管家会接着办。` : `办完回复「${mine.id} 已处理」。`]
    : [`【${todo.id}】${todo.status}：${todo.title}`, todo.result];
  return [...lines.filter(Boolean).map(cut), todo.work_chat_id && `办事群：${chatLink(todo.work_chat_id)}`].filter(Boolean).join('\n');
}

/**
 * 把我直接派的任务的结果，或要我处理的事，以管家身份发到我的单聊，并标记为已告诉。
 * 已经告诉过的不再发，message_id 为 null。发送带幂等键：发出后没标记成功，重跑也不会多发。
 */
export async function pushReport(ctx, id) {
  requireId(id, 'B');
  if (!ctx.config) throw notInitialized(ctx);
  return ctx.withWriteLock(async () => {
    const todo = await getById(ctx, id, 'B');
    await assertWorkChat(ctx, todo);
    if (todo.source !== DIRECT) throw new ButlerError(ErrorCode.INVALID_ARGS, `${id} 是群消息来的，由巡检通知，不用 report push`);
    const mine = todo.status === '等我处理' ? await getById(ctx, todo.mine_id, 'M') : null;
    if (!mine && !isEnded(todo)) throw new ButlerError(ErrorCode.INVALID_TRANSITION, `${id} 还是「${todo.status}」，办完或转给我之后才能通知`);
    const [row, field] = mine ? [mine, 'reported_at'] : [todo, 'closed_reported_at'];
    let messageId = null;
    if (!row[field]) {
      const data = await ctx.lark.bot(['im', '+messages-send', '--user-id', ctx.config.open_id, '--text', pushText(ctx, todo, mine),
        '--idempotency-key', `butler-${row.id}-${row.updated_at ?? 0}`]);
      messageId = data?.message_id ?? null;
    }
    // 先标 B 名下的 M 再标 B，理由同 markReported
    if (!mine) await markMineReported(ctx, id);
    if (!row[field]) await ctx.tables[tableOf(row.id)].update(row.record_id, { [field]: ctx.now() });
    return { id, message_id: messageId };
  });
}
