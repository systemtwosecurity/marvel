#!/bin/bash
# Copyright 2026 Detections AI
# SPDX-License-Identifier: Apache-2.0
#
# MARVEL Hooks Entry Point
#
# Unified entry point for all Claude Code hooks.
# Manages a per-project daemon lifecycle automatically.
#
# Daemon scoping:
#   - Keyed on CLAUDE_PROJECT_DIR hash (one daemon per project directory)
#   - All sessions in the same project share one daemon (main, subagents, peers)
#   - Tracks Claude sessions by ID and Codex activity by idle time
#   - Shuts down when the last Claude session leaves and Codex is idle,
#     or when the project directory is removed (src/lib/daemon-reaper.ts)
#
# NOTE: CLAUDE_CODE_SESSION_ID is unique per subagent (NOT inherited from
# parent), so it CANNOT be used as a shared daemon key. Only CLAUDE_PROJECT_DIR
# is stable across parent + subagent hook invocations.
#
# Features:
#   - Uses a shared daemon for fast hooks
#   - Falls back to direct execution with clear warnings
#   - Daemon tracks active sessions: shutdown only when last session leaves
#
# Usage: marvel-hook.sh <hook-type>
# Input: JSON on stdin (from Claude Code)
# Output: JSON on stdout (to Claude Code)
#

set -o pipefail

# Harden PATH for GUI-launched Claude Code. macOS apps started from Spotlight/
# Dock inherit launchd's PATH, NOT the shell's `mise activate`, so node/pnpm can
# be missing — and the daemon we launch inherits that broken PATH, making the
# format-lint/build hooks fail with `spawnSync pnpm ENOENT`. mise's own guidance
# is to use its static shims dir for non-interactive contexts; prepend it if it
# exists so the hooks resolve the .mise.toml-pinned toolchain regardless of how
# Claude Code was launched. Idempotent and gated on the dir existing.
MISE_SHIMS_DIR="${MISE_DATA_DIR:-$HOME/.local/share/mise}/shims"
if [[ -d "$MISE_SHIMS_DIR" && ":$PATH:" != *":$MISE_SHIMS_DIR:"* ]]; then
  export PATH="$MISE_SHIMS_DIR:$PATH"
fi

HOOK_TYPE="${1:-}"

# WorktreeCreate / WorktreeRemove speak a bare-path contract, NOT JSON: Claude
# Code reads a WorktreeCreate hook's stdout as the created worktree's absolute
# path. Routing them through the JSON daemon below (which fail-opens with `{}`)
# makes Claude Code treat `{}` as the worktree path and abort. Handle them up
# front via the dedicated worktree script — independent of the daemon and of
# CLAUDE_PROJECT_DIR (it self-locates the repo). `exec` hands it our stdin.
case "$HOOK_TYPE" in
  worktree-create)
    exec bash "$(dirname "${BASH_SOURCE[0]}")/agent-worktree.sh" create
    ;;
  worktree-remove)
    exec bash "$(dirname "${BASH_SOURCE[0]}")/agent-worktree.sh" remove
    ;;
esac

# CLAUDE_PROJECT_DIR is always set by Claude Code - build paths from it
if [[ -z "$CLAUDE_PROJECT_DIR" ]]; then
  echo "[marvel-hooks] WARNING: CLAUDE_PROJECT_DIR is unset; emitting {} for $HOOK_TYPE" >&2
  echo '{}' # fail-open: return empty JSON so Claude Code isn't blocked
  exit 0
fi

HOOKS_DIR="$CLAUDE_PROJECT_DIR/marvel/tools/hooks"
DAEMON_CJS="$HOOKS_DIR/dist/daemon.cjs"
CLI_CJS="$HOOKS_DIR/dist/cli.cjs"
# An engine installed as its own package carries tsx; in a workspace the root does.
SOURCE_RUNNER=(pnpm exec tsx)
[[ -x "$HOOKS_DIR/node_modules/.bin/tsx" ]] && SOURCE_RUNNER=("$HOOKS_DIR/node_modules/.bin/tsx")
# Without it tsx reads the tsconfig.json of the directory it starts in, whose `paths` can remap an import.
SOURCE_RUNNER+=(--tsconfig "$HOOKS_DIR/tsconfig.json")

# Bootstrap fail-open: no built artifacts and the engine not installed → do not block the session. A `node_modules` of
# the repository around it does not count: it need not hold what the engine imports.
# Cursor treats empty/non-JSON hook stdout as a hard tool block; emit {} instead.
if [[ ! -f "$CLI_CJS" && ! -d "$HOOKS_DIR/node_modules" ]]; then
  echo "[marvel-hooks] WARNING: no built CLI and no node_modules under '$HOOKS_DIR'; emitting {} for $HOOK_TYPE" >&2
  echo '{}'
  exit 0
fi

# Lifecycle hooks still register the Claude owner and perform cleanup here.
# The native client re-enters with --legacy or --direct on a miss.
case "$HOOK_TYPE" in
  "" | session-start | session-end | --prepare-daemon) ;;
  *)
    client="$HOOKS_DIR/native/target/release/marvel-client"
    [[ "$OSTYPE" == darwin* ]] && client="$HOOKS_DIR/native/marvel-client-macos"
    if [[ -z "${2:-}" && "${MARVEL_SUPPRESS_CAPTURE:-}" != 1 && -x "$client" ]]; then
      shopt -s execfail
      exec "$client" claude "$HOOK_TYPE" "$CLAUDE_PROJECT_DIR"
    fi
    ;;
esac

# Detect best available timeout command (once, before stdin reading).
# Linux has `timeout` (coreutils); macOS needs `gtimeout` (brew install coreutils).
# If neither exists, create a no-op shim so $TIMEOUT_CMD always works.
TIMEOUT_CMD=""
TIMEOUT_NATIVE=true
if command -v timeout >/dev/null 2>&1; then
  TIMEOUT_CMD="timeout"
elif command -v gtimeout >/dev/null 2>&1; then
  TIMEOUT_CMD="gtimeout"
fi

# If no real timeout command, create a no-op shim that strips the duration
# arg and runs the command directly. This means $TIMEOUT_CMD is always valid
# and downstream code never needs conditional branches.
# The shim provides no timeout protection — install coreutils for that.
if [[ -z "$TIMEOUT_CMD" ]]; then
  TIMEOUT_NATIVE=false
  _TIMEOUT_SHIM="${TMPDIR:-/tmp}/marvel-timeout-shim-$(id -u)"
  if [[ ! -x "$_TIMEOUT_SHIM" ]]; then
    printf '#!/bin/sh\nshift\nexec "$@"\n' > "$_TIMEOUT_SHIM" 2>/dev/null
    chmod +x "$_TIMEOUT_SHIM" 2>/dev/null
  fi
  TIMEOUT_CMD="$_TIMEOUT_SHIM"
fi

# Read stdin once, store for reuse (with timeout to avoid hanging).
INPUT=""
if [[ -t 0 ]]; then
  INPUT='{}'
else
  INPUT=$($TIMEOUT_CMD 1 cat 2>/dev/null || true)
  if [[ -z "$INPUT" ]]; then
    INPUT='{}'
  fi
fi

# The running daemon reads session_id from the request. Only a new Node
# process needs the session in its environment.
prepare_session_env() {
  local session_id
  session_id=$(printf '%s\n' "$INPUT" | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)
  export MARVEL_SESSION_ID="${session_id:-default}"
  export CLAUDE_SESSION_ID="$MARVEL_SESSION_ID"
}

# Derive a stable project-scoped daemon ID from CLAUDE_PROJECT_DIR.
# ONE daemon per project directory, shared by main session + all subagents + peers.
# The daemon tracks active sessions internally and self-terminates when empty.
#
# WARNING: Do NOT use CLAUDE_CODE_SESSION_ID here — it is unique per subagent,
# not inherited from parent. Using it causes a daemon-per-subagent leak.
# sha256sum and shasum print the same digest, but neither is universal, so probe
# rather than pick: a minimal Linux host has no perl
# and so no shasum, while sha256sum reached the macOS base system only recently
# and is absent on older ones. Assuming either one leaves PROJECT_HASH empty on
# the platform that lacks it, which silently collapses every project onto the
# daemon id "project-" and its shared build lock. Keep BOTH arms.
if command -v sha256sum >/dev/null 2>&1; then
  PROJECT_HASH=$(printf '%s' "$CLAUDE_PROJECT_DIR" | sha256sum)
else
  PROJECT_HASH=$(printf '%s' "$CLAUDE_PROJECT_DIR" | shasum -a 256)
fi
# Deliberately NOT guarded on an empty PROJECT_HASH. No unconditional early
# return may sit between here and the `case "$HOOK_TYPE"` dispatch below, which is
# where the PreToolUse bash denylist and the permission-request MCP gate run:
# `{}` on stdout means "no restrictions", so returning here is a security
# bypass, not a degraded mode. An empty hash is NOT a reason to return — it
# degrades socket/lock scoping only, so continuing is the safer choice.
# hook-entrypoints.spec.ts pins this: a run with no hash tool on PATH must still
# reach the CLI.
DAEMON_ID="project-${PROJECT_HASH:0:12}"

# Derive the same UID-scoped temp dir as Node's getTempDir()
# os.tmpdir() reads $TMPDIR on macOS (e.g., /var/folders/.../T/)
# Falls back to /tmp on Linux where $TMPDIR is often unset
# Short dir name "mhd-" keeps full socket path well under macOS sun_path limit.
MARVEL_TEMP_DIR="${TMPDIR:-/tmp}/mhd-$EUID"
mkdir -p "$MARVEL_TEMP_DIR" && chmod 700 "$MARVEL_TEMP_DIR" 2>/dev/null

REQUEST_ID="req_$(date +%s)_$RANDOM"
# Short file prefix "p-" + short dir "mhd-{uid}" keeps socket path well under
# the macOS sun_path limit of 104 bytes (~76 chars total, 27 chars of headroom).
LOG_PATH="${MARVEL_TEMP_DIR}/p-${DAEMON_ID}.log"
SOCKET_PATH="${MARVEL_TEMP_DIR}/p-${DAEMON_ID}.sock"
PID_PATH="${MARVEL_TEMP_DIR}/p-${DAEMON_ID}.pid"
BUILD_FAILURE_PATH="${MARVEL_TEMP_DIR}/p-${DAEMON_ID}.build-failed"
BUILD_LOCK_DIR="${MARVEL_TEMP_DIR}/p-${DAEMON_ID}.build-lock"
BUILD_TIMEOUT_SECONDS=30
# A lock with no owner, or a reclaim claim nobody finished, is abandoned once a
# whole build could have run. An owner gets four times that before its pid stops
# being believed, so a slow build is never taken from the hook still running it.
BUILD_LOCK_STALE_SECONDS=$BUILD_TIMEOUT_SECONDS
BUILD_LOCK_OWNER_MAX_AGE_SECONDS=$((BUILD_TIMEOUT_SECONDS * 4))

export MARVEL_DAEMON_ID="$DAEMON_ID"
export MARVEL_REQUEST_ID="$REQUEST_ID"
export MARVEL_LOG_PATH="$LOG_PATH"

# Logging helpers — stderr for user, log file for debug. 2>/dev/null suppresses
# errors if LOG_PATH dir doesn't exist yet (it always does by here, but be safe).
log_warn() {
  echo "[marvel-hooks] WARNING: $1" >&2
  echo "[marvel-hooks] WARNING: $1" >>"$LOG_PATH" 2>/dev/null
}

log_info() {
  echo "[marvel-hooks] $1" >&2
  echo "[marvel-hooks] $1" >>"$LOG_PATH" 2>/dev/null
}

# MARVEL spawning a `claude` child inside this repo makes that child's hooks run
# against this same project, so the child records MARVEL's own prompts as user
# guidance and the promoter later harvests them.
#
# Suppression has to happen in this script, not in the Node handler: call_daemon()
# forwards only {hook, request_id, input} (plus owner_pid on session-start) over
# the Unix socket and NO env, so a
# long-lived daemon evaluates its own environment, where a marker set on a spawned
# child was never present. The handler-side check in user-prompt-submit.ts stays
# for ONE reason: marvel-codex-hook.sh is a second entrypoint with no daemon and
# no guard of its own, so under Codex that check is the only suppression there.
# It does not double as a call_direct backstop here — this guard exits ~390 lines
# before the only reachable call_direct, so that path is unreachable for a
# capture hook.
#
# SCOPED TO CAPTURE HOOKS ON PURPOSE. An unscoped guard here disables every hook
# registered in .claude/settings.json, including the PreToolUse bash denylist and
# the permission-request MCP gate that enforces the inviolate `mcp-deny-` prefix
# and writes decisions.jsonl. Because this variable is guessable and inheritable,
# that would let `MARVEL_SUPPRESS_CAPTURE=1 claude -p '…'` run fully unhooked —
# a security bypass, not a capture preference. Security gates are NOT listed here
# and must never be added; if a capture hook is added later, extend this list, not
# the guard's placement.
# session-start and session-end are the daemon's register/deregister PAIR and
# must be suppressed together or not at all. Suppressing only the end leaves the
# child in activeSessions with its run never finalized.
#
# Suppressing BOTH is what is done here, and it is stronger than suppressing
# neither: a MARVEL-spawned child then never enters the daemon's session set at
# all, so it cannot drive activeSessions to 0 and trigger daemon.ts's
# handleSessionEnd + shutdownEvalSession + self-SIGTERM path while the human is
# still working. It also stops the child creating stray run directories.
case "$HOOK_TYPE" in
  user-prompt-submit | session-start | session-end)
    if [[ "$MARVEL_SUPPRESS_CAPTURE" == "1" ]]; then
      # Breadcrumb: a silent skip is indistinguishable from "MARVEL is broken".
      log_info "capture suppressed for '$HOOK_TYPE' (MARVEL_SUPPRESS_CAPTURE=1)"
      echo '{}' # fail-open, same contract as the checks above
      exit 0
    fi
    ;;
esac

# Check if daemon is running for this project
daemon_running() {
  if [[ ! -S "$SOCKET_PATH" ]] || [[ ! -f "$PID_PATH" ]]; then
    return 1
  fi
  # Verify the PID is actually alive
  local pid
  # Redirect the group so even a PID file disappearing during expansion is quiet.
  { pid=$(<"$PID_PATH"); } 2>/dev/null
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    return 0
  fi
  # Stale — clean up
  rm -f "$PID_PATH" "$SOCKET_PATH" 2>/dev/null
  return 1
}

# Start daemon for this project
start_daemon() {
  # A marked process may USE a daemon but must never CREATE one. Enforced here
  # rather than at the call sites so it holds for every caller by construction —
  # this function already owns its other preconditions (the reuse check below,
  # and scrubbing the marker out of the daemon's own env further down).
  #
  # Why creation specifically: a marked child's session-start is suppressed, so
  # a daemon it spawned would never receive an activeSessions.add, so it would
  # sit at activeSessions={} holding a warm eval child until the reaper's idle
  # timeout, with no session of its own to serve. Callers
  # re-check daemon_running afterwards, so returning here still lets a marked
  # child talk to a daemon that already exists, and otherwise degrades to
  # call_direct, which is right for a short-lived spawned child.
  if [[ "$MARVEL_SUPPRESS_CAPTURE" == "1" ]]; then
    # Logged for the same reason the capture guard logs: a silent refusal is
    # indistinguishable from "MARVEL is broken". If someone exports the marker
    # into their own shell, no daemon is ever created and every hook quietly
    # degrades to call_direct for the whole session — this line is the only
    # thing that explains why.
    #
    # Two constraints on the wording, both enforced by tests. It must not
    # contain "capture suppressed" — that string is asserted ABSENT on a marked
    # pre-tool-use run. And it must not spell the marker as a NAME=VALUE pair:
    # the scrub test greps this function for assignment-shaped text after
    # stripping comments, so a log string that looks like an assignment fails
    # it. Hence "is set" rather than "=1".
    log_info "not creating a daemon: MARVEL_SUPPRESS_CAPTURE is set; using direct execution"
    return 1
  fi

  # If daemon is already running (started by a previous session), reuse it
  if daemon_running; then
    log_info "Daemon already running for project (reusing)"
    return 0
  fi

  # Kill any stale daemon
  if [[ -f "$PID_PATH" ]]; then
    local old_pid
    { old_pid=$(<"$PID_PATH"); } 2>/dev/null
    if [[ -n "$old_pid" ]]; then
      kill "$old_pid" 2>/dev/null || true
    fi
    rm -f "$PID_PATH" "$SOCKET_PATH" 2>/dev/null
  fi

  prepare_session_env
  # Start new daemon in background
  # CRITICAL: Redirect all file descriptors to fully detach from parent
  # Otherwise, Claude Code waits for stdout pipe to close (which daemon keeps open)
  # MARVEL_DEBUG=1: Required for logDebug() to write to the log file.
  # Without this, agent evaluator protocol traces are silently dropped.
  # MARVEL_SUPPRESS_CAPTURE= : a BACKSTOP, not load-bearing today. These are
  # prefix assignments, so they ADD to the inherited environment, and a marked
  # process handing its marker to the daemon would be serious — the daemon is
  # long-lived and keyed on the CLAUDE_PROJECT_DIR hash alone, so the human's
  # real session shares it, and an inherited marker would silently kill capture
  # for that session for the daemon's whole life. As of the early return at the
  # top of this function, no marked process reaches this line at all. Kept
  # because it is what makes that consequence unreachable by TWO independent
  # paths, and it is the surviving one if that early return is ever narrowed.
  # Empty fails the `== "1"` test in both this script and user-prompt-submit.ts.
  # SC1007: the empty assignment is the point. SC2094: LOG_PATH is passed to
  # the child by name and appended to; nothing here reads it.
  # shellcheck disable=SC1007,SC2094
  MARVEL_LOG_PATH="$LOG_PATH" MARVEL_DEBUG=1 \
    MARVEL_PROJECT_ROOT="$CLAUDE_PROJECT_DIR" MARVEL_ROOT="$CLAUDE_PROJECT_DIR/marvel" MARVEL_RUN_DIR="" \
    MARVEL_SUPPRESS_CAPTURE= \
    node "$DAEMON_CJS" start "$DAEMON_ID" </dev/null >>"$LOG_PATH" 2>&1 &
  local daemon_pid=$!
  sleep 0.05
  if ! kill -0 "$daemon_pid" 2>/dev/null; then
    log_warn "Daemon process exited early (pid: $daemon_pid). See $LOG_PATH"
    return 1
  fi

  # Wait briefly for socket to appear (max 500ms)
  local attempts=0
  while [[ ! -S "$SOCKET_PATH" ]] && [[ $attempts -lt 10 ]]; do
    sleep 0.05
    ((attempts++))
  done

  if [[ -S "$SOCKET_PATH" ]]; then
    log_info "Daemon started for project $DAEMON_ID (fast hooks enabled)"
    return 0
  else
    log_warn "Daemon failed to start - using direct execution (slower). See $LOG_PATH"
    return 1
  fi
}

# A healthy daemon needs just one PID check. After a startup attempt, check
# again even on failure because another session may have started the daemon.
ensure_daemon() {
  if daemon_running; then
    return 0
  fi
  if [[ -f "$DAEMON_CJS" ]]; then
    start_daemon
  fi
  daemon_running
}

# Stop daemon for this project
stop_daemon() {
  if [[ -f "$PID_PATH" ]]; then
    local pid
    { pid=$(<"$PID_PATH"); } 2>/dev/null
    if [[ -n "$pid" ]]; then
      kill "$pid" 2>/dev/null || true
    fi
    rm -f "$PID_PATH" "$SOCKET_PATH" 2>/dev/null
    log_info "Daemon stopped for project $DAEMON_ID"
  fi
}

# shellcheck source=marvel/tools/hooks/scripts/marvel-build-lock.sh
source "$(dirname "${BASH_SOURCE[0]}")/marvel-build-lock.sh"

USE_SOURCE_CLI=false
build_is_current() {
  [[ -f "$DAEMON_CJS" && -f "$CLI_CJS" ]] \
    && [[ -z "$(find "$HOOKS_DIR/src" -type f -name '*.ts' ! -name '*.spec.ts' ! -name '*.test.ts' \
      \( -newer "$DAEMON_CJS" -o -newer "$CLI_CJS" \) -print -quit 2>/dev/null)" ]]
}

build_failed_for_current_sources() {
  [[ -f "$BUILD_FAILURE_PATH" ]] \
    && [[ -z "$(find "$HOOKS_DIR/src" -type f -name '*.ts' ! -name '*.spec.ts' ! -name '*.test.ts' -newer "$BUILD_FAILURE_PATH" -print -quit 2>/dev/null)" ]]
}

ensure_current_build() {
  if build_is_current; then
    return 0
  fi

  # Past here the artifacts are missing or stale, and the recovery path calls
  # stop_daemon before rebuilding. A marked process must not take it: that kills
  # the HUMAN's shared daemon — it is keyed on the project dir, not the session —
  # and start_daemon then refuses to recreate it for a marked process, so the
  # stop/start pair is left unbalanced and the daemon stays dead until the
  # human's next hook. It also has no business running a 30s project build or
  # taking the build lock; it is a short-lived guest.
  #
  # Degrade to the TypeScript source instead. That is the same escape the three
  # branches below use, and it touches neither the daemon nor the lock.
  if [[ "$MARVEL_SUPPRESS_CAPTURE" == "1" ]]; then
    USE_SOURCE_CLI=true
    log_info "artifacts missing or stale; marked process uses TypeScript source rather than rebuilding or stopping the daemon"
    return 0
  fi

  if build_failed_for_current_sources; then
    USE_SOURCE_CLI=true
    log_warn "Previous stale build failed with unchanged sources; using TypeScript source for $HOOK_TYPE"
    return 0
  fi

  if [[ "$TIMEOUT_NATIVE" == "false" ]]; then
    USE_SOURCE_CLI=true
    log_warn "No bounded timeout command available; using TypeScript source for $HOOK_TYPE"
    return 0
  fi

  if ! acquire_build_lock; then
    USE_SOURCE_CLI=true
    log_warn "Could not acquire the MARVEL hooks build lock; using TypeScript source for $HOOK_TYPE"
    return 0
  fi

  # Another hook can finish its build between the checks above and the lock.
  if build_is_current; then
    release_build_lock
    return 0
  fi
  if build_failed_for_current_sources; then
    release_build_lock
    USE_SOURCE_CLI=true
    log_warn "Previous stale build failed with unchanged sources; using TypeScript source for $HOOK_TYPE"
    return 0
  fi

  stop_daemon
  log_info "Building marvel-hooks (artifacts missing or stale)..."
  if ! (cd "$HOOKS_DIR" && "$TIMEOUT_CMD" "$BUILD_TIMEOUT_SECONDS" pnpm run build >>"$LOG_PATH" 2>&1); then
    touch "$BUILD_FAILURE_PATH" 2>/dev/null
    USE_SOURCE_CLI=true
    log_warn "Stale build failed; using TypeScript source for $HOOK_TYPE"
  else
    rm -f "$BUILD_FAILURE_PATH" 2>/dev/null
  fi
  release_build_lock
}

# The Claude Code process that ran this hook: the nearest ancestor that is the
# native `claude` binary or the npm `@anthropic-ai/claude-code` CLI. The daemon
# releases a session once this pid is gone (lib/daemon-reaper.ts), so anything
# else must not be reported: a wrapper (`sh -c`, `timeout`, a shell prefix)
# dies with the hook and would release a live session on the next reaper tick.
# Prints nothing when no such ancestor is found (Cursor, unknown launchers),
# which leaves the session unreaped.
resolve_owner_pid() {
  local pid="$PPID" command argv0
  for _ in 1 2 3 4; do
    [[ "$pid" =~ ^[0-9]+$ ]] && ((pid > 1)) || return 0
    command=$(ps -o command= -p "$pid" 2>/dev/null) || return 0
    argv0="${command%% *}"
    if [[ "${argv0##*/}" == "claude" || "$command" == *"@anthropic-ai/claude-code/"* ]]; then
      echo "$pid"
      return 0
    fi
    pid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')
  done
}

# Send request to daemon, return response. $3 is the owner pid, sent only on
# session-start: that is where the daemon registers a session.
# peekHookName in src/lib/daemon-request.ts reads "hook" from the front of the
# line when the spliced-in payload cut it off: keep "hook" the first key.
call_daemon() {
  local hook="$1"
  local input="$2"
  # The legacy protocol uses one JSON line. Lifecycle messages can be
  # pretty-printed. A line break between JSON tokens is whitespace.
  case "$hook" in
    session-start | session-end) input="${input//$'\n'/ }" ;;
  esac
  local owner_field=""
  [[ "${3:-}" =~ ^[0-9]+$ ]] && owner_field="\"owner_pid\":$3,"
  local request
  printf -v request '{"hook":"%s","request_id":"%s",%s"input":%s}' "$hook" "$REQUEST_ID" "$owner_field" "$input"

  # Use nc for fast Unix socket communication (no node startup)
  # The 25s socket timeout outlasts HANDLER_TIMEOUT_MS_SECURITY (20s) so the
  # daemon can return a verdict. Claude's 60s Bash hook timeout covers the
  # whole script, including build and direct fallback. See daemon.ts.
  # Here-string, not `echo | nc`: under pipefail a daemon that answers and
  # closes before nc drains a large request sends echo SIGPIPE, and the 141
  # would read as a daemon failure and force the slower direct path.
  local response
  response=$(nc -w 25 -U "$SOCKET_PATH" <<<"$request" 2>>"$LOG_PATH")
  local nc_exit=$?

  if [[ $nc_exit -ne 0 ]]; then
    log_warn "Daemon request failed (nc exit $nc_exit, request $REQUEST_ID). See $LOG_PATH"
    return 1
  fi

  if [[ -n "$response" ]]; then
    echo "$response"
    return 0
  else
    log_warn "Daemon returned empty response (request $REQUEST_ID). See $LOG_PATH"
    return 1
  fi
}

# Direct execution fallback
call_direct() {
  local hook="$1"
  local input="$2"
  local output
  prepare_session_env
  # Here-strings, not `echo | node`: under pipefail a CLI that exits before
  # draining stdin sends the producer SIGPIPE and the pipeline reports 141, which
  # reads as a failed hook. See the same note in marvel-codex-hook.sh.
  # shellcheck disable=SC2094 # LOG_PATH is passed by name and appended to; nothing reads it
  if [[ "$USE_SOURCE_CLI" == "true" ]]; then
    output=$(MARVEL_SKIP_BUILD_CHECK=1 \
      "${SOURCE_RUNNER[@]}" "$HOOKS_DIR/src/cli.ts" "$hook" <<<"$input" 2>>"$LOG_PATH")
  else
    output=$(node "$CLI_CJS" "$hook" <<<"$input" 2>>"$LOG_PATH")
  fi
  local exit_code=$?
  if [[ $exit_code -ne 0 ]]; then
    log_warn "Direct execution failed (exit $exit_code, request $REQUEST_ID)"
    if [[ "$hook" == "pre-tool-use" ]]; then
      return 1
    fi
  fi
  echo "$output"
}

# Validate hook type
if [[ -z "$HOOK_TYPE" ]]; then
  echo "[marvel-hooks] WARNING: no hook type argument; emitting {}" >&2
  echo '{}'
  exit 0
fi

ensure_current_build
# The source needs the engine's dependencies. Without them an old bundle still runs the gates.
[[ "$USE_SOURCE_CLI" == true && ! -d "$HOOKS_DIR/node_modules" && -f "$CLI_CJS" ]] && USE_SOURCE_CLI=false

# Main logic based on hook type
case "$HOOK_TYPE" in
  --prepare-daemon)
    # Codex cold start. The real request is still on the native client's stdin.
    [[ "$USE_SOURCE_CLI" == "false" ]] && ensure_daemon
    exit $?
    ;;

  session-start)
    # Warn macOS users if using the no-op shim instead of real timeout
    if [[ "$TIMEOUT_NATIVE" == "false" ]] && [[ "$(uname -s)" == "Darwin" ]]; then
      log_warn "No 'timeout' command found. For improved reliability, run: brew install coreutils"
    fi

    # Migration: clean legacy temp dirs and files from prior naming schemes
    [[ -d "/tmp/marvel-hooks" ]] && rm -rf "/tmp/marvel-hooks" 2>/dev/null
    for legacy_dir in "/tmp/marvel-hooks-$EUID" "${TMPDIR:-/tmp}/marvel-hooks-$EUID"; do
      if [[ -d "$legacy_dir" ]]; then
        rm -rf "$legacy_dir" 2>/dev/null
      fi
    done
    # Also clean flat /tmp/marvel-hooks-* files from prior naming scheme
    rm -f /tmp/marvel-hooks-project-*.sock /tmp/marvel-hooks-project-*.pid /tmp/marvel-hooks-project-*.log 2>/dev/null

    # Reap stale daemon files for dead projects (PID not alive or empty)
    for pid_file in "$MARVEL_TEMP_DIR"/p-project-*.pid; do
      [[ -f "$pid_file" ]] || continue
      { stale_pid=$(<"$pid_file"); } 2>/dev/null
      if [[ -z "$stale_pid" ]] || ! kill -0 "$stale_pid" 2>/dev/null; then
        sock_file="${pid_file%.pid}.sock"
        log_file="${pid_file%.pid}.log"
        rm -f "$pid_file" "$sock_file" "$log_file" 2>/dev/null
      fi
    done

    # Start daemon (or reuse existing one), then run the hook. The
    # never-create-when-marked rule lives inside start_daemon, so it holds here
    # without a call-site predicate.
    if [[ "$USE_SOURCE_CLI" == "false" ]]; then
      start_daemon
    fi
    if [[ "$USE_SOURCE_CLI" == "false" ]] && daemon_running; then
      call_daemon "$HOOK_TYPE" "$INPUT" "$(resolve_owner_pid)" || call_direct "$HOOK_TYPE" "$INPUT"
    else
      call_direct "$HOOK_TYPE" "$INPUT"
    fi
    ;;

  session-end)
    # Run hook via daemon or direct.
    # The daemon tracks active sessions internally and self-terminates
    # (SIGTERM to itself) when the last session ends. No stop_daemon needed.
    # Do NOT revive the daemon here — session is ending.
    if daemon_running; then
      call_daemon "$HOOK_TYPE" "$INPUT" || call_direct "$HOOK_TYPE" "$INPUT"
    else
      call_direct "$HOOK_TYPE" "$INPUT"
    fi
    ;;

  *)
    if [[ "${2:-}" != --direct && "$USE_SOURCE_CLI" == "false" ]] && ensure_daemon; then
      call_daemon "$HOOK_TYPE" "$INPUT" || call_direct "$HOOK_TYPE" "$INPUT"
    else
      call_direct "$HOOK_TYPE" "$INPUT"
    fi
    ;;
esac
