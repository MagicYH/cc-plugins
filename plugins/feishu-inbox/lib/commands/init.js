// init [--bind <多维表格链接或 token>] [--name <名称>] [--mapping <JSON|@文件>]：
// 找到（或按模板新建）多维表格，确保 4 张表和字段齐全，写入配置。已有可用表格时绝不重复新建。
//
// 解析顺序（输出 action 标明走了哪条）：
//   --bind → bound；本地配置 → reused；环境变量 FEISHU_INBOX_BASE → env；
//   按名称找到唯一同名表格 → discovered；都没有 → created。
// 本地配置里的表格访问失败时直接报错，不会退回新建。

import { provision, discoverBase, validateMapping } from '../provision.js';
import { readConfig, writeConfig } from '../config.js';
import { jsonFlag } from '../args.js';
import { userOpenIdFromStatus } from '../lark.js';
import { InboxError, ErrorCode } from '../errors.js';

export async function run(ctx, positionals, flags) {
  const openId = userOpenIdFromStatus(await ctx.authStatus());
  const existing = readConfig(ctx.configPath);
  const mapping = validateMapping(flags.mapping !== undefined ? jsonFlag(flags, 'mapping') : existing?.mapping, ctx.template);
  const name = flags.name || ctx.template.base_name;
  const envBase = ctx.env?.FEISHU_INBOX_BASE;

  let action;
  let target = {};
  const notes = [];
  if (flags.bind) {
    action = 'bound';
    target = { bindTo: flags.bind };
  } else if (existing?.base_token) {
    action = 'reused';
    target = { bindTo: existing.base_token, url: existing.url ?? null };
  } else if (envBase) {
    action = 'env';
    target = { bindTo: envBase };
  } else {
    const found = await discoverBase(ctx.run, name);
    if (found.skipped) notes.push(`未按名称查找已有表格（${found.skipped}）；如已有历史表格，请用 --bind 绑定`);
    if (found.candidates.length > 1) {
      throw new InboxError(ErrorCode.AMBIGUOUS,
        `找到 ${found.candidates.length} 个名为「${name}」的多维表格，请让用户选一个后用 --bind 绑定：` +
        found.candidates.map((c) => `${c.url ?? c.base_token}`).join('、'));
    }
    if (found.candidates.length === 1) {
      action = 'discovered';
      target = { bindTo: found.candidates[0].base_token, url: found.candidates[0].url };
    } else {
      action = 'created';
    }
  }

  let created;
  try {
    created = await provision(ctx.run, ctx.template, { ...target, name, mapping });
  } catch (e) {
    if (action === 'reused' && e.code === ErrorCode.LARK_ERROR) {
      throw new InboxError(ErrorCode.CONFIG_INCOMPLETE,
        `配置里的多维表格 ${existing.url ?? existing.base_token} 无法访问：${e.message}。` +
        `确认它还在且你有权限；要换表格用 --bind，或删除配置 ${ctx.configPath} 后重新 init`);
    }
    throw e;
  }
  const config = {
    ...created,
    url: created.url ?? existing?.url ?? null,
    open_id: openId,
    ...(Object.keys(mapping).length ? { mapping } : {}),
    settings: existing?.settings ?? {},
  };
  writeConfig(ctx.configPath, config);
  return {
    action,
    base_token: config.base_token,
    url: config.url,
    open_id: openId,
    tables: Object.fromEntries(Object.entries(config.tables).map(([k, t]) => [k, t.table_id])),
    config_path: ctx.configPath,
    ...(notes.length ? { notes } : {}),
  };
}
