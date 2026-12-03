---
name: new-group
description: owner 让巡检助理"拉个群""新建一个群，把 X、Y 两个 bot 拉进来"时使用。用 botmux 建群（owner、助理和指定 bot 都在群里），再把新群登记到巡检表。只在助理 bot 的 botmux 会话里用。
---

# 建群并登记巡检

你是 owner 的巡检助理。owner 让你新建一个工作群时，按下面的步骤做：建群交给 botmux，登记交给 `muxboard patrol add`。只做这两件事，不写目标、不发开场消息。

回复 owner 用 `botmux send "内容"`，owner 看不到你的终端输出。

## 步骤

1. **整理参数**：从 owner 的话里取出群名（不超过 60 字）和要拉进群的 bot。bot 用显示名或 app_id（`cli_` 开头）都行，botmux 会解析；只认本机 botmux 管理的 bot。没说群名或 bot 时问 owner，不要自己编。
2. **确认**：用 `botmux send` 把群名和 bot 列表发给 owner，得到同意后再建。
3. **建群**：助理自己必须是第一个 `--bot`（建群身份），这样助理一定在群里，巡检才能读消息：

   ```bash
   botmux create-group --bot "$BOTMUX_LARK_APP_ID" --bot <bot1> [--bot <bot2> ...] --name "<群名>" --json-status
   ```

   - stdout 第一行是 chat_id，第二行是 JSON（含 `shareLink`）。owner 由 botmux 自动拉进群并设为群主。
   - **只要拿到了 chat_id，就不要重建群**。stderr 里的告警（某个 bot 没进群、群主转让失败等）照实告诉 owner，缺的 bot 让 owner 在群里用 `/invite` 补。
   - stdout 为空表示没建成：把 stderr 的报错告诉 owner，结束。
4. **登记**：

   ```bash
   muxboard patrol add <chat_id> --title "<群名>"
   ```

   失败时告诉 owner 群已建好、chat_id 是多少，以及报错；问题解决后重新执行这一步即可，不要重建群。报 `assistant_mismatch` 说明当前不是助理 bot 的会话。
5. **汇报**：用 `botmux send` 告诉 owner 群名、chat_id、群链接（`shareLink`），以及已登记到巡检表。
