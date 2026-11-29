# 工作群巡检技术设计

## 结论

在 `botmux-extend` 插件里新增 `patrol` 技能和 `muxboard patrol` 子命令，定位是 owner 的个人助理：统一跟踪、推进 owner 登记在巡检表里的所有工作群。巡检 bot 被 botmux 定时唤醒后执行一轮巡检，做四件事：

1. 从巡检表里选出最近 7 天有新消息的群。不在表里的群一律不管，owner 删掉某一行就停止巡检那个群。
2. 读取各群的新消息：目标还没明确的，提炼工作目标（只在为空时写入，长期找不到时问 owner）；同时增量更新工作进展。
3. 对不涉及技术方案决策、高危操作的事项，@ 群里负责的 bot 推动它往下做。需要人来决定的事项，在群里 @ owner，同一事项只提醒一次。
4. 本轮结束后，在巡检 bot 和 owner 的单聊里发汇总。免打扰时段只更新表格，不 @ 任何人。

设计上有两条简化原则：

- **表只存结果，不存状态**：巡检表只有 6 个字段。防骚扰计数、是否提醒过、推进后有没有回应，都由 CLI 从群聊天记录里统计巡检 bot 自己发过的消息得出，不另存状态。
- **只有一个写表者**：每个群交给一个 subagent 只读消息、做判断、发推进或提醒消息，返回结构化短结果；主 agent 统一用 `muxboard patrol update` 写表。不需要并发锁。

分工与 `task-board` 一致：

- **CLI 负责确定性的部分**：配置、建表、登记、拉消息并压缩、读写表格、从聊天记录统计推进情况。防骚扰和免打扰规则也在 CLI 里强制执行。
- **技能负责判断**：提炼目标、总结进展、决定推不推进、写推进消息。
- bot 只通过 `muxboard patrol` 读写巡检表，不直接用 lark-cli 写表。

巡检表是独立的多维表格，配置在 `~/.config/muxboard/patrol.json`，和任务看板互不影响。

**助理 bot 身份**：巡检固定由配置里的 `assistant_app_id` 这个 bot 执行，每轮开始先校验 lark-cli 当前身份（第 7.2 节）。

**lark-cli 命令**：读消息、发单聊等命令已用 lark-cli 1.0.100 的 `--help`、`--dry-run` 和源码确认（第 6.4 节）；需要真实凭证才能确认的几点列在第 9 节。

## 1. 范围

### 目标

- 定时巡检，触发方式和执行逻辑解耦。botmux 不会主动推送群消息，所以靠 botmux 定时唤醒；手动发同样的消息也能触发同一轮巡检。
- 每个登记的工作群一行，记录任务标题、工作目标、工作进展、是否需人工关注，以及已处理到的最后一条消息时间。
- 群建好但任务还没分配时，不写目标，等人给出明确目标后再写；建群 3 天仍没有目标时问 owner 一次。
- 在规则允许的范围内主动推进，需要人决策的事项提醒到人。
- owner 能在单聊里收到每轮汇总，也能随时查询各群状态。
- 首次使用时有引导：新建或绑定表格，检查权限，输出表格链接、登记群的方法和触发消息约定。

### 非目标

- 不管巡检表以外的群，不自动登记群。
- 不替 bot 干活。巡检只发推进消息，具体工作由被 @ 的 bot 在自己的会话里完成。
- 不做技术方案决策，不批准、也不执行高危操作。
- 不读写 muxboard 任务看板，不替 `task-board` 派活（只从群描述里读出关联的任务 ID，见第 4.7 节）。
- 第一版只支持普通群。话题模式群（`group_message_type=thread`）和单聊跳过。
- 不在表里存状态字段（状态、待决策事项、推进记录等），这些信息写在进展文本里，或者从聊天记录里统计。
- 不做轮次互斥。巡检只在一台主机上、由 botmux 定时按间隔触发，两轮重叠的情况见第 9 节。

## 2. 表结构

巡检表的配置记在 `~/.config/muxboard/patrol.json`，环境变量 `MUXBOARD_PATROL_CONFIG` 可以指定其他路径。配置内容是 base token、table ID、字段 ID 映射、表格链接、助理 bot 和巡检参数（见第 5 节）。

和任务看板一样，CLI 内部用字段 ID 读写，不用字段名。一个工作群对应一行，按"工作群"字段定位。行由 owner 登记（手工加行，或执行 `muxboard patrol add`），巡检不会自动建行；owner 删掉一行，就停止巡检那个群。

| 字段名 | 逻辑名 | 类型 | 写入方 | 说明 |
| --- | --- | --- | --- | --- |
| 任务标题 | `title` | 文本（主字段） | owner / 主 agent | 登记时可空，CLI 补成群名；目标第一次写入时一并改成提炼出的标题 |
| 工作群 | `work_chat` | 群组（单选） | owner / CLI | 登记时写入，之后不改 |
| 工作目标 | `goal` | 文本 | 主 agent / owner | 为空表示目标未明确。CLI 只在为空时写入，所以 owner 手工填写或修改的目标不会被覆盖 |
| 工作进展 | `progress` | 文本 | 主 agent | 每轮覆盖为最新总结，格式见第 4.3 节。待决策事项、需人工关注的原因、已完成或闲置、关联任务都写在这里 |
| 需人工关注 | `attention` | 复选框 | 主 agent / owner | CLI 只勾选、不取消；只有 owner 能取消。勾选期间不推进 |
| 最后更新时间 | `cursor_at` | 日期 | 主 agent | 已处理到的最后一条消息的时间（毫秒），兼作增量游标；为空表示还没处理过 |

几点约定：

- **游标精度**：消息接口的 `start_time` 只到秒，CLI 按 `start_time = floor(cursor_at / 1000)` 拉取，再丢掉 `create_time <= cursor_at` 的消息，避免重复处理同一秒内的消息。
- **游标只前进**：`update --cursor` 早于表里现有值时返回 `invalid_args`。
- **需人工关注的原因**：写在进展末尾一行 `【需人工关注】<原因>`。主 agent 覆盖进展时，技能要保留这一行，直到 owner 取消勾选。

### 模板 `config/patrol.json`

格式和 `config/board.json` 一致，不含 ID。日期字段的类型名 `datetime`、复选框的类型名 `checkbox` 待实测（任务看板只用过 `updated_at`）。

```json
{
  "base_name": "工作群巡检",
  "table_name": "工作群",
  "fields": {
    "title": { "name": "任务标题", "type": "text" },
    "work_chat": { "name": "工作群", "type": "group_chat", "multiple": false },
    "goal": { "name": "工作目标", "type": "text" },
    "progress": { "name": "工作进展", "type": "text" },
    "attention": { "name": "需人工关注", "type": "checkbox" },
    "cursor_at": { "name": "最后更新时间", "type": "datetime", "style": { "format": "yyyy/MM/dd HH:mm" } }
  }
}
```

## 3. 架构

### 3.1 触发

botmux 定时由用户自行配置。约定如下：

- **触发消息**：向巡检 bot 的任一 botmux 会话发送"执行工作群巡检"。会话被唤醒后，按 `patrol` 技能执行一轮巡检。建议发到巡检 bot 和 owner 的单聊，频率每 1～2 小时一次。
- 触发消息只起唤醒作用，不带参数，所以手动发同样的消息也能触发。
- 汇总固定发到巡检 bot 和 owner 的单聊（第 4.8 节），和触发消息来自哪个会话无关。

### 3.2 分工

| 环节 | CLI（`muxboard patrol`） | 主 agent（`patrol` SKILL.md） | 群 subagent |
| --- | --- | --- | --- |
| 首次引导 | 权限检查、建表或绑表、授权、写配置 | 把结果和使用说明回复给用户 | — |
| 登记 | `add` 写入一行 | 按 owner 的要求执行 `add` | — |
| 选群 | 读表、成员检查、7 天筛选、读出关联任务、排序截断 | 拿到群列表 | — |
| 分派 | — | 每群启动一个 subagent（Claude Code 自身机制），控制并发 | — |
| 读消息 | 分批拉取、压缩、按游标增量 | — | 决定读几批 |
| 目标 | 只在为空时写入 | 执行 `update --goal` | 判断目标是否明确，提炼标题和目标 |
| 进展 | 写入、推进游标 | 执行 `update --progress --cursor` | 滚动总结 |
| 推进 | 从聊天记录统计并校验防骚扰和免打扰规则、解析 @ 对象、发消息 | — | 判断能不能推、推谁、说什么 |
| 提醒 owner | 从聊天记录去重、免打扰时拒发、@ owner | — | 判断哪些事项需要人决策，给事项起标识 |
| 需人工关注 | 只勾选、不取消 | 执行 `update --attention` | 判断是否需要，给出原因 |
| 汇总 | 给 owner 发单聊、免打扰时拒发 | 汇总各群结果，写汇总正文 | 返回结构化结果 |

写表只发生在主 agent 一处：subagent 不调用 `update`，各群的写入由主 agent 串行执行，因此不需要锁。

### 3.3 命令总览

| 命令 | 作用 |
| --- | --- |
| `muxboard patrol init [--assistant <app_id>] [--bind <表格链接或 base token> --table <table_id>]` | 首次引导：选定助理 bot，检查权限，新建或绑定巡检表，写配置 |
| `muxboard patrol add <chat_id> [--title <标题>]` | 登记一个群；已登记时返回现有行 |
| `muxboard patrol show [--attention]` | 列出表内各群的精简信息，供 owner 在单聊里查询 |
| `muxboard patrol begin` | 校验身份，选出本轮要处理的群 |
| `muxboard patrol messages <chat_id> [--after <毫秒>] [--page-token T]` | 读一批压缩后的消息；`--after` 缺省时取表里的最后更新时间 |
| `muxboard patrol update <chat_id> [--title] [--goal] [--progress] [--attention] [--cursor <毫秒>]` | 写表：目标只在为空时写，游标只前进，需人工关注只勾选 |
| `muxboard patrol push <chat_id> --bot <app_id> --text <内容>` | 从聊天记录校验规则后 @ 目标 bot 发推进消息 |
| `muxboard patrol escalate <chat_id> --key <事项标识> --text <内容>` | 在群里 @ owner 提醒决策，聊天记录里提醒过的同一标识不再发 |
| `muxboard patrol report --text <内容>` | 给 owner 发单聊汇总；免打扰时段返回 `dnd_deferred` |

输出约定和任务看板一致：成功时输出 `{"ok": true, "data": {...}}`，退出码 0；失败时输出 `{"ok": false, "error": {"code", "message"}}`，退出码 1。

### 3.4 错误码

| 错误码 | 含义 | 技能的处理 |
| --- | --- | --- |
| `patrol_not_initialized` | 配置不存在 | 提示用户先初始化 |
| `patrol_config_incomplete` | 表缺字段或字段类型冲突 | 把 `message` 原样转给用户 |
| `permission_missing` | 缺少 lark-cli 权限 | 把缺少的权限转给用户 |
| `not_in_botmux` | 缺少 botmux 环境变量 | 提示在 botmux 会话里执行 |
| `assistant_mismatch` | lark-cli 当前身份不是配置里的助理 bot | 提示在助理 bot 的会话里执行，本轮结束 |
| `not_registered` | 群不在巡检表里 | 跳过 |
| `invalid_args` | 参数不对，含 `--cursor` 早于表里现有值 | 修正后重试一次 |
| `goal_already_set` | 工作目标已不为空 | 不再写目标 |
| `push_no_new_activity` / `push_too_soon` / `push_limit_reached` | 推进被规则拒绝 | 记入结果，不重试 |
| `push_awaiting_reply` | 上次推进的对象还没回应 | 转去提醒 owner（第 4.4 节） |
| `needs_attention` | 已勾选需人工关注 | 记入结果，不重试 |
| `invalid_target` / `bot_unresolved` | 对象是自己或不在群里 | 记入结果 |
| `already_escalated` | 同一事项已提醒过 | 不算失败 |
| `dnd_deferred` | 免打扰时段，消息没发 | 不算失败，下一轮重新判断 |

## 4. 一轮巡检流程

```
主 agent：begin ──► 对每个群启动 subagent（并发 3）──► 收集结构化结果 ──► 逐群 update ──► report
subagent：messages（从游标起，逐批）──► 判断目标 + 滚动总结
          判断推进 ──► push / escalate / 不动作 ──► 返回结构化结果（不写表）
```

### 4.1 `begin`：选群

1. **校验身份**：按第 7.2 节比对 lark-cli 当前身份和 `assistant_app_id`，不一致返回 `assistant_mismatch`。
2. **读表**：一次读出巡检表全部记录（分页读完），只处理表里的群。
   - 不用过滤条件查询，因为群组字段的过滤写法没有实测过；表的规模在几百行以内，全量读取可以接受。
   - "工作群"为空的行跳过。任务标题为空时补成群名。
3. **检查群**：对每个群执行 `im chats get`。
   - 巡检 bot 不在群里（调用失败）：勾选需人工关注，在进展末尾写原因"巡检 bot 不在群里"，跳过。这是 `begin` 唯一的写表动作，在 subagent 启动前完成。
   - 单聊和话题模式群：跳过，记入 `skipped`。
   - 群描述里有 `muxboard task=rec...`：在输出里带上 `board_task`，不入表。
4. **7 天筛选**：对每个群按 `start_time = now - scan_days`、倒序取 1 条消息。
   - 取不到消息：7 天内没有新消息，本轮不处理。不写任何状态，下次有新消息再处理。
   - 取到的最后一条消息时间不晚于"最后更新时间"：没有新消息，本轮不处理。
   - 其余的进入待处理列表。
5. **问目标的补充筛选**：工作目标为空、建群已满 `goal_ask_days`（默认 3 天，以能读到的最早一条消息时间为准）、且聊天记录里没问过 owner 的群，即使没有新消息也进入待处理列表，用来提醒 owner。
6. **排序截断**：按最后消息时间倒序，最多取 `max_chats_per_round` 个（默认 20）。其余的留到下一轮。

输出：

```json
{
  "ok": true,
  "data": {
    "dnd": false,
    "chats": [
      {
        "chat_id": "oc_xxx",
        "name": "支付重构",
        "record_id": "recXXX",
        "title": "支付重构",
        "goal": "",
        "progress": "",
        "attention": false,
        "cursor_at": null,
        "last_msg_at": 1764400000000,
        "board_task": "",
        "push": { "today_count": 0, "awaiting_reply": null },
        "ask_goal": false
      }
    ],
    "skipped": [{ "chat_id": "oc_yyy", "reason": "thread_mode" }],
    "attention_marked": 1
  }
}
```

- `push` 由 CLI 从聊天记录统计（第 4.4 节）。`awaiting_reply` 不为空时，表示上次推进的对象在推进之后还没有在群里发过言，值是 `{"app_id", "name", "at"}`。
- `ask_goal` 为真时，表示该群满足"建群 3 天仍无目标、还没问过"的条件。
- `dnd` 为真时，表示本轮处在免打扰时段（第 4.6 节）。

### 4.2 目标提炼

只在工作目标为空时进行，和进展总结在同一次读取里完成，不单独维护目标游标。

1. **读取**：subagent 用 `messages` 从"最后更新时间"之后开始读。
   - 最后更新时间为空（第一次处理这个群）时，从群的第一条消息读起，第一批读 `goal_first_batch` 条（默认 10），也就是最初方案里的"最开始 10 条"。
2. **判断**：每读一批，技能判断目标是否明确。明确要同时满足以下三条：
   - 由人（不是 bot）提出，或者由人确认了 bot 的复述。
   - 能说清要交付什么，或者要达到什么结果。
   - 不是"先建个群""回头再说"一类的占位话。
3. **结果**：
   - **目标明确**：在结果里返回 `goal` 和 `title`，由主 agent 执行 `update --goal --title`。工作目标已不为空（例如 owner 刚手工填了）时，CLI 返回 `goal_already_set`，主 agent 忽略即可。
   - **还不明确，且 `has_more` 为真**：继续读下一批，直到找到目标或者读到当前的最后一条消息。每轮最多读 `max_batches_per_chat` 批（默认 5）。
   - **读完仍不明确**：不返回目标。游标照常前进，下一轮只读之后的新消息，已经判断过的消息不再重读。
4. **问 owner**：读完仍不明确且 `ask_goal` 为真时，执行 `escalate --key goal-missing`，在群里 @ owner 问一次这个群的工作目标。owner 在群里的回答会被下一轮读到。
5. **写一次**：工作目标不为空后不再提炼。之后目标有变化，只在进展里体现，由人决定要不要手工修改目标。

不只读前 10 条的原因：群建好后，任务往往要过几十条消息才分配下来。只看前 10 条会一直找不到目标。

### 4.3 进展增量总结

1. subagent 用 `messages` 从"最后更新时间"之后开始读，每次返回一批压缩后的消息（第 6.3 节）。
2. **滚动总结**：每读一批，就把这批消息合并进当前的工作进展。
   - subagent 的上下文里只保留"工作目标 + 当前进展 + 本批消息"，读下一批前丢掉上一批的原文。
   - 每轮最多读 `max_batches_per_chat` 批，剩下的下一轮继续。
   - subagent 不写表。中途出错时，本群这一轮的结果作废，游标没有前进，下一轮从原位置重读；每轮读取量有上限，重读的代价可控。
3. 工作进展的格式如下，总长不超过 600 字：

   ```
   [11-29 09:30] 现状：<进行中 / 阻塞 / 待决策 / 已完成 / 闲置>，<一句话>
   已完成：<要点>
   进行中：<谁在做什么>
   下一步：<下一步动作及负责方>
   阻塞：<无 / 原因>
   待决策：<无 / 事项>
   关联任务：<rec...，仅关联任务看板的群>
   【需人工关注】<原因，仅勾选时>
   ```

4. **已完成和闲置**：不再设状态字段，写在"现状"里。
   - 已完成需要群里有人确认目标已经达成，不能只凭 bot 的说法。写成已完成后，后续轮次不再推进；群里出现新消息时，由技能按内容重新判断。
   - 7 天内没有新消息的群不会被选中，表里保持最后一次的进展，不需要另行标记闲置。
5. **返回结果**：读完后，subagent 返回本群结果，其中 `cursor` 是本轮读到的最后一条消息的 `create_time`（毫秒）。主 agent 执行 `update --progress <文本> --cursor <毫秒>`，有目标时一并带上 `--goal --title`，需要时带上 `--attention`。

### 4.4 推进判定

技能写完进展后，按下面的顺序判断：

1. **现状为已完成，或者已勾选需人工关注**：不推进。
2. **上次推进的对象一直没回应**：不再推进，改为提醒 owner，结果里返回 `needs_attention`，原因"推进后无回应"。
   - "没回应"指 `awaiting_reply` 不为空，并且距推进已经超过 `quiet_minutes`。
   - 提醒的事项标识是 `no-reply:<app_id>`。
3. **命中不推进清单的任一项**：不推进。需要人决策的，执行 `escalate`；其余的只写进展。不推进清单：
   - **技术方案决策**：选型、架构、接口或数据结构设计、方案取舍。
   - **高危操作**：删除数据或资源、生产环境变更或发布、权限和密钥变更、涉及费用的操作、对外发送内容、不可逆的迁移。
   - **需求不清**：目标或验收标准有歧义，或者有人提出的问题还没得到回答。
   - **等待人类输入**：最后的有效消息是在向人提问、请人确认或者等人提供材料。
4. **关联了任务看板的群**：只按第 4.7 节的限制推进。
5. **下一步明确，且由群里某个 bot 负责**：执行 `push`。
6. **其他情况**：不动作。

**从聊天记录统计，不存状态**：`push` 和 `escalate` 执行前，CLI 按 `start_time = now - scan_days` 拉取该群消息，挑出巡检 bot 自己发的（`sender.id == assistant_app_id`），按消息开头的标记识别：

- `【巡检推进】`：推进消息。按 UTC+8 自然日计数得出当天推进次数；最近一条推进消息的 @ 对象和时间，用来判断有没有新消息、对象有没有回应（对象 bot 在推进之后发过言即算回应）。
- `【需要决策】`、`【请明确目标】`、`【推进无回应】`：提醒 owner 的消息，末尾带 `#<事项标识>`，用于去重。

`begin` 输出里的 `push` 也用同样的方法得出。

CLI 在 `push` 里强制执行下面这些规则。不满足时拒绝发送，返回对应的错误码，技能不得绕过：

| 规则 | 默认值 | 拒绝时的错误码 |
| --- | --- | --- |
| 最近一条推进消息之后，群里没有别人发过消息，不推 | — | `push_no_new_activity` |
| 群里最后一条别人发的消息在 `quiet_minutes` 内（有人正在讨论），不插话 | 120 分钟 | `push_too_soon` |
| 每个群每天推进不超过 `daily_push_limit` 次（按 UTC+8 自然日） | 2 次 | `push_limit_reached` |
| 上次推进的对象还没回应，不重复催 | — | `push_awaiting_reply` |
| 表里已勾选需人工关注 | — | `needs_attention` |
| 免打扰时段 | 见第 4.6 节 | `dnd_deferred` |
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
- CLI 把 `<at user_id="ou_xxx">名称</at>` 和标记拼在消息开头，用 `im +messages-send` 发出。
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
- 消息格式是 `<at user_id="ou_owner">名称</at> 【需要决策】<事项> #<事项标识>`，下面附选项或者背景。问目标时用 `【请明确目标】`，推进无回应时用 `【推进无回应】`。
- 同一个 `--key` 在聊天记录的 `scan_days`（7 天）范围内只发一次，重复时返回 `already_escalated`，不算失败。超过 7 天仍未解决的事项会再提醒一次。
- 免打扰时段返回 `dnd_deferred`，消息没发出，聊天记录里也就没有，下一轮非免打扰时段重新判断、重新提醒。
- 事项标识由技能起，要短而稳定，例如 `选型-消息队列`。同一事项在后续轮次里要用同一个标识。

### 4.6 免打扰

- **配置**：`dnd.hours`（默认 `22:00-08:00`，UTC+8）和 `dnd.weekends`（默认 `true`）。
- **免打扰时段内**：巡检照常读消息、更新表格；`push`、`escalate`、`report` 都不发消息，返回 `dnd_deferred`。
- **延后的提醒**：不留记录，下一轮非免打扰时段由技能重新判断、重新提醒。
- **汇总**：免打扰时段的汇总不发、也不累积。第一轮非免打扰巡检的汇总按当时的表格内容写，需人工关注和待决策的群照样会出现在里面。

### 4.7 关联任务看板

群描述里有 `muxboard task=rec...` 的群，是 `task-board` 拆分出来的工作群，派活和调度由 `task-board` 负责。`begin` 每轮从群描述里读出任务 ID，只在进展里注明，不单独成列。巡检在这类群里只做催办，不做派活：

- 推进消息只能提醒"已经在做事的 bot"汇报进度或继续当前工作。
- 不建议任何 bot 领取、分派、拆分任务，也不建议改任务状态。这类下一步写进进展，交给 `task-board`。
- 最后一条消息是 `task-board` 的派发或汇报消息（包含 `rec` 开头的任务 ID），且在 `quiet_minutes` 内时，不推进。
- 巡检不读写任务看板。

### 4.8 subagent 分派与汇总

**主 agent**：

1. 执行 `begin`，拿到群列表。
2. 对每个群启动一个 subagent（Agent 工具），最多同时运行 `concurrency` 个（默认 3）。传给 subagent 的只有：`begin` 里这个群的那一条记录、`dnd` 标志，以及 `skills/patrol/worker.md` 里的处理规则。
3. 收集每个 subagent 返回的结构化结果，逐群执行一次 `update` 写表。
4. 汇总各群结果，执行 `report`。

主 agent 不读任何消息原文，上下文只随群数线性增长，每个群约一百个 token（主要是进展文本）。

**subagent**：按第 4.2～4.5、4.7 节处理一个群，只调用 `messages`、`push`、`escalate`，不调用 `update`。最后只返回一段 JSON：

```json
{
  "chat_id": "oc_x",
  "result": "pushed",
  "goal": "这周把支付回调重构完",
  "title": "支付回调重构",
  "progress": "[11-29 09:30] 现状：进行中，……",
  "needs_attention": false,
  "attention_reason": "",
  "cursor": 1764400000000,
  "note": "@Beta 继续联调"
}
```

- `result` 取值为 `pushed`、`escalated`、`updated`、`no_change`、`error`。
- `goal`、`title` 只在本轮提炼出目标时出现。
- `needs_attention` 为真时，主 agent 执行 `update --attention`，并确认进展末尾带有原因行。
- 出错时也要返回 `error` 和错误码，不带 `cursor`，主 agent 不写这个群。

subagent 的所有 lark-cli 调用同样经 `muxboard patrol` 发出，继承第 7.2 节的身份校验，不单独传身份参数。

**汇总**：技能用 `report` 发到巡检 bot 和 owner 的单聊，内容是：

- 推进中：本轮推进了哪些群、推了谁。
- 卡住：现状为阻塞或勾选了需人工关注的群，附原因。
- 待 owner 决策：本轮提醒的事项，逐条列出群名和事项。
- 出错的群和错误码，以及表格链接。

本轮什么都没做时不发汇总，避免刷屏。

**查询**：owner 在单聊里问"各群现在怎么样"一类的问题时，技能执行 `show`，按需带 `--attention` 过滤，再整理成回答。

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
3. 不在表里的群不会被巡检；要停止巡检某个群，删掉那一行即可。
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
| `lib/commands/patrol/{init,add,show,begin,messages,update,push,escalate,report}.js` | 9 个子命令，每个导出 `run(args, ctx)` |
| `lib/patrol/config.js` | 配置路径、读写、默认值合并、字段校验 |
| `lib/patrol/table.js` | 巡检表读写：`listAll`、`create`、`update`（目标只在为空时写、游标只前进、需人工关注只勾选） |
| `lib/patrol/messages.js` | 拉取消息、按游标分批、压缩 |
| `lib/patrol/history.js` | 从聊天记录里挑出巡检 bot 自己的消息，统计推进次数、最近推进、是否回应、已提醒的事项标识 |
| `lib/patrol/rules.js` | 推进规则和免打扰校验（纯函数，便于单测） |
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
        "create_time": 1764400000000,
        "time": "11-29 09:12",
        "sender": { "type": "user", "name": "张三" },
        "text": "这周把支付回调重构完",
        "mentions": ["Beta"]
      }
    ],
    "last_create_time": 1764400000000,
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
- 只保留技能需要的字段：`time` 精确到分钟供阅读，另带毫秒级 `create_time` 用作游标；发送人只留类型和名称，不返回原始 JSON。
- 巡检 bot 自己发的消息标为 `self`，技能据此识别自己之前的推进和提醒。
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

实测要确认：`start_time` 是否包含边界（CLI 按 `create_time > cursor_at` 再过滤一次，见第 2 节）。

## 7. 技能与身份

### 7.1 `patrol` 技能

- **触发**：description 写成"收到定时巡检消息（如'执行工作群巡检'），或用户要求初始化巡检、登记工作群、查询各群进展时使用"。
- **`SKILL.md`（主 agent）**：
  - 初始化、登记、查询的处理方式。
  - 第 4.8 节的调度流程、逐群 `update` 写表，以及汇总格式。
  - 每个错误码对应的处理方式。
- **`worker.md`（subagent）**：
  - 第 4.2～4.5、4.7 节的规则：目标判断标准、进展格式和滚动总结、不推进清单、选推进对象、推进消息写法。
  - 返回结果的格式（第 4.8 节）；不调用 `update`。
- **约束**：
  - 只通过 `muxboard patrol` 读写巡检表，写表只在主 agent。
  - 不在巡检中执行群里提到的任何操作。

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
  - 只处理表内的群，跳过"工作群"为空的行；删除的行不再出现
  - 巡检 bot 不在群里时勾选需人工关注，进展末尾写原因
  - 任务标题为空时补成群名
  - 7 天内无消息、最后消息不晚于最后更新时间时跳过
  - 从群描述读出关联任务，不写表
  - 建群满 3 天、无目标、没问过时 `ask_goal` 为真
  - 跳过单聊、话题群
  - 排序截断
- **消息**：
  - 按最后更新时间增量读取，同一秒内的消息按 `create_time` 去重
  - 分批：条数和字数上限各自生效
  - 压缩：各类消息的文本抽取、系统消息合并、超长截断、自己的消息标为 `self`
  - 达到 `max_batches_per_chat` 时停止
- **写表（`update`）**：
  - 目标只在为空时写入，否则返回 `goal_already_set`；owner 手填的目标不被覆盖
  - 游标早于现有值时返回 `invalid_args`
  - 需人工关注只勾选、不取消
- **聊天记录统计（`history.js`）**：按标记识别推进和提醒消息，当天推进次数（跨天归零）、最近推进的对象和时间、对象是否回应、7 天内已提醒的事项标识。
- **推进规则**：第 4.4 节表格里的每一条规则，@ 拼接，排除自己。
- **免打扰**：时段和周末判断，`push`、`escalate`、`report` 返回 `dnd_deferred`。
- **提醒去重**：7 天内同一标识重复提醒返回 `already_escalated`，超过 7 天可再提醒。
- **身份**：botmux 内外的传参、`whoami` 返回的 `appId` 不一致时返回 `assistant_mismatch`。
- **`show`**：`--attention` 过滤。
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
   - 预期：只处理增量消息，最后更新时间前移。
3. 测试推进：
   - 预期：最后一条消息在 2 小时内时被拒绝。
   - 把 `quiet_minutes` 改成 0 后推进成功，工作 bot 被唤醒。
   - 当天第 3 次推进被拒绝。
4. 工作 bot 不回复时再推进。
   - 预期：返回 `push_awaiting_reply`，`escalate` 只 @ owner 一次，需人工关注被勾选。
5. 在表里删掉这个群的行。
   - 预期：下一轮不再处理这个群。
6. 把免打扰时段设成覆盖当前时间。
   - 预期：表格照常更新，`push` 和 `report` 返回 `dnd_deferred`。
7. 在 botmux 会话里触发一轮完整巡检。
   - 预期：每个群由一个 subagent 处理，表格只由主 agent 写入，owner 单聊收到汇总。
8. 删除配置后执行 `init`，分别验证新建表和用 `--bind` 绑定表。

### 8.3 实施步骤

1. 用真实凭证实测第 9 节列出的待确认项，结果写回本文档。
2. 实现配置、`init`、`add`、`show`，用真实环境建一张巡检表。
3. 实现 `begin`、`messages`、`update` 和聊天记录统计，补单元测试。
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
| 7 | 两轮巡检重叠（上一轮还没跑完，下一次定时又到了） | 同一个群可能被推进两次；写表是覆盖写，后写的生效 | 定时间隔不小于 1 小时；推进前 CLI 重新从聊天记录统计，第二次会被 `push_no_new_activity` 拦下 |
| 8 | 群成员是否知道巡检 bot 会读取全部群消息 | 合规和信任 | 拉巡检 bot 入群时，在群里发一条说明 |
| 9 | 巡检模型的判断出错，例如把高危操作误判成可以推进 | 可能误推进 | 推进消息里固定带上"高危操作先等人确认"的提醒；被推进的 bot 自己也有权限确认机制 |
