#!/usr/bin/env bash
# Optional availability check; does not select a model or require delegation.
set -euo pipefail
if grep -q '"codex@openai-codex"' "$HOME/.claude/plugins/installed_plugins.json" 2>/dev/null; then
  echo 'Codex plugin: installed. Use its advisor only when independent advice or review is warranted.'
else
  echo 'Codex plugin: not detected. Use an available in-runtime advisor if independent advice or review is warranted.'
fi
