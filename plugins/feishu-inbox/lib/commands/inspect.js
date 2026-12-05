// inspect <多维表格链接或 token> [--mapping <JSON|@文件>]：只读。列出所有表和字段，并给出与模板的匹配结果，
// 供 agent 为历史表格拟映射，再交给 init --bind --mapping。

import { parseBaseToken, inspectBase, validateMapping } from '../provision.js';
import { jsonFlag, requirePositional } from '../args.js';

export async function run(ctx, positionals, flags) {
  const baseToken = parseBaseToken(requirePositional(positionals, 0, '多维表格链接或 token'));
  const mapping = validateMapping(flags.mapping !== undefined ? jsonFlag(flags, 'mapping') : undefined, ctx.template);
  return inspectBase(ctx.run, baseToken, ctx.template, mapping);
}
