import { parseArgs } from './args.js';
import { InboxError, ErrorCode } from './errors.js';
import { createLarkRunner, runRaw, larkBin } from './lark.js';
import { configPath, requireConfig, loadTemplate, mergeSettings, TABLE_KEYS } from './config.js';
import { createTable } from './table.js';

const COMMANDS = ['init', 'inspect', 'scan', 'messages', 'profile', 'digest', 'todo', 'commit', 'log', 'members', 'push', 'ignore'];

const USAGE = `feishu-inbox <命令> [参数]   （飞书调用以用户身份执行：lark-cli --as user；只有 push 以机器人身份发消息）

命令：
  init [--bind <链接或token>] [--name <名称>] [--mapping <JSON|@文件>]
                                                            复用或按模板新建多维表格（默认名「群消息助理」），写入配置；
                                                            顺序：--bind → 本地配置 → FEISHU_INBOX_BASE → 按名称查找 → 新建
  inspect <链接或token> [--mapping <JSON|@文件>]            只读：列出历史表格的表和字段及与模板的匹配，供拟映射
  scan [--max-chats N] [--miss-limit K] [--lookback-days D] [--exclude-muted] [--include-external]
                                                            按活跃时间倒序找出有新消息的群（默认跳过外部群）
  messages <chat_id> [--since-ms MS] [--limit N] [--out 文件]  读水位线之后的消息（时间正序、已压缩）
  profile get <chat_id>                                     读群组档案（旧画像）
  profile save <chat_id> --json <JSON>                      按 chat_id 写入/更新群组档案
  digest add <chat_id> --json <JSON>                        写一行群摘要
  todo add --chat-id --message-id --title [--detail] [--due] [--evidence] [--proposer] [--confidence]
           [--executor 人|Bot] [--executor-reason 理由]
  todo add --json <数组|@文件>                               创建待办（按 todo_id 去重）
  todo list --pushable [--chat-id <chat_id>]                列出待推进的待办（执行方 Bot、待处理、没推进过）
  members <chat_id>                                         列群成员，判断是否 Bot 群（只有我一个人、其余是 Bot），回写群组档案
  push --chat <chat_id> --todo-id <id> --bot <app_id|open_id> --text <正文> [--send]
                                                            以机器人身份在 Bot 群 @ 一个 Bot 推进待办；默认只预演，
                                                            --send 才发送。防打扰、防循环规则在命令内强制
  ignore add <chat_id>... | ignore remove <chat_id>... | ignore list
                                                            群黑名单：拉黑的群不扫描、不读消息、不提取待办、不推进
                                                            （即群组档案「是否关注」不勾选；没有档案行的群会新建一行）
  commit <chat_id> --watermark-ms MS                        推进水位线（只能往后）
  log --json <JSON>                                         写一行运行日志

环境变量：FEISHU_INBOX_CONFIG（配置路径，默认 ~/.config/feishu-inbox/config.json）、
          FEISHU_INBOX_BASE（多维表格链接或 token，本地没有配置时 init 绑定它）、
          FEISHU_INBOX_LARK_BIN（lark-cli 路径）`;

function print(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

/**
 * 组装命令上下文。init 和 inspect 不要求已有配置，其余命令要求配置完整。
 * @returns {object}
 */
export function buildContext(command, env, { run, now, botRun, whoami } = {}) {
  const path = configPath(env);
  const template = loadTemplate();
  const lark = run ?? createLarkRunner(larkBin(env));
  const ctx = {
    run: lark,
    configPath: path,
    env,
    template,
    now: now ?? (() => Date.now()),
    authStatus: () => runRaw(['auth', 'status'], larkBin(env)),
    botRun: botRun ?? createLarkRunner(larkBin(env), 'bot'),
    whoami: whoami ?? (() => runRaw(['whoami', '--as', 'bot'], larkBin(env))),
  };
  if (command === 'init' || command === 'inspect') return ctx;
  const config = requireConfig(path, template);
  ctx.config = config;
  ctx.settings = mergeSettings(config.settings);
  ctx.tables = Object.fromEntries(TABLE_KEYS.map((k) => [k, createTable(lark, config.base_token, config.tables[k])]));
  return ctx;
}

/**
 * @param {string[]} argv 不含 node 和脚本路径
 * @returns {Promise<number>} 退出码
 */
export async function main(argv, env = process.env, deps = {}) {
  try {
    const [command, ...rest] = argv;
    if (!command || command === 'help' || command === '--help') {
      process.stdout.write(USAGE + '\n');
      return 0;
    }
    if (!COMMANDS.includes(command)) {
      throw new InboxError(ErrorCode.INVALID_ARGS, `未知命令 ${command}，可用命令：${COMMANDS.join(', ')}`);
    }
    const { positionals, flags } = parseArgs(rest);
    const ctx = buildContext(command, env, deps);
    if (deps.authStatus) ctx.authStatus = deps.authStatus;
    const mod = await import(`./commands/${command}.js`);
    print({ ok: true, data: await mod.run(ctx, positionals, flags) });
    return 0;
  } catch (e) {
    const known = e instanceof InboxError;
    print({ ok: false, error: { code: known ? e.code : ErrorCode.INTERNAL, message: e.message } });
    return 1;
  }
}
