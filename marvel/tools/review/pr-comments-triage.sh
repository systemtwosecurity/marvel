#!/usr/bin/env bash
# Partition a PR's inline review comments into LIVE vs OUTDATED, so a fix round
# triages only what still applies.
#
# Why this exists: bot reviewers can re-post their UNRESOLVED
# findings on each new commit, re-anchored onto current lines even when the code
# they describe is already fixed. GitHub marks such a comment `position: null`
# (its diff hunk no longer maps into the latest diff). Acting on those is
# wasted churn. LIVE comments (position != null) are the real work.
#
#   bash marvel/tools/review/pr-comments-triage.sh <PR-number>
#
# Read-only (gh api GET). OUTDATED still means "verify against current HEAD" —
# not "ignore" — but it is a strong signal the finding predates your latest fix.
set -o pipefail

PR="$1"
case "$PR" in
'' | *[!0-9]*)
  echo "usage: pr-comments-triage.sh <PR-number>" >&2
  exit 2
  ;;
esac

if ! command -v gh >/dev/null 2>&1; then
  echo "pr-comments-triage: gh CLI not found" >&2
  exit 1
fi

repo="$(gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null)"
if [ -z "$repo" ]; then
  echo "pr-comments-triage: could not resolve the repo (run inside the checkout)" >&2
  exit 1
fi

# Bot comment bodies can carry raw control characters, which jq
# rejects mid-parse ("control characters from U+0000 through U+001F must be
# escaped"). gh itself caret-escapes most C0 bytes but passes raw \t \n \v \r
# through, and the payload is compact JSON, so raw \000-\037 bytes are never
# structural — strip the full range before jq sees the payload. (Escaped \n/\t
# inside bodies are two-character sequences and pass through untouched.)
comments="$(gh api "repos/$repo/pulls/$PR/comments" --paginate --slurp | tr -d '\000-\037')" || {
  echo "pr-comments-triage: failed to fetch review comments for PR #$PR" >&2
  exit 1
}

# --slurp wraps each response page in an outer array; `add` flattens the pages
# so every jq below sees ONE array (un-slurped, a >100-comment PR ran each jq
# once per page: multi-line counts and a spurious "(none)" per section). This
# is also the parse gate: a payload jq cannot parse past the tr sweep stops
# the run here — sections that print EMPTY while exiting 0 read as "no threads
# to resolve" and let a PR merge over unresolved threads.
comments="$(printf '%s\n' "$comments" | jq -ce 'add // []')" || {
  echo "pr-comments-triage: unparseable review-comments JSON for PR #$PR" >&2
  exit 1
}

# position == null => the comment no longer maps into the current diff (outdated,
# likely already fixed). A short, first-line-of-body summary keeps the output
# scannable; read the full thread on the PR for the ones flagged LIVE.
# Every jq below is guarded: a RUNTIME jq error past the parse gate (e.g. an
# unexpected field type) would otherwise leave a section empty and exit 0.
jq_failed() {
  echo "pr-comments-triage: jq failed rendering PR #$PR — do not trust partial output above" >&2
  exit 1
}

echo "=== LIVE (still map into the current diff — triage these) ==="
echo "$comments" | jq -r '
  [ .[] | select(.position != null) ]
  | if length == 0 then "  (none)"
    else .[] | "  \(.path):\(.line // .original_line)  [\(.user.login)]  \(.body | gsub("\r";"") | split("\n")[0] | .[0:100])"
    end' || jq_failed

echo
echo "=== OUTDATED (no longer in the diff — verify vs HEAD before acting, likely already fixed) ==="
echo "$comments" | jq -r '
  [ .[] | select(.position == null) ]
  | if length == 0 then "  (none)"
    else .[] | "  \(.path):\(.original_line // .original_position)  [\(.user.login)]  \(.body | gsub("\r";"") | split("\n")[0] | .[0:100])"
    end' || jq_failed

echo
live="$(echo "$comments" | jq -r '[ .[] | select(.position != null) ] | length')" || jq_failed
outdated="$(echo "$comments" | jq -r '[ .[] | select(.position == null) ] | length')" || jq_failed
echo "pr-comments-triage: $live live, $outdated outdated. Triage the LIVE set; do not churn on OUTDATED."
