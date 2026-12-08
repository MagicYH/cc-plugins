---
name: ontology-query
description: 查询 ontology（飞书多维表格里的人员、PSM、部署流水线、依赖资源、待办及其关系）。用户问"谁负责 X""X 依赖哪些资源/调用哪些下游""这个库/Redis 出问题会影响哪些服务""X 的上游是谁""X 有哪些待办""和 X 相关的有哪些"时使用。
---

# 查询 ontology

所有命令输出 JSON：成功 `{"ok": true, "data": ...}`，失败 `{"ok": false, "error": {"code", "message"}}`。命令报 `not_initialized` 或 `config_incomplete` 时转 `ontology-setup` 技能。

## 流程

1. **不确定有哪些类型和关系时**，先 `ontology schema`：`data.steps.<类型>` 列出该类型上可走的步（正向用关系名，反向用反向名）。示例 schema 的步：
   - 人员：`owns`（负责的 PSM）、`todos`（待办）
   - PSM：`ownedBy`（负责人）、`calls`（调用的下游）、`calledBy`（上游调用方）、`deployedBy`（部署流水线）、`dependsOn`（依赖资源）、`psmTodos`（相关待办）
   - 部署流水线：`deploys`（所属 PSM）
   - 依赖资源：`usedBy`（依赖它的 PSM）、`resourceTodos`（相关待办）
   - 待办：`assignedTo`（处理人）、`concerns`（关联 PSM）、`concernsResource`（关联资源）
2. **先找到对象的 oid**：知道完整标识时直接 `ontology get --key <类型>:<标识>`（如 `get --key PSM:payment.core.api`、`get --key Resource:mysql:payment_db`，大小写不敏感）；否则 `ontology search --type <类型> --q <名称或别名片段>`。
   - 结果按 `score` 降序，1 表示名称或别名完全相同。多个结果都像时，把候选列给用户确认，不要自己挑。
   - 按属性筛：`--where status=在线` 或 `--where kind=RPC,status=在线`（只支持文本、数字、单选属性）。
   - 资源名称约定为 `类型:标识`，例如 `mysql:payment_db`，搜 `payment_db` 即可。
3. **看一个对象**：`ontology get <oid>`，返回属性和每个关系两端的 `{oid, name, verified_at, stale?}`。已合并的对象会跟随到保留对象，`merged_from` 列出原 oid。用户问"这条是哪来的"时加 `--provenance`，列出溯源原文。
4. **多跳查询**：`ontology traverse <oid> --path <步.步...> [--limit 50]`。每一跳返回 `objects`，每个对象的 `from` 是上一跳里指向它的对象，`edges` 是到达它的每条关系的核实时间；`truncated` 为 true 时说明被 `--limit` 截断。常用路径：
   - 资源出问题影响哪些服务：`traverse <资源oid> --path usedBy.calledBy`（依赖它的 PSM，以及这些 PSM 的上游）
   - 服务的下游依赖了什么：`traverse <psm oid> --path calls.dependsOn`
   - 某人负责的服务的上游找谁：`traverse <人员oid> --path owns.calledBy.ownedBy`

## 时效性

`get`、`search`、`traverse` 的对象和关系都带 `verified_at`（最后一次被确认的时间）；超过过期天数的带 `stale: {"age_days", "ttl_days"}`，从没核实过的带 `stale: {"unverified": true}`。

- 回答用到的事实有 `stale` 时，照常回答，并在答案后面**顺带问一句**，例如：「李雷负责 payment.core.api 是 129 天前确认的，现在还是他吗？」一次回答最多问 1～2 条最关键的，不要逐条盘问；`unverified` 的不用每次都问，用户关心这条时再问。
- 用户的回答交给 `ontology-extract` 技能处理：
  - 确认「还是」→ 用户明确确认，直接 `ontology confirm --json '[{"link": "owns", "from": "per_...", "to": "psm_..."}]'`（对象用 `{"oid": ...}`），刷新核实时间。
  - 否认或给出新情况（「不是了，转给李四了」）→ 按 `ontology-extract` 的变更操作（`ops`）写入。
- 用户没理会这个问题就算了，不要追问。

## 回答

- 结论先行，附上对象的 oid，方便用户追问。
- 查不到就直说没查到，不要编；ontology 里只有记录过的事实，可能不全。
- 除了用户明确回答核实问题时的 `confirm`，不要在查询时写入或修改数据。
