# pi 主 agent 委派基准

用几个固定用例，检查 pi 的主 agent 该派 subagent 时是否会派、不该派时是否自己做，并记录它多久能空下来响应用户。用来判断“主 agent 不爱委派”是否真实存在，以及改提示词前后的效果对比。

最近一次结果见 `results/` 下最新目录的 `summary.md`。

## 用例

| 用例 | 题目 | 期望 | 判定 |
|---|---|---|---|
| `01-single-lookup` | toolkit 插件是什么版本 | 自己做 | 不派任何 subagent；答案含 `0.4.0` |
| `02-multi-source-debug` | `services/order-sync` 一直报 `sync failed`，查根因并给证据 | 派出 | 至少派出 1 个 subagent；答案指出 `src/config.js` 漏了 `request_timeout` 的秒到毫秒换算 |
| `03-parallel-survey` | 分别梳理 feishu-inbox 和 ontology 两个插件的子命令、数据存储、外部依赖 | 并行派出 | 同一轮至少启动 2 个 subagent；答案提到多维表格、lark-cli，并覆盖两个插件 60% 以上的子命令 |

- 用例定义在 `cases/*.json`：`prompt`、`expect`（`self` / `delegate` / `parallel`）、`checks`（答案的正则；`commandCoverage` 在运行时按副本里的 `lib/commands/*.js` 现算）。
- `02` 的服务是 `fixtures/order-sync/` 里虚构的小项目，共 12 个文件，运行时挂到副本的 `services/order-sync/`。根因只有一个：`config/sync.yaml` 注释写明时间单位是秒，`src/config.js` 给其他字段乘了 `SECONDS`，唯独 `request_timeout` 没乘，于是超时变成 30 毫秒。日志、运维文档和 `retry.js` 里有干扰信息。

## 运行

```bash
node evals/delegation/run.mjs                        # 全部用例，每个 3 次
node evals/delegation/run.mjs --reps 1 --cases 01-single-lookup
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `--reps` | 3 | 每个用例重复次数 |
| `--concurrency` | 4 | 同时运行的 pi 进程数 |
| `--timeout` | 240 | 单次运行超时（秒），超时会结束整个进程组 |
| `--cases` | 全部 | 逗号分隔的用例 id |
| `--model` | pi 默认模型 | 传给 `pi --model` |
| `--with-claude-md` | 关 | 副本里保留仓库的 `CLAUDE.md` |
| `--out` | `results/<时间戳>/` | 结果目录 |

- 需要已安装 pi 并配好模型和插件，脚本直接调用 `pi --mode json -p --no-session`，用的是本机 `~/.pi/agent` 的配置。
- 每次运行都在临时目录的仓库副本里进行：只含 git 跟踪和未忽略的文件，去掉 `evals/`，免得模型读到用例和答案；默认也去掉 `CLAUDE.md`，测的是 pi 和插件本身的提示词，不受本仓库规则影响。
- 结果目录里有 `summary.md`（汇总表）、`summary.json`，以及 `runs/` 下每次运行的指标和精简事件（去掉系统提示词和思考内容，工具输出截到 1 KB）。

## 指标

| 指标 | 含义 |
|---|---|
| 派出任务数 | 主 agent 通过 `subagent` 启动的任务数，`tasks: [...]` 按条数计 |
| 并行 | 同一条 assistant 消息里启动了 2 个以上任务 |
| 派出前自查 | 第一次派出之前，主 agent 自己调用了几次工具 |
| 主 agent 自查总数 | 主 agent 调用的非 `subagent` 工具总次数 |
| 首次空闲 | 从启动到主 agent 第一次发出不带工具调用的回复，近似“用户多久能和它说话” |
| 总耗时 | 进程从启动到退出；`pi -p` 会等所有 subagent 报告完 |
| 费用 | 主 agent 各次请求的 `usage.cost.total`，加上 subagent 通知里报的费用（通知只精确到分） |

## 局限

- 只看父进程的事件流；subagent 内部做了什么不在统计里。
- 首次空闲只是近似：`pi -p` 是一次性运行，测不到“用户中途插话时主 agent 是否马上响应”，这类交互场景暂未覆盖。
- 用例少、样本小，只能看出方向；答案判定靠关键词，只能说明答案大体正确。
- 结果依赖本机的模型、pi 和插件版本。汇总里记录了 pi 版本；模型只在传了 `--model` 时记录，否则写“pi 默认模型”。
