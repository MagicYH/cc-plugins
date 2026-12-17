---
name: toolstat
description: 查询 Claude Code 中工具、skill、MCP、subagent 的调用量，生成 HTML 报表，列出当前可用的 skill、subagent、MCP，并在用户确认后清理低频 skill 和 subagent。用户问"哪些工具/技能用得多""调用统计""有哪些 skill/MCP/agent""清理不用的 skill/agent"时使用。
---

# toolstat

插件装好后，hook 会自动记录每次工具调用（含失败）、skill、MCP、subagent 调用，以及用户直接输入的 `/命令`，存在 `~/.claude/toolstat/toolstat.db`。`toolstat` 命令已在 PATH 中。

## 选哪个命令

| 用户想要 | 命令 |
|---|---|
| 第一次使用，或想看装插件之前的数据 | `toolstat import`（从会话记录补历史，可重复执行） |
| 看调用排行 | `toolstat report [--days N] [--kind skill\|subagent\|mcp\|tool]` |
| 看图表页面 | `toolstat html [--days N] [--out 路径]`，把生成的文件路径告诉用户 |
| 有哪些 skill、subagent、MCP | `toolstat inventory` |
| 找低频项 | `toolstat prune-candidates [--days 30] [--max-calls 1]` |
| 撤销清理 | `toolstat restore --list`，再 `toolstat restore [批次ID]` |

需要自己处理数据时加 `--json`。

## 清理流程（必须遵守）

绝不自动删除。按以下顺序执行：

1. 运行 `toolstat prune-candidates`，把候选清单给用户看。输出里如果提示数据覆盖不足，要转告用户。
2. 用 AskUserQuestion 让用户勾选要处理的项（multiSelect）。用户没有明确选中的项不能处理。
3. 对选中的项运行 `toolstat remove <目标>...`（不带 `--confirm`，只预演），把预演结果给用户看。
4. 用户再次明确同意后，才运行 `toolstat remove <目标>... --confirm`。
5. 告诉用户批次 ID 和还原命令。

处理方式按来源区分：

- 用户级、项目级的 skill 和 agent：文件移到 `~/.claude/toolstat/trash/<批次>/`，可还原。
- 插件和内置的 skill、subagent：在 `~/.claude/settings.json` 的 `permissions.deny` 加 `Skill(<名称>)` 或 `Agent(<名称>)`，不改插件本身。新会话生效。已实测：调用会被拦截，但名称仍会出现在可用清单里，省不了上下文。要彻底去掉，只能关闭整个插件。

## 限制

- 内置的 skill、subagent 不在磁盘上，`inventory` 列不出来，也就进不了低频候选。只有调用记录里出现过的会单独列出。
- 统计只覆盖 hook 生效之后的数据，以及会话记录里还保留的历史（Claude Code 默认清理 30 天前的会话记录）。
