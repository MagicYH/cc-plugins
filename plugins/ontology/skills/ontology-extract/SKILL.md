---
name: ontology-extract
description: 把对话里的事实沉淀进 ontology（飞书多维表格里的人员、PSM、部署流水线、依赖资源、待办及其关系）。对话里出现已定义类型的新对象、新关系、属性变化或已有事实不再成立（不再依赖、转给了别人、已下线），而且是确定的事实而不是猜测时主动使用，例如"payment.core.api 下周由李雷接手""这个服务依赖 mysql 的 payment_db""risk.gateway 已经下线了""payment.core.api 已经不依赖 payment_db 了"；用户说"记一下""把这些人和 PSM 存进 ontology"时也使用。闲聊、假设、还在讨论没定下来的说法不要提取。
---

# 提取到 ontology

所有命令输出 JSON：成功 `{"ok": true, "data": ...}`，失败 `{"ok": false, "error": {"code", "message"}}`。命令报 `not_initialized` 或 `config_incomplete` 时转 `ontology-setup` 技能。

只有 Claude 做判断，CLI 负责校验、查重和把关：拿不准的写进去也只会进「候选」表等人确认，不会覆盖已有数据。

## 流程

1. **读 schema**：`ontology schema`，确认有哪些类型、属性（单选的可选值）和关系。只提取 schema 里有的东西。
2. **提取**：从对话里找出对象和关系。
   - 每个类型有唯一标识（`ontology schema` 里各类型的 `key`），CLI 以标识为准对齐对象，所以名称要能算出标识：
     - 资源名称写成 `类型:标识`，例如 `mysql:payment_db`、`redis:pay_session`、`tcc:payment.core.api`（或填 `kind`、`identifier` 属性）。只知道「payment_db」、不知道资源类型时，先用 `resolve` 对到已有资源；对不上就照写，CLI 会把它放进候选（缺唯一标识）。
     - PSM 用完整名称（`payment.core.api`），对话里的简写放进 `aliases`。
     - 流水线填 `url` 属性（链接），或名称写流水线 ID；只有口头叫法时会进候选。
     - 人员写人名即可，CLI 用飞书用户搜索换成 open_id：唯一同名才写入，同名多人或搜不到进候选（人员未消歧），由用户选。对话里明确给出 open_id（`ou_` 开头）时填进 `feishu_user`。
3. **查重**：`ontology resolve --json '[{"type":"PSM","name":"payment.core","aliases":[]}, ...]'`（可带 `properties`）。先按唯一标识精确查找：命中时只返回这一个（`match_by: "key"`），直接用它的 oid；否则返回同类型里最多 5 个相似对象，各自带 `key`（`score` 为 1 / `exact` 为 true 表示名称或别名完全相同）。逐个判断：
   - 是已有对象 → `match` 填它的 oid。
   - 确实是新对象 → `match` 填 `"new"`。即使填了 new，标识和已有对象相同时 CLI 也会当作那个对象（输出里标 `match_by: "key"`）。
   - 拿不准是不是同一个 → 仍填 `"new"`，并把置信度压到 0.8 以下，让它进候选给人看。
4. **写入**：把结果写进临时文件，执行 `ontology ingest --file /tmp/ontology-extract.json`。格式：

   ```json
   {
     "source": { "kind": "对话", "url": null },
     "objects": [
       { "ref": "o1", "type": "PSM", "name": "payment.core.api", "aliases": ["payment.core"], "match": "psm_k3m9x2a7",
         "properties": { "status": "在线" }, "confidence": 0.9, "evidence": "payment.core 依赖 mysql 的 payment_db" },
       { "ref": "o2", "type": "Person", "name": "李雷", "match": "new", "confidence": 0.9, "evidence": "李雷是负责人，以后对接找他" }
     ],
     "links": [
       { "type": "owns", "from": "o2", "to": "o1", "confidence": 0.9, "evidence": "李雷是负责人" },
       { "type": "dependsOn", "from": "o1", "to": "res_p8d2q1c4", "confidence": 0.9, "evidence": "payment.core 依赖 mysql 的 payment_db" }
     ],
     "ops": [],
     "schema_proposals": []
   }
   ```

   - `ref` 是本次输入里的临时编号；关系的 `from` / `to` 写 ref 或已有对象的 oid。关系类型可以用正向名，也可以用反向名（`ownedBy` 等价于反过来的 `owns`）。
   - `evidence` 必须是对话原文，不要改写。
   - `confidence` 是 0～1：确定的事实 0.9 左右；有歧义、转述、"好像""可能"的压到 0.8 以下（默认阈值 0.8，低于它进候选）。不确定就压低，不要编。
   - 只写对话里明确说了的属性；已有值和新值不同时 CLI 会把新值放进候选，不会覆盖。
   - **PSM 的 region / idc**（多选，一个 PSM 可以有多个）：写成数组，例如 `"properties": {"idc": ["lf", "hl"], "region": ["cn"]}`。
     - idc 和 region 固定对应：`lf`、`hl` → `cn`；`mycisb`、`sgcisa` → `i18n-bd`。对话里明确说了 idc 时，可以顺带写上对应的 region，置信度同 idc。
     - 只从 PSM 名后缀（`_sg`、`_my`、`_prd_sg` 等）或命名习惯**推测**的 region / idc 不是事实：要写就把置信度压到 0.8 以下（进候选），`evidence` 写清楚是按名称推测的，不能自动写入。
     - 新提到的 idc 已经在现有值里时算再确认；有现有值里没有的 idc 时进候选，候选值是现有值和新值的并集，采纳后按并集写入。
     - 不在选项里的 idc（idc 会陆续增加）：按下面「新选项」写提案，不要换成近似的已有值。
   - **超出 schema 的**（新类型、新属性、新关系、单选里没有的选项）不要硬塞，写进 `schema_proposals`：
     `{ "kind": "新属性", "title": "PSM 新增属性 SLA 等级", "definition": {"type": "PSM", "properties": {"sla": {"name": "SLA 等级", "type": "text"}}}, "reason": "对话里多次提到", "example": "原文" }`，`kind` 是 新类型 / 新属性 / 新关系 / 新选项。`definition` 按种类写（采纳时按这个格式合进 schema）：
     - 新类型：`{"Alert": {"name": "告警", "prefix": "alt", "properties": {...}}}`（prefix 2～8 个小写字母，不能和已有类型重复）
     - 新属性：`{"type": "<类型key>", "properties": {"<属性key>": {"name": "列名", "type": "text"}}}`
     - 新关系：`{"raises": {"from": "PSM", "to": "Alert", "name": "触发告警", "inverse": "raisedBy", "inverse_name": "来源PSM"}}`
     - 新选项：`{"type": "PSM", "property": "idc", "options": ["sgcisb"]}`，给已有单选 / 多选属性加选项，例如 `{ "kind": "新选项", "title": "PSM idc 新增 sgcisb", "definition": {...}, "example": "原文" }`。同一个值采纳前再出现时照样写提案（同标题会累加出现次数），对象本身照常写，只是这个属性先不写。
     - 属性 type 只能是 text / number / select（要带 options，多选加 `"multiple": true`）/ datetime / user / checkbox。
   - **已有事实不再成立时**写进 `ops`（变更操作），不要靠新建对象或关系来覆盖：
     ```json
     "ops": [
       { "op": "unlink", "type": "dependsOn", "from": "psm_k3m9x2a7", "to": "res_p8d2q1c4", "confidence": 0.9, "evidence": "payment.core.api 已经不依赖 payment_db 了" },
       { "op": "replace", "type": "owns", "keep": { "to": "psm_k3m9x2a7" }, "new": "o4", "confidence": 0.9, "evidence": "payment.core.api 转给了李四" },
       { "op": "set_status", "oid": "psm_x8c1v0b2", "value": "已下线", "confidence": 0.95, "evidence": "billing.legacy.api 上周已经下线了" }
     ]
     ```
     - `unlink` 解除一条关系；`replace` 固定一端（`keep` 里写 `from` 或 `to`），把另一端换成 `new`，可写 `old` 只换掉其中一个，不写就换掉现有全部（负责人这类通常只有一个的关系）；`set_status` 改一个单选属性，`property` 默认 `status`。
     - 端点写 oid 或本次 `objects` 里的 ref（例如新出现的负责人李四先放进 `objects`）。关系类型可写反向名。
     - 变更**一律进候选**（原因「变更待确认」），不会直接执行。用户在本轮对话里明确回答了核实问题（「不是他了，转给李四了」）时，回答本身就是确认，可以紧接着 `ontology accept <候选record_id>` 执行，不用再问一遍；其余的留给 `ontology-review`。
     - 要解除的关系不存在、状态已经是这个值时，CLI 会在 `rejected` 里说明（`not_found` / `no_change`），不用重试。
   - 已经记过的事实再次被提到时照常写进 `objects` / `links`：CLI 会记一条「再确认」并刷新核实时间（输出里的 `reconfirmed`），这正是保持时效的方式；含糊的说法置信度压低，就不会续期。
   - 不确定格式时先加 `--dry-run` 看计划，不会写入。
5. **处理结果**：
   - `candidates` 里的 `标识冲突`（`match` 指向的对象标识和算出的不同）、`缺唯一标识`、`人员未消歧`：不要自己改写重试，告诉用户由 `ontology-review` 处理。
   - `rejected` 里的 `schema_violation`：改写成 `schema_proposals` 再 ingest 一次；`invalid_args` / `invalid_value`：修正后重试。
   - 命令失败时报错里会写明失败的步骤；重跑同一个文件是幂等的，不会重复新建。

## 告诉用户

写入后用一句话告诉用户记了什么、哪些进了候选，例如：「已记到 ontology：新建人员李雷，payment.core.api 依赖 mysql:payment_db；"李雷负责 payment.core.api" 置信度不够，进了候选，可以说"看看待确认的"处理。」变更进了候选时也说一句，例如「"payment.core.api 不再依赖 payment_db" 已记为待确认的变更」。只有再确认、没有新内容时不用提。没有可记的就不要调用，也不用提。
