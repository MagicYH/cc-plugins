---
name: feishu-chat-scan
description: 找出我（飞书用户本人）所在的群里哪些有新消息。用户问"哪些群有新消息""最近哪些群在聊""扫一下飞书群"时使用；也是 feishu-inbox-run 的第一步。只读，不写表。
---

# 飞书群扫描（采集）

用 `feishu-inbox scan` 按活跃时间倒序找出自上次处理以来有新消息的群。只读，不写表、不推进水位线。

## 前置条件

- 已安装 `lark-cli`，且 `lark-cli auth status` 中用户身份可用（`identities.user.available` 为 true）。
- 已执行过 `feishu-inbox init`（配置在 `~/.config/feishu-inbox/config.json`）。缺配置时命令报 `not_initialized`，先按 feishu-inbox-run 技能的「初始化」处理。

## 命令

```bash
feishu-inbox scan [--max-chats 30] [--miss-limit 10] [--lookback-days 7] [--exclude-muted]
```

- `--max-chats`：候选群达到这个数就停。
- `--miss-limit`：连续这么多个群没有新消息就停（群列表按活跃时间倒序，越往后越不活跃）。
- `--lookback-days`：群组档案里没有水位线的新群，回看这么多天。
- `--exclude-muted`：跳过我设了免打扰的群。

输出 `data`：

| 字段 | 含义 |
| --- | --- |
| `candidates[]` | 有新消息的群：`chat_id`、`name`、`description`、`external`（外部群）、`chat_link`、`is_new`、`watermark_ms`、`since_ms`（从这个时间之后读）、`latest_ms` |
| `scanned` | 探测过的群数 |
| `skipped` | 已拉黑的群（群组档案里「是否关注」未勾选，见 `feishu-inbox ignore`）和默认跳过的外部群，不探测 |
| `errors[]` | 探测失败的群和原因（常见为外部群或权限不足），不影响其他群 |
| `stopped` | 停止原因：`miss_limit` / `max_chats` / `exhausted` |

## 怎么用结果

- 只是回答"哪些群有新消息"时：按 `candidates` 顺序列出群名和最新消息时间（`latest_ms` 转东八区时间），并附 `chat_link`。
- 要继续总结或抽取待办时：把 `candidates` 交给 feishu-inbox-run 的后续步骤，不要自己读消息。
- `errors` 不为空时，简要告诉用户哪些群读不了及原因。
