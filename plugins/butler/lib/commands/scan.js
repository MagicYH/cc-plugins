// scan：列出有新消息的群。先写运行日志的开始时间，自己遇到的错误也直接写进那一行。
// 结束时间由 log 补；整轮无法继续时在这里写。

import { checkFlags } from '../args.js';
import { listChats } from '../chat.js';
import { hasNewer } from '../messages.js';
import { errorEntry, probeChats, sourceChats, syncProfiles } from '../scan.js';
import { formatTime } from '../time.js';

/** 新建运行日志行。运行 ID 精确到分钟，同一分钟再跑一次时加序号。 */
async function startRun(ctx) {
  const startedAt = ctx.now();
  const base = `scan-${formatTime(startedAt).replace(/[-:]/g, '').replace(' ', '-')}`;
  return ctx.withWriteLock(async () => {
    const same = (await ctx.tables.runs.list([['run_id', 'contains', base]])).length;
    const runId = same ? `${base}-${same + 1}` : base;
    return { runId, recordId: await ctx.tables.runs.create({ run_id: runId, kind: '扫描', started_at: startedAt }) };
  });
}

async function scan(ctx, errors) {
  const listed = await listChats(ctx.lark.user);
  let butlerIn = null;
  try {
    butlerIn = new Set((await listChats(ctx.lark.bot, 'create_time')).map((c) => c.chat_id));
  } catch (e) {
    errors.push(errorEntry({ code: e.code, message: `以管家身份列群失败，本轮没有刷新「管家在群」：${e.message}` }));
  }
  const profiles = await syncProfiles(ctx, await sourceChats(ctx, listed), butlerIn);
  const found = await probeChats(
    profiles,
    (p) => hasNewer(ctx.lark.user, p.chat_id, p.watermark_ms),
    { maxChats: ctx.settings.max_chats, missLimit: ctx.settings.miss_limit },
  );
  errors.push(...found.errors);
  // 返回的群也先标上，commit 读完才清除：中途失败的群下一轮自动优先
  await ctx.tables.chats.updateMany([
    ...[...found.picked, ...found.deferred, ...found.failed].filter((p) => !p.unread).map((p) => ({ record_id: p.record_id, unread: true })),
    ...found.read.map((p) => ({ record_id: p.record_id, unread: false })),
  ]);
  return {
    chats: found.picked.map((p) => ({ chat_id: p.chat_id, chat_name: p.chat_name, butler_in_chat: p.butler_in_chat })),
    deferred: found.deferred.length,
  };
}

export async function run(ctx, positionals, flags) {
  checkFlags(flags, []);
  const { runId, recordId } = await startRun(ctx);
  const errors = [];
  const save = (values) => ctx.tables.runs.update(recordId, { ...values, errors: errors.length ? JSON.stringify(errors) : undefined });
  let result;
  try {
    result = await scan(ctx, errors);
  } catch (e) {
    errors.push(errorEntry(e));
    // 日志也写不进去时，仍然报原来的错误；这一行没有结束时间，巡检会发现
    await save({ finished_at: ctx.now() }).catch(() => {});
    throw e;
  }
  await save({});
  return { run_id: runId, ...result, errors };
}
