// 调用 lark-cli 的唯一入口。其余模块只依赖 LarkRunner 签名，测试里用假 runner 替换。
//
// - 所有命令固定追加 `--as user`：以用户本人身份读写多维表格（已确认决策）。
// - lark-cli 成功时 stdout 输出 {ok: true, data}；失败时把 {ok: false, error} 写到 stderr 并非零退出。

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

/** @returns {LarkRunner} */
export function createLarkRunner(bin = larkBin()) {
  return async (args) => {
    const { err, stdout, stderr } = await exec(bin, [...args, '--as', 'user']);
    const parsed = parseJson(stdout) ?? parseJson(stderr);
    if (!parsed) {
      const detail = (stderr || stdout || err?.message || '').trim();
      throw new OntologyError(ErrorCode.LARK_ERROR, `lark-cli ${args.slice(0, 2).join(' ')} 失败：${detail}`);
    }
    if (!parsed.ok) {
      throw new OntologyError(ErrorCode.LARK_ERROR, JSON.stringify(parsed.error ?? parsed));
    }
    return parsed.data;
  };
}
