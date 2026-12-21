# 数字人管家技术设计

## 1. 结论与推荐

执行层直接用 botmux 自带的**管家（steward）和决策看板**，我们只补它缺的**发现和分诊**。feishu-inbox 改名为 butler，以技能和命令的形式装到管家 Bot 上。

分工按"老板和 CEO"来理解：管家负责发现事情、分派、推进、汇报；我只负责拍板和验收。

1. **发现**：管家群里我建的一条静默定时任务，用我的飞书授权扫出有新消息的群。每个群的新消息交给一个上下文干净的子代理做初筛，结果写进管家表格的「候选表」。
2. **分诊**：管家会话（全局只有这一个）读候选表，对照看板上已有的事项和我的待办，逐条决定：丢弃、并入已有事项、关闭我的待办、记成我的待办，或者交给 Bot 去办。交给 Bot 时按"就地处理 → 并入已有群 → 在项目群开话题 → 新建群"的顺序选最省的一步，建群放到最后。
3. **执行和跟进**：都用 botmux 管家现成的能力。
   - 用自己的 Bot 身份到群里推进（`botmux send`）。
   - 用看板记台账。
   - 要我拍板的写成「待拍板」，botmux 推送飞书卡片。
   - 管家的定时巡检统一收口和推进各工作群。
   - Bot 在工作群里 @ 管家时，由管家在那个群的会话就地答复。
   - 跨群的事、超出授权的事写回看板，由管家会话处理。
4. **分级授权**：每个动作按风险分三级：
   - 直接办；
   - 默认同意：先告知，到点没人反对就执行；
   - 必须批准：看板「待拍板」。

   规则追加到管家的提示词里；建群上限这类硬限制写在我们的命令里。

改动范围：

| 位置 | 做什么 |
| --- | --- |
| `plugins/feishu-inbox` → `plugins/butler` | 改名。<br>保留：扫群、读消息、我的待办（含自动销账）。<br>新增：候选表、Bot 能力表、项目群表、建群前检查。<br>删除：群画像、群摘要、`push` |
| `plugins/botmux-extend` | 不改。butler 不再依赖它的 patrol 和 new-group（第 5.5 节） |
| botmux | 不改代码，只改配置：开管家、追加推进标准、开「自动发现可以关的项」、给管家 Bot 应用授权我的用户身份 |
| `.claude-plugin/marketplace.json`、`README.md` | 改插件名和说明 |

## 2. 背景与要解决的问题

现在的 feishu-inbox 是这样工作的：

- 本机 cron 定时跑 `claude -p "/feishu-inbox-run"`，以我的身份扫群、读消息、抽待办，写进「群消息助理」多维表格。
- 顺带给每个群生成群画像（群描述、定位、议题、活跃度）和群摘要。
- `push` 用本机 lark-cli 应用的机器人，到 Bot 群里催 Bot 干活。

用下来有三个问题：

1. **记得太多**：Bot 顺手派的活、只是让我"看一下"的小事，都会被记成待办。
2. **处理完还要手动改状态**：事情已经办完了，待办还挂着。
3. **只记不办**：Bot 能做的事，最后还是落到我头上。`push` 的机器人和 botmux 里干活的 Bot 不是一套，催完了收不到回复，也没有台账。

按第一性原理拆：

- **输入**：
  - 我所在的群里的新消息，只有我的用户身份读得全；
  - 看板上已有的事项；
  - 我的待办。
- **输出**：
  - 一张只放"要我亲自做的事"的待办表；
  - 看板上一批由管家推进的事项；
  - 要我拍板的卡片；
  - 每轮的增量汇总。
- **硬约束**：均来自 botmux 源码，路径相对 deepcoldy/botmux 仓库根目录。
  1. 会话按「Bot × 群/话题/私聊」划分。同一个 Bot 在不同群里是不同的会话，上下文不通（`docs-site/docs/zh/session-model.md`）。
  2. Bot 自己发的消息只认 `/close`，其余一律忽略（`src/im/lark/event-dispatcher.ts` 的 `isSelfMessage` 分支）。所以管家不能靠发飞书消息唤醒自己在别的群里的会话，几个会话之间只能通过看板交接。
  3. 群里默认只有 @ 本 Bot 的消息才进会话（`docs-site/docs/zh/mention-mode.md`），Bot 也只能收到自己所在群的消息。管家看不到它不在的群，所以发现要用我的身份读。
  4. 只有开了管家的 Bot 能写看板，它在任何群里的会话都能写；其他 Bot 写会报 `not_steward`。对外 HTTP 只开放读和拍板（`src/core/decision-board/service.ts`、`src/core/dashboard-ipc-server.ts`）。
  5. 新建、删除定时任务都要求本轮有真人发送者；定时任务自己的回合只能 `schedule pause self` / `remove self`（`docs-site/docs/zh/schedule.md`「谁能管理任务」）。
  6. 有创建人的定时任务，回合里 `lark-cli --as user` 用创建人自己的授权，拿不到就拒绝（`docs/lark-tool-identity.md`）。
- **现状里可以改的**：
  - 本机 cron 驱动；
  - 每轮由一个会话读完所有群；
  - 群画像和群摘要；
  - 用本机机器人推进。

## 3. 总体方案

一轮的主线如下：

1. 定时任务唤醒管家。
2. 扫出有新消息的群。
3. 子代理逐群初筛，写候选表。
4. 管家逐条分诊。
5. 按授权级别执行，或交给我。
6. 回写看板和待办。
7. 只报增量。

### 3.1 系统架构

```mermaid
flowchart TB
  subgraph FS["飞书"]
    G["我所在的群（大多没有管家）"]
    W["工作群 / 项目群话题（有管家）"]
    SG["管家群（只有我和管家）"]
    BOTS["干活的 Bot"]
  end

  subgraph BM["botmux（管家 Bot）"]
    SS["管家会话：管家群里，全局唯一，负责发现、分诊、巡检"]
    SUB["初筛子代理 × N：每个群一个干净上下文"]
    WS["工作群会话：被 @ 时就地答复"]
    BOARD["决策看板：sqlite，以 key 去重"]
    SCHED["定时任务：发现、巡检（我建的）"]
  end

  subgraph BT["butler 插件：命令和技能，装在管家 Bot 上"]
    CLI["butler 命令行"]
  end

  subgraph BASE["管家表格（我的多维表格）"]
    T1["候选表"]
    T2["我的待办"]
    T3["群组档案"]
    T4["Bot 能力表 / 项目群表 / 运行日志"]
  end

  SCHED -->|"静默触发"| SS
  SS -->|"派任务"| SUB
  SUB --> CLI
  SS --> CLI
  CLI -->|"lark-cli --as user 读新消息"| G
  CLI <-->|"lark-cli --as user 读写"| BASE
  SS <-->|"botmux board"| BOARD
  SS -->|"botmux send / butler group create"| W
  SS -->|"汇总；botmux 推拍板卡片"| SG
  BOTS -->|"@管家"| WS
  WS <-->|"botmux board"| BOARD
  WS -->|"就地答复"| W
  W --- BOTS
```

### 3.2 数据流

一条消息从出现到关闭的路径：

```mermaid
flowchart TD
  M["群里的新消息"] --> S["初筛子代理：抽候选事项，摘出已有待办的结果证据"]
  S --> C["候选表：状态=待分诊"]
  C --> T{"管家分诊"}
  T -->|"不够格、Bot 顺手派单、广播"| D["丢弃，计数"]
  T -->|"看板或我的待办里已有"| A["并入：补证据或更新进展"]
  T -->|"结果证据满足关闭标准"| X["自动关闭我的待办"]
  T -->|"要我亲自做"| U["我的待办，汇总里提醒"]
  T -->|"Bot 能做"| L{"授权级别"}
  L -->|"直接办"| E["执行：就地 → 已有群 → 开话题 → 建群"]
  L -->|"默认同意"| N["看板写进行中，告诉我几点执行"]
  N -->|"到点没反对"| E
  N -->|"我说停"| STOP["看板 closed，不执行"]
  L -->|"必须批准"| DEC["看板待拍板，推送卡片"]
  DEC -->|"我拍板"| E
  E --> B["看板事项：进行中"]
  B --> P["管家巡检推进；Bot @管家时工作群会话就地答复"]
  P -->|"Bot 交付"| ACC["看板待验收"]
  P -->|"卡住、超出授权、跨群"| DEC
  ACC -->|"我验收，管家改 done"| DONE["完成"]
```

### 3.3 整体时序

三张图衔接起来是一轮：

- **图 1**：管家会话发现和分诊。
- **图 2**：把一件事交给 Bot，并由巡检推进。
- **图 3**：我拍板、验收或叫停。

**图 1：发现和分诊**

```mermaid
sequenceDiagram
  autonumber
  participant SC as botmux 定时任务
  participant SS as 管家会话
  participant SUB as 初筛子代理
  participant CLI as butler 命令行
  participant FS as 飞书（我的身份）
  participant BASE as 管家表格
  participant BD as 决策看板
  participant SG as 管家群

  SC->>SS: 【管家 · 发现】按 butler-discover 技能执行（静默）
  SS->>CLI: butler scan
  CLI->>FS: 列群、每群探测最新 1 条消息
  CLI-->>SS: candidates（有新消息的群）
  SS->>BD: botmux board list --view all --json
  alt 没有新消息的群
    SS->>SS: 跳到第 15 步，只分诊以前留下的待分诊
  else 有
    loop 每个群派一个子代理，最多同时 3 个
      SS->>SUB: 派任务：chat_id、managed（源群是否关联了未结束的看板项）
      SUB->>CLI: butler todo list --open --chat-id oc_7d1e0b2f
      SUB->>CLI: butler messages oc_7d1e0b2f --out /tmp/butler/oc_7d1e0b2f.json
      CLI->>FS: 读水位线之后的消息
      SUB->>CLI: butler candidate add --json @/tmp/butler/oc_7d1e0b2f.cand.json
      CLI->>BASE: 写候选表（candidate_id 去重）
      SUB-->>SS: 交回格式见第 7.12 节
    end
    SS->>CLI: butler commit oc_7d1e0b2f --watermark-ms 1766282700000（只对 ok 的群）
  end
  SS->>CLI: butler candidate list --pending
  SS->>CLI: butler todo list --open
  loop 每条候选
    alt 丢弃
      SS->>CLI: butler candidate resolve c_9e41b07a2d55 --route 丢弃 --reason …
    else 并入已有事项
      SS->>BD: botmux board set 12 --progress … --note "并入 c_9e41b07a2d55"
      SS->>CLI: butler candidate resolve c_9e41b07a2d55 --route 并入 --board 12
    else 结果证据满足关闭标准
      SS->>CLI: butler todo close T3a9f0c --by 自动 --message-id om_x100b5a02,om_x100b5a9c
      SS->>CLI: butler candidate resolve c_4d02a8e13f70 --route 关闭待办 --todo T3a9f0c
    else 要我亲自做
      SS->>CLI: butler todo add --from-candidate c_9e41b07a2d55
      SS->>CLI: butler candidate resolve c_9e41b07a2d55 --route 我的待办 --todo T3a9f0c
    else 交给 Bot
      SS->>SS: 按授权级别走图 2
    end
  end
  SS->>CLI: butler log --json @/tmp/butler/run.json
  opt 本轮有新增的我的待办、待拍板或默认同意
    SS->>SG: botmux send --attention=decision --mention ou_7c1e2a90 "本轮管家汇总（12-21 14:00）…"
  end
```

| 步骤 | 谁执行 | 工具或命令 | 读写 | 失败时 |
| --- | --- | --- | --- | --- |
| 1 | botmux | 管家群的静默定时任务 | — | botmux 按计划下次再触发 |
| 2～4 | 管家会话 | `butler scan` | 读群组档案的水位线和黑名单 | 授权不可用（`auth_required`）：结束本轮，在管家群提示我授权（第 9 节） |
| 5 | 管家会话 | `botmux board list` | 只读看板；按 chat 关联算出每个群的 managed | 看板读不到：managed 一律按 false 派发，本轮只读消息、写候选，不分诊；候选留在待分诊，下一轮按「同一件事」规则合并 |
| 6 | 管家会话 | — | — | — |
| 7～13 | 初筛子代理 | `todo list --open`、`messages`、`candidate add` | 写候选表 | 子代理出错：这个群不推进水位线，下一轮重读，候选按 candidate_id 去重 |
| 14 | 管家会话 | `butler commit` | 写群组档案 | 失败的群下一轮重读 |
| 15～16 | 管家会话 | `candidate list`、`todo list --open` | 只读 | 读不到：本轮不分诊 |
| 17～24 | 管家会话 | 第 8.2 节 | 看板、我的待办、候选表 | 单条失败：这条候选保持待分诊，下一轮重试 |
| 25～26 | 管家会话 | `butler log`、`botmux send` | 写运行日志 | 汇总发不出去：没记 `--receipt` 的项下一轮补报 |

**图 2：交给 Bot，由巡检推进**

```mermaid
sequenceDiagram
  autonumber
  participant SS as 管家会话
  participant CLI as butler 命令行
  participant BD as 决策看板
  participant W as 工作群
  participant BOT as Beta
  participant WS as 工作群会话（管家）

  SS->>BD: botmux board list --json（按 key 和仓库找已有事项）
  SS->>CLI: butler projects --repo acme/order-service
  alt 源群有管家且是 Bot 群：就地处理
    SS->>W: botmux send --chat-id oc_7d1e0b2f --mention ou_b3e0d412 "继续：补齐幂等单测，跑通 CI 算完"
    SS->>BD: botmux board add 补幂等单测 --key msg:om_x100b5a02 --link chat=oc_7d1e0b2f --repo acme/order-service --state active
  else 已有相关工作群：并入
    SS->>W: botmux send --chat-id oc_51ac9e07 --mention ou_b3e0d412 "补充：…"
    SS->>BD: botmux board set 12 --progress … --note "并入 c_9e41b07a2d55"
  else 有项目群：开话题
    SS->>W: botmux send --chat-id oc_8a2c64f1 --top-level --mention ou_b3e0d412 "新任务：…"
    SS->>BD: botmux board add 标题 --key msg:om_x100b5a02 --link thread=oc_8a2c64f1/omt_1a7c3e09 --repo acme/order-service --state active
  else 都没有：建群
    SS->>CLI: butler group create --key msg:om_x100b5a02 --name "[管家] 补幂等单测" --bot Beta --kickoff-bot ou_b3e0d412 --kickoff-prompt "…"
    CLI->>CLI: 查 groups.json、board show、board list
    alt 超限或 key 已有群
      CLI-->>SS: group_limit / wip_limit / already_has_group
      SS->>BD: 改走并入，或写 decide 问我
    else 通过
      CLI->>W: botmux create-group --bot 管家 --bot Beta … --json-status
      CLI-->>SS: chat_id=oc_51ac9e07（拉人或开工失败只记 warnings）
      SS->>BD: botmux board add 补幂等单测 --key msg:om_x100b5a02 --link chat=oc_51ac9e07 --state active
    end
  end
  loop 管家巡检（我建的定时任务）
    SS->>BD: botmux board list --view active --json
    SS->>CLI: butler messages oc_51ac9e07 --board 12 --out /tmp/butler/oc_51ac9e07.json（从 patrol.json 的读取位置往后读）
    alt Bot 干一半停了，或在等答案已知的问题
      SS->>W: botmux send --chat-id oc_51ac9e07 --mention ou_b3e0d412 "继续 / 答复：…"
    else Bot 交付
      SS->>BD: botmux board set 12 --state accept --progress …
    else 卡住或超出授权
      SS->>BD: botmux board set 12 --state decide --ask … --option … --recommend A
    else 没有变化
      SS->>SS: 不发消息
    end
    SS->>CLI: butler patrol mark 12 --ms 1766289600000
  end
  opt Bot 在工作群 @管家问问题
    BOT->>WS: 「@管家 用唯一索引还是 Redis 锁？」
    alt 答案在看板、本群历史或推进标准里
      WS->>W: 就地答复
    else 要我定
      WS->>BD: botmux board set 12 --state decide --ask … --option …
    end
  end
```

巡检用我的身份读工作群：botmux 建群后会把我拉进群并把群主转给我（`src/cli.ts` 建群流程），所以我在群里，读得到。每一项读到哪里记在本地文件 `~/.config/butler/patrol.json`（第 7.17 节），不写进看板：每轮都写 note 会让看板的「很久没动」「过了复查时间」兜底失效，还会点亮未读标记、占满历史（`src/core/decision-board/overview.ts`）。管家在这个群里已经有会话时，也可以用 `botmux history --scope chat` 读，但这不是必需的：管家被带进新群时不发言、不开会话，kickoff 也只 @ Beta。

`botmux send` 跨群发消息时默认带 `--follow-thread-at`：对方在那个话题里 @ 管家的回复，会回到发消息的会话（`src/cli.ts` 的 send 帮助）。也就是说，Beta 回复巡检时发的消息，可能进管家会话，而不是工作群会话。普通群和话题群各要实测一次（第 15 节第 9 项），结论写回这张图。

管家会话和工作群会话之间不发消息，只通过看板交接。改成 decide 时，botmux 自动往管家群推送拍板卡片。

**图 3：我拍板、验收或叫停**

```mermaid
sequenceDiagram
  autonumber
  actor ME as 我
  participant SG as 管家群
  participant SS as 管家会话
  participant BD as 决策看板
  participant W as 工作群

  alt 拍板
    ME->>SG: 在拍板卡片上点选项（或在看板网页提交）
    SG->>SS: 「决策看板 · 批次」送进管家会话
    SS->>BD: botmux board show 12
    SS->>W: botmux send 按决定推进
    SS->>BD: botmux board history 12 --handled "按 A 推进，已通知 Beta"
  else 验收
    ME->>BD: 在待验收项上写说明并提交（看板网页）
    BD->>SS: 「决策看板 · 批次」送进管家会话
    SS->>BD: botmux board set 12 --state done
    SS->>BD: botmux board history 12 --handled "已验收"
  else 叫停默认同意的事
    ME->>SG: 「停 #15」
    SG->>SS: 我发的消息，送进管家会话
    SS->>BD: botmux board set 15 --state closed --note "我叫停"
  end
```

验收只能走这条路：我不能直接把看板状态改成 done。我能提交决定的状态只有待拍板和待验收（`src/core/decision-board/owner-api.ts:28` 的 `OWNER_BOARD_DECIDABLE_STATES`）。我自己能直接改的状态只有关闭（`src/core/decision-board/service.ts` 的 `closeInChat`）。

## 4. 名词解释

| 名词 | 解释 |
| --- | --- |
| botmux | 把飞书 Bot 接到 Claude Code 等 CLI 的桥接服务，每个群、话题或私聊各起一个 CLI 会话（deepcoldy/botmux） |
| Dashboard | botmux 的网页控制台，默认 `http://127.0.0.1:7891`。在这里配 Bot、看定时任务和决策看板 |
| 会话 | 一个 Bot 在一个群、话题或私聊里的 CLI 进程和它的上下文。同一个 Bot 在不同群里是不同的会话 |
| 管家（steward） | botmux 的功能：把一个 Bot 设成管家。它用看板记台账，到各群推进事情，把要我定的事写成待拍板。在 Dashboard「Bot 配置 → 管家」开启 |
| 管家群 | 管家所在的群，只有我和管家。我在这里交代事情、收汇总和拍板卡片 |
| 管家会话 | 管家 Bot 在管家群里的会话，全局只有一个。负责发现、分诊、巡检 |
| 工作群 | 管家正在推进的某件事所在的群或话题，看板上关联为 chat 或 thread |
| 工作群会话 | 管家 Bot 在某个工作群里的会话。只在被 @ 时工作，就地答复本群的事 |
| 项目群 | 某个仓库长期使用的话题群，登记在项目群表里，由我维护 |
| 决策看板 | 管家的台账，sqlite 存储。每项有状态、关联、去重键、仓库、进展、待拍板问题和选项 |
| 看板状态 | decide 待拍板、accept 待验收、active 进行中、waiting 等外部、done 已完成、closed 已关闭（`src/core/decision-board/model.ts` 的 `BOARD_STATES`） |
| key | 看板一项的去重键，同一个 key 再 `board add` 会更新原项。按来源写：来源是消息用 `msg:om_…`，来源本身是话题才用 `thread:omt_…`，PR 用 `pr:owner/repo#N`。新开的话题只作为关联挂上 |
| 推进标准 | 追加在管家预置提示词后的一节，写明哪些事管家能直接做。没写时它只汇报和催办 |
| 自动发现可以关的项（closeHints） | 管家的选项。botmux 每 5 分钟检查一次看板，不调模型。发现 PR 合入、依赖完成、过了复查时间等情况时，提示管家 |
| `--receipt` | `botmux board history <编号> "已报 owner" --receipt`：记下"这一项已报给我"，巡检据此只报增量 |
| kickoff | `botmux create-group` 的 `--kickoff-bot`、`--kickoff-prompt`：建群后由建群人 @ 指定 Bot 发出第一条任务 |
| 秘书（secretary-v2） | botmux 的另一套任务总账功能，和管家存储独立、互不感知。本设计不用 |
| 发现 | 以我的身份扫群、读新消息、初筛出候选事项的过程 |
| 初筛子代理 | 管家会话派出的子代理，一次只处理一个群的新消息 |
| 分诊 | 管家会话对每条候选做决定 |
| 就地处理 | 在事情发生的群里直接 @ 对应的 Bot 推进，不移到别处 |
| 授权级别 | 直接办 / 默认同意 / 必须批准，见第 8.3 节 |
| 管家表格 | 我的飞书多维表格。已有用户沿用「群消息助理」，新建的叫「数字人管家」 |
| 候选表 | 管家表格里的表，放初筛出来、还没分诊的事项 |
| 我的待办 | 管家表格里的「待办」表，只放要我亲自做的事 |
| 群组档案 | 管家表格里的表，每个群一行：水位线、是否关注、是否 Bot 群、成员数 |
| 运行日志 | 管家表格里的表，每轮一行：扫了几个群、多少候选、丢了多少、关了多少 |
| Bot 能力表 | 管家表格里的表，登记能派活的 Bot：擅长什么、能接哪类事、能不能不问我直接派 |
| 项目群表 | 管家表格里的表，登记仓库和它的项目群 |
| 水位线 | 群组档案里记录的、上次读到的最后一条消息时间（毫秒），下次从这里往后读 |
| 黑名单 | 群组档案里「是否关注」没勾选的群，不扫描、不读消息 |
| Bot 群 | 只有我一个真人、其余都是 Bot 的群 |
| 自动销账 | 新消息里出现结果证据时，自动关闭我的待办。只看结果，不看"回复过" |
| 结果证据 | 能证明事情办完的消息：审批通过通知、MR 合入并被确认、对方确认接受等 |
| 顺手看看 | 人直接 @ 我、但不够格记成待办的小问题。只在汇总里列出，最多 5 条，不跟踪 |
| Beta | 文中举例用的干活 Bot，open_id `ou_b3e0d412` |
| app_id / open_id | 飞书应用 ID（`cli_` 开头）/ 用户在某个应用下的 ID（`ou_` 开头）。同一个人在不同应用下 open_id 不同 |

文中示例值：

| 示例 | 值 |
| --- | --- |
| 管家群 | `oc_3f9a21d0` |
| 工作群 | `oc_51ac9e07` |
| 项目群 | `oc_8a2c64f1` |
| 源群（支付中台研发群） | `oc_7d1e0b2f` |
| 我 | `ou_7c1e2a90` |
| Beta | `ou_b3e0d412` |
| 候选 | `c_9e41b07a2d55` |
| 待办 | `T3a9f0c` |
| 消息 | `om_x100b5a02` |

## 5. 方案选型与取舍

### 5.1 执行层：自建还是用 botmux 管家

| | 自建 | botmux 管家（推荐） |
| --- | --- | --- |
| 委派状态、巡检、拍板 | 要写委派状态机、确认解析、巡检回写 | 看板状态、拍板卡片、定时巡检、closeHints 都是现成的 |
| 防重 | 自己做 | 看板 key 有唯一索引（`src/services/decision-board-store.ts`） |
| 和 botmux 里干活的 Bot | 两套身份，催完收不到回复 | 同一套，回复回到管家的会话 |
| 代价 | 十几个新命令 | 依赖 botmux 版本；管家规则大多写在提示词里，硬性不如命令 |

推荐用管家。"规则写在提示词里"这个代价，用第 7.9 节的建群检查命令补上最关键的硬限制。

### 5.2 发现在哪跑

| | A：管家群里的定时任务（推荐） | B：本机 cron + `POST /api/trigger` |
| --- | --- | --- |
| 我的身份 | 任务由我在管家群里让管家建，创建人是我。回合里 `--as user` 用我作为创建人的授权（`docs/lark-tool-identity.md`、`docs-site/docs/zh/schedule.md`「执行身份」） | 本机 lark-cli 的用户登录 |
| 和分诊衔接 | 同一个会话，扫完直接分诊 | cron 扫完写候选表，再用 `/api/trigger` 给管家会话投一轮 |
| 额外配置 | 我对管家 Bot 应用授权读群消息的 scope（第 10 节） | Dashboard 凭据、本机 cron |
| 风险 | 未实测（第 15 节第 1 项） | 多一个进程和一份配置 |

推荐 A。A 不可用时换 B：候选表和分诊都不用改，只是触发方式不同。

### 5.3 分诊在哪做

初筛按群分给子代理，每个群的消息由一个干净的上下文处理，避免一个 Agent 读完所有群导致注意力被稀释。任务按流水线分配，不固定"一个群一个 Agent"。

决策只在管家会话里做。只有它能同时看到全部候选、看板和我的待办，跨群重复才能合并，同一件事不会建两个群。管家会话只读压缩后的候选，每条一两百字，一轮几十条，放得下。

### 5.4 工作群怎么推进

| | A：管家巡检统一推进（推荐） | B：每个工作群一条群内定时任务 |
| --- | --- | --- |
| 建任务 | 只有我在管家群建的一条巡检任务 | 每开一个工作群建一条。发现、到点执行这类回合没有真人，不能 `schedule add`，只能请我在管家群回复一次，由这个真人回合去建 |
| 上下文 | 管家会话按看板逐项用 `butler messages --board` 读工作群的增量（读取位置存在 `patrol.json`），一轮几件到十几件 | 每个群的会话只看自己的事，更专注 |
| 打扰我 | 不打扰 | 每个工作群我都要回一次 |

推荐 A。B 的上下文更干净，但每个工作群都要我回复一次，这正是我们想避免的确认负担。另外，管家会话能不能给别的群建任务也没有验证。

A 就是 botmux 预置巡检的"先收口"：逐项看关联群的现场，推进或改状态（`src/core/decision-board/model.ts` 的 `GUIDE_PRESET_ZH`「定时巡检」一节）。进行中的事项超过 10 件时，巡检会变慢，那时再评估 B。

### 5.5 botmux-extend 的 patrol 和 new-group 还要不要

不要。butler 不再调用它们，botmux-extend 也不用改。

- **patrol**（工作群巡检）的职责由管家巡检接手。patrol 有自己的巡检表，和看板是两本账，同时用会重复推进。
- **new-group** 做三件事："确认 → `botmux create-group` → 登记巡检"。
  - 确认由授权级别代替；
  - 登记由看板 `board add --link chat=` 代替；
  - 剩下的建群由第 7.9 节的 `butler group create` 包一层。

botmux-extend 里这两个技能保留，供不用管家的场景使用。

### 5.6 秘书还是管家

只用管家。

- 秘书（`src/secretary-v2/`）和管家（`src/core/decision-board/`）代码互不引用，存储也各自独立，同时开会重复推进。
- 管家的看板有 key 去重、拍板卡片、closeHints，更贴合"台账加拍板"的用法。

## 6. 模块划分与交互

### 6.1 模块

| 模块 | 位置 | 新增 / 修改 / 沿用 | 做什么 |
| --- | --- | --- | --- |
| 管家会话 | botmux | 沿用，改配置 | 跑发现、分诊、巡检，管看板，发汇总 |
| 工作群会话 | botmux | 沿用 | 被 @ 时按 `butler-group` 技能就地答复 |
| 决策看板 | botmux | 沿用 | 台账 |
| `butler-discover` 技能 | `plugins/butler/skills/butler-discover/SKILL.md` | 新增 | 一轮发现和分诊的编排（图 1） |
| `butler-screen` 技能 | `plugins/butler/skills/butler-screen/SKILL.md` | 由 `feishu-todo-extract` 改写 | 初筛规则（第 8.1 节）和交回格式（第 7.12 节） |
| `butler-triage` 技能 | `plugins/butler/skills/butler-triage/SKILL.md` | 新增 | 分诊流程（第 8.2 节），只放在这里 |
| `butler-group` 技能 | `plugins/butler/skills/butler-group/SKILL.md` | 新增 | 工作群会话的规则（第 8.4 节） |
| `butler-setup` 技能 | `plugins/butler/skills/butler-setup/SKILL.md`、`steward-guide.md` | 由 `feishu-inbox-setup` 改写 | 表格配置、管家配置、授权、定时任务。`steward-guide.md` 是要追加到管家提示词的推进标准，授权级别（第 8.3 节）只放在这里 |
| butler 命令行 | `plugins/butler/bin/butler`、`lib/` | 改名并修改 | 第 7 节 |

### 6.2 feishu-inbox 现有能力逐项取舍

| 能力 | 所在文件（改名后在 `plugins/butler/` 下） | 处理 | 理由 |
| --- | --- | --- | --- |
| `scan` 扫群 | `lib/commands/scan.js`、`lib/scan.js` | 保留 | 发现入口 |
| `messages` 读消息 | `lib/commands/messages.js`、`lib/messages.js` | 保留，加 `from_bot` | 初筛要排除 Bot 顺手派的活 |
| `todo add` | `lib/commands/todo.js`、`lib/todo.js` | 改造：加类型、重要性，支持 `--from-candidate` | 我的待办只由管家分诊后写入 |
| `todo list --open`、`--stale`、`close`、`reopen`、`append` | 同上 | 新增 | 自动销账、同议题并入、"可能已处理"兜底 |
| `todo list --pushable` | 同上 | 删除 | 推进归管家 |
| `push`、`lib/push.js` | `lib/commands/push.js` | 删除 | 管家用自己的身份推进，群里的回复会回到管家的会话。`push` 用的是本机应用的机器人，和管家是两个身份 |
| `members` | `lib/commands/members.js` | 保留；`self_bot` 改指管家 Bot | 分诊时判断源群是不是 Bot 群、管家在不在群里 |
| `ignore` 黑名单 | `lib/commands/ignore.js` | 保留；新建行不再写 `description`；处理同一 chat_id 的所有行 | 群组档案删了群描述列；防止重复行导致拉黑失效 |
| `commit` 水位线 | `lib/commands/commit.js` | 改造：群不在档案里时自动建行 | 原来靠 `profile save` 建行，profile 删了 |
| `log` 运行日志 | `lib/commands/log.js` | 保留，加计数字段 | 试运行期抽查噪声 |
| 表格读写 | `lib/table.js` | 改造：`createTable` 新增 `{skipMissing: true}` | 老表格没补列时不抛错 |
| 配置校验 | `lib/config.js` 的 `TABLE_KEYS`、`requireConfig` | 改造，见第 7.13 节 | 老表格升级后不能让所有命令报 `config_incomplete` |
| `init`、`inspect` | `lib/commands/init.js`、`inspect.js` | 保留；模板加候选表、Bot 能力表、项目群表 | 复用已有表格 |
| `profile`、`digest` | `lib/commands/profile.js`、`digest.js` | 删除；已有表格里的「群摘要」表保留，不再写 | 管家不需要群画像和群摘要 |
| 群组档案的群描述、群定位、主要议题、活跃度 | `config/tables.json` | 从模板删除，已有列不动 | 只有画像在用 |
| 待办表的执行方、判定理由、推进状态、推进对象、推进时间、推进备注 | `config/tables.json` | 从模板删除，已有列不动 | 推进归看板，我的待办只放我自己的事 |
| 五个旧技能 | `skills/` | 删除，改为第 6.1 节的五个新技能 | — |

### 6.3 谁写什么

| 存储 | 管家会话 | 初筛子代理 | 工作群会话 | 我 |
| --- | --- | --- | --- | --- |
| 候选表 | 改状态（分诊结果） | 新建行 | — | 可查看 |
| 我的待办 | 新建、关闭、追加 | 只读 | — | 改状态、重开 |
| 群组档案 | 水位线 | — | — | 黑名单 |
| 决策看板 | 新建、改所有字段 | — | 改本群事项的进展、状态 | 拍板、验收 |
| Bot 能力表、项目群表 | 只读 | — | 只读 | 维护 |

初筛子代理不写我的待办，也不碰看板，所以并行时不会互相覆盖。

## 7. 接口设计

所有 butler 命令输出 JSON，退出码规则如下：

- 成功输出 `{"ok": true, "data": {...}}`；
- 失败输出 `{"ok": false, "error": {"code", "message"}}`，退出码 1。

身份按下面的规则用：

- 读群、读消息、写表格：`lark-cli --as user`；
- `members` 查管家 Bot 自己的信息：`--as bot`（`lib/cli.js` 的 `whoami`）。

在 botmux 会话里，lark-cli 绑定的是管家 Bot 的应用，所以 `--as user` 用的是我对这个应用的授权（第 5.2 节）。

### 7.1 表结构

所属文件：`plugins/butler/config/tables.json`。

**候选表**（新增，表 key `candidates`）：

| 字段 key | 列名 | 类型 | 取值 |
| --- | --- | --- | --- |
| `candidate_id` | candidate_id | text | `c_` + 12 位十六进制，见第 7.2 节 |
| `title` | 标题 | text | 动词开头的一句话，1～120 字 |
| `kind` | 类型 | select | 技术方案 / 审批 / 需求决策 / 开发任务 / 结果证据 |
| `chat_id` | chat_id | text | `oc_` 开头 |
| `chat_name` | 群名称 | text | — |
| `chat` | 来源群 | group_chat | 同 chat_id |
| `message_ids` | 消息ID | text | 逗号分隔，按时间先后 |
| `evidence` | 原文证据 | text | 原文，不改写 |
| `proposer` | 提出人 | text | — |
| `due` | 截止时间 | datetime | 原文给出或能换算时才填 |
| `repo` | 仓库 | text | 选填，`owner/repo`，规则见第 8.1 节 |
| `importance` | 重要性 | number | 1～4，第 8.1 节门槛占了几条；结果证据为空 |
| `related_todo` | 关联待办 | text | 结果证据必填，如 `T3a9f0c` |
| `status` | 状态 | select | 待分诊 / 已分诊 |
| `route` | 去向 | select | 丢弃 / 并入 / 关闭待办 / 我的待办 / 交给 Bot |
| `board_ref` | 看板项 | text | 看板编号，如 `12` |
| `todo_ref` | 待办 | text | 待办编号 |
| `reason` | 分诊理由 | text | 一句话 |
| `run_id` | 运行ID | text | 本轮开始时间（毫秒）的字符串 |
| `created_at` | 创建时间 | datetime | — |
| `resolved_at` | 分诊时间 | datetime | — |

**我的待办**（沿用表 key `todos`）：

- **保留的列**：标题、详情、状态（待处理 / 进行中 / 已完成 / 误报）、截止时间、来源群、群名称、群链接、来源消息链接、来源消息ID、原文证据、提出人、置信度、todo_id、创建时间、归属依据。其中「来源消息链接」汇总里要用，保留。
- **新增的列**：

| 字段 key | 列名 | 类型 | 取值 |
| --- | --- | --- | --- |
| `code` | 编号 | text | `T` + todo_id 前 6 位，如 `T3a9f0c` |
| `kind` | 类型 | select | 技术方案 / 审批 / 需求决策 / 开发任务 |
| `importance` | 重要性 | number | 1～4 |
| `candidate_id` | candidate_id | text | 来源候选 |
| `closed_by` | 关闭方式 | select | 自动 / 手动 |
| `close_evidence` | 关闭依据 | text | 结果证据原文和消息 ID |
| `closed_at` | 关闭时间 | datetime | — |
| `no_auto_close` | 禁止自动关闭 | checkbox | 我重开过的勾上 |
| `last_activity_at` | 最近动态时间 | datetime | 创建、追加证据时更新 |

**Bot 能力表**（新增，表 key `bots`，我手工维护，管家只读）：

| 字段 key | 列名 | 类型 | 取值 |
| --- | --- | --- | --- |
| `name` | 名称 | text | 与 `botmux bots list` 的显示名一致，如 Beta |
| `app_id` | app_id | text | `cli_` 开头 |
| `open_id` | open_id | text | 管家应用视角的 `ou_`，从 `botmux bots list` 取 |
| `skills` | 擅长 | text | 一句话 |
| `kinds` | 可接类型 | multi_select | 技术方案 / 开发任务 / 资料整理 / 测试 |
| `auto_assign` | 可自动派活 | checkbox | 勾上的属于「直接办」 |

**项目群表**（新增，表 key `projects`，我手工维护，管家只读）：

| 字段 key | 列名 | 类型 | 取值 |
| --- | --- | --- | --- |
| `repo` | 仓库 | text | `owner/repo`，与看板 `--repo` 一致 |
| `chat_id` | chat_id | text | 项目群的 `oc_` |
| `chat_name` | 群名称 | text | — |
| `topic_mode` | 话题群 | checkbox | 勾上才能开话题 |

**群组档案**（`chats`）：删除群描述、群定位、主要议题、活跃度四列，其余不变。

**运行日志**（`runs`）：保留原有列，新增：

| 字段 key | 列名 | 类型 | 取值 |
| --- | --- | --- | --- |
| `candidates` | 候选数 | number | 本轮新写的候选（不含结果证据） |
| `evidences` | 结果证据数 | number | — |
| `dropped` | 丢弃数 | number | — |
| `merged` | 并入数 | number | — |
| `auto_closed` | 自动关闭数 | number | — |
| `to_bot` | 交给Bot数 | number | — |
| `groups_created` | 新建群数 | number | — |

原有的「新待办数」（`todos`）记本轮新增的我的待办。

**事项和仓库的关联**：管家建看板项时用 `--repo owner/repo` 记仓库。"并入已有群"按看板项的 repo 和 chat 关联来找；"开话题"按项目群表的 repo 来找。

### 7.2 `butler candidate add`（新增）

所属文件：`plugins/butler/lib/commands/candidate.js`（命令）、`plugins/butler/lib/candidate.js`（id 计算、校验、组行）。调用方：初筛子代理。

candidate_id 的算法是 `c_` + sha1(`${chat_id}\n${message_ids[0]}\n${normalizeTitle(title)}`) 的前 12 位，复用 `lib/todo.js` 的 `normalizeTitle`。同一条消息里的同一件事只记一次。

| 参数 | 类型 | 必填 | 含义 |
| --- | --- | --- | --- |
| `--json` | JSON 数组或 `@文件` | 是 | 每项字段见下表 |
| `--run-id` | string | 否 | 本轮 ID，写进每行 |

| 元素字段 | 类型 | 必填 | 含义 |
| --- | --- | --- | --- |
| `chat_id` | string | 是 | `oc_` 开头 |
| `chat_name` | string | 否 | 群名 |
| `message_ids` | string[] | 是 | 至少一条 |
| `title` | string | 是 | 1～120 字 |
| `kind` | string | 是 | 五个取值之一 |
| `evidence` | string | 是 | 原文 |
| `proposer` | string | 否 | — |
| `due` | string | 否 | `YYYY-MM-DD` |
| `repo` | string | 否 | `owner/repo` |
| `importance` | int | `kind≠结果证据` 时必填 | 1～4 |
| `related_todo` | string | `kind=结果证据` 时必填 | 待办编号 |

请求：

```json
[
  {
    "chat_id": "oc_7d1e0b2f",
    "chat_name": "支付中台研发群",
    "message_ids": ["om_x100b5a02"],
    "title": "审批 DDL 工单 DB-8812",
    "kind": "审批",
    "evidence": "@马跃 DDL 工单 DB-8812 麻烦审批下，今晚要上线",
    "proposer": "王璐",
    "due": "2026-12-21",
    "importance": 3
  }
]
```

成功：

```json
{
  "ok": true,
  "data": {
    "created": 1,
    "skipped": [],
    "candidates": [{ "candidate_id": "c_9e41b07a2d55", "title": "审批 DDL 工单 DB-8812" }]
  }
}
```

同一 candidate_id 已存在时，这一条进 `skipped`，带 `"reason": "duplicate"`。所以重跑是安全的。

失败：

```json
{ "ok": false, "error": { "code": "chat_ignored", "message": "群 oc_7d1e0b2f 已拉黑，不写候选" } }
```

```json
{ "ok": false, "error": { "code": "invalid_args", "message": "第 1 项 kind=结果证据 缺 related_todo" } }
```

### 7.3 `butler candidate list` / `resolve`（新增）

所属文件同第 7.2 节。调用方：管家会话。

**`butler candidate list --pending`**

| 参数 | 必填 | 含义 |
| --- | --- | --- |
| `--pending` | 是 | 只列待分诊的 |
| `--limit` | 否 | 默认 100 |

按重要性降序、创建时间升序返回：

```json
{
  "ok": true,
  "data": {
    "count": 1,
    "candidates": [
      {
        "record_id": "recv8sQ2b1",
        "candidate_id": "c_9e41b07a2d55",
        "title": "审批 DDL 工单 DB-8812",
        "kind": "审批",
        "chat_id": "oc_7d1e0b2f",
        "chat_name": "支付中台研发群",
        "message_ids": ["om_x100b5a02"],
        "evidence": "@马跃 DDL 工单 DB-8812 麻烦审批下，今晚要上线",
        "proposer": "王璐",
        "due": "2026-12-21",
        "repo": null,
        "importance": 3,
        "related_todo": null,
        "created_at": 1766282400000
      }
    ]
  }
}
```

失败：

```json
{ "ok": false, "error": { "code": "config_incomplete", "message": "管家表格缺少候选表，执行 butler init 补齐" } }
```

**`butler candidate resolve <candidate_id>`**

| 参数 | 必填 | 含义 |
| --- | --- | --- |
| `--route` | 是 | 丢弃 / 并入 / 关闭待办 / 我的待办 / 交给 Bot |
| `--board` | 并入、交给 Bot 时必填 | 看板编号 |
| `--todo` | 我的待办、关闭待办时必填 | 待办编号 |
| `--reason` | 是 | 分诊理由 |

成功：

```json
{
  "ok": true,
  "data": { "candidate_id": "c_9e41b07a2d55", "status": "已分诊", "route": "我的待办", "todo": "T3a9f0c" }
}
```

失败：

```json
{ "ok": false, "error": { "code": "invalid_state", "message": "c_9e41b07a2d55 已分诊为 我的待办，不能再改" } }
```

### 7.4 `butler todo add --from-candidate`（修改）

所属文件：`plugins/butler/lib/commands/todo.js`、`plugins/butler/lib/todo.js`。调用方：管家会话。

在现有 `todo add` 上新增 `--from-candidate <candidate_id>`：从候选表读出标题、来源、原文、截止时间、类型、重要性，写成一条我的待办，返回 `code`。

- 原来的 `--json` 批量写法保留，供 `butler-setup` 导入历史数据。
- 归属依据仍必填：审批默认填 `@我请求`，其他按原文在 `@我请求`、`点名请求`、`我的承诺`、`等我决策` 中选，用 `--owner-basis` 传。
- 待办表缺新增列时，跳过缺的列，在 `data.missing_fields` 里返回。

| 参数 | 必填 | 含义 |
| --- | --- | --- |
| `--from-candidate` | 与 `--json` 二选一 | 候选 ID |
| `--owner-basis` | `kind≠审批` 时必填 | 归属依据 |

成功：

```json
{
  "ok": true,
  "data": {
    "created": 1,
    "todos": [{ "code": "T3a9f0c", "todo_id": "3a9f0c1d7e52b84c09a6f1e3d2b7c5a8e4f90163", "title": "审批 DDL 工单 DB-8812" }],
    "missing_fields": []
  }
}
```

失败：

```json
{ "ok": false, "error": { "code": "not_found", "message": "候选 c_9e41b07a2d55 不存在" } }
```

```json
{ "ok": false, "error": { "code": "invalid_state", "message": "c_4d02a8e13f70 是结果证据，不能记成待办" } }
```

todo_id 已存在时（同一条消息同一件事），不新建，返回已有的 `code`，`created` 为 0。

### 7.5 `butler todo list` / `close` / `reopen` / `append`（新增）

所属文件同第 7.4 节。调用方：

- 初筛子代理只调用 `list --open --chat-id`，只读；
- 其余命令由管家会话调用。

**`butler todo list`**

| 参数 | 必填 | 含义 |
| --- | --- | --- |
| `--open` | 与 `--stale` 二选一 | 状态为待处理、进行中的 |
| `--stale` | 与 `--open` 二选一 | 没关、且最近动态时间早于 N 天前的 |
| `--days` | 否 | 配合 `--stale`，默认取配置 `stale_days`（7） |
| `--chat-id` | 否 | 只列这个群的 |

```json
{
  "ok": true,
  "data": {
    "count": 1,
    "todos": [
      {
        "code": "T3a9f0c",
        "title": "审批 DDL 工单 DB-8812",
        "kind": "审批",
        "status": "待处理",
        "chat_id": "oc_7d1e0b2f",
        "message_id": "om_x100b5a02",
        "due": "2026-12-21",
        "no_auto_close": false,
        "last_activity_at": 1766282400000
      }
    ]
  }
}
```

失败：

```json
{ "ok": false, "error": { "code": "invalid_args", "message": "--open 和 --stale 只能选一个" } }
```

**`butler todo close <code>`**

| 参数 | 必填 | 含义 |
| --- | --- | --- |
| `--by` | 是 | 自动 / 手动 |
| `--message-id` | `--by 自动` 时必填 | 逗号分隔，按时间先后，最后一条是结果证据 |
| `--evidence` | `--by 自动` 时必填 | 原文 |

成功：

```json
{ "ok": true, "data": { "code": "T3a9f0c", "status": "已完成", "closed_by": "自动" } }
```

失败：

```json
{ "ok": false, "error": { "code": "auto_close_disabled", "message": "T3a9f0c 被重开过，不自动关闭" } }
```

**`butler todo reopen <code>`**：状态改回待处理，勾上「禁止自动关闭」。

```json
{ "ok": true, "data": { "code": "T3a9f0c", "status": "待处理", "no_auto_close": true } }
```

```json
{ "ok": false, "error": { "code": "invalid_state", "message": "T3a9f0c 还没关闭" } }
```

**`butler todo append <code>`**：追加证据到详情，更新最近动态时间。

| 参数 | 必填 | 含义 |
| --- | --- | --- |
| `--message-id` | 是 | 新消息 ID |
| `--evidence` | 是 | 原文 |

```json
{ "ok": true, "data": { "code": "T3a9f0c", "appended": 1, "last_activity_at": 1766286000000 } }
```

```json
{ "ok": false, "error": { "code": "invalid_state", "message": "T3a9f0c 已完成，先 reopen 再追加" } }
```

### 7.6 `butler messages`（修改）

所属文件：`plugins/butler/lib/messages.js` 的 `normalizeMessage`。每条消息新增 `from_bot`（boolean）：原始消息的 `sender.sender_type` 为 `app` 时为 true，只在 true 时输出。沿用 `lib/push.js:76` 的判断写法，挪到 `lib/messages.js`，因为 `push.js` 会被删掉。

其余不变：

- 用法：`butler messages <chat_id> --out <文件>`。
- 不传 `--since-ms` 时从水位线开始读。
- stdout 只给 `count`、`last_create_time`、`has_more`、`out`。

文件里的一条消息：

```json
{
  "id": "om_x100b5b17",
  "create_time": 1766282580000,
  "time": "12-21 10:03",
  "type": "text",
  "sender": "工单机器人",
  "sender_id": "cli_a8f0c2d4e6",
  "text": "@马跃 你有一个新的 Jira 任务 PAY-2311 请处理",
  "mentions": ["马跃"],
  "mentions_me": true,
  "from_bot": true
}
```

### 7.7 `butler commit`（修改）

所属文件：`plugins/butler/lib/commands/commit.js`。群不在群组档案里时，不再报 `not_found`，而是新建一行：写入 chat_id、群名称、是否关注（勾上）、水位线。群名称从 `scan` 的结果取，取不到就留空。

```json
{
  "ok": true,
  "data": { "chat_id": "oc_7d1e0b2f", "previous": null, "watermark": 1766282700000, "changed": true, "created": true }
}
```

```json
{ "ok": false, "error": { "code": "invalid_args", "message": "水位线只能往后推进：当前 1766282700000，传入 1766280000000" } }
```

### 7.8 `butler log`（修改）

所属文件：`plugins/butler/lib/commands/log.js`。`--json` 在原有的 `run_id`、`started_at`、`finished_at`、`scanned`、`hits`、`messages`、`todos`、`errors` 之外，新增第 7.1 节运行日志的七个计数。运行日志缺新增列时跳过，在 `data.missing_fields` 里返回。

```json
{
  "run_id": "1766282400000",
  "started_at": 1766282400000,
  "scanned": 30,
  "hits": 6,
  "messages": 142,
  "candidates": 4,
  "evidences": 1,
  "dropped": 1,
  "merged": 1,
  "auto_closed": 1,
  "todos": 2,
  "to_bot": 0,
  "groups_created": 0,
  "errors": []
}
```

```json
{ "ok": true, "data": { "run_id": "1766282400000", "record_id": "recv9Tq7c3", "missing_fields": [] } }
```

### 7.9 `butler group create`（新增）

所属文件：`plugins/butler/lib/commands/group.js`。状态文件：`~/.config/butler/groups.json`（本机建群记录，数组，每项 `{key, chat_id, name, created_at}`）。调用方：管家会话。

建群是唯一一个必须写死在命令里的限制：多建一个群会打扰真人，也很难撤回。

| 参数 | 必填 | 含义 |
| --- | --- | --- |
| `--key` | 是 | 看板 key，同一件事一个 |
| `--name` | 是 | 群名，超过 60 字截断 |
| `--bot` | 是，可重复 | 拉进群的 Bot（名称或 app_id），管家自动放在第一个 |
| `--chat-mode` | 否 | `group`（默认）或 `topic` |
| `--kickoff-bot`、`--kickoff-prompt` | 否 | 透传给 `botmux create-group` |
| `--dry-run` | 否 | 只检查不建 |

检查顺序如下，任一不过就不建：

| 检查 | 怎么查 | 错误码 | 上限（配置 `settings`） |
| --- | --- | --- | --- |
| 本机已为这个 key 建过群 | 读 `groups.json` | `already_has_group`，`data.chat_id` 给出已有群 | — |
| 看板上这个 key 已关联 chat 或 thread | `botmux board show <key> --json` | `already_has_group` | — |
| 北京时间当天已建群数 | `groups.json` | `group_limit` | `daily_group_limit: 3` |
| 看板上 active + waiting 的项数 | `botmux board list --json` | `wip_limit` | `wip_limit: 10` |
| `--bot` 不在 Bot 能力表 | 读 Bot 能力表 | `bot_unavailable` | — |

检查通过后执行 `botmux create-group --bot <管家 app_id> --bot … --name … --json-status`。

- **算建成**：只要 stdout 第一行拿到 chat_id 就算建成，写入 `groups.json`，返回 `ok: true`。
- **部分失败**：拉人或开工失败时，botmux 以退出码 1 结束，状态行是 `success: false, chatCreated: true`（`src/cli/create-group-resolver.ts`）。这种情况把 `kickoffError`、`shareLinkError` 等放进 `data.warnings`，不重建。
- **没建成**：只有 stdout 为空时，才报 `create_failed` 并附上 stderr。

成功：

```json
{
  "ok": true,
  "data": {
    "chat_id": "oc_51ac9e07",
    "share_link": "https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=4b1e9a7c-2f3d-4c8e-9a10-6d5f2e8b7c31",
    "warnings": ["⚠️  飞书拒绝邀请的 user: ou_7c1e2a90"]
  }
}
```

失败：

```json
{ "ok": false, "error": { "code": "group_limit", "message": "今天已建 3 个群，上限 3" } }
```

```json
{ "ok": false, "error": { "code": "already_has_group", "message": "msg:om_x100b5a02 已有群 oc_51ac9e07" } }
```

botmux 建群后会自动把我拉进群，并把群主转给我（`src/cli.ts` 约 22454、22787 行；botmux-extend 的 new-group 技能第 22 行）。飞书拒绝邀请时，stderr 会出现「飞书拒绝邀请的 user」，这时把告警写进 `warnings`，并在汇总里附上 `share_link`，由我点链接进群。

这道检查管家可以绕过：它能直接调用 `botmux create-group`。所以推进标准里写明"建群只能用 `butler group create`"，并在第 12 节列为风险。

### 7.10 `butler projects`（新增）

所属文件：`plugins/butler/lib/commands/projects.js`。调用方：管家会话，只读。

| 参数 | 必填 | 含义 |
| --- | --- | --- |
| `--repo` | 否 | 只列这个仓库的项目群 |

```json
{
  "ok": true,
  "data": { "projects": [{ "repo": "acme/order-service", "chat_id": "oc_8a2c64f1", "chat_name": "订单服务项目群", "topic_mode": true }] }
}
```

```json
{ "ok": false, "error": { "code": "config_incomplete", "message": "管家表格缺少项目群表，执行 butler init 补齐" } }
```

### 7.11 错误码

所属文件：`plugins/butler/lib/errors.js` 的 `ErrorCode`。

| 错误码 | 新增 / 沿用 | 含义 |
| --- | --- | --- |
| `invalid_args` | 沿用 | 参数缺失或不合法 |
| `not_initialized` | 沿用 | 找不到配置 |
| `config_incomplete` | 沿用 | 缺表或缺必需列 |
| `not_found` | 沿用 | 记录不存在 |
| `ambiguous` | 沿用 | 一个名字匹配到多条 |
| `chat_ignored` | 沿用 | 群已拉黑 |
| `auth_required` | 沿用，扩大范围 | 用户授权不可用，见第 7.14 节 |
| `lark_error` | 沿用 | lark-cli 其他失败，message 带原文 |
| `internal` | 沿用 | 程序错误 |
| `invalid_state` | 新增 | 状态不允许这个操作 |
| `auto_close_disabled` | 新增 | 待办禁止自动关闭 |
| `already_has_group` | 新增 | 这件事已有群 |
| `group_limit` | 新增 | 当天建群数到上限 |
| `wip_limit` | 新增 | 进行中的事项到上限 |
| `bot_unavailable` | 新增 | Bot 不在 Bot 能力表 |
| `create_failed` | 新增 | `botmux create-group` 没建出群 |
| `botmux_error` | 新增 | 调用 `botmux board` 失败，message 带原文 |

### 7.12 初筛交回格式

所属文件：`plugins/butler/skills/butler-screen/SKILL.md`。子代理交回给管家会话的只有这一段 JSON，不带消息原文：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `chat_id` | string | — |
| `ok` | boolean | false 时管家不推进这个群的水位线 |
| `message_count` | int | 读到的消息数 |
| `last_create_time` | int | 用于 `butler commit --watermark-ms` |
| `has_more` | boolean | 还有没读完的，下一轮接着读 |
| `candidate_count` | int | 写入的候选数（不含结果证据） |
| `evidence_count` | int | 写入的结果证据数 |
| `repos` | string[] | 本群候选里出现的仓库，去重，供管家分诊时一次查完项目群 |
| `glance` | object[] | 顺手看看，每项 `{title, chat_id, message_id}` |
| `error` | string \| null | ok 为 false 时的原因 |

```json
{
  "chat_id": "oc_7d1e0b2f",
  "ok": true,
  "message_count": 23,
  "last_create_time": 1766282700000,
  "has_more": false,
  "candidate_count": 2,
  "evidence_count": 1,
  "repos": ["acme/order-service"],
  "glance": [{ "title": "赵磊问脚本放哪了", "chat_id": "oc_7d1e0b2f", "message_id": "om_x100b5c40" }],
  "error": null
}
```

### 7.13 配置

所属文件：`plugins/butler/lib/config.js`。

**`TABLE_KEYS`**：改为 `chats`、`todos`、`runs`、`candidates`、`bots`、`projects`，删掉 `digests`。

**`requireConfig`**：现在除了 `init`、`inspect`，所有命令在 `lib/cli.js` 的 `buildContext` 里都会先跑它。它按 `TABLE_KEYS` 加模板逐字段检查，老表格一升级，`scan` 和 `messages` 就会全部报 `config_incomplete`。改为：

- 只把 `chats`、`todos`、`runs` 三张老表里现在已有、改版后仍保留的列当必需，写成常量 `REQUIRED_FIELDS`；
- 新表（候选表、Bot 能力表、项目群表）和老表的新列不在这里检查，由用到它的命令自己检查，缺了报 `config_incomplete` 并提示执行 `butler init` 补齐；
- 写表时缺可选列，用 `createTable(..., {skipMissing: true})` 跳过，并在返回里带 `missing_fields`。

**`DEFAULT_SETTINGS`**：

| 配置项 | 处理 | 值 | 依据 |
| --- | --- | --- | --- |
| `max_chats`、`miss_limit`、`lookback_days`、`max_messages` | 沿用 | 30、10、7、500 | 现有默认值 |
| `max_todos` | 删除 | — | 原义是每轮最多写多少条待办；已定不设上限 |
| `push_silence_minutes`、`push_daily_limit`、`quiet_*` | 删除 | — | `push` 删了 |
| `screen_concurrency` | 新增 | 3 | 试运行初值：子代理并发太高容易撞 lark-cli 限频 |
| `daily_group_limit` | 新增 | 3 | 试运行初值 |
| `wip_limit` | 新增 | 10 | 试运行初值：管家巡检一轮能看清的量 |
| `default_consent_hours` | 新增 | 4 | 试运行初值：一个工作日里我至少看两次管家群 |
| `glance_limit` | 新增 | 5 | 试运行初值 |
| `stale_days` | 新增 | 7 | 和预置巡检"只看最近 7 天"一致 |

试运行初值都并入第 15 节第 6 项，试运行后再调。

### 7.14 授权缺失的识别

所属文件：`plugins/butler/lib/lark.js` 的 `createLarkRunner`。

现在 lark 层的失败统一包成 `lark_error`。改为：stderr 或返回的错误里含下面任一句时，转成 `auth_required`，其他失败仍是 `lark_error`，原文放进 message。

| 原文 | 场景 | 出处 |
| --- | --- | --- |
| `No current requesting user` | 回合里没有可用的真人授权 | `src/core/dashboard-ipc-server.ts`、`src/core/lark-user-owner-fallback.ts` |
| `botmux auth request` | 我还没授权本应用，或缺 scope：botmux 提示 agent 运行 `botmux auth request --scope …` | `docs/lark-tool-identity.md:35` |

缺 scope 时的报错原文还没实测（第 15 节第 8 项）。

### 7.15 推进标准（追加到管家提示词）

所属文件：`plugins/butler/skills/butler-setup/steward-guide.md`。

配置方法：`butler-setup` 引导我打开 Dashboard → Bot 配置 → 管家 Bot → 管家分组，按下面三步配置（`docs-site/docs/zh/decision-board.md`「开启」一节）：

1. 提示词选「追加」，粘贴 steward-guide.md 全文。
2. 打开「自动发现可以关的项」。
3. 管家群填 `oc_3f9a21d0`。

steward-guide.md 的内容：

- 第 8.3 节授权级别全文。
- 一句引用：「收到【管家 · 发现】时，按 butler-discover 技能执行；分诊规则见 butler-triage 技能。」
- 建群只能用 `butler group create`，不直接调用 `botmux create-group`。
- 来自候选的看板项，key 统一用来源消息的 `msg:om_…`；只有来源本身就是话题时才用 `thread:omt_…`。管家新开的话题只用 `--link thread=` 挂上。有仓库的加 `--repo`。
- 巡检的「再发现」只看 PR，飞书群的新事项由发现任务负责。
- 收到「停 #15」「重开 T5b7e21」「完成 T0c9a33」这类话时的动作（第 9 节）。

文件里第一行的样子：

```text
推进标准（数字人管家）：动作分三级。直接办：催 Bot 继续、答复看板里有答案的问题、派活给 Bot 能力表里勾了「可自动派活」的 Bot……
```

### 7.16 定时任务

两条任务都由我在管家群里发消息让管家建，这样这个回合有真人发送者，创建人记为我。

| 任务 | 我在管家群发的话 | 管家执行 |
| --- | --- | --- |
| 发现 | 「建发现任务」 | `botmux schedule add "0 9-21 * * 1-5" "【管家 · 发现】按 butler-discover 技能执行" --silent` |
| 巡检 | 「建巡检任务」 | `botmux schedule add "30 10-20/2 * * 1-5" "【决策看板 · 巡检】按 botmux board guide 里「定时巡检」一节执行" --silent` |

频率：发现每小时一次，巡检每 2 小时一次，都是试运行初值。

### 7.17 巡检读取位置

所属文件：`plugins/butler/lib/patrol.js`（读写）、`plugins/butler/lib/commands/patrol.js`、`plugins/butler/lib/commands/messages.js`（新增 `--board`）。状态文件：`~/.config/butler/patrol.json`，写法同 `groups.json`（整体读出、改完写临时文件再改名）。调用方：管家会话的巡检。

```json
{ "12": 1766289600000, "15": 1766286000000 }
```

键是看板编号，值是这一项的工作群已读到的消息时间（毫秒）。

**`butler messages <chat_id> --board <编号>`**：从 `patrol.json` 里这一项的位置往后读，和 `--since-ms` 二选一。这一项还没有记录时，从看板项的创建时间读起（`botmux board show <编号> --json`）。

**`butler patrol mark <编号> --ms <毫秒>`**：巡检看完这一项后写入读取位置，只能往后推。

```json
{ "ok": true, "data": { "board": "12", "previous": 1766282400000, "ms": 1766289600000 } }
```

```json
{ "ok": false, "error": { "code": "invalid_args", "message": "读取位置只能往后推进：当前 1766289600000，传入 1766282400000" } }
```

事项关闭后，这一项的记录留着不删，文件里一项只有几十字节。

## 8. 主流程

### 8.1 初筛（`butler-screen` 技能）

一个子代理只处理一个群，只发现，不做决定。

- **输入**：
  - 管家派任务时给的 `chat_id` 和 `managed`：源群关联了看板上 active、waiting、decide 的项时为 true；
  - 这个群的新消息文件；
  - `butler todo list --open --chat-id` 列出的本群未关闭待办。
- **输出**：写进候选表，再按第 7.12 节交回。

**只记「下一步动作人是我」的事。** 沿用 feishu-todo-extract 的四种归属依据：`@我请求`、`点名请求`、`我的承诺`、`等我决策`。也沿用它的"不记"清单：

- 我给别人或 Bot 的指令；
- 我提的问题；
- 广播告警；
- 派给别人的事；
- 面向所有人的号召；
- 已完成或取消的事。

在此基础上，再加下面五条规则。

**规则一：管家托管的群只交结果证据。** `managed` 为 true 时，子代理只写结果证据，不写新候选。子代理碰不到看板，`managed` 由管家在派任务前按 `botmux board list` 的 chat 关联算好（图 1 第 5、7 步）。

理由：这个群的进展由管家巡检和工作群会话负责，看板上已经有账。再写候选，就会把一件事记成两本账。

**规则二：Bot 顺手派的活不记。** `from_bot` 为 true 的消息，只有满足下面任一条件时才继续判断：

- 源群是 Bot 群；
- 本批消息里我先给这个 Bot 下过指令。

进入判断的，还必须是在等我拍板或给材料，不是给我派活。

| 消息 | 结论 |
| --- | --- |
| 工单机器人在部门群：「@马跃 你有一个新的 Jira 任务 PAY-2311 请处理」 | 不记 |
| Beta 在我的 Bot 群：「@马跃 方案 A 加唯一索引，方案 B 用 Redis 锁，选哪个？」 | 记，技术方案 |

**规则三：只记四类事。** 技术方案、审批、需求决策、开发任务。归不进去的不记。人直接问我的小问题不记成候选，放进交回的 `glance`。

**规则四：重要性门槛。** 下面四条至少占一条才记，占的条数就是重要性。**有明确截止日期的一律记**，只凭这一条就够。

| 条件 | 算 | 不算 |
| --- | --- | --- |
| 影响范围超出我自己 | 影响线上、其他团队、多人工作或对外承诺 | 只影响我自己 |
| 不可逆 | 发布、数据变更、权限、费用、对外发送、架构定型 | 随时能改的草稿 |
| 有明确截止日期 | 原文给出日期，或"周五前""下周一评审"这类能换算的说法，远近不限 | "有空看看""尽快" |
| 有人被我阻塞 | 原文明确在等我才能继续 | 只是抄送我 |

| 消息 | 结论 |
| --- | --- |
| 王璐：「@马跃 DDL 工单 DB-8812 麻烦审批下，今晚要上线」 | 记：审批，重要性 3（超出我、不可逆、有截止） |
| 孙洁：「@马跃 发布手册里回滚那节，月底前帮忙定一下」 | 记：技术方案，只占截止日期，重要性 1 |
| 刘洋：「@马跃 我把周报模板改了一下，你看看要不要也改」 | 不记 |
| 赵磊：「@马跃 你那个脚本放哪了？」 | 不记，放进 glance |

**规则五：结果证据只看结果，不看回复。** 对每条本群未关闭的待办，在新消息里找能证明办完的证据。找到就写一条 `kind=结果证据` 的候选，`related_todo` 填待办编号。关不关由管家决定。

| 类型 | 算办完 | 不算 |
| --- | --- | --- |
| 技术方案 | 评审通过或定稿；我给意见后作者确认按此定稿 | 我回复"看了，有几点意见"；作者说"我改一下" |
| 审批 | 审批 Bot 的通过或驳回通知，或提出人确认 | 我回复"已审批"，但没有结果通知、也没人确认 |
| 需求决策 | 我给出明确选择，对方确认或已按此执行 | 对方还在追问或有异议；我说"再想想" |
| 开发任务 | MR 合入或部署完成，并被提出人、测试或发布 Bot 确认 | 我说"改好了""提了 MR"；Bot 说"部署中" |
| 任何类型 | 提出人明确取消、改由别人负责、被后续决定替代 | 我自己说"先不做了"，提出人没回应 |

**仓库**：原文里有仓库链接、MR/PR 链接或仓库名时才填 `repo`，例如 `https://github.com/acme/order-service/pull/88` → `acme/order-service`。猜不出的不填。

**每日上限：不设。** 先试运行，噪声多再定（第 15 节第 6 项）。

### 8.2 分诊（只放在 `butler-triage` 技能里，管家会话执行）

管家对每条待分诊的候选，按下面的顺序判断，命中一条就停：

```mermaid
flowchart TD
  C["一条候选"] --> K{"kind=结果证据?"}
  K -->|"是"| K2{"满足关闭标准且证据明确?"}
  K2 -->|"是"| CL["todo close --by 自动；route=关闭待办"]
  K2 -->|"否"| DR["route=丢弃；留给可能已处理兜底"]
  K -->|"否"| D{"看板或我的待办里已有同一件事?"}
  D -->|"是"| M["并入：board set 补进展或 todo append；route=并入"]
  D -->|"否"| O{"必须我本人做?"}
  O -->|"是"| U["todo add --from-candidate；route=我的待办"]
  O -->|"否"| B{"有 Bot 能做且验收标准说得清?"}
  B -->|"是"| G["route=交给 Bot，按第 8.3 节定授权级别"]
  B -->|"否"| U
```

**同一件事**的判定，满足任一条即可：

- key 相同：来源消息、话题、PR、工单号一致。
- 回复或引用了已有事项的来源消息，或在同一个话题里。
- 指向同一个对象：同一个工单、MR、文档，或同一个仓库里的同一件事。
- 同一个提出人在继续说同一件事（"再催一下""审批人改成你了"）。

跨群也按这几条判定。管家能看到全部候选和整个看板，所以不会为同一件事建两个群。拿不准时按"已有"处理，追加到已有事项的进展里：这样做的代价比多建一个群小。

**必须我本人做的**：

- 审批；
- 需求决策；
- 技术方案的定稿和取舍；
- 需要我的账号或设备的操作；
- 对外承诺。

**交给 Bot 时去哪**：前一步能办就不往下走。没有 `repo` 的候选跳过第 2、3 步。

| 顺序 | 条件 | 做法 | 数据来源 |
| --- | --- | --- | --- |
| 1 就地处理 | 源群里有管家且是 Bot 群 | 在源群 `botmux send --mention` 对应的 Bot | `butler members` 的 `self_bot_in_group`、`is_bot_group` |
| 2 并入已有群 | 看板上有同一仓库、还在进行中的事项 | 在那一项的工作群推进，挂上新的来源 | `botmux board list --json` 的 repo 和 chat 关联 |
| 3 项目群开话题 | 这个仓库在项目群表里，且是话题群 | `botmux send --chat-id 项目群 --top-level`，key 用来源消息的 `msg:om_x100b5a02`，新话题用 `--link thread=oc_8a2c64f1/omt_1a7c3e09` 挂上 | `butler projects --repo`。话题 ID 的取法：`butler messages oc_8a2c64f1` 读出的消息里，找 sender 是管家、create_time 不早于发送时刻的第一条，取它的 `thread_id`；`botmux send` 若返回 message_id，就直接按它匹配。拿不到时只挂 `--link chat=oc_8a2c64f1`（第 15 节第 10 项） |
| 4 新建群 | 前三步都不行，且需要多个 Bot 协作或长期隔离 | `butler group create`（第 7.9 节） | — |

普通真人群里冒出来的事，不拉管家进那个群，按第 2～4 步移出去办。办完需要在原群回话时，管家在汇总里写好建议的回复，由我自己去发。只有我在推进标准里授权过的某类回复，且管家本来就在那个群里时，才由管家发。

**每轮结束**：先执行 `butler log`。汇总里的看板链接用 `botmux board list` 输出的 appLink（飞书侧栏打开，`src/core/decision-board/model.ts` 的 `sidebarAppLink`），不写本机地址。这要求 botmux 开了远程访问或飞书 H5 免登；没开时只写「#15 见看板」。本轮有新增的我的待办、新的待拍板、新的默认同意时，在管家群发一条汇总：

```text
@马跃 本轮管家汇总（12-21 14:00）
要你做（2）：
- [审批] 审批 DDL 工单 DB-8812，今晚上线 · 支付中台研发群 · T3a9f0c
- [技术方案] 定发布手册回滚一节，月底前 · SRE 群 · T81c2d4
默认同意，12-21 18:00 执行，回复「停 #15」取消（1）：
- #15 给 order-service 补幂等单测（交给 Beta，在订单服务项目群开话题）
已自动关闭（1）：
- T5b7e21 评审消息平台选型 · 依据：张敏「评审通过，文档定稿了」
可能已处理（7 天没动静）（1）：
- T0c9a33 回复退款对账口径，回复「完成 T0c9a33」关闭
顺手看看：
- 赵磊问脚本放哪了 · 支付中台研发群
#15 看板：https://applink.feishu.cn/client/web_url/open?mode=sidebar-semi&min_width=350&width=800&max_width=1200&reload=false&url=https%3A%2F%2Fbotmux.acme.dev%2Fboard%2Fcli_a5c7e9f1b3%2F15
```

### 8.3 授权级别（只放在 `steward-guide.md` 里）

| 级别 | 例子 | 管家怎么做 | 看板 |
| --- | --- | --- | --- |
| 直接办 | 催 Bot 继续；答复 Bot 问的、看板或历史里有答案的问题；补测试、修 lint、整理资料；派给 Bot 能力表里勾了「可自动派活」的 Bot | 直接执行，汇总里不单独列 | active |
| 默认同意 | 开一个新的开发任务；新建群；派给没勾「可自动派活」的 Bot | 写看板，汇总里列出；到点 closeHints 提示「该看一眼」，管家核对我没说停就执行 | active |
| 必须批准 | 技术方案取舍；生产发布、删数据、改权限和密钥、花钱、对外发送；推翻我以前的决定 | `board set --state decide --ask … --option … --recommend …`，botmux 推送拍板卡片 | decide |

默认同意的看板写法：

```text
botmux board set 15 --stage "默认同意·12-21 18:00 执行" --next-check 2026-12-21T18:00+08:00
```

执行时间默认是现在加 `default_consent_hours`。落在 21:00 之后或周末的，顺延到下个工作日 10:00，写带时区的绝对时间，例如 `--next-check 2026-12-28T10:00+08:00`。

拿不准级别时，往高一级算。botmux 预置规则里"卡在 owner 本人的事一律写 decide"（`GUIDE_PRESET_ZH`），和这里的「必须批准」一致。

### 8.4 工作群会话（`butler-group` 技能）

工作群会话只在被 @ 时工作，上下文只有本群这一件事。被 @ 时：

1. `botmux board list --json`，找到关联本群的事项，再 `board show`。
2. 按下表处理：

| 情况 | 动作 | 级别 |
| --- | --- | --- |
| Bot 问的问题，答案在看板、本群历史或推进标准里 | 直接答复 | 直接办 |
| Bot 在等方案取舍或高危操作的许可 | `board set --state decide` | 必须批准 |
| 需要别的群的信息，或会影响别的事项 | `board set --note "需要跨群：…"`，交给管家巡检 | — |
| Bot 交付，且对得上验收标准 | `board set --state accept --progress …` | — |

推进的约束沿用 botmux 预置规则：

- 一条消息只 @ 一个 Bot；
- 对方正在工作就先不发；
- 催过且对方没有新进展的，不重复催。

工作群会话有三条限制：不能建群、不能给别的群发消息、不能新建看板项。这三条写在 `butler-group` 技能里，属于软约束：botmux 不按会话限制 `botmux send --chat-id`。普通会话里没有找到这项检查，只有沙箱会话检查，见 `src/core/sandbox-send-route.ts`。

## 9. 分情况处理

| 情况 | 触发 | 处理 | 结果 |
| --- | --- | --- | --- |
| 我的用户授权不可用 | `butler scan` 报 `auth_required`（第 7.14 节） | 本轮停。管家执行第 10 节那条 `botmux auth request` 命令，授权链接由 botmux 私聊发给我 | 授权后下一轮恢复 |
| 某个群读不了 | `messages` 报 `lark_error` | 这个群不推进水位线，写进运行日志 | 下一轮重读 |
| 子代理出错 | 交回 `ok: false` | 同上；已写的候选按 candidate_id 去重 | 不丢、不重 |
| 托管的工作群又被扫到 | 源群关联了 active / waiting / decide 的看板项 | 子代理只写结果证据（第 8.1 节规则一） | 不记两本账 |
| 同一件事出现在两个群 | 两条候选的 key 或对象相同 | 第二条并入第一条的看板项 | 一个群、一个看板项 |
| 管家判断失误，要再建一个群 | `butler group create` 发现 key 已有群 | 报 `already_has_group`，管家改走并入 | 不建 |
| 建群部分成功 | `create-group` 拿到 chat_id，但拉人或开工失败 | 算建成，告警进 `warnings`，管家在新群里补发任务 | 不重建 |
| 今天建群已到上限 | `group_limit` | 这件事写 decide，问我要不要今天建 | 我定 |
| 默认同意到点 | closeHints 提示「该看一眼」 | 管家核对管家群和看板，我没说停就执行 | — |
| 我叫停 | 我在管家群说「停 #15」 | `board set 15 --state closed --note "我叫停"` | 不执行 |
| 我重开一条自动关闭的待办 | 我说「重开 T5b7e21」 | `butler todo reopen T5b7e21`，以后不再自动关闭 | — |
| 证据不在飞书里 | 待办 7 天没动静 | 汇总「可能已处理」里提示一次；我回复「完成 T0c9a33」就执行 `todo close --by 手动` | — |
| 工作群会话发现跨群的事 | — | 写看板 note，等管家巡检 | 巡检时处理 |
| 管家被移出工作群 | `botmux send` 失败 | `board set --state decide --ask "管家不在 oc_51ac9e07 里，要不要拉回来"` | 我定 |
| 管家会话上下文太长 | 多轮之后 | 以看板为准；配 botmux 的空闲自动压缩（`idleAutoCompact`） | — |
| 老表格缺新表或新列 | 用到它的命令报 `config_incomplete` | `butler-setup` 引导执行 `butler init` 补齐；`scan`、`messages` 不受影响（第 7.13 节） | — |

## 10. 改名迁移

| 项 | 改前 | 改后 |
| --- | --- | --- |
| 插件目录 | `plugins/feishu-inbox` | `plugins/butler`（`git mv`） |
| 插件名、版本 | `feishu-inbox` | `butler`，0.2.0 |
| 命令 | `feishu-inbox` | `butler`；保留 `bin/feishu-inbox` 一个版本，转调并提示改名 |
| 配置 | `~/.config/feishu-inbox/config.json` | `~/.config/butler/config.json`，首次运行自动复制 |
| 环境变量 | `FEISHU_INBOX_CONFIG`、`FEISHU_INBOX_BASE`、`FEISHU_INBOX_LARK_BIN` | `BUTLER_CONFIG`、`BUTLER_BASE`、`BUTLER_LARK_BIN`，旧变量兜底 |
| 管家表格 | 「群消息助理」 | 已有的不改名；新建的叫「数字人管家」；`butler init` 补候选表、Bot 能力表、项目群表 |
| 技能 | 五个 feishu-* 技能 | 第 6.1 节的五个 butler-* 技能 |
| 运行方式 | 本机 cron 跑 `claude -p "/feishu-inbox-run"` | 管家群定时任务；本机 cron 删掉 |
| marketplace.json、根 README | feishu-inbox 一节 | 改为 butler，写明依赖 botmux 管家 |

给管家 Bot 应用申请的用户授权 scope：沿用 feishu-inbox README 的清单，去掉只给 `push` 用的应用身份权限。管家会话里执行：

```bash
botmux auth request --scope "im:chat:read im:chat.members:read im:message:readonly im:message.group_msg:get_as_user base:app:create base:table:read base:table:create base:table:update base:field:read base:field:create base:field:update base:view:write_only base:record:read base:record:create base:record:update" --json
```

`im:message.group_msg:get_as_user` 是敏感权限，可能要管理员审批。

升级顺序（`butler-setup` 按此引导）：

1. 在管家 Bot 的 Claude Code 里装 butler 插件。
2. 在管家会话里申请上面的授权。
3. 在管家会话里执行 `butler init`，复用或新建管家表格。`init` 记下的 open_id 必须是我在管家应用下的 open_id，所以 `init` 要在管家会话里跑，不能在本机跑。能不能拿到这个 open_id 见第 15 节第 11 项。
4. 在 Bot 能力表、项目群表里登记。
5. 在 Dashboard 开管家，追加推进标准（第 7.15 节）。
6. 在管家群让管家建发现和巡检两条任务（第 7.16 节）。
7. 删掉本机 cron。

## 11. 性能设计

没有性能风险：

- **一轮的量**：扫描最多 30 个群（`max_chats`），每群最多读 500 条消息，子代理最多同时 3 个。
- **管家会话读的量**：只读候选，按一轮几十条、每条一两百字估算，约一万字以内。
- **表和看板**：候选表一天几十行，看板在百项量级，都按全表读。
- **建群检查**：`board show`、`board list --json`、`groups.json` 各读一次。

## 12. 影响范围与风险

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| 授权级别、"工作群会话不跨群"等规则只写在提示词里 | 管家判断失误时可能越权，比如直接发版 | 最难撤回的建群写死在 `butler group create` 里；高危操作沿用 botmux 预置"没写推进标准不合并、不发版、不删除"；被派活的 Bot 自己也有确认机制 |
| 管家绕过 `butler group create` 直接建群 | 群变多 | 推进标准写明；汇总里列出本轮新建的群，我能看到 |
| 依赖 botmux 版本 | 看板命令、管家配置项变了会坏 | 设计按 2026-12-21 的主干核对；`butler-setup` 检查 `botmux board guide` 能用 |
| 管家会话上下文膨胀 | 判断变慢、变差 | 子代理初筛；看板做记忆；空闲自动压缩 |
| 以我的身份读所有群 | 合规 | 只读不发；随时可以拉黑；以我的身份发言一律由我自己来 |
| 删除 `push` | 管家不在的 Bot 群，没法再原地推进 | 按第 8.2 节移到工作群或项目群去办 |
| 老用户的 open_id 是本机应用下的 | 换到管家应用后 `from_me`、`mentions_me` 判断失效 | 升级时在管家会话里重跑 `butler init`（第 10 节第 3 步） |

## 13. 验证方式

- **单元测试**（`plugins/butler/test/`）：
  - candidate_id 的算法和去重；`resolve` 只能改一次。
  - `todo close` 在禁止自动关闭时报错。
  - `group create` 的五项检查和部分成功；`botmux` 用 mock。
  - `requireConfig` 只查老表老列。
  - `skipMissing` 缺列时的返回。
  - `ignore` 处理多行。
  - `from_bot` 判定。
  - `patrol mark` 只能往后推；`messages --board` 无记录时从看板项创建时间读起。
  - 含 `No current requesting user`、含 `botmux auth request` 的两种报错都转 `auth_required`，其他仍是 `lark_error`。
- **初筛样例集**：第 8.1 节每张表的每一行都写成一个样例。用子代理跑一遍，比对四项：记不记、类型、重要性、结果证据算不算数。
- **端到端**：需要在我本机的 botmux 上跑，云端容器没有 botmux 和飞书授权。准备环境：给一个测试 Bot 开管家，建一个只有我和管家的管家群、一个 Bot 群、一个有测试同事的普通群。然后依次验证：
  1. 普通群里发「@我 DDL 工单 X 今晚审批」，跑一次发现：候选表多一行，我的待办多一行，汇总里出现。
  2. 再发审批通过通知加确认：下一轮自动关闭。
  3. Bot 群里让 Beta 停在一半：管家就地 @ 它继续。
  4. 造一个需要建群的开发任务：走默认同意，到点建群，看板变成 active，下一次巡检能看到它的进展。
  5. 同一件事在另一个群再提一次：并入，不建第二个群。
  6. 让 Bot 问一个方案取舍：看板变成 decide，管家群出现卡片，点选后管家执行。
  7. 在看板上验收：管家改成 done。

## 14. 实施步骤

1. 实测第 15 节第 1～4 项，结论写回本文档。
2. 改名迁移，跑通原有测试。
3. 删除 profile、digest、push 和对应的技能、模板列；改 `TABLE_KEYS` 和 `requireConfig`。
4. 新增候选表和 `candidate` 命令，`todo` 的新子命令，`messages` 加 `from_bot`，`commit` 自动建行，`log` 新字段，`lark.js` 识别授权缺失。
5. 新增 `group create`、`projects`、`patrol mark` 和 `messages --board`。
6. 写五个技能和 `steward-guide.md`。
7. 端到端测试，然后试运行 2 周。观察候选数、丢弃数、我的待办数、建群数，再调门槛、授权级别和试运行初值。
8. 改 marketplace.json 和 README。

## 15. 待确认项

| # | 问题 | 影响 | 怎么验证 |
| --- | --- | --- | --- |
| 1 | 我在管家群建的静默任务，回合里 `lark-cli --as user` 能否用我的授权，读我所在、管家不在的群 | 第 5.2 节方案 A 依赖它；不行就换方案 B（本机 cron + `/api/trigger`） | 在管家群建一个静默任务，执行 `lark-cli im chats list --as user`，并读一个管家不在的群，确认不报 `No current requesting user` |
| 2 | 管家 Bot 应用能否拿到 `im:message.group_msg:get_as_user` 等读群消息的用户 scope | 发现依赖它；这是敏感权限，可能要管理员审批 | 执行第 10 节的 `botmux auth request` |
| 3 | 无人回合（发现、巡检）能否 `botmux schedule add` | 按文档预计不行（新建任务要求本轮有真人发送者），所以主方案不依赖它；若以后要给工作群单独建任务，只能由我在管家群发消息的真人回合去建 | 在发现任务的回合里执行一次，看是否被拒 |
| 4 | `create-group` 建的群，我是否确实被拉进群，以我的身份能读到群消息 | 巡检推进（第 5.4 节）用 `butler messages` 读工作群，依赖它 | 用 `butler group create` 建一个测试群，再执行 `butler messages oc_51ac9e07 --out /tmp/butler/t.json` |
| 5 | 飞书的引用回复、话题回复是否都带 `parent_id`、`thread_id` | "同一件事"的判定依赖它 | 在测试群里分别引用和话题回复，看 `butler messages` 输出的 `reply_to`、`thread_id` |
| 6 | 噪声是否够低，试运行初值是否合适 | 不设每日上限；门槛过严会漏事，过松仍然吵。试运行初值：发现每小时、巡检每 2 小时、子代理并发 3、默认同意 4 小时、每天建群 3 个、进行中 10 件、顺手看看 5 条 | 试运行 2 周，按运行日志的计数决定是否加上限、收紧门槛或调整初值 |
| 7 | 管家会话多轮后上下文的实际增长 | 分诊质量 | 试运行期间观察，必要时缩短空闲自动压缩的间隔 |
| 8 | 缺 scope 或没授权时，lark-cli 在 botmux 会话里的报错原文 | 第 7.14 节按原文识别 `auth_required` | 在管家会话里去掉一个 scope 后执行 `butler scan`，记下 stderr |
| 9 | `botmux send` 跨群默认带 `--follow-thread-at`，Beta 回复管家的消息进哪个会话 | 图 2 里谁来接 Beta 的回复 | 管家会话向普通群、话题群各发一条 @Beta，让 Beta @管家回复，看回复进了管家会话还是工作群会话 |
| 10 | `botmux send --top-level` 在项目群开的话题，能否拿到话题 ID（`omt_`）；`botmux send` 是否返回 message_id | 看板的 thread 关联 | 发一条后看 send 的输出，再执行 `butler messages oc_8a2c64f1`，按第 8.2 节的规则找到这条，看有没有 `thread_id` |
| 11 | 在管家会话里执行 `lark-cli auth status`，能否拿到我在管家应用下的 open_id | `butler init` 记下的 open_id 决定 `from_me`、`mentions_me` 的判断 | 让管家执行一次，把结果和消息里我的 `sender_id` 比对；不行就给 `init` 加 `--open-id` 参数手工填写 |
