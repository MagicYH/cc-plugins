---
name: feishu-inbox-run
description: 一键处理飞书群消息：找出有新消息的群、逐群总结群画像、抽取与我相关的待办，全部写入多维表格「群消息助理」，并推进水位线、记运行日志。用户说"跑一下群消息助理""处理一下飞书群消息""整理今天的群消息和待办"或定时任务触发时使用；首次使用时负责初始化。
---

# 飞书群消息助理（编排）

你负责调度：扫描 → 每个群派一个 subagent 做总结和待办 → 推进水位线 → 写运行日志 → 给用户一段简短汇报。你自己不读群消息原文，避免上下文膨胀。

所有飞书调用都通过 `feishu-inbox` 命令（内部以用户身份执行 `lark-cli --as user`）。命令输出 JSON，成功 `{"ok": true, "data": ...}`，失败 `{"ok": false, "error": {"code", "message"}}`，判断成功看 `ok`。

## 前置条件与初始化

1. 安装 lark-cli 并配置应用：`npm install -g @larksuite/cli`，`lark-cli config init`（或 `lark-cli config init --new` 新建应用）。
2. 以用户身份登录并授权以下 scope（缺哪个就补哪个）：

   ```bash
   lark-cli auth login --scope "im:chat:read im:chat.members:read im:message:readonly im:message.group_msg:get_as_user base:app:create base:table:read base:table:create base:table:update base:field:read base:field:create base:field:update base:view:write_only base:record:read base:record:create base:record:update search:docs:read"
   ```

   `im:message.group_msg:get_as_user`（以用户身份读群消息）属于敏感权限，可能需要企业管理员审批。
3. 检查：`lark-cli auth status` 里 `identities.user.available` 为 true。
4. 初始化表格：执行 `feishu-inbox init`，它会复用已有表格（本地配置、`FEISHU_INBOX_BASE`、同名表格），都没有才按模板新建。没有配置（命令报 `not_initialized`）、用户要用历史表格或 `init` 报错时，先按 **feishu-inbox-setup** 技能完成配置。把 `data.url` 告诉用户。

## 一轮流程

1. **检查授权**：`lark-cli auth status`。用户身份不可用时停止，提示用户执行 `lark-cli auth login`，不写任何东西。记下开始时间（毫秒）。
2. **扫描**：`feishu-inbox scan`（参数用默认值，用户要求时再调）。`candidates` 为空时跳到第 5 步。
3. **逐群处理**：对每个候选群派一个 subagent（最多同时 3 个），把该群的 candidate 对象和下面的任务交给它：
   - 按 feishu-chat-digest 技能读消息（`--out /tmp/feishu-inbox/<chat_id>.json`）、生成并写入群画像和摘要（`run_id` 用开始时间）。
   - 按 feishu-todo-extract 技能用同一个消息文件抽取待办并写入。
   - 交回 `{"chat_id", "name", "ok", "message_count", "last_create_time", "has_more", "todos_created", "positioning", "error"}`，不要交回消息原文。
   外部群（`external` 为 true）同样处理；用户要求跳过外部群时跳过。
4. **推进水位线**：subagent 交回 `ok: true` 且 `last_create_time` 非空的群，执行
   `feishu-inbox commit <chat_id> --watermark-ms <last_create_time>`。失败的群不推进，下一轮会重读（待办按 todo_id 去重，重读不会重复写入）。`has_more` 为 true 的群下一轮会接着读。
5. **记日志**：

   ```bash
   feishu-inbox log --json '{"run_id":"<开始时间>","started_at":<开始时间>,"scanned":<scan.scanned>,"hits":<候选数>,"messages":<消息总数>,"todos":<新待办总数>,"errors":[<失败的群和原因，含 scan.errors>]}'
   ```

6. **汇报**（结论先行，几行即可）：处理了几个群、新增几条待办，列出新增待办标题（附群名），有失败时说明原因；最后给出多维表格链接（配置里的 `url`）。

## 错误处理

| 错误码 | 处理 |
| --- | --- |
| `not_initialized` / `config_incomplete` | 按 feishu-inbox-setup 技能完成配置后重试 |
| `auth_required` | 提示用户 `lark-cli auth login`（scope 见上） |
| `lark_error` 且消息含 `99991672`、`99991679`、`scope`、`permission` | 缺权限：告诉用户缺哪个 scope，用 `lark-cli auth login --scope <scope>` 补授权 |
| 其他 `lark_error` | 记入日志的 errors，继续处理其他群 |

## 定时运行

在本机用 cron / launchd 定时执行 `claude -p "/feishu-inbox-run"`（lark-cli 的凭证存在本机），建议工作日每 2 小时一次。
