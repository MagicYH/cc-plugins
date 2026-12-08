# ontology

Palantir 式 ontology：用飞书多维表格存人员、PSM、部署流水线、依赖资源、待办及其关系，Claude 可以按名称检索、沿关系多跳查询（例如「这个库出问题会影响哪些服务」），并从对话里提取实体和关系、查重后写入。以**用户本人身份**读写表格。设计见 [docs/ontology-design.md](../../docs/ontology-design.md)。

当前版本（P3）实现存储、检索、提取和管理：置信度够的直接写入，拿不准的进「候选」表等人确认，超出 schema 的进「schema 提案」表，可一键采纳；每次写入记溯源。

## 组成

| 组成 | 作用 |
| --- | --- |
| `bin/ontology` | 命令行工具：建表、检索、多跳查询、查重、写入、候选审核、合并。插件安装后自动加入 PATH |
| `ontology-query` 技能 | 回答「谁负责」「依赖什么」「影响哪些服务」这类问题 |
| `ontology-extract` 技能 | 对话里出现新对象、新关系或属性变化时提取并写入，写完用一句话告诉用户 |
| `ontology-review` 技能 | 审核候选（采纳 / 拒绝）、合并重复对象、查看和采纳 schema 提案 |
| `ontology-setup` 技能 | 首次建表、schema 改动后补建、绑定已有表格、采纳 schema 提案 |
| `config/ontology.example.json` | 示例 schema，`init` 时复制到 `~/.config/ontology/ontology.json` |
| `config/system-tables.json` | 对象表的系统列，以及候选、schema 提案、溯源三张系统表的模板 |

## 安装与授权

1. Node.js >= 20，无第三方依赖。
2. 安装 lark-cli 并以用户身份登录：

   ```bash
   npm install -g @larksuite/cli
   lark-cli config init
   lark-cli auth login --scope "base:app:create base:table:read base:table:create base:table:update base:field:read base:field:create base:field:update base:view:write_only base:record:read base:record:create base:record:update"
   ```

3. 初始化：`ontology init`，输出里的 `url` 是表格链接。

## 命令

所有命令输出 JSON：成功 `{"ok": true, "data": {...}}`；失败 `{"ok": false, "error": {"code", "message"}}`，退出码 1。

| 命令 | 作用 |
| --- | --- |
| `init [--bind <链接或token>] [--name <名称>]` | 没有 schema 时复制示例；新建、绑定或复用多维表格，按 schema 建表，写配置。可重复执行 |
| `provision` | schema 改过后补建表和字段（只增不删；同名不同类型报错） |
| `schema` | 输出 schema 和每个类型上可走的关系（步） |
| `schema adopt <提案record_id>... [--dry-run]` | 采纳 schema 提案：备份并合进 `ontology.json`，补建表和字段，提案改为已采纳；失败时回滚 `ontology.json`。`--dry-run` 只返回改动和建表计划 |
| `schema reject <提案record_id>...` | 拒绝 schema 提案 |
| `get <oid> [--provenance]` | 读一个对象的属性和关系；已合并的跟随到保留对象；`--provenance` 列出溯源 |
| `search --type <类型> [--q <关键词>] [--where <属性=值,...>] [--limit 20]` | 按名称和别名搜索（服务端子串粗筛 + 本地打分），按属性精确筛选 |
| `traverse <oid> --path <步.步...> [--limit 50]` | 沿关系逐跳走，例如 `usedBy.calledBy`、`calls.dependsOn` |
| `resolve --json '[{"type","name","aliases"}]'` | 查重：每个实体返回同类型里最多 5 个相似对象和匹配分（也可用 `--file`） |
| `ingest --file <提取结果.json> [--dry-run]` | 校验、查重、按置信度（默认阈值 0.8）分流后写入，记溯源；`--dry-run` 只返回计划。重跑同一输入是幂等的 |
| `review [--run <run_id>]` | 列出待确认的候选 |
| `accept <候选record_id>... [--as <oid>]` | 采纳候选（置信度记 1）；`--as` 把疑似重复的对象候选并入已有对象 |
| `reject <候选record_id>...` | 拒绝候选 |
| `merge <oid> --into <oid>` | 软合并：引用改指向保留对象，别名和空属性并入，冲突进候选，不删记录 |
| `proposals` | 列出待处理的 schema 提案 |

## 数据模型

- 每个类型一张表，主字段是「名称」；系统列：oid（`<前缀>_<8 位>`，如 `psm_k3m9x2a7`）、别名（换行分隔）、记录状态（有效 / 已合并）、合并到、置信度、来源数、创建时间、更新时间。
- 跨表关系建成双向关联，飞书自动生成反向列；同表关系（PSM 的 `calls`）只建单向关联，反向 `calledBy` 由 CLI 筛选。
- 系统表：候选（等人确认的对象、属性、关系）、schema 提案、溯源（每次写入的来源、原文、置信度、写入方式）。
- 写入规则：属性只填空不覆盖，关系只增不删；新对象和已有对象名称或别名完全相同时进候选；限流（99991400 / HTTP 429）时自动退避重试 3 次。
- 改 schema：采纳提案用 `ontology schema adopt`；其他改动编辑 `~/.config/ontology/ontology.json`，再执行 `ontology provision`。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `ONTOLOGY_SCHEMA` | schema 路径，默认 `~/.config/ontology/ontology.json` |
| `ONTOLOGY_CONFIG` | 配置路径，默认 `~/.config/ontology/config.json` |
| `ONTOLOGY_LARK_BIN` | lark-cli 路径，默认 `lark-cli` |

## 测试

```bash
npm test
```
