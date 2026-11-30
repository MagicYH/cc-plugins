// muxboard patrol init —— 首次引导，可重复执行。见设计第 4.3 节。

import { MuxError } from '../../errors.js';
import { PatrolErrorCode } from '../../patrol/errors.js';
import { assertAssistant } from '../../patrol/identity.js';
import { DEFAULT_SETTINGS } from '../../patrol/config.js';
import { createPatrolTable } from '../../patrol/table.js';
import { latestMessage } from '../../patrol/messages.js';
import {
  createPatrolBase, bindPatrolTable, verifyPatrolTable, grantOwner, parseBaseToken, isPermissionError,
} from '../../patrol/provision.js';
import { ownerOpenId } from '../../patrol/session.js';

const PERMISSIONS = 'im:chat:read（读取群信息）、im:message.group_msg（读取群内全部消息）、im:message:send_as_bot（以 bot 身份发消息）、多维表格读写、云文档协作者管理';

/** @type {import('../../context.js').CommandRun} */
export async function run({ flags }, ctx) {
  if (!ctx.env.appId) {
    throw new MuxError(PatrolErrorCode.NOT_IN_BOTMUX, '缺少环境变量 BOTMUX_LARK_APP_ID，请在助理 bot 的 botmux 会话里初始化');
  }
  const assistant = flags.assistant ?? ctx.config?.assistant_app_id ?? ctx.env.appId;
  const profiles = await ctx.listProfiles();
  if (assistant !== ctx.env.appId) {
    throw new MuxError(PatrolErrorCode.ASSISTANT_MISMATCH,
      `助理 bot 是 ${assistant}，当前会话的 bot 是 ${ctx.env.appId}，请到助理 bot 的 botmux 会话里执行 muxboard patrol init`);
  }
  await assertAssistant(ctx, assistant);

  const owner = ownerOpenId(ctx);
  let config;
  let status;
  if (ctx.config) {
    await verifyPatrolTable(ctx.run, ctx.config, ctx.template);
    await checkReadPermission(ctx, createPatrolTable(ctx.run, ctx.config));
    config = { ...ctx.config, assistant_app_id: assistant };
    status = 'existing';
  } else {
    let table;
    if (flags.bind !== undefined) {
      if (!flags.table) throw new MuxError(PatrolErrorCode.INVALID_ARGS, '--bind 需要同时给出 --table <table_id>');
      table = await bindPatrolTable(ctx.run, ctx.template, parseBaseToken(flags.bind), flags.table);
      if (owner) await grantOwner(ctx.run, table.base_token, owner);
      status = 'bound';
    } else {
      table = await createPatrolBase(ctx.run, ctx.template, { ownerOpenId: owner ?? undefined });
      status = 'created';
    }
    config = { ...table, assistant_app_id: assistant, settings: { ...DEFAULT_SETTINGS } };
  }
  ctx.writeConfig(config);

  return {
    status,
    url: config.url ?? null,
    assistant_app_id: assistant,
    profiles,
    config_path: ctx.configPath ?? null,
    guide: [
      `表格链接：${config.url ?? '（未取到）'}`,
      '登记群：在表里加一行并选好"工作群"，或者让助理执行 muxboard patrol add <chat_id>；同时把助理拉进那个群',
      '不在表里的群不会被巡检；删掉一行就停止巡检那个群',
      '配置定时：在 botmux 里设定时，向助理和 owner 的单聊发"执行工作群巡检"，建议每 1～2 小时一次',
      `助理需要的权限：${PERMISSIONS}`,
    ],
  };
}

/** 表里已经有群时，读其中一个群的最新一条消息，确认有读消息的权限；还没有群就跳过。 */
async function checkReadPermission(ctx, table) {
  const row = (await table.listRows()).find((r) => r.chat_id);
  if (!row) return;
  try {
    await latestMessage(ctx.run, row.chat_id, ctx.now().getTime() - 7 * 24 * 3600 * 1000);
  } catch (err) {
    if (isPermissionError(err)) {
      throw new MuxError(PatrolErrorCode.PERMISSION_MISSING, `读不了群消息，缺少权限。请在开发者后台为助理 bot 开通：${PERMISSIONS}。原始错误：${err.message}`);
    }
    // 其他错误（如助理不在这个群）不影响初始化，留给 begin 处理
  }
}
