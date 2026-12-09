---
name: ontology-review
description: 审核 ontology 的待确认候选（含变更）、核实过期事实、合并重复对象、处理查询缺口、查看和采纳 schema 提案。用户说"看看待确认的""ontology 里有哪些候选""哪些信息过期了/需要核实""这两个是同一个服务，合并一下""采纳/拒绝这条""ontology 哪些问题答不上来/缺什么""有哪些 schema 提案""采纳这个提案"时使用；提取后有内容进了候选、用户要处理时也使用。
---

# 审核 ontology

所有命令输出 JSON：成功 `{"ok": true, "data": ...}`，失败 `{"ok": false, "error": {"code", "message"}}`。

**由用户决定**：逐条或按批次把候选列给用户，用户说采纳、拒绝或合并后再执行。不要替用户批量采纳。

## 候选

1. **列出**：`ontology review [--run <run_id>]`，只列状态为「待确认」的，对象在前、属性其次、关系再次、变更最后。每条有：
   - `summary`、`kind`（对象 / 属性 / 关系 / 变更）、`reason`（低置信 / 疑似重复 / 属性冲突 / 端点未落地 / 标识冲突 / 缺唯一标识 / 人员未消歧 / 变更待确认）、`suspect`（疑似的已有对象 oid）、`excerpt`（原文）、`record_id`。
   - 给用户看时写清楚：是什么、为什么进了候选、原文是什么。疑似重复的，用 `ontology get <suspect>` 把已有对象一起给用户对比。
2. **采纳**：`ontology accept <record_id>...`。置信度记 1，溯源记「人工采纳」。
   - 对象候选：按原提取内容写入。疑似重复且用户认为就是那个已有对象时，用 `accept <record_id> --as <已有 oid>` 并入已有对象（补别名和空属性）。
   - 人员未消歧：`content.people.hits` 列出了同名的人（姓名、部门、邮箱前缀、是否聊过），把它们给用户选，用户选定后 `accept <record_id> --open-id <ou_...>`；就是已有人员时用 `--as <oid>`。搜不到或搜索失败的，请用户给出 open_id 或邮箱。不带 `--open-id` / `--as` 采纳会报错。
   - 缺唯一标识：问用户补全（如资源类型），或用 `--as <oid>` 并入已有对象；用户确认就按原样新建时直接 `accept`（不带标识）。
   - 标识冲突：`content` 里有算出的 `key`、`match` 对象已有的 `existing_key` 或占用该标识的 `key_holder`。用户确认就是 `match` 那个对象时直接 `accept`（按 match 写入，标识不变）；其实是 `key_holder` 那个时用 `--as <key_holder>`。
   - 属性候选：用候选里的新值覆盖旧值。
   - 关系候选：两端都要已落地。报「端点还没落地」时，先采纳对应的对象候选；同一条命令里同时给对象和关系的 record_id 也可以，CLI 会先处理对象。
   - 变更候选（`kind` 为变更）：采纳时才执行——解除关系、替换（先解除旧的再加新的）、改状态，`result` 里写明实际做了什么；关系已经不存在或状态已经是新值时 `result.unchanged` 为 true。替换的新一端还在对象候选里时会报「还没落地」，先采纳那条对象候选。
   - 结果里 `accepted: true` 表示完成；有 `error` 的说明原因，`skipped` 表示已经处理过。
3. **拒绝**：`ontology reject <record_id>...`，只改状态，不动对象表。

## 过期事实

用户问「哪些信息过期了」「需要核实什么」时：

1. `ontology check --stale [--type <类型>] [--link <关系>] [--limit 100]`：`stale_objects` 和 `stale_links` 列出过期（`stale.age_days` 超过 `ttl_days`）和从没核实过（`stale.unverified`）的事实，未核实的排在前面；`duplicate_keys` 是唯一标识重复的对象（多维表格不强制唯一），按「合并」处理。
2. 分批（每批 5～10 条）列给用户，问哪些仍然成立：
   - 仍然成立 → `ontology confirm --json '[{"oid": ...}, {"link": "owns", "from": ..., "to": ...}]'`，刷新核实时间。
   - 不再成立的关系 → 用户明确要求后 `ontology unlink --json '[{"link": ..., "from": ..., "to": ...}]'`。
   - 有新情况（换了负责人、状态变了）→ 交给 `ontology-extract` 写成变更操作。
   - 用户说不知道的跳过，不要替用户确认。
3. 在飞书里手工改过关系、或核实时间看起来不对时，`ontology check --rebuild-verified` 从溯源表重建「关系核实」缓存。
4. `get --key` 查不到明明存在的对象、或 `check` 发现大量对象没有唯一标识（旧数据）时：先 `ontology check --backfill-keys --dry-run` 把每类型要写入、跳过、冲突的数量给用户看，用户同意后去掉 `--dry-run` 执行。回填产生的「疑似重复」候选内容是 `duplicate_key`，不能 `accept`：让用户确认是不是同一对象，是就 `merge`，然后 `reject` 这条候选、重跑回填。

## 合并

用户确认两个对象是同一个时：`ontology merge <被合并的 oid> --into <保留的 oid>`。

- 只能合并同类型。保留哪个由用户定，一般保留名称更规范的那个。
- 指向被合并对象的关系改指向保留对象，被合并对象的名称、别名和唯一标识并入保留对象的别名（保留对象的标识不变），空属性补上；被合并对象标记为「已合并」，不删记录，`get` 它会跳到保留对象。
- 两边属性不同的进属性候选（结果里的 `conflicts`），把它们列给用户决定。

## 查询缺口

用户问「ontology 哪些问题答不上来」「缺什么」时：

1. `ontology gaps [--since 30d] [--min 2]`：按缺口分组，出现次数多的在前。每组有 `group`（分组键）、`kind`（缺类型 / 缺关系 / 缺数据）、`count`、`samples`（原问题）、`gap`（缺口说明）、`rows`（问题记录 record_id）。把前几组连同原问题给用户看。
2. **缺类型、缺关系**：按 `gap` 起草 schema 定义（写法同 `ontology-extract` 的 schema 提案：新类型 / 新属性 / 新关系），给用户看，用户同意后：
   `ontology gaps propose --json '[{"group": "<分组键>", "kind": "新关系", "title": "PSM 触发 告警", "definition": {...}, "reason": "..."}]'`
   - 一组可以拆成几条提案（例如新类型和引用它的新关系各一条，用同一个 `group`）。生成的提案出现次数等于组里的问题数，问题记录改为「已转提案」。
   - 之后照「schema 提案」一节走 `schema adopt --dry-run` 给用户确认再采纳。
3. **缺数据**：把它列成「待补充」，在对话里问用户（「payment.core.api 的上游有哪些？」）。用户的回答交给 `ontology-extract` 写入；写入后 `ontology gaps resolve <rows 里的 record_id>... --status 已补充`。用户说不需要、或问题本身不成立的，`--status 已忽略`。
4. 不要替用户决定加类型或忽略缺口。

## schema 提案

`ontology proposals` 列出待处理的提案（出现次数多的在前）。告诉用户有哪些、各出现几次、例子是什么。

1. **用户想采纳时先预演**：`ontology schema adopt <record_id>... --dry-run`，把 `added`（要加的类型、属性、关系、选项）和 `provision_plan`（要建的表和列；新选项在 `options` 里）给用户看，用户确认后再去掉 `--dry-run` 执行。「新选项」提案（如 PSM 的 idc 新增机房）采纳后会给飞书里的列补上选项，之后同一个值就能写入；之前因为选项不存在没写进去的值，采纳后可以让 `ontology-extract` 再写一次。
2. **采纳**：`ontology schema adopt <record_id>...`。会备份并改写 `~/.config/ontology/ontology.json`、在飞书里补建表和列，提案改为「已采纳」；结果里 `backup` 是备份路径，`created` 是新建的表和列。
   - 新类型和引用它的新关系放在同一条命令里一起采纳。
   - 报 `invalid_schema`：把 message 里的问题告诉用户（定义格式不对、key 已存在且定义不同、prefix 重复等），不要自己改提案凑过去。
   - 报 provision 失败：`ontology.json` 已回滚、提案仍是待处理，把原因告诉用户，问题解决后重跑同一条命令。
3. **拒绝**：`ontology schema reject <record_id>...`，只改状态。
