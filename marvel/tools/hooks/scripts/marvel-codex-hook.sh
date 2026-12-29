#!/bin/bash
# Copyright 2026 Detections AI
# SPDX-License-Identifier: Apache-2.0
#
# MARVEL Codex hook entry point.
#
# Usage: marvel-codex-hook.sh <hook-type>
# Input: JSON on stdin from Codex
# Output: JSON on stdout to Codex

set -o pipefail

HOOK_TYPE="${1:-}"

if [[ -z "$HOOK_TYPE" ]]; then
  echo "[marvel-hooks] WARNING: no hook type argument; emitting {}" >&2
  echo '{}'
  exit 0
fi

# The git toplevel wins over CODEX_PROJECT_DIR because Codex may start in a
# subdirectory of the repo, and the hooks live at the repo root. The cost is
# that a cwd inside some OTHER repo resolves to that repo: every `{}` here must
# say so on stderr, because stdout `{}` is indistinguishable from "no
# restrictions".
PROJECT_ROOT=""
PROJECT_ROOT_SOURCE=""
if [[ "${2:-}" == --from-git && "${BASH_SOURCE[0]}" == /*/marvel/tools/hooks/scripts/marvel-codex-hook.sh ]]; then
  # .codex/hooks.json already resolved this absolute path using Git.
  PROJECT_ROOT="${BASH_SOURCE[0]%/marvel/tools/hooks/scripts/marvel-codex-hook.sh}"
  PROJECT_ROOT_SOURCE="git toplevel"
elif PROJECT_ROOT=$(git rev-parse --show-toplevel 2>/dev/null); then
  PROJECT_ROOT_SOURCE="git toplevel"
elif [[ -n "${CODEX_PROJECT_DIR:-}" ]]; then
  PROJECT_ROOT="$CODEX_PROJECT_DIR"
  PROJECT_ROOT_SOURCE="CODEX_PROJECT_DIR"
elif [[ -n "${PWD:-}" ]]; then
  PROJECT_ROOT="$PWD"
  PROJECT_ROOT_SOURCE="PWD"
fi

if [[ -z "$PROJECT_ROOT" ]] || [[ ! -d "$PROJECT_ROOT/marvel/tools/hooks" ]]; then
  echo "[marvel-hooks] WARNING: no MARVEL hooks under project root '${PROJECT_ROOT}' (resolved from ${PROJECT_ROOT_SOURCE:-nothing}; cwd '${PWD:-}', CODEX_PROJECT_DIR '${CODEX_PROJECT_DIR:-}'); emitting {} for $HOOK_TYPE" >&2
  echo '{}'
  exit 0
fi

HOOKS_DIR="$PROJECT_ROOT/marvel/tools/hooks"
CLI_CJS="$HOOKS_DIR/dist/cli.cjs"
LOG_PATH="$PROJECT_ROOT/marvel/runs/.cache/codex-hooks.log"
# An engine installed as its own package carries tsx; in a workspace the root does.
SOURCE_RUNNER=(pnpm exec tsx)
[[ -x "$HOOKS_DIR/node_modules/.bin/tsx" ]] && SOURCE_RUNNER=("$HOOKS_DIR/node_modules/.bin/tsx")
# Without it tsx reads the tsconfig.json of the directory it starts in, whose `paths` can remap an import.
SOURCE_RUNNER+=(--tsconfig "$HOOKS_DIR/tsconfig.json")
client="$HOOKS_DIR/native/target/release/marvel-client"
[[ "$OSTYPE" == darwin* ]] && client="$HOOKS_DIR/native/marvel-client-macos"
if [[ "${2:-}" != --legacy && "${2:-}" != --direct && "${MARVEL_SUPPRESS_CAPTURE:-}" != 1 && -x "$client" ]]; then
  shopt -s execfail
  exec "$client" codex "$HOOK_TYPE" "$PROJECT_ROOT"
fi

# sha256sum and shasum print the same digest, but neither is universal, so probe
# rather than pick: a minimal Linux host has no perl
# and so no shasum, while sha256sum reached the macOS base system only recently
# and is absent on older ones. Assuming either one leaves PROJECT_HASH empty on
# the platform that lacks it, which silently collapses every project onto the
# daemon id "project-" and its shared build lock. Keep BOTH arms.
if command -v sha256sum >/dev/null 2>&1; then
  PROJECT_HASH=$(printf '%s' "$PROJECT_ROOT" | sha256sum | cut -c1-12)
else
  PROJECT_HASH=$(printf '%s' "$PROJECT_ROOT" | shasum -a 256 | cut -c1-12)
fi
# Deliberately NOT guarded on an empty PROJECT_HASH. No unconditional early
# return may sit between here and the `node "$CLI_CJS" codex-hook` call below, which is
# where the PreToolUse bash denylist and the permission-request MCP gate run:
# `{}` on stdout means "no restrictions", so returning here is a security
# bypass, not a degraded mode. An empty hash is NOT a reason to return — it
# degrades socket/lock scoping only, so continuing is the safer choice.
# hook-entrypoints.spec.ts pins this: a run with no hash tool on PATH must still
# reach the CLI.
MARVEL_TEMP_DIR="${TMPDIR:-/tmp}/mhd-$(id -u)"
BUILD_FAILURE_PATH="${MARVEL_TEMP_DIR}/p-project-${PROJECT_HASH}.build-failed"
BUILD_LOCK_DIR="${MARVEL_TEMP_DIR}/p-project-${PROJECT_HASH}.build-lock"
BUILD_TIMEOUT_SECONDS=30
# A lock with no owner, or a reclaim claim nobody finished, is abandoned once a
# whole build could have run. An owner gets four times that before its pid stops
# being believed, so a slow build is never taken from the hook still running it.
BUILD_LOCK_STALE_SECONDS=$BUILD_TIMEOUT_SECONDS
BUILD_LOCK_OWNER_MAX_AGE_SECONDS=$((BUILD_TIMEOUT_SECONDS * 4))

TIMEOUT_CMD=""
if command -v timeout >/dev/null 2>&1; then
  TIMEOUT_CMD="timeout"
elif command -v gtimeout >/dev/null 2>&1; then
  TIMEOUT_CMD="gtimeout"
fi

INPUT=""
if [[ -t 0 ]]; then
  INPUT='{}'
else
  INPUT=$(cat 2>/dev/null || true)
  if [[ -z "$INPUT" ]]; then
    INPUT='{}'
  fi
fi

export MARVEL_PROJECT_ROOT="$PROJECT_ROOT"
export MARVEL_ROOT="$PROJECT_ROOT/marvel"
export CLAUDE_PROJECT_DIR="$PROJECT_ROOT"
mkdir -p "$(dirname "$LOG_PATH")" 2>/dev/null || true
mkdir -p "$MARVEL_TEMP_DIR" && chmod 700 "$MARVEL_TEMP_DIR" 2>/dev/null

log_warn() {
  echo "[marvel-hooks] WARNING: $1" >&2
  echo "[marvel-hooks] WARNING: $1" >>"$LOG_PATH" 2>/dev/null
}

# shellcheck source=marvel/tools/hooks/scripts/marvel-build-lock.sh
source "$(dirname "${BASH_SOURCE[0]}")/marvel-build-lock.sh"

cd "$PROJECT_ROOT" || {
  log_warn "cannot enter project root '$PROJECT_ROOT' (resolved from $PROJECT_ROOT_SOURCE); emitting {} for $HOOK_TYPE"
  echo '{}'
  exit 0
}

USE_SOURCE_CLI=false
build_is_current() {
  [[ -f "$CLI_CJS" ]] \
    && [[ -z "$(find "$HOOKS_DIR/src" -type f -name '*.ts' ! -name '*.spec.ts' ! -name '*.test.ts' -newer "$CLI_CJS" -print -quit 2>/dev/null)" ]]
}

build_failed_for_current_sources() {
  [[ -f "$BUILD_FAILURE_PATH" ]] \
    && [[ -z "$(find "$HOOKS_DIR/src" -type f -name '*.ts' ! -name '*.spec.ts' ! -name '*.test.ts' -newer "$BUILD_FAILURE_PATH" -print -quit 2>/dev/null)" ]]
}

ensure_current_build() {
  if build_is_current; then
    return 0
  fi

  if build_failed_for_current_sources; then
    USE_SOURCE_CLI=true
    log_warn "previous stale build failed with unchanged sources; using TypeScript source for $HOOK_TYPE"
    return 0
  fi

  if [[ -z "$TIMEOUT_CMD" ]]; then
    USE_SOURCE_CLI=true
    log_warn "no bounded timeout command available; using TypeScript source for $HOOK_TYPE"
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
    log_warn "previous stale build failed with unchanged sources; using TypeScript source for $HOOK_TYPE"
    return 0
  fi

  if ! (cd "$HOOKS_DIR" && "$TIMEOUT_CMD" "$BUILD_TIMEOUT_SECONDS" pnpm run build >>"$LOG_PATH" 2>&1); then
    touch "$BUILD_FAILURE_PATH" 2>/dev/null
    USE_SOURCE_CLI=true
    log_warn "stale build failed; using TypeScript source for $HOOK_TYPE"
  else
    rm -f "$BUILD_FAILURE_PATH" 2>/dev/null
  fi
  release_build_lock
}

ensure_current_build
# The source needs the engine's dependencies. Without them an old bundle still runs the gates.
[[ "$USE_SOURCE_CLI" == true && ! -d "$HOOKS_DIR/node_modules" && -f "$CLI_CJS" ]] && USE_SOURCE_CLI=false

if [[ "$USE_SOURCE_CLI" == "false" && -f "$CLI_CJS" ]]; then
  # A here-string, not `printf | node`: with pipefail, a CLI that exits before
  # draining stdin sends the producer SIGPIPE and the pipeline reports 141, which
  # the fail-open below turns into `{}`.
  if OUTPUT=$(node "$CLI_CJS" codex-hook "$HOOK_TYPE" <<<"$INPUT" 2>>"$LOG_PATH"); then
    EXECUTION_STATUS=0
  else
    EXECUTION_STATUS=$?
  fi
else
  if OUTPUT=$(MARVEL_SKIP_BUILD_CHECK=1 "${SOURCE_RUNNER[@]}" "$HOOKS_DIR/src/cli.ts" codex-hook "$HOOK_TYPE" <<<"$INPUT" 2>>"$LOG_PATH"); then
    EXECUTION_STATUS=0
  else
    EXECUTION_STATUS=$?
  fi
fi

if [[ "$EXECUTION_STATUS" -ne 0 ]]; then
  log_warn "hook execution failed (exit $EXECUTION_STATUS) for $HOOK_TYPE. See $LOG_PATH"
  echo '{}'
elif [[ -z "$OUTPUT" ]]; then
  log_warn "hook execution returned an empty response for $HOOK_TYPE. See $LOG_PATH"
  echo '{}'
else
  printf '%s\n' "$OUTPUT"
fi
