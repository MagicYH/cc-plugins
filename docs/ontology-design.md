# ontology 插件技术设计

## 结论与推荐

新建插件 `plugins/ontology`，用飞书多维表格存一份 Palantir 式的 ontology（本体：业务对象、属性和对象之间的关系），让 Claude 能查询它，并在合适的时候从对话和群消息里自动提取实体和关系、去重后写进去。方案分五部分：

1. **结构由 `ontology.json` 定义，自动生成表**：每个对象类型一张表，属性对应字段，关系对应双向关联字段。每个对象有一个全局稳定 ID `oid`，不依赖飞书的 record_id。
2. **检索交给 CLI**：提供 `get`、`search`、`traverse` 三个命令。飞书不支持 join，多跳查询由 CLI 在本地逐跳完成。
3. **提取由 Claude 完成，CLI 负责把关**：Claude 产出结构化 JSON，`ontology ingest` 负责校验、查重、按置信度分流，然后写入。置信度高的直接写进对象表；拿不准的进「候选」表，等人确认。
4. **提取只在值得的时候触发**：由技能描述引导 Claude 在对话里出现可沉淀的事实时主动调用，也支持显式命令；二期再接 feishu-inbox 的群摘要做批量提取。**不在每轮 Stop 钩子里跑**，理由见 4.1 节。
5. **管理靠规则兜底**：查重时同时比对名称和别名；合并采用软合并，不删记录；每次写入都在「溯源」表记下来源和原文。提取过程不能自己新建类型或属性，只能写进「schema 提案」表，由人决定是否采纳。

第一期只做对象、关系、提取和管理，Action（带校验的业务操作）放到二期。实现沿用仓库的现有约定：Node >= 20 ESM、零依赖、node:test，通过 lark-cli 访问飞书。飞书访问层复用 feishu-inbox 的 `lib/lark.js` 和 `lib/table.js`，建表复用 `lib/provision.js` 的「缺什么补什么」逻辑。

```mermaid
flowchart LR
    subgraph 来源
      A1[对话]
      A2[群摘要<br/>二期]
      A3[用户显式要求]
    end
    A1 & A2 & A3 --> X[Claude 提取<br/>ontology-extract 技能]
    X -->|实体 JSON| R[ontology resolve<br/>查重候选]
    R --> X
    X -->|提取结果 JSON| I[ontology ingest<br/>校验 / 分流 / 写入]
    I -->|高置信| O[(对象表<br/>人员 / 项目 / 系统 / 决策)]
    I -->|低置信或有歧义| C[(候选表)]
    I -->|超出 schema| P[(schema 提案表)]
    I --> V[(溯源表)]
    C -->|ontology-review 人工确认| O
    P -->|人工采纳后 provision| O
    Q[ontology-query 技能] -->|get / search / traverse| O
```

## 1. 背景与要解决的问题

用户在飞书里同时推进很多项目，人员、系统和决策散落在各个群和对话里，问「支付重构依赖哪些系统、谁负责」这类问题时只能翻聊天记录。要解决的、不可再拆的问题有三个：

- **存**：把「谁、什么、彼此什么关系」存成结构化数据，人在飞书里能直接看、直接改。
- **查**：Claude 能按名称找到对象，并沿着关系走多步。
- **长**：数据能从日常对话里持续长出来，又不能被重复的、错误的条目污染。

硬约束：

- **存储只能是飞书多维表格，访问只能经 lark-cli**：仓库现有插件都这样做，没有 SDK，也没有 MCP。
- **多维表格不支持 join，也没有事务**：一次只能读写一张表，多张表的写入可能只写进了一部分。
- **同一张表并发写会报 1254291**（feishu-inbox `lib/table.js` 的实测结论），所以只能串行写。
- **只有 Claude 能做提取**：插件零依赖，不另外调用模型，CLI 里不做自然语言理解。

不属于硬约束、只是取舍的：「每个类型一张表」（也可以只用一张通用对象表，见第 3 节）；用户身份还是 bot 身份（见待确认决策）。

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
| 做法 | 人员、项目各一张表，关系用关联字段 | 类型表、属性定义表、对象表（属性存成 JSON）、关系表 |
| 在飞书里能否直接看懂 | 能，每列就是一个属性，关系可以点开 | 不能，属性是一段 JSON，关系表只有 ID |
| 修改 schema | 要建字段（`provision` 自动完成） | 只加一行，不用建字段 |
| 字段类型校验 | 飞书按字段类型校验 | 全靠 CLI |
| 多跳查询 | 关联字段直接给出 record_id | 每一跳都要筛关系表 |

推荐 A。选多维表格的主要理由就是人能直接看、直接改，B 恰恰放弃了这一点。A 的代价是改 schema 时要建字段，但这件事 `provision` 本来就要做，而且只增不删。

## 4. 主流程

### 4.1 什么时候提取

| 触发方式 | 做法 | 一期 |
|---|---|---|
| 主动提取 | `ontology-extract` 技能的 description 写明：对话里出现已定义类型的**新对象、新关系或属性变化**，而且是事实而不是猜测（例如「支付重构下周由李雷接手」）时调用 | 是 |
| 显式要求 | 用户说「记一下」「把这些人和项目存进 ontology」 | 是 |
| 批量提取 | 读 feishu-inbox「群摘要」表里新增的行，逐条提取 | 二期 |
| 每轮 Stop 钩子 | 不采用 | — |

不在每轮 Stop 钩子里跑，原因有三个：

- **成本**：Stop 钩子要通过 `decision: block` 让 Claude 再跑一轮，每轮对话的开销都会翻倍，而绝大多数轮次里没有值得沉淀的东西。
- **准确率**：脱离用户意图、轮轮都提取，会把闲聊、假设和中途推翻的说法写进去，污染比遗漏更难清理。
- **打扰**：被强制续跑的那一轮会出现在对话里，用户每轮都要看一段和当前任务无关的输出。

主动提取的召回率不如钩子高，靠两点补：显式命令兜底；二期按群摘要定期批量提取。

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

举例：用户在对话里说「支付重构依赖风控网关，李雷是负责人，以后对接找他」。Claude 读 schema，找到 `Project`、`System`、`Person` 三个类型和 `dependsOn`、`owns` 两个关系。`resolve` 返回：「支付重构」与已有的 `prj_k3m9x2a7` 完全相同（匹配分 1.0）；「风控网关」与已有的「风控网关服务」相似（0.6）；「李雷」没有匹配。Claude 判断风控网关就是 `sys_p8d2q1c4`，李雷是新对象，于是调用 `ingest`。

### 4.3 写入规则

`ingest` 对每个对象和关系按下表处理，规则写在代码里：

| 情况 | 触发条件 | 处理 | 结果 |
|---|---|---|---|
| 直接写入 | 类型和属性都在 schema 里；置信度 ≥ 阈值（默认 0.8）；`match` 是已有 oid，或者是 `new` 且 CLI 查不到完全相同的名称或别名 | 新建或更新对象，记一条溯源 | 写进对象表 |
| 强制进候选 | Claude 标了 `new`，但 CLI 查到同类型下有完全相同的名称或别名 | 不新建 | 进候选表，原因是「疑似重复：prj_k3m9x2a7」 |
| 低置信 | 置信度 < 阈值 | 不写对象表 | 进候选表 |
| 属性冲突 | 已有对象的属性有值，提取到的新值和它不同 | 不覆盖 | 进候选表，附上旧值和新值 |
| 关系端点未落地 | 关系的任一端进了候选，或者引用的 oid 不存在 | 不写关系 | 关系也进候选，和端点一起审核 |
| 超出 schema | 类型、属性或关系不在 `ontology.json` 里 | 拒绝写入这一项 | 返回 `schema_violation`；Claude 应改写成 `schema_proposals` 项 |
| schema 提案 | 输入里带 `schema_proposals` | 写进提案表，状态为「待处理」 | 不改 schema，也不建字段 |

属性只填空不覆盖，关系只增不删。删除和改错一律走人工（直接在飞书里改，或者 `ontology review` 拒绝候选）。这样自动写入最坏只会多出一条数据，不会抹掉正确的数据。

## 5. 管理：查重、合并、溯源

### 5.1 查重（resolve）

`resolve` 只给候选和分数，不下结论：

1. **归一化**：NFKC 全角转半角、转小写、去掉空格和标点，例如「风控 网关（服务）」变成「风控网关服务」。
2. **完全匹配**：归一化后的名称和同类型对象的名称或任一别名相同，记 1.0 分。
3. **相似匹配**：字符二元组的 Jaccard 相似度，例如「风控网关」和「风控网关服务」的二元组分别是 3 个和 5 个，共有 3 个，得 3/5 = 0.6；只返回 ≥ 0.6 的前 5 个。
4. 只在同一类型内比较，`Person` 的「支付」不会匹配到 `Project` 的「支付重构」。

数据从对应类型表全量读出（每页 200 条）。一万条约 50 次请求，一期可以接受；二期加本地索引缓存（见第 10 节）。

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
3. 把指向被合并对象的关系改为指向保留对象（逐个改关联字段，飞书自动同步反向字段）。
4. 被合并对象的「状态」改为「已合并」，「合并到」填保留对象的 oid。**不删记录。**
5. 记一条溯源，操作为 `merge`。

`get prj_old` 会自动跟随「合并到」，返回保留的对象并加一条提示；`search` 和 `traverse` 默认跳过已合并的对象。

### 5.3 溯源和置信度

关联字段本身挂不上「来源」，所以溯源单独建一张表。每次写入属性、写入关系或合并，都追加一行，记下来源（对话、群摘要、手工）、来源链接、原文摘录、置信度、写入方式（自动写入或人工采纳）和 run_id。对象表上的「置信度」取所有支撑它的溯源记录里的最大值，「来源数」是溯源记录的条数。用户问「这个关系是哪来的」时，`get <oid> --provenance` 直接列出原文。

## 6. 数据结构

### 6.1 `ontology.json`

放在 `~/.config/ontology/ontology.json`（可用 `ONTOLOGY_SCHEMA` 指定），插件自带示例 `config/ontology.example.json`。类型和关系的 key 用英文，CLI 和 JSON 里都用 key；`name` 是飞书里显示的表名和列名。

```json
{
  "base_name": "Ontology",
  "types": {
    "Person":   { "name": "人员", "prefix": "per", "properties": {
      "title": { "name": "职责", "type": "text" },
      "feishu_user": { "name": "飞书账号", "type": "user", "multiple": false } } },
    "Project":  { "name": "项目", "prefix": "prj", "properties": {
      "status": { "name": "状态", "type": "select", "options": ["进行中", "已上线", "暂停"] },
      "goal": { "name": "目标", "type": "text" } } },
    "System":   { "name": "系统", "prefix": "sys", "properties": {
      "repo": { "name": "代码仓库", "type": "text", "style": { "type": "url" } } } },
    "Decision": { "name": "决策", "prefix": "dec", "properties": {
      "decided_at": { "name": "决策日期", "type": "datetime" },
      "content": { "name": "内容", "type": "text" } } }
  },
  "links": {
    "worksOn":   { "from": "Person",   "to": "Project", "name": "参与项目", "inverse": "hasMember",   "inverse_name": "成员" },
    "dependsOn": { "from": "Project",  "to": "System",  "name": "依赖系统", "inverse": "usedBy",      "inverse_name": "被依赖于" },
    "owns":      { "from": "Person",   "to": "System",  "name": "负责系统", "inverse": "ownedBy",     "inverse_name": "负责人" },
    "decidedIn": { "from": "Decision", "to": "Project", "name": "所属项目", "inverse": "hasDecision", "inverse_name": "决策" }
  }
}
```

`provision` 会把每个 link 建成 `from` 表上的双向关联字段（`"type": "link", "bidirectional": true, "link_table": <to 表 id>, "bidirectional_link_field_name": inverse_name`），飞书自动在 `to` 表生成反向列。`traverse` 的路径里正反两个方向的名字都能用，例如 `hasMember` 等价于沿 `worksOn` 反向走。

### 6.2 对象表

每个类型一张表。主字段固定为「名称」，后面依次是 schema 里定义的属性、关系，再加 8 个系统字段：

| 列名 | 类型 | 说明 |
|---|---|---|
| 名称 | 文本（主字段） | 显示名 |
| oid | 文本 | 全局稳定 ID：类型前缀加 8 位 base36，例如 `prj_k3m9x2a7`。创建后不变，CLI 一律以它为主键 |
| 别名 | 文本 | 多个别名用换行分隔，查重时参与匹配 |
| 状态 | 单选 | 有效 / 已合并 |
| 合并到 | 文本 | 已合并时填保留对象的 oid |
| 置信度 | 数字 | 0～1，人工采纳的记 1 |
| 来源数 | 数字 | 溯源记录条数 |
| 创建时间 | 创建时间（自动） | |
| 更新时间 | 修改时间（自动） | |

oid 不直接用 record_id，因为 record_id 只在一张表内唯一，换表或迁移就会变；oid 带类型前缀，看到 ID 就知道去哪张表查。

### 6.3 系统表

**候选**：等待人工确认的对象、属性和关系。

| 列名 | 类型 | 说明 |
|---|---|---|
| 摘要 | 文本（主字段） | 例如「新建 人员：李雷」「关系 支付重构 —依赖系统→ 风控网关」 |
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
| 提案 | 文本（主字段） | 例如「新增类型 客户」「人员 新增属性 所在城市」 |
| 种类 | 单选 | 新类型 / 新属性 / 新关系 |
| 定义 | 文本 | 可以直接合进 `ontology.json` 的 JSON 片段 |
| 理由 | 文本 | |
| 例子 | 文本 | 触发这条提案的原文，至少一条 |
| 出现次数 | 数字 | 同一提案再出现时加 1，不重复建行 |
| 状态 | 单选 | 待处理 / 已采纳 / 已拒绝 |

**溯源**：

| 列名 | 类型 | 说明 |
|---|---|---|
| 摘要 | 文本（主字段） | 例如「prj_k3m9x2a7.dependsOn += sys_p8d2q1c4」 |
| oid | 文本 | 被写入的对象 |
| 操作 | 单选 | 新建 / 设属性 / 加关系 / 合并 / 采纳候选 |
| 字段 | 文本 | 属性或关系的 key |
| 值 | 文本 | |
| 来源类型 | 单选 | 对话 / 群摘要 / 手工 |
| 来源链接 | 文本（URL） | 群消息链接；对话来源为空 |
| 原文摘录 | 文本 | |
| 置信度 | 数字 | |
| 写入方式 | 单选 | 自动 / 人工采纳 |
| run_id | 文本 | |
| 时间 | 创建时间（自动） | |

### 6.4 本地配置

`~/.config/ontology/config.json`（可用 `ONTOLOGY_CONFIG` 指定）记录 base_token、链接，以及每张表的 table_id 和「key → 字段 ID」映射，结构和 feishu-inbox 的配置相同。另外记录 `auto_accept_threshold`（默认 0.8）。

## 7. CLI 命令

所有命令输出 `{"ok": true, "data": ...}` 或 `{"ok": false, "error": {"code", "message"}}`，和现有插件一致。

| 命令 | 作用 | 一期 |
|---|---|---|
| `ontology init [--bind 链接]` | 新建或绑定 base，按 schema 建表，写配置 | 是 |
| `ontology provision` | schema 改过后补建表和字段（只增不删；同名不同类型时报错） | 是 |
| `ontology schema` | 输出当前 schema，供 Claude 提取前读取 | 是 |
| `ontology get <oid> [--provenance]` | 读一个对象：属性、各关系的 oid 和名称；已合并时跟随到保留对象 | 是 |
| `ontology search --type Project [--q 支付] [--where status=进行中] [--limit 20]` | `--q` 按名称和别名在本地打分；`--where` 用服务端 `==` 精确筛选 | 是 |
| `ontology traverse <oid> --path dependsOn.ownedBy [--limit 50]` | 沿关系逐跳走，返回每一跳的对象 | 是 |
| `ontology resolve --json '[{"type":"System","name":"风控网关","aliases":[]}]'` | 每个实体返回最多 5 个候选和匹配分 | 是 |
| `ontology ingest --file 路径 [--dry-run]` | 校验、查重、分流、写入；`--dry-run` 只返回计划，不写 | 是 |
| `ontology review [--run 运行ID]` | 列出待确认的候选 | 是 |
| `ontology accept <候选record_id>...` / `reject ...` | 采纳（按「内容」写入，置信度记 1）或拒绝 | 是 |
| `ontology merge <oid> --into <oid>` | 软合并 | 是 |
| `ontology proposals` | 列出待处理的 schema 提案 | 是 |
| `ontology schema adopt <提案record_id>` | 把提案合进 `ontology.json` 并执行 provision；只在用户明确要求时调用 | 是 |

`traverse` 的执行过程：从起点读出关联字段里的 record_id 列表，按目标表分组，用 `+record-list --filter-json` 加 OR 条件一次取回这一跳的所有对象，再走下一跳。每跳最多保留 `--limit` 个对象，防止数据量爆炸。举例：`traverse prj_k3m9x2a7 --path dependsOn.ownedBy` 第一跳拿到「风控网关」「账务核心」，第二跳拿到它们的负责人「李雷」「韩梅梅」。

`ingest` 的输入（`/tmp/extract.json`）：

```json
{
  "source": { "kind": "对话", "url": null, "excerpt_default": null },
  "objects": [
    { "ref": "o1", "type": "Project", "name": "支付重构", "match": "prj_k3m9x2a7", "confidence": 0.95,
      "evidence": "支付重构依赖风控网关" },
    { "ref": "o2", "type": "System", "name": "风控网关", "match": "sys_p8d2q1c4", "confidence": 0.9,
      "evidence": "支付重构依赖风控网关" },
    { "ref": "o3", "type": "Person", "name": "李雷", "aliases": ["Lei Li"], "match": "new",
      "properties": { "title": "支付重构负责人" }, "confidence": 0.9,
      "evidence": "李雷是负责人，以后对接找他" }
  ],
  "links": [
    { "type": "dependsOn", "from": "o1", "to": "o2", "confidence": 0.9, "evidence": "支付重构依赖风控网关" },
    { "type": "owns", "from": "o3", "to": "o2", "confidence": 0.6, "evidence": "李雷是负责人" }
  ],
  "schema_proposals": []
}
```

输出：

```json
{
  "ok": true,
  "data": {
    "run_id": "ing_20261207_1530_x7",
    "written": { "objects": [{ "ref": "o3", "oid": "per_q2w8e4r1", "created": true }], "links": 1 },
    "candidates": [{ "ref": "link#2", "reason": "低置信", "record_id": "recv9a1B" }],
    "rejected": []
  }
}
```

第二条关系（李雷负责的是项目还是风控网关？）置信度 0.6，进了候选，等用户确认。

## 8. 技能

| 技能 | 什么时候用 | 关键规则 |
|---|---|---|
| `ontology-query` | 用户问「谁负责」「依赖什么」「和 X 相关的有哪些」 | 先 `search` 找 oid，再 `get` 或 `traverse`；回答时附上 oid，方便追问 |
| `ontology-extract` | 4.1 节的主动提取和显式要求 | 先 `schema` 再 `resolve` 再 `ingest`；`evidence` 必须是原文；不确定就压低置信度，不要编；超出 schema 的写进 `schema_proposals`；写完用一句话告诉用户记了什么、哪些进了候选 |
| `ontology-review` | 用户说「看看待确认的」「合并这两个」 | 把候选逐条或按 run 列给用户，由用户决定采纳、拒绝还是合并；不替用户批量采纳 |
| `ontology-setup` | 首次使用、修改 schema、采纳提案 | `init`、`provision`、`schema adopt`；只有这个技能可以改 schema |

## 9. 目录结构

```
plugins/ontology/
├── .claude-plugin/plugin.json
├── bin/ontology
├── config/
│   ├── ontology.example.json   # 示例 schema（人员/项目/系统/决策）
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
| 没有事务 | `ingest` 写到一半失败，会出现「对象已写、关系没写」 | 固定写入顺序：对象 → 关系 → 溯源。重跑同一个文件是幂等的：已有 oid 只填空属性，关系取并集。输出里列出失败项 |
| 同表并发写报 1254291 | 并行写入会失败 | 所有写入串行；批量新建每批最多 200 条 |
| API 调用频率限制 | 大批量提取或合并时被限流 | 遇到限流错误码后退避重试 3 次；二期批量提取时每批控制在 50 个对象以内 |
| 单表行数上限 | 对象太多时写不进去 | 定位是几百到几万个对象的个人或团队知识库；具体上限跟版本有关，需要核实 |
| 查重需要全表读取 | 对象一多，`resolve` 和 `search --q` 就慢 | 二期加本地索引缓存（`~/.cache/ontology/<类型>.json`，按「更新时间」增量刷新） |
| 人在飞书里直接改了数据 | 例如手动删行导致关系悬空、手动改名后别名没同步 | 删了的对象 `get` 返回 not_found；手动修改视为人工确认，不回滚 |
| 提取质量 | 错的事实被自动写入 | 阈值默认 0.8；属性只填空；冲突一律进候选；有溯源可查可改 |

## 11. 实施计划

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 实测 | 用测试账号确认下面「未验证项」里的 lark-cli 行为 | 每一项有结论，写进代码注释 |
| P1 存储和检索 | schema、init/provision、get/search/traverse、query 技能 | 用示例 schema 建出 4 张对象表和 3 张系统表，traverse 两跳正确 |
| P2 提取和管理 | resolve、ingest、候选、溯源、review/accept/reject、merge、extract/review 技能 | 4.3 节表格里的每种情况都有单元测试；在真实对话里端到端跑通一次 |
| P3 schema 演进 | proposals、schema adopt、setup 技能 | 采纳一条「新属性」提案后，字段自动建好 |
| P4 批量和性能 | 从群摘要批量提取（读 feishu-inbox 配置里的「群摘要」表，按生成时间记水位线）、本地索引缓存 | 100 条摘要批量提取不触发限流 |
| P5 Action | 带前置校验的业务操作，例如「项目上线」要求所有依赖系统都有负责人 | 另写设计 |

### 未验证项

以下 lark-cli 行为仓库里没有实测记录，本容器里也没有 lark-cli，P0 需要逐项确认：

1. **跨表的双向关联**：botmux-extend 只验证过关联**本表**的字段（`link_table` 为自身 table_id）。`link_table` 指向另一张表、同时 `bidirectional: true` 时，反向列能否自动建在目标表上，还不确定。不行的话退回成：两边各建一个单向关联，由 CLI 同时写两边。
2. **关联字段的筛选**：已实测 `intersects` 可以按关联字段筛选；`traverse` 需要的「按多个 record_id 取记录」，打算用 `+record-list` 加 OR 条件实现，或者用 `+record-get` 传多个 `--record-id`，两种都没测过。
3. **文本模糊筛选**：只实测过 `==`。如果服务端支持 `contains`，`search --q` 可以先在服务端粗筛，减少全表读取。
4. **批量更新和删除**：仓库里只用过 `+record-batch-create` 和单条 `+record-upsert`。合并时要逐条改关联，有没有批量更新命令决定了合并的速度。设计上不依赖删除。
5. **单表行数和调用频率的具体上限**。

## 待确认决策

1. **身份**：用用户身份（`--as user`，同 feishu-inbox，数据归个人，便于以后接群摘要），还是 bot 身份（同 botmux-extend，多个 bot 可以共用）？建议用用户身份。
2. **提取来源**：一期只从对话和显式要求提取；二期接 feishu-inbox 群摘要。还有没有别的来源，比如飞书文档、会议纪要？
3. **自动写入阈值**：默认 0.8。想更谨慎可以设为 1.0，也就是全部进候选、全部人工确认。
4. **示例 schema**：文中用的是 人员 / 项目 / 系统 / 决策 4 个类型和 4 种关系。请给出你实际要用的领域，作为第一版的 `ontology.example.json`。
5. **提取后是否提示**：每次自动写入后，是用一句话告诉你，还是静默写入、只在问起时说？建议用一句话告诉。
