// muxboard patrol escalate —— 在群里 @ owner 提醒，同一事项标识在去重窗口内只发一次。见设计第 3.6 节。
// 标记（【需要决策】【请明确目标】【推进无回应】）、@owner 和 #事项标识都由这里加。

import { requirePositional, requireFlag } from '../../args.js';
import { MuxError } from '../../errors.js';
import { PatrolErrorCode } from '../../patrol/errors.js';
import { assertAssistant } from '../../patrol/identity.js';
import { checkEscalate, ASK_GOAL_KEY } from '../../patrol/rules.js';
import { ESCALATE_MARKERS } from '../../patrol/history.js';
import { mention } from '../../workchat.js';
import { loadMembers, loadHistory, requireRow, ownerOpenId, requireCompleteHistory } from '../../patrol/session.js';
import { stripAt } from '../../patrol/text.js';

const ALL_MARKERS = Object.values(ESCALATE_MARKERS);

/** 事项标识：ask_goal 固定为"明确目标"，no_response 缺省为"推进无回应-<对象>"，decision 必须给。 */
export function resolveKey(kind, key, history) {
  if (key) {
    if (/[\s#]/.test(key)) throw new MuxError(PatrolErrorCode.INVALID_ARGS, '--key 不能包含空白或 #');
    return key;
  }
  if (kind === 'ask_goal') return ASK_GOAL_KEY;
  if (kind === 'no_response') {
    const who = history.awaiting_reply?.name ?? history.awaiting_reply?.app_id;
    if (who) return `推进无回应-${who.replace(/[\s#]/g, '')}`;
  }
  throw new MuxError(PatrolErrorCode.INVALID_ARGS, '缺少参数 --key（事项标识）');
}

/** 提醒全文：第一行 "@owner 【标记】<正文第一行> #<标识>"，其余行原样附在后面。 */
export function formatEscalation({ ownerId, ownerName, kind, key, body }) {
  let text = stripAt(body).trim();
  for (const m of ALL_MARKERS) if (text.startsWith(m)) text = text.slice(m.length).trimStart();
  const [first, ...rest] = text.split('\n');
  const head = `${mention(ownerId, ownerName ?? 'owner')} ${ESCALATE_MARKERS[kind]}${first} #${key}`;
  return [head, ...rest].join('\n');
}

/** @type {import('../../context.js').CommandRun} */
export async function run({ positionals, flags }, ctx) {
  const chatId = requirePositional(positionals, 0, 'chat_id');
  const body = requireFlag(flags, 'text');
  const kind = flags.kind ?? 'decision';
  if (!ESCALATE_MARKERS[kind]) {
    throw new MuxError(PatrolErrorCode.INVALID_ARGS, `--kind 必须是 ${Object.keys(ESCALATE_MARKERS).join('/')}`);
  }
  await assertAssistant(ctx);
  await requireRow(ctx.table, chatId);
  const ownerId = ownerOpenId(ctx, { required: true });
  const loaded = await loadMembers(ctx, chatId);
  const history = await loadHistory(ctx, chatId, loaded);
  requireCompleteHistory(history, ctx.settings);
  const key = resolveKey(kind, flags.key, history);
  const blocked = checkEscalate({ key, history, settings: ctx.settings, nowMs: ctx.now().getTime() });
  if (blocked) throw new MuxError(blocked.code, blocked.message);
  const ownerName = loaded.members.users.find((u) => u.open_id === ownerId)?.name ?? null;
  const message_id = await ctx.chat.send(chatId, formatEscalation({ ownerId, ownerName, kind, key, body }));
  return { message_id, chat_id: chatId, kind, key };
}
