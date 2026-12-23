#!/usr/bin/env bash
# 把 rules/*.md 作为上下文注入会话。
#   inject-rules.sh           SessionStart：输出纯文本
#   inject-rules.sh subagent  SubagentStart：输出 JSON，这个事件不接受纯文本
# <!-- main-agent-only --> 到 <!-- /main-agent-only --> 之间的规则只给主 agent。
set -euo pipefail

root="${CLAUDE_PLUGIN_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
event="${1:-session}"
shopt -s nullglob
files=("$root"/rules/*.md)
[ ${#files[@]} -eq 0 ] && exit 0

# pi 的 subagent 是独立进程，上下文压缩后会在自己的进程里触发 SessionStart，靠环境变量识别。
main=1
if [ "$event" = subagent ] || [ "${PI_CODE_SUBAGENT:-}" = 1 ]; then main=0; fi

rules() {
  echo "以下是用户的个人工作规则，由 toolkit 插件在会话开始时加载。与项目 CLAUDE.md 冲突时，以项目 CLAUDE.md 为准。"
  for f in "${files[@]}"; do
    echo
    awk -v main="$main" '
      /^<!-- main-agent-only -->$/ { only = 1; next }
      /^<!-- \/main-agent-only -->$/ { only = 0; next }
      main || !only
    ' "$f"
  done
}

if [ "$event" != subagent ]; then
  rules
  exit 0
fi

text="$(rules)"
text="${text//\\/\\\\}"
text="${text//\"/\\\"}"
text="${text//$'\t'/\\t}"
text="${text//$'\n'/\\n}"
printf '{"hookSpecificOutput":{"hookEventName":"SubagentStart","additionalContext":"%s"}}\n' "$text"
