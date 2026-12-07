// 调用 lark-cli 的唯一入口。其余模块只依赖 LarkRunner 签名，测试里用假 runner 替换。
//
// - 业务命令默认追加 `--as user`：以用户本人身份读群、写表，不需要把机器人拉进群。
//   唯一例外是待办推进：以当前应用的机器人身份（`--as bot`）发消息、查机器人自身信息。
// - lark-cli 成功时 stdout 输出 {ok: true, data}；失败时把 {ok: false, error} 写到 stderr 并非零退出。
// - `auth status` 不走这个信封，直接输出状态对象，用 runRaw 读取。

import { execFile } from 'node:child_process';
import { InboxError, ErrorCode } from './errors.js';

/** @typedef {(args: string[]) => Promise<any>} LarkRunner */

export function larkBin(env = process.env) {
  return env.FEISHU_INBOX_LARK_BIN || 'lark-cli';
}

function exec(bin, args) {
  return new Promise((resolve) => {
    execFile(bin, args, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ err, stdout: stdout ?? '', stderr: stderr ?? '' });
    });
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * @param {'user'|'bot'} identity
 * @returns {LarkRunner}
 */
export function createLarkRunner(bin = larkBin(), identity = 'user') {
  return async (args) => {
    const { err, stdout, stderr } = await exec(bin, [...args, '--as', identity]);
    const parsed = parseJson(stdout) ?? parseJson(stderr);
    if (!parsed) {
      const detail = (stderr || stdout || err?.message || '').trim();
      throw new InboxError(ErrorCode.LARK_ERROR, `lark-cli ${args.slice(0, 2).join(' ')} 失败：${detail}`);
    }
    if (!parsed.ok) {
      throw new InboxError(ErrorCode.LARK_ERROR, JSON.stringify(parsed.error ?? parsed));
    }
    return parsed.data;
  };
}

/** 执行不带 `--as` 的命令并返回原始 JSON（用于 `auth status`）。 */
export async function runRaw(args, bin = larkBin()) {
  const { err, stdout, stderr } = await exec(bin, args);
  const parsed = parseJson(stdout) ?? parseJson(stderr);
  if (!parsed) {
    const detail = (stderr || stdout || err?.message || '').trim();
    throw new InboxError(ErrorCode.LARK_ERROR, `lark-cli ${args.join(' ')} 失败：${detail}`);
  }
  return parsed;
}

/**
 * 从 `lark-cli auth status` 的输出里取当前登录用户的 open_id；用户身份不可用时抛 auth_required。
 * 输出结构：{identity, identities: {user: {available, status, openId, hint}, bot: {...}}}
 */
export function userOpenIdFromStatus(status) {
  const user = status?.identities?.user;
  if (!user?.available || !user.openId) {
    const hint = user?.hint ? `（${user.hint}）` : '';
    throw new InboxError(ErrorCode.AUTH_REQUIRED, `lark-cli 没有可用的用户身份${hint}，请先执行 lark-cli auth login`);
  }
  return user.openId;
}
