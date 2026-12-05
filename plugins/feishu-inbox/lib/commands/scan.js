// scan [--max-chats N] [--miss-limit K] [--lookback-days D] [--exclude-muted] [--include-external]：
// 找出有新消息的群。只读，不写表。外部群默认跳过。

import { intFlag } from '../args.js';
import { scanChats, listChatPage, profilesByChat } from '../scan.js';
import { latestAfter } from '../messages.js';

export async function run(ctx, positionals, flags) {
  const s = ctx.settings;
  const opts = {
    maxChats: intFlag(flags, 'max-chats', s.max_chats),
    missLimit: intFlag(flags, 'miss-limit', s.miss_limit),
    lookbackDays: intFlag(flags, 'lookback-days', s.lookback_days),
  };
  const profiles = profilesByChat(await ctx.tables.chats.list());
  const result = await scanChats(
    {
      listPage: (token) => listChatPage(ctx.run, token, { excludeMuted: flags['exclude-muted'] === 'true' }),
      probe: (chatId, since) => latestAfter(ctx.run, chatId, since),
    },
    { ...opts, profiles, now: ctx.now(), includeExternal: flags['include-external'] === 'true' },
  );
  return { ...result, settings: opts };
}
