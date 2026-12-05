// 拉取并压缩群消息。
//
// 读历史用原始接口（im +chat-messages-list 会把时间转成易读文本，不能做毫秒游标）：
//   lark-cli api GET /open-apis/im/v1/messages --params '{"container_id_type":"chat","container_id":"oc_x",
//     "start_time":"<秒>","sort_type":"ByCreateTimeAsc|ByCreateTimeDesc","page_size":50,"page_token":"T"}' --as user
// 返回 data = {items, has_more, page_token}；items[].create_time 是毫秒字符串（botmux-extend 实测）。
// 查询参数只能精确到秒，所以按秒取数后再按毫秒丢掉不晚于水位线的消息。
// 实测接口只按秒排序，同一秒内的毫秒不保证有序：截断只发生在秒的边界，水位线取已选消息的最大时间。
// 发送人名字用 `im +chat-members-list --chat-id oc_x --page-all` 的 users[].member_id / bots[].app_id 对照。

const API_PATH = '/open-apis/im/v1/messages';
const PAGE_SIZE = 50;
const MAX_PAGES = 40;
const MAX_MESSAGE_CHARS = 2000;
const RECALLED_TEXT = 'This message was recalled';

const pad = (n) => String(n).padStart(2, '0');

/** 毫秒 → 东八区 "MM-DD HH:mm"。 */
export function formatTime(ms) {
  const t = new Date(ms + 8 * 3600 * 1000);
  return `${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())} ${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`;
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
  const names = new Map(mentions.filter((m) => m.key).map((m) => [m.key, m.name ?? '']));
  return text
    .replace(/@_all\b/g, '@所有人')
    .replace(/@_user_\d+/g, (key) => (names.has(key) ? `@${names.get(key)}` : key));
}

function postText(content) {
  const body = content?.content ? content : Object.values(content ?? {}).find((v) => v?.content) ?? {};
  const lines = (body.content ?? []).map((para) =>
    (para ?? []).map((el) => {
      if (el.tag === 'at') return `@${el.user_name ?? el.name ?? ''}`;
      if (el.tag === 'img') return '[图片]';
      if (el.tag === 'media') return '[视频]';
      return el.text ?? '';
    }).join(''));
  return [body.title, ...lines].filter(Boolean).join('\n');
}

/** 卡片只取 title/text/content 下的文字。 */
function cardText(content) {
  const out = [];
  const seen = new Set();
  const walk = (node, key) => {
    if (typeof node === 'string') {
      if (['title', 'text', 'content'].includes(key) && node.trim() && !seen.has(node)) {
        seen.add(node);
        out.push(node.trim());
      }
      return;
    }
    if (Array.isArray(node)) node.forEach((n) => walk(n, key));
    else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) walk(v, k);
  };
  walk(content, null);
  return out.join('\n');
}

function truncate(text) {
  if (text.length <= MAX_MESSAGE_CHARS) return text;
  return `${text.slice(0, 1200)}…（中间省略 ${text.length - 1800} 字）…${text.slice(-600)}`;
}

/** 一条原始消息的可读文本；撤回或已删除返回 null；非文本只留类型占位。 */
export function messageText(item) {
  if (item.deleted) return null;
  const content = parseContent(item.body?.content);
  if (content === RECALLED_TEXT) return null;
  switch (item.msg_type) {
    case 'text':
      return replaceMentions(typeof content === 'string' ? content : content?.text ?? '', item.mentions);
    case 'post':
      return replaceMentions(typeof content === 'string' ? content : postText(content), item.mentions);
    case 'interactive':
      return typeof content === 'string' ? content : cardText(content);
    case 'image':
      return '[图片]';
    case 'file':
      return `[文件 ${content?.file_name ?? ''}]`.replace(' ]', ']');
    case 'audio':
      return '[语音]';
    case 'media':
      return '[视频]';
    case 'sticker':
      return '[表情]';
    case 'merge_forward':
      return '[合并转发]';
    case 'share_chat':
      return '[群名片]';
    case 'share_user':
      return '[个人名片]';
    case 'system':
      return '[系统消息]';
    default:
      return typeof content === 'string' ? content : `[${item.msg_type}]`;
  }
}

/**
 * 原始消息 → 紧凑消息；撤回/删除返回 null。
 * @param {object} item
 * @param {{names?: Map<string,string>, selfOpenId?: string}} who
 */
export function normalizeMessage(item, { names = new Map(), selfOpenId } = {}) {
  const text = messageText(item);
  if (text === null) return null;
  const create_time = Number(item.create_time);
  const senderId = item.sender?.id || null;
  const mentions = item.mentions ?? [];
  const msg = {
    id: item.message_id,
    create_time,
    time: formatTime(create_time),
    type: item.msg_type,
    sender: item.msg_type === 'system' ? '系统' : names.get(senderId) ?? senderId ?? '未知',
    sender_id: senderId,
    text: truncate(text),
  };
  if (selfOpenId && senderId === selfOpenId) msg.from_me = true;
  if (mentions.length) msg.mentions = mentions.map((m) => m.name ?? '');
  if (selfOpenId && mentions.some((m) => m.id === selfOpenId)) msg.mentions_me = true;
  if (item.thread_id) msg.thread_id = item.thread_id;
  if (item.parent_id) msg.reply_to = item.parent_id;
  return msg;
}

/** 群成员 id → 名字（人用 open_id，机器人用 app_id）。 */
export async function memberNames(run, chatId) {
  const data = await run(['im', '+chat-members-list', '--chat-id', chatId, '--page-all']);
  const names = new Map();
  for (const u of data?.users ?? []) names.set(u.member_id, u.name);
  for (const b of data?.bots ?? []) names.set(b.app_id, b.name);
  return names;
}

/** 拉一页原始消息。 */
export async function fetchPage(run, chatId, { startMs, order = 'asc', pageToken, pageSize = PAGE_SIZE }) {
  const params = {
    container_id_type: 'chat',
    container_id: chatId,
    sort_type: order === 'asc' ? 'ByCreateTimeAsc' : 'ByCreateTimeDesc',
    page_size: pageSize,
  };
  if (startMs) params.start_time = String(Math.floor(startMs / 1000));
  if (pageToken) params.page_token = pageToken;
  const data = await run(['api', 'GET', API_PATH, '--params', JSON.stringify(params)]);
  return { items: data?.items ?? [], hasMore: Boolean(data?.has_more), pageToken: data?.page_token || null };
}

/** 晚于 afterMs 的最新一条消息的时间（毫秒）；没有返回 null。只取 1 条，用于扫描探测。 */
export async function latestAfter(run, chatId, afterMs) {
  const page = await fetchPage(run, chatId, { startMs: afterMs, order: 'desc', pageSize: 1 });
  const ct = Number(page.items[0]?.create_time);
  return Number.isFinite(ct) && ct > afterMs ? ct : null;
}

const second = (ms) => Math.floor(ms / 1000);

/**
 * 纯函数：从按秒正序的原始消息里挑出晚于 afterMs 的，最多 limit 条；不在同一秒的消息中间截断
 * （同一秒内毫秒可能乱序，从秒中间截断会让水位线越过未读的消息）。
 * @param {number|null} lastSecond 上一页最后一条已选消息所在的秒
 * @returns {{picked: object[], full: boolean}} full 表示因 limit 截断
 */
export function pickAfter(items, afterMs, limit, already = 0, lastSecond = null) {
  const picked = [];
  let last = lastSecond;
  for (const item of items) {
    const ct = Number(item.create_time);
    if (!(ct > afterMs)) continue;
    if (already + picked.length >= limit && second(ct) !== last) return { picked, full: true };
    picked.push(item);
    last = second(ct);
  }
  return { picked, full: false };
}

/**
 * 读 afterMs（不含）之后的消息，按时间正序，最多 limit 条（同一秒的消息总是整秒读完，可能略超 limit）。
 * @returns {Promise<{messages: object[], last_create_time: number|null, has_more: boolean}>}
 *   last_create_time 是已读消息（含被过滤掉的撤回消息）的最大时间，commit 用它推进水位线
 */
export async function fetchSince(run, chatId, { afterMs, limit, names, selfOpenId }) {
  const messages = [];
  let lastCt = null;
  let raw = 0;
  let pageToken = null;
  let pages = 0;
  let more = false;
  do {
    const page = await fetchPage(run, chatId, { startMs: afterMs, pageToken });
    pages++;
    const { picked, full } = pickAfter(page.items, afterMs, limit, raw, lastCt === null ? null : second(lastCt));
    raw += picked.length;
    for (const item of picked) {
      lastCt = Math.max(lastCt ?? 0, Number(item.create_time));
      const msg = normalizeMessage(item, { names, selfOpenId });
      if (msg) messages.push(msg);
    }
    if (full) {
      more = true;
      break;
    }
    pageToken = page.hasMore ? page.pageToken : null;
    more = Boolean(pageToken);
  } while (pageToken && pages < MAX_PAGES);
  messages.sort((a, b) => a.create_time - b.create_time);
  return { messages, last_create_time: lastCt, has_more: more };
}
