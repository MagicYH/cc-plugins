// 把 hook 输入转成一条事件记录。
import crypto from 'node:crypto';
import { classifyTool, classifyExpansion } from './classify.js';

export function buildHookEvent(mode, input, now = Date.now()) {
  if (mode === 'expansion') {
    const c = classifyExpansion(input);
    if (!c) return null;
    const id = 'exp:' + crypto.createHash('sha1')
      .update(`${input.session_id || ''}|${now}|${c.name}`).digest('hex').slice(0, 20);
    return { id, ts: now, session_id: input.session_id, cwd: input.cwd, ...c, failed: 0, source: 'hook' };
  }
  const c = classifyTool(input.tool_name, input.tool_input);
  const id = input.tool_use_id || 'tool:' + crypto.createHash('sha1')
    .update(`${input.session_id || ''}|${now}|${input.tool_name}`).digest('hex').slice(0, 20);
  return {
    id, ts: now, session_id: input.session_id, cwd: input.cwd, ...c,
    failed: mode === 'tool-failure' ? 1 : 0, source: 'hook',
  };
}
