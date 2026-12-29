// 派活：给一条管家待办定办事群，再让那个群里的管家会话开工。流程见设计文档第 7.6 节。
//
// - 先把待办改成「进行中」再触发：中途崩溃时它停在「进行中」，几小时后巡检会重派；反过来会重复派。
// - 触发明确失败时退回原样，包括更新时间，否则「太久没更新」的会被当成刚更新过，几小时内不再重派。
// - 源群里只有我和 Bot 时，管家不在也拉进去直接办，见 join.js；拉不进去照旧用影子群。
// - 群失效后最多重走一次。

import { setTimeout as sleep } from 'node:timers/promises';
import { ButlerError, ErrorCode } from './errors.js';
import { chatNames, chatPrivacy, requireChatId } from './chat.js';
import { joinSource, markLeft } from './join.js';
import { checkLeftShadow, checkShadow, ensureShadow, shadowById, shadowName } from './shadow.js';
import { readToken, triggerTurn } from './trigger.js';
import { formatTime } from './time.js';
import { DIRECT, checkTransition, getById, isWorkChat, requireId, save } from './todo.js';

/** 刚进群时 botmux 可能还不知道，等一会儿再触发一次。 */
const JOIN_RETRY_MS = 3000;

const invalid = (message) => new ButlerError(ErrorCode.INVALID_ARGS, message);

/** 不刷新更新时间的写入，见文件开头。 */
async function patch(ctx, todo, values) {
  await ctx.tables.todos.update(todo.record_id, values);
  return { ...todo, ...values };
}

/** 状态允许派发才返回。 */
function checkDispatchable(ctx, todo, { here = false } = {}) {
  checkTransition(todo, 'dispatch', '进行中');
  if (todo.status === '等别人' && (todo.review_at ?? 0) > ctx.now()) {
    throw new ButlerError(ErrorCode.INVALID_TRANSITION, `${todo.id} 在等别人，到 ${formatTime(todo.review_at)} 才复查`);
  }
  if (!here && (todo.dispatch_count ?? 0) >= ctx.settings.max_dispatch) {
    throw new ButlerError(ErrorCode.DISPATCH_LIMIT, `${todo.id} 已连续派发 ${todo.dispatch_count} 次没有进展，请用 mine add 转给我`);
  }
}

/** 开工要写的字段。 */
const started = (ctx, todo) => ({
  status: '进行中', dispatched_at: ctx.now(), ...(todo.status === '等别人' && { review_count: (todo.review_count ?? 0) + 1 }),
});

async function profileOf(ctx, chatId) {
  if (!chatId) return undefined;
  const [chat] = await ctx.tables.chats.list([['chat_id', '==', chatId]], { limit: 1 });
  return chat;
}

const sourceName = async (ctx, todo) => todo.chat_name ?? (await chatNames(ctx, [todo.chat_id])).get(todo.chat_id);

/**
 * 定办事群。
 * @param {{to?: string, name?: string, purpose?: string, notSource?: boolean}} o notSource 表示刚试过源群，叫不醒
 * @returns {Promise<{chatId: string, shadow: object|null, created: boolean, joined?: boolean}>} shadow 为 null 表示在源群办
 */
async function place(ctx, todo, { to, name, purpose, notSource }) {
  if (to) {
    const shadow = await shadowById(ctx, to);
    if (!shadow) throw new ButlerError(ErrorCode.NOT_FOUND, `${to} 不是使用中的影子群，可用的见 butler shadow list`);
    return { chatId: to, shadow, created: false };
  }
  const source = { chatId: todo.chat_id, shadow: null, created: false };
  const profile = await profileOf(ctx, todo.chat_id);
  const inSource = !notSource && Boolean(profile?.butler_in_chat);
  if (todo.work_chat_id) {
    if (todo.work_chat_id === todo.chat_id && inSource) return source;
    const shadow = await shadowById(ctx, todo.work_chat_id);
    if (shadow) return { chatId: shadow.shadow_chat_id, shadow, created: false };
  }
  if (inSource) return source;
  if (todo.source !== DIRECT && !notSource) {
    const entered = await joinSource(ctx, todo.chat_id, profile);
    if (entered) return { ...source, joined: entered.joined };
  }
  if (todo.source === DIRECT && !name) {
    throw new ButlerError(ErrorCode.NEED_TARGET, `${todo.id} 是我直接派的，还没有办事群。从 butler shadow list 里选一个用 --to 派，或用 --new 新建`);
  }
  let target;
  if (todo.source === DIRECT) {
    target = { key: todo.id, title: name, suffix: todo.id.slice(2), purpose, chatId: null };
  } else {
    const title = await sourceName(ctx, todo);
    target = { key: todo.chat_id, title: title === todo.chat_id ? '' : title, suffix: todo.chat_id.slice(-6), purpose: `「${title}」群里的待办`, chatId: todo.chat_id };
  }
  const { row, created } = await ensureShadow(ctx, target);
  return { chatId: row.shadow_chat_id, shadow: row, created };
}

/**
 * 检查办事群并触发。
 * @param {object} todo 当前这一行；改派时办事群还是原来的
 * @returns {Promise<{trigger_id: string|null}|null>} null 表示办事群已不能用，已清空办事群，要重走一次
 */
async function start(ctx, todo, { chatId, shadow, joined }) {
  const moved = todo.work_chat_id;
  if (shadow && !await checkShadow(ctx, shadow)) {
    await patch(ctx, todo, { work_chat_id: null });
    return null;
  }
  // 状态允许派发，但期间我可能已经处理掉，或另一个会话改派了，所以重读
  const before = await ctx.withWriteLock(async () => {
    const row = await getById(ctx, todo.id, 'B');
    checkDispatchable(ctx, row);
    if (row.work_chat_id !== moved) throw new ButlerError(ErrorCode.INVALID_TRANSITION, `${row.id} 刚刚被派到了别的群，这次不再派`);
    const values = { ...started(ctx, row), work_chat_id: chatId, dispatch_count: (row.dispatch_count ?? 0) + 1 };
    await save(ctx, row, values);
    return { row, dispatchedAt: values.dispatched_at };
  });
  const restore = (values = {}) => ctx.withWriteLock(async () => {
    const row = await getById(ctx, todo.id, 'B');
    if (row.status !== '进行中' || row.dispatched_at !== before.dispatchedAt) return;
    const keys = ['status', 'dispatch_count', 'dispatched_at', 'review_count', 'work_chat_id', 'updated_at'];
    checkTransition(row, 'dispatch_failed', before.row.status);
    await patch(ctx, row, { ...Object.fromEntries(keys.map((key) => [key, before.row[key]])), ...values });
  });

  let result;
  try {
    result = await triggerTurn(ctx, chatId, todo.id);
    if (result.not_in_chat && joined) {
      await sleep(ctx.joinRetryMs ?? JOIN_RETRY_MS);
      result = await triggerTurn(ctx, chatId, todo.id);
    }
  } catch (e) {
    if (e.code !== ErrorCode.TRIGGER_UNKNOWN) await restore();
    throw e;
  }
  if (!result.not_in_chat) return result;
  await restore();
  if (shadow) {
    await checkLeftShadow(ctx, shadow);
  } else {
    const members = await chatPrivacy(ctx.lark.user, chatId, { openId: ctx.config.open_id, appId: ctx.config.app_id }).catch(() => null);
    // 名单里还有它，只是 botmux 没认出来：不当成被移出
    if (!members?.butler_in) {
      const chat = await profileOf(ctx, chatId);
      if (chat) await ctx.tables.chats.update(chat.record_id, { butler_in_chat: false });
      await markLeft(ctx, chatId);
    }
  }
  await restoreCleared(ctx, todo.id);
  return null;
}

/** 办事群失效：清空，让重走时重新定群。 */
const restoreCleared = (ctx, id) => ctx.withWriteLock(async () => patch(ctx, await getById(ctx, id, 'B'), { work_chat_id: null }));

const output = async (ctx, todo, { chatId, shadow, created, joined }, previous, triggerId) => ({
  id: todo.id,
  work_chat_id: chatId,
  work_chat_name: shadow ? await shadowName(ctx, shadow) : await sourceName(ctx, todo),
  shadow_created: created,
  ...(joined && { joined }),
  previous_work_chat_id: previous && previous !== chatId ? previous : null,
  trigger_id: triggerId,
});

async function send(ctx, id, o) {
  let todo = await getById(ctx, id, 'B');
  const previous = todo.work_chat_id;
  // 等我处理的只换群，等我决定后再开工
  const moveOnly = Boolean(o.to) && todo.status === '等我处理';
  if (!moveOnly) {
    checkDispatchable(ctx, todo);
    // 没有凭证就派不出去，别先把群建了
    readToken(ctx.home);
  }
  if (o.name && todo.source !== DIRECT) throw invalid(`${id} 是群消息来的，办事群由命令自动定，不用 --new`);

  let created = false;
  let notSource = false;
  for (let again = false; ; again = true) {
    const target = await place(ctx, todo, again ? { ...o, to: undefined, notSource } : o);
    created ||= target.created;
    if (moveOnly) {
      if (!await checkShadow(ctx, target.shadow)) throw new ButlerError(ErrorCode.NOT_FOUND, `${target.chatId} 已经不存在，请换一个群`);
      await ctx.withWriteLock(async () => {
        const row = await getById(ctx, id, 'B');
        if (row.status !== '等我处理') throw new ButlerError(ErrorCode.INVALID_TRANSITION, `${id} 刚刚变成了「${row.status}」，请再执行一次`);
        await patch(ctx, row, { work_chat_id: target.chatId });
      });
      return output(ctx, todo, target, previous, null);
    }
    // 自动定的群立刻写入；改派的等触发时和状态一起写，失败就不用恢复
    if (!(o.to && !again) && todo.work_chat_id !== target.chatId) {
      todo = await ctx.withWriteLock(async () => {
        const row = await getById(ctx, id, 'B');
        checkDispatchable(ctx, row);
        if (row.work_chat_id !== todo.work_chat_id) throw new ButlerError(ErrorCode.INVALID_TRANSITION, `${id} 刚刚被派到了别的群，这次不再派`);
        return patch(ctx, row, { work_chat_id: target.chatId });
      });
    }
    const result = await start(ctx, todo, target);
    if (result) return output(ctx, todo, { ...target, created }, previous, result.trigger_id);
    notSource = !target.shadow;
    if (again) throw new ButlerError(ErrorCode.TRIGGER_FAILED, `${id} 换了一个群仍然派不出去，下一轮再试`);
    todo = await getById(ctx, id, 'B');
  }
}

/** 办事群会话就地开工：不触发，也不计派发次数。 */
async function startHere(ctx, id) {
  if (!ctx.chatId) throw invalid('--here 只能在办事群的会话里用');
  return ctx.withWriteLock(async () => {
    const todo = await getById(ctx, id, 'B');
    const shadow = todo.chat_id === ctx.chatId ? null : await shadowById(ctx, ctx.chatId);
    if (todo.chat_id !== ctx.chatId && !shadow) throw new ButlerError(ErrorCode.NOT_WORK_CHAT, `本群不是 ${id} 的源群，也不是使用中的影子群`);
    if (todo.work_chat_id && todo.work_chat_id !== ctx.chatId) throw new ButlerError(ErrorCode.NOT_WORK_CHAT, `${id} 已经在别的群办，本群不要再处理`);
    checkDispatchable(ctx, todo, { here: true });
    await save(ctx, todo, { ...started(ctx, todo), work_chat_id: ctx.chatId });
    return output(ctx, todo, { chatId: ctx.chatId, shadow, created: false }, null, null);
  });
}

/**
 * @param {{to?: string, name?: string, purpose?: string, here?: boolean}} o name 是 --new 的取值
 * @returns {Promise<{id: string, work_chat_id: string, work_chat_name: string, shadow_created: boolean, joined?: true, previous_work_chat_id: string|null, trigger_id: string|null}>}
 */
export async function dispatch(ctx, id, o) {
  requireId(id, 'B');
  if ([o.to, o.name, o.here].filter(Boolean).length > 1) throw invalid('--to、--new、--here 只能选一个');
  if (Boolean(o.name) !== Boolean(o.purpose)) throw invalid('--new 和 --purpose 要一起带');
  if (o.to) requireChatId(o.to);
  if (o.here) return startHere(ctx, id);
  if (isWorkChat(ctx)) throw new ButlerError(ErrorCode.NOT_WORK_CHAT, '办事群里只能用 dispatch --here；派发和改派请到管家单聊');
  try {
    const result = await send(ctx, id, o);
    await markTried(ctx, id, false);
    return result;
  } catch (e) {
    await markTried(ctx, id, true);
    throw e;
  }
}

/** 记下派不出去的，下一轮排到后面，免得一直占着每轮的名额。 */
async function markTried(ctx, id, failed) {
  if (!failed && !(id in ctx.state.read().dispatch_failed)) return;
  await ctx.state.update((state) => {
    if (failed) state.dispatch_failed[id] = ctx.now();
    else delete state.dispatch_failed[id];
  });
}
