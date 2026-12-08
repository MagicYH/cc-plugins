---
name: feishu-inbox-run
description: 一键处理飞书群消息：找出有新消息的群、逐群总结群画像、抽取下一步动作人是我的待办，全部写入多维表格「群消息助理」；在 Bot 群里由巡检机器人 @ 等待指示的 Bot 推进不需要人做的待办；推进水位线、记运行日志。用户说"跑一下群消息助理""处理一下飞书群消息""整理今天的群消息和待办"或定时任务触发时使用；首次使用时负责初始化。
---

# 飞书群消息助理（编排）

你负责调度：扫描 → 每个群派一个 subagent 做总结和待办 → 推进水位线 → 推进 Bot 群里的待办 → 写运行日志 → 给用户一段简短汇报。你自己不读群消息原文，避免上下文膨胀。

所有飞书调用都通过 `feishu-inbox` 命令（内部以用户身份执行 `lark-cli --as user`；只有 `push` 以当前应用的机器人身份发消息）。**不得用其他方式往群里发消息。**命令输出 JSON，成功 `{"ok": true, "data": ...}`，失败 `{"ok": false, "error": {"code", "message"}}`，判断成功看 `ok`。

## 前置条件与初始化

1. 安装 lark-cli 并配置应用：`npm install -g @larksuite/cli`，`lark-cli config init`（或 `lark-cli config init --new` 新建应用）。
2. 以用户身份登录并授权以下 scope（缺哪个就补哪个）：

   ```bash
   lark-cli auth login --scope "im:chat:read im:chat.members:read im:message:readonly im:message.group_msg:get_as_user base:app:create base:table:read base:table:create base:table:update base:field:read base:field:create base:field:update base:view:write_only base:record:read base:record:create base:record:update search:docs:read"
   ```

   `im:message.group_msg:get_as_user`（以用户身份读群消息）属于敏感权限，可能需要企业管理员审批。

   用 Bot 群推进（可选）还需要：应用在开发者后台开通机器人能力和 `im:message:send_as_bot`（应用身份权限，不是用户授权）并发布版本；把这个应用的机器人拉进要推进的 Bot 群。lark-cli 要配置应用密钥，`lark-cli whoami --as bot` 能用。
3. 检查：`lark-cli auth status` 里 `identities.user.available` 为 true。
4. 初始化表格：执行 `feishu-inbox init`，它会复用已有表格（本地配置、`FEISHU_INBOX_BASE`、同名表格），都没有才按模板新建。没有配置（命令报 `not_initialized`）、用户要用历史表格或 `init` 报错时，先按 **feishu-inbox-setup** 技能完成配置。把 `data.url` 告诉用户。

## 一轮流程

1. **检查授权**：`lark-cli auth status`。用户身份不可用时停止，提示用户执行 `lark-cli auth login`，不写任何东西。记下开始时间（毫秒）。
2. **扫描**：`feishu-inbox scan`（参数用默认值，用户要求时再调）。`candidates` 为空时跳到第 5 步。
3. **逐群处理**：对每个候选群派一个 subagent（最多同时 3 个），把该群的 candidate 对象和下面的任务交给它：
   - 按 feishu-chat-digest 技能读消息（`--out /tmp/feishu-inbox/<chat_id>.json`）、生成并写入群画像和摘要（`run_id` 用开始时间）。
   - 按 feishu-todo-extract 技能用同一个消息文件抽取待办并写入。
   - 交回 `{"chat_id", "name", "ok", "message_count", "last_create_time", "has_more", "todos_created", "bot_todos", "positioning", "error"}`，不要交回消息原文。
   外部群（`external` 为 true）同样处理；用户要求跳过外部群时跳过。已拉黑的群 `scan` 不会返回；`messages` / `todo add` 报 `chat_ignored` 时该群跳过，不推进水位线。
4. **推进水位线**：subagent 交回 `ok: true` 且 `last_create_time` 非空的群，执行
   `feishu-inbox commit <chat_id> --watermark-ms <last_create_time>`。失败的群不推进，下一轮会重读（待办按 todo_id 去重，重读不会重复写入）。`has_more` 为 true 的群下一轮会接着读。
5. **推进 Bot 群的待办**（第 2 步 `candidates` 为空时也要做，上一轮被跳过的待办在这里重试）：
   1. `feishu-inbox todo list --pushable` 列出执行方为 Bot、待处理、没推进过的待办。为空就跳过本步。
   2. 按 `chat_id` 分组，每个群执行 `feishu-inbox members <chat_id>`。`is_bot_group` 为 false 或 `self_bot_in_group` 为 false 的群跳过（后者记一句「巡检Bot不在群」，汇报时提醒用户把机器人拉进群）。
   3. 每个群**只推进一条**（最早的那条）：在 `bots` 里按待办的 `proposer`（在等指示的 Bot 名字）找 `app_id`；找不到时，群里只有一个其他 Bot 就用它，否则不推。
   4. 写 1~3 句正文：这件事是什么（待办标题和详情）、请它继续做或汇报进展。不要写 @、`【巡检推进】`和结尾提示，命令会加。然后执行
      `feishu-inbox push --chat <chat_id> --todo-id <todo_id> --bot <app_id> --text "<正文>" --send`。
   5. `result` 为 `pushed` 记为已推进；`skipped` 记下 `code`（`quiet_hours`、`too_soon`、`awaiting_reply`、`daily_limit` 等都是正常拦截，下一轮会重试），不要换别的方式发送，也不要重复调用。
   执行方为人的待办只写表，不在群里发任何消息。
6. **记日志**：

   ```bash
   feishu-inbox log --json '{"run_id":"<开始时间>","started_at":<开始时间>,"scanned":<scan.scanned>,"hits":<候选数>,"messages":<消息总数>,"todos":<新待办总数>,"errors":[<失败的群和原因，含 scan.errors>]}'
   ```

7. **汇报**（结论先行，几行即可）：处理了几个群、新增几条待办，列出新增待办标题（附群名）；推进了哪些待办（群名、推进对象），被跳过的附原因；有失败时说明原因；最后给出多维表格链接（配置里的 `url`）。

## 错误处理

| 错误码 | 处理 |
| --- | --- |
| `not_initialized` / `config_incomplete` | 按 feishu-inbox-setup 技能完成配置后重试 |
| `chat_ignored` | 群已被用户拉黑：跳过这个群，不读消息、不写待办、不推进，也不要改黑名单；不算失败 |
| `auth_required` | 提示用户 `lark-cli auth login`（scope 见上）；`push` / `members` 报这个时是机器人身份不可用，跳过推进步骤 |
| `lark_error` 且消息含 `99991672`、`99991679`、`scope`、`permission` | 缺权限：告诉用户缺哪个 scope，用 `lark-cli auth login --scope <scope>` 补授权 |
| 其他 `lark_error` | 记入日志的 errors，继续处理其他群 |

## 定时运行

在本机用 cron / launchd 定时执行 `claude -p "/feishu-inbox-run"`（lark-cli 的凭证存在本机），建议工作日每 2 小时一次。无人值守时推进同样只能走 `feishu-inbox push`，不得用 `lark-cli` 或其他方式直接发消息。
