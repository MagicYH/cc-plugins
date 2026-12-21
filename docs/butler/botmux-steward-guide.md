# botmux 管家与决策看板使用指南

> 依据：deepcoldy/botmux 主干 `7ca60df`（2026-12）的源码和文档站中文文档。文档和代码不一致时以代码为准，文中用「代码为准」标出。
> 文中的 App ID、群 ID、open_id、PR 编号是示例值，换成你自己的即可。

## 结论

- **管家是什么**：把本机一个飞书 Bot 设成「管家」后，它在**管家群**里接你交代的开发任务，用自己的 Bot 身份去各个群推进，把需要你拍板的事写到**决策看板**。你在看板网页、飞书卡片或本机命令行拍板，决定合成一轮消息送回管家会话，管家执行后把结果写回看板。
- **适合做**：跟进跨多个群、多个 PR 的开发任务；催办其他 Bot；定时巡检、收口已办完的事；把「要你定」的事整理成带选项、后果和推荐的待拍板项。
- **不做**：没写推进标准时，不替你合并、关闭、发版、部署、删除；不当工作流节点或编排 Bot；不自动发现你所有群里的新待办（巡检只看看板已关联的群和会话、你名下 7 天内的 PR）。
- **开启只需两步**：Dashboard → Bot 配置 → 管家 → 打开「设为管家」并选管家群；或在飞书里发 `/botconfig set steward {"enabled":true,"chatId":"oc_5b1e9c27a4d3f860"}`。其他 Bot 要接收管家的 @，飞书开放平台需开通 `im:message.group_at_msg.include_bot:readonly`，botmux 里需给管家对话授权。
- **和秘书（secretary-v2）是两套独立系统**，账本和规则互不相通，建议只开一个。

---

## 1. 管家在 botmux 里的位置

```mermaid
flowchart LR
  owner["你（owner）"] -->|在管家群交代任务| sc["管家群会话<br/>（管家 Bot 的 chat 级会话）"]
  sc -->|botmux board add/set| board[("决策看板<br/>decision-board.sqlite")]
  sc -->|botmux send --chat-id 群 --top-level --mention 对方Bot| g1["任务群 / PR 评审群<br/>（其他 Bot 的会话）"]
  g1 -.->|话题里 @ 管家的回复<br/>跨群发送默认跟随回源会话| sc
  board -->|状态变为 decide| card["管家群里的拍板卡片"]
  owner -->|看板网页 / 卡片 / owner-board decide| batch["决定批次"]
  batch -->|一条消息 = 一轮| sc
  sched["定时任务（--silent）"] -->|【决策看板 · 巡检】| sc
  sweep["daemon 每 5 分钟后台巡检<br/>（closeHints，不调模型）"] -->|决策看板 · 提示| sc
```

几个关键事实：

| 事实 | 依据 |
|---|---|
| 看板只有管家 Bot 的 daemon 写，整机一个 SQLite，按管家 App ID 分区 | 设计文档第 2 节 |
| 管家的规则只在**管家群**常驻一行提示 `<botmux_steward>`，正文要它自己跑 `botmux board guide` 读 | `renderStewardHintBlock`（model.ts） |
| 管家 Bot 在任何群的活跃会话都能调 `botmux board`，不限管家群（个人助理模式会话除外） | 代码为准：`/api/sessions/:id/decision-board` 只校验会话属于本 Bot、Bot 开了管家 |
| 会话按「Bot × 群/话题」划分。同一个管家 Bot 在管家群和任务群里是两个会话，上下文不通 | session-model.md |
| Bot 自己发的消息不会唤醒自己（只有自己发的 `/close` 例外） | event-dispatcher.ts 的 `isSelfMessage` 分支 |

---

## 2. 开启

### 2.1 Dashboard

1. Dashboard → **Bot 配置** → 选中要当管家的 Bot → 「会话」分类里的 **管家** 分组。
2. 打开 **设为管家**，在 **管家所在群** 里选一个群。
3. 侧边栏出现「**决策看板**」。

配置保存后立即生效（`bot-config-store.ts` 里 steward 的 `effect: 'immediate'`）。只开开关、没选群时，看板可读写，但提交的决定没有地方投递，拍板卡片、后台巡检提示也不会发（`stewardReady` 要求开关和群都有）。

### 2.2 `/botconfig set steward`

在飞书里对管家 Bot 发（需要操作权）：

```text
/botconfig set steward {"enabled":true,"chatId":"oc_5b1e9c27a4d3f860"}
/botconfig set steward {"enabled":true,"chatId":"oc_5b1e9c27a4d3f860","closeHints":true,"guideMode":"append","guideText":"推进标准：……"}
/botconfig set steward {"enabled":true,"chatId":"oc_5b1e9c27a4d3f860","decisionCards":false}
/botconfig unset steward
```

`unset` 关掉管家，看板数据保留。JSON 里出现未知字段会被整段拒绝。

全部配置项（代码为准，`normalizeStewardConfig`）：

| 字段 | 类型 / 取值 | 默认 | 作用 |
|---|---|---|---|
| `enabled` | 布尔 | `false` | 设为管家。开了才能用 `botmux board`，且不再被分配工作流节点 |
| `chatId` | `oc_` 开头 | 无 | 管家群：你交代任务的地方，批次和拍板卡片也送到这里 |
| `guideMode` | `append` / `replace` | `append` | 自定义规则追加在预置后，或整段替换预置 |
| `guideText` | 字符串，≤ 20000 字 | 无 | 自定义规则。`replace` 时必填 |
| `decisionCards` | 布尔 | `true` | 事项进入待拍板时在管家群发拍板卡片 |
| `autoJoinNewGroups` | 布尔 | `true` | botmux 建新群时，新群里有管家的 owner 就把管家一起拉进去 |
| `autoJoinSoloGroups` | 布尔 | `false` | 只有一人一 Bot 的新群也带管家（需上一项开着） |
| `closeHints` | 布尔 | `false` | daemon 每 5 分钟检查可关、可推进、过复查时间的事项并提示管家 |
| `taskHints` | 布尔 | `false` | 事项关联的群里有一轮交付、举手或中断时提示管家。**文档站未写，代码里有** |
| `vars` | 对象，≤ 20 个键，值 ≤ 2000 字 | 无 | 规则模板变量，在规则里写 `{{键名}}` |
| `ownerSendSignature` | 字符串 | 无 | 管家经 Lark 用户桥以 owner 身份发消息时自动追加的签名。文档站未写 |
| `taskBoardCard` / `dispatchChatId` / `workerBot` | 布尔 / `oc_` / `cli_` | 关 / 无 / 无 | 「私聊需求入口」模式：私聊里提需求，管家去派活群建话题交给接活 Bot，私聊底部常驻任务卡片 |
| `boardSyncHook` | 布尔 | `false` | Antigravity 回合内同步看板 |
| `boardCard` | 对象 | 无 | 卡片跳转方式等细节，不常用 |

### 2.3 管家群怎么选

- **建议**：一个只有你和管家 Bot 两个成员的**普通群**。这种群不用 @ 就能对话，批次固定落进同一个 chat 级会话，管家的记忆以看板为准，`/clear` 后也不丢。
- 选了话题群也能用，但每批决定会作为一个新话题发出。
- 群里别再放第二个 Bot：两个 Bot 时你每句话都得 @ 管家。

### 2.4 飞书开放平台和 botmux 授权

管家默认以自己的 Bot 身份到别的群 @ 其他 Bot 推进。要让对方 Bot 收得到：

| 在哪 | 做什么 | 说明 |
|---|---|---|
| 飞书开放平台，**对方 Bot** 的应用 | 开通「获取群组中其他机器人和用户 @ 当前机器人的消息」，scope 为 `im:message.group_at_msg.include_bot:readonly`，并发布版本 | 没开时飞书不推跨 Bot 的 @ 事件，表现是「管家 @ 了对方没反应」。botmux 启动自检缺这项会私信管理员 |
| botmux，**对方 Bot** 一侧 | 给管家 Bot 对话授权 | 同机、同 owner 的 Bot 默认互信（`trustSameOwnerBots`），不用授权；否则用 `botmux grant chat --bot cli_3e7a91c4d2b05f68 --chat-id oc_c84d20e7f1a95b36 --subject-bot cli_a8f2e61b3c9d4007`（接收方是对方 Bot，被授权的是管家） |
| 飞书开放平台，**管家 Bot** 的应用 | 有通讯录读取权限（`contact:user.base:readonly`） | 「拉新群时带上管家」要把 owner 换成 union_id 比对，换不出来就不带 |
| 群成员 | 管家 Bot 本身要在目标群里 | botmux 建的新群默认带上它（见第 8 节）；已有群要手动拉 |

---

## 3. 日常用法：完整走一遍

```mermaid
sequenceDiagram
  autonumber
  participant O as 你
  participant S as 管家（管家群会话）
  participant B as 决策看板
  participant D as CodexDev（任务群会话）
  O->>S: 在管家群：跟进 PR 5841，评审意见改完后告诉我能不能合
  S->>B: board add（key=pr:deepcoldy/botmux#5841，挂任务群和 PR，active）
  S->>D: send --chat-id 任务群 --top-level --mention CodexDev
  D-->>S: 话题里 @ 管家：意见已改，测试通过，但有个默认开关要你定
  S->>B: board set --state decide --ask --option A/B --recommend A
  B-->>O: 管家群出现拍板卡片
  O->>B: 卡片点 A（或网页提交 / owner-board decide）
  B->>S: 【决策看板 · 批次 #8】一轮消息
  S->>D: 按 A 推进
  S->>B: board history --handled "已按 A 执行，结果……"
```

下面按真实命令展开。示例值：管家 Bot `cli_a8f2e61b3c9d4007`，管家群 `oc_5b1e9c27a4d3f860`，任务群 `oc_c84d20e7f1a95b36`，开发 Bot CodexDev 在管家视角下的 open_id 是 `ou_2d7c19e8a4b0f6c3`。

**① 你在管家群交代**（不用 @，群里只有你和管家）：

```text
跟进 deepcoldy/botmux#5841，在「schedule 硬化」群里，CodexDev 在改评审意见。改完告诉我能不能合。
```

**② 管家开工先读规则和待办，再建项**：

```bash
botmux board guide
botmux board pending
botmux board add "PR #5841 schedule talker 复核硬化" \
  --key pr:deepcoldy/botmux#5841 \
  --link chat=oc_c84d20e7f1a95b36 --link pr=deepcoldy/botmux#5841 \
  --state active --stage 在修 --repo deepcoldy/botmux \
  --summary "评审意见在改，改完判断能否合入" \
  --step "改评审意见=active" --step "跑测试" --step "合入判断"
```

`--link chat=` 写入前 daemon 会用本机 Bot 凭据查群，查到就用群名当标签；查不到拒绝写入。

**③ 管家去任务群推进**：

```bash
botmux send --chat-id oc_c84d20e7f1a95b36 --top-level \
  --mention ou_2d7c19e8a4b0f6c3:CodexDev "评审意见改完后在本话题 @ 我，附测试结果。"
botmux board set 12 --note "已在任务群催 CodexDev，等它回"
```

跨群发送默认开启「跟随话题」：对方在这条消息的话题里 @ 管家，回复会回到管家群会话（`--follow-thread-at` 跨群默认开）。

**④ 遇到要你定的事，管家改成待拍板**：

```bash
botmux board set 12 --state decide \
  --ask "新开关 talkerRecheck 默认开还是关？" \
  --option "A=默认关 → 老用户行为不变，新功能要手动开" \
  --option "B=默认开 → 所有 Bot 立即生效，可能多一次身份查询" \
  --recommend A --reason "改默认开关属于需要你定的事，先关更稳"
botmux board attach 12 explainer.html --note "改前改后对比"
botmux send --attention=decision --mention-back "#12 要你定 talkerRecheck 默认值，看卡片"
botmux board history 12 "已报 owner" --receipt
```

`decisionCards` 开着（默认）时，状态一变成 decide，管家群里自动出现这一项的拍板卡片，之后原地更新。

**⑤ 你拍板，三种方式任选**：

| 方式 | 做法 | 特点 |
|---|---|---|
| 飞书卡片 | 点选项按钮，可在说明框补一句 | 只有管家 Bot 的 owner 能点；这一项单独成一批，立即送达 |
| 看板网页 | 写决定、贴图（每项最多 8 张，单张 ≤ 10MB），点「提交 N 项决定」 | 草稿存服务端；多项合成一个批次、一轮消息 |
| 本机命令行 | 见下 | 输出 JSON；不能在 botmux 会话里跑 |

```bash
botmux owner-board boards
botmux owner-board list --bot cli_a8f2e61b3c9d4007
botmux owner-board decide --bot cli_a8f2e61b3c9d4007 12 \
  --ask-key 3b8e0f4a91c2 --request-id decide-12-20261221a \
  --choice A --text "先默认关，下个版本再评估"
```

`3b8e0f4a91c2` 是示例，`--ask-key` 必须取 `list` / `show` 输出里这一项的 `askKey` 原值（12 位十六进制，由问题、选项、推荐算出）；管家之后改过问题、选项或状态会被拒（`ask_changed`），刷新后重交。同一项先后提交多次时**以后提交的为准**。

**⑥ 管家收到批次，执行并写回**：

```text
【决策看板 · 批次 #8】… 提交了 1 项决定。按 `botmux board guide` 里「执行决定」一节逐项执行……
#12 PR #5841 schedule talker 复核硬化（待拍板·在修）
  选：A（管家推荐）
  说明：先默认关，下个版本再评估
```

```bash
botmux board show 12
botmux send --chat-id oc_c84d20e7f1a95b36 --top-level --mention ou_2d7c19e8a4b0f6c3:CodexDev "按默认关处理，改完 push。"
botmux board history 12 --handled "已通知 CodexDev 按默认关修改"
botmux board set 12 --state active --stage 在修 --step-status "改评审意见=done" --step-status "跑测试=active"
```

PR 合入后：`botmux board set 12 --state done --note "已合入"`。

投递失败时，看板「最近提交」显示原因，可点「重新投递」；daemon 重启后会自动补投没送达的批次。

---

## 4. 看板事项

### 4.1 状态

只有 6 个状态。更细的流程词（在审、在修、可合、等作者）写进自由文本 `--stage`。

| 状态 | 中文 | 什么时候用 | 出现在哪个视图 |
|---|---|---|---|
| `decide` | 待拍板 | 要你选方向、在方案间取舍、改默认值、新建资源、亲手解锁（2FA、审批、授权）；不可逆或会推翻你以前决定的事 | 待你拍板 |
| `accept` | 待验收 | 已交付，等你核对验收。不要升成 decide | 待你拍板 |
| `active` | 进行中 | 已派活、在推进 | 进行中 |
| `waiting` | 等待中 | **只**用于等外部第三方（PR 作者、评审、外部团队）、等前置依赖，或你明确要求延后且当下没有你的待办。要写 `--waiting-on` 和 `--next-check` | 进行中 |
| `done` | 已完成 | 办完 | 全部 |
| `closed` | 已关闭 | 不做了 | 全部 |

```mermaid
stateDiagram-v2
  [*] --> active: board add
  active --> decide: 卡在你身上
  active --> waiting: 等外部或依赖
  waiting --> active: 依赖结束 / 到复查时间
  waiting --> decide: 巡检发现其实卡在你
  active --> accept: 已交付待验收
  decide --> active: 批次执行完
  accept --> done: 你验收
  accept --> active: 验收不通过
  active --> done
  active --> closed
  done --> active: 只能 board set 重开
  closed --> active: 只能 board set 重开
```

预置规则里的硬边界：卡在你本人的事**必须**是 decide，不能放进 waiting 靠 `--next-check` 反复顺延。decide 进「待你拍板」并发卡片，waiting 不会。

### 4.2 去重键 `--key`

同一个 key 再 `board add` 等于更新那一项；那一项已是 done / closed 时拒绝（`item_ended`，409），防止巡检把旧事翻回来。确实要重开用 `board set`。

预置规则约定 key 和原文来源一一对应：

| 原文 | 关联写法 | key |
|---|---|---|
| 飞书话题 | `--link thread=oc_c84d20e7f1a95b36/omt_1a2b3c4d5e6f` | `thread:omt_1a2b3c4d5e6f` |
| 单条消息 | `--link url=<这条消息的飞书链接>` | `msg:om_x100b4f2e8a7c` （消息 ID，不用链接） |
| botmux 会话 | `--link session=8c0f4e2a-91d3-4b7e-a5c6-2f1d9e3b7a40` | `session:8c0f4e2a-91d3-4b7e-a5c6-2f1d9e3b7a40` |
| PR / issue | `--link pr=deepcoldy/botmux#5841` | `pr:deepcoldy/botmux#5841` / `issue:deepcoldy/botmux#5790` |

私聊需求入口模式用的是 `topic:<根消息 om_>`。

### 4.3 关联、主群、依赖、关闭条件、复查时间、步骤

| 字段 | 写法 | 说明 |
|---|---|---|
| 关联 | `--link kind=ref[\|标签]`，kind 为 `pr` `issue` `commit` `chat` `thread` `session` `doc` `url` | 只追加，每项最多 32 条；删用 `set --unlink kind=ref`；`--unlink 旧 --link 新` 等于替换 |
| 必须带群 | `add` 必须有 `chat=` 或 `thread=`，否则写 `--no-chat "只有 issue，还没开工"` | 群查不到会拒绝，确要写上加 `--allow-unverified-chat`（标「未核实」） |
| 主群 | `--primary-chat oc_…` | 默认第一个群；看板「进群」打开它 |
| 父子 | `--parent 12`，`none` 取消 | 「它是我的一部分」；子任务都结束后父项标「可以收尾」 |
| 依赖 | `--depends-on 66,70`，`none` 清空 | 「等它先做完」，整组替换；不能依赖自己的上级 |
| 关闭条件 | `--close-when "pr:deepcoldy/botmux#5841 merged"` / `"item:66 done"` / `manual` / `auto` | 没写时挂了 PR 的项按「挂的 PR 全部合入」判断 |
| 复查时间 | `--next-check +2h` / `+3d` / `+1w` / `2026-12-23T09:30+08:00`，`none` 清空 | 过了时间没更新，后台巡检标「该看一眼」 |
| 在等谁 | `--waiting-on "PR 作者 改评审意见"` | 改成别的状态时自动清掉 |
| 步骤 | `--step "需求确认=done" --step "开发实现=active:正在补测试"`；局部 `set --step-status "开发实现=done"` | 最多 20 步，状态 pending / active / done / blocked / skipped |
| 待拍板 | `--ask … --option "A=做法 → 结果和风险" --recommend A --reason …` | 选项最多 8 个；卡片最多放 6 个按钮，超了只给看板链接 |

---

## 5. `botmux board` 速查

只能在**开了管家的 Bot 的会话里**运行（会话鉴权 IPC），沙箱会话也能用。编号写 `12` 或 `#12`，也可以写 key。所有子命令加 `--json` 输出 JSON。

| 子命令 | 参数 | 用途 | 示例 |
|---|---|---|---|
| `guide` | 无 | 打印管家规则（预置 + 自定义） | `botmux board guide` |
| `pending` | `--json` | 你已提交、管家还没标已执行的决定 | `botmux board pending` |
| `list` | `--view decide\|active\|all`（默认 all） | 列事项，带主群和飞书链接，标出「缺群」 | `botmux board list --view decide` |
| `show` | `<编号\|key>` | 一项的全部字段、关联、最近 30 条历史、未执行的决定 | `botmux board show pr:deepcoldy/botmux#5841` |
| `add` | `<标题>` + 字段 | 新建；同 key 已存在时按 set 更新（已结束的拒绝） | 见第 3 节 ② |
| `set` | `<编号\|key>` + 字段，另有 `--title` `--clear-ask` `--unlink` `--step-status` `--clear-steps` `--dismiss-hint` | 改字段，改状态和待拍板内容自动进历史 | `botmux board set 12 --state waiting --waiting-on "评审群" --next-check +2d` |
| `history` | `<编号\|key> <一句话>` `[--handled\|--receipt]` | 追加历史。`--handled`：这项最近一批决定已执行；`--receipt`：只记已上报，不改进展和未读 | `botmux board history 12 --handled "已按 A 执行"` |
| `attach` | `<编号\|key> <文件>...` `[--note]` | 附截图（png/jpg/gif/webp）或图文说明（单文件 `.html` ≤ 10MB；`.mp4`/`.webm` ≤ 50MB），一次最多 4 个说明页或视频 | `botmux board attach 12 shot.png explainer.html --note "复现与修复对比"` |

通用字段：`--key` `--state` `--stage` `--kind` `--repo` `--summary` `--progress` `--ask` `--option` `--recommend` `--reason` `--link` `--primary-chat` `--no-chat` `--allow-unverified-chat` `--close-when` `--depends-on` `--next-check` `--parent` `--waiting-on` `--step` `--steps-json` `--note`。

`.html` 说明页在看板上不跑脚本、不加载外链，图片要内嵌成 data URL：`echo "data:image/png;base64,$(base64 -w0 shot.png)"`。同名文件再附一次会替换旧版，旧版收进「历史版本」。

本机外部工具读看板用 `botmux owner-board`（`boards` / `list` / `show` / `decide`），鉴权用 `~/.botmux/.dashboard-secret`，只连 127.0.0.1；在 botmux 会话里（有 `BOTMUX_SESSION_ID`）运行 `decide` 会被拒绝，Agent 不能替你拍板。

---

## 6. 定时巡检

### 6.1 设置

在管家群里说「工作日每天 9:30 巡检一次」，管家会按预置规则建一条**静默**定时任务。等价命令：

```bash
botmux schedule add "30 9 * * 1-5" "【决策看板 · 巡检】按 botmux board guide 里「定时巡检」一节执行" --silent
```

管理：

```bash
botmux schedule list                       # 任务 ID 从这里看，下面的 3f8a1c6e 是示例
botmux schedule update 3f8a1c6e --schedule "every 2h"
botmux schedule pause 3f8a1c6e
botmux schedule resume 3f8a1c6e
botmux schedule run 3f8a1c6e
botmux schedule remove 3f8a1c6e
```

时区依次取 `BOTMUX_SCHEDULE_TIMEZONE`、全局 `scheduleTimeZone`、主机时区。主机在海外时先在 Dashboard「通用设置 → 定时任务 → 时区」设 `Asia/Shanghai`。只要法定工作日跑，加 `--calendar cn`。

### 6.2 巡检时管家做什么

巡检回合和批次落在同一个管家群会话，管家正在忙就排队。预置规则要求：

1. **先收口**：`board list --view decide` 和 `--view active` 的每一项核对现状（PR 合没合、关联群和会话的新进展）。办完的改 done / closed；有变化的更新进展；waiting 里其实卡在你的，改 decide 或 accept，不再顺延。
2. **再发现**：只看最近 7 天有动静的——你名下没完成的 PR（GitHub 账号取仓库 `git config user.name/email` 对应账号，用 `gh pr list --author …` 查），以及看板事项关联的群和会话里的新消息。更早的、看板上没有的不翻。
3. **写入规则**：每项带原文定位链接和按原文来源写的 key；找不到原文不写；已合、已关、已定的不写成待拍板。
4. **只报增量**：本轮新建和新转待拍板的汇总成一条 `botmux send --attention=decision --no-mention "…"`；没有增量不发消息。巡检回合没有触发消息的发送者，用 `--mention-back` 会被拒绝（exit 2），要 @ 你只能显式写 `--mention ou_9a3f5e0b7c1d2486`。

巡检**不会**扫你所有群：没挂到看板上的群里冒出的新待办，巡检看不到。

### 6.3 自动发现可以关的项（`closeHints`）

打开后，daemon 每 5 分钟检查一次看板，不调模型：

| 情况 | 提示 |
|---|---|
| 挂的 PR 全部合入（没写关闭条件时），或 `--close-when` 条件满足 | 建议关闭 |
| `--depends-on` 的事项都结束了；或判断关闭用的 PR 没合就关了 | 建议推进 |
| 过了 `--next-check`，之后这一项没有更新 | 该看一眼 |

- 只标提示、记历史，不改状态。一轮里新出现的提示合成一条「决策看板 · 提示」送进管家会话，同一条只发一次。
- 管家改状态或 `botmux board set 12 --dismiss-hint` 后收起。
- 查 PR 用本机 `GITHUB_TOKEN` / `GH_TOKEN` / `~/.botmux/.env` / `gh auth token`，都没有时匿名（每小时 60 次，整机共用）；开着的 PR 每 10 分钟最多查一次，合入后不再查。
- 设计文档第 11 节写「botmux 本身仍不调 GitHub API」，那是巡检功能的口径；后来加的 closeHints 会直接调 GitHub REST（`github-pr-state.ts`）。代码为准。

打开后，`botmux board guide` 里会多出「写清什么时候能收」一行和「收到提示」一节。

`taskHints`（文档站未写）：开着时，事项关联的群里一轮结束、举手或中断，会给管家发「决策看板 · 子任务」提示，规则里多一节「子任务结果」。

---

## 7. 自定义规则

### 7.1 append 和 replace

| 模式 | 效果（代码为准，`composeStewardGuide`） |
|---|---|
| `append`（默认） | 去掉预置末尾的「推进标准」占位节，接上标题「owner 的自定义规则（与上文冲突时以这里为准）」和你的文本 |
| `replace` | 只输出你的文本，预置全部丢掉。`guideText` 必填 |

- 预置随 botmux 升级更新，追加的内容不丢。一般用 append。
- 写了 `guideText` 后，「私聊需求入口」那一节不再自动插入（`custom ? '' : entry`）。
- 文本里的 `{{键名}}` 按 `vars` 替换；`{{派活群}}` `{{接活bot}}` `{{owner}}` 优先取 `dispatchChatId`、`workerBot`、owner open_id。没设置的变量原样保留，并在末尾提示「先问 owner」。

### 7.2 示例：写推进标准

没写推进标准时，管家只汇报和催办，不做不可逆操作。想让它多推进一步，就在 `guideText` 里写清楚「哪些可以直接做、哪些必须报」：

```text
推进标准：
1. 可以直接做：
   - 在关联群里催办、追问进展，同一件事 4 小时内不重复催。
   - CI 失败时把失败日志贴给对应开发 Bot，请它修。
   - 我已在看板上选过方案的，按方案推进到 PR 可合为止。
   - 评审通过、CI 全绿、改动只涉及 docs/ 或 test/ 的 PR：直接合入，合完写进历史。
2. 必须写成 decide：
   - 合入改动 src/ 的 PR、发版、部署、删分支、关 issue。
   - 改默认值或默认开关、新建仓库或群。
   - 需要拉新 Bot 进群或新建群协作的：给出群名、成员和首条消息草稿当选项。
3. 写成 accept：开发 Bot 声称完成、需要我看效果的。
4. 我说「先放一放」的：waiting + --next-check，写清在等什么。
```

设置：

```text
/botconfig set steward {"enabled":true,"chatId":"oc_5b1e9c27a4d3f860","guideMode":"append","guideText":"推进标准：\n1. 可以直接做：……"}
```

Dashboard 的管家分组里也能直接编辑，预置部分只读展示。改完让管家跑一次 `botmux board guide` 确认。

---

## 8. 拉新群时带上管家

管家要在群里发消息，得先在群里。开了管家后，botmux 所有建群入口（`/group`、私聊转出的会话群、`/fork --create`、`/relay --create`、Dashboard 建群、`botmux create-group`）统一走 `createGroupWithBots`，在这里判断要不要带管家：

| 条件 | 结果 |
|---|---|
| `enabled` 开、`autoJoinNewGroups` 没关 | 候选 |
| 新群成员或发起人里有管家的 owner（按 union_id 比对） | 带上 |
| 管家没配 owner（`allowedUsers` 空），或它的 daemon 还没换出 owner 的 union_id（刚启动、缺通讯录权限） | 不带 |
| 新群实际只有一人一 Bot（私聊转出的会话群、私聊里 `/group`、`/fork --create`、会议监听群） | 默认不带；`autoJoinSoloGroups: true` 才带 |
| 管家本来就在要拉的 Bot 里，或是 `apiOnly` Bot | 不重复加 / 不带 |
| 同机多人各有管家 | 只带 owner 在新群里的那个 |

- **静默进群**：加群前写一个 10 分钟有效的标记（`<数据目录>/steward-silent-joins/<管家 App ID>/<群 ID>`）。管家 daemon 收到这次入群事件时不发言、不开会话、不跑入群命令和钩子、不拉 owner、不自动开工，也不参与 oncall 绑定、角色套装和 kickoff。之后有人 @ 它才按平常规则回应。
- **一人一 Bot 的群为什么默认不带**：这类群靠「单人单 Bot 免 @」续话，多一个管家就成了两个 Bot，原来那个要 @ 才回。
- 拉管家失败不影响建群，只记日志；Dashboard 建群和 `botmux create-group` 会提示原因。
- 已有的群不会自动补拉管家，要手动加。

---

## 9. 管家的能力边界

| 问题 | 结论 | 依据 |
|---|---|---|
| 谁能写看板 | 写事项：只有管家 Bot 的会话（`botmux board`）。写决定：你（网页、卡片、`owner-board decide`）。其他 Bot、其他人的会话都写不了 | 会话鉴权 IPC；`owner-board decide` 拒绝在会话里运行 |
| 谁能看看板 | 能登录这台 Dashboard 的人。一台机器托管多人 Bot 时，管理员能看到所有人的看板 | 设计文档第 10 节拍板 2 |
| 管家在别的群里能写看板吗 | 能。管家 Bot 在任何群的活跃会话都能调 `botmux board`，但那些会话没有 `<botmux_steward>` 提示，不会主动去读规则 | 代码为准：IPC 路由不校验群 |
| 跨群发消息 | `botmux send --chat-id <群> --top-level` 发顶层，`--chat-id <群> --into <om_根消息>` 发进话题。话题会话里只写 `--chat-id` 不带 `--top-level`，消息会落回当前话题（secretary-v2 规则第 4 条明写；cli.ts 话题会话的落点判断同样忽略 `--chat-id`）。`--attention` 只能回复当前会话，不能和 `--chat-id` / `--top-level` / `--into` 同用 | `botmux send --help`、cli.ts |
| 管家 Bot 必须在目标群里 | 是，否则发不出去 | 设计文档第 9 节 |
| 一条消息 @ 几个 Bot | 预置规则要求只 @ 一个，@ 放句首；对方正在跑一轮时消息默认排队到这一轮结束 | 预置规则；`botmux send --help` 的 Bot→Bot Queue 说明 |
| Bot 自己发的消息会唤醒自己吗 | 不会。管家用 `botmux send` 在任务群发的消息，不会触发管家 Bot 在任务群里的会话；要推动工作，必须 @ 别的 Bot | event-dispatcher.ts `isSelfMessage` |
| 上下文是否互通 | 不通。同一个飞书 Bot，在管家群和任务群是两个 CLI 会话。管家靠看板 + `botmux history --session-id <会话> --scope chat` 看现场，不靠共享记忆 | session-model.md |
| 能当工作流节点吗 | 不能，也不能当编排 Bot | `isStewardBot` 注释 |
| 零注入 Bot 能当管家吗 | 能。零注入管家在自己的管家群仍保留那一行提示（2026-12-14 修订），其他群仍零注入 | 设计文档第 6 节 |

---

## 10. 和秘书（secretary-v2）的关系

botmux 里还有一套 `secretary-v2`（`/secretary on|off|status`、`botmux secretary …`），文档站没有页面，以下来自 `src/secretary-v2/` 源码。

| 维度 | 管家（steward） | 秘书（secretary-v2） |
|---|---|---|
| 开启 | Bot 配置 `steward` 字段 | 秘书 Bot 的主人在**私聊**里发 `/secretary on` |
| 账本 | `<数据目录>/decision-board.sqlite`，按管家 App ID 分区 | `<数据目录>/secretary-v2/<App ID>/<主人 union_id>/` 下的 JSON |
| 规则注入 | 只在管家群常驻一行指针，规则按需 `board guide` | 主人或执行者发来的每一轮都注入 `<secretary_board>` 总账和 `<secretary_rules>` |
| 核心对象 | 事项 + 待拍板 + 批次 | 节点树 + 派出的任务（doing / waiting_you / delivered / done …） |
| 催办 | 管家按规则 `botmux send`；closeHints 只提示 | `botmux secretary nudge`；waiting_you 没人回时宿主自动逐级升级到群、再私聊 @ 主人；delivered 24 小时无异议自动完成 |
| 拍板入口 | 看板网页、卡片、owner-board | 在群里 @ 主人、主人回复 |

两者在代码里互不引用，数据不通。**建议不要同时开**，理由：

1. **两本账会分叉**：同一件事在看板和秘书总账各记一份，没有同步，你得看两处。
2. **会重复催**：管家的巡检和秘书的宿主自动升级各催各的，同一件事可能被 @ 两次。
3. **规则打架**：同一个 Bot 两边都开时，管家群里一轮会同时收到「你是 owner 的管家，以看板为准」和「你是主人的秘书，`<secretary_board>` 是总账」两套身份和记账要求，模型不知道该写哪本。
4. **拍板入口不一致**：管家要你在看板 / 卡片上提交批次，秘书要你在群里回复。

需要「看板 + 拍板批次 + 卡片」选管家；只需要「派活记账 + 自动升级提醒」选秘书。

---

## 11. 常见问题和排查

| 现象 | 排查 |
|---|---|
| `botmux board` 报「本 Bot 未开启管家」 | 当前会话所属 Bot 没开 `enabled`；或在个人助理模式会话里运行（`decision_board_unavailable_in_assistant_mode`） |
| 提交了决定，管家没动 | 看板「最近提交」看投递状态和原因；没选管家群时投不出去；`dispatched` 卡住通常是 daemon 中途重启，会转为 failed（`delivery_interrupted`），点「重新投递」 |
| 管家 @ 了对方 Bot，对方没反应 | ① 对方应用没开 `im:message.group_at_msg.include_bot:readonly` 或没发布版本；② 对方没给管家对话授权（不同 owner 时用 `botmux grant chat`）；③ 管家不在该群；④ 对方正在跑一轮，消息在排队 |
| `board add` 报 `item_ended` | 同 key 的事项已 done / closed。确实要重开用 `board set <编号> --state active` |
| `board add` 被拒，提示查不到群 | 核对群 ID；管家和本机同 owner 的 Bot 都不在群里时查不到。确要写上加 `--allow-unverified-chat` |
| 巡检时 `botmux send --mention-back` 退出码 2 | 巡检是定时回合，没有触发消息的发送者。用 `--no-mention`，或 `--mention ou_9a3f5e0b7c1d2486` |
| 管家群里没出现拍板卡片 | `decisionCards` 被关；没选管家群；选项超过 6 个（只给链接）；状态不是 decide |
| 新建的群没带上管家 | 是一人一 Bot 的群；管家没配 owner 或缺通讯录权限；`autoJoinNewGroups` 关了；看 daemon 日志 `[steward-join]` |
| 没有「建议关闭」提示 | `closeHints` 没开或没选管家群；事项没挂 PR、没写条件；GitHub 匿名额度用完或仓库无权限，这一轮不下结论 |
| 每批决定都开成了新话题 | 管家群是话题群，换成普通群 |
| `owner-board decide` 报 `inside_botmux_session` | 在 botmux 会话的 shell 里运行了。换到宿主机自己的终端 |
| 改了规则管家没反应 | 规则不常驻，让管家重新跑 `botmux board guide` |

---

## 12. 对数字人管家设计的启示

我们的方案是「发现（每个群一个干净上下文）→ 分诊（大管家决策、分级授权、建群放最后）→ 执行」。botmux 管家能直接承担**分诊台账和拍板通道**，不承担**全量发现**。

1. **看板直接当「分诊结果表」，不另建中间表格**。6 个状态正好对应分诊出口：`decide`（要你拍板，含「是否建群」）、`accept`（要你验收）、`active`（Bot 在推进）、`waiting`（等外部）、`done` / `closed`。key 去重 + 「已结束不许 add 翻回来」解决重复上报；`--parent` / `--depends-on` / `--close-when` / `--next-check` 加 `closeHints` 能自动发现可销账的项，不耗模型。
2. **发现层的接入点：往管家群会话投一轮，由管家自己写看板**。看板只能由管家 Bot 的会话写，发现 worker 不能直接写。可选接法：
   - **管家自己发现**：定时巡检回合里，由管家所在 CLI 为每个有更新的群派一个子 agent（如 Claude Code 的 Task），每个群一个干净上下文，汇总后由管家统一 `board add`。不用改 botmux。
   - **外部流水线发现**：采集脚本 + worker 跑完后，`POST /api/trigger`，`target` 写 `{"kind":"turn","botId":"cli_a8f2e61b3c9d4007","chatId":"oc_5b1e9c27a4d3f860"}`，`instruction` 写「按 botmux board guide 把下列候选分诊进看板」，候选放在 `envelope.payload`（`trusted:false`，按不可信数据处理，正好防群消息里的注入）。设计文档说明批次没走 `/api/trigger` 是因为它包成不可信事件、带不了图片；对发现候选来说这两点都不是问题。
3. **分级授权 + 建群放最后，用 `guideText` 落地**。推进标准里写清「哪些直接做、哪些写 decide」；「建新群拉 Bot」写成 decide 的一个选项（群名、成员、首条消息草稿），你点卡片后管家才 `botmux create-group`。`autoJoinNewGroups` 保证 botmux 建的新群里管家在场，后续能用自己的身份推进。漏消息的问题由「待你拍板」视图、卡片原地更新和 `--receipt` 只报增量来兜。
4. **「群内就地判断」要按会话边界设计**。同一个飞书 Bot 在不同群是不同会话、上下文不通。群内的管家会话技术上能写看板，但没有管家提示，要靠我们在 `guideText` 或群角色里补规则。跨群需要大管家处理的事，可以利用「跨群发送默认跟随话题」：大管家在任务群发的消息，对方在话题里 @ 管家的回复会回到大管家会话。`taskHints` 已经能在关联群一轮结束、举手、中断时不调模型地通知大管家，可作为「群内有更新 → 汇总给大管家」的现成通道。注意 Bot 自己发的消息不会唤醒自己，所以大管家无法靠在群里发话来驱动「自己在该群的会话」，要驱动只能 @ 别的 Bot。
5. **自建界面可接 `owner-board`**。我们自己的汇总页或日报工具可用 `botmux owner-board list/decide` 读看板、替你提交决定（JSON 输出、`--request-id` 幂等）。它只能在宿主机运行，会话里的 Agent 调不了，这正好守住「Agent 不能替你拍板」。

**以下说法只依据代码或文档推断，未实测**：

- `POST /api/trigger` 投进管家群的回合会落进管家群同一个 chat 级会话、并带上 `<botmux_steward>` 提示（代码里提示按「管家 Bot × 管家群」注入，触发回合是否走同一注入路径未验证）。
- 管家 Bot 在非管家群的会话调用 `botmux board` 写看板（从 IPC 路由代码推断可行）。
- `taskHints` 的触发时机和通知内容（只读了配置和规则文本，文档站没有说明）。
- `globalMessageListener`（群消息监听，每条命中的顶层消息拉起一个独立会话）可用作「每条消息一个干净上下文」的发现入口。它按消息而不是按群聚合，监听的是被拉进群的那个 Bot。
- 话题会话里 `botmux send --chat-id` 不带 `--top-level` 会落回当前话题：来自 secretary-v2 的规则文本和 cli.ts 中的一处落点判断，没有完整跟完发送链路。
