// 管家待办（B），以及两张待办表共用的部分：状态流转表、编号、去重、并入、结束一条。
//
// 涉及两张表的操作，写入顺序按设计文档第 8.8 节固定；从读到写全程持有写锁。
// 中途崩溃后重跑同一条命令，会接着补完另一半。

import { randomInt } from 'node:crypto';
import { ButlerError, ErrorCode } from './errors.js';
import { chatNames, chatType, requireChatId } from './chat.js';
import { checkMessage, isGone } from './message-link.js';
import { formatTime, parseTime } from './time.js';

export const DIRECT = '我直接派的';
export const ENDED = ['已完成', '已取消'];
export const isEnded = (row) => ENDED.includes(row.status);

const invalid = (message) => new ButlerError(ErrorCode.INVALID_ARGS, message);

// ---------- 状态流转 ----------

/**
 * 管家待办的全部合法流转：动作 → 当前状态 → 可以变成的状态。其余一律 invalid_transition。
 */
export const TRANSITIONS = Object.freeze({
  /** todo update */
  update: {
    待派发: ['已完成', '已取消'],
    进行中: ['等别人', '已完成', '已取消'],
    等别人: ['待派发', '已完成', '已取消'],
    等我处理: ['已完成', '已取消'],
  },
  /** todo update --status 进行中，mine reopen */
  reopen: { 已完成: ['进行中'], 已取消: ['进行中'] },
  /** mine add */
  transfer: { 待派发: ['等我处理'], 进行中: ['等我处理'], 等别人: ['等我处理'] },
  /** mine update，以及我在表格里关了 M 之后的 mine reopen */
  mine_closed: { 等我处理: ['进行中', '等别人', '已完成', '已取消'] },
  dispatch: { 待派发: ['进行中'], 进行中: ['进行中'], 等别人: ['进行中'] },
  /** 触发明确失败，退回派发前的状态 */
  dispatch_failed: { 进行中: ['待派发', '进行中', '等别人'] },
});

function transitionHint(from, to) {
  if (ENDED.includes(from)) return '，要接着办请先重开';
  if (from === '等我处理') return '，要继续办请用 mine update';
  if (to === '等我处理') return '，转给我要用 mine add';
  if (to === '进行中') return '，「进行中」只能由 dispatch 或重开设置';
  return '';
}

/** @param {keyof typeof TRANSITIONS} action */
export function checkTransition(todo, action, to) {
  if (TRANSITIONS[action][todo.status]?.includes(to)) return;
  throw new ButlerError(ErrorCode.INVALID_TRANSITION, `${todo.id} 现在是「${todo.status}」，不能改为「${to}」${transitionHint(todo.status, to)}`);
}

// ---------- 参数校验 ----------

/** 对象里只能有 allowed 中的字段，required 必须是非空文本。返回去掉首尾空白的副本。 */
export function checkFields(input, { label, allowed, required }) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid(`${label} 要是一个 JSON 对象`);
  const out = Object.fromEntries(Object.entries(input)
    .map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v])
    .filter(([, v]) => v !== null && v !== undefined && v !== ''));
  const extra = Object.keys(out).filter((k) => !allowed.includes(k));
  if (extra.length) throw invalid(`${label} 不能填 ${extra.join('、')}`);
  const missing = required.filter((k) => out[k] === undefined);
  if (missing.length) throw invalid(`${label} 缺少 ${missing.join('、')}`);
  return out;
}

export function checkText(input, keys, label) {
  for (const key of keys) {
    if (input[key] !== undefined && typeof input[key] !== 'string') throw invalid(`${label} 的 ${key} 要是文本`);
  }
}

export function checkOption(ctx, table, key, value, label = key) {
  const names = ctx.template.tables[table].fields[key].options.map((o) => o.name);
  if (!names.includes(value)) throw invalid(`${label} 只能是 ${names.join(' / ')}，收到：${JSON.stringify(value)}`);
}

export function requireMessageId(value) {
  if (/^om_\w+$/.test(value)) return value;
  throw invalid(`消息 ID 要以 om_ 开头，收到：${value}`);
}

/** `YYYY-MM-DD` → 毫秒。 */
export function parseDue(value) {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(value) ? parseTime(value) : null;
  if (ms === null) throw invalid(`due 的格式是 YYYY-MM-DD，收到：${JSON.stringify(value)}`);
  return ms;
}

export function parseReviewAt(value) {
  const ms = parseTime(value);
  if (ms === null) throw invalid(`复查时间的格式是 YYYY-MM-DD 或 YYYY-MM-DD HH:mm，收到：${JSON.stringify(value)}`);
  return ms;
}

/** 群消息来的待办必填的来源字段。 */
export const SOURCE_FIELDS = ['chat_id', 'message_id', 'evidence', 'owner_basis'];

export function checkSource(ctx, item) {
  requireChatId(item.chat_id);
  requireMessageId(item.message_id);
  checkOption(ctx, 'todos', 'owner_basis', item.owner_basis);
}

/** 并入和「是另一件事」只能选一个。 */
export function checkMergeChoice(item, label) {
  if (item.merge_into && item.new_reason) throw invalid(`${label} 的 merge_into 和 new_reason 只能填一个`);
  if (item.merge_into) requireId(item.merge_into);
}

// ---------- 读写 ----------

const TABLE_BY_PREFIX = { B: 'todos', M: 'mine' };

export function requireId(id, prefix = 'BM') {
  if (new RegExp(`^[${prefix}]-\\w{4}$`).test(id)) return id;
  throw invalid(`编号的格式是 ${[...prefix].map((p) => `${p}-7K2M`).join(' 或 ')}，收到：${id}`);
}

export const tableOf = (id) => TABLE_BY_PREFIX[id[0]];

export async function getById(ctx, id, prefix) {
  requireId(id, prefix);
  const [row] = await ctx.tables[tableOf(id)].list([['id', '==', id]], { limit: 1 });
  if (!row) throw new ButlerError(ErrorCode.NOT_FOUND, `找不到 ${id}`);
  return row;
}

/** 改一行并刷新更新时间，返回改后的行。 */
export async function save(ctx, row, patch) {
  const values = { ...patch, updated_at: ctx.now() };
  await ctx.tables[tableOf(row.id)].update(row.record_id, values);
  return { ...row, ...values };
}

/** 数字去掉 0、1，字母去掉容易看混的 B I L O S U V Z。 */
const ID_CHARS = '23456789ACDEFGHJKMNPQRTWXY';

/** 生成 count 个没用过的编号。 */
export async function newIds(ctx, prefix, count) {
  const ids = new Set();
  while (ids.size < count) {
    const fresh = new Set();
    while (ids.size + fresh.size < count) {
      const id = `${prefix}-${Array.from({ length: 4 }, () => ID_CHARS[randomInt(ID_CHARS.length)]).join('')}`;
      if (!ids.has(id)) fresh.add(id);
    }
    const used = await ctx.tables[TABLE_BY_PREFIX[prefix]].list({ logic: 'or', conditions: [...fresh].map((id) => ['id', '==', id]) });
    for (const { id } of used) fresh.delete(id);
    for (const id of fresh) ids.add(id);
  }
  return [...ids];
}

/** 追加一条带时间的记录。 */
export function appendLine(existing, text, now) {
  const line = `${formatTime(now)} ${text}`;
  return existing ? `${existing}\n${line}` : line;
}

/** appendLine 写过的记录里有没有内容完全相同的一条。 */
const hasLine = (existing, text) => (existing ?? '').split(/\n(?=\d{4}-\d{2}-\d{2} \d{2}:\d{2} )/).some((line) => line.slice(17) === text);

/** 表格行 → 命令输出：时间转成北京时间文本，只精确到天的不带 00:00。 */
export function view(ctx, table, row, { omitEmpty = false } = {}) {
  const out = {};
  for (const [key, def] of Object.entries(ctx.template.tables[table].fields)) {
    const value = row[key];
    if (!(omitEmpty && value === null)) out[key] = def.type === 'datetime' && value !== null ? formatTime(value).replace(/ 00:00$/, '') : value;
    if (def.label && !(omitEmpty && row[def.label] === null)) out[def.label] = row[def.label];
  }
  return out;
}

/** 群组列为空的行没有群名，按群 ID 补上。已结束的不去查，直接用群 ID：历史多了会很慢。 */
export async function withChatNames(ctx, rows) {
  const lacking = rows.filter((row) => row.chat_id && !row.chat_name);
  const names = await chatNames(ctx, lacking.filter((row) => !isEnded(row)).map((row) => row.chat_id));
  for (const row of lacking) row.chat_name = names.get(row.chat_id) ?? row.chat_id;
  return rows;
}

// ---------- 办事群限制 ----------

/** 当前会话是不是办事群：不是单聊、后台群和本机终端。 */
export const isWorkChat = (ctx) => Boolean(ctx.chatId) && ![ctx.config.p2p_chat_id, ctx.config.backstage_chat_id].includes(ctx.chatId);

/** 办事群会话只能改「办事群ID」是自己的管家待办；单聊、后台群和本机终端不限。 */
export async function assertWorkChat(ctx, todo) {
  if (!isWorkChat(ctx) || todo.work_chat_id === ctx.chatId) return;
  if (!todo.work_chat_id) throw new ButlerError(ErrorCode.NOT_WORK_CHAT, `${todo.id} 还没有定办事群，本群不能处理`);
  const [shadow] = await ctx.tables.shadows.list([['shadow_chat_id', '==', todo.work_chat_id]], { limit: 1 });
  const name = shadow?.name || (todo.work_chat_id === todo.chat_id && todo.chat_name)
    || (await chatNames(ctx, [todo.work_chat_id])).get(todo.work_chat_id);
  throw new ButlerError(ErrorCode.NOT_WORK_CHAT, `${todo.id} 已转到「${name}」，本群不要再处理`);
}

// ---------- 去重和并入 ----------

export const messageIds = (row) => (row.message_ids ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
const hasMessage = (row, id) => messageIds(row).includes(id);

/**
 * 核对群消息来的待办的来源消息，并补全写表和查重要用的信息。消息不存在或不在这个群时抛 invalid_args。
 * 要调飞书，所以在拿写锁之前做。
 */
export async function resolveSource(ctx, item, label) {
  const { problem, link, parent_id: parentId } = await checkMessage(ctx, item.chat_id, item.message_id);
  if (problem) throw invalid(`${label}的来源不对：${problem}。message_id 和 chat_id 要照抄 butler messages 的输出`);
  if (item.merge_into) return {};
  return { link, parent_id: parentId };
}

/** 核对依据的消息：要存在，并且在这条待办的源群里。没有源群的只核对存在。 */
export async function checkEvidence(ctx, row, messageId) {
  requireMessageId(messageId);
  const { problem } = await checkMessage(ctx, row.chat_id, messageId);
  if (problem) throw invalid(`--evidence-message 不对：${problem}`);
}

/** 消息的发送时间和发送人。查不到结论时抛错：自动关闭宁可不关，也不凭没核对过的依据关。 */
async function sentAt(ctx, chatId, messageId, label) {
  const { problem, created_at: at, sender_id: senderId, error } = await checkMessage(ctx, chatId, messageId);
  if (problem) throw invalid(`${label}不对：${problem}`);
  if (at !== null) return { at, senderId };
  if (!error || isGone(error)) throw invalid(`${label} ${messageId} 已删除或没有发送时间，不能自动关闭`);
  throw new ButlerError(error.code ?? ErrorCode.LARK_ERROR, `没能核对${label} ${messageId}，没有关闭，可以重试：${error.message}`, error.lark);
}

const MINUTE = 60_000;
/** reopenTodo、reopenMine 写下的重开记录，见 appendLine。 */
const REOPENED = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}) 重开(?: M-\w{4})?：/gm;

/** 最近一次重开的时间，只精确到分钟，所以取那一分钟的末尾；没有重开过为 0。 */
function reopenedAt(rows) {
  const times = rows.flatMap((row) => [...`${row.progress ?? ''}\n${row.reason ?? ''}`.matchAll(REOPENED)]).map(([, time]) => parseTime(time) + MINUTE);
  return Math.max(0, ...times);
}

/** 这条的关闭依据里有没有这条消息。 */
export const closedBy = (row, messageId) => Boolean(messageId) && (row.close_evidence ?? '').split('；').includes(messageId);

/**
 * 自动关闭（只有群消息作依据，不是我亲口说的）的核对：依据要在源群里，不是管家自己发的，晚于最后一条来源消息，也晚于最近一次重开。
 * 已经用同一条依据结束的不再核对，那是重跑。
 * @param {object[]} linked 关联的 B 或 M。重开可能只记在其中一边
 */
export async function checkCloseEvidence(ctx, row, linked, messageId) {
  requireMessageId(messageId);
  if (isEnded(row) && closedBy(row, messageId)) return;
  const source = messageIds(row).at(-1);
  if (!row.chat_id || !source) throw invalid(`${row.id} 没有来源群消息，不能靠群消息关闭`);
  // 我在表格里直接把状态改回来的，没有重开记录，但依据还留着
  if (!isEnded(row) && closedBy(row, messageId)) throw invalid(`${row.id} 用 ${messageId} 关闭过又被改回来，不能再用它关闭`);
  const { at, senderId } = await sentAt(ctx, row.chat_id, messageId, '--evidence-message');
  if (senderId === ctx.config.app_id) throw invalid(`--evidence-message 不对：${messageId} 是管家自己发的，不能用来关闭`);
  if (at < reopenedAt([row, ...linked])) throw invalid(`--evidence-message 不对：${messageId} 早于 ${row.id} 最近一次重开，不能再用它关闭`);
  if (at <= (await sentAt(ctx, row.chat_id, source, '来源消息')).at) throw invalid(`--evidence-message 不对：${messageId} 不晚于来源消息 ${source}`);
}

/**
 * 从两张表读出可能重复的行。
 * @param {{message_id?: string, parent_id?: string, title: string}[]} items 有 message_id 的按消息查，没有的按标题查
 * @returns {Promise<{todos: object[], mine: object[]}>}
 */
export async function loadRelated(ctx, items) {
  const conditions = items.flatMap((item) => (item.message_id
    ? [item.message_id, item.parent_id].filter(Boolean).map((id) => ['message_ids', 'contains', id])
    : [['title', '==', item.title]]));
  if (!conditions.length) return { todos: [], mine: [] };
  const where = { logic: 'or', conditions };
  return { todos: await ctx.tables.todos.list(where), mine: await ctx.tables.mine.list(where) };
}

/**
 * 在 loadRelated 的结果里精确比对，返回相似的已有待办。
 * 同一件事既有 B 又有它转来的 M 时只列 B。
 * 填了 new_reason 就跳过，只保留来源和标题都一样的：那是同一条命令重跑，不是另一件事。
 */
export function findSimilar(related, item) {
  const hit = (row) => (item.message_id
    ? hasMessage(row, item.message_id) || (item.parent_id && !isEnded(row) && hasMessage(row, item.parent_id))
    : !isEnded(row) && row.title === item.title);
  const isRetry = (row) => row.title === item.title && (item.message_id ? hasMessage(row, item.message_id) : row.detail === item.detail);
  const todos = related.todos.filter(hit);
  const mine = related.mine.filter((m) => hit(m) && !todos.some((t) => t.id === m.from_todo));
  return [...todos, ...mine]
    .filter((row) => !item.new_reason || isRetry(row))
    .map(({ id, title, status }) => ({ id, title, status }));
}

/** 读出要并入的那条并检查能不能并入。 */
export async function loadMergeTarget(ctx, id) {
  const row = await getById(ctx, id);
  if (isEnded(row)) {
    throw new ButlerError(ErrorCode.INVALID_TRANSITION, `${id} ${row.status}，不能并入。同一件事已经结束就不用再记；是另一件事就填 new_reason`);
  }
  if (tableOf(id) === 'todos') await assertWorkChat(ctx, row);
  return row;
}

/**
 * 并入已有待办要改的字段：追加来源消息和进展。我的待办没有进展列，记在转交原因里。
 * 已经并入过时返回 null。
 */
export function mergePatch(row, item, now) {
  if (item.message_id && hasMessage(row, item.message_id)) return null;
  const text = item.message_id
    ? `新消息${item.proposer ? `（${item.proposer}）` : ''}：${item.evidence}`
    : `补充：${item.detail}`;
  const key = tableOf(row.id) === 'todos' ? 'progress' : 'reason';
  if (!item.message_id && hasLine(row[key], text)) return null;
  return {
    ...(item.message_id && { message_ids: [...messageIds(row), item.message_id].join('\n') }),
    [key]: appendLine(row[key], text, now),
    ...(key === 'progress' && { dispatch_count: 0 }),
  };
}

// ---------- todo add ----------

const ADD_FIELDS = ['source', 'title', 'detail', 'due', 'merge_into', 'new_reason'];

function checkAddItem(ctx, input, i) {
  const label = `第 ${i + 1} 项`;
  checkOption(ctx, 'todos', 'source', input?.source, `${label} 的 source`);
  const direct = input.source === DIRECT;
  const allowed = direct ? ADD_FIELDS : [...ADD_FIELDS, ...SOURCE_FIELDS, 'proposer'];
  const item = checkFields(input, {
    label: `${label}（${input.source}）`,
    allowed,
    required: ['title', ...(direct ? ['detail'] : SOURCE_FIELDS)],
  });
  checkText(item, allowed, label);
  if (!direct) checkSource(ctx, item);
  checkMergeChoice(item, label);
  if (item.due !== undefined) item.due = parseDue(item.due);
  return item;
}

/**
 * 整批先校验再写，任何一项不合法就一条都不写。
 * @param {object[]} input 每项字段见设计文档第 7.4 节
 * @returns {Promise<{result: 'created'|'merged'|'similar', id: string|null, existing: object[]}[]>}
 */
export async function addTodos(ctx, input) {
  if (!Array.isArray(input) || !input.length) throw invalid('todo add 的 JSON 要是非空数组');
  const items = input.map((item, i) => checkAddItem(ctx, item, i));
  for (const [i, item] of items.entries()) {
    if (item.message_id) Object.assign(item, await resolveSource(ctx, item, `第 ${i + 1} 项`));
  }
  return ctx.withWriteLock(async () => {
    const targets = new Map();
    for (const { merge_into: id } of items) {
      if (id && !targets.has(id)) targets.set(id, await loadMergeTarget(ctx, id));
    }
    // 新建和并入的结果随时放回 related，这样同一批里的后一项也能查到前一项
    const related = await loadRelated(ctx, items);
    const ids = await newIds(ctx, 'B', items.filter((item) => !item.merge_into).length);
    const now = ctx.now();
    const creates = [];
    const merges = new Map();
    const results = items.map((item) => {
      if (item.merge_into) {
        const row = targets.get(item.merge_into);
        const patch = mergePatch(row, item, now);
        if (patch) {
          Object.assign(row, patch);
          merges.set(row, { ...merges.get(row), ...patch });
          const pool = related[tableOf(row.id)];
          pool.splice(0, pool.length, ...pool.filter((r) => r.id !== row.id), row);
        }
        return { result: 'merged', id: row.id, existing: [] };
      }
      const existing = findSimilar(related, item);
      if (existing.length) return { result: 'similar', id: null, existing };
      const { message_id: messageId, parent_id: _p, new_reason: _r, ...fields } = item;
      const row = {
        ...fields, id: ids.pop(), status: '待派发', message_ids: messageId, dispatch_count: 0, review_count: 0, created_at: now, updated_at: now,
      };
      creates.push(row);
      related.todos.push(row);
      return { result: 'created', id: row.id, existing: [] };
    });
    if (creates.length) await ctx.tables.todos.createMany(creates);
    for (const [row, patch] of merges) await save(ctx, row, patch);
    return results;
  });
}

// ---------- todo list / show ----------

/** 巡检该推进的：待派发；进行中但还没派出去或太久没更新；等别人且到了复查时间。 */
export function isDue(todo, now, staleHours) {
  switch (todo.status) {
    case '待派发': return true;
    case '进行中': return !todo.dispatched_at || now - Math.max(todo.dispatched_at, todo.updated_at ?? 0) > staleHours * 3600_000;
    case '等别人': return (todo.review_at ?? 0) <= now;
    default: return false;
  }
}

/** 巡检一轮只推进几条，免得一次建一堆群。上次没派出去的排后面，其余按截止时间、创建时间。 */
function pickDue(ctx, rows) {
  const { dispatch_failed: failed } = ctx.state.read();
  const rank = (row) => [failed[row.id] ?? 0, row.due ?? Infinity, row.created_at ?? 0];
  const ranked = rows.map((row) => ({ row, rank: rank(row) }))
    .sort((a, b) => { const i = a.rank.findIndex((v, k) => v !== b.rank[k]); return i === -1 ? 0 : a.rank[i] < b.rank[i] ? -1 : 1; });
  return ranked.slice(0, ctx.settings.due_limit).map(({ row }) => row);
}

/** @returns {Promise<{todos: object[], deferred?: number}>} deferred 只在 due 时有：该推进、但这一轮排不上的条数 */
export async function listTodos(ctx, { open, due, chatId, source }) {
  const where = [];
  if (open || due) where.push(['status', 'not_in', ENDED]);
  if (chatId) where.push(['chat_id', '==', requireChatId(chatId)]);
  if (source) {
    checkOption(ctx, 'todos', 'source', source, '--source');
    where.push(['source', '==', source]);
  }
  const rows = await ctx.tables.todos.list(where.length ? where : undefined, { sort: [['created_at', 'asc']] });
  const ready = due ? rows.filter((row) => isDue(row, ctx.now(), ctx.settings.stale_hours)) : rows;
  const wanted = due ? pickDue(ctx, ready) : ready;
  const todos = (await withChatNames(ctx, wanted)).map((row) => view(ctx, 'todos', row, { omitEmpty: true }));
  return { todos, ...(due && { deferred: ready.length - wanted.length }) };
}

export async function showTodo(ctx, id) {
  const [todo] = await withChatNames(ctx, [await getById(ctx, id, 'B')]);
  const [chat] = todo.chat_id ? await ctx.tables.chats.list([['chat_id', '==', todo.chat_id]], { limit: 1 }) : [];
  const [shadow] = todo.work_chat_id ? await ctx.tables.shadows.list([['shadow_chat_id', '==', todo.work_chat_id]], { limit: 1 }) : [];
  return {
    should_work: todo.status === '进行中' && Boolean(ctx.chatId) && todo.work_chat_id === ctx.chatId,
    work_chat_type: todo.work_chat_id ? await chatType(ctx, todo.work_chat_id, todo.work_chat_id !== todo.chat_id) : null,
    todo: view(ctx, 'todos', todo),
    chat_summary: chat?.summary ?? null,
    code_dir: shadow?.code_dir ?? null,
  };
}

// ---------- 结束和重开 ----------

/** 关闭依据：消息 ID，或「我说的」，两样都有就都记。 */
export function closeEvidence({ evidence, byMe }) {
  return [byMe && '我说的', evidence].filter(Boolean).join('；') || null;
}

/** 某条 B 未结束的 M。 */
export const openMineOf = (ctx, todoId) => ctx.tables.mine.list([['from_todo', '==', todoId], ['status', '==', '待处理']]);

/**
 * 跟着管家待办结束 M。结束汇报时间一起写上：由管家待办那边报，
 * 否则管家待办以后重开时，这条旧 M 会被当成新结束的再报一次。
 */
export function closeMineWithTodo(ctx, mine, todo) {
  return save(ctx, mine, { status: todo.status, result: todo.result, close_evidence: todo.close_evidence, closed_reported_at: ctx.now() });
}

/** 恢复成「进行中」并等着派发（派发时间为空）。因我的决定、对账、重开恢复时都用它。 */
export const RESUMED = Object.freeze({ status: '进行中', dispatch_count: 0, dispatched_at: null, review_count: 0 });

/** 某条 B 的结束已经告诉过我时，它名下已结束的 M 不再单独报。 */
export async function markMineReported(ctx, todoId) {
  const rows = await ctx.tables.mine.list([['from_todo', '==', todoId], ['status', 'in', ENDED], ['closed_reported_at', 'empty']]);
  for (const row of rows) await ctx.tables.mine.update(row.record_id, { closed_reported_at: ctx.now() });
}

/**
 * 重开一条已结束的 B。旧结果挪进进展，不留在结果列里让人误以为已经办完。
 * B 的结束已经告诉过我（包括我亲口说的）时，先标记旧的 M，否则 B 恢复后它们会被当成新结束的。
 */
export async function reopenTodo(ctx, todo, reason) {
  if (todo.closed_reported_at) await markMineReported(ctx, todo.id);
  return save(ctx, todo, {
    ...RESUMED,
    progress: appendLine(todo.progress, `重开：${reason}${todo.result ? `（之前的结果：${todo.result}）` : ''}`, ctx.now()),
    result: null,
    close_evidence: null,
    closed_reported_at: null,
  });
}

// ---------- todo update ----------

/** 每个参数只在这些目标状态下有意义；progress 不限。 */
const FLAG_STATUS = {
  '--review-at': ['reviewAt', ['等别人']],
  '--result': ['result', ENDED],
  '--evidence-message': ['evidence', ['待派发', ...ENDED]],
  '--by-me': ['byMe', ENDED],
  '--reason': ['reason', ['进行中']],
};

/** 改状态要写的字段；缺参数或次数已满时抛错。 */
function statusPatch(ctx, todo, o) {
  const need = (value, flag) => {
    if (!value) throw invalid(`改为「${o.status}」必须带 ${flag}`);
  };
  switch (o.status) {
    case '等别人':
      need(o.reviewAt, '--review-at');
      if ((todo.review_count ?? 0) >= ctx.settings.max_review) {
        throw new ButlerError(ErrorCode.REVIEW_LIMIT, `${todo.id} 已复查 ${todo.review_count} 次仍没等到，请用 mine add 转给我`);
      }
      return { status: o.status, review_at: parseReviewAt(o.reviewAt) };
    case '待派发':
      need(o.evidence, '--evidence-message');
      return { status: o.status, review_count: 0, progress: appendLine(todo.progress, `收到材料：${o.evidence}`, ctx.now()) };
    default:
      if (o.status === '已完成') need(o.result, '--result');
      return { status: o.status, result: o.result ?? null, close_evidence: closeEvidence(o), closed_reported_at: o.byMe ? ctx.now() : null };
  }
}

/**
 * @param {{status?: string, progress?: string, reviewAt?: string, result?: string, evidence?: string, byMe?: boolean, reason?: string}} o
 * @returns {Promise<{id: string, status: string, closed_mine: string|null}>}
 */
export async function updateTodo(ctx, id, o) {
  requireId(id, 'B');
  if (o.status) checkOption(ctx, 'todos', 'status', o.status, '--status');
  if (!o.status && !o.progress) throw invalid('至少要带 --status 或 --progress');
  for (const [flag, [key, statuses]] of Object.entries(FLAG_STATUS)) {
    if (o[key] && !statuses.includes(o.status)) throw invalid(`${flag} 只能和 --status ${statuses.join(' / ')} 一起用`);
  }
  const closing = ENDED.includes(o.status);
  if (o.evidence) {
    const row = await getById(ctx, id, 'B');
    if (closing && !o.byMe) await checkCloseEvidence(ctx, row, await openMineOf(ctx, id), o.evidence);
    else await checkEvidence(ctx, row, o.evidence);
  }
  return ctx.withWriteLock(async () => {
    const todo = await getById(ctx, id, 'B');
    await assertWorkChat(ctx, todo);
    const openMine = closing || o.status === '进行中' ? await openMineOf(ctx, id) : [];
    const closeAll = async (row) => {
      for (const mine of openMine) await closeMineWithTodo(ctx, mine, row);
      return { id, status: row.status, closed_mine: openMine.map((m) => m.id).join(',') || null };
    };
    // 上次只写完 B 就中断了，这次接着结束 M；凭同一条依据重跑的，已经都结束了也算成功
    if (closing && ((todo.status === o.status && openMine.length) || (isEnded(todo) && closedBy(todo, o.evidence)))) return closeAll(todo);

    if (!o.status && isEnded(todo)) {
      throw new ButlerError(ErrorCode.INVALID_TRANSITION, `${id} ${todo.status}，不能再写进展，要接着办请先重开`);
    }
    if (o.status) checkTransition(todo, o.status === '进行中' ? 'reopen' : 'update', o.status);
    if (o.status === '进行中' && openMine.length) {
      throw new ButlerError(ErrorCode.INVALID_TRANSITION, `${id} 还有未结束的 ${openMine[0].id}，先结束它再重开`);
    }
    const base = o.progress ? { progress: appendLine(todo.progress, o.progress, ctx.now()), dispatch_count: 0 } : {};
    if (o.status === '进行中') {
      if (!o.reason) throw invalid('重开必须带 --reason');
      const { status } = await reopenTodo(ctx, { ...todo, ...base }, o.reason);
      return { id, status, closed_mine: null };
    }
    const saved = await save(ctx, todo, { ...base, ...(o.status && statusPatch(ctx, { ...todo, ...base }, o)) });
    return closing ? closeAll(saved) : { id, status: saved.status, closed_mine: null };
  });
}
