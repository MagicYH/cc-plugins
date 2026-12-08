// ignore add <chat_id>... / ignore remove <chat_id>... / ignore list：群黑名单。
// 黑名单就是群组档案里「是否关注」没勾选的群，在表里手工取消勾选效果相同。
// add：已有档案行就取消勾选；没有行就新建一行（群名、描述、外部群取自飞书，水位线留空）且不勾选，新群也能预先拉黑。
// remove：勾选「是否关注」。已有的待办不改动。

import { InboxError, ErrorCode } from '../errors.js';
import { CELL } from '../table.js';
import { chatInfo } from '../chat.js';
import { chatLink } from '../todo.js';
import { isIgnoredRow } from '../ignore.js';

const USAGE = '用法：ignore add <chat_id>...、ignore remove <chat_id>... 或 ignore list';

const rowChatId = (row) => CELL.readText(row.cells.chat_id) || CELL.readChat(row.cells.chat)?.chat_id || null;

async function add(ctx, chatId) {
  const [row] = await ctx.tables.chats.findBy('chat_id', chatId);
  if (row) {
    const out = { chat_id: chatId, name: CELL.readText(row.cells.name), record_id: row.record_id, created: false };
    if (isIgnoredRow(row)) return { ...out, result: 'already_ignored' };
    await ctx.tables.chats.update(row.record_id, { follow: false });
    return { ...out, result: 'ignored' };
  }
  const info = await chatInfo(ctx.run, chatId);
  const recordId = await ctx.tables.chats.create({
    name: info.name,
    description: info.description,
    external: info.external,
    chat: CELL.writeChat(chatId),
    chat_id: chatId,
    chat_link: chatLink(chatId),
    follow: false,
  });
  return { chat_id: chatId, name: info.name, record_id: recordId, created: true, result: 'ignored' };
}

async function remove(ctx, chatId) {
  const [row] = await ctx.tables.chats.findBy('chat_id', chatId);
  if (!isIgnoredRow(row)) return { chat_id: chatId, name: row ? CELL.readText(row.cells.name) : null, result: 'not_ignored' };
  await ctx.tables.chats.update(row.record_id, { follow: true });
  return { chat_id: chatId, name: CELL.readText(row.cells.name), record_id: row.record_id, result: 'restored' };
}

export async function run(ctx, positionals) {
  const [action, ...ids] = positionals;
  if (action === 'list') {
    const chats = (await ctx.tables.chats.list())
      .filter(isIgnoredRow)
      .map((row) => ({ chat_id: rowChatId(row), name: CELL.readText(row.cells.name), record_id: row.record_id }));
    return { count: chats.length, chats };
  }
  if (action !== 'add' && action !== 'remove') throw new InboxError(ErrorCode.INVALID_ARGS, USAGE);
  if (!ids.length) throw new InboxError(ErrorCode.INVALID_ARGS, `缺少参数 <chat_id>。${USAGE}`);
  const bad = ids.filter((id) => !/^oc_\w+$/.test(id));
  if (bad.length) {
    throw new InboxError(ErrorCode.INVALID_ARGS, `chat_id 要以 oc_ 开头：${bad.join(', ')}。按群名找群用 lark-cli im +chat-search --as user --query <群名>`);
  }
  const chats = [];
  for (const chatId of new Set(ids)) chats.push(action === 'add' ? await add(ctx, chatId) : await remove(ctx, chatId));
  return { action, chats };
}
