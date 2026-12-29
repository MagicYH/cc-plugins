// scan：列出有新消息的群。先写运行日志的开始时间，自己遇到的错误也直接写进那一行。
// 结束时间由 log 补；整轮无法继续时在这里写。

import { checkFlags } from '../args.js';
import { chatNames, listChats } from '../chat.js';
import { missingGroupFields } from '../config.js';
import { ErrorCode } from '../errors.js';
import { syncJoins } from '../join.js';
import { errorEntry, findChats, saveProfiles } from '../scan.js';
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
  const startedAt = ctx.now();
  const lacking = missingGroupFields(ctx.config, ctx.template);
  if (lacking.length) {
    errors.push({ code: ErrorCode.TABLE_OUTDATED, message: `表格还没有群组列（${lacking.join('、')}），不能点击跳转到群。在管家单聊里说「初始化管家」即可补上，其余功能不受影响` });
  }
  let butlerIn = null;
  try {
    butlerIn = new Set((await listChats(ctx.lark.bot)).map((c) => c.chat_id));
  } catch (e) {
    errors.push(errorEntry({ code: e.code, message: `以管家身份列群失败，本轮没有刷新「管家在群」：${e.message}` }));
  }
  const found = await findChats(ctx, butlerIn);
  errors.push(...found.errors);
  const lost = await saveProfiles(ctx, found, butlerIn);
  if (butlerIn) await syncJoins(ctx, butlerIn, lost, startedAt);
  if (ctx.groupErrors.length) errors.push({ code: ErrorCode.TABLE_OUTDATED, message: ctx.groupErrors[0] });
  await ctx.state.update((s) => {
    s.last_scan_at = startedAt;
  });
  const names = await chatNames(ctx, found.picked.filter((c) => !c.name).map((c) => c.chat_id));
  const inChat = (id) => butlerIn?.has(id) ?? found.rows.find((row) => row.chat_id === id)?.butler_in_chat ?? false;
  return {
    chats: found.picked.map((c) => ({ chat_id: c.chat_id, chat_name: c.name || names.get(c.chat_id), butler_in_chat: inChat(c.chat_id) })),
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
