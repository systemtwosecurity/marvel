#!/bin/bash
# Helper script for pr-triage.md slash command
# Fetches PR review thread information for the current branch, or for a given PR
#
# Usage: pr-triage-info.sh [<PR number>]

# pipefail is load-bearing: a command substitution takes the LAST element's status
# and `jq` exits 0 on empty stdin, so a failing `gh` yields an empty comment set
# and the watch loop declares STATE: CLEAN over an unread PR.
set -eo pipefail

# With CDPATH set, `cd` prints the directory it finds, and the paths captured below would hold it twice.
unset CDPATH
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=marvel/tools/scripts/lib/gh-graphql-paginate.sh
# SCRIPT_DIR resolves this committed helper at runtime.
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/gh-graphql-paginate.sh"

if [ "$#" -gt 0 ] && ! [[ "$*" =~ ^[0-9]+$ ]]; then
  echo "Usage: pr-triage-info.sh [<PR number>]" >&2
  exit 2
fi

OWNER=$(gh repo view --json owner --jq '.owner.login')
REPO=$(gh repo view --json name --jq '.name')
if [ "$#" -eq 1 ]; then
  PR_NUM=$1
  BRANCH=$(gh pr view "$PR_NUM" --json headRefName --jq '.headRefName')
else
  BRANCH=$(git branch --show-current)
  PR_NUM=$(gh pr list --head "$BRANCH" --json number --jq '.[0].number')
fi

if [ -z "$PR_NUM" ] || [ "$PR_NUM" = "null" ]; then
  echo "No PR found for branch: $BRANCH"
  exit 1
fi

echo "## Branch: $BRANCH"
echo "## Repository: $OWNER/$REPO"
echo "## PR Number: $PR_NUM"
echo ""

# `gh pr checks --json` exposes `bucket` (pass|fail|pending|skipping|cancel),
# NOT `conclusion` (that field is on the lower-level checks API). Filter on
# bucket. `gh pr checks` also exits non-zero while checks are pending (8) or
# failing (1), so guard with `|| true` — never `|| echo 0`, which would append
# a second line to the value and corrupt the numeric comparison below.
CHECKS_JSON=$(gh pr checks "$PR_NUM" --json name,state,bucket 2>/dev/null || true)
CHECKS_JSON=${CHECKS_JSON:-[]}

echo "### CI Status"
echo ""
echo "$CHECKS_JSON" | jq -r '.[] | "\(.bucket)\t\(.state)\t\(.name)"' 2>/dev/null | sort || echo "No CI checks found."
echo ""

# Summary counts (bucket-based)
TOTAL=$(echo "$CHECKS_JSON" | jq 'length')
PASSED=$(echo "$CHECKS_JSON" | jq '[.[] | select(.bucket == "pass" or .bucket == "skipping")] | length')
FAILED=$(echo "$CHECKS_JSON" | jq '[.[] | select(.bucket == "fail" or .bucket == "cancel")] | length')
PENDING=$(echo "$CHECKS_JSON" | jq '[.[] | select(.bucket == "pending")] | length')
echo "**CI Summary:** $PASSED passed, $FAILED failed, $PENDING pending (of $TOTAL total)"
if [ "$FAILED" -gt 0 ]; then
  echo "⚠️ CI is failing — check failures before triaging review comments."
fi
echo ""

echo "### Unresolved Review Threads"
echo ""
echo "Each entry has both IDs needed: threadId (for resolving) and restId (for replying via in_reply_to)."
echo ""
# Accumulate every page of review threads (the shared helper handles the
# cursor loop and fails loud on a null/errored page — running under `set -e`,
# a non-zero return aborts here rather than yielding a short count).
ALL_THREAD_NODES=$(paginate_review_threads "$OWNER" "$REPO" "$PR_NUM" '
  id
  isResolved
  comments(first: 1) {
    nodes {
      databaseId
      author { login }
      body
      path
      line
    }
  }
')
echo "$ALL_THREAD_NODES" | jq '.[] | select(.isResolved == false) | {threadId: .id, restId: .comments.nodes[0].databaseId, author: .comments.nodes[0].author.login, path: .comments.nodes[0].path, line: .comments.nodes[0].line, body: .comments.nodes[0].body}'
UNRESOLVED_THREADS=$(echo "$ALL_THREAD_NODES" | jq '[.[] | select(.isResolved == false)] | length')
# Comma-separated GraphQL thread ids (empty string if none) — consumed by the
# pr-triage ledger's non-convergence check (new vs. closed findings per cycle).
UNRESOLVED_THREAD_IDS=$(echo "$ALL_THREAD_NODES" | jq -r '[.[] | select(.isResolved == false) | .id] | join(",")')

echo ""
echo "### PR Conversation Comments (issue comments - cannot be resolved, only replied to)"
echo ""
echo "Note: These are general PR comments, not code review comments. Filter: excludes known CI-notification bots and the loop's own output; automated review bots (e.g. Claude Code Review) are included and must be triaged."
echo "To mark as processed, reply with a comment starting with: <!-- pr-triage:COMMENT_ID -->"
echo ""

# `--slurp` is required: without it `gh --paginate` emits one JSON array PER PAGE,
# so any jq wrapping before it reduces runs once per page and returns one line per
# page. Cannot be combined with `--jq` — gh rejects it.
# Bot bodies can carry raw control characters that jq rejects as invalid
# JSON (gh passes raw \t \n \v \r through its sanitizer) — strip
# them first. Deliberately NARROWER than pr-comments-triage.sh's full-range
# strip: raw \n (012) is kept, because deleting it would silently un-anchor
# the (^|\n) sticky-marker matchers below and flip the verdict — a raw
# in-string LF instead still fails the jq parse loudly here.
ALL_COMMENTS=$(gh api "repos/$OWNER/$REPO/issues/$PR_NUM/comments" --paginate --slurp | tr -d '\000-\011\013-\037' | jq 'add // []')

# Shown whether or not the summary already got a triage reply: a reply written
# while the bot was re-posting the summary would otherwise hide the new findings.
HEAD_SHA=$(gh pr view "$PR_NUM" --json headRefOid --jq '.headRefOid')
REPO_CONFIG="${MARVEL_REPO_CONFIG:-$SCRIPT_DIR/../../repo.json}"
REVIEW_BOT=null
PR_COMMENT_SETTINGS='{}'
if [ -f "$REPO_CONFIG" ]; then
  # A file that cannot be read must not pass for a repository with no review bot.
  if ! REVIEW_BOT=$(jq -c '.reviewBot // null' "$REPO_CONFIG"); then
    echo "pr-triage-info: $REPO_CONFIG is not valid JSON" >&2
    exit 1
  fi
  PR_COMMENT_SETTINGS=$(jq -c '.prComments // {}' "$REPO_CONFIG")
fi
MISSING=$(jq -r 'if . == null then empty else
  [("summaryMarker", "sessionMarker", "reviewedShaMarker", "verdictClear", "verdictCount") as $key | select(.[$key] | type != "string") | $key]
  + [("findingsMarkers", "noticeMarkers") as $key | select(.[$key] | type != "array") | $key]
  + [("verdict", "reviewed", "advisory") as $key | select((.labels | objects | .[$key]) | type != "string") | "labels." + $key]
  | join(", ") end' <<<"$REVIEW_BOT")
if [ -n "$MISSING" ]; then
  echo "pr-triage-info: reviewBot in $REPO_CONFIG lacks $MISSING" >&2
  exit 1
fi
REVIEW=$(echo "$ALL_COMMENTS" | jq -c --arg head "$HEAD_SHA" --argjson bot "$REVIEW_BOT" -f "$SCRIPT_DIR/lib/review-summary.jq")
echo "### Latest Review"
echo ""
echo "$REVIEW" | jq -r --arg head "$HEAD_SHA" '
  if .status == "missing" then "No review summary on this PR."
  else
    "Verdict: \(.verdict)",
    "Reviewed commit: \(.reviewed // "not stated") (\(.status); the PR head is \($head[:8]))",
    "Blocking findings the summary lists (an open one also has a thread above):",
    (if .blocking_lines == [] then "  none" else .blocking_lines[] | "  - \(.)" end),
    "Advisories:",
    (if .advisories == [] then "  none" else .advisories[] | "  - \(.)" end)
  end'
echo ""

# Logins that only ever post CI/infra notifications, never review findings —
# safe to exclude outright. NOT a blanket `[bot]$` filter: that would also
# swallow github-actions[bot], the account a review bot run by GitHub Actions
# posts under, and silently hide real automated findings.
NOISE_BOT_LOGINS='^(nx-cloud\[bot\]|dependabot\[bot\])$'

# Comments that need triage are non-noise input. Exclude:
#   - known noise-bot logins (CI pipeline pings, dependency bumps — never a
#     review finding needing a triage decision)
#   - anything the watch loop itself posts as the authenticated user —
#     otherwise the loop's own output counts as unprocessed input and
#     STATE: CLEAN can never be reached:
#     - any comment carrying a `pr-triage`-prefixed marker (the loop's
#       processing replies, final summary tagged `<!-- pr-triage:auto -->`,
#       and ledger audit tagged `<!-- pr-triage-ledger-audit -->`)
#   - authors `prComments.ignoreAuthors` of marvel/repo.json names, as get_pr_comments.py drops them
TRIAGE_IDS=$(echo "$ALL_COMMENTS" | jq -r --arg noise "$NOISE_BOT_LOGINS" --argjson settings "$PR_COMMENT_SETTINGS" '.[]
  | select(.user.login | test($noise) | not)
  | select(.user.login as $login | any($settings.ignoreAuthors[]?; . as $name | $login | ascii_downcase | contains($name | ascii_downcase)) | not)
  | select(.body | test("<!-- pr-triage") | not)
  | .id')

# Stickies whose revisions never carry a new finding, so re-surfacing them is noise.
# A new findings carrier does NOT belong here; a new notice-only sticky does.
#
# Both marker sets are LINE-anchored, not string-anchored: jq's `^` matches only
# position 0, and a sticky may open with other content or carry its marker at the
# end, so `^` would match neither. Unanchored is also wrong: GitHub's
# "Quote reply" prefixes the marker with `> `, letting a human comment claim the
# exemption. The two constants must stay in step.
# The names come from `reviewBot` in marvel/repo.json. With none, no comment matches either set.
sticky_markers() {
  echo "$REVIEW_BOT" | jq -r "if . == null then \"(?!)\" else \"(^|\\n)<!-- (\" + ($1 | join(\"|\")) + \") -->\" end"
}
FINDING_FREE_STICKY_MARKERS=$(sticky_markers '.noticeMarkers + [.sessionMarker]')

# The complement: stickies that DO carry findings, emitted untruncated.
FINDINGS_STICKY_MARKERS=$(sticky_markers '[.summaryMarker] + .findingsMarkers')

# A sticky is PATCHed in place, so its comment id is stable for the life of the PR
# and one triage reply would mark it processed forever. Comparing `updated_at` against
# the marker's `created_at` re-surfaces revisions landing after the last triage pass.
UNPROCESSED_COMMENTS=0
for COMMENT_ID in $TRIAGE_IDS; do
  # Latest triage reply for this ID, if any.
  PROCESSED_AT=$(echo "$ALL_COMMENTS" | jq -r --arg id "$COMMENT_ID" \
    '[.[] | select(.body | test("<!-- pr-triage:" + $id + " -->")) | .created_at] | max // ""')
  UPDATED_AT=$(echo "$ALL_COMMENTS" | jq -r --arg id "$COMMENT_ID" \
    '[.[] | select(.id == ($id | tonumber)) | .updated_at // .created_at] | max // ""')

  STATUS=""
  if [ -z "$PROCESSED_AT" ]; then
    STATUS="UNPROCESSED"
  elif [[ "$UPDATED_AT" > "$PROCESSED_AT" ]]; then
    # GitHub timestamps are ISO-8601 UTC, so lexicographic order is chronological.
    FINDING_FREE=$(echo "$ALL_COMMENTS" | jq -r --arg id "$COMMENT_ID" --arg markers "$FINDING_FREE_STICKY_MARKERS" \
      '.[] | select(.id == ($id | tonumber)) | (.body | test($markers))')
    [ "$FINDING_FREE" = "true" ] || STATUS="REVISED_SINCE_TRIAGE"
  fi

  if [ -n "$STATUS" ]; then
    # A findings-carrying summary is emitted WHOLE; everything else is capped.
    #
    # Truncation defeats the point of resurfacing a revised sticky: the cap admits
    # only the first few finding bullets, and `**Advisory**` — the only place a LOW
    # finding exists — comes after all of them. The cap stays for ordinary comments,
    # where a long human thread is genuinely noise.
    if echo "$ALL_COMMENTS" | jq -e --arg id "$COMMENT_ID" --arg markers "$FINDINGS_STICKY_MARKERS" \
      '.[] | select(.id == ($id | tonumber)) | .body | test($markers)' >/dev/null; then
      echo "$ALL_COMMENTS" | jq --arg id "$COMMENT_ID" --arg status "$STATUS" '.[] | select(.id == ($id | tonumber)) | {commentId: .id, author: .user.login, body: .body, created_at: .created_at, updated_at: .updated_at, status: $status}'
    else
      echo "$ALL_COMMENTS" | jq --arg id "$COMMENT_ID" --arg status "$STATUS" '.[] | select(.id == ($id | tonumber)) | {commentId: .id, author: .user.login, body: .body[:1200], created_at: .created_at, updated_at: .updated_at, status: $status}'
    fi
    UNPROCESSED_COMMENTS=$((UNPROCESSED_COMMENTS + 1))
  fi
done

# Machine-readable summary — single source of truth for the watch loop verdict.
echo ""
echo "### Triage Summary (machine-readable)"
echo "CI_TOTAL: ${TOTAL:-0}"
echo "CI_FAILED: ${FAILED:-0}"
echo "CI_PENDING: ${PENDING:-0}"
echo "UNRESOLVED_THREADS: ${UNRESOLVED_THREADS:-0}"
echo "UNRESOLVED_THREAD_IDS: ${UNRESOLVED_THREAD_IDS:-}"
echo "UNPROCESSED_COMMENTS: ${UNPROCESSED_COMMENTS:-0}"
echo "$REVIEW" | jq -r '
  "REVIEW_STATUS: \(.status)",
  "BLOCKING_FINDINGS: \(.blocking)",
  "ADVISORY_FINDINGS: \(.advisory)"'
