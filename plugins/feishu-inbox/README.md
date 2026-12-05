# feishu-inbox

飞书群消息助理：以**用户本人身份**找出有新消息的群，总结每个群在做什么，抽取与我相关的待办，全部写入一个多维表格「群消息助理」。不需要把机器人拉进群，待办只写多维表格（不写飞书任务），每条都带来源群和原文，方便跟进。

## 组成

| 组成 | 作用 |
| --- | --- |
| `bin/feishu-inbox` | 命令行工具，做确定的事：分页、水位线、去重、读写表格。插件安装后自动加入 PATH |
| `feishu-chat-scan` 技能 | 采集：按活跃时间倒序找出有新消息的群 |
| `feishu-chat-digest` 技能 | 理解：增量摘要 + 滚动更新群画像（这个群是做什么的） |
| `feishu-todo-extract` 技能 | 行动：抽取与我相关的待办，写入「待办」表 |
| `feishu-inbox-run` 技能 | 编排：串起以上三步，推进水位线、记运行日志 |
| `feishu-inbox-setup` 技能 | 配置表格：复用已有表格、为历史表格拟映射并绑定，或按模板新建 |

## 安装与授权

1. Node.js >= 20，无第三方依赖。
2. 安装并配置 lark-cli：

   ```bash
   npm install -g @larksuite/cli
   lark-cli config init          # 已有应用；或 lark-cli config init --new 新建应用
   ```

3. 以用户身份登录，授权以下 scope：

   ```bash
   lark-cli auth login --scope "im:chat:read im:chat.members:read im:message:readonly im:message.group_msg:get_as_user base:app:create base:table:read base:table:create base:table:update base:field:read base:field:create base:field:update base:view:write_only base:record:read base:record:create base:record:update search:docs:read"
   ```

   | 用途 | scope |
   | --- | --- |
   | 列群、读群信息 | `im:chat:read` |
   | 发送人名字 | `im:chat.members:read` |
   | 以用户身份读群消息 | `im:message:readonly`、`im:message.group_msg:get_as_user`（敏感权限，可能需管理员审批） |
   | 建表（仅 init） | `base:app:create`、`base:table:read`、`base:table:create`、`base:table:update`、`base:field:read`、`base:field:create`、`base:field:update`、`base:view:write_only` |
   | 读写记录 | `base:record:read`、`base:record:create`、`base:record:update` |
   | 按名称查找已有表格（可选） | `search:docs:read`；没有时 init 跳过这一步并提示 |

4. 初始化：`feishu-inbox init`，输出里的 `url` 是表格链接。已有历史表格时可让 Claude 按 `feishu-inbox-setup` 技能帮你绑定，见「表格的持久化与复用」。

## 命令

所有命令输出 JSON：成功 `{"ok": true, "data": {...}}`；失败 `{"ok": false, "error": {"code", "message"}}`，退出码 1。

| 命令 | 作用 |
| --- | --- |
| `init [--bind <表格链接或 token>] [--name <名称>] [--mapping <JSON\|@文件>]` | 复用、绑定或按模板新建表格，补齐 4 张表和字段，写配置（含我的 open_id）。可重复执行，已有可用表格时不会重复新建 |
| `inspect <表格链接或 token> [--mapping <JSON\|@文件>]` | 只读：列出历史表格的所有表和字段，以及与模板的匹配、缺失和类型冲突 |
| `scan [--max-chats 30] [--miss-limit 10] [--lookback-days 7] [--exclude-muted]` | 按活跃时间倒序逐群探测 1 条消息，连续 K 个群没有新消息或候选满 N 个时停止 |
| `messages <chat_id> [--since-ms MS] [--limit 500] [--out 文件]` | 读水位线之后的消息，时间正序、压缩成紧凑 JSON |
| `profile get <chat_id>` / `profile save <chat_id> --json <JSON>` | 读 / 写群组档案（群画像） |
| `digest add <chat_id> --json <JSON>` | 写一行群摘要 |
| `todo add …` | 创建待办，见下 |
| `commit <chat_id> --watermark-ms MS` | 推进水位线，只能往后 |
| `log --json <JSON>` | 写一行运行日志 |

创建待办（可单独使用）：

```bash
# 单条
feishu-inbox todo add --chat-id oc_xxx --message-id om_xxx --title "提交预算初稿" \
  [--detail 说明] [--due 2026-12-08] [--evidence 原文] [--proposer 张三] [--confidence 0.9] [--chat-name 群名]
# 批量（数组，或 --json @file）
feishu-inbox todo add --json '[{"chat_id":"oc_xxx","message_id":"om_xxx","title":"提交预算初稿","evidence":"…"}]'
```

`todo_id = sha1(chat_id + message_id + 规范化标题)`，已存在的跳过，所以重跑安全。批量按 200 条一批串行写入。

环境变量：`FEISHU_INBOX_CONFIG`（配置路径，默认 `~/.config/feishu-inbox/config.json`）、`FEISHU_INBOX_BASE`（表格链接或 token，见下节）、`FEISHU_INBOX_LARK_BIN`（lark-cli 路径）。配置里的 `settings` 可覆盖 `max_chats`、`miss_limit`、`lookback_days`、`max_messages`、`max_todos`。

## 表格的持久化与复用

表格只建一次，之后一直复用。`init` 按下面的顺序找表格，输出的 `action` 说明走了哪一条：

| 顺序 | 来源 | action |
| --- | --- | --- |
| 1 | `--bind <链接或token>` | `bound` |
| 2 | 本地配置里的表格（访问失败时报错，不会退回新建） | `reused` |
| 3 | 环境变量 `FEISHU_INBOX_BASE` | `env` |
| 4 | 按名称（默认「群消息助理」，可用 `--name`）找到唯一同名表格；多个同名时报 `ambiguous` 并列出候选 | `discovered` |
| 5 | 都没有：按内置模板 `config/tables.json` 新建 | `created` |

- **换机器或云端容器**：本地配置会丢，把表格链接设到环境变量 `FEISHU_INBOX_BASE`，`init` 就会绑定原表格。
- **历史表格**：表名、列名和模板不同时，用 `inspect` 看匹配结果，再用 `--mapping` 指定对应关系，例如：

  ```bash
  feishu-inbox inspect https://x.feishu.cn/base/BascnXXX
  feishu-inbox init --bind https://x.feishu.cn/base/BascnXXX \
    --mapping '{"todos": {"table": "我的待办", "fields": {"title": "事项"}}}'
  ```

  `mapping` 的表 key 是 `chats` / `digests` / `todos` / `runs`，字段 key 见 `config/tables.json`；`table` 填表名或 table_id。没映射的按模板名字匹配，缺的列按模板补建，类型不符报错。映射写入配置，之后复用时沿用（带新的 `--mapping` 重新 `init` 可修改，`--mapping '{}'` 清除）；读写记录一律用配置里的字段 ID，所以改过名的列也能正常读写。单选列的选项（活跃度「高/中/低」、状态「待处理」等）需与模板一致。

## 表结构

多维表格「群消息助理」：

| 表 | 一行是 | 主要字段 |
| --- | --- | --- |
| 群组档案 | 一个群 | 群名称、群（群组字段）、chat_id、群描述、群定位、主要议题、活跃度、是否关注、外部群、群链接、水位线(毫秒)、最后消息时间 |
| 群摘要 | 一个群的一次增量 | 群名称、群、chat_id、时间窗、消息数、摘要、决策与结论、风险与待定、运行ID、生成时间 |
| 待办 | 一件要我做的事 | 标题、详情、状态（待处理/进行中/已完成/误报）、截止时间、来源群（群组字段）、群名称、群链接、来源消息链接、来源消息ID、原文证据、提出人、置信度、todo_id、创建时间 |
| 运行日志 | 一次运行 | 运行ID、开始/结束时间、扫描群数、命中群数、新消息数、新待办数、错误 |

- 取消「是否关注」的群不再扫描。
- 飞书没有公开的单条消息直达链接，「来源消息链接」使用群的 AppLink（点开进群），配合「来源消息ID」和「原文证据」定位原消息。

## 测试

```bash
cd plugins/feishu-inbox && npm test
```
