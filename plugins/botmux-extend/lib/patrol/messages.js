// 拉取、分批、压缩群消息。见设计第 3.4 节、附录 D/E。
//
// 读历史用原始接口（不用 im +chat-messages-list：它把时间截到分钟、内容转成易读文本，不能做游标）：
//   lark-cli api GET /open-apis/im/v1/messages --params '{"container_id_type":"chat","container_id":"oc_x",
//     "start_time":"<秒>","sort_type":"ByCreateTimeAsc","page_size":50,"page_token":"T"}'
// 实测（2026-11）：输出 {ok, data: {items, has_more, page_token}}。
//   items[].create_time 是毫秒字符串；msg_type=system 是系统消息（sender_type 为空串）；
//   bot 消息 sender_type=app、sender.id=app_id；人 sender_type=user、sender.id=open_id。
//   body.content 是 JSON 字符串，解析失败当纯文本（撤回消息为 "This message was recalled"）。
//   文本里的 @ 是 @_user_N 占位符，用 mentions[].key 换成 mentions[].name。

const API_PATH = '/open-apis/im/v1/messages';
const PAGE_SIZE = 50;
const RECALLED_TEXT = 'This message was recalled';
const MAX_MESSAGE_CHARS = 2000;
const MAX_PAGES_PER_CALL = 30;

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
      if (el.tag === 'text' || el.tag === 'a' || el.tag === 'md') return el.text ?? '';
      if (el.tag === 'at') return `@${el.user_name ?? el.name ?? ''}`;
      if (el.tag === 'img') return '[图片]';
      if (el.tag === 'media') return '[视频]';
      if (el.tag === 'code_block') return el.text ?? '';
      return el.text ?? '';
    }).join(''));
  return [body.title, ...lines].filter(Boolean).join('\n');
}

/** 卡片只取标题和文字：收集 title/text/content 这几个键下的字符串。 */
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

function systemText(content) {
  if (typeof content === 'string') return content;
  const join = (v) => (Array.isArray(v) ? v.join('、') : '');
  return String(content?.template ?? '')
    .replace(/\{from_user\}/g, join(content?.from_user))
    .replace(/\{to_chatters?\}/g, join(content?.to_chatters))
    .replace(/\{[a-z_]+\}/g, '')
    .trim();
}

function truncate(text) {
  if (text.length <= MAX_MESSAGE_CHARS) return text;
  const head = text.slice(0, 1200);
  const tail = text.slice(-600);
  return `${head}…（中间省略 ${text.length - 1800} 字）…${tail}`;
}

/** 一条原始消息的可读文本；撤回或已删除的消息返回 null。 */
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
      return systemText(content);
    default:
      return typeof content === 'string' ? content : `[${item.msg_type}]`;
  }
}

/**
 * 发送人分类：self（助理自己）/ owner / user / bot / system。
 * @param {object} item 原始消息
 * @param {{selfAppId: string, ownerOpenId?: string, names?: Map<string,string>}} who
 */
export function senderOf(item, { selfAppId, ownerOpenId, names = new Map() }) {
  const id = item.sender?.id || null;
  if (item.msg_type === 'system' || !item.sender?.sender_type) return { type: 'system', id: null, name: '系统' };
  const kind = item.sender.sender_type;
  let type;
  if ((kind === 'app' || kind === 'bot') && id === selfAppId) type = 'self';
  else if (kind === 'app' || kind === 'bot') type = 'bot';
  else if (id && id === ownerOpenId) type = 'owner';
  else type = 'user';
  return { type, id, name: names.get(id) ?? null };
}

/**
 * 原始消息 → 压缩后的消息；撤回/删除返回 null。
 * @returns {{id: string, create_time: number, time: string, sender: {type, id, name}, text: string, mentions: string[], mention_ids: string[]}|null}
 */
export function normalizeMessage(item, who) {
  const text = messageText(item);
  if (text === null) return null;
  const create_time = Number(item.create_time);
  const sender = senderOf(item, who);
  return {
    id: item.message_id,
    create_time,
    time: formatTime(create_time),
    sender,
    text: sender.type === 'system' ? `[系统] ${text}` : truncate(text),
    mentions: (item.mentions ?? []).map((m) => m.name ?? ''),
    mention_ids: (item.mentions ?? []).map((m) => m.id).filter(Boolean),
  };
}

/** 群成员 → id 到名字的映射（bot 用 app_id，人用 open_id）。 */
export function namesFromMembers(members) {
  const names = new Map();
  for (const u of members?.users ?? []) names.set(u.open_id, u.name);
  for (const b of members?.bots ?? []) names.set(b.app_id, b.name);
  return names;
}

/** 拉一页原始消息。 */
export async function fetchPage(run, chatId, { startMs, endMs, order = 'asc', pageToken, pageSize = PAGE_SIZE }) {
  const params = {
    container_id_type: 'chat',
    container_id: chatId,
    sort_type: order === 'asc' ? 'ByCreateTimeAsc' : 'ByCreateTimeDesc',
    page_size: pageSize,
  };
  if (startMs) params.start_time = String(Math.floor(startMs / 1000));
  if (endMs) params.end_time = String(Math.ceil(endMs / 1000));
  if (pageToken) params.page_token = pageToken;
  const data = await run(['api', 'GET', API_PATH, '--params', JSON.stringify(params)]);
  return { items: data?.items ?? [], hasMore: Boolean(data?.has_more), pageToken: data?.page_token || null };
}

/**
 * 读一批：从 after（毫秒，不含）之后按时间正序读，条数或字数先到上限就停。
 * 连续的系统消息合并成一条。返回 has_more 时，下一批用 last_create_time 作为 after 接着读。
 */
export async function fetchBatch(run, chatId, { after = 0, maxMessages, maxChars, who }) {
  const out = [];
  let chars = 0;
  let pageToken = null;
  let more = false;
  let pages = 0;
  outer: do {
    const page = await fetchPage(run, chatId, { startMs: after, pageToken });
    pages++;
    for (const item of page.items) {
      const ct = Number(item.create_time);
      if (!(ct > after)) continue;
      const msg = normalizeMessage(item, who);
      if (!msg) continue;
      const prev = out[out.length - 1];
      if (msg.sender.type === 'system' && prev?.sender.type === 'system') {
        prev.text = `${prev.text}；${msg.text.replace(/^\[系统\] /, '')}`;
        prev.create_time = msg.create_time;
        prev.time = msg.time;
        continue;
      }
      // 下一批按 create_time 严格大于续读，所以不能在同一毫秒的连续消息中间截断
      const sameMs = prev && msg.create_time === prev.create_time;
      if (out.length && !sameMs && (out.length >= maxMessages || chars + msg.text.length > maxChars)) {
        more = true;
        break outer;
      }
      out.push(msg);
      chars += msg.text.length;
    }
    pageToken = page.hasMore ? page.pageToken : null;
    more = Boolean(pageToken);
  } while (pageToken && pages < MAX_PAGES_PER_CALL);
  const last = out[out.length - 1];
  return { messages: out, last_create_time: last ? last.create_time : null, has_more: more, chars };
}

/** 从 since（毫秒）到现在最新的一条消息（含系统消息）；没有返回 null。 */
export async function latestMessage(run, chatId, sinceMs) {
  const page = await fetchPage(run, chatId, { startMs: sinceMs, order: 'desc', pageSize: 5 });
  const item = page.items.find((i) => !i.deleted);
  return item ? { id: item.message_id, create_time: Number(item.create_time) } : null;
}

/** 能读到的最早一条消息；没有返回 null。 */
export async function earliestMessage(run, chatId) {
  const page = await fetchPage(run, chatId, { order: 'asc', pageSize: 5 });
  const item = page.items[0];
  return item ? { id: item.message_id, create_time: Number(item.create_time) } : null;
}

/**
 * 从现在往回读到 since（毫秒）为止，最多 maxPages 页。
 * @returns {Promise<{messages: Array, complete: boolean}>} messages 时间倒序；complete 为假表示页数用完、没读到 since
 */
export async function fetchRecent(run, chatId, { sinceMs, maxPages, who }) {
  const out = [];
  let pageToken = null;
  let pages = 0;
  do {
    const page = await fetchPage(run, chatId, { startMs: sinceMs, order: 'desc', pageToken });
    pages++;
    for (const item of page.items) {
      const msg = normalizeMessage(item, who);
      if (msg) out.push(msg);
    }
    pageToken = page.hasMore ? page.pageToken : null;
  } while (pageToken && pages < maxPages);
  return { messages: out, complete: !pageToken };
}
