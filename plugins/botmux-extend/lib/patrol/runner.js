// 巡检固定以助理 bot 的身份调用 lark-cli。见设计第 4.1 节。
//
// 实测（lark-cli 1.0.100）：
// - api / base / im 命令输出 {ok, identity, data}，可直接用 lib/lark.js 的 runner。
// - `whoami` 没有 ok/data 包装，app_id 在顶层 appId；`profile list` 输出数组。这两个单独解析 stdout。
// - 环境里同时有 LARKSUITE_CLI_APP_ID 和密钥时 --profile 会被静默忽略，所以每次都用 whoami 核对。

import { execFile } from 'node:child_process';
import { createLarkRunner } from '../lark.js';
import { MuxError } from '../errors.js';
import { PatrolErrorCode } from './errors.js';

/** 是否经过 botmux 托管的 lark-cli 入口（已绑定当前会话的 bot，不能再加 --profile）。 */
export function isManagedBinding(env = process.env) {
  return Boolean(env.BOTMUX_LARK_TOOL_BINDING) && !env.MUXBOARD_LARK_BIN;
}

export function larkBin(env = process.env) {
  return env.MUXBOARD_LARK_BIN || 'lark-cli';
}

/** botmux 托管入口里不加 --profile；其余情况固定用助理 bot 的 profile（profile 名约定等于 app_id）。 */
export function patrolProfile(env, assistantAppId) {
  return isManagedBinding(env) ? undefined : assistantAppId || undefined;
}

export function createPatrolRunner(env, assistantAppId) {
  return createLarkRunner(larkBin(env), patrolProfile(env, assistantAppId));
}

/** 执行一条输出不带 ok/data 包装的命令，返回解析后的 JSON。 */
function execRaw(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      let parsed;
      try {
        parsed = JSON.parse(stdout || stderr);
      } catch {
        reject(new MuxError(PatrolErrorCode.LARK_ERROR, `lark-cli ${args.join(' ')} 失败：${(stderr || stdout || err?.message || '').trim()}`));
        return;
      }
      if (parsed?.ok === false) {
        reject(new MuxError(PatrolErrorCode.LARK_ERROR, JSON.stringify(parsed.error ?? parsed)));
        return;
      }
      resolve(parsed);
    });
  });
}

/** 当前 lark-cli 实际生效的 bot app_id。 */
export async function whoami(env, assistantAppId) {
  const profile = patrolProfile(env, assistantAppId);
  const out = await execRaw(larkBin(env), ['whoami', '--as', 'bot', ...(profile ? ['--profile', profile] : [])]);
  return out.appId ?? out.data?.appId ?? null;
}

/** 本机 lark-cli 的 profile 列表（只读）。托管入口可能隐藏 profile 命令，失败时返回 null。 */
export async function listProfiles(env) {
  try {
    const out = await execRaw(larkBin(env), ['profile', 'list']);
    const list = Array.isArray(out) ? out : out.data;
    return Array.isArray(list) ? list.map((p) => ({ name: p.name ?? null, app_id: p.appId ?? null })) : null;
  } catch {
    return null;
  }
}
