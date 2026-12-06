---
name: feishu-chat-digest
description: 总结一个飞书群的新消息，并滚动更新"这个群是做什么的"群画像，写入多维表格「群组档案」「群摘要」。用户让"总结一下某个群""这个群在聊什么""这个群是干嘛的"时使用；也是 feishu-inbox-run 中每个群的第二步。
---

# 飞书群总结（理解）

读一个群在水位线之后的新消息，产出两样东西：

1. **本次增量摘要**：这批消息说了什么、定了什么、还有什么没定。写入「群摘要」表。
2. **群画像**：这个群是做什么的。由「旧画像 + 本次摘要」滚动更新，不重读全部历史。写入「群组档案」表。

## 步骤

1. 读消息（消息多时写文件，避免撑爆上下文）：

   ```bash
   feishu-inbox messages <chat_id> --out /tmp/feishu-inbox/<chat_id>.json
   ```

   输出里有 `count`、`last_create_time`（本批最后一条消息的毫秒时间，含被过滤的撤回消息）、`has_more`、`out`。
   消息文件的 `messages[]` 每条有 `time`（东八区）、`sender`、`text`、`id`（om_ 开头）、`type`，以及可选的 `mentions`、`mentions_me`、`from_me`、`thread_id`、`reply_to`。
   `count` 为 0 时跳过总结，直接把 `last_create_time`（非空时）交给调用方推进水位线。

2. 读旧画像：`feishu-inbox profile get <chat_id>`，`data.profile` 里有 `positioning`、`topics`、`activity`；为 null 时是新群。

3. 生成下面的 JSON（只依据消息原文，不编造；消息很多时先按约 200 条分块各自总结，再合并）：

   ```json
   {
     "profile": {
       "name": "群名",
       "positioning": "一句话说明这个群是做什么的，例如：XX 项目的发版协调群",
       "topics": ["主要议题1", "主要议题2"],
       "activity": "高|中|低"
     },
     "digest": {
       "window": "12-04 09:00 ~ 12-05 18:00",
       "message_count": 37,
       "summary": "本批消息的要点，3~5 句",
       "decisions": ["已拍板的事项"],
       "risks": ["未决问题、争议、风险"]
     }
   }
   ```

   - `activity`：按本批消息量和时间跨度判断，一天几十条以上为高，几条为低。
   - `positioning` 要稳定：新消息没有改变群的用途时沿用旧画像的说法，只做补充。
   - 摘要用中文，人名用消息里的 `sender`。

4. 写表：

   ```bash
   feishu-inbox profile save <chat_id> --json '<profile JSON>'
   feishu-inbox digest add <chat_id> --json '<digest JSON，可加 "run_id">'
   ```

   `profile save` 会在群首次出现时建行并勾选「是否关注」；已有行只更新给出的字段，不改用户手工设置的「是否关注」。

5. 不要在这里推进水位线。水位线由 feishu-inbox-run 在摘要和待办都写成功后用 `feishu-inbox commit` 推进；单独被调用时，在两步都成功后执行：

   ```bash
   feishu-inbox commit <chat_id> --watermark-ms <last_create_time>
   ```

## 输出给调用方

回报一段短 JSON：`{"chat_id", "name", "positioning", "summary", "message_count", "last_create_time", "has_more", "messages_file"}`。`messages_file` 供 feishu-todo-extract 复用，避免重复拉取。
