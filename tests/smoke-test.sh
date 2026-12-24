#!/usr/bin/env bash
# Copyright 2026 Detections AI
# SPDX-License-Identifier: Apache-2.0
#
# Installs MARVEL into a scratch git repository and checks that its hooks answer.
#
#   tests/smoke-test.sh
#
# It installs what git tracks here, so `git add` a new file first.
# Needs what bin/marvel-init needs: git, Node, pnpm and, on a cold pnpm store, the
# network. The LLM evaluator is turned off in the scratch repository, so no Claude
# account is used.

set -euo pipefail
unset CDPATH

SOURCE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# Directly under /tmp: the daemon's socket path has to stay under 104 bytes on macOS.
WORK="$(mktemp -d /tmp/marvel-smoke.XXXXXX)"
WORK="$(cd "$WORK" && pwd -P)"
HOST="$WORK/host"
SESSION="smoke-session"
ENGINE="$HOST/marvel/tools/hooks"

# A private temp directory, so the daemon started here is the only one cleanup can find.
export TMPDIR="$WORK/t"
mkdir -p "$TMPDIR" "$HOST/.claude"

cleanup() {
  local pid_file pid
  for pid_file in "$TMPDIR"/mhd-*/p-project-*.pid; do
    [ -f "$pid_file" ] || continue
    pid="$(cat "$pid_file")"
    kill "$pid" 2>/dev/null || continue
    # It still writes its log while it shuts down. Give it up to five seconds.
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.5
    done
  done
  rm -rf "$WORK" || true
}
trap cleanup EXIT

pass() { printf 'ok   %s\n' "$1"; }
fail() {
  printf 'FAIL %s\n' "$1" >&2
  [ $# -lt 2 ] || printf '%s\n' "$2" >&2
  exit 1
}

expect_contains() {
  case "$2" in
    *"$3"*) pass "$1" ;;
    *) fail "$1: expected to find: $3" "$2" ;;
  esac
}

# Runs one hook the way Claude Code does: JSON on stdin, JSON on stdout.
hook() {
  printf '%s' "$2" | CLAUDE_PROJECT_DIR="$HOST" "$ENGINE/scripts/marvel-hook.sh" "$1"
}

commit_all() {
  git -C "$HOST" add -A
  git -C "$HOST" -c user.name=smoke -c user.email=smoke@example.com -c commit.gpgsign=false commit -qm "$1"
}

# A host that is not a Node project and already has a hook and an ignore list of its own.
git init -q "$HOST"
printf 'print("hello")\n' >"$HOST/app.py"
printf 'lib/\n' >"$HOST/.gitignore"
cat >"$HOST/.claude/settings.json" <<'JSON'
{ "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "./host-stop.sh" }] }] } }
JSON
commit_all "host"

"$SOURCE/bin/marvel-init" "$HOST"
expect_contains "the host's own hook is kept" "$(cat "$HOST/.claude/settings.json")" "./host-stop.sh"
[ -n "$(git -C "$HOST" ls-files --others --exclude-standard marvel/tools/hooks/src/lib)" ] \
  || fail "the host's lib/ rule hides the engine's src/lib"
pass "the engine's src/lib can be committed"
commit_all "install"

"$SOURCE/bin/marvel-init" "$HOST" >/dev/null
[ -z "$(git -C "$HOST" status --porcelain)" ] || fail "a second install changed files" "$(git -C "$HOST" status --short)"
pass "a second install changes nothing"

node -e '
  const fs = require("fs");
  const config = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  config.agent_evaluator.enabled = false;
  fs.writeFileSync(process.argv[1], JSON.stringify(config));
' "$HOST/marvel/security/config.json"

cd "$HOST"
common="\"session_id\":\"$SESSION\",\"cwd\":\"$HOST\",\"transcript_path\":\"$WORK/transcript.jsonl\""

output="$(hook session-start "{$common,\"hook_event_name\":\"SessionStart\",\"source\":\"startup\"}")"
expect_contains "session-start reports the run" "$output" "MARVEL Active"

output="$(hook pre-tool-use "{$common,\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"git push --force origin main\"}}")"
expect_contains "the command gate denies a force push to main" "$output" '"permissionDecision":"deny"'

output="$(hook permission-request "{$common,\"hook_event_name\":\"PermissionRequest\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"git status\"}}")"
expect_contains "the permission gate allows git status" "$output" '"behavior":"allow"'

output="$(hook pre-tool-use "{$common,\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"Edit\",\"tool_input\":{\"file_path\":\"$HOST/total.test.ts\",\"old_string\":\"a\",\"new_string\":\"b\"}}")"
expect_contains "an edit to a test file gets lessons" "$output" "MARVEL Context"

# The variables Claude Code sets for its Bash tool. With them, health also requires the daemon.
if ! output="$(CLAUDECODE=1 CLAUDE_PROJECT_DIR="$HOST" CLAUDE_CODE_SESSION_ID="$SESSION" "$ENGINE/scripts/marvel" query health)"; then
  fail "marvel query health" "$output"
fi
expect_contains "marvel query health" "$output" '"ok": true'

hook session-end "{$common,\"hook_event_name\":\"SessionEnd\",\"reason\":\"other\"}" >/dev/null
printf 'Smoke test passed.\n'
