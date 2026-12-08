// messages <chat_id> [--since-ms MS] [--limit N] [--out 文件]：按时间正序读水位线之后的消息并压缩。
// 不传 --since-ms 时用群组档案里的水位线；新群回看 lookback_days 天。--out 时消息写文件，stdout 只给摘要。
// 群已拉黑时报 chat_ignored。

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { intFlag, requirePositional } from '../args.js';
import { fetchSince, memberNames } from '../messages.js';
import { CELL } from '../table.js';
import { assertNotIgnored } from '../ignore.js';

const DAY_MS = 24 * 3600 * 1000;

export async function run(ctx, positionals, flags) {
  const chatId = requirePositional(positionals, 0, 'chat_id');
  const limit = intFlag(flags, 'limit', ctx.settings.max_messages);
  let since = flags['since-ms'] !== undefined ? intFlag(flags, 'since-ms', 0) : null;
  const row = await assertNotIgnored(ctx.tables.chats, chatId);
  if (since === null) {
    since = CELL.readNumber(row?.cells.watermark) ?? ctx.now() - ctx.settings.lookback_days * DAY_MS;
  }
  let names = new Map();
  try {
    names = await memberNames(ctx.run, chatId);
  } catch {
    // 取不到成员名时用 open_id 代替，不影响读消息
  }
  const result = await fetchSince(ctx.run, chatId, { afterMs: since, limit, names, selfOpenId: ctx.config.open_id });
  const out = {
    chat_id: chatId,
    since_ms: since,
    count: result.messages.length,
    last_create_time: result.last_create_time,
    has_more: result.has_more,
  };
  if (flags.out) {
    const path = resolve(flags.out);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ ...out, messages: result.messages }, null, 2) + '\n');
    return { ...out, out: path };
  }
  return { ...out, messages: result.messages };
}
