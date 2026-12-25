// 调用 lark-cli 的唯一入口。其余模块只依赖 createLark 返回的接口，测试里用假对象替换。
//
// - 每次调用都显式追加 `--profile <管家 App ID>` 和 `--as user|bot`（设计文档第 5.4 节）。
// - 子进程去掉四个 LARKSUITE_CLI_* 凭证变量，它们会让 --profile 静默失效。
// - lark-cli 成功时 stdout 输出 {ok: true, data}；失败时把 {ok: false, error} 写到 stderr 并非零退出。
//   botmux 的包装器可能先在 stderr 写几行 `botmux: …` 提示，所以从第一个以 { 开头的行开始解析。
// - 包装器拒绝给出身份时，只写 `botmux: …` 文本并以 77 退出。
// - `whoami` 不走信封，直接输出状态对象。

import { execFile } from 'node:child_process';
import { ButlerError, ErrorCode } from './errors.js';

/** @typedef {(args: string[]) => Promise<any>} LarkRunner 返回信封里的 data，失败抛 ButlerError */
/** @typedef {{user: LarkRunner, bot: LarkRunner, whoami: (as: 'user'|'bot') => Promise<any>}} Lark */

const STRIPPED_ENV = [
  'LARKSUITE_CLI_APP_ID',
  'LARKSUITE_CLI_APP_SECRET',
  'LARKSUITE_CLI_USER_ACCESS_TOKEN',
  'LARKSUITE_CLI_TENANT_ACCESS_TOKEN',
];
const TIMEOUT_MS = 120_000;
const WRAPPER_REFUSED = 77;

/** lark-cli 1.0.101 会把授权问题归到这几类：未配置、凭证无效或过期、缺权限。 */
const AUTH_TYPES = ['config', 'authentication', 'authorization'];
/** 这几个授权类错误码被 lark-cli 归为普通 api 错误：令牌无效、表格禁止访问、表格角色无权限。 */
const AUTH_CODES = [20005, 91403, 1254302];

export function larkBin(env = process.env) {
  return env.BUTLER_LARK_BIN || 'lark-cli';
}

function childEnv(env) {
  const out = { ...env };
  for (const key of STRIPPED_ENV) delete out[key];
  return out;
}

function exec(bin, args, env) {
  return new Promise((resolve) => {
    execFile(bin, args, { env: childEnv(env), maxBuffer: 64 * 1024 * 1024, timeout: TIMEOUT_MS }, (err, stdout, stderr) => {
      resolve({ err, stdout: stdout ?? '', stderr: stderr ?? '' });
    });
  });
}

function parseJson(text) {
  const start = text.search(/^\s*\{/m);
  if (start === -1) return undefined;
  try {
    return JSON.parse(text.slice(start));
  } catch {
    return undefined;
  }
}

/** lark-cli 的 error 对象是否属于「授权或凭证不可用、缺权限」。 */
export function isAuthError(error) {
  return AUTH_TYPES.includes(error?.type) || AUTH_CODES.includes(error?.code);
}

/**
 * @param {{bin?: string, appId: string, env?: object}} options
 * @returns {Lark}
 */
export function createLark({ appId, env = process.env, bin = larkBin(env) }) {
  async function call(args, identity) {
    const name = `lark-cli ${args.slice(0, 2).join(' ')} --as ${identity}`;
    const { err, stdout, stderr } = await exec(bin, [...args, '--profile', appId, '--as', identity], env);
    const parsed = parseJson(stdout) ?? parseJson(stderr);
    if (parsed && parsed.ok !== false) return parsed;
    if (parsed) {
      const code = isAuthError(parsed.error) ? ErrorCode.AUTH_REQUIRED : ErrorCode.LARK_ERROR;
      throw new ButlerError(code, `${name} 失败：${JSON.stringify(parsed.error ?? parsed)}`, parsed.error);
    }
    if (err?.code === 'ENOENT') throw new ButlerError(ErrorCode.LARK_ERROR, `找不到 lark-cli（${bin}），请先安装`);
    if (err?.killed) throw new ButlerError(ErrorCode.LARK_ERROR, `${name} 超过 ${TIMEOUT_MS / 1000} 秒没有返回，不确定是否已执行`);
    // 不用 err.message：里面是完整命令行，会带出写入表格的内容
    const detail = (stderr || stdout).trim() || `退出码 ${err?.code ?? 0}，没有输出`;
    throw new ButlerError(err?.code === WRAPPER_REFUSED ? ErrorCode.AUTH_REQUIRED : ErrorCode.LARK_ERROR, `${name} 失败：${detail}`);
  }
  return {
    user: async (args) => (await call(args, 'user')).data,
    bot: async (args) => (await call(args, 'bot')).data,
    whoami: (identity) => call(['whoami'], identity),
  };
}

/**
 * 取我在管家应用下的 open_id。`whoami --as user` 返回 {appId, available, hint, onBehalfOf: {openId}}；
 * open_id 按应用隔离，所以先核对授权确实来自管家应用。
 * @param {Lark} lark
 */
export async function userOpenId(lark, appId) {
  const status = await lark.whoami('user');
  const openId = status?.onBehalfOf?.openId;
  if (!status?.available || !openId) {
    const hint = status?.hint ? `（${status.hint}）` : '';
    throw new ButlerError(ErrorCode.AUTH_REQUIRED, `管家应用 ${appId} 没有可用的用户授权${hint}，请先授权`);
  }
  if (status.appId !== appId) {
    throw new ButlerError(ErrorCode.AUTH_REQUIRED,
      `当前用户授权来自应用 ${status.appId}，不是管家应用 ${appId}；open_id 按应用隔离，请对管家应用授权`);
  }
  return openId;
}
