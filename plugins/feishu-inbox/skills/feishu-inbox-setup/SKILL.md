---
name: feishu-inbox-setup
description: 配置飞书群消息助理用的多维表格：已有表格就复用，用户有历史表格就帮他对好表和列再绑定，都没有才按模板新建；管理群黑名单。用户说"配置群消息助理""用我已有的表格""绑定多维表格""换一个表格""不要再看 XX 群""屏蔽 XX 群""恢复 XX 群"，或 feishu-inbox 命令报 not_initialized / config_incomplete 时使用。
---

# 配置群消息助理的多维表格

目标：表格只建一次，之后一直复用；用户已有历史表格时，对好表和列后绑定，不另建新表。

所有命令输出 JSON，成功 `{"ok": true, "data": ...}`，失败 `{"ok": false, "error": {"code", "message"}}`。前置条件（lark-cli 登录、scope）见 feishu-inbox-run 技能。

## 流程

1. **先看能不能直接复用**：执行 `feishu-inbox init`。
   - 成功且 `action` 为 `reused` / `env` / `discovered`：已复用原表格，把 `data.url` 告诉用户，结束。
   - `action` 为 `created`：本来没有表格，已按模板新建。如果用户提过自己有历史表格，说明情况，问他是否改用历史表格（是则从第 3 步继续，绑定后新建的空表格可让用户自行删除）。
   - `data.notes` 里提示「未按名称查找已有表格」：说明缺 `search:docs:read` 权限，没查同名表格，把这句转告用户。
   - 报 `ambiguous`：有多个同名表格，把错误里的链接列给用户，让他选一个，用 `feishu-inbox init --bind <链接>`。
   - 报 `config_incomplete` 且说配置缺少某些字段（插件升级后新增了列）：直接重新执行 `feishu-inbox init`，它复用原表格并补建缺的列。
   - 报 `config_incomplete` 且说本地配置的表格无法访问：问用户表格是否被删或换了，按他的回答 `--bind` 新链接，或删除配置文件后重新 `init`。
2. **用户主动说要用历史表格**时，先拿到表格链接（`https://xxx.feishu.cn/base/...`）。
3. **看历史表格的结构**：`feishu-inbox inspect <链接>`。
   - `match.<表key>.table` 为 null：模板里这张表在历史表格里没按名字对上。从 `unmatched_tables` 里找意思相同的表。
   - `match.<表key>.missing`：没对上的列。从该表的 `fields` 里找意思和类型都相同的列；找不到的就让工具按模板补建。
   - `match.<表key>.conflicts`：同名但类型不同的列，不能直接用，要映射到别的列，或请用户改列类型。
4. **拟映射并请用户确认**：只写需要改名对应的部分，例如

   ```json
   {"todos": {"table": "我的待办", "fields": {"title": "事项", "due": "截止日期"}}}
   ```

   表 key：`chats`（群组档案）、`digests`（群摘要）、`todos`（待办）、`runs`（运行日志）；字段 key 见插件的 `config/tables.json`。可以先用 `feishu-inbox inspect <链接> --mapping '<JSON>'` 验证，`missing` 只剩可以补建的列、`conflicts` 和 `unknown` 为空再继续。把映射和「会补建哪些列」列给用户，**得到确认后**再执行下一步。
5. **绑定**：`feishu-inbox init --bind <链接> --mapping '<JSON>'`。成功后映射写入配置，之后的 `init` 沿用；要改映射就带新的 `--mapping` 重新执行，要清除（例如列名已改回模板名）用 `--mapping '{}'`。
6. **Bot 群推进（用户要用时）**：巡检机器人就是 lark-cli 当前配置的应用的机器人。请用户在飞书开发者后台为这个应用开通机器人能力和 `im:message:send_as_bot` 权限并发布版本，再把机器人拉进要推进的 Bot 群（只有用户一个人、其余是 Bot 的群）。用 `feishu-inbox members <chat_id>` 检查：`self_bot_in_group` 和 `is_bot_group` 都为 true 才会推进；用 `feishu-inbox push … `（不带 `--send`）预演，不会发消息。
7. **提示持久化**：告诉用户，换机器或在云端容器里运行时本地配置会丢，把表格链接设到环境变量 `FEISHU_INBOX_BASE`，`init` 会自动绑定它（历史表格有映射时，换机器后需要再执行一次第 5 步，或把配置文件一并带过去）。

## 拉黑 / 取消拉黑群

用户说"不要再看 XX 群""屏蔽 XX 群""XX 群不用提取待办"时拉黑；说"恢复 XX 群"时取消。

1. 找 chat_id（oc_ 开头）：用户给的是群名时执行 `lark-cli im +chat-search --as user --query <群名>`。有多个候选就列出群名和 chat_id 让用户选，不要猜；没有结果就请用户给群链接或 chat_id。
2. 拉黑：`feishu-inbox ignore add <chat_id>...`；取消：`feishu-inbox ignore remove <chat_id>...`；查看：`feishu-inbox ignore list`。
3. 告诉用户结果：拉黑后不再扫描、不读消息、不提取待办、不推进；已经写入的待办保留，需要时请用户在待办表里改状态。在群组档案里手工取消勾选「是否关注」效果相同。

## 注意

- 不要在已有可用表格时新建表格；不确定时先问用户。
- 单选列的选项要和模板一致：活跃度「高/中/低」，待办状态「待处理/进行中/已完成/误报」，执行方「人/Bot」，推进状态「未推进/已推进/已跳过」。历史表格的选项不同时，请用户在表里补上这些选项。
- `inspect` 只读，可以随时执行；`init --bind` 会在历史表格里补建缺的表和列，执行前要用户确认。
