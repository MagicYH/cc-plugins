# 数字人管家技术设计

## 1. 结论与推荐

把 feishu-inbox 插件改名为 **butler（数字人管家）**，定位从"群消息助理"改成"替我分诊、替我推进事情的管家"。它做四件事：

1. **只记要我判断、且够重要的事**：扫群抽待办时先分诊。只有技术方案、关键审批、需求决策、由人指派给我的开发任务四类才记，还要过重要性门槛（影响范围、不可逆、有明确截止日期、有人被我阻塞，至少占一条；有明确截止日期的一律记）；同一议题已有待办时只追加证据；直接 @ 我的小问题只在汇总「顺手看看」里列一下，不入表。每天新增条数先不设上限，试运行后看噪声再定。Bot 顺手 @ 我分配的任务、广播、派给别人的事一律不记。
2. **处理完的事自动销账**：收件段读新消息时，同时核对这个群里还没关闭的待办，只认结果、不认回复：看到对方确认接受、审批通过、方案定稿、MR 合入或部署完成并被确认、事情被取消或被别人接手等明确结果，才自动关闭；光有我的回复、对方还在追问或有分歧，都不关。每类待办的关闭标准见第 8.1 节。关闭后在汇总「已自动关闭」里列出依据，我回复「重开 编号」即可撤销。证据不在飞书里的（如代码已提交），超过 7 天没动静时列为「可能已处理」，我回复「完成 编号」关闭。
3. **Bot 能做的事委派出去**：管家在单聊里列出「拟委派」，我回复确认后，管家建工作群、拉 Bot、发任务说明、登记到巡检表，由巡检记录进展和卡点、主动推进。
4. **只把判断留给我**：委派的事 Bot 交付后，生成一条「验收」待办给我；卡住或要拍板时，生成「卡点」「决策」待办。每轮只发一条单聊汇总。

实现分两段，以管家表格为交接面：

- **收件段**：在本机定时运行，以我的身份读群、分诊、写待办。沿用 feishu-inbox 现有的扫群、读消息、原地推进代码。
- **管家段**：在助理 Bot 的 botmux 会话里定时运行，以助理 Bot 的身份巡检、回流、建群派活、提议委派、发汇总。巡检和建群直接调用 botmux-extend 现有的 `muxboard patrol` 和 `botmux create-group`，不迁移代码。

为什么分两段，而不是在一个会话里同时用两种身份：botmux 托管的 lark-cli 绑定了当前 Bot，能不能在里面同时以用户身份读群，还没验证过（见第 15 节第 1 项）。分两段不依赖这一点，代价是从抽到待办到发出提议，最多晚一个定时间隔。

改动范围：

| 位置 | 做什么 |
| --- | --- |
| `plugins/feishu-inbox` → `plugins/butler` | 改名；删掉群画像和群摘要；抽待办改为分诊（重要性门槛、同议题合并）；新增自动销账、委派、Bot 能力、汇总取数命令和技能 |
| `plugins/botmux-extend` | 小改五处：新增 `muxboard patrol kickoff`；推进历史把派活消息算作一次推进；`patrol show` 加 `--progress`；worker 进展的「待决策」行带事项标识；patrol 技能支持被管家调用时不单独发汇总 |
| `.claude-plugin/marketplace.json`、`README.md` | 改插件名和说明 |

## 2. 背景与要解决的问题

我在很多群里，每天被各种消息 @。feishu-inbox 能扫群、抽待办，但有三个问题：

- **记得太多**：Bot 发来的"请处理 XX"、等我说"继续"的确认、别人随口问的小问题，都会被记成我的待办；同一件事讨论几轮就记出几条，多到处理不过来。
- **处理完还要手动销账**：事情在群里已经回复或办完了，待办状态还得我自己去表里改。
- **只记不办**：能交给 Bot 做的事，只有源群本身是 Bot 群时才会被推一下；其他情况仍然落到我头上。

botmux-extend 的 patrol（工作群巡检）已经能记目标、记进展、推进 Bot、提醒我，new-group 技能已经能建群拉 Bot。缺的是把"抽到的待办"和"建群巡检"接起来的那一段。

用第一性原理拆下来：

- **输入**：我所在的群里的新消息（只有我的用户身份读得全）；我维护的 Bot 能力清单；巡检表里各工作群的进展。
- **输出**：一张待办表，只有要我判断的事；一批由 Bot 推进中的工作群；每轮一条单聊汇总。
- **硬约束**：
  - 读我所在的所有群，必须用用户身份（`lark-cli --as user`）；Bot 身份只能读它在的群。
  - 建群必须用 `botmux create-group`，只在 botmux 会话里能用；派活、巡检要以助理 Bot 身份发消息。
  - Bot 之间互相 @ 会唤醒对方，防循环、防泛滥的规则必须写在命令里，不能只靠提示词（沿用 patrol 和现有 `push` 的做法）。
- **可以改的现有习惯**：群摘要表和群画像；`commit` 要求先 `profile save` 建行；插件名、命令名、配置路径。

## 3. 总体方案

收件段把待办写进管家表格，`去向` 列标明这件事怎么处理。管家段读这张表：对 `去向=委派` 的事走提议、确认、建群、巡检、回流，最后把要我看的东西合成一条汇总。

```mermaid
flowchart TD
    subgraph 收件段["收件段（本机定时，用户身份）"]
        A[butler scan 找有新消息的群] --> B[每群一个 subagent：读消息、分诊]
        B --> K[核对本群未关闭的待办：<br/>看到明确结果才 butler todo close]
        B --> G{四类 / 重要性门槛 / 同议题}
        G -->|门槛以下| X[丢弃，只计数]
        G -->|同议题已有待办| AP[butler todo append 追加证据]
        G -->|直接 @ 我的小问题| GL[写进运行日志的顺手看看]
        G -->|通过| C{去向}
        C -->|我来判断| T[写待办]
        C -->|原地推进| P[写待办；源群是 Bot 群时 butler push]
        C -->|委派| D[写待办，委派状态=待提议]
    end
    subgraph 管家段["管家段（botmux 定时，助理 Bot 身份）"]
        R1[巡检所有登记的群<br/>muxboard patrol] --> R2[回流：读巡检表<br/>交付→验收待办；卡住/待决策→升级待办]
        R2 --> RX[过期：butler delegate expire<br/>待确认超 7 天→已过期，建群中超时→退回已确认]
        RX --> R3[补做派活、执行已确认的委派：<br/>占位→建群→落表→登记→派活]
        R3 --> R4[列出待提议的委派]
        R4 --> R5[一条单聊汇总：<br/>要你判断 / 已自动关闭 / 可能已处理 /<br/>拟委派 / 委派进展 / 顺手看看]
    end
    T --> 表[(管家表格<br/>待办 / Bot能力 / 群组档案 / 运行日志)]
    P --> 表
    D --> 表
    表 --> R1
    R5 --> U[我在单聊回复「确认 D3a7f2c」「重开 T8c41d2」「完成 T5b9e07」]
    U --> 确认[butler-confirm 技能：改状态，确认的委派立即执行]
```

### 3.1 整体时序

一轮完整流程分四张图：图 1 收件段把待办写进管家表格；图 2 管家段读表做巡检、回流、执行委派和汇总；图 3 是「执行一条委派」，由图 2 第 11 步和图 4 第 2 步共用；图 4 是我在单聊回复汇总后的处理。图中消息前的编号对应图下表格的步骤；`D3a7f2c`、`T8c41d2`、`oc_7d1e0b2f` 等取自第 7 节的例子。

**图 1 收件段**（本机 cron，用户身份）

```mermaid
sequenceDiagram
    participant Cron as 本机 cron
    participant Collect as butler-collect 技能
    participant Triage as 分诊 worker（butler-triage）
    participant CLI as butler 命令行
    participant Lark as lark-cli（用户身份）
    participant Table as 管家表格

    Cron->>Collect: 1. claude -p "/butler-collect"
    Collect->>Lark: 2. lark-cli auth status
    break 用户身份不可用
        Collect-->>Cron: 停止，提示 lark-cli auth login，不写任何表
    end
    Collect->>CLI: 3. butler scan
    CLI->>Table: 读群组档案（水位线、是否关注）
    CLI->>Lark: --as user 列我所在的群和最后消息时间
    CLI-->>Collect: candidates（已排除黑名单和没有新消息的群）
    alt candidates 为空
        Note over Collect: 没有新消息，跳过第 4～11 步，直接到第 12 步
    else 有候选群
        loop 每个候选群一个 worker，最多同时 3 个
            Collect->>Triage: 4. 派 subagent（candidate 对象）
            Triage->>CLI: 5. butler messages oc_7d1e0b2f --out /tmp/butler/oc_7d1e0b2f.json
            CLI->>Lark: --as user 读水位线之后的消息
            CLI-->>Triage: count、last_create_time、has_more，消息写入文件（含 from_me、mentions_me、from_bot）
            Triage->>CLI: 6. butler todo list --open --chat-id oc_7d1e0b2f
            CLI->>Table: 读待办（本群待处理或进行中、非衍生、去向不是委派）
            loop 每条未禁止自动关闭的待办
                alt 有结果证据（对方确认、审批通过、合入被确认、取消或转人）
                    Triage->>CLI: 7. butler todo close T8c41d2 --by 自动 --message-id om_x100b5a02,om_x100b5a1c --evidence 原文
                    CLI->>Table: 状态=已完成，写关闭方式、关闭依据、关闭时间
                else 只有我的回复、对方还在追问、拿不准
                    Note over Triage: 不关，超过 7 天由「可能已处理」兜底
                end
            end
            loop 每条新事项
                alt 同议题已有未关闭的待办
                    Triage->>CLI: 8a. butler todo append T8c41d2 --message-id om_x --evidence 原文 --message-time 毫秒
                    CLI->>Table: 追加证据、更新最近动态时间、清掉已提示可能已处理
                    opt append 报 invalid_state（原待办已关闭）
                        Note over Triage: 按新事项重新分诊
                    end
                else 丢弃：不属四类、没过门槛、Bot 派的活
                    Note over Triage: 8b. 计入 dropped，直接 @ 我的小问题记入 glance
                else 去向=我来判断
                    Note over Triage: 8c. 记为待写事项，执行方=人
                else 去向=原地推进（源群是 Bot 群，Bot 在等继续）
                    Note over Triage: 8d. 记为待写事项，执行方=Bot
                else 去向=委派（开发任务，验收标准清楚）
                    Triage->>CLI: 8e. butler bots list
                    CLI->>Table: 读 Bot 能力表
                    alt 报 config_incomplete，或没有可派活、可接这一类型的 Bot
                        Note over Triage: 改判我来判断
                    else 有合适的 Bot
                        Note over Triage: 记为待写事项，带委派Bot和任务说明
                    end
                end
            end
            Triage-->>Collect: 9. 交回 ok、last_create_time、has_more、todos、glance、dropped、auto_closed
        end
        Collect->>CLI: 10. butler todo add（全部群的待写事项，JSON 数组）
        CLI->>Table: 写待办新行，委派的写委派状态=待提议、委派编号 D3a7f2c
        opt 拟拉的 Bot 不在能力表或没勾可派活
            CLI-->>Collect: downgraded，这一条降为我来判断，其他照常写入
        end
        loop 每个处理成功的群
            Collect->>CLI: 11. butler commit oc_7d1e0b2f --watermark-ms last_create_time
            CLI->>Table: 写群组档案水位线，群不在档案里时自动建行
        end
    end
    Collect->>CLI: 12. butler todo list --pushable
    CLI->>Table: 读去向=原地推进（或去向为空的老数据）、没推进过的待办
    loop 每个群只推最早的一条
        Collect->>CLI: 13. butler members oc_7d1e0b2f
        CLI->>Lark: --as user 读群成员，--as bot 查本机应用的机器人
        alt 是 Bot 群，且本机应用的机器人在群里
            Collect->>CLI: 14. butler push --chat oc_7d1e0b2f --todo-id 待办ID --bot 等指示的Bot --text 正文 --send
            CLI->>Lark: 以本机应用的机器人身份在源群 @ 等指示的 Bot
            CLI->>Table: 写推进状态、推进对象、推进时间
        else 不是 Bot 群
            Note over Collect: 跳过，不发消息
        end
    end
    Collect->>CLI: 15. butler log（dropped、pushed、auto_closed、glance）
    CLI->>Table: 运行日志写一行
```

| 步骤 | 谁执行 | 工具或命令 | 读写的表 | 失败时 |
| --- | --- | --- | --- | --- |
| 1 | 本机 cron | `claude -p "/butler-collect"` | — | 本轮没跑，下一轮从水位线接着读 |
| 2 | butler-collect | `lark-cli auth status` | — | 用户身份不可用：停止，提示 `lark-cli auth login`，不写表 |
| 3 | butler-collect | `butler scan` | 读群组档案 | 出错的群记入运行日志 `errors` |
| 4、9 | butler-collect → 分诊 worker | 派 subagent | — | worker 出错的群不提交水位线，下一轮重读 |
| 5 | 分诊 worker | `butler messages` | — | 报 `chat_ignored`：跳过这个群，不推进水位线 |
| 6 | 分诊 worker | `butler todo list --open --chat-id` | 读待办 | 同第 4 步，按出错的群处理 |
| 7 | 分诊 worker | `butler todo close --by 自动` | 写待办 | `auto_close_blocked`（被我重开过）：不改 |
| 8 | 分诊 worker | `butler todo append`、`butler bots list` | 写待办；读 Bot 能力表 | `append` 报 `invalid_state`：按新事项分诊；`bots list` 报 `config_incomplete`：改判我来判断 |
| 10 | butler-collect | `butler todo add` | 写待办 | 缺列跳过并返回 `missing_fields`；Bot 不可用只降级这一条；校验失败整批不写，不提交水位线，下一轮重读（按 todo_id 去重） |
| 11 | butler-collect | `butler commit` | 写群组档案 | 失败的群不推进水位线，下一轮重读 |
| 12～14 | butler-collect | `butler todo list --pushable`、`butler members`、`butler push` | 读写待办 | `push` 返回 `skipped`（`quiet_hours`、`too_soon` 等）是正常拦截，下一轮重试 |
| 15 | butler-collect | `butler log` | 写运行日志 | 缺列跳过并返回 `missing_fields` |

**图 2 管家段**（botmux 定时，助理 Bot 身份，`BUTLER_AS=bot`）

```mermaid
sequenceDiagram
    participant Timer as botmux 定时
    participant Run as butler-run 技能
    participant PW as 巡检 worker
    participant Patrol as muxboard patrol（巡检表）
    participant CLI as butler 命令行
    participant Table as 管家表格
    participant WG as 工作群里的 Bot
    participant Me as 我（单聊）

    Timer->>Run: 1. 单聊发「执行管家巡检」（工作日每小时）
    Run->>Patrol: 2. muxboard patrol begin
    break 报 assistant_mismatch（不在助理 Bot 的会话里）
        Run->>Me: botmux send 提示到助理会话执行，本轮结束
    end
    Patrol-->>Run: chats、skipped、dnd、attention_marked
    alt chats 为空（各群都是 no_new_messages 等）
        Note over Run: 不派 worker，第 5 步回流照样读巡检表
    else 有要巡检的群
        loop 每群一个巡检 worker，最多同时 3 个
            Run->>PW: 3. 派 subagent（worker.md 全文和本群信息）
            PW->>Patrol: muxboard patrol messages
            opt 需要推进
                PW->>Patrol: muxboard patrol push
                Patrol->>WG: 助理 @ Bot 推进
            end
            opt 需要我决策
                PW->>Patrol: muxboard patrol escalate --kind decision
                Patrol-->>PW: sent、already_escalated 或 dnd_deferred，都算提醒过
            end
            PW-->>Run: result、progress（待决策行带事项标识）、needs_attention
            Run->>Patrol: 4. muxboard patrol update oc_9c2a51e8 --progress 进展 --cursor 毫秒 [--attention --reason 原因]
        end
        Note over Run: 跳过 patrol 自己的汇总，由第 13 步合并发送
    end
    Run->>CLI: 5. butler delegate list --state 进行中,待验收
    CLI->>Table: 读委派待办
    Run->>Patrol: 6. muxboard patrol show --progress
    loop 每个委派，按工作群ID 对上巡检表的行
        alt 完成：进展现状=已完成，或我已把验收待办改成已完成
            Run->>CLI: 7a. butler delegate set D3a7f2c --state 已完成
            CLI->>Table: 原待办和未关闭的衍生待办改已完成，关闭方式=委派回流
        else 交付：委派进行中，进展里 Bot 已贴交付物
            Run->>CLI: 7b. butler delegate followup D3a7f2c --kind 验收 --key 交付-1 --detail MR链接
            Run->>CLI: butler delegate set D3a7f2c --state 待验收
            CLI->>Table: 新建验收待办，委派改待验收
        else 打回：委派待验收，进展说明被打回返工
            Run->>CLI: 7c. butler delegate set D3a7f2c --state 进行中
            CLI->>Table: 待处理的验收待办改误报
        else 其他
            Note over Run: 不改委派状态
        end
        alt 卡点：attention 为真
            Run->>CLI: 7d. butler delegate followup D3a7f2c --kind 卡点 --key 卡点-1 --detail 原因
            CLI->>Table: 卡点中未勾选时新建卡点待办并勾选，已勾选时 created=false
        else attention 为假
            Run->>CLI: 7e. butler delegate unblock D3a7f2c
            CLI->>Table: 清掉卡点中，待处理的卡点待办改已完成（关闭方式=委派回流），没勾时 changed=false
        end
        loop 决策：待决策行里每个带事项标识的事项
            Run->>CLI: 7f. butler delegate followup D3a7f2c --kind 决策 --key 幂等实现-唯一索引还是Redis锁
            CLI->>Table: 新建决策待办，同一标识按 todo_id 去重
        end
        opt 决策标识已从待决策行消失，且进展写明了结论
            Run->>CLI: 7g. butler todo close Tb81e0c --by 委派回流 --evidence 写结论的句子
        end
    end
    Run->>CLI: 8. butler delegate expire
    CLI->>Table: 待确认超 7 天改已过期（去向改我来判断），建群中超 60 分钟退回已确认
    loop 每个进行中的委派
        alt 巡检表没有它的工作群或没有目标
            Run->>Patrol: 9a. 补做图 3 第 4～6 步：patrol add、update --goal、kickoff
        else 已登记且有目标
            Run->>Patrol: 9b. muxboard patrol kickoff oc_9c2a51e8 --bot cli_a5f3e2d1 --text 任务说明
            Note over Patrol: 群里已有【管家派活】返回 already_kicked_off，没有就补发，免打扰时段返回 dnd_deferred
        end
    end
    Run->>CLI: 10. butler delegate list --state 已确认
    loop 每条已确认的委派
        Note over Run,CLI: 11. 执行一条委派，见图 3
    end
    Run->>CLI: 12. delegate list --state 待提议、todo list --unnotified、--closed-unnotified、--stale、log glance list
    CLI->>Table: 只读待办和运行日志
    alt 各块都为空
        Note over Run: 不发汇总，本轮结束
    else 有内容
        Run->>Patrol: 13. muxboard patrol report --text 管家汇总
        alt 发送成功
            Patrol->>Me: 单聊一条汇总
            Run->>CLI: 14. butler delegate propose D3a7f2c D91b0e4
            Run->>CLI: butler todo notified 待办ID --kind 待判断、已关闭、可能已处理
            Run->>CLI: butler log glance notified 1766109600000
            CLI->>Table: 委派改待确认并写提议时间，勾选各已告知列
        else 报 dnd_deferred（免打扰时段）
            Note over Run: 不 propose、不 notified，下一轮重发
        end
    end
```

| 步骤 | 谁执行 | 工具或命令 | 读写的表 | 失败时 |
| --- | --- | --- | --- | --- |
| 1 | botmux 定时 | 单聊消息「执行管家巡检」 | — | 下一轮照常 |
| 2 | butler-run | `muxboard patrol begin` | 读巡检表 | `assistant_mismatch`：`botmux send` 提示，本轮结束；`not_member` 的群被自动勾选需人工关注，第 7d 步按卡点处理 |
| 3 | 巡检 worker | `muxboard patrol messages`、`push`、`escalate` | — | worker 出错的群不写表；推进和提醒在免打扰时段返回 `dnd_deferred`，不重试 |
| 4 | butler-run | `muxboard patrol update` | 写巡检表 | `goal_already_set`：去掉 `--goal`、`--title` 重试一次 |
| 5～7 | butler-run | `butler delegate list`、`muxboard patrol show --progress`、`butler delegate set / followup / unblock`、`butler todo close --by 委派回流` | 读巡检表；读写待办 | 全部读表判定、`followup` 按 todo_id 去重，出错可整轮重跑 |
| 8 | butler-run | `butler delegate expire` | 写待办 | 下一轮重跑 |
| 9 | butler-run | `muxboard patrol add / update --goal / kickoff` | 写巡检表 | `kickoff` 返回 `already_kicked_off` 表示已派过；`dnd_deferred` 或出错时下一轮再跑 |
| 10～11 | butler-run | 见图 3 | 写待办、巡检表 | 见图 3 |
| 12 | butler-run | `butler delegate list`、`butler todo list`、`butler log glance list` | 读待办、运行日志 | `config_incomplete`：汇总提示我执行 `butler init` |
| 13 | butler-run | `muxboard patrol report --text` | — | `dnd_deferred`：不执行第 14 步，下一轮重发 |
| 14 | butler-run | `butler delegate propose`、`butler todo notified`、`butler log glance notified` | 写待办、运行日志 | 只在第 13 步发出后执行 |

**图 3 执行一条委派**（图 2 第 11 步、图 4 第 2 步共用）

```mermaid
sequenceDiagram
    participant Caller as butler-run 或 butler-confirm
    participant CLI as butler 命令行
    participant Table as 管家表格
    participant Botmux as botmux create-group
    participant Patrol as muxboard patrol（巡检表）
    participant WG as 工作群里的 Bot

    Caller->>CLI: 1. butler delegate claim D3a7f2c
    CLI->>Table: 检查状态和上限，写建群中和占位值，再读回比对
    alt 失败：状态不是已确认，或读回的占位值不是自己写的
        CLI-->>Caller: ok=false，invalid_state
        Note over Caller: 另一个会话在建群或已处理，跳过这一条
    else 拦下：bot_unavailable、daily_group_limit、active_limit、bot_busy
        CLI-->>Caller: ok=true，allowed=false，reason
        Note over Caller: 保持已确认，汇总写原因，下一轮重试
    else 成功：allowed=true
        CLI-->>Caller: bots、group_name、brief、goal
        Caller->>Botmux: 2. botmux create-group --bot 助理app_id --bot cli_a5f3e2d1 --name "[管家] 给退款回调补幂等校验并提 MR"
        alt stdout 为空，没建成
            Note over Caller: 不调 start，汇总写 stderr，60 分钟后 expire 退回已确认
        else 拿到 oc_9c2a51e8
            opt stderr 有 Bot 没进群的告警
                Note over Caller: 照常继续，汇总提醒我在群里 /invite
            end
            Caller->>CLI: 3. butler delegate start D3a7f2c --chat oc_9c2a51e8
            CLI->>Table: 写工作群、工作群ID、开工时间，原待办改进行中，工作群加入黑名单
            opt 委派已有工作群
                CLI-->>Caller: invalid_state，带两个 chat_id，汇总里请我解散多余的群
            end
            Caller->>Patrol: 4. muxboard patrol add oc_9c2a51e8 --title 标题
            Caller->>Patrol: 5. muxboard patrol update oc_9c2a51e8 --goal 目标 --title 标题
            Caller->>Patrol: 6. muxboard patrol kickoff oc_9c2a51e8 --bot cli_a5f3e2d1 --text 任务说明
            alt 免打扰时段
                Patrol-->>Caller: ok=false，dnd_deferred，本轮不重试，下一轮图 2 第 9b 步补发
            else 群里已有【管家派活】
                Patrol-->>Caller: already_kicked_off
            else 正常发送
                Patrol->>WG: @Beta 【管家派活】任务说明，方案取舍或高危操作先等人确认
                Patrol-->>Caller: sent，message_id
            end
        end
    end
```

| 步骤 | 谁执行 | 工具或命令 | 读写的表 | 失败时 |
| --- | --- | --- | --- | --- |
| 1 | butler-run 或 butler-confirm | `butler delegate claim` | 读写待办，读 Bot 能力表 | `invalid_state`：跳过；`allowed=false`：保持已确认，汇总写原因，下一轮重试 |
| 2 | 同上 | `botmux create-group`，助理必须是第一个 `--bot` | — | stdout 为空：不调 `start`，60 分钟后 `expire` 退回已确认；stderr 有告警：照常继续 |
| 3 | 同上 | `butler delegate start` | 写待办、群组档案 | 委派已有工作群时报 `invalid_state`，多出的 chat_id 写进汇总 |
| 4 | 同上 | `muxboard patrol add` | 写巡检表 | 已登记时返回现有行，可重跑 |
| 5 | 同上 | `muxboard patrol update --goal` | 写巡检表 | `goal_already_set` 视为成功 |
| 6 | 同上 | `muxboard patrol kickoff` | 读巡检表 | `dnd_deferred` 或出错：本轮不重试，下一轮图 2 第 9b 步补发；`not_registered`、`bot_unresolved` 等写进汇总 |

**图 4 单聊确认**（助理会话收到我的单聊消息）

```mermaid
sequenceDiagram
    participant Me as 我（单聊）
    participant Confirm as butler-confirm 技能
    participant CLI as butler 命令行
    participant Table as 管家表格

    Me->>Confirm: 单聊回复，botmux 送进助理会话
    alt 确认：「确认 D3a7f2c」「D3a7f2c 可以」
        Confirm->>CLI: 1a. butler delegate confirm D3a7f2c
    else 改人：「D3a7f2c 改拉 Gamma」
        Confirm->>CLI: 1b. butler delegate confirm D3a7f2c --bots Gamma
    else 改说明：「D3a7f2c 验收标准加一条：压测 QPS 不降」
        Confirm->>CLI: 1c. butler delegate confirm D3a7f2c --brief 改后的全文
    else 「全部确认」
        Confirm->>CLI: 1d. butler delegate list --state 待确认，再对全部编号 confirm
    else 拒绝：「D3a7f2c 不派」「D3a7f2c 我自己来」
        Confirm->>CLI: 1e. butler delegate reject D3a7f2c
        CLI->>Table: 委派改已拒绝，原待办去向改我来判断、执行方改人、状态待处理
    else 「重开 T8c41d2」
        Confirm->>CLI: 1f. butler todo reopen T8c41d2
        CLI->>Table: 改回待处理，清空关闭字段，勾选禁止自动关闭
    else 「完成 T5b9e07」
        Confirm->>CLI: 1g. butler todo close T5b9e07 --by 手动 --evidence "单聊确认完成"
        CLI->>Table: 改已完成，关闭方式=手动
    end
    opt 1a～1d 有 changed（待确认改已确认）
        CLI->>Table: 委派改已确认，带 --bots、--brief 时同时改委派Bot、任务说明
        loop 每条刚确认的委派
            Note over Confirm,CLI: 2. 立即执行一条委派，见图 3
        end
    end
    opt 编号找不到或状态不允许（not_found、ambiguous、invalid_state）
        Note over Confirm: 不猜，把当前状态告诉我
    end
    Confirm->>Me: 3. botmux send 回复结果（群链接或拦截原因）
    Note over Me,Table: 一直不回复的拟委派：7 天后图 2 第 8 步 delegate expire 改已过期，去向改我来判断
```

| 步骤 | 谁执行 | 工具或命令 | 读写的表 | 失败时 |
| --- | --- | --- | --- | --- |
| 1 | butler-confirm | `butler delegate confirm / reject / list`、`butler todo reopen / close --by 手动` | 写待办 | `not_found`、`ambiguous`、`invalid_state`：不猜，把当前状态告诉我 |
| 2 | butler-confirm | 见图 3 | 见图 3 | 和定时的 `butler-run` 同时执行时，后到的一方 `claim` 拿到 `invalid_state`，跳过 |
| 3 | butler-confirm | `botmux send` | — | — |

在表里把委派状态改成「已确认」也算确认，不经过图 4，由下一轮图 2 第 10、11 步执行。

## 4. 名词解释

| 名词 | 解释 |
| --- | --- |
| 管家 / butler | 本插件，由 feishu-inbox 改名而来，命令行也叫 `butler` |
| 管家表格 | 管家用的多维表格。已有用户沿用原来的「群消息助理」，新建的叫「数字人管家」 |
| botmux | 本机托管多个飞书 Bot 会话的工具，提供 `botmux send`、`botmux create-group` 和定时消息 |
| muxboard | botmux-extend 插件的命令行，`muxboard patrol` 是其中的巡检子命令 |
| 助理 Bot | 运行管家段和巡检的专用飞书机器人，即 patrol 配置里的 `assistant_app_id` |
| app_id | 飞书应用（Bot）的 ID，`cli_` 开头 |
| open_id | 飞书用户在某个应用下的 ID，`ou_` 开头；同一个人在不同应用下不同 |
| 收件段 | 以用户身份扫群、分诊、写待办的那一半流程，技能 `butler-collect` |
| 管家段 | 以助理 Bot 身份巡检、回流、建群、提议、汇总的那一半流程，技能 `butler-run` |
| worker | 每个群派出的一个 subagent（独立上下文的子任务），收件段的 worker 做分诊，巡检的 worker 按 `worker.md` 判断进展 |
| 水位线 | 一个群已经处理到的最后一条消息时间（毫秒），存在群组档案「水位线(毫秒)」列，下一轮只读它之后的消息 |
| 黑名单 | 群组档案「是否关注」未勾选的群：不扫描、不读消息、不抽待办、不推进 |
| Bot 群 | 人类成员只有我一个、其余是 Bot 的群，群组档案「Bot群」列 |
| 分诊 | 对每条候选事项判定 `类型` 和 `去向` |
| 类型 / category | 待办表新列：`技术方案` / `审批` / `需求决策` / `开发任务`。只有这四类入表 |
| 重要性门槛 | 分诊的第二道筛子：影响范围超出我自己、不可逆或影响线上、有明确截止日期、有人被我阻塞，四条至少占一条才入表，所以有明确截止日期的一律入表；占的条数记为「重要性」（0～4），用于排序，见第 8.1 节 |
| 同议题合并 | 同一个群里同一议题已有未关闭的待办时，新消息只用 `butler todo append` 追加证据，不新建待办 |
| 顺手看看 | 汇总里的一段：直接 @ 我、但不属于四类或没过门槛的小问题，只列标题和群链接，最多 5 条，不入待办表、不跟踪。暂存在运行日志表的「顺手看看」列 |
| 自动销账 | 收件段看到群里有明确的结果证据时自动关闭待办。只认结果、不认回复：光有我的回复不算，要有对方确认、审批通过、方案定稿、合入或部署被确认等结果。每类的标准见第 8.1 节「关闭标准」 |
| 结果证据 | 能证明事情已经有结果的消息：来自对方、审批或发布 Bot，或者我的回复之后对方明确确认。我自己的「已处理」「改好了」不是结果证据 |
| 关闭方式 | 待办表新列：`自动`（自动销账）/ `手动`（我在单聊或表里关）/ `委派回流`（委派或衍生待办由回流关闭） |
| 关闭依据 | 待办表新列：关闭时的结果证据原文和消息 ID，自动关闭时可有多条（如我的回复加对方的确认） |
| 可能已处理 | 未关闭、超过 `stale_days` 天（默认 7）没有相关消息的待办，汇总里提示一次，我回复「完成 编号」关闭 |
| 待办编号 | `T` + todo_id 前 6 位十六进制，如 `T8c41d2`，用于在单聊里重开或关闭待办；委派用 `D` 开头的委派编号 |
| 去向 / route | 待办表新列：`我来判断` / `原地推进` / `委派`。丢弃的事不进表 |
| 执行方 | 待办表现有列：`人` / `Bot`。`我来判断` 写人，`原地推进` 和 `委派` 写 Bot |
| 归属依据 / owner_basis | 待办表现有列，说明为什么下一步动作人是我：`@我请求` / `点名请求` / `我的承诺` / `等我决策` |
| from_me / mentions_me / from_bot | 压缩后消息上的标记：我发的、@ 了我、发送者是 Bot（`from_bot` 本次新增） |
| todo_id | 待办去重键：`sha1(chat_id + message_id + 规范化标题)` |
| 原地推进 | 源群本身是 Bot 群时，由本机 lark-cli 配置的应用的机器人，在原群 @ 等指示的 Bot，即现有的 `butler push` |
| 委派 | 为这件事新建工作群，拉合适的 Bot 去做，由巡检跟进 |
| 拟委派 | 汇总里列出的、等我确认的委派 |
| 委派编号 | `D` + todo_id 前 6 位十六进制，如 `D3a7f2c`，用于在单聊里确认 |
| 委派状态 | 待办表新列，取值见第 6.3 节状态图 |
| 工作群 | 管家为委派新建的群，登记在 patrol 巡检表 |
| 派活消息 | 建群后助理 Bot 发的第一条消息，开头带 `【管家派活】` |
| 回流 | 管家段读巡检表，把工作群的结果写回待办表：完成、待验收、卡点、待决策 |
| 升级 | 回流时把卡点或待决策变成一条我的待办 |
| 处理卡点 | 在巡检表里取消勾选「需人工关注」。只在待办表里把卡点待办改成已完成，巡检不会恢复推进，管家也不会再生成新的卡点待办 |
| 卡点中 | 待办表新列，标记这个委派当前已为本次卡住生成过卡点待办 |
| 衍生待办 | 回流生成的「验收」「卡点」「决策」待办，`关联委派` 列指向原待办 |
| 进展现状 | 巡检表「工作进展」第一行的现状：`进行中` / `阻塞` / `待决策` / `已完成` / `闲置` |
| 需人工关注 / needs_attention | 巡检表的复选框；勾上后巡检不再推进这个群，原因写在进展末行 `【需人工关注】原因` |
| escalated | 巡检 worker 本轮在群里 @ owner 提醒过，类型有 decision（需要决策）、ask_goal（请明确目标）、no_response（推进无回应） |
| dnd_deferred | 免打扰时段没有发送。patrol 命令以失败码返回（`ok:false`，`error.code` 为 `dnd_deferred`），调用方视为正常、不重试 |
| claim / 占位 / 建群中 | 建群前用 `butler delegate claim` 把委派从「已确认」改成「建群中」并写入占位值，抢到占位的一方才建群，防止两个会话同时为一件事建群 |
| 已告知 | 待办表新列，已经在汇总里告诉过我的待办 |
| patrol / 巡检表 | botmux-extend 的工作群巡检和它的表格「工作群巡检」，见 `docs/botmux-extend/patrol-design.md` |

## 5. 方案选型与取舍

### 5.1 运行身份

| | A：一个 botmux 会话里两种身份 | B：两段式，以表为界（推荐） |
| --- | --- | --- |
| 做法 | 助理 Bot 的 botmux 会话里，lark-cli 同时以用户身份读群、以 Bot 身份建群发消息 | 收件段在本机 cron 跑（用户身份）；管家段在 botmux 里跑（Bot 身份），只通过管家表格交接 |
| 依赖未验证的行为 | 是：botmux 托管的 lark-cli 能否 `--as user` 未测 | 否 |
| 时效 | 抽到就能提议 | 提议最多晚一个间隔（建议 1 小时） |
| 额外配置 | 无 | 把助理 Bot 应用加为管家表格的可编辑协作者 |
| 失败隔离 | 一处出错，整轮停 | 两段互不影响，表是唯一状态 |

推荐 B。如果 A 可用（第 15 节第 1 项实测通过），只需在 `butler-run` 开头先跑一次收件流程，表结构和命令都不用改，所以 B 不会堵死 A。

**部署前提**：botmux 和收件段的 cron 都跑在我自己的电脑上，默认是同一台机器、共用 `~/.config/butler/config.json`。配置里的 `open_id` 只有收件段用到；管家段以 Bot 身份读写表格，用到的是配置里的表格 token 和字段 ID。两段不在同一台机器时，在管家段那台机器的助理 Bot 会话里执行 `BUTLER_AS=bot butler init --bind <管家表格链接>`，生成一份没有 `open_id` 的配置（第 7.12 节）。

### 5.2 patrol / new-group：直接调用还是迁入管家

| | 直接调用（推荐） | 迁入 butler |
| --- | --- | --- |
| 改动量 | botmux-extend 小改几处 | 搬约 3000 行代码和测试，两边改 import |
| 独立使用 | patrol 仍可单独巡检非委派的群 | patrol 要么复制一份，要么 botmux-extend 反过来依赖 butler |
| 依赖 | 管家段要求同时装了 botmux-extend（`muxboard` 在 PATH 上） | 无插件间依赖 |

推荐直接调用。依赖只出现在 `butler-run` 技能里：它调用 `muxboard patrol` 和 `botmux create-group`，`butler` 命令行本身不依赖 botmux-extend。new-group 技能不调用，管家直接按它的步骤用 `botmux create-group`：new-group 只是"确认 → 建群 → 登记"三步，而管家在拟委派时已经确认过了，再套一层会多问一次。

### 5.3 确认方式

用户已定：先提议后确认。确认有两个入口，都以管家表格为准：

- **单聊回复**：如「确认 D3a7f2c」「全部确认」「D3a7f2c 不派」「D3a7f2c 改拉 Beta」。botmux 会把单聊消息交给助理会话，`butler-confirm` 技能当场改状态并执行。
- **在表里改**：把 `委派状态` 改成 `已确认`，下一轮 `butler-run` 执行。

没有选择解析单聊历史来识别确认：历史里还夹着汇总和闲聊，解析又慢又容易误判；而 botmux 本来就会把我的单聊消息送进会话。

第二阶段放开自动委派：Bot 能力表里勾了「自动委派」的 Bot，对它可接的类型跳过确认、直接建群。第一版这一列不生效（命令里要求必须已确认），试运行稳定后再打开。

## 6. 模块划分与交互

### 6.1 feishu-inbox 现有能力逐项取舍

| 能力 | 所在文件 | 处理 | 理由 |
| --- | --- | --- | --- |
| `scan` 扫群 | `lib/commands/scan.js` | 保留 | 收件入口 |
| `messages` 读消息 | `lib/commands/messages.js`、`lib/messages.js` | 保留，加 `from_bot` | 分诊要区分 Bot 发的消息 |
| `todo add` 写待办 | `lib/commands/todo.js`、`lib/todo.js` | 改造：加分诊字段、重要性 | 分诊结果落表；重要性用于排序 |
| `todo list --open`、`todo close`、`todo reopen`、`todo append`、`todo list --stale` | `lib/commands/todo.js`、`lib/todo.js` | 新增 | 自动销账、同议题合并、可能已处理 |
| `todo list --pushable` | `lib/commands/todo.js` | 改造：只列 `去向=原地推进`，或去向为空的老数据 | 委派的事不能再被原地推进 |
| `members`、`push` 原地推进 | `lib/commands/members.js`、`push.js`、`lib/push.js` | 保留 | 源群是 Bot 群时最省事的处理方式 |
| `ignore` 黑名单 | `lib/commands/ignore.js` | 保留；新建行时不再写 `description`；管家建的工作群自动加入 | 群组档案删了群描述列，不改的话会在 `toCells` 抛错；工作群不拉黑的话，收件段会把工作群消息再抽成待办，和回流重复 |
| `commit` 水位线 | `lib/commands/commit.js` | 改造：群不在档案里时自动建行 | 原来靠 `profile save` 建行，profile 删掉后要自己建 |
| `log` 运行日志 | `lib/commands/log.js` | 保留，加「丢弃数」「原地推进数」「自动关闭数」「顺手看看」；新增 `log glance` 取数和标记 | 试运行期抽查分诊；把「顺手看看」从收件段交给管家段 |
| 表格读写 | `lib/table.js` | 改造：`createTable` 新增 `{skipMissing: true}` 选项 | 老表格没补列时，`todo add` 和 `log` 跳过缺的列，不抛错 |
| `init`、`inspect` | `lib/commands/init.js`、`inspect.js` | 保留；模板加列、加 Bot 能力表；支持 `BUTLER_AS=bot` | 复用已有表格；管家段要能生成配置 |
| `profile get/save` 群画像 | `lib/commands/profile.js` | 删除 | 只服务于群摘要，分诊用不上"这个群是做什么的" |
| `digest add` 群摘要 | `lib/commands/digest.js` | 删除；已有表格里的表保留，不再写 | 管家不看群摘要；表里是用户的历史数据，不主动删 |
| 群组档案的群描述、群定位、主要议题、活跃度四列 | `config/tables.json` | 从模板删除，已有表格的列不动 | 只有画像在用；保留水位线、是否关注、Bot 群相关列 |
| `feishu-chat-scan`、`feishu-chat-digest`、`feishu-todo-extract`、`feishu-inbox-run` 技能 | `skills/` | 合并为 `butler-collect`（编排）和 `butler-triage`（单群分诊） | 去掉摘要后三步变两步，单独的扫描技能没有独立用途 |
| `feishu-inbox-setup` 技能 | `skills/feishu-inbox-setup` | 改名 `butler-setup`，加 Bot 能力表和助理协作者授权 | 配置入口 |

### 6.2 模块与调用关系

各模块在一轮里的调用顺序见第 3.1 节整体时序。

新增、修改、沿用：

| 模块 | 状态 | 所在文件 |
| --- | --- | --- |
| `butler` 命令行入口 | 改名 + 修改 | `plugins/butler/bin/butler`、`plugins/butler/lib/cli.js` |
| 分诊字段校验 | 修改 | `plugins/butler/lib/todo.js` |
| 缺列跳过 | 修改 | `plugins/butler/lib/table.js` 的 `createTable` |
| 委派命令 | 新增 | `plugins/butler/lib/commands/delegate.js`（参数解析、读写表）、`plugins/butler/lib/delegate.js`（状态机、上限检查、编号，纯函数） |
| Bot 能力命令 | 新增 | `plugins/butler/lib/commands/bots.js` |
| 汇总取数 | 新增 | `plugins/butler/lib/commands/todo.js`（`list --unnotified`、`notified`、`list --closed-unnotified`、`list --stale`）、`plugins/butler/lib/commands/log.js`（`log glance`） |
| 自动销账、同议题合并 | 新增 | `plugins/butler/lib/commands/todo.js`（`list --open`、`close`、`reopen`、`append`）、`plugins/butler/lib/todo.js`（待办编号、关闭校验，纯函数） |
| 技能 `butler-collect`、`butler-triage`、`butler-run`、`butler-confirm`、`butler-setup` | 新增或由旧技能改写 | `plugins/butler/skills/<技能名>/SKILL.md` |
| `muxboard patrol kickoff` | 新增 | `plugins/botmux-extend/lib/commands/patrol/kickoff.js` |
| `muxboard patrol show --progress` | 修改 | `plugins/botmux-extend/lib/commands/patrol/show.js` |
| 派活消息计入推进历史 | 修改 | `plugins/botmux-extend/lib/patrol/history.js` |
| 进展「待决策」行带事项标识 | 修改 | `plugins/botmux-extend/skills/patrol/worker.md` |
| 被管家调用时不发汇总 | 修改 | `plugins/botmux-extend/skills/patrol/SKILL.md` |
| 巡检、建群、单聊汇总 | 沿用 | `muxboard patrol begin/update/add/report`、`botmux create-group` |

### 6.3 委派状态

```mermaid
stateDiagram-v2
    [*] --> 待提议: 收件段写入，去向=委派
    待提议 --> 待确认: 汇总发出后 propose
    待确认 --> 已确认: 单聊确认 / 表里改
    待确认 --> 已拒绝: 单聊「不派」
    待确认 --> 已过期: 7 天没回应
    已确认 --> 已拒绝: 单聊「不派」
    已确认 --> 建群中: claim（上限检查通过）
    建群中 --> 已确认: 超过 1 小时没 start（expire 退回）
    建群中 --> 进行中: start（工作群已落表）
    进行中 --> 待验收: 回流发现 Bot 已交付
    待验收 --> 进行中: 回流发现被打回返工
    待验收 --> 已完成: 进展现状=已完成，或我把验收待办改成已完成
    进行中 --> 已完成: 进展现状=已完成
    已拒绝 --> [*]: 去向改为我来判断
    已过期 --> [*]: 去向改为我来判断
    已完成 --> [*]
```

- 原待办的 `状态` 跟着走：委派进行中时原待办为「进行中」，已完成时为「已完成」，被拒绝或过期时回到「待处理」、去向改为「我来判断」，所以没人确认的事也不会丢。
- 「建群中」防止单聊确认和定时执行同时建群：谁先 `claim` 成功谁建，另一方看到状态不是「已确认」就跳过。
- 卡住不是一个状态：委派仍是「进行中」，另外生成一条「卡点」衍生待办（第 8.2 节）。

### 6.4 待办状态与关闭

```mermaid
stateDiagram-v2
    [*] --> 待处理: 收件段写入（四类且过了门槛）
    待处理 --> 待处理: 同议题新消息 todo append（只追加证据）
    待处理 --> 已完成: 看到结果证据 todo close --by 自动
    待处理 --> 已完成: 我回复「完成 编号」或在表里改 --by 手动
    待处理 --> 已完成: 委派或衍生待办由回流关闭 --by 委派回流
    待处理 --> 进行中: 委派开工
    进行中 --> 已完成: 回流 --by 委派回流
    已完成 --> 待处理: 我回复「重开 编号」，并勾选禁止自动关闭
    待处理 --> 误报: 打回作废的验收待办
```

- 每次关闭都写「关闭方式」「关闭依据」「关闭时间」。在表里直接改成已完成的，关闭方式为空，按手动处理。
- 自动关闭的待办，下一次汇总在「已自动关闭」里列一次（看「关闭已告知」列），给我撤销的机会。
- 重开后勾选「禁止自动关闭」：同一条待办被自动关错过一次，就不再让自动销账碰它，只能手动或回流关闭。
- 「可能已处理」只是提示，不改状态；提示过一次（「已提示可能已处理」列）就不再重复，除非之后有了新的相关消息。

### 6.5 两段各写什么

两段写的列基本不重叠。唯一的交叉是待办的状态列：收件段自动关闭、管家段因单聊「完成」「重开」而改。两者都是先读后写同一行，同时发生时后写的生效，结果都是我能看到的明确状态，不会丢数据。

| 表 | 收件段写 | 管家段写 |
| --- | --- | --- |
| 待办 | 新建行（全部现有列 + 类型、去向、重要性、最近动态时间、委派状态=待提议、委派编号、委派Bot、任务说明）；原地推进的推进状态、推进对象、推进时间、推进备注；自动销账的状态、关闭方式、关闭依据、关闭时间；同议题追加的原文证据、最近动态时间，并清掉「已提示可能已处理」 | 已有行的状态、去向、执行方（拒绝和过期时）、委派状态、委派Bot和任务说明（确认时改）、工作群、工作群ID、提议时间、占位值、开工时间、卡点中、已告知、关闭已告知、已提示可能已处理；单聊「完成」「重开」时的状态、关闭方式、关闭依据、关闭时间、禁止自动关闭；回流关闭时的状态和关闭方式；衍生待办的状态（打回作废、卡点解除）；新建衍生待办行 |
| 群组档案 | 水位线、最后消息时间、人类成员数、Bot成员数、Bot群；`commit` 自动建行 | 工作群的「是否关注」置为不勾选（自动建行） |
| 运行日志 | 每轮一行（含顺手看看） | 顺手看看已告知 |
| Bot 能力 | 只读 | 只读（我手工维护） |

## 7. 接口设计

所有 `butler` 命令沿用 feishu-inbox 的输出约定：成功 `{"ok": true, "data": {...}}`；失败 `{"ok": false, "error": {"code", "message"}}`，退出码 1。`muxboard` 命令沿用 botmux-extend 的同一约定。`<code>` 表示委派编号（`D` 开头）、待办编号（`T` 开头）或完整 todo_id，三者都接受；两种编号都是 todo_id 前 6 位，查找时按前缀匹配。

### 7.1 表结构

所属文件：`plugins/butler/config/tables.json`（由 `plugins/feishu-inbox/config/tables.json` 改名）。

**待办表新增列**：

| key | 列名 | 类型 | 取值 / 含义 |
| --- | --- | --- | --- |
| `category` | 类型 | 单选 | `技术方案` / `审批` / `需求决策` / `开发任务` |
| `importance` | 重要性 | 数字 | 0～4，过重要性门槛的条数，见第 8.1 节；入表的至少为 1 |
| `last_activity_at` | 最近动态时间 | 日期 | 新建时为来源消息时间，`todo append` 时更新；判断「可能已处理」用 |
| `close_method` | 关闭方式 | 单选 | `自动` / `手动` / `委派回流` |
| `close_evidence` | 关闭依据 | 文本 | `om_xxx：原文`，多条换行 |
| `closed_at` | 关闭时间 | 日期 | |
| `close_notified` | 关闭已告知 | 复选框 | 自动关闭的已在汇总「已自动关闭」里列过 |
| `no_auto_close` | 禁止自动关闭 | 复选框 | 被我重开过，自动销账不再碰它 |
| `stale_notified` | 已提示可能已处理 | 复选框 | 已在汇总「可能已处理」里列过；`todo append` 时清掉 |
| `route` | 去向 | 单选 | `我来判断` / `原地推进` / `委派` |
| `delegate_state` | 委派状态 | 单选 | `待提议` / `待确认` / `已确认` / `建群中` / `进行中` / `待验收` / `已完成` / `已拒绝` / `已过期` |
| `delegate_code` | 委派编号 | 文本 | `D3a7f2c` |
| `delegate_bots` | 委派Bot | 文本 | `名称(app_id)`，逗号分隔，第一个是主负责 |
| `delegate_brief` | 任务说明 | 文本 | 派活消息正文，格式见第 8.3 节 |
| `work_chat` | 工作群 | 群组 | 管家建的工作群 |
| `work_chat_id` | 工作群ID | 文本 | 便于按 chat_id 查找 |
| `proposed_at` | 提议时间 | 日期 | 用于判断过期 |
| `claimed_at` | 占位值 | 文本 | 进入「建群中」时写入的唯一值：毫秒时间加 3 位随机数，如 `1766113200123.417`。整数部分用于超时退回，整串用于 `claim` 的二次确认 |
| `started_at` | 开工时间 | 日期 | `delegate start` 写入，用于统计当天建群数 |
| `parent_todo` | 关联委派 | 文本 | 衍生待办指向原待办的 todo_id |
| `followup_kind` | 衍生类型 | 单选 | `验收` / `卡点` / `决策`，只有衍生待办有 |
| `blocked` | 卡点中 | 复选框 | 原待办上用：本次卡住（巡检表勾选需人工关注）已生成过卡点待办。勾选期间不再生成，取消勾选后由 `unblock` 清掉 |
| `notified` | 已告知 | 复选框 | 已在汇总里告诉过我 |

**新增表「Bot能力」**（key `bots`）：

| key | 列名 | 类型 | 含义 |
| --- | --- | --- | --- |
| `name` | Bot名称 | 文本 | 显示名，如 `Beta` |
| `app_id` | app_id | 文本 | `botmux create-group --bot` 用 |
| `skills` | 擅长 | 文本 | 一两句话，如「Go 后端开发、写单测、提 MR」 |
| `categories` | 可接类型 | 多选 | 同待办 `类型` 的取值 |
| `enabled` | 可派活 | 复选框 | 不勾选的不会被提议 |
| `max_active` | 同时进行上限 | 数字 | 空时默认 2 |
| `auto` | 自动委派 | 复选框 | 第二阶段才生效，第一版忽略 |

**运行日志表新增列**：`dropped`（丢弃数，数字）、`pushed`（原地推进数，数字）、`auto_closed`（自动关闭数，数字）、`glance`（顺手看看，文本，JSON 数组）、`glance_notified`（顺手看看已告知，复选框）。前四列由收件段 `butler log` 写入；丢弃数、原地推进数、自动关闭数只供试运行期抽查；顺手看看由管家段 `butler log glance` 读出放进汇总，发出后标记已告知。

**群组档案表**：模板去掉 `description`、`positioning`、`topics`、`activity` 四列，已有表格里的这些列保留、不再写。**群摘要表**：从模板删除，已有表格里保留。

**老表格没补列时**（升级后还没重新执行 `butler init`）：

- 配置校验按命令分（`plugins/butler/lib/config.js` 的 `requireConfig`）：Bot 能力表或委派相关列缺失时，只有 `delegate`、`bots` 命令报 `config_incomplete`。
- `plugins/butler/lib/table.js` 的 `createTable(run, baseToken, tableConfig, {skipMissing: true})`：写入时丢掉配置里没有字段 ID 的列，返回被跳过的列名，不让 `toCells` 抛错。`todo add` 和 `log` 用这个选项创建表对象，把跳过的列放进输出的 `missing_fields`；其他命令不开这个选项，缺列照常报错。
- 这样收件段在重新 `init` 之前也能写待办，只是缺了类型、去向等列。

### 7.2 消息字段 `from_bot`

所属文件：`plugins/butler/lib/messages.js` 的 `normalizeMessage`。原始消息 `sender.sender_type` 为 `app` 时加 `"from_bot": true`。分诊靠这个标记排除 Bot 分配的任务，不靠名字猜。

### 7.3 `butler todo add`（修改）

所属文件：`plugins/butler/lib/commands/todo.js`（解析）、`plugins/butler/lib/todo.js`（校验、组行）。在现有字段基础上新增：

| 字段 | 类型 | 必填 | 含义 |
| --- | --- | --- | --- |
| `category` | string | 是 | 见 7.1 `类型`，只有 4 个取值 |
| `importance` | number | 是 | 1～4，第 8.1 节重要性门槛占的条数；0 或缺失报 `invalid_args`（门槛以下的不该调用 `todo add`） |
| `route` | string | 是 | 见 7.1 `去向` |
| `delegate_bots` | string | `route=委派` 时必填 | 拟拉的 Bot，名称或 app_id，逗号分隔 |
| `delegate_brief` | string | `route=委派` 时必填 | 任务说明 |

- `route=委派` 时命令自动写 `委派状态=待提议`、`委派编号`、`执行方=Bot`。
- `last_activity_at` 取来源消息时间（调用方传 `message_time`，毫秒，选填；缺省用当前时间）。
- `delegate_bots` 里有不在 Bot 能力表、或没勾可派活的 Bot 时，只把这一条降级为 `route=我来判断`、`执行方=人`，判定理由后面追加「拟委派的 Bot 不可用：Gamma」，其他条照常写入。不让整批失败，是为了不因为一个 Bot 名写错丢掉一整群的待办。

请求：

```json
[
  {
    "chat_id": "oc_7d1e0b2f",
    "chat_name": "支付中台研发群",
    "message_id": "om_x100b4c2e",
    "title": "给退款回调补幂等校验并提 MR",
    "evidence": "@马跃 退款回调重复入账那个，你这周补个幂等吧",
    "proposer": "李强",
    "owner_basis": "@我请求",
    "category": "开发任务",
    "importance": 2,
    "message_time": 1766106000000,
    "route": "委派",
    "executor": "Bot",
    "executor_reason": "改动范围明确、有验收标准，不涉及方案取舍",
    "delegate_bots": "Beta",
    "delegate_brief": "目标：退款回调按 refund_id 做幂等，重复回调不重复入账\n验收：单测覆盖重复回调；提 MR 并贴链接\n背景：李强在支付中台研发群反馈重复入账\n约束：不要直接合入 master"
  }
]
```

成功响应（`data` 在现有 `created`、`skipped`、`todos` 之外，`todos[]` 每项多 `route`、`delegate_code`；新增 `downgraded[]`，元素为 `{todo_id, title, bots}`，`bots` 是不可用的 Bot 名；新增 `missing_fields`，string[]，表里还没有、本次跳过的列，正常为空）：

```json
{
  "ok": true,
  "data": {
    "created": 1,
    "skipped": [],
    "downgraded": [],
    "todos": [
      {
        "todo_id": "3a7f2c91e0d4b6a8c1f2e3d4a5b6c7d8e9f0a1b2",
        "title": "给退款回调补幂等校验并提 MR",
        "chat_name": "支付中台研发群",
        "record_id": "recv8Kd2xQ",
        "route": "委派",
        "delegate_code": "D3a7f2c"
      }
    ],
    "missing_fields": []
  }
}
```

有降级时（拟拉的 Gamma 不在 Bot 能力表，这一条改为我来判断）：

```json
{
  "ok": true,
  "data": {
    "created": 1,
    "skipped": [],
    "downgraded": [
      {
        "todo_id": "91b0e4d7c2a5f8e1b3c6d9a2e5f8b1c4d7e0a3b6",
        "title": "补齐 order-service 单测到 70%",
        "bots": ["Gamma"]
      }
    ],
    "todos": [
      {
        "todo_id": "91b0e4d7c2a5f8e1b3c6d9a2e5f8b1c4d7e0a3b6",
        "title": "补齐 order-service 单测到 70%",
        "chat_name": "订单组",
        "record_id": "recv9Lm3yR",
        "route": "我来判断",
        "delegate_code": null
      }
    ],
    "missing_fields": []
  }
}
```

失败响应（缺 `category`，整批不写，与现有 `owner_basis` 校验一致）：

```json
{
  "ok": false,
  "error": {
    "code": "invalid_args",
    "message": "第 1 条待办缺少 category（技术方案 / 审批 / 需求决策 / 开发任务）"
  }
}
```

### 7.4 `butler bots list`（新增）

所属文件：`plugins/butler/lib/commands/bots.js`。无参数，只读 Bot 能力表，并附上每个 Bot 当前占用的委派数。

| data 字段 | 类型 | 必有 | 含义 |
| --- | --- | --- | --- |
| `bots[].name` | string | 是 | Bot名称 |
| `bots[].app_id` | string | 是 | app_id |
| `bots[].skills` | string | 否 | 擅长 |
| `bots[].categories` | string[] | 是 | 可接类型，可为空数组 |
| `bots[].enabled` | boolean | 是 | 可派活 |
| `bots[].max_active` | number | 是 | 同时进行上限，空时为 2 |
| `bots[].active` | number | 是 | 委派状态为建群中、进行中、待验收、且委派Bot含它的条数 |

```json
{
  "ok": true,
  "data": {
    "bots": [
      {
        "name": "Beta",
        "app_id": "cli_a5f3e2d1",
        "skills": "Go 后端开发、写单测、提 MR",
        "categories": ["开发任务"],
        "enabled": true,
        "max_active": 2,
        "active": 1
      }
    ]
  }
}
```

失败（老表格还没补 Bot 能力表）：

```json
{
  "ok": false,
  "error": {
    "code": "config_incomplete",
    "message": "配置缺少 tables.bots，重新执行 butler init 即可补建"
  }
}
```

### 7.5 `butler delegate`（新增）

所属文件：`plugins/butler/lib/commands/delegate.js`、`plugins/butler/lib/delegate.js`。

| 子命令 | 参数 | 状态要求 → 结果 |
| --- | --- | --- |
| `list` | `[--state <状态>[,<状态>...]]` | 只读 |
| `propose` | `<code>...` | 待提议 → 待确认，写提议时间 |
| `confirm` | `<code>... [--bots <名称或app_id,...>] [--brief <文本>]` | 待确认 → 已确认；`--bots`、`--brief` 只能对单个 code 用 |
| `reject` | `<code>...` | 待确认或已确认 → 已拒绝；原待办去向改我来判断、执行方改人、状态待处理 |
| `claim` | `<code>` | 已确认 → 建群中（上限检查和二次确认通过时），写占位值 |
| `start` | `<code> --chat <chat_id>` | 建群中 → 进行中（已有工作群时报 `invalid_state`，message 里带两个 chat_id）；写工作群、工作群ID、开工时间；原待办状态改进行中；工作群加入黑名单 |
| `followup` | `<code> --kind 验收\|卡点\|决策 --key <标识> [--detail <详情>] [--category <类型>]` | 委派须为进行中或待验收；同一事项（同一 todo_id）已存在时跳过。`--kind 卡点` 时：原待办「卡点中」已勾选就跳过（`created:false`），否则新建并勾选「卡点中」。`--category` 只能是待办类型的 4 个取值，否则报 `invalid_args` |
| `unblock` | `<code>` | 巡检表需人工关注已取消时调用：清掉原待办的「卡点中」，把这个委派下状态为待处理的卡点待办改为已完成，关闭方式写 `委派回流`、写关闭时间。没勾「卡点中」时什么都不做，返回 `changed:false` |
| `set` | `<code> --state 待验收\|进行中\|已完成` | 进行中 → 待验收；待验收 → 进行中（打回，同时把状态为待处理的验收待办改为「误报」，表示作废）；进行中或待验收 → 已完成（原待办和未关闭的衍生待办一起改为已完成，关闭方式写 `委派回流`） |
| `expire` | 无 | 提议超过 `proposal_expire_days` 天的待确认 → 已过期（原待办处理同 reject）；占位超过 `claim_timeout_minutes` 分钟的建群中 → 已确认 |

**共用的失败码**：

| code | 触发 |
| --- | --- |
| `not_found` | 编号或 todo_id 找不到，或找到的不是委派待办 |
| `ambiguous` | 6 位编号对应多条（概率极低），message 里列出完整 todo_id |
| `invalid_state` | 当前委派状态不允许这个操作 |
| `invalid_args` | 参数缺失或取值不对 |
| `config_incomplete` | 管家表格缺委派相关列或 Bot 能力表 |

**`delegate list`** 的 data：

| 字段 | 类型 | 必有 | 含义 |
| --- | --- | --- | --- |
| `delegations[].code` | string | 是 | 委派编号 |
| `delegations[].todo_id` | string | 是 | 原待办 todo_id |
| `delegations[].title` | string | 是 | 原待办标题 |
| `delegations[].category` | string | 是 | 类型 |
| `delegations[].state` | string | 是 | 委派状态 |
| `delegations[].bots` | `{name, app_id}[]` | 是 | 委派Bot 按 Bot 能力表解析；表里找不到的 `app_id` 为 null |
| `delegations[].brief` | string | 是 | 任务说明 |
| `delegations[].source_chat_id` | string | 是 | 源群 |
| `delegations[].source_chat_name` | string | 否 | 源群名 |
| `delegations[].work_chat_id` | string | 否 | 工作群，进行中之后才有 |
| `delegations[].proposed_at` | number | 否 | 提议时间（毫秒） |
| `delegations[].started_at` | number | 否 | 开工时间（毫秒） |
| `delegations[].followups` | `{todo_id, kind, key, status}[]` | 是 | 已生成的衍生待办，可为空数组 |

```json
{
  "ok": true,
  "data": {
    "delegations": [
      {
        "code": "D3a7f2c",
        "todo_id": "3a7f2c91e0d4b6a8c1f2e3d4a5b6c7d8e9f0a1b2",
        "title": "给退款回调补幂等校验并提 MR",
        "category": "开发任务",
        "state": "进行中",
        "bots": [
          { "name": "Beta", "app_id": "cli_a5f3e2d1" }
        ],
        "brief": "目标：退款回调按 refund_id 做幂等，重复回调不重复入账\n验收：单测覆盖重复回调；提 MR 并贴链接",
        "source_chat_id": "oc_7d1e0b2f",
        "source_chat_name": "支付中台研发群",
        "work_chat_id": "oc_9c2a51e8",
        "proposed_at": 1766109600000,
        "started_at": 1766113200000,
        "followups": []
      }
    ]
  }
}
```

失败（状态名写错）：

```json
{
  "ok": false,
  "error": {
    "code": "invalid_args",
    "message": "--state 只能是 待提议/待确认/已确认/建群中/进行中/待验收/已完成/已拒绝/已过期，收到：执行中"
  }
}
```

**`propose`、`confirm`、`reject`、`set`** 的 data 相同：

| 字段 | 类型 | 必有 | 含义 |
| --- | --- | --- | --- |
| `changed[]` | `{code, from, to}[]` | 是 | 状态有变化的委派 |
| `unchanged[]` | `{code, state, reason}[]` | 是 | 没改的委派；`reason` 为 `invalid_state` 或 `not_found` |

多个 code 时逐条处理，部分不符合不影响其他条；只有一个 code 且不符合时，报对应的失败码。

```json
{
  "ok": true,
  "data": {
    "changed": [
      { "code": "D3a7f2c", "from": "待确认", "to": "已确认" }
    ],
    "unchanged": [
      { "code": "D91b0e4", "state": "进行中", "reason": "invalid_state" }
    ]
  }
}
```

```json
{
  "ok": false,
  "error": {
    "code": "invalid_state",
    "message": "D3a7f2c 的委派状态是 待提议，还没提议过，不能确认"
  }
}
```

**`claim`** 是防群泛滥的关口，规则写在命令里，按顺序检查：

| 规则 | 默认值 | 拦截原因 |
| --- | --- | --- |
| 委派状态是已确认 | — | 失败码 `invalid_state` |
| 拟拉 Bot 都在 Bot 能力表里且可派活 | — | `bot_unavailable` |
| 当天（北京时间）开工时间在今天的委派数 + 当前建群中的委派数 < 上限 | 3 | `daily_group_limit` |
| 建群中 + 进行中 + 待验收的委派总数 < 上限 | 5 | `active_limit` |
| 每个拟拉 Bot 的占用数 < 它的同时进行上限 | 2 | `bot_busy` |

**占位用二次确认**：多维表格没有条件更新（`lib/table.js` 只有读和写），两个会话同时 `claim` 都会以为自己成功。所以检查通过后，把状态写成「建群中」，并在「占位值」列写入一个唯一值（当前毫秒数加 3 位随机数，如 `1766113200123` 后接 `417` 写成 `1766113200123.417`）；写完重新读这一行，值仍是自己写的才返回 `allowed=true`，否则报 `invalid_state`。两个会话的写和读严格交错时仍可能都成功，这个窗口在一次读写之内，见第 9、12 节。

不检查免打扰时段：建群本身不打扰人；派活消息由 `muxboard patrol kickoff` 按 patrol 的 `settings.dnd` 控制，管家段只用这一套免打扰配置。被拦下的委派保持「已确认」，下一轮重试，汇总里写原因。阈值在配置 `settings` 里可改，见 7.12。

| data 字段 | 类型 | 必有 | 含义 |
| --- | --- | --- | --- |
| `code` | string | 是 | 委派编号 |
| `allowed` | boolean | 是 | 是否已占位（状态已改为建群中，且二次读取确认占位值是自己的） |
| `reason` | string | 否 | `allowed=false` 时的拦截原因 |
| `message` | string | 否 | 拦截原因的说明 |
| `bots` | `{name, app_id}[]` | 否 | `allowed=true` 时有，第一个是主负责 |
| `group_name` | string | 否 | `allowed=true` 时有：`[管家] ` + 标题，总长超过 60 字时截断标题 |
| `brief` | string | 否 | `allowed=true` 时有 |
| `goal` | string | 否 | `allowed=true` 时有：任务说明里「目标」「验收」两行，写进巡检表目标用 |

```json
{
  "ok": true,
  "data": {
    "code": "D3a7f2c",
    "allowed": true,
    "bots": [
      { "name": "Beta", "app_id": "cli_a5f3e2d1" }
    ],
    "group_name": "[管家] 给退款回调补幂等校验并提 MR",
    "brief": "目标：退款回调按 refund_id 做幂等，重复回调不重复入账\n验收：单测覆盖重复回调；提 MR 并贴链接\n背景：李强在支付中台研发群反馈重复入账\n约束：不要直接合入 master",
    "goal": "退款回调按 refund_id 做幂等，重复回调不重复入账；单测覆盖重复回调，提 MR 并贴链接"
  }
}
```

被拦下时 `ok` 仍为 true，与现有 `push` 的预演一致：

```json
{
  "ok": true,
  "data": {
    "code": "D3a7f2c",
    "allowed": false,
    "reason": "bot_busy",
    "message": "Beta 已有 2 个进行中的委派，上限 2"
  }
}
```

```json
{
  "ok": false,
  "error": {
    "code": "invalid_state",
    "message": "D3a7f2c 的委派状态是 建群中，另一个会话正在建群"
  }
}
```

**`start`** 的 data：`code`、`work_chat_id`（string，必有）、`ignored`（boolean，必有，工作群是否已加入黑名单）。

```json
{
  "ok": true,
  "data": {
    "code": "D3a7f2c",
    "work_chat_id": "oc_9c2a51e8",
    "ignored": true
  }
}
```

```json
{
  "ok": false,
  "error": {
    "code": "invalid_state",
    "message": "D3a7f2c 的委派状态是 已确认，需要先 claim"
  }
}
```

**`followup`** 生成衍生待办，直接写待办表，不经过 `todo add` 的黑名单检查（源群、工作群都可能已拉黑）。字段规则：

| 字段 | 取值 |
| --- | --- |
| `chat_id` / 来源群 | 原待办的源群 |
| `message_id` / 来源消息ID | `butler:<原 todo_id>:<kind>:<key>` |
| 标题 | 由 kind 加固定内容拼成：`验收：<原标题>`、`处理卡点：<原标题>`、`决策：<key>`；卡点的原因写在详情里 |
| todo_id | 按现有公式 `sha1(chat_id + message_id + 规范化标题)`；三项都固定，同一事项重跑得到同一个 todo_id，已存在就跳过 |
| 详情 | `--detail`，再加一行工作群链接 |
| 归属依据 / 去向 / 执行方 | `等我决策` / `我来判断` / `人` |
| 类型 | 验收、卡点继承原待办；决策默认继承原待办，`butler-run` 判断后可用 `--category` 改（如方案取舍传 `技术方案`） |
| 关联委派 / 衍生类型 | 原待办 todo_id / kind |

data：`created`（boolean，必有）、`todo_id`（string，必有）、`title`（string，必有）。

```json
{
  "ok": true,
  "data": {
    "created": true,
    "todo_id": "b81e0c4d2f9a7e6c5b4a3d2c1e0f9a8b7c6d5e4f",
    "title": "决策：幂等实现-唯一索引还是Redis锁"
  }
}
```

```json
{
  "ok": false,
  "error": {
    "code": "invalid_state",
    "message": "D3a7f2c 的委派状态是 已完成，不再生成衍生待办"
  }
}
```

**`expire`** 的 data：`expired[]`（`{code, title}`，待确认 → 已过期的）、`released[]`（`{code, title}`，建群中退回已确认的），都必有、可为空。

```json
{
  "ok": true,
  "data": {
    "expired": [
      { "code": "D91b0e4", "title": "补齐 order-service 单测到 70%" }
    ],
    "released": []
  }
}
```

### 7.6 `butler todo list --unnotified`、`butler todo notified`（新增）

所属文件：`plugins/butler/lib/commands/todo.js`。

`todo list --unnotified`：列出去向为我来判断、状态为待处理、已告知未勾选的待办（含衍生待办），供汇总「要你判断」一节使用。无其他参数。

| data 字段 | 类型 | 必有 | 含义 |
| --- | --- | --- | --- |
| `todos[].todo_id` | string | 是 | |
| `todos[].title` | string | 是 | |
| `todos[].category` | string | 否 | 老数据为空 |
| `todos[].chat_name` | string | 否 | 来源群名 |
| `todos[].due` | number | 否 | 截止时间（毫秒） |
| `todos[].followup_kind` | string | 否 | 衍生待办才有 |

```json
{
  "ok": true,
  "data": {
    "todos": [
      {
        "todo_id": "c4d2e1f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4",
        "title": "评审消息平台选型文档",
        "category": "技术方案",
        "chat_name": "架构组",
        "due": 1766419200000
      }
    ]
  }
}
```

`todo notified <todo_id>... [--kind 待判断|已关闭|可能已处理]`：按 `--kind` 勾选已告知、关闭已告知或已提示可能已处理，默认 `待判断`。data：`updated`（number，必有）、`not_found`（string[]，必有）。汇总因免打扰没发出时不调用，下一轮重发。

```json
{
  "ok": true,
  "data": {
    "updated": 1,
    "not_found": []
  }
}
```

两个命令共用的失败：

```json
{
  "ok": false,
  "error": {
    "code": "invalid_args",
    "message": "用法：todo list --pushable [--chat-id oc_x] | todo list --unnotified | todo notified <todo_id>..."
  }
}
```

### 7.7 `butler commit`（修改）

所属文件：`plugins/butler/lib/commands/commit.js`。新增可选参数 `--name <群名>`。群不在群组档案里时自动建行（群名、群、chat_id、群链接，勾选是否关注），不再报 `not_found`；没给 `--name` 时用 `chatInfo` 查群名。data 新增 `created`（boolean，必有），其余不变。

### 7.8 `butler ignore add` / `ignore remove`（修改）

所属文件：`plugins/butler/lib/commands/ignore.js`。两处修改：

- 新建行时去掉 `description: info.description` 一项。
- 已有行时，把同一 chat_id 的所有行都取消勾选「是否关注」（原来只改第一行）。`commit` 自动建行和 `start` 拉黑可能为同一个工作群各建一行，只改一行的话，另一行仍是关注状态，拉黑会失效。`remove` 同样处理所有行。

### 7.9 `muxboard patrol kickoff`（新增，botmux-extend）

所属文件：`plugins/botmux-extend/lib/commands/patrol/kickoff.js`；在 `plugins/botmux-extend/lib/patrol/cli.js` 的 `PATROL_COMMANDS` 和 `PATROL_USAGE` 里登记。

| 参数 | 类型 | 必填 | 含义 |
| --- | --- | --- | --- |
| `<chat_id>` | string | 是 | 工作群，须已登记在巡检表 |
| `--bot` | string | 是 | 主负责 Bot 的 app_id |
| `--text` | string | 是 | 任务说明正文，不能带 `<at>` |

- 群没登记报 `not_registered`；目标是助理自己报 `invalid_target`；目标不在群里报 `bot_unresolved`（与 `lib/patrol/rules.js` 的 `checkPush` 一致）。
- 群里已经有过 `【管家派活】` 消息时不再发，返回 `result: "already_kicked_off"`，所以可以重跑。
- 不受"2 小时内有人说话不插话""每日推进上限"限制（新群的第一条消息）；受免打扰时段限制，和其他 patrol 命令一致，报失败码 `dnd_deferred`（`ok:false`）。
- 消息格式：`@Beta 【管家派活】` + 正文 + 「涉及技术方案取舍或高危操作时，请先在群里说明并等人确认。」。

| data 字段 | 类型 | 必有 | 含义 |
| --- | --- | --- | --- |
| `result` | string | 是 | `sent` / `already_kicked_off` |
| `message_id` | string | 否 | `sent` 时有 |

```bash
muxboard patrol kickoff oc_9c2a51e8 --bot cli_a5f3e2d1 --text $'目标：退款回调按 refund_id 做幂等，重复回调不重复入账\n验收：单测覆盖重复回调；提 MR 并贴链接'
```

```json
{
  "ok": true,
  "data": {
    "result": "sent",
    "message_id": "om_x100b5d7a"
  }
}
```

```json
{
  "ok": false,
  "error": {
    "code": "not_registered",
    "message": "群 oc_9c2a51e8 不在巡检表里，先执行 muxboard patrol add"
  }
}
```

### 7.10 `muxboard patrol show --progress`（修改，botmux-extend）

所属文件：`plugins/botmux-extend/lib/commands/patrol/show.js`。带 `--progress` 时，`chats[]` 每项多一个 `progress`（string 或 null，巡检表「工作进展」全文）。不带时输出不变。回流只读这张表，不依赖本轮有没有派 worker，所以可以重跑。

```json
{
  "ok": true,
  "data": {
    "url": "https://example.feishu.cn/base/BascnPatrol01",
    "chats": [
      {
        "chat_id": "oc_9c2a51e8",
        "name": "[管家] 给退款回调补幂等校验并提 MR",
        "title": "退款回调幂等",
        "goal": "退款回调按 refund_id 做幂等，重复回调不重复入账；单测覆盖重复回调，提 MR 并贴链接",
        "status": "[12-19 10:00] 现状：待决策，Beta 给了两个实现方案",
        "attention": false,
        "cursor_at": 1766109500000,
        "progress": "[12-19 10:00] 现状：待决策，Beta 给了两个实现方案\n已完成：读完退款回调代码\n进行中：无\n下一步：等 owner 选方案后 Beta 实现\n阻塞：无\n待决策：唯一索引还是 Redis 锁（#幂等实现-唯一索引还是Redis锁）"
      }
    ]
  }
}
```

### 7.11 patrol 的其他修改（botmux-extend）

- **推进历史**（`plugins/botmux-extend/lib/patrol/history.js`）：统计上次推进对象、推进后有无回应、当天推进次数时，`【管家派活】` 消息按一次推进计算。不这样的话，Bot 刚领到活还在干，巡检 1 小时后会以为"没人推过"，又推一次。
- **进展格式**（`plugins/botmux-extend/skills/patrol/worker.md`）：「待决策：」行里，只有执行过 `escalate --kind decision` 的事项（返回 `sent`、`already_escalated` 或 `dnd_deferred` 都算）后面写 `（#<事项标识>）`，标识和 escalate 时用的相同；其他事项不带。回流只处理带标识的事项。worker.md 原本就要求同一件事每轮用同一个标识，所以标识稳定。
- **不发汇总**（`plugins/botmux-extend/skills/patrol/SKILL.md`）：被 `butler-run` 调用时跳过第 4 步「汇总」，由管家合并发送。

### 7.12 配置与环境变量

| 项 | 改名后 | 兼容旧名 | 所属文件 |
| --- | --- | --- | --- |
| 配置路径 | `~/.config/butler/config.json`，`BUTLER_CONFIG` 可改 | 新路径不存在而 `~/.config/feishu-inbox/config.json` 存在时，读旧文件并复制到新路径 | `plugins/butler/lib/config.js` 的 `configPath` |
| 表格链接 | `BUTLER_BASE` | 未设置时读 `FEISHU_INBOX_BASE` | `plugins/butler/lib/commands/init.js` |
| lark-cli 路径 | `BUTLER_LARK_BIN` | 未设置时读 `FEISHU_INBOX_LARK_BIN` | `plugins/butler/lib/lark.js` 的 `larkBin` |
| 身份 | `BUTLER_AS`：`user`（默认）或 `bot`，决定读写表格用哪个身份 | — | `plugins/butler/lib/cli.js` 的 `buildContext` |
| 新增默认值 | `delegate_daily_groups: 3`、`delegate_max_active: 5`、`proposal_expire_days: 7`、`claim_timeout_minutes: 60`、`glance_limit: 5`、`stale_days: 7` | — | `plugins/butler/lib/config.js` 的 `DEFAULT_SETTINGS` |

`BUTLER_AS=bot` 时：

- `scan`、`messages`、`members`、`push` 报 `user_identity_required`，防止在管家段误用。
- `init` 不调用 `userOpenIdFromStatus`：有配置时只校验表格能用 Bot 身份读写、补建缺的列；没有配置时必须带 `--bind`，写一份 `open_id` 为空的配置。
- `requireConfig` 不检查 `open_id`。

### 7.13 `butler log`（修改）

所属文件：`plugins/butler/lib/commands/log.js`。用 `createTable(..., {skipMissing: true})` 写运行日志表。输入 JSON 在现有 `run_id`、`started_at`、`finished_at`、`scanned`、`hits`、`messages`、`todos`、`errors` 之外新增：

| 字段 | 类型 | 必填 | 含义 |
| --- | --- | --- | --- |
| `dropped` | number | 否 | 本轮分诊丢弃的条数，非负整数 |
| `pushed` | number | 否 | 本轮原地推进发出的条数，非负整数 |
| `auto_closed` | number | 否 | 本轮自动关闭的待办数，非负整数 |
| `glance` | object[] | 否 | 顺手看看，元素 `{title, chat_name, chat_link}` |

输出 `data` 在现有 `run_id`、`record_id` 之外新增 `missing_fields`（string[]，必有）：表里还没有、本次跳过的列，正常为空。

请求：

```bash
butler log --json '{"run_id":"1766109600000","started_at":1766109600000,"finished_at":1766109780000,"scanned":24,"hits":6,"messages":187,"todos":4,"dropped":11,"pushed":1,"errors":[]}'
```

成功响应（老表格还没补「丢弃数」「原地推进数」两列）：

```json
{
  "ok": true,
  "data": {
    "run_id": "1766109600000",
    "record_id": "recLog7Tq2",
    "missing_fields": ["dropped", "pushed"]
  }
}
```

失败响应：

```json
{
  "ok": false,
  "error": {
    "code": "invalid_args",
    "message": "dropped 应为非负整数，收到：-1"
  }
}
```

### 7.14 `butler todo list --open` / `--stale` / `--closed-unnotified`（新增）

所属文件：`plugins/butler/lib/commands/todo.js`。都只读。

| 参数 | 用于 | 列出哪些 |
| --- | --- | --- |
| `--open --chat-id <chat_id>` | 收件段，交给分诊 worker 核对销账、判断同议题 | 这个群里状态为待处理或进行中、非衍生待办、去向不是委派的待办（委派的由回流关闭） |
| `--stale` | 管家段汇总「可能已处理」 | 去向为我来判断、状态待处理、非衍生、最近动态时间早于 `stale_days` 天前、未勾「已提示可能已处理」的待办 |
| `--closed-unnotified` | 管家段汇总「已自动关闭」 | 关闭方式为自动、未勾「关闭已告知」的待办 |

data 都是 `todos[]`：

| 字段 | 类型 | 必有 | 含义 |
| --- | --- | --- | --- |
| `todo_id` | string | 是 | |
| `code` | string | 是 | 待办编号，如 `T8c41d2` |
| `title` | string | 是 | |
| `category` | string | 否 | 老数据为空 |
| `message_id` | string | 是 | 来源消息 ID |
| `proposer` | string | 否 | 提出人 |
| `evidence` | string | 否 | 原文证据（含追加的） |
| `chat_name` | string | 否 | 来源群名 |
| `chat_link` | string | 是 | 群链接 |
| `last_activity_at` | number | 否 | 最近动态时间（毫秒） |
| `no_auto_close` | boolean | 是 | 禁止自动关闭；`--open` 时分诊 worker 看到 true 就不提议关闭 |
| `close_evidence` | string | 否 | 只有 `--closed-unnotified` 有 |

```bash
butler todo list --open --chat-id oc_7d1e0b2f
```

```json
{
  "ok": true,
  "data": {
    "todos": [
      {
        "todo_id": "8c41d2a7e5f0b3c6d9e2a5f8b1c4d7e0a3b6c9d2",
        "code": "T8c41d2",
        "title": "审批 t_refund 加唯一索引的 DDL 工单",
        "category": "审批",
        "message_id": "om_x100b3f9a",
        "proposer": "王璐",
        "evidence": "@马跃 DDL 工单 DB-8812 麻烦审批下",
        "chat_name": "支付中台研发群",
        "chat_link": "https://applink.feishu.cn/client/chat/open?openChatId=oc_7d1e0b2f",
        "last_activity_at": 1766019600000,
        "no_auto_close": false
      }
    ]
  }
}
```

```json
{
  "ok": false,
  "error": {
    "code": "invalid_args",
    "message": "todo list --open 需要 --chat-id"
  }
}
```

### 7.15 `butler todo close` / `reopen` / `append`（新增）

所属文件：`plugins/butler/lib/commands/todo.js`（解析、读写表）、`plugins/butler/lib/todo.js`（编号解析、状态校验，纯函数）。

| 子命令 | 参数 | 作用 |
| --- | --- | --- |
| `close` | `<code> --by 自动\|手动\|委派回流 --evidence <原文> [--message-id <om_...>]` | 状态改为已完成，写关闭方式、关闭依据（`om_xxx：原文`）、关闭时间 |
| `reopen` | `<code>` | 状态改回待处理，清空关闭方式、关闭依据、关闭时间，勾选禁止自动关闭 |
| `append` | `<code> --message-id <om_...> --evidence <原文> [--message-time <毫秒>] [--due <YYYY-MM-DD>]` | 在原文证据后追加一行 `[MM-DD HH:mm] 原文`，更新最近动态时间（取 `--message-time`，缺省用当前时间），清掉「已提示可能已处理」；带 `--due` 且原来没有截止时间时补上 |

规则（写在命令里）：

- `close --by 自动` 遇到「禁止自动关闭」已勾选的待办，报 `auto_close_blocked`，不改；`--evidence` 不能为空，自动关闭还必须带 `--message-id`：列出 `--evidence` 里每条原文对应的消息 ID，逗号分隔、按时间先后，最后一条是结果证据；证据里有我的回复时，我的回复排在前面，但不能只有我的回复。命令只检查格式，「是不是结果证据」由分诊 worker 按第 8.1 节「关闭标准」判断。
- `close` 对已完成的待办不重复写，返回 `changed:false`；`reopen` 对未关闭的待办同样返回 `changed:false`。
- `append` 对已完成或误报的待办报 `invalid_state`：事情已关闭又有新进展时，由分诊判断是重开（单聊提示我）还是新事。同一 `message_id` 已追加过就跳过，所以重跑安全。

data（三个子命令相同）：

| 字段 | 类型 | 必有 | 含义 |
| --- | --- | --- | --- |
| `todo_id` | string | 是 | |
| `code` | string | 是 | 待办编号 |
| `title` | string | 是 | |
| `status` | string | 是 | 操作后的状态 |
| `changed` | boolean | 是 | 是否有写入 |

```bash
butler todo close T8c41d2 --by 自动 --message-id om_x100b5a02,om_x100b5a1c --evidence "审批 Bot：DB-8812 审批通过；王璐：收到，开始执行"
```

```json
{
  "ok": true,
  "data": {
    "todo_id": "8c41d2a7e5f0b3c6d9e2a5f8b1c4d7e0a3b6c9d2",
    "code": "T8c41d2",
    "title": "审批 t_refund 加唯一索引的 DDL 工单",
    "status": "已完成",
    "changed": true
  }
}
```

```json
{
  "ok": false,
  "error": {
    "code": "auto_close_blocked",
    "message": "T8c41d2 被你重开过，已禁止自动关闭"
  }
}
```

### 7.16 `butler log glance`（新增）

所属文件：`plugins/butler/lib/commands/log.js`。

| 子命令 | 参数 | 作用 |
| --- | --- | --- |
| `log glance list` | 无 | 读运行日志里「顺手看看已告知」未勾选的行，合并去重（同群同标题只留一条），按消息时间从新到旧，取前 `glance_limit` 条 |
| `log glance notified` | `<run_id>...` | 勾选这些行的「顺手看看已告知」 |

`list` 的 data：`items[]`（`{title, chat_name, chat_link}`，必有）、`more`（number，必有，没列出的条数）、`run_ids`（string[]，必有，本次读到的行，供 `notified` 用）。

```json
{
  "ok": true,
  "data": {
    "items": [
      {
        "title": "赵磊问脚本放哪了",
        "chat_name": "基础架构群",
        "chat_link": "https://applink.feishu.cn/client/chat/open?openChatId=oc_3e8b20c4"
      }
    ],
    "more": 0,
    "run_ids": ["1766109600000"]
  }
}
```

```json
{
  "ok": false,
  "error": {
    "code": "config_incomplete",
    "message": "运行日志表缺少「顺手看看」列，重新执行 butler init 即可补建"
  }
}
```

## 8. 主流程

### 8.1 收件段：分诊

技能 `butler-triage`，由 `feishu-todo-extract` 改写。每个群的 worker 拿到两样输入：水位线之后的新消息，和 `butler todo list --open --chat-id` 列出的本群未关闭待办。它先做自动销账，再对新事项分诊。分诊沿用现有的「只记下一步动作人是我」、四种归属依据和"不记"清单，再加下面几条。

**新增规则一：Bot 分配的任务不记。** `from_bot` 为 true 的消息，只有满足下面任一条才进入分诊，否则丢弃：

- 源群在群组档案里已勾选「Bot群」（只有我和 Bot 的群，Bot 在里面做的都是我交代的事）；
- 本批消息里，我在这条消息之前给这个 Bot 下过指令（`from_me` 且 @ 了它）。

只看本批消息，不额外回看历史：回看要多读一倍消息，而漏判的代价只是少记一条 Bot 发起的待办。我真正交代过的事多半发生在 Bot 群里，第一条已经覆盖。

进入分诊的 Bot 消息，还要是在等我拍板或给材料，而不是给我派活。

| 消息 | 结论 |
| --- | --- |
| 工单 Bot 在部门群：「@马跃 你有一个新的 Jira 任务 PAY-2311 请处理」 | 丢弃，Bot 分配的任务 |
| 发布 Bot 在部门群：「@马跃 请确认 payment-api 灰度 10%」 | 丢弃，不是 Bot 群，本批也没有我给它的指令 |
| Beta 在我的 Bot 群：「@马跃 方案 A 加唯一索引，方案 B 用 Redis 锁，选哪个？」 | 记，类型技术方案，去向我来判断 |
| Beta 在我的 Bot 群：「@马跃 测试通过，要继续部署泳道吗？」 | 记，去向原地推进 |

这条收窄了现有规则里 `等我决策` 的范围：原来只要"Bot 明确在等我拍板"都记。

**新增规则二：只记四类事。** 每条必须归入一个类型，归不进去的不记：

| 类型 | 例子 |
| --- | --- |
| 技术方案 | 评审设计文档、选型、架构或接口取舍 |
| 审批 | 上线单、DDL 工单、权限申请、预算 |
| 需求决策 | 需求范围、验收标准、优先级 |
| 开发任务 | 由人指派给我、有明确交付物的开发工作 |

人直接问我、需要我回答或复测的小事（原来的「答复协作」）不再入表：直接 @ 我的，放进汇总「顺手看看」；没 @ 我的丢弃。"帮忙看下这个链接""收到吗"这类不需要动作的，丢弃。

**新增规则三：重要性门槛。** 四类里的事再看下面四条，至少占一条才入表；占的条数写进 `importance`，用于排序。有明确截止日期的，只凭这一条就入表，不看其他三条。

| 条件 | 算占的情况 | 不算 |
| --- | --- | --- |
| 影响范围超出我自己 | 影响线上服务、其他团队、多人的工作或对外承诺 | 只影响我自己的笔记、本地环境 |
| 不可逆 | 发布、数据变更、权限、费用、对外发送、架构定型 | 随时能改的草稿、实验分支 |
| 有明确截止日期 | 原文给出日期，或"今天""周五前""下周一评审"这类能换算成日期的说法，远近不限 | "有空看看""回头再说""尽快" |
| 有人被我阻塞 | 原文明确在等我才能继续（"等你审批后发布""你定了我们就开工"） | 只是抄送我、告知我 |

| 消息 | 结论 |
| --- | --- |
| 王璐：「@马跃 DDL 工单 DB-8812 麻烦审批下，今晚要上线」 | 记：审批，占不可逆、截止时间、被我阻塞，重要性 3 |
| 李强：「@马跃 退款回调重复入账那个，你这周补个幂等吧」 | 记：开发任务，占影响线上、截止时间，重要性 2 |
| 张敏：「@马跃 消息平台选型文档写好了，你看下，下周一评审」 | 记：技术方案，占影响多人、截止时间，重要性 2 |
| 赵磊：「@马跃 你那个脚本放哪了？」 | 不记：不属于四类；直接 @ 我，放进顺手看看 |
| 周婷：「@马跃 这个文档有空帮忙看看措辞」 | 不记：不属于四类、没占门槛；放进顺手看看 |
| 孙洁：「@马跃 发布手册里回滚那节，月底前帮忙定一下」 | 记：技术方案，只占截止日期一条，重要性 1，照样入表 |
| 刘洋：「@马跃 我把周报模板改了一下，你看看要不要也改」 | 不记：四条都不占，丢弃并计数 |

**新增规则四：同议题合并。** 新事项先和本群未关闭的待办比对，同一议题就用 `butler todo append <code> --message-id <id> --evidence <原文> --message-time <毫秒>` 追加，不新建。满足下面任一条算同一议题：

- 回复或引用了这条待办的来源消息或已追加的消息（`reply_to`、同一 `thread_id`）；
- 指向同一个对象：同一个工单号、MR 或 PR 链接、文档链接、服务名加同一件事；
- 同一个提出人在继续说同一件事（如「再催一下」「审批人改成你了」）。

拿不准时按新事项处理：重复一条的代价比漏掉一件事小。

**写入。** worker 把通过门槛的事交回给 `butler-collect`，由它汇总全部群后一次调用 `butler todo add`；直接 @ 我的小问题写进本轮运行日志的 `glance`。每天新增多少条先不设上限，试运行看噪声再定（第 15 节第 9 项）。

**自动销账。** worker 对每条 `--open` 列出、未禁止自动关闭的待办，在新消息里找结果证据。原则是**只认结果、不认回复**：

- 光有我的回复，不能作为关闭依据。必须看到结果，而且结果来自对方、审批或发布 Bot，或者是我回复之后对方的明确确认。
- 我回复了但对方还在追问、存在分歧，或者有人只说了"稍后看""快好了""我改一下"，都不关。
- 能指出具体的消息 ID 才关；拿不准一律不关，留给「可能已处理」兜底。

满足标准时执行 `butler todo close <code> --by 自动 --message-id <证据消息ID,...> --evidence <各条原文>`：`--message-id` 按时间先后列出每条证据的消息 ID，最后一条是结果证据（如 `om_x100b5a02,om_x100b5a1c`：审批 Bot 的通过通知、王璐的确认）；证据里有我的回复时排在前面，但不能只有我的回复。

**关闭标准**（衍生待办不由收件段关，一并列出是为了在一处说清）：

| 类型 | 算已解决（关） | 不算（不关） |
| --- | --- | --- |
| 技术方案 | 评审结论为通过，或文档标为定稿；或我给出意见后，作者确认按此定稿 | 我回复"看了，有几点意见"；作者说"我改一下"；评审会只是约好了时间 |
| 审批 | 审批状态变为通过或驳回：审批 Bot 的结果通知，或提出人确认"已通过""已收到驳回" | 我回复"已审批"但没有审批结果通知，提出人也没确认；"我看下"；提出人还在催 |
| 需求决策 | 我给出明确选择，并且对方确认，或已经按这个选择开始执行 | 我给了选择，对方还在追问或提出异议；我说"稍后定""再想想" |
| 开发任务 | MR 合入或部署完成，并被提出人、测试或发布 Bot 确认；或提出人确认问题已解决 | 我说"改好了""提了 MR"；MR 还在评审；Bot 说"部署中" |
| 任何类型 | 提出人或负责人明确取消、改由别人负责，或被后续决定替代 | 我自己说"这个先不做了"但提出人没回应；同名但不是同一件事 |
| 验收（衍生） | 管家段回流：工作群进展现状为已完成（我在群里确认验收通过），或我在表里把它改成已完成 | Bot 自称完成；我只回了"我看下" |
| 卡点（衍生） | 管家段回流：巡检表的需人工关注已取消（`unblock` 时关闭） | 只在待办表里改状态（会关掉这条待办，但巡检仍不推进，见第 8.2 节） |
| 决策（衍生） | 管家段回流：事项标识从「待决策」行消失，并且进展里写明了选了什么，或 Bot 已按此执行 | 标识消失但进展里没有结论（可能是 worker 漏写），不关 |

| 消息 | 结论 |
| --- | --- |
| 审批 Bot：「DB-8812 审批通过」；王璐：「收到，开始执行」 | 关，审批，结果通知加提出人确认 |
| 我回复王璐：「已审批」，之后没有别的消息 | 不关，只有我的回复，没有审批结果 |
| 我回复 Beta：「用唯一索引」；Beta：「好的，按唯一索引实现」 | 关，需求决策，我给了选择，对方确认 |
| 我回复李强：「用方案 B」；李强：「B 的话迁移怎么办？」 | 不关，对方还在追问 |
| 我：「MR !482 提了」；李强：「合了，线上验证没问题」 | 关，开发任务，合入并被提出人确认 |
| 我：「MR !482 提了」，之后没有别的消息 | 不关，只提了 MR，没合入也没人确认 |
| 张敏：「评审通过，文档定稿了」 | 关，技术方案，评审通过 |
| 张敏：「收到意见，我再改一版」 | 不关，还没定稿 |
| 李强：「幂等那个不用你弄了，陈晨来做」 | 关，任何类型，被别人接手 |

**新增规则五：判定去向。**

```mermaid
flowchart TD
    A[一条过了门槛的事] --> B{类型是技术方案 / 审批 / 需求决策，<br/>或涉及高危操作、需求不清?}
    B -->|是| H[我来判断]
    B -->|否，开发任务| C{源群是 Bot 群，<br/>且 Bot 在等继续这类确认?}
    C -->|是| P[原地推进]
    C -->|否| D{验收标准说得清，<br/>Bot 能力表里有可派活、可接这一类型的 Bot?}
    D -->|是| W[委派]
    D -->|否| H
```

拿不准一律判「我来判断」。高危操作的范围沿用现有执行方判定（删除数据、生产发布、权限和密钥、费用、对外发送、不可逆迁移）。判委派时，技能先执行 `butler bots list` 选 Bot，并按第 8.3 节格式写任务说明。`bots list` 报 `config_incomplete`（老表格还没补 Bot 能力表）时，本该委派的一律判「我来判断」。

**不重复委派**：源群如果是某个委派的工作群，它已经被拉黑，收件段读不到，事情由巡检处理。同一件事已有待提议或待确认的委派（同源群、标题意思相同）时，不再写新的委派。

**一轮的顺序**（技能 `butler-collect`，对应第 3.1 节图 1：本节第 1～7 步对应图中第 2、3、4～9、10、11、12～14、15 步）：

1. `lark-cli auth status`，用户身份不可用时停止、不写表。记下开始时间（毫秒），作为 `run_id`。
2. `butler scan`。`candidates` 为空时跳到第 6 步。
3. 每个候选群派一个分诊 worker（最多同时 3 个）。worker 执行 `butler messages <chat_id> --out /tmp/butler/<chat_id>.json`：不传 `--since-ms` 时从群组档案的水位线开始读，新群回看 `lookback_days` 天；消息写文件，stdout 只给 `count`、`last_create_time`、`has_more`、`out`。再执行 `butler todo list --open --chat-id <chat_id>`，按上面的规则自动销账、追加同议题、分诊。worker 交回一段 JSON，不交回消息原文：

   ```json
   {
     "chat_id": "oc_7d1e0b2f",
     "name": "支付中台研发群",
     "ok": true,
     "message_count": 23,
     "last_create_time": 1766109500000,
     "has_more": false,
     "todos": [],
     "glance": [{ "title": "赵磊问脚本放哪了", "chat_name": "支付中台研发群", "chat_link": "https://applink.feishu.cn/client/chat/open?openChatId=oc_7d1e0b2f" }],
     "dropped": 4,
     "auto_closed": 1,
     "error": null
   }
   ```

   `todos` 的元素是第 7.3 节 `todo add` 请求里的一项。`messages` 报 `chat_ignored` 或 worker 出错时 `ok` 为 false。
4. 全部 worker 交回后，把各群的 `todos` 合成一个数组，调用一次 `butler todo add`。整批失败时不做第 5 步，下一轮重读（按 todo_id 去重，不会重复写入）。
5. 对 `ok` 为 true 且 `last_create_time` 非空的群，执行 `butler commit <chat_id> --watermark-ms <last_create_time>`；失败的群不推进，下一轮重读。`has_more` 为 true 的群下一轮接着读。水位线放在 `todo add` 之后，保证待办写进表之前不会跳过这批消息。
6. 原地推进（`candidates` 为空时也做，上一轮被拦下的在这里重试）：`butler todo list --pushable`；按群分组，每个群执行 `butler members <chat_id>`，它以用户身份（`lark-cli im +chat-members-list --as user`）读成员，以机器人身份（`lark-cli whoami --as bot` 和 `/open-apis/bot/v3/info`）查本机应用的机器人，返回 `is_bot_group`、`self_bot_in_group`、`bots`；两者都为 true 的群只推最早的一条，`butler push --chat <chat_id> --todo-id <todo_id> --bot <app_id> --text <正文> --send`，以本机应用的机器人身份发出。`push` 返回 `skipped`（`quiet_hours`、`too_soon`、`awaiting_reply`、`daily_limit`）是正常拦截，下一轮重试。
7. `butler log` 写运行日志，带上 `scanned`、`hits`、`messages`、`todos`、`errors` 和本轮的丢弃数、原地推进数、自动关闭数、顺手看看（各 worker 交回的 `dropped`、`auto_closed`、`glance` 合计）。

### 8.2 管家段：一轮

技能 `butler-run`。botmux 定时向助理和我的单聊发「执行管家巡检」来触发，建议工作日每小时一次。它取代原来的「执行工作群巡检」定时。

1. **巡检**：按 patrol 技能跑一轮（begin → 每群一个 worker → update），跳过 patrol 的汇总。非委派登记的群照常巡检，结果留给第 6 步。
2. **回流**：执行 `butler delegate list --state 进行中,待验收` 和 `muxboard patrol show --progress`，按工作群ID 对上巡检表的行，逐条判定：

   | 条件 | 动作 |
   | --- | --- |
   | 进展现状为 `已完成` | `delegate set <code> --state 已完成` |
   | 有一条衍生类型为验收、状态为已完成的待办（我在表里改的） | `delegate set <code> --state 已完成` |
   | 委派进行中，进展里 Bot 报告已交付（如贴了 MR 链接），现状不是已完成 | 先 `followup <code> --kind 验收 --key 交付-<n> --detail <交付物链接>`，再 `set --state 待验收`。`n` = 状态为误报（已作废）的验收待办数 + 1，打回返工后再交付会生成新的验收待办 |
   | 委派待验收，进展说明被打回返工 | `set --state 进行中`（待处理的验收待办改为误报） |
   | `attention` 为真 | `followup --kind 卡点 --key 卡点-<n> --detail <【需人工关注】后的原因>`，`n` = 这个委派已有的卡点待办数 + 1。原待办「卡点中」已勾选时命令跳过，所以一次卡住只生成一条，不管这条待办后来被改成什么状态 |
   | `attention` 为假 | `delegate unblock <code>`：清掉「卡点中」，待处理的卡点待办自动改为已完成，关闭方式为委派回流 |
   | 「待决策：」行有带 `（#标识）` 的事项 | 每项 `followup --kind 决策 --key <标识>` |

   判定的依据：
   - 卡点按"一次卡住"计：巡检表的需人工关注只能由我在巡检表里取消（`muxboard patrol update` 不接受取消勾选），所以从勾上到取消算一次卡住。管家用原待办的「卡点中」记住这一次已经生成过卡点待办：勾选期间每轮都跳过；看到取消勾选后执行 `unblock`；再次勾上才生成第 n+1 条。不按原因文字去重，因为 worker 每轮重写进展时可能改措辞。处理卡点要在巡检表里取消勾选；只在待办表里把卡点待办改成已完成，巡检不会恢复推进，也不会生成新的卡点待办。助理被移出群（patrol `begin` 报 `not_member` 并自动勾选）、推进无回应（worker 发 `no_response` 时会勾选），都走卡点这一行。
   - 只有 `decision` 类提醒会生成决策待办；`ask_goal` 不会出现，因为工作群的目标建群时就写好了。
   - 决策待办的事项标识不再出现在「待决策：」行，并且进展里写明了选了什么（或 Bot 已按此执行）时，把这条决策待办 `butler todo close <code> --by 委派回流 --evidence <进展里写结论的句子>`；标识消失但进展里没有结论时不关，按第 8.1 节「关闭标准」。
   - 全部读表判定，`followup` 按 todo_id 去重，所以哪一步出错都可以整轮重跑。

   "我验收通过"的方式是在工作群里说一句，巡检据此判定已完成（patrol 的规则：已完成要有人确认，不能只听 Bot 说）；也可以直接在表里把验收待办改成已完成。
3. **过期**：`butler delegate expire`。
4. **补做和执行委派**：
   - 委派进行中，但巡检表里没有它的工作群、或工作群没有目标：补做第 8.3 节的 C～E 三步。
   - 其余进行中的委派，都重跑一次 `muxboard patrol kickoff`，补上还没成功发出的派活消息（上一轮被免打扰挡下、或 `kickoff` 出错）。判定依据是工作群聊天记录里有没有 `【管家派活】` 消息，由 `kickoff` 自己检查（第 7.9 节）：已有就返回 `already_kicked_off`、不重发，所以不用另外记状态；推进历史统计派活消息用的也是同一个标记（第 7.11 节）。进行中的委派最多 `delegate_max_active` 个（默认 5），每轮多读几次群消息，开销可忽略。
   - `butler delegate list --state 已确认`：逐条按第 8.3 节执行。
5. **列拟委派和其他汇总内容**：`butler delegate list --state 待提议`、`butler todo list --unnotified`、`butler todo list --closed-unnotified`、`butler todo list --stale`、`butler log glance list`。都只读，不改状态。
6. **汇总**：拼一条消息，用 `muxboard patrol report --text` 发到单聊。发送成功后才执行 `butler delegate propose <code>...`、`butler todo notified <todo_id>...`（同时勾选「要你判断」的已告知、「已自动关闭」的关闭已告知、「可能已处理」的已提示可能已处理，由 `notified` 的 `--kind` 区分）和 `butler log glance notified <run_id>...`。报错且 `error.code` 为 `dnd_deferred` 时这些都不执行，下一轮重来，避免状态已改成「待确认」而我其实没收到提议。

汇总示例：

```
管家汇总 12-19 10:00
要你判断（3）：
- [技术方案] 评审消息平台选型文档（架构组）
- [审批] DDL 工单：t_refund 加唯一索引（支付中台研发群）
- [决策] 幂等实现-唯一索引还是Redis锁（[管家] 给退款回调补幂等校验并提 MR）
已自动关闭（错了回复「重开 编号」）：
- T8c41d2 审批 DDL 工单 DB-8812：审批 Bot「审批通过」，王璐「收到，开始执行」
可能已处理（7 天没动静，做完了回复「完成 编号」）：
- T5b9e07 给 order-service 加慢查询告警
拟委派（回复「确认 编号」「全部确认」「编号 不派」「编号 改拉 Bot名」）：
- D3a7f2c 给退款回调补幂等校验并提 MR → Beta
- D91b0e4 补齐 order-service 单测到 70% → Gamma
委派进展：
- [管家] 账单导出：卡住，等 DBA 开权限
- D5e0c17 被拦下：Beta 已有 2 个进行中的委派
巡检：
- 支付重构：@Beta 继续联调回调接口
顺手看看（不跟踪）：
- 赵磊问脚本放哪了（基础架构群）
表格：https://example.feishu.cn/base/BascnButler01
```

每一块为空时省略，全部为空时不发。「巡检」一块是非委派群的巡检结果，格式沿用 patrol 汇总。

### 8.3 执行一条委派

```mermaid
flowchart TD
    A[butler delegate claim] -->|allowed=false| Z[保持已确认，汇总里写原因]
    A -->|allowed=true，状态=建群中| B[botmux create-group<br/>--bot 助理 --bot Beta --name 群名]
    B -->|stdout 为空| Y[没建成：汇总写报错；<br/>1 小时后 expire 退回已确认]
    B -->|拿到 chat_id| F[butler delegate start code --chat chat_id<br/>先落表，防止重建群]
    F --> C[muxboard patrol add chat_id --title 标题]
    C --> D[muxboard patrol update chat_id --goal 目标 --title 标题]
    D --> E[muxboard patrol kickoff chat_id --bot 主 Bot --text 任务说明]
```

- 助理必须是 `create-group` 的第一个 `--bot`（沿用 new-group 技能的约定）。我由 botmux 自动拉进群并设为群主。stderr 里有某个 Bot 没进群之类的告警时照常继续，汇总里提醒我在群里 `/invite` 补。
- **拿到 chat_id 后第一件事是 `start`**，把工作群落表，然后才登记、写目标、派活。如果 `start` 放在最后，中间任何一步失败，委派仍处在占位状态、表里没有工作群，退回已确认后会再建一个群。后三步都可以重跑：`add` 已登记时返回现有行，`update --goal` 报 `goal_already_set` 视为成功，`kickoff` 已发过时返回 `already_kicked_off`。
- **目标直接写进巡检表**：patrol worker 只认"由人提出或由人确认"的目标，助理发的派活消息不算；不写的话，巡检 3 天后会来问我目标。
- 拉了多个 Bot 时，只 @ 委派Bot 里的第一个作为主负责，其他 Bot 的分工写在任务说明正文里。
- `create-group` 已经建成，但 `start` 之前会话中断：表里没有工作群，1 小时后 `expire` 退回已确认，下一轮会再建一个群。这是唯一可能重复建群的情况，见第 12 节。

任务说明格式（`delegate_brief`，收件段生成，确认时可以改）：

```
目标：退款回调按 refund_id 做幂等，重复回调不重复入账
验收：单测覆盖重复回调；提 MR 并贴链接
背景：李强在支付中台研发群反馈重复入账
约束：不要直接合入 master
```

### 8.4 单聊确认

技能 `butler-confirm`。助理会话收到我的单聊消息时，消息里含委派编号（`D` + 6 位十六进制）、待办编号（`T` + 6 位十六进制）或「全部确认」，才由这个技能处理。

| 我说 | 执行 |
| --- | --- |
| `确认 D3a7f2c` / `D3a7f2c 可以` | `butler delegate confirm D3a7f2c`，再立即按第 8.3 节执行 |
| `全部确认` | `butler delegate list --state 待确认`，对全部执行 confirm，再逐条执行 |
| `D3a7f2c 不派` / `D3a7f2c 我自己来` | `butler delegate reject D3a7f2c` |
| `D3a7f2c 改拉 Gamma` | `butler delegate confirm D3a7f2c --bots Gamma`，再执行 |
| `D3a7f2c 验收标准加一条：压测 QPS 不降` | `butler delegate confirm D3a7f2c --brief <改后的全文>`，再执行 |
| `重开 T8c41d2` | `butler todo reopen T8c41d2` |
| `完成 T5b9e07` / `T5b9e07 做完了` | `butler todo close T5b9e07 --by 手动 --evidence "单聊确认完成"` |

编号找不到、或状态不允许时，把当前状态告诉我，不猜。结果（群链接或拦截原因）用 `botmux send` 回复我一句。

和定时的 `butler-run` 同时执行同一条委派时，靠 `claim` 的状态检查和二次确认分先后：后到的一方拿到 `invalid_state`，跳过这一条。

## 9. 分情况处理

| 情况 | 触发 | 处理 | 结果 |
| --- | --- | --- | --- |
| 我没回应拟委派 | 提议超过 7 天 | `delegate expire` | 去向改为我来判断，下次汇总出现在「要你判断」 |
| 上限拦截 | `claim` 返回 `allowed:false` | 保持已确认 | 下一轮重试，汇总写原因 |
| 建群失败 | `create-group` stdout 为空 | 不调 `start` | 1 小时后退回已确认、下一轮重试；汇总写 stderr 报错 |
| 部分 Bot 没进群 | `create-group` stderr 有告警 | 照常继续 | 汇总提醒我在群里 `/invite` 补 |
| 派活没发出 | `kickoff` 报 `dnd_deferred` 或出错 | 本轮不重试 | 下一轮第 4 步对进行中的委派重跑 `kickoff`：群里还没有 `【管家派活】` 消息就补发，已有就返回 `already_kicked_off` |
| Bot 被取消可派活 | 已确认，`claim` 拦下为 `bot_unavailable` | 保持已确认 | 汇总请我改拉别的 Bot（`D3a7f2c 改拉 Gamma`） |
| 收件段写的委派 Bot 不可用 | `todo add` 发现 Bot 不在能力表 | 这一条降级为我来判断 | 其他条照常写入 |
| 工作群被解散或助理被移出 | patrol `begin` 报 `not_member` 并勾选需人工关注 | 回流按卡点处理 | 生成卡点待办，由我决定关闭还是重建 |
| 衍生待办重复 | 同一事项再次回流 | `followup` 按 todo_id 去重；卡点按「卡点中」去重 | 不重复 |
| 我只在待办表里把卡点待办改成已完成 | 巡检表仍勾选需人工关注 | 「卡点中」仍勾选，不再生成新的卡点待办 | 巡检仍不推进这个群；要恢复推进，需在巡检表取消勾选需人工关注 |
| 我在巡检表取消勾选需人工关注 | 回流读到 `attention` 为假 | `delegate unblock` | 待处理的卡点待办自动改为已完成（关闭方式为委派回流）；之后再卡住会生成新的一条 |
| 本轮没派 worker 的群 | 没有新消息，patrol 跳过 | 回流照样读巡检表 | 不漏判 |
| 我在表里把验收待办改成已完成 | 回流读到 | `set --state 已完成` | 原待办和委派一起关闭 |
| 委派做完我还没验收 | 待验收 | 验收待办留在「要你判断」，只告知一次 | 不另外催 |
| 单聊确认和定时同时执行 | 两边都调 `claim` | 二次确认：写完占位值再读，不是自己的值就报 `invalid_state` | 只建一个群；两边读写严格交错时仍可能都成功，建出两个群（见第 12 节） |
| 两段定时重叠 | — | 按第 6.5 节，写的列基本不重叠 | 不冲突 |
| 老数据 | 改名前写入、去向为空的待办 | `todo list --pushable` 仍作为原地推进候选；`todo list --unnotified` 不列出 | 行为不变 |
| 老表格没补列 | 升级后还没重新 `init` | `todo add` 跳过缺的列并返回 `missing_fields`；`bots list` 报 `config_incomplete` 时分诊不判委派；`delegate` 报 `config_incomplete` | 收件段照常写待办；`butler-run` 提示我执行 `butler init` |
| 只有我的回复，没有结果 | 例如我回了"已审批""改好了"，对方没确认 | 不关 | 待办留着；对方后续确认时再关；超过 7 天没动静时列为可能已处理 |
| 我回复后对方追问或有分歧 | 例如"B 的话迁移怎么办？" | 不关 | 待办留着，追问用 `todo append` 追加 |
| 自动关错了 | 我回复「重开 T8c41d2」 | `todo reopen`，勾选禁止自动关闭 | 回到待处理，之后只能手动或回流关闭 |
| 证据不在飞书里 | 例如代码已提交，群里没说 | 超过 `stale_days` 天没相关消息，汇总列为可能已处理，只提示一次 | 我回复「完成 编号」关闭；不回复就保持待处理 |
| 可能已处理之后又有相关消息 | `todo append` | 清掉「已提示可能已处理」，更新最近动态时间 | 重新计时，之后还会再提示 |
| 同议题又来消息 | 分诊判为同一议题 | `todo append` 追加证据 | 不新建待办 |
| 已关闭的事又有新进展 | `append` 报 `invalid_state` | worker 按新事项分诊 | 够门槛就新建一条，否则丢弃 |
| 顺手看看超过 5 条 | `log glance list` 截断 | 只列前 5 条，写「另有 N 条」 | 不补发 |
| 管家段报 `assistant_mismatch` | 不在助理 Bot 的会话里 | 本轮结束 | `botmux send` 提示到助理会话执行 |

## 10. 改名迁移

| 项 | 改前 | 改后 | 迁移方式 |
| --- | --- | --- | --- |
| 插件目录 | `plugins/feishu-inbox` | `plugins/butler` | `git mv` |
| 插件名 | `feishu-inbox` | `butler` | `plugin.json`、`package.json` 的 `name`；版本升到 0.2.0 |
| 命令 | `feishu-inbox` | `butler` | 新增 `bin/butler`；保留 `bin/feishu-inbox` 一个版本，转调 `butler` 并在 stderr 提示改名，避免本机 cron 突然失效 |
| 配置 | `~/.config/feishu-inbox/config.json` | `~/.config/butler/config.json` | 首次运行自动复制（第 7.12 节） |
| 环境变量 | `FEISHU_INBOX_CONFIG`、`FEISHU_INBOX_BASE`、`FEISHU_INBOX_LARK_BIN` | `BUTLER_CONFIG`、`BUTLER_BASE`、`BUTLER_LARK_BIN` | 新变量优先，旧变量兜底 |
| 管家表格 | 「群消息助理」 | 已有的不改名；新建的叫「数字人管家」 | `init` 沿用本地配置里的表格；按名称查找时先找「数字人管家」，再找「群消息助理」。已有表格重新执行 `butler init`，补建新列和 Bot 能力表 |
| 技能 | `feishu-chat-scan`、`feishu-chat-digest`、`feishu-todo-extract`、`feishu-inbox-run`、`feishu-inbox-setup` | `butler-collect`、`butler-triage`、`butler-run`、`butler-confirm`、`butler-setup` | 旧技能删除 |
| marketplace.json | `feishu-inbox` 一项 | `name: butler`，`source: ./plugins/butler`，描述「数字人管家：从群消息里分诊出要我判断的事，把 Bot 能做的事建群委派并跟进」 | 手改 |
| 根 README | 「飞书群消息助理（feishu-inbox 插件）」一节 | 改为「数字人管家（butler 插件）」：安装、两段定时、依赖 botmux-extend、助理协作者授权；「工作群巡检」一节补一句"装了管家时由管家段触发巡检" | 手改 |
| 已安装用户 | — | — | `/plugin uninstall feishu-inbox@cc-plugins`，`/plugin install butler@cc-plugins`；本机 cron 改为 `claude -p "/butler-collect"`；botmux 定时消息改为「执行管家巡检」 |

升级顺序：装新插件 → 执行一次 `butler init`（复制配置、补列、建 Bot 能力表）→ 在 Bot 能力表里登记 Bot → 把助理 Bot 应用加为管家表格的可编辑协作者 → 在助理 Bot 会话里执行 `BUTLER_AS=bot butler init` 验证能读写 → 改两个定时。`butler-setup` 技能按这个顺序引导。

## 11. 性能设计

没有性能风险：

- 收件段每轮最多 30 个群、每群最多 500 条消息，沿用现有上限。
- 管家段每小时一轮，每轮读一次待办表（个人待办，预计几千行以内，分页读）、Bot 能力表（几十行）、巡检表（几十行）。
- 每天建群不超过 3 个。

## 12. 影响范围与风险

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| 分诊把要我判断的事误判为委派 | Bot 去做了需要我拍板的事 | 第一版全部先提议后确认；派活消息固定带"方案取舍或高危操作先等人确认" |
| 丢弃规则、重要性门槛过严，漏掉真需要我处理的事 | 事情没人管 | 有明确截止日期的一律入表；直接 @ 我的小问题仍在顺手看看里出现；运行日志记丢弃数，试运行期抽查 |
| 不设每日上限，待办仍然偏多 | 噪声大 | 试运行期看每天新增数和丢弃数，再决定加上限还是收紧门槛（第 15 节第 9 项） |
| 自动销账误关 | 没做完的事被关掉 | 只认结果、不认回复，按类型的关闭标准判定，且要能指到具体消息；每条在汇总「已自动关闭」里列一次，可一句话重开；重开后禁止再自动关闭 |
| 工作群过多 | 群泛滥 | `claim` 的三个上限写在命令里；同一件事不重复委派 |
| 建群后、`start` 前会话中断 | 1 小时后可能重复建一个群 | 拿到 chat_id 立即 `start`，把窗口压到一条命令；出现时我手动解散多余的群 |
| 两个会话同时 `claim` 且读写严格交错 | 同一件事建出两个群 | 二次确认把窗口压到一次读写之内；`start` 发现委派已有工作群时报 `invalid_state` 并把多出的 chat_id 写进汇总，由我解散多余的群 |
| 改名打断本机 cron | 收件段停跑 | 保留 `feishu-inbox` 转调一个版本 |
| patrol 改动影响单独使用巡检的用户 | 推进次数统计、进展格式变化 | 只多认一种标记；「待决策」行多一个标识，不影响阅读；没有 `【管家派活】` 消息的群行为不变 |

## 13. 验证方式

- **单元测试**：
  - `plugins/butler/test/`：委派状态机（含建群中退回、打回）、`claim` 各拦截原因、`followup` 去重（同一事项重跑 todo_id 不变）、`from_bot` 判定、`todo add` 降级、`commit` 自动建行、`ignore` 不写群描述且处理同一 chat_id 的多行、配置迁移和 `BUTLER_AS=bot`、`claim` 二次确认（读回的占位值不是自己写的时报 `invalid_state`）、`createTable` 的 `skipMissing`（缺列时 `todo add` 和 `log` 返回 `missing_fields`）、卡点待办不重复生成（勾选期间多轮只生成一条，`unblock` 后再勾选生成第二条）、`importance` 为 0 时报错、`todo close` 各规则（禁止自动关闭、缺 message_id、已完成不重复写）、`reopen` 勾选禁止自动关闭、`append` 去重和清掉「已提示可能已处理」、`todo list --stale` 的天数判断、`log glance list` 去重排序截断、待办编号前缀查找。
  - `plugins/butler/skills/butler-triage/` 的分诊样例集（喂固定的消息和待办，检查 worker 的判定）：第 8.1 节「关闭标准」表里每类的正例和反例各至少一条，重点覆盖只有我的回复、对方追问、只提了 MR 不关；有明确截止日期但其他三条都不占时照样入表。
  - `plugins/botmux-extend/test/`：`kickoff`、派活消息计入推进历史、`show --progress`。
- **端到端**：在测试群里让另一个账号 @ 我提一个开发任务 → 收件段写出委派 → 管家段汇总里出现拟委派 → 单聊确认 → 检查新群、派活消息、巡检表目标、待办表工作群 → 让 Bot 回复"已提 MR" → 下一轮出现验收待办 → 我在群里确认 → 下一轮原待办变为已完成。全程用测试群和测试 Bot，不碰真实业务群。另走一遍销账：测试账号 @ 我提一个审批 → 入表 → 我回复「已审批」→ 下一轮不关 → 测试账号回复「收到，已通过」→ 下一轮自动关闭、汇总列在「已自动关闭」→ 单聊「重开」→ 回到待处理。
- **测不了的**：分诊和自动销账的准确率只能靠试运行。2 周试运行里每天抽查丢弃、合并、自动关闭和委派的判定，调整 `butler-triage` 的规则和例子后，再考虑放开自动委派。

## 14. 实施步骤

1. 实测第 15 节第 1～4 项，结论写回本文档。
2. 改名迁移（第 10 节），跑通原有测试。
3. 删除 profile、digest 及对应技能；`commit` 自动建行，`ignore` 不写群描述。
4. 表模板加列和 Bot 能力表，按命令分的配置校验，`todo add` 支持分诊字段和重要性，`messages` 加 `from_bot`。
5. 实现自动销账和合并：`todo list --open/--stale/--closed-unnotified`、`todo close/reopen/append`、`log` 新列和 `log glance`，补单元测试；写 `butler-triage`、`butler-collect`。
6. 实现 `bots`、`delegate`、`todo list --unnotified`、`todo notified`、`BUTLER_AS`，补单元测试。
7. botmux-extend：`patrol kickoff`、`show --progress`、推进历史、worker.md 和 patrol 技能改动，补单元测试。
8. 写 `butler-run`、`butler-confirm`、`butler-setup`，跑端到端。
9. 改 marketplace.json 和 README，试运行 2 周。

## 15. 待确认项

| # | 问题 | 影响 | 怎么验证 |
| --- | --- | --- | --- |
| 1 | botmux 托管的 lark-cli 能否同时以用户身份调用 | 能的话可合并为单会话（方案 A），提议不再晚一个间隔 | 在助理 Bot 会话里执行 `lark-cli auth status` 和 `lark-cli im chats list --as user` |
| 2 | 原始消息的 `sender.sender_type` 对 Bot 是否稳定为 `app` | `from_bot` 判定依赖它 | 在有 Bot 的群里用 `lark-cli im` 拉几条 Bot 消息，看原始字段 |
| 3 | 助理 Bot 加为协作者后，能否以 Bot 身份读写用户建的管家表格、读取字段定义 | 管家段写表依赖它 | 加协作者后执行 `BUTLER_AS=bot butler init` 和 `BUTLER_AS=bot butler todo list --unnotified` |
| 4 | `botmux create-group` 建完群后，能否立即 `kickoff` @ 到 Bot | 派活依赖它 | 新建测试群，走一遍第 8.3 节 |
| 5 | 「答复协作」类要不要记 | 已定：不记。直接 @ 我的小问题只进汇总「顺手看看」 | — |
| 6 | 委派完成后，工作群要不要归档或移出巡检 | 不处理的话巡检表越来越长 | 第一版不处理：已完成的群 7 天没消息后 patrol 本来就不再选；请用户决定是否需要归档 |
| 7 | 保留 `feishu-inbox` 转调命令一个版本 | 不保留的话，改名当天本机 cron 失效 | 请用户决定，默认保留 |
| 8 | 原始消息里回复关系是否完整 | 自动销账和同议题合并依赖它。代码里 `normalizeMessage` 已把 `parent_id`、`thread_id` 映射成 `reply_to`、`thread_id`，未验证的是飞书对引用回复、话题回复是否都给出这两个字段 | 在测试群分别引用回复和话题回复一条旧消息，用 `butler messages` 看压缩后的字段 |
| 9 | 噪声控制是否够用 | 第一版不设每天新增上限；门槛过严漏事，过松仍然吵 | 试运行 2 周，看每天新增数、丢弃数和顺手看看的内容。噪声还多时，再用这些数据决定加每日上限、收紧门槛，还是别的办法 |
| 10 | 四类之外、但有明确截止日期的小事（如"周五前回我脚本放哪"）要不要记 | 现在的设计：截止日期只在四类之内起作用，这类事直接 @ 我时进顺手看看，不入表 | 请用户决定 |
