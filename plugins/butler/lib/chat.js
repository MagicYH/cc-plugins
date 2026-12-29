// 群信息和群链接。

import { ButlerError, ErrorCode } from './errors.js';

/** 飞书错误码：群 ID 无效、群已解散、调用者不在群里。 */
const INVALID_CHAT = 232006;
const DISSOLVED = 232009;
const NOT_IN_CHAT = 232011;

export const chatLink = (chatId) => `https://applink.feishu.cn/client/chat/open?openChatId=${chatId}`;

export function requireChatId(value) {
  if (/^oc_\w+$/.test(value)) return value;
  throw new ButlerError(ErrorCode.INVALID_ARGS, `群 ID 要以 oc_ 开头，收到：${value}`);
}

/**
 * `im chats get`。调用身份要在群里才有完整信息。
 * @param {import('./lark.js').LarkRunner} run
 * @returns {Promise<{name: string|null, external: boolean, plain: boolean}>} plain 表示普通群，不是话题群，也不是消息都成话题的群
 */
export async function chatInfo(run, chatId) {
  try {
    const data = await run(['im', 'chats', 'get', '--chat-id', chatId]);
    const plain = data?.chat_mode === 'group' && data.group_message_type?.trim() !== 'thread';
    return { name: data?.name || null, external: Boolean(data?.external), plain };
  } catch (e) {
    if (e.lark?.code === INVALID_CHAT) throw new ButlerError(ErrorCode.NOT_FOUND, `群 ${chatId} 不存在`);
    throw e;
  }
}

/**
 * 按 ID 查一个已知的群还能不能用。只有飞书明确说不存在或已解散才算 gone，其他查询失败照常抛错。
 * @returns {Promise<'ok'|'gone'|'left'>} left 表示群还在但当前身份不在里面
 */
export async function chatState(run, chatId) {
  try {
    const data = await run(['im', 'chats', 'get', '--chat-id', chatId]);
    return data?.chat_status?.startsWith('dissolved') ? 'gone' : 'ok';
  } catch (e) {
    if ([INVALID_CHAT, DISSOLVED].includes(e.lark?.code)) return 'gone';
    if (e.lark?.code === NOT_IN_CHAT) return 'left';
    throw e;
  }
}

/**
 * 列出当前身份所在的全部群（不含单聊）。没有列全时抛错，不返回残缺的名单。
 * 按创建时间排：按活跃时间翻页时有群变活跃会漏群。我所在的群可能有几千个，那种情况用 activeChats。
 */
export async function listChats(run) {
  const data = await run(['im', '+chat-list', '--sort', 'create_time', '--page-size', '100', '--page-all', '--page-limit', '1000']);
  if (data?.has_more) throw new ButlerError(ErrorCode.LARK_ERROR, '群列表没有列全');
  return data?.chats ?? [];
}

/**
 * 我所在的群，按活跃时间倒序，一页最多 100 个。
 * @returns {Promise<{chats: object[], next: string|null}>} next 是下一页的翻页标记，没有下一页时为 null
 */
export async function activeChats(run, pageToken) {
  const data = await run(['im', '+chat-list', '--sort', 'active_time', '--page-size', '100', ...(pageToken ? ['--page-token', pageToken] : [])]);
  if (data?.has_more && !data.page_token) throw new ButlerError(ErrorCode.LARK_ERROR, '群列表没有列全：还有下一页，但没有翻页标记');
  return { chats: data?.chats ?? [], next: data?.has_more ? data.page_token : null };
}

/** 同时查几个群名。 */
const NAME_CONCURRENCY = 5;
const MUTE_BATCH = 100;
/** 飞书错误码：查免打扰时批里有无效的群 ID，整批被拒。报错里列出 `Invalid ids: [oc_x oc_y]`。 */
const INVALID_IDS = 99992356;

/**
 * 查我对哪些群设了免打扰。接口取自 lark-cli 1.0.101 源码 shortcuts/im/mute_filter.go，每次最多 100 个群。
 * 不用 `+chat-list --exclude-muted`：它把查不到状态的群也当成没有免打扰。
 * 查询失败时抛错，调用方不能当成没有免打扰。
 * @returns {Promise<Map<string, boolean>>} 群 ID → 是否免打扰；查不到状态的群（ID 无效、我已不在里面等）不在其中
 */
export async function muteStates(run, chatIds) {
  const muted = new Map();
  /** 去掉报错里点名的无效 ID 再查，一个无效的群不该让整批都查不到。 */
  async function query(ids) {
    if (!ids.length) return null;
    try {
      return await run(['api', 'POST', '/open-apis/im/v1/chat_user_setting/batch_get_mute_status', '--data', JSON.stringify({ chat_ids: ids })]);
    } catch (e) {
      const invalid = e.lark?.code === INVALID_IDS ? /Invalid ids: \[([^\]]*)\]/.exec(e.lark.message)?.[1].split(/[\s,]+/) ?? [] : [];
      const valid = ids.filter((id) => !invalid.includes(id));
      if (valid.length === ids.length) throw e;
      return query(valid);
    }
  }
  for (let i = 0; i < chatIds.length; i += MUTE_BATCH) {
    const data = await query(chatIds.slice(i, i + MUTE_BATCH));
    for (const item of data?.items ?? []) {
      if (typeof item.is_muted === 'boolean') muted.set(item.chat_id, item.is_muted);
    }
  }
  return muted;
}

/**
 * 群里有谁：private 是只有我和管家，only_bots 是除了我没有别的真人。调用身份要在群里。
 * 成员名单被服务端截断、或看不出全不全时，两项都为假。
 * @returns {Promise<{private: boolean, only_bots: boolean, owner_in: boolean, butler_in: boolean}>}
 */
export async function chatPrivacy(run, chatId, { openId, appId }) {
  const data = await run(['im', '+chat-members-list', '--chat-id', chatId, '--page-all', '--page-limit', '0']);
  const users = data?.users ?? [];
  const bots = data?.bots ?? [];
  const ownerIn = users.some((u) => u.member_id === openId);
  const people = users.some((u) => u.member_id !== openId) || Boolean(data?.truncations?.length);
  const complete = Boolean(data?.users && data.bots) && !data.has_more && !(data.user_total > users.length);
  return {
    private: ownerIn && !people && !bots.some((b) => b.app_id !== appId),
    only_bots: ownerIn && !people && complete,
    owner_in: ownerIn,
    butler_in: bots.some((b) => b.app_id === appId),
  };
}

/** 是不是只有我和 Bot 的普通群，管家可以在里面直接办事。外部群和话题群不算。 */
export async function botOnlyChat(run, chatId, { open_id: openId, app_id: appId }) {
  const { external, plain } = await chatInfo(run, chatId);
  const members = await chatPrivacy(run, chatId, { openId, appId });
  return { only_bots: members.only_bots && plain && !external, butler_in: members.butler_in };
}

/** 办事群的种类，决定管家在里面怎么说话。判断不出时按最克制的「源群」。当前会话就在这个群里时用管家身份查。 */
export async function chatType(ctx, chatId, isShadow) {
  if (isShadow) return '影子群';
  const run = ctx.chatId === chatId ? ctx.lark.bot : ctx.lark.user;
  const { only_bots: onlyBots } = await botOnlyChat(run, chatId, ctx.config).catch(() => ({ only_bots: false }));
  return onlyBots ? '只有 Bot 的群' : '源群';
}

/** 调用者不在群里，或群已经不在了。 */
export const isNotInChat = (e) => [INVALID_CHAT, DISSOLVED, NOT_IN_CHAT].includes(e.lark?.code);

/**
 * 在管家所在的群里，找一个名字符合、并且只有我和管家的。别人也能建同名群并拉管家进来，所以不能只看名字。
 * 按创建时间翻页才不会漏群，漏了就会重复建。
 * @param {(chat: {chat_id: string, name: string}) => boolean} matches
 * @returns {Promise<{chatId: string|null, others: string[]}>} others 是名字符合、但成员不对的群
 */
export async function findPrivateGroup(run, matches, { open_id: openId, app_id: appId }) {
  const others = [];
  for (const { chat_id: id } of (await listChats(run)).filter(matches)) {
    if ((await chatPrivacy(run, id, { openId, appId })).private) return { chatId: id, others };
    others.push(id);
  }
  return { chatId: null, others };
}

/**
 * 按群 ID 查群名，给表格里群组列为空的行用。同一次命令里每个群只查一次；查不到时用群 ID 代替，不抛错。
 * 当前会话就在这个群里时用管家身份：办事群的回合可能拿不到我的授权。
 * @returns {Promise<Map<string, string>>}
 */
export async function chatNames(ctx, chatIds) {
  const missing = [...new Set(chatIds)].filter((id) => !ctx.nameCache.has(id));
  for (let i = 0; i < missing.length; i += NAME_CONCURRENCY) {
    await Promise.all(missing.slice(i, i + NAME_CONCURRENCY).map(async (id) => {
      const info = await chatInfo(ctx.chatId === id ? ctx.lark.bot : ctx.lark.user, id).catch(() => null);
      ctx.nameCache.set(id, info?.name || id);
    }));
  }
  return ctx.nameCache;
}
