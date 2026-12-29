#!/bin/bash
# Copyright 2026 Detections AI
# SPDX-License-Identifier: Apache-2.0
#
# Build dist/mcp-server.cjs, publishing it with an atomic rename.
#
# Its own script rather than an inline `esbuild …` in package.json because the
# bundle has more than one writer: `pnpm run build` (which marvel-hook.sh runs
# under its build lock) and marvel-mcp.sh (which the MCP client spawns, outside
# that lock, whenever dist/ is missing). Both can run at once — a fresh clone
# opened in Claude Code and Codex together does exactly that.
#
# esbuild writes its output incrementally, so a reader that opens the file
# mid-write gets a truncated bundle. The launcher's staleness check makes that
# worse rather than better: a partially written file already exists and already
# has a current mtime, so the rebuild is skipped and `node` execs the fragment.
# It dies with `SyntaxError: Unexpected end of input`, the client drops the
# server, and lesson search is silently gone for the session — which reads as
# "no rule exists" rather than "search is broken", the exact inference this
# whole feature exists to prevent.
#
# Staging in a private directory and renaming into place fixes it for every
# writer at once, and needs no lock shared across two process trees: a rename
# within a filesystem is atomic, so a concurrent reader sees either the old
# complete bundle or the new one, never a partial. Two concurrent builders
# simply publish twice, last writer wins, and both bundles are whole.
#
# The staging directory (rather than a staged file) keeps `--sourcemap` honest:
# esbuild writes `//# sourceMappingURL=mcp-server.cjs.map` relative to the
# outfile, so the map has to arrive under its final name alongside it.

set -uo pipefail

# With CDPATH set, `cd` prints the directory it finds, and the paths captured below would hold it twice.
unset CDPATH
HOOKS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
cd "$HOOKS_DIR" || exit 1

# `mktemp -d`, not `dist/.mcp-stage-$$`. A PID is unique per PID namespace, not
# per writer: a containerised client and a host client sharing one bind-mounted
# tree can both be PID 1234, resolve the same stage path, and have two esbuilds
# write the same file concurrently — reproducing the truncated bundle this whole
# script exists to prevent, and `needs_build()` is mtime-only, so the fragment
# then survives every later session until someone touches a `.ts`. mktemp is
# atomic, cannot alias an existing directory, and makes the PID irrelevant.
mkdir -p dist || exit 1

# Reap by age, never `rm -rf dist/.mcp-stage-*` outright. Unique names mean a
# leaked stage is now permanent where a recycled PID used to overwrite its own
# leftovers — but this script's whole premise is that two builds run at once, so
# an unconditional sweep at startup would delete a live peer's directory
# mid-esbuild and fail its `mv`. A build takes seconds; an hour is unambiguously
# dead. Covers the cases no trap can: SIGKILL, OOM, a pulled power cord.
find dist -maxdepth 1 -type d -name '.mcp-stage-*' -mmin +60 -exec rm -rf {} + 2>/dev/null || true

STAGE="$(mktemp -d dist/.mcp-stage-XXXXXX)" || exit 1

# `rm -rf "$STAGE"`, not the two hard-coded filenames it replaced: mktemp
# guarantees this directory is fresh and ours, so there is nothing to be
# defensive about, and the old form left the directory standing behind a
# swallowed `rmdir` failure if esbuild wrote anything else into it.
cleanup() { rm -rf "$STAGE"; }

# TERM and INT as well as EXIT, because an EXIT trap alone does not survive the
# way this script is actually killed. Measured, not assumed: a bare
# `kill -TERM` on the script does run the EXIT trap, but under `timeout` — which
# is precisely how marvel-mcp.sh runs the build on a cold clone — it does not,
# and the stage directory leaks. So the single most likely abnormal exit was
# also the one case the trap did not cover. `exit` inside the handler re-enters
# EXIT; `rm -rf` is idempotent, so the second call is a no-op rather than a bug.
trap 'cleanup; exit 143' TERM
trap 'cleanup; exit 130' INT
trap cleanup EXIT

# Bare `esbuild`, matching the three sibling bundle scripts, NOT `npx esbuild`.
# This runs under `pnpm run`, so node_modules/.bin is already on PATH and npx
# buys nothing except a registry fallback — which fires in exactly the scenario
# this script exists for (a checkout with no dist/, which is usually a checkout
# with no node_modules), fetching and executing an unpinned package as the
# developer. The MCP client spawns us outside the permission gate, so nothing
# would prompt. MARVEL's own bash gate denies `npx` by name for this reason.
if ! esbuild src/mcp/server.ts \
  --bundle \
  --platform=node \
  --target=node26 \
  --format=cjs \
  --outfile="$STAGE/mcp-server.cjs" \
  --sourcemap \
  --external:fsevents \
  --external:@anthropic-ai/claude-agent-sdk; then
  exit 1
fi

# Map first, bundle last: the bundle is what `exec node` loads, so it is the
# rename that publishes this build.
mv -f "$STAGE/mcp-server.cjs.map" dist/mcp-server.cjs.map || exit 1
mv -f "$STAGE/mcp-server.cjs" dist/mcp-server.cjs || exit 1
