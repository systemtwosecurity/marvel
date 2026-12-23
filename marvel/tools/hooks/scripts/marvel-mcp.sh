#!/bin/bash
# Copyright 2026 Detections AI
# SPDX-License-Identifier: Apache-2.0
#
# MARVEL lesson-search MCP server launcher.
#
# Started by the MCP client, not by a hook: Claude Code via `.mcp.json`, Codex
# via `[mcp_servers.marvel]` in `.codex/config.toml`. Both speak stdio MCP, so
# one launcher serves both.
#
# Self-locating on purpose. marvel-hook.sh can lean on CLAUDE_PROJECT_DIR
# because Claude Code always sets it; Codex does not, and neither client
# guarantees a cwd. Resolving from this script's own path is the only thing true
# for both, and it makes the launcher work from any worktree.
#
# STDOUT IS THE MCP PROTOCOL STREAM. Every diagnostic here goes to stderr; a
# single stray stdout byte corrupts the JSON-RPC framing and the client drops
# the server.

set -uo pipefail

# With CDPATH set, `cd` prints the directory it finds, and the paths captured below would hold it twice.
unset CDPATH
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
HOOKS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$HOOKS_DIR/../../.." && pwd)"
MCP_CJS="$HOOKS_DIR/dist/mcp-server.cjs"

# Before the toolchain resolution below, not after it. `mise env` picks its
# config by walking up from the CURRENT DIRECTORY, which on entry is whatever
# the client happened to hand us — so resolving the toolchain first would let an
# unrelated project's mise.toml choose the node that runs this bundle, in the
# one script written to be cwd-independent.
#
# It is also what makes the server read the right corpus: the pack loader
# resolves packs from the working directory, not from the bundle's location.
# Without this the server starts cleanly in a foreign cwd, finds nothing, and
# answers every query with "no lesson matched" — which reads as "no rule exists"
# rather than "search is broken".
cd "$REPO_ROOT" || {
  echo "[marvel-mcp] cannot enter repo root $REPO_ROOT" >&2
  exit 1
}

# A failed launch is invisible to telemetry: the server that would report it never
# starts. So the launcher leaves a record in this worktree's git directory, and the
# next server that does start reports it and deletes it (src/mcp/telemetry.ts).
LAUNCH_RECORD=""
if GIT_DIR_ABS="$(git rev-parse --absolute-git-dir 2>/dev/null)"; then
  LAUNCH_RECORD="$GIT_DIR_ABS/marvel/mcp-launch-failure"
fi
export MARVEL_MCP_LAUNCH_RECORD="$LAUNCH_RECORD"
# Set below only when this launch builds; a value inherited from the caller would
# report a build that did not happen.
unset MARVEL_MCP_BUILD_REASON MARVEL_MCP_BUILD_SECONDS

fail_launch() {
  local reason="$1" message="$2"
  echo "[marvel-mcp] $message" >&2
  if [[ -n "$LAUNCH_RECORD" ]]; then
    mkdir -p "$(dirname "$LAUNCH_RECORD")" 2>/dev/null &&
      printf '%s %s\n' "$reason" "$(date +%s)" >"$LAUNCH_RECORD" 2>/dev/null
  fi
  exit 1
}

# Login shells get node from mise/nvm; a GUI-launched client may not. Same
# purpose as the PATH repair in marvel-hook.sh, by a different mechanism: that
# script prepends MISE_SHIMS_DIR, which is cwd-independent by construction and
# is why it can resolve the toolchain before knowing where it is.
#
# `${HOME:-}` and `${BASH_SOURCE[0]:-$0}` above are required by `set -u`: the
# launchd/container spawn this PATH repair exists for is exactly the one with a
# scrubbed environment, and a bare `$HOME` would abort here with "unbound
# variable" — before the node check below that reports a usable diagnostic.
export PATH="${HOME:-}/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if command -v mise >/dev/null 2>&1; then
  eval "$(mise env -s bash 2>/dev/null)" || true
fi

if ! command -v node >/dev/null 2>&1; then
  fail_launch node_missing "node not found on PATH; cannot start lesson search"
fi

# dist/ is gitignored, so a fresh clone or a worktree that has never run the
# hooks has no bundle. Build it once rather than failing the session.
build_reason() {
  if [[ ! -f "$MCP_CJS" ]]; then
    echo missing
  elif [[ -n "$(find "$HOOKS_DIR/src" -type f -name '*.ts' ! -name '*.spec.ts' ! -name '*.test.ts' -newer "$MCP_CJS" -print -quit 2>/dev/null)" ]]; then
    echo stale
  fi
}

# Bounded, like the builds in marvel-hook.sh and marvel-codex-hook.sh. An
# unbounded `pnpm` blocking on a registry or a lockfile would leave the client
# showing the server as permanently "starting" with no further diagnostic.
# Under Claude Code's 30s connect timeout (Codex's is set to 30s in
# .codex/config.toml), so a slow build fails here with a reason rather than as a
# client timeout with none.
BUILD_TIMEOUT_SECONDS=25
TIMEOUT_CMD=""
if command -v timeout >/dev/null 2>&1; then
  TIMEOUT_CMD="timeout $BUILD_TIMEOUT_SECONDS"
elif command -v gtimeout >/dev/null 2>&1; then
  TIMEOUT_CMD="gtimeout $BUILD_TIMEOUT_SECONDS"
fi

BUILD_REASON="$(build_reason)"
if [[ -n "$BUILD_REASON" ]]; then
  # A worktree made before `pnpm install` has no esbuild, and the build's own
  # error ("esbuild: command not found") names neither the cause nor the fix.
  if [[ ! -x "$HOOKS_DIR/node_modules/.bin/esbuild" ]]; then
    fail_launch dependencies_missing \
      "dependencies not installed; run \`pnpm install\` in $HOOKS_DIR, then reconnect marvel in /mcp"
  fi
  echo "[marvel-mcp] building lesson-search bundle…" >&2
  BUILD_STARTED=$SECONDS
  # `</dev/null` is not optional. fd 0 is the client's pipe, and the client
  # writes `initialize` into it the moment it spawns us — so any child that
  # reads stdin eats a JSON-RPC frame off the protocol stream. pnpm alone can
  # prompt (peer-dependency and lockfile-mismatch confirmations), and a
  # swallowed handshake presents as a server that died without answering,
  # i.e. lesson search silently absent. stdout is contained on the next
  # redirect; stdin needs closing just as deliberately.
  #
  # $TIMEOUT_CMD unquoted on purpose: word-splits into `timeout 25`, or vanishes
  # entirely when neither coreutils timeout is installed.
  # shellcheck disable=SC2086
  (cd "$HOOKS_DIR" && $TIMEOUT_CMD pnpm run bundle:mcp </dev/null >&2 2>&1)
  build_status=$?
  if [[ $build_status -eq 124 ]]; then
    fail_launch build_timed_out "build took over ${BUILD_TIMEOUT_SECONDS}s; lesson search unavailable this session"
  elif [[ $build_status -ne 0 ]]; then
    fail_launch build_failed "build failed; lesson search unavailable this session"
  fi
  export MARVEL_MCP_BUILD_REASON="$BUILD_REASON"
  export MARVEL_MCP_BUILD_SECONDS=$((SECONDS - BUILD_STARTED))
fi

exec node "$MCP_CJS"
