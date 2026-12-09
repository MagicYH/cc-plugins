import { parseArgs } from './args.js';
import { OntologyError, ErrorCode } from './errors.js';
import { createLarkRunner, larkBin } from './lark.js';
import { configPath, schemaPath, readConfig, requireConfig, loadSystemTemplate, loadSchema } from './config.js';
import { createStore } from './objects.js';

const COMMANDS = ['init', 'provision', 'schema', 'get', 'search', 'traverse', 'resolve', 'ingest', 'review', 'accept', 'reject', 'merge', 'proposals', 'check', 'confirm', 'unlink', 'log-question', 'gaps'];

const USAGE = `ontology <命令> [参数]   （飞书调用以用户身份执行：lark-cli --as user）

命令：
  init [--bind <链接或token>] [--name <名称>]   没有 schema 时复制示例到 ~/.config/ontology/ontology.json；
                                              新建（或用 --bind 绑定、或复用本地配置里的）多维表格，按 schema 建表，写配置
  provision                                   schema 改过后补建表和字段（只增不删；同名不同类型报错）
  schema                                      输出当前 schema 和每个类型上可走的关系（步）
  schema adopt <提案record_id>... [--dry-run]    采纳 schema 提案：合进 ontology.json（先备份）并补建表和字段，
                                              提案改为已采纳；失败时回滚 ontology.json。--dry-run 只返回改动和建表计划
  schema reject <提案record_id>...               拒绝 schema 提案，不动 schema
  get <oid> [--provenance]                    读一个对象：属性、各关系两端的 oid 和名称；已合并的跟随到保留对象。
                                              对象和每条关系带 verified_at，过期或未核实的加 stale
  get --key <类型>:<标识> [--provenance]       按唯一标识读，例如 get --key Resource:mysql:payment_db
  search --type <类型> [--q <关键词>] [--where <属性key=值,...>] [--limit 20]
                                              按名称和别名搜索（服务端子串粗筛 + 本地打分），--where 精确筛选属性
  traverse <oid> --path <步.步...> [--limit 50] 沿关系逐跳走，正反两个方向的名字都能用，例如 usedBy.calledBy
  resolve --json '[{"type","name","aliases","properties"}]'
                                              先按唯一标识精确查找（命中只返回它，match_by: key）；否则返回
                                              同类型里最多 5 个相似对象和匹配分（也可用 --file）
  ingest --file <提取结果.json> [--dry-run]     校验、按唯一标识对齐（人名经飞书用户搜索换成 open_id）、查重、
                                              按置信度分流后写入；已存在的事实记「再确认」；ops（unlink / replace /
                                              set_status）一律进变更候选；--dry-run 只返回计划
  review [--run <run_id>]                       列出待确认的候选
  accept <候选record_id>... [--as <oid>] [--open-id <ou_...>]
                                              采纳候选（置信度记 1；变更候选在此时执行）；--as 把对象候选并入已有对象；
                                              --open-id 给「人员未消歧」的候选指定是谁
  reject <候选record_id>...                      拒绝候选
  merge <oid> --into <oid>                      软合并：引用改指向保留对象，别名和空属性并入，不删记录
  proposals                                     列出待处理的 schema 提案
  check [--stale] [--type <类型>] [--link <关系>] [--limit 100]
                                              列出过期和未核实的对象与关系，以及重复的唯一标识
  check --rebuild-verified                      从溯源表重建每个对象的「关系核实」缓存
  check --backfill-keys [--type <类型>] [--dry-run]
                                              给「唯一标识」为空的有效对象按 key 规则补标识；标识重复的不写，记疑似重复候选
  confirm --json '[{"oid":...}, {"link":...,"from":...,"to":...}]'
                                              用户确认事实仍然成立：刷新核实时间，记「人工确认」溯源
  unlink --json '[{"link":...,"from":...,"to":...}]'
                                              用户明确要求解除的关系：直接解除，记「解除关系」溯源
  log-question --json '{"question","path","result","gap","objects"}'
                                              记一条问题记录（result：已回答 / 部分回答 / 无法回答；没答全时 gap 必填：
                                              缺类型 {hint} / 缺关系 {from,to,hint} / 缺数据 {oid,field}）；只写一行，不读表
  gaps [--since 30d] [--min 1]                  汇总待处理的缺口：按分组归并，出现次数多的在前，每组附几条原问题
  gaps propose --json '[{"group","kind","title","definition","reason"}]'
                                              把缺类型或缺关系的组转成 schema 提案（出现次数加上组里的问题数），
                                              这些问题记录改为已转提案
  gaps resolve <记录record_id>... --status 已补充|已忽略
                                              缺数据补上后标记已补充，用户说不需要的标记已忽略

环境变量：ONTOLOGY_SCHEMA（schema 路径，默认 ~/.config/ontology/ontology.json）、
          ONTOLOGY_CONFIG（配置路径，默认 ~/.config/ontology/config.json）、ONTOLOGY_LARK_BIN（lark-cli 路径）`;

function print(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

/**
 * 组装命令上下文。init 自己处理 schema 和配置；schema（不带子命令）只要 schema；provision 只要配置里的 base_token；
 * 其余命令（含 schema adopt / reject）要求配置完整。
 */
export function buildContext(command, env, { run, sub, now } = {}) {
  const system = loadSystemTemplate();
  const ctx = {
    run: run ?? createLarkRunner(larkBin(env)),
    now: now ?? Date.now,
    env,
    system,
    configPath: configPath(env),
    schemaPath: schemaPath(env),
  };
  if (command === 'init') return ctx;
  Object.assign(ctx, loadSchema(ctx.schemaPath, system));
  if (command === 'schema' && !sub) return ctx;
  if (command === 'provision') {
    ctx.config = readConfig(ctx.configPath);
    if (!ctx.config?.base_token) throw new OntologyError(ErrorCode.NOT_INITIALIZED, `找不到配置 ${ctx.configPath}，请先执行 ontology init`);
    return ctx;
  }
  ctx.config = requireConfig(ctx.configPath, ctx.templates);
  ctx.store = createStore(ctx);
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
      throw new OntologyError(ErrorCode.INVALID_ARGS, `未知命令 ${command}，可用命令：${COMMANDS.join(', ')}`);
    }
    const { positionals, flags } = parseArgs(rest);
    const ctx = buildContext(command, env, { ...deps, sub: command === 'schema' ? positionals[0] : undefined });
    const mod = await import(`./commands/${command}.js`);
    print({ ok: true, data: await mod.run(ctx, positionals, flags) });
    return 0;
  } catch (e) {
    const known = e instanceof OntologyError;
    print({ ok: false, error: { code: known ? e.code : ErrorCode.INTERNAL, message: e.message } });
    return 1;
  }
}
