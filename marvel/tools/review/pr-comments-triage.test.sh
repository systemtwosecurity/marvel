#!/usr/bin/env bash
# Regression test for pr-comments-triage.sh.
#
# The load-bearing case: a comment body carrying a raw control character.
# jq rejects the byte as invalid JSON, and without the strip and the parse gate
# the script prints every section EMPTY while exiting 0 — "no threads to
# resolve" over unresolved threads.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT

cat >"$TMP_DIR/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

case "$1 $2" in
  "repo view")
    printf '%s\n' 'test-owner/test-repo'
    ;;
  "api repos/test-owner/test-repo/pulls/12/comments")
    # Real gh without --slurp emits one JSON array PER PAGE: every jq in the
    # script then ran per page — multi-line counts, a spurious "(none)" per
    # section, exit 0. Refuse to fake the un-slurped shape.
    case "$*" in
      *--slurp*) ;;
      *) printf 'gh mock: --paginate without --slurp emits per-page arrays; refusing\n' >&2; exit 1 ;;
    esac
    if [ -n "${GH_FAIL_FETCH:-}" ]; then
      printf 'gh mock: HTTP 502\n' >&2
      exit 1
    fi
    if [ -n "${GH_TRUNCATED_JSON:-}" ]; then
      # Cut mid-string: unparseable even after control characters are stripped.
      printf '[[{"path":"a.ts","line":1,"position":2,"body":"trunc'
      exit 0
    fi
    if [ -n "${GH_NULL_BODY:-}" ]; then
      # Parses as a valid array (the gate passes) but the section jq fails at
      # RUNTIME on `.body | gsub` — must still exit loud, not summarize.
      printf '[[{"path":"a.ts","line":1,"position":2,"user":{"login":"bot"},"body":null}]]\n'
      exit 0
    fi
    # Two pages in --slurp's outer array, one comment each: the page boundary
    # pins the `add` flatten (counts must come out single-line), and the live
    # comment's body pins the control-character strip. The raw \t is
    # the load-bearing byte: gh's sanitizer caret-escapes most C0 bytes but
    # passes \t \n \v \r through, so TAB is what a real payload delivers to jq.
    # The \001 additionally pins the strip's FULL range against narrowing.
    printf '[[{"path":"apps/site/a.ts","line":7,"position":3,"user":{"login":"claude[bot]"},"body":"CTRL\001MID\tCHAR live finding"}],[{"path":"apps/site/b.ts","original_line":9,"position":null,"user":{"login":"github-actions[bot]"},"body":"outdated finding"}]]\n'
    ;;
  *)
    printf 'Unexpected gh invocation: %s\n' "$*" >&2
    exit 1
    ;;
esac
EOF
chmod +x "$TMP_DIR/gh"

OUTPUT=$(PATH="$TMP_DIR:$PATH" bash "$SCRIPT_DIR/pr-comments-triage.sh" 12)

assert_contains() {
  local expected="$1"
  if ! grep -Fqx "$expected" <<<"$OUTPUT"; then
    printf 'Expected output line missing: %s\n' "$expected" >&2
    printf '%s\n' "$OUTPUT" >&2
    exit 1
  fi
}

# The control characters must be stripped — not passed through, and not
# allowed to blank the section they sit in.
assert_contains '  apps/site/a.ts:7  [claude[bot]]  CTRLMIDCHAR live finding'
assert_contains '  apps/site/b.ts:9  [github-actions[bot]]  outdated finding'
# Exact-line: per-page jq runs rendered this as "1" / "0 live, 0" across lines.
assert_contains 'pr-comments-triage: 1 live, 1 outdated. Triage the LIVE set; do not churn on OUTDATED.'
if grep -Fqx '  (none)' <<<"$OUTPUT"; then
  printf 'Spurious "(none)" alongside real entries — per-page jq runs are back\n' >&2
  exit 1
fi
case "$OUTPUT" in
  *"$(printf '\001')"*)
    printf 'Raw control character leaked into the output\n' >&2
    exit 1
    ;;
esac

# --- fail-loud contract -------------------------------------------------------
# Every failure past the fetch must exit non-zero without a trustable-looking
# summary: empty sections with exit 0 read as "no threads to resolve" while
# unresolved threads exist.
assert_fails_loud() {
  local mode="$1"
  local out rc=0
  out=$(env "$mode=1" PATH="$TMP_DIR:$PATH" bash "$SCRIPT_DIR/pr-comments-triage.sh" 12 2>/dev/null) || rc=$?
  if [ "$rc" = "0" ]; then
    printf '%s: expected a non-zero exit, got 0\n' "$mode" >&2
    exit 1
  fi
  if grep -Fq ' live, ' <<<"$out"; then
    printf '%s: a failed run must not print the summary count line\n' "$mode" >&2
    exit 1
  fi
}

assert_fails_loud GH_FAIL_FETCH
assert_fails_loud GH_TRUNCATED_JSON
assert_fails_loud GH_NULL_BODY

printf 'pr-comments-triage.test.sh: all assertions passed\n'
