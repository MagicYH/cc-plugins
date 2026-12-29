---
name: butler-setup
description: 初始化数字人管家：授权以用户身份读群、新建或绑定多维表格「管家台账」、加文档应用、准备管家后台群、生成触发凭证、建扫描和巡检两条定时任务、自检，以及精简旧表格的多余列。只在管家单聊里由用户本人发起。用户说"初始化管家""配置管家""换了机器，重新绑定管家的表格""检查一下管家配置""重新生成触发凭证""整理管家表格"，或 butler 命令报 not_initialized 时使用。
---

# 初始化管家

目标：表格只建一次，之后一直复用；重复执行只补缺的，不多建表、群和定时任务。

`butler` 不在 PATH 里。下文命令里的 `butler` 都指 `${CLAUDE_PLUGIN_ROOT}/bin/butler`，执行时写这个完整路径。它输出 JSON：成功 `{"ok": true, "data": …}`，失败 `{"ok": false, "error": {"code", "message"}}`。看 `ok` 判断成败。

## 开始前

必须同时满足，否则停下说明原因，不往下做：

- 当前是**管家单聊**（环境变量 `BOTMUX_CHAT_TYPE` 为 `p2p`）。在群里就请用户到单聊说「初始化管家」。
- **管家 Bot 没开 botmux 沙盒**。看会话卡片上有没有「沙盒」一行，看不到就问用户。开着就请他在 Dashboard 的「Bot 配置」里关掉，再新开会话（已有的会话不会变）。原因：
  - 写锁和配置都是 `~/.config/butler` 里的文件。沙盒里的会话各看各的一份，锁管不住别的会话，同时写表会重复或互相覆盖。
  - 白名单沙盒默认看不到这个目录，scratch 沙盒里写的配置会话结束就丢。
- 当前是**用户本人刚发消息触发的回合**。定时任务触发的回合不做初始化：扫描会一直使用定时任务创建人的授权，必须由用户本人建。

不要执行 `lark-cli profile use`、`lark-cli config init`，不改本机已有的 lark-cli 配置。

## 步骤

### 1. 看有没有配置

```bash
butler init
```

- 成功（`action` 为 `checked`）：已经配置过。逐项看 `checks`，再核对第 2、5、6、7、8 步，只补缺的。从 0.3 升级上来的，只缺第 7 步的触发凭证。
  - `tables` 说缺「群档案.群组」这类列：表格是旧版本建的。执行 `butler init --create` 补列，不会另建表格，也不用重走第 3 步；返回 `reused`，`added` 是补上的列。缺授权时先做第 2 步。
  - `removable` 不为空：有旧版本留下的多余列，不影响使用。告诉用户一次，他想精简就按文末「整理旧表格」做。
- `not_initialized`，看 `message`：
  - 「找不到配置」：没有配置过，从第 2 步做起。
  - 「配置 … 缺少」，缺的里面没有 `base_token`：上次建到一半。先做第 2 步，再跳过第 3 步，执行第 4 步的新建命令，它会接着补齐，返回 `reused`，不会再建一个。
  - 「配置 … 缺少」，缺的里面有 `base_token`：不知道表格是哪个，从第 2 步做起。
  - 「不是合法 JSON」：把原文告诉用户，由他修好文件，或删掉后重新绑定。
- 其他错误：按文末「错误处理」。

### 2. 授权

权限一次列全，不要分几次让用户点：

```bash
SCOPES="im:chat:read im:chat.members:read im:message:readonly im:message.group_msg:get_as_user base:app:create base:table:read base:table:create base:table:update base:table:delete base:field:read base:field:create base:field:update base:field:delete base:view:read base:view:write_only base:record:update"
botmux auth check --scope "$SCOPES" --json     # 退出码 0 表示都已就绪，跳过下面这条
botmux auth request --scope "$SCOPES" --json
```

另有一项可选的 `im:chat.members:write_only`：群里除了用户全是 Bot 时，用他的身份把管家拉进去，直接在群里办，不另建影子群。告诉用户它的用途，他不想给就跳过，管家照旧用影子群，不算没配置好。

```bash
botmux auth check --scope "im:chat.members:write_only" --json     # 退出码 0 表示已就绪
```

没就绪、用户也同意的，把它加在 `$SCOPES` 后面一起申请，只点一次；因为它被拒绝或要审批时，去掉它重新申请，不要让其他步骤等它。

| 用途 | 权限 |
| --- | --- |
| 列群、查群名、查免打扰、按群名搜群 | `im:chat:read` |
| 读群成员，显示发送人名字 | `im:chat.members:read` |
| 读群消息 | `im:message:readonly`、`im:message.group_msg:get_as_user` |
| 新建表格 | `base:app:create`、`base:table:update`、`base:table:delete`（只用来删新表格自带的空表） |
| 建表 | `base:table:create`、`base:field:update`、`base:view:write_only`（lark-cli 建表命令要求） |
| 设置默认显示的列 | `base:view:read`、`base:view:write_only` |
| 删掉旧版本的多余列（只在用户同意后） | `base:field:delete` |
| 查表和列、补列 | `base:table:read`、`base:field:read`、`base:field:create` |
| 写群组列（管家多半不在源群，飞书不让它写） | `base:record:update` |

其余记录都由管家 Bot 读写。不需要读单聊和表情回复的权限。

- 授权卡片由 botmux 直接发给用户。告诉用户去卡片里点授权，不要转述链接；然后用返回的 `requestId` 执行 `botmux auth wait --request-id` 等结果。
- `im:message.group_msg:get_as_user` 是敏感权限，可能要企业管理员审批。没批下来就停在这里，告诉用户缺哪个权限、要找管理员审批，批完再说「初始化管家」。

### 3. 问用户：新建还是绑定已有

问清楚并**等用户回答**，不替用户选：

> 管家的台账表格要新建，还是绑定已有的？换机器或重装时选绑定，把原来的表格链接发我，待办和摘要都还在。只能绑定管家自己建过的表格。

### 4. 建表或绑定

新建：

```bash
butler init --app-id "$BOTMUX_LARK_APP_ID" --create
```

绑定，链接换成用户给的：

```bash
butler init --app-id "$BOTMUX_LARK_APP_ID" --bind https://acme.feishu.cn/base/BascnQ3nLx8yVtK2
```

看返回的 `action`：

| `action` | 处理 |
| --- | --- |
| `created` | 已新建，把 `url` 发给用户。有 `view_errors` 时说一声有的列没隐藏，不影响使用，不用重建 |
| `bound` | 已绑定。`added` 不为空时告诉用户补了哪些列 |
| `reused` | 本机已有配置，没有新建，把 `url` 发给用户 |
| `conflict` | 什么都没改。把 `conflicts` 里的列逐条告诉用户，请他改列类型，改完再执行同一条命令 |

### 5. 加文档应用

请用户本人操作：打开表格，右上角「…」→「添加文档应用」，加上管家这个应用，权限选可编辑。做完说一声。

然后执行 `butler init`，`checks` 里 `bot_write_base` 的 `ok` 为 true 才算通过；没通过就把 `hint` 告诉用户，改完再查。表格里有各个群的内容，提醒用户不要把它分享给别人。

### 6. 准备后台群

```bash
butler init --backstage
```

它按群名 `[管家后台]` 找，找到就复用，没有才建，并写进配置。告诉用户：这个群专门跑扫描，平时不用看，可以设免打扰，不要拉别人进来。

### 7. 生成触发凭证

派活时用它叫醒办事群。看 `butler init` 返回的 `dispatch`：`ok` 为 true 就跳过；为 false 时 `hint` 说明原因，连不上 botmux 就请用户检查它是否在运行，凭证缺失或不被接受就请用户在这台机器的**本机终端**执行下面的命令，botmux 不允许在会话里生成，你不要代为执行：

```bash
mkdir -p ~/.config/butler && (umask 077; botmux token create --name butler --scopes trigger --ttl 365d --json | grep -oE 'bmx_[A-Za-z0-9_-]+' | head -1 > ~/.config/butler/trigger-token) && test -s ~/.config/butler/trigger-token && echo 已保存
```

- 把命令原样发给用户，说明看到「已保存」就行。凭证直接写进文件，屏幕上不显示。**不要让他把凭证发到聊天里**，你也不要读出或转述它：拿到的人能触发这台机器上的 Bot 干活。
- 用户说做完了，再执行一次 `butler init`，`dispatch` 的 `ok` 为 true 才算通过。没有它，其余功能照常，只是不能派活。
- 有效期一年。过期、泄露或派活报凭证无效时，请他在本机终端执行 `botmux token list`，用 `botmux token revoke` 加编号吊销旧的，再执行一次上面的生成命令，会覆盖旧文件。

### 8. 建两条定时任务

**8.1 先查 feishu-inbox。** 看 `botmux schedule list` 和 `crontab -l` 里有没有 feishu-inbox 的定时任务，并问用户有没有在别处定时跑它。两者同时定时跑，同一件事会记两遍。有的话请用户先停掉那边，不要擅自替他停；用户答复前不建扫描任务。

**8.2 查重。** 执行 `botmux schedule list`，按 prompt 开头的 `【管家扫描】`、`【管家巡检】` 找：

- 已有且启用，群也对：不再建。列表只显示群 ID 的前 12 位：扫描任务对应配置里的 `backstage_chat_id`，巡检任务对应 `p2p_chat_id`。
- 已有但暂停：问用户是否恢复，用 `botmux schedule resume` 加任务 ID，不新建。
- 已有但群不对，或同一种有多条：列给用户，经他同意后用 `botmux schedule remove` 删掉多余的，再补缺的。

**8.3 建缺的。** 在当前这个用户本人触发的回合里、在单聊里执行：

```bash
BACKSTAGE=$(node -p 'JSON.parse(require("fs").readFileSync(require("os").homedir() + "/.config/butler/config.json", "utf8")).backstage_chat_id')
botmux schedule add "10 9,11,13,15,17,19 * * *" "【管家扫描】按 butler-scan 技能执行一轮" --chat-id "$BACKSTAGE" --silent --top-level
botmux schedule add "40 9,10,11,12,13,14,15,16,17,18,19 * * *" "【管家巡检】按 butler-route 技能巡检一轮" --silent --top-level
```

- 扫描任务落在后台群，巡检任务落在当前单聊。
- 在单聊给后台群建任务被拒绝时，请用户到后台群里亲自说一句「建管家扫描的定时任务」，在那个回合里执行同一条命令，去掉 `--chat-id`。
- 建完再执行一次 `botmux schedule list`，确认两条各只有一条、下次执行时间对得上。
- 频率以后用 `botmux schedule update` 改，不要删了重建。

### 9. 关掉源群里的状态卡片

管家所在的源群里，botmux 每轮会发一张执行进度卡片，会打扰同事。请用户在**每个有管家的源群**里亲自发一次 `/card off`。管家没进任何源群就不用做。以后把管家拉进新群时也要发一次。

### 10. 自检并汇报

再执行一次 `butler init`，告诉用户：

- 哪些通过，哪些还要处理、具体做什么。
- 表格链接。
- 下一次扫描和巡检的时间。想现在就试，可以在后台群说「按 butler-scan 技能执行一轮」，跑完后在单聊说「现在巡检一次」。
- 管家能推进的事，巡检时会派到办事群去办：管家在源群就在源群，否则自动建一个只有他和管家的「影子群」。它只查资料、写方案，不改代码，不替他回复同事。积压多时每轮最多派 3 件。
- 设了免打扰的群不会扫，包括里面 @他 的消息。
- 哪些群的内容不适合交给模型处理，现在就说，用 butler-route 技能的「忽略群」设好再等第一次扫描。

## 整理旧表格

删列**恢复不了**，只在用户本人明确同意后做，不要在初始化时顺手执行。

1. 执行 `butler init`，看 `removable`。为空就只会调整显示的列，告诉用户。
2. 把下面的内容发给用户，**等他明确同意**：

   > 会从表格里删掉这些列：（逐条列出 `removable`）。列里的内容会一起删掉，恢复不了；群名以后看「群组」列。你已经不在的群，「群组」列补不上，删掉后表格里就看不到群名了，只剩群 ID。
   > 另外会把不常看的列隐藏，只隐藏不删，随时可以调出来。你自己调过第一个表格视图的显示列的话，这次会被覆盖。
   > 群多时要几分钟，这期间扫描和记待办可能报错，过后会恢复。

3. 做第 2 步授权。
4. 执行，命令超时设到 10 分钟：

```bash
butler init --tidy
```

- `tidied`：告诉用户 `deleted` 删了哪些列，`groups` 里 `filled` 是补上的群组数、`unfilled` 是补不上的。有 `view_errors` 就转告，再执行一次会接着设置。
- `conflict`：什么都没改，处理同第 4 步。
- 报错或超时：再执行一次会接着做，做过的会跳过。连续两次失败就停下，把原文告诉用户。

## 错误处理

| 错误码 | 处理 |
| --- | --- |
| `auth_required` | 看 `message` 判断：用户授权缺失就回第 2 步；Bot 凭证或 Bot 权限有问题，把原文告诉用户，请他在飞书开发者后台处理 |
| `invalid_args` | 按 `message` 改参数后重试 |
| `shadow_not_private` | 已有同名的 `[管家后台]` 群，但里面不是只有用户和管家。按 `message` 请用户移出多余成员或改名，再重试 |
| `shadow_left` | 后台群还在，但管家不在里面。请用户把管家加回去，再重试 |
| `shadow_unknown` | 不确定后台群建成没有。再执行一次 `butler init --backstage`，它会先按群名查找；不要手工建群 |
| `lock_timeout` | 等一会儿重试一次，仍失败就告诉用户 |
| `lark_error` | 把飞书的原文告诉用户，不要改用新建表格来绕过 |

任何一步失败都停在那一步说明原因。用户处理完说「初始化管家」会从第 1 步重来，已完成的不会重做。
