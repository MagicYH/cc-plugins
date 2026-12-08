// 所有可预期的失败都抛 InboxError，由 cli.js 统一转成 {"ok": false, "error": {code, message}}。
export class InboxError extends Error {
  /**
   * @param {string} code 错误码，见 ErrorCode
   * @param {string} message 给模型和人看的说明
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const ErrorCode = Object.freeze({
  INVALID_ARGS: 'invalid_args',
  NOT_INITIALIZED: 'not_initialized',
  CONFIG_INCOMPLETE: 'config_incomplete',
  NOT_FOUND: 'not_found',
  AMBIGUOUS: 'ambiguous',
  CHAT_IGNORED: 'chat_ignored',
  AUTH_REQUIRED: 'auth_required',
  LARK_ERROR: 'lark_error',
  INTERNAL: 'internal',
});
