#!/bin/bash
# Blocking watch primitive for the pr-triage watch loop.
#
# Waits for ALL PR checks (CI + any review bot that reports a check) to settle
# on the current commit, then prints the full triage state by delegating to
# pr-triage-info.sh and ends with a machine readable verdict line:
# `STATE: CLEAN`, `STATE: DIRTY`, or `STATE: ESCALATE`.
#
# Autonomy brake: pr-triage-ledger.sh tracks a per-PR remediation-cycle count
# in a LOCAL ledger file (never a PR comment — any workflow can post as
# github-actions[bot], so a comment is write-only audit, not authoritative
# state). Once the cycle count hits the cap (2, +2 per human `grant`), a
# still-DIRTY PR reports `STATE: ESCALATE` instead of looping forever; a
# broken or missing ledger script fails CLOSED (treated as at-cap).
#
# The ledger can also escalate BEFORE the cap on two convergence
# signals — a fix cycle that opened as many or more findings than it closed
# (non-convergence), or the PR's diff growing well past its opening size
# (diff_growth) — derived from `--thread-ids`/`--diff-size` passed to
# `observe` below. A missing signal degrades to "unknown" and never trips
# these two; the cycle-count cap remains the backstop either way.
#
# Because CI can run >10 minutes, invoke this with the Bash tool's
# run_in_background=true so the agent is re-woken when checks settle instead
# of blocking a foreground turn.
#
# Usage:
#   pr-triage-watch.sh              # watch current check state, then report
#   pr-triage-watch.sh --after-push # grace-wait for new checks to register
#                                   # against the just-pushed commit, then watch
#
# It watches the PR of the checked-out branch and takes no PR number: the ledger
# is per worktree, so watching from another one would restart the cycle count.

set -uo pipefail

# With CDPATH set, `cd` prints the directory it finds, and the paths captured below would hold it twice.
unset CDPATH
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AFTER_PUSH=0
case "$#:${1:-}" in
  "0:") ;;
  "1:--after-push") AFTER_PUSH=1 ;;
  *)
    echo "Usage: pr-triage-watch.sh [--after-push]" >&2
    echo "To watch another PR, run this from the worktree that has its branch checked out." >&2
    exit 2
    ;;
esac

BRANCH=$(git branch --show-current)
PR_NUM=$(gh pr list --head "$BRANCH" --json number --jq '.[0].number')

if [ -z "$PR_NUM" ] || [ "$PR_NUM" = "null" ]; then
  echo "No PR found for branch: $BRANCH"
  exit 1
fi

# Use the PR's REMOTE head SHA, not `git rev-parse HEAD`. Local HEAD can diverge
# from what the PR reflects (push failed, extra unpushed local commits), and the
# grace-wait below polls check-runs for this SHA while the verdict comes from
# `gh pr checks` (which always uses the PR's remote head) — they must agree.
HEAD_SHA=$(gh pr view "$PR_NUM" --json headRefOid --jq '.headRefOid')
NWO=$(gh repo view --json nameWithOwner --jq '.nameWithOwner')

echo "## Watching checks for PR #$PR_NUM on branch $BRANCH"
echo ""

# After a push, GitHub needs a moment to register checks against the new commit.
# Without this grace wait, `gh pr checks --watch` can observe the previous commit's
# already-settled state and return immediately ("stale green"). Tie the wait to the
# pushed commit directly: poll the check-runs API for HEAD_SHA and only proceed once
# at least one check run exists for THIS commit, so `--watch` cannot settle against a
# prior commit's results. `|| true` + `${VAR:-0}` because the API call may transiently
# fail; never `|| echo 0`, which appends a second line and breaks the comparison.
if [ "$AFTER_PUSH" = "1" ]; then
  echo "Grace wait: waiting for checks to register against $HEAD_SHA..."
  for _ in $(seq 1 12); do
    REGISTERED=$(gh api "repos/$NWO/commits/$HEAD_SHA/check-runs" \
      --jq '.total_count' 2>/dev/null || true)
    [ "${REGISTERED:-0}" -gt 0 ] && break
    sleep 15
  done
fi

# Checks that can stay pending after the rest of CI settles, such as a commit status
# posted for a run that never reports back. When ONLY these remain, treat the run as settled instead of
# blocking forever.
# `ci.ignorablePending` of marvel/repo.json names them; without it no check is ignored.
# jq matches it, since it is written for the same kind of engine: `grep -E` rejects a lookahead.
IGNORABLE_PENDING=$(jq -r '.ci.ignorablePending // empty' "${MARVEL_REPO_CONFIG:-$(dirname "${BASH_SOURCE[0]}")/../../repo.json}" 2>/dev/null || true)
# The check names on stdin that match.
ignorable() {
  [ -z "$IGNORABLE_PENDING" ] || jq -Rr --arg pattern "$IGNORABLE_PENDING" 'select(test($pattern))'
}
# A pattern any name satisfies would report CLEAN over checks that are still running.
if ! printf '%s\n' '' '~' zq7 ZQ7 7 | ignorable >/dev/null 2>&1; then
  echo "Ignoring ci.ignorablePending '$IGNORABLE_PENDING': it is not a pattern jq can read" >&2
  IGNORABLE_PENDING=''
elif [ "$(printf '%s\n' '' '~' zq7 ZQ7 7 | ignorable | wc -l)" -gt 0 ]; then
  echo "Ignoring ci.ignorablePending '$IGNORABLE_PENDING': it matches any check name" >&2
  IGNORABLE_PENDING=''
fi

# Block until every check settles, except that we stop waiting once the only
# pending checks left are the known-hung ones above. (`gh pr checks --watch`
# can't express that, so poll the same data ourselves.)
echo "Polling checks every 30s until all settle (known-hung checks ignored once everything else is done)..."
while :; do
  PENDING_NAMES=$(gh pr checks "$PR_NUM" --json name,bucket \
    --jq '.[] | select(.bucket == "pending") | .name' 2>/dev/null || true)
  [ -z "$PENDING_NAMES" ] && break
  if [ "$(echo "$PENDING_NAMES" | wc -l)" -eq "$(echo "$PENDING_NAMES" | ignorable | wc -l)" ]; then
    echo "Only known-hung check(s) still pending — treating as settled:"
    while IFS= read -r name; do echo "  - $name"; done <<<"$PENDING_NAMES"
    break
  fi
  sleep 30
done
echo ""

# `bucket` (pass|fail|pending|skipping|cancel) is the field gh exposes — NOT
# `conclusion`, which lives on the lower-level checks API and is always absent here.
echo "### Failed / pending checks (if any)"
gh pr checks "$PR_NUM" --json name,state,bucket \
  --jq '.[] | select(.bucket == "fail" or .bucket == "cancel" or .bucket == "pending") | "\(.bucket)\t\(.name)"' 2>/dev/null || true
echo ""

# --- Findings dump + verdict ----------------------------------------------
# pr-triage-info.sh is the single source of truth: it ends with a machine
# readable summary block. Capture, print, then parse the verdict from it so the
# gate can never diverge from what the dump shows.
# Fail loud if the info script dies: with `set -uo pipefail` (no -e) an
# unchecked failure here left every counter defaulting to 0 below — a wrong
# verdict at exit 0, with the real cause never surfacing.
if ! INFO=$("$SCRIPT_DIR/pr-triage-info.sh"); then
  echo "pr-triage-watch: pr-triage-info.sh failed — verdict unavailable" >&2
  exit 1
fi
echo "$INFO"

summary_value() { echo "$INFO" | grep "^$1:" | head -1 | awk '{print $2}'; }
CI_TOTAL=$(summary_value "CI_TOTAL"); CI_TOTAL=${CI_TOTAL:-0}
CI_FAILED=$(summary_value "CI_FAILED"); CI_FAILED=${CI_FAILED:-0}
CI_PENDING=$(summary_value "CI_PENDING"); CI_PENDING=${CI_PENDING:-0}
UNRESOLVED_THREADS=$(summary_value "UNRESOLVED_THREADS"); UNRESOLVED_THREADS=${UNRESOLVED_THREADS:-0}
UNPROCESSED_COMMENTS=$(summary_value "UNPROCESSED_COMMENTS"); UNPROCESSED_COMMENTS=${UNPROCESSED_COMMENTS:-0}

# UNRESOLVED_THREAD_IDS's value may be empty (all resolved) or a
# comma-separated list — `summary_value`'s awk word-splitting is unsafe here
# (unlike the single-token counters above), so take everything after the
# "KEY: " prefix via parameter expansion instead. Track whether the line was
# present at all (HAVE_THREAD_IDS) separately from its value: an empty list
# is a valid "zero unresolved" signal, distinct from the line being absent
# entirely (e.g. a stale pr-triage-info.sh), which is unknown.
UNRESOLVED_THREAD_IDS_LINE=$(echo "$INFO" | grep "^UNRESOLVED_THREAD_IDS:" | head -1)
if [ -n "$UNRESOLVED_THREAD_IDS_LINE" ]; then
  HAVE_THREAD_IDS=1
  UNRESOLVED_THREAD_IDS="${UNRESOLVED_THREAD_IDS_LINE#UNRESOLVED_THREAD_IDS: }"
else
  HAVE_THREAD_IDS=0
  UNRESOLVED_THREAD_IDS=""
fi

# Best-effort current diff size (additions+deletions), feeding the ledger's
# diff_growth check. A failed/unavailable `gh` call yields empty — the
# "unknown" signal — never coerced to 0 (a real empty-diff PR would then be
# indistinguishable from a failed fetch).
DIFF_SIZE=$(gh pr view "$PR_NUM" --json additions,deletions --jq '.additions + .deletions' 2>/dev/null || true)

# --- Autonomy brake: advance + query the local remediation-cycle ledger ---
# `observe` is the only state-advancing ledger call and is idempotent for a
# repeated head (re-watching an unchanged commit is a no-op). The brake FAILS
# CLOSED: if the ledger script is missing or errors on either call, that is
# treated as "at cap", never as "no brake" — a broken safety step must reduce
# autonomy, not silently vanish.
OBSERVE_ARGS=("$PR_NUM" "$HEAD_SHA" "$UNRESOLVED_THREADS")
[ "$HAVE_THREAD_IDS" -eq 1 ] && OBSERVE_ARGS+=(--thread-ids "$UNRESOLVED_THREAD_IDS")
[ -n "$DIFF_SIZE" ] && OBSERVE_ARGS+=(--diff-size "$DIFF_SIZE")

LEDGER_FAILED=0
"$SCRIPT_DIR/pr-triage-ledger.sh" observe "${OBSERVE_ARGS[@]}" >/dev/null 2>&1 || LEDGER_FAILED=1
VERDICT_LINES=$("$SCRIPT_DIR/pr-triage-ledger.sh" verdict "$PR_NUM" 2>/dev/null) || LEDGER_FAILED=1

if [ "$LEDGER_FAILED" -eq 1 ] || [ -z "$VERDICT_LINES" ]; then
  echo "WARN: pr-triage-ledger brake failed (observe or verdict errored) — failing closed" >&2
  CYCLE=unknown
  CAP=2
  AT_CAP=1
  REASON=cap
else
  eval "$VERDICT_LINES"
  CYCLE=${CYCLE:-unknown}
  CAP=${CAP:-2}
  AT_CAP=${AT_CAP:-1}
  REASON=${REASON:-none}
fi

# Write-only audit record for humans watching the PR — never read back for a
# decision (see header). Best-effort: a failure here must not affect STATE.
"$SCRIPT_DIR/pr-triage-ledger.sh" audit "$PR_NUM" >/dev/null 2>&1 || true

# Pending checks that match the known-hung list don't block a CLEAN verdict —
# recount from the same source the info script used so the names align.
IGNORED_PENDING=$(gh pr checks "$PR_NUM" --json name,bucket \
  --jq '.[] | select(.bucket == "pending") | .name' 2>/dev/null \
  | ignorable | wc -l | tr -d ' ')
IGNORED_PENDING=${IGNORED_PENDING:-0}
CI_PENDING_EFFECTIVE=$((CI_PENDING - IGNORED_PENDING))
[ "$CI_PENDING_EFFECTIVE" -lt 0 ] && CI_PENDING_EFFECTIVE=0

echo ""
echo "----------------------------------------"
echo "CI: $CI_TOTAL checks, $CI_FAILED failed, $CI_PENDING pending ($IGNORED_PENDING known-hung, ignored) | Unresolved threads: $UNRESOLVED_THREADS | Unprocessed comments: $UNPROCESSED_COMMENTS"
echo "Review: $(summary_value BLOCKING_FINDINGS) blocking, $(summary_value ADVISORY_FINDINGS) advisory (reviewed commit: $(summary_value REVIEW_STATUS))"

if [ "$CI_TOTAL" -eq 0 ]; then
  # Zero is read as "not registered yet" (e.g. the watch raced the push), because
  # calling it CLEAN would pass a commit no check has seen. A repository with no
  # PR checks therefore never reaches CLEAN.
  echo "STATE: DIRTY (no checks registered yet — re-run the watch)"
elif [ "$CI_FAILED" -eq 0 ] && [ "$CI_PENDING_EFFECTIVE" -eq 0 ] && [ "$UNRESOLVED_THREADS" -eq 0 ] && [ "$UNPROCESSED_COMMENTS" -eq 0 ]; then
  if [ "$IGNORED_PENDING" -gt 0 ]; then
    echo "STATE: CLEAN ($IGNORED_PENDING known-hung pending check(s) ignored)"
  else
    echo "STATE: CLEAN"
  fi
elif [ "$AT_CAP" = "1" ]; then
  # Three escalation triggers, in the same precedence order the ledger
  # computed REASON in: the hard cycle-count cap (the backstop), a
  # cycle that opened at least as many findings as it closed
  # (non-convergence), or the PR's diff growing well past its opening size
  # (diff_growth). The `STATE: ESCALATE (` prefix is contract for every
  # variant; the human disposition menu below it is identical across all
  # three — only the first sentences differ (non-convergence and diff growth
  # read "stopped early" since the cap itself wasn't reached).
  case "$REASON" in
    non_convergence)
      echo "STATE: ESCALATE (non-convergence: this cycle opened as many or more findings than it closed)"
      echo "Autonomous remediation stopped early. A human must choose a disposition:"
      echo "  simplify | revert | split | defer | continue"
      echo "To continue autonomously (+2 cycles): marvel/tools/scripts/pr-triage-ledger.sh grant $PR_NUM"
      ;;
    diff_growth)
      echo "STATE: ESCALATE (remediation diff growth: the PR has grown well past its opening size)"
      echo "Autonomous remediation stopped early. A human must choose a disposition:"
      echo "  simplify | revert | split | defer | continue"
      echo "To continue autonomously (+2 cycles): marvel/tools/scripts/pr-triage-ledger.sh grant $PR_NUM"
      ;;
    *)
      echo "STATE: ESCALATE (autonomous remediation cap reached: cycle $CYCLE of $CAP)"
      echo "Autonomous remediation is capped. A human must choose a disposition:"
      echo "  simplify | revert | split | defer | continue"
      echo "To continue autonomously (+2 cycles): marvel/tools/scripts/pr-triage-ledger.sh grant $PR_NUM"
      ;;
  esac
else
  echo "STATE: DIRTY (cycle $CYCLE of $CAP)"
fi
