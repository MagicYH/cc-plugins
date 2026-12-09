#!/usr/bin/env bash
# SessionStart hook：把 rules/*.md 输出到 stdout，作为上下文注入会话。
set -euo pipefail

root="${CLAUDE_PLUGIN_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
shopt -s nullglob
files=("$root"/rules/*.md)
[ ${#files[@]} -eq 0 ] && exit 0

echo "以下是用户的个人工作规则，由 toolkit 插件在会话开始时加载。与项目 CLAUDE.md 冲突时，以项目 CLAUDE.md 为准。"
for f in "${files[@]}"; do
  echo
  cat "$f"
done
