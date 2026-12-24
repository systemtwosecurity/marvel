#!/usr/bin/env bash
# Copyright 2026 Detections AI
# SPDX-License-Identifier: Apache-2.0
#
# Agent worktree lifecycle handler for Claude Code's WorktreeCreate /
# WorktreeRemove hooks.
#
# WHY THIS IS NOT A NORMAL MARVEL HOOK
# ------------------------------------
# Every other MARVEL hook speaks JSON on stdout. WorktreeCreate does not:
# Claude Code reads a WorktreeCreate command hook's stdout as the *bare absolute
# path* of the worktree the hook created, and — critically — once ANY
# WorktreeCreate hook is configured, Claude Code no longer runs its own native
# git worktree creation. So the hook MUST create a real worktree and echo its
# path. Returning MARVEL's usual `{}` makes Claude Code treat `{}` as the path
# and abort with "hook returned a path that is not a directory: .../{}". That
# is exactly why marvel-hook.sh routes worktree-create/remove HERE instead of
# through the JSON daemon.
#
# BEHAVIOR
# --------
# create: If the directory that holds the shared git dir has its own worktree
#         management — a `worktrees/` dir AND both `create` and `remove` of
#         `worktreeScripts` in marvel/repo.json — delegate to those scripts, so
#         agent worktrees get the same location and setup as the ones a person
#         creates. Otherwise fall back to a plain worktree under
#         `<repo>/.claude/worktrees/<name>`, which is where Claude Code would
#         have created one natively, so a normal clone / CI never errors. Either
#         way, the repository's install script, if marvel/repo.json names one, runs
#         in the new worktree (best-effort).
# remove: Mirror the same delegate-or-fallback. The fallback only ever removes
#         under `<repo>/.claude/worktrees/` (where it creates), and keeps any
#         worktree with uncommitted changes.
#
# NOTE: the fallback is deliberately jq-free, so a bare clone / CI without jq
# still works.
#
# Input:  JSON on stdin (or as $2). create -> {"name": "..."};
#         remove -> {"worktree_path": "..."}.
# Output: create -> absolute worktree path on stdout. remove -> nothing.
# Exit:   create -> non-zero on hard failure. remove -> always 0 (non-blocking).

set -uo pipefail
# With CDPATH set, `cd` prints the directory it finds, and the paths captured below would hold it twice.
unset CDPATH

# Harden PATH so pnpm resolves under a GUI-launched Claude Code (launchd PATH,
# no `mise activate`) — same rationale as marvel-hook.sh.
MISE_SHIMS_DIR="${MISE_DATA_DIR:-$HOME/.local/share/mise}/shims"
if [[ -d "$MISE_SHIMS_DIR" && ":$PATH:" != *":$MISE_SHIMS_DIR:"* ]]; then
  export PATH="$MISE_SHIMS_DIR:$PATH"
fi

# Fail fast instead of blocking on a credential prompt (stdin is already
# consumed, so git would otherwise fall through to the tty helper and hang).
export GIT_TERMINAL_PROMPT=0

ACTION="${1:-}"
INPUT="${2:-}"
if [[ -z "$INPUT" && ! -t 0 ]]; then
  INPUT="$(cat)"
fi

# jq-free extractor for a top-level JSON string field (the fallback runs in
# environments where jq may be absent — same constraint as marvel-hook.sh).
json_field() {
  printf '%s' "$INPUT" \
    | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" \
    | head -1
}

# A string setting of marvel/repo.json, read without jq like the hook input above;
# empty when it is null or missing. $2 narrows the search to the object of that name.
MARVEL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
setting() {
  tr -d '\n' <"$MARVEL_DIR/repo.json" 2>/dev/null \
    | { if [[ -n "${2:-}" ]]; then grep -oE "\"$2\"[[:space:]]*:[[:space:]]*\{[^{}]*\}"; else cat; fi; } \
    | grep -oE "\"$1\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" \
    | head -1 | sed 's/.*"\([^"]*\)"$/\1/'
}

# The same, for a script this hook runs: a path inside the repository or nothing.
script_setting() {
  local value
  value="$(setting "$1" worktreeScripts)"
  case "/$value/" in
    //*/ | */../*)
      [[ -n "$value" ]] && echo "agent-worktree: refusing worktreeScripts.$1 '$value': not a path inside the repository" >&2
      return 0
      ;;
  esac
  printf '%s' "$value"
}

# True iff $1 is a real linked git worktree (its `.git` is a file, not a dir).
is_linked_worktree() {
  [[ -f "$1/.git" ]] && git -C "$1" rev-parse --is-inside-work-tree >/dev/null 2>&1
}

# Best-effort dependency install in a freshly created worktree so the subagent
# has node_modules, through the repository's own install script if it has one. The
# script comes from this hook's checkout, since the new worktree's branch may
# predate it, and it is expected to trust the worktree's .mise.toml before
# installing. A worktree that
# already has node_modules (re-entry, or the delegate installed it) only gets its
# .mise.toml trusted, so work in progress there is never reinstalled. Never fails
# the hook, and never writes to stdout (which must carry only the worktree path).
INSTALL_SCRIPT="$(script_setting install)"
INSTALL_FLAG="$(setting installFlag worktreeScripts)"
if [[ -n "$INSTALL_FLAG" && "$INSTALL_FLAG" != -* ]]; then
  echo "agent-worktree: refusing worktreeScripts.installFlag '$INSTALL_FLAG': not a flag" >&2
  INSTALL_FLAG=""
fi
BOOTSTRAP="$MARVEL_DIR/../$INSTALL_SCRIPT"
maybe_install() {
  local dir="$1"
  if [[ -d "$dir/node_modules" ]]; then
    if [[ -f "$dir/.mise.toml" ]] && command -v mise >/dev/null 2>&1; then
      mise trust --quiet "$dir/.mise.toml" >&2 \
        || echo "agent-worktree: mise trust failed for $dir/.mise.toml" >&2
    fi
    return 0
  fi
  [[ -z "$INSTALL_SCRIPT" ]] && return 0
  if [[ ! -x "$BOOTSTRAP" ]]; then
    echo "agent-worktree: $BOOTSTRAP not found; skipping install for $dir" >&2
    return 0
  fi
  "$BOOTSTRAP" ${INSTALL_FLAG:+"$INSTALL_FLAG"} "$dir" >&2 \
    || echo "agent-worktree: dependency install failed in $dir (worktree still usable)" >&2
  return 0
}

# Resolve the project repo. Claude Code sets CLAUDE_PROJECT_DIR; fall back to
# the current directory (the session cwd) when it is absent.
REPO="${CLAUDE_PROJECT_DIR:-$PWD}"
git_c() { git -C "$REPO" "$@"; }

# Create the fallback worktree $2 on branch $1. Every `-b` is --no-track so a
# new branch never writes the shared .git/config, and the one arm that wants an
# upstream sets it afterwards, best-effort. git's stdout and stderr both go to
# stderr: stdout carries only the worktree path, and a failure names its cause
# in Claude's log.
add_worktree() {
  local name="$1" dest="$2" base="" ref base_branch
  if git_c rev-parse --verify --quiet "refs/heads/$name" >/dev/null 2>&1; then
    git_c worktree add "$dest" "$name" >&2 || return 1
  elif git_c rev-parse --verify --quiet "refs/remotes/origin/$name" >/dev/null 2>&1; then
    git_c worktree add --no-track -b "$name" "$dest" "origin/$name" >&2 || return 1
    git_c branch --set-upstream-to="origin/$name" "$name" >&2 \
      || echo "agent-worktree: could not set upstream origin/$name for $name" >&2
  else
    # A deterministic base, whatever branch the main checkout is on.
    base_branch="$(setting baseBranch)"
    for ref in "origin/${base_branch:-main}" origin/main origin/master; do
      if git_c rev-parse --verify --quiet "refs/remotes/$ref" >/dev/null 2>&1; then
        base="$ref"
        break
      fi
    done
    [[ -z "$base" ]] && base="$(git_c symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null || true)"
    [[ -z "$base" ]] && base="HEAD"
    git_c worktree add --no-track -b "$name" "$dest" "$base" >&2 || return 1
  fi
  is_linked_worktree "$dest"
}

# The shared git dir: a bare repo in a managed layout, or <repo>/.git in a
# normal clone. Its parent is the management root that holds tools/ + worktrees/.
COMMON_DIR="$(git_c rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
MGMT_ROOT=""
[[ -n "$COMMON_DIR" ]] && MGMT_ROOT="$(cd "$(dirname "$COMMON_DIR")" && pwd)"

# Delegate only when the FULL managed layout is present: a sibling `worktrees/` dir
# and BOTH lifecycle hooks executable. Gating create and remove on one shared
# decision keeps them symmetric — a half-installed layout (only one hook) must
# not create via the delegate yet refuse to remove via the fallback (leak).
CREATE_SCRIPT="$(script_setting create)"
REMOVE_SCRIPT="$(script_setting remove)"
CREATE_DELEGATE="$MGMT_ROOT/$CREATE_SCRIPT"
REMOVE_DELEGATE="$MGMT_ROOT/$REMOVE_SCRIPT"
USE_DELEGATE=false
if [[ -n "$MGMT_ROOT" && -n "$CREATE_SCRIPT" && -n "$REMOVE_SCRIPT" && -d "$MGMT_ROOT/worktrees" \
      && -x "$CREATE_DELEGATE" && -x "$REMOVE_DELEGATE" ]]; then
  USE_DELEGATE=true
fi

case "$ACTION" in
  create)
    NAME="$(json_field name)"
    if [[ -z "$NAME" ]]; then
      echo "agent-worktree: WorktreeCreate hook received no name" >&2
      exit 1
    fi
    if [[ "$NAME" == -* ]]; then
      echo "agent-worktree: refusing worktree name starting with '-': $NAME" >&2
      exit 1
    fi

    DEST=""
    if $USE_DELEGATE; then
      DEST="$(printf '%s' "$INPUT" | "$CREATE_DELEGATE")" || exit $?
    else
      # Fallback: a plain worktree under <repo>/.claude/worktrees/<name>
      # (gitignored, where Claude Code creates native worktrees).
      if [[ -z "$COMMON_DIR" ]]; then
        echo "agent-worktree: not a git repository ($REPO)" >&2
        exit 1
      fi
      DEST="$REPO/.claude/worktrees/$NAME"
      if [[ -d "$DEST" ]]; then
        # Idempotent only if DEST is genuinely a linked worktree. A leftover
        # plain dir from a partial failure must NOT be adopted — that would drop
        # the subagent into the main checkout with no isolation.
        if is_linked_worktree "$DEST"; then
          maybe_install "$DEST"
          echo "$DEST"
          exit 0
        fi
        echo "agent-worktree: $DEST exists but is not a linked worktree" >&2
        exit 1
      fi
      mkdir -p "$(dirname "$DEST")"
      git_c fetch origin --quiet 2>/dev/null || true
      # Concurrent `git worktree add` runs race in two ways: on .git/config.lock
      # when `-b` writes an upstream, and on another run's half-written
      # .git/worktrees/<name>/commondir. Either way git exits non-zero after
      # creating the branch but before the worktree, so a retry takes the
      # existing-branch arm and succeeds.
      for attempt in 1 2 3 4 5; do
        add_worktree "$NAME" "$DEST" && break
        echo "agent-worktree: git worktree add failed (attempt $attempt of 5)" >&2
        [[ $attempt -lt 5 ]] && sleep "0.$((RANDOM % 9 + 1))"
      done
    fi

    # Whoever produced DEST, it must be a real linked worktree — a `git worktree
    # add` that failed but left a plain dir, or a delegate that echoed a bad
    # path, must NOT be reported as a worktree (no-isolation trap).
    if [[ -z "$DEST" ]] || ! is_linked_worktree "$DEST"; then
      echo "agent-worktree: did not produce a valid worktree (${DEST:-<empty>})" >&2
      exit 1
    fi
    maybe_install "$DEST"
    echo "$DEST"
    ;;

  remove)
    WT_PATH="$(json_field worktree_path)"
    [[ -z "$WT_PATH" ]] && exit 0

    if $USE_DELEGATE; then
      printf '%s' "$INPUT" | "$REMOVE_DELEGATE"
      exit 0
    fi

    [[ -z "$COMMON_DIR" ]] && exit 0
    # The fallback only ever CREATES under <repo>/.claude/worktrees, so it only
    # removes there — never the main checkout or a real user worktree. Compare
    # CANONICAL paths so `..` traversal can't slip past the prefix check.
    wt_real="$(cd "$WT_PATH" 2>/dev/null && pwd -P || true)"
    root_real="$(cd "$REPO/.claude/worktrees" 2>/dev/null && pwd -P || true)"
    if [[ -z "$wt_real" || -z "$root_real" || "$wt_real" != "$root_real"/* ]]; then
      echo "agent-worktree: refusing to remove path outside .claude/worktrees: $WT_PATH" >&2
      exit 0
    fi
    # Keep a worktree with uncommitted changes: never destroy in-progress work,
    # even for a throwaway agent worktree.
    if [[ -n "$(git -C "$wt_real" status --porcelain 2>/dev/null)" ]]; then
      echo "agent-worktree: keeping worktree with uncommitted changes: $wt_real" >&2
      exit 0
    fi
    git_c worktree remove "$wt_real" 2>/dev/null \
      || git_c worktree remove --force "$wt_real" 2>/dev/null \
      || true
    ;;

  *)
    echo "agent-worktree: unknown action '$ACTION' (expected create|remove)" >&2
    exit 1
    ;;
esac
