// 影子群：只有我和管家的办事群。查找、新建、失效处理，以及给选群用的列表。
//
// 同一个源群只建一个。「查找 → 建群 → 写表」整段持有按 key 分开的锁；群建好后先记进 pending-shadow.json 再写表，
// 所以写表失败重跑也不会重建。

import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { ButlerError, ErrorCode } from './errors.js';
import { createGroup } from './botmux.js';
import { chatNames, chatPrivacy, chatState, findPrivateGroup, isNotInChat, requireChatId } from './chat.js';
import { writeJsonFile } from './files.js';
import { isWorkChat, view } from './todo.js';

const IN_USE = '使用中';
const PREFIX = '[影子] ';
/** 飞书群名最长 60 个字，给前缀和末尾编号留出位置。 */
const MAX_TITLE = 40;

export async function shadowById(ctx, chatId) {
  const [row] = await ctx.tables.shadows.list([['shadow_chat_id', '==', chatId], ['status', '==', IN_USE]], { limit: 1 });
  return row ?? null;
}

/** 群组列为空时按群 ID 查名字。 */
export const shadowName = async (ctx, row) => row.name ?? (await chatNames(ctx, [row.shadow_chat_id])).get(row.shadow_chat_id);

// ---------- 查找和新建 ----------

const pendingPath = (ctx) => join(ctx.home, 'pending-shadow.json');

/** @returns {{key: string, shadow_chat_id: string|null, name: string, purpose: string, chat_id: string|null, created_at: number}[]} */
function readPending(ctx) {
  try {
    const list = JSON.parse(readFileSync(pendingPath(ctx), 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    // 不存在或损坏：群还能按群名末尾的编号找回来
    return [];
  }
}

/** 换掉某个 key 的记录，record 为 null 表示删掉。文件由各把建群锁共用，所以要持写锁。 */
const setPending = (ctx, key, record) => ctx.withWriteLock(() => {
  const old = readPending(ctx);
  if (!record && !old.some((p) => p.key === key)) return;
  writeJsonFile(pendingPath(ctx), [...old.filter((p) => p.key !== key), ...(record ? [record] : [])]);
});

/** 按群名末尾的编号找已经建好、但还没登记的影子群。 */
async function findByName(ctx, suffix, sourceId) {
  const named = (c) => c.name?.startsWith(PREFIX) && c.name.endsWith(` ${suffix}`);
  // 登记过的不算：已失效的不再用，绑定别的源群的是编号碰巧相同
  const rows = new Map((await ctx.tables.shadows.list()).map((row) => [row.shadow_chat_id, row]));
  const usable = ({ chat_id: id }) => !rows.has(id) || (rows.get(id).status === IN_USE && (rows.get(id).chat_id ?? null) === sourceId);
  const { chatId, others } = await findPrivateGroup(ctx.lark.bot, (c) => named(c) && usable(c), ctx.config);
  if (!chatId && others.length) {
    throw new ButlerError(ErrorCode.SHADOW_NOT_PRIVATE,
      `已有群名以「${suffix}」结尾的影子群（${others.join('、')}），但里面不是只有你和管家。请移出多余成员、确认你在群里，或给它改名后重试`);
  }
  return chatId;
}

/** 写进影子群表，已有就不重复写。返回这一行。 */
async function register(ctx, { shadow_chat_id: id, name, purpose, chat_id: chatId }) {
  const now = ctx.now();
  const row = await shadowById(ctx, id);
  if (row) return { ...row, name: row.name ?? name };
  const values = { shadow_chat_id: id, purpose, chat_id: chatId, status: IN_USE, created_at: now, updated_at: now };
  return { ...values, name, record_id: await ctx.tables.shadows.create(values) };
}

/**
 * 找到或新建影子群。
 * @param {{key: string, title: string, suffix: string, purpose: string, chatId: string|null}} o
 *   key 是源群 ID，没有源群时是待办编号；suffix 是群名末尾用来认群的编号
 * @returns {Promise<{row: object, created: boolean}>}
 */
export function ensureShadow(ctx, { key, title, suffix, purpose, chatId }) {
  return ctx.withLock(`shadow-${key}`, async () => {
    if (chatId) {
      const [bound] = await ctx.tables.shadows.list([['chat_id', '==', chatId], ['status', '==', IN_USE]], { limit: 1 });
      if (bound) return { row: bound, created: false };
    }
    const base = { key, name: `${PREFIX}${title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE).trim()} ${suffix}`, purpose, chat_id: chatId, created_at: ctx.now() };
    let record = readPending(ctx).find((p) => p.key === key && p.shadow_chat_id);
    let created = false;
    if (!record) {
      let id = await findByName(ctx, suffix, chatId);
      if (!id) {
        try {
          id = await createGroup(ctx.botmux, { appId: ctx.config.app_id, name: base.name });
          created = true;
        } catch (e) {
          await setPending(ctx, key, e.code === ErrorCode.SHADOW_UNKNOWN ? { ...base, shadow_chat_id: null } : null);
          throw e;
        }
      }
      record = { ...base, shadow_chat_id: id };
      await setPending(ctx, key, record);
    }
    const row = await register(ctx, record);
    await setPending(ctx, key, null);
    return { row, created };
  });
}

// ---------- 能不能用 ----------

const describe = async (ctx, row) => `「${await shadowName(ctx, row)}」（${row.shadow_chat_id}）`;

/**
 * 管家访问不了影子群时，以我的身份看群还在不在。
 * 不在了就标为已失效并返回 false；还在抛 shadow_left；查不出来照常抛错，不动记录。
 */
export async function checkLeftShadow(ctx, row) {
  if (await chatState(ctx.lark.user, row.shadow_chat_id) !== 'gone') {
    throw new ButlerError(ErrorCode.SHADOW_LEFT, `${await describe(ctx, row)}里没有管家，请把管家加回来`);
  }
  await ctx.tables.shadows.update(row.record_id, { status: '已失效', updated_at: ctx.now() });
  return false;
}

/** 影子群里只有我和管家时返回 true；群已经不在了返回 false；其余抛错。 */
export async function checkShadow(ctx, row) {
  let privacy;
  try {
    privacy = await chatPrivacy(ctx.lark.bot, row.shadow_chat_id, { openId: ctx.config.open_id, appId: ctx.config.app_id });
  } catch (e) {
    // 只是网络之类的原因查不到时，不能当成管家不在群里
    if (!isNotInChat(e) && await chatState(ctx.lark.bot, row.shadow_chat_id).catch(() => 'ok') === 'ok') throw e;
    return checkLeftShadow(ctx, row);
  }
  if (!privacy.owner_in) throw new ButlerError(ErrorCode.SHADOW_OWNER_LEFT, `你不在${await describe(ctx, row)}里，请重新进群`);
  if (!privacy.private) throw new ButlerError(ErrorCode.SHADOW_NOT_PRIVATE, `${await describe(ctx, row)}里不是只有你和管家，请移出多余的成员或 Bot`);
  return true;
}

// ---------- shadow list / update ----------

const RECENT = 5;

export async function listShadows(ctx) {
  const rows = await ctx.tables.shadows.list([['status', '==', IN_USE]]);
  if (!rows.length) return [];
  const sourceIds = rows.map((row) => row.chat_id).filter(Boolean);
  const chats = new Map((sourceIds.length ? await ctx.tables.chats.listIn('chat_id', sourceIds) : []).map((c) => [c.chat_id, c]));
  const todos = await ctx.tables.todos.listIn('work_chat_id', rows.map((row) => row.shadow_chat_id));
  const names = await chatNames(ctx, [
    ...rows.filter((row) => !row.name).map((row) => row.shadow_chat_id),
    ...sourceIds.filter((id) => !chats.get(id)?.chat_name),
  ]);
  return rows.map((row) => {
    const recent = todos.filter((t) => t.work_chat_id === row.shadow_chat_id).sort((a, b) => (b.dispatched_at ?? 0) - (a.dispatched_at ?? 0));
    const chat = chats.get(row.chat_id);
    return {
      at: recent[0]?.dispatched_at ?? 0,
      shadow: {
        shadow_chat_id: row.shadow_chat_id,
        name: row.name ?? names.get(row.shadow_chat_id),
        purpose: row.purpose,
        chat_name: row.chat_id ? chat?.chat_name ?? names.get(row.chat_id) : null,
        chat_summary: chat?.summary ?? null,
        recent: recent.slice(0, RECENT).map((t) => `${t.id} ${t.title}`),
      },
    };
  }).sort((a, b) => b.at - a.at).map(({ shadow }) => shadow);
}

/** @param {{purpose?: string, codeDir?: string}} o */
export async function updateShadow(ctx, chatId, { purpose, codeDir }) {
  requireChatId(chatId);
  const invalid = (message) => new ButlerError(ErrorCode.INVALID_ARGS, message);
  if (!purpose?.trim() && !codeDir) throw invalid('至少要带 --purpose 或 --code-dir');
  if (codeDir && !isAbsolute(codeDir)) throw invalid(`--code-dir 要是绝对路径，收到：${codeDir}`);
  if (isWorkChat(ctx) && ctx.chatId !== chatId) throw new ButlerError(ErrorCode.NOT_WORK_CHAT, '在办事群里只能改本群的用途和代码目录');
  return ctx.withWriteLock(async () => {
    const row = await shadowById(ctx, chatId);
    if (!row) throw new ButlerError(ErrorCode.NOT_FOUND, `${chatId} 不是使用中的影子群`);
    const values = { ...(purpose?.trim() && { purpose: purpose.trim() }), ...(codeDir && { code_dir: codeDir }), updated_at: ctx.now() };
    await ctx.tables.shadows.update(row.record_id, values);
    return view(ctx, 'shadows', { ...row, ...values });
  });
}
