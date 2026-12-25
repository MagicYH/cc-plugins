// log --json @<文件>：写运行日志。同一个 run_id 已有行时补全那一行（扫描的行由 scan 先建好），没有才新建。

import { ButlerError, ErrorCode } from '../errors.js';
import { checkFlags, jsonFlag } from '../args.js';
import { parseTime } from '../time.js';

const COUNTS = ['chats', 'messages', 'todos_added', 'mine_added', 'closed'];
const FIELDS = ['run_id', 'kind', 'started_at', 'finished_at', ...COUNTS, 'errors'];

const invalid = (message) => new ButlerError(ErrorCode.INVALID_ARGS, message);

/** 时间：毫秒，或 ISO 文本（不带时区按北京时间）。没传返回 undefined。 */
function time(input, key) {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  const ms = typeof value === 'number' ? value : /^\d+$/.test(value) ? Number(value) : parseTime(value);
  if (!Number.isFinite(ms)) throw invalid(`${key} 不是合法时间：${JSON.stringify(value)}`);
  return ms;
}

function checkInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('--json 需要一个对象');
  const unknown = Object.keys(input).filter((key) => !FIELDS.includes(key));
  if (unknown.length) throw invalid(`不认识的字段 ${unknown.join('、')}，可用：${FIELDS.join('、')}`);
  if (typeof input.run_id !== 'string' || !input.run_id) throw invalid('缺少 run_id');
  for (const key of COUNTS) {
    if (input[key] !== undefined && !(Number.isInteger(input[key]) && input[key] >= 0)) throw invalid(`${key} 需要非负整数`);
  }
  const { errors = [] } = input;
  if (!Array.isArray(errors) || errors.some((e) => ![e?.code, e?.message].every((v) => typeof v === 'string' && v))) throw invalid('errors 需要数组，每项含文本的 code、message');
}

/** 已有错误后面追加新的；内容完全相同的不重复加，所以重复执行没有副作用。 */
function appendErrors(existing, added) {
  let errors = [];
  if (existing) {
    try {
      errors = JSON.parse(existing);
    } catch {
      errors = [{ code: ErrorCode.INTERNAL, message: existing }];
    }
  }
  const all = new Map([...errors, ...added].map((e) => [JSON.stringify([e.code, e.chat_id ?? null, e.message]), e]));
  return all.size ? JSON.stringify([...all.values()]) : null;
}

export async function run(ctx, positionals, flags) {
  checkFlags(flags, ['json']);
  const input = jsonFlag(flags);
  checkInput(input);
  const startedAt = time(input, 'started_at');
  const finishedAt = time(input, 'finished_at');
  await ctx.withWriteLock(async () => {
    const [row] = await ctx.tables.runs.list([['run_id', '==', input.run_id]]);
    if (row && input.kind && input.kind !== row.kind) throw invalid(`${input.run_id} 是「${row.kind}」的日志，不能改成「${input.kind}」`);
    if (!row && !input.kind) throw invalid(`没有 ${input.run_id} 这一行，新建时要写 kind`);
    const end = finishedAt ?? row?.finished_at ?? ctx.now();
    const values = {
      ...Object.fromEntries(COUNTS.map((key) => [key, input[key]])),
      started_at: startedAt ?? (row ? undefined : end),
      finished_at: end,
      errors: appendErrors(row?.errors, input.errors ?? []),
    };
    if (row) await ctx.tables.runs.update(row.record_id, values);
    else await ctx.tables.runs.create({ run_id: input.run_id, kind: input.kind, ...values });
  });
  return { run_id: input.run_id };
}
