// 我的待办（M）。和管家待办（B）关联时，两张表的写入顺序见设计文档第 8.8 节：
// - 转我：新建 M → B 改为「等我处理」，编号 = M
// - 我处理完：B 写决定或结果、新状态 → M 结束
// - 重开：B 恢复「进行中」并写原因 → 新建 M → B 改为「等我处理」，编号 = 新 M

import { ButlerError, ErrorCode } from './errors.js';
import { requireChatId } from './chat.js';
import {
  DIRECT, RESUMED, SOURCE_FIELDS, appendLine, assertWorkChat, checkCloseEvidence, checkEvidence, checkFields, checkMergeChoice, checkOption, checkSource,
  checkText, checkTransition, closeEvidence, closedBy, findSimilar, getById, isEnded, loadMergeTarget, loadRelated,
  mergePatch, newIds, openMineOf, parseDue, parseReviewAt, reopenTodo, requireId, resolveSource, save, view, withChatNames,
} from './todo.js';

const invalid = (message) => new ButlerError(ErrorCode.INVALID_ARGS, message);

// ---------- mine add ----------

const COMMON = ['kind', 'title', 'reason', 'draft', 'options', 'after_done', 'review_at', 'due'];

/** 选项存成人能直接读的文本，每行一项：`A 唯一索引（推荐）：不加组件，要改表`。 */
function formatOptions(options) {
  if (!Array.isArray(options) || options.length < 2 || options.length > 4) throw invalid('options 要有 2～4 项');
  const items = options.map((o, i) => {
    const label = `options 第 ${i + 1} 项`;
    const item = checkFields(o, { label, allowed: ['key', 'text', 'effect', 'recommended'], required: ['key', 'text', 'effect'] });
    checkText(item, ['key', 'text', 'effect'], label);
    return item;
  });
  if (items.filter((o) => o.recommended === true).length !== 1) throw invalid('options 里要有且只有一项 recommended 为 true');
  if (new Set(items.map((o) => o.key)).size !== items.length) throw invalid('options 的 key 不能重复');
  return items.map((o) => `${o.key} ${o.text}${o.recommended === true ? '（推荐）' : ''}：${o.effect}`).join('\n');
}

function checkAdd(ctx, input) {
  const linked = Boolean(input?.from_todo);
  const allowed = linked ? [...COMMON, 'from_todo'] : [...COMMON, ...SOURCE_FIELDS, 'merge_into', 'new_reason'];
  const item = checkFields(input, {
    label: linked ? '由管家待办转来的' : '直接记给我的（没有 from_todo）',
    allowed,
    required: ['kind', 'title', 'reason', ...(linked ? [] : SOURCE_FIELDS)],
  });
  checkText(item, allowed.filter((k) => k !== 'options'), 'mine add');
  checkOption(ctx, 'mine', 'kind', item.kind);
  if (item.after_done) checkOption(ctx, 'mine', 'after_done', item.after_done);
  if (linked) {
    requireId(item.from_todo, 'B');
  } else {
    checkSource(ctx, item);
    checkMergeChoice(item, 'mine add');
    if (item.kind === '待决定') throw invalid('直接记给我的只能是「亲自办」或「待回复」；待决定要先 todo add，再用 from_todo 转来');
  }
  if (item.kind === '待回复' && !item.draft) throw invalid('待回复必须填 draft');
  if (item.kind === '待决定' && !item.options) throw invalid('待决定必须填 options');
  if (item.options !== undefined) item.options = formatOptions(item.options);
  if (item.after_done === '等别人') {
    if (!linked) throw invalid('「办完后」选等别人时要有 from_todo，由那条管家待办接着等');
    if (item.kind === '待决定') throw invalid('待决定办完后管家总是接着办，不能选等别人');
    if (!item.review_at) throw invalid('「办完后」选等别人时必须填 review_at');
  } else if (item.review_at) {
    throw invalid('review_at 只能和 after_done 等别人 一起填');
  }
  if (item.review_at) item.review_at = parseReviewAt(item.review_at);
  if (item.due !== undefined) item.due = parseDue(item.due);
  return { ...item, after_done: item.after_done ?? '完成' };
}

async function createMine(ctx, values) {
  const [id] = await newIds(ctx, 'M', 1);
  const now = ctx.now();
  const row = { ...values, id, status: '待处理', created_at: now, updated_at: now };
  await ctx.tables.mine.create(row);
  return row;
}

/** B 改为「等我处理」，编号指向这条 M。 */
const linkTodo = (ctx, todo, mine) => save(ctx, todo, { status: '等我处理', mine_id: mine.id });

async function transferFromTodo(ctx, item) {
  const todo = await getById(ctx, item.from_todo, 'B');
  await assertWorkChat(ctx, todo);
  if (todo.source === DIRECT && item.kind === '待回复') {
    throw invalid(`${todo.id} 是我直接派的，没有源群可回，不能转成待回复；结果写进管家待办直接告诉我`);
  }
  if (todo.status !== '等我处理') checkTransition(todo, 'transfer', '等我处理');
  let existed;
  for (const mine of await openMineOf(ctx, todo.id)) {
    if (todo.mine_id === mine.id && todo.status !== '等我处理') {
      // B 已写下我的决定，只差结束 M：补完这一半，再新建
      await save(ctx, mine, { status: '已完成', result: mine.kind === '待决定' ? todo.decision : null });
    } else {
      existed ??= mine;
    }
  }
  if (!existed) checkTransition(todo, 'transfer', '等我处理');
  const mine = existed ?? await createMine(ctx, {
    ...item,
    from_todo: todo.id,
    source: todo.source,
    chat_id: todo.chat_id,
    owner_basis: todo.owner_basis,
    message_ids: todo.message_ids,
    link: todo.link,
    evidence: todo.evidence,
    due: item.due ?? todo.due,
  });
  if (todo.status !== '等我处理' || todo.mine_id !== mine.id) await linkTodo(ctx, todo, mine);
  return { result: existed ? 'existed' : 'created', id: mine.id, from_todo: todo.id, todo_status: '等我处理', existing: [] };
}

async function addFromChat(ctx, item) {
  const reply = (result, id, existing = []) => ({ result, id, from_todo: null, todo_status: null, existing });
  if (item.merge_into) {
    const row = await loadMergeTarget(ctx, item.merge_into);
    const patch = mergePatch(row, item, ctx.now());
    if (patch) await save(ctx, row, patch);
    return reply('merged', row.id);
  }
  const existing = findSimilar(await loadRelated(ctx, [item]), item);
  if (existing.length) return reply('similar', null, existing);
  const { message_id: messageId, parent_id: _p, new_reason: _r, ...fields } = item;
  const mine = await createMine(ctx, { ...fields, source: '群消息', message_ids: messageId });
  return reply('created', mine.id);
}

/** @param {object} input 字段见设计文档第 7.5 节 */
export async function addMine(ctx, input) {
  const item = checkAdd(ctx, input);
  if (item.message_id) Object.assign(item, await resolveSource(ctx, item, '这条待办'));
  return ctx.withWriteLock(() => (item.from_todo ? transferFromTodo(ctx, item) : addFromChat(ctx, item)));
}

// ---------- mine list ----------

export async function listMine(ctx, { open, chatId }) {
  const where = [];
  if (open) where.push(['status', '==', '待处理']);
  if (chatId) where.push(['chat_id', '==', requireChatId(chatId)]);
  const rows = await ctx.tables.mine.list(where.length ? where : undefined, { sort: [['created_at', 'asc']] });
  return (await withChatNames(ctx, rows)).map((row) => view(ctx, 'mine', row, { omitEmpty: true }));
}

// ---------- mine update ----------

/** 类型是待决定、我在表格里直接关了、却没写结论的。 */
export const lacksDecision = (mine) => mine.kind === '待决定' && mine.status === '已完成' && !mine.result;

/** M 处理完后 B 要写的字段。 */
export function todoPatch(ctx, todo, mine, o, result) {
  const now = ctx.now();
  const closed = { result: result ?? null, close_evidence: closeEvidence(o), closed_reported_at: o.byMe ? now : null };
  if (o.status === '已取消') return { status: '已取消', ...closed };
  if (mine.kind === '待决定') {
    return { ...RESUMED, decision: result, progress: appendLine(todo.progress, `我的决定（${mine.id}）：${result}`, now) };
  }
  if (mine.after_done === '等别人') {
    return { status: '等别人', review_at: mine.review_at, review_count: 0, progress: appendLine(todo.progress, `${mine.id} 我已处理${result ? `：${result}` : ''}`, now) };
  }
  return { status: '已完成', ...closed };
}

function checkUpdate(ctx, o) {
  checkOption(ctx, 'mine', 'status', o.status, '--status');
  if (o.status === '待处理') throw new ButlerError(ErrorCode.INVALID_TRANSITION, '改回「待处理」要用 mine reopen');
  if (o.status === '已取消') {
    if (!o.reason) throw invalid('取消必须带 --reason');
    if (o.decision || o.result) throw invalid('取消时用 --reason 说明，不带 --decision 和 --result');
  } else if (o.reason) {
    throw invalid('--reason 只用于取消；完成时用 --result 或 --decision');
  }
}

const summary = (mine, todo, reopenedFrom = null) => ({
  id: mine.id, status: mine.status, from_todo: mine.from_todo ?? null, todo_status: todo?.status ?? null, reopened_from: reopenedFrom,
});

/**
 * 结束一条 M，先写 B 再写 M。
 * @param {{status: string, decision?: string, result?: string, reason?: string, evidence?: string, byMe?: boolean}} o
 */
export async function updateMine(ctx, id, o) {
  requireId(id, 'M');
  checkUpdate(ctx, o);
  if (o.evidence) {
    const row = await getById(ctx, id, 'M');
    if (o.byMe) await checkEvidence(ctx, row, o.evidence);
    else await checkCloseEvidence(ctx, row, row.from_todo ? [await getById(ctx, row.from_todo, 'B')] : [], o.evidence);
  }
  return ctx.withWriteLock(async () => {
    const mine = await getById(ctx, id, 'M');
    let todo = mine.from_todo ? await getById(ctx, mine.from_todo, 'B') : null;
    if (todo) await assertWorkChat(ctx, todo);

    // 我在表格里直接关掉的 M，B 还停在「等我处理」，或待决定缺结论：允许在这里补上
    const current = todo?.mine_id === mine.id;
    const halfDone = current && (todo.status === '等我处理' || lacksDecision(mine));
    if (isEnded(mine) && !halfDone) {
      if (closedBy(mine, o.evidence)) return summary(mine, todo);
      throw new ButlerError(ErrorCode.INVALID_TRANSITION, `${id} ${mine.status}，不能再改；要重来请用 mine reopen`);
    }
    if (o.status === '已完成') {
      if (mine.kind === '待决定' && !o.decision) throw invalid(`${id} 是待决定，完成时必须带 --decision`);
      if (mine.kind !== '待决定' && o.decision) throw invalid(`${id} 是${mine.kind}，没有要决定的，结果写在 --result`);
    }
    const result = o.reason ?? ([o.decision, o.result].filter(Boolean).join('；') || null);

    // B 的编号已经是 M 却不在「等我处理」，说明上次写完 B 就中断了：B 不再动，只补 M；取消例外，B 还没结束就一起取消。
    // B 的编号不是 M，说明转我时只写了一半：按已经转给我处理。
    if (todo && !isEnded(todo)) {
      if (!current || todo.status === '等我处理' || o.status === '已取消') {
        const patch = todoPatch(ctx, todo, mine, o, result);
        checkTransition({ ...todo, status: '等我处理' }, 'mine_closed', patch.status);
        todo = await save(ctx, todo, { ...patch, mine_id: mine.id });
      }
    }
    // B 也结束的由 B 那边报；B 继续办或没有 B 的，由 M 自己报
    const reported = o.byMe || (todo && isEnded(todo));
    const saved = await save(ctx, mine, {
      status: o.status, result, close_evidence: closeEvidence(o), closed_reported_at: reported ? ctx.now() : null,
    });
    return summary(saved, todo);
  });
}

// ---------- mine reopen ----------

export async function reopenMine(ctx, id, reason) {
  requireId(id, 'M');
  return ctx.withWriteLock(async () => {
    const mine = await getById(ctx, id, 'M');
    let todo = mine.from_todo ? await getById(ctx, mine.from_todo, 'B') : null;
    if (todo) await assertWorkChat(ctx, todo);
    if (!isEnded(mine)) throw new ButlerError(ErrorCode.INVALID_TRANSITION, `${id} 还没有结束，不用重开`);
    const now = ctx.now();
    if (!todo) {
      const saved = await save(ctx, mine, {
        status: '待处理', reason: appendLine(mine.reason, `重开：${reason}`, now), result: null, close_evidence: null, closed_reported_at: null,
      });
      return summary(saved, null);
    }

    const [open] = await openMineOf(ctx, todo.id);
    // 上次重开新建了 M、还没来得及写 B：B 仍指向旧的这条，接着写完
    const resumed = open && todo.status === '进行中' && todo.mine_id === id && open.title === mine.title && open.kind === mine.kind ? open : null;
    if (open && !resumed) {
      throw new ButlerError(ErrorCode.INVALID_TRANSITION, `${todo.id} 已有未结束的 ${open.id}，不能重开 ${id}`);
    }
    if (isEnded(todo)) {
      checkTransition(todo, 'reopen', '进行中');
      todo = await reopenTodo(ctx, todo, reason);
    } else if (todo.status === '等我处理') {
      checkTransition(todo, 'mine_closed', '进行中');
      todo = await save(ctx, todo, { ...RESUMED, progress: appendLine(todo.progress, `重开 ${id}：${reason}`, now) });
    }
    checkTransition(todo, 'transfer', '等我处理');
    const created = resumed ?? await createMine(ctx, {
      ...Object.fromEntries(['title', 'kind', 'from_todo', 'draft', 'options', 'after_done', 'review_at', 'source', 'chat_id',
        'owner_basis', 'message_ids', 'link', 'evidence', 'due'].map((key) => [key, mine[key]])),
      reason: appendLine(mine.reason, `重开：${reason}`, now),
    });
    todo = await linkTodo(ctx, todo, created);
    return summary(created, todo, id);
  });
}
