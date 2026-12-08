// 所有可预期的失败都抛 OntologyError，由 cli.js 统一转成 {"ok": false, "error": {code, message}}。
export class OntologyError extends Error {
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
  INVALID_SCHEMA: 'invalid_schema',
  NOT_INITIALIZED: 'not_initialized',
  CONFIG_INCOMPLETE: 'config_incomplete',
  NOT_FOUND: 'not_found',
  LARK_ERROR: 'lark_error',
  INTERNAL: 'internal',
});
