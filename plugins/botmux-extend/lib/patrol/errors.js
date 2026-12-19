// 巡检专用错误码，见 docs/botmux-extend/patrol-design.md 附录 B。沿用 lib/errors.js 的 MuxError 和通用错误码。
import { ErrorCode } from '../errors.js';

export const PatrolErrorCode = Object.freeze({
  NOT_IN_BOTMUX: ErrorCode.NOT_IN_BOTMUX,
  INVALID_ARGS: ErrorCode.INVALID_ARGS,
  LARK_ERROR: ErrorCode.LARK_ERROR,
  BOT_UNRESOLVED: ErrorCode.BOT_UNRESOLVED,
  PATROL_NOT_INITIALIZED: 'patrol_not_initialized',
  PATROL_CONFIG_INCOMPLETE: 'patrol_config_incomplete',
  PERMISSION_MISSING: 'permission_missing',
  ASSISTANT_MISMATCH: 'assistant_mismatch',
  NOT_REGISTERED: 'not_registered',
  GOAL_ALREADY_SET: 'goal_already_set',
  PUSH_NO_NEW_ACTIVITY: 'push_no_new_activity',
  PUSH_TOO_SOON: 'push_too_soon',
  PUSH_LIMIT_REACHED: 'push_limit_reached',
  PUSH_AWAITING_REPLY: 'push_awaiting_reply',
  NEEDS_ATTENTION: 'needs_attention',
  INVALID_TARGET: 'invalid_target',
  ALREADY_ESCALATED: 'already_escalated',
  DND_DEFERRED: 'dnd_deferred',
  HISTORY_TRUNCATED: 'history_truncated',
});
