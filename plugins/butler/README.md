# butler

数字人管家：装在一个跑在 botmux 上的飞书机器人（管家 Bot）里，定时以你的身份扫群，找出下一步该你做的事，记进多维表格「管家台账」，再在单聊里告诉你。设计见 [docs/butler-design.md](../../docs/butler-design.md)。

## 第一阶段能做什么

能做：

- 定时扫描你所在的群，提取该你做的事。要你本人出面的记进「我的待办」，管家以后可以推进的记进「管家待办」。
- 给每个群维护一份滚动摘要。
- 要你回话的，拟好回复并附原消息链接，由你自己发。
- 单聊巡检通知：新的待办、已结束的、出错的；每天第一次巡检列出全部未处理的。
- 自动关闭：你在群里引用原消息或在它的话题里答复了、说了「已处理」，或提出人说「解决了」「不用了」，下次扫描就关闭，并在巡检里附上依据链接。拿不准的不关；关错了回「重开 M-4T9X」，之前的消息不会再把它关掉。
- 在单聊里派任务、给决定、关闭、取消、重开待办，忽略群。

还不能做：

- **不会替你办事。** 派给管家的任务只记下，不开工；影子群、派活在第二阶段。
- 话题里的新事项看不到：只读未结束待办所在的话题，用来判断它是否已经结束。
- 单聊、当面或别的群里说完的事，以及免打扰、忽略的群里的事，关不掉，要在单聊说一声「M-4T9X 已回」。
- 看不到单聊；默认不扫外部群。
- 不以你的身份发消息，不主动进群。

## 组成

| 组成 | 作用 |
| --- | --- |
| `bin/butler` | 命令行工具，负责读取位置、去重、状态流转、读写表格 |
| `butler-setup` 技能 | 首次引导和自检，在管家单聊里用 |
| `butler-scan` 技能 | 扫描一轮，在管家后台群里用，只写表 |
| `butler-route` 技能 | 管家单聊里的收任务、记决定、巡检通知 |
| `rules/` | 归属规则、处理规则、关闭规则、摘要提示词，几个技能共用 |

## 安装与授权

前置条件：

- 管家 Bot 已跑在 botmux 上，你是它的主人，**没有开 botmux 沙盒**：写表的锁和配置都是本机文件，沙盒里的会话看不到同一份，锁会失效，配置也可能丢失。
- Node.js >= 20，本机有 lark-cli（按 1.0.101 核对）。
- 管家应用在飞书开发者后台开通了下面两组权限，并发布了版本。

| 身份 | 用途 | 权限 |
| --- | --- | --- |
| 你（用户身份） | 列群、查群名、读群成员名 | `im:chat:read`、`im:chat.members:read` |
| 你（用户身份） | 读群消息 | `im:message:readonly`、`im:message.group_msg:get_as_user`（敏感权限，可能要管理员审批） |
| 你（用户身份） | 建表、补列、设置默认显示的列、删掉旧版本的多余列（要你先同意），只在初始化时用 | `base:app:create`、`base:table:read`、`base:table:create`、`base:table:update`、`base:table:delete`、`base:field:read`、`base:field:create`、`base:field:update`、`base:field:delete`、`base:view:read`、`base:view:write_only` |
| 你（用户身份） | 写表格里的群组列：飞书要求写入的人在那个群里 | `base:record:update` |
| 管家 Bot（应用身份） | 判断自己在哪些群、查后台群成员、建后台群、发通知 | `im:chat:read`、`im:chat.members:read`、`im:chat:create`、`im:message:send_as_bot` |
| 管家 Bot（应用身份） | 读写表格 | `base:record:read`、`base:record:create`、`base:record:update`、`base:record:delete`（自检试写后删除） |

步骤：

1. 在管家 Bot 使用的 Claude Code 里安装：`/plugin install butler@cc-plugins`。
2. 在管家单聊里说「初始化管家」，按提示授权、选择新建还是绑定表格、把管家加为表格的文档应用。后台群和两条定时任务由引导建好。
3. 初始化必须由你本人在单聊里发起：扫描用的是定时任务创建人的授权。

换机器或重装时选「绑定已有的」并给出原表格链接，原来的待办和摘要都还在。

## 命令

输出 JSON：成功 `{"ok": true, "data": …}`；失败 `{"ok": false, "error": {"code", "message"}}`，退出码 1。平时不用手动执行。

| 命令 | 作用 |
| --- | --- |
| `butler init [--app-id 应用ID] [--create] [--bind 表格链接] [--backstage]` | 建表或绑定、准备后台群；不带参数只自检。首次必须带 `--app-id` |
| `butler init --tidy` | 删掉旧版本留下的多余列，整理默认显示的列。删列恢复不了 |
| `butler scan` | 列出有新消息的群，跳过免打扰的 |
| `butler threads --out 目录` | 读未结束待办的原消息所在话题的新回复，每个群写一个文件。每轮最多看 100 条来源消息，最久没看的优先 |
| `butler threads --done 文件` | 这个文件里的回复处理完了，下次不再给 |
| `butler messages 群ID --out 文件` | 读水位线之后的消息，一次最多约 200 条，最近 5 秒的留到下一轮。`--around 消息ID` 改为读这条前后各 20 条，不影响水位线 |
| `butler commit 群ID --read 文件 [--summary @文件]` | 写群摘要并推进水位线；读取文件比表里旧时不写 |
| `butler chat set 群ID --ignore true` | 忽略一个群；`false` 恢复 |
| `butler todo add --json @文件` | 新增管家待办，文件是数组 |
| `butler todo list [--open] [--due] [--chat-id 群ID] [--source 我直接派的]` | 列出管家待办 |
| `butler todo show 编号` | 看一条的详情 |
| `butler todo update 编号 [--status] [--progress] [--review-at] [--result] [--evidence-message] [--by-me] [--reason]` | 更新状态、进展、结果 |
| `butler mine add --json @文件` | 新增一条我的待办 |
| `butler mine list [--open] [--chat-id 群ID]` | 列出我的待办 |
| `butler mine update 编号 --status 状态 [--decision] [--result] [--reason] [--evidence-message] [--by-me]` | 完成或取消。`待决定` 完成时必须带 `--decision`，取消时必须带 `--reason`。带 `--evidence-message` 又不带 `--by-me` 就是自动关闭：依据要在原群里，晚于来源消息和最近一次重开（`todo update` 也一样） |
| `butler mine reopen 编号 --reason 文本` | 重开。有关联管家待办的会生成新编号 |
| `butler report list` | 列出还没告诉你的事，自动关闭的带依据链接 |
| `butler report done [--new] [--closed] [--ask] [--errors]` | 通知发出后标记，多个用逗号分隔 |
| `butler log --json @文件` | 写运行日志 |

参数细节和错误码见设计文档第 7 节。

## 配置

本机文件都在 `~/.config/butler/`。`config.json` 由 `butler init` 生成，要调整的只有 `settings`，各项都可省略：

```json
{
  "settings": {"max_chats": 30, "lookback_days": 3}
}
```

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `max_chats` | 30 | 每次扫描最多处理多少个群 |
| `miss_limit` | 10 | 连续多少个群没有新消息就停止探测，免打扰的不算 |
| `lookback_days` | 3 | 新群、取消免打扰或恢复忽略的群最多往前看多少天 |
| `include_external` | false | 是否扫描外部群 |
| `scan_overdue_hours` | 3 | 多久没有新的扫描就提醒，只算 9 点到 20 点 |

改 `settings` 时保留文件里的其他字段。

定时任务默认每天 9 点到 20 点，扫描每 2 小时、巡检每 1 小时，用 `botmux schedule list` 查看、`botmux schedule update` 修改。

**哪些群不扫**：在飞书里设了免打扰的群（包括里面 @你 的消息，开关后下一轮生效）、忽略的群、外部群、管家自己的群。每轮只看最活跃的前 1000 个群。

**从 0.1 升级**：表格要多几列「群组」，点一下能跳到群。更新插件后在管家单聊里说「初始化管家」，让它执行 `butler init --create` 补列，不会另建表格。不补也能用。已有的行在下次更新时补上群组。

**精简旧表格的列**：旧版本的「群名称」「群名」「处理位置」「群链接」不再使用。在管家单聊里说「整理管家表格」，它会列出要删的列，你同意后执行 `butler init --tidy`：先给已有的行补上群组，再删这些列，最后把不常看的列隐藏。删掉的列恢复不了；隐藏的列在飞书里随时可以调出来，之后你自己的调整不会被改回去。

**内容会去哪**：群消息会交给模型处理，摘要和原文片段写进表格。表格只给你自己和管家应用；不适合处理的群先忽略。扫描的临时文件在 `/tmp/butler/` 下，每轮结束删除。

## 与 feishu-inbox 的关系

butler 是独立插件，有自己的表格，不读也不改 feishu-inbox 的配置和数据。两者都能从群里提取待办，**不要同时定时跑**，否则同一件事会记两遍。启用 butler 前先停掉 feishu-inbox 的定时任务。
