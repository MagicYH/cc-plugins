---
name: ontology-setup
description: 初始化或更新 ontology 用的飞书多维表格：首次使用时建表，schema（~/.config/ontology/ontology.json）改过后补建表和字段，或绑定已有的 ontology 表格。用户说"初始化 ontology""建 ontology 表""改了 schema""绑定 ontology 表格"，或 ontology 命令报 not_initialized / config_incomplete / invalid_schema 时使用。
---

# 配置 ontology

所有命令输出 JSON：成功 `{"ok": true, "data": ...}`，失败 `{"ok": false, "error": {"code", "message"}}`。

## 前置条件

- Node.js >= 20；lark-cli 已安装并以用户身份登录（`lark-cli auth status` 里 `identities.user.available` 为 true），授权多维表格的建表、字段、记录读写 scope（见插件 README）。

## 流程

1. **首次使用**：`ontology init`。
   - 没有 `~/.config/ontology/ontology.json` 时会复制插件自带的示例 schema（人员 / PSM / 部署流水线 / 依赖资源 / 待办），`schema_created` 为 true。
   - 新建多维表格（`action: created`），建 5 张对象表和 候选 / schema 提案 / 溯源 / 问题记录 4 张系统表，配置写入 `~/.config/ontology/config.json`。把 `data.url` 告诉用户。
   - 本地已有配置时复用原表格（`action: reused`），不会重复新建。
2. **用户已有 ontology 表格**（换机器、云端容器里配置丢了）：`ontology init --bind <表格链接>`（`action: bound`），按 schema 补齐缺的表和列。
3. **schema 改过后**（用户明确要求改 `ontology.json`）：先改文件，再 `ontology provision`，`data.created` 列出新建的表和列。只增不删：删掉的类型、属性、关系，表格里的列会保留，需要用户在飞书里手动删。
4. **报错处理**：
   - `invalid_schema`：把 message 里的问题逐条告诉用户，改好 `ontology.json` 再执行。
   - `config_incomplete` 且提示执行 provision：schema 改过还没补建，执行 `ontology provision`。
   - `config_incomplete` 且提示「应为 xxx，实际是 yyy」或「已有列」：表格里有同名但类型不同的列，请用户改列名或改 schema，不要自动删列。
5. **采纳 schema 提案**（用户明确要求采纳某条提案时）：先 `ontology schema adopt <提案record_id>... --dry-run` 给用户看要加的定义和要建的表、列，用户确认后执行 `ontology schema adopt <提案record_id>...`。它会备份 `ontology.json`（`ontology.json.bak.<时间戳>`）、合并定义、补建表和列，并把提案改为已采纳；失败时自动回滚 `ontology.json`。不要用它之外的方式替用户改 schema。

## 注意

- 只在用户明确要求时修改 `ontology.json`。
- 不要删除表、列或记录。
- 提醒用户：换机器时把 `~/.config/ontology/` 一起带走，或用 `ontology init --bind <链接>` 重新绑定。
