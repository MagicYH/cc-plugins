# 工作群巡检技术设计

## 结论

在 `botmux-extend` 插件里新增 `patrol` 技能和 `muxboard patrol` 子命令。巡检 bot 被 botmux 定时唤醒后执行一轮巡检，做三件事：

1. 找出巡检 bot 所在、最近 7 天有新消息的群，为没有登记的群自动建行。
2. 读取各群的新消息：目标还没明确的，提炼工作目标（只写一次）；其余的，增量更新工作进展。
3. 对不涉及技术方案决策、高危操作的事项，@ 群里负责的 bot 推动它往下做。需要人来决定的事项，在群里 @ owner，同一事项只提醒一次。

分工与 `task-board` 一致：

- **CLI 负责确定性的部分**：配置、建表、列群、拉消息、读写表格、并发锁。防骚扰规则也在 CLI 里强制执行。
- **技能负责判断**：提炼目标、总结进展、决定推不推进、写推进消息。
- bot 只通过 `muxboard patrol` 读写巡检表，不直接用 lark-cli 写表。

巡检表是独立的多维表格，配置在 `~/.config/muxboard/patrol.json`，和任务看板互不影响。

**尚未实测**：读取群消息、列出 bot 所在群这两类 lark-cli 命令，本仓库还没用过，本机也没有 lark-cli。第 6.4 节给出的是候选写法，实现前要先实测（见第 9 节）。

## 1. 范围

### 目标

- 定时巡检，触发方式和执行逻辑解耦。botmux 定时、手动发消息、`claude -p` 都能触发同一轮巡检。
- 每个工作群一行，记录工作目标、工作进展、状态、待决策事项、最近一次推进。
- 群建好但任务还没分配时，不写目标，等人给出明确目标后再写。
- 在规则允许的范围内主动推进，需要人决策的事项提醒到人。
- 首次使用时有引导：新建或绑定表格，检查权限，输出表格链接和开启定时的方法。

### 非目标

- 不替 bot 干活。巡检只发推进消息，具体工作由被 @ 的 bot 在自己的会话里完成。
- 不做技术方案决策，不批准、也不执行高危操作。
- 不读写 muxboard 任务看板，不改变 `task-board` 的任何行为。
- 第一版只支持普通群。话题模式群（`group_message_type=thread`）和单聊跳过（见第 9 节）。
- 不保证多台主机同时巡检时的互斥。巡检只在一台主机上运行。

## 2. 表结构

巡检表的配置记在 `~/.config/muxboard/patrol.json`，环境变量 `MUXBOARD_PATROL_CONFIG` 可以指定其他路径。配置内容是 base token、table ID、字段 ID 映射、表格链接和巡检参数（见第 5 节）。

和任务看板一样，CLI 内部用字段 ID 读写，不用字段名。一个工作群对应一行，按"工作群"字段定位。

| 字段名 | 逻辑名 | 类型 | 写入方 | 说明 |
| --- | --- | --- | --- | --- |
| 任务标题 | `title` | 文本（主字段） | CLI / 技能 | 建行时填群名；目标明确后由技能改成提炼出的标题 |
| 工作群 | `work_chat` | 群组（单选） | CLI | 建行时写入，之后不改 |
| 工作目标 | `goal` | 文本 | 技能 | 只写一次。已明确后 CLI 拒绝覆盖，人可以在表格里手工修改 |
| 目标状态 | `goal_status` | 单选：待明确 / 已明确 | CLI | 写入目标时由 CLI 改为已明确 |
| 工作进展 | `progress` | 文本 | 技能 | 每轮覆盖为最新总结，格式见第 4.3 节 |
| 状态 | `status` | 单选：进行中 / 阻塞 / 待决策 / 需人工关注 / 已完成 / 闲置 | 技能 / CLI | 闲置和需人工关注由 CLI 按规则写入，其他由技能判断 |
| 待决策事项 | `pending` | 文本 | 技能 | 当前需要人决定的事项，每轮覆盖；没有时清空 |
| 最近推进 | `last_push` | 文本 | CLI | `[MM-DD HH:mm] @对象：摘要`，便于人审计 |
| 最后消息时间 | `last_msg_at` | 日期 | CLI | 群里最后一条消息的时间，用于 7 天筛选 |
| 上次巡检时间 | `patrolled_at` | 日期 | CLI | 本行最近一次被巡检处理的时间 |
| 巡检状态 | `state` | 文本（JSON） | CLI | 技术字段，人不用看，结构见下文 |

"巡检状态"字段合并了设计总述里的"消息游标"，并存放防骚扰规则需要的计数：

```json
{
  "cursor": { "msg_id": "om_xxx", "create_time": "1764400000000" },
  "goal_cursor": { "msg_id": "om_yyy", "create_time": "1764300000000" },
  "push": { "date": "2026-11-29", "count": 1, "at": "1764401000000", "target_app_id": "cli_xxx", "msg_id": "om_zzz" },
  "escalated": [{ "key": "选型-数据库", "at": "1764402000000" }]
}
```

- `cursor`：进展总结已经读到的最后一条消息。
- `goal_cursor`：目标提炼已经读到的位置，只在目标待明确时使用。
- `push`：当天推进次数和最近一次推进；跨天时 `count` 归零。
- `escalated`：已经 @ owner 提醒过的事项标识，保留 30 天。

### 模板 `config/patrol.json`

格式和 `config/board.json` 一致，不含 ID。日期字段的类型名 `datetime` 待实测（任务看板只用过 `updated_at`）。

```json
{
  "base_name": "工作群巡检",
  "table_name": "工作群",
  "fields": {
    "title": { "name": "任务标题", "type": "text" },
    "work_chat": { "name": "工作群", "type": "group_chat", "multiple": false },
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
    "progress": { "name": "工作进展", "type": "text" },
    "status": {
      "name": "状态",
      "type": "select",
      "multiple": false,
      "options": [
        { "name": "进行中", "hue": "Yellow" },
        { "name": "阻塞", "hue": "Red" },
        { "name": "待决策", "hue": "Orange" },
        { "name": "需人工关注", "hue": "Red" },
        { "name": "已完成", "hue": "Blue" },
        { "name": "闲置", "hue": "Gray" }
      ]
    },
    "pending": { "name": "待决策事项", "type": "text" },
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

botmux 定时向巡检 bot 的某个会话发一条触发消息（例如"执行工作群巡检"）。会话被唤醒后，按 `patrol` 技能执行一轮巡检。

- 触发消息只起唤醒作用，不带参数，所以手动发同样的消息也能触发。
- 触发会话所在的群或单聊，称为**巡检会话**。巡检结束后，汇总发回这里（用 `botmux send`）。巡检会话本身不参与巡检。
- botmux 定时的具体配置方式待用户确认（第 9 节）。技能和 CLI 都不依赖它的实现细节。

### 3.2 分工

| 环节 | CLI（`muxboard patrol`） | 技能（`patrol` SKILL.md） |
| --- | --- | --- |
| 首次引导 | 权限检查、建表或绑表、授权、写配置 | 把结果和开启定时的说明回复给用户 |
| 选群 | 列群、7 天筛选、自动建行、标记闲置、排序截断 | — |
| 读消息 | 分页拉取、按游标增量、抽取纯文本 | 决定读多少页 |
| 目标 | 只写一次、改目标状态、推进目标游标 | 判断目标是否明确，提炼标题和目标 |
| 进展 | 写入、推进游标、写巡检时间 | 基于旧进展和新消息写新总结，判断状态 |
| 推进 | 校验防骚扰规则、解析 @ 对象、发消息、记录推进 | 判断能不能推、推谁、说什么 |
| 提醒 owner | 按事项标识去重、@ owner、发消息 | 判断哪些事项需要人决策，给事项起标识 |
| 并发 | 轮次锁 | 拿不到锁就结束本轮 |

### 3.3 命令总览

| 命令 | 作用 |
| --- | --- |
| `muxboard patrol init [--bind <表格链接或 base token> --table <table_id>]` | 首次引导：检查权限，新建或绑定巡检表，写配置 |
| `muxboard patrol begin` | 拿轮次锁，选出本轮要处理的群 |
| `muxboard patrol messages <chat_id> --run <run_id> [--for goal\|progress] [--limit N] [--page-token T]` | 从游标之后读消息 |
| `muxboard patrol update <chat_id> --run <run_id> [...]` | 写目标、进展、状态、待决策事项，推进游标 |
| `muxboard patrol push <chat_id> --run <run_id> --bot <app_id> --text <内容>` | 校验规则后 @ 目标 bot 发推进消息 |
| `muxboard patrol escalate <chat_id> --run <run_id> --key <事项标识> --text <内容>` | 在群里 @ owner 提醒决策，同一标识只发一次 |
| `muxboard patrol end --run <run_id>` | 释放锁，返回本轮统计 |

输出约定和任务看板一致：成功时输出 `{"ok": true, "data": {...}}`，退出码 0；失败时输出 `{"ok": false, "error": {"code", "message"}}`，退出码 1。

## 4. 一轮巡检流程

```
begin ──► 对每个群：
            messages(goal)   ──► [目标待明确] 判断目标 ──► update --goal
            messages(progress)──► 写总结 / 判断状态 ──► update --progress
            判断推进 ──► push / escalate / 不动作
        ──► end ──► botmux send 汇总到巡检会话
```

### 4.1 `begin`：选群

1. **拿锁**：拿锁失败返回 `patrol_running`，技能直接结束本轮（见第 4.6 节）。
2. **列群**：列出巡检 bot 所在的全部群。
   - 跳过单聊和话题模式群，记入 `skipped`。
   - 跳过巡检会话本身，以及配置 `exclude_chats` 里的群。
3. **取最后消息时间**：对每个群查最后一条消息的时间。消息列表按时间倒序取 1 条，读取范围从 `now - scan_days` 开始。7 天内没有消息的群不处理。
4. **读表**：一次读出巡检表全部记录（分页读完），在内存里按"工作群"匹配。
   - 不用过滤条件查询，因为群组字段的过滤写法没有实测过；表的规模在几百行以内，全量读取可以接受。
5. **建行**：7 天内有消息但表里没有的群，新建一行：
   - 任务标题 = 群名
   - 工作群 = 该群
   - 目标状态 = 待明确
   - 状态 = 进行中
   - 巡检状态 = `{}`
6. **标记闲置**：表里已有、但 7 天内没有消息、状态又不是"已完成"的行，改为"闲置"。
7. **筛选待处理的群**：
   - 最后消息时间晚于 `state.cursor` 的群，进入待处理列表。
   - 没有新消息的群不处理，进展和推进都不动。
8. **排序截断**：按最后消息时间倒序，最多取 `max_chats_per_round` 个（默认 20）。其余的留到下一轮。

输出：

```json
{
  "ok": true,
  "data": {
    "run_id": "pr_20261129T0930_ab12",
    "chats": [
      {
        "chat_id": "oc_xxx",
        "name": "支付重构",
        "record_id": "recXXX",
        "goal_status": "待明确",
        "goal": "",
        "progress": "",
        "status": "进行中",
        "pending": "",
        "last_msg_at": "2026-11-29T09:12:00+08:00",
        "push": { "today_count": 0, "awaiting_reply": null },
        "new_record": true
      }
    ],
    "deferred": 3,
    "skipped": [{ "chat_id": "oc_yyy", "reason": "thread_mode" }],
    "idled": 2
  }
}
```

`push.awaiting_reply` 不为空时，表示上次推进的对象在推进之后还没有在群里发过言。它的值是 `{"app_id", "name", "at"}`。

### 4.2 目标提炼

只在目标状态为"待明确"时进行。

1. **读取**：用 `messages --for goal` 从 `goal_cursor` 之后开始读。
   - `goal_cursor` 为空时从群的第一条消息读起，第一页读 `goal_first_batch` 条（默认 10），也就是你方案里的"最开始 10 条"。
2. **判断**：技能判断目标是否明确。明确要同时满足以下三条：
   - 由人（不是 bot）提出，或者由人确认了 bot 的复述。
   - 能说清要交付什么，或者要达到什么结果。
   - 不是"先建个群""回头再说"一类的占位话。
3. **结果**：
   - **目标明确**：执行 `update --goal <目标> --title <标题>`。CLI 写入目标和标题，把目标状态改为已明确。
   - **还不明确，且 `has_more` 为真**：继续读下一页，直到找到目标或者读到当前的最后一条消息。每轮读的总量不超过 `max_messages_per_round`（默认 200）。
   - **读完仍不明确**：执行 `update --goal-cursor-only`，只推进 `goal_cursor`，下一轮从这里接着读。不写目标，不推进，也不提醒 owner。
4. **写一次**：目标状态已经是已明确时，`update --goal` 返回 `goal_already_set`。之后目标有变化，只在进展里体现，由人决定要不要手工修改目标。

不只读前 10 条的原因：群建好后，任务往往要过几十条消息才分配下来。只看前 10 条会一直找不到目标。

### 4.3 进展增量总结

1. 用 `messages --for progress` 从 `cursor` 之后开始读。
   - `cursor` 为空（第一次处理这个群）时，从头读起，按页读到最新。
   - 读满 `max_messages_per_round` 条仍有更多时，技能先用已读的部分写总结，剩下的下一轮继续读。
2. 技能的输入是三部分：已有的工作目标、已有的工作进展、新消息。输出是新的工作进展，整体覆盖写入，不追加。
3. 工作进展的格式如下，总长不超过 600 字：

   ```
   [11-29 09:30] 现状：<一句话>
   已完成：<要点>
   进行中：<谁在做什么>
   下一步：<下一步动作及负责方>
   阻塞：<无 / 原因>
   ```

4. 技能同时判断状态（进行中 / 阻塞 / 待决策 / 已完成）和待决策事项。
   - 已完成需要群里有人确认目标已经达成，不能只凭 bot 的说法。
5. 执行 `update --progress <文本> --status <状态> --pending <文本> --cursor <最后一条消息ID>`。CLI 写入这几项，同时更新巡检时间。
   - `--cursor` 必须是本轮 `messages` 返回过的消息 ID，否则返回 `invalid_args`。这样可以防止技能跳过还没读的消息。

### 4.4 推进判定

技能写完进展后，按下面的顺序判断：

1. **状态为已完成**：不推进。
2. **上次推进的对象一直没回应**：不再推进，改为提醒 owner，状态由 CLI 改成需人工关注。
   - "没回应"指 `awaiting_reply` 不为空，并且距推进已经超过 `quiet_minutes`。
   - 提醒的事项标识是 `no-reply:<app_id>:<推进消息ID>`。
3. **命中不推进清单的任一项**：不推进。需要人决策的，执行 `escalate`；其余的只写进展。不推进清单：
   - **技术方案决策**：选型、架构、接口或数据结构设计、方案取舍。
   - **高危操作**：删除数据或资源、生产环境变更或发布、权限和密钥变更、涉及费用的操作、对外发送内容、不可逆的迁移。
   - **需求不清**：目标或验收标准有歧义，或者有人提出的问题还没得到回答。
   - **等待人类输入**：最后的有效消息是在向人提问、请人确认或者等人提供材料。
4. **下一步明确，且由群里某个 bot 负责**：执行 `push`。
5. **其他情况**：不动作。

CLI 在 `push` 里强制执行下面这些规则。不满足时拒绝发送，返回对应的错误码，技能不得绕过：

| 规则 | 默认值 | 拒绝时的错误码 |
| --- | --- | --- |
| 自上次推进以来群里没有新消息，不推 | — | `push_no_new_activity` |
| 群里最后一条消息在 `quiet_minutes` 内（有人正在讨论），不插话 | 120 分钟 | `push_too_soon` |
| 每个群每天推进不超过 `daily_push_limit` 次（按 UTC+8 自然日） | 2 次 | `push_limit_reached` |
| 上次推进的对象还没回应，不重复催 | — | `push_awaiting_reply` |
| 目标是巡检 bot 自己，或者不在群里 | — | `invalid_target` / `bot_unresolved` |

只有 `push_awaiting_reply` 一项需要技能接着处理：转去走第 2 步，提醒 owner。其他错误码只记入本轮汇总。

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

- owner 用 `BOTMUX_OWNER_OPEN_ID`。它属于巡检 bot 的应用，由巡检 bot 发消息时可以直接 @。
- 消息格式是 `<at user_id="ou_owner">名称</at> 【需要决策】<事项>`，下面附选项或者背景。
- 同一个 `--key` 在 30 天内只发一次，重复时返回 `already_escalated`，不算失败。
- 事项标识由技能起，要短而稳定，例如 `选型-消息队列`。同一事项在后续轮次里要用同一个标识。

### 4.6 并发锁

- **锁文件**：`~/.config/muxboard/patrol.lock`，和配置放在同一个目录。内容是 `{run_id, pid, hostname, started_at}`。
- **`begin`**：用独占方式创建锁文件（`open` 时使用 `wx` 标志）。
  - 文件已存在、且 `started_at` 在 `lock_ttl_minutes`（默认 60）之内时，返回 `patrol_running`。
  - 超过这个时长视为上一轮异常中断，覆盖旧锁，并在输出里标出 `stale_lock_taken: true`。
- **写命令**：`messages`、`update`、`push`、`escalate` 都要带 `--run`。CLI 检查锁文件里的 `run_id` 和传入的一致，不一致时返回 `run_mismatch`。这能防止上一轮超时以后，迟到的写入覆盖新一轮的结果。
- **`end`**：删除锁文件，返回本轮统计：`{processed, goals_set, pushed, escalated, deferred, errors}`。技能拿这份统计写汇总。
- **范围**：锁只在单机上有效。多台主机同时巡检的情况不在支持范围内（见第 1 节）。

### 4.7 汇总

本轮结束后，技能用 `botmux send` 把汇总发回巡检会话：

- 处理了几个群，写入了几个目标，推进了几次。
- 提醒了 owner 的事项，逐条列出群名和事项。
- 出错的群和错误码。
- 表格链接。

本轮什么都没做时，只发一句"本轮无更新"。

## 5. 配置与首次引导

### 5.1 配置文件

```json
{
  "base_token": "Xxx",
  "table_id": "tblXxx",
  "fields": { "title": "fldA", "work_chat": "fldB", "...": "..." },
  "url": "https://.../base/Xxx",
  "settings": {
    "scan_days": 7,
    "quiet_minutes": 120,
    "daily_push_limit": 2,
    "goal_first_batch": 10,
    "read_page_size": 50,
    "max_messages_per_round": 200,
    "max_chats_per_round": 20,
    "lock_ttl_minutes": 60,
    "exclude_chats": []
  }
}
```

- **默认值**：`settings` 里缺少的项按上面的默认值处理，人可以直接编辑这个文件调整。
- **配置不存在**：除 `init` 以外的命令返回 `patrol_not_initialized`。
- **字段不全**：配置里缺少模板中的字段时，返回 `patrol_config_incomplete`，并列出缺少的字段。

### 5.2 `muxboard patrol init`

用户在巡检 bot 的任意 botmux 会话里说"初始化巡检"，技能就执行 `init`。流程如下，可以重复执行：

1. **环境检查**：缺少 `BOTMUX_LARK_APP_ID` 时返回 `not_in_botmux`。`init` 不要求在普通群里执行，单聊也可以。
2. **权限检查**：用三个轻量调用探测权限：
   - 列群（读群信息的权限）
   - 读一个群的最近一条消息（读取群内全部消息的权限，见第 7 节）
   - 读表格（多维表格权限）

   缺少权限时返回 `permission_missing`，`message` 里列出缺少的权限，以及在开发者后台申请的位置。
3. **配置已存在**：校验字段是否齐全，然后返回现有表格的链接，不新建表。
4. **用 `--bind` 绑定已有表**：
   - 用 `+field-list` 读出表的字段，按字段名对上模板。
   - 模板里有、表里没有的字段，用 `+field-create` 补建。
   - 字段名相同但类型不对时，返回 `patrol_config_incomplete`，并列出冲突的字段，不改用户的表。
5. **新建表**：按模板执行 `+base-create`，再用 `+field-list` 读回字段 ID，用 `+base-get` 读取链接。
6. **授权**：给 `BOTMUX_OWNER_OPEN_ID` 加管理权限（`drive +member-add --perm full_access`）。
7. **写配置**：把配置写入文件，`settings` 用默认值。

输出：

```json
{
  "ok": true,
  "data": {
    "url": "https://.../base/Xxx",
    "created": true,
    "fields_added": [],
    "chats_total": 12,
    "chats_eligible": 9,
    "chats_skipped": [{ "chat_id": "oc_y", "name": "xx", "reason": "thread_mode" }]
  }
}
```

技能拿到结果后，用 `botmux send` 回复用户以下四项：

1. 表格链接。
2. 巡检 bot 目前所在的群数，以及会被跳过的群。
3. 提醒：只有把巡检 bot 拉进群，那个群才会被巡检。
4. 开启定时的步骤：在 botmux 里给这个会话配置定时消息"执行工作群巡检"，建议每 1～2 小时一次。具体写法等第 9 节第 1 项确认后补进技能。

## 6. 实现

### 6.1 运行环境

| 依赖 | 来源 | 用途 |
| --- | --- | --- |
| `BOTMUX_LARK_APP_ID` | botmux 注入 | 巡检 bot 的 app_id，用来排除自己、指定 `--profile` |
| `BOTMUX_CHAT_ID` | botmux 注入 | 巡检会话，选群时排除它 |
| `BOTMUX_OWNER_OPEN_ID` | botmux 注入 | 授权表格、提醒决策时 @ 的人 |
| `lark-cli` | 本机已安装 | 统一使用 `--as bot`，`--profile` 的规则和 `lib/lark.js` 一致 |
| 巡检配置 | `~/.config/muxboard/patrol.json`，`MUXBOARD_PATROL_CONFIG` 可覆盖 | 见第 5.1 节 |
| 表结构模板 | 插件自带的 `config/patrol.json` | 见第 2 节 |

### 6.2 代码结构

在现有代码上新增，不改动任务看板的命令：

| 路径 | 内容 |
| --- | --- |
| `lib/cli.js` | 增加 `patrol` 分发。这是唯一一处改动的现有文件 |
| `lib/commands/patrol/{init,begin,messages,update,push,escalate,end}.js` | 7 个子命令，每个导出 `run(args, ctx)` |
| `lib/patrol/config.js` | 配置路径、读写、默认值合并、字段校验 |
| `lib/patrol/table.js` | 巡检表读写：`listAll`、`create`、`update`，以及巡检状态 JSON 的读写 |
| `lib/patrol/messages.js` | 拉取消息、按游标分页、抽取纯文本 |
| `lib/patrol/rules.js` | 推进规则校验（纯函数，便于单测） |
| `lib/patrol/lock.js` | 轮次锁 |
| `lib/patrol/provision.js` | 建表、绑表、授权（复用 `lib/provision.js` 里通用的部分，必要时把它们抽出来） |
| `config/patrol.json` | 表结构模板 |
| `skills/patrol/SKILL.md` | 巡检技能 |

可以复用的现有模块：`lib/lark.js`（调用 lark-cli）、`lib/chat.js`（`listMembers`、`send`、`getInfo`）、`lib/workchat.js`（@ 写法）、`lib/errors.js`、`lib/args.js`。

### 6.3 消息抽取

`messages` 返回精简后的消息，以免输出过大：

```json
{
  "ok": true,
  "data": {
    "messages": [
      {
        "id": "om_x",
        "time": "2026-11-29T09:12:00+08:00",
        "sender": { "type": "user", "id": "ou_x", "name": "张三" },
        "text": "这周把支付回调重构完",
        "mentions": ["Beta"]
      }
    ],
    "has_more": true,
    "page_token": "xxx"
  }
}
```

各类消息的处理：

- `text`、`post`：取纯文本。
- `interactive`（卡片）：取标题和文本元素。
- 图片和文件：显示为 `[图片]`、`[文件 名称]`。
- 已撤回的消息：跳过。
- 单条消息超过 2000 字时截断。
- 发送人的类型（人或 bot）由 CLI 标出，技能据此区分人和 bot 说的话。

### 6.4 lark-cli 调用

| 用途 | 命令 | 状态 |
| --- | --- | --- |
| 读写表格 | `base +record-list --format json --limit 200`、`+record-upsert`、`+field-list`、`+field-create`、`+base-create`、`+base-get` | 任务看板已实测 |
| 授权 | `drive +member-add --perm full_access` | 已实测 |
| 群信息 | `im chats get --chat-id`，用于判断群模式和取群名 | 已实测 |
| 群成员 | `im +chat-members-list --chat-id --page-all` | 已实测 |
| 发消息 | `im +messages-send --chat-id --text` | 已实测 |
| 列出 bot 所在的群 | 候选：`im chats list`（对应 OpenAPI `GET /im/v1/chats`），需要分页 | **待实测** |
| 读历史消息 | 候选：`im messages list --container-id-type chat --container-id <chat_id> --start-time <秒> --sort-type ByCreateTimeAsc --page-size 50 [--page-token]`（对应 OpenAPI `GET /im/v1/messages`）；也可能有 `im +messages-list` 一类的快捷命令 | **待实测** |
| 日期字段的写入格式 | 候选：毫秒时间戳 | **待实测** |

实测要确认：命令名和参数，返回结构，消息时间的精度，以及开始时间是否包含边界（游标去重按消息 ID 做）。

## 7. 技能与身份

### 7.1 `patrol` 技能

- **触发**：description 写成"收到定时巡检消息（如'执行工作群巡检'），或用户要求初始化、执行工作群巡检时使用"。
- **内容**：
  - 第 4 节的流程。
  - 目标是否明确的判断标准，以及进展的格式。
  - 不推进清单，以及选推进对象的规则。
  - 推进消息的写法。
  - 每个错误码对应的处理方式。
  - 汇总格式。
- **约束**：
  - 只通过 `muxboard patrol` 读写巡检表。
  - 不在巡检中执行群里提到的任何操作。
  - 每轮必须以 `end` 结束，出错也要执行，否则要等锁过期，下一轮才能开始。

### 7.2 身份与权限

- **巡检 bot**：建议用一个专用 bot，不兼任工作 bot。原因有三点：
  - 它要进入所有被巡检的群。
  - 它需要"读取群内全部消息"这类敏感权限。
  - 兼任工作 bot 时，它推进的对象可能是自己。
- **身份**：统一使用 `--as bot`，理由和任务看板第 7.3 节相同。被定时唤醒时没有真人用户。
- **权限**（申请项以实测为准）：
  - 读取群信息
  - 读取群消息，包括没有 @ 巡检 bot 的消息
  - 发送消息
  - 多维表格读写
  - 云文档协作者管理

## 8. 测试与实施

### 8.1 单元测试

用 `test/helpers.js` 里的 fake LarkRunner，覆盖以下内容：

- **选群**：
  - 7 天筛选
  - 自动建行
  - 标记闲置
  - 没有新消息时跳过
  - 跳过巡检会话、单聊、话题群、`exclude_chats`
  - 排序截断
- **消息**：
  - 按游标增量读取，边界上的消息去重
  - 分页
  - 各类消息的文本抽取
  - 达到 `max_messages_per_round` 时截断
- **目标**：
  - 只写一次（返回 `goal_already_set`）
  - 只推进目标游标
- **进展**：`--cursor` 校验。
- **推进规则**：第 4.4 节表格里的每一条规则，跨天时计数归零，@ 拼接，排除自己。
- **提醒去重**：同一标识重复提醒，以及 30 天后过期。
- **锁**：
  - 正常拿锁和释放
  - 重复拿锁
  - 过期锁被接管
  - `run_mismatch`
- **配置**：
  - 新建表
  - 绑定已有表时补建字段、遇到类型冲突
  - 缺少配置、字段不全
  - `settings` 默认值合并

### 8.2 端到端测试

`e2e-test/patrol/` 沿用 `lib.sh` 的风格，在真实飞书环境里运行：

1. 建测试群，拉入巡检 bot 和一个工作 bot，人发 3 条闲聊、再发 1 条明确目标。
   - 预期：`begin` 选中这个群，目标在第二页被找到并写入。
2. 再发几条消息。
   - 预期：`update` 只处理增量消息，游标前移。
3. 测试推进：
   - 预期：最后一条消息在 2 小时内时被拒绝。
   - 把 `quiet_minutes` 改成 0 后推进成功，工作 bot 被唤醒。
   - 当天第 3 次推进被拒绝。
4. 工作 bot 不回复时再推进。
   - 预期：返回 `push_awaiting_reply`，`escalate` 只 @ owner 一次。
5. 两个 `begin` 并发执行。
   - 预期：第二个返回 `patrol_running`。
6. 删除配置后执行 `init`，分别验证新建表和用 `--bind` 绑定表。

### 8.3 实施步骤

1. 实测第 6.4 节标为待实测的命令，结果写回本文档。
2. 实现配置和 `init`，用真实环境建一张巡检表。
3. 实现 `begin`、`messages`、`update`、`end` 和锁，补单元测试。
4. 实现 `push`、`escalate` 和规则校验，补单元测试。
5. 编写 `patrol` 技能，跑端到端测试。
6. 接入 botmux 定时，在 2～3 个真实群里试运行一周，再根据效果调整阈值和判断标准。
7. 两处的版本号（`plugin.json` 和 `package.json`）都升到 0.3.0，在 README 里补充巡检的说明。

## 9. 待确认与风险

| # | 问题 | 影响 | 建议 |
| --- | --- | --- | --- |
| 1 | botmux 定时怎么配置：触发消息发到哪个会话，是和 owner 的单聊，还是一个专用的巡检群 | 技能里的开启说明、汇总发到哪里 | 建议用专用的巡检群，方便多人查看汇总 |
| 2 | 给巡检 bot 开通"读取群内全部消息"权限后，botmux 会不会把每条群消息都当成唤醒 | 可能在每个群里给巡检 bot 拉起会话，消耗巨大 | 实测确认 botmux 只在 @ 时唤醒；不能确认的话，先用专用 bot 小范围试用 |
| 3 | 读消息、列群、日期字段写入的 lark-cli 命令（第 6.4 节） | 阻塞实现 | 实施第 1 步先实测 |
| 4 | 要不要支持话题模式群 | 话题群的消息按话题组织，读取方式不同 | 第一版跳过，确认需要后再做 |
| 5 | 提醒决策时 @ 谁：`BOTMUX_OWNER_OPEN_ID`，还是各群的群主 | 不同群的负责人可能不同 | 第一版用 owner；以后可以加"群主优先"的配置项 |
| 6 | 阈值默认值：静默 2 小时、每群每天 2 次、每轮 20 个群、7 天 | 推进的力度和成本 | 先用这组默认值，试运行后再调 |
| 7 | 群成员是否知道巡检 bot 会读取全部群消息 | 合规和信任 | 拉巡检 bot 入群时，在群里发一条说明 |
| 8 | 巡检模型的判断出错，例如把高危操作误判成可以推进 | 可能误推进 | 推进消息里固定带上"高危操作先等人确认"的提醒；被推进的 bot 自己也有权限确认机制 |
