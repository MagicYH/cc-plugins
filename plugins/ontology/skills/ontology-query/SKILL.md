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
   - 按属性筛：`--where status=在线` 或 `--where kind=RPC,status=在线`（只支持文本、数字、单选 / 多选属性）。多选属性（PSM 的 `idc`、`region`）按「包含」筛：`--where idc=lf` 找部署在 lf 的 PSM，`--where region=i18n-bd` 找 i18n-bd 的。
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

## 记录问题

每回答完一个用户问题（核实时间的追问、用户对核实问题的回答不算），调用一次 `ontology log-question`，用来统计 ontology 答不上来的问题：

```bash
ontology log-question --json '{
  "question": "mysql:payment_db 出问题会影响哪些服务？",
  "path": ["get --key Resource:mysql:payment_db", "traverse res_p8d2q1c4 --path usedBy.calledBy"],
  "result": "部分回答",
  "gap": {"kind": "缺数据", "oid": "psm_k3m9x2a7", "field": "calledBy", "note": "payment.core.api 没有登记上游"},
  "objects": ["res_p8d2q1c4", "psm_k3m9x2a7"]
}'
```

- `question` 写用户原话；`path` 写用到的命令，一条一项；`objects` 写涉及的 oid。只记这些，不记对话里的其他内容。
- `result`：已回答 / 部分回答 / 无法回答。如实填，查不全就是「部分回答」。
- 没答全时 `gap` 必填，选主要的一个缺口，其余写进 `gap.note`：
  - 缺类型：ontology 里没有这类东西，`{"kind": "缺类型", "hint": "告警"}`
  - 缺关系：类型有、但没有这种关系（缺属性也记这一类，hint 写属性名），`{"kind": "缺关系", "from": "PSM", "to": "Alert", "hint": "触发告警"}`；`from`、`to` 用类型 key，新类型用你起的 key
  - 缺数据：schema 里有这个关系或属性，但这个对象上是空的，`{"kind": "缺数据", "oid": "psm_...", "field": "calledBy"}`；`field` 用步名或属性 key
- 已回答时不要填 `gap`。
- 记录失败（报错）不影响回答，不用告诉用户，也不要重试。

## 回答

- 结论先行，附上对象的 oid，方便用户追问。
- 查不到就直说没查到，不要编；ontology 里只有记录过的事实，可能不全。
- 除了用户明确回答核实问题时的 `confirm` 和每个问题的 `log-question`，不要在查询时写入或修改数据。
