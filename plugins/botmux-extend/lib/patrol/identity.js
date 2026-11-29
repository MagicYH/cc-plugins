// 身份核对：保证巡检始终以助理 bot 运行。见设计第 4.1 节。

import { MuxError } from '../errors.js';
import { PatrolErrorCode } from './errors.js';

/**
 * 纯函数：判断身份是否一致，返回不一致的说明，一致时返回 null。
 * @param {{assistantAppId: string, sessionAppId?: string, managed: boolean, actualAppId: string|null}} p
 */
export function identityProblem({ assistantAppId, sessionAppId, managed, actualAppId }) {
  if (managed && sessionAppId !== assistantAppId) {
    return `当前 botmux 会话的 bot 是 ${sessionAppId ?? '（未知）'}，不是助理 bot ${assistantAppId}，请到助理 bot 的会话里执行`;
  }
  if (actualAppId !== assistantAppId) {
    return `lark-cli 当前身份是 ${actualAppId ?? '（未知）'}，不是助理 bot ${assistantAppId}`
      + '（检查是否设置了 LARKSUITE_CLI_APP_ID 等环境变量，它们会覆盖 --profile）';
  }
  return null;
}

/** 调 whoami 核对身份，不一致时抛 assistant_mismatch。 */
export async function assertAssistant(ctx, assistantAppId = ctx.config?.assistant_app_id) {
  const actualAppId = await ctx.whoami(assistantAppId);
  const problem = identityProblem({ assistantAppId, sessionAppId: ctx.env.appId, managed: ctx.env.managed, actualAppId });
  if (problem) throw new MuxError(PatrolErrorCode.ASSISTANT_MISMATCH, problem);
}
