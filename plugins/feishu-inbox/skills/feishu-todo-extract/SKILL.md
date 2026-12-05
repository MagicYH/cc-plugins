---
name: feishu-todo-extract
description: 从飞书群消息里抽取与我相关的待办，自动写入多维表格「待办」表（带来源群、群链接、原文证据），按 todo_id 去重。用户说"看看群里有什么要我做的""把群里的待办记下来"时使用；也是 feishu-inbox-run 中每个群的第三步。
---

# 飞书群待办抽取（行动）

从一批群消息里找出**需要我做的事**，直接写入多维表格「待办」表，不经人工确认，也不写飞书任务。每条待办带来源群（可点开）、群名称、群链接、来源消息 ID 和原文证据，方便跟进。

## 判定规则

只抽取与我相关的：

- 消息 `@` 了我（`mentions_me` 为 true），且是在请我做事、要我回复或确认。
- 点名让我做（文本里出现我的名字并布置事情）。
- 我自己承诺要做的（`from_me` 为 true，如"我来跟进""我明天给结论"）。

不抽取：

- 发给所有人、没有人认领的请求。
- 已经在后续消息里完成或取消的事。
- 纯通知、闲聊、别人之间的分工。

每条待办必须满足：

- `evidence` 是消息原文（可截取关键句），不能改写。
- `due` 只在原文明确给出日期或"明天""周五前"这类可换算的时间时填写，换算成 `YYYY-MM-DD`（东八区）；否则不填。
- 每轮最多 20 条；超过时按紧急程度保留前 20 条。
- 拿不准的，`confidence` 给低一些（0~1），但仍然写入；不要编造。

## 步骤

1. 拿到消息：优先使用 feishu-chat-digest 交回的 `messages_file`；单独使用时执行 `feishu-inbox messages <chat_id> --out <文件>`。
2. 我的 open_id 在 `~/.config/feishu-inbox/config.json` 的 `open_id` 里；`mentions_me` / `from_me` 已按它标好。
3. 生成 JSON 数组，每项：

   ```json
   {
     "chat_id": "oc_xxx",
     "chat_name": "群名",
     "message_id": "om_xxx",
     "title": "动词开头的一句话，例如：提交 Q4 预算初稿",
     "detail": "补充背景，可省略",
     "due": "2026-12-08",
     "evidence": "@我 周一前把预算初稿发我",
     "proposer": "张三",
     "confidence": 0.9
   }
   ```

4. 写入（这是「创建待办」脚本，可单独使用）：

   ```bash
   feishu-inbox todo add --json '<数组>'        # 或 --json @/tmp/feishu-inbox/todos.json
   # 单条：
   feishu-inbox todo add --chat-id oc_xxx --message-id om_xxx --title "提交预算初稿" \
     --evidence "@我 周一前把预算初稿发我" --due 2026-12-08 --proposer 张三 --confidence 0.9
   ```

   输出 `created`（新写入条数）、`skipped`（重复跳过的，`reason: duplicate`）、`todos[]`。同一条消息里的同一件事重复写入会被跳过，所以失败后重跑是安全的。

5. 没有待办时不调用 `todo add`，回报 0 条即可。

## 输出给调用方

回报 `{"chat_id", "created", "skipped", "titles": [...]}`。
