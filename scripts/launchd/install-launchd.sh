#!/usr/bin/env bash
set -euo pipefail

if [ "$(id -u)" -eq 0 ]; then
  echo "❌ 严禁以 root 身份安装 LaunchAgent（S1-A Never Root 红线）。请使用当前登录用户执行。" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
NODE_BIN="$(command -v node)"
TEMPLATE="$SCRIPT_DIR/com.agent-hub.powerstation.plist.template"
TARGET_DIR="$HOME/Library/LaunchAgents"
TARGET_PLIST="$TARGET_DIR/com.agent-hub.powerstation.plist"

mkdir -p "$TARGET_DIR" "$HOME/.agent-hub/logs"

sed \
  -e "s|{{NODE_BIN}}|$NODE_BIN|g" \
  -e "s|{{REPO_DIR}}|$REPO_DIR|g" \
  -e "s|{{HOME_DIR}}|$HOME|g" \
  "$TEMPLATE" > "$TARGET_PLIST"

chmod 600 "$TARGET_PLIST"

echo "✅ 已生成 LaunchAgent 配置：$TARGET_PLIST"
echo "👉 执行以下命令立即启用常驻（Aqua 会话）："
echo "   launchctl bootout gui/\$(id -u) \"$TARGET_PLIST\" 2>/dev/null || true"
echo "   launchctl bootstrap gui/\$(id -u) \"$TARGET_PLIST\""
