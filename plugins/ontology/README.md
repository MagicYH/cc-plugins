# ontology

把人员、PSM、部署流水线、依赖资源、待办及其关系存进飞书多维表格，Claude 可以按名称检索、沿关系多跳查询，并在对话里出现新事实时自动提取、查重后写入。拿不准的进「候选」等你确认，超出 schema 的进「schema 提案」等你采纳。以**用户本人身份**读写表格。原理和取舍见 [docs/ontology/ontology-design.md](../../docs/ontology/ontology-design.md)。

## 怎么用

装好并初始化后，直接在对话里说：

| 你说 | Claude 做什么 |
| --- | --- |
| 「payment.core.api 依赖哪些资源？」 | 查询：`search` 找到 PSM，`traverse --path dependsOn` |
| 「mysql:payment_db 出问题会影响谁？」 | 影响面分析：`traverse --path usedBy.calledBy`，列出依赖它的 PSM 和上游 |
| 「risk.gateway.api 谁负责？」 | `get` 读对象，看「负责人」 |
| 「记一下：payment.core.api 由张三负责，依赖 redis:pay_session」 | 提取并写入，写完用一句话告诉你记了什么、哪些进了候选 |
| 「payment.core.api 已经不依赖 payment_db 了」「转给李四了」 | 记成待确认的变更（解除关系 / 替换 / 改状态），你确认后才执行 |
| 「哪些信息过期了？」 | 列出过期和未核实的事实，逐批问你是否仍然成立 |
| 「看看有哪些待确认的」 | 逐条列出候选，由你决定采纳、拒绝或合并 |
| 「采纳那条新增属性的提案」 | 先给你看 `--dry-run` 预览，确认后一键采纳 |
| 「ontology 哪些问题答不上来？」 | 汇总查询时答不上来的问题：缺类型或关系的起草 schema 提案，缺数据的在对话里问你补 |

## 安装

```
/plugin marketplace add MagicYH/cc-plugins
/plugin install ontology@cc-plugins
```

要求 Node.js >= 20，无第三方依赖。插件安装后 `bin/ontology` 自动加入 PATH。

## 前置准备：lark-cli 与用户身份登录

1. 安装 lark-cli：

   ```bash
   npm install -g @larksuite/cli
   ```

2. 配置飞书应用（二选一）：

   ```bash
   lark-cli config init --new                                  # 新建应用：打开命令打印的链接，在浏览器里完成
   lark-cli config init --app-id <app_id> --app-secret-stdin   # 已有应用：在本机终端输入 app_secret
   ```

   app_secret 只在本机终端输入，不要贴进对话。

3. 以用户身份登录，授权以下 scope：

   ```bash
   lark-cli auth login --scope "base:app:create base:table:read base:table:create base:table:update base:field:read base:field:create base:field:update base:view:write_only base:record:read base:record:create base:record:update contact:user:search"
   ```

   | 用途 | scope |
   | --- | --- |
   | 建表、补字段（`init` / `provision` / `schema adopt`） | `base:app:create`、`base:table:read`、`base:table:create`、`base:table:update`、`base:field:read`、`base:field:create`、`base:field:update`、`base:view:write_only` |
   | 读写记录 | `base:record:read`、`base:record:create`、`base:record:update` |
   | 人名换 open_id（写入人员时） | `contact:user:search`；缺它时新人员都会进候选（人员未消歧） |

   不需要删除权限：插件从不删记录，合并和拒绝都只改状态。

4. 检查：`lark-cli auth status`，`identities.user.available` 应为 `true`。

## 初始化

| 场景 | 做法 |
| --- | --- |
| 首次使用，用示例 schema | `ontology init`，输出里的 `url` 是表格链接 |
| 首次使用，自定义 schema | 把 `config/ontology.example.json` 复制到 `~/.config/ontology/ontology.json`，修改后再 `ontology init` |
| 已有表格（换机器、多人共用） | `ontology init --bind <表格链接或 token>` |
| 改过 schema、升级插件 | `ontology provision`，只补建缺的表、字段和单选选项，不删 |

`init` 可以重复执行，已有的表和字段不会重建。也可以直接对 Claude 说「初始化 ontology」（`ontology-setup` 技能）。

文件位置：

| 文件 | 默认路径 | 环境变量 |
| --- | --- | --- |
| schema | `~/.config/ontology/ontology.json` | `ONTOLOGY_SCHEMA` |
| 配置（表格 token、表和字段 ID、阈值） | `~/.config/ontology/config.json` | `ONTOLOGY_CONFIG` |
| lark-cli | `lark-cli` | `ONTOLOGY_LARK_BIN` |

## 日常使用

### 查询（`ontology-query` 技能）

问「谁负责」「依赖什么」「影响哪些服务」时自动使用。Claude 先 `search`（或按唯一标识 `get --key`）找到 oid，再 `get` 或 `traverse`，回答里附上 oid 方便追问。

用到的事实过期时（见下文「时效性」），Claude 照常回答，并顺带问一句「李雷负责 payment.core.api 是 129 天前确认的，现在还是他吗？」：你确认就刷新核实时间，否认或给出新情况就记成变更。

### 自动提取（`ontology-extract` 技能）

- **什么时候触发**：对话里出现已定义类型的新对象、新关系或属性变化，而且是确定的事实时，Claude 主动提取；你说「记一下」也会触发。闲聊、假设、还没定下来的说法不提取。
- **怎么写入**：`schema` → `resolve` 查重 → `ingest`。属性只填空不覆盖，关系只增不删，所以自动写入最坏只会多一条数据。
- **唯一标识**：每个类型按 `ontology.json` 里的 `key` 算出标识（PSM 串、`资源类型:标识`、流水线链接或 `id:<ID>`、人员 open_id），标识相同就是同一个对象，同一资源换种说法也不会建出两条。人名由飞书用户搜索换成 open_id，同名多人或搜不到时不自动挑人。
- **写完提示**：用一句话告诉你写进了什么、哪些进了候选。
- **自动写入阈值**：置信度 ≥ `auto_accept_threshold`（默认 0.8）直接写入，否则进候选。改 `~/.config/ontology/config.json` 里的这个值；设为 `1` 则全部进候选、全部人工确认。

以下情况进候选而不直接写：置信度低、新对象和已有对象名称或别名完全相同（疑似重复）、属性和已有值冲突、关系的端点还在候选里、新对象算不出唯一标识（缺唯一标识）、人名对不上唯一的飞书用户（人员未消歧）、提取时指定的对象和算出的标识对不上（标识冲突）、已有事实的变更（变更待确认）。

### 时效性

只有对话一个来源时，靠「再次被提到就续期、过期了就问你」保持时效：

- **核实时间**：对象有「最后核实时间」列；关系的核实时间记在 from 端对象的「关系核实」列（JSON 缓存，权威记录在溯源表）。新建、在新的对话里再次被提到（置信度 ≥ 阈值）、你确认时都会刷新；同一输入重跑不刷新，含糊的说法不续期。
- **过期天数**：`ontology.json` 的 `freshness` 按类型和关系声明，没写的用 `default_days`。示例默认：负责人 `owns` 90 天、依赖资源和调用 180 天、流水线 365 天、其余 180 天。
- **查询时标注**：`get`、`search`、`traverse` 的结果带 `verified_at`；过期的带 `stale: {age_days, ttl_days}`，从没核实过的带 `stale: {unverified: true}`。过期只标注、不自动删除。
- **变更**：提取时识别「不再依赖」「转给了某人」「已下线」，写成解除关系、替换、改状态三种变更，一律进候选，`accept` 后才执行。
- **局限**：对话里没人提到的变化发现不了，只能等它过期后被查询碰到或出现在过期清单里。

```bash
ontology check --stale [--type <类型>] [--link <关系>] [--limit 100]   # 过期和未核实的事实，以及重复的唯一标识
ontology confirm --json '[{"oid":"psm_..."}, {"link":"owns","from":"per_...","to":"psm_..."}]'   # 你确认仍然成立
ontology unlink --json '[{"link":"dependsOn","from":"psm_...","to":"res_..."}]'               # 你明确要求解除
ontology check --rebuild-verified                                     # 在飞书里手改过关系后，从溯源表重建关系核实缓存
ontology check --backfill-keys [--type <类型>] [--dry-run]            # 给旧数据补唯一标识；标识重复的进疑似重复候选，merge 后再跑
```

### 审核候选与合并（`ontology-review` 技能）

对 Claude 说「看看待确认的」「把 A 合并到 B」。对应命令：

```bash
ontology review [--run <run_id>]           # 列出候选
ontology accept <候选record_id>... [--as <oid>]   # 采纳（变更候选在此时执行）；--as 把疑似重复的对象并入已有对象
ontology accept <候选record_id> --open-id <ou_...>  # 人员未消歧：指定是哪个人
ontology reject <候选record_id>...          # 拒绝
ontology merge <oid> --into <oid>           # 软合并：引用改指向保留对象，被合并的标为「已合并」，不删
```

Claude 不会替你批量采纳。也可以直接在飞书表格里改数据，手动修改视为人工确认。

### 问题采集

每回答完一个问题，Claude 会往「问题记录」表写一行：问题原话、用到的查询、结果（已回答 / 部分回答 / 无法回答）和主要缺口（缺类型 / 缺关系 / 缺数据），只记这些，不记对话里的其他内容。每个问题多一次飞书调用（约 1 秒），记录失败不影响回答。

```bash
ontology gaps --since 30d --min 2                              # 汇总待处理的缺口，出现次数多的在前
ontology gaps propose --json '[{"group","kind","title","definition"}]'   # 缺类型或关系的组转成 schema 提案
ontology gaps resolve <记录record_id>... --status 已补充            # 缺数据补上后标记；不需要的用 已忽略
```

缺类型或关系的组，由 Claude 起草定义、你同意后转成 schema 提案（出现次数等于问题数），再照下面的流程采纳；缺数据的组，Claude 在对话里问你，回答按提取流程写入。

### schema 提案

提取到 schema 里没有的类型、属性或关系时，Claude 不会自己建，而是写进「schema 提案」表，同一提案再出现时次数加 1。

```bash
ontology proposals                                  # 列出待处理提案
ontology schema adopt <提案record_id>... --dry-run   # 预览：要加的定义和要建的表、列
ontology schema adopt <提案record_id>...             # 采纳：备份并合进 ontology.json，补建表和字段
ontology schema reject <提案record_id>...            # 拒绝
```

一次采纳多条时要么全部成功，要么全部不改；补建失败会回滚 `ontology.json`。

## 当前 schema

类型：

| 类型 | 表名 | oid 前缀 | 属性 | 唯一标识 |
| --- | --- | --- | --- | --- |
| Person | 人员 | `per` | 飞书账号、职责 | 飞书 open_id |
| PSM | PSM | `psm` | 描述、服务类型、状态、代码仓库、`region`（多选：cn / i18n-bd）、`idc`（多选：lf / hl / mycisb / sgcisa，可通过「新选项」提案增加） | PSM 串，小写 |
| Pipeline | 部署流水线 | `pipe` | 链接、环境、区域 | 链接（去掉 query、fragment、末尾 `/`），或 `id:<ID>` |
| Resource | 依赖资源 | `res` | 资源类型、标识、环境；名称写成 `类型:标识`，如 `mysql:payment_db` | `资源类型:标识`，小写；环境不进标识 |
| Todo | 待办 | `todo` | 状态、截止日期、优先级 | 无；标题相似且关联同一个 PSM 时进疑似重复 |

关系（`traverse --path` 里正反两个名字都能用）：

| 关系 | 方向 | 正向列 / 反向列 |
| --- | --- | --- |
| `owns` / `ownedBy` | 人员 → PSM | 负责PSM / 负责人 |
| `calls` / `calledBy` | PSM → PSM | 调用下游 / 被上游调用（同表，只建单向关联，反向由 CLI 筛选） |
| `deployedBy` / `deploys` | PSM → 部署流水线 | 部署流水线 / 所属PSM |
| `dependsOn` / `usedBy` | PSM → 依赖资源 | 依赖资源 / 被依赖于 |
| `assignedTo` / `todos` | 待办 → 人员 | 处理人 / 待办 |
| `concerns` / `psmTodos` | 待办 → PSM | 关联PSM / 相关待办 |
| `concernsResource` / `resourceTodos` | 待办 → 依赖资源 | 关联资源 / 相关待办 |

每张对象表还有系统列：oid、唯一标识、别名（换行分隔）、记录状态（有效 / 已合并）、合并到、置信度、来源数、最后核实时间、关系核实、创建时间、更新时间。另有四张系统表：候选、schema 提案、溯源（每次写入的来源、原文、置信度、写入方式）、问题记录（查询时答不上来的问题和缺口）。

## 命令速查

所有命令输出 JSON：成功 `{"ok": true, "data": {...}}`；失败 `{"ok": false, "error": {"code", "message"}}`，退出码 1。`ontology help` 查看帮助。

| 命令 | 作用 |
| --- | --- |
| `init [--bind <链接或token>] [--name <名称>]` | 没有 schema 时复制示例；新建、绑定或复用多维表格，按 schema 建表，写配置 |
| `provision` | schema 改过后补建表和字段（只增不删；同名不同类型报错） |
| `schema` | 输出 schema 和每个类型上可走的关系 |
| `schema adopt <提案record_id>... [--dry-run]` | 采纳 schema 提案 |
| `schema reject <提案record_id>...` | 拒绝 schema 提案 |
| `get <oid> [--provenance]` | 读对象的属性和关系，带核实时间和过期标注；已合并的跟随到保留对象；`--provenance` 列出溯源 |
| `get --key <类型>:<标识> [--provenance]` | 按唯一标识读，如 `get --key Resource:mysql:payment_db` |
| `search --type <类型> [--q <关键词>] [--where <属性key=值,...>] [--limit 20]` | 按名称和别名搜索，按属性精确筛选 |
| `traverse <oid> --path <步.步...> [--limit 50]` | 沿关系逐跳走，如 `usedBy.calledBy` |
| `resolve --json '[{"type","name","aliases","properties"}]'`（或 `--file`） | 查重：先按唯一标识精确查找，命中只返回它；否则返回同类型最多 5 个相似对象和匹配分 |
| `ingest --file <提取结果.json> [--dry-run]` | 校验、按唯一标识对齐（人名换 open_id）、查重、分流后写入并记溯源；已存在的事实记「再确认」；`ops` 变更进候选；重跑同一输入不会重复写 |
| `review [--run <run_id>]` | 列出待确认的候选 |
| `accept <候选record_id>... [--as <oid>] [--open-id <ou_...>]` | 采纳候选（置信度记 1；变更候选此时执行）；`--open-id` 给人员未消歧的候选指定是谁 |
| `reject <候选record_id>...` | 拒绝候选 |
| `merge <oid> --into <oid>` | 软合并 |
| `proposals` | 列出待处理的 schema 提案 |
| `check [--stale] [--type <类型>] [--link <关系>] [--limit 100]` | 列出过期和未核实的对象与关系、重复的唯一标识 |
| `check --rebuild-verified` | 从溯源表重建「关系核实」缓存 |
| `check --backfill-keys [--type <类型>] [--dry-run]` | 给「唯一标识」为空的有效对象按 key 规则补标识；跳过已合并和算不出的；标识重复的不写，记「疑似重复」候选；重跑幂等 |
| `confirm --json '[{"oid"}, {"link","from","to"}]'` | 确认事实仍然成立，刷新核实时间 |
| `unlink --json '[{"link","from","to"}]'` | 直接解除关系（你明确要求时） |
| `log-question --json '{"question","path","result","gap","objects"}'` | 写一条问题记录（只写一行，不读表） |
| `gaps [--since 30d] [--min 1]` | 汇总待处理的缺口 |
| `gaps propose --json '[{"group","kind","title","definition","reason"}]'` | 缺类型或关系的组转成 schema 提案 |
| `gaps resolve <记录record_id>... --status 已补充\|已忽略` | 标记缺口已处理 |

## 常见问题与限制

- **报登录失效或权限错误**：用户 token 约 2 小时过期、会自动刷新，刷新凭证约 7 天有效。过期后重新执行上面第 3 步的 `lark-cli auth login`。
- **写入慢**：每次飞书调用约 1 秒，一次写 5 个对象 + 5 条关系约 30 秒。
- **被限流**：遇到 99991400 或 HTTP 429 时自动退避重试 3 次，仍失败会报错，稍后重试即可。
- **单选 / 多选属性新增选项**（如新的 idc）：提取时写成「新选项」提案，`ontology schema adopt` 一键采纳，会给 `ontology.json` 和飞书里的列补上选项（只增不删）。也可以手动在 `ontology.json` 里加选项后执行 `ontology provision`。
- **region / idc 的推测**：只按 PSM 名后缀（`_sg`、`_my` 等）推出来的 region / idc 置信度低于阈值，只进候选，不自动写入；idc 和 region 固定对应：lf、hl → cn，mycisb、sgcisa → i18n-bd。
- **写入中途中断**：重跑同一输入会补齐数据，但已写入的属性和关系不会补记溯源。
- **在飞书里手改关系**：不会更新「关系核实」缓存，手加的关系按「未核实」处理；执行 `ontology check --rebuild-verified` 可按溯源重建（重建出的时间是溯源的写入时间，精确到秒）。
- **旧数据没有唯一标识**（唯一标识功能之前写入的）：先 `ontology check --backfill-keys --dry-run` 看计划，再去掉 `--dry-run` 执行。冲突的候选不能直接 `accept`，确认是同一对象后 `merge`，`reject` 候选再重跑回填。
- **只用用户身份**：数据归你个人，不支持机器人身份。

## 测试

```bash
npm test
```
