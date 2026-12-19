// `muxboard patrol <子命令>` 的分发与运行时依赖组装。见 docs/botmux-extend/patrol-design.md。

import { MuxError } from '../errors.js';
import { createChat } from '../chat.js';
import { PatrolErrorCode } from './errors.js';
import { parsePatrolArgs } from './args.js';
import { patrolConfigPath, readPatrolConfig, writePatrolConfig, loadPatrolTemplate, mergeSettings, checkPatrolConfig } from './config.js';
import { createPatrolRunner, isManagedBinding, whoami, listProfiles } from './runner.js';
import { createPatrolTable } from './table.js';
import { createIm } from './im.js';

export const PATROL_COMMANDS = ['init', 'add', 'show', 'begin', 'messages', 'update', 'push', 'escalate', 'report'];

export const PATROL_USAGE = `muxboard patrol <子命令> [参数]

子命令：
  init [--assistant <app_id>] [--bind <表格链接或 token> --table <table_id>]   首次引导，可重复执行
  add <chat_id> [--title <标题>]                                     登记一个群
  show [--attention]                                                 列出各群的精简信息
  begin                                                              核对身份，选出本轮要处理的群
  messages <chat_id> [--after <毫秒>] [--page-token <T>]             读一批压缩后的消息
  update <chat_id> [--title] [--goal] [--progress] [--attention] [--reason <原因>] [--cursor <毫秒>]   写表
  push <chat_id> --bot <app_id> --text <正文>                        检查规则后 @ 目标 bot 推进
  escalate <chat_id> --kind <decision|ask_goal|no_response> [--key <事项标识>] --text <正文>   群里 @ owner 提醒
  report --text <内容>                                               单聊给 owner 发汇总`;

/**
 * 组装运行时依赖。测试直接构造同形状的对象传给命令。
 * @typedef {Object} PatrolCtx
 * @property {import('./config.js').PatrolConfig|null} config
 * @property {import('./config.js').PatrolSettings} settings
 * @property {object} template
 * @property {import('../lark.js').LarkRunner} run
 * @property {ReturnType<typeof createPatrolTable>|null} table
 * @property {import('../chat.js').Chat} chat
 * @property {ReturnType<typeof createIm>} im
 * @property {(assistantAppId: string) => Promise<string|null>} whoami
 * @property {() => Promise<{name: string|null, app_id: string|null}[]|null>} listProfiles
 * @property {(config: object) => void} writeConfig
 * @property {{appId?: string, chatId?: string, chatType?: string, ownerOpenId?: string, managed: boolean}} env
 * @property {() => Date} now
 */

/**
 * @param {string[]} argv patrol 之后的参数
 * @returns {Promise<object>} 命令结果，由 lib/cli.js 包成 {ok:true,data}
 */
export async function runPatrol(argv, env = process.env) {
  const { command, positionals, flags } = parsePatrolArgs(argv);
  if (!command || command === 'help' || flags.help !== undefined) return { usage: PATROL_USAGE };
  if (!PATROL_COMMANDS.includes(command)) {
    throw new MuxError(PatrolErrorCode.INVALID_ARGS, `未知子命令 ${command}，可用：${PATROL_COMMANDS.join(', ')}`);
  }
  const configPath = patrolConfigPath(env);
  const template = loadPatrolTemplate();
  const config = readPatrolConfig(configPath);
  if (!config && command !== 'init') {
    throw new MuxError(PatrolErrorCode.PATROL_NOT_INITIALIZED, `巡检未初始化（找不到 ${configPath}），请先在助理 bot 的 botmux 会话里执行 muxboard patrol init`);
  }
  if (config && command !== 'init') checkPatrolConfig(config, template, configPath);

  // init 时以 --assistant 为准（与 init.js 一致），其余命令以配置为准
  const assistant = command === 'init'
    ? flags.assistant ?? config?.assistant_app_id ?? env.BOTMUX_LARK_APP_ID
    : config?.assistant_app_id ?? env.BOTMUX_LARK_APP_ID;
  const run = createPatrolRunner(env, assistant);
  /** @type {PatrolCtx} */
  const ctx = {
    config,
    settings: mergeSettings(config?.settings),
    template,
    run,
    table: config ? createPatrolTable(run, config) : null,
    chat: createChat(run),
    im: createIm(run),
    whoami: (appId) => whoami(env, appId),
    listProfiles: () => listProfiles(env),
    writeConfig: (c) => writePatrolConfig(configPath, c),
    configPath,
    env: {
      appId: env.BOTMUX_LARK_APP_ID,
      chatId: env.BOTMUX_CHAT_ID,
      chatType: env.BOTMUX_CHAT_TYPE,
      ownerOpenId: env.BOTMUX_OWNER_OPEN_ID,
      managed: isManagedBinding(env),
    },
    now: () => new Date(),
  };
  const mod = await import(`../commands/patrol/${command}.js`);
  return mod.run({ positionals, flags }, ctx);
}
