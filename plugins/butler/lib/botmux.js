// 调用 botmux 建群。
//
// `botmux create-group --bot <App ID> --name <群名> --json-status` 的输出（按 v3.88.0 源码 src/cli.ts 核实）：
// - 飞书建群成功后立刻往 stdout 写一行群 ID，之后才做邀请、转让群主；最后追加一行 JSON 状态。
// - 只要 stdout 里有群 ID，群就已经建好，即使退出码非零或超时，绝不能重建。
// - 建群请求本身失败时，stderr 是「建群失败: <原因>」；在那之前的失败（参数、配置）没有这一行。

import { execFile } from 'node:child_process';
import { ButlerError, ErrorCode } from './errors.js';

const TIMEOUT_MS = 120_000;

/** @typedef {{stdout: string, stderr: string, exitCode: number|null, notFound: boolean}} BotmuxResult exitCode 为 null 表示超时或被杀 */

/** @returns {(args: string[]) => Promise<BotmuxResult>} */
export function createBotmux(env = process.env) {
  return (args) => new Promise((resolve) => {
    execFile('botmux', args, { env, timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const exitCode = !err ? 0 : typeof err.code === 'number' ? err.code : null;
      resolve({ stdout: stdout ?? '', stderr: stderr ?? '', exitCode, notFound: err?.code === 'ENOENT' });
    });
  });
}

/**
 * 建一个只有我和管家的群，返回群 ID。
 * 明确没建成抛 lark_error；不能确定时抛 shadow_unknown，调用方必须先按群名查找，不能直接重建。
 * @param {(args: string[]) => Promise<BotmuxResult>} botmux
 */
export async function createGroup(botmux, { appId, name }) {
  const r = await botmux(['create-group', '--bot', appId, '--name', name, '--json-status']);
  const chatId = /^\s*(oc_\w+)\s*$/m.exec(r.stdout)?.[1] ?? /"chatId"\s*:\s*"(oc_\w+)"/.exec(r.stdout)?.[1];
  if (chatId) return chatId;
  if (r.notFound) throw new ButlerError(ErrorCode.LARK_ERROR, '找不到 botmux 命令，没有建群');
  const detail = r.stderr.trim() || r.stdout.trim() || `退出码 ${r.exitCode}`;
  const reason = /建群失败[:：]\s*(.*)/.exec(r.stderr)?.[1];
  // 请求发出后，只有飞书明确拒绝（4xx 或带业务错误码）才算没建成；网络中断、5xx 都可能已经建好
  const rejected = reason !== undefined && /status code 4\d\d|\bcode["']?\s*[:=]\s*\d+/i.test(reason);
  if (r.exitCode && (reason === undefined || rejected)) {
    throw new ButlerError(ErrorCode.LARK_ERROR, `建群「${name}」失败：${detail}`);
  }
  throw new ButlerError(ErrorCode.SHADOW_UNKNOWN, `不能确定群「${name}」是否已经建成：${detail}。下次执行会先按群名查找，不要手工重建`);
}
