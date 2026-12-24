#!/bin/bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT

cat >"$TMP_DIR/repo.json" <<'EOF'
{
  "reviewBot": {
    "summaryMarker": "review-bot-summary",
    "findingsMarkers": ["review-bot-dependencies", "review-bot-documents"],
    "noticeMarkers": ["review-bot-notice", "review-bot-inconclusive"],
    "sessionMarker": "review-bot-session",
    "reviewedShaMarker": "review-bot-reviewed-sha",
    "labels": { "verdict": "Outcome", "reviewed": "Commit", "advisory": "Minor" },
    "verdictClear": "^Nothing to fix",
    "verdictCount": "^([0-9]+) to fix"
  }
}
EOF
export MARVEL_REPO_CONFIG="$TMP_DIR/repo.json"

cat >"$TMP_DIR/gh" <<'EOF'
#!/bin/bash
set -euo pipefail

# Like gh, apply --jq to the JSON the case below prints.
JQ_FILTER=.
args=("$@")
for i in "${!args[@]}"; do
  [ "${args[$i]}" = "--jq" ] && JQ_FILTER="${args[$((i + 1))]}"
done

case "$1 $2" in
  "repo view")
    case "$*" in
      *"--json owner"*) printf '%s\n' 'test-owner' ;;
      *"--json name"*) printf '%s\n' 'test-repo' ;;
    esac
    ;;
  "pr list")
    printf '%s\n' "${GH_BRANCH_PR:-41}"
    ;;
  "pr view")
    case "$3" in
      41 | 42) printf '%s\n' '{"headRefName":"other-branch","headRefOid":"abcdef0123456789abcdef0123456789abcdef01","additions":1,"deletions":1}' | jq -r "$JQ_FILTER" ;;
      *) printf 'gh mock: no such PR: %s\n' "$*" >&2; exit 1 ;;
    esac
    ;;
  "api repos/test-owner/test-repo/issues/42/comments")
    # 202 is the bot summary, already answered by 203. 204 is a person pasting an
    # older summary later, which must not be read as the review.
    printf '%s\n' '[[
      {"id": 201, "user": {"login": "reviewer"}, "body": "OTHER_PR_COMMENT", "created_at": "2026-08-06T00:00:00Z"},
      {"id": 202, "user": {"login": "github-actions[bot]"}, "body": "<!-- review-bot-summary -->\n## Review\n\n**Outcome**: 1 to fix\n**Commit**: '"${GH_REVIEWED:-abcdef01}"' — the change\n\n- [BUG] d.ts:4 — BLOCKING_IN_SUMMARY\n\n**Minor** (optional): - [TEST] a.ts:1 (LOW severity) — FIRST_ADVISORY\n[BUG] b.ts:2 (LOW severity) — SECOND_ADVISORY\n- 3 more minor points left out\n\n**Earlier rounds**: none\n\n**Looked at and left**:\n- [BUG] c.ts:3 — NOT_AN_ADVISORY'"${GH_STAMP:+\\n<!-- review-bot-reviewed-sha: $GH_STAMP base=$GH_STAMP -->}"'", "created_at": "2026-08-06T00:01:00Z", "updated_at": "2026-08-06T00:02:00Z"},
      {"id": 203, "user": {"login": "test-user"}, "body": "<!-- pr-triage:202 -->\ntriaged", "created_at": "2026-08-06T00:03:00Z"},
      {"id": 204, "user": {"login": "reviewer"}, "body": "<!-- review-bot-summary -->\n**Outcome**: Nothing to fix.\n**Commit**: abcdef01", "created_at": "2026-08-06T00:04:00Z"}
    ]]'
    ;;
  "pr checks")
    printf '%s\n' '[{"name":"test","state":"SUCCESS","bucket":"pass"}]' |
      jq --arg name "${GH_PENDING:-}" 'if $name == "" then . else . + [{name: $name, state: "PENDING", bucket: "pending"}] end' | jq -r "$JQ_FILTER"
    ;;
  "api graphql")
    if [[ "$*" == *"pullRequest(number: 42)"* ]]; then
      printf '%s\n' '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"id":"T1","isResolved":false,"comments":{"nodes":[{"databaseId":301,"author":{"login":"github-actions"},"body":"**BUG** — '"$(printf 'PADPADPADPAD%.0s' $(seq 1 200))"' MEDIUM_AT_THE_END","path":"a.ts","line":1}]}}]}}}}}'
      exit 0
    fi
    # The extensions field carries a raw TAB — a C0 byte gh's sanitizer passes
    # through, invalid in JSON — pinning gh-graphql-paginate.sh's tr strip
    # without touching the nodes the script processes (jq ignores extensions).
    printf '%s\n' '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}},"extensions":{"sanitizer":"raw'"$(printf '\t')"'tab"}}'
    ;;
  "api repos/test-owner/test-repo/issues/41/comments")
    # Fail loudly if the caller drops --slurp. Real gh would emit CONCATENATED
    # per-page arrays there, and `jq 'add // []'` silently MERGES the comment
    # objects rather than erroring — so without this guard the flag is untested.
    if [ -n "${GH_FAIL_COMMENTS:-}" ]; then
      printf 'unknown flag: --slurp\n' >&2
      exit 1
    fi
    if [ -n "${GH_RAW_LF:-}" ]; then
      # A raw LF inside a body string. The strip deliberately keeps \n (it
      # would un-anchor the (^|\n) sticky matchers), so this must ABORT the
      # script at the jq parse rather than be silently deleted.
      printf '[[{"id":900,"user":{"login":"reviewer"},"body":"raw\nlinefeed","created_at":"2026-08-06T00:00:00Z"}]]\n'
      exit 0
    fi
    case "$*" in
      *--slurp*) ;;
      *) printf 'gh mock: --paginate without --slurp emits per-page arrays; refusing to fake the slurped shape\n' >&2; exit 1 ;;
    esac
    # gh --paginate --slurp wraps the pages in an OUTER array. Two pages here so
    # `add` is exercised on a real multi-page shape; after `add` flattens them the
    # boundary has no further behavioural effect, so this fixture proves `add`, not
    # pagination. The un-slurped shape, which yields a multi-line PROCESSED_AT, is
    # rejected by the flag guard above rather than emitted.
    # id 9105's body carries a raw TAB — a C0 byte gh's sanitizer passes
    # through, invalid in JSON — pinning the tr strip at pr-triage-info.sh's
    # ingest (without it the script aborts and this whole suite fails). It sits
    # in the filler comment because that body carries no other semantics: no
    # assertion or filter matches its text, so the fixture stays one-concern.
    printf '%s\n' '[[
      {"id": 101, "user": {"login": "test-user"}, "body": "<!-- pr-triage-ledger-audit -->\\nledger audit", "created_at": "2026-08-06T00:00:00Z"},
      {"id": 102, "user": {"login": "test-user"}, "body": "<!-- pr-triage:auto -->\\nautomated summary", "created_at": "2026-08-06T00:01:00Z"},
      {"id": 104, "user": {"login": "reviewer"}, "body": "Ordinary human review comment '"$(printf 'PADPADPADPAD%.0s' $(seq 1 120))"' NONSUMMARY_TAIL_MARKER", "created_at": "2026-08-06T00:03:00Z"},
      {"id": 105, "user": {"login": "github-actions[bot]"}, "body": "<!-- review-bot-summary -->\\nOutcome: revised after triage\\n'"$(printf 'PADPADPADPAD%.0s' $(seq 1 1000))"'\\n**Minor**: [NIT] a.ts:1 (LOW severity) — TAIL_MARKER_ADVISORY", "created_at": "2026-08-06T00:04:00Z", "updated_at": "2026-08-06T09:00:00Z"},
      {"id": 9105, "user": {"login": "test-user"}, "body": "<!-- pr-triage:999 -->\\npage'"$(printf '\t')"'boundary filler", "created_at": "2026-08-06T04:00:00Z"}
    ],[
      {"id": 106, "user": {"login": "test-user"}, "body": "<!-- pr-triage:105 -->\\ntriaged the sticky", "created_at": "2026-08-06T05:00:00Z"},
      {"id": 107, "user": {"login": "reviewer"}, "body": "Triaged and never revised", "created_at": "2026-08-06T00:05:00Z", "updated_at": "2026-08-06T00:05:00Z"},
      {"id": 108, "user": {"login": "test-user"}, "body": "<!-- pr-triage:107 -->\\ntriaged", "created_at": "2026-08-06T06:00:00Z"},
      {"id": 109, "user": {"login": "github-actions[bot]"}, "body": "---\n<details>\n<summary>Run details</summary>\n\n- run: abc\nSESSION_STICKY_BODY\n\n</details>\n\n<!-- review-bot-session -->\n<!-- example-trailer: deadbeef -->", "created_at": "2026-08-06T00:06:00Z", "updated_at": "2026-08-06T09:30:00Z"},
      {"id": 110, "user": {"login": "test-user"}, "body": "<!-- pr-triage:109 -->\\ntriaged the session sticky", "created_at": "2026-08-06T05:30:00Z"},
      {"id": 111, "user": {"login": "reviewer"}, "body": "> <!-- review-bot-summary -->\\n> quoting the bot below\\n'"$(printf 'QUOTEQUOTEQU%.0s' $(seq 1 120))"'\\nQUOTED_TAIL_MARKER", "created_at": "2026-08-06T00:07:00Z"},
      {"id": 112, "user": {"login": "reviewer"}, "body": "> <!-- review-bot-session -->\\n> quoting the session sticky\\nEDITED_HUMAN_QUESTION", "created_at": "2026-08-06T00:08:00Z", "updated_at": "2026-08-06T10:00:00Z"},
      {"id": 113, "user": {"login": "test-user"}, "body": "<!-- pr-triage:112 -->\\ntriaged the human question", "created_at": "2026-08-06T06:30:00Z"},
      {"id": 114, "user": {"login": "github-actions[bot]"}, "body": "## Document Review\nfindings follow\n'"$(printf 'SPECSPECSPEC%.0s' $(seq 1 1000))"'\nSPEC_TAIL_MARKER\n\n<!-- review-bot-documents -->\n", "created_at": "2026-08-06T00:09:00Z", "updated_at": "2026-08-06T11:00:00Z"},
      {"id": 115, "user": {"login": "test-user"}, "body": "<!-- pr-triage:114 -->\\ntriaged the document review", "created_at": "2026-08-06T07:00:00Z"}
    ]]'
    ;;
  *)
    printf 'Unexpected gh invocation: %s\n' "$*" >&2
    exit 1
    ;;
esac
EOF
chmod +x "$TMP_DIR/gh"

OUTPUT=$(PATH="$TMP_DIR:$PATH" bash "$SCRIPT_DIR/pr-triage-info.sh")

assert_contains() {
  local expected="$1"
  if ! grep -Fqx "$expected" <<<"$OUTPUT"; then
    printf 'Expected output line missing: %s\n' "$expected" >&2
    grep -F 'UNPROCESSED_COMMENTS:' <<<"$OUTPUT" >&2
    exit 1
  fi
}

assert_contains_sub() {
  local expected="$1"
  if ! grep -Fq "$expected" <<<"$OUTPUT"; then
    printf 'Expected substring missing: %s\n' "$expected" >&2
    exit 1
  fi
}

assert_not_contains() {
  local unexpected="$1"
  if grep -Fq "$unexpected" <<<"$OUTPUT"; then
    printf 'Unexpected output content found: %s\n' "$unexpected" >&2
    exit 1
  fi
}

# 104 (never triaged) + 105 (triaged, then PATCHed again by a later review run)
# + 111 (quote-reply, never triaged) + 112 (triaged, then edited by its author)
# + 114 (findings summary, marker APPENDED, revised after triage).
# 107 is triaged and untouched since, so it must stay suppressed.
assert_contains 'UNPROCESSED_COMMENTS: 5'
# 114 carries its marker after the body, so a string-anchored matcher would not
# recognise it and would cap that summary — the exact truncation the untruncated
# branch exists to prevent. It must reach the tail.
assert_contains_sub 'SPEC_TAIL_MARKER'
# A HUMAN comment that merely quotes a finding-free marker must not inherit its
# exemption: 112 was triaged, then edited, so it has to re-surface. An unanchored
# FINDING_FREE_STICKY_MARKERS would match the quoted marker and drop it silently.
assert_contains_sub 'EDITED_HUMAN_QUESTION'
# 109 is a session sticky: re-PATCHed after triage (09:30 > 05:30) but finding-free
# by marker, so it must NOT re-surface — otherwise every push costs the loop a reply.
assert_not_contains 'SESSION_STICKY_BODY'
# A resurfaced review summary must be emitted WHOLE: its Advisory section — the only
# place a LOW finding exists — sits several KB past any reasonable cap.
assert_contains_sub 'TAIL_MARKER_ADVISORY'
# A tail marker alone does not pin "untruncated" — any cap above the fixture length
# passes it. Assert the emitted body is exactly as long as the source body.
# `add` flattens the per-page arrays, exactly as the script under test does.
# The raw TAB in id 9105 (see the fixture) makes the un-stripped payload
# invalid JSON — mirror the script's tr strip here, as any consumer must.
SUMMARY_SRC_LEN=$(PATH="$TMP_DIR:$PATH" gh api "repos/test-owner/test-repo/issues/41/comments" --paginate --slurp \
  | tr -d '\000-\011\013-\037' | jq 'add // [] | [.[] | select(.id == 105) | .body | length] | first')
SUMMARY_OUT_LEN=$(jq -s '[.[] | select(.commentId == 105) | .body | length] | first' <<<"$(grep -v '^#' <<<"$OUTPUT" | sed -n '/^{/,/^}/p')" 2>/dev/null)
if [ "$SUMMARY_OUT_LEN" != "$SUMMARY_SRC_LEN" ]; then
  printf 'Summary body was truncated: emitted %s chars, source %s\n' "$SUMMARY_OUT_LEN" "$SUMMARY_SRC_LEN" >&2
  exit 1
fi
# A quoted marker must NOT claim the untruncated path.
assert_not_contains 'QUOTED_TAIL_MARKER'
# A non-summary comment is still capped.
assert_not_contains 'NONSUMMARY_TAIL_MARKER'
assert_contains_sub '"body": "Ordinary human review comment'
assert_contains '  "status": "REVISED_SINCE_TRIAGE"'
assert_not_contains 'Triaged and never revised'
assert_not_contains '<!-- pr-triage-ledger-audit -->'
assert_not_contains '<!-- pr-triage:auto -->'

# --- fail-loud contract -------------------------------------------------------
# Without `pipefail` a failing `gh` still exits 0: a command substitution takes the
# LAST pipeline element's status and `jq` exits 0 on empty stdin. The script would
# then report `UNPROCESSED_COMMENTS: 0` and the watch loop would declare
# STATE: CLEAN over an unread PR.
FAIL_OUT=$(GH_FAIL_COMMENTS=1 PATH="$TMP_DIR:$PATH" bash "$SCRIPT_DIR/pr-triage-info.sh" 2>/dev/null) && FAIL_RC=0 || FAIL_RC=$?
if [ "$FAIL_RC" = "0" ]; then
  printf 'Expected a non-zero exit when the comments fetch fails, got 0\n' >&2
  exit 1
fi
if grep -q 'UNPROCESSED_COMMENTS:' <<<"$FAIL_OUT"; then
  printf 'A failed comments fetch must not emit a comment count at all\n' >&2
  exit 1
fi

# A raw in-string LF is the one C0 byte the strip deliberately keeps (deleting
# it would silently un-anchor the sticky matchers): it must abort, not parse.
LF_OUT=$(GH_RAW_LF=1 PATH="$TMP_DIR:$PATH" bash "$SCRIPT_DIR/pr-triage-info.sh" 2>/dev/null) && LF_RC=0 || LF_RC=$?
if [ "$LF_RC" = "0" ]; then
  printf 'Expected a non-zero exit on a raw in-string LF, got 0\n' >&2
  exit 1
fi
if grep -q 'UNPROCESSED_COMMENTS:' <<<"$LF_OUT"; then
  printf 'A raw-LF payload must not emit a comment count\n' >&2
  exit 1
fi

# --- PR number argument --------------------------------------------------------
# The mock answers `pr list` with 41, so a dropped argument reports that PR.
OUTPUT=$(PATH="$TMP_DIR:$PATH" bash "$SCRIPT_DIR/pr-triage-info.sh" 42)
assert_contains '## PR Number: 42'
assert_contains '## Branch: other-branch'
assert_contains 'UNPROCESSED_COMMENTS: 2'
assert_contains_sub 'OTHER_PR_COMMENT'

# --- review findings -----------------------------------------------------------
# The bot writes a blocking finding's severity and fix at the end of its thread.
assert_contains_sub 'MEDIUM_AT_THE_END'
assert_contains 'REVIEW_STATUS: current'
assert_contains 'BLOCKING_FINDINGS: 1'
assert_contains 'ADVISORY_FINDINGS: 2'
assert_contains '  - [BUG] d.ts:4 — BLOCKING_IN_SUMMARY'
assert_contains '  - [TEST] a.ts:1 (LOW severity) — FIRST_ADVISORY'
assert_contains_sub 'SECOND_ADVISORY'
assert_contains '  - 3 more minor points left out'
assert_not_contains 'NOT_AN_ADVISORY'
OUTPUT=$(GH_REVIEWED=1234567 PATH="$TMP_DIR:$PATH" bash "$SCRIPT_DIR/pr-triage-info.sh" 42)
assert_contains 'REVIEW_STATUS: outdated'
# The commit the workflow stamps wins over the one the bot writes.
OUTPUT=$(GH_REVIEWED=1234567 GH_STAMP=abcdef0123456789abcdef0123456789abcdef01 PATH="$TMP_DIR:$PATH" \
  bash "$SCRIPT_DIR/pr-triage-info.sh" 42)
assert_contains 'REVIEW_STATUS: current'

OUTPUT=$(GH_BRANCH_PR=42 PR_TRIAGE_LEDGER_DIR="$TMP_DIR/ledger" PATH="$TMP_DIR:$PATH" \
  bash "$SCRIPT_DIR/pr-triage-watch.sh")
assert_contains 'Review: 1 blocking, 2 advisory (reviewed commit: current)'

# A watch that accepts a bad argument polls forever, so its first sleep ends it.
cat >"$TMP_DIR/sleep" <<'EOF'
#!/bin/bash
kill "$PPID"
EOF
chmod +x "$TMP_DIR/sleep"

assert_usage_error() {
  local script="$1" rc=0
  shift
  PATH="$TMP_DIR:$PATH" bash "$SCRIPT_DIR/$script" "$@" >/dev/null 2>&1 || rc=$?
  if [ "$rc" != "2" ]; then
    printf 'Expected exit 2 from %s %s, got %s\n' "$script" "$*" "$rc" >&2
    exit 1
  fi
}

assert_usage_error pr-triage-info.sh not-a-number
assert_usage_error pr-triage-info.sh ''
assert_usage_error pr-triage-info.sh 42 41
assert_usage_error pr-triage-watch.sh 42
assert_usage_error pr-triage-watch.sh ''
assert_usage_error pr-triage-watch.sh --after-push 42


# --- settings the scripts cannot use ---------------------------------------------
assert_refused() {
  local expected="$1" out rc=0
  out=$(PATH="$TMP_DIR:$PATH" bash "$SCRIPT_DIR/pr-triage-info.sh" 42 2>&1 >/dev/null) || rc=$?
  [[ "$rc" == 1 && "$out" == *"$expected"* ]] || { echo "FAIL: expected exit 1 naming '$expected', got $rc: $out" >&2; exit 1; }
}
cp "$TMP_DIR/repo.json" "$TMP_DIR/repo.saved.json"
printf '{"reviewBot": {"summaryMarker": "x"},}\n' >"$TMP_DIR/repo.json"
assert_refused 'is not valid JSON'
printf '{"reviewBot": {"summaryMarker": "x"}}\n' >"$TMP_DIR/repo.json"
assert_refused 'lacks sessionMarker'

# --- the bot's account and ignored authors ---------------------------------------
jq '.reviewBot.login = "reviewer"' "$TMP_DIR/repo.saved.json" >"$TMP_DIR/repo.json"
OUTPUT=$(PATH="$TMP_DIR:$PATH" bash "$SCRIPT_DIR/pr-triage-info.sh" 42)
assert_contains 'BLOCKING_FINDINGS: 0'
jq '.prComments.ignoreAuthors = ["REVIEW"]' "$TMP_DIR/repo.saved.json" >"$TMP_DIR/repo.json"
OUTPUT=$(PATH="$TMP_DIR:$PATH" bash "$SCRIPT_DIR/pr-triage-info.sh" 42)
assert_contains 'UNPROCESSED_COMMENTS: 0'

# --- ci.ignorablePending ---------------------------------------------------------
watch_with_ignorable() {
  jq --arg pattern "$1" '.ci.ignorablePending = $pattern' "$TMP_DIR/repo.saved.json" >"$TMP_DIR/repo.json"
  WATCHED=$(GH_PENDING='slow lint' GH_BRANCH_PR=42 PR_TRIAGE_LEDGER_DIR="$TMP_DIR/ledger" PATH="$TMP_DIR:$PATH" \
    bash "$SCRIPT_DIR/pr-triage-watch.sh" 2>&1) || true
}
for PATTERN in '.' '\w' '[A-Za-z]'; do
  watch_with_ignorable "$PATTERN"
  [[ "$WATCHED" == *"it matches any check name"* && "$WATCHED" != *"treating as settled"* ]] || { echo "FAIL: '$PATTERN' let a running check pass: $WATCHED" >&2; exit 1; }
done
watch_with_ignorable '('
[[ "$WATCHED" == *"not a pattern jq can read"* && "$WATCHED" != *"treating as settled"* ]] || { echo "FAIL: a broken pattern let a running check pass" >&2; exit 1; }
watch_with_ignorable '^(?!CI$)slow '
[[ "$WATCHED" == *"treating as settled"* ]] || { echo "FAIL: a lookahead pattern did not match its check: $WATCHED" >&2; exit 1; }

# Without a review bot in the settings, no comment is read as its summary.
printf '{"reviewBot": null}\n' >"$TMP_DIR/repo.json"
NO_BOT=$(PATH="$TMP_DIR:$PATH" bash "$SCRIPT_DIR/pr-triage-info.sh" 42)
[[ "$NO_BOT" == *"No review summary on this PR."* ]] || { echo "FAIL: a summary was read with no review bot configured" >&2; exit 1; }

printf 'pr-triage-info.test.sh: all assertions passed\n'
