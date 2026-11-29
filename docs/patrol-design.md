# 工作群巡检技术设计

## 结论

在 `botmux-extend` 插件里新增 `patrol` 技能和 `muxboard patrol` 子命令，定位是 owner 的个人助理：统一跟踪、推进 owner 登记在巡检表里的所有工作群。巡检 bot 被 botmux 定时唤醒后执行一轮巡检，做四件事：

1. 从巡检表里选出巡检开关为"开启"、最近 7 天有新消息的群。不在表里的群一律不管。
2. 读取各群的新消息：目标还没明确的，提炼工作目标（只写一次，长期找不到时问 owner）；其余的，增量更新工作进展。
3. 对不涉及技术方案决策、高危操作的事项，@ 群里负责的 bot 推动它往下做。需要人来决定的事项，在群里 @ owner，同一事项只提醒一次。
4. 本轮结束后，在巡检 bot 和 owner 的单聊里发汇总。免打扰时段只更新表格，不 @ 任何人。

分工与 `task-board` 一致：

- **CLI 负责确定性的部分**：配置、建表、登记、拉消息并压缩、读写表格、并发锁。防骚扰和免打扰规则也在 CLI 里强制执行。
- **技能负责判断**：提炼目标、总结进展、决定推不推进、写推进消息。
- **上下文隔离**：主 agent 只调度，每个群交给一个 subagent 处理；subagent 自己读消息、写表，只回一行结果。
- bot 只通过 `muxboard patrol` 读写巡检表，不直接用 lark-cli 写表。

巡检表是独立的多维表格，配置在 `~/.config/muxboard/patrol.json`，和任务看板互不影响。

**助理 bot 身份**：巡检固定由配置里的 `assistant_app_id` 这个 bot 执行，每轮开始先校验 lark-cli 当前身份（第 7.2 节）。

**lark-cli 命令**：读消息、发单聊等命令已用 lark-cli 1.0.100 的 `--help`、`--dry-run` 和源码确认（第 6.4 节）；需要真实凭证才能确认的几点列在第 9 节。

## 1. 范围

### 目标

- 定时巡检，触发方式和执行逻辑解耦。botmux 不会主动推送群消息，所以靠 botmux 定时唤醒；手动发同样的消息也能触发同一轮巡检。
- 每个登记的工作群一行，记录工作目标、工作进展、状态、待决策事项、是否需人工关注、最近一次推进。
- 群建好但任务还没分配时，不写目标，等人给出明确目标后再写；登记 3 天仍没有目标时问 owner 一次。
- 在规则允许的范围内主动推进，需要人决策的事项提醒到人。
- owner 能在单聊里收到每轮汇总，也能随时查询各群状态。
- 首次使用时有引导：新建或绑定表格，检查权限，输出表格链接、登记群的方法和触发消息约定。

### 非目标

- 不管巡检表以外的群，不自动登记群。
- 不替 bot 干活。巡检只发推进消息，具体工作由被 @ 的 bot 在自己的会话里完成。
- 不做技术方案决策，不批准、也不执行高危操作。
- 不读写 muxboard 任务看板，不替 `task-board` 派活（只从群描述里读出关联的任务 ID，见第 4.8 节）。
- 第一版只支持普通群。话题模式群（`group_message_type=thread`）和单聊跳过。
- 第一版不做推进日志子表，只保留"最近推进"。
- 不保证多台主机同时巡检时的互斥。巡检只在一台主机上运行。

## 2. 表结构

巡检表的配置记在 `~/.config/muxboard/patrol.json`，环境变量 `MUXBOARD_PATROL_CONFIG` 可以指定其他路径。配置内容是 base token、table ID、字段 ID 映射、表格链接和巡检参数（见第 5 节）。

和任务看板一样，CLI 内部用字段 ID 读写，不用字段名。一个工作群对应一行，按"工作群"字段定位。行由 owner 登记（手工加行，或执行 `muxboard patrol add`），巡检不会自动建行。

| 字段名 | 逻辑名 | 类型 | 写入方 | 说明 |
| --- | --- | --- | --- | --- |
| 任务标题 | `title` | 文本（主字段） | owner / CLI / 技能 | 登记时可空，CLI 补成群名；目标明确后由技能改成提炼出的标题 |
| 工作群 | `work_chat` | 群组（单选） | owner / CLI | 登记时写入，之后不改 |
| 巡检开关 | `switch` | 单选：开启 / 暂停 | owner | 为空按开启处理；暂停的群不巡检 |
| 工作目标 | `goal` | 文本 | 技能 / owner | 只写一次。owner 手工改过的不再覆盖，判定方式见下文 |
| 目标状态 | `goal_status` | 单选：待明确 / 已明确 | CLI | 写入目标时由 CLI 改为已明确 |
| 目标来源 | `goal_source` | 单选：群聊提炼 / owner 回答 / 手工填写 | CLI | 便于 owner 判断目标是否可信 |
| 工作进展 | `progress` | 文本 | 技能 | 每轮覆盖为最新总结，格式见第 4.3 节 |
| 状态 | `status` | 单选：进行中 / 阻塞 / 待决策 / 已完成 / 闲置 | 技能 / CLI / owner | 闲置由 CLI 按规则写入，其他由技能判断，owner 可改 |
| 需人工关注 | `attention` | 复选框 | CLI / owner | CLI 勾选，原因写进"待决策事项"；只有 owner 能取消 |
| 待决策事项 | `pending` | 文本 | 技能 / CLI | 当前需要人决定的事项，每轮覆盖；需人工关注的原因行由 CLI 保留 |
| 关联任务 | `board_task` | 文本 | CLI | 群描述里有 `muxboard task=rec...` 时写入任务 ID |
| 最近推进 | `last_push` | 文本 | CLI | `[MM-DD HH:mm] @对象：摘要`，便于人审计 |
| 最后消息时间 | `last_msg_at` | 日期 | CLI | 群里最后一条消息的时间，用于 7 天筛选 |
| 上次巡检时间 | `patrolled_at` | 日期 | CLI | 本行最近一次被巡检处理的时间 |
| 巡检状态 | `state` | 文本（JSON） | CLI | 技术字段，人不用看，结构见下文 |

"巡检状态"字段存放游标、防骚扰计数和人工修改的判定依据：

```json
{
  "registered_at": "1764300000000",
  "cursor": { "msg_id": "om_xxx", "create_time": "1764400000000" },
  "goal_cursor": { "msg_id": "om_yyy", "create_time": "1764300000000" },
  "goal_written": "这周把支付回调重构完",
  "idled_after": "1763800000000",
  "push": { "date": "2026-11-29", "count": 1, "at": "1764401000000", "target_app_id": "cli_xxx", "msg_id": "om_zzz" },
  "escalated": [{ "key": "选型-数据库", "at": "1764402000000" }]
}
```

- `registered_at`：CLI 第一次见到这一行的时间，用于"登记 3 天仍无目标"的判断。
- `cursor`：进展总结已经读到的最后一条消息。
- `goal_cursor`：目标提炼已经读到的位置，只在目标待明确时使用。
- `goal_written`：CLI 最近一次写入"工作目标"的值。
- `idled_after`：CLI 把这一行标为闲置时的最后消息时间，用于判断 owner 是否改回过。
- `push`：当天推进次数和最近一次推进；跨天时 `count` 归零。
- `escalated`：已经 @ owner 提醒过的事项标识，保留 30 天。

**owner 手工修改目标的判定**：`begin` 读表时比较"工作目标"和 `state.goal_written`。

- 工作目标不为空且和 `goal_written` 不同，说明 owner 手工改过：CLI 把目标状态改为已明确、目标来源改为手工填写，并把 `goal_written` 更新为当前值。之后技能写目标一律返回 `goal_already_set`。
- owner 在登记时直接填了目标，也走同一条规则。

**需人工关注**：CLI 勾选时，在"待决策事项"开头加一行 `【需人工关注】<原因>`。技能用 `update --pending` 覆盖时，CLI 保留这些原因行，直到 owner 取消勾选。勾选期间只更新进展，不推进（`push` 返回 `needs_attention`），提醒 owner 照常。

### 模板 `config/patrol.json`

格式和 `config/board.json` 一致，不含 ID。日期字段的类型名 `datetime`、复选框的类型名 `checkbox` 待实测（任务看板只用过 `updated_at`）。

```json
{
  "base_name": "工作群巡检",
  "table_name": "工作群",
  "fields": {
    "title": { "name": "任务标题", "type": "text" },
    "work_chat": { "name": "工作群", "type": "group_chat", "multiple": false },
    "switch": {
      "name": "巡检开关",
      "type": "select",
      "multiple": false,
      "options": [
        { "name": "开启", "hue": "Green" },
        { "name": "暂停", "hue": "Gray" }
      ]
    },
    "goal": { "name": "工作目标", "type": "text" },
    "goal_status": {
      "name": "目标状态",
      "type": "select",
      "multiple": false,
      "options": [
        { "name": "待明确", "hue": "Yellow" },
        { "name": "已明确", "hue": "Green" }
      ]
    },
    "goal_source": {
      "name": "目标来源",
      "type": "select",
      "multiple": false,
      "options": [
        { "name": "群聊提炼", "hue": "Blue" },
        { "name": "owner 回答", "hue": "Turquoise" },
        { "name": "手工填写", "hue": "Gray" }
      ]
    },
    "progress": { "name": "工作进展", "type": "text" },
    "status": {
      "name": "状态",
      "type": "select",
      "multiple": false,
      "options": [
        { "name": "进行中", "hue": "Yellow" },
        { "name": "阻塞", "hue": "Red" },
        { "name": "待决策", "hue": "Orange" },
        { "name": "已完成", "hue": "Blue" },
        { "name": "闲置", "hue": "Gray" }
      ]
    },
    "attention": { "name": "需人工关注", "type": "checkbox" },
    "pending": { "name": "待决策事项", "type": "text" },
    "board_task": { "name": "关联任务", "type": "text" },
    "last_push": { "name": "最近推进", "type": "text" },
    "last_msg_at": { "name": "最后消息时间", "type": "datetime", "style": { "format": "yyyy/MM/dd HH:mm" } },
    "patrolled_at": { "name": "上次巡检时间", "type": "datetime", "style": { "format": "yyyy/MM/dd HH:mm" } },
    "state": { "name": "巡检状态", "type": "text", "description": "巡检技术字段（JSON），请勿手工修改" }
  }
}
```

选项颜色名 `Red`、`Orange`、`Gray` 也要和 lark-cli 支持的 hue 对一下（现有模板只用过 Green、Yellow、Blue、Turquoise）。

## 3. 架构

### 3.1 触发

botmux 定时由用户自行配置。约定如下：

- **触发消息**：向巡检 bot 的任一 botmux 会话发送"执行工作群巡检"。会话被唤醒后，按 `patrol` 技能执行一轮巡检。建议发到巡检 bot 和 owner 的单聊，频率每 1～2 小时一次。
- 触发消息只起唤醒作用，不带参数，所以手动发同样的消息也能触发。
- 汇总固定发到巡检 bot 和 owner 的单聊（第 4.9 节），和触发消息来自哪个会话无关。

### 3.2 分工

| 环节 | CLI（`muxboard patrol`） | 主 agent（`patrol` SKILL.md） | 群 subagent |
| --- | --- | --- | --- |
| 首次引导 | 权限检查、建表或绑表、授权、写配置 | 把结果和使用说明回复给用户 | — |
| 登记 | `add` 写入一行 | 按 owner 的要求执行 `add` | — |
| 选群 | 读表、开关和成员检查、7 天筛选、标记闲置、关联任务、排序截断 | 拿到群列表 | — |
| 分派 | — | 每群启动一个 subagent（Claude Code 自身机制），控制并发 | — |
| 读消息 | 分批拉取、压缩、按游标增量 | — | 决定读几批 |
| 目标 | 只写一次、改目标状态和来源、推进目标游标 | — | 判断目标是否明确，提炼标题和目标 |
| 进展 | 写入、推进游标、写巡检时间 | — | 滚动总结，判断状态 |
| 推进 | 校验防骚扰和免打扰规则、解析 @ 对象、发消息、记录推进 | — | 判断能不能推、推谁、说什么 |
| 提醒 owner | 按事项标识去重、免打扰延后、@ owner | — | 判断哪些事项需要人决策，给事项起标识 |
| 汇总 | 统计、给 owner 发单聊、免打扰延后 | 写汇总正文 | 返回一行结果 |
| 并发 | 轮次锁 | 拿不到锁就结束本轮 | — |

### 3.3 命令总览

| 命令 | 作用 |
| --- | --- |
| `muxboard patrol init [--assistant <app_id>] [--bind <表格链接或 base token> --table <table_id>]` | 首次引导：选定助理 bot，检查权限，新建或绑定巡检表，写配置 |
| `muxboard patrol add <chat_id> [--title <标题>]` | 登记一个群；已登记时返回现有行 |
| `muxboard patrol show [--status <状态>] [--attention]` | 列出表内各群的精简状态，供 owner 在单聊里查询 |
| `muxboard patrol begin` | 拿轮次锁，选出本轮要处理的群 |
| `muxboard patrol messages <chat_id> --run <run_id> [--for goal\|progress] [--page-token T]` | 从游标之后读一批压缩后的消息 |
| `muxboard patrol update <chat_id> --run <run_id> [...]` | 写目标、进展、状态、待决策事项，推进游标 |
| `muxboard patrol push <chat_id> --run <run_id> --bot <app_id> --text <内容>` | 校验规则后 @ 目标 bot 发推进消息 |
| `muxboard patrol escalate <chat_id> --run <run_id> --key <事项标识> --text <内容>` | 在群里 @ owner 提醒决策，同一标识只发一次 |
| `muxboard patrol end --run <run_id>` | 释放锁，返回本轮及延后未发的统计 |
| `muxboard patrol report --run <run_id> --text <内容>` | 给 owner 发单聊汇总；免打扰时段返回 `dnd_deferred` |

输出约定和任务看板一致：成功时输出 `{"ok": true, "data": {...}}`，退出码 0；失败时输出 `{"ok": false, "error": {"code", "message"}}`，退出码 1。

### 3.4 错误码

| 错误码 | 含义 | 技能的处理 |
| --- | --- | --- |
| `patrol_not_initialized` | 配置不存在 | 提示用户先初始化 |
| `patrol_config_incomplete` | 表缺字段或字段类型冲突 | 把 `message` 原样转给用户 |
| `permission_missing` | 缺少 lark-cli 权限 | 把缺少的权限转给用户 |
| `not_in_botmux` | 缺少 botmux 环境变量 | 提示在 botmux 会话里执行 |
| `assistant_mismatch` | lark-cli 当前身份不是配置里的助理 bot | 提示在助理 bot 的会话里执行，本轮结束 |
| `patrol_running` | 上一轮还没结束 | 直接结束本轮 |
| `run_mismatch` | `--run` 和锁不一致 | 停止处理该群 |
| `not_registered` | 群不在巡检表里 | 跳过 |
| `invalid_args` | 参数不对，含 `--cursor` 不是本轮读过的消息 | 修正后重试一次 |
| `goal_already_set` | 目标已明确 | 不再写目标 |
| `push_no_new_activity` / `push_too_soon` / `push_limit_reached` | 推进被规则拒绝 | 记入结果，不重试 |
| `push_awaiting_reply` | 上次推进的对象还没回应 | 转去提醒 owner（第 4.4 节） |
| `needs_attention` | 已勾选需人工关注 | 记入结果，不重试 |
| `invalid_target` / `bot_unresolved` | 对象是自己或不在群里 | 记入结果 |
| `already_escalated` | 同一事项已提醒过 | 不算失败 |
| `dnd_deferred` | 免打扰时段，消息没发 | 不算失败，延后到下一轮 |

## 4. 一轮巡检流程

```
主 agent：begin ──► 对每个群启动 subagent（并发 3）──► 收集一行结果 ──► end ──► report
subagent：messages(goal)    ──► [目标待明确] 判断目标 ──► update --goal / escalate goal-missing
          messages(progress)──► 滚动总结 ──► update --progress --cursor（每批一次）
          判断推进 ──► push / escalate / 不动作 ──► 返回一行结果
```

### 4.1 `begin`：选群

1. **校验身份**：按第 7.2 节比对 lark-cli 当前身份和 `assistant_app_id`，不一致返回 `assistant_mismatch`，不拿锁。
2. **拿锁**：拿锁失败返回 `patrol_running`，技能直接结束本轮（见第 4.6 节）。
3. **读表**：一次读出巡检表全部记录（分页读完），只处理表里的群。
   - 不用过滤条件查询，因为群组字段的过滤写法没有实测过；表的规模在几百行以内，全量读取可以接受。
   - "工作群"为空的行跳过；巡检开关为"暂停"的行跳过。
   - 首次见到的行：补 `registered_at`；任务标题为空时补成群名；目标状态为空时设为待明确，状态为空时设为进行中。
   - 按第 2 节的规则检查 owner 是否手工改过目标。
4. **检查群**：对每个群执行 `im chats get`。
   - 巡检 bot 不在群里（调用失败）：勾选需人工关注，原因"巡检 bot 不在群里"，跳过。
   - 单聊和话题模式群：跳过，记入 `skipped`。
   - 群描述里有 `muxboard task=rec...`：关联任务为空时写入任务 ID。
5. **取最后消息时间**：对每个群查最后一条消息的时间。消息列表按时间倒序取 1 条，读取范围从 `now - scan_days` 开始。
6. **标记闲置**：7 天内没有消息、状态不是"闲置"的行，改为"闲置"，并记 `idled_after = last_msg_at`。
   - 状态不是闲置、但 `last_msg_at` 仍等于 `idled_after`，说明 owner 改回过：不再重复标闲置，等群里出现新消息后重新计算。
7. **筛选待处理的群**：
   - 最后消息时间晚于 `state.cursor` 的群，进入待处理列表。
   - 目标待明确、登记已满 `goal_ask_days`（默认 3 天）且没问过 owner 的群，即使没有新消息也进入待处理列表，用来提醒 owner。
   - 其他群不处理，进展和推进都不动。
8. **排序截断**：按最后消息时间倒序，最多取 `max_chats_per_round` 个（默认 20）。其余的留到下一轮。

输出：

```json
{
  "ok": true,
  "data": {
    "run_id": "pr_20261129T0930_ab12",
    "dnd": false,
    "chats": [
      {
        "chat_id": "oc_xxx",
        "name": "支付重构",
        "record_id": "recXXX",
        "goal_status": "待明确",
        "goal": "",
        "progress": "",
        "status": "进行中",
        "attention": false,
        "pending": "",
        "board_task": "",
        "last_msg_at": "2026-11-29T09:12:00+08:00",
        "push": { "today_count": 0, "awaiting_reply": null },
        "ask_goal": false
      }
    ],
    "deferred": 3,
    "skipped": [{ "chat_id": "oc_yyy", "reason": "thread_mode" }],
    "idled": 2,
    "attention_marked": 1
  }
}
```

- `push.awaiting_reply` 不为空时，表示上次推进的对象在推进之后还没有在群里发过言。它的值是 `{"app_id", "name", "at"}`。
- `ask_goal` 为真时，表示该群已满足"登记 3 天仍无目标"的条件。
- `dnd` 为真时，表示本轮处在免打扰时段（第 4.7 节）。

### 4.2 目标提炼

只在目标状态为"待明确"时进行。

1. **读取**：用 `messages --for goal` 从 `goal_cursor` 之后开始读。
   - `goal_cursor` 为空时从群的第一条消息读起，第一批读 `goal_first_batch` 条（默认 10），也就是最初方案里的"最开始 10 条"。
2. **判断**：技能判断目标是否明确。明确要同时满足以下三条：
   - 由人（不是 bot）提出，或者由人确认了 bot 的复述。
   - 能说清要交付什么，或者要达到什么结果。
   - 不是"先建个群""回头再说"一类的占位话。
3. **结果**：
   - **目标明确**：执行 `update --goal <目标> --title <标题> --goal-source <群聊提炼|owner 回答>`。目标出自 owner 对提醒的回答时，来源记为 owner 回答。CLI 写入目标和标题，把目标状态改为已明确，并更新 `goal_written`。
   - **还不明确，且 `has_more` 为真**：继续读下一批，直到找到目标或者读到当前的最后一条消息。每轮最多读 `max_batches_per_chat` 批（默认 5）。
   - **读完仍不明确**：执行 `update --goal-cursor-only`，只推进 `goal_cursor`，下一轮从这里接着读。不写目标，不推进。
4. **问 owner**：读完仍不明确且 `ask_goal` 为真时，执行 `escalate --key goal-missing`，在群里 @ owner 问一次这个群的工作目标。同一个群只问一次。owner 在群里的回答会被下一轮的目标提炼读到。
5. **写一次**：目标状态已经是已明确时，`update --goal` 返回 `goal_already_set`。之后目标有变化，只在进展里体现，由人决定要不要手工修改目标。

不只读前 10 条的原因：群建好后，任务往往要过几十条消息才分配下来。只看前 10 条会一直找不到目标。

### 4.3 进展增量总结

1. 用 `messages --for progress` 从 `cursor` 之后开始读，每次返回一批压缩后的消息（第 6.3 节）。
   - `cursor` 为空（第一次处理这个群）时，从头读起。
2. **滚动总结**：subagent 每读一批，就把这批消息合并进当前的工作进展，然后立即执行一次 `update --progress <文本> --cursor <本批最后一条消息ID>`。
   - 每批提交一次游标，中途中断时，下一轮从断点继续，已读的部分不用重读。
   - subagent 的上下文里只保留"工作目标 + 当前进展 + 本批消息"，读下一批前丢掉上一批的原文。
   - 每轮最多读 `max_batches_per_chat` 批，剩下的下一轮继续。
3. 工作进展的格式如下，总长不超过 600 字：

   ```
   [11-29 09:30] 现状：<一句话>
   已完成：<要点>
   进行中：<谁在做什么>
   下一步：<下一步动作及负责方>
   阻塞：<无 / 原因>
   ```

4. 读完最后一批后，技能判断状态（进行中 / 阻塞 / 待决策 / 已完成）和待决策事项，和最后一次 `update` 一起写入。
   - 已完成需要群里有人确认目标已经达成，不能只凭 bot 的说法。
   - 闲置的群出现新消息时，由技能按内容重新判断状态。
5. CLI 写入这几项，同时更新巡检时间。
   - `--cursor` 必须是本轮 `messages` 返回过的消息 ID，否则返回 `invalid_args`。这样可以防止技能跳过还没读的消息。

### 4.4 推进判定

技能写完进展后，按下面的顺序判断：

1. **状态为已完成或闲置**：不推进。
2. **上次推进的对象一直没回应**：不再推进，改为提醒 owner，CLI 勾选需人工关注，原因"推进后无回应"。
   - "没回应"指 `awaiting_reply` 不为空，并且距推进已经超过 `quiet_minutes`。
   - 提醒的事项标识是 `no-reply:<app_id>:<推进消息ID>`。
3. **命中不推进清单的任一项**：不推进。需要人决策的，执行 `escalate`；其余的只写进展。不推进清单：
   - **技术方案决策**：选型、架构、接口或数据结构设计、方案取舍。
   - **高危操作**：删除数据或资源、生产环境变更或发布、权限和密钥变更、涉及费用的操作、对外发送内容、不可逆的迁移。
   - **需求不清**：目标或验收标准有歧义，或者有人提出的问题还没得到回答。
   - **等待人类输入**：最后的有效消息是在向人提问、请人确认或者等人提供材料。
4. **关联了任务看板的群**：只按第 4.8 节的限制推进。
5. **下一步明确，且由群里某个 bot 负责**：执行 `push`。
6. **其他情况**：不动作。

CLI 在 `push` 里强制执行下面这些规则。不满足时拒绝发送，返回对应的错误码，技能不得绕过：

| 规则 | 默认值 | 拒绝时的错误码 |
| --- | --- | --- |
| 自上次推进以来群里没有新消息，不推 | — | `push_no_new_activity` |
| 群里最后一条消息在 `quiet_minutes` 内（有人正在讨论），不插话 | 120 分钟 | `push_too_soon` |
| 每个群每天推进不超过 `daily_push_limit` 次（按 UTC+8 自然日） | 2 次 | `push_limit_reached` |
| 上次推进的对象还没回应，不重复催 | — | `push_awaiting_reply` |
| 已勾选需人工关注 | — | `needs_attention` |
| 免打扰时段 | 见第 4.7 节 | `dnd_deferred` |
| 目标是巡检 bot 自己，或者不在群里 | — | `invalid_target` / `bot_unresolved` |

只有 `push_awaiting_reply` 一项需要技能接着处理：转去走第 2 步，提醒 owner。其他错误码只记入本群的结果。

被推进的 bot 回复后，群里就有了新消息。下一轮巡检会照常处理，每日上限挡住了互相唤醒形成的循环。

### 4.5 推进消息与 @ 对象

**选对象**由技能判断，规则如下：

1. 群里的 bot 用 `im +chat-members-list` 查出，排除巡检 bot 自己。`begin` 不返回成员，`push` 内部会再查一次。
2. 有多个 bot 时，按以下顺序选：
   1. 进展里"下一步"的负责方。
   2. 最近一次由人 @ 过、还没完成交代事项的 bot。
   3. 最近一次自己承诺"接下来会做某事"的 bot。
3. 一次只 @ 一个 bot。选不出唯一的对象时不推进，在进展的"下一步"里写明"负责方不明确"。
4. 群里除了巡检 bot 没有别的 bot 时，不推进。

**发消息**：技能用 `--bot <app_id>` 指定对象。CLI 在成员列表里按 app_id 找到它的 `member_id`。

- 这个 `member_id` 是对象在巡检 bot 这个应用下的 open_id，和任务看板第 7.2 节验证的结论一致。
- CLI 把 `<at user_id="ou_xxx">名称</at>` 拼在消息开头，用 `im +messages-send` 发出。
- 技能只写正文。

消息格式：

```
<at user_id="ou_xxx">Beta</at> 【巡检推进】
目标：<工作目标，一句话>
现状：<现状一句话>
建议下一步：<具体动作>
涉及技术方案取舍或高危操作时，请先在群里说明并等人确认，不要直接执行。
```

**提醒 owner**：

- owner 用 `BOTMUX_OWNER_OPEN_ID`。open_id 按应用区分，它必须是助理 bot 应用下的 open_id 才能直接 @ 和发单聊（待确认，见第 9 节）。
- 消息格式是 `<at user_id="ou_owner">名称</at> 【需要决策】<事项>`，下面附选项或者背景。问目标时用 `【请明确目标】`。
- 同一个 `--key` 在 30 天内只发一次，重复时返回 `already_escalated`，不算失败。
- 免打扰时段返回 `dnd_deferred`，不记入已提醒，下一轮非免打扰时段重新提醒。
- 事项标识由技能起，要短而稳定，例如 `选型-消息队列`。同一事项在后续轮次里要用同一个标识。

### 4.6 并发锁

- **锁文件**：`~/.config/muxboard/patrol.lock`，和配置放在同一个目录。内容是 `{run_id, pid, hostname, started_at}`。
- **`begin`**：用独占方式创建锁文件（`open` 时使用 `wx` 标志）。
  - 文件已存在、且 `started_at` 在 `lock_ttl_minutes`（默认 60）之内时，返回 `patrol_running`。
  - 超过这个时长视为上一轮异常中断，覆盖旧锁，并在输出里标出 `stale_lock_taken: true`。
- **写命令**：`messages`、`update`、`push`、`escalate` 都要带 `--run`。CLI 检查锁文件里的 `run_id` 和传入的一致，不一致时返回 `run_mismatch`。这能防止上一轮超时以后，迟到的写入覆盖新一轮的结果。
- **subagent 并发写**：不同 subagent 只写各自群的那一行，互不冲突。每个写命令把结果以一行 JSON 追加到 `~/.config/muxboard/patrol-run.log`（小块追加写是原子的），`end` 从这里汇总统计，不在锁文件里计数。
- **`end`**：删除锁文件，返回统计：`{processed, goals_set, pushed, escalated, deferred, errors}`，以及上次汇总发出以来延后未发的统计。技能拿这份统计写汇总。
- **范围**：锁只在单机上有效。多台主机同时巡检的情况不在支持范围内（见第 1 节）。

### 4.7 免打扰

- **配置**：`dnd.hours`（默认 `22:00-08:00`，UTC+8）和 `dnd.weekends`（默认 `true`）。
- **免打扰时段内**：巡检照常读消息、更新表格；`push`、`escalate`、`report` 都不发消息，返回 `dnd_deferred`。
- **延后的提醒**：没有记入已提醒，下一轮非免打扰时段由技能重新判断、重新提醒。
- **延后的汇总**：`report` 不发送时，CLI 不更新 `last_report_at`。第一轮非免打扰巡检的 `end` 会把这段时间的统计合并返回，汇总一次发出。

### 4.8 关联任务看板

群描述里有 `muxboard task=rec...` 的群，是 `task-board` 拆分出来的工作群，派活和调度由 `task-board` 负责。巡检在这类群里只做催办，不做派活：

- 推进消息只能提醒"已经在做事的 bot"汇报进度或继续当前工作。
- 不建议任何 bot 领取、分派、拆分任务，也不建议改任务状态。这类下一步写进进展，交给 `task-board`。
- 最后一条消息是 `task-board` 的派发或汇报消息（包含 `rec` 开头的任务 ID），且在 `quiet_minutes` 内时，不推进。
- 巡检不读写任务看板，关联任务只用于在表里对照，以及让技能套用上面这几条限制。

### 4.9 subagent 分派与汇总

**主 agent**：

1. 执行 `begin`，拿到群列表。
2. 对每个群启动一个 subagent（Agent 工具），最多同时运行 `concurrency` 个（默认 3）。传给 subagent 的只有：`run_id`、`begin` 里这个群的那一条记录、`dnd` 标志，以及 `skills/patrol/worker.md` 里的处理规则。
3. 收集每个 subagent 返回的一行结果，例如 `{"chat_id": "oc_x", "result": "pushed", "note": "@Beta 继续联调"}`。`result` 取值为 `pushed`、`escalated`、`goal_set`、`updated`、`no_change`、`error`。
4. 执行 `end` 和 `report`。

主 agent 不读任何消息原文，上下文只随群数线性增长，每个群几十个 token。

**subagent**：按第 4.2～4.5 节处理一个群，所有读写都通过 CLI，最后只返回一行结果。出错时也要返回 `error` 和错误码，不能让主 agent 等不到结果。

subagent 的所有 lark-cli 调用同样经 `muxboard patrol` 发出，继承第 7.2 节的身份校验，不单独传身份参数。

**汇总**：技能用 `report` 发到巡检 bot 和 owner 的单聊，内容是：

- 推进中：本轮推进了哪些群、推了谁。
- 卡住：状态为阻塞或勾选了需人工关注的群，附原因。
- 待 owner 决策：本轮提醒的事项，逐条列出群名和事项。
- 出错的群和错误码，以及表格链接。

本轮什么都没做时不发汇总，避免刷屏。

**查询**：owner 在单聊里问"各群现在怎么样"一类的问题时，技能执行 `show`，按需带 `--status` 或 `--attention` 过滤，再整理成回答。

## 5. 配置与首次引导

### 5.1 配置文件

```json
{
  "base_token": "Xxx",
  "table_id": "tblXxx",
  "fields": { "title": "fldA", "work_chat": "fldB", "...": "..." },
  "url": "https://.../base/Xxx",
  "assistant_app_id": "cli_xxx",
  "settings": {
    "scan_days": 7,
    "quiet_minutes": 120,
    "daily_push_limit": 2,
    "goal_first_batch": 10,
    "goal_ask_days": 3,
    "batch_max_messages": 200,
    "batch_max_chars": 30000,
    "max_batches_per_chat": 5,
    "max_chats_per_round": 20,
    "concurrency": 3,
    "lock_ttl_minutes": 60,
    "dnd": { "hours": "22:00-08:00", "weekends": true }
  }
}
```

- **助理 bot**：`assistant_app_id` 是执行巡检的 bot，约定它在 lark-cli 里的 profile 名就是 app_id（`--profile` 同时接受 profile 名和 app_id，已实测）。
- **默认值**：`settings` 里缺少的项按上面的默认值处理，人可以直接编辑这个文件调整。
- **配置不存在**：除 `init` 以外的命令返回 `patrol_not_initialized`。
- **字段不全**：配置里缺少模板中的字段时，返回 `patrol_config_incomplete`，并列出缺少的字段。

### 5.2 `muxboard patrol init`

用户在巡检 bot 的任意 botmux 会话里说"初始化巡检"，技能就执行 `init`。流程如下，可以重复执行：

1. **环境检查**：缺少 `BOTMUX_LARK_APP_ID` 时返回 `not_in_botmux`。`init` 不要求在普通群里执行，单聊也可以。
2. **选定助理 bot**：用只读的 `lark-cli profile list` 列出本机 profile（`name`、`appId`），默认选当前会话的 `BOTMUX_LARK_APP_ID`，由用户确认或用 `--assistant <app_id>` 指定；所选 bot 与当前会话 bot 不同时返回 `assistant_mismatch`，提示到那个 bot 的会话里初始化。不执行 `profile use` 等改全局默认的命令。
3. **权限检查**：用轻量调用探测权限：
   - 读表格（多维表格权限）
   - 读群消息（`im:message.group_msg`，见第 7.2 节）：表里已有群时，读其中一个群的最近一条消息；还没有群时跳过，留到第一次 `begin` 再检查。

   缺少权限时返回 `permission_missing`，`message` 里列出缺少的权限，以及在开发者后台申请的位置。
4. **配置已存在**：校验字段是否齐全，然后返回现有表格的链接，不新建表。
5. **用 `--bind` 绑定已有表**：
   - 用 `+field-list` 读出表的字段，按字段名对上模板。
   - 模板里有、表里没有的字段，用 `+field-create` 补建。
   - 字段名相同但类型不对时，返回 `patrol_config_incomplete`，并列出冲突的字段，不改用户的表。
6. **新建表**：按模板执行 `+base-create`，再用 `+field-list` 读回字段 ID，用 `+base-get` 读取链接。
7. **授权**：给 `BOTMUX_OWNER_OPEN_ID` 加管理权限（`drive +member-add --perm full_access`）。
8. **写配置**：把配置写入文件，含 `assistant_app_id`，`settings` 用默认值。

输出：

```json
{
  "ok": true,
  "data": {
    "url": "https://.../base/Xxx",
    "created": true,
    "fields_added": [],
    "registered_chats": 0
  }
}
```

技能拿到结果后，用 `botmux send` 回复用户以下四项：

1. 表格链接。
2. 登记群的方法：在表里手工加一行并选好"工作群"，或者在单聊里让巡检 bot 执行 `muxboard patrol add`；同时要把巡检 bot 拉进那个群。
3. 不在表里的群不会被巡检；巡检开关设为"暂停"可以临时停掉某个群。
4. 触发消息约定（第 3.1 节）：在 botmux 里配置定时，向巡检 bot 和 owner 的单聊发送"执行工作群巡检"，建议每 1～2 小时一次。

## 6. 实现

### 6.1 运行环境

| 依赖 | 来源 | 用途 |
| --- | --- | --- |
| `BOTMUX_LARK_APP_ID` | botmux 注入 | 当前会话 bot 的 app_id，必须等于 `assistant_app_id`（第 7.2 节） |
| `BOTMUX_OWNER_OPEN_ID` | botmux 注入 | 授权表格、提醒决策时 @ 的人、单聊汇总的对象 |
| `lark-cli` | 本机已安装（实测版本 1.0.100） | 统一使用 `--as bot`，身份规则见第 7.2 节 |
| 巡检配置 | `~/.config/muxboard/patrol.json`，`MUXBOARD_PATROL_CONFIG` 可覆盖 | 见第 5.1 节 |
| 表结构模板 | 插件自带的 `config/patrol.json` | 见第 2 节 |

### 6.2 代码结构

在现有代码上新增，不改动任务看板的命令：

| 路径 | 内容 |
| --- | --- |
| `lib/cli.js` | 增加 `patrol` 分发。这是唯一一处改动的现有文件 |
| `lib/commands/patrol/{init,add,show,begin,messages,update,push,escalate,end,report}.js` | 10 个子命令，每个导出 `run(args, ctx)` |
| `lib/patrol/config.js` | 配置路径、读写、默认值合并、字段校验 |
| `lib/patrol/table.js` | 巡检表读写：`listAll`、`create`、`update`，以及巡检状态 JSON 的读写 |
| `lib/patrol/messages.js` | 拉取消息、按游标分批、压缩 |
| `lib/patrol/rules.js` | 推进规则和免打扰校验（纯函数，便于单测） |
| `lib/patrol/lock.js` | 轮次锁和运行日志 |
| `lib/patrol/provision.js` | 建表、绑表、授权（复用 `lib/provision.js` 里通用的部分，必要时把它们抽出来） |
| `config/patrol.json` | 表结构模板 |
| `skills/patrol/SKILL.md` | 主 agent 的流程：初始化、登记、查询、一轮巡检的调度和汇总 |
| `skills/patrol/worker.md` | subagent 处理单个群的规则 |

可以复用的现有模块：`lib/lark.js`（调用 lark-cli）、`lib/chat.js`（`listMembers`、`send`、`getInfo`）、`lib/workchat.js`（@ 写法）、`lib/errors.js`、`lib/args.js`。

### 6.3 消息抽取

`messages` 每次返回一批压缩后的消息，批的大小同时受 `batch_max_messages`（默认 200 条）和 `batch_max_chars`（默认 3 万字）限制，先到哪个算哪个：

```json
{
  "ok": true,
  "data": {
    "messages": [
      {
        "id": "om_x",
        "time": "11-29 09:12",
        "sender": { "type": "user", "name": "张三" },
        "text": "这周把支付回调重构完",
        "mentions": ["Beta"]
      }
    ],
    "has_more": true,
    "page_token": "xxx"
  }
}
```

压缩规则：

- `text`、`post`：取纯文本。
- `interactive`（卡片）：取标题和文本元素，丢掉按钮、样式等结构。
- 图片和文件：显示为 `[图片]`、`[文件 名称]`。
- 已撤回的消息：跳过。
- 系统消息（进群、退群、改群名等）：连续的合并成一条，例如 `[系统] 3 人入群`。
- 单条消息超过 2000 字时截断，保留开头和结尾。
- 只保留技能需要的字段：时间精确到分钟，发送人只留类型和名称，不返回原始 JSON。
- 发送人的类型（人或 bot）由 CLI 标出，技能据此区分人和 bot 说的话；owner 发的消息标为 `owner`。

### 6.4 lark-cli 调用

| 用途 | 命令 | 状态 |
| --- | --- | --- |
| 读写表格 | `base +record-list --format json --limit 200`、`+record-upsert`、`+field-list`、`+field-create`、`+base-create`、`+base-get` | 任务看板已实测 |
| 授权 | `drive +member-add --perm full_access` | 已实测 |
| 群信息 | `im chats get --chat-id`，用于判断群模式、取群名和群描述，以及确认巡检 bot 在群里 | 已实测；bot 不在群里时的报错形式**待实测** |
| 列 bot 所在群 | `im +chat-list --as bot`（备用，例如登记时核对） | --help 确认 |
| 群成员 | `im +chat-members-list --chat-id --page-all` | 已实测 |
| 发群消息 | `im +messages-send --chat-id --text` | 已实测 |
| 给 owner 发单聊 | `im +messages-send --as bot --user-id <open_id> --text`（或 `--markdown`），对应 `POST /im/v1/messages?receive_id_type=open_id` | --dry-run 确认 |
| 读历史消息 | `lark-cli api GET /open-apis/im/v1/messages --as bot --params '{"container_id_type":"chat","container_id":"oc_x","start_time":"<秒>","end_time":"<秒>","sort_type":"ByCreateTimeAsc","page_size":50,"page_token":"T"}'` | --dry-run 确认 |
| 话题回复 | `im +threads-messages-list --as bot --thread omt_x --order asc --page-size 50`，不支持时间过滤 | --help 确认 |
| 身份校验 | `lark-cli whoami --as bot [--profile <app_id>]`，读 `appId` | 已实测（不校验凭证真假） |
| 日期字段、复选框的类型名和写入格式 | 候选：`datetime` 写毫秒时间戳，`checkbox` 写 `true`/`false` | **待实测** |

来源：lark-cli 1.0.100 的 `--help`、`--dry-run` 和源码。几点说明：

- **为什么读消息不用 `im +chat-messages-list`**：这个快捷命令把 `create_time` 格式化成本地时间、只精确到分钟，`content` 也是转换后的文本，不适合做游标。它只适合人工查看。原始 API 返回毫秒时间戳和原始 `body.content`，由 CLI 自己压缩。
- **话题回复**：`+chat-messages-list` 只取话题根消息，每个话题最多展开 50 条回复；需要完整回复时用 `+threads-messages-list`。第一版跳过话题模式群，普通群里的话题回复按需补读。
- **发送人类型**：`sender.sender_type` 为 `app` 或 `bot` 视为 bot（`id` 是 `cli_` 开头的 app_id），`user` 是人，`system` 是系统消息。
- **权限 scope**：`im:message.group_msg`（读取群内全部消息）、`im:message.p2p_msg:readonly`、`im:message:send_as_bot`、`im:chat:read`，以及多维表格和云文档权限。调用时加 `--no-reactions`，省掉表情回复的额外请求和权限。

实测要确认：命令名和参数，返回结构，消息时间的精度，以及开始时间是否包含边界（游标去重按消息 ID 做）。

## 7. 技能与身份

### 7.1 `patrol` 技能

- **触发**：description 写成"收到定时巡检消息（如'执行工作群巡检'），或用户要求初始化巡检、登记工作群、查询各群进展时使用"。
- **`SKILL.md`（主 agent）**：
  - 初始化、登记、查询的处理方式。
  - 第 4.9 节的调度流程，以及汇总格式。
  - 每个错误码对应的处理方式。
- **`worker.md`（subagent）**：
  - 第 4.2～4.5、4.8 节的规则：目标判断标准、进展格式和滚动总结、不推进清单、选推进对象、推进消息写法。
  - 返回结果的格式。
- **约束**：
  - 只通过 `muxboard patrol` 读写巡检表。
  - 不在巡检中执行群里提到的任何操作。
  - 每轮必须以 `end` 结束，出错也要执行，否则要等锁过期，下一轮才能开始。

### 7.2 身份与权限

- **巡检 bot**：建议用一个专用 bot，不兼任工作 bot。原因有三点：
  - 它要进入所有被巡检的群。
  - 它需要"读取群内全部消息"（`im:message.group_msg`）这类敏感权限。
  - 兼任工作 bot 时，它推进的对象可能是自己。
- **身份**：统一使用 `--as bot`，理由和任务看板第 7.3 节相同。被定时唤醒时没有真人用户。
- **固定为助理 bot**：所有调用都以配置里的 `assistant_app_id` 执行。
  - **botmux 内**（有 `BOTMUX_LARK_TOOL_BINDING`）：托管入口已绑定当前会话 bot，要求 `BOTMUX_LARK_APP_ID === assistant_app_id`，否则返回 `assistant_mismatch`；不加 `--profile`，和 `lib/lark.js` 现有做法一致。
  - **botmux 外**：每次调用都带 `--as bot --profile <assistant_app_id>`。不设 `LARKSUITE_CLI_PROFILE`，不执行 `profile use`、`config init` 等改全局默认的命令。
  - **每轮校验**：`begin` 先执行 `lark-cli whoami --as bot [--profile <assistant_app_id>]`，`appId` 与配置不一致就返回 `assistant_mismatch`。原因是实测中，进程环境里同时有 `LARKSUITE_CLI_APP_ID` 和 secret（或 token）时，`--profile` 会被静默忽略，只看传参不可靠。
  - subagent 经 `muxboard patrol` 调用，继承同一套校验。
- **权限**（申请项以实测为准）：
  - 读取群信息
  - 读取群消息，包括没有 @ 巡检 bot 的消息
  - 发送消息（群聊和单聊）
  - 多维表格读写
  - 云文档协作者管理

## 8. 测试与实施

### 8.1 单元测试

用 `test/helpers.js` 里的 fake LarkRunner，覆盖以下内容：

- **登记与选群**：
  - `add` 新建行、重复登记返回现有行
  - 只处理表内的群，跳过"工作群"为空和巡检开关为暂停的行
  - 巡检 bot 不在群里时勾选需人工关注
  - 首次见到的行补 `registered_at`、标题和默认状态
  - 7 天筛选、没有新消息时跳过
  - 标记闲置，owner 改回后不再重复标闲置
  - 写入关联任务
  - 跳过单聊、话题群
  - 排序截断
- **消息**：
  - 按游标增量读取，边界上的消息去重
  - 分批：条数和字数上限各自生效
  - 压缩：各类消息的文本抽取、系统消息合并、超长截断
  - 达到 `max_batches_per_chat` 时停止
- **目标**：
  - 只写一次（返回 `goal_already_set`）
  - owner 手工改过目标时改为已明确、来源为手工填写
  - 只推进目标游标
  - 登记满 3 天时 `ask_goal` 为真，`goal-missing` 只问一次
- **进展**：每批提交游标、`--cursor` 校验、需人工关注原因行被保留。
- **推进规则**：第 4.4 节表格里的每一条规则，跨天时计数归零，@ 拼接，排除自己。
- **免打扰**：时段和周末判断，`push`、`escalate`、`report` 返回 `dnd_deferred`，延后的统计合并到下一次 `end`。
- **提醒去重**：同一标识重复提醒，以及 30 天后过期。
- **锁**：
  - 正常拿锁和释放
  - 重复拿锁
  - 过期锁被接管
  - `run_mismatch`
  - 运行日志汇总统计
- **身份**：botmux 内外的传参、`whoami` 返回的 `appId` 不一致时返回 `assistant_mismatch`。
- **`show`**：过滤条件。
- **配置**：
  - 新建表
  - 绑定已有表时补建字段、遇到类型冲突
  - 缺少配置、字段不全
  - `settings` 默认值合并

### 8.2 端到端测试

`e2e-test/patrol/` 沿用 `lib.sh` 的风格，在真实飞书环境里运行：

1. 建测试群，拉入巡检 bot 和一个工作 bot，用 `add` 登记；人发 3 条闲聊、再发 1 条明确目标。
   - 预期：`begin` 选中这个群，目标在第二批被找到并写入。
   - 再建一个不登记的群发消息，预期不被处理。
2. 再发几条消息。
   - 预期：`update` 只处理增量消息，游标前移。
3. 测试推进：
   - 预期：最后一条消息在 2 小时内时被拒绝。
   - 把 `quiet_minutes` 改成 0 后推进成功，工作 bot 被唤醒。
   - 当天第 3 次推进被拒绝。
4. 工作 bot 不回复时再推进。
   - 预期：返回 `push_awaiting_reply`，`escalate` 只 @ owner 一次，需人工关注被勾选。
5. 把巡检开关设为暂停。
   - 预期：下一轮跳过这个群。
6. 把免打扰时段设成覆盖当前时间。
   - 预期：表格照常更新，`push` 和 `report` 返回 `dnd_deferred`。
7. 两个 `begin` 并发执行。
   - 预期：第二个返回 `patrol_running`。
8. 在 botmux 会话里触发一轮完整巡检。
   - 预期：每个群由一个 subagent 处理，owner 单聊收到汇总。
9. 删除配置后执行 `init`，分别验证新建表和用 `--bind` 绑定表。

### 8.3 实施步骤

1. 用真实凭证实测第 9 节列出的待确认项，结果写回本文档。
2. 实现配置、`init`、`add`、`show`，用真实环境建一张巡检表。
3. 实现 `begin`、`messages`、`update`、`end` 和锁，补单元测试。
4. 实现 `push`、`escalate`、`report` 和规则校验，补单元测试。
5. 编写 `patrol` 技能和 `worker.md`，跑端到端测试。
6. 接入 botmux 定时，在 2～3 个真实群里试运行一周，再根据效果调整阈值和判断标准。
7. 两处的版本号（`plugin.json` 和 `package.json`）都升到 0.3.0，在 README 里补充巡检的说明。

## 9. 待确认与风险

| # | 问题 | 影响 | 建议 |
| --- | --- | --- | --- |
| 1 | botmux 托管入口如何绑定身份：注入 `LARKSUITE_CLI_APP_ID` 等环境变量，还是设 profile；对 `--profile` 是忽略、报错还是放行 | 决定 botmux 内的身份校验写法 | 实施第 1 步实测；`whoami` 校验兜底 |
| 2 | `lark-cli api` 和 `whoami` 的输出包装（`ok`/`data`，还是透传 `code`/`msg`/`data`）能否直接套用 `lib/lark.js` 的解析 | 影响 lark 调用层 | 实测后按需在 `lib/lark.js` 外加适配 |
| 3 | bot 读历史是否只能读入群之后的消息，时间跨度有没有上限 | 影响目标提炼能否读到建群初期的消息 | 实测；读不到时标需人工关注，请 owner 补充目标 |
| 4 | `im:message.group_msg` 与 `group_at_msg` 等 scope 的确切语义（官方文档无法访问） | 权限申请 | 对照开发者后台确认 |
| 5 | 日期、复选框字段的类型名和写入格式 | 阻塞建表 | 实施第 1 步实测 |
| 6 | `BOTMUX_OWNER_OPEN_ID` 是否为助理 bot 应用下的 open_id | 决定 @ owner 和单聊能否成功 | 实测；不是时在配置里另存 owner 在助理应用下的 open_id |
| 7 | 群成员是否知道巡检 bot 会读取全部群消息 | 合规和信任 | 拉巡检 bot 入群时，在群里发一条说明 |
| 8 | 巡检模型的判断出错，例如把高危操作误判成可以推进 | 可能误推进 | 推进消息里固定带上"高危操作先等人确认"的提醒；被推进的 bot 自己也有权限确认机制 |
