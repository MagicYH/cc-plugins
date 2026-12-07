// 调用 lark-cli 的唯一入口。其余模块只依赖 LarkRunner 签名，测试里用假 runner 替换。
//
// - 所有命令固定追加 `--as user`：以用户本人身份读写多维表格（已确认决策）。
// - lark-cli 成功时 stdout 输出 {ok: true, data}；失败时把 {ok: false, error} 写到 stderr 并非零退出。
// - 网关限流时 lark-cli 报错误码 99991400 或 HTTP 429（P0 实测），按 1s、2s、4s 退避重试 3 次。限流时请求
//   没有被执行，写操作重试也不会重复写入。

import { execFile } from 'node:child_process';
import { OntologyError, ErrorCode } from './errors.js';

/** @typedef {(args: string[]) => Promise<any>} LarkRunner */

export function larkBin(env = process.env) {
  return env.ONTOLOGY_LARK_BIN || 'lark-cli';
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

export const RETRY_DELAYS_MS = Object.freeze([1000, 2000, 4000]);

/** 限流错误：错误码 99991400，或 HTTP 状态 429。 */
export function isRateLimited(detail) {
  return /\b99991400\b/.test(detail) || /(HTTP|status(?:[ _]?code)?)\W{0,3}429\b|"code"\s*:\s*429\b|too many requests/i.test(detail);
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {string} bin
 * @param {{exec?: typeof exec, sleep?: (ms: number) => Promise<void>}} [deps] 测试里替换
 * @returns {LarkRunner}
 */
export function createLarkRunner(bin = larkBin(), { exec: execImpl = exec, sleep = sleepMs } = {}) {
  return async (args) => {
    for (let attempt = 0; ; attempt++) {
      const { err, stdout, stderr } = await execImpl(bin, [...args, '--as', 'user']);
      const parsed = parseJson(stdout) ?? parseJson(stderr);
      if (parsed?.ok) return parsed.data;
      const detail = parsed ? JSON.stringify(parsed.error ?? parsed) : (stderr || stdout || err?.message || '').trim();
      if (attempt < RETRY_DELAYS_MS.length && isRateLimited(detail)) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }
      throw new OntologyError(ErrorCode.LARK_ERROR, parsed ? detail : `lark-cli ${args.slice(0, 2).join(' ')} 失败：${detail}`);
    }
  };
}
