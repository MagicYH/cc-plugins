// log --json '{"run_id","started_at","finished_at","scanned","hits","messages","todos","errors"}'：写一行运行日志。
// 时间为毫秒；finished_at 缺省为当前时间，run_id 缺省为开始时间。

import { InboxError, ErrorCode } from '../errors.js';
import { jsonFlag } from '../args.js';
import { CELL } from '../table.js';

function count(input, key) {
  if (input[key] === undefined) return undefined;
  const n = Number(input[key]);
  if (!Number.isInteger(n) || n < 0) throw new InboxError(ErrorCode.INVALID_ARGS, `${key} 需要非负整数`);
  return n;
}

export async function run(ctx, positionals, flags) {
  const input = jsonFlag(flags);
  const finished = input.finished_at ?? ctx.now();
  const started = input.started_at ?? finished;
  const runId = input.run_id ?? String(started);
  const errors = Array.isArray(input.errors)
    ? input.errors.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n')
    : input.errors;
  const recordId = await ctx.tables.runs.create({
    run_id: runId,
    started_at: CELL.writeDate(Number(started)),
    finished_at: CELL.writeDate(Number(finished)),
    scanned: count(input, 'scanned'),
    hits: count(input, 'hits'),
    messages: count(input, 'messages'),
    todos: count(input, 'todos'),
    errors: errors || undefined,
  });
  return { run_id: runId, record_id: recordId };
}
