# ontology 插件技术设计

## 结论与推荐

新建插件 `plugins/ontology`，用飞书多维表格存一份 Palantir 式的 ontology（本体：业务对象、属性和对象之间的关系），让 Claude 能查询它，并在合适的时候从对话里自动提取实体和关系、去重后写进去。方案分五部分：

1. **结构由 `ontology.json` 定义，自动生成表**：每个对象类型一张表，属性对应字段，跨表关系对应双向关联字段（PSM 之间的 `calls` 是同表关系，用单向关联）。每个对象有一个全局稳定 ID `oid`，不依赖飞书的 record_id。
2. **检索交给 CLI**：提供 `get`、`search`、`traverse` 三个命令。飞书不支持 join，多跳查询由 CLI 在本地逐跳完成。
3. **提取由 Claude 完成，CLI 负责把关**：Claude 产出结构化 JSON，`ontology ingest` 负责校验、查重、按置信度分流，然后写入。置信度高的直接写进对象表；拿不准的进「候选」表，等人确认。
4. **提取只在值得的时候触发**：由技能描述引导 Claude 在对话里出现可沉淀的事实时主动调用，也支持显式命令；数据来源只限对话和用户的显式要求，暂不接其他来源。每次写入后用一句话告诉用户记了什么。**不在每轮 Stop 钩子里跑**，理由见 4.1 节。
5. **管理靠规则兜底**：查重时同时比对名称和别名；合并采用软合并，不删记录；每次写入都在「溯源」表记下来源和原文。提取过程不能自己新建类型或属性，只能写进「schema 提案」表，由人决定是否采纳。

P4「质量底座」在此基础上补三项：每个类型有唯一标识，写入按标识对齐；每条事实记最后核实时间，过期的标注并顺带向用户核实，变更和删除能表达；记录用户实际问了什么、哪些答不上来，用来驱动补 schema 和补数据。设计见第 12 节。

第一期只做对象、关系、提取和管理，Action（带校验的业务操作）放到二期。实现沿用仓库的现有约定：Node >= 20 ESM、零依赖、node:test，通过 lark-cli 以用户身份（`--as user`）访问飞书。飞书访问层复用 feishu-inbox 的 `lib/lark.js` 和 `lib/table.js`，建表复用 `lib/provision.js` 的「缺什么补什么」逻辑。

```mermaid
flowchart LR
    subgraph 来源
      A1[对话]
      A3[用户显式要求]
    end
    A1 & A3 --> X[Claude 提取<br/>ontology-extract 技能]
    X -->|实体 JSON| R[ontology resolve<br/>查重候选]
    R --> X
    X -->|提取结果 JSON| I[ontology ingest<br/>校验 / 分流 / 写入]
    I -->|高置信| O[(对象表<br/>人员 / PSM / 流水线 / 资源 / 待办)]
    I -->|低置信或有歧义| C[(候选表)]
    I -->|超出 schema| P[(schema 提案表)]
    I --> V[(溯源表)]
    C -->|ontology-review 人工确认| O
    P -->|人工采纳后 provision| O
    Q[ontology-query 技能] -->|get / search / traverse| O
```

## 1. 背景与要解决的问题

用户负责和关注的服务（PSM）很多，每个 PSM 的负责人、部署流水线、依赖的 MySQL / Redis / TCC 等资源以及相关待办散落在各个群和对话里，问「payment.core.api 依赖哪些资源、谁负责」「这个库出问题会影响哪些服务」这类问题时只能翻聊天记录。要解决的、不可再拆的问题有三个：

- **存**：把「谁、什么、彼此什么关系」存成结构化数据，人在飞书里能直接看、直接改。
- **查**：Claude 能按名称找到对象，并沿着关系走多步。
- **长**：数据能从日常对话里持续长出来，又不能被重复的、错误的条目污染。

硬约束：

- **存储只能是飞书多维表格，访问只能经 lark-cli**：仓库现有插件都这样做，没有 SDK，也没有 MCP。
- **多维表格不支持 join，也没有事务**：一次只能读写一张表，多张表的写入可能只写进了一部分。
- **同一张表并发写会报 1254291**（feishu-inbox `lib/table.js` 的实测结论），所以只能串行写。
- **只有 Claude 能做提取**：插件零依赖，不另外调用模型，CLI 里不做自然语言理解。

不属于硬约束、只是取舍的：「每个类型一张表」（也可以只用一张通用对象表，见第 3 节）。

## 2. 总体方案

插件分四层，每层只做一件事：

| 层 | 做什么 | 新增或复用 |
|---|---|---|
| 定义层 | `ontology.json` 声明对象类型、属性、关系类型和反向关系名 | 新增；写法沿用 feishu-inbox 的 `config/tables.json` |
| 存储层 | `ontology provision` 按定义建表、补字段；`lib/table.js` 负责读写 | 复用 feishu-inbox 的 `provision.js` 和 `table.js`；关联字段的建法沿用 botmux-extend `provision.js` 的两步建表 |
| 能力层 | `bin/ontology` CLI：检索、查重、写入、合并、候选审核、schema 提案 | 新增 |
| 使用层 | 4 个技能，告诉 Claude 什么时候、按什么规则调用 CLI | 新增 |

职责边界：凡是能写成规则的判断（类型是否存在、置信度够不够、名称是否撞上已有对象），一律在 CLI 里强制执行；需要理解语义的判断（这句话是不是事实、两个「张三」是不是同一个人），交给 Claude。这和 patrol 的「规则写死在代码里，模型绕不过去」一致。

## 3. 方案选型与取舍

| | A：每个类型一张表（推荐） | B：通用元模型，4 张表 |
|---|---|---|
| 做法 | 人员、PSM 各一张表，关系用关联字段 | 类型表、属性定义表、对象表（属性存成 JSON）、关系表 |
| 在飞书里能否直接看懂 | 能，每列就是一个属性，关系可以点开 | 不能，属性是一段 JSON，关系表只有 ID |
| 修改 schema | 要建字段（`provision` 自动完成） | 只加一行，不用建字段 |
| 字段类型校验 | 飞书按字段类型校验 | 全靠 CLI |
| 多跳查询 | 关联字段直接给出 record_id | 每一跳都要筛关系表 |

推荐 A。选多维表格的主要理由就是人能直接看、直接改，B 恰恰放弃了这一点。A 的代价是改 schema 时要建字段，但这件事 `provision` 本来就要做，而且只增不删。

## 4. 主流程

### 4.1 什么时候提取

| 触发方式 | 做法 | 一期 |
|---|---|---|
| 主动提取 | `ontology-extract` 技能的 description 写明：对话里出现已定义类型的**新对象、新关系或属性变化**，而且是事实而不是猜测（例如「payment.core.api 下周由李雷接手」）时调用 | 是 |
| 显式要求 | 用户说「记一下」「把这些人和 PSM 存进 ontology」 | 是 |
| 批量提取 | 从群摘要等其他来源批量提取 | 暂不规划 |
| 每轮 Stop 钩子 | 不采用 | — |

不在每轮 Stop 钩子里跑，原因有三个：

- **成本**：Stop 钩子要通过 `decision: block` 让 Claude 再跑一轮，每轮对话的开销都会翻倍，而绝大多数轮次里没有值得沉淀的东西。
- **准确率**：脱离用户意图、轮轮都提取，会把闲聊、假设和中途推翻的说法写进去，污染比遗漏更难清理。
- **打扰**：被强制续跑的那一轮会出现在对话里，用户每轮都要看一段和当前任务无关的输出。

主动提取的召回率不如钩子高，靠显式命令兜底。

### 4.2 提取并写入

```mermaid
sequenceDiagram
    participant C as Claude（ontology-extract）
    participant CLI as ontology
    participant F as 多维表格
    C->>CLI: schema（读取类型、属性、关系定义）
    C->>C: 按 schema 提取实体和关系
    C->>CLI: resolve --json（每个实体的类型、名称、别名）
    CLI->>F: 读对应类型表的名称、别名、oid
    CLI-->>C: 每个实体的候选匹配和匹配分
    C->>C: 判断每个实体是已有对象还是新对象
    C->>CLI: ingest --file /tmp/extract.json
    CLI->>CLI: 校验 schema，强制查重，按阈值分流
    CLI->>F: 先写对象，再写关系，最后写溯源（串行）
    CLI-->>C: 写入了什么、进候选的是什么、为什么
    C-->>C: 用一句话告诉用户记了什么
```

举例：用户在对话里说「payment.core 依赖 mysql 的 payment_db，李雷是负责人，以后对接找他」。Claude 读 schema，找到 `PSM`、`Resource`、`Person` 三个类型和 `dependsOn`、`owns` 两个关系，按命名约定把资源写成 `mysql:payment_db`。`resolve` 返回：「mysql:payment_db」与已有的 `res_p8d2q1c4` 完全相同（匹配分 1.0）；「payment.core」与已有的「payment.core.api」相似（0.77）；「李雷」没有匹配。Claude 判断 payment.core 就是 `psm_k3m9x2a7`，李雷是新对象，于是调用 `ingest`。

### 4.3 写入规则

`ingest` 对每个对象和关系按下表处理，规则写在代码里：

| 情况 | 触发条件 | 处理 | 结果 |
|---|---|---|---|
| 直接写入 | 类型和属性都在 schema 里；置信度 ≥ 阈值（默认 0.8）；`match` 是已有 oid，或者是 `new` 且 CLI 查不到完全相同的名称或别名 | 新建或更新对象，记一条溯源 | 写进对象表 |
| 强制进候选 | Claude 标了 `new`，但 CLI 查到同类型下有完全相同的名称或别名 | 不新建 | 进候选表，原因是「疑似重复：psm_k3m9x2a7」 |
| 低置信 | 置信度 < 阈值 | 不写对象表 | 进候选表 |
| 属性冲突 | 已有对象的属性有值，提取到的新值和它不同 | 不覆盖 | 进候选表，附上旧值和新值 |
| 关系端点未落地 | 关系的任一端进了候选，或者引用的 oid 不存在 | 不写关系 | 关系也进候选，和端点一起审核 |
| 超出 schema | 类型、属性或关系不在 `ontology.json` 里，或单选值不在选项里 | 拒绝写入这一项（只拒绝出问题的属性，对象其余部分照常写入；端点本身被拒绝的关系也拒绝，返回 `endpoint_rejected`） | 返回 `schema_violation`；Claude 应改写成 `schema_proposals` 项 |
| schema 提案 | 输入里带 `schema_proposals` | 写进提案表，状态为「待处理」 | 不改 schema，也不建字段 |

P4 在这张表上新增「唯一标识命中」「标识冲突」「缺唯一标识」「再确认」「变更操作」五种情况，并调整「强制进候选」的适用范围，见 12.4。

属性只填空不覆盖，关系只增不删。关系类型也可以写反向名（如 `ownedBy`），CLI 换成正向关系并交换两端。关联单元格的写入是整列覆盖（P0 实测），所以加关系时 CLI 先读出当前列表、取并集再写回。删除和改错一律走人工（直接在飞书里改，或者 `ontology review` 拒绝候选）。这样自动写入最坏只会多出一条数据，不会抹掉正确的数据。

## 5. 管理：查重、合并、溯源

### 5.1 查重（resolve）

`resolve` 只给候选和分数，不下结论：

1. **归一化**：NFKC 全角转半角、转小写、去掉空格和标点，例如「Payment.Core.API」变成「paymentcoreapi」。
2. **完全匹配**：归一化后的名称和同类型对象的名称或任一别名相同，记 1.0 分。
3. **相似匹配**：字符二元组的 Jaccard 相似度，例如「paymentcore」和「paymentcoreapi」的二元组分别是 10 个和 13 个，共有 10 个，得 10/13 ≈ 0.77；只返回 ≥ 0.6 的前 5 个。
4. 只在同一类型内比较，`Pipeline` 的「payment.core.api 线上发布」不会匹配到 `PSM` 的「payment.core.api」。

候选集先在服务端粗筛（P0 实测 `intersects` 是不区分大小写的子串包含，支持 `or` 组合）：先做 NFKC，再把名称按 `.`、`:`、`/`、`-`、`_` 和空白切成片段，归一化后取长度 ≥ 2 的片段，对「名称」和「别名」各发一条 `intersects` 条件，用 `or` 连起来；再在本地对粗筛结果做第 2、3 步打分。名称切不出可用片段时才全表读取（一期用 `--format json` 每页 200 条翻页；数据量大时可改用 `--format ndjson`，每次最多 2000 条）。P5 再加本地索引缓存（见第 10 节）。P4 起，能算出唯一标识的实体先按标识精确查找，命中就不再打分（见 12.1）。

### 5.2 合并（merge）

`ontology merge <被合并的 oid> --into <保留的 oid>`：

```mermaid
stateDiagram-v2
    [*] --> 有效: ingest 新建 / 候选被采纳
    有效 --> 已合并: merge 到另一个对象
    已合并 --> 有效: unmerge（二期）
```

合并时：
1. 被合并对象的名称和别名并入保留对象的「别名」。
2. 保留对象为空的属性用被合并对象的值补上；两边都有值且不同的，进候选表。
3. 把指向被合并对象的关系改为指向保留对象：对每个指向该类型的关联字段，用 `intersects` 筛出引用了被合并对象的记录，在本地把列表里的 record_id 换成保留对象（整列覆盖，先读后写），再用 `+record-batch-update` 每批最多 200 条写回；跨表双向关联的反向列由飞书自动同步。
4. 被合并对象的「记录状态」改为「已合并」，「合并到」填保留对象的 oid。**不删记录。**
5. 记一条溯源，操作为 `merge`。

`get psm_old` 会自动跟随「合并到」，返回保留的对象并加一条提示；`search` 和 `traverse` 默认跳过已合并的对象。

### 5.3 溯源和置信度

关联字段本身挂不上「来源」，所以溯源单独建一张表。每次写入属性、写入关系或合并，都追加一行，记下来源（对话、手工）、来源链接、原文摘录、置信度、写入方式（自动写入或人工采纳）和 run_id。对象表上的「置信度」取所有支撑它的溯源记录里的最大值，「来源数」是溯源记录的条数。用户问「这个关系是哪来的」时，`get <oid> --provenance` 直接列出原文。

## 6. 数据结构

### 6.1 `ontology.json`

放在 `~/.config/ontology/ontology.json`（可用 `ONTOLOGY_SCHEMA` 指定），插件自带示例 `config/ontology.example.json`。类型和关系的 key 用英文，CLI 和 JSON 里都用 key；`name` 是飞书里显示的表名和列名。

```json
{
  "base_name": "Ontology",
  "types": {
    "Person":   { "name": "人员", "prefix": "per", "properties": {
      "feishu_user": { "name": "飞书账号", "type": "user", "multiple": false },
      "title": { "name": "职责", "type": "text" } } },
    "PSM":      { "name": "PSM", "prefix": "psm", "properties": {
      "description": { "name": "描述", "type": "text" },
      "kind": { "name": "服务类型", "type": "select", "options": ["RPC", "HTTP", "Job", "Consumer"] },
      "status": { "name": "状态", "type": "select", "options": ["在线", "下线中", "已下线"] },
      "repo": { "name": "代码仓库", "type": "text", "style": { "type": "url" } },
      "region": { "name": "region", "type": "select", "multiple": true, "options": ["cn", "i18n-bd"] },
      "idc": { "name": "idc", "type": "select", "multiple": true, "options": ["lf", "hl", "mycisb", "sgcisa"] } } },
    "Pipeline": { "name": "部署流水线", "prefix": "pipe", "properties": {
      "url": { "name": "链接", "type": "text", "style": { "type": "url" } },
      "env": { "name": "环境", "type": "select", "options": ["BOE", "PPE", "线上"] },
      "region": { "name": "区域", "type": "text" } } },
    "Resource": { "name": "依赖资源", "prefix": "res", "properties": {
      "kind": { "name": "资源类型", "type": "select", "options": ["MySQL", "Redis", "TCC", "MQ", "ES", "对象存储", "其他"] },
      "identifier": { "name": "标识", "type": "text" },
      "env": { "name": "环境", "type": "select", "options": ["BOE", "PPE", "线上"] } } },
    "Todo":     { "name": "待办", "prefix": "todo", "properties": {
      "status": { "name": "状态", "type": "select", "options": ["待处理", "进行中", "已完成", "已取消"] },
      "due": { "name": "截止日期", "type": "datetime" },
      "priority": { "name": "优先级", "type": "select", "options": ["P0", "P1", "P2"] } } }
  },
  "links": {
    "owns":             { "from": "Person", "to": "PSM",      "name": "负责PSM",   "inverse": "ownedBy",       "inverse_name": "负责人" },
    "calls":            { "from": "PSM",    "to": "PSM",      "name": "调用下游",  "inverse": "calledBy",      "inverse_name": "被上游调用" },
    "deployedBy":       { "from": "PSM",    "to": "Pipeline", "name": "部署流水线", "inverse": "deploys",       "inverse_name": "所属PSM" },
    "dependsOn":        { "from": "PSM",    "to": "Resource", "name": "依赖资源",  "inverse": "usedBy",        "inverse_name": "被依赖于" },
    "assignedTo":       { "from": "Todo",   "to": "Person",   "name": "处理人",    "inverse": "todos",         "inverse_name": "待办" },
    "concerns":         { "from": "Todo",   "to": "PSM",      "name": "关联PSM",   "inverse": "psmTodos",      "inverse_name": "相关待办" },
    "concernsResource": { "from": "Todo",   "to": "Resource", "name": "关联资源",  "inverse": "resourceTodos", "inverse_name": "相关待办" }
  }
}
```

`concernsResource` 一期可选：不需要时从 `ontology.json` 去掉即可，其余关系不受影响。

`provision` 会把每个 link 建成 `from` 表上的双向关联字段（`"type": "link", "bidirectional": true, "link_table": <to 表 id>, "bidirectional_link_field_name": inverse_name`），飞书自动在 `to` 表生成名为 `inverse_name` 的反向列，正反两列自动同步（P0 实测）。`from` 和 `to` 是同一张表时（`calls`），飞书不会生成反向列（P0 实测：接口返回了反向字段 ID，但表里没有这一列），所以 `provision` 把它建成单向关联（`bidirectional: false`），反向走 `calledBy` 时由 CLI 用 `["调用下游", "intersects", [{"id": <record_id>}]]` 筛出上游。`traverse` 的路径里正反两个方向的名字都能用，例如 `ownedBy` 等价于沿 `owns` 反向走。

#### 建模说明

- **资源只建一张表，用「资源类型」区分**：不为 MySQL、Redis、TCC 各建一张表。资源种类会不断增加，一张表不用每加一种就改 schema；查「某个 PSM 依赖的所有资源」也只需走一跳 `dependsOn`。资源名称约定为 `类型:标识`，例如 `mysql:payment_db`、`redis:pay_session`、`tcc:payment.core.api`，既不会撞名，也便于查重。
- **增加 PSM 之间的调用关系 `calls`**：这是做影响面分析的核心。例如 `traverse res_p8d2q1c4 --path usedBy.calledBy` 先找到依赖 `mysql:payment_db` 的 PSM，再找调用这些 PSM 的上游，回答「这个库出问题会影响哪些服务」。
- **关联字段不能挂属性**：飞书的关联字段上记不了「角色」这类附加信息。需要区分时拆成多个关系，例如以后要区分「负责人」和「值班人」，就再加一个 `onCall` 关系，而不是给 `owns` 加角色列。
- **待办关联多类对象时拆成多个关系**：关联字段只能指向一张表，不支持多态，所以待办对 PSM、资源、人员分别用 `concerns`、`concernsResource`、`assignedTo`。
- **PSM 的 region / idc 用多选**：一个 PSM 常部署在多个机房。idc 和 region 固定对应（lf、hl → cn；mycisb、sgcisa → i18n-bd），提到 idc 时可推出 region；只按名称后缀推测的值置信度压到阈值以下、只进候选。写入时新值是已有值的子集算再确认，有新 idc 时进候选（候选值为并集）。idc 会增加，新机房走「新选项」提案一键采纳。
- **PSM 名称天然唯一**：主字段直接存 PSM 串（如 `payment.core.api`），查重以完全匹配为主；相似匹配只用来纠正对话里的简写，例如把「payment.core」对上「payment.core.api」。

### 6.2 对象表

每个类型一张表。主字段固定为「名称」，后面依次是 schema 里定义的属性、关系，再加 8 个系统字段：

| 列名 | 类型 | 说明 |
|---|---|---|
| 名称 | 文本（主字段） | 显示名 |
| oid | 文本 | 全局稳定 ID：类型前缀加 8 位 base36，例如 `psm_k3m9x2a7`。创建后不变，CLI 一律以它为主键 |
| 别名 | 文本 | 多个别名用换行分隔，查重时参与匹配 |
| 记录状态 | 单选 | 有效 / 已合并。不叫「状态」，避免和 PSM、待办的「状态」属性重名 |
| 合并到 | 文本 | 已合并时填保留对象的 oid |
| 置信度 | 数字 | 0～1，人工采纳的记 1 |
| 来源数 | 数字 | 溯源记录条数 |
| 创建时间 | 创建时间（自动） | |
| 更新时间 | 修改时间（自动） | |

oid 不直接用 record_id，因为 record_id 只在一张表内唯一，换表或迁移就会变；oid 带类型前缀，看到 ID 就知道去哪张表查。

P4 再加 3 个系统字段：唯一标识、最后核实时间、关系核实，见 12.5。

### 6.3 系统表

**候选**：等待人工确认的对象、属性和关系。

| 列名 | 类型 | 说明 |
|---|---|---|
| 摘要 | 文本（主字段） | 例如「新建 人员：李雷」「关系 payment.core.api —依赖资源→ mysql:payment_db」 |
| 种类 | 单选 | 对象 / 属性 / 关系 |
| 内容 | 文本 | 原始提取项的 JSON，采纳时按它写入 |
| 原因 | 单选 | 低置信 / 疑似重复 / 属性冲突 / 端点未落地 |
| 疑似对象 | 文本 | 疑似重复时填已有对象的 oid |
| 置信度 | 数字 | |
| 原文摘录 | 文本 | |
| 来源链接 | 文本（URL） | |
| 状态 | 单选 | 待确认 / 已采纳 / 已拒绝 |
| run_id | 文本 | 同一次 ingest 的条目共用一个，审核时可以一起看 |
| 创建时间 | 创建时间（自动） | |

**schema 提案**：

| 列名 | 类型 | 说明 |
|---|---|---|
| 提案 | 文本（主字段） | 例如「新增类型 告警规则」「PSM 新增属性 SLA 等级」 |
| 种类 | 单选 | 新类型 / 新属性 / 新关系 / 新选项 |
| 定义 | 文本 | 可以直接合进 `ontology.json` 的 JSON 片段，写法见下 |
| 理由 | 文本 | |
| 例子 | 文本 | 触发这条提案的原文，至少一条 |
| 出现次数 | 数字 | 同一提案再出现时加 1，不重复建行 |
| 状态 | 单选 | 待处理 / 已采纳 / 已拒绝 |

「定义」按种类有四种写法（`schema adopt` 按这个解析；新类型和新关系外面也可以包一层 `{"types": ...}` / `{"links": ...}`）：

```json
{ "新类型": { "Alert": { "name": "告警", "prefix": "alt", "properties": { "level": { "name": "级别", "type": "select", "options": ["P0", "P1"] } } } },
  "新属性": { "type": "PSM", "properties": { "team": { "name": "负责团队", "type": "text" } } },
  "新关系": { "raises": { "from": "PSM", "to": "Alert", "name": "触发告警", "inverse": "raisedBy", "inverse_name": "来源PSM" } },
  "新选项": { "type": "PSM", "property": "idc", "options": ["sgcisb"] } }
```

**溯源**：

| 列名 | 类型 | 说明 |
|---|---|---|
| 摘要 | 文本（主字段） | 例如「psm_k3m9x2a7.dependsOn += res_p8d2q1c4」 |
| oid | 文本 | 被写入的对象 |
| 操作 | 单选 | 新建 / 设属性 / 加关系 / 合并 / 采纳候选（`accept` 写入的都记为采纳候选，具体改了什么看摘要和字段） |
| 字段 | 文本 | 属性或关系的 key |
| 值 | 文本 | |
| 来源类型 | 单选 | 对话 / 手工 |
| 来源链接 | 文本（URL） | 对话中引用的链接，可为空 |
| 原文摘录 | 文本 | |
| 置信度 | 数字 | |
| 写入方式 | 单选 | 自动 / 人工采纳 |
| run_id | 文本 | |
| 时间 | 创建时间（自动） | |

P4 给候选和溯源的单选列增加选项，并新增第四张系统表「问题记录」，见 12.5。

### 6.4 本地配置

`~/.config/ontology/config.json`（可用 `ONTOLOGY_CONFIG` 指定）记录 base_token、链接，以及每张表的 table_id 和「key → 字段 ID」映射，结构和 feishu-inbox 的配置相同。对象表的 key 带前缀区分三类列：`sys.<系统字段>`、`prop.<属性>`、`link.<步名>`（正向列用关系名，跨表反向列用反向名；同表关系只有正向列）。另外记录 `auto_accept_threshold`（默认 0.8）。

## 7. CLI 命令

所有命令输出 `{"ok": true, "data": ...}` 或 `{"ok": false, "error": {"code", "message"}}`，和现有插件一致。

| 命令 | 作用 | 一期 |
|---|---|---|
| `ontology init [--bind 链接]` | 新建或绑定 base，按 schema 建表，写配置 | 是 |
| `ontology provision` | schema 改过后补建表和字段（只增不删；同名不同类型时报错） | 是 |
| `ontology schema` | 输出当前 schema，供 Claude 提取前读取 | 是 |
| `ontology get <oid> [--provenance]` | 读一个对象：属性、各关系的 oid 和名称；已合并时跟随到保留对象 | 是 |
| `ontology search --type PSM [--q payment] [--where status=在线] [--limit 20]` | `--q` 先用服务端 `intersects` 对名称和别名粗筛，再在本地打分；`--where` 精确筛选文本、数字、单选属性：没有 `--q` 时下推服务端（文本和数字用 `==`，单选用 `intersects [值]`），有 `--q` 时在本地筛（服务端条件只能一层 and 或 or） | 是 |
| `ontology traverse <oid> --path calls.dependsOn [--limit 50]` | 沿关系逐跳走，返回每一跳的对象 | 是 |
| `ontology resolve --json '[{"type":"PSM","name":"payment.core","aliases":[]}]'` | 每个实体返回最多 5 个候选和匹配分（也可用 `--file`） | 是 |
| `ontology ingest --file 路径 [--dry-run]` | 校验、查重、分流、写入；`--dry-run` 只返回计划，不写 | 是 |
| `ontology review [--run 运行ID]` | 列出待确认的候选 | 是 |
| `ontology accept <候选record_id>... [--as <oid>]` / `reject ...` | 采纳（按「内容」写入，置信度记 1；`--as` 把疑似重复的对象候选并入已有对象）或拒绝。采纳复用 ingest 的计划和写入，属性候选覆盖旧值，关系候选要求两端已落地 | 是 |
| `ontology merge <oid> --into <oid>` | 软合并 | 是 |
| `ontology proposals` | 列出待处理的 schema 提案 | 是 |
| `ontology schema adopt <提案record_id>... [--dry-run]` | 把提案合进 `ontology.json` 并执行 provision，提案改为「已采纳」；只在用户明确要求时调用。只加不改：key 已存在且定义相同算已存在，不同报冲突；合并后整体校验（prefix 唯一、引用的类型存在、字段类型合法、列名不重复）。写入前备份为 `ontology.json.bak.<时间戳>` 并原子写入；provision 失败时回滚 `ontology.json`、提案状态不变（飞书里已建的表或列保留，重跑会复用）。一次多条时全部成功或全部不改。`--dry-run` 只返回新增项和建表计划。「新选项」追加到已有单选 / 多选属性的 options 末尾（都已存在算已存在），provision 给飞书里的列补选项 | 是 |
| `ontology schema reject <提案record_id>...` | 拒绝提案，只改状态 | 是 |

P4 新增 `check`、`confirm`、`unlink`、`log-question`、`gaps`，并改动 `resolve`、`ingest`、`accept`、`get`、`search`、`traverse`，见 12.6。

`traverse` 的执行过程：从起点读出关联字段里的 record_id 列表（关联单元格只返回 `[{"id": record_id}]`，不带名称），按目标表分组，用 `+record-get --json '{"record_id_list": [...]}'` 一次取回这一跳的对象（每次最多 200 个，不存在的 ID 列在 `record_not_found` 里），再走下一跳；同表单向关联的反向（`calledBy`）改用 `+record-list` 加 `intersects` 筛选。`get` 展示关系名称时同样用 `+record-get` 批量取名。每跳最多保留 `--limit` 个对象，防止数据量爆炸。举例：`traverse psm_k3m9x2a7 --path calls.dependsOn` 第一跳拿到 payment.core.api 调用的下游「risk.gateway.api」「billing.ledger.rpc」，第二跳拿到这些下游依赖的资源「redis:risk_cache」「mysql:ledger_db」。反过来，`traverse res_p8d2q1c4 --path usedBy.calledBy` 做影响面分析：先找到依赖 `mysql:payment_db` 的 PSM，再找调用它们的上游。

`ingest` 的输入（`/tmp/extract.json`）：

```json
{
  "source": { "kind": "对话", "url": null, "excerpt_default": null },
  "objects": [
    { "ref": "o1", "type": "PSM", "name": "payment.core.api", "aliases": ["payment.core"], "match": "psm_k3m9x2a7",
      "confidence": 0.9, "evidence": "payment.core 依赖 mysql 的 payment_db" },
    { "ref": "o2", "type": "Resource", "name": "mysql:payment_db", "match": "res_p8d2q1c4", "confidence": 0.95,
      "evidence": "payment.core 依赖 mysql 的 payment_db" },
    { "ref": "o3", "type": "Person", "name": "李雷", "aliases": ["Lei Li"], "match": "new",
      "properties": { "title": "payment.core.api 负责人" }, "confidence": 0.9,
      "evidence": "李雷是负责人，以后对接找他" }
  ],
  "links": [
    { "type": "dependsOn", "from": "o1", "to": "o2", "confidence": 0.9, "evidence": "payment.core 依赖 mysql 的 payment_db" },
    { "type": "owns", "from": "o3", "to": "o1", "confidence": 0.6, "evidence": "李雷是负责人" }
  ],
  "schema_proposals": []
}
```

输出：

```json
{
  "ok": true,
  "data": {
    "run_id": "ing_da4d656b4efb",
    "written": {
      "objects": [{ "ref": "o3", "oid": "per_q2w8e4r1", "name": "李雷", "created": true }],
      "links": [{ "item": "links[0]", "type": "dependsOn", "from": "psm_k3m9x2a7", "to": "res_p8d2q1c4" }]
    },
    "unchanged": [{ "ref": "o2", "oid": "res_p8d2q1c4", "name": "mysql:payment_db" }],
    "candidates": [{ "item": "links[1]", "reason": "低置信", "summary": "关系 李雷 —负责PSM→ payment.core.api", "record_id": "recv9a1B" }],
    "proposals": [],
    "rejected": []
  }
}
```

第二条关系（李雷负责的是 payment.core.api，还是只是 payment_db 这个库？）置信度 0.6，进了候选，等用户确认。o1 补了别名 `payment.core`，记在 `written.objects` 里（`created: false`，`changes` 列出改动）；没有改动的已有对象列在 `unchanged`。

`run_id` 是输入内容的哈希（`ing_<12 位>`），新对象的 oid 由 run_id 和 ref 决定，所以重跑同一输入时能认出上次已经建好的对象；候选和溯源按 (run_id, 摘要) 去重，schema 提案的「例子」带 `[run_id]`，同一 run 不重复计数。

## 8. 技能

| 技能 | 什么时候用 | 关键规则 |
|---|---|---|
| `ontology-query` | 用户问「谁负责」「依赖什么」「这个资源出问题影响哪些服务」「和 X 相关的有哪些」 | 先 `search` 找 oid，再 `get` 或 `traverse`；回答时附上 oid，方便追问 |
| `ontology-extract` | 4.1 节的主动提取和显式要求 | 先 `schema` 再 `resolve` 再 `ingest`；`evidence` 必须是原文；不确定就压低置信度，不要编；超出 schema 的写进 `schema_proposals`；写完用一句话告诉用户记了什么、哪些进了候选 |
| `ontology-review` | 用户说「看看待确认的」「合并这两个」「有哪些 schema 提案」 | 把候选逐条或按 run 列给用户，由用户决定采纳、拒绝还是合并；不替用户批量采纳。提案先给用户看 `schema adopt --dry-run` 的结果，用户确认后再采纳 |
| `ontology-setup` | 首次使用、修改 schema、采纳提案 | `init`、`provision`、`schema adopt`；只有这个技能可以改 schema |

P4 对 query、extract、review 三个技能的改动见 12.6。

## 9. 目录结构

```
plugins/ontology/
├── .claude-plugin/plugin.json
├── bin/ontology
├── config/
│   ├── ontology.example.json   # 示例 schema（人员/PSM/流水线/资源/待办）
│   └── system-tables.json      # 候选、schema 提案、溯源三张系统表的模板
├── lib/
│   ├── cli.js  args.js  errors.js  config.js
│   ├── lark.js                 # 复制自 feishu-inbox
│   ├── table.js                # 复制自 feishu-inbox，补上 link 单元格读写
│   ├── provision.js            # 在 feishu-inbox 版本基础上加两步建关联字段
│   ├── schema.js               # 读取和校验 ontology.json，生成表模板
│   ├── resolve.js              # 归一化和打分（纯函数）
│   ├── ingest.js               # 校验、分流、写入顺序
│   ├── traverse.js
│   ├── merge.js
│   ├── adopt.js                # schema 提案的采纳和拒绝
│   └── commands/               # 每个子命令一个文件
├── skills/ontology-{query,extract,review,setup}/SKILL.md
├── test/
├── package.json
└── README.md
```

`lark.js` 和 `table.js` 先复制，不抽成共享包。仓库里每个插件都是独立安装的，跨插件引用在安装缓存里找不到对方。

## 10. 限制与风险

| 风险 | 影响 | 应对 |
|---|---|---|
| 没有事务 | `ingest` 写到一半失败，会出现「对象已写、关系没写」 | 固定写入顺序：新建对象 → 更新对象 → 关系 → 候选 → 溯源 → schema 提案，失败时报出失败的步骤和已完成的步骤。重跑同一个文件是幂等的（见第 7 节 run_id）：已有 oid 只填空属性，关系取并集，候选和溯源去重。限制：在写溯源前中断时，重跑不会为已经写进去的属性和关系补记溯源（新建对象的溯源会补记） |
| 同表并发写报 1254291 | 并行写入会失败 | 所有写入串行；批量新建、更新、删除和按 ID 读取每批最多 200 条（P0 实测，超出直接报错）。P0 里 4 路并发新建没有复现 1254291，但官方文档仍要求串行，保持不变 |
| 关联单元格写入是整列覆盖 | 只写新增的那一条会把已有关系冲掉 | 加关系和合并时先读当前列表、在本地合并后整列写回；读和写之间有人手改同一格时，手改会丢失，概率低，接受 |
| API 调用频率限制 | 大批量提取或合并时被限流 | 具体数值未查到（lark-cli 文档和 help 都没写多维表格的 QPS）；lark-cli 会把网关限流报成 99991400 或 HTTP 429。遇到这两种错误后指数退避重试 3 次；单次 `ingest` 控制在 50 个对象以内 |
| 单表行数上限 | 对象太多时写不进去 | 定位是几百到几万个对象的个人或团队知识库；具体上限未查到（lark-cli 文档和 help 都没写），跟租户版本有关 |
| 查重需要读大量数据 | 对象一多，`resolve` 和 `search --q` 就慢 | 一期用服务端 `intersects` 粗筛，只有切不出片段时才全表读取；P5 加本地索引缓存（`~/.cache/ontology/<类型>.json`，按「更新时间」增量刷新） |
| 人在飞书里直接改了数据 | 例如手动删行导致关系悬空、手动改名后别名没同步 | 删了的对象 `get` 返回 not_found；手动修改视为人工确认，不回滚 |
| 提取质量 | 错的事实被自动写入 | 阈值默认 0.8；属性只填空；冲突一律进候选；有溯源可查可改 |

## 11. 实施计划

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 实测（**已完成**） | 用以用户身份登录的 lark-cli 确认关联、筛选、批量接口的行为 | 结论见下方「P0 实测结论」；实现时写进代码注释 |
| P1 存储和检索（**已完成**） | schema、init/provision、get/search/traverse、query 技能 | 用示例 schema 建出 5 张对象表和 3 张系统表，traverse 两跳正确（含 PSM 自关联 `calls`） |
| P2 提取和管理（**已完成**） | resolve、ingest、候选、溯源、review/accept/reject、merge、extract/review 技能；限流退避重试 | 4.3 节表格里的每种情况都有单元测试；在真实对话里端到端跑通一次 |
| P3 schema 演进（**已完成**） | proposals、schema adopt / reject、setup 和 review 技能 | 采纳一条「新属性」提案后，字段自动建好 |
| P4 质量底座（**已完成**） | 唯一标识 → 时效性 → 问题采集，按这个顺序实现（见第 12 节） | 见 12.7 |
| P5 性能 | 本地索引缓存（按「更新时间」增量刷新） | 单类型 1 万个对象时，`resolve` 不再全表读取 |
| P6 Action | 带前置校验的业务操作，例如「PSM 下线」要求已没有上游仍在调用它 | 另写设计 |

### P0 实测结论

2026-12-07 用 lark-cli 1.0.100、用户身份，在测试 base `ontology-P0-test`（PSM 表、Resource 表）里实测：

| # | 项目 | 结论 | 对设计的影响 |
|---|---|---|---|
| 1 | 跨表双向关联 | 可用。`+field-create` 传 `{"type":"link","link_table":<表B>,"bidirectional":true,"bidirectional_link_field_name":"被依赖于"}`，表 B 自动生成名为「被依赖于」的反向列；从任一侧新增、替换、清空关联，另一侧都自动同步 | 保持双向关联方案，不需要 CLI 双写 |
| 2 | 同表双向关联 | 不可用。接口返回 `bidirectional_link_field_id`，但表里不存在这一列（`+field-get` 报 not_found），只剩正向列 | `calls` 建成单向关联；反向 `calledBy` 用 `intersects` 筛选（6.1、第 7 节） |
| 3 | 单元格格式 | 关联：写 `[{"id":"rec..."}]`，读回 `[{"id":"rec..."}]`，不带名称；写入是整列覆盖，`[]` 清空。人员：写 `[{"id":"ou_..."}]`，读回 `[{"id":"ou_...","name":"..."}]` | 加关系先读后写并集（4.3、5.2、第 10 节）；展示关系名称需要再取一次记录 |
| 4 | 按多个 record_id 取记录 | `+record-get` 重复 `--record-id` 或 `--json '{"record_id_list":[...]}'` 可用，单次最多 200 个，不存在的 ID 列在 `record_not_found`；`+record-list` 按文本字段的 `or` 条件也可用 | `traverse` 和 `get` 用 `+record-get` 批量取 |
| 5 | 文本筛选 | `intersects`（子串包含、不区分大小写，中文可用）、`disjoint`、`==`、`!=` 可用；`contains`、`isNot` 也被接受，结果和 `intersects`、`!=` 一样，但不在官方操作符列表里，不使用；`and`、`or` 组合可用；`intersects` 的值只能是单个字符串，不能传数组。另有 `+record-search --keyword --search-field` 做关键词搜索 | `search --q` 和 `resolve` 改为服务端粗筛加本地打分（5.1、第 7 节） |
| 6 | 批量更新和删除 | `+record-batch-update --json '{"update_records":{"recA":{...}}}'` 和 `+record-delete`（重复 `--record-id` 或 `--json`，需要 `--yes`）都可用，单次最多 200 条，超出直接报错；批量更新不校验 record_id 是否存在 | 合并改为批量更新（5.2）；设计仍不依赖删除 |
| 7 | 并发、行数、频率上限 | 4 路并发新建没有复现 1254291；单表行数和 QPS 的具体数值在 lark-cli 文档和 help 里未查到；lark-cli 对网关限流返回 99991400 或 HTTP 429 | 保持串行写入；限流按这两种错误退避（第 10 节） |
| 8 | 按关联字段反查 | `["依赖资源","intersects",[{"id":"rec..."}]]` 可以查出指向某条记录的所有记录，数组里多个 ID 表示命中任意一个；`["依赖资源","empty"]` 可用；人员字段同样支持 `intersects` | 用于同表反向遍历和合并时找引用方 |

另外：`+record-list --format json` 每次最多 200 条，`--format ndjson` 每次最多 2000 条，全表读取用 ndjson。

P2 实测补充：单选写字符串或 `["选项"]` 都可以（统一写数组）；日期写毫秒时间戳或 `"2026-12-20"` 都可以；URL 样式的文本字段读回是 markdown 链接 `[u](u)`，读取时还原成 `u`，否则和写入值比较会误判属性冲突。

P3 实测补充：在测试表格里一次采纳「新属性」「新类型」「新关系」三条提案，耗时约 30 秒：新建了「告警」表，PSM 表补了「负责团队」和「触发告警」，「告警」表自动生成反向列「来源PSM」；随后用新 schema ingest 和 traverse（`raisedBy`）正常。

## 12. P4 质量底座：唯一标识、时效性、问题采集

### 12.0 结论

在只有对话一个来源的前提下，补三项能力，按依赖顺序实现：

1. **唯一标识**（12.1）：每个类型声明一个归一化的唯一标识。写入时标识完全相同就是同一个对象，不再走模糊打分；模糊匹配只负责把口头说法映射到标识。它是另两项的基础：「这条事实又被提到了」「这条关系该解除」都要先准确认出对象。
2. **时效性**（12.2）：对象记最后核实时间，关系的核实时间从溯源汇总；在新的对话里再次提到就刷新；按类型和关系声明过期天数，过期的在查询结果里标注，并由 Claude 顺带向用户核实；提取支持解除关系、替换、改状态三种变更，默认进候选。
3. **问题采集**（12.3）：每次回答查询后记一条「问题记录」，`gaps` 汇总高频答不上来的问题：缺类型或关系的生成 schema 提案，缺数据的列成「待补充」，由 Claude 在对话里问用户。

正式表格目前为空，不需要迁移数据：`provision` 补字段、补单选选项、补「问题记录」表即可。

单一来源的局限：对话里没人提到的变化（例如某个 Redis 被悄悄下线）发现不了，只能等它过期后被查询碰到、或出现在 `check --stale` 清单里时，由用户确认。过期只标注、不自动删除。

### 12.1 唯一标识

**规则**：每个类型在 `ontology.json` 里用 `key` 声明标识怎么算、怎么归一化：

| 类型 | 唯一标识 | 示例 |
|---|---|---|
| PSM | PSM 串，NFKC、去首尾空白、转小写 | `payment.core.api` |
| Resource | `资源类型:标识`，同样归一化；环境是普通属性，不进标识 | `mysql:payment_db` |
| Pipeline | 流水线链接（去掉 query、fragment 和末尾 `/`）；只给了 ID 时用 `id:<ID>` | `https://deploy.example/pipelines/123` |
| Person | 飞书 open_id | `ou_72eb16fc...` |
| Todo | 没有天然标识，仍用 oid | — |

```json
{ "types": {
  "PSM":      { "...": "...", "key": { "from": "name", "normalize": "lower" } },
  "Resource": { "...": "...", "key": { "template": "{kind}:{identifier}", "fallback": "name", "normalize": "lower" } },
  "Pipeline": { "...": "...", "key": { "from": "url", "normalize": "url", "fallback": "name", "id_prefix": "id:" } },
  "Person":   { "...": "...", "key": { "from": "feishu_user", "resolve": "feishu_user_search" } },
  "Todo":     { "...": "...", "key": { "none": true, "dedupe": { "similar_on": "name", "min": 0.8, "same_link": "concerns" } } }
} }
```

- `from`：取主名称（`name`）或某个属性；`template`：用属性拼，缺属性时按 `fallback` 从名称解析（`mysql:payment_db` 拆成类型和标识）。
- `normalize`：`lower` 是 NFKC、去首尾空白、转小写，**保留** `.` `:` 等符号（和 5.1 查重用的归一化不同，那个会去掉标点）；`url` 额外去掉 query、fragment 和末尾 `/`。
- 没有声明 `key` 的类型（包括以后采纳的新类型）退回一期的「名称 + 别名」查重。

**写入**：

- `resolve` 先对每个实体算标识，在对应类型表按「唯一标识」`==` 精确查找（P0 实测 `==` 可用）；命中就返回 `{"oid", "score": 1, "match_by": "key"}`，不再打分。算不出标识、或标识没命中时，才走 5.1 的模糊打分，返回的候选里带上各自的标识，供 Claude 判断「payment.core 指的是不是 payment.core.api」。
- `ingest` 以标识为准：标识命中已有对象，就当作这个对象，即使 Claude 标了 `new`；Claude 给的 `match` 和标识命中的对象不一致时进候选（标识冲突）；需要标识的类型算不出标识时不新建，进候选（缺唯一标识）。流水线的 `url` 为空时用名称兜底：名称是链接或只由字母、数字、`-`、`_` 组成的 ID 时才算得出，口头叫法（「支付流水线」）算不出。资源按模板从名称拆出的资源类型、标识，会补进空属性。同一输入里两项算出同一个标识时只建一个。
- 人工采纳（`accept`）以人的判断为准：缺唯一标识时按原样新建（不带标识）；标识冲突时按 `match` 写入，标识不变；其实是标识命中的那个对象时用 `--as`。
- 标识命中的是已合并对象时，跟随「合并到」写到保留对象上。合并时，被合并对象的标识写进保留对象的别名，保留对象的标识不变。
- 待办：标题和已有待办的二元组相似度 ≥ 0.8，且关联了同一个 PSM，才进候选（疑似重复）；否则新建。

**人员的 open_id**：对话里一般只有人名，`ingest` 用飞书用户搜索换成 open_id：

```bash
lark-cli contact +search-user --as user --queries "李雷,韩梅梅" --exclude-external-users
```

- `--queries` 一次最多 20 个名字，结果里每条带 `matched_query`、`open_id`、`localized_name`、部门、企业邮箱和 `has_chatted`（是否私聊过）；`data.queries[]` 每个名字一条 `{query, has_more, error?}`。
- 搜索是关键词模糊匹配（P4a 实测：搜「陈浩」返回 20 条姓名含「陈浩」的人且 `has_more` 为 true），所以只认 `localized_name` 和人名完全相同的；`has_more` 为 true 时可能还有同名的人没返回，按不唯一处理。实现加了 `--page-size 30`。
- 恰好 1 条命中：标识记 open_id，同时填「飞书账号」属性。
- 0 条或多条命中、或搜索失败（如缺 scope）：不自动挑，进候选（人员未消歧），候选内容附上所有命中的姓名、部门、邮箱前缀和是否聊过，由用户在 `review` 时选；`accept <候选> --open-id ou_xxx` 按选定的人写入。
- 前置授权：需要 `contact:user:search`。2026-12-08 实测，当前登录缺这个 scope，报错原文为 `missing required scope(s): contact:user:search`。用户需要执行一次 `lark-cli auth login --scope "contact:user:search"` 补授权，README 的 scope 列表同步加上。

### 12.2 时效性

**记录核实时间**：

- 对象：新增系统字段「最后核实时间」。新建时写入当时时间；之后在新的 run 里以 ≥ 阈值的置信度再次提到这个对象（包括它的属性），就刷新。
- 关系：关联字段挂不了属性，核实记录的权威来源是溯源表（操作为「加关系」或「再确认」的行）。为了不在每次查询时扫溯源表，起点对象上加一个派生字段「关系核实」，存 JSON 缓存：`{"dependsOn": {"res_p8d2q1c4": "2026-12-08T10:00:00Z"}}`，每次写溯源时同步更新；缓存可以从溯源表重建（`check --rebuild-verified`）。在飞书里手工加的关系没有核实记录，按「未核实」处理。

**再确认**：`ingest` 遇到已经存在的事实（属性值相同、关系已存在、对象被提到）时：

| 情况 | 处理 |
|---|---|
| 置信度 ≥ 阈值，且这条事实的溯源里没有当前 run_id | 写一条「再确认」溯源，刷新最后核实时间或关系核实缓存；输出里列在 `reconfirmed` |
| 同一 run_id 重跑 | 什么都不写，保持幂等 |
| 置信度 < 阈值 | 不刷新，避免一句含糊的话把旧事实续期 |

**过期规则**：`ontology.json` 新增 `freshness`，按类型和关系声明过期天数，没写的用 `default_days`：

```json
{ "freshness": {
  "default_days": 180,
  "types": { "Pipeline": 365 },
  "links": { "owns": 90, "dependsOn": 180, "calls": 180, "deployedBy": 365 }
} }
```

**查询时标注**：`get`、`search`、`traverse` 的输出里，每个对象和每条关系带 `verified_at`；超过过期天数的加 `"stale": {"age_days": 120, "ttl_days": 90}`，未核实的加 `"stale": {"unverified": true}`。例如：

```json
{ "oid": "psm_k3m9x2a7", "name": "payment.core.api", "verified_at": "2026-08-01T10:00:00Z",
  "links": { "ownedBy": [ { "oid": "per_q2w8e4r1", "name": "李雷", "verified_at": "2026-08-01T10:00:00Z",
                            "stale": { "age_days": 129, "ttl_days": 90 } } ] } }
```

**顺带核实**：`ontology-query` 技能回答时，用到的事实有 `stale` 就在答案后面问一句，例如「李雷负责 payment.core.api 是 129 天前确认的，现在还是他吗？」。用户的回答按提取流程处理：确认就 `ingest` 再确认；否认或给出新情况就生成变更操作（见下）。

**变更操作**：`ingest` 输入新增 `ops`，端点可以写 oid，也可以写同一输入里 `objects` 的 ref：

```json
{ "ops": [

  { "op": "unlink", "type": "dependsOn", "from": "psm_k3m9x2a7", "to": "res_p8d2q1c4",
    "confidence": 0.9, "evidence": "payment.core.api 已经不依赖 payment_db 了" },
  { "op": "replace", "type": "owns", "keep": { "to": "psm_k3m9x2a7" }, "old": "per_q2w8e4r1", "new": "o4",
    "confidence": 0.9, "evidence": "payment.core.api 转给了李四" },
  { "op": "set_status", "oid": "psm_x8c1v0b2", "property": "status", "value": "已下线",
    "confidence": 0.95, "evidence": "billing.legacy.api 上周已经下线了" }
] }
```

- `unlink` 解除一条关系；`replace` 固定一端（`keep`），把另一端从 `old` 换成 `new`，`old` 省略时替换掉这一端现有的全部对象（适合负责人这种通常只有一个的关系）；`set_status` 覆盖一个单选属性，`property` 默认 `status`。
- 延续「删除和改错走人工」：三种操作一律进候选（种类「变更」，原因「变更待确认」），`accept` 后才执行，溯源记「解除关系」「替换」「改状态」。解除关系同样是读出当前列表、去掉目标、整列写回。
- 用户在本轮对话里明确回答了核实问题（「不是他了，转给李四了」），技能可以在同一轮里直接 `accept` 刚生成的候选，不用再问一遍：用户的回答本身就是人工确认。

**过期清单**：`ontology check --stale [--type PSM] [--link owns] [--limit 100]` 扫描对象表的「最后核实时间」和「关系核实」，列出过期和未核实的事实；顺带列出扫描中发现的重复唯一标识（多维表格不强制唯一，见 12.8）。`ontology-review` 技能拿这份清单问用户：确认的批量 `confirm`，不再成立的批量 `unlink`。

**P4b 实现补充**（以实测为准）：

- 再确认只对本 run 之前就存在的事实：本 run 新建的对象、本 run 加的关系不再记「再确认」；再确认的溯源按摘要去重，只有新写出的才刷新时间。
- `ops` 在入候选前校验：端点或关系不存在报 `not_found`，非单选属性或不在选项里的值报 `schema_violation`，状态已是目标值报 `no_change`，都不建候选。`replace` 可以用反向关系名，`keep` 必须恰好一端。
- 采纳变更候选的溯源 run_id 为 `acc_<候选record_id>`，`confirm` 和 `unlink` 分别为 `cfm_`、`unl_` 加时间；变更操作不增加来源数。
- 关系核实缓存写入时去掉空的关系项；`merge` 把被合并对象的缓存并入保留对象，并把其他对象缓存里指向它的 oid 改成保留对象，最后核实时间取两者较晚的。
- `check` 不带参数等同 `--stale`；`--rebuild-verified` 用溯源的写入时间（精确到秒）重建，比当时 run 的时间晚几秒，重建后再跑一次无更新。
- 真实环境：`provision` 给 5 张对象表补 10 个字段和溯源、候选的新选项约 48 秒；每次 `ingest` 或 `accept` 约 45 秒。用户 `ontology.json` 已按示例补上 `freshness`。

### 12.3 问题采集

**记录**：新增系统表「问题记录」（12.5）。`ontology-query` 技能每回答一个用户问题，就调用一次 `ontology log-question`（核实问题的追问不记）：

```bash
ontology log-question --json '{
  "question": "mysql:payment_db 出问题会影响哪些服务？",
  "path": ["search Resource mysql:payment_db", "traverse res_p8d2q1c4 usedBy.calledBy"],
  "result": "部分回答",
  "gap": { "kind": "缺数据", "oid": "psm_k3m9x2a7", "field": "calledBy", "note": "payment.core.api 没有登记上游" },
  "objects": ["res_p8d2q1c4", "psm_k3m9x2a7"]
}'
```

- `result`：已回答 / 部分回答 / 无法回答。
- `gap.kind`：缺类型（`{"kind": "缺类型", "hint": "告警"}`）、缺关系（`{"kind": "缺关系", "from": "PSM", "to": "Alert", "hint": "触发告警"}`，缺属性也记这一类，hint 写属性名）、缺数据（`{"kind": "缺数据", "oid", "field"}`）；已回答时省略。分组键里的 hint 先归一化（同 5.1），「触发告警」「触发 告警」归为一组。
- 每次多一次飞书调用（约 1 秒）。

**汇总**：`ontology gaps [--since 30d] [--min 1]` 读结果不是「已回答」、处理状态为「待处理」的记录，按缺口分组（缺类型按 `hint`，缺关系按 `from`/`to`/`hint`，缺数据按 `oid`+`field`），按出现次数排序，每组附几条原问题：

```json
{ "ok": true, "data": { "groups": [
  { "group": "缺关系:PSM→Alert:触发告警", "kind": "缺关系", "count": 4, "rows": ["recA", "recB", "recC", "recD"],
    "samples": ["payment.core.api 最近有哪些告警？"] },
  { "group": "缺数据:psm_k3m9x2a7.calledBy", "kind": "缺数据", "count": 2, "rows": ["recE", "recF"],
    "samples": ["mysql:payment_db 出问题会影响哪些服务？"] } ] } }
```

**处理**：

- 缺类型、缺关系：`ontology gaps propose --json '[{"group": "...", "kind": "新关系", "definition": {...}, "reason": "..."}]'` 把组转成 schema 提案（定义由 Claude 起草，例子是原问题，出现次数是组的计数），记录的处理状态改为「已转提案」。之后照常走 `schema adopt --dry-run` 给用户确认。
- 缺数据：技能把组列成「待补充」，在对话里问用户（「payment.core.api 的上游有哪些？」），回答按提取流程写入；补上后 `ontology gaps resolve <记录>... --status 已补充`。用户说不需要的记「已忽略」。

P4c 实现说明（2026-12-08 实测）：

- `log-question` 校验失败不调用飞书；通过时只调一次 `+record-batch-create`，实测每条约 2 秒（含进程启动）。
- `gaps propose` 的输入是 `[{"group", "kind", "title", "definition", "reason"}]`：`definition` 先用 `schema adopt` 的同一套解析校验，保证生成的提案能被采纳；一组可以拆成几条提案（如新类型和引用它的新关系）。不给 `title` 时用「<种类> <分组键>」。缺数据的组、不存在或已处理的组逐项报错，不影响其他项。提案的「例子」每行带 `[q:<问题记录 record_id>]`，先写提案再改记录状态，中途失败重跑不重复计数。
- `gaps --since` 按「提问时间」（创建时间）过滤，支持 `30d`、`12h` 或日期。
- 真实环境：`provision` 新建「问题记录」表；记 3 条同类缺关系 + 1 条缺数据 + 1 条已回答后，`gaps` 合成两组（3、1），`--since 1h --min 2` 只剩缺关系组；`gaps propose` 一组拆成新类型和新关系两条提案（出现次数各 3，约 11 秒），`schema adopt --dry-run` 解析出 `types.Alert`、`links.raises`；缺数据组被拦下；`gaps resolve --status 已补充` 后无待处理组。
- 端到端冒烟（正式表格，单位秒）：schema 0.1、resolve 6.2、ingest（3 个对象 + 3 条关系 + 1 个人员候选）33.8、get --key 6.1、search 1.8、traverse 两跳 4.5、review 1.5、accept（人员 --open-id + 关系）30.3、check --stale 7.6、log-question 2.0、gaps 1.5。验证后 9 张表都回到 0 行。

### 12.4 写入规则新增

在 4.3 的表上新增：

| 情况 | 触发条件 | 处理 | 结果 |
|---|---|---|---|
| 唯一标识命中 | 算出的标识和同类型已有对象相同 | 当作这个对象，不打分；Claude 标的 `new` 被改成命中的 oid | 按已有对象写入，输出里标 `match_by: "key"` |
| 标识冲突 | `match` 指向的对象的标识，和算出的标识不同 | 不写 | 进候选，原因「标识冲突」，附两个标识 |
| 缺唯一标识 | 类型声明了 `key`，但算不出标识（资源缺类型或标识；人员搜索没有恰好 1 条命中） | 不新建 | 进候选，原因「缺唯一标识」或「人员未消歧」 |
| 再确认 | 事实已存在，置信度 ≥ 阈值，溯源里没有当前 run_id | 写「再确认」溯源，刷新核实时间 | 列在 `reconfirmed` |
| 变更操作 | 输入里的 `ops` | 不执行 | 进候选，种类「变更」，原因「变更待确认」 |

原「强制进候选」（Claude 标了 `new`，但名称或别名完全相同）保留给没有声明 `key` 的类型，以及标识没命中的 PSM、资源、流水线（口头说法撞上已有对象的别名，多半是同一个对象，实现时保留了这道兜底）；人员以 open_id 为准不做（同名不同人很常见），待办改用相似度查重。

### 12.5 字段和表的变化

**对象表**新增 3 个系统字段：

| 列名 | 类型 | key | 说明 |
|---|---|---|---|
| 唯一标识 | 文本 | `sys.key` | 按 12.1 归一化；Todo 为空 |
| 最后核实时间 | 日期 | `sys.verified_at` | |
| 关系核实 | 文本 | `sys.link_verified` | 以本对象为起点的关系的核实时间缓存（JSON），可由溯源表重建 |

**候选**：「种类」加「变更」；「原因」加「标识冲突」「缺唯一标识」「人员未消歧」「变更待确认」。

**溯源**：「操作」加「再确认」「解除关系」「替换」「改状态」「人工确认」（`confirm` 写入的）。

**问题记录**（新系统表）：

| 列名 | 类型 | 说明 |
|---|---|---|
| 问题 | 文本（主字段） | 用户原话 |
| 查询路径 | 文本 | 用到的命令，一行一条 |
| 结果 | 单选 | 已回答 / 部分回答 / 无法回答 |
| 缺口类型 | 单选 | 缺类型 / 缺关系 / 缺数据；一个问题有多个缺口时记主要的一个，其余写进缺口说明 |
| 缺口说明 | 文本 | `gap` 的 JSON |
| 缺口分组 | 文本 | `gaps` 用的分组键，写入时算好 |
| 涉及对象 | 文本 | oid，换行分隔 |
| 处理状态 | 单选 | 待处理 / 已转提案 / 已补充 / 已忽略 |
| 提问时间 | 创建时间（自动） | |

`provision` 要补的：对象表的 3 个字段、问题记录表，以及候选和溯源**已有单选列的新选项**。P4a 实测：写入不在选项里的单选值报 `800030005 not_found`，必须先补选项；`+field-update --field-id F --yes --json '<完整字段定义>'` 是 PUT 语义，带上已有选项再追加新的即可，已有记录的取值不受影响。`provision` 据此对所有已有单选列（系统表和对象表的属性）补缺的选项，只增不删，输出在 `created.options`；用户在 `ontology.json` 里给单选属性加选项后执行 `provision` 即可，不必再去飞书手工加。P4a 只补「唯一标识」字段和候选「原因」的三个新选项，其余随 P4b、P4c 补。

### 12.6 命令和技能的变化

| 命令 | 变化 |
|---|---|
| `resolve` | 先按唯一标识精确查找，命中返回 `match_by: "key"`；候选里带标识 |
| `ingest` | 按标识对齐对象；人员名换 open_id；再确认；新增 `ops`；输出新增 `reconfirmed` |
| `accept` | 执行变更候选；新增 `--open-id`，给「人员未消歧」的候选指定是谁 |
| `get` / `search` / `traverse` | 输出带 `verified_at` 和 `stale`；`get --key <类型>:<标识>` 可按唯一标识直接取，如 `get --key Resource:mysql:payment_db` |
| `check --stale [--type] [--link] [--limit]`（新增） | 列出过期和未核实的事实，以及重复的唯一标识；`--rebuild-verified` 从溯源表重建关系核实缓存 |
| `confirm --json '[{"oid": ...}, {"link": "owns", "from": ..., "to": ...}]'`（新增） | 用户确认事实仍然成立：写「人工确认」溯源，刷新核实时间。只在用户明确确认时调用 |
| `unlink --json '[{"link": ..., "from": ..., "to": ...}]'`（新增） | 用户明确要求解除的关系，直接执行，溯源记「解除关系」「人工采纳」。只在用户明确要求时调用 |
| `log-question --json`（新增） | 写一条问题记录 |
| `gaps [--since] [--min]`、`gaps propose --json`、`gaps resolve <记录>... --status`（新增） | 汇总缺口；缺类型或关系转 schema 提案；标记缺数据已补充或已忽略 |

| 技能 | 变化 |
|---|---|
| `ontology-query` | 用到过期事实时顺带核实；每回答一个问题调用 `log-question`，答不全时如实填缺口 |
| `ontology-extract` | 资源名称按 `类型:标识` 写；识别「不再依赖」「转给了某人」「已下线」这类说法，写成 `ops`；用户对核实问题的明确回答可以直接 `accept` 生成的变更候选 |
| `ontology-review` | 新增四类内容：变更候选、「人员未消歧」候选（列出命中的人让用户选）、`check --stale` 清单（批量 `confirm` 或 `unlink`）、`gaps` 汇总（缺类型或关系起草提案，缺数据在对话里问） |

### 12.7 实施顺序和验收

| 步骤 | 内容 | 验收 |
|---|---|---|
| P4a 唯一标识（**已完成**） | `key` 配置、标识计算和归一化、resolve 和 ingest 按标识对齐、人员搜索、`get --key`、provision 补字段和单选选项 | 同一资源用「payment_db」「mysql 的 payment_db」两种说法提取两次，只有一个对象；人员同名进候选，`accept --open-id` 写入正确 |
| P4b 时效性（**已完成**） | 核实时间和关系核实缓存、再确认、`freshness`、查询标注、`ops` 和变更候选、`check --stale`、`confirm`、`unlink` | 新 run 再次提到已有关系时刷新时间，同 run 重跑不变；把 `owns` 过期天数调成 0 后，`get` 标出 stale；`replace` 候选采纳后负责人被换掉，反向列同步 |
| P4c 问题采集（**已完成**） | 问题记录表、`log-question`、`gaps`、`gaps propose`、`gaps resolve`、技能改动 | 记 3 条同类「缺关系」问题后，`gaps` 合成一组，`gaps propose` 生成的提案能被 `schema adopt --dry-run` 解析 |

### 12.8 风险

| 风险 | 影响 | 应对 |
|---|---|---|
| 多维表格不强制唯一 | 两个会话同时写入同一新对象，会建出两条相同标识的记录 | 单个进程内串行写入；`check --stale` 顺带报出重复标识，用 `merge` 处理 |
| 标识规则以后要改 | 已存的标识和新规则算出的不一致，导致对不上 | 规则写在 `ontology.json`；改规则需要重算全部标识，P4 不提供工具，当前表格为空，影响小 |
| P4a 之前写入的数据没有标识 | 按标识对齐、`get --key` 都查不到，查重退回名称比对，候选变多 | `check --backfill-keys [--type] [--dry-run]` 按 key 规则回填：只补空的、跳过已合并和算不出的（如人员没有飞书账号）；算出的标识已被占用或本次重复的不写，每组记一条「疑似重复」候选，由用户 `merge` 后再回填；溯源记「设属性 / 唯一标识 / 手工 / 自动」，来源数 +1，不刷新核实时间；run_id 为 `bfk_<类型>`，重跑幂等。2026-12-09 线上 base 实测：人员 58、PSM 114、流水线 23（名称都是数字流水线 ID，记 `id:<ID>`）、资源 205 写入，1 个人员无飞书账号跳过，无冲突 |
| 人员搜索 | 缺 `contact:user:search` 会直接失败；同名常见 | 补授权后再用；不自动挑人，进候选由用户选；外部联系人默认排除 |
| 关系核实缓存和溯源不一致 | 在飞书里手改关系不会更新缓存 | 缓存只用于标注；`check --rebuild-verified` 从溯源重建；手工加的关系按「未核实」处理，会进过期清单 |
| 单选列追加选项 | 写入不在选项里的单选值会失败 | P4a 已实测 `+field-update` 可追加（见 12.5），`provision` 自动补 |
| 调用变多、变慢 | 再确认要多写溯源；每个问题多一次 `log-question`；人员搜索多一次调用 | 再确认的溯源和缓存更新批量写；`--queries` 一次搜多个名字；单次 ingest 仍控制在 50 个对象以内 |
| 过期误报 | 稳定的事实也会定期被问 | 过期天数按关系分别设；用户确认一次就续期；只在查询碰到时问，不主动打扰 |

## 已确认决策

| 事项 | 决定 |
|---|---|
| 访问身份 | 用户身份（`--as user`） |
| 存储 | 飞书多维表格 |
| 提取来源 | 只从对话和用户的显式要求提取，暂不接其他来源 |
| 自动写入阈值 | 0.8 |
| 提取后提示 | 每次写入后用一句话告诉用户记了什么、哪些进了候选 |
| 领域 schema | 人员 / PSM / 部署流水线 / 依赖资源 / 待办，见 6.1 节 |
| P4 范围 | 唯一标识、时效性（只基于对话）、问题采集，顺序为唯一标识 → 时效性 → 问题采集，见第 12 节 |
| 资源唯一标识 | `类型:标识`，环境不进标识 |
| 变更和删除 | 解除关系、替换、改状态默认进候选，用户确认后执行 |
