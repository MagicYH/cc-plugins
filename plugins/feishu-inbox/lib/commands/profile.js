// profile get <chat_id>：读群组档案（旧画像），没有时 data.profile 为 null。
// profile save <chat_id> --json '{"name","description","positioning","topics","activity","external"}'
// 以 chat_id 为键 upsert 群组档案。新建时勾选「是否关注」；已有行不改「是否关注」和水位线，尊重用户手工修改。

import { InboxError, ErrorCode } from '../errors.js';
import { jsonFlag, requirePositional } from '../args.js';
import { CELL } from '../table.js';
import { chatInfo } from '../chat.js';
import { chatLink } from '../todo.js';

const ACTIVITY = ['高', '中', '低'];

/** 纯函数：JSON 输入 → 可写的字段（逻辑名 → 值）。 */
export function profileValues(input) {
  const values = {};
  for (const key of ['name', 'description', 'positioning']) {
    if (input[key] !== undefined) values[key] = input[key] === null ? null : String(input[key]);
  }
  if (input.topics !== undefined) {
    values.topics = Array.isArray(input.topics) ? input.topics.join('、') : String(input.topics ?? '');
  }
  if (input.activity !== undefined) {
    if (!ACTIVITY.includes(input.activity)) {
      throw new InboxError(ErrorCode.INVALID_ARGS, `activity 只能是 ${ACTIVITY.join('/')}，收到：${input.activity}`);
    }
    values.activity = CELL.writeSelect(input.activity);
  }
  if (input.external !== undefined) values.external = Boolean(input.external);
  return values;
}

/** 纯函数：档案行 → 可读的画像。 */
export function readProfile(row) {
  const c = row.cells;
  return {
    name: CELL.readText(c.name),
    description: CELL.readText(c.description),
    positioning: CELL.readText(c.positioning),
    topics: CELL.readText(c.topics),
    activity: CELL.readSelect(c.activity),
    follow: CELL.readCheckbox(c.follow),
    external: CELL.readCheckbox(c.external),
    watermark_ms: CELL.readNumber(c.watermark),
  };
}

export async function run(ctx, positionals, flags) {
  const action = positionals[0];
  if (action !== 'save' && action !== 'get') {
    throw new InboxError(ErrorCode.INVALID_ARGS, '用法：profile get <chat_id> 或 profile save <chat_id> --json <JSON>');
  }
  const chatId = requirePositional(positionals, 1, 'chat_id');
  if (action === 'get') {
    const [found] = await ctx.tables.chats.findBy('chat_id', chatId);
    return { chat_id: chatId, profile: found ? readProfile(found) : null };
  }
  const input = jsonFlag(flags);
  const values = profileValues(input);
  const [row] = await ctx.tables.chats.findBy('chat_id', chatId);
  if (row) {
    await ctx.tables.chats.update(row.record_id, values);
    return { chat_id: chatId, record_id: row.record_id, created: false };
  }
  if (!values.name) {
    const info = await chatInfo(ctx.run, chatId);
    values.name = info.name;
    if (values.description === undefined) values.description = info.description;
    if (values.external === undefined) values.external = info.external;
  }
  const recordId = await ctx.tables.chats.create({
    ...values,
    chat: CELL.writeChat(chatId),
    chat_id: chatId,
    chat_link: chatLink(chatId),
    follow: true,
  });
  return { chat_id: chatId, record_id: recordId, created: true };
}
