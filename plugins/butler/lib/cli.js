import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './args.js';
import { ButlerError, ErrorCode } from './errors.js';
import { createLark } from './lark.js';
import { createBotmux } from './botmux.js';
import { butlerHome, requireConfig, loadTemplate, mergeSettings } from './config.js';
import { createState } from './state.js';
import { createTables } from './table.js';
import { withLock } from './lock.js';

const COMMANDS = ['init', 'chat', 'scan', 'threads', 'messages', 'commit', 'log', 'todo', 'mine', 'shadow', 'dispatch', 'reconcile', 'report'];
/** 没有配置也能运行的命令：ctx.config 可能为 null。其余命令没有配置时直接报 not_initialized。 */
const CONFIG_OPTIONAL = ['init', 'report'];

const USAGE = `butler <命令> [参数]   输出 JSON：成功 {"ok": true, "data": …}，失败 {"ok": false, "error": …} 且退出码为 1

命令：
  init [--app-id <App ID>] [--create | --bind <表格链接>] [--backstage]   建表或绑定、准备后台群；不带参数只自检
  init --tidy                                                             删掉旧版本留下的多余列，整理显示的列
  chat set <群ID> --ignore true|false                                     忽略或恢复一个群
  chat type                                                               当前办事群是哪一种
  scan                                                                    列出有新消息的群
  threads --out <目录> | --done <文件>                                    读未结束待办所在话题的新回复；处理完后标记看过
  messages <群ID> --out <文件> [--around <消息ID>]                        读消息
  commit <群ID> --read <文件> [--summary @<文件>]                         写摘要和水位线
  log --json @<文件>                                                      写运行日志
  todo add | list | show | update                                         管家待办
  mine add | list | update | reopen                                       我的待办
  shadow list | update                                                    影子群
  dispatch <编号> [--to <影子群ID> | --new <群名> --purpose <用途> | --here]  派活、改派、就地开工
  reconcile                                                               修复两张待办表不一致
  report list | done | push <编号>                                        要告诉我的事；push 直接发到单聊

环境变量：BUTLER_HOME（本机目录，默认 ~/.config/butler）、BUTLER_LARK_BIN（lark-cli 路径）`;

/**
 * 命令上下文。每个命令模块导出 `async run(ctx, positionals, flags)`，返回值就是 data，失败抛 ButlerError。
 * @typedef {Object} Context
 * @property {object} env 环境变量
 * @property {() => number} now 当前毫秒时间，测试可替换
 * @property {string} home 本机目录
 * @property {object} template config/tables.json 的内容
 * @property {string|null} chatId 当前会话所在的群（BOTMUX_CHAT_ID），不在 botmux 里时为 null
 * @property {import('./config.js').ButlerConfig|null} config
 * @property {typeof import('./config.js').DEFAULT_SETTINGS|null} settings 已补默认值；config 为 null 时也为 null
 * @property {import('./lark.js').Lark|null} lark config 为 null 时也为 null
 * @property {(appId: string) => import('./lark.js').Lark} createLark
 * @property {ReturnType<typeof createTables>|null} tables 表格仓库，Bot 身份；config 为 null 时也为 null
 * @property {string[]} groupErrors 群组列写不进去的说明，由 tables 追加
 * @property {Map<string, string>} nameCache 本次命令查过的群名，见 chatNames
 * @property {ReturnType<typeof createState>} state
 * @property {ReturnType<typeof createBotmux>} botmux
 * @property {number} [triggerTimeoutMs] 触发接口的超时，测试可调短
 * @property {number} [joinRetryMs] 刚进群触发不到时隔多久再试，测试可调短
 * @property {(name: string, fn: () => any) => Promise<any>} withLock 持有 <本机目录>/<name>.lock 执行 fn，可重入
 * @property {(fn: () => any) => Promise<any>} withWriteLock 等于 withLock('write', fn)
 */

/**
 * @param {string} command
 * @param {object} env
 * @param {{now?: Function, lark?: object, tables?: object, botmux?: Function}} [deps] 测试注入
 * @returns {Context}
 */
export function buildContext(command, env, deps = {}) {
  const home = butlerHome(env);
  const template = loadTemplate();
  const lock = (name, fn) => withLock(join(home, `${name}.lock`), fn);
  const withWriteLock = (fn) => lock('write', fn);
  const ctx = {
    env,
    now: deps.now ?? (() => Date.now()),
    home,
    template,
    chatId: env.BOTMUX_CHAT_ID || null,
    config: null,
    settings: null,
    lark: null,
    createLark: (appId) => deps.lark ?? createLark({ appId, env }),
    tables: null,
    state: createState(home, withWriteLock),
    botmux: deps.botmux ?? createBotmux(env),
    groupErrors: [],
    nameCache: new Map(),
    withLock: lock,
    withWriteLock,
    triggerTimeoutMs: deps.triggerTimeoutMs,
    joinRetryMs: deps.joinRetryMs,
  };
  try {
    ctx.config = requireConfig(home, template);
  } catch (e) {
    if (e.code === ErrorCode.NOT_INITIALIZED && CONFIG_OPTIONAL.includes(command)) return ctx;
    throw e;
  }
  ctx.settings = mergeSettings(ctx.config.settings);
  ctx.lark = ctx.createLark(ctx.config.app_id);
  ctx.tables = deps.tables ?? createTables(ctx.lark.bot, ctx.config, template, withWriteLock, {
    groupRun: ctx.lark.user,
    onGroupError: (message) => ctx.groupErrors.push(message),
  });
  return ctx;
}

function print(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

/**
 * @param {string[]} argv 不含 node 和脚本路径
 * @returns {Promise<number>} 退出码
 */
export async function main(argv, env = process.env, deps = {}) {
  try {
    const [command, ...rest] = argv;
    if (!command || command === 'help' || command === '--help') {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (!COMMANDS.includes(command)) {
      throw new ButlerError(ErrorCode.INVALID_ARGS, `未知命令 ${command}，可用命令：${COMMANDS.join(', ')}`);
    }
    const { positionals, flags } = parseArgs(rest);
    if (flags.help) {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    const module = new URL(`./commands/${command}.js`, import.meta.url);
    if (!existsSync(fileURLToPath(module))) {
      throw new ButlerError(ErrorCode.INVALID_ARGS, `命令 ${command} 还没有实现`);
    }
    const { run } = await import(module);
    print({ ok: true, data: await run(buildContext(command, env, deps), positionals, flags) });
    return 0;
  } catch (e) {
    const code = e instanceof ButlerError ? e.code : ErrorCode.INTERNAL;
    print({ ok: false, error: { code, message: e.message } });
    return 1;
  }
}
