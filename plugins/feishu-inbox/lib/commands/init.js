// init [--bind <多维表格链接或 token>] [--name <名称>]：新建（或绑定）多维表格「群消息助理」，确保 4 张表齐全，写入配置。
// 已有配置时复用其中的 base，只补缺的表和字段。

import { provision } from '../provision.js';
import { readConfig, writeConfig } from '../config.js';
import { userOpenIdFromStatus } from '../lark.js';

export async function run(ctx, positionals, flags) {
  const openId = userOpenIdFromStatus(await ctx.authStatus());
  const existing = readConfig(ctx.configPath);
  const bindTo = flags.bind ?? existing?.base_token;
  const created = await provision(ctx.run, ctx.template, { bindTo, name: flags.name });
  const config = { ...created, url: created.url ?? existing?.url ?? null, open_id: openId, settings: existing?.settings ?? {} };
  writeConfig(ctx.configPath, config);
  return {
    action: bindTo ? 'bound' : 'created',
    base_token: config.base_token,
    url: config.url,
    open_id: openId,
    tables: Object.fromEntries(Object.entries(config.tables).map(([k, t]) => [k, t.table_id])),
    config_path: ctx.configPath,
  };
}
