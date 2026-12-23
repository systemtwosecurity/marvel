#!/bin/bash
# Local, per-PR ledger for the pr-triage autonomy brake.
#
# A watch loop that terminates only when UNRESOLVED_THREADS==0 allows runaway
# autonomous fix -> review loops, because each fix can draw new findings. This
# ledger tracks a remediation-cycle count per PR and a per-PR
# "grant" count (human-approved cap extensions) so the watch loop can emit an
# ESCALATE verdict once a cap is reached instead of looping forever.
#
# SECURITY: the ledger file on local disk is the ONLY authoritative state.
# The `audit` subcommand posts a PR comment for human visibility, but it is
# WRITE-ONLY — this script (and the watch loop) must NEVER read PR comments
# back to make a decision. Any workflow in a repository can post a PR comment as
# github-actions[bot], so a comment is not a trustworthy input; only the local
# ledger file is.
#
# Usage:
#   pr-triage-ledger.sh read <pr>
#   pr-triage-ledger.sh observe <pr> <head_sha> <unresolved_count> [--thread-ids <csv>] [--diff-size <n>]
#   pr-triage-ledger.sh grant <pr> [n]
#   pr-triage-ledger.sh verdict <pr>
#   pr-triage-ledger.sh audit <pr>
#   pr-triage-ledger.sh selftest
#
# Earlier-than-cap escalation on non-convergence signals.
# `--thread-ids` (current unresolved GraphQL thread ids) and `--diff-size`
# (current PR additions+deletions) are OPTIONAL and feed two additional
# escalation predicates in `verdict` (non_convergence, diff_growth) — see
# that subcommand's doc below. Missing either flag degrades gracefully: the
# predicate that needs it reports "unknown" and does NOT escalate on its
# own. A missing signal is never treated as a tripped one; the cycle-count
# cap remains the backstop that fires regardless.
#
# State dir: ${PR_TRIAGE_LEDGER_DIR:-$(git rev-parse --git-dir)/pr-triage}
# File: ledger-<PR>.json

set -uo pipefail

usage() {
  cat <<'EOF'
Usage: pr-triage-ledger.sh <subcommand> [args]

Subcommands:
  read <pr>                                Print ledger JSON, or {} if missing.
  observe <pr> <head_sha> <unresolved_count> [--thread-ids <csv>] [--diff-size <n>]
                                            Advance ledger state. The ONLY
                                            state-advancing command; called by
                                            the watch loop once checks settle.
                                            --thread-ids/--diff-size are
                                            optional and feed the verdict's
                                            non_convergence/diff_growth checks.
  grant <pr> [n]                           Grant +n human continues (default 1).
                                            Each grant extends the cap by 2 cycles.
  verdict <pr>                             Print CYCLE=/CAP=/AT_CAP=/REASON= lines.
                                            REASON is one of cap|non_convergence|
                                            diff_growth|none.
  audit <pr>                               Write-only PR audit comment (best-effort).
  selftest                                  Run local state-logic self-tests.
EOF
}

ledger_dir() {
  echo "${PR_TRIAGE_LEDGER_DIR:-$(git rev-parse --git-dir)/pr-triage}"
}

ledger_file() {
  echo "$(ledger_dir)/ledger-${1}.json"
}

now_iso() {
  date -u +"%Y-%m-%dT%H:%M:%SZ"
}

# jq's `null` and a missing field both stringify to the literal "null" via
# `jq -r`, which is not empty — so `${VAR:-0}` alone will not catch it. Fold
# both "missing" and "null" to a caller-supplied default. Never `|| echo 0`:
# that appends a second line to the captured value and corrupts the numeric
# comparisons downstream (see pr-triage-info.sh).
num_or_default() {
  local val="${1:-}" default="$2"
  if [ -z "$val" ] || [ "$val" = "null" ]; then
    echo "$default"
  else
    echo "$val"
  fi
}

# True only if the argument is a bare non-negative decimal integer. Used by the
# verdict guard to fail CLOSED on an existing-but-unreadable ledger, and before
# any ledger value reaches $(( )) (verdict, audit). This is the
# realistic-corruption check (empty file, `{}`, a non-numeric or truncated
# value); the exotic over-INTMAX all-digit edge — where `[ x -ge y ]` errors rc
# 2 and reads as false — is not handled here.
#
# A leading zero is refused too: `[ 08 -ge 1 ]` reads decimal, but `$(( 08 ))`
# reads octal and aborts the script with "value too great for base".
is_nonneg_int() {
  case "${1:-}" in
    '' | *[!0-9]* | 0?*) return 1 ;;
    *) return 0 ;;
  esac
}

# Write JSON atomically: temp file in the SAME directory as the target (so
# the final `mv` is a same-filesystem rename), then move into place.
write_ledger_atomic() {
  local file="$1" json="$2"
  local tmp="${file}.tmp.$$"
  printf '%s\n' "$json" >"$tmp"
  mv "$tmp" "$file"
}

cmd_read() {
  local pr="${1:-}"
  if [ -z "$pr" ]; then
    usage >&2
    exit 2
  fi
  local file
  file=$(ledger_file "$pr")
  if [ -f "$file" ]; then
    cat "$file"
  else
    echo "{}"
  fi
}

cmd_observe() {
  local pr="${1:-}" head_sha="${2:-}" unresolved="${3:-}"
  if [ -z "$pr" ] || [ -z "$head_sha" ] || [ -z "$unresolved" ]; then
    usage >&2
    exit 2
  fi
  shift 3 2>/dev/null || shift $#

  # --thread-ids/--diff-size are OPTIONAL flags after the positionals. Track
  # "was the flag passed at all" (have_*) separately from its value, so an
  # explicitly empty thread-id list (a valid "zero unresolved" signal) is
  # never confused with the flag being absent entirely (an unknown signal —
  # see the header comment and cmd_verdict).
  local have_thread_ids=0 thread_ids="" have_diff_size=0 diff_size=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --thread-ids)
        have_thread_ids=1
        thread_ids="${2:-}"
        shift 2
        ;;
      --diff-size)
        have_diff_size=1
        diff_size="${2:-}"
        shift 2
        ;;
      *)
        shift
        ;;
    esac
  done

  local dir file ts
  dir=$(ledger_dir)
  mkdir -p "$dir"
  file=$(ledger_file "$pr")
  ts=$(now_iso)

  # CSV -> JSON array, tolerating an empty string (must become `[]`, not
  # `[""]`) with no shell word-splitting on commas. `jq -R` on a truly empty
  # stdin emits nothing at all (not even "null"), so short-circuit the empty
  # case in bash rather than relying on jq to represent "no ids" for us.
  local current_ids_json='[]'
  if [ "$have_thread_ids" -eq 1 ] && [ -n "$thread_ids" ]; then
    current_ids_json=$(printf '%s' "$thread_ids" | jq -R -c 'split(",") | map(select(length > 0))')
    current_ids_json="${current_ids_json:-[]}"
  fi

  # diff-size must be a plain non-negative integer to be trusted; anything
  # else (unset, empty, garbage from a partial gh failure) folds to the
  # unknown sentinel `null` rather than being coerced into a number.
  local diff_size_json='null'
  if [ "$have_diff_size" -eq 1 ]; then
    case "$diff_size" in
      '' | *[!0-9]*) diff_size_json='null' ;;
      *) diff_size_json="$diff_size" ;;
    esac
  fi

  if [ ! -f "$file" ]; then
    # Fresh ledger. If the PR already has unresolved threads on first
    # observation, its remediation history before now is unknown — fail
    # toward LESS autonomy by starting already at the (unextended) cap.
    local cycle=0 mid_flight=false
    if [ "${unresolved:-0}" -gt 0 ]; then
      cycle=2
      mid_flight=true
    fi
    local init_prev_ids_json='[]'
    [ "$have_thread_ids" -eq 1 ] && init_prev_ids_json="$current_ids_json"
    local json
    json=$(jq -n \
      --argjson pr "$pr" \
      --arg sha "$head_sha" \
      --argjson cycle "$cycle" \
      --argjson mid "$mid_flight" \
      --arg ts "$ts" \
      --argjson prev_ids "$init_prev_ids_json" \
      --argjson baseline_diff "$diff_size_json" \
      --argjson last_diff "$diff_size_json" \
      '{
        pr: $pr,
        opening_reviewed_sha: $sha,
        last_reviewed_sha: $sha,
        remediation_cycle: $cycle,
        grants: 0,
        initialized_mid_flight: $mid,
        audit_comment_id: null,
        baseline_diff_size: $baseline_diff,
        prev_unresolved_ids: $prev_ids,
        last_new_count: null,
        last_closed_count: null,
        last_diff_size: $last_diff,
        updated_at: $ts
      }')
    write_ledger_atomic "$file" "$json"
  else
    local current_sha
    current_sha=$(jq -r '.last_reviewed_sha' "$file")
    if [ "$current_sha" != "$head_sha" ]; then
      # New head: the cycle advances. When thread ids were provided this
      # call, compute new/closed via set arithmetic against the prior
      # snapshot and replace it; otherwise leave new/closed unknown (null)
      # for this cycle rather than guessing — a missing signal must not
      # read as a tripped one.
      local json
      if [ "$have_thread_ids" -eq 1 ]; then
        json=$(jq --arg sha "$head_sha" --arg ts "$ts" \
          --argjson current "$current_ids_json" --argjson diffsize "$diff_size_json" '
          ($current - .prev_unresolved_ids) as $new_ids
          | (.prev_unresolved_ids - $current) as $closed_ids
          | .remediation_cycle += 1
          | .last_reviewed_sha = $sha
          | .updated_at = $ts
          | .last_new_count = ($new_ids | length)
          | .last_closed_count = ($closed_ids | length)
          | .prev_unresolved_ids = $current
          | (if $diffsize != null then .last_diff_size = $diffsize else . end)
          ' "$file")
      else
        json=$(jq --arg sha "$head_sha" --arg ts "$ts" --argjson diffsize "$diff_size_json" '
          .remediation_cycle += 1
          | .last_reviewed_sha = $sha
          | .updated_at = $ts
          | .last_new_count = null
          | .last_closed_count = null
          | (if $diffsize != null then .last_diff_size = $diffsize else . end)
          ' "$file")
      fi
      write_ledger_atomic "$file" "$json"
    else
      # Same head as last observation — re-watch of an unchanged commit.
      # Never touch the counts here (they are cycle-scoped and this is a
      # no-op cycle by definition). The ONE exception: if the stored
      # prev_unresolved_ids snapshot is still empty (never enriched — e.g.
      # this ledger was created by `grant` or an early observe before
      # --thread-ids was wired up) and ids are available now, backfill it
      # so the next real cycle transition has something to diff against.
      if [ "$have_thread_ids" -eq 1 ]; then
        local json
        json=$(jq --argjson current "$current_ids_json" --argjson diffsize "$diff_size_json" --arg ts "$ts" '
          (if (.prev_unresolved_ids // []) == [] then .prev_unresolved_ids = $current else . end)
          | (if $diffsize != null then .last_diff_size = $diffsize else . end)
          | .updated_at = $ts
          ' "$file")
        write_ledger_atomic "$file" "$json"
      elif [ "$diff_size_json" != "null" ]; then
        local json
        json=$(jq --argjson diffsize "$diff_size_json" --arg ts "$ts" \
          '.last_diff_size = $diffsize | .updated_at = $ts' \
          "$file")
        write_ledger_atomic "$file" "$json"
      fi
      # else: nothing new to record — true no-op.
    fi
  fi

  cat "$file"
}

cmd_grant() {
  local pr="${1:-}" n="${2:-1}"
  if [ -z "$pr" ]; then
    usage >&2
    exit 2
  fi
  local dir file ts
  dir=$(ledger_dir)
  mkdir -p "$dir"
  file=$(ledger_file "$pr")
  ts=$(now_iso)

  if [ ! -f "$file" ]; then
    # No prior observation at all: create an at-cap, mid-flight ledger with a
    # sentinel SHA so a grant issued before any `observe` still has state to
    # extend. This still fails toward less autonomy (starts at the cap) —
    # granting only ever adds cycles on top of that floor.
    local json
    json=$(jq -n \
      --argjson pr "$pr" \
      --arg sha "unknown" \
      --arg ts "$ts" \
      '{
        pr: $pr,
        opening_reviewed_sha: $sha,
        last_reviewed_sha: $sha,
        remediation_cycle: 2,
        grants: 0,
        initialized_mid_flight: true,
        audit_comment_id: null,
        baseline_diff_size: null,
        prev_unresolved_ids: [],
        last_new_count: null,
        last_closed_count: null,
        last_diff_size: null,
        updated_at: $ts
      }')
    write_ledger_atomic "$file" "$json"
  fi

  local json
  json=$(jq --argjson n "$n" --arg ts "$ts" \
    '.grants += $n | .updated_at = $ts' \
    "$file")
  write_ledger_atomic "$file" "$json"

  cat "$file"
}

cmd_verdict() {
  local pr="${1:-}"
  if [ -z "$pr" ]; then
    usage >&2
    exit 2
  fi
  local file
  file=$(ledger_file "$pr")

  if [ ! -f "$file" ]; then
    # No state at all: no autonomy. Fail closed — same disposition as the
    # hard cap (there is nothing more specific to report).
    echo "CYCLE=unknown"
    echo "CAP=2"
    echo "AT_CAP=1"
    echo "REASON=cap"
    return 0
  fi

  # A ledger that EXISTS but is unreadable — invalid JSON, or a cycle/grants
  # that is not a bare non-negative integer (a truncated write, an empty file,
  # a hand-edit) — must fail CLOSED, exactly like a missing one. Without this,
  # num_or_default folds a blank or missing value (an empty file, `{}`) to 0,
  # and a non-numeric remediation_cycle makes the `-ge` tests below error out
  # and read false. Either way the cap never trips, silently disabling the
  # brake: indistinguishable from a healthy fresh PR. A non-numeric grants
  # aborts the script in `$(( ))` instead, or runs a command for a crafted
  # subscript on a set name such as `pr[$(cmd)]`. Emits the same 4-line block
  # the no-file branch does.
  if ! jq -e . "$file" >/dev/null 2>&1 \
    || ! is_nonneg_int "$(jq -r '.remediation_cycle' "$file")" \
    || ! is_nonneg_int "$(jq -r '.grants' "$file")"; then
    echo "CYCLE=unknown"
    echo "CAP=2"
    echo "AT_CAP=1"
    echo "REASON=cap"
    return 0
  fi

  local cycle grants cap
  cycle=$(num_or_default "$(jq -r '.remediation_cycle' "$file")" 0)
  grants=$(num_or_default "$(jq -r '.grants' "$file")" 0)
  cap=$((2 + 2 * grants))

  # These four are read RAW (not folded via num_or_default) because 0 is a
  # legitimate known value that must be distinguished from "unknown" (jq's
  # `null`/missing, which `jq -r` also stringifies to the literal "null").
  # Folding them to a numeric default here would make an unknown signal
  # indistinguishable from a known zero and silently change which predicate
  # fires.
  local raw_new raw_closed raw_baseline raw_last_diff
  raw_new=$(jq -r '.last_new_count' "$file")
  raw_closed=$(jq -r '.last_closed_count' "$file")
  raw_baseline=$(jq -r '.baseline_diff_size' "$file")
  raw_last_diff=$(jq -r '.last_diff_size' "$file")

  # AT_CAP means "should escalate", tripped by any of three predicates in
  # this precedence order (first match wins):
  #   1. cap             — cycle >= cap (the hard backstop).
  #   2. non_convergence  — this cycle opened at least as many findings as it
  #                          closed (both counts must be known; a missing
  #                          signal never trips this).
  #   3. diff_growth      — the PR's diff has grown well past its opening
  #                          size (both sizes must be known, and the opening
  #                          size must be at least 50 lines — a tiny opening
  #                          diff like a one-liner must not trip on any
  #                          normal-sized fix).
  local at_cap=0 reason=none
  if [ "$cycle" -ge "$cap" ]; then
    at_cap=1
    reason=cap
  elif [ "$cycle" -ge 1 ] \
    && [ "$raw_new" != "null" ] && [ "$raw_closed" != "null" ] \
    && [ "$raw_new" -gt 0 ] && [ "$raw_new" -ge "$raw_closed" ]; then
    at_cap=1
    reason=non_convergence
  elif [ "$raw_baseline" != "null" ] && [ "$raw_last_diff" != "null" ] \
    && is_nonneg_int "$raw_baseline" && [ "$raw_baseline" -ge 50 ] \
    && [ "$raw_last_diff" -gt $((raw_baseline * 3 / 2 + 200)) ]; then
    at_cap=1
    reason=diff_growth
  fi

  echo "CYCLE=$cycle"
  echo "CAP=$cap"
  echo "AT_CAP=$at_cap"
  echo "REASON=$reason"
}

cmd_audit() {
  local pr="${1:-}"
  if [ -z "$pr" ]; then
    usage >&2
    exit 2
  fi
  local file
  file=$(ledger_file "$pr")

  if [ ! -f "$file" ]; then
    echo "WARN: pr-triage-ledger audit: no ledger for PR $pr, skipping" >&2
    exit 0
  fi
  if ! command -v gh >/dev/null 2>&1; then
    echo "WARN: pr-triage-ledger audit: gh not available, skipping" >&2
    exit 0
  fi

  # Never search for or read existing comments by marker — the comment id
  # stored in the local ledger is the only lookup key. Any workflow can post
  # a PR comment as github-actions[bot], so a marker found by searching is
  # forgeable; the ledger's own record of "the id I created" is not.
  local nwo
  nwo=$(gh repo view --json nameWithOwner --jq '.nameWithOwner' 2>/dev/null || true)
  if [ -z "$nwo" ]; then
    echo "WARN: pr-triage-ledger audit: could not resolve owner/repo, skipping" >&2
    exit 0
  fi

  local cycle grants cap opening last_sha mid_flight updated audit_id
  cycle=$(num_or_default "$(jq -r '.remediation_cycle' "$file")" 0)
  grants=$(num_or_default "$(jq -r '.grants' "$file")" 0)
  # Same rule as cmd_verdict. Never let a non-integer reach $(( )): bash evaluates the string as an
  # expression, so a hand-edited grants of `pr[$(cmd)]` would run cmd.
  if ! is_nonneg_int "$cycle" || ! is_nonneg_int "$grants"; then
    echo "WARN: pr-triage-ledger audit: ledger for PR $pr has a non-integer remediation_cycle or grants, skipping" >&2
    exit 0
  fi
  cap=$((2 + 2 * grants))
  opening=$(jq -r '.opening_reviewed_sha' "$file")
  last_sha=$(jq -r '.last_reviewed_sha' "$file")
  mid_flight=$(jq -r '.initialized_mid_flight' "$file")
  updated=$(jq -r '.updated_at' "$file")
  audit_id=$(jq -r '.audit_comment_id' "$file")

  local body
  body=$(cat <<EOF
<!-- pr-triage-ledger-audit -->
**pr-triage autonomy-brake ledger** (write-only audit record — never read back for decisions)

| Field | Value |
| --- | --- |
| PR | $pr |
| Remediation cycle | $cycle of $cap |
| Grants | $grants |
| Opening reviewed SHA | $opening |
| Last reviewed SHA | $last_sha |
| Initialized mid-flight | $mid_flight |
| Updated at | $updated |
EOF
)

  if [ -n "$audit_id" ] && [ "$audit_id" != "null" ]; then
    if gh api -X PATCH "repos/$nwo/issues/comments/$audit_id" -f body="$body" >/dev/null 2>&1; then
      return 0
    fi
    echo "WARN: pr-triage-ledger audit: updating comment $audit_id failed (deleted?), creating a new one" >&2
  fi

  local new_id
  new_id=$(gh api "repos/$nwo/issues/$pr/comments" -f body="$body" --jq '.id' 2>/dev/null || true)
  if [ -z "$new_id" ] || [ "$new_id" = "null" ]; then
    echo "WARN: pr-triage-ledger audit: failed to create audit comment" >&2
    exit 0
  fi

  local json
  json=$(jq --argjson id "$new_id" '.audit_comment_id = $id' "$file")
  write_ledger_atomic "$file" "$json"
}

cmd_selftest() {
  local tmp
  tmp=$(mktemp -d)
  export PR_TRIAGE_LEDGER_DIR="$tmp"

  local fail=0

  pass() { echo "PASS $1"; }
  fail() {
    echo "FAIL $1: $2"
    fail=1
  }

  field() {
    # field <json> <key>
    echo "$1" | jq -r ".$2"
  }

  # 1. Fresh init with unresolved=0 gives cycle=0/AT_CAP=0.
  local out
  out=$(cmd_observe 101 sha-a 0)
  local cycle
  cycle=$(field "$out" remediation_cycle)
  local verdict1
  verdict1=$(cmd_verdict 101)
  if [ "$cycle" = "0" ] && echo "$verdict1" | grep -q '^AT_CAP=0$'; then
    pass "fresh init unresolved=0 -> cycle=0/AT_CAP=0"
  else
    fail "fresh init unresolved=0 -> cycle=0/AT_CAP=0" "got cycle=$cycle verdict=[$verdict1]"
  fi

  # 2. Mid-flight init with unresolved=5 gives cycle=2/AT_CAP=1/initialized_mid_flight=true.
  out=$(cmd_observe 102 sha-b 5)
  cycle=$(field "$out" remediation_cycle)
  local mid_flight
  mid_flight=$(field "$out" initialized_mid_flight)
  local verdict2
  verdict2=$(cmd_verdict 102)
  if [ "$cycle" = "2" ] && [ "$mid_flight" = "true" ] && echo "$verdict2" | grep -q '^AT_CAP=1$'; then
    pass "mid-flight init unresolved=5 -> cycle=2/AT_CAP=1/initialized_mid_flight=true"
  else
    fail "mid-flight init unresolved=5 -> cycle=2/AT_CAP=1/initialized_mid_flight=true" \
      "got cycle=$cycle mid_flight=$mid_flight verdict=[$verdict2]"
  fi

  # 3. observe same sha is a no-op.
  out=$(cmd_observe 101 sha-a 0)
  cycle=$(field "$out" remediation_cycle)
  if [ "$cycle" = "0" ]; then
    pass "observe same sha is a no-op"
  else
    fail "observe same sha is a no-op" "got cycle=$cycle"
  fi

  # 4. observe new sha increments.
  out=$(cmd_observe 101 sha-a2 0)
  cycle=$(field "$out" remediation_cycle)
  if [ "$cycle" = "1" ]; then
    pass "observe new sha increments"
  else
    fail "observe new sha increments" "got cycle=$cycle"
  fi

  # 5. Two increments from fresh reach AT_CAP=1.
  cmd_observe 103 sha-c0 0 >/dev/null
  cmd_observe 103 sha-c1 0 >/dev/null
  cmd_observe 103 sha-c2 0 >/dev/null
  local verdict5
  verdict5=$(cmd_verdict 103)
  if echo "$verdict5" | grep -q '^CYCLE=2$' && echo "$verdict5" | grep -q '^AT_CAP=1$'; then
    pass "two increments from fresh reach AT_CAP=1"
  else
    fail "two increments from fresh reach AT_CAP=1" "got verdict=[$verdict5]"
  fi

  # 6. grant lifts AT_CAP back to 0 and CAP to 4.
  cmd_grant 103 1 >/dev/null
  local verdict6
  verdict6=$(cmd_verdict 103)
  if echo "$verdict6" | grep -q '^CAP=4$' && echo "$verdict6" | grep -q '^AT_CAP=0$'; then
    pass "grant lifts AT_CAP back to 0 and CAP to 4"
  else
    fail "grant lifts AT_CAP back to 0 and CAP to 4" "got verdict=[$verdict6]"
  fi

  # 7. verdict with no ledger prints AT_CAP=1.
  local verdict7
  verdict7=$(cmd_verdict 999)
  if echo "$verdict7" | grep -q '^CYCLE=unknown$' && echo "$verdict7" | grep -q '^AT_CAP=1$'; then
    pass "verdict with no ledger prints AT_CAP=1"
  else
    fail "verdict with no ledger prints AT_CAP=1" "got verdict=[$verdict7]"
  fi

  # 8. read with no ledger prints {}.
  local read8
  read8=$(cmd_read 998)
  if [ "$read8" = "{}" ]; then
    pass "read with no ledger prints {}"
  else
    fail "read with no ledger prints {}" "got [$read8]"
  fi

  # --- Earlier-than-cap escalation on non-convergence signals ----

  # 9. Non-convergence trip: cycle 1, 3 prev ids replaced by 3 different ids
  # -> new=3, closed=3 -> AT_CAP=1 REASON=non_convergence.
  cmd_observe 301 sha-ncv0 0 --thread-ids "a,b,c" >/dev/null
  cmd_observe 301 sha-ncv1 0 --thread-ids "d,e,f" >/dev/null
  local ledger9 new9 closed9
  ledger9=$(cmd_read 301)
  new9=$(field "$ledger9" last_new_count)
  closed9=$(field "$ledger9" last_closed_count)
  if [ "$new9" = "3" ] && [ "$closed9" = "3" ]; then
    pass "non-convergence counts: 3 prev ids replaced by 3 different ids -> new=3 closed=3"
  else
    fail "non-convergence counts: 3 prev ids replaced by 3 different ids -> new=3 closed=3" \
      "got new=$new9 closed=$closed9"
  fi
  local verdict9
  verdict9=$(cmd_verdict 301)
  if echo "$verdict9" | grep -q '^CYCLE=1$' && echo "$verdict9" | grep -q '^AT_CAP=1$' \
    && echo "$verdict9" | grep -q '^REASON=non_convergence$'; then
    pass "non-convergence trip -> AT_CAP=1 REASON=non_convergence"
  else
    fail "non-convergence trip -> AT_CAP=1 REASON=non_convergence" "got verdict=[$verdict9]"
  fi

  # 10. Convergence pass: prev [a,b,c,d,e] -> current [f]: new=1, closed=5 ->
  # no trip (new < closed).
  cmd_observe 302 sha-cvg0 0 --thread-ids "a,b,c,d,e" >/dev/null
  cmd_observe 302 sha-cvg1 0 --thread-ids "f" >/dev/null
  local ledger10 new10 closed10 verdict10
  ledger10=$(cmd_read 302)
  new10=$(field "$ledger10" last_new_count)
  closed10=$(field "$ledger10" last_closed_count)
  verdict10=$(cmd_verdict 302)
  if [ "$new10" = "1" ] && [ "$closed10" = "5" ] \
    && echo "$verdict10" | grep -q '^AT_CAP=0$' && echo "$verdict10" | grep -q '^REASON=none$'; then
    pass "convergence pass: 5 prev ids -> 1 new remaining -> new=1 closed=5 -> no trip"
  else
    fail "convergence pass: 5 prev ids -> 1 new remaining -> new=1 closed=5 -> no trip" \
      "got new=$new10 closed=$closed10 verdict=[$verdict10]"
  fi

  # 11. Diff-growth trip: baseline 400, last 900 (> 400*1.5+200=800) -> trip.
  cmd_observe 303 sha-dg0 0 --diff-size 400 >/dev/null
  cmd_observe 303 sha-dg1 0 --diff-size 900 >/dev/null
  local verdict11
  verdict11=$(cmd_verdict 303)
  if echo "$verdict11" | grep -q '^AT_CAP=1$' && echo "$verdict11" | grep -q '^REASON=diff_growth$'; then
    pass "diff-growth trip: baseline 400, last 900 -> AT_CAP=1 REASON=diff_growth"
  else
    fail "diff-growth trip: baseline 400, last 900 -> AT_CAP=1 REASON=diff_growth" "got verdict=[$verdict11]"
  fi

  # 12. Diff-growth no-trip: baseline 400, last 700 (<= 800) -> no trip.
  cmd_observe 304 sha-dgn0 0 --diff-size 400 >/dev/null
  cmd_observe 304 sha-dgn1 0 --diff-size 700 >/dev/null
  local verdict12
  verdict12=$(cmd_verdict 304)
  if echo "$verdict12" | grep -q '^AT_CAP=0$' && echo "$verdict12" | grep -q '^REASON=none$'; then
    pass "diff-growth no-trip: baseline 400, last 700 -> AT_CAP=0 REASON=none"
  else
    fail "diff-growth no-trip: baseline 400, last 700 -> AT_CAP=0 REASON=none" "got verdict=[$verdict12]"
  fi

  # 13. Small-baseline guard: baseline 20 (< 50) never trips diff_growth, no
  # matter how large last_diff_size grows — a tiny opening diff (e.g. a
  # one-liner) must not trip on any normal-sized fix.
  cmd_observe 305 sha-sb0 0 --diff-size 20 >/dev/null
  cmd_observe 305 sha-sb1 0 --diff-size 500 >/dev/null
  local verdict13
  verdict13=$(cmd_verdict 305)
  if echo "$verdict13" | grep -q '^AT_CAP=0$' && echo "$verdict13" | grep -q '^REASON=none$'; then
    pass "small-baseline guard: baseline 20 (<50), last 500 -> no diff_growth trip"
  else
    fail "small-baseline guard: baseline 20 (<50), last 500 -> no diff_growth trip" "got verdict=[$verdict13]"
  fi

  # 14. Missing-signal grace: PRs 101/103/999 never received --thread-ids or
  # --diff-size -> REASON stays cycle-based only (cap or none); it must
  # never read non_convergence/diff_growth off unknown data.
  if echo "$verdict1" | grep -q '^REASON=none$' \
    && echo "$verdict5" | grep -q '^REASON=cap$' \
    && echo "$verdict7" | grep -q '^REASON=cap$'; then
    pass "missing-signal grace: REASON stays cap-or-none, cycle-based only, when no flags were ever passed"
  else
    fail "missing-signal grace: REASON stays cap-or-none, cycle-based only, when no flags were ever passed" \
      "got verdict1=[$verdict1] verdict5=[$verdict5] verdict7=[$verdict7]"
  fi

  # 15. Idempotent observe on the same head must not corrupt counts or the
  # prev_unresolved_ids snapshot — a re-watch of an unchanged commit (even
  # one that passes a different --thread-ids value, e.g. a stray re-poll) is
  # a true no-op once the snapshot is non-empty.
  cmd_observe 306 sha-idem0 0 --thread-ids "a,b,c" >/dev/null
  cmd_observe 306 sha-idem1 0 --thread-ids "a,b" >/dev/null
  local before15 new15a closed15a prev15a
  before15=$(cmd_read 306)
  new15a=$(field "$before15" last_new_count)
  closed15a=$(field "$before15" last_closed_count)
  prev15a=$(echo "$before15" | jq -c '.prev_unresolved_ids')
  cmd_observe 306 sha-idem1 0 --thread-ids "a,b,c,d" >/dev/null
  local after15 new15b closed15b prev15b cycle15b
  after15=$(cmd_read 306)
  new15b=$(field "$after15" last_new_count)
  closed15b=$(field "$after15" last_closed_count)
  prev15b=$(echo "$after15" | jq -c '.prev_unresolved_ids')
  cycle15b=$(field "$after15" remediation_cycle)
  if [ "$new15a" = "0" ] && [ "$closed15a" = "1" ] \
    && [ "$new15b" = "$new15a" ] && [ "$closed15b" = "$closed15a" ] \
    && [ "$prev15a" = "$prev15b" ] && [ "$cycle15b" = "1" ]; then
    pass "idempotent observe on same head does not corrupt counts or prev_unresolved_ids"
  else
    fail "idempotent observe on same head does not corrupt counts or prev_unresolved_ids" \
      "got new=[$new15a->$new15b] closed=[$closed15a->$closed15b] prev=[$prev15a->$prev15b] cycle=$cycle15b"
  fi

  # 16. Empty thread-id list is a valid signal (all threads closed), distinct
  # from the flag being absent (unknown): passing --thread-ids "" must count
  # every previously-open id as closed, not report unknown.
  cmd_observe 307 sha-eid0 0 --thread-ids "x,y" >/dev/null
  cmd_observe 307 sha-eid1 0 --thread-ids "" >/dev/null
  local ledger16 new16 closed16
  ledger16=$(cmd_read 307)
  new16=$(field "$ledger16" last_new_count)
  closed16=$(field "$ledger16" last_closed_count)
  if [ "$new16" = "0" ] && [ "$closed16" = "2" ]; then
    pass "explicit empty --thread-ids is a known zero-unresolved signal, not unknown -> new=0 closed=2"
  else
    fail "explicit empty --thread-ids is a known zero-unresolved signal, not unknown -> new=0 closed=2" \
      "got new=$new16 closed=$closed16"
  fi

  # 17. Missing --diff-size on a later cycle leaves last_diff_size at its
  # prior known value — graceful degradation, not erasure to unknown.
  cmd_observe 308 sha-dgr0 0 --diff-size 400 >/dev/null
  cmd_observe 308 sha-dgr1 0 >/dev/null
  local ledger17 lastdiff17 baseline17
  ledger17=$(cmd_read 308)
  lastdiff17=$(field "$ledger17" last_diff_size)
  baseline17=$(field "$ledger17" baseline_diff_size)
  if [ "$lastdiff17" = "400" ] && [ "$baseline17" = "400" ]; then
    pass "missing --diff-size on a later cycle leaves last_diff_size at its prior known value"
  else
    fail "missing --diff-size on a later cycle leaves last_diff_size at its prior known value" \
      "got baseline=$baseline17 last_diff_size=$lastdiff17"
  fi

  # 18. A ledger that EXISTS but is structurally unreadable (valid JSON but a
  # non-numeric remediation_cycle) must fail CLOSED at verdict (AT_CAP=1), not
  # fold to 0 and disable the brake. Mutation: delete the is_nonneg_int guard in
  # cmd_verdict and num_or_default reads cycle 0 -> AT_CAP=0.
  printf '{"remediation_cycle": "corrupt", "grants": 0}\n' >"$tmp/ledger-118.json"
  local verdict18
  verdict18=$(cmd_verdict 118)
  if echo "$verdict18" | grep -q '^AT_CAP=1$'; then
    pass "an existing-but-unreadable ledger fails closed at verdict (AT_CAP=1)"
  else
    fail "an existing-but-unreadable ledger fails closed at verdict (AT_CAP=1)" \
      "got verdict=[$verdict18]"
  fi

  rm -rf "$tmp"
  exit "$fail"
}

case "${1:-}" in
  read)
    shift
    cmd_read "$@"
    ;;
  observe)
    shift
    cmd_observe "$@"
    ;;
  grant)
    shift
    cmd_grant "$@"
    ;;
  verdict)
    shift
    cmd_verdict "$@"
    ;;
  audit)
    shift
    cmd_audit "$@"
    ;;
  selftest)
    shift
    cmd_selftest "$@"
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac
