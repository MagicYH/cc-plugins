# cc-plugins

Claude Code 插件市场。

## 目录结构

```
cc-plugins/
├── .claude-plugin/
│   └── marketplace.json        # 市场清单，列出所有插件
├── plugins/
│   └── <plugin-name>/          # 每个插件一个目录
│       ├── .claude-plugin/
│       │   └── plugin.json     # 插件元信息（必需）
│       ├── bin/                # 可执行文件，Claude Code 自动加入 PATH
│       ├── commands/           # 斜杠命令（*.md）
│       ├── agents/             # 子代理（*.md）
│       ├── skills/             # 技能（<skill-name>/SKILL.md）
│       ├── hooks/
│       │   └── hooks.json      # 钩子配置（只放配置，不放脚本）
│       ├── lib/
│       │   └── hooks/          # 钩子执行的脚本
│       └── README.md
└── README.md
```

## 钩子开发约定

- 钩子脚本放在 `lib/hooks/`，`hooks/hooks.json` 中通过 `${CLAUDE_PLUGIN_ROOT}/lib/hooks/<脚本>` 引用。
- 要把信息写入 Claude 的上下文，按事件选择输出方式：
  - Stop：退出码 0，stdout 输出 `{"decision":"block","reason":"..."}`，`reason` 会交给 Claude 并让它继续一轮；或退出码 2，提示写到 stderr。
  - SessionStart、UserPromptSubmit、PostToolUse 等：可用 `hookSpecificOutput.additionalContext`。Stop 事件不支持该字段。
  - 普通 stdout 文本只显示给用户，Claude 看不到。
- Stop 钩子必须检查输入中的 `stop_hook_active`：为 true 时说明本轮已被拦过一次，应直接放行，避免反复注入。

## 添加新插件

1. 复制 `plugins/botmux-extend` 为 `plugins/<新插件名>`
2. 修改其 `.claude-plugin/plugin.json` 中的 `name`、`description`
3. 在 `.claude-plugin/marketplace.json` 的 `plugins` 数组中添加一项，`source` 指向 `./plugins/<新插件名>`

## 使用方式

```
/plugin marketplace add MagicYH/cc-plugins
/plugin install botmux-extend@cc-plugins
```

### 安装 muxboard（botmux-extend 的命令行工具）

在 Claude Code 内装好插件即可直接用 `muxboard`；在 Claude Code 之外使用，需手动把它加入 PATH。无论哪种方式，都只能在 botmux 会话里运行。

1. 前置依赖
   - Node.js >= 20（`package.json` 的 `engines`），无第三方 npm 依赖，无需 `npm install`。
   - lark-cli：`npm install -g @larksuite/cli`，并完成 bot 身份配置（`lark-cli config init`），`lark-cli auth status` 中 `identities.bot.status` 应为 `ready`。muxboard 调用时固定加 `--as bot`；lark-cli 不在 PATH 时用 `MUXBOARD_LARK_BIN` 指定路径。
   - botmux 环境变量：必需 `BOTMUX_LARK_APP_ID`（缺失时报 `not_in_botmux`）；`init` 还需要 `BOTMUX_CHAT_ID`，并读取 `BOTMUX_CHAT_TYPE`、`BOTMUX_OWNER_OPEN_ID`。botmux 会话会自动注入这些变量。
2. 安装方式
   - Claude Code 内：插件安装后 `bin/` 自动加入 PATH，无需操作。
   - Claude Code 外（终端手动使用、其他 bot 等），任选其一：
     - 把插件的 `bin/` 加入 PATH：`export PATH="<插件目录>/bin:$PATH"`
     - 软链到已在 PATH 中的目录：`ln -s <插件目录>/bin/muxboard ~/.local/bin/muxboard`
     - 在插件目录执行 `npm link`（按 `package.json` 的 `bin` 字段注册全局命令）

     `<插件目录>` 为本仓库的 `plugins/botmux-extend`，或 Claude Code 的安装缓存 `~/.claude/plugins/cache/cc-plugins/botmux-extend/<版本>`（后者随版本升级变化，建议用前者）。
3. 验证
   - `muxboard help`（或不带参数）输出命令列表即安装成功。
   - 在 botmux 会话外执行其他命令会返回 `not_in_botmux`，属正常。
4. 看板配置
   - 配置文件默认为 `~/.config/muxboard/board.json`，可用 `MUXBOARD_CONFIG` 指定其他路径。
   - 首次在普通群（非单聊、非话题群）执行 `muxboard init` 时，若配置不存在，会按插件自带模板新建多维表格，给会话发起人授权并写入配置；其他命令在配置缺失时报 `board_not_initialized`。

### 工作群巡检（patrol 技能）

助理 bot 定时巡检 owner 登记在巡检表里的工作群：提炼各群目标、总结进展写入多维表格，按规则推进（@ 群里负责的 bot）或提醒 owner，最后在单聊里给 owner 发汇总。设计见 [docs/patrol-design.md](docs/patrol-design.md)。

- 配置文件默认为 `~/.config/muxboard/patrol.json`，可用 `MUXBOARD_PATROL_CONFIG` 指定其他路径。
- 首次使用：在助理 bot 的 botmux 会话里执行 `muxboard patrol init`，建表（或用 `--bind` 绑定已有的表）并写入配置。
- 登记群：`muxboard patrol add <chat_id>`，并把助理 bot 拉进该群。
- 定时：在 botmux 里配置定时任务，向助理和 owner 的单聊发送"执行工作群巡检"，建议每 1～2 小时一次。手动发送同样的消息也能触发。

### 建群并登记巡检（new-group 技能）

在助理 bot 的会话里让它"拉个群，把 X、Y 拉进来"：助理用 `botmux create-group` 建群（owner、助理和指定 bot 都在群里），再用 `muxboard patrol add` 登记到巡检表。

### 配合 OpenViking：只用用户原话检索记忆

在 OpenViking 里配置一条 `recallQueryFilters` 规则，检索前只保留 `<user_message>` 里的用户原话；没有该标签时按全文检索。

- 背景：botmux 会把注入的上下文和用户消息一起交给 Claude，用户原话包在 `<user_message>…</user_message>` 里。openviking-memory 插件的 UserPromptSubmit 钩子把整段 prompt 拿去检索，注入内容会污染检索结果。
- 不另写钩子：所有插件的钩子收到同一份输入，别的插件改不了 OpenViking 收到的内容；OpenViking 自带 `recallQueryFilters`（sed 风格规则，检索前改写 query）。
- 配置：写到 `~/.openviking/ovcli.conf`（JSON）。

  ```json
  {
    "plugin": {
      "claude_code": {
        "recallQueryFilters": [
          "s/(?:^(?=[\\s\\S]*<user_message)|<\\/user_message>)[\\s\\S]*?(?:<user_message[^>]*>|$)/\n/g"
        ]
      }
    }
  }
  ```

  不要用环境变量 `OPENVIKING_RECALL_QUERY_FILTERS`：它按逗号拆分规则，而这条规则含逗号。
- 效果（已用 OpenViking 的 `lib/input-filters.mjs` 实测）：
  - 有 `<user_message>`：只保留所有块的内容，多块按换行拼接，标签可带属性。
  - 没有该标签（如人工直接输入）：原文不变，按全文检索。
  - 标签存在但内容为空：检索词为空，OpenViking 按 `short_query` 跳过本轮检索。
- 可选：把同一条规则加到 `captureFilters`，避免注入内容被存成记忆。副作用是 capture 侧的 s 规则也会改写工具输入输出里的字符串，仅在其中含 `<user_message>` 时生效。
- 参考：[OpenViking](https://github.com/volcengine/OpenViking) 的 `examples/agent-hook-plugin`，规则语法见 `hosts/codex/README.md` 的 Input filters 一节。

### 飞书群消息助理（feishu-inbox 插件）

以用户本人身份找出有新消息的群，总结每个群在做什么，抽取与我相关的待办，全部写入多维表格「群消息助理」。不需要把机器人拉进群；可选地在只有我一个人、其余是 Bot 的群里，由应用机器人 @ 等待指示的 Bot 推进不需要人做的待办。详见 [plugins/feishu-inbox/README.md](plugins/feishu-inbox/README.md)。

- 安装：`/plugin install feishu-inbox@cc-plugins`，另需 lark-cli 并以用户身份登录（`lark-cli auth login`，scope 见插件 README）。
- 首次使用：`feishu-inbox init` 复用已有表格（本地配置、环境变量 `FEISHU_INBOX_BASE` 或同名表格），都没有时按模板新建，配置写入 `~/.config/feishu-inbox/config.json`；已有历史表格时让 Claude 按 `feishu-inbox-setup` 技能帮你绑定。
- 运行：对 Claude 说"跑一下群消息助理"（`feishu-inbox-run` 技能）；可单独使用扫描、总结、抽取待办三个技能，或用 `feishu-inbox todo add` 直接创建待办。

### 数字人管家（butler 插件）

装在一个跑在 botmux 上的管家 Bot 里，定时以用户本人身份扫群，把该我做的事和每个群的摘要写进多维表格「管家台账」，在单聊里通知；能推进的事派到办事群去查资料、写方案，不改代码，不替我回复同事。详见 [plugins/butler/README.md](plugins/butler/README.md)，设计见 [docs/butler-design.md](docs/butler-design.md)。

- 安装：`/plugin install butler@cc-plugins`，另需 botmux 和 lark-cli（权限见插件 README）。
- 首次使用：在管家单聊里说「初始化管家」（`butler-setup` 技能）。
- 不要和 feishu-inbox 同时定时跑，否则同一件事会记两遍。

### 写技术文档（toolkit 插件的 tech-doc 技能）

toolkit 放与 botmux 无关的通用插件。tech-doc 技能按"结论先行 → 整体思路和流程图 → 分情况处理 → 关键代码"的顺序写设计方案和模块说明，要求配图、用真实例子、写明未验证项。写完后交给 doc-reviewer subagent 审阅，按"必须改 / 建议改"返回问题清单，改完再审，最多 3 轮；3 轮仍未通过时交付并列出未解决的问题。

- 安装：`/plugin install toolkit@cc-plugins`
- 使用：对 Claude 说"写个设计文档""给这个模块写说明"。骨架和完整示例见 `plugins/toolkit/skills/tech-doc/` 下的 `design-doc.md`、`module-doc.md`。

toolkit 还带了个人工作规则（`plugins/toolkit/rules/` 下的 `communication.md`、`engineering.md`）。插件不支持直接装 rules，所以用 SessionStart hook 在会话开始、`/clear` 和上下文压缩后把它们注入上下文，装上插件即生效；与项目 CLAUDE.md 冲突时以项目为准。

- 改规则：直接改 `plugins/toolkit/rules/*.md`，新增的 `.md` 也会被注入（总长不超过 10,000 字符）。
- 如果 `~/.claude/rules/` 里已经放了同样的文件，删掉它们，否则会重复加载。
- 不想要这些规则：禁用 toolkit 插件（`/plugin` 里操作），tech-doc 也会一起停用。

### 调用统计（toolstat 插件）

统计工具、skill、MCP、subagent 的调用量，用于找出低频项并精简。hook 以异步方式记录每次调用（含失败）和用户直接输入的 `/命令`，存到 `~/.claude/toolstat/toolstat.db`（Node 自带的 SQLite），不拖慢工具调用。

- 安装：`/plugin install toolstat@cc-plugins`，需要 Node 22.5 及以上。
- 首次使用：运行 `toolstat import`，从 `~/.claude/projects` 的会话记录补历史，可重复执行。
- 查询：`toolstat report`（排行）、`toolstat html`（图表页面）、`toolstat inventory`（可用的 skill、subagent、MCP）。也可以直接问 Claude。
- 清理：`toolstat prune-candidates` 只列出低频项。`toolstat remove` 不带 `--confirm` 时只预演，技能要求先经用户确认再执行；`toolstat restore` 可还原。
  - 用户级、项目级的文件：移到回收目录。
  - 插件和内置的项：在 `~/.claude/settings.json` 的 `permissions.deny` 加规则，不用关闭整个插件。已实测：deny 能拦住调用，但名称仍在可用清单里，省不了上下文。

### Ontology（ontology 插件）

用飞书多维表格存人员、PSM、部署流水线、依赖资源、待办及其关系，让 Claude 按名称检索、沿关系多跳查询（例如「这个库出问题会影响哪些服务」），并从对话里提取实体和关系、查重后写入，拿不准的进候选等人确认。详见 [plugins/ontology/README.md](plugins/ontology/README.md)，设计见 [docs/ontology-design.md](docs/ontology-design.md)。

- 安装：`/plugin install ontology@cc-plugins`，另需 lark-cli 并以用户身份登录（scope 见插件 README）。
- 首次使用：`ontology init` 建表（`ontology-setup` 技能），之后对 Claude 提问即可（`ontology-query` 技能）；对话里的新事实由 `ontology-extract` 技能提取，候选由 `ontology-review` 技能审核。
