// 读群消息并压缩成给模型看的格式。
//
// 用原始接口，因为 `im +chat-messages-list` 的时间是格式化文本，不能做毫秒水位线：
//   lark-cli api GET /open-apis/im/v1/messages --params '{"container_id_type":"chat","container_id":"oc_x",
//     "only_thread_root_messages":true,"start_time":"<秒>","sort_type":"ByCreateTimeAsc|ByCreateTimeDesc",…}'
// 返回 data = {items, has_more, page_token}；items[].create_time 是毫秒字符串。
//
// 水位线的精确含义：create_time 不超过它的消息都已读完。为了保证这一点：
// - 接口只按秒筛选和排序，同一秒内毫秒可能乱序，所以只在秒的边界截断，读到时再按毫秒去掉已读的。
// - 不读最近几秒的消息：同一毫秒可能还有没到的消息，读了就会被水位线越过。它们留给下一轮，has_more 为 true。

import { ButlerError, ErrorCode } from './errors.js';
import { fetchMessage, linkOf } from './message-link.js';
import { formatTime } from './time.js';

const API_PATH = '/open-apis/im/v1/messages';
const PAGE_SIZE = 50;
/** 每次最多读多少条；同一秒的总是读完，可能略超。 */
const MAX_MESSAGES = 200;
/** 不读最近这么久的消息。 */
const SETTLE_MS = 5_000;
const AROUND = 20;
const MAX_TEXT = 2000;
const RECALLED_TEXT = 'This message was recalled';

const second = (ms) => Math.floor(ms / 1000);
const createTime = (item) => Number(item.create_time);

/**
 * 拉一页原始消息。inThread 为 true 时 containerId 是话题 ID：参数照 lark-cli 1.0.101 `im +threads-messages-list` 的请求，
 * 话题不支持按时间筛选，也不带 only_thread_root_messages。
 */
async function fetchPage(run, containerId, { order, pageSize = PAGE_SIZE, pageToken, inThread = false, ...range }) {
  const params = {
    container_id_type: inThread ? 'thread' : 'chat',
    container_id: containerId,
    ...(!inThread && { only_thread_root_messages: true }),
    sort_type: order === 'asc' ? 'ByCreateTimeAsc' : 'ByCreateTimeDesc',
    page_size: pageSize,
    ...range,
  };
  if (pageToken) params.page_token = pageToken;
  const data = await run(['api', 'GET', API_PATH, '--params', JSON.stringify(params)]);
  return { items: data?.items ?? [], next: data?.has_more ? data.page_token || '' : null };
}

/** 逐条产出原始消息，用到下一页时才请求。 */
async function* eachMessage(run, containerId, options) {
  let pageToken;
  do {
    const page = await fetchPage(run, containerId, { ...options, pageToken });
    yield* page.items;
    if (page.next !== null && (!page.next || page.next === pageToken)) {
      throw new ButlerError(ErrorCode.LARK_ERROR, `${containerId} 的消息分页中断：还有更多消息，但没有新的翻页标记`);
    }
    pageToken = page.next;
  } while (pageToken);
}

/** 有没有晚于 afterMs 的消息。只取最新一条，用于扫描探测。 */
export async function hasNewer(run, chatId, afterMs) {
  const { items } = await fetchPage(run, chatId, { order: 'desc', pageSize: 1, start_time: String(second(afterMs)) });
  return items.length > 0 && createTime(items[0]) > afterMs;
}

/**
 * 读晚于 afterMs 的消息，按时间正序。
 * @returns {Promise<{items: object[], cursor: {watermark_ms: number, has_more: boolean}}>}
 */
export async function fetchSince(run, chatId, afterMs, { now, limit = MAX_MESSAGES }) {
  const settled = second(now - SETTLE_MS);
  const items = [];
  let watermark = afterMs;
  let hasMore = false;
  for await (const item of eachMessage(run, chatId, { order: 'asc', start_time: String(second(afterMs)) })) {
    const at = createTime(item);
    if (!(at > afterMs)) continue;
    if (second(at) >= settled || (items.length >= limit && second(at) !== second(watermark))) {
      hasMore = true;
      break;
    }
    items.push(item);
    watermark = Math.max(watermark, at);
  }
  return { items: sortByTime(items), cursor: { watermark_ms: watermark, has_more: hasMore } };
}

/** 一个话题一次最多读多少条新回复，超出时只留最新的。 */
const MAX_REPLIES = 100;

/**
 * 读话题里晚于 afterMs 的回复，按时间正序。从最新的往回翻，因为话题不能按时间筛选。最近几秒的同样留给下一轮。
 * @returns {Promise<{items: object[], truncated: boolean}>}
 */
export async function fetchReplies(run, threadId, afterMs, { now }) {
  const settled = second(now - SETTLE_MS);
  const items = [];
  for await (const item of eachMessage(run, threadId, { order: 'desc', inThread: true })) {
    const at = createTime(item);
    if (second(at) < second(afterMs)) break;
    if (at <= afterMs || second(at) >= settled) continue;
    if (items.length >= MAX_REPLIES) return { items: sortByTime(items), truncated: true };
    items.push(item);
  }
  return { items: sortByTime(items), truncated: false };
}

const sortByTime = (items) => items.sort((a, b) => createTime(a) - createTime(b));

/** 某条消息和它前后各 20 条，按时间正序。 */
export async function fetchAround(run, chatId, messageId) {
  const anchor = await fetchMessage(run, messageId);
  if (!anchor || (anchor.chat_id && anchor.chat_id !== chatId)) {
    throw new ButlerError(ErrorCode.NOT_FOUND, `群 ${chatId} 里没有消息 ${messageId}`);
  }
  const at = createTime(anchor);
  const collect = async (options, wanted) => {
    const found = [];
    for await (const item of eachMessage(run, chatId, options)) {
      if (item.message_id === messageId || !wanted(createTime(item))) continue;
      if (found.length >= AROUND && second(createTime(item)) !== second(createTime(found.at(-1)))) break;
      found.push(item);
    }
    return sortByTime(found);
  };
  const before = await collect({ order: 'desc', end_time: String(second(at) + 1) }, (t) => t <= at);
  const after = await collect({ order: 'asc', start_time: String(second(at)) }, (t) => t > at);
  return [...before.slice(-AROUND), anchor, ...after.slice(0, AROUND)];
}

/** 群成员 ID → 名字：人用 open_id，Bot 用 app_id。 */
export async function memberNames(run, chatId) {
  const data = await run(['im', '+chat-members-list', '--chat-id', chatId, '--page-all', '--page-limit', '0']);
  return new Map([
    ...(data?.users ?? []).map((u) => [u.member_id, u.name]),
    ...(data?.bots ?? []).map((b) => [b.app_id, b.name]),
  ]);
}

/** 管家 Bot 的 open_id。消息里被 @ 的 Bot 只给 open_id，没有 App ID，要用它对照。 */
export async function butlerOpenId(run) {
  const data = await run(['api', 'GET', '/open-apis/bot/v3/info']);
  if (!data?.open_id) throw new ButlerError(ErrorCode.LARK_ERROR, `取不到管家 Bot 的 open_id：${JSON.stringify(data)}`);
  return data.open_id;
}

function parseContent(raw) {
  if (typeof raw !== 'string') return raw ?? null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function replaceMentions(text, mentions = []) {
  const names = new Map(mentions.map((m) => [m.key, m.name]));
  return text.replace(/@_all\b/g, '@所有人').replace(/@_user_\d+/g, (key) => (names.get(key) ? `@${names.get(key)}` : key));
}

function postElement(el) {
  switch (el.tag) {
    case 'at': return el.user_name ? `@${el.user_name}` : el.user_id ?? '';
    case 'a': return el.href && el.href !== el.text ? `${el.text ?? ''}（${el.href}）` : el.text ?? '';
    case 'img': return '[图片]';
    case 'media': return '[视频]';
    default: return el.text ?? '';
  }
}

function postText(content) {
  const body = content?.content ? content : Object.values(content ?? {}).find((v) => v?.content) ?? {};
  return [body.title, ...(body.content ?? []).map((line) => (line ?? []).map(postElement).join(''))].filter(Boolean).join('\n');
}

/** 卡片只取 title / text / content 下的文字。 */
function cardText(content) {
  const out = new Set();
  const walk = (node, key) => {
    if (typeof node === 'string') {
      if (['title', 'text', 'content'].includes(key) && node.trim()) out.add(node.trim());
    } else if (Array.isArray(node)) node.forEach((n) => walk(n, key));
    else if (node && typeof node === 'object') Object.entries(node).forEach(([k, v]) => walk(v, k));
  };
  walk(content, null);
  return [...out].join('\n');
}

const PLACEHOLDERS = {
  image: '[图片]', audio: '[语音]', media: '[视频]', sticker: '[表情]',
  merge_forward: '[合并转发]', share_chat: '[群名片]', share_user: '[个人名片]', system: '[系统消息]',
};

const isRecalled = (item) => item.deleted === true || item.body?.content === RECALLED_TEXT;

/** 一条原始消息的可读文本；非文本只留类型占位。 */
export function messageText(item) {
  if (isRecalled(item)) return '[已撤回]';
  const content = parseContent(item.body?.content);
  if (PLACEHOLDERS[item.msg_type]) return PLACEHOLDERS[item.msg_type];
  if (item.msg_type === 'file') return content?.file_name ? `[文件 ${content.file_name}]` : '[文件]';
  if (typeof content === 'string') return replaceMentions(content, item.mentions);
  switch (item.msg_type) {
    case 'text': return replaceMentions(content?.text ?? '', item.mentions);
    case 'post': return replaceMentions(postText(content), item.mentions);
    case 'interactive': return replaceMentions(cardText(content), item.mentions) || '[卡片]';
    default: return `[${item.msg_type}]`;
  }
}

/** 是否有实质内容：系统消息、表情、撤回的不算。 */
export const isSubstantive = (item) => !isRecalled(item) && !['system', 'sticker'].includes(item.msg_type);

/** 管家自己发的。Bot 发的消息，发送人是它的 App ID。 */
export const isFromButler = (item, appId) => item.sender?.id === appId;

function truncate(text) {
  if (text.length <= MAX_TEXT) return text;
  return `${text.slice(0, 1200)}…（中间省略 ${text.length - 1800} 字）…${text.slice(-600)}`;
}

export const mentionIds = (item) => (item.mentions ?? []).map((m) => m.id);

/**
 * 原始消息 → 输出文件里的一条。为假的标记和取不到的链接不出现。
 * @param {{names?: Map<string,string>, myId: string, butlerId?: string|null, appId: string}} who 前两个 ID 是管家应用下的 open_id，appId 是管家应用
 */
export function compactMessage(item, { names = new Map(), myId, butlerId, appId }) {
  const senderId = item.sender?.id;
  const system = item.msg_type === 'system';
  const mentioned = mentionIds(item);
  const out = {
    id: item.message_id,
    time: formatTime(createTime(item)),
    sender: system ? '系统' : names.get(senderId) ?? senderId ?? '未知',
    sender_type: system || item.sender?.sender_type === 'app' ? 'app' : 'user',
    text: truncate(messageText(item)),
  };
  if (senderId === myId) out.from_me = true;
  if (isFromButler(item, appId)) out.from_butler = true;
  if (mentioned.includes(myId)) out.mentions_me = true;
  if (butlerId && mentioned.includes(butlerId)) out.mentions_butler = true;
  if (item.parent_id) out.reply_to = item.parent_id;
  const link = linkOf(item);
  if (link) out.link = link;
  return out;
}
