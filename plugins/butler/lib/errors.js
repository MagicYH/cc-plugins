// 所有可预期的失败都抛 ButlerError，由 cli.js 统一转成 {"ok": false, "error": {code, message}}。
export class ButlerError extends Error {
  /**
   * @param {string} code 错误码，见 ErrorCode
   * @param {string} message 给模型和人看的说明
   * @param {object} [lark] lark-cli 返回的原始 error 对象，供调用方按飞书错误码细分
   */
  constructor(code, message, lark) {
    super(message);
    this.code = code;
    if (lark) this.lark = lark;
  }
}

/** 设计文档第 7.2 节的错误码。INTERNAL 是唯一的补充，表示程序自身的缺陷。 */
export const ErrorCode = Object.freeze({
  INVALID_ARGS: 'invalid_args',
  NOT_INITIALIZED: 'not_initialized',
  AUTH_REQUIRED: 'auth_required',
  NOT_FOUND: 'not_found',
  CHAT_IGNORED: 'chat_ignored',
  INVALID_TRANSITION: 'invalid_transition',
  NOT_WORK_CHAT: 'not_work_chat',
  NEED_TARGET: 'need_target',
  DISPATCH_LIMIT: 'dispatch_limit',
  REVIEW_LIMIT: 'review_limit',
  LOCK_TIMEOUT: 'lock_timeout',
  TRIGGER_FAILED: 'trigger_failed',
  TRIGGER_UNKNOWN: 'trigger_unknown',
  SHADOW_UNKNOWN: 'shadow_unknown',
  SHADOW_LEFT: 'shadow_left',
  SHADOW_NOT_PRIVATE: 'shadow_not_private',
  SHADOW_OWNER_LEFT: 'shadow_owner_left',
  TABLE_OUTDATED: 'table_outdated',
  LARK_ERROR: 'lark_error',
  INTERNAL: 'internal',
});
