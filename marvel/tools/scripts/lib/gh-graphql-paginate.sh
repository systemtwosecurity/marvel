#!/bin/bash
# Sourced, never executed: the shebang only tells shellcheck this is bash.
#
# Shared GraphQL cursor-pagination for a PR's reviewThreads.
#
# `reviewThreads` has no `orderBy`, so a single `first: 100` page undercounts
# on PRs past 100 threads, and callers need every page. This is the one copy
# of that loop; each caller passes only its own node field-selection.
#
# FAILS LOUD. A page that errors, or whose expected
# `.data.repository.pullRequest.reviewThreads.nodes` path is null/absent (a
# 200 with a null body — auth scope loss, a deleted PR, a GraphQL error
# object), makes the function return non-zero rather than contributing
# nothing. Without the `jq -e` guard, jq's `$acc + null` is the identity, so a
# null page would be silently swallowed and the loop would stop early with a
# truncated result reported as complete — the exact "false CLEAN / silently
# wrong dataset" failure the pagination was added to prevent.
#
# Usage:
#   paginate_review_threads <owner> <repo> <pr> <node_selection>
# Prints a JSON array of every reviewThreads node to stdout; returns non-zero
# on any fetch/parse failure. Callers under `set -e` abort automatically on
# the failed command substitution; callers without `-e` must check the status.

paginate_review_threads() {
  local owner="$1" repo="$2" pr="$3" node_selection="$4"
  local cursor=null page nodes has_next end_cursor

  # Accumulate each page's nodes array as one line in a temp file, then merge
  # with `jq -s add` at the end. Do NOT pass pages as `--argjson` argv: a page
  # of 100 threads with untruncated comment bodies can exceed Linux's 128 KiB
  # per-argument execve limit (MAX_ARG_STRLEN), so an argv accumulator would
  # hard-fail on exactly the >100-thread PRs this pagination exists for. Piping
  # into jq has no such bound.
  local acc_file
  acc_file=$(mktemp) || return 1

  while :; do
    # The tr strips raw control characters that bot comment bodies can carry
    # and jq rejects as invalid JSON. Raw \n is kept so callers' line-anchored
    # matchers are never silently un-anchored — it fails the jq parse instead.
    page=$(gh api graphql -f query="{
      repository(owner: \"$owner\", name: \"$repo\") {
        pullRequest(number: $pr) {
          reviewThreads(first: 100, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes { $node_selection }
          }
        }
      }
    }" | tr -d '\000-\011\013-\037') || { rm -f "$acc_file"; return 1; }

    # `jq -e` exits non-zero when the result is null or false, so an absent
    # nodes path fails loud here instead of being swallowed downstream.
    nodes=$(printf '%s' "$page" | jq -e -c '.data.repository.pullRequest.reviewThreads.nodes') || { rm -f "$acc_file"; return 1; }
    # Guard the append like its two siblings above: a failed write (TMPDIR full
    # or read-only while dumping a >100-thread PR) must fail LOUD, not silently
    # drop the page and let `jq -s add` return a truncated array — or `null`
    # from an empty file — reported as complete.
    printf '%s\n' "$nodes" >>"$acc_file" || { rm -f "$acc_file"; return 1; }

    has_next=$(printf '%s' "$page" | jq -r '.data.repository.pullRequest.reviewThreads.pageInfo.hasNextPage')
    [ "$has_next" != "true" ] && break
    end_cursor=$(printf '%s' "$page" | jq -r '.data.repository.pullRequest.reviewThreads.pageInfo.endCursor')
    cursor="\"$end_cursor\""
  done

  # `-s add` concatenates the per-page arrays (and yields [] for a single empty
  # page), reading them from the file over stdin — no argv-size bound.
  local out rc
  out=$(jq -s -c 'add' "$acc_file")
  rc=$?
  rm -f "$acc_file"
  [ "$rc" -eq 0 ] || return 1
  printf '%s' "$out"
}
